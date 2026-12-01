// Diff viewer inside the office: opens in the big panel (select('@diff')). One file (pending diff, last commit of the robot
// or current content) or a whole commit. The parser and the highlighter are in 26-diff-puro.js. The code area is painted by
// hand (the panel's morph skips #dv-body) and in blocks when it is long, so a big diff does not freeze the page.
const DV_SIDE_MIN = 900;
const DV_FIRST = 1200; // rows painted at once; the rest comes in blocks
const DV_BLOCK = 800;
const dv = {
  owner: '',
  live: false,
  nav: [], // [{ path, hash, repo, base }] in screen order
  path: '',
  base: '', // merge-base hash of «Contra main»: the diff goes from there to the work tree
  commit: null, // { repo, hash }: a whole commit when there is no path
  tab: 'diff',
  data: null,
  md: null,
  loading: false,
  err: '',
  partial: false,
  tok: 0,
  back: null,
  gaps: new Map(), // «fi:i» → context lines already shown
  files: [], // parsed data
  content: new Map(),
  sig: '',
  timer: 0
};
const dvEnc = encodeURIComponent;
const dvSidePref = () => prefGet('diffSide', '0') === '1';
const dvSide = () => dvSidePref() && PANEL.clientWidth >= DV_SIDE_MIN;
const dvSet = (el, h) => {
  if (el && el._h !== h) {
    el._h = h;
    el.innerHTML = h;
  }
};
const dvIsMd = () => /\.(md|markdown)$/i.test(dv.path);

function diffPanel() {
  return '<div id="dv-body" class="dv"></div>';
}

function openDiff(o) {
  if (st.selected !== '@diff') dv.back = st.selected;
  Object.assign(dv, {
    owner: o.owner || '',
    live: !!o.live,
    nav: o.nav || [],
    path: o.path || '',
    base: o.base || '',
    commit: o.commit || null,
    tab: 'diff',
    partial: false,
    data: null, // not the previous view's: select() paints once before loadDiff() runs
    md: null,
    files: [],
    err: '',
    loading: true,
    sig: ''
  });
  select('@diff');
  loadDiff();
}

async function loadDiff() {
  const tok = ++dv.tok;
  Object.assign(dv, { loading: true, err: '', data: null, md: null, files: [], sig: '' });
  dv.gaps = new Map();
  paintDiff();
  $('.dv-scroll', PANEL)?.scrollTo(0, 0);
  try {
    let data;
    if (dv.commit && !dv.path) {
      data = await api('GET', `/api/cambios/commit?repo=${dvEnc(dv.commit.repo)}&commit=${dv.commit.hash}${dv.partial ? '&partial=1' : ''}`);
    } else {
      data = await api(
        'GET',
        `/api/cambios/diff?path=${dvEnc(dv.path)}&owner=${dvEnc(dv.owner)}${dv.commit ? `&commit=${dv.commit.hash}` : ''}${dv.base && !dv.commit ? `&base=${dv.base}` : ''}${dv.partial ? '&partial=1' : ''}`
      );
    }
    if (tok !== dv.tok) return;
    dv.data = data;
    dv.files = data.kind === 'content' || data.binary ? [] : parseDiff(data.text || '');
  } catch (e) {
    if (tok !== dv.tok) return;
    dv.err = e.message || 'No se pudo cargar el diff.';
  }
  dv.loading = false;
  paintDiff();
}

async function dvLoadMd() {
  const d = dv.data;
  if (!d || dv.md != null) return;
  const tok = dv.tok;
  try {
    const r = await api('GET', `/api/cambios/file?path=${dvEnc(dv.path)}${d.rev ? `&commit=${d.rev}` : ''}`);
    if (tok !== dv.tok) return;
    dv.md = r.text || '';
  } catch {
    dv.md = '';
  }
  paintDiff();
}

