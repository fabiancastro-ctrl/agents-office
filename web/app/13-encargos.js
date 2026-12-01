/* ---------- robots que pide un robot ---------- */
// Te muestra los encargos que escribió (puedes corregirlos o quitar alguno) y los lanza al aprobar.
function spawnBox(d) {
  const q = d.spawnReq,
    n = q.items.length;
  const max = st.config.maxRobots || 3,
    active = [...st.robots.values()].filter(a => a.data.state !== 'done').length,
    free = Math.max(0, max - active);
  return `<form class="alert spawn-box" id="rp-alert" data-spawn="${esc(q.id)}"><b>Quiere lanzar ${n} robot${n === 1 ? '' : 's'} nuevo${n === 1 ? '' : 's'}</b>
    <span class="note">Cada uno con su propia consola. ${d.place.sala ? `Entran a su sala «${esc(st.salas.find(s => s.id === d.place.sala)?.name || 'sala')}»` : `${esc(d.name)} y ellos pasan a una sala de equipo`}: se ven juntos y comparten CONTEXT.md${q.context ? ' (con el contexto que mandó)' : ''} y el hilo. Revisa o corrige los encargos. Cada resultado le llega a ${esc(d.name)} en cuanto el hijo termina si está libre; si está ocupado, los que terminen mientras tanto le llegan juntos al acabar su turno (un solo turno suyo). ${free >= n ? '' : `Hay ${free} cupo${free === 1 ? '' : 's'} libre${free === 1 ? '' : 's'}: los demás esperan en la puerta hasta que se libere uno.`}</span>
    ${q.context ? `<details class="sp-ctx"><summary>Contexto que comparte con ellos</summary><div class="md-chat">${mdHtml(q.context)}</div></details>` : ''}
    ${q.items.map((it, i) => `<fieldset class="sp-it"><label class="sp-on"><input type="checkbox" checked data-sp-on="${i}"> Lanzar</label><input class="sp-n" data-sp-n="${i}" maxlength="20" value="${esc(it.name || '')}" placeholder="nombre" title="Nombre del robot: minúsculas, números y guiones" pattern="[a-z0-9-]{1,20}"><input class="sp-t" data-sp-t="${i}" maxlength="60" value="${esc(it.title)}" placeholder="Título"><textarea class="sp-x" data-sp-x="${i}" rows="4">${esc(it.text)}</textarea>${accountField(`sp-a-${i}`, 'Cuenta', { value: it.account || '', attrs: `data-sp-a="${i}"`, weekly: true })}</fieldset>`).join('')}
    <div class="row"><button class="btn primary sm" data-act="spawn-ok">Lanzar</button><button type="button" class="btn danger sm" data-act="spawn-no">No, gracias</button></div></form>`;
}
onClick('[data-unqueue]', b => {
  if (st.selected) api('POST', `/api/robots/${st.selected}/cola/${b.dataset.unqueue}`).catch(() => {});
});
async function decideSpawn(d, allow) {
  const f = PANEL.querySelector(`form[data-spawn="${CSS.escape(d.spawnReq.id)}"]`);
  const items = f
    ? d.spawnReq.items
        .map((it, i) => ({
          name: f.querySelector(`[data-sp-n="${i}"]`)?.value.trim().toLowerCase() || '',
          title: f.querySelector(`[data-sp-t="${i}"]`).value,
          text: f.querySelector(`[data-sp-x="${i}"]`).value,
          tools: it.tools || [],
          modelPick: it.modelPick || '',
          effortPick: it.effortPick || '',
          account: f.querySelector(`[data-sp-a="${i}"]`)?.value ?? (it.account || ''), // no select when there is one account
          on: f.querySelector(`[data-sp-on="${i}"]`).checked
        }))
        .filter(x => x.on && x.text.trim())
    : d.spawnReq.items;
  // Children without an explicit account inherit the parent's.
  if (allow && items.length)
    for (const acc of new Set(items.map(x => x.account || d.account || 'principal')))
      if (!(await quotaOk(`${d.name} quiere lanzar ${items.length} robot${items.length === 1 ? '' : 's'}.`, acc))) return;
  const r = await api('POST', `/api/robots/${d.name}/encargos/${d.spawnReq.id}`, {
    decision: allow && items.length ? 'approve' : 'reject',
    items
  });
  if (allow)
    toast(
      r.launched?.length
        ? `Entraron ${r.launched.join(', ')}${r.queued ? ` · ${r.queued} esperan cupo` : ''}`
        : r.queued
          ? `${r.queued} esperan cupo en la puerta`
          : 'No lanzaste ninguno'
    );
}
PANEL.addEventListener('submit', e => {
  if (e.target.matches('form[data-spawn]')) e.preventDefault();
});
function kidsBlock(d) {
  if (!d.kids?.length && !d.parent) return '';
  const KS = { queued: 'en la puerta, esperando cupo' };
  const kid = k =>
    k.name
      ? `<button type="button" class="kid" data-pick="${esc(k.name)}"><b>${esc(k.name)}</b>${k.title ? ` · ${esc(k.title)}` : ''}<span class="pill p-${esc(k.state)}">${esc(STATE_LABEL[k.state] || k.state)}</span></button>`
      : `<span class="kid q">${esc(k.title || 'robot')}<span class="pill">${KS.queued}</span><button type="button" class="btn sm ghost" data-unqueue="${esc(k.qid)}" title="No lanzarlo">✕</button></span>`;
  return `<div class="rp-block kids" id="kids"><h4>${d.parent ? `Lo lanzó <button type="button" class="kid inline" data-pick="${esc(d.parent)}">${esc(d.parent)}</button>` : 'Robots que lanzó'}</h4>${d.kids?.length ? `<div class="kid-l">${d.kids.map(kid).join('')}</div>` : ''}</div>`;
}

