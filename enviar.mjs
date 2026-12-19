// Envia as notificações do Painel do Secretário para os celulares e computadores cadastrados.
// Roda sozinho a cada 5 minutos pelo GitHub Actions (gratuito).
import admin from 'firebase-admin';
import { readFileSync } from 'node:fs';
const DATAS = JSON.parse(readFileSync(new URL('./datas.json', import.meta.url), 'utf8'));

const sa = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT || '{}');
const APP_URL = (process.env.APP_URL || '').replace(/\/?$/, '/');
admin.initializeApp({ credential: admin.credential.cert(sa) });
const db = admin.firestore();

const pad = n => String(n).padStart(2, '0');
const ymd = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const parse = s => { const [a, b, c] = String(s).split('-').map(Number); return new Date(a, (b || 1) - 1, c || 1); };

const now = new Date();
const td = new Date(now); td.setHours(0, 0, 0, 0);
const tm = new Date(td); tm.setDate(tm.getDate() + 1);
const T = ymd(td), TM = ymd(tm);

const all = async c => (await db.collection(c).get()).docs.map(d => ({ ...d.data(), id: d.id }));
const [agenda, metas, coords, tokens, lembretes, datasLocais, portais] = await Promise.all(['agenda', 'metas', 'coord', 'tokens', 'lembretes', 'datas', 'portal'].map(all));

// páginas dos coordenadores (link sem login): aplica o que eles marcaram e atualiza a página
const respAvisos = [];
for (const p of portais) {
  for (const [mid, r] of Object.entries(p.resp || {})) {
    const m = metas.find(x => x.id === mid && x.coordId === p.coordId);
    if (!m || !r || !r.em) continue;
    if (Date.now() - Date.parse(r.em) < 864e5) respAvisos.push({ p, m, r });
    if (String(m.respEm || '') >= String(r.em)) continue;
    const u = { respEm: r.em, andamento: String(r.nota || m.andamento || '').slice(0, 500) };
    if (typeof r.done === 'boolean') { u.done = r.done; u.concluidaEm = r.done ? (m.concluidaEm || T) : null; u.feitoPor = r.done ? 'coordenador' : ''; }
    await db.collection('metas').doc(mid).update(u); Object.assign(m, u);
  }
}
const lim30 = ymd(new Date(td.getTime() - 30 * 864e5));
for (const c of coords) {
  if (!c.chave) continue;
  const ms = metas.filter(m => m.coordId === c.id && (!m.done || String(m.concluidaEm || '') >= lim30))
    .sort((a, b) => String(a.prazo || '9').localeCompare(String(b.prazo || '9')))
    .map(m => ({ id: m.id, texto: m.texto, prazo: m.prazo || '', done: !!m.done, respEm: m.respEm || '', andamento: m.andamento || '' }));
  const ex = portais.find(p => p.id === c.chave);
  if (ex && JSON.stringify(ex.metas) === JSON.stringify(ms) && ex.nome === (c.nome || '') && ex.pessoa === (c.resp || '')) continue;
  await db.collection('portal').doc(c.chave).set({ coordId: c.id, nome: c.nome || '', pessoa: c.resp || '', metas: ms, atualizado: new Date().toISOString() }, { merge: true });
}
const setor = id => coords.find(c => c.id === id)?.nome || '';
const setores = e => e.geral ? 'Geral — todos os setores' : (e.coordIds && e.coordIds.length ? e.coordIds : [e.coordId]).map(setor).filter(Boolean).join(', ');

// compromissos de hoje e amanhã (inclui os que se repetem) + prazos de metas
const evs = [];
for (const e of agenda) {
  let d = parse(e.data), n = 0;
  while (d <= tm && n < 400) {
    if (d >= td) evs.push({ ...e, on: ymd(d) });
    n++;
    if (e.rep === 'semanal') d.setDate(d.getDate() + 7);
    else if (e.rep === 'mensal') d.setMonth(d.getMonth() + 1);
    else break;
  }
}
for (const m of metas) if (!m.done && (m.prazo === T || m.prazo === TM)) evs.push({ id: 'meta-' + m.id, titulo: 'Prazo da meta: ' + m.texto, on: m.prazo, coordId: m.coordId });

const msgs = [];
for (const e of evs) {
  const onde = [e.local, e.id.startsWith('meta-') ? setor(e.coordId) : setores(e)].filter(Boolean).join(' · ');
  const body = e.titulo + (onde ? ' — ' + onde : '');
  const h = e.hora ? ' às ' + e.hora : '';
  const base = `${e.id}|${e.on}|`;
  if (e.on === TM && now.getHours() >= 8) msgs.push([base + 'v', 'Amanhã' + h, body]);
  if (e.on === T && now.getHours() >= 7) msgs.push([base + 'd', 'Hoje' + h, body]);
  if (e.on === T && e.hora) {
    const [hh, mm] = e.hora.split(':').map(Number);
    const st = new Date(td); st.setHours(hh, mm);
    const min = Math.round((st - now) / 60000);
    if (min >= 0 && min <= 45) msgs.push([base + 'h', min <= 1 ? 'Agora' : `Em ${min} min`, body]);
  }
}

