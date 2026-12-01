// Base de las pruebas: levanta una oficina aislada (carpeta de datos y carpeta de trabajo temporales, su propia
// sesión de tmux y un puerto libre) con un «Claude falso» que no llama a nada ni gasta cuota. Los avisos de Claude
// (hooks) se simulan con POST /hook, igual que los manda hooks/office-hook.sh.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Tests run on their own tmux server: every tmux call here and every test daemon inherits TMUX_TMPDIR, so nothing
// a test does (not even kill-server) can reach the real offices on the default server. /tmp keeps the socket path
// under the macOS 104-byte limit.
const TMUX_DIR = fs.mkdtempSync('/tmp/ao-tmux-');
process.env.TMUX_TMPDIR = TMUX_DIR;
delete process.env.TMUX; // a test run started inside tmux must not talk to that server
// The tests must not depend on (or leak into) the account of the session that launches them: a daemon that
// inherited CLAUDE_CONFIG_DIR would treat it as a non-principal account and a few tests would fail.
delete process.env.CLAUDE_CONFIG_DIR;

// Every child a test spawns (test offices, building servers) is tracked here so none outlives the run: stop() and
// the tests' own finally blocks are the normal path; the exit and signal hooks below are the safety net for tests
// that fail before cleaning up, a runner that exits first (--test-force-exit) or a Ctrl-C / SIGTERM.
const children = new Set();
export function track(proc) {
  children.add(proc);
  proc.once('exit', () => children.delete(proc));
  return proc;
}
export const spawnTracked = (...args) => track(spawn(...args));

let cleaned = false;
function cleanup() {
  if (cleaned) return;
  cleaned = true;
  for (const p of children) {
    try {
      p.kill('SIGKILL'); // synchronous: nothing may wait in an exit handler
    } catch {
      /* already gone */
    }
  }
  // Only the tests' own tmux server, addressed by its explicit socket. Never the default server.
  const sock = path.join(TMUX_DIR, `tmux-${process.getuid()}`, 'default');
  if (fs.existsSync(sock)) {
    try {
      execFileSync('tmux', ['-S', sock, 'kill-server'], { stdio: 'ignore', env: { ...process.env, TMUX_TMPDIR: TMUX_DIR } });
    } catch {
      /* server already gone */
    }
  }
  fs.rmSync(TMUX_DIR, { recursive: true, force: true });
}
process.on('exit', cleanup);
for (const [sig, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]])
  process.on(sig, () => {
    cleanup();
    process.exit(code);
  });

export const sleep = ms => new Promise(r => setTimeout(r, ms));

const freePort = () =>
  new Promise((res, rej) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => res(p));
    });
    s.on('error', rej);
  });

export async function waitFor(fn, { timeout = 15000, every = 150, what = 'la condición' } = {}) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try {
      last = await fn();
      if (last) return last;
    } catch (e) {
      last = e;
    }
    await sleep(every);
  }
  throw new Error(`Se acabó el tiempo esperando ${what}${last instanceof Error ? `: ${last.message}` : ''}`);
}

