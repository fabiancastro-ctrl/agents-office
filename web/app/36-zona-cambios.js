// «Cambios» tab of the right column: per robot (live, and archived ones of the last 24 h), per repo, in one of three modes
// (the same as the robot's own block): «Contra main», «Último commit», «Sin commit». Git is asked only when the tab is
// open, with «↻» and when the viewer needs it; every other event just redraws the last answer.
const zc = { data: null, loading: false, q: '', outOpen: false };

async function loadZone() {
  if (zc.loading) return;
  zc.loading = true;
  paintZone();
  try {
    zc.data = await api('GET', '/api/cambios');
  } catch {
    /* api() already warned */
  } finally {
    zc.loading = false;
    paintZone();
  }
}

function zoneHtml() {
  const modes = $('#zc-modes');
  const repos = zc.data ? zc.data.owners.flatMap(o => o.repos) : [];
  const mh = repos.length ? chgSelector(repos, 'data-zc-mode') : '';
  if (modes && modes._h !== mh) {
    modes._h = mh;
    modes.innerHTML = mh;
  }
  if (!zc.data) return zc.loading ? `<div aria-busy="true" aria-label="Consultando git">${skeleton(5)}</div>` : '<p class="rc-empty">Sin consultar todavía. Pulsa ↻.</p>';
  const q = zc.q.trim().toLowerCase();
  const html = zc.data.owners
    .map(o => {
      const own = `data-zc-owner="${esc(o.key)}" data-zc-live="${o.live ? 1 : 0}"`;
      const rowAttrs = (f, extra) => `data-zc-file="${esc(f.path)}" ${own}${extra}`;
      const commitAttrs = (c, r) => `data-zc-commit="${esc(c.hash)}" data-zc-repo="${esc(r.top)}" ${own}`;
      const body = o.repos.map(r => chgRepoHtml(r, chgModeOf(r), rowAttrs, commitAttrs, q)).join('') + chgOutsideHtml(o.outside, o.outsideHidden, zc.outOpen, `zc-out-${esc(o.key)}`);
      if (!body) return '';
      return `<section class="zc-bot"><h4>${icon('bot')} ${esc(o.name)} <small>${o.live ? 'en la oficina' : `se fue ${esc(chgAgo(Date.parse(o.leftAt)))}`}</small></h4>${body}</section>`;
    })
    .join('');
  const at = `<small class="muted chg-at">Consultado ${fmtTime(zc.data.at, { second: '2-digit' })}</small>`;
  return (html || `<p class="rc-empty">${q ? 'Ningún archivo coincide.' : 'Ningún robot tocó archivos.'}</p>`) + at;
}

function paintZone() {
  const box = $('#zc-list');
  if (!box || colUi.tab !== 'cambios') return;
  const h = zoneHtml();
  if (box._h !== h) {
    box._h = h;
    box.innerHTML = h;
  }
}

$('#pane-cambios').addEventListener(
  'toggle',
  e => {
    if (e.target.id?.startsWith('zc-out-')) zc.outOpen = e.target.open;
  },
  true
);
$('#pane-cambios').addEventListener('click', e => {
  const mode = e.target.closest('[data-zc-mode]');
  if (mode) {
    prefSet('chgMode', mode.dataset.zcMode);
    return paintZone();
  }
  if (e.target.closest('#zc-ref')) return loadZone();
  const own = e.target.closest('[data-zc-owner]');
  if (!own) return;
  const key = own.dataset.zcOwner,
    live = own.dataset.zcLive === '1';
  const file = e.target.closest('[data-zc-file]');
  if (file) {
    if (e.metaKey || e.ctrlKey) {
      if (live) api('POST', `/api/robots/${encodeURIComponent(key)}/cambios-abrir`, { path: file.dataset.zcFile }).catch(() => {});
      return;
    }
    // the files of this robot on screen, in order, for [ and ]
    const nav = [...$('#zc-list').querySelectorAll('[data-zc-file]')]
      .filter(b => b.dataset.zcOwner === key)
      .map(b => ({ path: b.dataset.zcFile, hash: b.dataset.hash || '', repo: b.dataset.repo || '', base: b.dataset.base || '' }));
    return openDiff({
      owner: key,
      live,
      nav,
      path: file.dataset.zcFile,
      base: file.dataset.base || '',
      commit: file.dataset.hash ? { repo: file.dataset.repo, hash: file.dataset.hash } : null
    });
  }
  const cm = e.target.closest('[data-zc-commit]');
  if (cm) openDiff({ owner: key, live, commit: { repo: cm.dataset.zcRepo, hash: cm.dataset.zcCommit } });
});
$('#zc-q').addEventListener('input', e => {
  zc.q = e.target.value;
  paintZone();
});
