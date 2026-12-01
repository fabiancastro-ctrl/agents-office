// Pruebas de la oficina contra un daemon real aislado y un Claude falso (no gastan cuota).
// Correr: node --test test/      (necesita tmux; cada prueba usa su propia sesión y carpeta temporal)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { startOffice, waitFor, sleep, turn } from './helpers.mjs';

const FABLE = [{ value: 'claude-fable-5-2[1m]', label: 'Fable', description: 'Fable 5.2 · Most capable' }];
const libre = (name, text = 'Responde solo: ok') => ({ kind: 'libre', name, text });

test('arranca y entrega el estado completo', async () => {
  const o = await startOffice();
  try {
    const s = await o.snapshot();
    assert.equal(s.type, 'snapshot');
    assert.deepEqual(s.robots, []);
    assert.ok(s.config && Array.isArray(s.routines) && Array.isArray(s.pins));
  } finally {
    await o.stop();
  }
});

test('lanza un robot con el Claude falso y no abre dos con el mismo nombre', async () => {
  const o = await startOffice();
  try {
    const r = await o.api('POST', '/api/robots', libre('uno'));
    assert.equal(r.status, 201);
    await waitFor(() => o.windows().includes('uno'), { what: 'la consola del robot' });
    await waitFor(() => o.claudeCalls().some(c => c.includes('--session-id')), { what: 'que se abra Claude con su sesión' });
    // Doble clic: dos pedidos iguales casi a la vez → entra uno solo.
    const [a, b] = await Promise.all([o.api('POST', '/api/robots', libre('dos')), o.api('POST', '/api/robots', libre('dos'))]);
    assert.deepEqual([a.status, b.status].sort(), [201, 400]);
    await sleep(300);
    assert.equal(o.windows().filter(w => w === 'dos').length, 1);
    // The coordinator's names are reserved: no robot may take them.
    const c = await o.api('POST', '/api/robots', libre('coordinador'));
    assert.equal(c.status, 400);
  } finally {
    await o.stop();
  }
});

test('dos robots lanzados a la vez sin sesión de tmux entran los dos', async () => {
  const o = await startOffice();
  try {
    const [a, b] = await Promise.all([o.api('POST', '/api/robots', libre('par-a')), o.api('POST', '/api/robots', libre('par-b'))]);
    assert.deepEqual([a.status, b.status], [201, 201], JSON.stringify([a.body, b.body]));
    await waitFor(() => ['par-a', 'par-b'].every(n => o.windows().includes(n)), { what: 'las dos consolas' });
  } finally {
    await o.stop();
  }
});

test('un turno simulado deja al robot listo con su respuesta', async () => {
  const o = await startOffice();
  try {
    await o.api('POST', '/api/robots', libre('uno'));
    await turn(o, 'uno', 'hola', 'Hecho: revisé todo.');
    const r = await o.robot('uno');
    assert.equal(r.state, 'done');
    assert.match(r.bubble, /Hecho/);
    assert.ok(r.log.some(l => l.kind === 'user' && l.text === 'hola'));
  } finally {
    await o.stop();
  }
});