// opts.robots: robots ya «en la oficina» al arrancar (con su ventana de tmux), como tras un reinicio.
export async function startOffice(opts = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'office-test-'));
  const data = path.join(base, 'datos'),
    ws = path.join(base, 'trabajo');
  fs.mkdirSync(data);
  fs.mkdirSync(path.join(ws, 'docs'), { recursive: true });
  // Accounts registry isolated per office (never the real ~/.agent-office); opts.accounts = ids to pre-register.
  const home = path.join(base, 'home');
  fs.mkdirSync(home);
  const accDir = id => path.join(base, 'cuentas', id);
  const writeAccounts = list =>
    fs.writeFileSync(path.join(home, 'cuentas.json'), JSON.stringify(list.map(id => ({ id, nombre: `Cuenta ${id}`, dir: accDir(id) }))));
  writeAccounts(opts.accounts || []);
  // opts.claudeJson = what Claude Code cached for the principal account (.claude.json); opts.accountJsons = { <id>: … } for the others.
  if (opts.claudeJson) {
    fs.mkdirSync(path.join(base, 'principal'), { recursive: true });
    fs.writeFileSync(path.join(base, 'principal', '.claude.json'), JSON.stringify(opts.claudeJson));
  }
  for (const [id, j] of Object.entries(opts.accountJsons || {})) {
    fs.mkdirSync(accDir(id), { recursive: true });
    fs.writeFileSync(path.join(accDir(id), '.claude.json'), JSON.stringify(j));
  }
  const port = await freePort();
  const session = `office-test-${port}`;
  const claudeLog = path.join(base, 'claude.log');
  // Claude falso: anota con qué argumentos lo abrieron y se queda vivo (cat) para que la ventana exista.
  const fake = path.join(base, 'claude-falso.sh');
  // opts.usage = { <account id | 'principal'>: { s: session %, w: week % } }: the window opened WITHOUT arguments (the _status
  // ones) answers /usage with that account's numbers, picked by its CLAUDE_CONFIG_DIR.
  // The numbers can change later with o.setUsage(id, { s, w }): a file per account that wins over opts.usage at every /usage.
  const usageDir = path.join(base, 'usage');
  fs.mkdirSync(usageDir);
  const usageScript = `if [ $# -eq 0 ]; then\ncase "$CLAUDE_CONFIG_DIR" in\n${Object.entries(opts.usage || {})
    .filter(([id]) => id !== 'principal')
    .map(([id, u]) => `*/cuentas/${id}) S=${u.s}; W=${u.w};;`)
    .join(
      '\n'
    )}\n*) S=${opts.usage?.principal?.s ?? 0}; W=${opts.usage?.principal?.w ?? 0};;\nesac\nN=principal; [ -n "$CLAUDE_CONFIG_DIR" ] && N=$(basename "$CLAUDE_CONFIG_DIR")\nwhile read l; do case "$l" in */usage*) [ -f '${usageDir}'/$N ] && read S W < '${usageDir}'/$N; printf 'Current session\\n%s%% used\\nResets 3am\\nCurrent week (all models)\\n%s%% used\\nResets Nov 30 at 6pm\\n' $S $W;; esac; done\nfi\n`;
  // Session of the fake: «claude auth status» answers without logging a call (the principal is always logged in; an
  // extra account is once <its folder>/.fake-login exists, which a test creates to simulate the login finishing).
  const authScript = `if [ "$1" = auth ] && [ "$2" = status ]; then\nif [ -z "$CLAUDE_CONFIG_DIR" ] || [ -f "$CLAUDE_CONFIG_DIR/.fake-login" ]; then echo '{"loggedIn":true,"authMethod":"claude.ai","orgName":"Org","subscriptionType":"max"}'; exit 0; fi\necho '{"loggedIn":false}'; exit 1\nfi\n`;
  // Una llamada por línea: los saltos de línea del prompt se anotan como espacios. Con candado (mkdir es atómico):
  // sin él, dos hijos que arrancan a la vez mezclaban sus líneas a mitad de un prompt largo y una prueba fallaba a veces.
  fs.writeFileSync(
    fake,
    `#!/bin/sh\n${authScript}line=$(printf '%s' "$*" | tr '\\n' ' ')\n[ -n "$CLAUDE_CONFIG_DIR" ] && line="CLAUDE_CONFIG_DIR=$CLAUDE_CONFIG_DIR $line"\nwhile ! mkdir '${claudeLog}.lock' 2>/dev/null; do sleep 0.01; done\nprintf '%s\\n' "$line" >> '${claudeLog}'\nrmdir '${claudeLog}.lock'\n${usageScript}exec cat\n`,
    { mode: 0o755 }
  );
  if (opts.robots?.length) {
    execFileSync('tmux', ['new-session', '-d', '-s', session, '-n', 'lobby']);
    for (const r of opts.robots) execFileSync('tmux', ['new-window', '-d', '-t', `${session}:`, '-n', r.name, 'cat']);
    fs.writeFileSync(
      path.join(data, 'office-state.json'),
      JSON.stringify({ colorSeq: 0, maxRobots: opts.maxRobots || 4, inbox: [], robots: opts.robots.map(fakeRobot) })
    );
  }
  for (const [f, c] of Object.entries(opts.files || {})) fs.writeFileSync(path.join(data, f), c); // datos previos de la oficina
  if (opts.maxRobots) process.env.OFFICE_MAX_ROBOTS_TEST = String(opts.maxRobots);
  const env = {
    ...process.env,
    OFFICE_DATA: data,
    AGENT_OFFICE_HOME: home,
    OFFICE_PRINCIPAL_DIR: path.join(base, 'principal'),
    OFFICE_PORT: String(port),
    OFFICE_SESSION: session,
    OFFICE_WORKSPACE: ws,
    OFFICE_CLAUDE_BIN: fake,
    OFFICE_TRASH: path.join(base, 'papelera'),
    OFFICE_CONSOLE_CHECK_MS: '700',
    OFFICE_ROUTINE_TICK_MS: '300',
    ...(opts.maxRobots ? { OFFICE_MAX_ROBOTS: String(opts.maxRobots) } : {}),
    ...opts.env
  };
  const proc = spawnTracked(process.execPath, [path.join(ROOT, 'daemon/daemon.mjs')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  proc.stdout.on('data', d => {
    out += d;
  });
  proc.stderr.on('data', d => {
    out += d;
  });
  const url = `http://127.0.0.1:${port}`;
  // /api/setup responde siempre (GET /api/config no existe: config solo acepta POST). Si no arranca, se cierra el
  // daemon y su sesión para que no queden procesos vivos que cuelguen la corrida.
  try {
    await waitFor(async () => (await fetch(`${url}/api/setup`)).ok, { what: 'que arranque la oficina' });
  } catch (e) {
    proc.kill();
    try {
      execFileSync('tmux', ['kill-session', '-t', session], { stdio: 'ignore' });
    } catch {
      /* no estaba */
    }
    fs.rmSync(base, { recursive: true, force: true });
    throw new Error(`${e.message}\n--- salida del daemon ---\n${out}`);
  }
  const o = {
    url,
    port,
    session,
    data,
    ws,
    base,
    home,
    accDir,
    setAccounts: writeAccounts,
    setUsage: (id, u) => fs.writeFileSync(path.join(usageDir, id), `${u.s} ${u.w}\n`),
    proc,
    log: () => out,
    claudeCalls: () => (fs.existsSync(claudeLog) ? fs.readFileSync(claudeLog, 'utf8').trim().split('\n').filter(Boolean) : []),
    async api(method, p, body) {
      const res = await fetch(url + p, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body)
      });
      const txt = await res.text();
      let json;
      try {
        json = JSON.parse(txt);
      } catch {
        json = txt;
      }
      return { status: res.status, ok: res.ok, body: json };
    },
    // El primer mensaje de /api/events: el estado completo de la oficina.
    async snapshot() {
      const ac = new AbortController();
      const res = await fetch(`${url}/api/events`, { signal: ac.signal });
      const reader = res.body.getReader();
      let buf = '';
      while (!buf.includes('\n\n')) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += new TextDecoder().decode(value);
      }
      ac.abort();
      return JSON.parse(buf.split('\n\n')[0].replace(/^data: /, ''));
    },
    async robot(name) {
      return (await o.snapshot()).robots.find(r => r.name === name);
    },
    // Aviso de Claude simulado (hook). Devuelve la respuesta de la oficina (p. ej. la decisión de una pregunta).
    async hook(robot, body, via = '') {
      const res = await fetch(`${url}/hook?robot=${robot}${via ? `&via=${via}` : ''}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
      return res.json().catch(() => null);
    },
    windows() {
      try {
        return execFileSync('tmux', ['list-windows', '-t', session, '-F', '#{window_name}']).toString().trim().split('\n');
      } catch {
        return [];
      }
    },
    async stop() {
      if (proc.exitCode === null && proc.signalCode === null) {
        const gone = new Promise(r => proc.once('exit', r));
        proc.kill();
        const hard = setTimeout(() => proc.kill('SIGKILL'), 3000); // a daemon stuck on SIGTERM must not outlive the run
        await gone;
        clearTimeout(hard);
      }
      try {
        execFileSync('tmux', ['kill-session', '-t', session], { stdio: 'ignore' });
      } catch {
        /* ya no estaba */
      }
      fs.rmSync(base, { recursive: true, force: true });
    }
  };
  return o;
}

function fakeRobot(r) {
  return {
    kind: 'libre',
    skill: null,
    label: r.label || 'prueba',
    prompt: 'prueba',
    color: r.color ?? 1,
    place: { type: 'desk', idx: r.idx ?? 0 },
    permissionMode: '',
    sessionId: r.sessionId || '11111111-2222-3333-4444-' + String(Math.random()).slice(2, 14).padEnd(12, '0'),
    transcript: null,
    startedAt: new Date().toISOString(),
    state: r.state || 'done',
    docs: [],
    timeline: [{ at: new Date().toISOString(), s: r.state || 'done' }],
    ...r
  };
}

// Un turno completo simulado: tú le escribes y el robot responde.
export async function turn(o, robot, said, reply) {
  await o.hook(robot, { hook_event_name: 'UserPromptSubmit', prompt: said });
  await o.hook(robot, { hook_event_name: 'Stop', last_assistant_message: reply });
}
