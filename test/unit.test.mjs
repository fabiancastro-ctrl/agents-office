// Pruebas unitarias: importan los módulos de daemon/lib/ sueltos, sin levantar una oficina ni tmux (son rápidas).
// Funciona porque ningún módulo toma el candado ni sale del proceso al cargarse: eso lo hace boot(), que solo llama
// daemon/daemon.mjs. Correr: node --test --test-force-exit test/unit.test.mjs (los módulos dejan timers vivos).
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'office-unit-'));
process.env.OFFICE_DATA = path.join(tmp, 'datos');
process.env.OFFICE_SESSION = `office-unit-${process.pid}`;
process.env.OFFICE_TRASH = path.join(tmp, 'papelera');
process.env.OFFICE_PORT = '1';
process.env.AGENT_OFFICE_HOME = path.join(tmp, 'home'); // accounts registry isolated from the real one
process.env.OFFICE_PRINCIPAL_DIR = path.join(tmp, 'principal');
let base, equipo, salas, uso;
before(async () => {
  base = await import('../daemon/lib/base.mjs');
  equipo = await import('../daemon/lib/equipo.mjs');
  salas = await import('../daemon/lib/salas.mjs');
  uso = await import('../daemon/lib/uso.mjs');
});

test('cargar los módulos no toma el candado ni crea la carpeta de datos (eso es de boot)', () => {
  assert.ok(!fs.existsSync(path.join(process.env.OFFICE_DATA, 'daemon.lock')));
  assert.equal(typeof base.boot, 'function');
});

test('nombres de los hijos: salen del título, sin tildes ni palabras vacías, y se validan', () => {
  assert.equal(equipo.kidName('Revisión de los puertos'), 'revision-puertos');
  assert.equal(equipo.kidName('Handlers'), 'handlers');
  assert.equal(equipo.kidName('', 'migrar el wallet a hexagonal'), 'migrar-wallet', 'sin título sale del encargo');
  assert.equal(equipo.kidName('Migrar el repositorio'), 'migrar', 'si dos palabras no caben en 17 letras, queda la primera');
  assert.equal(equipo.kidName('Un nombre larguísimo de verdad para cortar'), 'nombre-larguisimo');
  assert.equal(equipo.kidName('de la'), '', 'sin palabras útiles no hay nombre');
  assert.equal(equipo.validName(' Mi-Robot '), 'mi-robot');
  assert.equal(equipo.validName('con espacios'), '');
});

test('replaceList y trunc', () => {
  const l = [1, 2, 3];
  assert.equal(base.replaceList(l, [9]), l, 'misma lista (la tienen importada otros módulos)');
  assert.deepEqual(l, [9]);
  assert.equal(base.trunc('  a   b  c  '), 'a b c');
  assert.equal(base.trunc('abcdef', 4), 'abc…');
});

test('papelera: mueve archivos y carpetas a OFFICE_TRASH con su nombre y hora', () => {
  const f = path.join(tmp, 'resumen.md');
  fs.writeFileSync(f, 'hola');
  const d = path.join(tmp, 'sala');
  fs.mkdirSync(d);
  fs.writeFileSync(path.join(d, 'CONTEXT.md'), 'ctx');
  const a = salas.toTrash(f, 'resumen-x'),
    b = salas.toTrash(d, 'sala-x');
  assert.ok(!fs.existsSync(f) && !fs.existsSync(d));
  assert.match(path.basename(a), /^resumen-x-.*\.md$/);
  assert.equal(fs.readFileSync(a, 'utf8'), 'hola');
  assert.equal(fs.readFileSync(path.join(b, 'CONTEXT.md'), 'utf8'), 'ctx');
  assert.equal(salas.toTrash(path.join(tmp, 'no-existe'), 'x'), null);
});

test('reparto: el estado sale de si el robot está, entregó, espera cupo o se fue', () => {
  assert.equal(salas.rosterState({ name: 'nadie-aqui', qid: 'zz' }), 'se fue');
  assert.equal(salas.rosterState({ name: 'nadie-aqui', qid: 'zz', dropped: true }), 'no se lanzó');
  assert.equal(salas.rosterState({ name: 'jefe-ausente', owner: true }), 'se fue');
});

test('semana de la cuota: sin dato de /usage cuenta desde el lunes y dura 7 días', () => {
  const p = uso.quotaPeriods(Date.parse('2026-11-18T15:00:00'));
  assert.equal(p.weekKnown, false);
  assert.equal(new Date(p.weekFrom).getDay(), 1, 'lunes');
  assert.equal(p.weekTo - p.weekFrom, 7 * 86400e3);
});

test('relevo por contexto: la decisión (oferta a los 300 k, automático en espera, exclusiones)', async () => {
  const { decideRelevo, blockedBy, isWait } = await import('../daemon/lib/relevo.mjs');
  for (const cmd of [
    '~/nr-fabi/.claude/skills/nr-ci/nr-esperar-ci nr-qa#310',
    'gh pr checks 12 --watch',
    'gh run watch 123',
    'until gh pr view 3 | grep -q MERGED; do sleep 60; done',
    'sleep 600'
  ])
    assert.ok(isWait({ kind: 'shell', cmd }), cmd);
  for (const cmd of ['go test ./...', 'terraform apply -auto-approve', 'npm run build && sleep 5 && npm test', ''])
    assert.ok(!isWait({ kind: 'shell', cmd }), cmd);
  for (const kind of ['monitor', 'despertador', 'cron']) assert.ok(isWait({ kind }), kind);
  const base = { closedTurn: true, blocked: false, bg: 0, waitedMin: 0, nextAt: 0, offerK: 300, waitK: 150, waitMin: 45 };
  const d = o => decideRelevo({ ...base, ...o });
  assert.equal(d({ tokens: 299000 }), null, 'bajo el umbral');
  assert.equal(d({ tokens: 300000 }), 'oferta');
  assert.equal(d({ tokens: 400000, closedTurn: false }), null, 'en medio de un turno');
  assert.equal(d({ tokens: 400000, blocked: true }), null, 'con algo pendiente');
  assert.equal(d({ tokens: 200000, bg: 1, waitedMin: 44 }), null, 'espera corta');
  assert.equal(d({ tokens: 200000, bg: 1, waitedMin: 45 }), 'auto');
  assert.equal(d({ tokens: 149000, bg: 1, waitedMin: 90 }), null, 'poco contexto');
  assert.equal(d({ tokens: 200000, bg: 0, waitedMin: 90 }), null, 'sin nada en segundo plano no es espera');
  assert.equal(d({ tokens: 350000, bg: 1, waitedMin: 60 }), 'auto', 'el automático gana a la oferta');
  assert.equal(d({ tokens: 200000, bg: 1, bgWork: 1, waitedMin: 90 }), null, 'con trabajo de fondo vivo no se releva solo');
  assert.equal(d({ tokens: 350000, bg: 2, bgWork: 1, waitedMin: 90 }), 'oferta', 'con trabajo de fondo solo se ofrece');
  assert.equal(d({ tokens: 350000, nextAt: 400000 }), null, '«Seguir así» sube el umbral');
  assert.equal(d({ tokens: 400000, nextAt: 400000 }), 'oferta');
  assert.equal(d({ tokens: 80000, offerK: 50 }), 'oferta', 'umbral configurable');
  assert.equal(blockedBy({}), null);
  for (const k of ['hold', 'ask', 'needsPermission', 'spawnReq', 'summaryPending', 'relevoPending', 'routine', 'consoleLost'])
    assert.ok(blockedBy({ [k]: 'x' }), k);
  assert.ok(blockedBy({ pendingSubs: 1 }));
});