test('una pregunta con opciones se retiene y se responde desde la oficina', async () => {
  const o = await startOffice();
  try {
    await o.api('POST', '/api/robots', libre('uno'));
    const q = { question: '¿Rojo o azul?', header: 'Color', multiSelect: false, options: [{ label: 'Rojo' }, { label: 'Azul' }] };
    const pending = o.hook('uno', { hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion', tool_input: { questions: [q] } }, 'ask');
    const r = await waitFor(async () => (await o.robot('uno'))?.ask && (await o.robot('uno')), { what: 'la pregunta en la oficina' });
    const ans = await o.api('POST', '/api/robots/uno/ask', { id: r.ask.id, answers: { '¿Rojo o azul?': 'Azul' } });
    assert.equal(ans.status, 200);
    const out = await pending;
    assert.equal(out.hookSpecificOutput.permissionDecision, 'allow');
    assert.equal(out.hookSpecificOutput.updatedInput.answers['¿Rojo o azul?'], 'Azul');
  } finally {
    await o.stop();
  }
});

test('si la consola cancela la pregunta, la oficina la quita sola', async () => {
  const o = await startOffice();
  try {
    await o.api('POST', '/api/robots', libre('uno'));
    const ac = new AbortController();
    const q = { question: '¿Sí?', options: [{ label: 'Sí' }, { label: 'No' }] };
    fetch(`${o.url}/hook?robot=uno&via=ask`, {
      method: 'POST',
      signal: ac.signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion', tool_input: { questions: [q] } })
    }).catch(() => {});
    await waitFor(async () => (await o.robot('uno'))?.ask, { what: 'la pregunta' });
    ac.abort();
    await waitFor(async () => !(await o.robot('uno')).ask, { what: 'que se quite la pregunta' });
  } finally {
    await o.stop();
  }
});

test('consola caída: se detecta sin borrar al robot y «Reanudar» abre su misma sesión, con la tarjeta que lo ofrece', async () => {
  const o = await startOffice({ robots: [{ name: 'vivo', sessionId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' }] });
  try {
    fs.mkdirSync(path.dirname(o.data), { recursive: true });
    const { execFileSync } = await import('node:child_process');
    execFileSync('tmux', ['kill-window', '-t', `${o.session}:vivo`]);
    await waitFor(async () => (await o.robot('vivo'))?.consoleLost, { what: 'la consola caída' });
    const say = await o.api('POST', '/api/robots/vivo/say', { text: 'hola' });
    assert.equal(say.status, 409, 'no deja escribirle mientras está caído');
    const js = await (await fetch(`${o.url}/app.js`)).text();
    assert.match(js, /\$\{icon\('burst'\)\} se cayó/);
    assert.match(js, /data-card-act="revive">↻ Reanudar/);
    assert.doesNotMatch(js, /reanudar a todos|resume-all|reviveAll/i, 'resume is one robot at a time');
    const rv = await o.api('POST', '/api/robots/vivo/revivir');
    assert.equal(rv.status, 200);
    await waitFor(() => o.windows().includes('vivo'), { what: 'la consola nueva' });
    await waitFor(() => o.claudeCalls().some(c => c.includes('--resume aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee')), {
      what: 'que se retome la misma sesión'
    });
    assert.ok(
      o.claudeCalls().some(c => c.includes('--resume aaaaaaaa') && c.includes('--settings')),
      'same hooks settings as when it was launched'
    );
    assert.equal((await o.robot('vivo')).consoleLost, false);
  } finally {
    await o.stop();
  }
});

test('consola caída: a window that stays but whose process ended (dead pane) is marked lost too', async () => {
  const o = await startOffice({ robots: [{ name: 'zombi' }, { name: 'sano' }] });
  try {
    const { execFileSync } = await import('node:child_process');
    execFileSync('tmux', ['set-option', '-w', '-t', `${o.session}:zombi`, 'remain-on-exit', 'on']);
    execFileSync('tmux', ['send-keys', '-t', `${o.session}:zombi`, 'C-d']); // cat exits, the window stays
    await waitFor(async () => (await o.robot('zombi'))?.consoleLost, { what: 'the dead pane marked lost' });
    assert.ok(o.windows().includes('zombi'), 'the window is still there');
    assert.equal((await o.robot('sano')).consoleLost, false, 'a live console is untouched');
  } finally {
    await o.stop();
  }
});

test('un robot pide robots: apruebas con cambios, entran según el cupo y los demás esperan', async () => {
  const o = await startOffice({ maxRobots: 2 });
  try {
    await o.api('POST', '/api/robots', libre('padre'));
    const req = await o.api('POST', '/api/robots/padre/encargos', {
      encargos: [
        { titulo: 'Uno', encargo: 'haz uno' },
        { titulo: 'Dos', encargo: 'haz dos' },
        { titulo: 'Tres', encargo: 'haz tres' }
      ]
    });
    assert.equal(req.status, 202);
    assert.equal((await o.robot('padre')).spawnReq.items.length, 3);
    const items = [
      { title: 'Uno editado', text: 'haz uno' },
      { title: 'Dos', text: 'haz dos' }
    ]; // el tercero lo desmarcaste
    const ok = await o.api('POST', `/api/robots/padre/encargos/${req.body.id}`, { decision: 'approve', items });
    assert.equal(ok.body.launched.length, 1, 'con tope 2 entra uno (el padre ocupa el otro)');
    assert.equal(ok.body.queued, 1);
    const kids = (await o.robot('padre')).kids;
    assert.equal(kids.length, 2);
    const kid = await o.robot(ok.body.launched[0]);
    assert.equal(kid.parent, 'padre');
    assert.equal(kid.title, 'Uno editado');
    // Quitar el que espera en la puerta.
    const q = kids.find(k => k.state === 'queued');
    assert.equal((await o.api('POST', `/api/robots/padre/cola/${q.qid}`)).status, 200);
    assert.equal((await o.robot('padre')).kids.length, 1);
  } finally {
    await o.stop();
  }
});

test('un robot pide robots: él y sus hijos quedan en una sala de equipo con su contexto, y se cierra sola al irse todos', async () => {
  const o = await startOffice({ maxRobots: 4 });
  try {
    await o.api('POST', '/api/robots', { ...libre('jefe'), title: 'Migrar wallet' });
    assert.equal((await o.robot('jefe')).place.type, 'desk');
    const req = await o.api('POST', '/api/robots/jefe/encargos', {
      contexto: 'El saldo vive en wallet_balances; no tocar el legacy.',
      encargos: [
        { titulo: 'Uno', encargo: 'haz uno' },
        { titulo: 'Dos', encargo: 'haz dos' }
      ]
    });
    assert.equal((await o.robot('jefe')).spawnReq.context, 'El saldo vive en wallet_balances; no tocar el legacy.');
    const ok = await o.api('POST', `/api/robots/jefe/encargos/${req.body.id}`, { decision: 'approve' });
    assert.equal(ok.body.launched.length, 2);
    let snap = await o.snapshot();
    const sala = snap.salas.find(s => s.id === ok.body.sala);
    assert.ok(sala?.auto, 'se crea una sala de equipo');
    assert.equal(sala.owner, 'jefe');
    assert.match(sala.name, /jefe.*Migrar wallet/);
    // Los hijos se llaman por lo que hacen (sin tildes ni palabras vacías), no con nombres genéricos.
    assert.deepEqual(ok.body.launched.sort(), ['dos', 'uno']);
    const r3 = await o.api('POST', '/api/robots/jefe/encargos', {
      encargos: [
        { titulo: 'Revisión de los puertos', encargo: 'x' },
        { titulo: 'Uno', encargo: 'otra vez' },
        { nombre: 'mi-nombre', titulo: 'Cualquiera', encargo: 'y' }
      ]
    });
    // Los nombres quedan fijos desde la petición (sin chocar con los que ya están) y la respuesta se los dice al padre.
    assert.deepEqual(
      (await o.robot('jefe')).spawnReq.items.map(i => i.name),
      ['revision-puertos', 'uno-2', 'mi-nombre']
    );
    assert.deepEqual(
      r3.body.equipo.map(e => e.nombre),
      ['revision-puertos', 'uno-2', 'mi-nombre']
    );
    assert.match(r3.body.mensaje, /revision-puertos \(Revisión de los puertos\), uno-2 \(Uno\), mi-nombre \(Cualquiera\)/);
    await o.api('POST', `/api/robots/jefe/encargos/${r3.body.id}`, { decision: 'reject' });
    for (const n of ['jefe', ...ok.body.launched])
      assert.equal(snap.robots.find(r => r.name === n).place.sala, sala.id, `${n} está en la sala`);
    const ctx = fs.readFileSync(sala.context, 'utf8');
    assert.match(ctx, /wallet_balances/);
    // Reparto con nombre · tarea · estado: en REPARTO.md y en la sala (el tablero), NO en CONTEXT.md, que es de los robots.
    const reparto = () => fs.readFileSync(path.join(path.dirname(sala.context), 'REPARTO.md'), 'utf8');
    assert.match(reparto(), /- `jefe` · Migrar wallet · coordina\n- `uno` · Uno · trabajando\n- `dos` · Dos · trabajando/);
    assert.doesNotMatch(ctx, /## Reparto/, 'la oficina no reescribe el archivo que editan los robots');
    assert.deepEqual(
      snap.salas.find(x => x.id === sala.id).roster.map(e => `${e.name}:${e.state}`),
      ['jefe:coordina', 'uno:trabajando', 'dos:trabajando']
    );
    // Cada hijo sabe quién es quién y se ve a sí mismo como «tú».
    await waitFor(
      () => o.claudeCalls().join('\n').includes('- `dos` · Dos · tú') && o.claudeCalls().join('\n').includes('- `uno` · Uno · tú'),
      { what: 'que los hijos reciban quién es quién' }
    );
    // Los hijos arrancan sabiendo de la sala; al padre se le avisa por su consola.
    await waitFor(() => o.claudeCalls().filter(c => c.includes(sala.context)).length >= 2, {
      what: 'que los hijos reciban la ruta del CONTEXT.md'
    });
    // Un hijo que pide robots: los suyos entran a la misma sala, sin crear otra.
    const kid = ok.body.launched[0];
    const r2 = await o.api('POST', `/api/robots/${kid}/encargos`, { encargos: [{ titulo: 'Tres', encargo: 'haz tres' }] });
    const ok2 = await o.api('POST', `/api/robots/${kid}/encargos/${r2.body.id}`, { decision: 'approve' });
    assert.equal(ok2.body.sala, sala.id);
    snap = await o.snapshot();
    assert.equal(snap.salas.filter(s => s.auto).length, 1);
    assert.match(reparto(), /- `tres` · Tres · trabajando/);
    assert.doesNotMatch(fs.readFileSync(sala.context, 'utf8'), /## Reparto/);
    // Equipo terminado: cuando todos los hijos entregaron, la sala queda marcada (una sola vez).
    const kids = snap.robots.filter(r => r.place.sala === sala.id && r.parent).map(r => r.name);
    assert.equal(kids.length, 3);
    for (const k of kids.slice(0, -1)) await turn(o, k, 'encargo', `Hecho por ${k}`);
    assert.ok(!(await o.snapshot()).salas.find(s => s.id === sala.id).done, 'falta uno por entregar');
    await turn(o, kids.at(-1), 'encargo', 'Hecho');
    await waitFor(async () => (await o.snapshot()).salas.find(s => s.id === sala.id).done, { what: 'que el equipo quede terminado' });
    assert.match(reparto(), /- `uno` · Uno · entregó/);
    // Mientras quede algún hijo la sala sigue; si el padre queda solo, vuelve a un escritorio y la sala pasa al archivo.
    for (const n of kids.slice(0, -1)) await o.api('DELETE', `/api/robots/${n}`);
    assert.ok((await o.snapshot()).salas.some(s => s.id === sala.id));
    await o.api('DELETE', `/api/robots/${kids.at(-1)}`);
    snap = await o.snapshot();
    assert.ok(!snap.salas.some(s => s.id === sala.id), 'la sala de equipo se cierra sola');
    assert.equal(snap.robots.find(r => r.name === 'jefe').place.type, 'desk', 'el padre vuelve a su escritorio');
    const cerradas = (await o.api('GET', '/api/salas-cerradas')).body.salas;
    assert.equal(cerradas[0].id, sala.id);
    assert.match(cerradas[0].purpose, /jefe armó este equipo/);
    assert.equal(
      (await o.api('GET', `/api/doc?path=${encodeURIComponent(cerradas[0].context)}`)).status,
      200,
      'su contexto se puede abrir desde el archivo'
    );
    assert.ok(fs.existsSync(sala.context), 'sus archivos quedan');
    assert.match(reparto(), /- `uno` · Uno · se fue/);
    // El buscador encuentra la sala cerrada por su contexto (sin tildes ni mayúsculas) y por su hilo.
    const found = (await o.api('GET', `/api/salas-cerradas?q=${encodeURIComponent('WALLET_BALANCES')}`)).body.results;
    assert.equal(found[0].id, sala.id);
    assert.equal(found[0].hits[0].where, 'contexto');
    assert.deepEqual((await o.api('GET', '/api/salas-cerradas?q=zzzz-nada')).body.results, []);
    // Borrar la sala cerrada: sale del archivo y su carpeta va a la papelera (aquí una temporal de la prueba).
    const del = await o.api('DELETE', `/api/salas-cerradas/${sala.id}`);
    assert.equal(del.status, 200);
    assert.ok(!fs.existsSync(sala.context), 'su contexto ya no está en la oficina');
    assert.ok(fs.existsSync(path.join(del.body.papelera, 'CONTEXT.md')), 'quedó en la papelera');
    assert.ok(!(await o.api('GET', '/api/salas-cerradas')).body.salas.some(x => x.id === sala.id));
    assert.equal((await o.api('DELETE', `/api/salas-cerradas/${sala.id}`)).status, 404);
  } finally {
    await o.stop();
  }
});

test('plantas: crecen con las tareas de la semana de la cuota y al renovarse se cambian las materas', async () => {
  // Una semana vieja con muchas tareas: al arrancar, la semana ya cambió.
  const o = await startOffice({
    files: {
      'estadisticas.json': JSON.stringify({ total: 334, reviews: 0, day: '2026-01-01', today: 0, week: { from: 1, count: 250, n: 2 } })
    }
  });
  try {
    let s = (await o.snapshot()).config.stats;
    assert.equal(s.total, 334, 'el total sigue (trofeos)');
    assert.equal(s.week, 0, 'la semana nueva arranca en 0');
    assert.equal(s.pot, 3, 'otra matera');
    assert.ok(s.repotAt, 'queda anotado el cambio de materas');
    const at = s.repotAt;
    await o.api('POST', '/api/robots', libre('uno'));
    await turn(o, 'uno', 'hola', 'listo');
    await waitFor(async () => (await o.snapshot()).config.stats.week === 1, { what: 'que la tarea cuente en la semana' });
    s = (await o.snapshot()).config.stats;
    assert.equal(s.total, 335);
    assert.equal(s.repotAt, at, 'no se repite el cambio en la misma semana');
  } finally {
    await o.stop();
  }
});

test('resultados de los hijos: sin esperar a los hermanos si el padre está libre, juntos si llegan mientras trabaja, y sin turno extra al aprobar', async () => {
  const o = await startOffice({ maxRobots: 5, env: { OFFICE_RESULT_DEBOUNCE_MS: '300' } });
  const sentLog = async () => (await o.robot('jefe')).log.filter(l => /^Te lleg/.test(l.text)).map(l => l.text);
  try {
    await o.api('POST', '/api/robots', libre('jefe'));
    await turn(o, 'jefe', 'arranca', 'Pido robots'); // el padre queda libre
    const req = await o.api('POST', '/api/robots/jefe/encargos', {
      contexto: 'Dato que todos deben saber',
      encargos: [
        { titulo: 'Uno', encargo: 'a' },
        { titulo: 'Dos', encargo: 'b' },
        { titulo: 'Tres', encargo: 'c' }
      ]
    });
    assert.match(req.body.mensaje, /CONTEXT\.md/, 'el padre sabe desde ya dónde estará el contexto compartido');
    const ok = await o.api('POST', `/api/robots/jefe/encargos/${req.body.id}`, { decision: 'approve' });
    assert.equal((await o.snapshot()).salas.find(x => x.id === ok.body.sala).context, req.body.contexto, 'es la misma ruta');
    await sleep(600);
    assert.deepEqual(await sentLog(), [], 'aprobar no le escribe al padre (no le abre un turno)');
    // Se cuentan apariciones, no líneas: los Claude falsos arrancan a la vez y sus líneas del registro pueden mezclarse.
    await waitFor(() => o.claudeCalls().join('\n').split('Dato que todos deben saber').length - 1 >= 3, {
      what: 'que los hijos arranquen con el contexto'
    });
    const [k1, k2, k3] = ok.body.launched;
    // Padre libre: el primero le llega sin esperar a sus hermanos.
    await turn(o, k1, 'encargo', 'Resultado UNO');
    await waitFor(async () => (await sentLog()).length === 1, { what: 'el primer resultado' });
    assert.match((await sentLog())[0], new RegExp(k1));
    // Padre ocupado: los que terminan mientras trabaja se guardan y le llegan juntos al cerrar su turno.
    await o.hook('jefe', { hook_event_name: 'UserPromptSubmit', prompt: 'integra' });
    await turn(o, k2, 'encargo', 'Resultado DOS');
    await turn(o, k3, 'encargo', 'Resultado TRES');
    await sleep(800);
    assert.equal((await sentLog()).length, 1, 'mientras trabaja no se le escribe');
    await o.hook('jefe', { hook_event_name: 'Stop', last_assistant_message: 'Integré UNO' });
    await waitFor(async () => (await sentLog()).length === 2, { what: 'los resultados guardados' });
    assert.match((await sentLog())[1], new RegExp(`juntos los resultados de ${k2}, ${k3}`));
  } finally {
    await o.stop();
  }
});

test('equipo: el gasto de la sala suma a todos (también a los que se fueron) y «Despedir equipo» saca solo a los que entregaron', async () => {
  const o = await startOffice({ maxRobots: 5, env: { OFFICE_SPEND_TICK_MS: '300', OFFICE_RESULT_DEBOUNCE_MS: '300' } });
  try {
    await o.api('POST', '/api/robots', libre('jefe'));
    await turn(o, 'jefe', 'arranca', 'Pido robots');
    const req = await o.api('POST', '/api/robots/jefe/encargos', {
      encargos: [
        { titulo: 'Uno', encargo: 'a' },
        { titulo: 'Dos', encargo: 'b' }
      ]
    });
    const ok = await o.api('POST', `/api/robots/jefe/encargos/${req.body.id}`, { decision: 'approve' });
    const [k1, k2] = ok.body.launched;
    // Transcript de uno de los hijos con un mensaje que gastó 100 + 50 + 10 (caché escrita).
    const tr = path.join(o.base, `${k1}.jsonl`);
    fs.writeFileSync(
      tr,
      JSON.stringify({
        type: 'assistant',
        timestamp: new Date().toISOString(),
        message: {
          id: 'm1',
          usage: { input_tokens: 100, output_tokens: 50, cache_creation_input_tokens: 10, cache_read_input_tokens: 9999 },
          content: []
        }
      }) + '\n'
    );
    await o.hook(k1, { hook_event_name: 'SessionStart', source: 'startup', session_id: 'sesion-k1', transcript_path: tr });
    await waitFor(async () => (await o.snapshot()).salas.find(x => x.id === ok.body.sala)?.spend === 160, { what: 'el gasto del equipo' });
    // Uno entrega, el otro sigue: «Despedir equipo» saca solo al que entregó.
    await turn(o, k1, 'encargo', 'Hecho UNO');
    await waitFor(async () => (await o.robot(k1)).reported, { what: 'que entregue' });
    const delivered = (await o.robot(k1)).deliveredAt;
    assert.ok(delivered && !Number.isNaN(Date.parse(delivered)), 'la vista del hijo trae deliveredAt al entregar');
    assert.equal((await o.robot(k2)).deliveredAt, null, 'el que no entregó no lo tiene');
    const d = await o.api('POST', `/api/salas/${ok.body.sala}/despedir-equipo`);
    assert.deepEqual(d.body.despedidos, [k1]);
    assert.equal(d.body.quedan, 2, 'quedan el padre y el que sigue trabajando');
    assert.ok(!(await o.robot(k1)) && (await o.robot(k2)) && (await o.robot('jefe')));
    // Su gasto sigue contando aunque se haya ido.
    await sleep(900);
    assert.equal((await o.snapshot()).salas.find(x => x.id === ok.body.sala).spend, 160);
  } finally {
    await o.stop();
  }
});

test('solo local: rechaza peticiones desde otra página o a otro host, y deja pasar a la oficina y a los robots', async () => {
  const o = await startOffice();
  const url = `http://127.0.0.1:${o.port}/api/robots`;
  const body = JSON.stringify({ kind: 'libre', name: 'intruso', text: 'haz algo', permissionMode: 'auto' });
  try {
    // Una página cualquiera (petición «simple», sin pre-chequeo CORS): rechazada, y no entra ningún robot.
    const ajena = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain', Origin: 'https://pagina-cualquiera.example' },
      body
    });
    assert.equal(ajena.status, 403);
    const nula = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'text/plain', Origin: 'null' }, body });
    assert.equal(nula.status, 403, 'tampoco desde un iframe o archivo local (Origin: null)');
    assert.equal(await o.robot('intruso'), undefined);
    // Otro host (un dominio externo que apunta a tu equipo): rechazado, también para leer.
    const { request } = await import('node:http');
    const status = await new Promise((res, rej) =>
      request({ host: '127.0.0.1', port: o.port, path: '/api/setup', headers: { Host: `evil.example:${o.port}` } }, r => {
        r.resume();
        res(r.statusCode);
      })
        .on('error', rej)
        .end()
    );
    assert.equal(status, 403);
    // La página de la oficina (su propio Origin) y los robots (curl, sin Origin) siguen pasando.
    const propia = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${o.port}` },
      body: JSON.stringify({ kind: 'libre', name: 'propio', text: 'ok' })
    });
    assert.equal(propia.status, 201);
    const local = await fetch(url.replace('127.0.0.1', 'localhost'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: `http://localhost:${o.port}` },
      body: JSON.stringify({ kind: 'libre', name: 'porlocalhost', text: 'ok' })
    });
    assert.equal(local.status, 201, 'abrir la oficina como localhost también vale');
  } finally {
    await o.stop();
  }
});

test('gasto por robot: el «% sem.» usa la semana de la cuota, la misma del empleado de la semana (cuadran)', async () => {
  // La cuota se renovó hace 6 días: un gasto de hace 5 días cuenta aunque sea de la semana del calendario anterior.
  const weekEnd = Date.now() + 86400e3;
  const o = await startOffice({ env: { OFFICE_SPEND_TICK_MS: '300' }, files: { 'config.json': JSON.stringify({ quota: { weekEnd } }) } });
  try {
    const msg = (id, daysAgo, out) =>
      JSON.stringify({
        type: 'assistant',
        timestamp: new Date(Date.now() - daysAgo * 86400e3).toISOString(),
        message: { id, usage: { input_tokens: 0, output_tokens: out }, content: [] }
      }) + '\n';
    for (const [n, lines] of [
      ['viejo', [msg('a1', 5, 600)]],
      ['nuevo', [msg('b1', 0.01, 400)]]
    ]) {
      await o.api('POST', '/api/robots', libre(n));
      const tr = path.join(o.base, `${n}.jsonl`);
      fs.writeFileSync(tr, lines.join(''));
      await o.hook(n, { hook_event_name: 'SessionStart', source: 'startup', session_id: `s-${n}`, transcript_path: tr });
    }
    const viejo = await waitFor(
      async () => {
        const r = await o.robot('viejo');
        return r?.spend?.officeWeek === 1000 && r;
      },
      { what: 'el gasto de la semana de la cuota' }
    );
    assert.equal(viejo.spend.week, 600, 'cuenta lo de hace 5 días (dentro de la semana de la cuota)');
    assert.equal(viejo.spend.pct, 60);
    assert.equal((await o.robot('nuevo')).spend.pct, 40);
    const fame = (await o.snapshot()).fame;
    assert.equal(fame.employee.name, 'viejo', 'el de mayor % es el empleado de la semana');
    assert.equal(fame.employee.tokens, viejo.spend.week);
  } finally {
    await o.stop();
  }
});

test('detector de bucles: marca ⟳ a la 4.ª repetición idéntica, se apaga al cambiar de acción y al cerrar el turno', async () => {
  const o = await startOffice();
  try {
    await o.api('POST', '/api/robots', libre('uno'));
    await o.hook('uno', { hook_event_name: 'UserPromptSubmit', prompt: 'x' });
    const bash = cmd =>
      o.hook('uno', {
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_use_id: Math.random().toString(36),
        tool_input: { command: cmd }
      });
    for (let k = 0; k < 3; k++) await bash('npm test');
    assert.equal((await o.robot('uno')).loop, null, 'tres veces todavía no');
    await bash('npm test');
    const r = await o.robot('uno');
    assert.equal(r.loop.n, 4);
    assert.match(r.loop.what, /npm test/);
    assert.ok(r.log.some(l => /Posible bucle/.test(l.text)));
    await bash('npm run lint');
    assert.equal((await o.robot('uno')).loop, null, 'cambió de acción: ya salió');
    for (let k = 0; k < 4; k++) await bash('ls');
    assert.ok((await o.robot('uno')).loop);
    await o.hook('uno', { hook_event_name: 'Stop', last_assistant_message: 'listo' });
    assert.equal((await o.robot('uno')).loop, null, 'al cerrar el turno se limpia');
  } finally {
    await o.stop();
  }
});

test('a subagent stopped with TaskStop is marked done and no longer blocks the turn', async () => {
  const o = await startOffice();
  try {
    await o.api('POST', '/api/robots', libre('uno'));
    await o.hook('uno', { hook_event_name: 'UserPromptSubmit', prompt: 'x' });
    await o.hook('uno', {
      hook_event_name: 'PreToolUse',
      tool_name: 'Agent',
      tool_use_id: 't1',
      tool_input: { subagent_type: 'general-purpose', description: 'check' }
    });
    // its first own tool call binds the agent_id to the sub
    await o.hook('uno', {
      hook_event_name: 'PreToolUse',
      agent_id: 'sub-1',
      agent_type: 'general-purpose',
      tool_name: 'Bash',
      tool_use_id: 't2',
      tool_input: { command: 'ls' }
    });
    assert.equal((await o.robot('uno')).pendingSubs, 1);
    await o.hook('uno', { hook_event_name: 'PostToolUse', tool_name: 'TaskStop', tool_use_id: 't3', tool_input: { task_id: 'sub-1' } });
    const r = await o.robot('uno');
    assert.equal(r.pendingSubs, 0);
    assert.equal(r.subs[0].status, 'done');
    await o.hook('uno', { hook_event_name: 'Stop', last_assistant_message: 'listo' });
    assert.equal((await o.robot('uno')).state, 'done', 'the turn ends instead of staying in delegating');
  } finally {
    await o.stop();
  }
});

test('exportar sala, muro de la fama e historial de la cuota', async () => {
  const o = await startOffice({
    env: { OFFICE_SPEND_TICK_MS: '300' },
    files: {
      'config.json': JSON.stringify({
        quota: { weekEnd: Date.now() + 86400e3, history: { '2026-11-18': 60, '2026-11-04': 30, '2026-11-11': 75 } }
      })
    }
  });
  try {
    // Exportar una sala: .md en docs/salas con porqué, contexto e hilo, y se puede abrir.
    const s = await o.api('POST', '/api/salas', {
      name: 'Épica de pagos',
      key: 'TECH-9',
      context: '# Contexto\n\nEl saldo vive en wallet_balances.'
    });
    await o.api('POST', `/api/salas/${s.body.id}/hilo`, { text: 'Arranco por los puertos' });
    const ex = await o.api('POST', `/api/salas/${s.body.id}/exportar`);
    assert.equal(ex.status, 200);
    assert.ok(ex.body.path.startsWith(path.join(o.ws, 'docs', 'salas')));
    const md = fs.readFileSync(ex.body.path, 'utf8');
    assert.match(md, /# Sala «Épica de pagos» \(TECH-9\)/);
    assert.match(md, /wallet_balances/);
    assert.match(md, /## Hilo[\s\S]*Arranco por los puertos/);
    assert.equal((await o.api('GET', `/api/doc?path=${encodeURIComponent(ex.body.path)}`)).status, 200);
    // Muro de la fama: 4 semanas, con el que más gastó en la actual.
    await o.api('POST', '/api/robots', libre('gasta'));
    const tr = path.join(o.base, 'gasta.jsonl');
    fs.writeFileSync(
      tr,
      JSON.stringify({
        type: 'assistant',
        timestamp: new Date().toISOString(),
        message: { id: 'g1', usage: { input_tokens: 0, output_tokens: 777 }, content: [] }
      }) + '\n'
    );
    await o.hook('gasta', { hook_event_name: 'SessionStart', source: 'startup', session_id: 's-gasta', transcript_path: tr });
    const wall = await waitFor(
      async () => {
        const w = (await o.api('GET', '/api/fama')).body.weeks;
        return w[0].name === 'gasta' && w;
      },
      { what: 'el muro de la fama' }
    );
    assert.equal(wall.length, 4);
    assert.equal(wall[0].current, true);
    assert.equal(wall[0].tokens, 777);
    assert.equal(wall[1].name, null, 'la semana anterior no gastó nadie');
    // Historial de la cuota: en orden por semana.
    assert.deepEqual(
      (await o.snapshot()).config.stats.quotaHistory.map(x => x.pct),
      [30, 75, 60]
    );
  } finally {
    await o.stop();
  }
});

test('oficina llena: tu encargo espera en la puerta, se puede sacar y entra solo al liberarse un escritorio', async () => {
  const o = await startOffice({ maxRobots: 1 });
  try {
    assert.equal((await o.api('POST', '/api/robots', libre('uno'))).status, 201);
    // Sin pedir cola (curl de robots y rutinas): sigue el error de siempre.
    const sin = await o.api('POST', '/api/robots', libre('dos'));
    assert.equal(sin.status, 400);
    assert.match(sin.body.error, /tope/);
    // Desde «Nuevo encargo» (queue: true): queda en la puerta.
    const q1 = await o.api('POST', '/api/robots', { ...libre('dos', 'Revisa el PR 7'), queue: true });
    assert.equal(q1.status, 202);
    assert.equal(q1.body.position, 1);
    const q2 = await o.api('POST', '/api/robots', { kind: 'libre', text: 'Otra cosa', title: 'Otra', queue: true });
    assert.equal(q2.body.position, 2);
    // El nombre no se repite ni con los que esperan, y una rutina nunca se encola (ella reintenta sola).
    assert.equal((await o.api('POST', '/api/robots', { ...libre('dos'), queue: true })).status, 400);
    assert.equal((await o.api('POST', '/api/robots', { ...libre('tres'), queue: true, routine: 'rt1' })).status, 400);
    let door = (await o.snapshot()).door;
    assert.deepEqual(
      door.map(d => d.name),
      ['dos', null]
    );
    assert.equal(door[1].title, 'Otra');
    // Sacar el segundo de la puerta.
    assert.equal((await o.api('DELETE', `/api/puerta/${q2.body.id}`)).status, 200);
    assert.equal((await o.api('DELETE', `/api/puerta/${q2.body.id}`)).status, 404);
    assert.equal((await o.snapshot()).door.length, 1);
    // «uno» termina su turno: queda un escritorio libre y «dos» entra solo.
    await turn(o, 'uno', 'hola', 'listo');
    await waitFor(() => o.windows().includes('dos'), { timeout: 12000, what: 'que entre el que esperaba en la puerta' });
    await waitFor(() => o.claudeCalls().some(c => c.includes('Revisa el PR 7')), { what: 'su encargo' });
    assert.match((await o.robot('dos')).origin, /esperó cupo en la puerta/);
    assert.equal((await o.snapshot()).door.length, 0);
  } finally {
    await o.stop();
  }
});

test('oficina llena: subir el tope con + deja entrar de inmediato lo que espera en la puerta', async () => {
  const o = await startOffice({ maxRobots: 1 });
  try {
    await o.api('POST', '/api/robots', libre('uno'));
    assert.equal((await o.api('POST', '/api/robots', { ...libre('dos'), queue: true })).status, 202);
    await o.api('POST', '/api/config', { maxRobots: 2 });
    await waitFor(() => o.windows().includes('dos'), { timeout: 3000, what: 'que entre sin esperar la revisión de 5 s' });
  } finally {
    await o.stop();
  }
});

test('despedir deja un resumen en docs/resumenes-robots y con él se retoma la tarea', async () => {
  const o = await startOffice();
  try {
    await o.api('POST', '/api/robots', { ...libre('memo', 'Revisa el PR 42'), title: 'PR 42' });
    await turn(o, 'memo', 'sigue', 'Falta el service; esperamos a Ramiro.');
    await o.api('POST', '/api/robots/memo/note', { note: 'esperando a Ramiro' });
    // «Dar de baja» es solo eso: sin resumen, sin documento y sin archivo.
    await o.api('POST', '/api/robots', libre('baja'));
    await turn(o, 'baja', 'hola', 'Hice algo');
    assert.equal((await o.api('DELETE', '/api/robots/baja')).status, 200);
    assert.equal((await o.api('GET', '/api/despedidos?all=1')).body.recent.length, 0);
    assert.ok(!fs.existsSync(path.join(o.ws, 'docs', 'resumenes-robots')), 'no escribe resumen');
    // «Despedir con su resumen»: le pide el resumen y se va al recibirlo.
    assert.equal((await o.api('POST', '/api/robots/memo/despedir-con-resumen')).status, 200);
    await o.hook('memo', {
      hook_event_name: 'Stop',
      last_assistant_message: '## Traspaso\n- Falta revisar el service del PR 42.\n- Esperamos a Ramiro.'
    });
    await waitFor(async () => !(await o.robot('memo')), { what: 'que se vaya' });
    const list = (await o.api('GET', '/api/despedidos?all=1')).body.recent;
    assert.equal(list[0].name, 'memo');
    assert.equal(list[0].summaryBy, 'robot');
    assert.ok(list[0].summaryPath.startsWith(path.join(o.ws, 'docs', 'resumenes-robots')));
    assert.match(fs.readFileSync(list[0].summaryPath, 'utf8'), /Falta revisar el service/);
    const summaryPath = list[0].summaryPath,
      memoId = list[0].id;
    // Retomar: entra un robot nuevo solo con el resumen.
    const rt = await o.api('POST', `/api/despedidos/${list[0].id}/retomar`, { text: '¿Qué esperábamos?' });
    assert.equal(rt.status, 201);
    // La ventana aparece antes de que el Claude falso anote su llamada: se espera la del robot que retoma.
    const call = await waitFor(() => o.claudeCalls().find(c => c.includes('Retomas una tarea')), {
      what: 'la llamada del robot que retoma'
    });
    assert.match(call, /Retomas una tarea que dejó el robot memo/);
    assert.match(call, /Falta revisar el service/);
    const r = await o.robot(rt.body.name);
    assert.equal(r.title, 'PR 42');
    assert.equal(r.note, 'esperando a Ramiro');
    // Dar de baja normal: se va sin resumen y no entra al archivo.
    await turn(o, rt.body.name, '¿Qué esperábamos?', 'Esperábamos a Ramiro para el service.');
    await o.api('DELETE', `/api/robots/${rt.body.name}`);
    const again = (await o.api('GET', '/api/despedidos?all=1')).body.recent;
    assert.deepEqual(
      again.map(a => a.name),
      ['memo']
    );
    // «Quitar»: sale de la lista y su resumen va a la papelera (aquí una temporal de la prueba).
    const q = await o.api('DELETE', `/api/despedidos/${memoId}`);
    assert.equal(q.status, 200);
    assert.ok(!fs.existsSync(summaryPath), 'el resumen ya no está en docs/resumenes-robots');
    assert.match(fs.readFileSync(q.body.papelera, 'utf8'), /Falta revisar el service/);
    assert.equal((await o.api('GET', '/api/despedidos?all=1')).body.recent.length, 0);
  } finally {
    await o.stop();
  }
});

test('rutinas: vista previa, horarios, edición y despertador que se cumple', async () => {
  const o = await startOffice();
  try {
    const pv = await o.api('POST', '/api/routines/preview', {
      type: 'agenda',
      text: 'x',
      schedule: { mode: 'daily', time: '08:00', days: [1, 2, 3, 4, 5] }
    });
    assert.equal(pv.body.next.length, 4);
    assert.ok(pv.body.next.every(t => [1, 2, 3, 4, 5].includes(new Date(t).getDay()) && new Date(t).getHours() === 8));
    assert.equal(
      (await o.api('POST', '/api/routines', { type: 'agenda', text: 'x', schedule: { mode: 'daily', time: '8', days: [1] } })).status,
      400
    );
    // Despertador por hora (ya pasada): se cumple, avisa y queda pausado.
    const past = new Date(Date.now() - 60000).toISOString();
    const w = await o.api('POST', '/api/routines', {
      type: 'wake',
      name: 'Ya',
      cond: { kind: 'time', at: past },
      wake: { kind: 'notify' }
    });
    assert.equal(w.status, 201);
    const rt = await waitFor(async () => (await o.snapshot()).routines.find(x => x.id === w.body.id && x.fired), {
      what: 'que se cumpla el despertador'
    });
    assert.equal(rt.paused, true);
    // Editar.
    assert.equal(
      (
        await o.api('PUT', `/api/routines/${w.body.id}`, {
          type: 'wake',
          name: 'Renombrado',
          cond: { kind: 'time', at: new Date(Date.now() + 3600e3).toISOString() },
          wake: { kind: 'notify' }
        })
      ).status,
      200
    );
    const ed = (await o.snapshot()).routines.find(x => x.id === w.body.id);
    assert.equal(ed.name, 'Renombrado');
    assert.equal(ed.fired, null, 'al cambiar la condición se rearma');
    // Una sola vez: lanza un robot (Claude falso) y queda como «ya corrió», con historial.
    const once = await o.api('POST', '/api/routines', {
      type: 'agenda',
      name: 'Una vez',
      text: 'ok',
      schedule: { mode: 'once', at: new Date(Date.now() + 500).toISOString() }
    });
    const done = await waitFor(async () => (await o.snapshot()).routines.find(x => x.id === once.body.id && x.doneOnce), {
      what: 'que corra la de una sola vez'
    });
    assert.equal(done.history[0].robots.length, 1);
  } finally {
    await o.stop();
  }
});

test('fijar mensajes y notas por robot', async () => {
  const o = await startOffice();
  try {
    await o.api('POST', '/api/robots', libre('uno'));
    const p = await o.api('POST', '/api/pins', { robot: 'uno', at: '2026-01-01T00:00:00.000Z', text: 'Hola equipo' });
    assert.equal(p.status, 201);
    assert.equal((await o.snapshot()).pins.length, 1);
    await o.api('DELETE', `/api/pins/${p.body.pin.id}`);
    assert.equal((await o.snapshot()).pins.length, 0);
    await o.api('POST', '/api/robots/uno/note', { note: '  esperando   a Ramiro ' });
    assert.equal((await o.robot('uno')).note, 'esperando a Ramiro');
  } finally {
    await o.stop();
  }
});

test('comandos de la consola, orden por hora real y contexto tras compactar', async () => {
  const o = await startOffice();
  try {
    await o.api('POST', '/api/robots', libre('uno'));
    const tr = path.join(o.base, 'sesion.jsonl');
    fs.writeFileSync(tr, '');
    await o.hook('uno', { hook_event_name: 'SessionStart', source: 'startup', transcript_path: tr });
    const t0 = Date.now();
    const line = e => fs.appendFileSync(tr, JSON.stringify(e) + '\n');
    // Un avance escrito ANTES de su herramienta, pero que llega al archivo DESPUÉS (Claude guarda en tandas).
    await o.hook('uno', { hook_event_name: 'UserPromptSubmit', prompt: 'cuenta' });
    await o.hook('uno', { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls' } });
    line({
      type: 'assistant',
      timestamp: new Date(t0 - 2000).toISOString(),
      message: {
        id: 'm1',
        model: 'claude-opus-5-5',
        content: [{ type: 'text', text: 'Voy a contar' }],
        usage: { input_tokens: 10, cache_read_input_tokens: 99990 }
      }
    });
    line({ type: 'user', timestamp: new Date().toISOString(), message: { content: '<bash-input>echo hola</bash-input>' } });
    line({
      type: 'user',
      timestamp: new Date().toISOString(),
      message: { content: '<bash-stdout>hola\nmundo</bash-stdout><bash-stderr></bash-stderr>' }
    });
    line({
      type: 'system',
      subtype: 'local_command',
      timestamp: new Date().toISOString(),
      content: '<command-name>/context</command-name><command-args></command-args>'
    });
    await waitFor(async () => (await o.robot('uno')).log.some(l => l.kind === 'shell' && l.slash), {
      what: 'los comandos en la conversación'
    });
    const log = (await o.robot('uno')).log;
    const i = k => log.findIndex(k);
    assert.ok(i(l => l.text === 'Voy a contar') < i(l => l.kind === 'tool'), 'el avance queda antes de su herramienta');
    assert.ok(log.some(l => l.kind === 'shell' && l.cmd && l.text === 'echo hola'));
    assert.ok(
      log.some(l => l.kind === 'shell' && !l.cmd && l.text === 'hola\nmundo'),
      'la salida conserva los saltos de línea'
    );
    let r = await o.robot('uno');
    assert.equal(r.ctx.window, 1000000, 'Opus 5 trabaja con 1 M de contexto');
    assert.equal(r.ctx.pct, 10);
    assert.equal(r.model, 'claude-opus-5-5', 'the view carries the model so the map can size the robot');
    // A failed tool result raises the ephemeral flag; the next successful one (or the user's own refusal) clears it.
    const result = (is_error, content = 'Exit code 1') =>
      line({
        type: 'user',
        timestamp: new Date().toISOString(),
        message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', is_error, content }] }
      });
    result(true);
    await waitFor(async () => (await o.robot('uno')).toolError === true, { what: 'the tool error flag' });
    result(false, 'ok');
    await waitFor(async () => (await o.robot('uno')).toolError === false, { what: 'the flag cleared by a good tool' });
    result(true, "The user doesn't want to proceed with this tool use.");
    result(true);
    await waitFor(async () => (await o.robot('uno')).toolError === true, { what: 'the flag again' });
    await o.hook('uno', { hook_event_name: 'Stop', last_assistant_message: 'listo' });
    assert.equal((await o.robot('uno')).toolError, false, 'the flag does not outlive the turn');
    line({ type: 'system', subtype: 'compact_boundary', compactMetadata: { preTokens: 100000, postTokens: 12000 } });
    await waitFor(async () => (await o.robot('uno')).ctx.tokens === 12000, { what: 'el contexto tras compactar' });
  } finally {
    await o.stop();
  }
});

// Dos robots con su transcript (uno con un subagente): cada mensaje con su usage, como lo guarda Claude.
async function spendOffice(env, perRobot, extra = {}) {
  const o = await startOffice({ maxRobots: 3, env: { OFFICE_SPEND_TICK_MS: '300', ...env }, ...extra });
  for (const [name, msgs] of Object.entries(perRobot)) {
    await o.api('POST', '/api/robots', { ...libre(name), account: msgs.account });
    const tr = path.join(o.base, `${name}.jsonl`);
    const at = new Date().toISOString();
    fs.writeFileSync(
      tr,
      msgs.main
        .map((t, i) =>
          JSON.stringify({
            type: 'assistant',
            timestamp: at,
            message: { id: `${name}-${i}`, usage: { input_tokens: t, output_tokens: 0 } }
          })
        )
        .join('\n') + '\n'
    );
    if (msgs.sub) {
      fs.mkdirSync(path.join(o.base, name, 'subagents'), { recursive: true });
      fs.writeFileSync(
        path.join(o.base, name, 'subagents', 'a.jsonl'),
        JSON.stringify({ type: 'assistant', timestamp: at, message: { id: `${name}-s`, usage: { output_tokens: msgs.sub } } }) + '\n'
      );
    }
    await o.hook(name, { hook_event_name: 'SessionStart', source: 'startup', session_id: `${name}-sesion`, transcript_path: tr });
  }
  return o;
}

test('gasto por robot: parte de la semana con subagentes y aviso único cuando se dispara en la última hora', async () => {
  const o = await spendOffice({}, { uno: { main: [1_000_000, 600_000], sub: 400_000 }, dos: { main: [500_000] } });
  try {
    await waitFor(async () => (await o.robot('uno')).spend?.week === 2_000_000, { what: 'el gasto de uno (con su subagente)' });
    const uno = await o.robot('uno'),
      dos = await o.robot('dos');
    assert.equal(uno.spend.officeWeek, 2_500_000);
    assert.equal(uno.spend.pct, 80);
    assert.equal(dos.spend.pct, 20);
    assert.equal(uno.spend.hot, 'hour', '2 M en la última hora es disparo');
    assert.equal(dos.spend.hot, null, 'la regla del 25 % espera a que la semana pase de 5 M');
    await sleep(900); // varias revisiones más: el aviso sale una sola vez
    const hits = (await o.robot('uno')).log.filter(l => /🔥 Se disparó: gastó 2,0 M tokens en la última hora/.test(l.text));
    assert.equal(hits.length, 1);
  } finally {
    await o.stop();
  }
});

test('gasto por robot: más de la cuarta parte de la semana también es disparo', async () => {
  const o = await spendOffice(
    { OFFICE_SPEND_HOUR_HOT: '1e12', OFFICE_SPEND_MIN_WEEK: '1000' },
    { uno: { main: [3000] }, dos: { main: [1000] }, tres: { main: [100] } }
  );
  try {
    await waitFor(async () => (await o.robot('tres')).spend?.officeWeek === 4100, { what: 'el gasto de la semana' });
    assert.equal((await o.robot('uno')).spend.hot, 'share');
    assert.equal((await o.robot('dos')).spend.pct, 24);
    assert.equal((await o.robot('dos')).spend.hot, null);
    assert.equal((await o.robot('tres')).spend.hot, null);
  } finally {
    await o.stop();
  }
});

test('empleado de la semana: cuenta desde que se renovó la cuota, corona con un fuego y con dos si también lidera la sesión de 5 h', async () => {
  const o = await startOffice({ maxRobots: 4, env: { OFFICE_SPEND_TICK_MS: '300' } });
  try {
    const H = 3600e3,
      t = Date.now();
    // La cuota semanal se renueva en 2 días (la semana empezó hace 5) y la sesión de 5 h termina en 1 h.
    fs.writeFileSync(path.join(o.data, 'config.json'), JSON.stringify({ quota: { weekEnd: t + 2 * 24 * H, sessionEnd: t + H } }));
    const write = (name, msgs) => {
      const tr = path.join(o.base, `${name}.jsonl`);
      fs.appendFileSync(
        tr,
        msgs
          .map(([tok, ago], i) =>
            JSON.stringify({
              type: 'assistant',
              timestamp: new Date(t - ago).toISOString(),
              message: { id: `${name}-${tok}-${ago}-${i}`, usage: { input_tokens: tok } }
            })
          )
          .join('\n') + '\n'
      );
      return tr;
    };
    const plan = { uno: [[2_000_000, 0]], dos: [[3_000_000, 6 * H]], tres: [[9_000_000, 6 * 24 * H]] }; // tres: antes de la renovación
    for (const [name, msgs] of Object.entries(plan)) {
      await o.api('POST', '/api/robots', libre(name));
      await o.hook(name, {
        hook_event_name: 'SessionStart',
        source: 'startup',
        session_id: `${name}-s`,
        transcript_path: write(name, msgs)
      });
    }
    await waitFor(async () => (await o.snapshot()).fame?.employee?.name === 'dos', { what: 'que dos sea el empleado de la semana' });
    let s = await o.snapshot();
    assert.equal(s.fame.employee.tokens, 3_000_000, 'lo de tres es de antes de que se renovara la cuota');
    assert.equal(s.fame.sessionTop.name, 'uno', 'lo de dos fue hace 6 h: fuera de la sesión de 5 h');
    assert.equal(s.fame.period.known, true);
    assert.equal(Date.parse(s.fame.period.from), t - 5 * 24 * H);
    const crown = n => s.robots.find(r => r.name === n).crown;
    assert.deepEqual([crown('uno'), crown('dos'), crown('tres')], [0, 1, 0]);
    // uno gasta 2 M más ahora: pasa a liderar la semana y la sesión → corona de dos fuegos.
    write('uno', [[2_000_000, 1000]]);
    await waitFor(async () => (await o.robot('uno')).crown === 2, { what: 'la corona de dos fuegos' });
    s = await o.snapshot();
    assert.equal(s.fame.employee.name, 'uno');
    assert.equal(crown('dos'), 0, 'dos pierde la corona');
  } finally {
    await o.stop();
  }
});

test('exportar conversación: .md limpio desde el transcript (avances, herramientas contadas, sin ruido) y desde el archivo', async () => {
  const o = await startOffice();
  try {
    await o.api('POST', '/api/robots', { ...libre('memo', 'Revisa el PR 42'), title: 'PR 42' });
    const tr = path.join(o.base, 'memo.jsonl');
    const t = Date.now(),
      at = k => new Date(t + k * 1000).toISOString();
    const L = [
      { type: 'user', timestamp: at(0), message: { content: 'Revisa el PR 42<system-reminder>ruido interno</system-reminder>' } },
      { type: 'assistant', timestamp: at(1), message: { id: 'a1', content: [{ type: 'text', text: 'Ahora reviso el diff.' }] } },
      { type: 'assistant', timestamp: at(1), message: { id: 'a1', content: [{ type: 'text', text: 'Ahora reviso el diff.' }] } }, // repetida al escribirse
      {
        type: 'assistant',
        timestamp: at(2),
        message: { id: 'a2', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'gh pr diff 42' } }] }
      },
      { type: 'user', timestamp: at(3), message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'diff secreto' }] } },
      { type: 'assistant', timestamp: at(4), message: { id: 'a3', content: [{ type: 'tool_use', id: 't2', name: 'Read', input: {} }] } },
      { type: 'assistant', timestamp: at(5), message: { id: 'a4', content: [{ type: 'text', text: 'Falta el **service**.' }] } },
      { type: 'user', timestamp: at(6), message: { content: '<bash-input>ls</bash-input>' } },
      { type: 'user', timestamp: at(7), message: { content: '<local-command-stdout>salida</local-command-stdout>' } },
      { type: 'user', isMeta: true, timestamp: at(8), message: { content: 'meta' } },
      { type: 'user', timestamp: at(9), message: { content: '[Oficina] Resultado del robot hijo: listo' } },
      { type: 'assistant', timestamp: at(10), message: { id: 'a5', content: [{ type: 'text', text: 'Integrado.' }] } }
    ];
    fs.writeFileSync(tr, L.map(x => JSON.stringify(x)).join('\n') + '\n');
    await o.hook('memo', { hook_event_name: 'SessionStart', source: 'startup', session_id: 'sesion-memo', transcript_path: tr });
    const ex = await o.api('POST', '/api/robots/memo/exportar');
    assert.equal(ex.status, 200);
    assert.equal(ex.body.fromLog, false);
    assert.ok(ex.body.path.startsWith(path.join(o.ws, 'docs', 'conversaciones-robots')));
    const md = fs.readFileSync(ex.body.path, 'utf8');
    assert.match(md, /^# Conversación de memo · PR 42/);
    assert.match(md, /claude --resume /);
    assert.match(md, /### 🧑 Tú · .*\n\nRevisa el PR 42\n/);
    assert.match(md, /#### 🤖 memo · avance · .*\n\nAhora reviso el diff\./, 'el texto antes de herramientas es avance');
    assert.match(md, /_… usó 2 herramientas …_/);
    assert.match(md, /### 🤖 memo · .*\n\nFalta el \*\*service\*\*\./, 'la respuesta antes de que le escribas es final');
    assert.match(md, /`! ls`/);
    assert.match(md, /### 🏢 Oficina/);
    assert.equal((md.match(/Ahora reviso el diff/g) || []).length, 1, 'sin duplicados');
    for (const ruido of ['ruido interno', 'diff secreto', 'salida', 'meta']) assert.ok(!md.includes(ruido), `sin «${ruido}»`);
    assert.equal(ex.body.messages, 6);
    // Se puede abrir como documento de la oficina.
    assert.equal((await o.api('GET', `/api/doc?path=${encodeURIComponent(ex.body.path)}`)).status, 200);
    // Del archivo: un robot sin transcript se exporta con lo que guardó la oficina y su resumen al final.
    await o.api('POST', '/api/robots', libre('viejo'));
    const trv = path.join(o.base, 'viejo.jsonl');
    fs.writeFileSync(
      trv,
      JSON.stringify({
        type: 'assistant',
        timestamp: new Date().toISOString(),
        message: { id: 'v1', content: [{ type: 'text', text: 'Hecho: revisé todo.' }] }
      }) + '\n'
    );
    await o.hook('viejo', { hook_event_name: 'SessionStart', source: 'startup', session_id: 'sesion-viejo', transcript_path: trv });
    await turn(o, 'viejo', 'hola', 'Hecho: revisé todo.');
    await waitFor(async () => (await o.robot('viejo')).log.some(l => l.kind === 'agent'), { what: 'su mensaje en la conversación' });
    await o.api('POST', '/api/robots/viejo/despedir-con-resumen');
    await o.hook('viejo', { hook_event_name: 'Stop', last_assistant_message: 'Revisé todo; no queda nada.' });
    await waitFor(async () => !(await o.robot('viejo')), { what: 'que se vaya con su resumen' });
    fs.rmSync(trv); // el transcript ya no está: se usa lo que guardó la oficina
    const id = (await o.api('GET', '/api/despedidos?all=1')).body.recent.find(a => a.name === 'viejo').id;
    const ex2 = await o.api('POST', `/api/despedidos/${id}/exportar`);
    assert.equal(ex2.status, 200);
    assert.equal(ex2.body.fromLog, true);
    const md2 = fs.readFileSync(ex2.body.path, 'utf8');
    assert.match(md2, /Hecho: revisé todo\./);
    assert.match(md2, /## Su resumen al irse \(lo escribió el robot\)/);
    // Un robot sin conversación no deja un archivo vacío.
    await o.api('POST', '/api/robots', libre('mudo'));
    assert.equal((await o.api('POST', '/api/robots/mudo/exportar')).status, 409);
  } finally {
    await o.stop();
  }
});

test('la página: /app.js une web/app/*.js en orden, dentro de una sola función y con sintaxis válida', async () => {
  const o = await startOffice();
  try {
    const res = await fetch(`${o.url}/app.js`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /javascript/);
    const js = await res.text();
    const vm = await import('node:vm');
    assert.doesNotThrow(() => new vm.Script(js, { filename: 'app.js' }), 'el armado tiene sintaxis válida');
    const dir = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'web', 'app');
    const parts = fs
      .readdirSync(dir)
      .filter(f => f.endsWith('.js'))
      .sort();
    assert.ok(parts.length > 1);
    const body = parts.map(f => fs.readFileSync(path.join(dir, f), 'utf8')).join('');
    assert.ok(js.includes(`(() => {\n${body}})();\n`), 'las partes van completas, en orden y envueltas');
    // Cada parte termina en salto de línea: si no, la última línea de una se pegaría a la primera de la siguiente.
    for (const f of parts) assert.ok(fs.readFileSync(path.join(dir, f), 'utf8').endsWith('\n'), `${f} termina en salto de línea`);
  } finally {
    await o.stop();
  }
});

test('tiempo esperándote: suma la espera al responder y al despedir, por robot, tipo y permiso', async () => {
  const hace = min => new Date(Date.now() - min * 60e3).toISOString();
  const o = await startOffice({
    robots: [
      { name: 'uno', state: 'input', inputAt: hace(10), inputKind: 'permiso', inputPerm: 'Bash: git push' },
      { name: 'dos', idx: 1, state: 'input', inputAt: hace(5), inputKind: 'respuesta' }
    ]
  });
  try {
    await o.hook('uno', { hook_event_name: 'UserPromptSubmit', prompt: 'dale' });
    await o.api('DELETE', '/api/robots/dos');
    const hoy = new Date().toLocaleDateString('sv');
    let w;
    await waitFor(
      async () => {
        w = (await o.snapshot()).config.stats.waits.find(x => x.day === hoy);
        return w.total >= 14 * 60e3;
      },
      { what: 'que se sumen las dos esperas' }
    );
    const s = (await o.snapshot()).config.stats.waits;
    assert.equal(s.length, 7, 'siete días');
    assert.ok(Math.abs(w.by.uno - 10 * 60e3) < 5000 && Math.abs(w.by.dos - 5 * 60e3) < 5000, JSON.stringify(w.by));
    assert.ok(w.kinds.permiso >= 10 * 60e3 - 5000 && w.kinds.respuesta >= 5 * 60e3 - 5000);
    assert.equal(w.perms['Bash: git push'].n, 1);
    // Un robot que vuelve a esperar y se le responde enseguida (menos de 3 s) no suma.
    await o.hook('uno', { hook_event_name: 'Stop', last_assistant_message: '¿Sigo?' });
    await o.hook('uno', { hook_event_name: 'UserPromptSubmit', prompt: 'sí' });
    await sleep(300);
    assert.equal((await o.snapshot()).config.stats.waits.find(x => x.day === hoy).total, w.total);
  } finally {
    await o.stop();
  }
});

test('salas: el avance cuenta a los que entregaron (también despedidos) y tus notas del tablero no llegan a los robots', async () => {
  const o = await startOffice({ maxRobots: 5, env: { OFFICE_RESULT_DEBOUNCE_MS: '300' } });
  try {
    await o.api('POST', '/api/robots', libre('jefe'));
    await turn(o, 'jefe', 'arranca', 'Pido robots');
    const req = await o.api('POST', '/api/robots/jefe/encargos', {
      encargos: [
        { titulo: 'Uno', encargo: 'a' },
        { titulo: 'Dos', encargo: 'b' }
      ]
    });
    const ok = await o.api('POST', `/api/robots/jefe/encargos/${req.body.id}`, { decision: 'approve' });
    const [k1] = ok.body.launched,
      id = ok.body.sala;
    const sala = async () => (await o.snapshot()).salas.find(x => x.id === id);
    const prog = async () => (await sala()).roster.filter(e => !e.owner && e.delivered).length;
    assert.equal(await prog(), 0);
    await turn(o, k1, 'encargo', 'Hecho UNO');
    await waitFor(async () => (await prog()) === 1, { what: 'que cuente al que entregó' });
    await o.api('POST', `/api/salas/${id}/despedir-equipo`);
    await waitFor(async () => !(await o.snapshot()).robots.some(r => r.name === k1), { what: 'que se vaya' });
    assert.equal(await prog(), 1, 'despedido, sigue contando como entregado');
    // Notas: se guardan, tope de 4, se quitan; no tocan el hilo ni le escriben a nadie.
    const calls = o.claudeCalls().length,
      hilo = (await sala()).thread.length;
    for (const t of ['revisar el PR', 'llamar a QA', 'tres', 'cuatro'])
      assert.equal((await o.api('POST', `/api/salas/${id}/notas`, { text: t })).status, 201);
    assert.equal((await o.api('POST', `/api/salas/${id}/notas`, { text: 'quinta' })).status, 409);
    assert.equal((await o.api('POST', `/api/salas/${id}/notas`, { text: '  ' })).status, 400);
    let s = await sala();
    assert.deepEqual(
      s.notes.map(n => n.text),
      ['revisar el PR', 'llamar a QA', 'tres', 'cuatro']
    );
    assert.equal((await o.api('DELETE', `/api/salas/${id}/notas/${s.notes[0].id}`)).status, 200);
    s = await sala();
    assert.deepEqual(
      s.notes.map(n => n.text),
      ['llamar a QA', 'tres', 'cuatro']
    );
    assert.equal(s.thread.length, hilo, 'las notas no van al hilo');
    assert.equal(o.claudeCalls().length, calls, 'ni se le escriben a los robots');
  } finally {
    await o.stop();
  }
});

test('mantenimiento: repo del robot, salud, limpieza a la Papelera (sin perder sesiones), respaldo y horas', async () => {
  const viejo = '2020-01-01',
    hoy = new Date().toISOString().slice(0, 10);
  const ses = JSON.stringify({
    at: `${viejo}T10:00:00Z`,
    robot: 'x',
    hook_event_name: 'SessionStart',
    session_id: 'ses-vieja',
    transcript_path: '/no/existe.jsonl'
  });
  const o = await startOffice({
    env: { OFFICE_HOURS_TICK_MS: '200' },
    files: { [`events-${viejo}.jsonl`]: ses + '\n{"hook_event_name":"Stop"}\n' }
  });
  try {
    fs.mkdirSync(path.join(o.ws, 'nr-orders', '.git'), { recursive: true });
    fs.mkdirSync(path.join(o.ws, 'worktrees', 'T-1', 'nr-kit'), { recursive: true });
    const viejoT = new Date('2020-01-02');
    fs.mkdirSync(path.join(o.data, 'conversaciones'), { recursive: true });
    fs.writeFileSync(path.join(o.data, 'conversaciones', 'fantasma.json'), '{}');
    fs.utimesSync(path.join(o.data, 'conversaciones', 'fantasma.json'), viejoT, viejoT);
    await o.api('POST', '/api/robots', libre('uno'));
    // 2 · repo: por la carpeta de su consola y, si edita, por el archivo (también en worktrees/<tarea>/<repo>).
    await o.hook('uno', { hook_event_name: 'UserPromptSubmit', prompt: 'x', cwd: path.join(o.ws, 'nr-orders', 'internal') });
    assert.equal((await o.robot('uno')).repo, 'nr-orders');
    await o.hook('uno', {
      hook_event_name: 'PreToolUse',
      tool_name: 'Edit',
      tool_use_id: 'e1',
      tool_input: { file_path: path.join(o.ws, 'worktrees', 'T-1', 'nr-kit', 'a.go') },
      cwd: o.ws
    });
    assert.equal((await o.robot('uno')).repo, 'nr-kit');
    await o.hook('uno', {
      hook_event_name: 'PreToolUse',
      tool_name: 'Read',
      tool_use_id: 'r1',
      tool_input: { file_path: '/etc/hosts' },
      cwd: '/tmp'
    });
    assert.equal((await o.robot('uno')).repo, 'nr-kit', 'fuera del workspace no lo cambia');
    // 3 · salud
    const h = (await o.api('GET', '/api/salud')).body;
    assert.ok(
      h.checks.some(c => c.label === 'Sesión de tmux' && c.ok),
      JSON.stringify(h.checks)
    );
    assert.ok(h.robots.some(r => r.name === 'uno' && r.console));
    const kinds = h.candidates.map(c => c.kind).sort();
    assert.deepEqual(kinds, ['conversaciones', 'eventos'], 'solo lo viejo y suelto, nunca lo de hoy');
    // 4 · limpieza: va a la Papelera y el SessionStart queda en sesiones.jsonl
    const c = (await o.api('POST', '/api/limpieza', { run: true, days: 7 })).body;
    assert.equal(c.moved, 2, JSON.stringify(c));
    assert.ok(!fs.existsSync(path.join(o.data, `events-${viejo}.jsonl`)) && fs.existsSync(path.join(o.data, `events-${hoy}.jsonl`)));
    assert.match(fs.readFileSync(path.join(o.data, 'sesiones.jsonl'), 'utf8'), /ses-vieja/);
    assert.ok(fs.readdirSync(path.join(o.base, 'papelera')).some(f => f.startsWith(`oficina-events-${viejo}`)));
    assert.equal((await o.api('POST', '/api/limpieza', { days: 14, auto: true })).body.clean.auto, true);
    // 7 · respaldo: exporta y, al importar, suma sin duplicar; las rutinas llegan en pausa.
    await o.api('POST', '/api/config', { name: 'Mi oficina' });
    await o.api('POST', '/api/favorites', { name: 'Review', kind: 'libre', text: 'revisa' });
    const bk = await (await fetch(`${o.url}/api/respaldo`)).json();
    assert.equal(bk.app, 'agent-office');
    assert.equal(bk.office.name, 'Mi oficina');
    assert.equal(bk.favorites.length, 1);
    bk.routines = [
      {
        id: 'r-importada',
        type: 'watch',
        name: 'Vigilar',
        source: { scope: 'repo', repo: 'nr-orders', query: '' },
        schedule: { mode: 'every', everyMin: 30 }
      }
    ];
    bk.office.name = 'Otra';
    bk.looks = { uno: { look: { ant: 1, visor: 2, acc: 3 }, color: 5 } };
    const imp = (await o.api('POST', '/api/respaldo', { data: bk, parts: ['routines', 'favorites', 'looks'] })).body;
    assert.deepEqual([imp.routines, imp.favorites, imp.looks, imp.office], [1, 0, 1, false]);
    const snap = await o.snapshot();
    assert.equal(snap.routines.find(r => r.id === 'r-importada').paused, true);
    assert.equal(snap.config.name, 'Mi oficina', 'sin «office» no cambia el nombre');
    assert.deepEqual((await o.robot('uno')).look, { ant: 1, visor: 2, acc: 3 });
    assert.equal((await o.api('POST', '/api/respaldo', { data: { app: 'otra' } })).status, 400);
    // 6 · horas: anota mientras hay robots trabajando; apagado, deja de anotar.
    await waitFor(async () => (await o.snapshot()).config.stats.hours.w.some(n => n > 0) || (await sleep(300), false), {
      what: 'que anote horas'
    });
    await o.api('POST', '/api/config', { hoursOn: false });
    const off = (await o.snapshot()).config.stats.hours;
    assert.equal(off.on, false);
  } finally {
    await o.stop();
  }
});

test('en espera: una shell o un Monitor de fondo lo dejan en espera hasta que llega su aviso de fin', async () => {
  const o = await startOffice();
  try {
    await o.api('POST', '/api/robots', libre('uno'));
    await o.hook('uno', { hook_event_name: 'UserPromptSubmit', prompt: 'vigila el CI' });
    await o.hook('uno', {
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_use_id: 'toolu_shell',
      tool_input: { command: 'until gh run view 1; do sleep 30; done', description: 'Esperar el CI de nr-qa', run_in_background: true }
    });
    await o.hook('uno', {
      hook_event_name: 'PreToolUse',
      tool_name: 'Monitor',
      tool_use_id: 'toolu_mon',
      tool_input: { description: 'Estado cada 10 min', command: 'x', timeout_ms: 1800000 }
    });
    await o.hook('uno', { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'toolu_normal', tool_input: { command: 'ls' } });
    await o.hook('uno', { hook_event_name: 'Stop', last_assistant_message: 'Lo dejo vigilando.' });
    let r = await o.robot('uno');
    assert.equal(r.state, 'done');
    assert.deepEqual(
      r.bg.map(e => [e.kind, e.what]),
      [
        ['shell', 'Esperar el CI de nr-qa'],
        ['monitor', 'Estado cada 10 min']
      ]
    );
    const aviso = (id, status, extra = '') =>
      `<task-notification>\n<task-id>b1</task-id>\n${id ? `<tool-use-id>${id}</tool-use-id>\n` : ''}${status ? `<status>${status}</status>\n` : ''}<summary>x</summary>${extra}\n</task-notification>`;
    // Un evento intermedio del Monitor (sin tool-use-id) no lo saca de la espera.
    await o.hook('uno', { hook_event_name: 'UserPromptSubmit', prompt: aviso(null, null, '<event>11:13 pendiente</event>') });
    await o.hook('uno', { hook_event_name: 'Stop', last_assistant_message: 'Sigue pendiente.' });
    assert.equal((await o.robot('uno')).bg.length, 2);
    await o.hook('uno', { hook_event_name: 'UserPromptSubmit', prompt: aviso('toolu_shell', 'completed') });
    await o.hook('uno', { hook_event_name: 'Stop', last_assistant_message: 'El CI pasó.' });
    r = await o.robot('uno');
    assert.deepEqual(
      r.bg.map(e => e.kind),
      ['monitor']
    );
    await o.hook('uno', { hook_event_name: 'UserPromptSubmit', prompt: aviso('toolu_mon', 'killed') });
    assert.deepEqual((await o.robot('uno')).bg, [], 'con todo terminado vuelve a quedar LISTO al cerrar el turno');
    // Despertador de /loop: se va cuando suena (le llega su prompt); una sesión nueva limpia lo de antes.
    await o.hook('uno', {
      hook_event_name: 'PreToolUse',
      tool_name: 'ScheduleWakeup',
      tool_use_id: 'toolu_w',
      tool_input: { delaySeconds: 600, reason: 'revisar el deploy' }
    });
    assert.equal((await o.robot('uno')).bg[0].kind, 'despertador');
    await o.hook('uno', { hook_event_name: 'UserPromptSubmit', prompt: '/loop revisa el deploy' });
    assert.deepEqual((await o.robot('uno')).bg, []);
    await o.hook('uno', {
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_use_id: 'toolu_s2',
      tool_input: { command: 'sleep 999', run_in_background: true }
    });
    await o.hook('uno', { hook_event_name: 'SessionStart', source: 'clear', session_id: 'nueva' });
    assert.deepEqual((await o.robot('uno')).bg, []);
  } finally {
    await o.stop();
  }
});

test('en espera tras reiniciar: lo de fondo lanzado antes se reconstruye desde el transcript', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-')),
    tr = path.join(dir, 's.jsonl'),
    at = new Date().toISOString();
  const tu = (id, name, input) =>
    JSON.stringify({ type: 'assistant', timestamp: at, message: { id: 'm' + id, content: [{ type: 'tool_use', id, name, input }] } });
  const aviso = id =>
    JSON.stringify({
      type: 'user',
      timestamp: at,
      message: {
        role: 'user',
        content: `<task-notification>\n<tool-use-id>${id}</tool-use-id>\n<status>completed</status>\n</task-notification>`
      }
    });
  fs.writeFileSync(
    tr,
    [
      tu('t1', 'Bash', { command: 'gh pr checks 502 --watch', description: 'Wait for PR 502 CI', run_in_background: true }),
      tu('t2', 'Bash', { command: 'sleep 9', description: 'Ya terminó', run_in_background: true }),
      aviso('t2'),
      JSON.stringify({
        type: 'assistant',
        timestamp: '2020-01-01T00:00:00Z',
        message: { id: 'viejo', content: [{ type: 'tool_use', id: 't0', name: 'Bash', input: { command: 'x', run_in_background: true } }] }
      })
    ].join('\n') + '\n'
  );
  const o = await startOffice({ robots: [{ name: 'vigia', state: 'done', transcript: tr }] });
  try {
    const r = await o.robot('vigia');
    assert.deepEqual(
      r.bg.map(e => e.what),
      ['Wait for PR 502 CI'],
      'la terminada y la vencida (de 2020) no cuentan'
    );
  } finally {
    await o.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('en espera: el aviso de fin que llega a mitad de turno (entrada interna del transcript) también cuenta', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-')),
    tr = path.join(dir, 's.jsonl'),
    at = new Date().toISOString();
  fs.writeFileSync(
    tr,
    [
      JSON.stringify({
        type: 'assistant',
        timestamp: at,
        message: {
          id: 'm1',
          content: [
            { type: 'tool_use', id: 't9', name: 'Bash', input: { command: 'x', description: 'Esperar CI', run_in_background: true } }
          ]
        }
      }),
      JSON.stringify({
        type: 'attachment',
        timestamp: at,
        attachment: {
          type: 'queued_command',
          prompt:
            '<task-notification>\n<task-id>b9</task-id>\n<tool-use-id>t9</tool-use-id>\n<status>completed</status>\n</task-notification>'
        }
      })
    ].join('\n') + '\n'
  );
  const o = await startOffice({ robots: [{ name: 'vigia', state: 'done', transcript: tr }] });
  try {
    assert.deepEqual((await o.robot('vigia')).bg, []);
  } finally {
    await o.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('en espera: una shell de fondo que murió sin aviso (nadie tiene abierta su salida) deja de contar', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-')),
    tr = path.join(dir, 's.jsonl'),
    at = new Date(Date.now() - 5 * 60e3).toISOString();
  const viva = path.join(dir, 'viva.output'),
    muerta = path.join(dir, 'muerta.output');
  fs.writeFileSync(muerta, '');
  const { spawn } = await import('node:child_process');
  const p = spawn('sh', ['-c', `exec sleep 60 > '${viva}'`], { stdio: 'ignore' });
  await sleep(300);
  const tu = (id, d) =>
    JSON.stringify({
      type: 'assistant',
      timestamp: at,
      message: {
        id: 'm' + id,
        content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'x', description: d, run_in_background: true } }]
      }
    });
  const res = (id, f) =>
    JSON.stringify({
      type: 'user',
      timestamp: at,
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: id,
            content: `Command running in background with ID: b${id}. Output is being written to: ${f}. You will be notified when it completes.`
          }
        ]
      }
    });
  fs.writeFileSync(tr, [tu('t1', 'Viva'), res('t1', viva), tu('t2', 'Muerta'), res('t2', muerta)].join('\n') + '\n');
  const o = await startOffice({ robots: [{ name: 'vigia', state: 'done', transcript: tr }], env: { OFFICE_BG_CHECK_MS: '500' } });
  try {
    await waitFor(async () => (await o.robot('vigia')).bg.length === 1, { what: 'que descarte la muerta' });
    assert.deepEqual(
      (await o.robot('vigia')).bg.map(e => e.what),
      ['Viva']
    );
  } finally {
    p.kill();
    await o.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Transcript con un mensaje de Claude que reporta mucho contexto (y, si se pide, un despertador en segundo plano).
function heavyTranscript(dir, name, tokens, wake) {
  const file = path.join(dir, `${name}.jsonl`),
    at = new Date().toISOString();
  const content = [
    { type: 'text', text: 'trabajando' },
    ...(wake ? [{ type: 'tool_use', id: 'w1', name: 'ScheduleWakeup', input: { delaySeconds: 3000, reason: 'revisar el CI' } }] : [])
  ];
  fs.writeFileSync(
    file,
    JSON.stringify({
      type: 'assistant',
      timestamp: at,
      message: { id: `m-${name}`, model: 'claude-sonnet-5-5', usage: { input_tokens: 10, cache_read_input_tokens: tokens }, content }
    }) + '\n'
  );
  return file;
}

test('relevo por contexto: oferta, «seguir así» y relevo manual de punta a punta', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'office-relevo-'));
  const o = await startOffice({
    env: { OFFICE_RELEVO_TICK_MS: '300' },
    maxRobots: 4,
    robots: [
      { name: 'pesado', idx: 0, title: 'PR 7', note: 'espera a Ana', transcript: heavyTranscript(dir, 'pesado', 320000) },
      { name: 'terco', idx: 1, transcript: heavyTranscript(dir, 'terco', 320000) },
      { name: 'ligero', idx: 2, transcript: heavyTranscript(dir, 'ligero', 90000) }
    ]
  });
  try {
    const offer = await waitFor(async () => (await o.robot('pesado'))?.relevo, { what: 'la oferta de relevo' });
    assert.ok(offer.tokens >= 300000);
    assert.equal((await o.robot('ligero')).relevo, null, 'con poco contexto no se ofrece');
    // «Seguir así»: descarta la oferta y no vuelve a salir.
    assert.equal((await o.api('POST', '/api/robots/terco/seguir-sin-relevo')).status, 200);
    await sleep(900);
    assert.equal((await o.robot('terco')).relevo, null);
    // Relevo: pide su resumen y, al recibirlo, se va y entra otro con su mismo nombre, título y nota.
    const oldSession = (await o.robot('pesado')).sessionId;
    assert.equal((await o.api('POST', '/api/robots/pesado/relevar')).status, 200);
    assert.equal((await o.api('POST', '/api/robots/pesado/relevar')).status, 409, 'ya está escribiendo su relevo');
    assert.equal((await o.robot('pesado')).relevoPending, true);
    await o.hook('pesado', {
      hook_event_name: 'Stop',
      last_assistant_message: '## Relevo\n- Falta mergear el PR 7.\n- Esperaba el CI: relánzalo con gh run watch.'
    });
    const call = await waitFor(() => o.claudeCalls().find(c => c.includes('relevo por contexto')), {
      what: 'la llamada del robot de relevo'
    });
    assert.match(call, /Falta mergear el PR 7/);
    const nuevo = await waitFor(
      async () => {
        const r = await o.robot('pesado');
        return r && r.sessionId !== oldSession ? r : null;
      },
      { what: 'el robot nuevo con el mismo nombre' }
    );
    assert.equal(nuevo.title, 'PR 7');
    assert.equal(nuevo.note, 'espera a Ana');
    assert.equal(nuevo.relevoPending, false);
    const arch = (await o.api('GET', '/api/despedidos?all=1')).body.recent;
    assert.equal(arch[0].name, 'pesado');
    assert.equal(arch.length, 1);
  } finally {
    await o.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('relevo por contexto: en espera con más de 150 k se releva solo', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'office-relevo-'));
  const o = await startOffice({
    env: { OFFICE_RELEVO_TICK_MS: '300', OFFICE_RELEVO_ESPERA_MIN: '0' },
    robots: [{ name: 'espera', idx: 0, transcript: heavyTranscript(dir, 'espera', 200000, true) }]
  });
  try {
    await waitFor(async () => (await o.robot('espera'))?.relevoPending, { what: 'que la oficina pida el relevo' });
    await o.hook('espera', { hook_event_name: 'Stop', last_assistant_message: 'Esperaba el CI del PR 9.' });
    await waitFor(() => o.claudeCalls().find(c => c.includes('Esperaba el CI del PR 9')), { what: 'el robot de relevo' });
  } finally {
    await o.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('rutina sin cambios: el robot de rutina que no cambió nada se da de baja solo; con cambios o si le escribes, se queda', async () => {
  const o = await startOffice({ maxRobots: 4, env: { OFFICE_NO_CHANGE_GRACE_MS: '300' } });
  try {
    const stop = (n, m) => o.hook(n, { hook_event_name: 'Stop', last_assistant_message: m });
    for (const n of ['quieto', 'cambia', 'charla', 'libre'])
      await o.api('POST', '/api/robots', { ...libre(n), ...(n === 'libre' ? {} : { routine: 'rt-x', leaveWhenDone: true }) });
    for (const n of ['quieto', 'cambia', 'charla', 'libre'])
      await o.hook(n, { hook_event_name: 'UserPromptSubmit', prompt: 'revisa los PRs' });
    // Leer y escribir su memoria no es un cambio; comentar un PR sí.
    await o.hook('quieto', { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'gh pr list -R a/b' } });
    await o.hook('quieto', {
      hook_event_name: 'PreToolUse',
      tool_name: 'Edit',
      tool_input: { file_path: path.join(o.data, 'routines/rt-x/memoria.md') }
    });
    await o.hook('cambia', {
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'gh pr comment 3 -R a/b -b "listo"' }
    });
    await o.hook('charla', { hook_event_name: 'UserPromptSubmit', prompt: 'y el otro PR?' });
    for (const n of ['quieto', 'cambia', 'charla', 'libre']) await stop(n, 'Nada nuevo que revisar.');
    await waitFor(async () => !(await o.snapshot()).robots.some(r => r.name === 'quieto'), { what: 'que se vaya el robot sin cambios' });
    await sleep(600);
    const names = (await o.snapshot()).robots.map(r => r.name).sort();
    assert.deepEqual(names, ['cambia', 'charla', 'libre']);
  } finally {
    await o.stop();
  }
});

test('cambios: archivos que tocó el robot con su estado en git, otros cambios del repo y archivos ajenos rechazados', async () => {
  const o = await startOffice({ env: { OFFICE_EDITOR: '/usr/bin/true' } });
  try {
    const repo = path.join(o.ws, 'svc');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    const g = (...a) => execFileSync('git', ['-C', repo, ...a], { stdio: 'pipe' });
    g('init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(repo, 'src/a.go'), 'uno\ndos\n');
    fs.writeFileSync(path.join(repo, 'listo.md'), 'x\n');
    g('add', '.');
    g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'base');
    await o.api('POST', '/api/robots', libre('dev'));
    const edit = (tool, f) => o.hook('dev', { hook_event_name: 'PostToolUse', tool_name: tool, cwd: repo, tool_input: { file_path: f } });
    fs.writeFileSync(path.join(repo, 'src/a.go'), 'uno\ntres\ncuatro\n');
    await edit('Edit', path.join(repo, 'src/a.go'));
    fs.writeFileSync(path.join(repo, 'src/b.go'), 'nuevo\n');
    await edit('Write', path.join(repo, 'src/b.go'));
    await edit('Edit', path.join(repo, 'listo.md')); // tocado pero sin cambio pendiente
    fs.writeFileSync(path.join(repo, 'sed.txt'), 'por fuera\n'); // cambio que no pasó por Edit/Write
    await waitFor(async () => (await o.snapshot()).robots.find(r => r.name === 'dev')?.files === 3, { what: 'que cuente 3 archivos' });
    const c = (await o.api('GET', '/api/robots/dev/cambios')).body;
    assert.equal(c.repos.length, 1);
    const r = c.repos[0];
    assert.equal(r.branch, 'main');
    assert.deepEqual(
      r.files.map(f => [f.shown, f.status, f.add, f.del]),
      [
        ['listo.md', 'sin cambios pendientes', null, null],
        ['src/b.go', 'nuevo', 1, null],
        ['src/a.go', 'modificado', 2, 1]
      ]
    );
    assert.deepEqual(
      r.others.map(f => f.shown),
      ['sed.txt']
    );
    assert.equal(r.pending, 3);
    assert.equal((await o.api('POST', '/api/robots/dev/cambios-abrir', { path: path.join(repo, 'src/a.go') })).body.mode, 'diff');
    assert.equal((await o.api('POST', '/api/robots/dev/cambios-abrir', { path: path.join(repo, 'src/b.go') })).body.mode, 'archivo');
    assert.equal((await o.api('POST', '/api/robots/dev/cambios-abrir', { path: '/etc/hosts' })).status, 403);
  } finally {
    await o.stop();
  }
});

test('visor de cambios: diff de un archivo, commits del robot, un commit, y rechazo de lo ajeno (../, symlink, hash inválido)', async () => {
  const o = await startOffice();
  try {
    const repo = path.join(o.ws, 'svc');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    const g = (...a) => execFileSync('git', ['-C', repo, '-c', 'user.email=t@t', '-c', 'user.name=Tester', ...a], { stdio: 'pipe' }).toString();
    g('init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(repo, 'src/a.go'), 'uno\ndos\ntres\n');
    fs.writeFileSync(path.join(repo, 'src/c.go'), 'viejo\n');
    fs.writeFileSync(path.join(repo, 'secret.txt'), 'no es del robot\n');
    g('add', '.');
    g('commit', '-qm', 'base');
    await sleep(1200); // commits are dated to the second: «base» must be older than the robot, and the robot's commit newer
    await o.api('POST', '/api/robots', libre('dev'));
    await sleep(1200);
    const edit = (tool, f) => o.hook('dev', { hook_event_name: 'PostToolUse', tool_name: tool, cwd: repo, tool_input: { file_path: f } });
    // committed by the robot
    fs.writeFileSync(path.join(repo, 'src/c.go'), 'nuevo\n');
    await edit('Edit', path.join(repo, 'src/c.go'));
    g('commit', '-qam', 'Update c');
    const hash = g('rev-parse', 'HEAD').trim();
    // pending: modified, new, markdown
    fs.writeFileSync(path.join(repo, 'src/a.go'), 'uno\nDOS\ntres\n');
    await edit('Edit', path.join(repo, 'src/a.go'));
    fs.writeFileSync(path.join(repo, 'src/b.go'), 'x\ny\n');
    await edit('Write', path.join(repo, 'src/b.go'));
    fs.writeFileSync(path.join(repo, 'NOTES.md'), '# Hola\n');
    await edit('Write', path.join(repo, 'NOTES.md'));
    // a symlink inside the repo that points outside the workspace
    const outside = path.join(o.base, 'afuera.txt');
    fs.writeFileSync(outside, 'fuera\n');
    fs.symlinkSync(outside, path.join(repo, 'link.txt'));
    await edit('Write', path.join(repo, 'link.txt'));
    await waitFor(async () => (await o.snapshot()).robots.find(r => r.name === 'dev')?.files === 5, { what: 'que cuente 5 archivos' });

    const ov = (await o.api('GET', '/api/cambios')).body;
    assert.equal(ov.owners.length, 1);
    const r0 = ov.owners[0].repos[0];
    assert.equal(r0.modes.pend.files.find(f => f.shown === 'src/a.go').status, 'modificado');
    assert.deepEqual(
      r0.modes.last.commits.map(c => c.subject),
      ['Update c'],
      'only the robot\'s commit (base is older)'
    );

    const q = (action, params) => o.api('GET', `/api/cambios/${action}?${new URLSearchParams(params)}`);
    const d1 = (await q('diff', { path: path.join(repo, 'src/a.go'), owner: 'dev' })).body;
    assert.equal(d1.source, 'pending');
    assert.match(d1.text, /^-dos$/m);
    assert.match(d1.text, /^\+DOS$/m);
    assert.equal(d1.newTotal, 3);
    const d2 = (await q('diff', { path: path.join(repo, 'src/b.go'), owner: 'dev' })).body;
    assert.equal(d2.status, 'nuevo');
    assert.match(d2.text, /^@@ -0,0 \+1,2 @@/);
    assert.match(d2.text, /^\+y$/m);
    const d3 = (await q('diff', { path: path.join(repo, 'src/c.go'), owner: 'dev' })).body;
    assert.equal(d3.source, 'commit', 'nothing pending: the diff of the robot\'s last commit');
    assert.equal(d3.commit.subject, 'Update c');
    assert.match(d3.text, /^-viejo$/m);
    assert.equal((await q('diff', { path: path.join(repo, 'src/c.go'), owner: 'dev', commit: hash })).body.rev, hash);
    assert.equal((await q('file', { path: path.join(repo, 'src/a.go') })).body.text, 'uno\nDOS\ntres\n');
    assert.equal((await q('file', { path: path.join(repo, 'src/c.go'), commit: hash })).body.text, 'nuevo\n');
    // the whole commit
    const cm = (await q('commit', { repo, commit: hash })).body;
    assert.equal(cm.subject, 'Update c');
    assert.equal(cm.author, 'Tester');
    assert.deepEqual(cm.files, [{ rel: 'src/c.go', add: 1, del: 1 }]);
    assert.match(cm.text, /^\+nuevo$/m);
    const lg = (await q('log', { owner: 'dev' })).body;
    assert.equal(lg.repos[0].commits.length, 1);

    // rejected: outside the lists, «..», symlink to the outside, .git, invalid hash, relative path, unknown repo
    assert.equal((await q('diff', { path: '/etc/hosts' })).status, 403);
    assert.equal((await q('diff', { path: path.join(repo, 'src/../../../../../etc/hosts') })).status, 403);
    assert.equal((await q('file', { path: path.join(repo, 'link.txt') })).status, 403, 'a symlink to the outside is resolved and refused');
    assert.equal((await q('file', { path: path.join(repo, '.git/config') })).status, 403);
    assert.equal((await q('diff', { path: 'src/a.go' })).status, 403);
    assert.equal((await q('commit', { repo, commit: 'zzzzzzz' })).status, 400);
    assert.equal((await q('commit', { repo, commit: '--output=/tmp/x' })).status, 400);
    assert.equal((await q('diff', { path: path.join(repo, 'src/a.go'), commit: 'abc' })).status, 400);
    assert.equal((await q('commit', { repo: '/etc', commit: hash })).status, 403);
    assert.equal((await q('commit', { repo: o.ws, commit: hash })).status, 403, 'the workspace folder is not a repo of the lists');
    assert.equal((await q('commit', { repo, commit: '0123456789abcdef' })).status, 404);
    // «Contra main» base: only a hex hash that is an ancestor of HEAD; never a free ref or an option
    const p = path.join(repo, 'src/a.go');
    const first = g('rev-list', '--max-parents=0', 'HEAD').trim();
    assert.equal((await q('diff', { path: p, owner: 'dev', base: 'HEAD~1' })).status, 400);
    assert.equal((await q('diff', { path: p, owner: 'dev', base: '--output=/tmp/x' })).status, 400);
    assert.equal((await q('diff', { path: p, owner: 'dev', base: 'main' })).status, 400);
    assert.equal((await q('diff', { path: p, owner: 'dev', base: '0123456789abcdef' })).status, 400, 'a hash that is not in the repo');
    const db = (await q('diff', { path: p, owner: 'dev', base: first })).body;
    assert.equal(db.source, 'base');
    assert.match(db.text, /^\+DOS$/m);
    assert.equal(db.baseRev, first.slice(0, 8));
    // in the repo but not in the robot's list: allowed (inside its git root), as the block's «otros cambios»
    assert.equal((await q('diff', { path: path.join(repo, 'secret.txt') })).status, 200);
    assert.equal((await o.api('POST', '/api/cambios', {})).status, 405);
  } finally {
    await o.stop();
  }
});

test('visor de cambios: un diff muy grande no se manda entero; «solo el principio» sí', async () => {
  const o = await startOffice();
  try {
    const repo = path.join(o.ws, 'big');
    fs.mkdirSync(repo, { recursive: true });
    const g = (...a) => execFileSync('git', ['-C', repo, '-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { stdio: 'pipe' });
    g('init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(repo, 'x.txt'), 'a\n');
    g('add', '.');
    g('commit', '-qm', 'base');
    await o.api('POST', '/api/robots', libre('dev'));
    fs.writeFileSync(path.join(repo, 'x.txt'), Array.from({ length: 6000 }, (_, i) => `linea ${i}`).join('\n') + '\n');
    fs.writeFileSync(path.join(repo, 'bin.dat'), Buffer.from([1, 2, 0, 3, 0, 0]));
    for (const f of ['x.txt', 'bin.dat']) await o.hook('dev', { hook_event_name: 'PostToolUse', tool_name: 'Write', cwd: repo, tool_input: { file_path: path.join(repo, f) } });
    await waitFor(async () => (await o.snapshot()).robots.find(r => r.name === 'dev')?.files === 2, { what: 'dos archivos' });
    const url = p => `/api/cambios/diff?path=${encodeURIComponent(path.join(repo, p))}&owner=dev`;
    const big = (await o.api('GET', url('x.txt'))).body;
    assert.equal(big.big, true);
    assert.equal(big.text, '');
    assert.ok(big.lines >= 6000);
    const part = (await o.api('GET', url('x.txt') + '&partial=1')).body;
    assert.equal(part.truncated, true);
    assert.equal(part.text.split('\n').length, 401);
    assert.equal((await o.api('GET', url('bin.dat'))).body.binary, true);
  } finally {
    await o.stop();
  }
});

test('choques: dos robots vivos que editaron el mismo archivo se avisan; «Entendido» calla hasta que alguien lo edite otra vez', async () => {
  const o = await startOffice();
  try {
    const f = path.join(o.ws, 'compartido.txt');
    fs.writeFileSync(f, 'x\n');
    for (const n of ['uno', 'dos', 'tres']) await o.api('POST', '/api/robots', libre(n));
    const edit = (n, file) => o.hook(n, { hook_event_name: 'PostToolUse', tool_name: 'Edit', cwd: o.ws, tool_input: { file_path: file } });
    const clashes = async n => (await o.robot(n)).clashes;
    await edit('uno', f);
    assert.deepEqual(await clashes('uno'), [], 'sin otro editor no hay choque');
    await edit('dos', f);
    const c1 = await clashes('uno');
    assert.equal(c1.length, 1);
    assert.deepEqual(c1[0].with, ['dos']);
    assert.deepEqual((await clashes('dos'))[0].with, ['uno']);
    assert.deepEqual(await clashes('tres'), []);
    // uno acknowledges: silences only its own warning
    assert.equal((await o.api('POST', '/api/robots/uno/clash-ack', { file: c1[0].file })).status, 200);
    assert.deepEqual(await clashes('uno'), []);
    assert.equal((await clashes('dos')).length, 1);
    // dos edits it again: uno's warning comes back
    await sleep(5);
    await edit('dos', f);
    assert.equal((await clashes('uno')).length, 1);
    // un robot despedido ya no choca
    await o.api('DELETE', '/api/robots/dos');
    await waitFor(async () => !(await o.snapshot()).robots.some(r => r.name === 'dos'), { what: 'que se vaya dos' });
    assert.deepEqual(await clashes('uno'), []);
    assert.equal((await o.api('POST', '/api/robots/uno/clash-ack', { file: f })).status, 404);
  } finally {
    await o.stop();
  }
});

test('estancado: un robot trabajando sin eventos se marca; el siguiente evento lo limpia y uno que terminó no cuenta', async () => {
  const o = await startOffice({ env: { OFFICE_STALL_MIN: '0.008', OFFICE_STALL_TICK_MS: '100' } });
  try {
    await o.api('POST', '/api/robots', libre('lento'));
    await o.api('POST', '/api/robots', libre('listo'));
    await o.hook('lento', { hook_event_name: 'UserPromptSubmit', prompt: 'haz algo largo' });
    await turn(o, 'listo', 'hola', 'ok');
    await waitFor(async () => (await o.robot('lento')).stalled, { what: 'que lento quede estancado' });
    assert.equal((await o.robot('lento')).state, 'working');
    assert.equal((await o.robot('listo')).stalled, null, 'un robot en done no está estancado');
    await o.hook('lento', { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: '/etc/hosts' } });
    assert.equal((await o.robot('lento')).stalled, null, 'el evento limpia la marca');
    await waitFor(async () => (await o.robot('lento')).stalled, { what: 'que vuelva a quedar estancado' });
  } finally {
    await o.stop();
  }
});

test('permitir siempre: arma la regla, la muestra y solo con apply la agrega a settings.local.json sin pisar lo demás', async () => {
  const o = await startOffice();
  try {
    const file = path.join(o.ws, '.claude', 'settings.local.json');
    const ask = (key, apply) => o.api('POST', '/api/permitir-siempre', { key, apply });
    const prev = await ask('Bash: git status');
    assert.equal(prev.body.rule, 'Bash(git status:*)');
    assert.ok(prev.body.file.endsWith('/trabajo/.claude/settings.local.json'), 'the workspace of the office, not ~/.claude');
    assert.equal(fs.existsSync(file), false, 'la vista previa no escribe nada');
    assert.equal((await ask('Bash: ls')).body.rule, 'Bash(ls:*)');
    assert.equal((await ask('Grep')).body.rule, 'Grep');
    for (const bad of [
      'Bash: rm -rf',
      'Bash: git push',
      'Bash: node -e',
      'Bash: gh pr',
      'Bash: python3 x.py',
      'Bash: curl -X',
      'Bash: echo $(x)',
      'Read',
      'Edit',
      ''
    ])
      assert.equal((await ask(bad)).status, 400, bad);
    // existing file: the rest is kept and the rule is not duplicated
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ env: { A: '1' }, permissions: { deny: ['Bash(curl:*)'], allow: ['Read'] } }));
    assert.equal((await ask('Bash: git status', true)).body.added, true);
    assert.equal((await ask('Bash: git status', true)).body.added, false);
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(saved, { env: { A: '1' }, permissions: { deny: ['Bash(curl:*)'], allow: ['Read', 'Bash(git status:*)'] } });
    // a file that is not valid JSON is never overwritten
    fs.writeFileSync(file, '{ no es json');
    assert.equal((await ask('Grep', true)).status, 409);
    assert.equal(fs.readFileSync(file, 'utf8'), '{ no es json');
  } finally {
    await o.stop();
  }
});

test('cables de choque: la página trae el interruptor de la vista y el código que dibuja la línea', async () => {
  const o = await startOffice();
  try {
    const html = await (await fetch(`${o.url}/`)).text();
    const js = await (await fetch(`${o.url}/app.js`)).text();
    assert.match(html, /id="btn-cables"/);
    assert.match(js, /function drawCables/);
    assert.match(js, /function clashBox/);
  } finally {
    await o.stop();
  }
});

test('limpiar relevos: quita del archivo solo a los relevados por contexto y manda sus resúmenes a la Papelera', async () => {
  const trash = fs.mkdtempSync(path.join(os.tmpdir(), 'office-trash-'));
  const sum = path.join(os.tmpdir(), `relevo-${Date.now()}.md`);
  fs.writeFileSync(sum, '# resumen del relevo\n');
  const base = {
    title: '',
    label: 'x',
    kind: 'libre',
    color: 1,
    look: null,
    docs: [],
    log: [],
    startedAt: '2026-11-19T10:00:00Z',
    leftAt: '2026-11-19T11:00:00Z',
    summaryBy: 'robot'
  };
  const arch = [
    { ...base, id: 'aaaa1111', name: 'rex', reason: 'relevado por contexto', summary: 'relevo', summaryPath: sum },
    { ...base, id: 'bbbb2222', name: 'nova', reason: 'despedido con su resumen', summary: 'se fue', summaryPath: null }
  ];
  const o = await startOffice({ env: { OFFICE_TRASH: trash }, files: { 'despedidos.json': JSON.stringify(arch) } });
  try {
    const before = (await o.api('GET', '/api/despedidos?all=1')).body.recent;
    assert.deepEqual(before.map(a => [a.name, a.relevo]).sort(), [
      ['nova', false],
      ['rex', true]
    ]);
    const r = (await o.api('POST', '/api/despedidos/limpiar-relevos')).body;
    assert.deepEqual([r.quitados, r.papelera], [1, 1]);
    assert.deepEqual(
      (await o.api('GET', '/api/despedidos?all=1')).body.recent.map(a => a.name),
      ['nova']
    );
    assert.equal(fs.existsSync(sum), false);
    assert.equal(fs.readdirSync(trash).length, 1);
    assert.equal((await o.api('POST', '/api/despedidos/limpiar-relevos')).body.quitados, 0);
  } finally {
    await o.stop();
  }
});

test('salas: el relevo de un hijo no cierra la sala; mudar robots y reabrir una sala cerrada', async () => {
  const o = await startOffice({ maxRobots: 4 });
  try {
    await o.api('POST', '/api/robots', { ...libre('jefe'), title: 'Epica' });
    const req = await o.api('POST', '/api/robots/jefe/encargos', { encargos: [{ titulo: 'Hijo', encargo: 'haz algo' }] });
    const ok = await o.api('POST', `/api/robots/jefe/encargos/${req.body.id}`, { decision: 'approve' });
    const salaId = ok.body.sala,
      kid = ok.body.launched[0];
    await o.hook(kid, { hook_event_name: 'Stop', last_assistant_message: 'listo por ahora' });
    const oldSession = (await o.robot(kid)).sessionId;
    assert.equal((await o.api('POST', `/api/robots/${kid}/relevar`)).status, 200);
    await o.hook(kid, { hook_event_name: 'Stop', last_assistant_message: '## Relevo\n- sigue con algo' });
    await waitFor(
      async () => {
        const r = await o.robot(kid);
        return r && r.sessionId !== oldSession;
      },
      { what: 'el relevo del hijo' }
    );
    let snap = await o.snapshot();
    assert.ok(
      snap.salas.some(s => s.id === salaId),
      'la sala sigue abierta'
    );
    for (const n of ['jefe', kid]) assert.equal(snap.robots.find(r => r.name === n).place.sala, salaId, `${n} sigue en la sala`);
    // Mudar: el hijo a un escritorio; el padre queda solo, vuelve al suyo y la sala pasa al archivo.
    assert.equal((await o.api('POST', `/api/robots/${kid}/sala`, { sala: null })).status, 200);
    snap = await o.snapshot();
    assert.ok(!snap.salas.some(s => s.id === salaId));
    // Reabrir: vuelve con su hilo y ya no se cierra sola; mudar a los dos de nuevo.
    const cerrada = (await o.api('GET', '/api/salas-cerradas')).body.salas.find(s => s.id === salaId);
    assert.equal(cerrada.reopen, true);
    assert.equal(cerrada.saved, undefined);
    assert.equal((await o.api('POST', `/api/salas-cerradas/${salaId}/reabrir`)).status, 200);
    for (const n of ['jefe', kid]) assert.equal((await o.api('POST', `/api/robots/${n}/sala`, { sala: salaId })).status, 200);
    assert.equal((await o.api('POST', `/api/robots/jefe/sala`, { sala: salaId })).status, 409, 'ya está en esa sala');
    snap = await o.snapshot();
    assert.deepEqual(
      snap.robots
        .filter(r => r.place.sala === salaId)
        .map(r => r.name)
        .sort(),
      ['jefe', kid].sort()
    );
    // Lo de la sala le llega pegado a su próximo mensaje, sin turno aparte.
    await o.api('POST', `/api/robots/${kid}/say`, { text: 'sigue con lo tuyo' });
    const pane = await waitFor(
      async () => {
        const t = (await o.api('GET', `/api/robots/${kid}/pane`)).body.text;
        return t.includes('sigue con lo tuyo') ? t : null;
      },
      { what: 'el mensaje en su consola' }
    );
    assert.match(pane, /--- fin de la sala ---\n\n+sigue con lo tuyo/); // la consola solo muestra el final del aviso
  } finally {
    await o.stop();
  }
});

test('salas: el padre relevado vuelve a su sala aunque el prompt pase el tope de tmux (~16 KB)', async () => {
  const o = await startOffice({ maxRobots: 4 });
  try {
    await o.api('POST', '/api/robots', { ...libre('jefe'), title: 'Epica' });
    const req = await o.api('POST', '/api/robots/jefe/encargos', { encargos: [{ titulo: 'Hijo', encargo: 'haz algo' }] });
    const salaId = (await o.api('POST', `/api/robots/jefe/encargos/${req.body.id}`, { decision: 'approve' })).body.sala;
    // A big shared context (inlined up to 8 KB) plus a long summary: together they pass tmux's command limit.
    fs.appendFileSync((await o.snapshot()).salas.find(s => s.id === salaId).context, 'room context line\n'.repeat(400));
    await o.hook('jefe', { hook_event_name: 'Stop', last_assistant_message: 'listo por ahora' });
    const oldSession = (await o.robot('jefe')).sessionId;
    assert.equal((await o.api('POST', '/api/robots/jefe/relevar')).status, 200);
    await o.hook('jefe', {
      hook_event_name: 'Stop',
      last_assistant_message: `## Relevo\n${'- keep going with a long step\n'.repeat(300)}`
    });
    const r = await waitFor(
      async () => {
        const x = await o.robot('jefe');
        return x && x.sessionId !== oldSession ? x : null;
      },
      { what: 'el relevo del padre' }
    );
    assert.equal(r.place.sala, salaId, 'el relevo entra a la sala de su equipo');
    assert.ok(
      o.claudeCalls().some(c => c.includes('relevo por contexto') && c.includes('fin de la sala')),
      'con la sala en su prompt'
    );
  } finally {
    await o.stop();
  }
});

test('cuota: robots sin herramientas pesadas, resumen sin tokens para uno frío y hilo de sala con @nombre', async () => {
  const old = new Date(Date.now() - 2 * 3600e3).toISOString();
  const o = await startOffice({
    maxRobots: 4,
    robots: [{ name: 'frio', idx: 0, title: 'PR 9', note: 'espera a Ana', startedAt: old, lastEventAt: old }]
  });
  try {
    // Lanzamiento: sin Artifact ni Workflow (pesan ~16 k en cada llamada).
    await o.api('POST', '/api/robots', libre('nuevo'));
    const call = await waitFor(() => o.claudeCalls().find(c => c.includes('--session-id')), { what: 'el lanzamiento' });
    assert.match(call, /--disallowedTools=Artifact,[^ ]*Workflow/);
    // Frío: «Despedir con su resumen» no lo despierta; la oficina arma el resumen y lo despide.
    const r = await o.api('POST', '/api/robots/frio/despedir-con-resumen');
    assert.equal(r.body.by, 'oficina');
    const arch = (await o.api('GET', '/api/despedidos?all=1')).body.recent.find(a => a.name === 'frio');
    assert.equal(arch.summaryBy, 'oficina');
    assert.match(fs.readFileSync(arch.summaryPath, 'utf8'), /## Objetivo[\s\S]*PR 9[\s\S]*espera a Ana[\s\S]*claude --resume/);
    // Hilo: @nombre despierta solo a ese; el resto lo recibe con su próximo mensaje.
    const req = await o.api('POST', '/api/robots/nuevo/encargos', { encargos: [{ titulo: 'Uno', encargo: 'x' }] });
    const ok = await o.api('POST', `/api/robots/nuevo/encargos/${req.body.id}`, { decision: 'approve' });
    const h = await o.api('POST', `/api/salas/${ok.body.sala}/hilo`, { text: '@uno revisa el contrato' });
    assert.deepEqual([h.body.notified, h.body.queued], [1, 1]);
    const h2 = await o.api('POST', `/api/salas/${ok.body.sala}/hilo`, { text: 'nota para todos' });
    assert.deepEqual([h2.body.notified, h2.body.queued], [0, 2]);
  } finally {
    await o.stop();
  }
});

test('rutas de un robot: un cuerpo JSON roto responde con error y la oficina sigue viva', async () => {
  const o = await startOffice();
  try {
    await o.api('POST', '/api/robots', libre('rex'));
    const res = await fetch(`${o.url}/api/robots/rex/note`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{roto'
    });
    assert.ok(res.status >= 400 && res.status < 500, `respondió ${res.status}`);
    assert.equal((await o.api('GET', '/api/setup')).status, 200, 'el daemon sigue arriba');
  } finally {
    await o.stop();
  }
});

test('salas: pedir robots y dar de baja al último hijo antes de aprobar no borra el CONTEXT.md ni el hilo', async () => {
  const o = await startOffice({ maxRobots: 4 });
  try {
    await o.api('POST', '/api/robots', { ...libre('jefe'), title: 'Puente' });
    const r1 = await o.api('POST', '/api/robots/jefe/encargos', { encargos: [{ titulo: 'Rutas', encargo: 'x' }] });
    const ok1 = await o.api('POST', `/api/robots/jefe/encargos/${r1.body.id}`, { decision: 'approve' });
    const salaId = ok1.body.sala,
      kid = ok1.body.launched[0];
    const sala = (await o.snapshot()).salas.find(s => s.id === salaId);
    fs.appendFileSync(sala.context, '\n## Decisiones tomadas\n\n- DECISION-CLAVE: el puente usa colas\n');
    for (const t of ['avance 1', 'avance 2'])
      await fetch(`${o.url}/api/salas/${salaId}/hilo?from=${kid}`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: t });
    // El padre pide más robots; antes de aprobar, se da de baja al único hijo: la sala no se archiva.
    const r2 = await o.api('POST', '/api/robots/jefe/encargos', {
      contexto: 'CONTEXTO-NUEVO',
      encargos: [{ titulo: 'Tablero', encargo: 'y' }]
    });
    assert.equal((await o.api('DELETE', `/api/robots/${kid}`)).status, 200);
    let snap = await o.snapshot();
    assert.ok(
      snap.salas.some(s => s.id === salaId),
      'la sala sigue abierta mientras espera tu aprobación'
    );
    assert.equal(snap.robots.find(r => r.name === 'jefe').place.sala, salaId);
    const ok2 = await o.api('POST', `/api/robots/jefe/encargos/${r2.body.id}`, { decision: 'approve' });
    assert.equal(ok2.body.sala, salaId);
    const ctx = fs.readFileSync(sala.context, 'utf8');
    assert.match(ctx, /DECISION-CLAVE/);
    assert.match(ctx, /CONTEXTO-NUEVO/);
    snap = await o.snapshot();
    assert.ok(snap.salas.find(s => s.id === salaId).thread.length >= 2, 'el hilo conserva los mensajes');
    // Una sala archivada no presta su id: crear otra con ese id da uno nuevo y no toca sus archivos.
    const ep = await o.api('POST', '/api/salas', { name: 'Epica vieja' });
    const vieja = (await o.snapshot()).salas.find(s => s.id === ep.body.id);
    fs.writeFileSync(vieja.context, 'CONTENIDO-VIEJO\n');
    assert.equal((await o.api('DELETE', `/api/salas/${ep.body.id}`)).status, 200);
    const nueva = await o.api('POST', '/api/salas', { name: 'Otra', id: ep.body.id });
    assert.notEqual(nueva.body.id, ep.body.id);
    assert.equal(fs.readFileSync(vieja.context, 'utf8'), 'CONTENIDO-VIEJO\n');
  } finally {
    await o.stop();
  }
});

test('bandeja: marcar vistos varios documentos a la vez ignora ids desconocidos y no toca el resto', async () => {
  const item = (id, extra = {}) => ({ id, path: `/x/${id}.md`, robot: 'r', label: 'l', at: 1, status: 'nuevo', ...extra });
  const o = await startOffice({
    files: {
      'office-state.json': JSON.stringify({
        colorSeq: 0,
        maxRobots: 4,
        inbox: [item('a1', { sala: 's1', salaName: 'Puente', repo: 'nr-x' }), item('b2'), item('c3')],
        robots: []
      })
    }
  });
  try {
    const bad = await o.api('POST', '/api/inbox/seen-many', { ids: 'a1' });
    assert.equal(bad.status, 400);
    const ok = await o.api('POST', '/api/inbox/seen-many', { ids: ['a1', 'b2', 'zzz'] });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.marked, 2);
    const inbox = (await o.snapshot()).inbox;
    assert.deepEqual(
      inbox.map(i => [i.id, i.status]),
      [
        ['a1', 'visto'],
        ['b2', 'visto'],
        ['c3', 'nuevo']
      ]
    );
    assert.equal(inbox[0].salaName, 'Puente', 'los campos de sala y repo se conservan');
  } finally {
    await o.stop();
  }
});

test('prioridad: se fija por robot, se valida, se guarda en el estado y se quita con normal', async () => {
  const o = await startOffice();
  try {
    await o.api('POST', '/api/robots', libre('rex'));
    assert.equal((await o.api('POST', '/api/robots/rex/priority', { priority: 'urgente' })).status, 400);
    assert.equal((await o.api('POST', '/api/robots/rex/priority', { priority: 'p0' })).body.priority, 'p0');
    assert.equal((await o.robot('rex')).priority, 'p0');
    const saved = () =>
      JSON.parse(fs.readFileSync(path.join(o.data, 'office-state.json'), 'utf8')).robots.find(r => r.name === 'rex')?.priority;
    await waitFor(() => saved() === 'p0', { what: 'que la prioridad quede guardada' });
    await o.api('POST', '/api/robots/rex/priority', { priority: 'normal' });
    assert.equal((await o.robot('rex')).priority, null);
    await waitFor(() => !saved(), { what: 'que se guarde sin prioridad' });
  } finally {
    await o.stop();
  }
});

test('barra «te necesitan»: la página trae su contenedor dentro de la cabecera fija y el código que la pinta', async () => {
  const o = await startOffice();
  try {
    const html = await (await fetch(`${o.url}/`)).text();
    const header = html.slice(html.indexOf('<header'), html.indexOf('</header>'));
    assert.ok(header.includes('id="needbar"'), 'la barra va dentro de la cabecera fija');
    const js = await (await fetch(`${o.url}/app.js`)).text();
    assert.ok(js.includes('function renderNeedBar'), 'el armado incluye la barra');
    assert.ok(js.includes('renderNeedBar();'), 'se repinta con las tarjetas');
  } finally {
    await o.stop();
  }
});

test('edificio: el resumen de cada piso trae los robots con estado y prioridad, y la página pinta su miniatura', async () => {
  const net = await import('node:net');
  const { spawn } = await import('node:child_process');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'office-lobby-'));
  const home = path.join(base, 'home'),
    data = path.join(base, 'datos');
  fs.mkdirSync(path.join(home, 'oficinas', 'piso'), { recursive: true });
  fs.mkdirSync(data);
  fs.writeFileSync(path.join(home, 'oficinas', 'piso', 'office.json'), JSON.stringify({ port: 4999, session: 'office-lobby-test', data }));
  fs.writeFileSync(path.join(data, 'daemon.lock'), JSON.stringify({ pid: process.pid }));
  const robot = (name, state, extra = {}) => ({ name, state, color: 1, label: 'x', ...extra });
  fs.writeFileSync(
    path.join(data, 'office-state.json'),
    JSON.stringify({ robots: [robot('ana', 'input', { priority: 'p0' }), robot('bruno', 'working'), robot('carla', 'done')], inbox: [] })
  );
  const port = await new Promise(res => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => res(p));
    });
  });
  const proc = spawn(
    process.execPath,
    [path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'bin', 'office.mjs'), '__lobby-serve', String(port)],
    {
      env: { ...process.env, AGENT_OFFICE_HOME: home },
      stdio: 'ignore'
    }
  );
  try {
    const url = `http://127.0.0.1:${port}`;
    await waitFor(async () => (await fetch(`${url}/api/offices`)).ok, { what: 'que arranque el edificio' });
    const { offices } = await (await fetch(`${url}/api/offices`)).json();
    const list = offices[0].robotList;
    assert.deepEqual(
      list.map(r => [r.name, r.state, r.priority]),
      [
        ['ana', 'input', 'p0'],
        ['bruno', 'working', null],
        ['carla', 'done', null]
      ]
    );
    const page = await (await fetch(`${url}/`)).text();
    assert.ok(page.includes('function miniStrip') && page.includes('${miniStrip(o)}'), 'el piso incluye su miniatura');
  } finally {
    proc.kill();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('building: the brief list for the office tabs counts «need you» (input or spawn request) and allows CORS only for local pages', async () => {
  const net = await import('node:net');
  const { spawn } = await import('node:child_process');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'office-lobby-'));
  const home = path.join(base, 'home');
  const mk = (name, port, robots) => {
    const data = path.join(base, `datos-${name}`);
    fs.mkdirSync(path.join(home, 'oficinas', name), { recursive: true });
    fs.mkdirSync(data);
    fs.writeFileSync(path.join(home, 'oficinas', name, 'office.json'), JSON.stringify({ port, session: `office-lobby-${name}`, data }));
    fs.writeFileSync(path.join(data, 'daemon.lock'), JSON.stringify({ pid: process.pid }));
    fs.writeFileSync(path.join(data, 'office-state.json'), JSON.stringify({ robots, inbox: [] }));
  };
  const robot = (name, state, extra = {}) => ({ name, state, color: 1, label: 'x', ...extra });
  mk('uno', 4991, [robot('a', 'input'), robot('b', 'working'), robot('c', 'idle', { spawnReq: { id: 'x', items: [] } }), robot('d', 'done')]);
  mk('dos', 4992, [robot('e', 'idle')]);
  const port = await new Promise(res => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => res(p));
    });
  });
  const proc = spawn(
    process.execPath,
    [path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'bin', 'office.mjs'), '__lobby-serve', String(port)],
    { env: { ...process.env, AGENT_OFFICE_HOME: home }, stdio: 'ignore' }
  );
  try {
    const url = `http://127.0.0.1:${port}`;
    await waitFor(async () => (await fetch(`${url}/api/offices`)).ok, { what: 'the building to start' });
    const origin = 'http://127.0.0.1:4778';
    const r = await fetch(`${url}/api/offices?brief=1`, { headers: { Origin: origin } });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('access-control-allow-origin'), origin);
    const { offices } = await r.json();
    const uno = offices.find(o => o.name === 'uno');
    assert.deepEqual(
      { port: uno.port, running: uno.running, working: uno.working, need: uno.need, url: uno.url },
      { port: 4991, running: true, working: 1, need: 2, url: 'http://127.0.0.1:4991' },
      'need = input + spawn request'
    );
    assert.equal(offices.find(o => o.name === 'dos').need, 0);
    assert.equal(uno.robotList, undefined, 'the brief carries no robot details');
    assert.equal((await fetch(`${url}/api/offices?brief=1`, { headers: { Origin: 'http://localhost:5173' } })).status, 200);
    assert.equal((await fetch(`${url}/api/offices?brief=1`, { headers: { Origin: 'https://evil.example' } })).status, 403, 'foreign site');
    assert.equal((await fetch(`${url}/api/offices`, { headers: { Origin: origin } })).status, 403, 'the full list is not readable cross-origin');
    assert.equal((await fetch(`${url}/api/offices`)).status, 200, 'the building page itself still reads it');
    const page = await (await fetch(`${url}/`)).text();
    assert.ok(page.includes('data-enter') && page.includes('@view-transition') && !page.includes('desde='), 'the door is a plain link and the page change a view transition');
  } finally {
    proc.kill();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('office page: tabs bar, bundle logic and the lobby port reach the browser', async () => {
  const o = await startOffice({ env: { OFFICE_LOBBY_PORT: '4701' } });
  try {
    const html = await (await fetch(`${o.url}/`)).text();
    assert.ok(html.includes('id="otabs"') && !html.includes('desde='));
    assert.ok((await (await fetch(`${o.url}/style.css`)).text()).includes('@view-transition'), 'office side of the view transition');
    const js = await (await fetch(`${o.url}/app.js`)).text();
    assert.ok(js.includes('function needRises') && js.includes('/api/offices?brief=1'));
    assert.equal((await o.snapshot()).config.lobbyPort, 4701);
  } finally {
    await o.stop();
  }
});

test('per-robot tools: Artifact is disabled by default and kept only for robots with tools: ["artifact"]', async () => {
  const o = await startOffice({ maxRobots: 4 });
  try {
    await o.api('POST', '/api/robots', libre('normal', 'Tarea normal sin artifact'));
    await o.api('POST', '/api/robots', { ...libre('conart', 'Tarea que publica una pagina'), tools: ['artifact', 'bogus'] });
    const call = text => waitFor(() => o.claudeCalls().find(c => c.includes(text)), { what: `Claude abierto para ${text}` });
    const normal = await call('Tarea normal sin artifact');
    const withArt = await call('Tarea que publica una pagina');
    const disallowed = c => /--disallowedTools=(\S+)/.exec(c)?.[1] || '';
    assert.match(disallowed(normal), /Artifact,ArtifactComments,ArtifactData/);
    assert.match(normal, /No tienes las herramientas de Artifact/);
    assert.doesNotMatch(disallowed(withArt), /Artifact/);
    assert.match(disallowed(withArt), /Workflow/);
    assert.doesNotMatch(withArt, /No tienes las herramientas de Artifact/);
    assert.deepEqual((await o.robot('normal')).tools, []);
    assert.deepEqual((await o.robot('conart')).tools, ['artifact'], 'unknown values are ignored');
  } finally {
    await o.stop();
  }
});

test('per-robot tools: a team request with "herramientas" reaches r.tools and survives resume', async () => {
  const o = await startOffice({ maxRobots: 4 });
  try {
    await o.api('POST', '/api/robots', libre('jefe'));
    const req = await o.api('POST', '/api/robots/jefe/encargos', {
      encargos: [
        { nombre: 'publica', titulo: 'Publica', encargo: 'Publica la pagina del equipo', herramientas: ['artifact', 'otra'] },
        { nombre: 'plano', titulo: 'Plano', encargo: 'Trabajo sin herramientas extra' }
      ]
    });
    assert.equal(req.status, 202);
    const ok = await o.api('POST', `/api/robots/jefe/encargos/${req.body.id}`, { decision: 'approve' });
    assert.equal(ok.status, 200);
    await waitFor(() => o.windows().includes('publica'), { what: 'the publishing robot window' });
    assert.deepEqual((await o.robot('publica')).tools, ['artifact']);
    assert.deepEqual((await o.robot('plano')).tools, []);
    const disallowed = c => /--disallowedTools=(\S+)/.exec(c)?.[1] || '';
    const first = await waitFor(() => o.claudeCalls().find(c => c.includes('Publica la pagina del equipo')), { what: 'its launch' });
    assert.doesNotMatch(disallowed(first), /Artifact/);
    // Resume after the console drops: same tools, same flags.
    await turn(o, 'publica', 'hola', 'Hecho.');
    execFileSync('tmux', ['kill-window', '-t', `${o.session}:publica`]);
    await waitFor(async () => (await o.robot('publica'))?.consoleLost, { what: 'the lost console' });
    const sid = (await o.robot('publica')).sessionId;
    assert.equal((await o.api('POST', '/api/robots/publica/revivir')).status, 200);
    const resumed = await waitFor(() => o.claudeCalls().find(c => c.includes(`--resume ${sid}`)), { what: 'the resumed session' });
    assert.doesNotMatch(disallowed(resumed), /Artifact/);
    assert.match(disallowed(resumed), /Workflow/);
    assert.deepEqual((await o.robot('publica')).tools, ['artifact']);
  } finally {
    await o.stop();
  }
});

test('per-robot model: direct launch adds --model only when chosen, junk values are dropped', async () => {
  const o = await startOffice({ maxRobots: 4 });
  try {
    await o.api('POST', '/api/robots', libre('base', 'Tarea sin eleccion de modelo'));
    await o.api('POST', '/api/robots', { ...libre('son', 'Tarea con sonnet'), modelPick: 'Sonnet' });
    await o.api('POST', '/api/robots', { ...libre('raro', 'Tarea con modelo raro'), modelPick: 'gpt-9' });
    const call = text => waitFor(() => o.claudeCalls().find(c => c.includes(text)), { what: `Claude abierto para ${text}` });
    assert.doesNotMatch(await call('Tarea sin eleccion de modelo'), /--model/);
    assert.match(await call('Tarea con sonnet'), /--model sonnet /);
    assert.doesNotMatch(await call('Tarea con modelo raro'), /--model/);
    assert.equal((await o.robot('base')).modelPick, '');
    assert.equal((await o.robot('son')).modelPick, 'sonnet');
    assert.equal((await o.robot('raro')).modelPick, '');
  } finally {
    await o.stop();
  }
});

test('per-robot model: a team request with "modelo" (or "model") reaches the child and survives resume', async () => {
  const o = await startOffice({ maxRobots: 4 });
  try {
    await o.api('POST', '/api/robots', libre('jefe'));
    const req = await o.api('POST', '/api/robots/jefe/encargos', {
      encargos: [
        { nombre: 'rapido', titulo: 'Rapido', encargo: 'Trabajo rapido del equipo', modelo: 'haiku' },
        { nombre: 'ingles', titulo: 'Ingles', encargo: 'Trabajo con model en ingles', model: 'opus' },
        { nombre: 'plano', titulo: 'Plano', encargo: 'Trabajo del equipo sin modelo' }
      ]
    });
    assert.equal(req.status, 202);
    assert.equal((await o.api('POST', `/api/robots/jefe/encargos/${req.body.id}`, { decision: 'approve' })).status, 200);
    await waitFor(() => o.windows().includes('plano'), { what: 'the child windows' });
    const call = text => waitFor(() => o.claudeCalls().find(c => c.includes(text)), { what: `launch of ${text}` });
    assert.match(await call('Trabajo rapido del equipo'), /--model haiku /);
    assert.match(await call('Trabajo con model en ingles'), /--model opus /);
    assert.doesNotMatch(await call('Trabajo del equipo sin modelo'), /--model/);
    assert.equal((await o.robot('rapido')).modelPick, 'haiku');
    // Resume after the console drops: same model flag.
    await turn(o, 'rapido', 'hola', 'Hecho.');
    execFileSync('tmux', ['kill-window', '-t', `${o.session}:rapido`]);
    await waitFor(async () => (await o.robot('rapido'))?.consoleLost, { what: 'the lost console' });
    const sid = (await o.robot('rapido')).sessionId;
    assert.equal((await o.api('POST', '/api/robots/rapido/revivir')).status, 200);
    assert.match(await call(`--resume ${sid}`), /--model haiku /);
  } finally {
    await o.stop();
  }
});

test('per-robot model: a context handoff keeps the choice', async () => {
  const o = await startOffice({ maxRobots: 4 });
  try {
    await o.api('POST', '/api/robots', { ...libre('pesado', 'Tarea larga con sonnet'), modelPick: 'sonnet' });
    await turn(o, 'pesado', 'hola', 'Hecho.');
    assert.equal((await o.api('POST', '/api/robots/pesado/relevar')).status, 200);
    await o.hook('pesado', { hook_event_name: 'Stop', last_assistant_message: '## Relevo\n- Falta cerrar el PR 7.' });
    const call = await waitFor(() => o.claudeCalls().find(c => c.includes('relevo por contexto')), { what: 'the handoff robot' });
    assert.match(call, /--model sonnet /);
    assert.equal((await o.robot('pesado')).modelPick, 'sonnet');
  } finally {
    await o.stop();
  }
});

test('per-robot model: a routine stores its model and launches its robot with it', async () => {
  const o = await startOffice({ maxRobots: 4 });
  try {
    // One at a time: two first launches at once race on creating the tmux session.
    const mk = async (name, modelPick) => {
      const sch = { mode: 'once', at: new Date(Date.now() + 500).toISOString() };
      const id = (await o.api('POST', '/api/routines', { type: 'agenda', name, text: `Rutina ${name}`, schedule: sch, modelPick })).body.id;
      await waitFor(async () => (await o.snapshot()).routines.find(x => x.id === id && x.doneOnce), { what: 'the routine run' });
      return id;
    };
    const con = await mk('con', 'haiku');
    const sin = await mk('sin', 'nada');
    const rts = (await o.snapshot()).routines;
    assert.equal(rts.find(x => x.id === con).modelPick, 'haiku');
    assert.equal(rts.find(x => x.id === sin).modelPick, '');
    assert.match(await waitFor(() => o.claudeCalls().find(c => c.includes('Rutina con')), { what: 'its launch' }), /--model haiku /);
    assert.doesNotMatch(await waitFor(() => o.claudeCalls().find(c => c.includes('Rutina sin')), { what: 'its launch' }), /--model/);
  } finally {
    await o.stop();
  }
});

test('accounts CLI: add links what is shared, never deletes, is idempotent; ls shows links and login; rm only unregisters', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'office-acc-'));
  try {
    const home = path.join(base, 'home'),
      main = path.join(base, 'principal'),
      acc = path.join(base, 'cuenta-b');
    fs.mkdirSync(main);
    fs.writeFileSync(path.join(main, 'settings.json'), '{}');
    fs.writeFileSync(path.join(main, 'CLAUDE.md'), 'hola');
    // acc already holds real files created by Claude: they must be renamed, not deleted
    fs.mkdirSync(path.join(acc, 'plugins'), { recursive: true });
    fs.writeFileSync(path.join(acc, 'settings.json'), '{"propio":true}');
    // fake claude: `auth status` answers like the real one, per config dir
    const fake = path.join(base, 'claude-auth.sh');
    fs.writeFileSync(
      fake,
      `#!/bin/sh\nif [ -n "$CLAUDE_CONFIG_DIR" ]; then echo '{"loggedIn":false}'; exit 1; fi\necho '{"loggedIn":true,"orgName":"Org","subscriptionType":"team"}'\n`,
      { mode: 0o755 }
    );
    const env = { ...process.env, AGENT_OFFICE_HOME: home, OFFICE_PRINCIPAL_DIR: main, OFFICE_CLAUDE_BIN: fake };
    const cli = (...a) => {
      try {
        return {
          code: 0,
          out: execFileSync(process.execPath, [path.join(import.meta.dirname, '../bin/office.mjs'), ...a], {
            env,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe']
          })
        };
      } catch (e) {
        return { code: e.status, out: String(e.stdout) + String(e.stderr) };
      }
    };
    const add = cli('cuenta', 'add', 'b', '--dir', acc, '--nombre', 'Dropi nueva');
    assert.equal(add.code, 0, add.out);
    assert.match(add.out, new RegExp(`CLAUDE_CONFIG_DIR=${acc} claude auth login`));
    for (const n of ['settings.json', 'skills', 'agents', 'projects', 'CLAUDE.md'])
      assert.equal(fs.readlinkSync(path.join(acc, n)), path.join(main, n), n);
    assert.ok(!fs.existsSync(path.join(acc, 'commands')), 'commands is linked only when the principal has it');
    assert.equal(fs.readFileSync(path.join(acc, 'settings.json.antes-oficina'), 'utf8'), '{"propio":true}');
    assert.ok(fs.existsSync(path.join(acc, 'plugins')), 'plugins is not on the principal: the real folder stays');
    // add again: nothing moves
    assert.equal(cli('cuenta', 'add', 'b', '--dir', acc).code, 1, 'duplicate id is refused');
    const reg = JSON.parse(fs.readFileSync(path.join(home, 'cuentas.json'), 'utf8'));
    assert.equal(reg[0].nombre, 'Dropi nueva');
    fs.writeFileSync(path.join(home, 'cuentas.json'), '[]');
    assert.equal(cli('cuenta', 'add', 'b', '--dir', acc).code, 0);
    assert.ok(!fs.existsSync(path.join(acc, 'settings.json.antes-oficina-2')), 'second add is idempotent');
    assert.equal(cli('cuenta', 'add', 'principal', '--dir', acc).code, 1);
    assert.equal(cli('cuenta', 'add', 'z', '--dir', main).code, 1, 'the principal folder cannot be an extra account');
    const ls = cli('cuenta', 'ls');
    assert.match(ls.out, /principal\s+Principal\s+—\s+sí · Org · team/);
    assert.match(ls.out, /\bb\s+b\s+OK\s+no/);
    fs.rmSync(path.join(acc, 'agents'));
    assert.match(cli('cuenta', 'ls').out, /faltan: agents/);
    assert.equal(cli('cuenta', 'rm', 'b').code, 0);
    assert.ok(fs.existsSync(path.join(acc, 'skills')), 'rm does not touch the folder');
    assert.equal(cli('cuenta', 'rm', 'b').code, 1);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('per-robot account: CLAUDE_CONFIG_DIR is set only for a registered non-principal account, and Resume keeps it', async () => {
  const o = await startOffice({ maxRobots: 6, accounts: ['b'] });
  try {
    await o.api('POST', '/api/robots', libre('base', 'Tarea sin cuenta elegida'));
    await o.api('POST', '/api/robots', { ...libre('cb', 'Tarea con la cuenta b'), account: 'B' });
    await o.api('POST', '/api/robots', { ...libre('cz', 'Tarea con cuenta desconocida'), account: 'zz' });
    await o.api('POST', '/api/robots', { ...libre('cp', 'Tarea con la principal'), account: 'principal' });
    const call = text => waitFor(() => o.claudeCalls().find(c => c.includes(text)), { what: `launch of ${text}` });
    assert.doesNotMatch(await call('Tarea sin cuenta elegida'), /CLAUDE_CONFIG_DIR/);
    assert.ok((await call('Tarea con la cuenta b')).startsWith(`CLAUDE_CONFIG_DIR=${o.accDir('b')} `));
    assert.doesNotMatch(await call('Tarea con cuenta desconocida'), /CLAUDE_CONFIG_DIR/);
    assert.doesNotMatch(await call('Tarea con la principal'), /CLAUDE_CONFIG_DIR/);
    const snap = await o.snapshot();
    assert.deepEqual(
      ['base', 'cb', 'cz', 'cp'].map(n => snap.robots.find(r => r.name === n).account),
      ['', 'b', '', '']
    );
    // A registry change is picked up without restarting the daemon
    o.setAccounts(['b', 'c']);
    await o.api('POST', '/api/robots', { ...libre('cc', 'Tarea con la cuenta c'), account: 'c' });
    assert.ok((await call('Tarea con la cuenta c')).startsWith(`CLAUDE_CONFIG_DIR=${o.accDir('c')} `));
    // Resume after the console drops: same account
    await turn(o, 'cb', 'hola', 'Hecho.');
    execFileSync('tmux', ['kill-window', '-t', `${o.session}:cb`]);
    await waitFor(async () => (await o.robot('cb'))?.consoleLost, { what: 'the lost console' });
    const sid = (await o.robot('cb')).sessionId;
    assert.equal((await o.api('POST', '/api/robots/cb/revivir')).status, 200);
    assert.ok((await call(`--resume ${sid}`)).startsWith(`CLAUDE_CONFIG_DIR=${o.accDir('b')} `));
  } finally {
    await o.stop();
  }
});

test('per-robot account: team requests ("cuenta"), handoffs and routines carry it', async () => {
  const o = await startOffice({ maxRobots: 5, accounts: ['b'] });
  try {
    await o.api('POST', '/api/robots', { ...libre('jefe', 'Jefe en la cuenta b'), account: 'b' });
    const req = await o.api('POST', '/api/robots/jefe/encargos', {
      encargos: [
        { nombre: 'hereda', titulo: 'Hereda', encargo: 'Hijo sin cuenta propia' },
        { nombre: 'rara', titulo: 'Rara', encargo: 'Hijo con cuenta desconocida', cuenta: 'zz' },
        { nombre: 'prin', titulo: 'Prin', encargo: 'Hijo con la principal explicita', cuenta: 'principal' }
      ]
    });
    assert.equal(req.status, 202);
    assert.equal((await o.api('POST', `/api/robots/jefe/encargos/${req.body.id}`, { decision: 'approve' })).status, 200);
    await waitFor(() => o.windows().includes('prin'), { what: 'the child windows' });
    const call = text => waitFor(() => o.claudeCalls().find(c => c.includes(text)), { what: `launch of ${text}` });
    const dir = `CLAUDE_CONFIG_DIR=${o.accDir('b')} `;
    assert.ok((await call('Hijo sin cuenta propia')).startsWith(dir), 'a child without choice uses its parent account');
    assert.ok((await call('Hijo con cuenta desconocida')).startsWith(dir), 'an unregistered one is dropped, so the parent account stays');
    assert.doesNotMatch(await call('Hijo con la principal explicita'), /CLAUDE_CONFIG_DIR/);
    // Handoff keeps the account
    await turn(o, 'jefe', 'hola', 'Hecho.');
    assert.equal((await o.api('POST', '/api/robots/jefe/relevar')).status, 200);
    await o.hook('jefe', { hook_event_name: 'Stop', last_assistant_message: '## Relevo\n- Falta cerrar el PR 7.' });
    assert.ok((await call('relevo por contexto')).startsWith(dir));
    // Routine stores and launches with it; 'auto' is kept only when there are several accounts
    const sch = () => ({ mode: 'once', at: new Date(Date.now() + 500).toISOString() });
    const id = (await o.api('POST', '/api/routines', { type: 'agenda', name: 'conb', text: 'Rutina con b', schedule: sch(), account: 'b' }))
      .body.id;
    await waitFor(async () => (await o.snapshot()).routines.find(x => x.id === id && x.doneOnce), { what: 'the routine run' });
    assert.equal((await o.snapshot()).routines.find(x => x.id === id).account, 'b');
    assert.ok((await call('Rutina con b')).startsWith(dir));
    const id2 = (
      await o.api('POST', '/api/routines', { type: 'agenda', name: 'rara', text: 'Rutina rara', schedule: sch(), account: 'zz' })
    ).body.id;
    assert.equal((await o.snapshot()).routines.find(x => x.id === id2).account, '');
  } finally {
    await o.stop();
  }
});

test('per-robot account: the approval can override the account of each requested child', async () => {
  const o = await startOffice({ maxRobots: 5, accounts: ['b'] });
  try {
    await o.api('POST', '/api/robots', { ...libre('jefe', 'Jefe en la cuenta b'), account: 'b' });
    const req = await o.api('POST', '/api/robots/jefe/encargos', {
      encargos: [
        { nombre: 'uno', titulo: 'Uno', encargo: 'Hijo uno' },
        { nombre: 'dos', titulo: 'Dos', encargo: 'Hijo dos' }
      ]
    });
    assert.equal(req.status, 202);
    const asked = (await o.robot('jefe')).spawnReq.items;
    assert.deepEqual(
      asked.map(i => i.account),
      ['b', 'b'],
      'the panel is prefilled with what each child would inherit'
    );
    // Fabian moves «uno» to the principal account and keeps «dos» on b
    const items = asked.map(i => ({ ...i, account: i.name === 'uno' ? 'principal' : i.account }));
    assert.equal((await o.api('POST', `/api/robots/jefe/encargos/${req.body.id}`, { decision: 'approve', items })).status, 200);
    await waitFor(() => o.windows().includes('dos'), { what: 'the child windows' });
    const call = text => waitFor(() => o.claudeCalls().find(c => c.includes(text)), { what: `launch of ${text}` });
    assert.doesNotMatch(await call('Hijo uno'), /CLAUDE_CONFIG_DIR/);
    assert.ok((await call('Hijo dos')).startsWith(`CLAUDE_CONFIG_DIR=${o.accDir('b')} `));
    // the panel renders one «Cuenta» select per item (only with 2+ accounts), with the weekly % in the options
    const app = await (await fetch(`${o.url}/app.js`)).text();
    assert.match(app, /data-sp-a=/);
  } finally {
    await o.stop();
  }
});

test('accounts: one /usage window per account, the header reading is the fullest account and the pot says whose', async () => {
  const o = await startOffice({ maxRobots: 3, accounts: ['b'], usage: { principal: { s: 20, w: 40 }, b: { s: 50, w: 82 } } });
  try {
    const cfg = (await o.snapshot()).config;
    assert.deepEqual(
      cfg.accounts.map(a => [a.id, !!a.principal]),
      [
        ['principal', true],
        ['b', false]
      ]
    );
    const r = await o.api('GET', '/api/claude-status?refresh=1');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(
      r.body.accounts.map(a => [a.id, a.limits.map(l => l.pct)]),
      [
        ['principal', [20, 40]],
        ['b', [50, 82]]
      ]
    );
    assert.equal(r.body.account.id, 'b', 'the top-level reading is the fullest account');
    assert.deepEqual(
      r.body.limits.map(l => l.pct),
      [50, 82]
    );
    assert.ok(o.windows().includes('_status') && o.windows().includes('_status-b'));
    const stats = (await o.snapshot()).config.stats;
    assert.equal(stats.quotaPct, 82);
    assert.equal(stats.quotaAccount, 'Cuenta b');
    const saved = JSON.parse(fs.readFileSync(path.join(o.data, 'config.json'), 'utf8'));
    assert.equal(saved.quotaAcc.principal.weekPct, 40);
    assert.equal(saved.quotaAcc.b.weekPct, 82);
  } finally {
    await o.stop();
  }
});

test('accounts: the 25 % rule counts a robot against its own account', async () => {
  const o = await spendOffice(
    { OFFICE_SPEND_HOUR_HOT: '1e12', OFFICE_SPEND_MIN_WEEK: '1000' },
    { uno: { main: [300], account: 'b' }, tres: { main: [700], account: 'b' }, dos: { main: [9000] } },
    { accounts: ['b'] }
  );
  try {
    await waitFor(async () => (await o.robot('uno')).spend?.officeWeek === 1000, { what: 'the week of account b' });
    const uno = await o.robot('uno');
    assert.equal(uno.spend.pct, 30);
    assert.equal(uno.spend.hot, 'share', '30 % of its account, only 3 % of the whole office');
    assert.match(uno.log.find(l => /🔥/.test(l.text)).text, /\(cuenta Cuenta b\)/);
    assert.equal((await o.robot('dos')).spend.officeWeek, 9000);
  } finally {
    await o.stop();
  }
});

test('accounts: the page has the Cuenta selector (only with several accounts), the window line, the map badge and the per-account quota', async () => {
  const o = await startOffice({ accounts: ['b'] });
  try {
    const js = await (await fetch(`${o.url}/app.js`)).text();
    for (const frag of [
      "accountField('job-account'",
      "accountField('rt-account'",
      'hasAccounts()',
      "row('Cuenta', accountStory(d))",
      'class="acct${',
      "' main'",
      '(inició en ${start})',
      "accountField('retake-account'",
      'Cuenta activa: ',
      'limitsOf(st.claude, act)',
      'acct-q'
    ])
      assert.ok(js.includes(frag), frag);
    assert.ok((await (await fetch(`${o.url}/style.css`)).text()).includes('.nm .acct'));
    // body flows through: a robot launched with account b is reported with it
    await o.api('POST', '/api/robots', { ...libre('cb'), account: 'b' });
    assert.equal((await o.robot('cb')).account, 'b');
  } finally {
    await o.stop();
  }
});

test('accounts: "auto" launches on the account with the most free quota from the saved readings, and falls back to the principal', async () => {
  const at = Date.now(),
    weekEnd = at + 3 * 86400e3;
  const quotaAcc = { principal: { weekPct: 80, weekPctAt: at, weekEnd }, b: { weekPct: 20, weekPctAt: at, weekEnd } };
  const o = await startOffice({ maxRobots: 5, accounts: ['b'], files: { 'config.json': JSON.stringify({ quotaAcc }) } });
  try {
    await o.api('POST', '/api/robots', { ...libre('au', 'Tarea automatica uno'), account: 'auto' });
    const call = text => waitFor(() => o.claudeCalls().find(c => c.includes(text)), { what: `launch of ${text}` });
    assert.ok((await call('Tarea automatica uno')).startsWith(`CLAUDE_CONFIG_DIR=${o.accDir('b')} `));
    const r = await o.robot('au');
    assert.equal(r.account, 'b', 'the robot keeps the real account, not "auto"');
    assert.ok(r.log.some(l => /Cuenta elegida automáticamente.*Cuenta b/.test(l.text)));
    // The principal frees up more than b: the next one goes there
    fs.writeFileSync(
      path.join(o.data, 'config.json'),
      JSON.stringify({ quotaAcc: { ...quotaAcc, principal: { ...quotaAcc.principal, weekPct: 5 } } })
    );
    await o.api('POST', '/api/robots', { ...libre('au2', 'Tarea automatica dos'), account: 'auto' });
    assert.doesNotMatch(await call('Tarea automatica dos'), /CLAUDE_CONFIG_DIR/);
    // No readings at all: the principal
    fs.writeFileSync(path.join(o.data, 'config.json'), '{}');
    await o.api('POST', '/api/robots', { ...libre('au3', 'Tarea automatica tres'), account: 'auto' });
    assert.doesNotMatch(await call('Tarea automatica tres'), /CLAUDE_CONFIG_DIR/);
    assert.equal((await o.robot('au3')).account, '');
    // A routine can ask for it too and its robot gets a real account
    const sch = { mode: 'once', at: new Date(Date.now() + 500).toISOString() };
    const id = (
      await o.api('POST', '/api/routines', { type: 'agenda', name: 'auto', text: 'Rutina automatica', schedule: sch, account: 'auto' })
    ).body.id;
    assert.equal((await o.snapshot()).routines.find(x => x.id === id).account, 'auto');
  } finally {
    await o.stop();
  }
  // With no extra account registered, "auto" means nothing and is dropped
  const solo = await startOffice({ maxRobots: 2 });
  try {
    await solo.api('POST', '/api/robots', { ...libre('s', 'Tarea sola'), account: 'auto' });
    await waitFor(() => solo.claudeCalls().find(c => c.includes('Tarea sola')), { what: 'launch' });
    assert.doesNotMatch(
      solo.claudeCalls().find(c => c.includes('Tarea sola')),
      /CLAUDE_CONFIG_DIR/
    );
  } finally {
    await solo.stop();
  }
});

test('accounts: a notice (once) when an account passes 90 % of its week, pointing at the freest other one', async () => {
  const o = await startOffice({ maxRobots: 3, accounts: ['b'], usage: { principal: { s: 10, w: 30 }, b: { s: 60, w: 95 } } });
  const ac = new AbortController();
  try {
    const res = await fetch(`${o.url}/api/events`, { signal: ac.signal });
    const reader = res.body.getReader();
    let seen = '';
    (async () => {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        seen += new TextDecoder().decode(value);
      }
    })().catch(() => {});
    assert.equal((await o.api('GET', '/api/claude-status?refresh=1')).status, 200);
    await waitFor(() => /va en 95 % de su cuota semanal/.test(seen), { what: 'the 90 % notice', timeout: 5000 });
    assert.match(seen, /Cuenta b.*va en 95 %.*Lanza los siguientes robots en «Principal» \(30 %\)/);
    await o.api('GET', '/api/claude-status?refresh=1');
    await sleep(300);
    assert.equal(seen.split('va en 95 % de su cuota semanal').length - 1, 1, 'the notice is not repeated for the same week');
  } finally {
    ac.abort();
    await o.stop();
  }
});

