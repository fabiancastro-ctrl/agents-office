/* ---------- dormir ---------- */
// «Mandar a dormir»: un relevo diferido (daemon/lib/dormir.mjs). El robot deja su resumen, se cierra su consola y queda en el
// Dormitorio del mapa hasta que se cumpla una condición (una hora, tu aviso, un PR o un ticket de Nexus). Nada de esto toca
// «Dormido: Xh sin actividad» (isSleepy, 12-panel.js): aquello es un robot quieto; esto, uno que tú mandaste a dormir.
const dormModal = {};
function closeDormModal() {
  dormModal.el?.remove();
  dormModal.el = null;
}
function openDormModal(html) {
  closeDormModal();
  const el = document.createElement('div');
  el.className = 'modal dorm-modal';
  el.innerHTML = `<div class="card dorm-card" role="dialog" aria-modal="true">${html}</div>`;
  el.addEventListener('click', e => {
    if (e.target === el || e.target.closest('[data-dm-close]')) closeDormModal();
  });
  document.body.appendChild(el);
  dormModal.el = el;
  return el;
}
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && dormModal.el) {
    e.stopPropagation();
    closeDormModal();
  }
});

// Fecha local para <input type="datetime-local"> (AAAA-MM-DDTHH:MM).
const toLocalInput = t => {
  const d = new Date(t),
    p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
};
// Los mismos campos que el despertador de 05-rutinas.js (WAKE_EV), con ids dm-*. `init` = { cond, text } para editar.
function dormirFields(init = {}) {
  const c = init.cond || { kind: 'time' },
    when = c.kind === 'manual' ? 'manual' : c.kind === 'time' ? 'time' : 'event';
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(9, 0, 0, 0);
  const at = c.kind === 'time' ? toLocalInput(c.at) : toLocalInput(tomorrow);
  const evKind = c.kind === 'nexus' ? 'nexus' : 'pr';
  const std = ['any', 'completed'].includes(c.to);
  return `<div class="field full"><label for="dm-text">Mensaje al despertar</label><textarea id="dm-text" rows="3" placeholder="Ej.: revisa si ya mergearon el PR y sigue con el despliegue">${esc(init.text || '')}</textarea></div>
    <fieldset class="dm-when"><legend>Cuándo despertarlo</legend>
      <label class="check"><input type="radio" name="dm-when" value="time" ${when === 'time' ? 'checked' : ''}> A una fecha y hora</label>
      <div class="field dm-sub" data-dm-for="time"><input id="dm-at" type="datetime-local" value="${esc(at)}" aria-label="Fecha y hora"></div>
      <label class="check"><input type="radio" name="dm-when" value="manual" ${when === 'manual' ? 'checked' : ''}> Cuando yo lo despierte</label>
      <label class="check"><input type="radio" name="dm-when" value="event" ${when === 'event' ? 'checked' : ''}> Cuando pase algo con un PR o con Nexus</label>
      <div class="dm-sub" data-dm-for="event">
        <div class="field"><label for="dm-ev-kind">Esperar a que…</label><select id="dm-ev-kind"><option value="pr" ${evKind === 'pr' ? 'selected' : ''}>un PR…</option><option value="nexus" ${evKind === 'nexus' ? 'selected' : ''}>un ticket de Nexus…</option></select></div>
        <div class="field" data-dm-ev="pr"><label for="dm-pr-ref">PR</label><input id="dm-pr-ref" placeholder="nr-frontend#472, owner/repo#12 o la URL" autocomplete="off" value="${esc(c.kind === 'pr' ? c.ref || `${c.repo}#${c.number}` : '')}"></div>
        <div class="field" data-dm-ev="pr"><label for="dm-pr-event">Cuando</label><select id="dm-pr-event">${Object.entries(WAKE_EV)
          .map(([k, l]) => `<option value="${k}" ${c.kind === 'pr' && c.event === k ? 'selected' : ''}>${l}</option>`)
          .join('')}</select></div>
        <div class="field" data-dm-ev="nexus"><label for="dm-nx-key">Ticket</label><input id="dm-nx-key" placeholder="INT-40" autocomplete="off" value="${esc(c.kind === 'nexus' ? c.key : '')}"></div>
        <div class="field" data-dm-ev="nexus"><label for="dm-nx-to">Cuando</label><select id="dm-nx-to"><option value="any" ${c.kind === 'nexus' && c.to === 'any' ? 'selected' : ''}>cambie de estado</option><option value="completed" ${c.kind === 'nexus' && c.to === 'completed' ? 'selected' : ''}>se complete (Hecho)</option><option value="custom" ${c.kind === 'nexus' && !std ? 'selected' : ''}>pase a un estado…</option></select><input id="dm-nx-state" placeholder="Ej.: En revisión" value="${esc(c.kind === 'nexus' && !std ? c.to : '')}"></div>
      </div>
    </fieldset>`;
}
// Muestra solo los campos del «cuándo» elegido.
function wireDormirFields(root) {
  const sync = () => {
    const when = root.querySelector('[name="dm-when"]:checked')?.value,
      ev = root.querySelector('#dm-ev-kind')?.value,
      to = root.querySelector('#dm-nx-to')?.value;
    for (const el of root.querySelectorAll('[data-dm-for]')) el.hidden = el.dataset.dmFor !== when;
    for (const el of root.querySelectorAll('[data-dm-ev]')) el.hidden = el.dataset.dmEv !== ev;
    const ns = root.querySelector('#dm-nx-state');
    if (ns) ns.hidden = to !== 'custom';
  };
  root.addEventListener('change', sync);
  sync();
}
// Lo que se eligió, listo para la API: { cond, text }. Lanza (y avisa) si falta algo.
function readDormirFields(root) {
  const v = id => root.querySelector(`#${id}`)?.value ?? '';
  const when = root.querySelector('[name="dm-when"]:checked')?.value;
  let cond;
  if (when === 'manual') cond = { kind: 'manual' };
  else if (when === 'event') {
    if (v('dm-ev-kind') === 'nexus') cond = { kind: 'nexus', key: v('dm-nx-key'), to: v('dm-nx-to') === 'custom' ? v('dm-nx-state') : v('dm-nx-to') };
    else cond = { kind: 'pr', ref: v('dm-pr-ref'), event: v('dm-pr-event') };
  } else {
    if (!v('dm-at')) {
      toast('Elige la fecha y hora.');
      throw new Error('sin fecha');
    }
    cond = { kind: 'time', at: new Date(v('dm-at')).toISOString() };
  }
  return { cond, text: v('dm-text').trim() };
}

