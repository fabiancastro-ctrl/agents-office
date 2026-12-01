/* ---------- «Cuaderno»: la memoria compartida de la oficina ---------- */
// Panel @cuaderno (menú «Más»): Notas (buscador y filtro por tema o alcance), Propuestas (las que mandan los robots y tú
// apruebas, editas o descartas), Por revisar (notas con la fecha de `revisar:` vencida) y Sinónimos (el archivo que
// amplía la búsqueda de los robots). Nada en el mapa. Los avisos
// llegan por el evento {type:'memoria'}; el contador de propuestas sale en la entrada del menú.
const cuad = { tab: 'notas', q: '', filtro: '', notas: null, propuestas: null, edit: null, sin: null };
const cuadNorm = s =>
  String(s ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase();
// The raw note (what the edit box shows and the API stores) rebuilt from its fields.
const cuadText = n =>
  `---\ntitulo: ${n.titulo}\ntema: ${n.tema}\nalcance: ${n.alcance}\nautor: ${n.autor}\ncreada: ${n.creada}\nrevisar: ${n.revisar}${n.avisar?.length ? `\navisar: ${n.avisar.join(', ')}` : ''}${n.origen ? `\norigen: ${n.origen}` : ''}\n---\n${n.cuerpo}\n`;

function renderCuadBadge() {
  const n = (st.memoria?.propuestas || 0) + (st.memoria?.porRevisar || 0); // proposals to decide + notes past their review day
  const b = $('#cuad-n');
  if (!b) return;
  b.textContent = n;
  b.hidden = !n;
}
function onMemoria(m) {
  const before = st.memoria?.propuestas || 0;
  st.memoria = m;
  renderCuadBadge();
  if (m.propuestas > before)
    toast(`Hay ${m.propuestas} nota${m.propuestas === 1 ? '' : 's'} propuesta${m.propuestas === 1 ? '' : 's'} en el cuaderno`, 'notebook');
  if (st.selected === '@cuaderno' || st.selected?.startsWith('@sala:')) loadCuaderno();
}
// «📓 Notas de la sala (N)» in the room view: titles of the notes scoped to it (alcance: sala:<id>); a click opens the note in the Cuaderno.
// The notes load once (cuad.notas) the first time a room is shown; they stay in the Cuaderno after the room closes.
function salaNotasHtml(s) {
  if (cuad.notas === null && !cuad.salaTried) {
    cuad.salaTried = true;
    loadCuaderno();
  }
  const mine = (cuad.notas || []).filter(n => n.alcance === `sala:${s.id}`);
  if (!mine.length) return '';
  return `<h4>${icon('notebook')} Notas de la sala (${mine.length})</h4><div class="list" id="sala-notas">${mine
    .map(
      n =>
        `<div class="item" data-sala-nota="${esc(n.id)}" role="button" tabindex="0" title="Abrir en el Cuaderno"><div class="meta-i"><b>${esc(n.titulo)}</b>${n.vencida ? ' <span class="note">por revisar</span>' : ''}</div></div>`
    )
    .join('')}</div>`;
}
document.addEventListener('click', e => {
  const b = e.target.closest?.('[data-sala-nota]');
  if (!b) return;
  const n = cuad.notas?.find(x => x.id === b.dataset.salaNota);
  if (!n) return;
  Object.assign(cuad, { tab: 'notas', filtro: '', q: n.titulo, edit: null });
  select('@cuaderno');
});
async function loadCuaderno() {
  try {
    const [n, p, y] = await Promise.all([
      api('GET', '/api/memoria/notas'),
      api('GET', '/api/memoria/propuestas'),
      api('GET', '/api/memoria/sinonimos')
    ]);
    cuad.notas = n.notas;
    cuad.propuestas = p.propuestas;
    if (!cuad.sinDirty) cuad.sin = y.texto; // do not overwrite what is being typed
  } catch {
    /* toast ya mostrado */
  }
  if (st.selected === '@cuaderno' || st.selected?.startsWith('@sala:')) renderPanel();
}

// `[[id]]` in an already rendered body becomes a button to the note (the title when the note exists; plain text if not).
const cuadLinks = html =>
  html.replace(/\[\[([\w-]+)\]\]/g, (m, id) => {
    const t = cuad.notas?.find(n => n.id === id);
    return t ? `<a href="#" class="cu-link" data-cu="goto" data-id="${esc(id)}">${esc(t.titulo)}</a>` : m;
  });
const cuadMeta = n =>
  `<div class="pathx">${n.tema ? `${esc(n.tema)} · ` : ''}${esc(n.alcance)}${n.autor ? ` · ${esc(n.autor)}` : ''}${n.origen ? ` · ${esc(n.origen)}` : ''}${n.revisar ? ` · revisar ${esc(n.revisar)}` : ''}${n.lecturas === undefined ? '' : n.lecturas ? ` · leída ${n.lecturas} ${n.lecturas === 1 ? 'vez' : 'veces'}${n.ultimaLectura ? `, la última el ${esc(n.ultimaLectura)}` : ''}` : ' · nunca leída'}</div>${
    n.avisar?.length
      ? `<div class="pathx">Avisa al robot si su comando o skill tiene: ${n.avisar.map(a => `<code>${esc(a)}</code>`).join(', ')}</div>`
      : ''
  }${
    n.citadaPor?.length
      ? `<div class="pathx">La citan: ${n.citadaPor.map(c => `<a href="#" class="cu-link" data-cu="goto" data-id="${esc(c.id)}">${esc(c.titulo)}</a>`).join(', ')}</div>`
      : ''
  }${
    n.parecidas?.length
      ? `<div class="note cu-dup">Se parece a ${n.parecidas.map(p => `«${esc(p.titulo)}»`).join(', ')}: revisa que no sea un duplicado antes de aprobar.</div>`
      : ''
  }`;
const cuadDue = n => (n.vencida ? ` <span class="tagx cu-due">${icon('hourglass')} por revisar</span>` : '');

// One row: a primary button and the rest under «⋯», like the inbox. While it is being edited, a text box replaces the body.
function cuadRow(n, kind) {
  const id = esc(n.id);
  if (cuad.edit && cuad.edit.kind === kind && cuad.edit.id === n.id)
    return `<div class="inbox-item new cu-edit"><div class="meta-i"><b>${esc(n.titulo)}</b>
      <label class="note" for="cu-edit">Texto completo de la nota (encabezado y cuerpo). Opcional en el encabezado: «avisar: gh pr merge, git push» para que la oficina recuerde la nota al robot cuando su comando (o skill) lo contenga. Enlaza otra nota con [[id]].</label>
      <textarea id="cu-edit" rows="10" spellcheck="false">${esc(cuad.edit.texto)}</textarea></div>
      <div class="row inbox-acts"><button type="button" class="btn sm primary" data-cu="save" data-kind="${kind}" data-id="${id}">${kind === 'propuesta' ? 'Aprobar con estos cambios' : 'Guardar'}</button><button type="button" class="btn sm" data-cu="cancel">Cancelar</button></div></div>`;
  const body = `<div class="cu-body md-chat">${cuadLinks(mdHtml(n.cuerpo))}</div>`;
  const more = (...items) =>
    `<div class="pm"><button type="button" class="btn sm ghost pm-btn" popovertarget="pm-cu-${kind}-${id}" title="Más acciones" aria-label="Más acciones de ${esc(n.titulo)}">⋯</button><div class="pm-list" id="pm-cu-${kind}-${id}" popover="auto" role="menu">${items
      .map(([a, l]) => `<button type="button" class="mi" role="menuitem" data-cu="${a}" data-kind="${kind}" data-id="${id}">${l}</button>`)
      .join('')}</div></div>`;
  const head = `<b>${esc(n.titulo)}</b>${cuadDue(n)}`;
  if (kind === 'propuesta')
    return `<div class="inbox-item new"><div class="meta-i">${head}${cuadMeta(n)}${body}</div><div class="row inbox-acts"><button type="button" class="btn sm primary" data-cu="approve" data-kind="propuesta" data-id="${id}">Aprobar</button>${more(['edit', 'Editar y aprobar'], ['discard', 'Descartar'])}</div></div>`;
  const primary = n.vencida
    ? `<button type="button" class="btn sm primary" data-cu="renew" data-kind="nota" data-id="${id}" title="Sigue siendo cierta: la revisión se corre 3 meses">Renovar</button>`
    : `<button type="button" class="btn sm" data-cu="edit" data-kind="nota" data-id="${id}">Editar</button>`;
  return `<div class="inbox-item${n.vencida ? ' new' : ''}"><div class="meta-i">${head}${cuadMeta(n)}${body}</div><div class="row inbox-acts">${primary}${more(...(n.vencida ? [['edit', 'Editar']] : []), ['remove', 'Archivar (a la Papelera)'])}</div></div>`;
}

function cuadernoPanel() {
  const notas = cuad.notas || [],
    props = cuad.propuestas || [],
    due = notas.filter(n => n.vencida);
  const tab = ['notas', 'propuestas', 'revisar', 'sinonimos'].includes(cuad.tab) ? cuad.tab : 'notas';
  const seg = (v, label, n) =>
    `<label><input type="radio" name="cuadtab" value="${v}" ${tab === v ? 'checked' : ''}>${label} (${n})</label>`;
  let content;
  if (cuad.notas === null) content = `<p aria-busy="true">${skeleton(4)}</p>`;
  else if (tab === 'propuestas')
    content = props.length
      ? props.map(p => cuadRow(p, 'propuesta')).join('')
      : '<p>No hay propuestas. Los robots las mandan con «office memoria proponer» y aquí las apruebas o las descartas.</p>';
  else if (tab === 'sinonimos')
    content = `<p class="note">Un grupo por línea, términos separados por comas (puede ser una frase: «pr, pull request»). Buscar uno de ellos también busca los demás. Las líneas con # son comentarios. Se aplica a la siguiente búsqueda de cualquier robot.</p>
      <textarea id="cu-syn" rows="14" spellcheck="false" aria-label="Sinónimos del cuaderno">${esc(cuad.sin ?? '')}</textarea>
      <div class="row inbox-acts"><button type="button" class="btn sm primary" data-cu="syn-save">Guardar sinónimos</button></div>`;
  else if (tab === 'revisar') content = due.length ? due.map(n => cuadRow(n, 'nota')).join('') : '<p>Ninguna nota está por revisar.</p>';
  else {
    const temas = [
      ...new Set(
        notas.flatMap(n =>
          n.tema
            .split(',')
            .map(t => t.trim())
            .filter(Boolean)
        )
      )
    ].sort();
    const alcances = [...new Set(notas.map(n => n.alcance))].sort();
    const q = cuadNorm(cuad.q).split(/\s+/).filter(Boolean);
    const f = cuad.filtro;
    const shown = notas.filter(n => {
      if (f === 'sinleer' && !n.sinLeer) return false;
      if (f.startsWith('tema:') && !n.tema.split(',').some(t => t.trim() === f.slice(5))) return false;
      if (f.startsWith('alcance:') && n.alcance !== f.slice(8)) return false;
      const hay = cuadNorm(`${n.titulo} ${n.tema} ${n.cuerpo}`);
      return q.every(w => hay.includes(w));
    });
    if (f === 'sinleer') shown.sort((a, b) => (b.diasSinLeer ?? 0) - (a.diasSinLeer ?? 0)); // longest unread first
    const unread = notas.filter(n => n.sinLeer).length;
    const opt = (v, l) => `<option value="${esc(v)}"${f === v ? ' selected' : ''}>${esc(l)}</option>`;
    content = `<div class="row between ib-filters"><input id="cu-q" type="search" placeholder="Buscar en las notas…" value="${esc(cuad.q)}" aria-label="Buscar en las notas" autocomplete="off">
      <select id="cu-f" aria-label="Filtrar por tema o alcance"><option value="">Todos los temas y alcances</option><option value="sinleer"${f === 'sinleer' ? ' selected' : ''}>Sin leer en 60+ días (${unread}): candidatas a archivar</option>${temas.length ? `<optgroup label="Tema">${temas.map(t => opt(`tema:${t}`, t)).join('')}</optgroup>` : ''}${alcances.length ? `<optgroup label="Alcance">${alcances.map(a => opt(`alcance:${a}`, a)).join('')}</optgroup>` : ''}</select></div>
      ${shown.length ? shown.map(n => cuadRow(n, 'nota')).join('') : `<p>${notas.length ? 'Ninguna nota coincide.' : 'El cuaderno está vacío. Cuando apruebes propuestas, aparecen aquí.'}</p>`}`;
  }
  return `<div class="dlg-head"><h3>${icon('notebook')} Cuaderno <small>${notas.length || ''}</small></h3><p>Lo que esta oficina sabe y los robots consultan con «office memoria buscar». Los robots proponen; nada entra sin que lo apruebes. Una nota vence a los 3 meses salvo que la renueves.</p></div>
    <div class="dlg-sec"><div class="seg small" role="radiogroup" aria-label="Sección del cuaderno">${seg('notas', 'Notas', notas.length)}${seg('propuestas', 'Propuestas', props.length)}${seg('revisar', 'Por revisar', due.length)}<label><input type="radio" name="cuadtab" value="sinonimos" ${tab === 'sinonimos' ? 'checked' : ''}>Sinónimos</label></div>
    <div class="list">${content}</div></div>`;
}

PANEL.addEventListener('click', async e => {
  if (st.selected !== '@cuaderno') return;
  const b = e.target.closest('[data-cu]');
  if (!b) return;
  const act = b.dataset.cu,
    kind = b.dataset.kind,
    id = b.dataset.id;
  const find = () => (kind === 'propuesta' ? cuad.propuestas : cuad.notas)?.find(n => n.id === id);
  try {
    if (act === 'cancel') cuad.edit = null;
    else if (act === 'goto') {
      // A [[link]] or «La citan»: show just that note in the Notas tab.
      e.preventDefault();
      const n = cuad.notas?.find(x => x.id === id);
      if (!n) return;
      Object.assign(cuad, { tab: 'notas', filtro: '', q: n.titulo, edit: null });
      return renderPanel();
    } else if (act === 'syn-save') {
      await api('PUT', '/api/memoria/sinonimos', { texto: $('#cu-syn', PANEL)?.value ?? '' });
      cuad.sinDirty = false;
      toast('Sinónimos guardados', 'notebook');
    } else if (act === 'edit') {
      const n = find();
      if (n) cuad.edit = { kind, id, texto: cuadText(n) };
    } else if (act === 'save') {
      const texto = $('#cu-edit', PANEL)?.value ?? '';
      if (kind === 'propuesta') await api('POST', `/api/memoria/propuestas/${id}/aprobar`, { texto });
      else await api('PUT', `/api/memoria/notas/${id}`, { texto });
      cuad.edit = null;
      toast(kind === 'propuesta' ? 'Nota aprobada' : 'Nota guardada', 'notebook');
    } else if (act === 'approve') {
      await api('POST', `/api/memoria/propuestas/${id}/aprobar`, {});
      toast('Nota aprobada', 'notebook');
    } else if (act === 'discard') {
      await api('POST', `/api/memoria/propuestas/${id}/descartar`, {});
      toast('Propuesta descartada (está en la Papelera)');
    } else if (act === 'renew') {
      await api('POST', `/api/memoria/notas/${id}/renovar`, {});
      toast('Nota renovada por 3 meses');
    } else if (act === 'remove') {
      await api('DELETE', `/api/memoria/notas/${id}`);
      toast('Nota archivada (está en la Papelera)');
    } else return;
  } catch {
    /* toast ya mostrado */
  }
  if (act === 'cancel' || act === 'edit') return renderPanel();
  if (act === 'syn-save') cuad.sin = null;
  loadCuaderno();
});
PANEL.addEventListener('change', e => {
  if (st.selected !== '@cuaderno') return;
  if (e.target.name === 'cuadtab') {
    cuad.tab = e.target.value;
    cuad.edit = null;
    renderPanel();
  } else if (e.target.id === 'cu-f') {
    cuad.filtro = e.target.value;
    renderPanel();
  }
});
PANEL.addEventListener('input', e => {
  if (st.selected === '@cuaderno' && e.target.id === 'cu-syn') {
    cuad.sin = e.target.value;
    cuad.sinDirty = true; // a reload from the server must not overwrite the text being typed
    return;
  }
  if (st.selected !== '@cuaderno' || e.target.id !== 'cu-q') return;
  cuad.q = e.target.value;
  schedulePanel();
});
$('#btn-cuaderno').addEventListener('click', () => select('@cuaderno'));
