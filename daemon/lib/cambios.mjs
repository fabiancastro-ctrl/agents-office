import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RUNS, run, WORKSPACE } from './base.mjs';
import { accounts } from './cuentas.mjs';
import {
  baseName,
  BASE_CANDIDATES,
  isBaseBranch,
  parseNameStatus,
  parseNumstat,
  pickBase,
  pickMode,
  splitOutside,
  summaryText
} from './cambios-puro.mjs';

/* ---------- cambios de un robot ----------
   Qué archivos tocó cada robot y cómo están en git, sin preguntarle (no gasta tokens). La lista sale de sus Edit/Write
   (r.files) y la carpeta de su consola (r.gitCwd) suma lo que cambió por otros medios (sed, mv, un script). Git se
   consulta solo cuando abres el bloque en su panel, no en cada evento. */

const FILES_MAX = 300;
const EDIT_TOOLS = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'];

function trackFile(r, tool, file) {
  if (!EDIT_TOOLS.includes(tool) || !file) return false;
  const p = path.resolve(String(file));
  if (p.startsWith(RUNS + path.sep)) return false; // memoria de rutinas, adjuntos, estado de la oficina
  r.files ||= [];
  (r.fileAt ||= {})[p] = Date.now(); // lets «Entendido» on a clash expire when the file is edited again
  const i = r.files.indexOf(p);
  if (i === r.files.length - 1 && i >= 0) return !!r.clashAck; // same file again: only refresh views if a clash was silenced
  if (i >= 0) r.files.splice(i, 1);
  r.files.push(p);
  if (r.files.length > FILES_MAX) {
    for (const old of r.files.splice(0, r.files.length - FILES_MAX)) delete r.fileAt[old];
  }
  return true;
}

// Robots guardados antes de esta función: su lista sale del transcript (una sola vez, al arrancar).
function filesFromTranscript(file) {
  const out = [];
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return out;
  }
  for (const line of text.split('\n')) {
    if (!line.includes('"tool_use"') || !/"(Write|Edit|MultiEdit|NotebookEdit)"/.test(line)) continue;
    let o;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    for (const c of o.message?.content || []) {
      if (c?.type === 'tool_use' && EDIT_TOOLS.includes(c.name)) {
        const p = c.input?.file_path || c.input?.notebook_path;
        if (p) {
          const a = path.resolve(p);
          const i = out.indexOf(a);
          if (i >= 0) out.splice(i, 1);
          out.push(a);
        }
      }
    }
  }
  return out.filter(p => !p.startsWith(RUNS + path.sep)).slice(-FILES_MAX);
}

const GIT_TIMEOUT = 15000; // every git call: a stuck repo (network disk, lock) must not hang the panel
const git = async (cwd, args) =>
  (await run('git', ['--literal-pathspecs', '-C', cwd, ...args], { maxBuffer: 8 * 1024 * 1024, timeout: GIT_TIMEOUT })).stdout;
const tops = new Map(); // carpeta → raíz del repo ('' si no es git)
async function topOf(dir) {
  if (tops.has(dir)) return tops.get(dir);
  let top = '';
  let d = dir;
  while (d && !fs.existsSync(d)) {
    const up = path.dirname(d);
    if (up === d) break;
    d = up;
  } // un archivo borrado o una carpeta que ya no existe
  try {
    top = (await git(d, ['rev-parse', '--show-toplevel'])).trim();
  } catch {
    top = '';
  }
  tops.set(dir, top);
  return top;
}

// La ruta real (git da /private/var/… donde el robot escribió /var/…); si el archivo ya no existe, la de su carpeta.
function real(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    /* borrado */
  }
  try {
    return path.join(fs.realpathSync(path.dirname(p)), path.basename(p));
  } catch {
    return p;
  }
}

const STATUS = {
  M: 'modificado',
  A: 'nuevo',
  '?': 'nuevo',
  D: 'borrado',
  R: 'renombrado',
  C: 'copiado',
  U: 'en conflicto',
  T: 'modificado'
};
const shown = p => (WORKSPACE && p.startsWith(WORKSPACE + path.sep) ? path.relative(WORKSPACE, p) : p.replace(os.homedir(), '~'));

