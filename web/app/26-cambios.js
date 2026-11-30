// Cambios de un robot: los archivos que tocó y cómo están en git (sin preguntarle). Se consulta al abrir el bloque y
// con «↻»; el resto del tiempo se dibuja de lo último que trajo. Tres modos (compartidos con la zona de la columna):
// «Contra main» (la rama contra su base), «Último commit» (lo que el robot commiteó) y «Sin commit» (lo pendiente).
// Clic en un archivo → visor de diffs; ⌘/Ctrl + clic → VS Code.
const chg = { open: false, outOpen: false, cache: new Map(), loading: new Set() };

const CHG_CLASS = {
  modificado: 'm',
  nuevo: 'n',
  borrado: 'd',
  renombrado: 'm',
  copiado: 'n',
  'en conflicto': 'd',
  'sin cambios pendientes': 'ok'
};
// `attrs`: what makes the row clickable; the robot's block opens the viewer (data-chg-open), the Cambios zone has its own.
function chgRow(f, attrs = `data-chg-open="${esc(f.path)}"`) {
  const nums =
    f.add != null || f.del != null
      ? `<span class="chg-n">${f.add != null ? `<i class="a">+${f.add}</i>` : ''}${f.del ? `<i class="d">−${f.del}</i>` : ''}</span>`
      : '';
  const tip = f.hash
    ? 'Diff de ese commit en el visor (⌘/Ctrl + clic: VS Code)'
    : f.pending
      ? f.status === 'nuevo'
        ? 'Archivo nuevo: se ve completo como agregado en el visor (⌘/Ctrl + clic: VS Code)'
        : 'Abre el diff en el visor (⌘/Ctrl + clic: VS Code)'
      : 'Ya está en un commit: abre el diff de ese commit en el visor (⌘/Ctrl + clic: VS Code)';
  const tag = f.tag ? ` · ${f.tag}` : '';
  return `<button type="button" class="chg-f ${CHG_CLASS[f.status] || 'm'}" ${attrs} title="${esc(tip)}\n${esc(f.path)}"><b>${esc(fileName(f.shown))}</b><span class="chg-dir">${esc(f.shown.includes('/') ? f.shown.slice(0, f.shown.lastIndexOf('/')) : '')}</span>${nums}<span class="chg-s">${esc(f.status)}${esc(tag)}</span></button>`;
}

/* ---------- modes (shared by the robot's block and the Cambios zone) ---------- */
const chgModePref = () => {
  const v = prefGet('chgMode', '');
  return v === 'main' || v === 'last' || v === 'pend' ? v : '';
};
// The mode shown for one repo: what the user chose, else the repo's own default.
const chgModeOf = r => chgModePref() || r.defMode || 'last';
const chgAgo = ms => {
  const m = Math.max(0, Math.round((Date.now() - ms) / 60000));
  return m < 1 ? 'ahora' : m < 60 ? `hace ${m} min` : m < 1440 ? `hace ${Math.round(m / 60)} h` : fmtDay(ms);
};
// Counters and label of the three modes over some repos. The base name comes from the real base («master» if it is).
function chgCounts(repos) {
  const c = { main: 0, last: 0, pend: 0 };
  for (const r of repos) {
    if (!r.isBase) c.main += r.modes.main.count;
    c.last += r.modes.last.count;
    c.pend += r.modes.pend.count;
  }
  const bn = repos.find(r => r.baseName)?.baseName || 'main';
  return { ...c, baseName: bn };
}
function chgSelector(repos, attr, extra = '') {
  const c = chgCounts(repos);
  const cur = chgModePref();
  const auto = repos[0] ? chgModeOf(repos[0]) : 'last';
  const on = k => (cur ? cur === k : auto === k);
  const b = (k, label, tip) => `<button type="button"${on(k) ? ' class="on"' : ''} ${attr}="${k}" title="${esc(tip)}">${esc(label)} <b>${c[k]}</b></button>`;
  return `<span class="zc-seg chg-modes" role="group" aria-label="Qué cambios mostrar">${b('main', `Contra ${c.baseName}`, `Todo lo que la rama tiene distinto de ${c.baseName}: lo commiteado en ella y lo pendiente`)}${b('last', 'Último commit', 'Los archivos de los commits que el robot hizo desde que entró (o el último commit del repo)')}${b('pend', 'Sin commit', 'Lo que está en el árbol de trabajo sin commitear')}</span>${extra}`;
}
function chgCommitHead(c, attrs) {
  const ago = c.date ? chgAgo(Date.parse(c.date)) : '';
  return `<button type="button" class="chg-f cm" ${attrs} title="${esc(c.subject)}\nVer el commit completo"><b>${icon('branch')} ${esc(c.short)}</b><span class="chg-dir">${esc(c.subject)}</span><span class="chg-s">${esc(ago)}</span></button>`;
}

/* One repo in the chosen mode. `rowAttrs(f, extra)` makes a file clickable, `commitAttrs(c, r)` a commit; `q` filters by name.
   Never empty without saying why. */
