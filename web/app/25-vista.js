/* ---------- header menus: «☰ Más» and «⚙ Ajustes» ---------- */
// «☰ Más» holds what is used now and then (routines, end of day, notebook, health); «Para enviar» and «Uso Claude» sit in
// the header (index.html, .top-c). «⚙ Ajustes» is the
// settings panel (how the office looks, map options, alerts). Every button keeps its id and its logic; the V key opens
// Ajustes directly. Both are popovers (see 01-base.js): the browser does light dismiss, Escape and focus return.
const moreBtn = $('#btn-more'),
  moreMenu = $('#more-menu'),
  vistaMenu = $('#vista-menu');
function toggleVista(open = !popOpen(vistaMenu)) {
  if (!open) return vistaMenu.hidePopover();
  if (!popOpen(vistaMenu)) vistaMenu.showPopover(); // opening it closes «Más» (not nested in it)
  (vistaMenu.querySelector('select, button') || moreBtn).focus();
}
$('#btn-vista').addEventListener('click', () => toggleVista(true));
moreMenu.addEventListener('toggle', e => {
  if (e.newState === 'open') moreMenu.querySelector('button')?.focus();
});
// Closing Ajustes with the keyboard must not drop the focus on the page: it goes back to the «Más» button.
vistaMenu.addEventListener('toggle', e => {
  if (e.newState === 'closed' && (vistaMenu.contains(document.activeElement) || document.activeElement === document.body)) moreBtn.focus();
});
