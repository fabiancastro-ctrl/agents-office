// Oficina de Agentes · robots dormidos (datos y lógica pura).
// Parte de daemon/daemon.mjs, que carga los módulos de daemon/lib/ en orden y arranca la oficina.
// «Mandar a dormir» es un relevo diferido: el robot deja su resumen, se cierra su consola (queda archivado) y aquí queda
// registrado, con lo que hace falta para volver igual, hasta que se cumpla una condición. Este módulo solo guarda la
// lista en runs/dormidos.json y decide; el flujo (dormir, despertar, API) está en dormir.mjs. No importa nada de tmux ni de
// salas, así salas.mjs puede preguntar «¿hay dormidos en esta sala?» sin dependencias circulares.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { now, RUNS, saveJson, trunc } from './base.mjs';

const DORMIDOS_FILE = path.join(RUNS, 'dormidos.json');
const dormidos = [];
try {
  const saved = JSON.parse(fs.readFileSync(DORMIDOS_FILE, 'utf8'));
  if (Array.isArray(saved)) dormidos.push(...saved.filter(d => d && d.name && d.cond));
} catch {
  /* sin dormidos todavía */
}
// `pending` = ya registrado pero su consola todavía se está cerrando: cuenta para su sala (no se cierra) pero no se guarda,
// no se lista ni se despierta hasta que termine de irse.
function saveDormidos() {
  saveJson(
    DORMIDOS_FILE,
    dormidos.filter(d => !d.pending),
    { pretty: true }
  );
}

const EVENTOS_PR = ['approved', 'merged', 'checks_ok', 'checks_fail', 'comment', 'changes', 'closed'];
const PR_TEXT = {
  approved: 'aprobado',
  merged: 'mergeado',
  checks_ok: 'con checks ok',
  checks_fail: 'con checks fallando',
  comment: 'comentado',
  changes: 'con cambios pedidos',
  closed: 'cerrado'
};
const MESES = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
const p2 = n => String(n).padStart(2, '0');
const fmtAt = ms => {
  const d = new Date(ms);
  return `${d.getDate()}-${MESES[d.getMonth()]} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
};

// «--hasta»: una fecha ISO («2026-11-28T09:00»), «2026-11-28 09:00» o solo «HH:MM» (la próxima vez que den esas horas).
// Devuelve el instante en ISO. Lanza si no se entiende o si ya pasó.
function parseUntil(text, nowMs = Date.now()) {
  const s = String(text ?? '').trim();
  let t;
  const hm = /^(\d{1,2}):(\d{2})$/.exec(s);
  if (hm) {
    if (+hm[1] > 23 || +hm[2] > 59) throw new Error('Hora inválida: usa HH:MM, ej. 09:00.');
    const d = new Date(nowMs);
    d.setHours(+hm[1], +hm[2], 0, 0);
    if (d.getTime() <= nowMs) d.setDate(d.getDate() + 1);
    t = d.getTime();
  } else t = Date.parse(s.replace(/^(\d{4}-\d{2}-\d{2}) (\d)/, '$1T$2'));
  if (!Number.isFinite(t)) throw new Error('Elige la fecha y hora (ISO, «AAAA-MM-DD HH:MM» o HH:MM).');
  if (t <= nowMs) throw new Error('Esa hora ya pasó.');
  return new Date(t).toISOString();
}

// La condición para despertar, validada y sin campos de más:
// { kind: 'manual' } · { kind: 'time', at } · { kind: 'pr', repo, number, event, ref } · { kind: 'nexus', key, to }.
// Una condición de PR llega ya con repo y número resueltos (dormir.mjs usa resolvePR de rutinas.mjs).
function normCond(c, nowMs = Date.now()) {
  c = c || {};
  if (c.kind === 'manual') return { kind: 'manual' };
  if (c.kind === 'time') return { kind: 'time', at: parseUntil(c.at, nowMs) };
  if (c.kind === 'pr') {
    if (!/^[\w.-]+\/[\w.-]+$/.test(String(c.repo || '')) || !Number.isInteger(Number(c.number)))
      throw new Error('PR inválido: usa owner/repo#123, repo#123 o la URL.');
    if (!EVENTOS_PR.includes(c.event)) throw new Error(`Elige qué esperar del PR: ${EVENTOS_PR.join(', ')}.`);
    return { kind: 'pr', repo: c.repo, number: Number(c.number), event: c.event, ref: String(c.ref || `${c.repo}#${c.number}`).trim() };
  }
  if (c.kind === 'nexus') {
    const key = String(c.key || '')
      .trim()
      .toUpperCase();
    if (!/^[A-Z][A-Z0-9]{1,9}-\d{1,6}$/.test(key)) throw new Error('Ticket de Nexus inválido, ej. INT-40.');
    return { kind: 'nexus', key, to: String(c.to || 'any').trim() || 'any' };
  }
  throw new Error('Elige cuándo despertarlo: una hora, tu aviso, un PR o un ticket de Nexus.');
}

// ¿Ya toca despertarlo? true | false cuando se sabe sin salir de la oficina (manual, hora); null si hay que preguntar
// afuera (PR o Nexus: wakeCheck de rutinas.mjs).
function isDue(cond, nowMs = Date.now()) {
  if (cond.kind === 'manual') return false;
  if (cond.kind === 'time') return nowMs >= Date.parse(cond.at);
  return null;
}

// Qué espera, en pocas palabras (lo que se lee bajo la cama).
function condText(c) {
  if (c.kind === 'manual') return 'espera tu aviso';
  if (c.kind === 'time') return `despierta ${fmtAt(Date.parse(c.at))}`;
  if (c.kind === 'pr') return `espera: ${c.repo.split('/')[1]}#${c.number} ${PR_TEXT[c.event] || c.event}`;
  return `espera: ${c.key} ${c.to === 'any' ? 'cambie de estado' : c.to === 'completed' ? 'se complete' : `pase a ${c.to}`}`;
}

// El registro de un dormido: lo de robotSnapshot (relevo.mjs) + resumen, mensaje para el despertar y condición.
function makeDormido(snapshot, { summary, text, cond, group, arch }) {
  return {
    ...snapshot,
    id: crypto.randomBytes(4).toString('hex'),
    summary: String(summary ?? '').trim(),
    summaryPath: arch?.summaryPath || '',
    archId: arch?.id || '',
    text: String(text ?? '').trim(),
    cond,
    group: group || '', // id de la sala dormida entera: todos sus robots despiertan juntos
    sleptAt: now(),
    lastError: '',
    errorNotified: false
  };
}

const view = d => ({
  id: d.id,
  name: d.name,
  title: d.title || '',
  label: trunc(d.label || '', 120),
  color: d.color,
  look: d.look || null,
  sala: d.sala || null,
  group: d.group || '',
  summary: d.summary,
  summaryPath: d.summaryPath || '',
  text: d.text,
  cond: d.cond,
  condText: condText(d.cond),
  status: d.status || '',
  sleptAt: d.sleptAt,
  lastError: d.lastError || ''
});

const listView = () => dormidos.filter(d => !d.pending).map(view);
const findDormido = key => dormidos.find(d => !d.pending && (d.id === key || d.name === key));
// Dormidos de una sala (con o sin la sala entera dormida): salas.mjs no la cierra mientras tenga alguno.
const dormidosDeSala = id => (id ? dormidos.filter(d => d.sala === id) : []);

export { condText, dormidos, dormidosDeSala, EVENTOS_PR, findDormido, isDue, listView, makeDormido, normCond, parseUntil, saveDormidos };