/* ---------- cuentas desde la oficina y continuidad al agotarse (fase 5) ---------- */
// One line of the transcript like the one Claude writes when the account runs out of quota.
const limitLine = text =>
  JSON.stringify({
    type: 'assistant',
    timestamp: new Date().toISOString(),
    isApiErrorMessage: true,
    error: 'rate_limit',
    message: { id: `lim-${Math.random()}`, content: [{ type: 'text', text }] }
  }) + '\n';
const FIVE_H = "You've hit your 5-hour limit · resets 6:20pm (America/Bogota)";
// Launches a robot and gives it a transcript file the test can append to.
async function robotWithTranscript(o, name, extra = {}) {
  const tr = path.join(o.base, `${name}.jsonl`);
  fs.writeFileSync(tr, '');
  await o.api('POST', '/api/robots', { ...libre(name, `Tarea de ${name}`), ...extra });
  await waitFor(() => o.windows().includes(name), { what: `window of ${name}` });
  await o.hook(name, { hook_event_name: 'SessionStart', source: 'startup', session_id: `s-${name}`, transcript_path: tr });
  return { tr, said: (await o.robot(name)).sessionId };
}

test('accounts panel API: add (links + login window), poll the session, rename, relogin, remove (never the folder)', async () => {
  const o = await startOffice();
  try {
    const dir = o.accDir('n');
    assert.equal((await o.api('POST', '/api/cuentas', { id: 'Principal', dir })).status, 400, 'reserved id');
    assert.equal(
      (await o.api('POST', '/api/cuentas', { id: 'n', dir: path.join(o.base, 'principal') })).status,
      400,
      'the principal folder'
    );
    const add = await o.api('POST', '/api/cuentas', { id: 'n', nombre: 'Nueva', dir });
    assert.equal(add.status, 201);
    assert.equal(fs.lstatSync(path.join(dir, 'projects')).isSymbolicLink(), true, 'shared folders are linked');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(o.home, 'cuentas.json'), 'utf8')), [{ id: 'n', nombre: 'Nueva', dir }]);
    assert.equal((await o.api('POST', '/api/cuentas', { id: 'n', dir: o.accDir('x') })).status, 409, 'duplicate id');
    // The folder check lists every extra account with whether it trusts the folder, for the page to show
    const check = (await o.api('POST', '/api/setup/check', { workspace: o.base })).body;
    // (null = the account has no .claude.json yet: never opened, so it trusts nothing; the page warns like for false)
    assert.deepEqual(check.accountsTrust, [{ id: 'n', nombre: 'Nueva', dir, trusted: null }]);
    await waitFor(() => o.windows().includes('_login-n'), { what: 'the login window' });
    await waitFor(() => o.claudeCalls().some(c => c === `CLAUDE_CONFIG_DIR=${dir} auth login`), { what: 'auth login with that folder' });
    let list = (await o.api('GET', '/api/cuentas')).body;
    const row = list.cuentas.find(c => c.id === 'n');
    assert.deepEqual([row.session.loggedIn, row.login, row.links.ok.includes('projects'), row.principal], [false, true, true, false]);
    assert.equal(list.cuentas[0].principal, true);
    // Polling: until the session shows up the window stays; then it is closed
    assert.equal((await o.api('GET', '/api/cuentas/n/sesion')).body.login, true);
    fs.writeFileSync(path.join(dir, '.fake-login'), '');
    const done = (await o.api('GET', '/api/cuentas/n/sesion')).body;
    assert.deepEqual([done.session.loggedIn, done.login], [true, false]);
    await waitFor(() => !o.windows().includes('_login-n'), { what: 'the login window closed' });
    // Relogin opens the same login again; rename; the principal is protected
    assert.equal((await o.api('POST', '/api/cuentas/n/login')).status, 200);
    await waitFor(() => o.windows().includes('_login-n'), { what: 'the relogin window' });
    assert.equal((await o.api('POST', '/api/cuentas/n/renombrar', { nombre: '  Otra   cuenta ' })).body.nombre, 'Otra cuenta');
    assert.equal((await o.snapshot()).config.accounts.find(a => a.id === 'n').nombre, 'Otra cuenta');
    assert.equal((await o.api('POST', '/api/cuentas/principal/renombrar', { nombre: 'x' })).status, 409);
    assert.equal((await o.api('DELETE', '/api/cuentas/principal')).status, 409);
    assert.equal((await o.api('DELETE', '/api/cuentas/zz')).status, 404);
    // A robot that uses it blocks the removal; once it is gone the account leaves the registry and the folder stays
    await o.api('POST', '/api/robots', { ...libre('usa', 'Tarea con n'), account: 'n' });
    assert.equal((await o.api('DELETE', '/api/cuentas/n')).status, 409);
    await o.api('DELETE', '/api/robots/usa');
    assert.equal((await o.api('DELETE', '/api/cuentas/n')).status, 200);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(o.home, 'cuentas.json'), 'utf8')), []);
    assert.equal(fs.existsSync(path.join(dir, 'projects')), true, 'the folder is never deleted');
    list = (await o.api('GET', '/api/cuentas')).body;
    assert.equal(list.cuentas.length, 1);
  } finally {
    await o.stop();
  }
});