// Robot window header: main actions that depend on the state (relieve or dismiss). Permission decisions live in the
// alert box, next to what is being asked.
function headActions(d) {
  const out = [];
  if (d.relevo && !d.relevoPending && canSummary(d))
    out.push(
      `<button type="button" class="btn sm primary" data-act="relevar" title="Mucho contexto: cada turno lo relee entero. Escribe su resumen, se va y entra otro robot con su mismo nombre que sigue solo con ese resumen.">${relevoLabel(d)}</button>`
    );
  if (canSummary(d))
    out.push(
      `<button type="button" class="btn sm" data-act="sumkill" title="${isCold(d) ? 'Lleva más de una hora quieto: la oficina arma el resumen sin tokens, lo guarda y lo despide.' : 'Le pide un super resumen de lo que hacía, lo guarda como documento y lo despide.'}">${icon('note')} Despedir con resumen${isCold(d) ? ' (sin tokens)' : ''}</button>`
    );
  // Mandar a dormir: also while it works (it goes to sleep when its turn ends, 34-dormir.js).
  out.push(
    d.dormirReq || d.dormirPending
      ? `<button type="button" class="btn sm" disabled title="Ya tiene pedido irse a dormir: escribe su resumen ${d.dormirPending ? 'ahora' : 'al cerrar su turno'}">${icon('sleep')} Se va a dormir…</button>`
      : `<button type="button" class="btn sm" data-dormir-robot ${d.summaryPending ? 'disabled ' : ''}title="Escribe su resumen, cierra su consola y lo deja en el Dormitorio hasta una hora, tu aviso o que pase algo con un PR o un ticket. Mientras duerme no gasta nada.${d.state === 'done' || d.state === 'input' ? '' : ' Está trabajando: se duerme al cerrar su turno.'}">${icon('sleep')} Mandar a dormir</button>`
  );
  return out.join('');
}
// «⋯» menu of the robot window: everything that is not a main action. A popover: its open state lives in the element, which
// morph() reuses (same id), so it stays open while the panel redraws.
function robotMenu(d) {
  const item = (attrs, label, title = '') =>
    `<button type="button" class="mi" role="menuitem" ${attrs}${title ? ` title="${esc(title)}"` : ''}>${label}</button>`;
  return `<div class="pm"><button type="button" class="btn sm pm-btn" popovertarget="pm-menu" title="Más acciones de este robot" aria-label="Más acciones">⋯</button><div class="pm-list" id="pm-menu" popover="auto" role="menu">
    ${item(`data-copy-link="robot:${esc(d.name)}"`, `${icon('link')} Copiar enlace`, 'Copia un enlace que abre la oficina directo en este robot (solo funciona en este computador)')}
    ${item('data-act="export"', `${icon('down')} Exportar conversación`, 'Guarda toda su conversación (tus mensajes y los suyos, sin herramientas) en docs/conversaciones-robots/ de tu carpeta de trabajo.')}
    ${item('data-act="follow"', `${icon('pin')} Seguir en el mapa`, 'Cierra esta ventana y la cámara del mapa sigue a este robot (tecla F, o Mayús + clic en el robot)')}
    ${canCompact(d) ? item('data-act="compact"', `${icon('broom')} Compactar (${d.ctx.pct} %)`, `Contexto al ${d.ctx.pct} %: le manda /compact para resumir su conversación y liberar espacio`) : ''}
    ${d.relevo && !d.relevoPending && canSummary(d) ? item('data-act="seguir-sin-relevo"', 'Seguir así (sin relevo)', 'No vuelve a ofrecer el relevo hasta que el contexto suba 100 k más') : ''}
    ${d.files ? item('data-open-changes', `${icon('receipt')} Cambios`, 'Abre el bloque de cambios: los archivos que tocó y cómo están en git') : ''}
    ${salaPicker(d) ? `<label class="pm-sel"><span>Sala</span>${salaPicker(d)}</label>` : ''}
    ${sidePicker(d) ? `<label class="pm-sel"><span>Al lado</span>${sidePicker(d)}</label>` : ''}
    ${robotInfo(d)}
  </div></div>`;
}
// Extra info at the bottom of the «⋯» menu (it used to be a long line under the console): tokens, spend, permissions,
// model, account and the tmux/session line. Read-only.
function robotInfo(d) {
  const u = d.usage || {};
  const row = (k, v) => (v ? `<div><dt>${k}</dt><dd>${esc(String(v))}</dd></div>` : '');
  return `<div class="pm-info"><b>Información</b><dl>
    ${row('Tokens', `salida ${u.out ?? 0} · entrada ${u.in ?? 0} · caché leída ${u.cacheRead ?? 0} · caché escrita ${u.cacheWrite ?? 0}`)}
    ${row('Gasto', spendText(d))}
    ${row('Permisos', d.permissionMode)}
    ${row('Modelo', d.modelPick)}
    ${hasAccounts() ? row('Cuenta', accountStory(d)) : ''}
    ${row('Consola', `tmux attach -t ${st.config.session || 'office'}:${d.name}`)}
    ${row('Sesión', d.sessionId)}
  </dl></div>`;
}