// Lo que impide dormirlo ahora (el mismo criterio que blockedBy en daemon/lib/relevo.mjs).
function dormirBlock(d) {
  if (d.pendingSubs > 0) return 'tiene subagentes trabajando';
  if (d.hold || d.needsPermission) return 'tiene un permiso pendiente';
  if (d.ask) return 'te hizo una pregunta';
  if (d.spawnReq) return 'pide robots';
  if (d.summaryPending || d.relevoPending || d.dormirPending) return 'está escribiendo un resumen';
  if (d.consoleLost) return 'se le cayó la consola';
  return '';
}
const isClosedBot = d => d.state === 'done' || (d.state === 'input' && !d.needsPermission && !d.hold && !d.ask);

// Caja «Mandar a dormir». target = { kind: 'robot', name } o { kind: 'sala', id }.
function openDormirBox(target) {
  let title, note, block;
  if (target.kind === 'sala') {
    const s = st.salas.find(x => x.id === target.id),
      bots = salaRobots(target.id).map(a => a.data);
    if (!s) return;
    title = `Mandar a dormir la sala «${esc(s.name)}»`;
    block = !bots.length ? 'La sala no tiene robots que mandar a dormir.' : bots.map(d => [d.name, dormirBlock(d)]).filter(x => x[1]).map(([n, w]) => `${n} ${w}`).join('; ');
    const working = bots.filter(d => !isClosedBot(d));
    note = `Se duermen sus ${bots.length} robots, cada uno con su resumen, y la sala queda dormida (conserva su hilo y su contexto y no se cierra). Al despertar entran todos a la misma sala.${working.length ? ` ${working.map(d => d.name).join(', ')} está${working.length === 1 ? '' : 'n'} trabajando: terminará su turno y luego escribirá su resumen.` : ''}`;
  } else {
    const d = st.robots.get(target.name)?.data;
    if (!d) return;
    title = `Mandar a dormir a ${esc(d.name)}`;
    block = dormirBlock(d);
    note = `Escribe un super resumen, se cierra su consola (queda archivado) y no gasta nada hasta despertar: entra con el mismo nombre, aspecto y lugar.${isClosedBot(d) ? '' : ' Está trabajando: terminará su turno y luego escribirá el resumen (las tareas de fondo se cortan).'}${isCold(d) ? ' Lleva más de una hora quieto: la oficina arma el resumen sin tokens.' : ''}`;
  }
  const el = openDormModal(`<div class="mh"><b>${icon('sleep')} ${title}</b><button type="button" class="btn sm ghost" data-dm-close aria-label="Cerrar">✕</button></div>
    <p class="note">${note}</p>
    ${block ? `<div class="alert"><b>${icon('warn')} Ahora no puede dormir</b><span class="note">${esc(block)}</span></div>` : ''}
    <form class="dm-form">${dormirFields()}<div class="dlg-foot"><button type="button" class="btn" data-dm-close>Cancelar</button><button class="btn primary" ${block ? 'disabled' : ''}>${icon('sleep')} Confirmar</button></div></form>`);
  wireDormirFields(el);
  el.querySelector('.dm-form').addEventListener('submit', async e => {
    e.preventDefault();
    const btn = e.submitter || el.querySelector('.btn.primary');
    let body;
    try {
      body = readDormirFields(el);
    } catch {
      return;
    }
    btn.disabled = true;
    try {
      const r = await api('POST', target.kind === 'sala' ? `/api/salas/${target.id}/dormir` : `/api/robots/${target.name}/dormir`, body);
      closeDormModal();
      toast(
        r.mode === 'al-cerrar-turno' || r.failed?.length
          ? 'Se irá a dormir al cerrar su turno.'
          : target.kind === 'sala'
            ? 'La sala se va a dormir.'
            : `${target.name} se va a dormir.`,
        'sleep'
      );
    } catch {
      btn.disabled = false;
    }
  });
  el.querySelector('textarea')?.focus();
}
onClick('[data-dormir-robot]', () => {
  if (st.selected && st.robots.has(st.selected)) openDormirBox({ kind: 'robot', name: st.selected });
});
onClick('[data-dormir-sala]', el => openDormirBox({ kind: 'sala', id: el.dataset.dormirSala }));

