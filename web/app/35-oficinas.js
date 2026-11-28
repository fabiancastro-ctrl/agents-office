/* ---------- Oficinas: pestañas del edificio dentro de la oficina ---------- */
// One browser tab, one thing loaded at a time (the building or one office). The header lists the open offices with how many
// robots work and how many need you; the counters come from the building (GET /api/offices?brief=1, CORS for local origins)
// every ~10 s, and the current office from its own state. Going to another one fades out and zooms into its tab, then
// location.href with ?desde=<this office> so the other page does a soft entrance.

// otabs-pure:start
// Same rule as the cards, the rooms and the title: waiting for you, asking to launch robots, or console lost.
function needsYou(d) {
  return d.state === 'input' || !!d.spawnReq || !!d.consoleLost;
}
// Offices whose «need you» went up since the last reading. prev: Map name -> need (null on the first reading, which
// never rings: it was already like that). A stopped office counts as 0.
function needRises(prev, offices) {
  if (!prev) return [];
  return offices.filter(o => o.running && (o.need || 0) > (prev.get(o.name) || 0)).map(o => o.name);
}
const needMap = offices => new Map(offices.map(o => [o.name, o.running ? o.need || 0 : 0]));
// otabs-pure:end

const TAB_EVERY_MS = 10000;
const lobbyUrl = () => `http://127.0.0.1:${st.config?.lobbyPort || 4700}`;
const withFrom = (url, from) => `${url.replace(/\/+$/, '')}/?desde=${encodeURIComponent(from)}`;
const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

function currentOffice() {
  const port = Number(location.port);
  const o = tabs.list?.find(x => x.port === port);
  return o ? o.name : st.config?.name || 'oficina';
}
function tabItems() {
  const me = currentOffice();
  const lobby = tabs.ok
    ? `<a class="otab lobby" data-go href="${esc(withFrom(lobbyUrl(), me))}" title="Volver al edificio">🏢 Edificio</a>`
    : `<span class="otab lobby down" aria-disabled="true" title="El edificio no responde (office lobby)">🏢 Edificio</span>`;
  const others = (tabs.list || []).map(o => {
    const cur = o.port === Number(location.port);
    const cnt = o.running && !cur;
    const counters = `${cnt && o.working ? `<span class="otc w" title="${o.working} robot${o.working === 1 ? '' : 's'} trabajando">●${o.working}</span>` : ''}${
      cnt && o.need ? `<span class="otc n" title="${o.need} te necesita${o.need === 1 ? '' : 'n'}">?${o.need}</span>` : ''
    }`;
    const cls = `otab${cur ? ' cur' : ''}${tabs.pinging.has(o.name) ? ' ping' : ''}`;
    if (cur) return `<span class="${cls}" aria-current="page" data-name="${esc(o.name)}">${esc(o.name)}</span>`;
    if (!o.running) return `<span class="otab down" aria-disabled="true" title="Oficina detenida: no se puede entrar" data-name="${esc(o.name)}">${esc(o.name)}</span>`;
    return `<a class="${cls}" data-go data-name="${esc(o.name)}" href="${esc(withFrom(o.url, me))}" title="Ir a ${esc(o.title || o.name)}">${esc(o.name)}${counters}</a>`;
  });
  return lobby + others.join('');
}
function renderTabs() {
  const nav = $('#otabs');
  if (!nav) return;
  const items = tabItems();
  const needAll = tabs.otherNeed;
  const html = `<div class="otabs-in">${items}</div><div class="otabs-menu"><button class="otab menu-btn${tabs.pinging.size ? ' ping' : ''}" id="otabs-btn" type="button" aria-expanded="${tabs.menuOpen}" aria-haspopup="true">Oficinas ▾${needAll ? `<span class="otc n">?${needAll}</span>` : ''}</button><div class="otabs-pop" ${tabs.menuOpen ? '' : 'hidden'}>${items}</div></div>`;
  if (tabs.html === html) return;
  tabs.html = html;
  nav.innerHTML = html;
}
async function pollTabs() {
  if (document.hidden) return; // nobody is looking: no request until the tab is visible again
  if (!st.config?.lobbyPort) return void setTimeout(pollTabs, 400); // the building's port comes with the first state
  try {
    const r = await fetch(`${lobbyUrl()}/api/offices?brief=1`, { cache: 'no-store' });
    const { offices } = await r.json();
    tabs.ok = true;
    tabs.list = offices;
    const rises = needRises(tabs.prev, offices).filter(n => n !== currentOffice());
    tabs.prev = needMap(offices);
    tabs.otherNeed = offices.filter(o => o.running && o.port !== Number(location.port)).reduce((n, o) => n + (o.need || 0), 0);
    if (rises.length) {
      rises.forEach(n => tabs.pinging.add(n));
      setTimeout(() => {
        rises.forEach(n => tabs.pinging.delete(n));
        renderTabs();
      }, 1400);
      SFX.needOther(); // once per rise, not per poll; silent if sounds are off
    }
  } catch {
    tabs.ok = false;
  }
  renderTabs();
  updateTitle(notif.known?.size || 0);
}
function leaveTo(a) {
  const href = a.href;
  if (reducedMotion()) return void (location.href = href);
  const r = a.getBoundingClientRect();
  document.body.style.transformOrigin = `${r.left + r.width / 2 + scrollX}px ${r.top + r.height / 2 + scrollY}px`;
  const go = () => {
    location.href = href;
  };
  const anim = document.body.animate(
    [
      { opacity: 1, transform: 'scale(1)' },
      { opacity: 0, transform: 'scale(1.15)' }
    ],
    { duration: 320, easing: 'ease-in', fill: 'forwards' }
  );
  anim.finished.then(go, go);
}
document.addEventListener('click', e => {
  const a = e.target.closest?.('#otabs a[data-go]');
  if (a) {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button) return; // new tab: let the browser do it
    e.preventDefault();
    return leaveTo(a);
  }
  const btn = e.target.closest?.('#otabs-btn');
  if (btn) {
    tabs.menuOpen = !tabs.menuOpen;
    tabs.html = '';
    return renderTabs();
  }
  if (tabs.menuOpen && !e.target.closest?.('.otabs-pop')) {
    tabs.menuOpen = false;
    tabs.html = '';
    renderTabs();
  }
});
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && tabs.menuOpen) {
    tabs.menuOpen = false;
    tabs.html = '';
    renderTabs();
  }
});
// Coming back with the browser's Back button restores the faded page: undo the exit.
addEventListener('pageshow', e => {
  if (e.persisted) document.body.getAnimations().forEach(x => x.cancel());
});
// Arrived from the building or another office (?desde=): the soft entrance already runs from CSS (html.desde); the
// parameter is removed so a reload or a shared link does not repeat it.
if (/[?&]desde=/.test(location.search)) history.replaceState(null, '', location.pathname + location.hash);

setInterval(pollTabs, TAB_EVERY_MS);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) pollTabs();
});
pollTabs();