test('out of quota: the robot is marked, reopens THE SAME session on the other account, and «Automática» skips the exhausted one', async () => {
  const at = Date.now(),
    weekEnd = at + 3 * 86400e3;
  const quotaAcc = { principal: { weekPct: 10, weekPctAt: at, weekEnd }, b: { weekPct: 50, weekPctAt: at, weekEnd } };
  const o = await startOffice({ maxRobots: 5, accounts: ['b'], files: { 'config.json': JSON.stringify({ quotaAcc }) } });
  try {
    assert.equal((await o.snapshot()).config.limitPolicy, 'switch', 'with several accounts the default is to move on its own');
    const { tr, said } = await robotWithTranscript(o, 'rl');
    fs.appendFileSync(tr, limitLine(FIVE_H));
    await waitFor(async () => (await o.robot('rl')).account === 'b', { what: 'the move to account b' });
    const calls = await waitFor(
      () => {
        const found = o.claudeCalls().filter(c => c.includes(`--resume ${said}`));
        return found.length && found;
      },
      { what: 'the resume call' }
    );
    assert.equal(calls.length, 1);
    assert.ok(calls[0].startsWith(`CLAUDE_CONFIG_DIR=${o.accDir('b')} `), 'with the new account folder');
    assert.match(calls[0], /sigue exactamente donde quedaste/);
    assert.equal(o.windows().filter(w => w === 'rl').length, 1, 'one console, the old one closed');
    const r = await o.robot('rl');
    assert.equal(r.limit, null);
    assert.equal(r.sessionId, said, 'the same session');
    assert.ok(r.log.some(l => l.text.startsWith('Pasó de Principal a Cuenta b por límite') && l.text.includes(FIVE_H)));
    // The principal is out until its reset: «Automática» does not pick it even though it has the freest quota on paper
    await o.api('POST', '/api/robots', { ...libre('au', 'Tarea automatica'), account: 'auto' });
    const call = await waitFor(() => o.claudeCalls().find(c => c.includes('Tarea automatica')), { what: 'the automatic launch' });
    assert.ok(call.startsWith(`CLAUDE_CONFIG_DIR=${o.accDir('b')} `));
    // The line only counts once: a duplicate is ignored
    fs.appendFileSync(tr, limitLine(FIVE_H));
  } finally {
    await o.stop();
  }
});