/* ---------- Dormitorio (mapa) ---------- */
// Un cuarto más de la columna de salas, el primero, del tamaño de una sala y solo si hay dormidos (renderSalaCol lo dibuja).
// Por fuera, como una sala: su cartel con las caras de los dormidos (clic en una: su ventanita). Clic en el cuarto: las camas.
function dormSlotHtml() {
  const list = st.dormidos || [];
  if (!list.length) return '';
  const err = list.filter(d => d.lastError);
  const faces =
    list
      .slice(0, 5)
      .map(
        d =>
          `<span class="sn-bot dz${d.lastError ? ' err' : ''}" data-dorm="${esc(d.id)}" title="${esc(`${d.name} · ${d.lastError ? `no pudo despertar: ${d.lastError}` : d.condText}. Clic: verlo y despertarlo`)}">${robotHead(COLORS[d.color % COLORS.length], lookOf(d.name, null, d))}<b aria-hidden="true">z</b></span>`
      )
      .join('') + (list.length > 5 ? `<span class="sn-more">+${list.length - 5}</span>` : '');
  const state = err.length
    ? `${icon('warn')} ${err.length === 1 ? `${esc(err[0].name)} no pudo despertar` : `${err.length} no pudieron despertar`}`
    : list.length === 1
      ? esc(list[0].condText)
      : `${list.length} dormidos`;
  return `<div class="sroom sdorm${err.length ? ' sn-need need' : ''}" data-dorm-room role="button" tabindex="0" style="${rectCss(SALA_COL.x + 1, SALA_COL.top, SALA_COL.w - 2, SALA_ROOM_H)}" title="Dormitorio: ${list.length} robot${list.length === 1 ? '' : 's'} dormido${list.length === 1 ? '' : 's'}. Clic: ver las camas"><i class="sdoor" aria-hidden="true"></i><div class="ssign"><span class="sn-head"><span class="sala-face"><b class="sala-book" aria-hidden="true">${icon('sleep')}</b></span><b class="sn-name">Dormitorio</b></span><span class="sn-bots">${faces}</span><small class="sn-state">${state}</small></div></div>`;
}
// Adentro: cada robot acostado con su manta del color de su robot y un 💤; debajo, qué espera.
function dormBedsHtml() {
  return st.dormidos
    .map(d => {
      const color = COLORS[d.color % COLORS.length];
      return `<button type="button" class="bed" data-dorm="${esc(d.id)}" style="--c:${color}" title="${esc(`${d.name}${d.title ? ` · ${d.title}` : ''} · ${d.condText}${d.lastError ? ` · ⚠ ${d.lastError}` : ''}. Clic: ver su resumen y despertarlo.`)}"><span class="bed-z" aria-hidden="true">${icon('sleep')}</span><span class="bed-body"><i class="bed-pillow">${robotHead(color, lookOf(d.name, null, d))}</i><i class="bed-blanket"></i></span><b class="bed-nm">${esc(d.name)}</b><small class="bed-why${d.lastError ? ' err' : ''}">${esc(d.lastError ? 'no pudo despertar' : d.condText)}</small></button>`;
    })
    .join('');
}
function openDormitorio() {
  if (!st.dormidos.length) return;
  const el = openDormModal(
    `<div class="mh"><b>${icon('sleep')} Dormitorio · ${st.dormidos.length} dormido${st.dormidos.length === 1 ? '' : 's'}</b><button type="button" class="btn sm ghost" data-dm-close aria-label="Cerrar">✕</button></div><p class="note">Clic en una cama: su resumen, su mensaje y despertarlo.</p><div class="dorm-beds">${dormBedsHtml()}</div>`
  );
  el.dataset.list = '1';
  el.addEventListener('click', e => {
    const b = e.target.closest('[data-dorm]');
    if (b) openDormidoBox(b.dataset.dorm);
  });
}
function onDormidos(list) {
  st.dormidos = list || [];
  renderSalaChips(); // el cuarto de la columna aparece, cambia o desaparece
  if (dormModal.el?.dataset.id && !st.dormidos.some(d => d.id === dormModal.el.dataset.id)) closeDormModal();
  if (dormModal.el?.dataset.list) {
    if (!st.dormidos.length) closeDormModal();
    else {
      const beds = dormModal.el.querySelector('.dorm-beds'),
        html = dormBedsHtml();
      if (beds.innerHTML !== html) beds.innerHTML = html;
      dormModal.el.querySelector('.mh b').innerHTML =
        `${icon('sleep')} Dormitorio · ${st.dormidos.length} dormido${st.dormidos.length === 1 ? '' : 's'}`;
    }
  }
}

