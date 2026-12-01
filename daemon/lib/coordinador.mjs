// Oficina de Agentes · coordinador: un ayudante fijo al que le preguntas por la oficina y le pides órdenes.
// Parte de daemon/daemon.mjs, que carga los módulos de daemon/lib/ en orden y arranca la oficina.
// No vive en tmux: cada mensaje es UNA llamada `claude -p` sin herramientas que termina sola. La conversación la guarda
// este módulo (coordinador.json), no Claude: cada llamada lleva el historial corto, el estado de ahora y el mensaje.
// Una orden nunca se ejecuta sola: el modelo propone un bloque ```accion```, la página lo pinta como tarjeta y solo al
// pulsar «Hacer» se ejecuta, con las mismas funciones que usan los botones de la oficina (sin tokens).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { CLAUDE_BIN, console_, inbox, maxRobots, now, robots, ROOT, RUNS, saveJson, trunc } from './base.mjs';
import { accountOf, activeAccount, normAccount } from './cuentas.mjs';
import { broadcast, view } from './estado.mjs';
import { officeName } from './carpeta.mjs';
import { launchOrQueue } from './equipo.mjs';
import { createSala, emitSalas, salas, salaView } from './salas.mjs';
import { createRoutine, emitRoutines, routines, routineView } from './rutinas.mjs';
import { condFrom, despertar, dormirSala, requestDormir } from './dormir.mjs';
import { setLive } from './modelo-vivo.mjs';
import { findDormido, listView } from './dormidos.mjs';
import { removeRobot } from './consola.mjs';
import { modelArgs, runClaude } from './claude-llamada.mjs';
import { EFFORTS, modelsOf, normEffort, normModelActive } from './modelos.mjs';
import { readBody, send } from './http.mjs';
import {
  BUILDING_HEADER,
  BUILDING_VALUE,
  buildPrompt,
  historyIsBig,
  DEFAULT_MODEL,
  parseReply,
  softenAction,
  STATE_CAP,
  summarizeState,
  trimHistory,
  validateAction
} from './coordinador-puro.mjs';

const FILE = path.join(RUNS, 'coordinador.json');
const PROMPT = path.join(ROOT, 'coordinador', 'prompt.md');
const PLUGIN_DIR = path.join(ROOT, 'coordinador');
const SKILLS_DIR = path.join(PLUGIN_DIR, 'skills');
const COORD_BIN = process.env.OFFICE_COORD_BIN || CLAUDE_BIN;
const TIMEOUT_MS = Number(process.env.OFFICE_COORD_TIMEOUT_MS) || 120000;
const KEEP_MESSAGES = 400; // older ones are dropped from the file
const SHOW_MESSAGES = 120; // sent to the page; the rest stays in the file
const KEEP_CALLS = 50;
const QUESTION_MAX = 4000;

/* ---------- datos ---------- */
// messages: { id, role: 'user'|'assistant'|'office', text, at, actions?: [{ id, tipo, summary, status, data, result }] }.
// since: index of the first message that still counts as context (the rest is the folded old conversation).
function load() {
  const empty = { model: DEFAULT_MODEL, effort: '', messages: [], since: 0, calls: [], totals: { calls: 0, in: 0, out: 0, cacheRead: 0, cacheWrite: 0, usd: 0 } };
  try {
    const j = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    return { ...empty, ...j, totals: { ...empty.totals, ...(j.totals || {}) } };
  } catch {
    return empty;
  }
}
const data = load();
// The saved choice is checked against the active account's list every time it is used: a model or effort that is no
// longer there falls back to the default (Haiku, Claude Code's own effort) without touching the file.
const modelNow = () => normModelActive(data.model) || DEFAULT_MODEL;
const effortNow = () => normEffort(data.effort);
const live = { busy: false, text: '', error: '' };
const save = () => {
  if (data.messages.length > KEEP_MESSAGES) {
    const cut = data.messages.length - KEEP_MESSAGES;
    data.messages.splice(0, cut);
    data.since = Math.max(0, data.since - cut);
  }
  try {
    saveJson(FILE, data, { pretty: true });
  } catch {
    /* sin disco: la conversación vive en memoria */
  }
};
const hasSkills = () => {
  try {
    return fs.readdirSync(SKILLS_DIR, { withFileTypes: true }).some(e => e.isDirectory() && fs.existsSync(path.join(SKILLS_DIR, e.name, 'SKILL.md')));
  } catch {
    return false;
  }
};
const contextMessages = () => data.messages.slice(data.since);