test('uniforme del robot según el encargo (web/robot-art.js)', async () => {
  const vm = await import('node:vm');
  const ctx = vm.createContext({});
  vm.runInContext(fs.readFileSync(new URL('../web/robot-art.js', import.meta.url), 'utf8') + '\nthis.outfitOf = outfitOf;', ctx);
  const o = ctx.outfitOf;
  assert.equal(o({ skill: 'review-deep' }, null), 'inspector');
  assert.equal(o({ title: 'Investiga el timeout del gateway' }, null), 'explorer');
  assert.equal(o({ request: { text: 'Implementa el handler de pagos' } }, null), 'apron');
  assert.equal(o({ title: 'Fix login' }, null), 'apron');
  assert.equal(o({ origin: 'Lanzado por la rutina «vigía» para x#1', skill: 'review-deep' }, null), 'overall');
  assert.equal(o({ origin: 'Lanzado por ti', title: 'Hola' }, null), '');
  assert.equal(o({ skill: 'x' }, { type: 'room', sala: false }), 'hardhat');
});

test('el robot de relevo se reconoce por su origen (web/robot-art.js)', async () => {
  const vm = await import('node:vm');
  const ctx = vm.createContext({});
  vm.runInContext(fs.readFileSync(new URL('../web/robot-art.js', import.meta.url), 'utf8') + '\nthis.isRelevo = isRelevo;', ctx);
  assert.equal(ctx.isRelevo({ origin: 'Relevo por contexto de api (320k): sigue con su resumen' }), true);
  assert.equal(ctx.isRelevo({ origin: 'Relevo por contexto de api (320k) · esperó cupo en la puerta' }), true);
  assert.equal(ctx.isRelevo({ origin: 'Lanzado por ti' }), false);
  assert.equal(ctx.isRelevo(null), false);
});

test('accounts: automatic choice picks the most free weekly quota from simulated readings', async () => {
  const cu = await import('../daemon/lib/cuentas.mjs');
  const t = Date.parse('2026-11-25T12:00:00Z'),
    end = Date.parse('2026-11-30T23:00:00Z');
  const read = (pct, at = t - 60e3) => ({ weekPct: pct, weekPctAt: at, weekEnd: end });
  // Only the principal exists: it is always the answer
  assert.equal(cu.autoAccount({ principal: read(95) }, t), '');
  fs.mkdirSync(process.env.AGENT_OFFICE_HOME, { recursive: true });
  cu.saveAccounts([
    { id: 'b', nombre: 'B', dir: path.join(tmp, 'cb') },
    { id: 'c', nombre: 'C', dir: path.join(tmp, 'cc') }
  ]);
  assert.equal(cu.autoAccount({}, t), '', 'no readings: the principal');
  assert.equal(cu.autoAccount({ principal: read(70), b: read(30), c: read(50) }, t), 'b');
  assert.equal(cu.autoAccount({ principal: read(20), b: read(30) }, t), '', 'the principal has more free quota');
  assert.equal(cu.autoAccount({ principal: read(40), b: read(40) }, t), '', 'a tie goes to the principal');
  assert.equal(cu.autoAccount({ principal: read(90), b: read(60) }, t), 'b', 'an account never read does not compete');
  // A reading from before the last renewal counts as 0: the week started over
  const old = { weekPct: 99, weekPctAt: end - 9 * 86400e3, weekEnd: end };
  assert.equal(cu.autoAccount({ principal: read(50), b: old }, t), 'b');
  assert.equal(cu.weekUsed(old, t), 0);
  // 95 % ceiling: an account above it only wins when nothing else is left
  assert.equal(cu.autoAccount({ principal: read(96), b: read(97) }, t), '', 'all above 95: the least used anyway');
  assert.equal(cu.autoAccount({ principal: read(96), b: read(80) }, t), 'b');
  assert.equal(cu.autoAccount({ principal: read(10), b: read(40) }, t, { skip: ['principal'] }), 'b', 'skips an exhausted account');
  // strict (moving a robot): nothing usable is null; an account never read counts as available
  assert.equal(cu.pickAccount({ principal: read(10), b: read(96), c: read(99) }, t, { skip: ['principal'], strict: true }), null);
  assert.equal(cu.pickAccount({ principal: read(10) }, t, { skip: ['principal'], strict: true })?.id, 'b');
  cu.saveAccounts([]);
});

test('limits: the «hit your limit» text gives its kind and reset instant (with its time zone)', async () => {
  const { parseLimit } = await import('../daemon/lib/limite-texto.mjs');
  const from = Date.parse('2026-11-24T15:00:00Z'); // 10:00 in Bogota (UTC-5)
  const five = parseLimit("You've hit your 5-hour limit · resets 6:20pm (America/Bogota)", from);
  assert.equal(five.kind, '5h');
  assert.equal(five.resetsText, '6:20pm (America/Bogota)');
  assert.equal(new Date(five.until).toISOString(), '2026-11-24T23:20:00.000Z');
  // The clock already passed today: tomorrow
  const next = parseLimit("You've hit your 5-hour limit · resets 9am (America/Bogota)", from);
  assert.equal(new Date(next.until).toISOString(), '2026-11-25T14:00:00.000Z');
  const week = parseLimit("You've hit your weekly limit · resets Nov 30 at 6pm (America/Bogota)", from);
  assert.equal(week.kind, 'week');
  assert.equal(new Date(week.until).toISOString(), '2026-11-30T23:00:00.000Z');
  const odd = parseLimit("You've hit your weekly limit · resets soon", from);
  assert.deepEqual([odd.kind, odd.until], ['week', null]);
});

// ---- Cuaderno (daemon/lib/memoria.mjs) ----
const memDir = () => fs.mkdtempSync(path.join(tmp, 'memoria-'));
const NOTE = `---
titulo: nr-infra se fusiona con --admin
tema: merge, nr-infra
alcance: oficina            # oficina | sala:<id> | repo:<nombre>
autor: Fabian
creada: 2026-11-23
revisar: 2027-02-23
---
En nr-infra los PR se fusionan con gh pr merge --admin.
**Por qué:** el ruleset exige un architect.
**Cuándo aplica:** solo nr-infra.
`;

test('notebook: a note parses (frontmatter, inline comments, body) and serializes back', async () => {
  const m = await import('../daemon/lib/memoria.mjs');
  const { meta, body } = m.parseNote(NOTE);
  assert.equal(meta.titulo, 'nr-infra se fusiona con --admin');
  assert.equal(meta.alcance, 'oficina', 'the trailing comment is dropped');
  assert.equal(meta.revisar, '2027-02-23');
  assert.match(body, /\*\*Por qué:\*\*/);
  assert.deepEqual(m.parseNote(m.serializeNote(meta, body)), { meta, body });
  assert.deepEqual(m.parseNote('sin encabezado').meta, {});
});

test('notebook: revisar defaults to creada + 3 months (day clamped) and the note is validated', async () => {
  const m = await import('../daemon/lib/memoria.mjs');
  assert.equal(m.addMonths('2026-11-23'), '2027-02-23');
  assert.equal(m.addMonths('2026-11-30'), '2027-02-28');
  assert.equal(m.addMonths('2026-10-31'), '2027-01-31');
  const n = m.normalizeNote('---\ntitulo: Algo\n---\nUn hecho.', { autor: 'robot x', today: '2026-11-24' });
  assert.deepEqual([n.meta.alcance, n.meta.autor, n.meta.creada, n.meta.revisar], ['oficina', 'robot x', '2026-11-24', '2027-02-24']);
  assert.throws(() => m.normalizeNote('---\ntema: x\n---\nhecho'), /titulo/);
  assert.throws(() => m.normalizeNote('---\ntitulo: a\n---\n'), /no tiene texto/);
  assert.throws(() => m.normalizeNote('---\ntitulo: a\nalcance: mundo\n---\nhecho'), /alcance/);
  assert.throws(() => m.normalizeNote(`---\ntitulo: a\n---\n${'x'.repeat(2001)}`), /muy larga/);
});

