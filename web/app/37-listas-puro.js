// Pure pieces of the Markdown lists in the message boxes (no DOM, no state). test/unit.test.mjs loads this block alone
// in a vm, so keep it free of page globals.
// lists-pure:start
const LIST_RE = /^(\s*)([-*+]|(\d+)([.)]))(\s+)(\[[ xX]\]\s+)?(.*)$/;

// Shift+Enter on a list item: a new item below with the next marker (same bullet, number + 1, empty checkbox), and the
// text after the caret moves into it. On an empty item the marker goes away instead, which ends the list.
// Returns { value, caret } or null when the caret line is not a list item (then the key does its usual newline).
function listContinue(value, caret) {
  const start = value.lastIndexOf('\n', caret - 1) + 1;
  let end = value.indexOf('\n', caret);
  if (end < 0) end = value.length;
  const m = LIST_RE.exec(value.slice(start, end));
  if (!m) return null;
  const [, indent, bullet, num, delim, gap, box, rest] = m;
  const markerEnd = start + indent.length + bullet.length + gap.length + (box ? box.length : 0);
  if (caret < markerEnd) return null; // caret inside the marker: plain newline
  if (!rest.trim()) {
    const v = value.slice(0, start) + value.slice(end);
    return { value: v, caret: start };
  }
  const next = `${indent}${num ? `${Number(num) + 1}${delim}` : bullet}${gap}${box ? '[ ] ' : ''}`;
  const v = `${value.slice(0, caret)}\n${next}${value.slice(caret)}`;
  return { value: v, caret: caret + 1 + next.length };
}

// Tab / Shift+Tab on a list item: nest it under the item above (indent = where that item's text starts, so «1. » nests
// with three spaces and «- » with two) or take it back to the level of its parent. A numbered item that nests starts at
// 1; one that comes back follows the numbering of its new level. Null when it is not a list item or cannot move.
function listIndent(value, caret, out) {
  const start = value.lastIndexOf('\n', caret - 1) + 1;
  let end = value.indexOf('\n', caret);
  if (end < 0) end = value.length;
  const m = LIST_RE.exec(value.slice(start, end));
  if (!m) return null;
  const [, indent, bullet, num, delim, gap] = m;
  const above = value.slice(0, Math.max(0, start - 1)).split('\n').reverse();
  let to = null,
    nextNum = 1;
  if (!out) {
    // Under the closest item above at the same level (its own nested items in between are skipped).
    const sib = start ? above.map(l => LIST_RE.exec(l)).find(p => p && p[1].length <= indent.length) : null;
    if (!sib || sib[1].length !== indent.length) return null;
    to = sib[1].length + sib[2].length + sib[5].length;
  } else {
    const parent = above.map(l => LIST_RE.exec(l)).find(p => p && p[1].length < indent.length);
    to = parent ? parent[1].length : 0;
    if (to >= indent.length) return null;
    const sib = above.map(l => LIST_RE.exec(l)).find(p => p && p[1].length === to);
    if (sib?.[3]) nextNum = Number(sib[3]) + 1;
  }
  const marker = num ? `${out ? nextNum : 1}${delim}` : bullet;
  const head = `${' '.repeat(to)}${marker}${gap}`;
  const oldHead = indent.length + bullet.length + gap.length;
  const v = value.slice(0, start) + head + value.slice(start + oldHead);
  return { value: v, caret: Math.max(start + head.length, caret + head.length - oldHead) };
}
// The painted copy behind the message box: the same characters, only colored, so every glyph keeps its width and lines
// wrap exactly like in the textarea (no bold, no bullets swapped for dots). List markers, checkboxes, headings and
// quotes get a class; inside a line, **bold** and `code` too.
const hlEsc = s => s.replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);
const hlInline = s =>
  hlEsc(s)
    .replace(/`[^`\n]+`/g, m => `<span class="hl-c">${m}</span>`)
    .replace(/\*\*(?=\S)[^*\n]*?\S\*\*/g, m => `<span class="hl-b">${m}</span>`);
function mdHighlight(text) {
  const out = String(text ?? '')
    .split('\n')
    .map(line => {
      if (/^#{1,6}\s/.test(line)) return `<span class="hl-h">${hlEsc(line)}</span>`;
      const q = /^(\s*>+\s?)(.*)$/.exec(line);
      if (q) return `<span class="hl-m">${hlEsc(q[1])}</span>${hlInline(q[2])}`;
      const m = LIST_RE.exec(line);
      if (!m) return hlInline(line);
      const [, indent, bullet, , , gap, box = '', rest] = m;
      return `${indent}<span class="hl-m">${hlEsc(bullet)}</span>${gap}${box ? `<span class="hl-m">${hlEsc(box)}</span>` : ''}${hlInline(rest)}`;
    })
    .join('\n');
  // A trailing newline makes an empty last line in the textarea; the copy needs a character there to have it too.
  return `${out} `;
}
// lists-pure:end