function coordView() {
  const msgs = data.messages.map((m, i) => ({ ...m, old: i < data.since }));
  return {
    busy: live.busy,
    live: live.text,
    error: live.error,
    model: modelNow(),
    models: modelsOf(activeAccount()),
    effort: effortNow(),
    efforts: EFFORTS,
    totals: data.totals,
    last: data.calls.at(-1) || null,
    big: historyIsBig(contextMessages()),
    skills: hasSkills(),
    messages: msgs.slice(-SHOW_MESSAGES).map(({ actions, ...m }) => (actions ? { ...m, actions: actions.map(({ data: _d, ...a }) => a) } : m))
  };
}
const emitCoord = () => broadcast({ type: 'coord', coord: coordView() });
function pushMessage(role, text, extra = {}) {
  const m = { id: crypto.randomBytes(4).toString('hex'), role, text, at: now(), ...extra };
  data.messages.push(m);
  save();
  return m;
}

/* ---------- el estado de la oficina, para el modelo y para validar ---------- */
function stateInput() {
  return {
    now: Date.now(),
    officeName,
    maxRobots,
    robots: [...robots.values()].map(r => view(r)),
    salas: salas.map(salaView),
    routines: routines.map(routineView),
    dormidos: listView(),
    inbox
  };
}
const activeCount = () => [...robots.values()].filter(r => r.state !== 'done' && !r.consoleLost).length;
const actionCtx = () => ({
  robots: [...robots.keys()],
  salas: salas.map(s => ({ id: s.id, name: s.name })),
  dormidos: listView().map(d => d.name),
  maxRobots,
  active: activeCount(),
  models: modelsOf(activeAccount()).map(m => m.value)
});

/* ---------- la llamada a claude ---------- */
function claudeArgs(prompt) {
  const args = [
    '-p',
    '--no-session-persistence',
    ...modelArgs(modelNow(), effortNow()),
    '--system-prompt-file',
    PROMPT,
    '--tools',
    hasSkills() ? 'Skill' : '',
    '--strict-mcp-config',
    '--setting-sources',
    '',
    '--output-format',
    'stream-json',
    '--verbose',
    '--include-partial-messages'
  ];
  if (hasSkills()) args.push('--plugin-dir', PLUGIN_DIR);
  args.push(prompt);
  return args;
}
// Same account a new robot would use (the active one); never the API key, so it spends the subscription.
function claudeEnv() {
  const env = { ...process.env };
  delete env.ANTHROPIC_API_KEY;
  const id = activeAccount();
  const acc = normAccount(id) ? accountOf(id) : null;
  if (acc) env.CLAUDE_CONFIG_DIR = acc.dir;
  else delete env.CLAUDE_CONFIG_DIR;
  return env;
}
// Runs one call and resolves with { text, usage }. Live text goes to the page as it arrives (at most every 120 ms).
const callClaude = prompt =>
  runClaude({
    bin: COORD_BIN,
    args: claudeArgs(prompt),
    cwd: RUNS,
    env: claudeEnv(),
    timeoutMs: TIMEOUT_MS,
    onText: text => {
      live.text = text;
      broadcast({ type: 'coord-live', text });
    }
  });

function addUsage(u) {
  const call = { at: now(), model: modelNow(), in: u.in, out: u.out, cacheRead: u.cacheRead, cacheWrite: u.cacheWrite, usd: u.usd };
  data.calls.push(call);
  if (data.calls.length > KEEP_CALLS) data.calls.splice(0, data.calls.length - KEEP_CALLS);
  const t = data.totals;
  t.calls++;
  for (const k of ['in', 'out', 'cacheRead', 'cacheWrite', 'usd']) t[k] += u[k] || 0;
}

// The model reply turned into a message: its text plus one pending card per valid action; invalid ones become a note.
function replyMessage(reply, question) {
  const parsed = parseReply(reply);
  const ctx = actionCtx();
  const actions = [];
  const problems = [...parsed.errors];
  for (const proposed of parsed.actions) {
    const { action: raw, notes } = softenAction(proposed, question);
    problems.push(...notes);
    const v = validateAction(raw, ctx);
    if (v.ok) actions.push({ id: crypto.randomBytes(4).toString('hex'), tipo: v.action.tipo, summary: v.action.summary, status: 'pendiente', data: v.action });
    else problems.push(`Descarté una orden: ${v.error}`);
  }
  return { text: parsed.text || (actions.length ? 'Esto es lo que propongo:' : ''), actions, problems };
}