test('notebook: credentials, emails and private URLs are rejected; public ones pass', async () => {
  const { forbidden } = await import('../daemon/lib/memoria.mjs');
  const bad = [
    ['-----BEGIN RSA PRIVATE KEY-----', /llave privada/],
    ['usa sk-ant-api03-abcdefghijklmnop1234', /API key/],
    ['el token ghp_abcdefghijklmnopqrstuvwxyz0123456789', /GitHub/],
    ['AKIAABCDEFGHIJKLMNOP', /AWS/],
    ['Authorization: Bearer abcdefghijklmnopqrstuvwxyz123', /Bearer/],
    ['eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijk', /JWT/],
    ['password: hunter2hunter2', /contraseña/],
    ['contraseña = Abc12345', /contraseña/],
    ['escribe a juan.perez@cliente.com', /correo/],
    ['mira https://gitea.dex.moimolcp.com/Fabi/agent-office', /URL no pública/],
    ['abre http://localhost:4778/api', /URL no pública/],
    ['en nexus.dropi.co está la tarea', /dirección privada/]
  ];
  for (const [text, why] of bad) assert.match(forbidden(text).join(' | '), why, text);
  const ok = [
    'Ver https://github.com/NR-2-0/nr-kit/pull/12 y https://docs.github.com/es',
    'El token expira rápido y la clave de partición es order_id',
    'Se fusiona con @NR-2-0/frontend-maintainers',
    'commit 0123456789abcdef0123456789abcdef01234567'
  ];
  for (const text of ok) assert.deepEqual(forbidden(text), [], text);
});

test('notebook: word search ignores case and accents, weighs title/tema, needs half of the words', async () => {
  const m = await import('../daemon/lib/memoria.mjs');
  const notes = [
    { id: 'a', titulo: 'Fusión de nr-infra', tema: 'merge', cuerpo: 'Usar --admin porque Fabian es architect' },
    { id: 'b', titulo: 'Colima para pruebas', tema: 'docker', cuerpo: 'Sin DOCKER_HOST no corre nada' },
    { id: 'c', titulo: 'Otra', tema: 'otra', cuerpo: 'merge de ramas' }
  ];
  assert.deepEqual(
    m.search(notes, 'FUSION').map(n => n.id),
    ['a']
  );
  assert.deepEqual(
    m.search(notes, 'merge').map(n => n.id),
    ['a', 'c'],
    'tema outranks body'
  );
  assert.deepEqual(
    m.search(notes, 'docker host').map(n => n.id),
    ['b']
  );
  assert.deepEqual(
    m.search(notes, 'nr-infra zzzz qqqq xxxx').map(n => n.id),
    [],
    'fewer than half of the words'
  );
  assert.deepEqual(m.search(notes, 'de la'), [], 'only stop words');
  assert.deepEqual(m.search(notes, ''), []);
});

test('notebook: search finds synonyms and 5-character roots, and keeps at most 5 results', async () => {
  const m = await import('../daemon/lib/memoria.mjs');
  const notes = [
    { id: 'a', titulo: 'No fusionar un PR ajeno', tema: 'ramas', cuerpo: 'Solo el dueño del PR lo fusiona.' },
    { id: 'b', titulo: 'Subir cambios', tema: 'git', cuerpo: 'Antes de un push revisa la rama.' },
    { id: 'c', titulo: 'Colima', tema: 'docker', cuerpo: 'Sin DOCKER_HOST no corre.' }
  ];
  const ids = (q, groups) => m.search(notes, q, undefined, groups).map(n => n.id);
  // roots: «fusionado» (9) and «fusionar» (8) share «fusio»
  assert.deepEqual(ids('fusionado'), ['a']);
  assert.deepEqual(ids('fusion'), ['a'], 'a 6-letter word and a longer one share the same 5-letter root');
  // short words are not cut: «rama» does not find «ramas» by root (it needs its own text)
  assert.deepEqual(ids('colim'), ['c'], 'a short word still matches as a fragment of a longer one');
  // synonyms: «merge» alone finds nothing, with its group it finds «fusionar»
  assert.deepEqual(ids('merge'), []);
  const groups = m.parseSynonyms('# comment\nmerge, fusionar, mergear\npush, subir, empujar\npr, pull request, solicitud\nsolo, uno');
  assert.deepEqual(groups[0], ['merge', 'fusionar', 'mergear']);
  assert.equal(groups.length, 4);
  assert.deepEqual(ids('merge', groups), ['a']);
  assert.deepEqual(ids('empujar', groups), ['b'], 'push is in the body of b, subir in its title');
  assert.deepEqual(ids('pull request', groups), ['a'], 'a two-word term is found by the pair of words (and «pr» is in the body)');
  assert.deepEqual(ids('PR', groups), ['a'], 'a 2-letter word counts when it has synonyms, and only as a whole word');
  assert.deepEqual(ids('zz', groups), []);
  // never more than 5 results by default
  const many = Array.from({ length: 9 }, (_, i) => ({ id: `n${i}`, titulo: `Nota ${i}`, tema: 'comun', cuerpo: 'comun' }));
  assert.equal(m.search(many, 'comun').length, 5);
  assert.equal(m.search(many, 'comun', 3).length, 3);
});

