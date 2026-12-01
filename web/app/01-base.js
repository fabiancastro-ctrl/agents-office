// Under the building the page lives at /o/<office>/ (a reverse proxy in the lobby strips that prefix) and at its own port it
// lives at /. Approach: the page learns the prefix from its own location (no header, no templating in the daemon, so the
// same bytes work in both places), the static tags in index.html are relative (`style.css`, `app.js`), and everything in
// this bundle that talks to the daemon goes through the shadowed `fetch` / `EventSource` below, which prefix any absolute
// path ("/api/..."). A new `fetch('/api/x')` or `api('GET', '/api/x')` therefore works in both places without thinking
// about it; only plain markup (<a href="/api/…">, window.open) must call `rebase()` by hand, and a unit test watches that.
// rebase-pure:start
const OFFICE_PREFIX = (location.pathname.match(/^\/o\/[a-z0-9][a-z0-9-]*(?=\/)/) || [''])[0]; // '' standalone, '/o/nr' in the building
const IN_BUILDING = !!OFFICE_PREFIX;
const OFFICE_KEY = IN_BUILDING ? OFFICE_PREFIX.slice(3) : ''; // registry name of this office, '' standalone
const rebase = u => (typeof u === 'string' && u[0] === '/' && u[1] !== '/' ? OFFICE_PREFIX + u : u);
// rebase-pure:end
const fetch = (u, o) => window.fetch(typeof u === 'string' ? rebase(u) : u, o);
const EventSource = class extends window.EventSource {
  constructor(u, o) {
    super(rebase(u), o);
  }
};
const $ = (s, r = document) => r.querySelector(s);
const MAP = $('#map'),
  PANEL = $('#panel');