// One question: returns the stored messages. Throws when it is already thinking or the question is empty.
async function ask(question) {
  const q = String(question ?? '').trim().slice(0, QUESTION_MAX);
  if (!q) throw Object.assign(new Error('Escribe tu pregunta.'), { code: 400 });
  if (live.busy) throw Object.assign(new Error('Sigo pensando en tu mensaje anterior: espera a que responda.'), { code: 409 });
  live.busy = true;
  live.text = '';
  live.error = '';
  const history = trimHistory(contextMessages());
  const user = pushMessage('user', q);
  emitCoord();
  try {
    const prompt = buildPrompt({ history, state: summarizeState(stateInput(), q, STATE_CAP), question: q, models: actionCtx().models });
    const { text, usage } = await callClaude(prompt);
    addUsage(usage);
    const r = replyMessage(text, q);
    const reply = pushMessage('assistant', r.text || '(sin respuesta)', r.actions.length ? { actions: r.actions } : {});
    for (const p of r.problems) pushMessage('office', `✗ ${p}`);
    console_('coordinador', 'respondió', `${usage.in}+${usage.out} tokens · ${r.actions.length} órdenes`);
    return { user, reply, actions: r.actions.map(({ data: _d, ...a }) => a), usage };
  } catch (e) {
    live.error = e.message;
    pushMessage('office', `✗ ${e.message}`);
    throw Object.assign(e, { code: 502 });
  } finally {
    live.busy = false;
    live.text = '';
    emitCoord();
  }
}

/* ---------- ejecutar una orden (las mismas funciones que usan los botones) ---------- */
const RUNNERS = {
  async sala(a) {
    const s = createSala({ name: a.nombre, key: a.clave, context: a.contexto });
    emitSalas();
    return `Sala «${s.name}» creada.`;
  },
  async encargo(a) {
    const out = await launchOrQueue({
      kind: 'libre',
      text: a.texto,
      title: a.titulo,
      name: a.nombre || undefined,
      sala: a.sala || undefined,
      modelPick: a.modelo || undefined,
      effortPick: a.esfuerzo || undefined,
      queue: true,
      origin: 'Pedido al coordinador'
    });
    return out.queued ? `«${out.queued.title}» espera en la puerta (${out.position}.º): entra solo al liberarse un escritorio.` : `Lancé a ${out.robot.name}.`;
  },
  async rutina(a) {
    const schedule = a.hora ? { mode: 'daily', time: a.hora, days: a.dias } : { mode: 'every', everyMin: a.cadaMin };
    const rt = await createRoutine({ type: 'agenda', name: a.nombre, text: a.texto, schedule });
    emitRoutines();
    return `Rutina «${rt.name}» creada.`;
  },
  async dormir(a) {
    const cond = await condFrom(a.manual ? { kind: 'manual' } : { kind: 'time', at: a.hasta });
    if (a.sala) {
      await dormirSala(salas.find(s => s.id === a.sala), { cond, text: a.mensaje });
      return 'La sala se fue a dormir.';
    }
    const out = await requestDormir(robots.get(a.robot), { cond, text: a.mensaje });
    return out.mode === 'al-cerrar-turno' ? `${a.robot} se irá a dormir al cerrar su turno.` : `${a.robot} se fue a dormir.`;
  },
  async despertar(a) {
    await despertar(findDormido(a.robot), 'lo despertó el coordinador', a.mensaje);
    return `${a.robot} despertó.`;
  },
  async 'modelo-robot'(a) {
    const out = await setLive(robots.get(a.robot), { modelo: a.modelo, esfuerzo: a.esfuerzo });
    return out.queued ? `${a.robot}: el cambio se aplica al cerrar su turno.` : `${a.robot}: cambio enviado a su consola.`;
  },
  async baja(a) {
    await removeRobot(robots.get(a.robot), 'dado de baja');
    return `${a.robot} dado de baja.`;
  }
};
function findAction(id) {
  for (const m of data.messages) {
    const a = (m.actions || []).find(x => x.id === id);
    if (a) return a;
  }
  return null;
}
// Validates an action against the office as it is now and runs it; throws with a readable message when it cannot.
async function runAction(raw) {
  const v = validateAction(raw, actionCtx());
  if (!v.ok) throw new Error(v.error);
  return RUNNERS[v.action.tipo](v.action);
}
// decision: 'hacer' | 'cancelar'. It is checked again against the office as it is now (a robot may have left since).
async function decide(id, decision) {
  const a = findAction(id);
  if (!a) throw Object.assign(new Error('Esa orden ya no está.'), { code: 404 });
  if (a.status !== 'pendiente') throw Object.assign(new Error('Esa orden ya se resolvió.'), { code: 409 });
  if (!['hacer', 'cancelar'].includes(decision)) throw Object.assign(new Error('La decisión es hacer o cancelar.'), { code: 400 });
  if (decision === 'cancelar') {
    a.status = 'cancelada';
    pushMessage('office', `Cancelaste: ${a.summary}.`);
    emitCoord();
    return a.status;
  }
  try {
    a.result = await runAction(a.data);
    a.status = 'hecha';
    pushMessage('office', `✓ ${a.result}`);
  } catch (e) {
    a.status = 'error';
    a.result = trunc(e.stderr || e.message, 300);
    pushMessage('office', `✗ ${a.summary}: ${a.result}`);
  }
  emitCoord();
  return a.status;
}