test('notebook: the synonym file falls back to the seed and saves what the panel sends', async () => {
  const m = await import('../daemon/lib/memoria.mjs');
  const dir = memDir();
  const seed = m.readSynonyms(dir);
  assert.ok(
    seed.some(g => g.includes('merge') && g.includes('fusionar')),
    'the seed groups merge with fusionar'
  );
  m.saveSynonyms('# mine\nbug, defecto, error', dir);
  assert.deepEqual(m.readSynonyms(dir), [['bug', 'defecto', 'error']]);
  assert.match(m.synonymsText(dir), /^# mine/);
  assert.throws(() => m.saveSynonyms('x'.repeat(20001), dir), /muy largo/);
});

test('notebook: similar notes are found by title and tema word overlap', async () => {
  const m = await import('../daemon/lib/memoria.mjs');
  const notes = [
    { id: 'a', titulo: 'nr-infra se fusiona con --admin', tema: 'merge, nr-infra' },
    { id: 'b', titulo: 'Colima para pruebas de integración', tema: 'docker' }
  ];
  assert.deepEqual(m.similar(notes, { titulo: 'Fusionar nr-infra con admin', tema: 'merge' }), [{ id: 'a', titulo: notes[0].titulo }]);
  assert.deepEqual(m.similar(notes, { titulo: 'Algo distinto del todo', tema: 'otro' }), []);
});

test('notebook: propose, approve (INDICE.md), edit, renew and reads, all on files', async () => {
  const m = await import('../daemon/lib/memoria.mjs');
  const dir = memDir();
  const today = '2026-11-24';
  const p = m.propose(
    { titulo: 'Colima para pruebas', tema: 'docker, tests', hecho: 'Exporta DOCKER_HOST.', porque: 'sin él no corre', autor: 'robot uno' },
    { dir, today }
  );
  assert.equal(p.id, 'colima-para-pruebas');
  assert.equal(m.listProposals(dir, today).length, 1);
  assert.equal(m.listNotes(dir, today).length, 0);
  assert.throws(
    () => m.propose({ titulo: 'Clave', hecho: 'api_key=abcd1234efgh' }, { dir, today }),
    e => e.motivos?.length > 0
  );
  // a second one with the same title: unique id and «se parece a»
  const q = m.propose({ titulo: 'Colima para pruebas', tema: 'docker', hecho: 'Otra vez.' }, { dir, today });
  assert.equal(q.id, 'colima-para-pruebas-2');
  assert.equal(q.parecidas[0].id, 'colima-para-pruebas');
  const nid = m.approve(p.id, undefined, { dir, today });
  assert.equal(m.listNotes(dir, today)[0].revisar, '2027-02-24');
  assert.equal(m.listProposals(dir, today).length, 1);
  assert.match(
    fs.readFileSync(path.join(dir, 'INDICE.md'), 'utf8'),
    /- Colima para pruebas — docker, tests — notas\/colima-para-pruebas\.md/
  );
  // edit and renew
  m.editNote(nid, '---\ntitulo: Colima\ntema: docker\ncreada: 2026-01-01\nrevisar: 2026-04-01\n---\nTexto nuevo.', { dir, today });
  assert.equal(m.listNotes(dir, today)[0].vencida, true, 'past revisar = expired');
  m.renewNote(nid, { dir, today });
  assert.deepEqual([m.listNotes(dir, today)[0].vencida, m.listNotes(dir, today)[0].revisar], [false, '2027-02-24']);
  assert.throws(() => m.approve('no-existe', undefined, { dir }), /ya no está/);
  // reads: per note, and distinct notes per robot (a new robot with the same name starts over)
  assert.equal(m.recordReads([nid], 'rex', 't1', dir), 1);
  assert.equal(m.recordReads([nid], 'rex', 't1', dir), 1);
  assert.equal(m.readReads(dir).notas[nid], 2);
  assert.equal(m.robotReads('rex', 't1', dir), 1);
  assert.equal(m.robotReads('rex', 't2', dir), 0);
});

test('notebook: INDICE.md has one line per approved note', async () => {
  const m = await import('../daemon/lib/memoria.mjs');
  const txt = m.indexText([
    { id: 'a', titulo: 'Uno', tema: 'x' },
    { id: 'b', titulo: 'Dos', tema: '' }
  ]);
  assert.match(txt, /- Uno — x — notas\/a\.md — enlaza: -\n- Dos — sin tema — notas\/b\.md — enlaza: -\n$/);
});

test('shared quota: the newest reading wins, histories merge by max, a missing or corrupt file is empty', async () => {
  const cu = await import('../daemon/lib/cuentas.mjs');
  const file = path.join(process.env.AGENT_OFFICE_HOME, 'cuota.json');
  fs.mkdirSync(process.env.AGENT_OFFICE_HOME, { recursive: true });
  fs.rmSync(file, { force: true });
  assert.deepEqual(cu.quotaReadings(), {}, 'missing file');
  assert.deepEqual(cu.quotaReadings({ b: { weekPct: 3, weekPctAt: 1 } }), { b: { weekPct: 3, weekPctAt: 1 } }, 'local only');
  fs.writeFileSync(file, '{not json');
  assert.deepEqual(cu.quotaReadings(), {}, 'corrupt file');
  cu.saveQuotaReading('b', { weekPct: 10, weekPctAt: 100, weekEnd: 5, history: { '2026-11-23': 10, '2026-11-30': 5 } });
  assert.equal(cu.quotaReadings().b.weekPct, 10, 'a corrupt file is replaced by a clean one');
  // An older reading never overwrites a newer one, but its history still merges
  cu.saveQuotaReading('b', { weekPct: 99, weekPctAt: 50, weekEnd: 5, history: { '2026-11-23': 40 } });
  const b = JSON.parse(fs.readFileSync(file, 'utf8')).b;
  assert.equal(b.weekPct, 10);
  assert.deepEqual(b.history, { '2026-11-23': 40, '2026-11-30': 5 });
  // A newer local reading wins over the global one; a newer global wins over a stale local one
  assert.equal(cu.quotaReadings({ b: { weekPct: 20, weekPctAt: 200, history: { '2026-11-30': 8 } } }).b.weekPct, 20);
  assert.equal(cu.quotaReadings({ b: { weekPct: 20, weekPctAt: 200, history: { '2026-11-30': 8 } } }).b.history['2026-11-30'], 8);
  assert.equal(cu.quotaReadings({ b: { weekPct: 20, weekPctAt: 10 } }).b.weekPct, 10);
  // Without weekPctAt the newer sessionEnd decides
  cu.saveQuotaReading('c', { sessionEnd: 10, weekPct: 1 });
  cu.saveQuotaReading('c', { sessionEnd: 5, weekPct: 2 });
  assert.equal(cu.quotaReadings().c.weekPct, 1);
  // History keeps the last 16 weeks
  const many = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`2026-01-${String(i + 1).padStart(2, '0')}`, i]));
  cu.saveQuotaReading('d', { weekPct: 1, weekPctAt: 1, history: many });
  assert.equal(Object.keys(cu.quotaReadings().d.history).length, 16);
  assert.ok(cu.quotaFileStamp() > 0);
});

test('notebook: a note unread for 60+ days is a candidate (from the last read, or from creation if never read)', async () => {
  const m = await import('../daemon/lib/memoria.mjs');
  const note = { creada: '2026-01-01' };
  assert.equal(m.daysUnread(note, '2026-11-14', '2026-11-24'), 10);
  assert.equal(m.daysUnread(note, '', '2026-01-31'), 30, 'never read: counts from creation');
  assert.equal(m.daysUnread({ creada: '' }, '', '2026-11-24'), null, 'unknown');
  assert.equal(m.isUnread(note, '2026-09-25', '2026-11-24'), true, 'exactly 60 days');
  assert.equal(m.isUnread(note, '2026-09-26', '2026-11-24'), false, '59 days');
  assert.equal(m.isUnread(note, '', '2026-02-15'), false, 'created 45 days ago and never read is not yet a candidate');
  assert.equal(m.isUnread({ creada: '' }, '', '2026-11-24'), false);
});

test('notebook: recordReads keeps the last read day', async () => {
  const m = await import('../daemon/lib/memoria.mjs');
  const dir = memDir();
  m.recordReads(['a'], '', undefined, dir, '2026-11-01');
  m.recordReads(['a', 'b'], '', undefined, dir, '2026-11-20');
  const r = m.readReads(dir);
  assert.deepEqual(r.notas, { a: 2, b: 1 });
  assert.deepEqual(r.ultima, { a: '2026-11-20', b: '2026-11-20' });
});

test('notebook: health report finds unparseable notes, missing fields, a stale INDICE and old proposals', async () => {
  const m = await import('../daemon/lib/memoria.mjs');
  const dir = memDir();
  const nd = path.join(dir, 'notas'),
    pd = path.join(dir, 'propuestas');
  fs.mkdirSync(nd, { recursive: true });
  fs.mkdirSync(pd, { recursive: true });
  fs.writeFileSync(path.join(nd, 'ok.md'), '---\ntitulo: Bien\ncreada: 2026-11-01\nrevisar: 2027-02-01\n---\nTexto.');
  fs.writeFileSync(path.join(nd, 'roto.md'), 'sin encabezado alguno');
  fs.writeFileSync(path.join(nd, 'falta.md'), '---\ntitulo: Falta\n---\nTexto.');
  fs.writeFileSync(path.join(pd, 'vieja.md'), '---\ntitulo: Vieja\ncreada: 2026-10-01\nrevisar: 2027-01-01\n---\nTexto.');
  fs.writeFileSync(path.join(pd, 'nueva.md'), '---\ntitulo: Nueva\ncreada: 2026-11-20\nrevisar: 2027-02-20\n---\nTexto.');
  const h = m.healthReport(dir, '2026-11-24');
  assert.equal(h.notes, 3);
  assert.equal(h.proposals, 2);
  assert.deepEqual(h.unparseable, ['notas/roto']);
  assert.deepEqual(h.incomplete, [{ id: 'notas/falta', missing: ['creada', 'revisar'] }]);
  assert.deepEqual(h.oldProposals, [{ id: 'vieja', days: 54 }]);
  assert.equal(h.indexStale, true, 'no INDICE.md yet');
  m.writeIndex(dir);
  assert.equal(m.healthReport(dir, '2026-11-24').indexStale, false);
});