test('out of quota: «Preguntarme» asks with the other account and «Esperar»; «Esperar la renovación» resumes on its own', async () => {
  const o = await startOffice({
    maxRobots: 5,
    accounts: ['b'],
    env: { OFFICE_LIMIT_TICK_MS: '300' },
    usage: { principal: { s: 100, w: 30 }, b: { s: 10, w: 10 } }
  });
  try {
    assert.equal((await o.api('POST', '/api/config', { limitPolicy: 'nope' })).status, 400);
    assert.equal((await o.api('POST', '/api/config', { limitPolicy: 'ask' })).body.limitPolicy, 'ask');
    const a = await robotWithTranscript(o, 'pa');
    fs.appendFileSync(a.tr, limitLine(FIVE_H));
    const asked = await waitFor(async () => (await o.robot('pa')).limit?.pending && (await o.robot('pa')), { what: 'the question' });
    assert.deepEqual([asked.state, asked.limit.kind, asked.limit.options.map(x => x.id)], ['input', '5h', ['b']]);
    assert.equal(
      o.claudeCalls().some(c => c.includes('--resume')),
      false,
      'nothing is reopened before you answer'
    );
    assert.equal((await o.api('POST', '/api/robots/pa/limite', { action: 'cambiar' })).status, 200);
    await waitFor(() => o.claudeCalls().some(c => c.includes(`--resume ${a.said}`)), { what: 'the resume after «Seguir en»' });
    assert.equal((await o.robot('pa')).account, 'b');
    // Another robot of the principal: «Esperar» holds it (state done, in espera) and nothing reopens
    const w = await robotWithTranscript(o, 'pw');
    fs.appendFileSync(w.tr, limitLine("You've hit your 5-hour limit · resets soon"));
    await waitFor(async () => (await o.robot('pw')).limit?.pending, { what: 'the second question' });
    assert.equal((await o.api('POST', '/api/robots/pw/limite', { action: 'esperar' })).status, 200);
    const held = await o.robot('pw');
    assert.deepEqual([held.limit.waiting, held.limit.pending, held.state, held.account], [true, false, 'done', '']);
    assert.equal(
      o.claudeCalls().some(c => c.includes(`--resume ${w.said}`)),
      false
    );
    assert.equal(
      (await o.api('POST', '/api/robots/pw/limite', { action: 'cambiar', account: 'b' })).status,
      200,
      'it can still be moved by hand'
    );
    assert.equal((await o.robot('pw')).account, 'b');
  } finally {
    await o.stop();
  }
});