// Right column of the robot window, in tabs: Consola · Documentos · Cambios · Equipo (kids and subagents). Only the tabs
// with something show up, each with its count; the chosen one is remembered while the page lives and falls back to
// Consola when this robot has nothing there. Every pane stays in the DOM (hidden), so #pane keeps refreshing.
const rpUi = { tab: 'consola' };
function rpTabs(d, subs) {
  const team = kidsBlock(d) + subs,
    docs = docsBlock(d),
    changes = changesBlock(d);
  const teamN = (d.kids?.length || 0) + (d.parent ? 1 : 0) + d.subs.length;
  const tabs = [
    ['consola', `${icon('play')} Consola`, true, d.needsPermission ? '!' : ''],
    ['docs', `${icon('doc')} Documentos`, !!docs, d.docs.length],
    ['cambios', `${icon('receipt')} Cambios`, !!changes, d.files || ''],
    ['equipo', `${icon('bot')} Equipo`, !!team, teamN]
  ].filter(t => t[2]);
  const cur = tabs.some(t => t[0] === rpUi.tab) ? rpUi.tab : 'consola';
  if (cur === 'cambios' && !chg.open) {
    chg.open = true; // the Cambios tab is its block opened: load git once
    setTimeout(() => loadChanges(d.name));
  }
  const pane = (k, html) => `<div class="rp-pane" data-rp-pane="${k}"${k === cur ? '' : ' hidden'}>${html}</div>`;
  const bar =
    tabs.length > 1
      ? `<div class="rp-tabs" role="tablist" aria-label="Consola, documentos, cambios y equipo de ${esc(d.name)}">${tabs
          .map(
            ([k, label, , n]) =>
              `<button type="button" role="tab" class="rp-tab${k === cur ? ' on' : ''}${n === '!' ? ' need' : ''}" aria-selected="${k === cur}" data-rp-tab="${k}">${label}${n !== '' && n != null ? ` <b class="ct-n${n === '!' ? ' need' : ''}">${n}</b>` : ''}</button>`
          )
          .join('')}</div>`
      : '<h4>Consola en vivo</h4>';
  return (
    bar +
    pane(
      'consola',
      paneCache.has(d.name)
        ? `<pre class="term" id="pane">${esc(paneCache.get(d.name))}</pre>`
        : `<pre class="term loading" id="pane" aria-busy="true" aria-label="Cargando la consola">${skeleton(16)}</pre>`
    ) +
    (docs ? pane('docs', docs) : '') +
    (changes ? pane('cambios', changes) : '') +
    (team ? pane('equipo', team) : '')
  );
}
function setRpTab(k) {
  rpUi.tab = k;
  if (k === 'cambios') {
    chg.open = true;
    if (st.robots.has(st.selected)) loadChanges(st.selected);
  }
  schedulePanel();
}
onClick('[data-rp-tab]', b => setRpTab(b.dataset.rpTab));
// «Cambios» in the «⋯» menu: its tab.
onClick('[data-open-changes]', () => setRpTab('cambios'));
// One alert zone above the conversation: queue bar, permission / question / lost console, stalled and file clashes.
function alertZone(parts) {
  const html = parts.join('');
  return html ? `<div class="rp-alerts" id="rp-alerts">${html}</div>` : '';
}

// Change the model and effort of a running robot («/model» and «/effort» typed into its console). The choice survives the
// panel repaints in st.liveSel; the lists are the robot's account's (refreshPickers).
st.liveSel ??= {};
function liveModelBox(d) {
  if (d.consoleLost) return '';
  const sel = st.liveSel[d.name] || {};
  const list = modelosOf(d.account || 'principal');
  const model = sel.model ?? d.modelPick ?? '';
  const effort = sel.effort ?? d.effortPick ?? '';
  setTimeout(() => refreshPickers(d.account || 'principal', PANEL), 0);
  const q = d.liveQueued;
  const queued = q
    ? `<small class="note live-q">En espera hasta que cierre su turno: ${esc([q.model && `modelo ${q.model}`, q.effort && `esfuerzo ${EFFORT_LABELS[q.effort] || q.effort}`].filter(Boolean).join(' y '))}</small>`
    : '';
  return `<div class="live-model" id="live-model" title="Escribe /model y /effort en su consola, sin relevarlo. Si está trabajando, se aplica al cerrar su turno.">
    <span class="lm-t">Cambiar en caliente</span>
    <label class="lm-f"><span>Modelo</span><select id="live-m" data-choice="model" data-def="Sin cambio">${modelOptionsHtml(list, model, 'Sin cambio')}</select></label>
    <label class="lm-f"><span>Esfuerzo</span><select id="live-e" data-choice="effort" data-def="Sin cambio">${effortOptionsHtml(list, effort, 'Sin cambio')}</select></label>
    <button type="button" class="btn sm" data-live-apply="${esc(d.name)}">Aplicar</button>${queued}</div>`;
}
PANEL.addEventListener('change', e => {
  if (e.target.id !== 'live-m' && e.target.id !== 'live-e') return;
  const name = st.selected;
  st.liveSel[name] = { ...(st.liveSel[name] || {}), [e.target.id === 'live-m' ? 'model' : 'effort']: e.target.value };
});
onClick('[data-live-apply]', async el => {
  const name = el.dataset.liveApply;
  const model = $('#live-m', PANEL)?.value || '';
  const effort = $('#live-e', PANEL)?.value || '';
  if (!model && !effort) return toast('Elige un modelo, un esfuerzo o los dos.');
  const special = model && modelosOf(st.robots.get(name)?.data.account || 'principal').modelos.find(m => m.value === model)?.special;
  if (special && !confirm('Fable es un caso especial y mucho más caro. ¿Cambiarlo de todos modos?')) return;
  el.disabled = true;
  try {
    const out = await api('POST', `/api/robots/${name}/modelo`, { modelo: model || undefined, esfuerzo: effort || undefined });
    delete st.liveSel[name];
    toast(out.queued ? 'Quedó en espera: se aplica cuando cierre su turno.' : 'Cambio enviado a su consola.');
  } catch {
    /* toast ya mostrado */
  } finally {
    el.disabled = false;
  }
});