test('notebook: backup export and import add only what is missing', async () => {
  const m = await import('../daemon/lib/memoria.mjs');
  const a = memDir(),
    b = memDir();
  fs.mkdirSync(path.join(a, 'notas'), { recursive: true });
  fs.mkdirSync(path.join(b, 'notas'), { recursive: true });
  fs.writeFileSync(path.join(a, 'notas', 'uno.md'), '---\ntitulo: Uno\n---\nA.');
  fs.writeFileSync(path.join(a, 'notas', 'dos.md'), '---\ntitulo: Dos\n---\nA.');
  fs.writeFileSync(path.join(b, 'notas', 'uno.md'), '---\ntitulo: Uno\n---\nB local.');
  const data = m.exportAll(a);
  assert.deepEqual(Object.keys(data.notas).sort(), ['dos', 'uno']);
  assert.equal(m.importAll(data, b), 1);
  assert.match(fs.readFileSync(path.join(b, 'notas', 'uno.md'), 'utf8'), /B local/, 'existing note kept');
  assert.ok(fs.existsSync(path.join(b, 'notas', 'dos.md')));
  assert.equal(m.importAll({ notas: { '../x': 'mal' } }, b), 0, 'unsafe ids are ignored');
});

test('console liveness: a dead pane or a foreground shell means claude is gone; claude, node, env and unknowns are alive', async () => {
  const { paneVerdict, parsePanes } = await import('../daemon/lib/panel-viva.mjs');
  assert.equal(paneVerdict({ dead: '1', command: '2.1.331' }), 'dead');
  assert.equal(paneVerdict({ dead: '0', command: 'zsh' }), 'shell');
  assert.equal(paneVerdict({ dead: '0', command: '-zsh' }), 'shell', 'login shell');
  for (const c of ['bash', 'sh', 'login', 'fish']) assert.equal(paneVerdict({ dead: '0', command: c }), 'shell', c);
  for (const c of ['2.1.331', 'claude', 'node', 'env', 'cat', '', 'sleep'])
    assert.equal(paneVerdict({ dead: '0', command: c }), 'alive', c);
  assert.equal(paneVerdict(undefined), 'alive', 'no data never marks lost');
  assert.equal(paneVerdict({ dead: '0', command: 'bash' }, { scriptBin: true }), 'alive', 'a claude that is a shell script');
  assert.equal(paneVerdict({ dead: '1', command: 'bash' }, { scriptBin: true }), 'dead', 'a dead pane is dead either way');
  const m = parsePanes('uno\t0\t2.1.331\ndos\t1\tzsh\nuno\t0\tbash\n');
  assert.deepEqual(m.get('uno'), { dead: '0', command: '2.1.331' }, 'the first pane of a window wins');
  assert.deepEqual(m.get('dos'), { dead: '1', command: 'zsh' });
  assert.equal(m.size, 2);
});

test('notebook: avisar parses, validates and matches a Bash command or a Skill name at a word edge', async () => {
  const m = await import('../daemon/lib/memoria.mjs');
  const dir = memDir();
  const today = '2026-11-26';
  const note = (id, titulo, avisar) => {
    fs.mkdirSync(path.join(dir, 'notas'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'notas', `${id}.md`),
      `---\ntitulo: ${titulo}\ncreada: ${today}\nrevisar: 2027-02-26${avisar ? `\navisar: ${avisar}` : ''}\n---\nCuerpo ${id}.`
    );
  };
  note('ramas', 'No tocar la rama de un PR ajeno', 'git push --force, git rebase , gh pr update-branch');
  note('nube', 'Cuidado con AWS', 'aws , terraform apply');
  note('sin-aviso', 'Sin aviso');
  const notes = m.listNotes(dir, today);
  assert.deepEqual(notes.find(n => n.id === 'ramas').avisar, ['git push --force', 'git rebase', 'gh pr update-branch']);
  assert.deepEqual(notes.find(n => n.id === 'sin-aviso').avisar, []);
  const ids = t => m.notesFor(notes, t).map(n => n.id);
  assert.deepEqual(ids('cd x && git push --force origin feat'), ['ramas']);
  assert.deepEqual(ids('GIT REBASE main'), ['ramas'], 'no case');
  assert.deepEqual(ids('aws s3 ls && terraform apply'), ['nube']);
  assert.deepEqual(ids('echo laws of motion'), [], 'the text must start at a word edge');
  assert.deepEqual(ids('git push origin main'), [], 'a plain push is not --force');
  assert.deepEqual(ids('git rebase && aws sts get-caller-identity'), ['nube', 'ramas'], 'ordered by id');
  assert.deepEqual(ids(''), []);
  assert.deepEqual(ids(undefined), []);
  // regex characters in a text are literal
  note('re', 'Regex', 'make (test)+, a.b*');
  assert.deepEqual(
    m.notesFor(m.listNotes(dir, today), 'make (test)+ now').map(n => n.id),
    ['re']
  );
  assert.deepEqual(
    m.notesFor(m.listNotes(dir, today), 'xmake').map(n => n.id),
    []
  );
  // validation when a note is written: a text too short would warn on every command
  assert.throws(() => m.checkText('---\ntitulo: T\navisar: gh, git push\n---\ncuerpo'), /muy corto/);
  assert.throws(
    () => m.checkText(`---\ntitulo: T\navisar: ${Array.from({ length: 11 }, (_, i) => `texto ${i}`).join(', ')}\n---\ncuerpo`),
    /1 a 10/
  );
  assert.match(m.checkText('---\ntitulo: T\navisar: Git Push,  git push , gh pr merge\n---\ncuerpo'), /avisar: git push, gh pr merge/);
  // the hook reads through a cache that notices a changed note
  assert.deepEqual(
    m.notesFor(m.notesForHook(dir, today), 'aws s3').map(n => n.id),
    ['nube']
  );
  note('nube', 'Cuidado con AWS', 'kubectl');
  assert.deepEqual(
    m.notesFor(m.notesForHook(dir, today), 'aws s3').map(n => n.id),
    []
  );
  assert.deepEqual(
    m.notesFor(m.notesForHook(dir, today), 'kubectl get pods').map(n => n.id),
    ['nube']
  );
});

test('notebook: [[id]] links are validated on approval, listed in INDICE.md and give backlinks and titles', async () => {
  const m = await import('../daemon/lib/memoria.mjs');
  const dir = memDir();
  const today = '2026-11-26';
  const prop = (titulo, hecho) => m.propose({ titulo, hecho }, { dir, today }).id;
  assert.deepEqual(m.links('ver [[a-b]] y [[a-b]] y [[c_d]], no [[con espacio]] ni [x]'), ['a-b', 'c_d']);
  const base = prop('Rama ajena', 'No tocar la rama.');
  const first = m.approve(base, undefined, { dir, today });
  // a link to a note that does not exist stops the approval and names the id; the proposal stays
  const bad = prop('Fusionar', 'Ver [[no-existe]] y [[rama-ajena]].');
  assert.throws(() => m.approve(bad, undefined, { dir, today }), /\[\[no-existe\]\]/);
  assert.equal(m.listProposals(dir, today).length, 1);
  // after fixing the text it is approved
  const good = m.approve(bad, '---\ntitulo: Fusionar\n---\nVer [[rama-ajena]].', { dir, today });
  const notes = m.listNotes(dir, today);
  const fusionar = notes.find(n => n.id === good);
  assert.deepEqual(fusionar.enlaza, ['rama-ajena']);
  assert.deepEqual(m.backlinks(notes), { [first]: [good] });
  assert.deepEqual(m.linkedTitles(fusionar, notes), [{ id: 'rama-ajena', titulo: 'Rama ajena' }]);
  assert.deepEqual(m.linkedTitles(fusionar, notes, ['rama-ajena']), [], 'titles already in the results are skipped');
  assert.match(fs.readFileSync(path.join(dir, 'INDICE.md'), 'utf8'), /Fusionar — sin tema — notas\/fusionar\.md — enlaza: rama-ajena\n/);
  assert.match(fs.readFileSync(path.join(dir, 'INDICE.md'), 'utf8'), /Rama ajena — sin tema — notas\/rama-ajena\.md — enlaza: -\n/);
  // editing validates too, but a note cannot be blocked by a link it already had whose target was archived
  assert.throws(() => m.editNote(good, '---\ntitulo: Fusionar\n---\nVer [[otra-que-no-esta]].', { dir, today }), /otra-que-no-esta/);
  fs.rmSync(path.join(dir, 'notas', `${first}.md`));
  m.renewNote(good, { dir, today });
  m.editNote(good, '---\ntitulo: Fusionar\n---\nVer [[rama-ajena]] (archivada).', { dir, today });
  assert.deepEqual(m.backlinks(m.listNotes(dir, today)), {}, 'a dead link is no backlink');
  assert.deepEqual(
    m.linkedTitles(
      m.listNotes(dir, today).find(n => n.id === good),
      m.listNotes(dir, today)
    ),
    []
  );
});

