// Oficina de Agentes · coordinador (lógica pura, sin tocar la oficina ni el disco).
// Parte de daemon/lib/coordinador.mjs, que arma el estado real, llama a claude y ejecuta las acciones.
// Aquí: el resumen compacto del estado, el recorte del historial y el parseo y validación del bloque ```accion```.
// Solo importa lo puro de modelos-puro.mjs, así las pruebas unitarias lo cargan suelto.
import { BASE_MODELS, EFFORTS } from './modelos-puro.mjs';

const STATE_CAP = 6000;
const HISTORY_EXCHANGES = 6;
const HISTORY_CAP = 3000;
const MAX_ACTIONS = 3;
// The building coordinator joins the summaries of every office under this total (about 2k tokens).
const BUILDING_CAP = 8000;
const OFFICE_CAP_MIN = 1200;
// Header an office requires on POST /api/coordinador/ejecutar: only the building sends it (a foreign page cannot set it).
const BUILDING_HEADER = 'x-office-building';
const BUILDING_VALUE = 'coordinador-edificio';
// Names that mean «the coordinator»: no action may target them (it cannot sleep, be dismissed or be launched).
const COORD_NAMES = new Set(['coordinador', 'coordinator', 'coord']);
const DEFAULT_MODEL = 'haiku';
const TICKET_RE = /\b[A-Za-z][A-Za-z0-9]+-\d+\b/g;
const NAME_RE = /^[a-z0-9-]{1,20}$/;