const dvChipClass = s => ({ nuevo: 'n', borrado: 'd', modificado: 'm', renombrado: 'm' })[s] || 'ok';
const dvNums = (a, d) => `${a ? `<i class="a">+${a}</i>` : ''}${d ? `<i class="d">−${d}</i>` : ''}`;
const dvWhen = t => `${fmtDay(t)} ${fmtTime(t)}`;

function dvBar() {
  const d = dv.data;
  const back = `<button type="button" class="btn sm ghost" data-dv-back title="Volver a donde estabas">←</button>`;
  const side = `<button type="button" class="btn sm ghost${dvSidePref() ? ' on' : ''}" data-dv-side ${PANEL.clientWidth >= DV_SIDE_MIN ? '' : 'disabled'} title="${PANEL.clientWidth >= DV_SIDE_MIN ? 'Alterna entre unificado y lado a lado' : 'No hay ancho para lado a lado'}">${dvSide() ? 'Lado a lado' : 'Unificado'}</button>`;
  if (dv.commit && !dv.path) {
    if (!d) return `<div class="dv-bar">${back}<b class="dv-name">Commit ${esc(dv.commit.hash.slice(0, 8))}</b></div>`;
    const a = dv.files.reduce((n, f) => n + f.add, 0),
      del = dv.files.reduce((n, f) => n + f.del, 0);
    return `<div class="dv-bar">${back}<b class="dv-name" title="${esc(d.subject)}">${esc(d.subject)}</b><span class="dv-chip c">commit ${esc(d.short)}</span><span class="chg-n">${dvNums(a, del)}</span><span class="dv-sp"></span>${side}</div><div class="dv-meta">${esc(d.author)} · ${esc(dvWhen(d.date))} · ${d.files.length} archivo${d.files.length === 1 ? '' : 's'}${d.body ? `<pre>${esc(d.body)}</pre>` : ''}</div>`;
  }
  const name = (d?.rel || dv.path).split('/').pop();
  const dir = d ? `${d.rel.includes('/') ? `${d.rel.slice(0, d.rel.lastIndexOf('/'))} · ` : ''}${d.repo.split('/').pop()}` : '';
  const f0 = dv.files[0];
  const chip = d
    ? `<span class="dv-chip ${dvChipClass(d.status)}">${esc(d.status === 'commit' ? 'ya en un commit' : d.status)}</span>${d.source === 'commit' && d.commit ? `<span class="dv-chip c" title="${esc(d.commit.subject)}">commit ${esc(d.commit.short)}</span>` : ''}${d.source === 'pending' ? '<span class="dv-chip m">sin commit</span>' : ''}${d.source === 'base' ? `<span class="dv-chip c" title="Del merge-base ${esc(d.baseRev)} al árbol de trabajo">contra la base · ${esc(d.baseRev)}</span>` : ''}`
    : '';
  const i = dvNavIdx();
  const nav =
    dv.nav.length > 1 && i >= 0
      ? `<span class="dv-nav"><button type="button" class="btn sm ghost" data-dv-step="-1" title="Archivo anterior (tecla [)" ${i === 0 ? 'disabled' : ''}>‹</button><small>${i + 1}/${dv.nav.length}</small><button type="button" class="btn sm ghost" data-dv-step="1" title="Archivo siguiente (tecla ])" ${i === dv.nav.length - 1 ? 'disabled' : ''}>›</button></span>`
      : '';
  const tabs =
    dvIsMd() && d && !d.missing && d.status !== 'borrado'
      ? `<span class="dv-tabs"><button type="button" class="${dv.tab === 'diff' ? 'on' : ''}" data-dv-tab="diff">Diff</button><button type="button" class="${dv.tab === 'md' ? 'on' : ''}" data-dv-tab="md">Vista</button></span>`
      : '';
  return `<div class="dv-bar">${back}<b class="dv-name" title="${esc(dv.path)}">${esc(name)}</b>${chip}<span class="chg-n">${f0 ? dvNums(f0.add, f0.del) : ''}</span><span class="dv-dir">${esc(dir)}</span><span class="dv-sp"></span>${nav}${tabs}${side}<button type="button" class="btn sm ghost" data-dv-copy title="Copia la ruta completa">${icon('clip')} Copiar ruta</button>${dv.live ? `<button type="button" class="btn sm ghost" data-dv-vscode title="Abre este archivo en VS Code (diff contra el último commit si tiene cambios)">Abrir en VS Code</button>` : ''}</div>`;
}