function chgRepoHtml(r, mode, rowAttrs, commitAttrs, q = '') {
  const hit = f => !q || f.shown.toLowerCase().includes(q);
  const bn = r.baseName || 'main';
  const fetch = r.fetchAt ? `último fetch ${chgAgo(r.fetchAt)}` : 'sin fetch en este clon';
  let body = '';
  if (mode === 'main') {
    const files = r.modes.main.files.filter(hit).map(f => ({ ...f, tag: f.pending ? 'sin commit' : 'en commit' }));
    if (!r.base) body = '<p class="muted">Este repo no tiene una rama base (main/master): no hay contra qué comparar. Mira «Último commit».</p>';
    else if (r.isBase) body = `<p class="muted">Estás en <code>${esc(r.branch)}</code>, la propia base: no hay rama que comparar. «Último commit» muestra lo que el robot commiteó.</p>`;
    else if (!r.modes.main.count) body = `<p class="muted">La rama no tiene diferencias con ${esc(bn)}.</p>`;
    else if (!files.length) body = '<p class="muted">Ningún archivo coincide.</p>';
    else {
      const own = files.filter(f => f.own),
        rest = files.filter(f => !f.own);
      body =
        own.map(f => chgRow(f, rowAttrs(f, ` data-base="${esc(r.mb)}"`))).join('') +
        (rest.length ? `${own.length ? '<div class="chg-sep">Otros archivos de la rama</div>' : ''}${rest.map(f => chgRow(f, rowAttrs(f, ` data-base="${esc(r.mb)}"`))).join('')}` : '') +
        (r.modes.main.more ? `<small class="muted">… y ${r.modes.main.more} más</small>` : '');
    }
    if (r.base && !r.isBase) body += `<small class="muted">base ${esc(r.base)} · ${esc(fetch)}</small>`;
  } else if (mode === 'last') {
    const cms = r.modes.last.commits;
    if (!cms.length) body = '<p class="muted">Este repo todavía no tiene commits.</p>';
    else {
      if (cms.every(c => c.fallback)) body += `<p class="muted">${r.isBase ? `En ${esc(r.branch)}, sin commits nuevos desde que entró` : 'Sin commits nuevos del robot desde que entró'}: este es el último commit del repo.</p>`;
      let shownAny = false;
      for (const c of cms) {
        const files = c.files.filter(hit);
        if (q && !files.length && !`${c.subject} ${c.short}`.toLowerCase().includes(q)) continue;
        shownAny = true;
        body += chgCommitHead(c, commitAttrs(c, r)) + files.map(f => chgRow(f, rowAttrs(f, ` data-hash="${esc(c.hash)}" data-repo="${esc(r.top)}"`))).join('') + (c.more ? `<small class="muted">… y ${c.more} archivos más</small>` : '');
      }
      if (!shownAny) body = '<p class="muted">Ningún archivo ni commit coincide.</p>';
    }
  } else {
    const files = r.modes.pend.files.filter(hit);
    if (!r.modes.pend.count) body = '<p class="muted">Nada sin commit: el árbol de trabajo está limpio.</p>';
    else if (!files.length) body = '<p class="muted">Ningún archivo coincide.</p>';
    else body = files.map(f => chgRow(f, rowAttrs(f, ''))).join('');
  }
  return `<div class="chg-repo"><div class="chg-h"><b>${esc(r.name)}</b>${r.branch ? `<code>${esc(r.branch)}</code>` : ''}</div><small class="muted chg-sum">${esc(r.summary)}</small>${body}</div>`;
}

// «Otros archivos (N)»: edited outside any repo and not temporary, Claude's own or a document; folded.
function chgOutsideHtml(outside, hidden, open, id) {
  if (!outside?.length) return '';
  const h = hidden ? [hidden.ignore ? `${hidden.ignore} temporal${hidden.ignore === 1 ? '' : 'es'} o de Claude` : '', hidden.doc ? `${hidden.doc} documento${hidden.doc === 1 ? '' : 's'} (en Documentos)` : ''].filter(Boolean) : [];
  return `<details class="chg-out" id="${id}"${open ? ' open' : ''}><summary>Otros archivos (${outside.length})</summary>${outside.map(f => chgRow({ ...f, status: 'fuera de git', pending: false })).join('')}${h.length ? `<small class="muted">Sin mostrar: ${esc(h.join(' · '))}</small>` : ''}</details>`;
}