// Despachador de clics del panel: un solo listener sobre PANEL. onClick(selector, (el, e) => …) registra un manejador que
// corre cuando el clic cae dentro de `selector` (el = e.target.closest(selector)). Cada manejador es independiente y corren
// todos los que coincidan, en el orden en que se registraron. Los manejadores con varias ramas que dependen del `return`
// entre ellas siguen con su propio PANEL.addEventListener('click', …).
const clickRules = [];
const onClick = (selector, fn) => {
  clickRules.push([selector, fn]);
};
PANEL.addEventListener('click', e => {
  for (const [selector, fn] of clickRules) {
    const el = e.target.closest(selector);
    if (!el) continue;
    try {
      fn(el, e);
    } catch (err) {
      queueMicrotask(() => {
        throw err;
      });
    } // un manejador roto no deja sin clic a los demás
  }
});
// Botón de «dos clics para confirmar»: el primer clic lo arma (clase `armed` + `label`) y devuelve false; el segundo, mientras
// siga armado, devuelve true y quien llama ejecuta la acción. Pasado `ms` se desarma solo: `restore` es el texto con que
// vuelve (por defecto el que tenía) o una función que lo repinta. El temporal queda en btn._t por si hay que cancelarlo.
function armed(btn, label, ms = 3000, restore) {
  if (btn.classList.contains('armed')) return true;
  const prev = btn.innerHTML; // keeps an inline icon
  btn.classList.add('armed');
  btn.textContent = label;
  btn._t = setTimeout(() => {
    btn.classList.remove('armed');
    if (typeof restore === 'function') restore();
    else if (restore != null) btn.textContent = restore;
    else btn.innerHTML = prev;
  }, ms);
  return false;
}
// Fechas en español, un formato por función. `extra` agrega o cambia campos (p. ej. {weekday: 'short'}, {hour: 'numeric'}).
const fmtWhen = (t, extra) =>
  new Date(t).toLocaleString('es', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', ...extra }); // 3 may, 14:05
const fmtTime = (t, extra) => new Date(t).toLocaleTimeString('es', { hour: '2-digit', minute: '2-digit', ...extra }); // 14:05
const fmtDay = (t, opts = { day: 'numeric', month: 'short' }) => new Date(t).toLocaleDateString('es', opts); // 3 may
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
// Interface icon from the sprite in index.html (#i-<name>). Decorative unless `label` is given.
const icon = (name, label) =>
  label
    ? `<svg class="ic" role="img" aria-label="${esc(label)}"><use href="#i-${name}"/></svg>`
    : `<svg class="ic" aria-hidden="true"><use href="#i-${name}"/></svg>`;
// Placeholder bars (shimmer) for a panel that is still loading: roughly the height of the final content, so it does not jump.
const skeleton = (n = 4, cls = '') =>
  `<span class="skl-wrap" aria-hidden="true">${Array.from({ length: n }, () => `<i class="skl ${cls}"></i>`).join('')}</span>`;
const COLORS = ROBOT_COLORS; // web/robot-art.js
const STATE_LABEL = {
  idle: 'en espera',
  walking: 'llegando',
  working: 'trabajando',
  delegating: 'con subagentes',
  input: 'te necesita',
  done: 'terminó'
};
// Una sola etiqueta por estado para tarjeta, ventana y tarjeta flotante.
// Un robot de tarea libre que terminó sigue vivo esperando tu siguiente orden; uno de skill espera que lo despidas.
// En espera: terminó su turno pero dejó algo corriendo de fondo (una shell que vigila un CI, un Monitor, un despertador
// de /loop o un cron). No está LISTO: cuando eso termine, sigue solo.
// A robot out of quota that waits for the renewal is also «en espera» (amber, never grey).
const onHold = d => !d.spawnReq && !d.consoleLost && (!!d.limit?.waiting || (d.state === 'done' && d.bg?.length > 0));
const BG_KIND = { shell: 'shell de fondo', monitor: 'monitor', despertador: 'despertador', cron: 'tarea programada' };
const holdText = d => {
  if (d.limit?.waiting) return limitText(d);
  const e = d.bg[0];
  return `${e.what} (${BG_KIND[e.kind] || e.kind}${d.bg.length > 1 ? ` y ${d.bg.length - 1} más` : ''})`;
};
// «Sin cuota» (the account ran out): d.limit comes from the daemon while the robot has not moved on or resumed.
const limitText = d => {
  const l = d.limit;
  const what = l.kind === 'week' ? 'límite semanal' : 'límite de 5 horas';
  const back = l.until ? `vuelve ${fmtWhen(l.until, { weekday: 'short' })}` : l.resetsText ? `se renueva ${l.resetsText}` : 'hasta que se renueve';
  return `Sin cuota en ${l.account} (${what}): ${l.waiting ? `en espera, ${back}` : l.pending ? 'elige qué hacer' : back}`;
};
const stateLabel = d =>
  d.limit
    ? 'Sin cuota'
    : onHold(d)
      ? 'en espera'
      : d.state === 'done'
        ? d.kind === 'libre'
          ? 'esperando orden'
          : 'terminó'
        : STATE_LABEL[d.state] || d.state;
// Resúmenes de una línea (burbuja, tarjeta): sin símbolos de Markdown. La conversación completa sí se formatea.
// Claude Code envuelve lo que pegas en su consola en <pasted_content id="…">…</pasted_content id="…">. No es HTML
// válido: el Markdown mostraba el cierre como texto y se comía el formato del primer párrafo. Se quita la envoltura.
const PASTE_TAG = /<\\?\/?pasted_content(?:\s+id=["']?[\w-]*["']?)?\s*>/gi;
const hasPaste = s => PASTE_TAG.test(String(s ?? '')) && !(PASTE_TAG.lastIndex = 0);
const unwrapPaste = s =>
  String(s ?? '')
    .replace(PASTE_TAG, '')
    .replace(/^\s*\n/, '')
    .replace(/\n\s*$/, '');
const plainMd = s =>
  unwrapPaste(s)
    .replace(/```[\w-]*\n?/g, '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/(^|[\s(])[*_]([^*_\s][^*_]*?)[*_](?=[\s).,;:!?]|$)/g, '$1$2')
    .replace(/`+/g, '')
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, '')
    .replace(/\s*\n+\s*/g, ' ')
    .replace(/\*\*/g, '')
    .trim();
const CY = 35.5;
// Coordenadas: x en % del ancho; y en "unidades" donde el mapa base (2 filas de escritorios) mide 100.
// Cada fila extra suma ROW_H unidades: el mapa crece hacia abajo y py() convierte unidades a % de su altura.
const COLS = 4,
  ROW_H = 26,
  BASE_ROWS = 2,
  COL_DX = 16.2; // distancia entre columnas de escritorios
// Oficina a la izquierda, pasillo en medio y la columna de salas (epicas y rutinas) a la derecha.
const OFFICE_R = 67.5, // borde derecho de la oficina
  CORR = { x: 68, w: 6, c: 70.8 }, // pasillo: borde izquierdo, ancho y carril por donde caminan los robots
  SALA_COL = { x: 74.4, w: 24.1, top: 9 }, // columna de salas
  SALA_DOOR_X = 72.8, // donde el robot espera frente a la puerta de su sala (dentro del pasillo)
  SALA_MAX_SLOTS = 6, // cuartos de la columna: de salas y rutinas, el último puede ser «+N más»
  SALA_GAP = 1.4,
  SALA_ROOM_H = 15, // alto de un cuarto con equipo (compacto: la puerta mide lo que un robot)
  SALA_FREE_H = 11; // un cuarto libre es más bajo
// Plantas que aparecen al crecer la oficina (renderGrowth). Van aquí arriba porque layout() las ubica al arrancar.
const GROW_AT = [10, 40, 120, 300]; // tareas en la semana de la cuota
// [nivel desde el que aparece, x, y, ancho, alto, ¿sigue a las filas extra de escritorios?, clase extra]
// Only in the desks room, along its right wall (x ~65, right of the last desk column and above the style props in the
// bottom corner): elsewhere they clashed with the office styles and stood where robots rest.
const GROW_PLANTS = [
  [1, 65.4, 40, 1.9, 5],
  [2, 65.4, 57, 1.9, 5],
  [3, 65.4, 75, 1.9, 5],
  [4, 65.2, 47.5, 2.4, 6.4, false, 'big'],
  [4, 65.2, 65, 2.4, 6.4, false, 'big']
];
// Office styles (selector «Estilo», setMapTheme in 07-vistas.js).
// Each style dresses the same map: CSS restyles floors, walls, furniture, corridor and room signs (style.css,
// «estilos de oficina»), and TDECO adds its own props. Props use map coordinates like setRect: [class, x %, y, width %,
// height (null = the CSS aspect-ratio), anchored to the bottom of the desks room?]. Free spots that stay free with any
// number of robots: the wall of Tu escritorio left of the calendar (W), the bottom corners of the desks room and the gaps
// between desk columns at the bottom (robots stand under their desk, never there).
const TD_WALL = [38.5, 6.5, 7, 15.5];
const TDECO = {
  moderna: [['td-art', ...TD_WALL]],
  garaje: [
    ['td-peg', ...TD_WALL],
    ['td-box', 2.8, 92.2, 2.4, null, true],
    ['td-box', 5.3, 92.2, 2.4, null, true],
    ['td-box', 4.05, 88.4, 2.4, null, true],
    ['td-chest', 62.3, 87.6, 4.2, 8.6, true],
    ['td-drum', 32.6, 89.4, 1.9, 6.8, true],
    ['td-drum d2', 48.6, 89.4, 1.9, 6.8, true]
  ],
  nave: [
    ['td-radar', ...TD_WALL],
    ['td-pipe', 2.6, 95.4, 64.4, 0.9, true],
    ['td-holo', 62.2, 86.4, 4.4, 8.4, true],
    ['td-crate', 2.8, 89, 3.4, 5.8, true],
    ['td-light', 17.3, 92.6, 0.9, null, true],
    ['td-light', 33.5, 92.6, 0.9, null, true],
    ['td-light', 49.7, 92.6, 0.9, null, true]
  ],
  biblioteca: [
    ['td-shelf tall', ...TD_WALL],
    ['td-shelf', 2.6, 87.4, 4.4, 8.6, true],
    ['td-shelf', 62.4, 87.4, 4.6, 8.6, true],
    ['td-globe', 32.8, 89, 2.2, 7, true],
    ['td-lamp', 17.1, 91.6, 1.4, null, true],
    ['td-lamp', 49.5, 91.6, 1.4, null, true]
  ],
  cafeteria: [
    ['td-menu', ...TD_WALL],
    ['td-cake', 2.7, 88.6, 3.6, 7.6, true],
    ['td-bar', 61.6, 90.6, 5.4, 5.2, true],
    ['td-stool', 17.2, 91.8, 1.5, 4.2, true],
    ['td-stool', 49.6, 91.8, 1.5, 4.2, true],
    ['td-stool', 33.2, 91.8, 1.5, 4.2, true]
  ],
  bosque: [
    ['td-view', ...TD_WALL],
    ['td-tree', 2.4, 85.6, 4.2, null, true],
    ['td-tree t2', 63, 86.4, 3.6, null, true],
    ['td-log', 31.8, 93.4, 3.8, 2.6, true],
    ['td-mush', 17.2, 93.6, 1.3, null, true],
    ['td-mush m2', 18.5, 94.4, 0.9, null, true],
    ['td-mush', 49.4, 93.6, 1.3, null, true],
    ['td-fly', 20, 88, null, null, true],
    ['td-fly f2', 45, 90, null, null, true],
    ['td-fly f3', 58, 86, null, null, true],
    ['td-fly f4', 12, 80, null, null, true]
  ],
  playa: [
    ['td-surf', 40.2, 6.4, 3.4, 15.8],
    ['td-palm', 2.4, 82.8, 4.4, null, true],
    ['td-castle', 62.4, 89.6, 4.4, 6.4, true],
    ['td-ball', 17.3, 92.4, 1.6, null, true],
    ['td-crab', 33, 93.6, 2, null, true],
    ['td-ball', 49.6, 92.4, 1.6, null, true]
  ],
  nieve: [
    ['td-fire', ...TD_WALL],
    ['td-snowman', 2.8, 85.2, 3.4, null, true],
    ['td-pine', 62.6, 86, 4.2, null, true],
    ['td-sled', 32.4, 93.2, 3.6, 2.6, true],
    ['td-flake', 17.4, 91.4, null, null, true],
    ['td-flake', 49.7, 91.4, null, null, true]
  ],
  dojo: [
    ['td-scroll', 40, 6, 4.2, 16],
    ['td-bonsai', 2.8, 88.2, 3.8, 7.8, true],
    ['td-lantern', 62.8, 85.6, 3, 10.4, true],
    ['td-chochin', 17.3, 90.8, 1.4, 4.4, true],
    ['td-chochin', 33.3, 90.8, 1.4, 4.4, true],
    ['td-chochin', 49.6, 90.8, 1.4, 4.4, true]
  ],
  arcade: [
    ['td-neon', ...TD_WALL],
    ['td-cab', 2.6, 85.2, 3.4, 10.8, true],
    ['td-cab', 62.8, 85.2, 3.4, 10.8, true],
    ['td-coin', 17.4, 92.2, 1.3, null, true],
    ['td-coin', 33.4, 92.2, 1.3, null, true],
    ['td-coin', 49.7, 92.2, 1.3, null, true]
  ]
};
// colIdx: sala/rutina -> cuarto de la columna (estable mientras exista).
const geo = { rows: BASE_ROWS, H: 100, rooms: [], roomOrder: [], roomEls: new Map(), sig: '', colIdx: new Map(), colSlots: [] };
const extra = () => geo.H - 100; // filas extra de escritorios
const py = y => (y / geo.H) * 100 + '%';
const door = () => ({ x: 40, y: 99 + extra() });
const coordDrop = () => ({ x: 42, y: CY });
const deskPos = i => ({ x: 3 + (i % COLS) * COL_DX, y: 43 + Math.floor(i / COLS) * ROW_H });
// Lugares de los subagentes alrededor del robot: dos a los lados y cinco debajo.
// Subagentes alrededor de su robot: a los lados, en su pasillo. Nunca más abajo de ~2,5 unidades: ahí empieza la fila
// de escritorios siguiente y se le subían a los monitores. Los que no caben se cuentan en «+N».
const MINI_SLOTS = [
  [-4.8, 0],
  [4.8, 0],
  [-7.6, -3.4],
  [7.6, -3.4],
  [-7.4, 2.4],
  [7.4, 2.4]
];

const st = {
  robots: new Map(),
  pins: [],
  side: null,
  jump: null,
  inbox: [],
  door: [],
  fame: null,
  routines: [],
  salas: [],
  dormidos: [], // robots mandados a dormir (daemon/lib/dormir.mjs); no confundir con isSleepy («Dormido: Xh sin actividad»)
  view: null,
  config: {},
  selected: null,
  att: {},
  weeks: [],
  claude: null,
  claudeLoading: false,
  claudeError: ''
};
const ATTACH_MAX = 20 * 1024 * 1024;
const brk = { bots: new Map() }; // robots de la sala de descanso (solo animación)

/* ---------- cuentas de Claude ---------- */
// The «Cuenta» selector only exists when the office knows more than one Claude account (`office cuenta add`).
// '' = principal; 'auto' = the daemon picks the account with the most free weekly quota when the robot is launched.
const hasAccounts = () => (st.config?.accounts?.length || 0) > 1;
const accountLabel = id => (st.config?.accounts || []).find(a => a.id === id)?.nombre || id;
// A robot's account as a name ('' = principal), and the text saying where it started when it was moved since.
const robotAccount = id => accountLabel(id || 'principal');
const accountStory = d => {
  const now = robotAccount(d.account),
    start = robotAccount(d.startAccount ?? d.account);
  return start === now ? now : `${now} (inició en ${start})`;
};
// The account a launch will really use: «Por defecto» ('') follows the active account; 'auto' is decided by the daemon
// at launch time (null here).
const accountFor = pick => (pick === 'auto' ? null : pick || st.config?.activeAccount || 'principal');
// /usage limits of one account from a claude-status reading. Without several accounts there is only one reading.
function limitsOf(c, id) {
  if (!c) return [];
  if (!hasAccounts()) return c.limits || [];
  const acc = (c.accounts || []).find(a => a.id === id);
  return acc ? acc.limits || [] : id === 'principal' ? c.limits || [] : [];
}
// `value` preselects an option; `attrs` is extra markup for the <select> (e.g. a data- attribute); `weekly` adds each account's
// weekly % to its label.
function accountField(id, label, { value = '', attrs = '', weekly = false } = {}) {
  if (!hasAccounts()) return '';
  const pct = a => (weekly ? ` · ${a.weekPct == null ? 'sin lectura' : `${a.weekPct} % semanal`}` : '');
  const sel = v => (value === v ? ' selected' : '');
  const others = st.config.accounts
    .filter(a => !a.principal)
    .map(a => `<option value="${esc(a.id)}"${sel(a.id)}>${esc(a.nombre)}${pct(a)}</option>`)
    .join('');
  const main = st.config.accounts.find(a => a.principal);
  return `<div class="field"><label for="${id}">${label}</label><select id="${id}" ${attrs}><option value=""${sel('')}>Por defecto (cuenta activa: ${esc(accountLabel(st.config.activeAccount || 'principal'))})</option><option value="principal"${sel('principal')}>Principal (siempre ~/.claude)${main ? pct(main) : ''}</option>${others}<option value="auto"${sel('auto')}>Automática (la de más cuota libre)</option></select></div>`;
}

// Modelos y esfuerzo que ofrece la cuenta (GET /api/modelos). Se pintan al instante con lo último conocido y, en segundo
// plano, se rellenan con la lista de la cuenta (la activa, o la que el formulario tenga elegida).
const EFFORT_LABELS = { low: 'Bajo (low)', medium: 'Medio (medium)', high: 'Alto (high)', xhigh: 'Muy alto (xhigh)', max: 'Máximo (max)' };
const modelosCache = {
  at: {},
  by: {
    '': {
      modelos: [
        { value: 'opus', label: 'Opus' },
        { value: 'sonnet', label: 'Sonnet' },
        { value: 'haiku', label: 'Haiku' }
      ],
      esfuerzos: Object.keys(EFFORT_LABELS)
    }
  }
};
const modelosOf = account => modelosCache.by[account] || modelosCache.by[''];
// Fable is for special cases: always marked, and the server already puts it last.
const modelLabel = m => (m.special ? `${m.label || m.value} · caso especial, mucho más caro` : m.label || m.value);
const modelOptionsHtml = (list, selected, defLabel) =>
  [`<option value="">${esc(defLabel)}</option>`, ...list.modelos.map(m => `<option value="${esc(m.value)}" title="${esc(m.description || '')}"${m.value === selected ? ' selected' : ''}>${esc(modelLabel(m))}</option>`)].join('');
const effortOptionsHtml = (list, selected, defLabel) =>
  [`<option value="">${esc(defLabel)}</option>`, ...list.esfuerzos.map(e => `<option value="${esc(e)}"${e === selected ? ' selected' : ''}>${esc(EFFORT_LABELS[e] || e)}</option>`)].join('');
// «Por defecto» and «Automática» follow the active account; «principal» is the principal one; any other id is that account.
const modelosKey = acc => (acc && acc !== 'auto' ? acc : '');
// (data-choice, never data-pick: a click on any [data-pick] selects the robot it names and leaves the panel.)
// Rebuilds every select[data-choice] under `root` from the account's list, keeping each current value (a saved value that the
// list no longer has stays as an option until the user changes it).
async function refreshPickers(account = '', root = document) {
  const key = modelosKey(account);
  if (!modelosCache.at[key] || Date.now() - modelosCache.at[key] > 10000) {
    try {
      const j = await fetch(`api/modelos${key ? `?cuenta=${encodeURIComponent(key)}` : ''}`).then(r => (r.ok ? r.json() : null));
      if (j?.modelos) {
        modelosCache.by[key] = j;
        modelosCache.at[key] = Date.now();
      }
    } catch {
      /* keep the last known list */
    }
  }
  const list = modelosOf(key);
  for (const sel of root.querySelectorAll('select[data-choice]')) {
    const cur = sel.value;
    const known = sel.dataset.choice === 'model' ? list.modelos.some(m => m.value === cur) : list.esfuerzos.includes(cur);
    const keep = cur && !known ? (sel.dataset.choice === 'model' ? { ...list, modelos: [...list.modelos, { value: cur, label: cur }] } : { ...list, esfuerzos: [...list.esfuerzos, cur] }) : list;
    sel.innerHTML = sel.dataset.choice === 'model' ? modelOptionsHtml(keep, cur, sel.dataset.def) : effortOptionsHtml(keep, cur, sel.dataset.def);
    sel.value = cur;
  }
}
// The two selects of a form: model (id) and effort (effortId). Empty = what Claude Code is set to.
function modelFields(id, effortId, { label = 'Modelo', effortLabel = 'Esfuerzo', value = '', effort = '' } = {}) {
  const list = modelosOf('');
  setTimeout(() => refreshPickers(), 0);
  const def = 'Por defecto (el de Claude)';
  return `<div class="field"><label for="${id}">${label}</label><select id="${id}" data-choice="model" data-def="${def}">${modelOptionsHtml(list, value, def)}</select></div>
        <div class="field"><label for="${effortId}">${effortLabel}</label><select id="${effortId}" data-choice="effort" data-def="${def}">${effortOptionsHtml(list, effort, def)}</select></div>`;
}

// «Origen» line of a robot's panel: AI, account, and the model and effort it was born with (d.born; robots from before it was
// stored show what is known). If the model seen now differs from the one it was born with, both are shown.
const AI_NAMES = { claude: 'Claude', gemini: 'Gemini' };
const FAMILIES = ['fable', 'opus', 'sonnet', 'haiku'];
function robotOrigin(d) {
  const b = d.born || null;
  const pick = b ? b.model : d.modelPick || '';
  const bornSeen = b?.seen || '';
  const now = modelInfo(d.model);
  const nameOf = id => modelInfo(id).name || id;
  let model;
  if (pick) {
    const m = modelosOf('').modelos.find(x => x.value === pick);
    const label = m ? m.label || m.value : pick[0].toUpperCase() + pick.slice(1);
    const fam = FAMILIES.find(f => pick.toLowerCase().includes(f));
    model = now.name && fam && now.fam !== fam ? `nació en ${label} · ahora ${now.name}` : label;
  } else {
    const born = bornSeen || d.model;
    model = `por defecto de Claude${born ? ` (${nameOf(born)})` : ''}`;
    if (bornSeen && now.name && modelInfo(bornSeen).name !== now.name) model = `nació en ${model} · ahora ${now.name}`;
  }
  const effort = b ? b.effort : d.effortPick || '';
  const effLabel = e => (e ? EFFORT_LABELS[e] || e : 'por defecto');
  // Changed while running (modelo-vivo.mjs): effortPick follows the change, born keeps what it was launched with.
  const effortNow = b && d.effortPick && d.effortPick !== b.effort ? d.effortPick : '';
  const effortText = effortNow ? `nació en ${effLabel(effort)} · ahora ${effLabel(effortNow)}` : effLabel(effort);
  const acct = robotAccount(b ? b.account : d.startAccount ?? d.account);
  return `IA: ${AI_NAMES[b?.ai] || 'Claude'} · cuenta: ${acct} · modelo: ${model} · esfuerzo: ${effortText}`;
}

// Fluidez: la vida decorativa (descanso, gata, café, ojos que siguen el puntero, gestos CSS) descansa cuando nadie la ve
// (pestaña oculta o mapa fuera de pantalla: calm.paused) o con el modo ligero (calm.light). Se calcula en 23-legibilidad.js.
const calm = { paused: false, light: false, mode: 'auto', heavy: false };
const quiet = () => document.hidden || calm.paused || calm.light;

// ---------- Popover menus (⋯ Más / Ajustes, office tabs, the «⋯» menus of the robot window and the lists) ----------
// They are <… popover="auto">: the browser gives light dismiss, Escape, focus return and the top layer. Placement is CSS anchor
// positioning (style.css, under @supports); without it (Safari < 26) placePopover() below puts the menu with fixed coordinates.
// Without the Popover API at all (Safari < 17) a small stand-in toggles .popover-open and the CSS falls back to the old
// absolute layout inside each wrapper.
const HAS_POPOVER = typeof HTMLElement.prototype.showPopover === 'function';
const HAS_ANCHOR = HAS_POPOVER && CSS.supports('position-area: bottom') && CSS.supports('anchor-scope: all');
const popOpen = el => (HAS_POPOVER ? el.matches(':popover-open') : el.classList.contains('popover-open'));
const menuOpen = () => !!document.querySelector(`[popover=auto]${HAS_POPOVER ? ':popover-open' : '.popover-open'}`);
if (!HAS_POPOVER) {
  const setOpen = (el, open) => {
    if (el.classList.contains('popover-open') === open) return;
    el.classList.toggle('popover-open', open);
    el.dispatchEvent(Object.assign(new Event('toggle'), { newState: open ? 'open' : 'closed' }));
  };
  const closeOthers = keep => {
    for (const o of document.querySelectorAll('[popover=auto].popover-open')) if (!keep?.(o)) setOpen(o, false);
  };
  Object.assign(HTMLElement.prototype, {
    showPopover() {
      closeOthers(o => o === this || o.contains(this));
      setOpen(this, true);
    },
    hidePopover() {
      setOpen(this, false);
    },
    togglePopover() {
      popOpen(this) ? this.hidePopover() : this.showPopover();
    }
  });
  document.addEventListener('click', e => {
    const inv = e.target.closest?.('[popovertarget]');
    const target = inv && document.getElementById(inv.getAttribute('popovertarget'));
    closeOthers(o => o === target || o.contains(e.target));
    target?.togglePopover();
  });
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape' || !menuOpen()) return;
    e.stopImmediatePropagation();
    closeOthers();
  });
}
// Popover without anchor positioning: below its anchor (flipped above when it does not fit), right edges aligned unless
// data-align="start". The anchor is data-anchor="<selector>" or the button whose popovertarget is the menu.
function placePopover(pop) {
  const a = pop.dataset.anchor ? $(pop.dataset.anchor) : $(`[popovertarget="${CSS.escape(pop.id)}"]`);
  if (!a) return;
  const r = a.getBoundingClientRect(),
    pr = pop.getBoundingClientRect(),
    w = pr.width,
    h = pr.height;
  const z = pr.width / pop.offsetWidth || 1; // CSS zoom of the ancestors (the «A» size setting) scales fixed coordinates too
  const left = pop.dataset.align === 'start' ? r.left : r.right - w;
  const top = r.bottom + 6 + h > innerHeight && r.top - 6 - h > 0 ? r.top - 6 - h : r.bottom + 6;
  pop.style.left = `${Math.max(8, Math.min(left, innerWidth - w - 8)) / z}px`;
  pop.style.top = `${top / z}px`;
}
// toggle does not bubble: one capturing listener serves every menu, including the ones the panel redraws.
document.addEventListener(
  'toggle',
  e => {
    const pop = e.target;
    if (!pop.matches?.('[popover=auto]')) return;
    const open = e.newState === 'open';
    for (const b of document.querySelectorAll(`[aria-controls="${CSS.escape(pop.id)}"]`)) b.setAttribute('aria-expanded', String(open));
    if (open && HAS_POPOVER && !HAS_ANCHOR) placePopover(pop);
  },
  true
);
// Picking an item closes its menu once the item's own handler has run (the handlers are delegated and run later in the
// same click, so the close waits for the end of the event).
document.addEventListener('click', e => {
  const pop = e.target.closest?.('[popover=auto]');
  if (pop && e.target.closest('.mi'))
    setTimeout(() => {
      if (popOpen(pop)) pop.hidePopover();
    });
});