async function repoChanges(top) {
  const [branch, status, numstat] = await Promise.all([
    git(top, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => ''),
    git(top, ['status', '--porcelain=v1', '-z', '--untracked-files=all']).catch(() => ''),
    git(top, ['diff', '--numstat', '-z', 'HEAD']).catch(() => '')
  ]);
  const pending = new Map(); // ruta absoluta → { status, add, del }
  const parts = status.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i];
    if (e.length < 4) continue;
    const xy = e.slice(0, 2),
      rel = e.slice(3);
    if (xy[0] === 'R' || xy[0] === 'C') i++; // -z: la ruta de origen va en la entrada siguiente
    const k = xy === '??' ? '?' : xy.includes('U') ? 'U' : xy[1] !== ' ' ? xy[1] : xy[0];
    pending.set(path.join(top, rel), { status: STATUS[k] || 'modificado', add: null, del: null, untracked: xy === '??' });
  }
  // numstat -z: «add\tdel\truta\0» o, en un renombre, «add\tdel\t\0origen\0destino\0»
  const ns = numstat.split('\0');
  for (let i = 0; i < ns.length; i++) {
    const m = /^(-|\d+)\t(-|\d+)\t(.*)$/.exec(ns[i]);
    if (!m) continue;
    let rel = m[3];
    if (!rel) {
      rel = ns[i + 2];
      i += 2;
    }
    const p = path.join(top, rel || '');
    const x = pending.get(p) || { status: 'modificado' };
    x.add = m[1] === '-' ? null : Number(m[1]);
    x.del = m[2] === '-' ? null : Number(m[2]);
    pending.set(p, x);
  }
  for (const [p, x] of pending)
    if (x.status === 'nuevo' && x.add == null) {
      try {
        const st = fs.statSync(p);
        if (st.isFile() && st.size < 2e6) x.add = fs.readFileSync(p, 'utf8').split('\n').length - 1 || 1;
      } catch {
        /* binario o ya no está */
      }
    }
  const b = branch.trim();
  return { branch: b, pending, info: await baseInfo(top, b, pending) };
}

const MAIN_MAX = 200;
const refOk = (top, ref) =>
  git(top, ['rev-parse', '--verify', '-q', `${ref}^{commit}`]).then(
    () => true,
    () => false
  );

/* The branch against its base, from what is local (no fetch): base ref, merge-base, commits ahead, upstream and the files
   of the branch (the work tree against the merge-base: what is committed on the branch plus what is pending, plus the
   untracked ones). null when the repo has no commit yet. */
