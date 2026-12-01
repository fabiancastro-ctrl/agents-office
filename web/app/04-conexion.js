/* ---------- versión nueva ---------- */
// version-pure:start
// Is the daemon's build another one than the code this page runs? Only when both are known (an old daemon sends none).
const buildChanged = (mine, theirs) => !!mine && !!theirs && mine !== theirs;
// What to do about it: reload now, or only offer it (the user is typing, a dialog is open, or we already reloaded once for
// this very build, which would otherwise loop if something cached the old bundle).
const reloadAction = ({ typing, modalOpen, alreadyReloaded }) => (typing || modalOpen || alreadyReloaded ? 'banner' : 'reload');
// version-pure:end
function userIsBusy() {
  const typing = [...document.querySelectorAll('textarea, input[type=text], input[type=search], input:not([type])')].some(
    el => !el.hidden && String(el.value || '').trim() !== ''
  );
  const modalOpen = !!document.querySelector('dialog[open]'); // the robot window, the document viewer, the big editor, the sleep forms
  return { typing, modalOpen };
}
function onNewBuild(build) {
  let done = false;
  try {
    done = sessionStorage.getItem('office.reloadedFor') === build;
  } catch {
    /* sin sessionStorage */
  }
  const act = reloadAction({ ...userIsBusy(), alreadyReloaded: done });
  if (act === 'reload') {
    try {
      sessionStorage.setItem('office.reloadedFor', build);
    } catch {
      /* sin sessionStorage */
    }
    location.reload();
    return;
  }
  if ($('#newver')) return;
  const b = document.createElement('div');
  b.id = 'newver';
  b.className = 'newver';
  b.innerHTML = 'Hay una versión nueva · <button type="button" class="btn sm">Recargar</button>';
  b.querySelector('button').onclick = () => location.reload();
  b.setAttribute('popover', 'manual');
  document.body.appendChild(b);
  showFloat(b); // it shows up exactly when a dialog is open: it must be clickable over it
}