test('out of quota: «Esperar la renovación» (or no other account) waits, and says «continúa» when /usage shows quota again', async () => {
  const o = await startOffice({ maxRobots: 3, env: { OFFICE_LIMIT_TICK_MS: '300' }, usage: { principal: { s: 100, w: 30 } } });
  try {
    assert.equal((await o.snapshot()).config.limitPolicy, 'wait', 'with one account there is nothing to move to');
    const { tr } = await robotWithTranscript(o, 'esp');
    fs.appendFileSync(tr, limitLine("You've hit your 5-hour limit · resets soon"));
    const held = await waitFor(async () => (await o.robot('esp')).limit?.waiting && (await o.robot('esp')), { what: 'the wait' });
    assert.equal(held.state, 'done');
    assert.equal(
      o.claudeCalls().some(c => c.includes('--resume')),
      false
    );
    // The session limit is gone in /usage: the robot resumes by itself
    o.setUsage('principal', { s: 10, w: 30 });
    await o.api('GET', '/api/claude-status?refresh=1');
    await waitFor(async () => (await o.robot('esp')).limit === null, { timeout: 20000, what: 'the automatic resume' });
    await waitFor(async () => (await o.api('GET', '/api/robots/esp/pane')).body.text.includes('continúa'), {
      what: 'the «continúa» message'
    });
    assert.ok((await o.robot('esp')).log.some(l => /Se renovó la cuota/.test(l.text)));
  } finally {
    await o.stop();
  }
});

test('out of quota: a routine whose account is exhausted follows the policy (moves on, or waits for the renewal)', async () => {
  const o = await startOffice({ maxRobots: 4, accounts: ['b'] });
  try {
    const { tr } = await robotWithTranscript(o, 'rl', { account: 'b' });
    await o.api('POST', '/api/config', { limitPolicy: 'wait' });
    fs.appendFileSync(tr, limitLine(FIVE_H)); // b is out until 6:20pm
    await waitFor(async () => (await o.robot('rl')).limit?.waiting, { what: 'the wait' });
    const sch = () => ({ mode: 'once', at: new Date(Date.now() + 400).toISOString() });
    const mk = async name =>
      (await o.api('POST', '/api/routines', { type: 'agenda', name, text: `Rutina ${name}`, schedule: sch(), account: 'b' })).body.id;
    // «Esperar»: the run does not launch
    await mk('quieta');
    await sleep(2500);
    assert.equal(
      o.claudeCalls().some(c => c.includes('Rutina quieta')),
      false,
      'it waits'
    );
    // «Pasar solo»: the run goes to the principal
    await o.api('POST', '/api/config', { limitPolicy: 'switch' });
    await mk('mueve');
    const call = await waitFor(() => o.claudeCalls().find(c => c.includes('Rutina mueve')), { what: 'the routine launch' });
    assert.doesNotMatch(call, /CLAUDE_CONFIG_DIR/, 'on the principal');
  } finally {
    await o.stop();
  }
});

test('page: the Cuentas section of Ajustes, the «Sin cuota» state (amber) and its buttons are in what the daemon serves', async () => {
  const o = await startOffice({ accounts: ['b'] });
  try {
    const html = await (await fetch(o.url)).text();
    assert.match(html, /id="vm-cuentas"/);
    const js = await (await fetch(`${o.url}/app.js`)).text();
    for (const s of [
      'Agregar cuenta',
      'Volver a iniciar sesión',
      'Quitar del registro',
      'Autoriza en el navegador que se abrió',
      'Si una cuenta se queda sin cuota',
      'Pasar solo a otra cuenta',
      'Preguntarme',
      'Esperar la renovación',
      "'Sin cuota'",
      'data-limit="cambiar"',
      'Seguir en '
    ])
      assert.ok(js.includes(s), `app.js lacks «${s}»`);
    const css = await (await fetch(`${o.url}/style.css`)).text();
    assert.match(css, /\.p-limit\{[^}]*--amber/);
    assert.doesNotMatch(css.match(/\.p-limit\{[^}]*\}/)[0], /grey|gray|#[5-9a-f]{3}\b/);
  } finally {
    await o.stop();
  }
});

const WEEKLY = "You've hit your weekly limit · resets 6pm (America/Bogota)";

test('active account: chosen by API, «Por defecto» launches use it, and it follows the weekly limit and the renewal', async () => {
  const o = await startOffice({ maxRobots: 6, accounts: ['b'], usage: { principal: { s: 10, w: 40 }, b: { s: 10, w: 20 } } });
  try {
    assert.equal((await o.snapshot()).config.activeAccount, 'principal');
    assert.equal((await o.api('POST', '/api/cuenta-activa', { id: 'zz' })).status, 404);
    assert.equal((await o.api('POST', '/api/cuenta-activa', { id: 'b' })).body.active, 'b');
    assert.equal((await o.snapshot()).config.activeAccount, 'b');
    const call = text => waitFor(() => o.claudeCalls().find(c => c.includes(text)), { what: `launch of ${text}` });
    await o.api('POST', '/api/robots', libre('d1', 'Tarea por defecto'));
    await o.api('POST', '/api/robots', { ...libre('d2', 'Tarea principal explicita'), account: 'principal' });
    assert.ok(
      (await call('Tarea por defecto')).startsWith(`CLAUDE_CONFIG_DIR=${o.accDir('b')} `),
      '«Por defecto» follows the active account'
    );
    assert.doesNotMatch(await call('Tarea principal explicita'), /CLAUDE_CONFIG_DIR/, 'an explicit principal does not');
    assert.equal((await o.robot('d1')).account, 'b');
    assert.equal((await o.api('POST', '/api/cuenta-activa', { id: 'principal' })).body.active, 'principal');
    // The principal reaches 100 % in /usage: the active account moves on, and comes back when it reads below 100 %
    o.setUsage('principal', { s: 10, w: 100 });
    await o.api('GET', '/api/claude-status?refresh=1');
    await waitFor(async () => (await o.snapshot()).config.activeAccount === 'b', { what: 'the automatic move to b' });
    const full = (await o.snapshot()).config.accounts.find(a => a.id === 'principal');
    assert.equal(full.weekPct, 100);
    o.setUsage('principal', { s: 10, w: 40 });
    await o.api('GET', '/api/claude-status?refresh=1');
    await waitFor(async () => (await o.snapshot()).config.activeAccount === 'principal', { what: 'the return to the principal' });
    // A hand-picked account also goes back to the principal when it renews, after the principal ran out
    o.setUsage('principal', { s: 10, w: 100 });
    await o.api('GET', '/api/claude-status?refresh=1');
    await waitFor(async () => (await o.snapshot()).config.activeAccount === 'b', { what: 'the second move' });
    o.setUsage('principal', { s: 10, w: 5 });
    await o.api('GET', '/api/claude-status?refresh=1');
    await waitFor(async () => (await o.snapshot()).config.activeAccount === 'principal', { what: 'the second return' });
  } finally {
    await o.stop();
  }
});

test('active account: a «weekly» limit in any robot of that account moves the active one on', async () => {
  const o = await startOffice({ maxRobots: 3, accounts: ['b'] });
  try {
    await o.api('POST', '/api/config', { limitPolicy: 'wait' });
    const { tr } = await robotWithTranscript(o, 'sem');
    fs.appendFileSync(tr, limitLine(WEEKLY));
    await waitFor(async () => (await o.snapshot()).config.activeAccount === 'b', { what: 'the active account moves on' });
    const r = await o.robot('sem');
    assert.deepEqual([r.limit.kind, r.limit.waiting], ['week', true]);
    assert.ok(r.limit.until > Date.now(), 'the reset time was read');
  } finally {
    await o.stop();
  }
});

test('page: the coffee pot opens the active-account menu and shows the active initial', async () => {
  const o = await startOffice({ accounts: ['b'] });
  try {
    assert.match(await (await fetch(o.url)).text(), /id="bcoffee" role="button" tabindex="0"/);
    const js = await (await fetch(`${o.url}/app.js`)).text();
    for (const s of ['Volver a la principal', 'Cuenta activa', 'data-cm=', '/api/cuenta-activa', 'class="cacct"'])
      assert.ok(js.includes(s), `app.js lacks «${s}»`);
    const cfg = (await o.snapshot()).config;
    assert.equal(cfg.activeAccount, 'principal');
    assert.deepEqual(
      cfg.accounts.map(a => [a.id, a.weekPct]),
      [
        ['principal', null],
        ['b', null]
      ]
    );
  } finally {
    await o.stop();
  }
});

test('cuaderno: a robot proposes by CLI, Fabian approves, the search finds it and the robot shows its reads', async () => {
  const o = await startOffice();
  try {
    const bin = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'bin', 'office.mjs');
    const cli = (args, robot = 'uno') =>
      execFileSync(process.execPath, [bin, 'memoria', ...args], {
        env: { ...process.env, OFFICE_PORT: String(o.port), OFFICE_ROBOT: robot },
        encoding: 'utf8'
      });
    assert.equal((await o.api('POST', '/api/robots', libre('uno'))).status, 201);
    assert.match(cli(['buscar', 'merge']), /Sin notas/);
    // forbidden content is rejected (and the CLI fails)
    assert.throws(() => cli(['proponer', '--titulo', 'Clave', 'password: hunter2hunter2']), /rechazada/);
    assert.equal((await o.api('GET', '/api/memoria/propuestas')).body.propuestas.length, 0);
    // propose: from flags and the fact from stdin-less positional
    const out = cli([
      'proponer',
      '--titulo',
      'nr-infra se fusiona con --admin',
      '--tema',
      'merge, nr-infra',
      '--porque',
      'el ruleset exige un architect',
      '--cuando',
      'solo nr-infra',
      'Los PR de nr-infra se fusionan con gh pr merge --admin.'
    ]);
    assert.match(out, /enviada/);
    const props = (await o.api('GET', '/api/memoria/propuestas')).body.propuestas;
    assert.equal(props.length, 1);
    assert.equal(props[0].autor, 'robot uno');
    assert.match(props[0].cuerpo, /\*\*Por qué:\*\* el ruleset/);
    assert.equal((await o.snapshot()).memoria.propuestas, 1);
    // not searchable until approved
    assert.match(cli(['buscar', 'merge']), /Sin notas/);
    // a similar proposal reports «se parece a»
    assert.match(
      cli(['proponer', '--titulo', 'Fusionar nr-infra con admin', '--tema', 'merge', 'Otra vez lo mismo.']),
      /Se parece a «nr-infra se fusiona/
    );
    // approve with edited text, discard the duplicate (goes to the office Papelera)
    const all = (await o.api('GET', '/api/memoria/propuestas')).body.propuestas;
    const first = all.find(p => p.titulo.startsWith('nr-infra se fusiona')),
      dup = all.find(p => p !== first);
    const edited = `---\ntitulo: ${first.titulo}\ntema: merge, nr-infra\nalcance: oficina\n---\nEditada: usar --admin en nr-infra.`;
    assert.equal((await o.api('POST', `/api/memoria/propuestas/${first.id}/aprobar`, { texto: edited })).status, 200);
    assert.equal((await o.api('POST', `/api/memoria/propuestas/${dup.id}/descartar`, {})).status, 200);
    assert.ok(fs.readdirSync(path.join(o.base, 'papelera')).some(f => f.startsWith('cuaderno-propuesta-')));
    assert.equal((await o.snapshot()).memoria.propuestas, 0);
    assert.match(
      fs.readFileSync(path.join(o.data, 'memoria', 'INDICE.md'), 'utf8'),
      /nr-infra se fusiona con --admin — merge, nr-infra — notas\//
    );
    // the search finds it (accent-insensitive), and the robot window counts the read
    const found = cli(['buscar', 'FUSIÓN merge admin']);
    assert.match(found, /Editada: usar --admin/);
    assert.match(found, /alcance: oficina/);
    await waitFor(async () => (await o.robot('uno')).notasLeidas === 1, { what: 'la lectura en la ventana del robot' });
    const notas = (await o.api('GET', '/api/memoria/notas')).body.notas;
    assert.equal(notas[0].lecturas, 1, 'listing for the panel does not count; the one search that found it does');
    assert.match(notas[0].ultimaLectura, /^\d{4}-\d{2}-\d{2}$/, 'the last read day is recorded');
    assert.equal(notas[0].sinLeer, false);
    // a new proposal that resembles an approved note carries it, for the panel to warn before approving
    cli(['proponer', '--titulo', 'Fusionar nr-infra con admin otra vez', '--tema', 'merge, nr-infra', 'Repetida.']);
    const again = (await o.api('GET', '/api/memoria/propuestas')).body.propuestas;
    assert.equal(again[0].parecidas.length, 1);
    assert.match(again[0].parecidas[0].titulo, /nr-infra se fusiona/);
    // the notebook is in the health report (old proposals are reported, not deleted) and in the backup
    fs.writeFileSync(
      path.join(o.data, 'memoria', 'propuestas', 'antigua.md'),
      '---\ntitulo: Antigua\ncreada: 2020-01-01\nrevisar: 2020-04-01\n---\nUna propuesta olvidada.'
    );
    const cuad = (await o.api('GET', '/api/salud')).body.checks.find(c => c.label === 'Cuaderno');
    assert.equal(cuad.ok, false);
    assert.match(cuad.detail, /antigua/);
    assert.ok(fs.existsSync(path.join(o.data, 'memoria', 'propuestas', 'antigua.md')));
    const bk = JSON.parse(await (await fetch(`${o.url}/api/respaldo`)).text());
    assert.ok(Object.keys(bk.cuaderno.notas).length >= 1 && bk.cuaderno.propuestas.antigua);
    // an expired note is still returned, marked
    fs.writeFileSync(
      path.join(o.data, 'memoria', 'notas', 'vieja.md'),
      '---\ntitulo: Nota vieja de merge\ntema: merge\ncreada: 2025-01-01\nrevisar: 2025-04-01\n---\nAlgo de merge que ya venció.'
    );
    assert.match(cli(['buscar', 'vieja']), /⏳ por revisar/);
    assert.equal((await o.api('GET', '/api/memoria/resumen')).body.porRevisar, 1);
    assert.equal((await o.api('POST', '/api/memoria/notas/vieja/renovar', {})).status, 200);
    assert.equal((await o.api('GET', '/api/memoria/resumen')).body.porRevisar, 0);
    assert.equal((await o.api('DELETE', '/api/memoria/notas/vieja')).status, 200);
    assert.ok(!fs.existsSync(path.join(o.data, 'memoria', 'notas', 'vieja.md')));
    // the page serves the panel
    const app = await (await fetch(`${o.url}/app.js`)).text();
    assert.match(app, /cuadernoPanel/);
    assert.match(app, /Sin leer en 60\+ días/);
  } finally {
    await o.stop();
  }
});

