// «Cambios» tab of the right column: per robot (live, and archived ones of the last 24 h), per repo: the files it touched
// with their state and the commits it made since it came in. Git is asked only when the tab is open, with «↻» and when the
// viewer needs it; every other event just redraws the last answer.
const zc = { data: null, loading: false, filter: prefGet('zcFilter', 'pend') === 'all' ? 'all' : 'pend', q: '' };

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

const zcAgo = t => {
  const m = Math.max(0, Math.round((Date.now() - Date.parse(t)) / 60000));
  return m < 1 ? 'ahora' : m < 60 ? `hace ${m} min` : m < 1440 ? `hace ${Math.round(m / 60)} h` : fmtDay(t);
};

function zoneHtml() {
  const bar = $('#pane-cambios');
  for (const b of bar.querySelectorAll('[data-zc-filter]')) b.classList.toggle('on', b.dataset.zcFilter === zc.filter);
  if (!zc.data) return zc.loading ? `<div aria-busy="true" aria-label="Consultando git">${skeleton(5)}</div>` : '<p class="rc-empty">Sin consultar todavía. Pulsa ↻.</p>';
  const q = zc.q.trim().toLowerCase();
  const pend = zc.filter === 'pend';
  const html = zc.data.owners
    .map(o => {
      const repos = o.repos
        .map(r => {
          const files = r.files.filter(f => (!pend || f.pending) && (!q || f.shown.toLowerCase().includes(q)));
          const commits = pend ? [] : r.commits.filter(c => !q || `${c.subject} ${c.short}`.toLowerCase().includes(q));
          if (!files.length && !commits.length) return '';
          const own = `data-zc-owner="${esc(o.key)}"`;
          const fileRows = files.map(f => chgRow(f, `data-zc-file="${esc(f.path)}" ${own} data-zc-live="${o.live ? 1 : 0}"`)).join('');
          const commitRows = commits
            .map(
              c =>
                `<button type="button" class="chg-f cm" data-zc-commit="${esc(c.hash)}" data-zc-repo="${esc(r.top)}" ${own} title="${esc(c.subject)}\n${esc(c.author)} · ${esc(dvWhen(c.date))}"><b>${icon('branch')} ${esc(c.short)}</b><span class="chg-dir">${esc(c.subject)}</span><span class="chg-s">${esc(zcAgo(c.date))}</span></button>`
            )
            .join('');
          const note = commits.length && !r.filtered ? '<small class="muted">Commits sin filtrar por archivos (el robot no editó archivos aquí).</small>' : '';
          return `<div class="chg-repo"><div class="chg-h"><b>${esc(r.name)}</b>${r.branch ? `<code>${esc(r.branch)}</code>` : ''}<small>${r.pending ? `${r.pending} sin commit` : 'todo en commits'}</small></div>${fileRows}${commits.length ? `<div class="chg-sep">Commits del robot${r.commits.length >= 30 ? ' (los últimos 30)' : ''}</div>${commitRows}${note}` : ''}</div>`;
        })
        .join('');
      if (!repos) return '';
      return `<section class="zc-bot"><h4>${icon('bot')} ${esc(o.name)} <small>${o.live ? 'en la oficina' : `se fue ${esc(zcAgo(o.leftAt))}`}</small></h4>${repos}</section>`;
    })
    .join('');
  const at = `<small class="muted chg-at">Consultado ${fmtTime(zc.data.at, { second: '2-digit' })}</small>`;
  return (html || `<p class="rc-empty">${q ? 'Ningún archivo coincide.' : pend ? 'Nada sin commit. «Todo» muestra también los commits.' : 'Ningún robot tocó archivos.'}</p>`) + at;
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

$('#pane-cambios').addEventListener('click', e => {
  const flt = e.target.closest('[data-zc-filter]');
  if (flt) {
    zc.filter = flt.dataset.zcFilter;
    prefSet('zcFilter', zc.filter);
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
    const o = zc.data?.owners.find(x => x.key === key);
    const q = zc.q.trim().toLowerCase(),
      pend = zc.filter === 'pend';
    const nav = (o?.repos || [])
      .flatMap(r => r.files)
      .filter(f => (!pend || f.pending) && (!q || f.shown.toLowerCase().includes(q)))
      .map(f => f.path);
    return openDiff({ owner: key, live, nav: [...new Set(nav)], path: file.dataset.zcFile });
  }
  const cm = e.target.closest('[data-zc-commit]');
  if (cm) openDiff({ owner: key, live, commit: { repo: cm.dataset.zcRepo, hash: cm.dataset.zcCommit } });
});
$('#zc-q').addEventListener('input', e => {
  zc.q = e.target.value;
  paintZone();
});