function dvIndex() {
  // Each file already has its own sticky header in the diff, so the index is only a folded jump list for 2+ files.
  if (!(dv.commit && !dv.path) || !dv.data || dv.data.files.length < 2) return '';
  const n = dv.data.files.length;
  return `<details class="dv-idx"><summary>${icon('down')} Ir a un archivo (${n})</summary><div>${dv.data.files.map((f, i) => `<button type="button" class="chg-f m" data-dv-jump="${i}"><b>${esc(f.rel.split('/').pop())}</b><span class="chg-dir">${esc(f.rel.includes('/') ? f.rel.slice(0, f.rel.lastIndexOf('/')) : '')}</span><span class="chg-n">${dvNums(f.add, f.del)}</span></button>`).join('')}</div></details>`;
}

/* ---- rows: every row is one string, so a long diff can be painted in blocks ---- */
const dvCls = l => (l.t === '+' ? 'a' : l.t === '-' ? 'd' : l.t === '\\' ? 'x' : 'c');
function dvUni(l, lang) {
  const x = l.t === '\\';
  return `<div class="dv-r ${dvCls(l)}"><span class="dv-n">${l.o || ''}</span><span class="dv-n">${l.n || ''}</span><span class="dv-t">${x ? '' : l.t}</span><code>${x ? esc(l.s) : hlLine(l.s, lang)}</code></div>`;
}
function dvCell(l, side, lang) {
  if (!l) return `<div class="dv-sc e ${side}"></div>`;
  return `<div class="dv-sc ${dvCls(l)} ${side}"><span class="dv-n">${(side === 'l' ? l.o : l.n) || ''}</span><code>${hlLine(l.s, lang)}</code></div>`;
}
const dvSideRow = (r, lang) =>
  r.note
    ? `<div class="dv-sr"><div class="dv-sc x l"><em>${esc(r.note)}</em></div><div class="dv-sc x r"></div></div>`
    : `<div class="dv-sr">${dvCell(r.a, 'l', lang)}${dvCell(r.b, 'r', lang)}</div>`;

function dvRows(side) {
  const rows = [];
  const multi = dv.commit && !dv.path;
  dv.files.forEach((f, fi) => {
    const lang = langOf(f.newPath || f.oldPath || dv.path);
    if (multi)
      rows.push(
        `<div class="dv-fh" id="dv-f-${fi}"><span class="dv-chip ${dvChipClass(f.status)}">${esc(f.status)}</span><b>${esc(f.newPath || f.oldPath)}</b><span class="chg-n">${dvNums(f.add, f.del)}</span></div>`
      );
    if (f.binary) rows.push('<div class="dv-note">Archivo binario: no se muestra su contenido.</div>');
    const ctxRows = lines => (side ? lines.map(l => dvSideRow({ a: l, b: l }, lang)) : lines.map(l => dvUni(l, lang)));
    const gap = (key, g) => {
      if (g.n <= 0) return;
      const shown = dv.gaps.get(key);
      if (shown) rows.push(...ctxRows(shown));
      else rows.push(`<button type="button" class="dv-gap" data-dv-gap="${key}">${icon('down')} Mostrar ${g.n} línea${g.n === 1 ? '' : 's'}</button>`);
    };
    f.hunks.forEach((h, i) => {
      gap(`${fi}:${i}`, gapBefore(f.hunks, i));
      rows.push(`<div class="dv-h">@@ −${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@ ${esc(h.ctx)}</div>`);
      if (side) rows.push(...sideRows(h.lines).map(r => dvSideRow(r, lang)));
      else rows.push(...h.lines.map(l => dvUni(l, lang)));
    });
    const total = dv.files.length === 1 && !multi ? dv.data?.newTotal : null;
    if (f.hunks.length) gap(`${fi}:end`, gapAfter(f.hunks, total || dv.content.get(`${fi}:total`)));
  });
  return rows;
}