function robotPanel(a) {
  const d = a.data;
  // Subagentes: una fila por cada uno (los que trabajan primero) en una lista con scroll, para que no empuje la consola ni los botones.
  const running = d.subs.filter(s => s.status !== 'done'),
    finished = d.subs.filter(s => s.status === 'done');
  const subRow = s =>
    `<div class="sub-row${s.status === 'done' ? ' ok' : ''}" title="${esc(s.desc || s.activity || '')}"><i></i><b>${esc(shortType(s.type))}</b><span>${s.status === 'done' ? 'listo' : esc(s.activity || 'trabajando')}</span></div>`;
  const subs = d.subs.length
    ? `<div class="rp-block"><h4>Subagentes <small>${running.length ? `${running.length} trabajando` : ''}${running.length && finished.length ? ' · ' : ''}${finished.length ? `${finished.length} listo${finished.length === 1 ? '' : 's'}` : ''}</small></h4><div class="subs-list" id="subs-list">${[...running, ...finished].map(subRow).join('')}</div></div>`
    : '';
  let alert = '';
  if (d.consoleLost)
    alert = `<div class="alert" id="rp-alert"><b>${icon('burst')} Se cayó su consola</b><span class="note">Su ventana de tmux desapareció (se cerró tmux o la cerraron). Su sesión de Claude sigue en disco: «Reanudar» le abre otra consola con esa misma sesión y recuerda todo. Si tenía agentes o tareas en segundo plano, esos sí se cortaron: pídele que los relance.</span><div class="row"><button class="btn primary sm" data-act="revive">↻ Reanudar</button><button class="btn sm danger" data-act="kill">Dar de baja</button></div></div>`;
  else if (d.limit)
    alert = `<div class="alert limit-box" id="rp-alert"><b>${icon('hourglass')} Sin cuota</b><span class="note">${esc(limitText(d))}</span>${d.limit.pending ? `<div class="row">${limitButtons(d)}</div>` : ''}</div>`;
  else if (d.spawnReq) alert = spawnBox(d);
  else if (d.ask) alert = `<div class="alert ask-box" id="rp-alert"><b>Te pregunta</b>${askForm(d, 'p')}</div>`;
  else if (d.hold)
    alert = `<div class="alert" id="rp-alert"><b>Pide permiso (retenido por la oficina)</b><span class="sub-h">${esc(d.hold.tool)}</span><div class="row"><button class="btn primary sm" data-act="hold-allow">Aprobar</button><button class="btn danger sm" data-act="hold-deny">Denegar</button></div></div>`;
  else if (d.needsPermission)
    alert = `<div class="alert" id="rp-alert"><b>Pide permiso en su consola</b><span class="note">Aprobar elige la opción resaltada («Yes»). Rechazar cancela con Esc e interrumpe el turno. Mira la consola abajo antes de decidir.</span><div class="row"><button class="btn primary sm" data-act="perm-approve">Aprobar</button><button class="btn danger sm" data-act="perm-reject">Rechazar</button></div></div>`;
  return `
    <div class="ph"><div class="ph-av">${robotHead(COLORS[d.color % COLORS.length], lookOf(d.name, d.place, d))}</div><div class="ph-main"><h3>${esc(d.name)}${d.tools?.includes('artifact') ? ` <span class="tool-mark" title="Tiene las herramientas de Artifact">${icon('doc', 'Artifact')}</span>` : ''}</h3>${titleEditor(d)}<div class="ph-row" id="ph-row">${noteEditor(d)}${prioPicker(d)}${lookEditor(d)}<button type="button" class="btn sm ghost" data-act="wake-me" title="Crea un despertador: cuando pase algo (un PR aprobado, un ticket que cambia, una hora), la oficina le escribe a este robot">${icon('clock')} Despiértame cuando…</button>${isSleepy(d) ? `<span class="rc-sleep">${icon('sleep')} ${fmtDur(sleepMs(d))} sin actividad</span>` : ''}</div><div class="sub-h ph-what" title="${esc(d.label)}">${esc(d.kind === 'skill' ? d.label : 'Tarea libre · ' + d.label)} <span class="origin">· ${esc(d.origin || 'Origen desconocido')}</span>${d.notasLeidas ? ` <span class="rp-notes" title="Notas del cuaderno de la oficina que este robot consultó">${icon('notebook')} Leyó ${d.notasLeidas} nota${d.notasLeidas === 1 ? '' : 's'}</span>` : ''}</div></div><div class="ph-side"><span class="pill p-${d.state}">${esc(stateLabel(d))}${d.state === 'input' && d.inputAt ? ` · <b data-since="${esc(d.inputAt)}">${fmtWait(Date.now() - Date.parse(d.inputAt))}</b>` : ''}</span><div class="ph-acts" id="ph-acts">${headActions(d)}${robotMenu(d)}</div></div></div>
    ${alertZone([queueBar(d), alert, stalledBox(d), clashBox(d)])}
    <div class="rp-grid" id="rp-grid">
      <div class="rp-col">
        <div class="log-h"><h4>Conversación</h4><span class="tmode" role="group" aria-label="Herramientas en la conversación"><small>Herramientas</small>${TOOL_MODES.map(([k, l]) => `<button type="button" class="${st.toolMode === k ? 'on' : ''}" data-toolmode="${k}" aria-pressed="${st.toolMode === k}">${l}</button>`).join('')}</span></div>
        <div class="log" id="log" data-src="${esc(d.name)}" style="--c:${COLORS[d.color % COLORS.length]}">${renderLog(a.log, d.name)}</div>
        <form class="chat" id="chat-form">
          <div class="ta-hl-w"><div class="ta-hl" aria-hidden="true"></div><textarea id="chat-in" rows="2" data-ac data-big="chat-form" placeholder="Escríbele a ${esc(d.name)}… Enter envía, Shift+Enter salto de línea. Pega (Ctrl+V) o arrastra archivos."></textarea></div><button class="btn primary">Enviar</button>          <div class="tray" data-tray="${esc(d.name)}">${trayHtml(d.name)}</div>
          <div class="chat-tools"><label class="btn sm attach">Adjuntar<input type="file" multiple hidden data-attfor="chat"></label><button type="button" class="btn sm" data-bigedit="chat-in" title="Abre un editor grande para respuestas o contextos largos (Enter envía, Shift+Enter salto de línea)">⤢ Expandir</button><small class="muted">/ comandos y skills · códigos y repos se sugieren solos · Tab elige · «- » o «1. » hacen listas (Shift+Enter sigue la lista)</small></div>
        </form>
      </div>
      <div class="rp-col">
        ${rpTabs(d, subs)}
        <div class="pbar" id="pbar">
          <button class="btn sm" data-act="console">Abrir consola en Terminal</button>
          <button class="btn sm" data-act="again" title="Abre «Nuevo encargo» con lo mismo que le pediste a este robot">↻ Lanzar otro igual</button>
          <button class="btn sm" data-act="fav" title="Guarda este encargo como acceso rápido en «Nuevo encargo»">★ Frecuente</button>
          ${d.relevoPending ? `<span class="note">${icon('repeat')} Escribiendo su relevo…</span>` : d.summaryPending ? `<span class="note">${icon('note')} Escribiendo su resumen para irse…</span>` : ''}
          <button class="btn sm danger pbar-end" data-act="kill" title="Lo despide ya, sin resumen. Si quieres que deje uno para retomar después, usa «Despedir con resumen» (arriba).">Dar de baja</button>
        </div>
        <div class="note rp-origin" title="Con qué nació este robot: IA, cuenta, modelo y esfuerzo">Origen · ${esc(robotOrigin(d))}</div>
        ${liveModelBox(d)}
      </div>
    </div>`;
}