/* ---------- para el edificio: estado sin modelo y órdenes ya confirmadas ---------- */
// The building coordinator (daemon/lib/coordinador-edificio.mjs) reads this office through two routes. Neither calls the
// model: `estado` is the same compact summary the office coordinator would send, and `ejecutar` runs an action the boss
// already confirmed in the building, with the same checks as «Hacer» here.
const SUMMARY_MIN = 400;
function buildingState(question, cap) {
  const limit = Math.min(STATE_CAP, Math.max(SUMMARY_MIN, Number(cap) || STATE_CAP));
  return { office: officeName, text: summarizeState(stateInput(), question, limit), ctx: actionCtx() };
}
// Runs a confirmed action and leaves a note in this office's coordinator conversation, so its next answer knows.
async function runFromBuilding(raw) {
  const v = validateAction(raw, actionCtx());
  if (!v.ok) throw Object.assign(new Error(v.error), { code: 400 });
  try {
    const result = await RUNNERS[v.action.tipo](v.action);
    pushMessage('office', `Desde el edificio · ✓ ${result}`);
    emitCoord();
    return result;
  } catch (e) {
    const why = trunc(e.stderr || e.message, 300);
    pushMessage('office', `Desde el edificio · ✗ ${v.action.summary}: ${why}`);
    emitCoord();
    throw Object.assign(new Error(why), { code: 500 });
  }
}

function clear() {
  if (live.busy) throw Object.assign(new Error('Espera a que termine de responder.'), { code: 409 });
  data.since = data.messages.length;
  save();
  emitCoord();
}
// model and effort are optional in one call: the page changes either one. '' effort = Claude Code's own.
function setChoice(body) {
  if (body.model !== undefined) {
    const model = normModelActive(body.model);
    if (!model) throw Object.assign(new Error(`Modelo desconocido: usa ${modelsOf(activeAccount()).map(m => m.value).join(', ')}.`), { code: 400 });
    data.model = model;
  }
  if (body.effort !== undefined) {
    const effort = normEffort(body.effort);
    if (String(body.effort).trim() && !effort) throw Object.assign(new Error(`Esfuerzo desconocido: usa ${EFFORTS.join(', ')}.`), { code: 400 });
    data.effort = effort;
  }
  save();
  emitCoord();
}

/* ---------- rutas ---------- */
async function coordApi(req, res, url, parts) {
  if (parts[0] !== 'api' || parts[1] !== 'coordinador') return false;
  const fail = e => send(res, e.code || 400, { error: e.message });
  try {
    if (req.method === 'GET' && !parts[2]) return send(res, 200, coordView());
    if (req.method === 'GET' && parts[2] === 'estado') {
      return send(res, 200, buildingState(url.searchParams.get('q') || '', url.searchParams.get('cap')));
    }
    if (req.method === 'POST' && parts[2] === 'ejecutar') {
      if (req.headers[BUILDING_HEADER] !== BUILDING_VALUE) return send(res, 403, { error: 'Solo el edificio puede mandar órdenes por aquí.' });
      return send(res, 200, { ok: true, result: await runFromBuilding((await readBody(req)).action) });
    }
    if (req.method === 'POST' && parts[2] === 'mensaje') {
      const out = await ask((await readBody(req)).text);
      return send(res, 200, { ok: true, text: out.reply.text, actions: out.actions, usage: out.usage });
    }
    if (req.method === 'POST' && parts[2] === 'limpiar') {
      clear();
      return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && parts[2] === 'modelo') {
      setChoice(await readBody(req));
      return send(res, 200, { ok: true, model: modelNow(), effort: effortNow() });
    }
    if (req.method === 'POST' && parts[2] === 'accion' && parts[3]) {
      const status = await decide(parts[3], (await readBody(req)).decision);
      return send(res, 200, { ok: status !== 'error', status, result: findAction(parts[3])?.result || '' });
    }
  } catch (e) {
    return fail(e);
  }
  return false;
}

export { coordApi, coordView };