/* ---------- conexión ---------- */
function connect() {
  const es = new EventSource('/api/events');
  es.onopen = () => {
    const c = $('#conn');
    c.textContent = 'conectado';
    c.className = 'tag ok';
  };
  es.onerror = () => {
    const c = $('#conn');
    c.textContent = 'sin conexión, reintentando';
    c.className = 'tag bad';
  };
  es.onmessage = ev => {
    const m = JSON.parse(ev.data);
    if (m.type === 'snapshot') {
      // The daemon restarted with other web/ files: this page is stale (the snapshot still repaints, so nothing is lost).
      if (buildChanged(PAGE_BUILD, m.version?.build)) onNewBuild(m.version.build);
      for (const a of st.robots.values()) {
        vacate(a.data.place, a);
        a.el.remove();
      }
      st.robots.clear();
      st.config = m.config;
      setMapTheme(m.config.mapTheme);
      renderGrowth();
      st.inbox = m.inbox;
      st.routines = m.routines || [];
      st.salas = m.salas || [];
      st.dormidos = m.dormidos || [];
      coordSet(m.coord || null); // 38-coordinador.js
      st.favorites = m.favorites || [];
      st.pins = m.pins || [];
      st.memoria = m.memoria || { notas: 0, propuestas: 0, porRevisar: 0 };
      renderCuadBadge();
      renderPinsBadge();
      setArchCount(m.archiveCount || 0);
      st.door = m.door || [];
      renderDoor();
      st.fame = m.fame || null;
      setSetup(m.setup);
      renderInboxBadge();
      // Al recargar sigue en la sala donde estabas (#sala=<id> en la dirección), si todavía existe.
      const hv = st.view || (location.hash.match(/^#sala=([\w-]+)$/) || [])[1];
      st.view = st.salas.some(s => s.id === hv) ? hv : null;
      m.robots.forEach(r => upsert(r, true));
      // 6 · Enlace directo: #robot=<nombre> abre la oficina en ese robot (una vez, al cargar).
      const rh = (location.hash.match(/^#robot=([\w-]+)$/) || [])[1];
      if (rh && !st.linked && st.robots.has(rh)) {
        st.linked = true;
        setTimeout(() => select(rh), 60);
      }
      layout();
      PANEL.dataset.view = ''; // tras reconectar, repintado completo (el log pudo cambiar)
      renderRoutineChips();
      renderSalaChips();
      renderMeta();
      renderPanel();
      notif.known = null;
      st.ready = true; // el siguiente checkAlerts toma esto como punto de partida
    } else if (m.type === 'robot') {
      upsert(m.robot);
    } else if (m.type === 'setup') onSetupSaved(m);
    else if (m.type === 'config') {
      st.config = m.config;
      setMapTheme(m.config.mapTheme);
      renderGrowth();
      renderMeta();
      cuentasConfigChanged(); // 29-cuentas.js: the accounts panel follows the registry
      cafeteraConfigChanged(); // 31-cafetera.js: so does the coffee-pot menu
      if (st.selected === '@new') schedulePanel();
    } else if (m.type === 'salas') {
      st.salas = m.salas;
      if (st.view && !viewExists(st.view)) {
        leaveSala();
        toast('La sala se cerró: volviste a la oficina.');
      }
      if (st.view && !isRtView(st.view)) renderBoard();
      renderSalaChips();
      if (st.selected === '@war' || st.selected?.startsWith('@sala:')) schedulePanel();
    } else if (m.type === 'dormidos') onDormidos(m.dormidos);
    else if (m.type === 'coord') coordSet(m.coord);
    else if (m.type === 'coord-live') {
      if (st.coord) st.coord.live = m.text;
      coordLive(m.text);
    }
    else if (m.type === 'routines') {
      st.routines = m.routines;
      renderRoutineChips();
      renderMeta();
      if (st.selected === '@cron') schedulePanel();
    } else if (m.type === 'log') {
      const a = st.robots.get(m.name);
      if (a) {
        // Llega en orden casi siempre; si es más viejo que el último (el transcript se guarda en tandas), va en su
        // lugar y se repinta esa conversación.
        let k = a.log.length;
        while (k > 0 && a.log[k - 1].at > m.entry.at) k--;
        a.log.splice(k, 0, m.entry);
        const views = [
          [st.selected === m.name, $('#log', PANEL)],
          [st.side === m.name, $('#side .sd-log')]
        ];
        for (const [on, lg] of views) {
          if (!on || !lg) continue;
          if (k === a.log.length - 1) {
            appendLog(m.entry, a, lg);
            continue;
          }
          const bottom = lg.scrollTop + lg.clientHeight >= lg.scrollHeight - 30;
          lg.innerHTML = renderLog(a.log, m.name);
          markPins(lg);
          if (bottom) lg.scrollTop = lg.scrollHeight;
        }
      }
    } else if (m.type === 'deliver') onDeliver(m.name, m.items);
    else if (m.type === 'inbox') {
      st.inbox = m.inbox;
      renderInboxBadge();
      renderMeta();
      if (st.selected === '@inbox') schedulePanel();
    } else if (m.type === 'left') onLeft(m.name);
    else if (m.type === 'notice') {
      toast(m.text);
      if (/^El equipo de .* terminó/.test(m.text)) SFX.done();
      if (notif.on) {
        beep();
        if ('Notification' in window && Notification.permission === 'granted')
          try {
            new Notification('Oficina de Agentes', { body: m.text });
          } catch {
            /* sin notificación */
          }
      }
    } else if (m.type === 'archive') {
      setArchCount(m.count);
      if (st.selected === '@archivo') loadArchivo();
    } else if (m.type === 'pins') {
      st.pins = m.pins;
      renderPinsBadge();
      markPins();
      if (st.selected === '@pins') schedulePanel();
    } else if (m.type === 'memoria') onMemoria(m.memoria);
    else if (m.type === 'fame') {
      st.fame = m.fame;
    } else if (m.type === 'door') {
      st.door = m.door;
      renderDoor();
    } else if (m.type === 'favorites') {
      st.favorites = m.favorites;
      if (st.selected === '@new') schedulePanel();
    }
  };
}

async function api(method, url, body) {
  const res = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    toast(data.error || `Error ${res.status}`);
    throw new Error(data.error);
  }
  return data;
}

function toast(msg, ic) {
  const t = $('#toast');
  if (ic) t.innerHTML = `${icon(ic)} ${esc(msg)}`;
  else t.textContent = msg;
  showFloat(t);
  clearTimeout(toast.t);
  toast.t = setTimeout(() => hideFloat(t), 4500);
}