// Aviso de cuota: antes de lanzar o retomar, si algún límite de tu suscripción va en 80 % o más, te pregunta.
// Usa lo último leído de /usage (hasta 10 min); si no hay, lo pide con un tope de 4 s y, si no llega, no frena.
// `pick` is the account the launch will use (same values as the «Cuenta» selector): the warning reads that account.
async function quotaOk(what, pick = '') {
  let c = st.claude;
  if (!(c && Date.now() - Date.parse(c.at) < 10 * 60e3)) {
    try {
      c = await Promise.race([
        fetch('/api/claude-status').then(r => (r.ok ? r.json() : null)),
        new Promise(r => setTimeout(() => r(null), 4000))
      ]);
      if (c) st.claude = c;
    } catch {
      c = null;
    }
  }
  const id = accountFor(pick);
  let hot;
  if (hasAccounts() && id === null) {
    // «Automática» picks an account with room: warn only when every account is already hot.
    const per = (st.config.accounts || []).map(a => limitsOf(c, a.id).filter(l => l.pct >= 80));
    hot = per.every(h => h.length) ? per.flat() : [];
  } else hot = limitsOf(c, id).filter(l => l.pct >= 80);
  if (!hot.length) return true;
  const whose = hasAccounts() && id ? ` en la cuenta ${accountLabel(id)}` : '';
  return confirm(
    `${what}\n\nVas en ${hot.map(l => `${l.pct} % de «${l.title}»${l.resets ? ` (${l.resets})` : ''}`).join(' y ')}${whose}. Cada robot de esa cuenta gasta de la misma cuota.\n\n¿Seguir igual?`
  );
}

