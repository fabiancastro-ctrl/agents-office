/* ---------- Markdown lists in the message boxes ---------- */
// In every box with autocomplete (robot chat, sala thread, big editor): Shift+Enter on «- x» or «1. x» starts the next
// item, Shift+Enter on an empty item ends the list, Tab / Shift+Tab indent the item. Edits go through insertText so
// Cmd+Z still undoes them.

// Replaces only the part of the textarea that changed, so the browser keeps it in its undo history.
function taApply(ta, r) {
  const old = ta.value,
    nv = r.value;
  let a = 0;
  while (a < old.length && a < nv.length && old[a] === nv[a]) a++;
  let b = 0;
  while (b < old.length - a && b < nv.length - a && old[old.length - 1 - b] === nv[nv.length - 1 - b]) b++;
  const mid = nv.slice(a, nv.length - b);
  ta.setSelectionRange(a, old.length - b);
  const ok = mid ? document.execCommand('insertText', false, mid) : document.execCommand('delete');
  if (!ok || ta.value !== nv) {
    ta.value = nv;
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  }
  ta.setSelectionRange(r.caret, r.caret);
}

document.addEventListener('keydown', e => {
  const ta = e.target;
  if (ta.tagName !== 'TEXTAREA' || !ta.matches('[data-ac]') || e.isComposing || e.altKey || e.metaKey || e.ctrlKey) return;
  if (ta.selectionStart !== ta.selectionEnd) return;
  let r = null;
  if (e.key === 'Enter' && e.shiftKey) r = listContinue(ta.value, ta.selectionStart);
  else if (e.key === 'Tab') r = listIndent(ta.value, ta.selectionStart, e.shiftKey);
  if (!r) return;
  e.preventDefault();
  taApply(ta, r);
});

// Colored copy behind #chat-in / #sala-in (see mdHighlight). The textarea keeps the caret, the selection and every
// key; its text is transparent and the copy underneath shows it with color. grow() and the panel repaint call this.
function hlSync(ta) {
  const hl = ta?.previousElementSibling;
  if (!hl?.classList.contains('ta-hl')) return;
  if (hl._v !== ta.value) {
    hl._v = ta.value;
    hl.innerHTML = mdHighlight(ta.value);
  }
  hl.scrollTop = ta.scrollTop;
}
// scroll does not bubble: listen in capture to keep the copy aligned when the box scrolls inside.
document.addEventListener(
  'scroll',
  e => {
    if (e.target.tagName === 'TEXTAREA' && e.target.previousElementSibling?.classList.contains('ta-hl')) hlSync(e.target);
  },
  true
);