test('tabs of the other offices: who needs you and when the bell rings (web/app/35-oficinas.js)', async () => {
  const vm = await import('node:vm');
  const src = fs.readFileSync(new URL('../web/app/35-oficinas.js', import.meta.url), 'utf8');
  const code = src.slice(src.indexOf('// otabs-pure:start'), src.indexOf('// otabs-pure:end'));
  const ctx = vm.createContext({});
  vm.runInContext(`${code}\nthis.needsYou = needsYou; this.needRises = needRises; this.needMap = needMap;`, ctx);
  const { needsYou, needRises, needMap } = ctx;
  assert.equal(needsYou({ state: 'input' }), true);
  assert.equal(needsYou({ state: 'idle', spawnReq: { id: 'x' } }), true);
  assert.equal(needsYou({ state: 'working', consoleLost: true }), true);
  assert.equal(needsYou({ state: 'working' }), false);
  assert.equal(needsYou({ state: 'done' }), false);
  const offs = (a, b) => [
    { name: 'nr', running: true, need: a },
    { name: 'legacy', running: true, need: b }
  ];
  assert.deepEqual([...needRises(null, offs(3, 1))], [], 'the first reading never rings');
  const prev = needMap(offs(0, 1));
  assert.deepEqual([...needRises(prev, offs(1, 1))], ['nr'], '0 to 1 rings');
  assert.deepEqual([...needRises(prev, offs(0, 2))], ['legacy'], 'it also rings when it goes up');
  assert.deepEqual([...needRises(prev, offs(0, 1))], [], 'same numbers: no ring on each poll');
  assert.deepEqual([...needRises(needMap(offs(2, 1)), offs(1, 0))], [], 'going down does not ring');
  assert.deepEqual([...needRises(prev, [{ name: 'nr', running: false, need: 5 }])], [], 'a stopped office does not ring');
  assert.equal(needMap([{ name: 'x', running: false, need: 4 }]).get('x'), 0);
});

test('«!comando» sugerido por un robot: detección de recuadros en web/app/12-panel.js', async () => {
  const vm = await import('node:vm');
  const src = fs.readFileSync(new URL('../web/app/12-panel.js', import.meta.url), 'utf8');
  const code = src.slice(src.indexOf('// cmd-boxes:start'), src.indexOf('// cmd-boxes:end'));
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const ctx = vm.createContext({ esc, icon: n => `<svg ${n}/>` });
  vm.runInContext(`${code}\nthis.cmdBoxes = cmdBoxes; this.cmdSent = cmdSent; this.cmdSending = cmdSending; this.cmdKey = cmdKey;`, ctx);
  const cmds = h => [...ctx.cmdBoxes(h).matchAll(/data-cmd="([^"]*)"/g)].map(m => m[1].replace(/&amp;/g, '&').replace(/&quot;/g, '"'));
  // inline code, with and without a space after «!»
  assert.deepEqual(cmds('<p>Corre <code>! rm -r /x</code> y <code>!ls</code></p>'), ['! rm -r /x', '!ls']);
  // one-line code block (with language, trailing newline); several lines is not a command
  assert.deepEqual(cmds('<pre><code class="language-sh">! gh pr merge 12 -R o/r --squash\n</code></pre>'), [
    '! gh pr merge 12 -R o/r --squash'
  ]);
  assert.deepEqual(cmds('<pre><code>! a\n! b\n</code></pre>'), []);
  assert.deepEqual(cmds('<pre><code>! a\n</code></pre><p>luego <code>!b</code></p>'), ['! a', '!b']);
  // paragraph lines starting with «! » (outside code), also after a <br>; entities are decoded
  assert.deepEqual(cmds('<p>Haz esto:<br>\n! echo &quot;a&quot; &amp;&amp; ls</p>'), ['! echo "a" && ls']);
  // not commands: exclamations mid-sentence, no space, images, code that merely contains «!», plain code
  assert.deepEqual(cmds('<p>¡Listo! Funciona! ok</p>'), []);
  assert.deepEqual(cmds('<p>!sin espacio fuera de código</p>'), []);
  assert.deepEqual(cmds('<p>!<img src="x"></p>'), []);
  assert.deepEqual(cmds('<p>usa <code>a ! b</code> y <code>ls</code></p>'), []);
  assert.deepEqual(cmds('<pre><code>echo hi\n</code></pre>'), []);
  // send state (survives repaints because it is rebuilt from the maps): idle -> sending (disabled) -> sent («Otra vez»)
  const html = '<p><code>! gh pr merge 12</code></p>',
    ck = 'bot|2026-11-26T20:00:00Z',
    key = ctx.cmdKey(ck, '! gh pr merge 12');
  let b = ctx.cmdBoxes(html, ck);
  assert.ok(b.includes('data-cmd="! gh pr merge 12"') && !b.includes('disabled') && !b.includes('Enviado'), b);
  ctx.cmdSending.add(key);
  b = ctx.cmdBoxes(html, ck);
  assert.ok(b.includes('disabled') && b.includes('Enviando'), b);
  ctx.cmdSending.delete(key);
  ctx.cmdSent.set(key, '15:40');
  b = ctx.cmdBoxes(html, ck);
  assert.ok(b.includes('✓ Enviado 15:40') && b.includes('Otra vez') && b.includes('class="cmd-box sent"') && !b.includes('disabled'), b);
  assert.ok(!ctx.cmdBoxes(html, 'bot|otro-mensaje').includes('Enviado'), 'the state is per message');
  assert.ok(!ctx.cmdBoxes(html, 'otro|2026-11-26T20:00:00Z').includes('Enviado'), 'and per robot');
  // the command only travels escaped in the attribute: no injected markup
  const out = ctx.cmdBoxes('<p><code>! echo &quot;&gt;&lt;img src=x onerror=1&gt;&quot;</code></p>');
  assert.ok(!out.includes('<img'), out);
  assert.ok(out.includes('class="cmd-go"') && out.includes('title="Enviar este comando a su consola"'));
});

test('dormir: «--hasta» entiende ISO, «AAAA-MM-DD HH:MM» y HH:MM (la próxima vez), y rechaza lo pasado o raro', async () => {
  const d = await import('../daemon/lib/dormidos.mjs');
  const now = new Date(2026, 10, 27, 15, 0).getTime(); // 27-nov-2026 15:00 hora local
  assert.equal(d.parseUntil('16:30', now), new Date(2026, 10, 27, 16, 30).toISOString(), 'hoy si todavía no pasa');
  assert.equal(d.parseUntil('09:00', now), new Date(2026, 10, 28, 9, 0).toISOString(), 'mañana si ya pasó');
  assert.equal(d.parseUntil('2026-11-30 08:15', now), new Date(2026, 10, 30, 8, 15).toISOString());
  assert.equal(d.parseUntil('2026-12-01T10:00', now), new Date(2026, 11, 1, 10, 0).toISOString());
  assert.throws(() => d.parseUntil('25:00', now), /Hora inválida/);
  assert.throws(() => d.parseUntil('ayer', now), /Elige la fecha/);
  assert.throws(() => d.parseUntil('2026-11-01 10:00', now), /ya pasó/);
});