/* ---------- encargos que esperan en la puerta ---------- */
// Con la oficina llena, «Invocar robot» deja el encargo en la puerta (lo guarda el daemon) y entra solo, en orden,
// cuando se libera un escritorio. El tope cuenta como el daemon: solo los que trabajan (no los que terminaron).
const busyCount = () => [...st.robots.values()].filter(a => a.data.state !== 'done' && !a.data.consoleLost).length;
function renderDoor() {
  const b = $('#btn-door');
  if (!b) return;
  b.hidden = !st.door.length;
  $('#door-n').textContent = st.door.length;
  if (st.selected === '@new') schedulePanel();
}
function doorSection() {
  if (!st.door.length) return '';
  return `<section class="dlg-sec"><h4>${icon('door')} En la puerta (${st.door.length})</h4><p class="note">Entran solos, en este orden, cuando se libera un escritorio. Lo que hayas subido con + entra de inmediato.</p>
    <div class="kid-l">${st.door.map((q, i) => `<span class="kid q"><b>${i + 1}.</b> ${q.name ? `<b>${esc(q.name)}</b> · ` : ''}${esc(q.title || 'encargo')}<span class="pill">desde ${esc(fmtTime(q.at))}</span><button type="button" class="btn sm ghost" data-door-del="${esc(q.id)}" title="Sacarlo de la puerta: no se lanza">✕</button></span>`).join('')}</div></section>`;
}
$('#btn-door').addEventListener('click', () => select('@new'));
onClick('[data-door-del]', b => api('DELETE', `/api/puerta/${b.dataset.doorDel}`).catch(() => {}));

function newPanel() {
  const max = st.config.maxRobots || 3;
  const full = busyCount() >= max;
  const present = [...st.robots.values()];
  return `<div class="dlg-head"><h3>Nuevo encargo</h3><p>Entra un robot por la puerta y abre su consola tmux con <code>claude</code> usando tu suscripción. Al terminar se queda en su escritorio con el cartel LISTO hasta que lo des de baja (✕ sobre el robot o «Despedir terminados»).</p></div>
    <form class="dlg-sec" id="job-form">
      ${st.favorites.length ? `<div class="favs" id="job-favs"><span class="flabel">Frecuentes</span>${st.favorites.map(f => `<span class="fav"><button type="button" data-fav="${esc(f.id)}" title="${esc(f.kind === 'skill' ? `/${f.skill} ${f.args}` : f.text)}">★ ${esc(f.name)}</button><button type="button" class="fav-x" data-fav-del="${esc(f.id)}" aria-label="Quitar ${esc(f.name)} de frecuentes">×</button></span>`).join('')}</div>` : ''}
      <div class="fgrid" id="job-grid">
        <div class="seg span2" role="radiogroup" aria-label="Tipo de encargo">
          <label><input type="radio" name="kind" id="kind-skill" value="skill" checked>Skill</label>
          <label><input type="radio" name="kind" id="kind-libre" value="libre">Tarea libre</label>
        </div>
        <div class="field"><label for="job-name">Nombre del robot (opcional)</label>
          <div class="name-row"><input id="job-name" placeholder="se asigna solo" maxlength="20" autocomplete="off" spellcheck="false"><button type="button" class="btn sm" id="job-name-rand" title="Nombre aleatorio: 6 letras y 2 números">Aleatorio</button></div>
        </div>
        <div class="field full"><label for="job-title">Título (opcional, para saber qué hace)</label><input id="job-title" maxlength="60" placeholder="Ej.: Tareas de QA · Revisando wallet#32 Ramiro" autocomplete="off"></div>
        <div class="field" id="f-skill"><label for="job-skill">Skill</label><input id="job-skill" list="skills-list" placeholder="review-deep" autocomplete="off"></div>
        <div class="field span2" id="f-args"><label for="job-args">Argumentos</label><input id="job-args" placeholder="BFF/bff-integrator origin/production origin/mi-rama --dry-run"></div>
        <div class="field full" id="f-text" hidden><label for="job-text">Qué necesitas</label><textarea id="job-text" rows="5" data-ac placeholder="Ej.: revisa por qué falla el pipeline de dropi-atom y explícame la causa sin tocar código"></textarea></div>
        <div class="field full"><span class="flabel">Adjuntos: pega con Ctrl+V o arrastra aquí</span><div class="tray" data-tray="job">${trayHtml('job')}</div></div>
        <div class="field"><label for="job-mode">Permisos</label><select id="job-mode"><option value="">Heredar tu modo</option><option value="default">Preguntar (default)</option><option value="acceptEdits">Aceptar ediciones</option><option value="plan">Solo planear</option></select></div>
        ${modelFields('job-model', 'job-effort')}
        ${accountField('job-account', 'Cuenta')}
        <div class="field span2"><label class="sp-on"><input type="checkbox" id="job-artifact"> ${icon('doc')} Con Artifact (para publicar páginas; cuesta ~10 k tokens más por llamada)</label></div>
      </div>
      <div class="dlg-foot">
        <div class="row"><label class="btn sm attach">Adjuntar archivos<input type="file" multiple hidden data-attfor="job"></label><button type="button" class="btn sm" data-fav-save title="Guarda lo que llenaste como acceso rápido">★ Guardar como frecuente</button></div>
        <div class="row"><span class="stats">${busyCount()}/${max} trabajando${full ? ' · oficina llena' : ''}</span><button class="btn primary" title="${full ? 'La oficina está llena: el encargo espera en la puerta y entra solo cuando se libere un escritorio' : ''}">${full ? `${icon('door')} Dejar en la puerta` : 'Invocar robot'}</button></div>
      </div>
    </form>
    ${doorSection()}
    ${present.length ? `<section class="dlg-sec"><h4>En la oficina</h4><div class="rt-grid">${present.map(a => `<div class="item" data-pick="${esc(a.data.name)}"><div class="meta-i"><b>${esc(a.data.name)}</b><div>${esc(a.data.label)}</div></div><span class="pill p-${a.data.state}">${STATE_LABEL[a.data.state] || a.data.state}</span></div>`).join('')}</div></section>` : ''}`;
}