function dvContentRows(text, lang) {
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines.map((s, i) => `<div class="dv-r c"><span class="dv-n">${i + 1}</span><span class="dv-t"></span><code>${hlLine(s, lang)}</code></div>`);
}

function paintCode() {
  const box = $('#dv-code');
  if (!box) return;
  const d = dv.data;
  const side = dvSide();
  const sig = [dv.tok, dv.tab, side, dv.gaps.size, dv.loading, dv.err, dv.md == null, d ? 1 : 0].join(':');
  if (box._sig === sig) return;
  box._sig = sig;
  clearTimeout(dv.timer);
  box.className = 'dv-code';
  if (dv.loading) return dvSet(box, `<div aria-busy="true" aria-label="Cargando el diff">${skeleton(8)}</div>`);
  if (dv.err) return dvSet(box, `<div class="dv-note">${icon('warn')} ${esc(dv.err)}</div>`);
  if (!d) return dvSet(box, '');
  if (dv.tab === 'md' && dvIsMd()) {
    if (dv.md == null) {
      dvLoadMd();
      return dvSet(box, `<div aria-busy="true">${skeleton(6)}</div>`);
    }
    box.className = 'dv-code md';
    return dvSet(box, `<div class="dv-md">${mdHtml(dv.md)}</div>`);
  }
  if (d.binary) return dvSet(box, '<div class="dv-note">Archivo binario: no se muestra su contenido.</div>');
  let head = '';
  if (d.big && !d.truncated)
    return dvSet(
      box,
      `<div class="dv-note">${icon('warn')} Esto es grande (${Math.round(d.bytes / 1024)} KB, ${d.lines || 'muchas'} líneas): no se carga entero. <button type="button" class="btn sm" data-dv-partial>Ver solo el principio</button></div>`
    );
  if (d.truncated) head = `<div class="dv-note">${icon('warn')} Solo el principio (${PART_SHOWN} líneas de ${d.lines || 'muchas'}). Para verlo todo, ábrelo en VS Code.</div>`;
  if (d.missing) return dvSet(box, '<div class="dv-note">El archivo ya no existe y no hay commit suyo en esta sesión.</div>');
  let rows;
  if (d.kind === 'content') {
    rows = dvContentRows(d.text || '', langOf(dv.path));
    head = `<div class="dv-note ok">Sin cambios pendientes ni commits de este robot en este archivo: se muestra su contenido actual.</div>${head}`;
  } else {
    rows = dvRows(side);
    if (!rows.length) head = `<div class="dv-note ok">Este archivo no tiene diferencias${d.source === 'commit' ? ' en ese commit' : ''}.</div>`;
  }
  if (side && d.kind !== 'content') box.className = 'dv-code side';
  if (rows.length <= DV_FIRST + DV_BLOCK) return dvSet(box, head + rows.join(''));
  // Long: the first rows now, the rest in blocks while this view stays the same.
  box._h = null;
  box.innerHTML = head + rows.slice(0, DV_FIRST).join('');
  let at = DV_FIRST;
  const tok = dv.tok;
  const more = () => {
    if (tok !== dv.tok || box._sig !== sig) return;
    box.insertAdjacentHTML('beforeend', rows.slice(at, at + DV_BLOCK).join(''));
    at += DV_BLOCK;
    if (at < rows.length) dv.timer = setTimeout(more, 24);
  };
  dv.timer = setTimeout(more, 24);
}
const PART_SHOWN = 400;

function paintDiff() {
  const box = $('#dv-body');
  if (!box) return;
  if (!box.firstChild) box.innerHTML = '<div id="dv-bar"></div><div id="dv-idx"></div><div class="dv-scroll"><div id="dv-code" class="dv-code"></div></div>';
  dvSet($('#dv-bar'), dvBar());
  dvSet($('#dv-idx'), dvIndex());
  paintCode();
}

