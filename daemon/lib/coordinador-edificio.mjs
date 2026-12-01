// Oficina de Agentes · coordinador del edificio: el coordinador de oficina, pero para todas las oficinas a la vez.
// Vive en el servidor del edificio (bin/office.mjs lobby), no en una oficina. Cada mensaje es UNA llamada `claude -p`
// (daemon/lib/claude-llamada.mjs, la misma del coordinador de oficina). Para responder no habla con los coordinadores de las
// oficinas: pide a cada daemon su resumen sin modelo (GET /api/coordinador/estado) y los junta en un solo estado.
// Una orden nunca se ejecuta sola: llega como tarjeta y «Hacer» la manda a la oficina de destino (POST
// /api/coordinador/ejecutar), que la valida con sus reglas y deja un aviso en la conversación de su coordinador.
// «Preguntar a <oficina>» es la única tarjeta que gasta una segunda llamada (la del coordinador de esa oficina).
// No importa base.mjs (que arranca el daemon): solo cuentas, la lógica pura y la llamada a claude.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { modelArgs, runClaude } from './claude-llamada.mjs';
import { accountOf, activeAccount, normAccount } from './cuentas.mjs';
import { EFFORTS, modelsOf, normEffort, normModelActive } from './modelos.mjs';
import {
  allocateCaps,
  BUILDING_CAP,
  BUILDING_HEADER,
  BUILDING_VALUE,
  buildPrompt,
  historyIsBig,
  DEFAULT_MODEL,
  mergeSummaries,
  parseReply,
  softenAction,
  trimHistory,
  validateBuildingAction
} from './coordinador-puro.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PROMPT = path.join(ROOT, 'coordinador', 'prompt.md');
const PROMPT_BUILDING = path.join(ROOT, 'coordinador', 'prompt-edificio.md');
const TIMEOUT_MS = Number(process.env.OFFICE_COORD_TIMEOUT_MS) || 120000;
const OFFICE_TIMEOUT_MS = 5000; // reading the state of an office
const ASK_TIMEOUT_MS = TIMEOUT_MS + 10000; // «Preguntar a <oficina>»: the office coordinator makes its own call
const KEEP_MESSAGES = 400;
const SHOW_MESSAGES = 120;
const KEEP_CALLS = 50;
const QUESTION_MAX = 4000;
const now = () => new Date().toISOString();
const fail = (message, code) => Object.assign(new Error(message), { code });
const clip = (s, n) => {
  const t = String(s ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

// home: the building folder (AGENT_OFFICE_HOME); the conversation lives in <home>/edificio/coordinador.json.
// offices(): [{ name, port, running }] as the lobby knows them. bin: the claude to run (tests pass a fake).
function createBuildingCoordinator({ home, offices, bin = process.env.OFFICE_COORD_BIN || process.env.OFFICE_CLAUDE_BIN || 'claude' }) {
  const dir = path.join(home, 'edificio');
  const file = path.join(dir, 'coordinador.json');

  /* ---------- datos ---------- */
  // messages: { id, role: 'user'|'assistant'|'office', text, at, actions?: [{ id, tipo, oficina, summary, status, data, result }] }.
  // since: index of the first message that still counts as context.
  const load = () => {
    const empty = {
      model: DEFAULT_MODEL,
      effort: '',
      messages: [],
      since: 0,
      calls: [],
      totals: { calls: 0, in: 0, out: 0, cacheRead: 0, cacheWrite: 0, usd: 0 }
    };
    try {
      const j = JSON.parse(fs.readFileSync(file, 'utf8'));
      return { ...empty, ...j, totals: { ...empty.totals, ...(j.totals || {}) } };
    } catch {
      return empty;
    }
  };
  const data = load();
  // The saved choice is checked against the active account's list on every use; one that is gone falls back to the default.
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
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(data, null, 2)}\n`);
      fs.renameSync(`${file}.tmp`, file);
    } catch {
      /* sin disco: la conversación vive en memoria */
    }
  };
  const contextMessages = () => data.messages.slice(data.since);
  const pushMessage = (role, text, extra = {}) => {
    const m = { id: crypto.randomBytes(4).toString('hex'), role, text, at: now(), ...extra };
    data.messages.push(m);
    save();
    return m;
  };
  const view = () => ({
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
    offices: offices().map(o => ({ name: o.name, running: !!o.running })),
    messages: data.messages
      .map((m, i) => ({ ...m, old: i < data.since }))
      .slice(-SHOW_MESSAGES)
      .map(({ actions, ...m }) => (actions ? { ...m, actions: actions.map(({ data: _d, ...a }) => a) } : m))
  });

  /* ---------- hablar con una oficina ---------- */
  const callOffice = async (o, method, route, { body, headers = {}, timeout = OFFICE_TIMEOUT_MS } = {}) => {
    let res;
    try {
      res = await fetch(`http://127.0.0.1:${o.port}${route}`, {
        method,
        headers: { 'Content-Type': 'application/json', ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeout)
      });
    } catch (e) {
      throw fail(
        `La oficina «${o.name}» no respondió (${e.name === 'TimeoutError' ? 'tardó demasiado' : e.cause?.code || e.message}).`,
        502
      );
    }
    const json = await res.json().catch(() => ({}));
    if (!res.ok)
      throw fail(json.error || json.result || `La oficina «${o.name}» respondió ${res.status}.`, res.status === 403 ? 502 : res.status);
    return json;
  };
  // An office shows the name its owner gave it (config.name), which can differ from its id in the building; actions use the
  // id, so the summary's first line says the id and, when different, how the office calls itself.
  const named = (text, id) =>
    String(text ?? '').replace(/^Oficina «([^»]*)»/, (_, shown) =>
      !shown || shown.toLowerCase() === id || shown === 'oficina' ? `Oficina «${id}»` : `Oficina «${id}» (se muestra como «${shown}»)`
    );
  // The state of every office, with no model: [{ name, text, ctx, note }] (no text = stopped or unreachable).
  const readStates = async question => {
    const list = offices();
    const caps = allocateCaps(
      list.filter(o => o.running).map(o => o.name),
      question
    );
    return Promise.all(
      list.map(async o => {
        if (!o.running) return { name: o.name, text: '', ctx: null, note: 'está detenida (sin estado)' };
        try {
          const j = await callOffice(o, 'GET', `/api/coordinador/estado?q=${encodeURIComponent(question)}&cap=${caps[o.name]}`);
          return { name: o.name, text: named(j.text, o.name), ctx: j.ctx || null, note: j.text ? '' : 'no devolvió estado' };
        } catch (e) {
          return { name: o.name, text: '', ctx: null, note: e.message.replace(/^La oficina «[^»]*» /, '') };
        }
      })
    );
  };
  const buildingState = (states, question) => {
    const running = states.filter(s => s.text).length;
    const head = `Edificio · ${states.length} oficinas (${running} en marcha) · ${new Date().toTimeString().slice(0, 5)}`;
    return `${head}\n\n${mergeSummaries(states, question, BUILDING_CAP)}`;
  };

  /* ---------- la llamada a claude ---------- */
  const claudeArgs = prompt => [
    '-p',
    '--no-session-persistence',
    ...modelArgs(modelNow(), effortNow()),
    '--system-prompt-file',
    PROMPT,
    '--append-system-prompt',
    fs.readFileSync(PROMPT_BUILDING, 'utf8'),
    '--tools',
    '',
    '--strict-mcp-config',
    '--setting-sources',
    '',
    '--output-format',
    'stream-json',
    '--verbose',
    '--include-partial-messages',
    prompt
  ];
  // The active account (shared by the whole building: it lives in <home>/cuenta-activa.json); never the API key.
  const claudeEnv = () => {
    const env = { ...process.env };
    delete env.ANTHROPIC_API_KEY;
    const id = activeAccount();
    const acc = normAccount(id) ? accountOf(id) : null;
    if (acc) env.CLAUDE_CONFIG_DIR = acc.dir;
    else delete env.CLAUDE_CONFIG_DIR;
    return env;
  };
  const callClaude = prompt => {
    fs.mkdirSync(dir, { recursive: true });
    return runClaude({
      bin,
      args: claudeArgs(prompt),
      cwd: dir,
      env: claudeEnv(),
      timeoutMs: TIMEOUT_MS,
      onText: text => {
        live.text = text;
      }
    });
  };
  const addUsage = u => {
    data.calls.push({ at: now(), model: modelNow(), in: u.in, out: u.out, cacheRead: u.cacheRead, cacheWrite: u.cacheWrite, usd: u.usd });
    if (data.calls.length > KEEP_CALLS) data.calls.splice(0, data.calls.length - KEEP_CALLS);
    for (const k of ['in', 'out', 'cacheRead', 'cacheWrite', 'usd']) data.totals[k] += u[k] || 0;
    data.totals.calls++;
  };

  // The reply as a message: its text plus one card per valid action (checked against the office states it was answered with).
  const replyMessage = (reply, states, question) => {
    const parsed = parseReply(reply);
    const ctxs = Object.fromEntries(states.map(s => [s.name, s.text ? s.ctx || {} : null]));
    const actions = [];
    const problems = [...parsed.errors];
    for (const proposed of parsed.actions) {
      const { action: raw, notes } = softenAction(proposed, question);
      problems.push(...notes);
      const v = validateBuildingAction(raw, ctxs);
      if (v.ok)
        actions.push({
          id: crypto.randomBytes(4).toString('hex'),
          tipo: v.action.tipo,
          oficina: v.action.oficina,
          summary: v.action.summary,
          status: 'pendiente',
          data: v.action
        });
      else problems.push(`Descarté una orden: ${v.error}`);
    }
    return { text: parsed.text || (actions.length ? 'Esto es lo que propongo:' : ''), actions, problems };
  };

  async function ask(question) {
    const q = String(question ?? '')
      .trim()
      .slice(0, QUESTION_MAX);
    if (!q) throw fail('Escribe tu pregunta.', 400);
    if (live.busy) throw fail('Sigo pensando en tu mensaje anterior: espera a que responda.', 409);
    live.busy = true;
    live.text = '';
    live.error = '';
    const history = trimHistory(contextMessages());
    const user = pushMessage('user', q);
    try {
      const states = await readStates(q);
      const prompt = buildPrompt({
        history,
        state: buildingState(states, q),
        question: q,
        label: 'Estado del edificio ahora',
        models: modelsOf(activeAccount()).map(m => m.value)
      });
      const { text, usage } = await callClaude(prompt);
      addUsage(usage);
      const r = replyMessage(text, states, q);
      const reply = pushMessage('assistant', r.text || '(sin respuesta)', r.actions.length ? { actions: r.actions } : {});
      for (const p of r.problems) pushMessage('office', `✗ ${p}`);
      return { user, reply, actions: r.actions.map(({ data: _d, ...a }) => a), usage };
    } catch (e) {
      live.error = e.message;
      pushMessage('office', `✗ ${e.message}`);
      throw Object.assign(e, { code: e.code || 502 });
    } finally {
      live.busy = false;
      live.text = '';
    }
  }

  /* ---------- ejecutar una orden en su oficina ---------- */
  const findAction = id => {
    for (const m of data.messages) {
      const a = (m.actions || []).find(x => x.id === id);
      if (a) return a;
    }
    return null;
  };
  // «Hacer»: the office validates the order again with its own rules, runs it and leaves its note; «Preguntar» asks its coordinator.
  const run = async a => {
    const o = offices().find(x => x.name === a.data.oficina);
    if (!o) throw fail(`Ya no existe la oficina «${a.data.oficina}».`, 404);
    if (!o.running) throw fail(`La oficina «${o.name}» está detenida.`, 409);
    if (a.tipo === 'preguntar') {
      const j = await callOffice(o, 'POST', '/api/coordinador/mensaje', {
        body: { text: `(Desde el edificio) ${a.data.texto}` },
        timeout: ASK_TIMEOUT_MS
      });
      const more = (j.actions || []).length ? `\n(Propuso ${j.actions.length} orden(es): confírmalas en la oficina «${o.name}».)` : '';
      return `Coordinador de «${o.name}»: ${clip(j.text, 1500)}${more}`;
    }
    const { oficina: _o, summary: _s, ...raw } = a.data;
    const j = await callOffice(o, 'POST', '/api/coordinador/ejecutar', {
      body: { action: raw },
      headers: { [BUILDING_HEADER]: BUILDING_VALUE }
    });
    return `En «${o.name}»: ${j.result}`;
  };
  async function decide(id, decision) {
    const a = findAction(id);
    if (!a) throw fail('Esa orden ya no está.', 404);
    if (a.status !== 'pendiente') throw fail('Esa orden ya se resolvió.', 409);
    if (!['hacer', 'cancelar'].includes(decision)) throw fail('La decisión es hacer o cancelar.', 400);
    if (decision === 'cancelar') {
      a.status = 'cancelada';
      pushMessage('office', `Cancelaste: ${a.summary}.`);
      return a.status;
    }
    a.status = 'ejecutando';
    try {
      a.result = await run(a);
      a.status = 'hecha';
      pushMessage('office', `✓ ${a.result}`);
    } catch (e) {
      a.status = 'error';
      a.result = clip(e.message, 300);
      pushMessage('office', `✗ ${a.summary}: ${a.result}`);
    }
    save();
    return a.status;
  }

  const clear = () => {
    if (live.busy) throw fail('Espera a que termine de responder.', 409);
    data.since = data.messages.length;
    save();
  };
  // model and effort are optional in one call; '' effort = Claude Code's own.
  const setChoice = body => {
    if (body.model !== undefined) {
      const model = normModelActive(body.model);
      if (!model)
        throw fail(
          `Modelo desconocido: usa ${modelsOf(activeAccount())
            .map(m => m.value)
            .join(', ')}.`,
          400
        );
      data.model = model;
    }
    if (body.effort !== undefined) {
      const effort = normEffort(body.effort);
      if (String(body.effort).trim() && !effort) throw fail(`Esfuerzo desconocido: usa ${EFFORTS.join(', ')}.`, 400);
      data.effort = effort;
    }
    save();
  };

  /* ---------- rutas: /api/edificio/coordinador/* ---------- */
  // `io` = { readBody, send } of the lobby (its send returns nothing, so every answer here returns true by hand).
  async function api(req, res, parts, io) {
    const send = (r, code, obj) => {
      io.send(r, code, obj);
      return true;
    };
    const readBody = io.readBody;
    if (parts[0] !== 'api' || parts[1] !== 'edificio' || parts[2] !== 'coordinador') return false;
    try {
      if (req.method === 'GET' && !parts[3]) return send(res, 200, view());
      if (req.method === 'POST' && parts[3] === 'mensaje') {
        const out = await ask((await readBody(req)).text);
        return send(res, 200, { ok: true, text: out.reply.text, actions: out.actions, usage: out.usage });
      }
      if (req.method === 'POST' && parts[3] === 'limpiar') {
        clear();
        return send(res, 200, { ok: true });
      }
      if (req.method === 'POST' && parts[3] === 'modelo') {
        setChoice(await readBody(req));
        return send(res, 200, { ok: true, model: modelNow(), effort: effortNow() });
      }
      if (req.method === 'POST' && parts[3] === 'accion' && parts[4]) {
        const status = await decide(parts[4], (await readBody(req)).decision);
        return send(res, 200, { ok: status !== 'error', status, result: findAction(parts[4])?.result || '' });
      }
    } catch (e) {
      return send(res, e.code || 400, { error: e.message });
    }
    return false;
  }

  return { api, view, ask, decide, clear };
}

export { createBuildingCoordinator };
