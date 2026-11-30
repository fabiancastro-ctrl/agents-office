import fs from 'node:fs';
import path from 'node:path';
import { robots, run, WORKSPACE } from './base.mjs';
import { real, robotChanges, topOf } from './cambios.mjs';
import { send } from './http.mjs';
import { archive } from './turno.mjs';

/* ---------- Cambios zone and diff viewer: API ----------
   Which files a robot touched (live ones, and archived ones of the last 24 h), the commits it made since it came in, the
   diff of one file or of a whole commit. Everything comes from git on demand (nothing runs per event). Security: a file is
   served only if it is in some robot's list, or inside the git root of one of those files, and always under the workspace
   or a robot's repo; paths are resolved with realpath (symlinks, «..»), commits must be hex hashes and go to
   `git -C <repo>` as an argument array, never through a shell. */

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_BYTES = 1_000_000; // above this (or MAX_LINES) a diff is not sent whole: warning + «see the beginning»
const MAX_LINES = 5000;
const PART_LINES = 400;
const COMMITS_MAX = 30;
const HASH = /^[0-9a-f]{7,40}$/;
const GIT_BUF = 4 * 1024 * 1024;
const GIT_TIMEOUT = 15000;
const SAFE = ['-c', 'core.quotepath=off', '--literal-pathspecs'];

/* Robots whose changes the zone shows: live ones with files, archived ones (despedidos) of the last 24 h with files. */
function owners() {
  const out = [];
  for (const r of robots.values())
    if ((r.files || []).length) out.push({ key: r.name, name: r.name, live: true, files: r.files, docs: r.docs || [], gitCwd: r.gitCwd || null, startedAt: r.startedAt });
  const cut = Date.now() - DAY_MS;
  for (const a of archive.slice().reverse())
    if (a.files?.length && Date.parse(a.leftAt) > cut)
      out.push({ key: `a:${a.id}`, name: a.name, live: false, files: a.files, gitCwd: a.gitCwd || null, startedAt: a.startedAt, leftAt: a.leftAt });
  return out;
}

// git reads an ISO string with milliseconds as local time; an epoch is unambiguous.
const since = iso => `--since=@${Math.floor(Date.parse(iso) / 1000)}`;
const inside = (p, base) => p === base || p.startsWith(base + path.sep);

async function context() {
  const list = owners();
  const files = new Set(),
    tops = new Set(),
    bases = new Set();
  if (WORKSPACE) bases.add(real(WORKSPACE));
  for (const o of list) {
    for (const f of o.files) {
      const rf = real(f);
      files.add(rf);
      const t = await topOf(path.dirname(rf));
      if (t) tops.add(real(t));
    }
    if (o.gitCwd) {
      const t = await topOf(o.gitCwd);
      if (t) {
        tops.add(real(t));
        bases.add(real(t));
      }
    }
  }
  return { list, files, tops, bases };
}
const underBase = (ctx, p) => [...ctx.bases].some(b => inside(p, b));

// The real path of a file the viewer may serve, or null.
async function allowedFile(ctx, p) {
  if (typeof p !== 'string' || !p || p.includes('\0') || !path.isAbsolute(p)) return null;
  const abs = real(path.resolve(p));
  if (abs.split(path.sep).includes('.git') || !underBase(ctx, abs)) return null;
  if (ctx.files.has(abs)) return abs;
  const top = await topOf(path.dirname(abs));
  if (!top) return null;
  const t = real(top);
  return ctx.tops.has(t) && inside(abs, t) ? abs : null;
}
// The real root of a repo the viewer may query, or null.
function allowedRepo(ctx, p) {
  if (typeof p !== 'string' || !p || p.includes('\0') || !path.isAbsolute(p)) return null;
  const t = real(path.resolve(p));
  return ctx.tops.has(t) && underBase(ctx, t) ? t : null;
}