test('dormir: la condición se normaliza (manual, hora, PR, Nexus) y se decide si despierta sin salir de la oficina', async () => {
  const d = await import('../daemon/lib/dormidos.mjs');
  const now = new Date(2026, 10, 27, 15, 0).getTime();
  assert.deepEqual(d.normCond({ kind: 'manual', basura: 1 }, now), { kind: 'manual' });
  const t = d.normCond({ kind: 'time', at: '2026-11-28 09:00' }, now);
  assert.equal(t.kind, 'time');
  assert.equal(d.isDue(t, now), false);
  assert.equal(d.isDue(t, Date.parse(t.at)), true, 'a la hora, despierta');
  assert.equal(d.isDue({ kind: 'manual' }, now + 1e12), false, 'manual nunca despierta solo');
  const pr = d.normCond({ kind: 'pr', repo: 'NR-2-0/nr-frontend', number: '472', event: 'merged' }, now);
  assert.deepEqual(pr, { kind: 'pr', repo: 'NR-2-0/nr-frontend', number: 472, event: 'merged', ref: 'NR-2-0/nr-frontend#472' });
  assert.equal(d.isDue(pr, now), null, 'un PR hay que preguntarlo afuera (wakeCheck)');
  assert.throws(() => d.normCond({ kind: 'pr', repo: 'x', number: 1, event: 'merged' }, now), /PR inválido/);
  assert.throws(() => d.normCond({ kind: 'pr', repo: 'a/b', number: 1, event: 'volar' }, now), /qué esperar del PR/);
  assert.deepEqual(d.normCond({ kind: 'nexus', key: ' int-40 ' }, now), { kind: 'nexus', key: 'INT-40', to: 'any' });
  assert.throws(() => d.normCond({ kind: 'nexus', key: 'mal' }, now), /Ticket de Nexus inválido/);
  assert.throws(() => d.normCond({}, now), /Elige cuándo/);
  // Lo que se lee bajo la cama.
  assert.equal(d.condText({ kind: 'manual' }), 'espera tu aviso');
  assert.equal(d.condText(t), 'despierta 28-nov 09:00');
  assert.equal(d.condText(pr), 'espera: nr-frontend#472 mergeado');
  assert.equal(d.condText({ kind: 'nexus', key: 'INT-40', to: 'completed' }), 'espera: INT-40 se complete');
});

test('dormir: la lista se guarda en dormidos.json, se recarga y no guarda a los que todavía se están yendo', async () => {
  const d = await import('../daemon/lib/dormidos.mjs');
  const snap = { name: 'lara', title: 'PR 9', color: 3, look: { ant: 1 }, sala: 'aaaa1111', account: 'b', tools: [], bg: ['shell: gh run watch'] };
  const a = d.makeDormido(snap, { summary: ' ## Resumen ', text: ' sigue ', cond: { kind: 'manual' }, group: 'aaaa1111', arch: { id: 'x1', summaryPath: '/tmp/r.md' } });
  assert.equal(a.summary, '## Resumen');
  assert.equal(a.text, 'sigue');
  assert.equal(a.summaryPath, '/tmp/r.md');
  assert.equal(a.lastError, '');
  const b = d.makeDormido({ name: 'beto' }, { summary: 's', cond: { kind: 'manual' } });
  b.pending = true;
  fs.mkdirSync(process.env.OFFICE_DATA, { recursive: true });
  d.dormidos.push(a, b);
  d.saveDormidos();
  const file = path.join(process.env.OFFICE_DATA, 'dormidos.json');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(saved.map(x => x.name), ['lara'], 'beto aún se está yendo: no se guarda');
  assert.equal(d.findDormido('beto'), undefined, 'ni se encuentra');
  assert.equal(d.listView().length, 1);
  assert.equal(d.listView()[0].condText, 'espera tu aviso');
  assert.equal(d.dormidosDeSala('aaaa1111').length, 1, 'su sala sabe que tiene un dormido');
  const again = await import('../daemon/lib/dormidos.mjs?recarga'); // otra instancia del módulo: lee el archivo como al arrancar
  assert.equal(again.dormidos.length, 1);
  assert.equal(again.dormidos[0].name, 'lara');
  assert.deepEqual(again.dormidos[0].look, { ant: 1 });
  assert.equal(again.dormidos[0].group, 'aaaa1111');
  d.dormidos.length = 0;
});

test('dormir: un robot escribiendo su resumen para dormir cuenta como «resumen en curso» (no se relevan ni duermen dos veces)', async () => {
  const rel = await import('../daemon/lib/relevo.mjs');
  assert.equal(rel.blockedBy({ dormirPending: true }), 'resumen en curso');
  assert.equal(rel.blockedBy({ pendingSubs: 1 }), 'subagentes');
  assert.equal(rel.blockedBy({ needsPermission: true }), 'permiso');
  assert.equal(rel.blockedBy({}), null);
});

// ---- diff viewer: pure parts of web/app/26-diff-puro.js ----
async function diffPure() {
  const vm = await import('node:vm');
  const src = fs.readFileSync(new URL('../web/app/26-diff-puro.js', import.meta.url), 'utf8');
  const code = src.slice(src.indexOf('// diff-pure:start'), src.indexOf('// diff-pure:end'));
  const ctx = vm.createContext({});
  vm.runInContext(`${code}\nthis.p = { parseDiff, gapBefore, gapAfter, sideRows, hlLine, langOf };`, ctx);
  const plain = f => (...a) => JSON.parse(JSON.stringify(f(...a))); // objects from the vm have another realm's prototypes
  const { parseDiff, gapBefore, gapAfter, sideRows, hlLine, langOf } = ctx.p;
  return { parseDiff: plain(parseDiff), gapBefore: plain(gapBefore), gapAfter: plain(gapAfter), sideRows: plain(sideRows), hlLine, langOf };
}

test('diff parser: hunks, line numbers, new/deleted files, binaries and a removed line that looks like a header', async () => {
  const { parseDiff } = await diffPure();
  const text = [
    'diff --git a/a.go b/a.go',
    'index 1..2 100644',
    '--- a/a.go',
    '+++ b/a.go',
    '@@ -1,4 +1,4 @@ func main()',
    ' uno',
    '-dos',
    '--- no es cabecera',
    '+tres',
    '+cuatro',
    ' fin',
    '\\ No newline at end of file',
    'diff --git a/n.txt b/n.txt',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/n.txt',
    '@@ -0,0 +1,2 @@',
    '+x',
    '+y',
    'diff --git a/d.txt b/d.txt',
    'deleted file mode 100644',
    '--- a/d.txt',
    '+++ /dev/null',
    '@@ -1 +0,0 @@',
    '-z',
    'diff --git a/b.png b/b.png',
    'Binary files a/b.png and b/b.png differ'
  ].join('\n');
  const files = parseDiff(text);
  assert.deepEqual(
    files.map(f => [f.newPath, f.status, f.add, f.del, f.binary]),
    [
      ['a.go', 'modificado', 2, 2, false],
      ['n.txt', 'nuevo', 2, 0, false],
      ['d.txt', 'borrado', 0, 1, false],
      ['b.png', 'modificado', 0, 0, true]
    ]
  );
  const h = files[0].hunks[0];
  assert.equal(h.ctx, 'func main()');
  assert.deepEqual(
    h.lines.map(l => [l.t, l.o, l.n]),
    [[' ', 1, 1], ['-', 2, 0], ['-', 3, 0], ['+', 0, 2], ['+', 0, 3], [' ', 4, 4], ['\\', 0, 0]]
  );
});