function changesBlock(d) {
  const c = chg.cache.get(d.name);
  if (!d.files && !(c && c.repos.some(r => r.pending))) return '';
  if (chg.open && !c && !chg.loading.has(d.name)) setTimeout(() => loadChanges(d.name)); // abierto y cambiaste de robot
  let body = '';
  if (chg.loading.has(d.name) && !c) body = `<div aria-busy="true" aria-label="Consultando git">${skeleton(4)}</div>`;
  else if (c) {
    const rowAttrs = (f, extra) => `data-chg-open="${esc(f.path)}"${extra}`;
    const commitAttrs = (cm, r) => `data-chg-commit="${esc(cm.hash)}" data-repo="${esc(r.top)}"`;
    body =
      (c.repos.length ? chgSelector(c.repos, 'data-chg-mode') : '') +
      c.repos.map(r => chgRepoHtml(r, chgModeOf(r), rowAttrs, commitAttrs)).join('') +
      chgOutsideHtml(c.outside, c.outsideHidden, chg.outOpen, 'chg-out') +
      `<small class="muted chg-at">Consultado ${fmtTime(c.at, { second: '2-digit' })}</small>`;
  }
  const pend = c ? c.repos.reduce((n, r) => n + r.modes.pend.count, 0) : null;
  const sum = `${icon('receipt')} Cambios <small>${d.files} archivo${d.files === 1 ? '' : 's'} tocado${d.files === 1 ? '' : 's'}${pend != null ? ` · ${pend} sin commit` : ''}</small>`;
  return `<details class="rp-block chg" id="chg-box"${chg.open ? ' open' : ''}><summary><h4>${sum}</h4><button type="button" class="btn sm ghost chg-ref" data-chg-refresh title="Vuelve a consultar git (sin fetch: usa lo que hay en este clon)">↻</button></summary><div class="chg-list">${body}</div></details>`;
}

// The files shown in a list container, in screen order: what [ and ] walk in the viewer.
function chgNav(list, sel) {
  return [...list.querySelectorAll(sel)].map(b => ({ path: b.dataset.chgOpen || b.dataset.zcFile, hash: b.dataset.hash || '', repo: b.dataset.repo || '', base: b.dataset.base || '' }));
}

async function loadChanges(name) {
  if (chg.loading.has(name)) return;
  chg.loading.add(name);
  schedulePanel();
  try {
    const data = await api('GET', `/api/robots/${encodeURIComponent(name)}/cambios`);
    chg.cache.set(name, { ...data, at: Date.now() });
  } catch {
    /* el robot pudo haberse ido; api() ya avisó */
  } finally {
    chg.loading.delete(name);
    schedulePanel();
  }
}

PANEL.addEventListener(
  'toggle',
  e => {
    if (e.target.id === 'chg-out') return void (chg.outOpen = e.target.open);
    if (e.target.id !== 'chg-box') return;
    chg.open = e.target.open;
    if (chg.open && st.robots.has(st.selected)) loadChanges(st.selected);
    schedulePanel();
  },
  true
);

onClick('[data-chg-refresh]', (_, e) => {
  e.preventDefault();
  chg.open = true;
  $('#chg-box', PANEL)?.setAttribute('open', '');
  loadChanges(st.selected);
});
onClick('[data-chg-open]', async (f, e) => {
  if (!(e.metaKey || e.ctrlKey)) {
    // The viewer, with the files on screen as the list to walk with [ and ]
    return openDiff({
      owner: st.selected,
      live: true,
      nav: chgNav(f.closest('.chg-list'), '[data-chg-open]'),
      path: f.dataset.chgOpen,
      base: f.dataset.base || '',
      commit: f.dataset.hash ? { repo: f.dataset.repo, hash: f.dataset.hash } : null
    });
  }
  const r = await api('POST', `/api/robots/${encodeURIComponent(st.selected)}/cambios-abrir`, { path: f.dataset.chgOpen }).catch(
    () => null
  );
  if (r)
    toast(
      r.mode === 'diff' ? 'Abierto en VS Code: el último commit a la izquierda, el archivo de hoy a la derecha' : 'Abierto en el editor'
    );
});

onClick('[data-chg-mode]', f => {
  prefSet('chgMode', f.dataset.chgMode);
  schedulePanel();
});
onClick('[data-chg-commit]', f => openDiff({ owner: st.selected, live: true, commit: { repo: f.dataset.repo, hash: f.dataset.chgCommit } }));

// File clashes: another live robot edited the same file. A warning only; «Entendido» silences it until either edits again.
function clashBox(d) {
  if (!d.clashes?.length) return '';
  const rows = d.clashes
    .map(
      c =>
        `<div class="clash-row"><span>${icon('warn')} También editó este archivo: <b title="${esc(c.file)}">${esc(shownPath(c.file))}</b> <small>(${c.with.map(esc).join(', ')})</small></span><button type="button" class="btn sm" data-act="clash-ack" data-file="${esc(c.file)}">Entendido</button></div>`
    )
    .join('');
  return `<div class="alert clash-box" id="clash-box">${rows}</div>`;
}
const shownPath = p => p.split('/').slice(-2).join('/'); // parent folder + file name, enough to recognize it

// Stalled robot (no activity for a while): says since when and offers «Mirar», which opens its tmux window in Terminal.
function stalledBox(d) {
  if (!d.stalled) return '';
  const at = new Date(lastEventMs(d)).toTimeString().slice(0, 5);
  return `<div class="alert stall-box" id="stall-box"><b>${icon('sleep')} Estancado desde las ${at} (${fmtDur(idleMs(d))})</b><span class="note">Sin herramientas, subagentes ni mensajes. Puede estar en un comando largo o colgado: mira su consola.</span><div class="row"><button type="button" class="btn sm" data-act="console">Mirar</button></div></div>`;
}