// datas comemorativas e campanha do mês: às 10h do dia
const MD = T.slice(5);
if (now.getHours() >= 10) {
  const hoje = [...DATAS.fixas.filter(d => d.md === MD).map(d => d.t), ...datasLocais.filter(d => d.md === MD).map(d => d.titulo)];
  hoje.forEach((t, i) => msgs.push([`data-${MD}-${i}|${T}|c`, 'Data comemorativa hoje', t]));
  if (MD.endsWith('-01')) { const c = DATAS.campanhas[td.getMonth()]; if (c) msgs.push([`camp|${T}|c`, 'Começa hoje: ' + c[0], 'Campanha do mês: ' + c[1]]); }
}

// lembretes (alarmes) criados no app
const proxima = (l, ref) => {
  if (!l.data || !l.hora) return null;
  const [h, m] = l.hora.split(':').map(Number); const d = parse(l.data); d.setHours(h, m, 0, 0);
  if (!l.rep || l.rep === 'nao') return d;
  let n = 0; while (d < ref && n < 4000) { if (l.rep === 'diario') d.setDate(d.getDate() + 1); else if (l.rep === 'semanal') d.setDate(d.getDate() + 7); else d.setMonth(d.getMonth() + 1); n++; }
  return d;
};
for (const l of lembretes) {
  if (l.done) continue;
  const o = proxima(l, new Date(now - 60 * 60000));
  if (!o || o > now || now - o > 60 * 60000) continue; // envia na hora (ou até 1h depois, se o GitHub atrasar)
  msgs.push([`${l.id}|${ymd(o)}|l`, 'Lembrete' + (l.hora ? ' · ' + l.hora : ''), l.texto, l.para === 'todos' ? null : String(l.por || '').toLowerCase()]);
}

// meta que venceu ontem (ou antes): avisa a partir das 8h para o Secretário cobrar
if (now.getHours() >= 8) for (const m of metas) if (!m.done && m.prazo && m.prazo < T)
  msgs.push([`venc|${m.id}|${m.prazo}`, 'Meta passou do prazo', `${m.texto} — ${setor(m.coordId)} · venceu em ${m.prazo.slice(8, 10)}/${m.prazo.slice(5, 7)}. Abra o painel para cobrar.`]);
// coordenador atualizou pela página dele
for (const { p, m, r } of respAvisos)
  msgs.push([`resp|${m.id}|${r.em}`, (p.pessoa || p.nome) + (r.done === true ? ' concluiu uma meta' : r.done === false ? ' reabriu uma meta' : ' atualizou uma meta'), m.texto + (r.nota ? ' — “' + String(r.nota).slice(0, 120) + '”' : '')]);

const toks = tokens.map(t => t.id);
if (!toks.length) { console.log('Nenhum aparelho com notificações ativas.'); process.exit(0); }

const enviados = db.collection('enviados');
const ja = msgs.length ? await db.getAll(...msgs.map(([k]) => enviados.doc(k))) : [];
const dead = new Set();
let n = 0;
for (let i = 0; i < msgs.length; i++) {
  if (ja[i].exists) continue;
  const [key, title, body, so] = msgs[i];
  const alvo = so ? tokens.filter(t => String(t.email || '').toLowerCase() === so).map(t => t.id) : toks;
  if (!alvo.length) { await enviados.doc(key).set({ em: new Date().toISOString() }); continue; }
  const webpush = { notification: { tag: key, ...(key.endsWith('|l') ? { requireInteraction: true } : {}) } };
  if (APP_URL.startsWith('https://')) { webpush.fcmOptions = { link: APP_URL }; webpush.notification.icon = APP_URL + 'icons/icon-192.png'; }
  const r = await admin.messaging().sendEachForMulticast({ tokens: alvo, notification: { title, body }, webpush });
  r.responses.forEach((x, j) => {
    const c = x.error?.code || '';
    if (!x.success && (c.includes('registration-token-not-registered') || c.includes('invalid-registration-token'))) dead.add(alvo[j]);
  });
  await enviados.doc(key).set({ em: new Date().toISOString() });
  n++;
}
for (const t of dead) await db.collection('tokens').doc(t).delete();

// limpa o histórico de envios com mais de 10 dias
const corte = new Date(Date.now() - 10 * 864e5).toISOString();
const velhos = await enviados.where('em', '<', corte).limit(300).get();
for (const d of velhos.docs) await d.ref.delete();

console.log(`${n} notificação(ões) enviada(s) para ${toks.length} aparelho(s); ${dead.size} aparelho(s) inválido(s) removido(s).`);