const fileName = p => String(p).split('/').pop();
// Ruta relativa a la carpeta de trabajo de esta oficina; fuera de ella, con ~ en vez de /Users/<tú>.
const shortPath = p => {
  const s = String(p),
    ws = st.setup?.workspace;
  if (ws && s.startsWith(ws.replace(/\/$/, '') + '/')) return s.slice(ws.replace(/\/$/, '').length + 1);
  return s.replace(/^.*\/scratchpad\//, '…/scratchpad/').replace(/^\/Users\/[^/]+(?=\/)/, '~');
};
// Archivos de carpetas temporales (borradores, láminas de un deck, scratchpads): ruido en la bandeja salvo que los pidas.
const isTempDoc = p => /^(\/private)?\/(tmp|var\/folders)\//.test(String(p)) || /\/scratchpad\//.test(String(p));

// Documentos de un robot: en su escritorio (sin entregar) o ya en tu bandeja.
function docsBlock(d) {
  if (!d.docs.length) return '';
  const rows = d.docs
    .toReversed()
    .map(x => {
      const status = !x.delivered
        ? x.updated
          ? ['p-input', 'actualizado, en el escritorio']
          : ['p-working', 'en el escritorio']
        : ['p-done', 'en tu bandeja'];
      return `<div class="item" data-docpath="${esc(x.path)}" title="${esc(x.path)}"><div class="meta-i"><b>${esc(fileName(x.path))}</b><div>${esc(shortPath(x.path))}</div></div><span class="pill ${status[0]}">${status[1]}</span></div>`;
    })
    .join('');
  // No heading: it only lives in the Documentos tab, which already shows the name and the count.
  return `<div class="rp-block"><div class="list doclist" id="doc-list">${rows}</div></div>`;
}

function inboxPanel() {
  const filter = st.inboxFilter || 'nuevos';
  const shown = inboxShown(),
    temps = st.inbox.length - shown.length;
  const n = unseen();
  const row = i => {
    const isNew = i.status !== 'visto';
    return `<div class="inbox-item ${isNew ? 'new' : ''}">
      <div class="meta-i" data-docpath="${esc(i.path)}" data-docid="${esc(i.id)}" role="button" tabindex="0">
        <b>${esc(fileName(i.path))}</b>${i.critical > 0 ? ` <span class="tagx crit">${icon('warn')} ${i.critical} crítico${i.critical === 1 ? '' : 's'}</span>` : ''}${i.updated ? ' <span class="tagx">actualizado</span>' : ''}${isTempDoc(i.path) ? ' <span class="tagx tmp">temporal</span>' : ''}
        <div class="pathx" title="${esc(i.path)}">${esc(shortPath(i.path))} · ${fmtWhen(i.at, { day: '2-digit' })}</div>
      </div>
      <div class="row inbox-acts">
        <button class="btn sm" data-inbox="open" data-id="${esc(i.id)}">Ver</button>
        <div class="pm"><button type="button" class="btn sm ghost pm-btn" popovertarget="pm-in-${esc(i.id)}" title="Más acciones de este documento" aria-label="Más acciones de ${esc(fileName(i.path))}">⋯</button><div class="pm-list" id="pm-in-${esc(i.id)}" popover="auto" role="menu">
          <button type="button" class="mi" role="menuitem" data-inbox="${isNew ? 'seen' : 'unseen'}" data-id="${esc(i.id)}">${isNew ? 'Marcar visto' : 'Marcar nuevo'}</button>
          <button type="button" class="mi" role="menuitem" data-inbox="reveal" data-id="${esc(i.id)}">Mostrar en Finder</button>
          <button type="button" class="mi" role="menuitem" data-inbox="archive" data-id="${esc(i.id)}">Archivar</button>
        </div></div>
      </div>
    </div>`;
  };
  // Accordion grouped by robot (default), room or repo. Groups keep the order of the inbox (latest delivery first);
  // inside each group the oldest document goes first. A group stays in the «nuevos» view with a 0 count once it
  // has shown unseen documents, so it does not jump around while you mark things as seen.
  const mode = ['robot', 'sala', 'repo'].includes(st.inboxGroup) ? st.inboxGroup : 'robot';
  const keyOf = i =>
    mode === 'sala' ? i.salaName || (i.sala ? 'Sala cerrada' : 'Sin sala') : mode === 'repo' ? i.repo || 'Sin repo' : i.robot;
  const groups = new Map();
  for (const i of shown) {
    const k = keyOf(i);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(i);
  }
  const keep = (st.inboxKeep ||= new Set());
  for (const [k, list] of groups) {
    list.sort((a, b) => a.at - b.at);
    if (list.some(i => i.status !== 'visto')) keep.add(`${mode}:${k}`);
    else if (filter === 'nuevos' && !keep.has(`${mode}:${k}`)) groups.delete(k);
  }
  // Open/closed state per mode and group key, remembered in localStorage. The first time a mode is drawn only the
  // group with the oldest unseen document is open (a single group is always open); the choice is then stored.
  let openMap;
  try {
    openMap = JSON.parse(prefGet('inboxOpen.' + mode, 'null', true));
  } catch {
    openMap = null;
  }
  if (!openMap || typeof openMap !== 'object') {
    openMap = {};
    let first = null;
    for (const [k, list] of groups) {
      const old = list.find(i => i.status !== 'visto');
      if (old && (!first || old.at < first.at)) first = { k, at: old.at };
    }
    if (first) openMap[first.k] = true;
    if (groups.size) prefSet('inboxOpen.' + mode, JSON.stringify(openMap), true);
  }
  st.inboxOpenMap = { mode, map: openMap };
  const rows = [...groups]
    .map(([key, list]) => {
      const fresh = list.filter(i => i.status !== 'visto');
      const nNew = fresh.length;
      const open = groups.size === 1 || openMap[key] === true;
      const shownList = filter === 'nuevos' ? fresh : list;
      const count = `<small class="ib-n${nNew ? ' has' : ''}">${nNew} sin ver${filter !== 'nuevos' ? ` · ${list.length} en total` : ''}</small>`;
      const seenBtn = `<button type="button" class="btn sm" data-inbox="seen-group" data-ids="${esc(fresh.map(i => i.id).join(','))}" ${nNew ? '' : 'disabled'}>Marcar vista todo</button>`;
      let who;
      if (mode === 'robot') {
        const live = st.robots.get(key);
        who = `${live ? `<span class="ib-av">${robotSVG(COLORS[live.data.color % COLORS.length], lookOf(key, live.data.place, live.data))}</span>` : ''}<b>${esc(key)}</b><span class="ib-lbl" title="${esc(list[0].label)}">${esc(list[0].label)}${live ? '' : ' · ya se fue'}</span>`;
      } else {
        who = `<b>${esc(key)}</b><span class="ib-lbl"></span>`;
      }
      // The toggle and the «mark all» button are siblings (no button inside a button), so the latter never folds the group.
      return `<section class="ib-g${open ? ' open' : ''}">
      <div class="ib-gh"><button type="button" class="ib-toggle" data-ib-toggle="${esc(key)}" aria-expanded="${open}"><span class="ib-car" aria-hidden="true">${open ? '▾' : '▸'}</span>${who}${count}</button>${seenBtn}</div>
      <div class="ib-body"${open ? '' : ' hidden'}>${shownList.map(row).join('') || '<p class="muted">Nada nuevo en este grupo.</p>'}</div>
    </section>`;
    })
    .join('');
  const seg = (v, label) => `<label><input type="radio" name="inboxg" value="${v}" ${mode === v ? 'checked' : ''}>${label}</label>`;
  return `<div class="dlg-head"><h3>Tu bandeja</h3><p>Documentos que te entregaron los robots, agrupados por ${mode === 'sala' ? 'sala' : mode === 'repo' ? 'repo' : 'robot'}, con el más viejo primero. Abrir uno lo marca como visto; archivar lo saca de la lista sin borrar el archivo.</p><div class="row"><button type="button" class="btn sm" data-inbox="seen-all" ${n ? '' : 'disabled'}>Marcar todos como vistos</button></div></div>
    <div class="dlg-sec">
      <div class="row between ib-filters">
        <div class="seg small" role="radiogroup" aria-label="Filtro">
          <label><input type="radio" name="inboxf" value="nuevos" ${filter === 'nuevos' ? 'checked' : ''}>Nuevos (${n})</label>
          <label><input type="radio" name="inboxf" value="todos" ${filter === 'todos' ? 'checked' : ''}>Todos (${shown.length})</label>
        </div>
        <div class="seg small" role="radiogroup" aria-label="Agrupar por">${seg('robot', 'Robot')}${seg('sala', 'Sala')}${seg('repo', 'Repo')}</div>
        ${temps || st.inboxTemp ? `<div class="ib-temp"><span>Temporales${st.inboxTemp ? '' : ` (${temps})`}</span><button type="button" class="sw" data-inbox="temp" aria-pressed="${!!st.inboxTemp}" aria-label="Mostrar archivos temporales" data-on="Visibles" data-off="Ocultos" title="Archivos en carpetas temporales (/tmp, scratchpads): borradores, láminas de un deck…"></button></div>` : ''}
      </div>
      <div class="list">${rows || `<p>${filter === 'nuevos' ? 'No tienes documentos nuevos.' : 'La bandeja está vacía.'}${temps && !st.inboxTemp ? ` Hay ${temps} archivo${temps === 1 ? '' : 's'} temporal${temps === 1 ? '' : 'es'} oculto${temps === 1 ? '' : 's'}.` : ''}</p>`}</div>
    </div>`;
}
