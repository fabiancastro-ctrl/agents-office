/* ---------- coordinador ---------- */
// A fixed figure at «Tu escritorio» (not a robot: no desk, no console, no sleep or dismiss) and its window. Each message is
// ONE `claude -p` call made by the daemon (daemon/lib/coordinador.mjs); opening the window spends nothing. The daemon pushes
// {type:'coord'} when the conversation changes and {type:'coord-live'} with the text as it is written.
// An order it proposes arrives as a card: [Hacer] runs it in the office, [Cambiar] puts the request back in the box, [Cancelar] drops it.
$('#coord-bot').innerHTML = `${coordSVG()}<span class="coord-nm">Coordinador</span>`;
MORPH_SKIP.add('coord-live'); // the live text is written straight into the node, not through the panel repaint

const coordUi = { sending: false };

function coordSet(c) {
  st.coord = c;
  $('#coord-bot').classList.toggle('t-bash', !!c?.busy);
  $('#coord-bot').classList.toggle('st-working', !!c?.busy);
  $('#coord-bot').title = c?.busy ? 'Coordinador: pensando…' : 'Coordinador: pregúntale por la oficina o pídele algo';
  if (st.selected === '@coord') schedulePanel();
  renderMini();
}
async function coordLoad() {
  try {
    coordSet(await (await fetch('/api/coordinador')).json());
  } catch {
    /* sin daemon: la conexión lo reintenta */
  }
}

const coordTokens = c => {
  const t = c.totals || {};
  const usd = t.usd ? ` · US$ ${t.usd.toFixed(4)}` : '';
  return `${t.calls || 0} llamadas · entrada ${(t.in || 0) + (t.cacheRead || 0) + (t.cacheWrite || 0)} · salida ${t.out || 0}${usd}`;
};
function coordCard(a) {
  const done = { hecha: '✓ Hecha', cancelada: 'Cancelada', error: '✗ No se pudo' }[a.status];
  const btns =
    a.status === 'pendiente'
      ? `<div class="row"><button type="button" class="btn primary sm" data-coord-do="${esc(a.id)}">Hacer</button><button type="button" class="btn sm" data-coord-edit="${esc(a.id)}" title="Vuelve a poner tu pedido en la caja para que lo cambies">Cambiar</button><button type="button" class="btn sm" data-coord-no="${esc(a.id)}">Cancelar</button></div>`
      : `<small class="muted">${done}${a.result ? ` · ${esc(a.result)}` : ''}</small>`;
  return `<div class="coord-card${a.status === 'pendiente' ? '' : ' closed'}" data-status="${esc(a.status)}"><b>${esc(a.summary)}</b>${btns}</div>`;
}
function coordRow(m) {
  const t = hhmm(m.at);
  if (m.role === 'office') return `<div class="lg sys${/^✗/.test(m.text) ? ' bad' : ''}"><span class="x">${esc(m.text)}</span><time>${t}</time></div>`;
  const body = window.marked && window.DOMPurify ? `<div class="x md-chat">${mdHtml(m.text)}</div>` : `<span class="x">${esc(m.text)}</span>`;
  const who = m.role === 'user' ? 'Tú' : 'Coordinador';
  return `<div class="lg ${m.role === 'user' ? 'user' : 'agent'}"><span class="w">${who} · ${t}</span>${body}${(m.actions || []).map(coordCard).join('')}</div>`;
}
function coordLog(c) {
  const old = c.messages.filter(m => m.old),
    cur = c.messages.filter(m => !m.old);
  const fold = old.length
    ? `<details class="lg ofi coord-old" data-k="coord-old"><summary><span class="w">Conversación anterior</span><span class="ofi-l">${old.length} mensajes, ya no viajan al coordinador</span></summary>${old.map(coordRow).join('')}</details>`
    : '';
  const hint = cur.length ? '' : '<div class="lg sys"><span class="x">Pregúntale por la oficina («¿qué está bloqueado?», «¿cómo va QA-142?») o pídele algo («crea una sala para…»). Cada mensaje gasta unos cientos de tokens; abrir esta ventana no gasta nada.</span></div>';
  return `${fold}${hint}${cur.map(coordRow).join('')}<div class="lg agent coord-live" id="coord-live"${c.busy ? '' : ' hidden'}><span class="w">Coordinador · pensando…</span><div class="x md-chat"></div></div>`;
}
function coordPanel() {
  const c = st.coord;
  if (!c) {
    coordLoad();
    return '<div class="panel"><p class="muted">Abriendo al coordinador…</p></div>';
  }
  return `<div class="panel coord-panel">
    <div class="ph"><div class="ph-av coord-av">${coordSVG()}</div><div class="ph-main"><h3>Coordinador</h3><div class="sub-h">Sabe solo lo que ve en el estado de la oficina. Propone órdenes y tú las confirmas.</div></div></div>
    <div class="coord-set">
      <label class="lm-f"><span>Modelo</span><select id="coord-model">${modelOptionsHtml({ modelos: c.models }, c.model, 'Haiku (por defecto)').replace(/<option value="">[^<]*<\/option>/, '')}</select></label>
      <label class="lm-f"><span>Esfuerzo</span><select id="coord-effort">${effortOptionsHtml({ esfuerzos: c.efforts }, c.effort, 'El de Claude Code')}</select></label>
      <button type="button" class="btn sm" data-coord-clear${c.busy ? ' disabled' : ''} title="Vacía lo que el coordinador recuerda de esta conversación. Lo anterior queda plegado aquí.">Limpiar contexto</button>
      ${c.model !== 'haiku' ? `<span class="coord-cost" title="Cada mensaje del coordinador gasta más cuota que con Haiku.">${c.models.find(m => m.value === c.model)?.special ? 'Fable: el más caro, caso especial.' : 'Más caro que Haiku.'}</span>` : ''}
    </div>
    ${c.big ? '<div class="alert coord-big" id="coord-big"><span class="note">La conversación ya es larga y cada mensaje la repite: «Limpiar contexto» ahorra tokens.</span></div>' : ''}
    <div class="log coord-log" id="coord-log" style="--c:#8fa8ff">${coordLog(c)}</div>
    <form class="chat" id="coord-form">
      <div class="ta-hl-w"><div class="ta-hl" aria-hidden="true"></div><textarea id="coord-in" rows="2" data-ac placeholder="Pregúntale a la oficina o pídele algo… Enter envía, Shift+Enter salto de línea."></textarea></div><button class="btn primary"${c.busy ? ' disabled' : ''}>Enviar</button>
      <div class="chat-tools"><small class="muted">tokens usados: ${esc(coordTokens(c))}${c.last ? ` · última: ${c.last.in + c.last.cacheRead + c.last.cacheWrite} entrada, ${c.last.out} salida` : ''}${c.error ? ` · <span class="bad">${esc(c.error)}</span>` : ''}</small></div>
    </form>
  </div>`;
}
// After a repaint: the conversation stays at the bottom (unless you were reading above) and the live text is put back.
function coordRendered(fresh) {
  hlSync($('#coord-in', PANEL));
  const lg = $('#coord-log', PANEL);
  if (!lg) return;
  coordLive(st.coord?.live || '');
  if (fresh || coordUi.stick !== false) lg.scrollTop = lg.scrollHeight;
  if (fresh) $('#coord-in', PANEL)?.focus();
}
function coordLive(text) {
  const row = $('#coord-live', PANEL);
  if (!row) return;
  row.querySelector('.x').innerHTML = text ? mdHtml(text) : '';
  const lg = $('#coord-log', PANEL);
  if (lg && text && lg.scrollTop + lg.clientHeight >= lg.scrollHeight - 60) lg.scrollTop = lg.scrollHeight;
}