test('cuaderno: a Bash command that matches avisar gets one reminder per robot, as information, and it counts as a read', async () => {
  const o = await startOffice();
  try {
    const bin = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'bin', 'office.mjs');
    const cli = (args, robot = 'uno') =>
      execFileSync(process.execPath, [bin, 'memoria', ...args], {
        env: { ...process.env, OFFICE_PORT: String(o.port), OFFICE_ROBOT: robot },
        encoding: 'utf8'
      });
    const dir = path.join(o.data, 'memoria', 'notas');
    fs.mkdirSync(dir, { recursive: true });
    const write = (id, avisar, body) =>
      fs.writeFileSync(
        path.join(dir, `${id}.md`),
        `---\ntitulo: Titulo ${id}\ntema: prueba\ncreada: 2026-11-26\nrevisar: 2027-02-26${avisar ? `\navisar: ${avisar}` : ''}\n---\n${body}`
      );
    write('ramas', 'git rebase, gh pr update-branch', 'No tocar ramas ajenas. Ver [[hermana]].');
    write('hermana', '', 'Nota enlazada, con cuerpo largo que no debe viajar en el aviso.');
    write('nube', 'terraform apply', 'Cuidado con la nube.');
    write('otra', 'terraform apply', 'Otra de la nube.');
    write('tercera', 'terraform apply', 'Tercera de la nube.');
    assert.equal((await o.api('POST', '/api/robots', libre('uno'))).status, 201);
    assert.equal((await o.api('POST', '/api/robots', libre('dos'))).status, 201);
    const pre = (robot, tool_name, tool_input) => o.hook(robot, { hook_event_name: 'PreToolUse', tool_name, tool_input });
    // no match: the answer is the same as before (nothing)
    assert.equal(await pre('uno', 'Bash', { command: 'git status' }), null);
    // match: one line with titles, never the body, and no permission decision
    const hit = await pre('uno', 'Bash', { command: 'git rebase main' });
    assert.equal(hit.hookSpecificOutput.hookEventName, 'PreToolUse');
    assert.match(hit.hookSpecificOutput.additionalContext, /Cuaderno: antes de esto, «Titulo ramas» \(office memoria ver ramas\)/);
    assert.ok(!/No tocar ramas ajenas/.test(hit.hookSpecificOutput.additionalContext), 'titles only');
    assert.equal(hit.hookSpecificOutput.permissionDecision, undefined, 'information, never a permission');
    // once per robot and note
    assert.equal(await pre('uno', 'Bash', { command: 'git rebase main' }), null);
    // another robot has its own memory of what it saw
    assert.match((await pre('dos', 'Bash', { command: 'git rebase main' })).hookSpecificOutput.additionalContext, /Titulo ramas/);
    // at most 2 notes per call; the third waits for the next matching command
    const two = (await pre('uno', 'Bash', { command: 'terraform apply' })).hookSpecificOutput.additionalContext;
    assert.equal((two.match(/office memoria ver/g) || []).length, 2);
    assert.match((await pre('uno', 'Bash', { command: 'cd x && terraform apply' })).hookSpecificOutput.additionalContext, /ver tercera/);
    // other tools do not trigger it, and a Skill is matched by its name
    assert.equal(await pre('dos', 'Read', { file_path: '/tmp/terraform apply' }), null);
    write('skill', 'nr-pr-review', 'Una vez por PR.');
    assert.match((await pre('dos', 'Skill', { skill: 'nr-pr-review' })).hookSpecificOutput.additionalContext, /ver skill/);
    // a new session (or /clear) forgets what it saw
    await o.hook('dos', { hook_event_name: 'SessionStart', source: 'clear', session_id: 's-dos' });
    assert.match((await pre('dos', 'Bash', { command: 'git rebase main' })).hookSpecificOutput.additionalContext, /Titulo ramas/);
    // the reminders count as reads, for the note and for the robot window
    await waitFor(async () => (await o.robot('uno')).notasLeidas === 4, { what: 'the reminders counted in the robot window' });
    const reads = JSON.parse(fs.readFileSync(path.join(o.data, 'memoria', 'lecturas.json'), 'utf8'));
    assert.equal(reads.notas.ramas, 3);
    // `ver` opens one note with its linked titles; the short search format prints one full note and the rest as lines
    const ver = cli(['ver', 'ramas']);
    assert.match(ver, /No tocar ramas ajenas/);
    assert.match(ver, /Ver también: «Titulo hermana» \(hermana\)/);
    assert.throws(() => cli(['ver', 'no-existe']), /No hay una nota/);
    const found = cli(['buscar', 'prueba']);
    assert.match(found, /^5 notas/);
    assert.equal((found.match(/^## /gm) || []).length, 1, 'only the best note comes in full');
    assert.match(found, /Titulo \w+ · prueba · \w+/, 'the others are one line: title · tema · id');
    assert.equal((cli(['buscar', 'prueba', '--todo']).match(/^## /gm) || []).length, 5, '--todo keeps the full format');
    // synonyms: the page edits them and the search expands with them
    assert.match((await o.api('GET', '/api/memoria/sinonimos')).body.texto, /merge/);
    assert.equal((await o.api('PUT', '/api/memoria/sinonimos', { texto: 'cloud, nube' })).status, 200);
    assert.match(cli(['buscar', 'cloud']), /Cuidado con la nube|Otra de la nube|Tercera de la nube/);
    // backlinks for the panel
    const notas = (await o.api('GET', '/api/memoria/notas')).body.notas;
    assert.deepEqual(notas.find(n => n.id === 'hermana').citadaPor, [{ id: 'ramas', titulo: 'Titulo ramas' }]);
  } finally {
    await o.stop();
  }
});

test('accounts: a reading saved by one office shows up in another office of the same building', async () => {
  const a = await startOffice({ accounts: ['b'], usage: { b: { s: 1, w: 37 } } });
  const at = Date.now(),
    weekEnd = at + 3 * 86400e3;
  const b = await startOffice({ accounts: ['b'], env: { AGENT_OFFICE_HOME: a.home, OFFICE_QUOTA_POLL_MS: '200' } });
  try {
    const weekPct = async o => (await o.snapshot()).config.accounts.find(x => x.id === 'b').weekPct;
    assert.equal(await weekPct(b), null, 'office B has never read account b');
    // Office A measured it: it lands in the shared file (what saveQuotaReading writes)
    fs.writeFileSync(path.join(a.home, 'cuota.json'), JSON.stringify({ b: { weekPct: 42, weekPctAt: at, weekEnd } }));
    await waitFor(async () => (await weekPct(b)) === 42, { what: 'the shared reading in office B' });
    assert.equal((await b.snapshot()).config.stats.quotaPct, 42);
  } finally {
    await b.stop();
    await a.stop();
  }
});

// Mandar a dormir: relevo diferido (daemon/lib/dormir.mjs). El Claude falso anota cada llamada en o.claudeCalls().
test('dormir: resumen, consola cerrada, dormido persistido y despertar manual con el mismo nombre', async () => {
  const o = await startOffice({ maxRobots: 3, robots: [{ name: 'lara', idx: 0, title: 'PR 9', note: 'espera a Ana', color: 3 }] });
  try {
    const oldSession = (await o.robot('lara')).sessionId;
    const bad = await o.api('POST', '/api/robots/lara/dormir', { cond: { kind: 'pr', ref: 'sin-numero', event: 'merged' } });
    assert.equal(bad.status, 409, 'una condición inválida no duerme a nadie');
    const r = await o.api('POST', '/api/robots/lara/dormir', { cond: { kind: 'manual' }, text: 'Revisa el CI y avísame' });
    assert.equal(r.status, 200);
    assert.equal(r.body.mode, 'resumen');
    assert.equal((await o.robot('lara')).dormirPending, true);
    assert.equal((await o.api('POST', '/api/robots/lara/dormir', { cond: { kind: 'manual' } })).status, 409, 'ya está por dormir');
    await o.hook('lara', { hook_event_name: 'Stop', last_assistant_message: '## Resumen\n- Falta el CI del PR 9: gh run watch 123.' });
    await waitFor(() => !o.windows().includes('lara'), { what: 'que se cierre su consola' });
    const list = (await o.api('GET', '/api/dormidos')).body.dormidos;
    assert.equal(list.length, 1);
    assert.equal(list[0].name, 'lara');
    assert.equal(list[0].condText, 'espera tu aviso');
    assert.match(list[0].summary, /gh run watch 123/);
    assert.ok(list[0].summaryPath, 'su resumen quedó archivado');
    assert.equal(await o.robot('lara'), undefined, 'ya no es un robot de la oficina');
    const saved = JSON.parse(fs.readFileSync(path.join(o.data, 'dormidos.json'), 'utf8'));
    assert.equal(saved[0].text, 'Revisa el CI y avísame');
    assert.equal(saved[0].title, 'PR 9');
    assert.equal(o.claudeCalls().length, 0, 'dormido no corre nada');
    assert.equal((await o.snapshot()).dormidos.length, 1);
    // Despertar ahora, con un mensaje extra.
    const w = await o.api('POST', '/api/dormidos/lara/despertar', { text: 'Ya merged el PR 8' });
    assert.equal(w.status, 200);
    const call = await waitFor(() => o.claudeCalls().find(c => c.includes('Despiertas de dormir')), { what: 'la llamada del robot despierto' });
    assert.match(call, /gh run watch 123/);
    assert.match(call, /Revisa el CI y avísame/);
    assert.match(call, /Ya merged el PR 8/);
    assert.match(call, /lo despertaste a mano/);
    const nuevo = await waitFor(async () => {
      const x = await o.robot('lara');
      return x && x.sessionId !== oldSession ? x : null;
    }, { what: 'el robot nuevo con el mismo nombre' });
    assert.equal(nuevo.title, 'PR 9');
    assert.equal(nuevo.note, 'espera a Ana');
    assert.equal(nuevo.color, 3);
    assert.deepEqual((await o.api('GET', '/api/dormidos')).body.dormidos, []);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(o.data, 'dormidos.json'), 'utf8')), []);
  } finally {
    await o.stop();
  }
});

test('dormir: trabajando se va al cerrar el turno; la hora lo despierta sola; se puede cambiar la condición y despedir', async () => {
  const o = await startOffice({ maxRobots: 3, robots: [{ name: 'nico', idx: 0, state: 'working' }, { name: 'olga', idx: 1 }] });
  try {
    const at = new Date(Date.now() + 2500).toISOString();
    const r = await o.api('POST', '/api/robots/nico/dormir', { cond: { kind: 'time', at }, text: 'sigue' });
    assert.equal(r.body.mode, 'al-cerrar-turno');
    assert.equal((await o.robot('nico')).dormirReq, true);
    await o.hook('nico', { hook_event_name: 'Stop', last_assistant_message: 'Me duermo hasta mañana.' });
    await waitFor(async () => (await o.robot('nico'))?.dormirPending, { what: 'que la oficina pida el resumen' });
    await o.hook('nico', { hook_event_name: 'Stop', last_assistant_message: '## Resumen de nico' });
    await waitFor(async () => (await o.api('GET', '/api/dormidos')).body.dormidos.length === 1, { what: 'el dormido' });
    await waitFor(() => o.claudeCalls().find(c => c.includes('Despiertas de dormir') && c.includes('llegó la hora')), {
      what: 'que la hora lo despierte',
      timeout: 20000
    });
    await waitFor(async () => !!(await o.robot('nico')) && !(await o.api('GET', '/api/dormidos')).body.dormidos.length, { what: 'que vuelva' });
    // olga: se cambia la condición y luego se despide (no vuelve).
    const od = await o.api('POST', '/api/robots/olga/dormir', { cond: { kind: 'manual' } });
    assert.equal(od.status, 200, JSON.stringify(od.body));
    await o.hook('olga', { hook_event_name: 'Stop', last_assistant_message: '## Resumen de olga' });
    await waitFor(async () => (await o.api('GET', '/api/dormidos')).body.dormidos.length === 1, { what: 'olga dormida' });
    const put = await o.api('PUT', '/api/dormidos/olga', { cond: { kind: 'time', at: new Date(Date.now() + 864e5).toISOString() }, text: 'otro' });
    assert.equal(put.status, 200);
    const d = (await o.api('GET', '/api/dormidos')).body.dormidos[0];
    assert.match(d.condText, /^despierta /);
    assert.equal(d.text, 'otro');
    assert.equal((await o.api('PUT', '/api/dormidos/olga', { cond: { kind: 'time', at: 'ayer' } })).status, 400);
    assert.equal((await o.api('DELETE', '/api/dormidos/olga')).status, 200);
    assert.deepEqual((await o.api('GET', '/api/dormidos')).body.dormidos, []);
    assert.equal(await o.robot('olga'), undefined);
  } finally {
    await o.stop();
  }
});

test('dormir: un robot con permiso pendiente no duerme; si falla el despertar queda dormido con su error y reintenta', async () => {
  const o = await startOffice({ maxRobots: 1, robots: [{ name: 'pepe', idx: 0 }, { name: 'quique', idx: 1 }] });
  try {
    await o.hook('pepe', { hook_event_name: 'UserPromptSubmit', prompt: 'haz algo' });
    await o.hook('pepe', { hook_event_name: 'Notification', message: 'Claude needs your permission to use Bash' });
    await waitFor(async () => (await o.robot('pepe'))?.needsPermission, { what: 'el permiso pendiente' });
    const r = await o.api('POST', '/api/robots/pepe/dormir', { cond: { kind: 'manual' } });
    assert.equal(r.status, 409);
    assert.match(r.body.error, /permiso/);
    await o.api('POST', '/api/robots/quique/dormir', { cond: { kind: 'manual' } });
    await o.hook('quique', { hook_event_name: 'Stop', last_assistant_message: '## Resumen de quique' });
    await waitFor(async () => (await o.api('GET', '/api/dormidos')).body.dormidos.length === 1, { what: 'quique dormido' });
    // Con el tope en 1 robot trabajando, pepe ocupa el cupo? pepe está en input (cuenta): el lanzamiento falla.
    const w = await o.api('POST', '/api/dormidos/quique/despertar', {});
    assert.equal(w.status, 409, 'sin cupo no entra');
    const d = (await o.api('GET', '/api/dormidos')).body.dormidos[0];
    assert.match(d.lastError, /robots trabajando/);
  } finally {
    await o.stop();
  }
});

test('dormir: una sala se duerme entera, queda dormida sin cerrarse y despierta junta en la misma sala', async () => {
  const o = await startOffice({ maxRobots: 4, robots: [{ name: 'ana', idx: 0 }, { name: 'beto', idx: 1 }, { name: 'carla', idx: 2 }] });
  try {
    const sala = (await o.api('POST', '/api/salas', { name: 'Epica dormilona' })).body.id;
    for (const n of ['ana', 'beto']) assert.equal((await o.api('POST', `/api/robots/${n}/sala`, { sala })).status, 200);
    assert.equal((await o.api('POST', '/api/salas/nadie/dormir', { cond: { kind: 'manual' } })).status, 404);
    const r = await o.api('POST', `/api/salas/${sala}/dormir`, { cond: { kind: 'manual' }, text: 'Sigan con la épica' });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.robots.sort(), ['ana', 'beto']);
    for (const n of ['ana', 'beto']) await o.hook(n, { hook_event_name: 'Stop', last_assistant_message: `## Resumen de ${n}` });
    await waitFor(async () => (await o.api('GET', '/api/dormidos')).body.dormidos.length === 2, { what: 'los dos dormidos' });
    const s = (await o.snapshot()).salas.find(x => x.id === sala);
    assert.equal(s.asleep, true);
    assert.equal(s.sleepers, 2);
    assert.equal((await o.api('DELETE', `/api/salas/${sala}`)).status, 409, 'una sala dormida no se cierra');
    assert.ok((await o.robot('carla')), 'carla, fuera de la sala, sigue despierta');
    assert.match(fs.readFileSync(path.join(o.data, 'salas', sala, 'HILO.md'), 'utf8'), /se fue a dormir/);
    // Despertar a uno despierta a toda la sala, con su mensaje.
    assert.equal((await o.api('POST', '/api/dormidos/ana/despertar', {})).status, 200);
    await waitFor(async () => (await o.robot('ana'))?.place.sala === sala && (await o.robot('beto'))?.place.sala === sala, { what: 'los dos de vuelta en su sala' });
    await waitFor(() => o.claudeCalls().filter(c => c.includes('Sigan con la épica')).length === 2, { what: 'los dos prompts con su mensaje' });
    assert.equal((await o.snapshot()).salas.find(x => x.id === sala).asleep, false);
    assert.deepEqual((await o.api('GET', '/api/dormidos')).body.dormidos, []);
  } finally {
    await o.stop();
  }
});

test('cambios contra main: rama con 2 commits y un pendiente, robot en main con un commit, y ruido fuera de git filtrado', async () => {
  const o = await startOffice();
  const extra = fs.mkdtempSync('/var/tmp/ao-cambios-');
  try {
    const sh = (dir, ...a) => execFileSync('git', ['-C', dir, '-c', 'user.email=t@t', '-c', 'user.name=Tester', ...a], { stdio: 'pipe' }).toString();
    // a fake remote: a bare repo as origin, origin/HEAD → main
    const mkRepo = name => {
      const bare = path.join(extra, `${name}.git`),
        repo = path.join(o.ws, name);
      execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
      fs.mkdirSync(repo, { recursive: true });
      sh(repo, 'init', '-q', '-b', 'main');
      fs.writeFileSync(path.join(repo, 'base.go'), 'uno\n');
      sh(repo, 'add', '.');
      sh(repo, 'commit', '-qm', 'base');
      sh(repo, 'remote', 'add', 'origin', bare);
      sh(repo, 'push', '-q', '-u', 'origin', 'main');
      sh(repo, 'remote', 'set-head', 'origin', 'main');
      return repo;
    };
    const feat = mkRepo('feat'),
      onMain = mkRepo('onmain');
    await sleep(1200);
    await o.api('POST', '/api/robots', libre('dev'));
    await sleep(1200);
    const edit = (tool, f, cwd = feat) => o.hook('dev', { hook_event_name: 'PostToolUse', tool_name: tool, cwd, tool_input: { file_path: f } });
    // branch with 2 commits and one pending change + one untracked file
    sh(feat, 'checkout', '-q', '-b', 'feat-x');
    fs.writeFileSync(path.join(feat, 'f1.go'), 'a\n');
    sh(feat, 'add', '.');
    sh(feat, 'commit', '-qm', 'Add f1');
    fs.writeFileSync(path.join(feat, 'f2.go'), 'b\n');
    sh(feat, 'add', '.');
    sh(feat, 'commit', '-qm', 'Add f2');
    fs.writeFileSync(path.join(feat, 'f1.go'), 'a\nmas\n'); // pending on a file the branch added
    fs.writeFileSync(path.join(feat, 'nuevo.go'), 'n\n'); // untracked
    await edit('Write', path.join(feat, 'f1.go'));
    await edit('Write', path.join(feat, 'f2.go'));
    await edit('Write', path.join(feat, 'nuevo.go'));
    // robot on main with one new commit (local main ahead of origin/main)
    fs.writeFileSync(path.join(onMain, 'm.go'), 'm\n');
    sh(onMain, 'add', '.');
    sh(onMain, 'commit', '-qm', 'Add m');
    await edit('Write', path.join(onMain, 'm.go'), onMain);
    // outside git: temporary, a document of the workspace, and a plain file in a folder that is no noise
    const tmpFile = path.join(os.tmpdir(), `ao-ruido-${process.pid}.log`);
    fs.writeFileSync(tmpFile, 'x');
    const docFile = path.join(o.ws, 'docs', 'nota.md');
    fs.writeFileSync(docFile, '# n\n');
    const otro = path.join(extra, 'otro.sh'); // not a document type of trackDoc
    fs.writeFileSync(otro, 'o');
    for (const f of [tmpFile, docFile, otro]) await edit('Write', f);
    await waitFor(async () => (await o.snapshot()).robots.find(r => r.name === 'dev')?.files === 7, { what: 'que cuente 7 archivos' });

    sh(feat, 'fetch', '-q', 'origin'); // writes FETCH_HEAD: the date of the last fetch
    const c = (await o.api('GET', '/api/robots/dev/cambios')).body;
    const rf = c.repos.find(r => r.name.endsWith('feat'));
    assert.equal(rf.branch, 'feat-x');
    assert.equal(rf.base, 'origin/main');
    assert.equal(rf.baseName, 'main');
    assert.equal(rf.isBase, false);
    assert.equal(rf.ahead, 2);
    assert.equal(rf.hasUpstream, false);
    assert.equal(rf.defMode, 'main');
    assert.deepEqual(
      rf.modes.main.files.map(f => [f.shown, f.status, f.pending]).sort(),
      [
        ['f1.go', 'nuevo', true],
        ['f2.go', 'nuevo', false],
        ['nuevo.go', 'nuevo', true]
      ]
    );
    assert.equal(rf.modes.main.files.find(f => f.shown === 'f1.go').add, 2, 'committed line plus the pending one');
    assert.deepEqual(rf.modes.pend.files.map(f => f.shown).sort(), ['f1.go', 'nuevo.go']);
    assert.deepEqual(rf.modes.last.commits.map(x => x.subject), ['Add f2', 'Add f1']);
    assert.equal(rf.modes.last.commits[0].files[0].shown, 'f2.go');
    assert.match(rf.summary, /2 commits adelante de main/);
    assert.match(rf.summary, /sin push/);
    assert.ok(rf.fetchAt, 'FETCH_HEAD exists after the fetch');
    assert.equal(c.repos.find(r => r.name.endsWith('onmain')).fetchAt, null, 'never fetched there: no date');

    const rm = c.repos.find(r => r.name.endsWith('onmain'));
    assert.equal(rm.branch, 'main');
    assert.equal(rm.isBase, true);
    assert.equal(rm.defMode, 'last');
    assert.equal(rm.ahead, 1);
    assert.deepEqual(rm.modes.last.commits.map(x => [x.subject, x.fallback, x.files.map(f => f.shown)]), [['Add m', false, ['m.go']]]);
    assert.equal(rm.modes.pend.count, 0);
    assert.match(rm.summary, /^En main: todo commiteado, 1 commit adelante de origin\/main/);

    // outside git: only the folder that is no noise; the /tmp file and the docs/ document are filtered
    assert.deepEqual(c.outside.map(f => f.path), [fs.realpathSync(otro)]);
    assert.equal(c.outsideHidden.doc, 1);
    assert.equal(c.outsideHidden.ignore, 1);
    fs.rmSync(tmpFile, { force: true });

    // the zone gets the same per-repo data
    const ov = (await o.api('GET', '/api/cambios')).body;
    assert.equal(ov.owners[0].repos.find(r => r.name.endsWith('feat')).modes.main.count, 3);

    // viewer: «Contra main» goes from the merge-base to the work tree; a commit hash from «Último commit»
    const q = (params) => o.api('GET', `/api/cambios/diff?${new URLSearchParams(params)}`);
    const mb = sh(feat, 'merge-base', 'HEAD', 'origin/main').trim();
    const d = (await q({ path: path.join(feat, 'f1.go'), owner: 'dev', base: mb })).body;
    assert.equal(d.source, 'base');
    assert.match(d.text, /^\+mas$/m);
    assert.match(d.text, /^\+a$/m);
    const dn = (await q({ path: path.join(feat, 'nuevo.go'), owner: 'dev', base: mb })).body;
    assert.match(dn.text, /^@@ -0,0 \+1,1 @@/, 'untracked: all added');
    const h2 = rf.modes.last.commits[0].hash;
    const dc = (await q({ path: path.join(feat, 'f2.go'), owner: 'dev', commit: h2 })).body;
    assert.equal(dc.source, 'commit');
    assert.equal(dc.commit.subject, 'Add f2');
    // a hash that exists but is not an ancestor of HEAD is refused as a base
    sh(feat, 'checkout', '-q', '--orphan', 'otra');
    sh(feat, 'commit', '-q', '--allow-empty', '-m', 'huérfano');
    const orphan = sh(feat, 'rev-parse', 'HEAD').trim();
    sh(feat, 'checkout', '-q', 'feat-x');
    assert.equal((await q({ path: path.join(feat, 'f1.go'), owner: 'dev', base: orphan })).status, 400);
    assert.equal((await q({ path: path.join(feat, 'f1.go'), owner: 'dev', base: 'origin/main' })).status, 400);
  } finally {
    await o.stop();
    fs.rmSync(extra, { recursive: true, force: true });
  }
});

// Coordinador (daemon/lib/coordinador.mjs): one `claude -p` per message, here a fake that spends nothing.
const FAKE_COORD = path.resolve(path.dirname(new URL(import.meta.url).pathname), 'claude-coordinador-falso.mjs');
const coordOffice = async (opts = {}) => {
  const log = path.join(os.tmpdir(), `coord-calls-${process.pid}-${Math.random().toString(36).slice(2)}.log`);
  const o = await startOffice({ ...opts, env: { OFFICE_COORD_BIN: FAKE_COORD, FAKE_COORD_LOG: log, ANTHROPIC_API_KEY: 'sk-test', ...opts.env } });
  o.coordCalls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []);
  const stop = o.stop;
  o.stop = async () => {
    fs.rmSync(log, { force: true });
    await stop();
  };
  return o;
};

test('coordinador: answers a question with one claude -p call without tools, key or session', async () => {
  const o = await coordOffice();
  try {
    await o.api('POST', '/api/robots', libre('rex', 'QA-142 revisar'));
    await waitFor(() => o.windows().includes('rex'), { what: 'la consola' });
    const r = await o.api('POST', '/api/coordinador/mensaje', { text: '¿cómo va QA-142?' });
    assert.equal(r.status, 200);
    assert.match(r.body.text, /^Respuesta a: ¿cómo va QA-142\?/);
    assert.equal(r.body.usage.in, 700);
    const [call] = o.coordCalls();
    for (const f of ['-p', '--no-session-persistence', '--strict-mcp-config', '--include-partial-messages']) assert.ok(call.args.includes(f), f);
    assert.equal(call.args[call.args.indexOf('--model') + 1], 'haiku');
    assert.equal(call.args[call.args.indexOf('--tools') + 1], '');
    assert.equal(call.args[call.args.indexOf('--setting-sources') + 1], '');
    assert.ok(call.args.includes('--system-prompt-file') && !call.args.includes('--plugin-dir'), 'no skills yet: no plugin dir');
    assert.equal(call.key, '', 'ANTHROPIC_API_KEY never reaches it');
    assert.match(call.prompt, /\[Estado de la oficina ahora\][\s\S]*- rex \[/, 'the current state travels with the question');
    const g = (await o.api('GET', '/api/coordinador')).body;
    assert.deepEqual(g.messages.map(m => m.role), ['user', 'assistant']);
    assert.equal(g.totals.calls, 1);
    assert.equal(g.model, 'haiku');
    assert.equal((await o.snapshot()).coord.messages.length, 2, 'the snapshot carries it too');
    // a robot named like it never shows in the coordinator, and the coordinator never takes a desk
    assert.deepEqual((await o.snapshot()).robots.map(x => x.name), ['rex']);
  } finally {
    await o.stop();
  }
});

test('coordinador: history travels trimmed, one call at a time, and «Limpiar» empties the context but keeps the file', async () => {
  const o = await coordOffice();
  try {
    const first = o.api('POST', '/api/coordinador/mensaje', { text: 'primera' });
    await sleep(80);
    assert.equal((await o.api('GET', '/api/coordinador')).body.busy, true);
    const second = await o.api('POST', '/api/coordinador/mensaje', { text: 'segunda a la vez' });
    assert.equal(second.status, 409);
    assert.equal((await first).status, 200);
    assert.equal((await o.api('POST', '/api/coordinador/mensaje', { text: 'tercera' })).status, 200);
    const calls = o.coordCalls();
    assert.equal(calls.length, 2, 'the rejected message never called claude');
    assert.match(calls[1].prompt, /\[Conversación reciente\]\nTú: primera\nCoordinador: Respuesta a: primera/);
    assert.equal((await o.api('POST', '/api/coordinador/limpiar')).status, 200);
    await o.api('POST', '/api/coordinador/mensaje', { text: 'cuarta' });
    assert.ok(!o.coordCalls()[2].prompt.includes('[Conversación reciente]'), 'cleared: no history');
    const g = (await o.api('GET', '/api/coordinador')).body;
    assert.equal(g.messages.length, 6);
    assert.deepEqual(g.messages.map(m => m.old), [true, true, true, true, false, false], 'the old conversation stays, folded');
    assert.ok(fs.existsSync(path.join(o.data, 'coordinador.json')));
    assert.equal((await o.api('POST', '/api/coordinador/mensaje', { text: '  ' })).status, 400);
  } finally {
    await o.stop();
  }
});

test('coordinador: the model is changeable and a failing call is reported without a card', async () => {
  const o = await coordOffice();
  try {
    assert.equal((await o.api('POST', '/api/coordinador/modelo', { model: 'gpt' })).status, 400);
    assert.equal((await o.api('POST', '/api/coordinador/modelo', { model: 'sonnet' })).status, 200);
    await o.api('POST', '/api/coordinador/mensaje', { text: 'hola' });
    const call = o.coordCalls()[0];
    assert.equal(call.args[call.args.indexOf('--model') + 1], 'sonnet');
    const bad = await o.api('POST', '/api/coordinador/mensaje', { text: 'esto falla' });
    assert.equal(bad.status, 502);
    const g = (await o.api('GET', '/api/coordinador')).body;
    assert.equal(g.busy, false);
    assert.match(g.messages.at(-1).text, /^✗ .*boom/);
  } finally {
    await o.stop();
  }
});

test('coordinador: it runs on the active account, like a new robot', async () => {
  const o = await coordOffice({ accounts: ['b'] });
  try {
    await o.api('POST', '/api/cuenta-activa', { id: 'b' });
    await o.api('POST', '/api/coordinador/mensaje', { text: 'hola' });
    assert.equal(o.coordCalls()[0].config, o.accDir('b'));
  } finally {
    await o.stop();
  }
});

test('coordinador: an order is a card; «Hacer» runs it through the office and leaves an office note, no new call', async () => {
  const o = await coordOffice();
  try {
    const r = await o.api('POST', '/api/coordinador/mensaje', { text: 'crea la sala de prueba' });
    assert.equal(r.body.actions.length, 1);
    const card = r.body.actions[0];
    assert.equal(card.status, 'pendiente');
    assert.match(card.summary, /Crear la sala «Sala de prueba» \(QA-1\)/);
    assert.equal((await o.snapshot()).salas.length, 0, 'nothing happens without a click');
    const done = await o.api('POST', `/api/coordinador/accion/${card.id}`, { decision: 'hacer' });
    assert.equal(done.body.status, 'hecha');
    const s = (await o.snapshot()).salas;
    assert.deepEqual([s.length, s[0].name, s[0].key], [1, 'Sala de prueba', 'QA-1']);
    assert.equal(o.coordCalls().length, 1, 'executing spends no tokens');
    const g = (await o.api('GET', '/api/coordinador')).body;
    assert.equal(g.messages.at(-1).role, 'office');
    assert.match(g.messages.at(-1).text, /^✓ Sala «Sala de prueba» creada/);
    assert.equal(g.messages.find(m => m.actions).actions[0].status, 'hecha');
    assert.equal((await o.api('POST', `/api/coordinador/accion/${card.id}`, { decision: 'hacer' })).status, 409, 'only once');
    assert.equal((await o.api('POST', '/api/coordinador/accion/nada', { decision: 'hacer' })).status, 404);
    // the next question sees the outcome
    await o.api('POST', '/api/coordinador/mensaje', { text: 'y ahora' });
    assert.match(o.coordCalls()[1].prompt, /Oficina: ✓ Sala «Sala de prueba» creada/);
  } finally {
    await o.stop();
  }
});

test('coordinador: «Cancelar» does nothing; an encargo launches a robot with the same path as «Nuevo encargo»', async () => {
  const o = await coordOffice();
  try {
    const a = (await o.api('POST', '/api/coordinador/mensaje', { text: 'lanza un robot' })).body.actions[0];
    assert.equal((await o.api('POST', `/api/coordinador/accion/${a.id}`, { decision: 'cancelar' })).body.status, 'cancelada');
    assert.deepEqual((await o.snapshot()).robots, []);
    const b = (await o.api('POST', '/api/coordinador/mensaje', { text: 'lanza un robot' })).body.actions[0];
    assert.equal((await o.api('POST', `/api/coordinador/accion/${b.id}`, { decision: 'hacer' })).body.status, 'hecha');
    await waitFor(() => o.windows().includes('hijo-coord'), { what: 'la consola del robot lanzado' });
    const r = await o.robot('hijo-coord');
    assert.equal(r.origin, 'Pedido al coordinador');
    assert.equal(r.title, 'Prueba');
  } finally {
    await o.stop();
  }
});

test('coordinador: an action on the coordinator itself, or on a robot that is not there, never becomes a card', async () => {
  const o = await coordOffice();
  try {
    for (const text of ['dormir al coordinador', 'baja a ghost']) {
      const r = await o.api('POST', '/api/coordinador/mensaje', { text });
      assert.deepEqual(r.body.actions, [], text);
    }
    const g = (await o.api('GET', '/api/coordinador')).body;
    const notes = g.messages.filter(m => m.role === 'office').map(m => m.text);
    assert.match(notes[0], /✗ Descarté una orden: El coordinador no puede ser el objetivo/);
    assert.match(notes[1], /No hay un robot llamado ghost/);
  } finally {
    await o.stop();
  }
});

test('coordinador: «office coord» asks the same route and confirms a card with --hacer', async () => {
  const o = await coordOffice();
  try {
    const dir = path.join(o.home, 'oficinas', 'prueba');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'office.json'), JSON.stringify({ port: o.port, session: o.session }));
    const bin = path.join(import.meta.dirname, '../bin/office.mjs');
    const cli = (...a) => execFileSync(process.execPath, [bin, 'coord', 'prueba', ...a], { env: { ...process.env, AGENT_OFFICE_HOME: o.home }, encoding: 'utf8' });
    const out = cli('crea la sala de prueba');
    assert.match(out, /Propongo esto\./);
    assert.match(out, /→ Propone: Crear la sala «Sala de prueba»/);
    const id = out.match(/--hacer (\w+)/)[1];
    assert.match(cli('--hacer', id), /Sala «Sala de prueba» creada/);
    assert.equal((await o.snapshot()).salas.length, 1);
  } finally {
    await o.stop();
  }
});

// Building coordinator (daemon/lib/coordinador-edificio.mjs): two isolated offices, an isolated lobby and a fake claude.
// The lobby has its own home (AGENT_OFFICE_HOME), so its conversation lands in <home>/edificio/coordinador.json.
const buildingRig = async () => {
  const net = await import('node:net');
  const { spawn } = await import('node:child_process');
  const nr = await coordOffice();
  const legacy = await coordOffice();
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'office-lobby-'));
  fs.mkdirSync(path.join(base, 'principal'));
  fs.writeFileSync(path.join(base, 'principal', '.claude.json'), JSON.stringify({ additionalModelOptionsCache: FABLE }));
  const home = path.join(base, 'home');
  const reg = (name, port, data) => {
    fs.mkdirSync(path.join(home, 'oficinas', name), { recursive: true });
    fs.writeFileSync(path.join(home, 'oficinas', name, 'office.json'), JSON.stringify({ port, session: `office-lobby-${name}`, data }));
  };
  reg('nr', nr.port, nr.data);
  reg('legacy', legacy.port, legacy.data);
  const idle = path.join(base, 'idle');
  fs.mkdirSync(idle);
  reg('apagada', 1, idle); // registered but stopped: no daemon.lock
  const port = await new Promise(res => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => res(p));
    });
  });
  const log = path.join(base, 'lobby-calls.log');
  const proc = spawn(process.execPath, [path.join(import.meta.dirname, '..', 'bin', 'office.mjs'), '__lobby-serve', String(port)], {
    env: { ...process.env, AGENT_OFFICE_HOME: home, OFFICE_PRINCIPAL_DIR: path.join(base, 'principal'), OFFICE_COORD_BIN: FAKE_COORD, FAKE_COORD_LOG: log, ANTHROPIC_API_KEY: 'sk-test' },
    stdio: 'ignore'
  });
  fs.writeFileSync(path.join(home, 'lobby.json'), JSON.stringify({ pid: proc.pid, port }));
  const url = `http://127.0.0.1:${port}`;
  const rig = {
    nr,
    legacy,
    home,
    url,
    file: path.join(home, 'edificio', 'coordinador.json'),
    calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []),
    async api(method, p, body, headers = {}) {
      const res = await fetch(url + p, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: res.status, body: await res.json().catch(() => ({})) };
    },
    ask: text => rig.api('POST', '/api/edificio/coordinador/mensaje', { text }),
    view: async () => (await rig.api('GET', '/api/edificio/coordinador')).body,
    decide: (id, decision) => rig.api('POST', `/api/edificio/coordinador/accion/${id}`, { decision }),
    async stop() {
      proc.kill();
      fs.rmSync(base, { recursive: true, force: true });
      await nr.stop();
      await legacy.stop();
    }
  };
  try {
    await waitFor(async () => (await fetch(`${url}/api/offices`)).ok, { what: 'the building to start' });
  } catch (e) {
    await rig.stop();
    throw e;
  }
  return rig;
};