// ---------- Dialogs and floating notices ----------
// The overlays are <dialog>s opened with showModal(): inert background, focus trap, Escape and top layer from the browser.
// Notices that must stay visible and clickable over them (toast, «while you were away», shortcuts, new version) are manual
// popovers; a modal dialog makes everything outside itself inert, so showFloat() moves a notice into the topmost open
// dialog (and back to <body> when it closes). Without the Popover API they stay plain fixed boxes (z-index in style.css).
function showFloat(box) {
  const host = [...document.querySelectorAll('dialog[open]')].at(-1) || document.body;
  if (box.parentNode !== host) host.append(box);
  box.hidden = false;
  if (!HAS_POPOVER) return;
  if (box.matches(':popover-open')) box.hidePopover(); // shown again so it ends up above a dialog opened after it
  box.showPopover();
}
function hideFloat(box) {
  box.hidden = true;
  if (HAS_POPOVER && box.matches(':popover-open')) box.hidePopover();
}
const shownFloats = () => document.querySelectorAll('[popover=manual]:not([hidden])');
function openDialog(dlg) {
  if (dlg.open) return;
  dlg.showModal();
  for (const b of shownFloats()) showFloat(b);
}
// A dialog that closes (or is removed right after) must not take the notices inside it along.
document.addEventListener(
  'close',
  e => {
    if (e.target.matches?.('dialog')) for (const b of shownFloats()) if (e.target.contains(b)) showFloat(b);
  },
  true
);