// «Mostrar N líneas»: asks for the file (now, or at the commit) once and shows the hidden lines as context.
async function dvExpand(key) {
  const [fi, w] = key.split(':');
  const f = dv.files[+fi];
  const d = dv.data;
  if (!f || !d) return;
  const multi = dv.commit && !dv.path;
  const abs = multi ? `${d.repo}/${f.newPath || f.oldPath}` : dv.path;
  const rev = multi ? dv.commit.hash : d.rev || '';
  const ck = `${abs}|${rev}`;
  let lines = dv.content.get(ck);
  if (!lines) {
    try {
      const r = await api('GET', `/api/cambios/file?path=${dvEnc(abs)}${rev ? `&commit=${rev}` : ''}`);
      if (r.big || r.binary) return toast('Este archivo es muy grande para mostrarlo entero.');
      lines = r.text.split('\n');
      if (lines[lines.length - 1] === '') lines.pop();
      dv.content.set(ck, lines);
    } catch {
      return;
    }
  }
  const g = w === 'end' ? gapAfter(f.hunks, lines.length) : gapBefore(f.hunks, +w);
  const shown = [];
  for (let k = 0; k < g.n; k++) shown.push({ t: ' ', s: lines[g.from - 1 + k] ?? '', o: g.from + k + g.delta, n: g.from + k });
  dv.gaps.set(key, shown);
  paintCode();
}

// Where the open file is in the list: the same path can appear under two commits, so the commit counts too.
const dvNavIdx = () => dv.nav.findIndex(n => n.path === dv.path && (n.hash || '') === (dv.commit?.hash || ''));
function dvStep(by) {
  const i = dvNavIdx();
  const next = dv.nav[i + by];
  if (i < 0 || !next) return;
  dv.path = next.path;
  dv.base = next.base || '';
  dv.commit = next.hash ? { repo: next.repo, hash: next.hash } : null;
  dv.tab = 'diff';
  dv.partial = false;
  loadDiff();
}

onClick('[data-dv-back]', () => {
  const b = dv.back;
  select(b && (b.startsWith('@') || st.robots.has(b)) && b !== '@diff' ? b : null);
});
onClick('[data-dv-side]', () => {
  prefSet('diffSide', dvSidePref() ? '0' : '1');
  paintDiff();
});
onClick('[data-dv-step]', el => dvStep(+el.dataset.dvStep));
onClick('[data-dv-tab]', el => {
  dv.tab = el.dataset.dvTab;
  paintDiff();
});
onClick('[data-dv-gap]', el => dvExpand(el.dataset.dvGap));
onClick('[data-dv-partial]', () => {
  dv.partial = true;
  loadDiff();
});
onClick('[data-dv-copy]', () => {
  navigator.clipboard?.writeText(dv.path).then(
    () => toast('Ruta copiada'),
    () => toast(dv.path)
  );
});
onClick('[data-dv-vscode]', async () => {
  const r = await api('POST', `/api/robots/${dvEnc(dv.owner)}/cambios-abrir`, { path: dv.path }).catch(() => null);
  if (r) toast(r.mode === 'diff' ? 'Abierto en VS Code: el último commit a la izquierda, el archivo de hoy a la derecha' : 'Abierto en el editor');
});
onClick('[data-dv-jump]', el => $(`#dv-f-${el.dataset.dvJump}`, PANEL)?.scrollIntoView({ block: 'start' }));

// [ and ] walk the files of the same robot (j/k already walk the robots).
document.addEventListener('keydown', e => {
  if (st.selected !== '@diff' || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.target.closest?.('input, textarea, select, [contenteditable]')) return;
  if (e.key === '[' || e.key === ']') {
    e.preventDefault();
    dvStep(e.key === ']' ? 1 : -1);
  }
});
let dvResize = 0;
window.addEventListener('resize', () => {
  if (st.selected !== '@diff') return;
  clearTimeout(dvResize);
  dvResize = setTimeout(paintDiff, 150);
});
