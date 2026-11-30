import path from 'node:path';

/* ---------- Cambios: pure rules (no git, no disk) ----------
   Which ref is the base of a branch, which mode the Cambios view opens in, which files outside git are noise, and the
   sentence that explains a repo's state. Kept apart from cambios.mjs so each rule has a unit test. */

const BASE_CANDIDATES = ['origin/main', 'origin/master', 'main', 'master'];
const REF_OK = /^[\w][\w./-]*$/;

// `originHead`: what `git symbolic-ref --short refs/remotes/origin/HEAD` said ('' if nothing) and that really exists;
// `exists`: the candidate refs that exist in the repo. The remote's default branch wins; otherwise the first candidate.
function pickBase({ originHead = '', exists = [] } = {}) {
  const have = new Set(exists);
  if (originHead && REF_OK.test(originHead) && have.has(originHead)) return originHead;
  return BASE_CANDIDATES.find(c => have.has(c)) || '';
}

// «origin/main» → «main»: the name the interface shows («Contra main», «Contra master»).
const baseName = base => String(base || '').replace(/^[^/]+\//, '');

// The robot works on the base itself (main), so there is no branch to compare.
const isBaseBranch = (branch, base) => !!base && branch === baseName(base);

// «Contra main» when the branch is not the base and differs from it; otherwise «Último commit».
const pickMode = ({ isBase, mainCount }) => (!isBase && mainCount > 0 ? 'main' : 'last');

const MODES = ['main', 'last', 'pend'];
// What the user chose (localStorage) if it is valid; else the repo's own default.
const resolveMode = (chosen, def) => (MODES.includes(chosen) ? chosen : def || 'last');

/* ---------- noise outside git ---------- */

const TMP_ROOTS = ['/tmp', '/private/tmp', '/var/folders', '/private/var/folders'];
const inside = (p, base) => !!base && (p === base || p.startsWith(base.endsWith(path.sep) ? base : base + path.sep));

/* Context: { tmpDirs: [], home, claudeDirs: [], workspace, docs: [paths of the robot's own documents] }.
   'ignore': temporary files and Claude's memory/config; 'doc': documents (already in the Documentos tab);
   'other': the rest, shown folded under «Otros archivos». */
function classifyOutside(p, ctx = {}) {
  const home = ctx.home || '';
  if (home && p.startsWith(home + path.sep) && p.slice(home.length + 1).split(path.sep)[0].startsWith('.claude')) return 'ignore'; // ~/.claude, ~/.claude-b, ~/.claude.json
  if ((ctx.claudeDirs || []).some(d => inside(p, d))) return 'ignore';
  // documents first: a workspace that lives under a temporary folder still has its documents in the Documentos tab
  if ((ctx.docs || []).includes(p)) return 'doc';
  if (/\.(md|markdown)$/i.test(p) && ctx.workspace && inside(p, ctx.workspace) && path.relative(ctx.workspace, p).split(path.sep).includes('docs')) return 'doc';
  if ([...TMP_ROOTS, ...(ctx.tmpDirs || [])].some(t => inside(p, t))) return 'ignore';
  return 'other';
}

// { other: [paths], hidden: { ignore: n, doc: n } }
function splitOutside(paths, ctx) {
  const other = [],
    hidden = { ignore: 0, doc: 0 };
  for (const p of paths) {
    const k = classifyOutside(p, ctx);
    if (k === 'other') other.push(p);
    else hidden[k]++;
  }
  return { other, hidden };
}

/* ---------- parsing git output ---------- */

// `git diff --name-status -M -z`: «M\0path\0», «R100\0old\0new\0» → [{ status: 'M', path, oldPath }]
function parseNameStatus(out) {
  const parts = String(out || '').split('\0');
  const rows = [];
  for (let i = 0; i < parts.length; i++) {
    const s = parts[i];
    if (!s) continue;
    const k = s[0];
    if (k === 'R' || k === 'C') {
      rows.push({ status: k, oldPath: parts[i + 1] || '', path: parts[i + 2] || '' });
      i += 2;
    } else {
      rows.push({ status: k, path: parts[i + 1] || '', oldPath: '' });
      i += 1;
    }
  }
  return rows.filter(r => r.path);
}

// `git diff --numstat -z`: «add\tdel\tpath\0» or, on a rename, «add\tdel\t\0old\0new\0» → Map path → { add, del }
function parseNumstat(out) {
  const ns = String(out || '').split('\0');
  const m = new Map();
  for (let i = 0; i < ns.length; i++) {
    const x = /^(-|\d+)\t(-|\d+)\t(.*)$/.exec(ns[i]);
    if (!x) continue;
    let rel = x[3];
    if (!rel) {
      rel = ns[i + 2];
      i += 2;
    }
    if (rel) m.set(rel, { add: x[1] === '-' ? null : Number(x[1]), del: x[2] === '-' ? null : Number(x[2]) });
  }
  return m;
}

/* ---------- the sentence that explains a repo ---------- */

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
// { branch, base, isBase, ahead, pending, unpushed (null: no upstream), hasUpstream, sinceCount (robot commits since it came in, null: unknown) }
function summaryText({ branch, base, isBase, ahead = 0, pending = 0, hasUpstream = false, unpushed = 0, sinceCount = null }) {
  const bn = baseName(base) || 'la base';
  const push = !ahead ? '' : hasUpstream ? (unpushed > 0 ? `, ${plural(unpushed, 'commit', 'commits')} sin push` : ', con push al día') : ', sin push (la rama no tiene upstream)';
  const pend = pending ? `${plural(pending, 'archivo', 'archivos')} sin commit` : '';
  if (!base) return pend ? `${pend}; el repo no tiene rama base (main/master) con la que comparar` : 'Sin rama base (main/master) con la que comparar; se ve el último commit';
  if (isBase) {
    if (pending) return `En ${branch}: ${pend}${ahead ? `; ${plural(ahead, 'commit', 'commits')} adelante de ${base}${push}` : ''}`;
    if (ahead) return `En ${branch}: todo commiteado, ${plural(ahead, 'commit', 'commits')} adelante de ${base}${push}`;
    return sinceCount === 0 ? `En ${branch}, sin commits nuevos desde que entró` : `En ${branch}, al día con ${base}`;
  }
  if (!ahead) return pending ? `${pend}; la rama aún no tiene commits propios sobre ${bn}` : `Sin diferencias con ${bn}`;
  return pending ? `${pend}; ${plural(ahead, 'commit', 'commits')} adelante de ${bn}${push}` : `Todo commiteado: ${plural(ahead, 'commit', 'commits')} adelante de ${bn}${push}`;
}

export { baseName, BASE_CANDIDATES, classifyOutside, isBaseBranch, MODES, parseNameStatus, parseNumstat, pickBase, pickMode, resolveMode, splitOutside, summaryText };