async function baseInfo(top, branch, pending) {
  const head = (await git(top, ['rev-parse', 'HEAD']).catch(() => '')).trim();
  if (!head) return null;
  const oh = (await git(top, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']).catch(() => '')).trim();
  const cands = [...new Set([oh, ...BASE_CANDIDATES].filter(Boolean))];
  const ok = await Promise.all(cands.map(c => refOk(top, c)));
  const exists = cands.filter((_, i) => ok[i]);
  const base = pickBase({ originHead: oh, exists });
  const fetchAt = await git(top, ['rev-parse', '--git-path', 'FETCH_HEAD']).then(
    p => {
      try {
        return fs.statSync(path.resolve(top, p.trim())).mtimeMs;
      } catch {
        return null; // never fetched here
      }
    },
    () => null
  );
  const info = { head, base, baseName: baseName(base), isBase: isBaseBranch(branch, base), mb: '', ahead: 0, hasUpstream: false, unpushed: 0, fetchAt, mainFiles: [], mainMore: 0 };
  if (!base) return info;
  info.mb = (await git(top, ['merge-base', 'HEAD', base]).catch(() => '')).trim();
  if (!info.mb) return info;
  const [ahead, up, ns, num] = await Promise.all([
    git(top, ['rev-list', '--count', `${info.mb}..HEAD`]).catch(() => '0'),
    git(top, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']).catch(() => ''),
    git(top, ['diff', '--name-status', '-M', '-z', info.mb]).catch(() => ''),
    git(top, ['diff', '--numstat', '-M', '-z', info.mb]).catch(() => '')
  ]);
  info.ahead = Number(ahead.trim()) || 0;
  if (up.trim()) {
    info.hasUpstream = true;
    info.unpushed = Number((await git(top, ['rev-list', '--count', '@{u}..HEAD']).catch(() => '0')).trim()) || 0;
  }
  const nums = parseNumstat(num);
  const rows = new Map();
  for (const e of parseNameStatus(ns)) {
    const p = path.join(top, e.path);
    const n = nums.get(e.path);
    rows.set(p, { status: STATUS[e.status] || 'modificado', add: n?.add ?? null, del: n?.del ?? null, pending: pending.has(p) });
  }
  for (const [p, x] of pending) if (x.untracked && !rows.has(p)) rows.set(p, { status: 'nuevo', add: x.add, del: x.del, pending: true });
  const all = [...rows.entries()].sort(([a], [b]) => (a < b ? -1 : 1));
  info.mainMore = Math.max(0, all.length - MAIN_MAX);
  info.mainFiles = all.slice(0, MAIN_MAX).map(([p, x]) => ({ path: p, ...x }));
  info.mainCount = all.length;
  return info;
}

// The files of one commit (name-status + numstat, no renames), cached per repo+hash in `memo`.
async function commitFiles(top, hash, memo) {
  const k = `${top}\0${hash}`;
  if (!memo.has(k)) {
    memo.set(
      k,
      (async () => {
        const [ns, num] = await Promise.all([
          git(top, ['show', '--format=', '--name-status', '--no-renames', '-z', '-m', '--first-parent', hash]).catch(() => ''),
          git(top, ['show', '--format=', '--numstat', '--no-renames', '-z', '-m', '--first-parent', hash]).catch(() => '')
        ]);
        const nums = parseNumstat(num);
        const list = parseNameStatus(ns).map(e => ({ path: path.join(top, e.path), shown: e.path, status: STATUS[e.status] || 'modificado', add: nums.get(e.path)?.add ?? null, del: nums.get(e.path)?.del ?? null, pending: false, hash }));
        return list;
      })()
    );
  }
  return memo.get(k);
}

const COMMITS_MAX = 10;
const FILES_PER_COMMIT = 100;
// The robot's commits since it came in (filtered by its files in this repo when it has any); none → the repo's last commit.
async function lastCommits(top, info, r, rels, memo) {
  const out = [];
  if (r.startedAt) {
    const args = ['log', `--since=@${Math.floor(Date.parse(r.startedAt) / 1000)}`, '-n', String(COMMITS_MAX), '--format=%H%x1f%aI%x1f%s'];
    if (rels.length) args.push('--', ...rels);
    const log = await git(top, args).catch(() => '');
    for (const l of log.split('\n').filter(Boolean)) {
      const [hash, date, subject] = l.split('\x1f');
      if (/^[0-9a-f]{7,40}$/.test(hash)) out.push({ hash, short: hash.slice(0, 8), date, subject, fallback: false });
    }
  }
  const since = out.length;
  if (!out.length && info?.head) {
    const log = await git(top, ['log', '-n', '1', '--format=%H%x1f%aI%x1f%s']).catch(() => '');
    const [hash, date, subject] = log.trim().split('\x1f');
    if (hash) out.push({ hash, short: hash.slice(0, 8), date, subject, fallback: true });
  }
  for (const c of out) {
    const all = await commitFiles(top, c.hash, memo);
    c.files = all.slice(0, FILES_PER_COMMIT);
    c.more = Math.max(0, all.length - FILES_PER_COMMIT);
  }
  return { commits: out, since };
}

// `memo` (optional): repo root → promise of its status, so the Cambios zone asks git once per repo for all robots.
async function robotChanges(r, memo = new Map()) {
  const files = r.files || [];
  const byTop = new Map(); // raíz → archivos del robot ahí
  const outside = [];
  for (const f0 of files) {
    const f = real(f0);
    const top = await topOf(path.dirname(f));
    if (!top) {
      outside.push(f);
      continue;
    }
    if (!byTop.has(top)) byTop.set(top, []);
    byTop.get(top).push(f);
  }
  const cwdTop = r.gitCwd ? await topOf(r.gitCwd) : '';
  if (cwdTop && !byTop.has(cwdTop)) byTop.set(cwdTop, []);
  const repos = [];
  for (const [top, mine] of byTop) {
    if (!memo.has(top)) memo.set(top, repoChanges(top));
    const { branch, pending, info } = await memo.get(top);
    const own = new Set(mine);
    const rels = mine.map(p => path.relative(top, p));
    const row = p => {
      const x = pending.get(p);
      return {
        path: p,
        shown: path.relative(top, p),
        status: x ? x.status : 'sin cambios pendientes',
        add: x?.add ?? null,
        del: x?.del ?? null,
        pending: !!x
      };
    };
    const others = [...pending.keys()].filter(p => !own.has(p)).sort();
    const files = mine.slice().reverse().map(row); // lo último que tocó, primero
    const pendOwn = files.filter(f => f.pending);
    const pendOthers = others.map(row);
    const { commits, since } = await lastCommits(top, info, r, rels, memo);
    const mainFiles = (info?.mainFiles || [])
      .map(f => ({ ...f, shown: path.relative(top, f.path), own: own.has(f.path) }))
      .sort((a, b) => Number(b.own) - Number(a.own));
    const lastFiles = new Set(commits.flatMap(c => c.files.map(f => f.path)));
    const isBase = !!info?.isBase;
    const mainCount = info?.mainCount || 0;
    repos.push({
      top,
      name: shown(top),
      branch,
      base: info?.base || '',
      baseName: info?.baseName || '',
      mb: info?.mb || '',
      isBase,
      ahead: info?.ahead || 0,
      hasUpstream: !!info?.hasUpstream,
      unpushed: info?.unpushed || 0,
      fetchAt: info?.fetchAt ?? null,
      defMode: pickMode({ isBase, mainCount }),
      summary: summaryText({
        branch,
        base: info?.base || '',
        isBase,
        ahead: info?.ahead || 0,
        pending: pending.size,
        hasUpstream: !!info?.hasUpstream,
        unpushed: info?.unpushed || 0,
        sinceCount: r.startedAt ? since : null
      }),
      modes: {
        main: { files: mainFiles, more: info?.mainMore || 0, count: mainCount },
        last: { commits, count: lastFiles.size, sinceCount: since },
        pend: { files: [...pendOwn, ...pendOthers.filter(f => !own.has(f.path))], count: pending.size }
      },
      files, // los suyos, tal cual (con «sin cambios pendientes» los limpios)
      others: others.slice(0, 40).map(row),
      othersMore: Math.max(0, others.length - 40),
      pending: pending.size
    });
  }
  const accDirs = (() => {
    try {
      return accounts().map(a => real(a.dir));
    } catch {
      return [];
    }
  })();
  const split = splitOutside(outside, {
    tmpDirs: [os.tmpdir(), real(os.tmpdir())],
    home: os.homedir(),
    claudeDirs: accDirs,
    workspace: WORKSPACE ? real(WORKSPACE) : '',
    docs: (r.docs || []).map(d => real(d.path || d))
  });
  return {
    repos,
    outside: split.other
      .slice()
      .reverse()
      .map(p => ({ path: p, shown: shown(p) })),
    outsideHidden: split.hidden,
    total: files.length
  };
}

// Abrir en el editor: un archivo con cambios sin commit se abre como diff contra HEAD; uno nuevo, limpio o fuera de git, tal cual.
const CODE_APP = '/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code';
async function editorBin() {
  if (process.env.OFFICE_EDITOR) return process.env.OFFICE_EDITOR;
  try {
    return (await run('/bin/sh', ['-lc', 'command -v code'])).stdout.trim() || (fs.existsSync(CODE_APP) ? CODE_APP : '');
  } catch {
    return fs.existsSync(CODE_APP) ? CODE_APP : '';
  }
}

async function allowedPath(r, p) {
  const abs = real(path.resolve(String(p || '')));
  if ((r.files || []).some(f => real(f) === abs)) return abs;
  // también lo que cambió en el repo de su consola o en un repo donde editó (lo que el bloque muestra como «otros cambios»)
  const top = await topOf(path.dirname(abs));
  if (!top) return null;
  const tops2 = new Set([r.gitCwd ? await topOf(r.gitCwd) : '']);
  for (const f of r.files || []) tops2.add(await topOf(path.dirname(real(f))));
  return tops2.has(top) ? abs : null;
}

async function openChange(r, p) {
  const abs = await allowedPath(r, p);
  if (!abs) return { status: 403, error: 'Ese archivo no es de los cambios de este robot.' };
  const ed = await editorBin();
  const top = await topOf(path.dirname(abs));
  let headCopy = '';
  if (top) {
    const rel = path.relative(top, abs);
    const changed = (await git(top, ['status', '--porcelain=v1', '--', rel]).catch(() => '')).trim();
    if (changed && !changed.startsWith('??') && !changed.startsWith('A')) {
      const head = await git(top, ['show', `HEAD:${rel}`]).catch(() => null);
      if (head != null) {
        const dir = path.join(os.tmpdir(), 'agent-office-diff', r.name);
        fs.mkdirSync(dir, { recursive: true });
        headCopy = path.join(dir, `HEAD · ${path.basename(abs)}`);
        fs.writeFileSync(headCopy, head);
      }
    }
  }
  const exists = fs.existsSync(abs);
  if (!exists && !headCopy) return { status: 404, error: 'El archivo ya no existe y no está en el último commit.' };
  if (ed) {
    const args = headCopy && exists ? ['--diff', headCopy, abs] : [exists ? abs : headCopy];
    await run(ed, args);
    return { status: 200, mode: headCopy && exists ? 'diff' : 'archivo' };
  }
  await run('open', [exists ? abs : headCopy]); // sin VS Code: el programa que el Mac tenga para ese tipo de archivo
  return { status: 200, mode: 'archivo' };
}

export { filesFromTranscript, git, openChange, real, robotChanges, topOf, trackFile };