test('building coordinator: a question across offices is ONE call with each office summary and spends nothing in the offices', async () => {
  const b = await buildingRig();
  try {
    await b.nr.api('POST', '/api/robots', libre('rex', 'QA-142 revisar el PR'));
    await b.legacy.api('POST', '/api/robots', libre('zeta', 'QA-142 también aquí'));
    await waitFor(() => b.nr.windows().includes('rex') && b.legacy.windows().includes('zeta'), { what: 'the two consoles' });
    const r = await b.ask('¿dónde se trabaja QA-142?');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.match(r.body.text, /Respuesta a: ¿dónde se trabaja QA-142\?/);
    const [call] = b.calls();
    assert.equal(b.calls().length, 1, 'one claude call for two offices');
    assert.match(call.prompt, /\[Estado del edificio ahora\]\nEdificio · 3 oficinas \(2 en marcha\)/);
    assert.match(call.prompt, /Oficina «nr»[\s\S]*- rex \[/, 'the id of the office, not the shown name');
    assert.match(call.prompt, /Oficina «legacy»[\s\S]*- zeta \[/);
    assert.match(call.prompt, /Oficina «apagada»: está detenida/);
    assert.ok(call.prompt.length < 9500, `the prompt stays small (${call.prompt.length})`);
    assert.ok(call.args.includes('--no-session-persistence') && call.args.includes('haiku'));
    assert.equal(call.args[call.args.indexOf('--tools') + 1], '', 'no tools');
    assert.match(call.args[call.args.indexOf('--append-system-prompt') + 1], /Coordinador del Edificio[\s\S]*¿en qué oficina\?/);
    assert.equal(call.key, '', 'never the API key');
    assert.equal(b.nr.coordCalls().length + b.legacy.coordCalls().length, 0, 'the offices spent nothing');
    // the conversation lives in the lobby home; «Limpiar contexto» empties the context but keeps the file
    assert.equal(JSON.parse(fs.readFileSync(b.file, 'utf8')).messages.length, 2);
    await b.ask('segunda');
    assert.match(b.calls()[1].prompt, /\[Conversación reciente\]\nTú: ¿dónde se trabaja QA-142\?/);
    assert.equal((await b.api('POST', '/api/edificio/coordinador/limpiar')).status, 200);
    await b.ask('tercera');
    assert.ok(!b.calls()[2].prompt.includes('[Conversación reciente]'));
    const v = await b.view();
    assert.equal(v.messages.length, 6);
    assert.equal(v.messages.filter(m => m.old).length, 4, 'the old conversation stays visible, folded');
    assert.deepEqual(v.offices.map(o => [o.name, o.running]), [['apagada', false], ['legacy', true], ['nr', true]]);
    // the page: the gold figure at the reception opens the window, whose Markdown comes from the office page files
    const page = await (await fetch(`${b.url}/`)).text();
    assert.ok(page.includes('id="coord-bot"') && page.includes('coordSVG(COORD_GOLD)') && page.includes('id="cd"'));
    for (const f of ['marked', 'purify']) assert.equal((await fetch(`${b.url}/vendor/${f}.min.js`)).status, 200);
    assert.equal((await fetch(`${b.url}/vendor/../daemon/daemon.mjs`)).status, 404, 'only the two vendor files');
    assert.equal((await b.ask('  ')).status, 400);
    assert.equal((await b.api('POST', '/api/edificio/coordinador/modelo', { model: 'gpt' })).status, 400);
    assert.equal((await b.api('POST', '/api/edificio/coordinador/modelo', { model: 'sonnet' })).status, 200);
    await b.ask('cuarta');
    assert.ok(b.calls()[3].args.includes('sonnet'));
    assert.equal((await b.ask('esto falla')).status, 502);
    assert.match((await b.view()).messages.at(-1).text, /^✗/);
  } finally {
    await b.stop();
  }
});

test('building coordinator: an order names its office; «Hacer» runs it there and leaves a note in that office coordinator', async () => {
  const b = await buildingRig();
  try {
    const r = await b.ask('en nr crea una sala');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const [card] = r.body.actions;
    assert.equal(card.oficina, 'nr');
    assert.match(card.summary, /^En «nr»: Crear la sala «Sala del edificio»/);
    assert.equal(card.status, 'pendiente');
    assert.equal((await b.nr.snapshot()).salas.length, 0, 'nothing runs before «Hacer»');
    const done = await b.decide(card.id, 'hacer');
    assert.equal(done.body.status, 'hecha');
    assert.match(done.body.result, /En «nr»: Sala «Sala del edificio» creada/);
    assert.equal((await b.nr.snapshot()).salas.length, 1, 'it ran in nr');
    assert.equal((await b.legacy.snapshot()).salas.length, 0, 'and not in legacy');
    assert.equal(b.calls().length, 1, 'executing spends no tokens');
    // nr coordinator conversation has the note, and its next answer knows
    const g = (await b.nr.api('GET', '/api/coordinador')).body;
    assert.match(g.messages.at(-1).text, /^Desde el edificio · ✓ Sala «Sala del edificio» creada/);
    assert.equal(g.messages.at(-1).role, 'office');
    await b.nr.api('POST', '/api/coordinador/mensaje', { text: 'y ahora' });
    assert.match(b.nr.coordCalls()[0].prompt, /Oficina: Desde el edificio · ✓ Sala «Sala del edificio» creada/);
    assert.equal((await b.decide(card.id, 'hacer')).status, 409, 'only once');
    assert.equal((await b.decide('nada', 'hacer')).status, 404);
    // the order is checked again by the office as it is when it arrives: a sleeper that is not there is an error, not a crash
    const bad = (await b.ask('en nr duerme a rex')).body;
    assert.equal(bad.actions.length, 0, 'rex is not in nr: no card');
    assert.match((await b.view()).messages.at(-1).text, /Descarté una orden: En «nr»: No hay un robot llamado rex/);
    // «Cancelar» does nothing
    const c = (await b.ask('en legacy crea una sala')).body.actions[0];
    assert.equal((await b.decide(c.id, 'cancelar')).body.status, 'cancelada');
    assert.equal((await b.legacy.snapshot()).salas.length, 0);
  } finally {
    await b.stop();
  }
});

test('building coordinator: an unknown, missing or stopped office never becomes a card', async () => {
  const b = await buildingRig();
  try {
    const notes = async () => (await b.view()).messages.filter(m => m.role === 'office').map(m => m.text);
    for (const [q, re] of [
      ['en fantasma crea una sala', /No hay una oficina «fantasma»\. Las del edificio: apagada, legacy, nr/],
      ['crea una sala', /Falta la oficina: ¿en qué oficina\?/],
      ['en apagada crea una sala', /La oficina «apagada» está detenida/]
    ]) {
      const r = await b.ask(q);
      assert.equal(r.status, 200);
      assert.equal(r.body.actions.length, 0, q);
      assert.match((await notes()).at(-1), re);
    }
    assert.equal((await b.nr.snapshot()).salas.length + (await b.legacy.snapshot()).salas.length, 0);
  } finally {
    await b.stop();
  }
});

test('office coordinador/ejecutar: only the building can send an order, and the office checks it', async () => {
  const o = await coordOffice();
  try {
    const sala = { action: { tipo: 'sala', nombre: 'Directa' } };
    const post = (headers, body = sala) =>
      fetch(`${o.url}/api/coordinador/ejecutar`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
    assert.equal((await post({})).status, 403, 'no building header');
    assert.equal((await post({ 'X-Office-Building': 'si' })).status, 403, 'wrong value');
    assert.equal((await post({ 'X-Office-Building': 'coordinador-edificio', Origin: 'https://evil.example' })).status, 403, 'a foreign page, even with the header');
    assert.equal((await o.snapshot()).salas.length, 0);
    const ok = { 'X-Office-Building': 'coordinador-edificio' };
    const bad = await post(ok, { action: { tipo: 'baja', robot: 'ghost' } });
    assert.equal(bad.status, 400);
    assert.match((await bad.json()).error, /No hay un robot llamado ghost/);
    assert.equal((await post(ok, { action: { tipo: 'dormir', robot: 'coordinador', manual: true } })).status, 400, 'nobody touches the coordinator');
    assert.equal((await post(ok, {})).status, 400);
    assert.equal(o.coordCalls().length, 0, 'no model call at all');
    const good = await post(ok);
    assert.equal(good.status, 200);
    assert.match((await good.json()).result, /Sala «Directa» creada/);
    assert.equal((await o.snapshot()).salas.length, 1);
    // estado: no model either, and the question makes what it names come in full
    await o.api('POST', '/api/robots', libre('rex', 'QA-142 revisar'));
    await waitFor(() => o.windows().includes('rex'), { what: 'the console' });
    const est = (await o.api('GET', '/api/coordinador/estado?q=QA-142&cap=2000')).body;
    assert.match(est.text, /- rex \[.*encargo: /);
    assert.ok(est.text.length <= 2000);
    assert.deepEqual(est.ctx.robots, ['rex']);
    assert.equal(o.coordCalls().length, 0);
    // the lobby rejects other pages too
    const b = await buildingRig();
    try {
      const evil = await b.api('POST', '/api/edificio/coordinador/mensaje', { text: 'hola' }, { Origin: 'https://evil.example' });
      assert.equal(evil.status, 403);
      assert.equal(b.calls().length, 0);
    } finally {
      await b.stop();
    }
  } finally {
    await o.stop();
  }
});

test('building coordinator: «Preguntar a <oficina>» is the only card that spends a second call, and only once confirmed', async () => {
  const b = await buildingRig();
  try {
    const r = (await b.ask('pregunta al coordinador en legacy')).body;
    const [card] = r.actions;
    assert.equal(card.tipo, 'preguntar');
    assert.match(card.summary, /Preguntarle al coordinador de «legacy».*gasta una llamada extra/);
    assert.equal(b.legacy.coordCalls().length, 0, 'proposing does not ask');
    const no = (await b.ask('pregunta al coordinador en nr')).body.actions[0];
    assert.equal((await b.decide(no.id, 'cancelar')).body.status, 'cancelada');
    assert.equal(b.nr.coordCalls().length, 0, 'cancelled: nothing spent');
    const done = await b.decide(card.id, 'hacer');
    assert.equal(done.body.status, 'hecha', JSON.stringify(done.body));
    assert.match(done.body.result, /^Coordinador de «legacy»: Respuesta a: \(Desde el edificio\) ¿cómo vas con QA-142\?/);
    assert.equal(b.legacy.coordCalls().length, 1, 'the office coordinator made its own call');
    assert.equal(b.nr.coordCalls().length, 0);
    assert.equal(b.calls().length, 2, 'the two questions to the building, none for the card');
    const g = (await b.legacy.api('GET', '/api/coordinador')).body;
    assert.match(g.messages[0].text, /^\(Desde el edificio\) ¿cómo vas con QA-142\?/, 'it is in that office conversation');
  } finally {
    await b.stop();
  }
});

test('building coordinator: «office coord edificio» asks the lobby and confirms a card; the name is reserved', async () => {
  const b = await buildingRig();
  try {
    const bin = path.join(import.meta.dirname, '../bin/office.mjs');
    const cli = (...a) => execFileSync(process.execPath, [bin, 'coord', 'edificio', ...a], { env: { ...process.env, AGENT_OFFICE_HOME: b.home }, encoding: 'utf8' });
    const out = cli('en nr crea una sala');
    assert.match(out, /→ Propone: En «nr»: Crear la sala «Sala del edificio»/);
    const id = out.match(/--hacer (\w+)/)[1];
    assert.match(cli('--hacer', id), /En «nr»: Sala «Sala del edificio» creada/);
    assert.equal((await b.nr.snapshot()).salas.length, 1);
    const create = spawnSync(process.execPath, [bin, 'create', 'edificio', '--workspace', b.nr.ws], { env: { ...process.env, AGENT_OFFICE_HOME: b.home }, encoding: 'utf8' });
    assert.notEqual(create.status, 0);
    assert.match(create.stderr, /reservado/);
  } finally {
    await b.stop();
  }
});

test('building: /o/<office>/ reverse-proxies the office page, the API, uploads and SSE; stopped or unknown offices answer 502', async () => {
  const net = await import('node:net');
  const { spawn } = await import('node:child_process');
  const o = await startOffice();
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'office-lobby-'));
  const home = path.join(base, 'home');
  const reg = (name, port, data) => {
    fs.mkdirSync(path.join(home, 'oficinas', name), { recursive: true });
    fs.writeFileSync(path.join(home, 'oficinas', name, 'office.json'), JSON.stringify({ port, session: `office-lobby-${name}`, data }));
  };
  reg('piso', o.port, o.data); // running: the daemon wrote its daemon.lock
  const dead = path.join(base, 'dead');
  fs.mkdirSync(dead);
  reg('apagada', 1, dead); // no lock: stopped
  const port = await new Promise(res => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => res(p));
    });
  });
  const proc = spawn(process.execPath, [path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'bin', 'office.mjs'), '__lobby-serve', String(port)], {
    env: { ...process.env, AGENT_OFFICE_HOME: home },
    stdio: 'ignore'
  });
  try {
    const url = `http://127.0.0.1:${port}`;
    await waitFor(async () => (await fetch(`${url}/api/offices`)).ok, { what: 'the building to start' });
    const { offices } = await (await fetch(`${url}/api/offices`)).json();
    assert.equal(offices.find(x => x.name === 'piso').path, '/o/piso/');
    // Prefix redirect, page and static files.
    const red = await fetch(`${url}/o/piso?x=1`, { redirect: 'manual' });
    assert.equal(red.status, 302);
    assert.equal(red.headers.get('location'), '/o/piso/?x=1');
    const page = await fetch(`${url}/o/piso/`);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.ok(html.includes('href="style.css"') && html.includes('src="app.js"'), 'relative static tags');
    assert.equal((await fetch(`${url}/o/piso/style.css`)).status, 200);
    assert.ok((await (await fetch(`${url}/o/piso/app.js`)).text()).includes('const rebase'), 'the bundle carries the prefix logic');
    // POST with the browser's Origin (the lobby's), JSON body.
    const post = await fetch(`${url}/o/piso/api/robots`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: url },
      body: JSON.stringify(libre('viaproxy'))
    });
    assert.equal(post.status, 201);
    assert.equal(post.headers.get('access-control-allow-origin'), null, 'no CORS on proxied paths');
    await waitFor(async () => (await o.robot('viaproxy')) && o.windows().includes('viaproxy'), { what: 'the robot launched through the proxy' });
    // Raw upload body streamed through.
    const up = await fetch(`${url}/o/piso/api/attachments?name=a.txt`, { method: 'POST', headers: { Origin: url }, body: 'hola proxy' });
    assert.equal(up.status, 201);
    assert.equal((await up.json()).size, 10);
    // 404 from the office comes through as is.
    assert.equal((await fetch(`${url}/o/piso/api/nope`)).status, 404);
    // SSE: the snapshot arrives first, and the stream stays open until the browser closes it.
    const ac = new AbortController();
    const sse = await fetch(`${url}/o/piso/api/events`, { signal: ac.signal });
    assert.match(sse.headers.get('content-type'), /text\/event-stream/);
    const reader = sse.body.getReader();
    let buf = '';
    while (!buf.includes('\n\n')) buf += new TextDecoder().decode((await reader.read()).value);
    assert.equal(JSON.parse(buf.split('\n\n')[0].replace(/^data: /, '')).type, 'snapshot');
    // A later change is pushed through the open stream, unbuffered.
    await o.api('POST', '/api/config', { maxRobots: 4 });
    buf = '';
    while (!buf.includes('"type":"config"')) buf += new TextDecoder().decode((await reader.read()).value);
    ac.abort();
    assert.equal((await fetch(`${url}/o/piso/api/setup`)).status, 200, 'the proxy keeps serving after a client closes the stream');
    // Foreign pages cannot use it.
    assert.equal((await fetch(`${url}/o/piso/api/robots`, { method: 'POST', headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json' }, body: '{}' })).status, 403);
    // Stopped and unknown offices.
    for (const name of ['apagada', 'fantasma']) {
      const j = await fetch(`${url}/o/${name}/api/setup`);
      assert.equal(j.status, 502);
      assert.equal((await j.json()).building, '/');
      const h = await fetch(`${url}/o/${name}/`, { headers: { Accept: 'text/html' } });
      assert.equal(h.status, 502);
      assert.match(await h.text(), /Volver al edificio/);
    }
  } finally {
    proc.kill();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

const paneText = (o, name) =>
  execFileSync('tmux', ['capture-pane', '-p', '-J', '-S', '-200', '-t', `${o.session}:${name}`], { encoding: 'utf8' });

test('cuaderno: dismissing an active robot asks for notes in the same summary turn; a cold one does not; the origin is marked', async () => {
  const old = new Date(Date.now() - 2 * 3600e3).toISOString();
  const o = await startOffice({
    maxRobots: 4,
    robots: [
      { name: 'activo', idx: 0 },
      { name: 'frio', idx: 1, startedAt: old, lastEventAt: old }
    ]
  });
  try {
    await turn(o, 'activo', 'hola', 'Hecho.');
    assert.equal((await o.api('POST', '/api/robots/activo/despedir-con-resumen')).status, 200);
    await waitFor(async () => /Te vamos a despedir/.test(paneText(o, 'activo')), { what: 'the summary request in its window' });
    assert.match(paneText(o, 'activo'), /de 0 a 2 notas con `[^`]*memoria proponer`/);
    // a proposal made while the summary is pending is marked with its origin
    const p = await o.api('POST', '/api/memoria/propuestas', { titulo: 'Algo reusable', hecho: 'Un hecho.', robot: 'activo' });
    assert.equal(p.status, 201);
    // a proposal from a robot that is not being dismissed is not
    const q = await o.api('POST', '/api/memoria/propuestas', { titulo: 'Otra cosa distinta', hecho: 'Otro hecho.', robot: 'frio' });
    assert.equal(q.status, 201);
    const props = (await o.api('GET', '/api/memoria/propuestas')).body.propuestas;
    assert.equal(props.find(x => x.id === p.body.id).origen, 'al despedirse');
    assert.equal(props.find(x => x.id === q.body.id).origen, '');
    // cold: the office builds the summary, nothing is said to the robot
    const r = await o.api('POST', '/api/robots/frio/despedir-con-resumen');
    assert.equal(r.body.by, 'oficina');
    assert.equal((await o.api('GET', '/api/despedidos?all=1')).body.recent.find(a => a.name === 'frio').summaryBy, 'oficina');
  } finally {
    await o.stop();
  }
});

test('cuaderno: a room note reaches that room search first, stays out of other rooms and survives the room closing', async () => {
  const o = await startOffice({ maxRobots: 4, robots: [{ name: 'ana', idx: 0 }, { name: 'luz', idx: 1 }] });
  try {
    const sala = (await o.api('POST', '/api/salas', { name: 'Epica notas' })).body.id;
    assert.equal((await o.api('POST', '/api/robots/ana/sala', { sala })).status, 200);
    // «sala» alone means the room of the robot; outside a room it is refused
    const p = await o.api('POST', '/api/memoria/propuestas', { titulo: 'Merge de la epica', tema: 'merge', hecho: 'Se fusiona con admin.', alcance: 'sala', robot: 'ana' });
    assert.equal(p.status, 201);
    assert.equal((await o.api('POST', '/api/memoria/propuestas', { titulo: 'Sin sala', hecho: 'x', alcance: 'sala', robot: 'luz' })).status, 400);
    const prop = (await o.api('GET', '/api/memoria/propuestas')).body.propuestas.find(x => x.id === p.body.id);
    assert.equal(prop.alcance, `sala:${sala}`);
    // not visible until Fabian approves it
    assert.equal((await o.api('GET', '/api/memoria?q=merge&robot=ana')).body.results.length, 0);
    assert.equal((await o.api('POST', `/api/memoria/propuestas/${p.body.id}/aprobar`, {})).status, 200);
    await o.api('POST', '/api/memoria/propuestas', { titulo: 'Merge general', tema: 'merge', hecho: 'Hecho de la oficina entera.' });
    const general = (await o.api('GET', '/api/memoria/propuestas')).body.propuestas[0];
    await o.api('POST', `/api/memoria/propuestas/${general.id}/aprobar`, {});
    const ids = async q => (await o.api('GET', `/api/memoria?q=merge${q}`)).body.results.map(n => n.id);
    assert.deepEqual(await ids('&robot=ana'), [p.body.id, general.id], 'its room first');
    assert.deepEqual(await ids('&robot=luz'), [general.id], 'another robot does not get it');
    assert.deepEqual(await ids(''), [general.id]);
    assert.deepEqual(await ids(`&sala=${sala}`), [p.body.id, general.id], 'searching the room explicitly');
    // closing the room keeps the note, still filterable by its scope
    await o.api('DELETE', '/api/robots/ana');
    assert.equal((await o.api('DELETE', `/api/salas/${sala}`)).status, 200);
    const notas = (await o.api('GET', '/api/memoria/notas')).body.notas;
    assert.equal(notas.filter(n => n.alcance === `sala:${sala}`).length, 1);
  } finally {
    await o.stop();
  }
});

/* ---------- models and effort ---------- */

test('models: GET /api/modelos lists the base three plus the account extras (Fable last and special), per account', async () => {
  const o = await startOffice({ accounts: ['b'], claudeJson: { additionalModelOptionsCache: FABLE }, accountJsons: { b: '{ roto' } });
  try {
    const main = (await o.api('GET', '/api/modelos')).body;
    assert.deepEqual(main.modelos.map(m => m.value), ['opus', 'sonnet', 'haiku', 'fable']);
    assert.equal(main.modelos.at(-1).special, true);
    assert.match(main.modelos.at(-1).description, /Fable 5\.2/);
    assert.deepEqual(main.esfuerzos, ['low', 'medium', 'high', 'xhigh', 'max']);
    const b = (await o.api('GET', '/api/modelos?cuenta=b')).body;
    assert.deepEqual(b.modelos.map(m => m.value), ['opus', 'sonnet', 'haiku'], 'its own .claude.json is broken: only the base three');
    assert.equal((await o.api('GET', '/api/modelos?cuenta=nada')).body.modelos.length, 4, 'an unknown account falls back to the principal');
  } finally {
    await o.stop();
  }
});

test('models: a robot launches with --model fable --effort high, keeps its birth data, and junk or unlisted values are dropped', async () => {
  const o = await startOffice({ maxRobots: 4, claudeJson: { additionalModelOptionsCache: FABLE } });
  try {
    await o.api('POST', '/api/robots', { ...libre('caro', 'Tarea con fable'), modelPick: 'fable', effortPick: 'high' });
    await o.api('POST', '/api/robots', { ...libre('raro', 'Tarea con basura'), modelPick: '--dangerously-skip-permissions', effortPick: 'high --x' });
    const call = text => waitFor(() => o.claudeCalls().find(c => c.includes(text)), { what: `Claude abierto para ${text}` });
    assert.match(await call('Tarea con fable'), /--model fable --effort high /);
    const junk = await call('Tarea con basura');
    assert.doesNotMatch(junk, /--model|--effort|dangerously/);
    const r = await o.robot('caro');
    assert.equal(r.modelPick, 'fable');
    assert.equal(r.effortPick, 'high');
    assert.deepEqual({ ...r.born, at: 0 }, { ai: 'claude', account: '', model: 'fable', effort: 'high', at: 0 });
    assert.equal((await o.robot('raro')).modelPick, '');
    assert.equal((await o.robot('raro')).effortPick, '');
  } finally {
    await o.stop();
  }
});

test('models: a model the account does not list is dropped, and effort reaches routines and team requests', async () => {
  const o = await startOffice({ maxRobots: 4 });
  try {
    await o.api('POST', '/api/robots', { ...libre('sinfable', 'Tarea sin fable en la lista'), modelPick: 'fable', effortPick: 'max' });
    const c = await waitFor(() => o.claudeCalls().find(x => x.includes('Tarea sin fable en la lista')), { what: 'its launch' });
    assert.doesNotMatch(c, /--model/);
    assert.match(c, /--effort max /);
    const sch = { mode: 'every', everyMin: 60 };
    const id = (await o.api('POST', '/api/routines', { type: 'agenda', name: 'esf', text: 'Rutina con esfuerzo', schedule: sch, effortPick: 'low', modelPick: 'haiku' })).body.id;
    assert.equal((await o.snapshot()).routines.find(x => x.id === id).effortPick, 'low');
    await o.api('POST', '/api/robots', libre('padre', 'Padre del equipo'));
    const req = await o.api('POST', '/api/robots/padre/encargos', {
      encargos: [{ nombre: 'hijo', titulo: 'Hijo', encargo: 'Trabajo con esfuerzo', esfuerzo: 'xhigh', modelo: 'sonnet' }]
    });
    assert.equal(req.status, 202);
    assert.equal((await o.api('POST', `/api/robots/padre/encargos/${req.body.id}`, { decision: 'approve' })).status, 200);
    const kid = await waitFor(() => o.claudeCalls().find(x => x.includes('Trabajo con esfuerzo')), { what: 'the child launch' });
    assert.match(kid, /--model sonnet --effort xhigh /);
    assert.equal((await o.robot('hijo')).effortPick, 'xhigh');
  } finally {
    await o.stop();
  }
});

test('coordinador: model and effort are chosen from the account list and go to claude -p; a saved one that is gone falls back', async () => {
  const o = await coordOffice({ claudeJson: { additionalModelOptionsCache: FABLE } });
  try {
    const g0 = (await o.api('GET', '/api/coordinador')).body;
    assert.equal(g0.model, 'haiku');
    assert.equal(g0.effort, '');
    assert.deepEqual(g0.models.map(m => m.value), ['opus', 'sonnet', 'haiku', 'fable']);
    assert.equal((await o.api('POST', '/api/coordinador/modelo', { model: 'gpt' })).status, 400);
    assert.equal((await o.api('POST', '/api/coordinador/modelo', { effort: 'ultra' })).status, 400);
    assert.equal((await o.api('POST', '/api/coordinador/modelo', { model: 'fable', effort: 'high' })).status, 200);
    await o.api('POST', '/api/coordinador/mensaje', { text: 'hola' });
    const a = o.coordCalls()[0].args;
    assert.equal(a[a.indexOf('--model') + 1], 'fable');
    assert.equal(a[a.indexOf('--effort') + 1], 'high');
    // default: no --effort at all
    await o.api('POST', '/api/coordinador/modelo', { model: 'haiku', effort: '' });
    await o.api('POST', '/api/coordinador/mensaje', { text: 'otra' });
    assert.ok(!o.coordCalls()[1].args.includes('--effort'));
  } finally {
    await o.stop();
  }
  const gone = await coordOffice({ files: { 'coordinador.json': JSON.stringify({ model: 'fable', effort: 'max', messages: [] }) } });
  try {
    const g = (await gone.api('GET', '/api/coordinador')).body;
    assert.equal(g.model, 'haiku', 'Fable is no longer offered: Haiku');
    await gone.api('POST', '/api/coordinador/mensaje', { text: 'hola' });
    const a = gone.coordCalls()[0].args;
    assert.equal(a[a.indexOf('--model') + 1], 'haiku');
  } finally {
    await gone.stop();
  }
});

test('coordinador: Fable and max effort in a proposed encargo are dropped unless the message asked for them', async () => {
  const o = await coordOffice({ claudeJson: { additionalModelOptionsCache: FABLE } });
  try {
    const a = (await o.api('POST', '/api/coordinador/mensaje', { text: 'lanza un robot caro' })).body;
    assert.equal(a.actions.length, 1);
    assert.doesNotMatch(a.actions[0].summary, /fable|esfuerzo/);
    const g = (await o.api('GET', '/api/coordinador')).body;
    assert.ok(g.messages.some(m => /Quité Fable de la orden/.test(m.text)) && g.messages.some(m => /esfuerzo máximo/.test(m.text)));
    assert.match(o.coordCalls()[0].prompt, /Modelos disponibles para los encargos: opus, sonnet, haiku, fable\. Esfuerzos: low, medium, high, xhigh, max/);
    const b = (await o.api('POST', '/api/coordinador/mensaje', { text: 'lanza un robot con fable y esfuerzo máximo' })).body;
    assert.match(b.actions[0].summary, /con fable/);
    assert.match(b.actions[0].summary, /esfuerzo max/);
    assert.equal((await o.api('POST', `/api/coordinador/accion/${b.actions[0].id}`, { decision: 'hacer' })).status, 200);
    const call = await waitFor(() => o.claudeCalls().find(c => c.includes('Responde solo: ok')), { what: 'the robot launch' });
    assert.match(call, /--model fable --effort max /);
  } finally {
    await o.stop();
  }
});

test('building coordinator: model and effort from the lobby account list reach claude -p', async () => {
  const b = await buildingRig();
  try {
    const v0 = await b.view();
    assert.equal(v0.model, 'haiku');
    assert.deepEqual(v0.models.map(m => m.value), ['opus', 'sonnet', 'haiku', 'fable']);
    assert.deepEqual(v0.efforts, ['low', 'medium', 'high', 'xhigh', 'max']);
    assert.equal((await b.api('POST', '/api/edificio/coordinador/modelo', { effort: 'ultra' })).status, 400);
    assert.equal((await b.api('POST', '/api/edificio/coordinador/modelo', { model: 'fable', effort: 'medium' })).status, 200);
    await b.ask('hola');
    const a = b.calls()[0].args;
    assert.equal(a[a.indexOf('--model') + 1], 'fable');
    assert.equal(a[a.indexOf('--effort') + 1], 'medium');
    assert.match(b.calls()[0].prompt, /Modelos disponibles para los encargos: opus, sonnet, haiku, fable/);
  } finally {
    await b.stop();
  }
});

/* ---------- hot model and effort change, and the page version ---------- */
const paneOf = (o, name) => execFileSync('tmux', ['capture-pane', '-p', '-t', `${o.session}:${name}`]).toString();
const BORN = { ai: 'claude', account: '', model: 'opus', effort: 'medium' };

test('hot change: a waiting robot gets /model and /effort typed in its console, picks follow and born stays', async () => {
  const o = await startOffice({ robots: [{ name: 'quieto', state: 'done', born: BORN, modelPick: 'opus', effortPick: 'medium' }] });
  try {
    const r = await o.api('POST', '/api/robots/quieto/modelo', { modelo: 'sonnet', esfuerzo: 'high' });
    assert.equal(r.status, 200);
    assert.equal(r.body.applied, true);
    await waitFor(() => /\/effort high/.test(paneOf(o, 'quieto')), { what: 'the commands in the console' });
    const pane = paneOf(o, 'quieto');
    assert.match(pane, /\/model sonnet/);
    assert.ok(pane.indexOf('/model sonnet') < pane.indexOf('/effort high'), 'model first, then effort');
    const v = await o.robot('quieto');
    assert.equal(v.modelPick, 'sonnet');
    assert.equal(v.effortPick, 'high');
    assert.deepEqual(v.born, BORN, 'born keeps what it was launched with');
    assert.equal(v.liveQueued, null);
    // If Claude Code reports the local command as a prompt, it is not a turn: the robot stays as it was.
    await o.hook('quieto', { hook_event_name: 'UserPromptSubmit', prompt: '/model sonnet' });
    assert.equal((await o.robot('quieto')).state, 'done');
  } finally {
    await o.stop();
  }
});

test('hot change: a working robot queues the change and gets it when its turn closes', async () => {
  const o = await startOffice({ robots: [{ name: 'ocupado', state: 'done' }] });
  try {
    await o.hook('ocupado', { hook_event_name: 'UserPromptSubmit', prompt: 'haz algo largo' });
    await waitFor(async () => (await o.robot('ocupado')).state === 'working', { what: 'working' });
    const r = await o.api('POST', '/api/robots/ocupado/modelo', { esfuerzo: 'low' });
    assert.equal(r.status, 202);
    assert.equal(r.body.queued, true);
    await sleep(800);
    assert.doesNotMatch(paneOf(o, 'ocupado'), /\/effort/, 'nothing typed in the middle of a turn');
    const v = await o.robot('ocupado');
    assert.deepEqual(v.liveQueued, { effort: 'low' });
    assert.equal(v.effortPick, 'low', 'a relay launched now would already use it');
    await o.hook('ocupado', { hook_event_name: 'Stop', last_assistant_message: 'listo' });
    await waitFor(() => /\/effort low/.test(paneOf(o, 'ocupado')), { what: 'the queued command after the turn' });
    assert.equal((await o.robot('ocupado')).liveQueued, null);
  } finally {
    await o.stop();
  }
});

test('hot change: junk is refused and nothing reaches the console', async () => {
  const o = await startOffice({ robots: [{ name: 'serio', state: 'done', modelPick: 'opus' }] });
  try {
    const bad = [{}, { modelo: 'gpt-9' }, { modelo: '--dangerously-skip-permissions' }, { esfuerzo: 'ultra' }, { esfuerzo: 'low\n/clear' }, { modelo: 'opus; rm -rf /' }];
    for (const b of bad) assert.equal((await o.api('POST', '/api/robots/serio/modelo', b)).status, 409, JSON.stringify(b));
    assert.equal((await o.api('POST', '/api/robots/nadie/modelo', { modelo: 'opus' })).status, 404);
    await sleep(500);
    assert.doesNotMatch(paneOf(o, 'serio'), /\/(model|effort|clear)/);
    assert.equal((await o.robot('serio')).modelPick, 'opus');
  } finally {
    await o.stop();
  }
});

test('hot change: Fable from the account list is accepted and the coordinator order runs it', async () => {
  const o = await startOffice({ robots: [{ name: 'fino', state: 'done' }], claudeJson: { additionalModelOptionsCache: FABLE } });
  try {
    assert.equal((await o.api('POST', '/api/robots/fino/modelo', { modelo: 'fable' })).status, 200);
    await waitFor(() => /\/model fable/.test(paneOf(o, 'fino')), { what: 'fable in the console' });
    const ex = await fetch(`${o.url}/api/coordinador/ejecutar`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-office-building': 'coordinador-edificio' },
      body: JSON.stringify({ action: { tipo: 'modelo-robot', robot: 'fino', modelo: 'haiku' } })
    });
    assert.equal(ex.status, 200);
    await waitFor(() => /\/model haiku/.test(paneOf(o, 'fino')), { what: 'the coordinator order in the console' });
  } finally {
    await o.stop();
  }
});

test('page version: the snapshot and the served bundle carry the same build', async () => {
  const o = await startOffice();
  try {
    const s = await o.snapshot();
    assert.match(s.version.build, /^[0-9a-f]{12}$/);
    assert.ok(s.version.boot);
    const js = await (await fetch(`${o.url}/app.js`)).text();
    assert.ok(js.includes(`const PAGE_BUILD = '${s.version.build}';`), 'the page knows the build it runs');
    assert.equal((await o.snapshot()).version.boot, s.version.boot, 'one boot id per process');
  } finally {
    await o.stop();
  }
});