const clip = (s, n) => {
  const t = String(s ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};
const hhmm = ms => {
  const d = new Date(ms);
  return Number.isFinite(d.getTime()) ? `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}` : '?';
};
const dayHm = ms => {
  const d = new Date(ms);
  return Number.isFinite(d.getTime()) ? `${d.getDate()}/${d.getMonth() + 1} ${hhmm(ms)}` : '?';
};
const isCoordName = n => COORD_NAMES.has(String(n ?? '').trim().toLowerCase());

/* ---------- estado compacto ---------- */

// Ticket-like codes in a text (QA-142, INT-40), upper-cased and without duplicates.
const codesOf = text => [...new Set((String(text ?? '').match(TICKET_RE) || []).map(c => c.toUpperCase()))];

const STATE_TEXT = { working: 'trabajando', delegating: 'con subagentes', done: 'listo', input: 'te espera', walking: 'llegando', idle: 'en descanso' };

// Why a robot needs attention, in a few words (permission, question, stalled, dead console, quota, file clash).
function robotBlocks(r) {
  const out = [];
  if (r.consoleLost) out.push('consola caída');
  if (r.hold || r.needsPermission) out.push('espera un permiso');
  if (r.ask) out.push('espera tu respuesta a una pregunta');
  if (r.limit) out.push('sin cuota');
  if (r.stalled) out.push(`estancado desde ${hhmm(Date.parse(r.stalled))}`);
  for (const c of r.clashes || []) out.push(`choque en ${clip(c.file, 60)} con ${(c.with || []).join(', ')}`);
  if (r.dormirReq || r.dormirPending) out.push('se irá a dormir');
  return out;
}
const robotWhere = (r, salas) => {
  const id = r.place?.sala;
  if (!id) return r.place?.type === 'room' ? 'cuarto' : '';
  return `sala «${salas.find(s => s.id === id)?.name || id}»`;
};
function robotLine(r, salas, full) {
  const state = r.consoleLost ? 'caído' : STATE_TEXT[r.state] || r.state;
  const head = `- ${r.name} [${state}]${r.title ? ` «${clip(r.title, 60)}»` : ''}`;
  const parts = [robotWhere(r, salas), ...robotBlocks(r)];
  if (r.parent) parts.push(`hijo de ${r.parent}`);
  if (r.reported) parts.push('ya entregó');
  const codes = codesOf(`${r.title} ${r.label} ${r.request?.text || ''}`);
  if (codes.length) parts.push(`tickets ${codes.join(' ')}`);
  if (full) {
    parts.push(`encargo: ${clip(r.request?.text || r.label, 220)}`);
    if (r.activity) parts.push(`hace: ${clip(r.activity, 100)}`);
    if (r.note) parts.push(`nota: ${clip(r.note, 100)}`);
    if (r.docs?.length) parts.push(`documentos: ${r.docs.slice(-5).map(d => clip(d.title || d.path || d, 50)).join('; ')}`);
    if (r.subs?.length) parts.push(`${r.subs.length} subagentes`);
    if (r.modelPick) parts.push(`modelo ${r.modelPick}`);
    if (r.effortPick) parts.push(`esfuerzo ${r.effortPick}`);
  }
  return `${head}${parts.filter(Boolean).length ? ` · ${parts.filter(Boolean).join(' · ')}` : ''}`;
}
function salaLine(s, full) {
  const roster = (s.roster || []).map(e => `${e.name}${e.state ? `(${e.state})` : ''}${e.owner ? '*' : ''}`).join(', ');
  const parts = [s.key, s.asleep ? 'dormida' : '', s.done ? 'terminada' : '', roster ? `miembros: ${roster}` : 'sin miembros'];
  if (s.purpose) parts.push(`propósito: ${clip(s.purpose, full ? 200 : 80)}`);
  if (full) for (const n of (s.thread || []).slice(-2)) parts.push(`hilo: ${clip(n.text, 120)}`);
  return `- ${s.name} (id ${s.id}) · ${parts.filter(Boolean).join(' · ')}`;
}
function routineLine(t) {
  const sch = t.schedule || {};
  const when =
    sch.mode === 'daily' ? `a las ${sch.time}` : sch.mode === 'once' ? `una vez ${dayHm(Date.parse(sch.at))}` : `cada ${sch.everyMin || t.everyMin} min`;
  const next = t.paused ? 'en pausa' : t.nextAt ? `próxima ${dayHm(t.nextAt)}` : '';
  return `- «${clip(t.name, 50)}» (${t.type}) · ${when}${next ? ` · ${next}` : ''}${t.running ? ' · corriendo' : ''}`;
}
const sleeperLine = d => `- ${d.name} · ${d.condText || ''}${d.sala ? ` · sala ${d.sala}` : ''}${d.lastError ? ` · error: ${clip(d.lastError, 80)}` : ''}`;

// Does the question point at this entry (its name or one of its ticket codes)?
function focused(question, name, text) {
  const q = String(question ?? '').toLowerCase();
  if (name && new RegExp(`(^|[^a-z0-9-])${String(name).toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^a-z0-9-])`).test(q)) return true;
  const mine = codesOf(text);
  return codesOf(question).some(c => mine.includes(c));
}

// Cuts a section to the room left: focused entries are kept whole, the rest are shortened and, at the end, dropped.
function fitSection(entries, room) {
  const total = list => list.reduce((n, e) => n + e.text.length + 1, 0);
  let list = entries;
  if (total(list) > room) list = list.map(e => (e.focus ? e : { ...e, text: clip(e.text, 90) }));
  const dropped = [];
  while (total(list) > room && list.some(e => !e.focus)) {
    const i = list.map(e => e.focus).lastIndexOf(false);
    dropped.push(...list.splice(i, 1));
  }
  const lines = list.map(e => e.text);
  if (dropped.length) lines.push(`(+${dropped.length} más, pregunta por uno para ver el detalle)`);
  return lines;
}

// The office state in a few thousand characters, with no tokens spent: robots, salas, routines, sleepers and inbox.
// `state` holds plain copies of the office views; `question` makes the robots, salas and tickets it names come in full.
function summarizeState(state, question = '', cap = STATE_CAP) {
  const { robots = [], salas = [], routines = [], dormidos = [], inbox = [] } = state;
  const now = state.now || Date.now();
  const entries = {
    robots: robots.map(r => {
      const focus = focused(question, r.name, `${r.title} ${r.label} ${r.request?.text || ''}`);
      return { focus, text: robotLine(r, salas, focus) };
    }),
    salas: salas.map(s => {
      const focus = focused(question, s.name, `${s.key} ${s.name}`);
      return { focus, text: salaLine(s, focus) };
    }),
    rutinas: routines.map(t => ({ focus: focused(question, t.name, t.name), text: routineLine(t) })),
    dormidos: dormidos.map(d => ({ focus: focused(question, d.name, d.label), text: sleeperLine(d) }))
  };
  const working = robots.filter(r => ['working', 'delegating'].includes(r.state) && !r.consoleLost).length;
  const fresh = inbox.filter(i => i.status === 'nuevo').length;
  const head = [
    `Oficina «${state.officeName || 'oficina'}» · ${dayHm(now)} · tope ${state.maxRobots ?? '?'} robots · ${working} trabajando · ${robots.length} en la oficina`,
    `Bandeja: ${fresh} documentos nuevos de ${inbox.length}`,
    state.accountsNote || ''
  ].filter(Boolean);
  const titles = { robots: 'ROBOTS', salas: 'SALAS', rutinas: 'RUTINAS', dormidos: 'DORMIDOS' };
  const empty = { robots: 'ninguno', salas: 'ninguna', rutinas: 'ninguna', dormidos: 'nadie duerme' };
  const room = Math.max(400, cap - head.join('\n').length - 80);
  // Robots get the larger share; the other sections split what they need up to their own share.
  const share = { robots: 0.5, salas: 0.2, rutinas: 0.15, dormidos: 0.15 };
  const out = [...head];
  for (const k of Object.keys(entries)) {
    out.push(`${titles[k]} (${entries[k].length})`);
    out.push(...(entries[k].length ? fitSection(entries[k], Math.floor(room * share[k])) : [`- ${empty[k]}`]));
  }
  const text = out.join('\n');
  return text.length > cap ? `${text.slice(0, cap - 1)}…` : text;
}

/* ---------- historial ---------- */

// One message of the stored conversation as the text sent to the model: {role: 'user'|'assistant'|'office', text, actions?}.
function messageText(m) {
  if (m.role === 'user') return `Tú: ${m.text}`;
  if (m.role === 'office') return `Oficina: ${m.text}`;
  const acts = (m.actions || []).map(a => `\n  (orden propuesta: ${a.summary} · ${a.status})`).join('');
  return `Coordinador: ${m.text}${acts}`;
}
// The last `exchanges` exchanges (a user message and what followed it), newest kept first when the cap is hit.
function trimHistory(messages, { exchanges = HISTORY_EXCHANGES, cap = HISTORY_CAP } = {}) {
  const starts = [];
  messages.forEach((m, i) => {
    if (m.role === 'user') starts.push(i);
  });
  const from = starts.length > exchanges ? starts[starts.length - exchanges] : 0;
  const lines = messages.slice(from).map(messageText);
  let total = 0;
  const kept = [];
  for (let i = lines.length - 1; i >= 0; i--) {
    const room = cap - total;
    if (room <= 0) break;
    kept.unshift(lines[i].length > room ? `…${lines[i].slice(lines[i].length - room + 1)}` : lines[i]);
    total += lines[i].length + 1;
  }
  return kept.join('\n');
}
// True when the history that would travel hits its cap: time to suggest «Limpiar contexto».
function historyIsBig(messages, opts = {}) {
  const cap = opts.cap ?? HISTORY_CAP;
  return messages.map(messageText).join('\n').length > cap * 1.5;
}

// What goes after the system prompt: short history, one state (the current one) and the question.
// `label` is the title of the state block (the building coordinator sends «Estado del edificio ahora»).
// `models` (values the account offers) go in the state block so the prompt never hardcodes them.
function buildPrompt({ history, state, question, label = 'Estado de la oficina ahora', models }) {
  const avail = models?.length ? `\nModelos disponibles para los encargos: ${models.join(', ')}. Esfuerzos: ${EFFORTS.join(', ')}. Fable (si está) es para casos especiales y mucho más caro: solo si el mensaje nuevo lo pide; el esfuerzo max, igual.` : '';
  return [history ? `[Conversación reciente]\n${history}` : '', `[${label}]\n${state}${avail}`, `[Mensaje nuevo]\n${question}`]
    .filter(Boolean)
    .join('\n\n');
}

/* ---------- acciones ---------- */

const ACTION_BLOCK = /```accion[ \t]*\r?\n([\s\S]*?)```/g;
// Splits the model reply into its text and the action blocks (parsed JSON). A block that is not JSON is reported, not run.
function parseReply(reply) {
  const raw = String(reply ?? '');
  const actions = [];
  const errors = [];
  for (const m of raw.matchAll(ACTION_BLOCK)) {
    try {
      const j = JSON.parse(m[1]);
      if (j && typeof j === 'object' && !Array.isArray(j)) actions.push(j);
      else errors.push('Una orden no era un objeto JSON.');
    } catch {
      errors.push('Una orden no se pudo leer (JSON inválido).');
    }
  }
  const text = raw.replace(ACTION_BLOCK, '').replace(/\n{3,}/g, '\n\n').trim();
  if (actions.length > MAX_ACTIONS) errors.push(`Solo se aceptan ${MAX_ACTIONS} órdenes por respuesta: ignoré el resto.`);
  return { text, actions: actions.slice(0, MAX_ACTIONS), errors };
}

// Soft rule: Fable (special cases, much more expensive) and effort `max` only when the boss asked for them in his message.
// Returns the action without the choices he did not ask for, plus a note per removed choice.
function softenAction(raw, question) {
  if (!['encargo', 'modelo-robot'].includes(String(raw?.tipo ?? '').toLowerCase())) return { action: raw, notes: [] };
  const q = String(question ?? '');
  const action = { ...raw };
  const notes = [];
  if (/fable/i.test(String(action.modelo ?? '')) && !/fable/i.test(q)) {
    delete action.modelo;
    notes.push('Quité Fable de la orden: es para casos especiales y no lo pediste. El robot usará el modelo por defecto.');
  }
  if (String(action.esfuerzo ?? '').trim().toLowerCase() === 'max' && !/\bmax(imo|imum)?\b|máximo/i.test(q)) {
    delete action.esfuerzo;
    notes.push('Quité el esfuerzo máximo de la orden: no lo pediste. El robot usará el esfuerzo por defecto.');
  }
  return { action, notes };
}

const str = (v, n) => clip(v, n);
const reqStr = (v, what, n) => {
  const s = str(v, n);
  if (!s) throw new Error(`Falta ${what}.`);
  return s;
};
const keepText = (v, n) => String(v ?? '').trim().slice(0, n);
const guardCoord = (...names) => {
  if (names.some(isCoordName)) throw new Error('El coordinador no puede ser el objetivo de una orden: no se manda a dormir, no se da de baja ni se lanza.');
};
function robotRef(v, ctx, what = 'robot') {
  const name = String(v ?? '').trim().toLowerCase();
  if (!name) throw new Error(`Falta el ${what}.`);
  guardCoord(name);
  if (!ctx.robots.includes(name)) throw new Error(`No hay un robot llamado ${name}.`);
  return name;
}
function salaRef(v, ctx) {
  const key = String(v ?? '').trim();
  const s = (ctx.salas || []).find(x => x.id === key) || (ctx.salas || []).find(x => x.name.toLowerCase() === key.toLowerCase());
  if (!s) throw new Error(`No hay una sala «${key}».`);
  return s;
}

const BUILD = {
  sala(a) {
    const nombre = reqStr(a.nombre, 'el nombre de la sala', 60);
    guardCoord(nombre);
    const clave = String(a.clave ?? '').trim().toUpperCase();
    if (clave && !/^[A-Z][A-Z0-9]+-\d+$/.test(clave)) throw new Error('Clave de ticket inválida, ej. QA-142.');
    return { nombre, clave, contexto: keepText(a.contexto, 4000), summary: `Crear la sala «${nombre}»${clave ? ` (${clave})` : ''}` };
  },
  encargo(a, ctx) {
    const texto = reqStr(keepText(a.texto, 6000), 'qué debe hacer el robot', 6000);
    const nombre = String(a.nombre ?? '').trim().toLowerCase();
    guardCoord(nombre);
    if (nombre && !NAME_RE.test(nombre)) throw new Error('Nombre inválido: minúsculas, números y guiones (máx. 20).');
    if (nombre && ctx.robots.includes(nombre)) throw new Error(`Ya existe un robot llamado ${nombre}.`);
    const modelo = String(a.modelo ?? '').trim().toLowerCase();
    const models = ctx.models?.length ? ctx.models : BASE_MODELS.map(m => m.value);
    if (modelo && !models.includes(modelo)) throw new Error(`Modelo desconocido: usa ${models.join(', ')}.`);
    const esfuerzo = String(a.esfuerzo ?? '').trim().toLowerCase();
    if (esfuerzo && !EFFORTS.includes(esfuerzo)) throw new Error(`Esfuerzo desconocido: usa ${EFFORTS.join(', ')}.`);
    const sala = a.sala ? salaRef(a.sala, ctx) : null;
    const titulo = str(a.titulo, 60) || str(texto, 60);
    const full = ctx.active >= ctx.maxRobots;
    const extra = [sala ? `en la sala «${sala.name}»` : '', modelo ? `con ${modelo}` : '', esfuerzo ? `esfuerzo ${esfuerzo}` : '', full ? `la oficina está llena (${ctx.maxRobots}): esperará en la puerta` : '']
      .filter(Boolean)
      .join(' · ');
    return { titulo, texto, nombre, modelo, esfuerzo, sala: sala?.id || '', summary: `Lanzar un robot: «${titulo}»${extra ? ` · ${extra}` : ''}` };
  },
  rutina(a) {
    const texto = reqStr(keepText(a.texto, 6000), 'las instrucciones de la rutina', 6000);
    const nombre = str(a.nombre, 60) || str(texto, 40);
    guardCoord(nombre);
    const every = Number(a.cadaMin);
    const out = { nombre, texto };
    if (a.hora) {
      if (!/^\d{1,2}:\d{2}$/.test(String(a.hora))) throw new Error('Hora inválida: usa HH:MM, ej. 08:00.');
      const dias = (Array.isArray(a.dias) && a.dias.length ? a.dias : [1, 2, 3, 4, 5]).map(Number);
      if (dias.some(d => !Number.isInteger(d) || d < 0 || d > 6)) throw new Error('Los días van de 0 (domingo) a 6 (sábado).');
      out.hora = String(a.hora).padStart(5, '0');
      out.dias = dias;
      out.summary = `Crear la rutina «${nombre}» · a las ${out.hora}`;
    } else {
      if (!Number.isFinite(every) || every < 1 || every > 1440) throw new Error('Indica cadaMin (1 a 1440) o hora y dias.');
      out.cadaMin = every;
      out.summary = `Crear la rutina «${nombre}» · cada ${every} min`;
    }
    return out;
  },
  dormir(a, ctx) {
    if (!a.robot === !a.sala) throw new Error('Indica un robot o una sala, no los dos.');
    const hasta = String(a.hasta ?? '').trim();
    if (!a.manual && !hasta) throw new Error('Indica hasta cuándo (hasta) o manual: true.');
    if (hasta && !/^\d{1,2}:\d{2}$/.test(hasta) && !Number.isFinite(Date.parse(hasta.replace(' ', 'T')))) throw new Error('Fecha inválida: usa HH:MM o AAAA-MM-DD HH:MM.');
    const out = { hasta: a.manual ? '' : hasta, manual: !!a.manual, mensaje: keepText(a.mensaje, 2000) };
    if (a.robot) out.robot = robotRef(a.robot, ctx);
    else {
      guardCoord(a.sala);
      out.sala = salaRef(a.sala, ctx).id;
    }
    const who = out.robot ? out.robot : `la sala «${salaRef(out.sala, ctx).name}»`;
    return { ...out, summary: `Mandar a dormir a ${who} · ${out.manual ? 'hasta que tú lo despiertes' : `hasta ${out.hasta}`}` };
  },
  despertar(a, ctx) {
    const robot = String(a.robot ?? '').trim().toLowerCase();
    guardCoord(robot);
    if (!(ctx.dormidos || []).includes(robot)) throw new Error(`${robot || 'Ese robot'} no está dormido.`);
    return { robot, mensaje: keepText(a.mensaje, 2000), summary: `Despertar a ${robot}` };
  },
  // Change the model and/or effort of a robot already running (typed into its console; queued while it works).
  'modelo-robot'(a, ctx) {
    const robot = robotRef(a.robot, ctx);
    const modelo = String(a.modelo ?? '').trim().toLowerCase();
    const esfuerzo = String(a.esfuerzo ?? '').trim().toLowerCase();
    if (!modelo && !esfuerzo) throw new Error('Indica un modelo, un esfuerzo o los dos.');
    const models = ctx.models?.length ? ctx.models : BASE_MODELS.map(m => m.value);
    if (modelo && !models.includes(modelo)) throw new Error(`Modelo desconocido: usa ${models.join(', ')}.`);
    if (esfuerzo && !EFFORTS.includes(esfuerzo)) throw new Error(`Esfuerzo desconocido: usa ${EFFORTS.join(', ')}.`);
    const what = [modelo && `modelo ${modelo}`, esfuerzo && `esfuerzo ${esfuerzo}`].filter(Boolean).join(' y ');
    return { robot, modelo, esfuerzo, summary: `Cambiar ${what} de ${robot} (sin relevarlo; si trabaja, al cerrar su turno)` };
  },
  baja(a, ctx) {
    const robot = robotRef(a.robot, ctx);
    return { robot, summary: `Dar de baja a ${robot} (se cierra su consola, sin resumen)` };
  }
};
const ACTION_TYPES = Object.keys(BUILD);

// Checks one action against the office (ctx: { robots: [names], salas: [{id, name}], dormidos: [names], maxRobots, active }).
// Returns { ok: true, action } with the cleaned fields and a one-line summary for the card, or { ok: false, error }.
function validateAction(raw, ctx) {
  try {
    const tipo = String(raw?.tipo ?? '').trim().toLowerCase();
    if (!ACTION_TYPES.includes(tipo)) throw new Error(`Tipo de orden desconocido: «${tipo}». Los válidos: ${ACTION_TYPES.join(', ')}.`);
    return { ok: true, action: { tipo, ...BUILD[tipo](raw, { robots: [], salas: [], dormidos: [], maxRobots: 3, active: 0, ...ctx }) } };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/* ---------- edificio: varias oficinas ---------- */

const OFFICE_RE = /^[a-z0-9][a-z0-9-]{0,29}$/;
const sum = list => list.reduce((n, x) => n + x, 0);

// Does the question point at this office: its name, or a ticket code or robot/sala name that shows in its summary?
function officeFocused(question, name, text = '') {
  if (focused(question, name, text)) return true;
  const inside = [...String(text).matchAll(/^- ([a-z0-9][a-z0-9-]*) [[(·]/gim)].map(m => m[1]);
  return inside.some(n => focused(question, n, ''));
}

// How many characters to ask each office for, so the joined summaries fit `total`: the offices the question names get
// three times the share of the rest. Returns { <office>: cap }.
function allocateCaps(names, question = '', total = BUILDING_CAP) {
  const weight = n => (focused(question, n, '') ? 3 : 1);
  const w = sum(names.map(weight)) || 1;
  return Object.fromEntries(names.map(n => [n, Math.min(STATE_CAP, Math.max(OFFICE_CAP_MIN, Math.floor((total * weight(n)) / w)))]));
}

// Shortens one summary to `room` characters by dropping lines from the end (the first line, with the counts, stays).
function cutLines(text, room) {
  if (text.length <= room) return text;
  const note = '(…recortado: pregunta por esta oficina para ver el resto)';
  const lines = text.split('\n');
  const out = [lines.shift()];
  let used = out[0].length + note.length + 2;
  for (const l of lines) {
    if (used + l.length + 1 > room) break;
    out.push(l);
    used += l.length + 1;
  }
  return [...out, note].join('\n');
}

// Joins the summaries of several offices ([{ name, text, note? }]; no text = stopped or unreachable, `note` says why)
// into one block under `total` characters. Offices the question names keep more; an office that needs less than its
// share gives the rest back to the others.
function mergeSummaries(list, question = '', total = BUILDING_CAP) {
  const parts = list.map(o => ({
    text: o.text || `Oficina «${o.name}»: ${o.note || 'sin estado'}.`,
    weight: o.text && officeFocused(question, o.name, o.text) ? 3 : 1
  }));
  let room = total - 2 * Math.max(0, parts.length - 1);
  let pending = parts;
  while (pending.length) {
    const w = sum(pending.map(p => p.weight));
    const small = pending.filter(p => p.text.length <= (room * p.weight) / w);
    if (!small.length) break;
    for (const p of small) room -= p.text.length;
    pending = pending.filter(p => !small.includes(p));
  }
  const w = sum(pending.map(p => p.weight)) || 1;
  for (const p of pending) p.text = cutLines(p.text, Math.floor((room * p.weight) / w));
  return parts.map(p => p.text).join('\n\n');
}

// Building-only order types: «preguntar» asks the coordinator of one office (the only action that spends a second call).
const BUILDING_BUILD = {
  preguntar(a, office) {
    const texto = reqStr(keepText(a.texto, 1500), 'la pregunta', 1500);
    return { texto, summary: `Preguntarle al coordinador de «${office}»: «${clip(texto, 100)}» (gasta una llamada extra)` };
  }
};
const BUILDING_ACTION_TYPES = [...ACTION_TYPES, ...Object.keys(BUILDING_BUILD)];

function officeRef(v, offices) {
  const name = String(v ?? '')
    .trim()
    .toLowerCase();
  const known = Object.keys(offices);
  if (!name) throw new Error(`Falta la oficina: ¿en qué oficina? Las del edificio: ${known.join(', ') || 'ninguna'}.`);
  if (!OFFICE_RE.test(name) || !known.includes(name)) throw new Error(`No hay una oficina «${name}». Las del edificio: ${known.join(', ') || 'ninguna'}.`);
  if (!offices[name]) throw new Error(`La oficina «${name}» está detenida: enciéndela primero.`);
  return name;
}

// Checks an action of the building coordinator: the `oficina` must exist and be running, and the action is then checked
// with the same rules as in that office (offices: { <name>: validation ctx of validateAction, or null when it is stopped }).
// Returns { ok: true, action } (with `oficina` and a summary that names it) or { ok: false, error }.
function validateBuildingAction(raw, offices) {
  try {
    const tipo = String(raw?.tipo ?? '')
      .trim()
      .toLowerCase();
    if (!BUILDING_ACTION_TYPES.includes(tipo)) throw new Error(`Tipo de orden desconocido: «${tipo}». Los válidos: ${BUILDING_ACTION_TYPES.join(', ')}.`);
    const oficina = officeRef(raw?.oficina, offices);
    if (BUILDING_BUILD[tipo]) return { ok: true, action: { tipo, oficina, ...BUILDING_BUILD[tipo](raw, oficina) } };
    const v = validateAction(raw, offices[oficina]);
    if (!v.ok) throw new Error(`En «${oficina}»: ${v.error}`);
    return { ok: true, action: { ...v.action, oficina, summary: `En «${oficina}»: ${v.action.summary}` } };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

export {
  allocateCaps,
  BUILDING_ACTION_TYPES,
  BUILDING_CAP,
  BUILDING_HEADER,
  BUILDING_VALUE,
  mergeSummaries,
  officeFocused,
  validateBuildingAction,
  ACTION_TYPES,
  buildPrompt,
  codesOf,
  COORD_NAMES,
  HISTORY_CAP,
  historyIsBig,
  isCoordName,
  DEFAULT_MODEL,
  parseReply,
  softenAction,
  STATE_CAP,
  summarizeState,
  trimHistory,
  validateAction
};

/* ---------- stream-json de claude -p ---------- */

// One line of `--output-format stream-json`: { delta } for a streamed piece of text, { text } for a whole assistant message
// and { result } for the end of the call (text, tokens, cost, error). Anything else is null.
function streamEvent(line) {
  let j;
  try {
    j = JSON.parse(line);
  } catch {
    return null;
  }
  if (j?.type === 'stream_event' && j.event?.type === 'content_block_delta' && j.event.delta?.type === 'text_delta') return { delta: j.event.delta.text || '' };
  if (j?.type === 'assistant' && Array.isArray(j.message?.content)) {
    const text = j.message.content.filter(c => c.type === 'text').map(c => c.text).join('');
    return text ? { text } : null;
  }
  if (j?.type === 'result') {
    const u = j.usage || {};
    return {
      result: {
        text: typeof j.result === 'string' ? j.result : '',
        error: j.is_error || (j.subtype && j.subtype !== 'success') ? String(j.result || j.subtype || 'error') : '',
        in: Number(u.input_tokens) || 0,
        out: Number(u.output_tokens) || 0,
        cacheRead: Number(u.cache_read_input_tokens) || 0,
        cacheWrite: Number(u.cache_creation_input_tokens) || 0,
        usd: Number(j.total_cost_usd) || 0
      }
    };
  }
  return null;
}
export { streamEvent };
