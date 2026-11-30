// Pure pieces of the diff viewer (no DOM, no state): the unified-diff parser, the gaps between hunks, side-by-side pairing
// and the light syntax highlighter. test/unit.test.mjs loads this block alone in a vm, so keep it free of page globals.
// diff-pure:start
const escH = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// «git diff» / «git show» text → files with hunks. Lines: { t: '+' | '-' | ' ' | '\\', s: text, o: old line no, n: new line no }.
// Inside a hunk the header counts say how many lines are left, so a removed line that reads «-- x» is not taken for a header.
function parseDiff(text) {
  const files = [];
  let f = null,
    h = null,
    ro = 0,
    rn = 0,
    o = 0,
    n = 0;
  const start = () => {
    f = { oldPath: '', newPath: '', status: 'modificado', binary: false, hunks: [], add: 0, del: 0 };
    files.push(f);
    h = null;
    ro = rn = 0;
  };
  const src = String(text || '').split('\n');
  if (src[src.length - 1] === '') src.pop();
  for (const line of src) {
    if (h && (ro > 0 || rn > 0 || line[0] === '\\')) {
      const c = line[0];
      if (c === '\\') h.lines.push({ t: '\\', s: line.slice(2) || 'No newline at end of file', o: 0, n: 0 });
      else if (c === '+') {
        h.lines.push({ t: '+', s: line.slice(1), o: 0, n: n++ });
        rn--;
        f.add++;
      } else if (c === '-') {
        h.lines.push({ t: '-', s: line.slice(1), o: o++, n: 0 });
        ro--;
        f.del++;
      } else {
        h.lines.push({ t: ' ', s: line.slice(1), o: o++, n: n++ });
        ro--;
        rn--;
      }
      continue;
    }
    if (line.startsWith('diff --git ')) {
      start();
      const m = /^diff --git a\/(.*) b\/(.*)$/.exec(line);
      if (m) {
        f.oldPath = m[1];
        f.newPath = m[2];
      }
      continue;
    }
    const hm = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/.exec(line);
    if (hm) {
      if (!f || (f.hunks.length === 0 && f.binary)) start();
      h = {
        oldStart: +hm[1],
        oldLines: hm[2] === undefined ? 1 : +hm[2],
        newStart: +hm[3],
        newLines: hm[4] === undefined ? 1 : +hm[4],
        ctx: hm[5] || '',
        lines: []
      };
      ro = h.oldLines;
      rn = h.newLines;
      o = h.oldStart;
      n = h.newStart;
      f.hunks.push(h);
      continue;
    }
    if (!f) {
      if (/^(---|\+\+\+) /.test(line)) start();
      else continue;
    }
    if (line.startsWith('new file mode')) f.status = 'nuevo';
    else if (line.startsWith('deleted file mode')) f.status = 'borrado';
    else if (line.startsWith('rename from ')) f.oldPath = line.slice(12);
    else if (line.startsWith('rename to ')) {
      f.newPath = line.slice(10);
      f.status = 'renombrado';
    } else if (/^Binary files .* differ$|^GIT binary patch/.test(line)) f.binary = true;
    else if (line.startsWith('--- ')) f.oldPath = line.slice(4).replace(/^a\//, '') === '/dev/null' ? f.oldPath : line.slice(4).replace(/^a\//, '');
    else if (line.startsWith('+++ ')) f.newPath = line.slice(4).replace(/^b\//, '') === '/dev/null' ? f.newPath : line.slice(4).replace(/^b\//, '');
  }
  return files;
}

// The new-file start/end (exclusive) of a hunk. A hunk with no new lines (pure deletion) reports the line BEFORE it.
const hStartNew = h => (h.newLines === 0 ? h.newStart + 1 : h.newStart);
const hStartOld = h => (h.oldLines === 0 ? h.oldStart + 1 : h.oldStart);
const hEndNew = h => hStartNew(h) + h.newLines;
// The unchanged lines hidden before hunk `i`: { from: first new-file line, n: how many, delta: old = new + delta }.
function gapBefore(hunks, i) {
  const h = hunks[i];
  const from = i ? hEndNew(hunks[i - 1]) : 1;
  return { from, n: Math.max(0, hStartNew(h) - from), delta: hStartOld(h) - hStartNew(h) };
}
// After the last hunk, if the file length is known.
function gapAfter(hunks, total) {
  const last = hunks[hunks.length - 1];
  if (!last || !total) return { from: 0, n: 0, delta: 0 };
  const from = hEndNew(last);
  return { from, n: Math.max(0, total - from + 1), delta: hStartOld(last) + last.oldLines - hEndNew(last) };
}

// Side by side: runs of removed lines are paired with the added lines that follow; context goes on both sides.
function sideRows(lines) {
  const rows = [];
  for (let i = 0; i < lines.length; ) {
    const l = lines[i];
    if (l.t === ' ') {
      rows.push({ a: l, b: l });
      i++;
    } else if (l.t === '\\') {
      rows.push({ a: null, b: null, note: l.s });
      i++;
    } else {
      const del = [],
        add = [];
      while (i < lines.length && lines[i].t === '-') del.push(lines[i++]);
      while (i < lines.length && lines[i].t === '+') add.push(lines[i++]);
      for (let k = 0; k < Math.max(del.length, add.length); k++) rows.push({ a: del[k] || null, b: add[k] || null });
    }
  }
  return rows;
}

/* ---- light highlighter: one line at a time (no state across lines), strings, comments, numbers, keywords ---- */
const HL_KW = {
  js: 'const let var function return if else for while do switch case break continue new class extends import export from default async await try catch finally throw typeof instanceof in of this null undefined true false yield static super void delete interface type enum implements public private protected readonly as',
  go: 'package import func return if else for range switch case default break continue go defer select chan map struct interface type var const nil true false fallthrough goto',
  py: 'def class return if elif else for while in not and or is import from as with try except finally raise pass break continue lambda yield None True False global nonlocal async await assert del',
  sql: 'select from where insert into values update set delete create table alter drop index join left right inner outer on group by order having limit offset and or not null as distinct union all primary key foreign references default unique exists in is like case when then else end begin commit',
  sh: 'if then else elif fi for while do done case esac function in echo export local return exit set unset cd source',
  json: 'true false null',
  yaml: 'true false null yes no'
};
const HL_SET = Object.fromEntries(Object.entries(HL_KW).map(([k, v]) => [k, new Set(v.split(' '))]));
const HL_EXT = {
  js: 'js',
  mjs: 'js',
  cjs: 'js',
  jsx: 'js',
  ts: 'js',
  tsx: 'js',
  go: 'go',
  py: 'py',
  sql: 'sql',
  json: 'json',
  yml: 'yaml',
  yaml: 'yaml',
  md: 'md',
  markdown: 'md',
  sh: 'sh',
  bash: 'sh',
  zsh: 'sh'
};
const langOf = p => HL_EXT[(/\.([A-Za-z0-9]+)$/.exec(String(p)) || [])[1]?.toLowerCase()] || '';
const HL_LINE_COMMENT = { js: '//', go: '//', py: '#', sh: '#', yaml: '#', sql: '--' };

function hlLine(s, lang) {
  if (!lang || s.length > 600) return escH(s);
  if (lang === 'md') {
    if (/^\s{0,3}#{1,6}\s/.test(s)) return `<i class="hl-k">${escH(s)}</i>`;
    if (/^\s*>/.test(s)) return `<i class="hl-c">${escH(s)}</i>`;
    const lm = /^(\s*(?:[-*+]|\d+\.)\s)(.*)$/.exec(s);
    const inline = t => escH(t).replace(/`[^`]+`/g, m => `<i class="hl-s">${m}</i>`);
    return lm ? `<i class="hl-k">${escH(lm[1])}</i>${inline(lm[2])}` : inline(s);
  }
  const kw = HL_SET[lang],
    lc = HL_LINE_COMMENT[lang],
    needsSpace = lang === 'py' || lang === 'sh' || lang === 'yaml',
    ci = lang === 'sql';
  let out = '',
    plain = '',
    i = 0;
  const n = s.length;
  const flush = () => {
    if (plain) out += escH(plain);
    plain = '';
  };
  const put = (cls, t) => {
    flush();
    out += `<i class="hl-${cls}">${escH(t)}</i>`;
  };
  if (lang === 'yaml') {
    const m = /^(\s*(?:- )?)([\w.\-/]+)(:)(?=\s|$)/.exec(s);
    if (m) {
      plain = m[1];
      put('k', m[2]);
      plain = ':';
      i = m[0].length;
    }
  }
  while (i < n) {
    const c = s[i];
    if (lc && s.startsWith(lc, i) && (!needsSpace || i === 0 || /\s/.test(s[i - 1]))) {
      put('c', s.slice(i));
      i = n;
      break;
    }
    if (c === '/' && s[i + 1] === '*' && (lang === 'js' || lang === 'go' || lang === 'sql')) {
      const e = s.indexOf('*/', i + 2);
      const end = e < 0 ? n : e + 2;
      put('c', s.slice(i, end));
      i = end;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      let j = i + 1;
      while (j < n && s[j] !== c) j += s[j] === '\\' ? 2 : 1;
      const end = Math.min(n, j + 1);
      put(lang === 'json' && /^\s*:/.test(s.slice(end)) ? 'k' : 's', s.slice(i, end));
      i = end;
      continue;
    }
    if (/[0-9]/.test(c) && !/[\w$]/.test(s[i - 1] || '')) {
      const m = /^\d[\d._xa-fA-F]*/.exec(s.slice(i));
      put('n', m[0]);
      i += m[0].length;
      continue;
    }
    if (/[A-Za-z_$]/.test(c)) {
      const m = /^[\w$]+/.exec(s.slice(i));
      const w = m[0];
      if (kw?.has(ci ? w.toLowerCase() : w)) put('k', w);
      else if (s[i + w.length] === '(' && lang !== 'sql' && lang !== 'json') put('f', w);
      else plain += w;
      i += w.length;
      continue;
    }
    plain += c;
    i++;
  }
  flush();
  return out;
}
// diff-pure:end