test('diff gaps between hunks and side-by-side pairing', async () => {
  const { gapBefore, gapAfter, sideRows, parseDiff } = await diffPure();
  const f = parseDiff('@@ -5,2 +5,2 @@\n a\n-b\n+c\n@@ -20,1 +21,1 @@\n-x\n+y\n')[0];
  assert.equal(f.hunks.length, 2);
  assert.deepEqual(gapBefore(f.hunks, 0), { from: 1, n: 4, delta: 0 });
  const g = gapBefore(f.hunks, 1);
  assert.deepEqual([g.from, g.n, g.delta], [7, 14, -1]);
  assert.equal(gapAfter(f.hunks, 30).n, 9);
  assert.equal(gapAfter(f.hunks, 0).n, 0);
  const rows = sideRows(f.hunks[0].lines);
  assert.deepEqual(
    rows.map(r => [r.a?.s ?? null, r.b?.s ?? null]),
    [['a', 'a'], ['b', 'c']]
  );
  const uneven = sideRows(parseDiff('@@ -1,3 +1,2 @@\n-a\n-b\n-c\n+d\n+e\n')[0].hunks[0].lines);
  assert.deepEqual(
    uneven.map(r => [r.a?.s ?? null, r.b?.s ?? null]),
    [['a', 'd'], ['b', 'e'], ['c', null]]
  );
});

test('light highlighter: keywords, strings, comments, numbers; escapes HTML; unknown language stays plain', async () => {
  const { hlLine, langOf } = await diffPure();
  assert.equal(langOf('src/a.go'), 'go');
  assert.equal(langOf('x/README.md'), 'md');
  assert.equal(langOf('Makefile'), '');
  assert.equal(hlLine('<b>', ''), '&lt;b&gt;');
  assert.equal(hlLine('const a = "x<y"; // hi', 'js'), '<i class="hl-k">const</i> a = <i class="hl-s">&quot;x&lt;y&quot;</i>; <i class="hl-c">// hi</i>');
  assert.match(hlLine('func main() {', 'go'), /<i class="hl-k">func<\/i> <i class="hl-f">main<\/i>\(\)/);
  assert.match(hlLine('SELECT 1 FROM t -- c', 'sql'), /hl-k">SELECT.*hl-n">1.*hl-k">FROM.*hl-c">-- c/);
  assert.match(hlLine('  "k": 3,', 'json'), /<i class="hl-k">&quot;k&quot;<\/i>: <i class="hl-n">3<\/i>/);
  assert.match(hlLine('name: "x" # c', 'yaml'), /hl-k">name.*hl-s.*hl-c">/);
  assert.equal(hlLine('echo a#b', 'sh').includes('hl-c'), false, '# inside a word is not a comment');
  assert.match(hlLine('## Title', 'md'), /^<i class="hl-k">/);
  assert.equal(hlLine('x'.repeat(700), 'js').includes('<i'), false, 'very long lines are not highlighted');
});

test('cambios: elegir la base, el modo por defecto y el filtro de ruido', async () => {
  const p = await import('../daemon/lib/cambios-puro.mjs');
  // base: the remote's default branch wins, then origin/main, origin/master, main, master
  assert.equal(p.pickBase({ originHead: 'origin/develop', exists: ['origin/develop', 'origin/main', 'main'] }), 'origin/develop');
  assert.equal(p.pickBase({ originHead: 'origin/develop', exists: ['origin/main'] }), 'origin/main', 'origin/HEAD pointing nowhere is ignored');
  assert.equal(p.pickBase({ exists: ['master', 'main'] }), 'main');
  assert.equal(p.pickBase({ exists: ['master', 'origin/master'] }), 'origin/master');
  assert.equal(p.pickBase({ exists: [] }), '');
  assert.equal(p.pickBase({ originHead: '--evil', exists: ['--evil'] }), '');
  assert.equal(p.baseName('origin/master'), 'master');
  assert.equal(p.isBaseBranch('main', 'origin/main'), true);
  assert.equal(p.isBaseBranch('feat', 'origin/main'), false);
  assert.equal(p.isBaseBranch('main', ''), false);
  // default mode
  assert.equal(p.pickMode({ isBase: false, mainCount: 3 }), 'main');
  assert.equal(p.pickMode({ isBase: false, mainCount: 0 }), 'last');
  assert.equal(p.pickMode({ isBase: true, mainCount: 5 }), 'last');
  assert.equal(p.resolveMode('pend', 'main'), 'pend');
  assert.equal(p.resolveMode('basura', 'main'), 'main');
  assert.equal(p.resolveMode('', ''), 'last');
  // noise
  const home = '/Users/x';
  const ctx = { tmpDirs: ['/var/folders/ab/T'], home, claudeDirs: ['/Users/x/cuenta-b'], workspace: '/Users/x/ws', docs: ['/Users/x/otro/informe.md'] };
  const k = f => p.classifyOutside(f, ctx);
  assert.equal(k('/tmp/a.txt'), 'ignore');
  assert.equal(k('/private/tmp/claude-1/x'), 'ignore');
  assert.equal(k('/private/var/folders/zz/T/a'), 'ignore');
  assert.equal(k('/var/folders/ab/T/a'), 'ignore');
  assert.equal(k('/Users/x/.claude/projects/p/memory/MEMORY.md'), 'ignore');
  assert.equal(k('/Users/x/.claude-b/settings.json'), 'ignore');
  assert.equal(k('/Users/x/cuenta-b/projects/m.md'), 'ignore');
  assert.equal(k('/Users/x/ws/docs/NR.md'), 'doc');
  assert.equal(k('/Users/x/ws/sub/docs/NR.md'), 'doc');
  assert.equal(k('/Users/x/otro/informe.md'), 'doc', 'a document of the robot (trackDoc)');
  assert.equal(k('/Users/x/ws/docs/datos.csv'), 'other', 'only Markdown under docs/ counts');
  assert.equal(k('/Users/x/ws/notas.md'), 'other');
  assert.equal(k('/Users/x/scripts/run.sh'), 'other');
  assert.equal(k('/Users/xavier/.claude/a'), 'other', 'another home is not ours');
  const s = p.splitOutside(['/tmp/a', '/Users/x/ws/docs/a.md', '/Users/x/scripts/run.sh'], ctx);
  assert.deepEqual(s, { other: ['/Users/x/scripts/run.sh'], hidden: { ignore: 1, doc: 1 } });
  // texts: never empty without saying why
  const t = p.summaryText;
  assert.equal(t({ branch: 'main', base: 'origin/main', isBase: true, sinceCount: 0 }), 'En main, sin commits nuevos desde que entró');
  assert.equal(t({ branch: 'f', base: 'origin/main', ahead: 3, hasUpstream: false }), 'Todo commiteado: 3 commits adelante de main, sin push (la rama no tiene upstream)');
  assert.equal(t({ branch: 'f', base: 'origin/main', ahead: 1, hasUpstream: true, unpushed: 0 }), 'Todo commiteado: 1 commit adelante de main, con push al día');
  assert.match(t({ branch: 'f', base: 'origin/master', ahead: 2, pending: 1, hasUpstream: true, unpushed: 2 }), /^1 archivo sin commit; 2 commits adelante de master, 2 commits sin push$/);
  assert.match(t({ branch: 'f', base: '' }), /sin rama base/i);
  // git parsing
  assert.deepEqual(p.parseNameStatus('M\0a.go\0R100\0old.go\0new.go\0A\0b.go\0'), [
    { status: 'M', path: 'a.go', oldPath: '' },
    { status: 'R', path: 'new.go', oldPath: 'old.go' },
    { status: 'A', path: 'b.go', oldPath: '' }
  ]);
  assert.deepEqual([...p.parseNumstat('1\t2\ta.go\0-\t-\t\0old\0new\0')], [['a.go', { add: 1, del: 2 }], ['new', { add: null, del: null }]]);
});
