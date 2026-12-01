/* ---------- Oficinas: pestañas del edificio dentro de la oficina ---------- */
// One browser tab, one thing loaded at a time (the building or one office). The header lists the open offices with how many
// robots work and how many need you; the counters come from the building (GET /api/offices?brief=1, CORS for local origins)
// every ~10 s, and the current office from its own state. The tabs are plain links; the page change is a cross-document
// view transition (@view-transition in style.css).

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
// Served from the building (/o/<name>/) everything is same-origin: the building is this origin's root and each office is
// its /o/<name>/ path. Standalone (own port) it keeps pointing at the ports, as before.
const lobbyUrl = () => (IN_BUILDING ? location.origin : `http://127.0.0.1:${st.config?.lobbyPort || 4700}`);
const officeUrl = o => (IN_BUILDING ? `${location.origin}${o.path || `/o/${o.name}/`}` : o.url);
const isCurrent = o => (IN_BUILDING ? o.name === OFFICE_KEY : o.port === Number(location.port));


function currentOffice() {
  const o = tabs.list?.find(isCurrent);
  return o ? o.name : OFFICE_KEY || st.config?.name || 'oficina';
}
function tabItems() {
  const me = currentOffice();
  const lobby = tabs.ok
    ? `<a class="otab lobby" href="${esc(lobbyUrl())}" title="Volver al edificio">🏢 Edificio</a>`
    : `<span class="otab lobby down" aria-disabled="true" title="El edificio no responde (office lobby)">🏢 Edificio</span>`;
  const others = (tabs.list || []).map(o => {
    const cur = isCurrent(o);
    const cnt = o.running && !cur;
    const counters = `${cnt && o.working ? `<span class="otc w" title="${o.working} robot${o.working === 1 ? '' : 's'} trabajando">●${o.working}</span>` : ''}${
      cnt && o.need ? `<span class="otc n" title="${o.need} te necesita${o.need === 1 ? '' : 'n'}">?${o.need}</span>` : ''
    }`;
    const cls = `otab${cur ? ' cur' : ''}${tabs.pinging.has(o.name) ? ' ping' : ''}`;
    if (cur) return `<span class="${cls}" aria-current="page" data-name="${esc(o.name)}">${esc(o.name)}</span>`;
    if (!o.running) return `<span class="otab down" aria-disabled="true" title="Oficina detenida: no se puede entrar" data-name="${esc(o.name)}">${esc(o.name)}</span>`;
    return `<a class="${cls}" data-name="${esc(o.name)}" href="${esc(officeUrl(o).replace(/\/+$/, '') + '/')}" title="Ir a ${esc(o.title || o.name)}">${esc(o.name)}${counters}</a>`;
  });
  return lobby + others.join('');
}
function renderTabs() {
  const nav = $('#otabs');
  if (!nav) return;
  const items = tabItems();
  const needAll = tabs.otherNeed;
  const label = `Oficinas ▾${needAll ? `<span class="otc n">?${needAll}</span>` : ''}`;
  const cls = `otab menu-btn${tabs.pinging.size ? ' ping' : ''}`;
  const html = `${cls}|${label}|${items}`;
  if (tabs.html === html) return;
  tabs.html = html;
  // The popover element is built once and only its content is replaced, so a refresh does not close an open menu.
  if (!nav.firstElementChild)
    nav.innerHTML = `<div class="otabs-in"></div><div class="otabs-menu"><button id="otabs-btn" type="button" popovertarget="otabs-pop" aria-controls="otabs-pop" aria-expanded="false" aria-haspopup="true"></button><div class="otabs-pop" id="otabs-pop" popover="auto" data-anchor="#otabs-btn" data-align="start"></div></div>`;
  $('.otabs-in', nav).innerHTML = items;
  const btn = $('#otabs-btn', nav);
  btn.className = cls;
  btn.innerHTML = label;
  $('#otabs-pop', nav).innerHTML = items;
}
async function pollTabs() {
  if (document.hidden) return; // nobody is looking: no request until the tab is visible again
  if (!IN_BUILDING && !st.config?.lobbyPort) return void setTimeout(pollTabs, 400); // the building's port comes with the first state
  try {
    // Absolute URL on purpose: the shadowed fetch only prefixes paths, and the building's API is NOT under /o/<name>/.
    const r = await fetch(`${lobbyUrl()}/api/offices?brief=1`, { cache: 'no-store' });
    const { offices } = await r.json();
    tabs.ok = true;
    tabs.list = offices;
    const rises = needRises(tabs.prev, offices).filter(n => n !== currentOffice());
    tabs.prev = needMap(offices);
    tabs.otherNeed = offices.filter(o => o.running && !isCurrent(o)).reduce((n, o) => n + (o.need || 0), 0);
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

setInterval(pollTabs, TAB_EVERY_MS);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) pollTabs();
});
pollTabs();