// git with a bounded output: when it overflows, what arrived and `over: true`.
async function gitOut(top, args) {
  try {
    return { out: (await run('git', ['-C', top, ...SAFE, ...args], { maxBuffer: GIT_BUF, timeout: GIT_TIMEOUT })).stdout, over: false };
  } catch (e) {
    if (e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return { out: String(e.stdout || ''), over: true };
    return { out: '', over: false, error: e };
  }
}

// Text for the page: whole if small; if big, only a warning (or the first lines when `partial`).
function pack(text, partial, over = false) {
  const bytes = Buffer.byteLength(text);
  const lines = text ? text.split('\n').length - (text.endsWith('\n') ? 1 : 0) : 0;
  const big = over || bytes > MAX_BYTES || lines > MAX_LINES;
  if (!big) return { text, lines, bytes, big: false, truncated: false };
  if (!partial) return { text: '', lines, bytes, big: true, truncated: false };
  return { text: text.split('\n').slice(0, PART_LINES).join('\n') + '\n', lines, bytes, big: true, truncated: true };
}

const STATUS = { M: 'modificado', A: 'nuevo', '?': 'nuevo', D: 'borrado', R: 'renombrado', C: 'copiado', U: 'en conflicto', T: 'modificado' };
async function fileState(top, rel) {
  const { out } = await gitOut(top, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', rel]);
  const e = out.split('\0').find(x => x.length >= 4);
  if (!e) return null;
  const xy = e.slice(0, 2);
  const k = xy === '??' ? '?' : xy.includes('U') ? 'U' : xy[1] !== ' ' ? xy[1] : xy[0];
  return { status: STATUS[k] || 'modificado', untracked: xy === '??' };
}

function addedDiff(text) {
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines.length ? `@@ -0,0 +1,${lines.length} @@\n${lines.map(l => `+${l}`).join('\n')}\n` : '';
}

// The working-tree file as text; binary when it has NUL bytes. Big files are read only at the start.
function readWorking(abs, partial) {
  let st;
  try {
    st = fs.statSync(abs);
  } catch {
    return null;
  }
  if (!st.isFile()) return null;
  const cap = st.size > MAX_BYTES ? (partial ? 200_000 : 0) : st.size;
  const fd = fs.openSync(abs, 'r');
  const buf = Buffer.alloc(cap);
  try {
    fs.readSync(fd, buf, 0, cap, 0);
  } finally {
    fs.closeSync(fd);
  }
  const head = Buffer.alloc(Math.min(8000, st.size));
  const fd2 = fs.openSync(abs, 'r');
  try {
    fs.readSync(fd2, head, 0, head.length, 0);
  } finally {
    fs.closeSync(fd2);
  }
  return { binary: head.includes(0), size: st.size, text: head.includes(0) ? '' : buf.toString('utf8'), whole: st.size <= MAX_BYTES };
}

async function commitMeta(top, hash) {
  const { out } = await gitOut(top, ['show', '-s', '--format=%H%x1f%an%x1f%ae%x1f%aI%x1f%B', hash]);
  const [h, an, ae, at, ...body] = out.split('\x1f');
  if (!h || !HASH.test(h.trim())) return null;
  const msg = body.join('\x1f').trim();
  return { hash: h.trim(), short: h.trim().slice(0, 8), author: an, email: ae, date: at, subject: msg.split('\n')[0], body: msg.split('\n').slice(1).join('\n').trim() };
}
/* The base of «Contra main» comes from the client, so it is never a free ref: only a hex hash (checked by the route) that
   exists in this repo and is an ancestor of HEAD, which is what the merge-base the daemon itself computed always is. */
const validBase = async (top, hash) =>
  HASH.test(hash || '') &&
  !(await gitOut(top, ['cat-file', '-e', `${hash}^{commit}`])).error &&
  !(await gitOut(top, ['merge-base', '--is-ancestor', hash, 'HEAD'])).error;
const commitExists = async (top, hash) => HASH.test(hash || '') && !(await gitOut(top, ['cat-file', '-e', `${hash}^{commit}`])).error;

const DIFF_ARGS = ['-p', '-U3', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames'];

/* The diff of one file. Pending changes: against HEAD (new or untracked: everything added). Nothing pending: the last
   commit of the robot that touched it; if none, the current content. With `commit`: that commit's diff of the file. */
async function fileDiff(o, abs, { commit, baseRef, partial }) {
  const top = await topOf(path.dirname(abs));
  const base = { path: abs, rel: top ? path.relative(top, abs) : path.basename(abs), repo: top || '', partial: !!partial };
  const asContent = () => {
    const w = readWorking(abs, partial);
    if (!w) return { ...base, status: 'borrado', source: 'content', kind: 'content', missing: true, ...pack('', false) };
    if (w.binary) return { ...base, status: 'binario', source: 'content', kind: 'content', binary: true, size: w.size, ...pack('', false) };
    const p = w.whole ? pack(w.text, partial) : { text: partial ? w.text.split('\n').slice(0, PART_LINES).join('\n') : '', lines: 0, bytes: w.size, big: true, truncated: !!partial };
    return { ...base, status: 'sin cambios pendientes', source: 'content', kind: 'content', size: w.size, ...p };
  };
  if (!top) return asContent();
  const finish = (source, diff, extra) => {
    const bin = /^Binary files .* differ$|^GIT binary patch/m.test(diff.out);
    return { ...base, source, kind: 'diff', binary: bin, ...(bin ? pack('', false) : pack(diff.out, partial, diff.over)), ...extra };
  };
  if (commit) {
    if (!(await commitExists(top, commit))) return { error: 'Ese commit no existe en el repositorio.', code: 404 };
    const diff = await gitOut(top, ['show', '--format=', ...DIFF_ARGS, '-m', '--first-parent', commit, '--', base.rel]);
    return finish('commit', diff, { status: 'commit', commit: await commitMeta(top, commit), rev: commit, newTotal: null });
  }
  const state = await fileState(top, base.rel);
  const hasHead = !(await gitOut(top, ['rev-parse', '--verify', '-q', 'HEAD'])).error;
  if (baseRef && hasHead && !state?.untracked) {
    // «Contra main»: the work tree against the merge-base (what the branch committed plus what is pending)
    if (!(await validBase(top, baseRef))) return { error: 'Esa base no es un ancestro de la rama actual del repositorio.', code: 400 };
    const [diff, ns] = await Promise.all([
      gitOut(top, ['diff', ...DIFF_ARGS, baseRef, '--', base.rel]),
      gitOut(top, ['diff', '--name-status', '--no-renames', baseRef, '--', base.rel])
    ]);
    const w = readWorking(abs, true);
    const total = w && !w.binary && w.whole ? w.text.split('\n').length - (w.text.endsWith('\n') ? 1 : 0) : null;
    return finish('base', diff, { status: STATUS[ns.out.trim()[0]] || state?.status || 'modificado', rev: '', baseRev: baseRef.slice(0, 8), newTotal: total });
  }
  if (state) {
    const w = readWorking(abs, true);
    const total = w && !w.binary && w.whole ? w.text.split('\n').length - (w.text.endsWith('\n') ? 1 : 0) : null;
    if (state.untracked || !hasHead) {
      if (!w) return asContent();
      if (w.binary) return { ...base, status: state.status, source: 'pending', kind: 'diff', binary: true, size: w.size, ...pack('', false) };
      const whole = w.whole ? w.text : '';
      const p = w.whole ? pack(addedDiff(whole), partial) : { text: partial ? addedDiff(w.text.split('\n').slice(0, PART_LINES).join('\n')) : '', lines: 0, bytes: w.size, big: true, truncated: !!partial };
      return { ...base, status: state.status, source: 'pending', kind: 'diff', rev: '', newTotal: total, ...p };
    }
    const diff = await gitOut(top, ['diff', ...DIFF_ARGS, 'HEAD', '--', base.rel]);
    return finish('pending', diff, { status: state.status, rev: '', newTotal: total });
  }
  if (hasHead && o?.startedAt) {
    const log = await gitOut(top, ['log', since(o.startedAt), '-n', '1', '--format=%H', '--', base.rel]);
    const h = log.out.trim();
    if (HASH.test(h)) {
      const diff = await gitOut(top, ['show', '--format=', ...DIFF_ARGS, '-m', '--first-parent', h, '--', base.rel]);
      return finish('commit', diff, { status: 'commit', commit: await commitMeta(top, h), rev: h, newTotal: null });
    }
  }
  return asContent();
}

// The file as it is now, or at a commit (for «Mostrar N líneas» between hunks).
async function fileContent(abs, commit) {
  const top = await topOf(path.dirname(abs));
  if (commit) {
    if (!top || !(await commitExists(top, commit))) return { error: 'Ese commit no existe en el repositorio.', code: 404 };
    const r = await gitOut(top, ['show', `${commit}:${path.relative(top, abs).split(path.sep).join('/')}`]);
    if (r.error) return { error: 'El archivo no estaba en ese commit.', code: 404 };
    if (r.out.includes('\0')) return { binary: true, text: '', lines: 0, bytes: 0, big: false };
    return { ...pack(r.out, false, r.over), binary: false };
  }
  const w = readWorking(abs, false);
  if (!w) return { error: 'El archivo ya no existe en el disco.', code: 404 };
  if (w.binary) return { binary: true, text: '', lines: 0, bytes: w.size, big: false };
  return { ...pack(w.whole ? w.text : '', false, !w.whole), binary: false };
}

/* Commits since the robot came in, in one repo: with its files as filter when it has any there (so another robot's
   commits do not get mixed in); a repo only known by its console folder cannot be filtered. Up to 30. */
async function commitsIn(o, top, rels) {
  if (!o.startedAt) return [];
  const args = ['log', since(o.startedAt), '-n', String(COMMITS_MAX), '--format=%H%x1f%an%x1f%aI%x1f%s'];
  if (rels?.length) args.push('--', ...rels);
  const { out } = await gitOut(top, args);
  return out
    .split('\n')
    .filter(Boolean)
    .map(l => {
      const [hash, author, date, subject] = l.split('\x1f');
      return { hash, short: hash.slice(0, 8), author, date, subject };
    })
    .filter(c => HASH.test(c.hash));
}

async function commitView(top, hash, partial) {
  if (!(await commitExists(top, hash))) return { error: 'Ese commit no existe en el repositorio.', code: 404 };
  const [meta, stat, diff] = await Promise.all([
    commitMeta(top, hash),
    gitOut(top, ['show', '--format=', '--numstat', '--no-renames', '-m', '--first-parent', hash]),
    gitOut(top, ['show', '--format=', ...DIFF_ARGS, '-m', '--first-parent', hash])
  ]);
  const files = stat.out
    .split('\n')
    .map(l => /^(-|\d+)\t(-|\d+)\t(.+)$/.exec(l))
    .filter(Boolean)
    .map(m => ({ rel: m[3], add: m[1] === '-' ? null : Number(m[1]), del: m[2] === '-' ? null : Number(m[2]) }));
  return { repo: top, ...meta, files, ...pack(diff.out, partial, diff.over), partial };
}

async function overview() {
  const memo = new Map();
  const ctx = await context();
  const list = await Promise.all(
    ctx.list.map(async o => {
      const ch = await robotChanges({ files: o.files, docs: o.docs, gitCwd: o.gitCwd, startedAt: o.startedAt }, memo);
      // everything robotChanges knows per repo (the three modes, base, summary), minus the legacy lists the zone does not use
      const repos = ch.repos.map(({ files, others, othersMore, ...r }) => ({ ...r, filtered: files.length > 0 }));
      return { key: o.key, name: o.name, live: o.live, startedAt: o.startedAt, leftAt: o.leftAt || null, repos, outside: ch.outside, outsideHidden: ch.outsideHidden };
    })
  );
  return { at: Date.now(), owners: list.filter(o => o.repos.length || o.outside.length) };
}

const bad = (res, code, msg) => send(res, code, { error: msg });
const ownerOf = (ctx, key) => ctx.list.find(o => o.key === key) || null;

async function visorApi(req, res, url, parts) {
  if (parts[0] !== 'api' || parts[1] !== 'cambios') return false;
  if (req.method !== 'GET') return bad(res, 405, 'Solo GET.');
  const q = url.searchParams;
  const action = parts[2] || '';
  if (action === '') return send(res, 200, await overview());
  const ctx = await context();
  const commit = q.get('commit') || '';
  if (commit && !HASH.test(commit)) return bad(res, 400, 'Hash de commit inválido.');
  const baseRef = q.get('base') || '';
  if (baseRef && !HASH.test(baseRef)) return bad(res, 400, 'Base inválida: debe ser un hash hexadecimal.');
  if (action === 'diff' || action === 'file') {
    const abs = await allowedFile(ctx, q.get('path'));
    if (!abs) return bad(res, 403, 'Ese archivo no es de los cambios de ningún robot.');
    const out = action === 'diff' ? await fileDiff(ownerOf(ctx, q.get('owner')), abs, { commit, baseRef, partial: q.get('partial') === '1' }) : await fileContent(abs, commit);
    return out.error ? bad(res, out.code || 400, out.error) : send(res, 200, out);
  }
  if (action === 'log') {
    const o = ownerOf(ctx, q.get('owner'));
    if (!o) return bad(res, 404, 'Ese robot ya no está en la lista de cambios.');
    const repos = [];
    for (const f of o.files) {
      const t = await topOf(path.dirname(real(f)));
      if (t && !repos.some(r => r.top === t)) repos.push({ top: t, rels: [] });
      if (t) repos.find(r => r.top === t).rels.push(path.relative(t, real(f)));
    }
    return send(res, 200, { repos: await Promise.all(repos.map(async r => ({ top: r.top, commits: await commitsIn(o, r.top, r.rels) }))) });
  }
  if (action === 'commit') {
    const top = allowedRepo(ctx, q.get('repo'));
    if (!top) return bad(res, 403, 'Ese repositorio no es de los cambios de ningún robot.');
    if (!HASH.test(commit)) return bad(res, 400, 'Hash de commit inválido.');
    const out = await commitView(top, commit, q.get('partial') === '1');
    return out.error ? bad(res, out.code || 400, out.error) : send(res, 200, out);
  }
  return bad(res, 404, 'Ruta desconocida.');
}

export { visorApi };