/* ---------- ventanita del dormido ---------- */
function openDormidoBox(id) {
  const d = st.dormidos.find(x => x.id === id);
  if (!d) return;
  const sala = d.sala && st.salas.find(s => s.id === d.sala);
  const el = openDormModal(`<div class="mh"><b>${icon('sleep')} ${esc(d.name)}${d.title ? ` · ${esc(d.title)}` : ''}</b><button type="button" class="btn sm ghost" data-dm-close aria-label="Cerrar">✕</button></div>
    <p class="note"><b>${esc(d.condText)}</b>${d.sala ? ` · ${sala ? `sala «${esc(sala.name)}»` : 'su sala'}${d.group ? ' (duerme entera: despertar uno despierta a todos)' : ''}` : ''} · se fue a dormir el ${esc(fmtWhen(d.sleptAt))}</p>
    ${d.lastError ? `<div class="alert"><b>${icon('warn')} No pudo despertar</b><span class="note">${esc(d.lastError)} Lo reintento en el siguiente aviso.</span></div>` : ''}
    <h4>Resumen</h4><pre class="dorm-sum">${esc(d.summary)}</pre>
    <h4>Mensaje para el despertar</h4><p class="dorm-msg">${d.text ? esc(d.text) : '<span class="muted">Sin mensaje.</span>'}</p>
    <div class="field full"><label for="dm-extra">Mensaje extra al despertarlo ahora (opcional)</label><input id="dm-extra" autocomplete="off"></div>
    <div class="dlg-foot dm-acts"><button type="button" class="btn primary" data-dm-wake>${icon('clock')} Despertar ahora</button><button type="button" class="btn" data-dm-edit>Cambiar condición o mensaje</button><button type="button" class="btn danger" data-dm-fire title="Lo saca de los dormidos y no vuelve: su resumen ya está en el archivo">Despedir</button></div>
    <form class="dm-form dm-edit" hidden>${dormirFields({ cond: d.cond, text: d.text })}<div class="dlg-foot"><button type="button" class="btn" data-dm-edit>Cancelar</button><button class="btn primary">Guardar</button></div></form>`);
  el.dataset.id = d.id;
  wireDormirFields(el);
  const edit = el.querySelector('.dm-edit');
  for (const b of el.querySelectorAll('[data-dm-edit]')) b.addEventListener('click', () => (edit.hidden = !edit.hidden));
  el.querySelector('[data-dm-wake]').addEventListener('click', async e => {
    e.currentTarget.disabled = true;
    try {
      await api('POST', `/api/dormidos/${d.id}/despertar`, { text: el.querySelector('#dm-extra').value.trim() });
      closeDormModal();
    } catch {
      e.currentTarget.disabled = false;
    }
  });
  el.querySelector('[data-dm-fire]').addEventListener('click', async e => {
    if (!armed(e.currentTarget, '¿Seguro? Clic otra vez', 3000, 'Despedir')) return;
    clearTimeout(e.currentTarget._t);
    try {
      await api('DELETE', `/api/dormidos/${d.id}`);
      closeDormModal();
    } catch {
      e.currentTarget.classList.remove('armed');
    }
  });
  edit.addEventListener('submit', async e => {
    e.preventDefault();
    let body;
    try {
      body = readDormirFields(edit);
    } catch {
      return;
    }
    try {
      await api('PUT', `/api/dormidos/${d.id}`, body);
      toast('Condición y mensaje guardados.');
      edit.hidden = true;
    } catch {
      /* api() ya avisó */
    }
  });
}