async function coordSend(text) {
  if (coordUi.sending || !text.trim()) return;
  coordUi.sending = true;
  const box = $('#coord-in');
  box.value = '';
  grow(box);
  try {
    await api('POST', '/api/coordinador/mensaje', { text });
  } catch {
    if ($('#coord-in')) {
      $('#coord-in').value = text;
      grow($('#coord-in'));
    }
  } finally {
    coordUi.sending = false;
  }
}
PANEL.addEventListener('submit', e => {
  if (e.target.id !== 'coord-form') return;
  e.preventDefault();
  coordSend($('#coord-in').value);
});
PANEL.addEventListener('change', async e => {
  if (e.target.id !== 'coord-model' && e.target.id !== 'coord-effort') return;
  try {
    await api('POST', '/api/coordinador/modelo', e.target.id === 'coord-model' ? { model: e.target.value } : { effort: e.target.value });
  } catch {
    coordLoad();
  }
});
PANEL.addEventListener('click', async e => {
  const b = e.target.closest('[data-coord-do],[data-coord-no],[data-coord-edit],[data-coord-clear]');
  if (!b) return;
  if (b.hasAttribute('data-coord-clear')) return api('POST', '/api/coordinador/limpiar').catch(() => {});
  const id = b.dataset.coordDo || b.dataset.coordNo || b.dataset.coordEdit;
  const edit = b.hasAttribute('data-coord-edit');
  b.disabled = true;
  try {
    if (edit) {
      // The request that led to the card goes back to the box; the card is dropped so it cannot be run by mistake.
      const msgs = st.coord.messages,
        at = msgs.findIndex(m => (m.actions || []).some(a => a.id === id));
      const ask = msgs
        .slice(0, at)
        .reverse()
        .find(m => m.role === 'user');
      await api('POST', `/api/coordinador/accion/${id}`, { decision: 'cancelar' });
      const box = $('#coord-in');
      if (box && ask) {
        box.value = ask.text;
        grow(box);
        box.focus();
      }
    } else await api('POST', `/api/coordinador/accion/${id}`, { decision: b.hasAttribute('data-coord-do') ? 'hacer' : 'cancelar' });
  } catch {
    b.disabled = false; // api() already showed the toast
  }
});
PANEL.addEventListener('keydown', e => {
  if (e.key === 'Enter' && !e.shiftKey && e.target.id === 'coord-in' && !e.isComposing) {
    e.preventDefault();
    e.target.form.requestSubmit();
  }
});

const openCoord = () => select('@coord');
$('#coord-bot').addEventListener('click', openCoord);
$('#coord-bot').addEventListener('keydown', e => {
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    openCoord();
  }
});
