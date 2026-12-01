// Oficina de Agentes · mandar a dormir (relevo diferido).
// Parte de daemon/daemon.mjs, que carga los módulos de daemon/lib/ en orden y arranca la oficina.
// Un robot que espera algo que puede tardar mucho no se queda gastando tokens ni memoria con tareas de fondo:
// 1. escribe un super resumen (si está frío lo arma la oficina sin tokens, como en «Despedir con resumen»);
// 2. se cierra su consola (queda archivado) y se registra como dormido en runs/dormidos.json (dormidos.mjs);
// 3. al cumplirse la condición (hora, tu aviso, un PR o un ticket de Nexus) vuelve a entrar con su mismo nombre, aspecto
//    y lugar (reenter de relevo.mjs), con el resumen, el mensaje que se dejó y qué lo despertó.
// Mientras duerme no corre nada de él: solo el reloj de la oficina, que revisa cada ROUTINE_TICK_MS (la hora, gratis) y,
// para PR y Nexus, cada OFFICE_DORMIR_POLL_MS (5 min) con el mismo wakeCheck de los despertadores, sin gastar cuota.
// Una sala se duerme entera (cada robot con su resumen) y despierta junta; no se cierra mientras tenga dormidos.
import { robots, ROUTINE_TICK_MS, trunc, WORKSPACE } from './base.mjs';
import { broadcast, emit, isCold } from './estado.mjs';
import { log } from './persistencia.mjs';
import { removeRobot } from './consola.mjs';
import { archive } from './turno.mjs';
import { officeSummary } from './exportar.mjs';
import { blockedBy, closed, reenter, robotSnapshot } from './relevo.mjs';
import { say } from './tmux.mjs';
import { closeEmptyTeamSalas, emitSalas, postThread, salas, saveSalas } from './salas.mjs';
import { cleanWakeCond, wakeCheck } from './rutinas.mjs';
import { readBody, send } from './http.mjs';
import { condText, dormidos, findDormido, isDue, listView, makeDormido, normCond, saveDormidos } from './dormidos.mjs';

const POLL_MS = Number(process.env.OFFICE_DORMIR_POLL_MS) || 5 * 60e3;

// Hasta cuándo, en una frase para el prompt del resumen.
const untilText = c =>
  c.kind === 'manual' ? 'que lo despierten a mano' : c.kind === 'time' ? `las ${condText(c).replace('despierta ', '')}` : condText(c).replace('espera: ', 'que pase esto: ');
// Como RELEVO_ASK (relevo.mjs), pero dice que va a dormir y que al despertar arrancará solo con lo que escriba.
const dormirAsk = c =>
  `[Oficina] Te vas a dormir hasta ${untilText(c)}. Se cierra tu consola y no corre nada tuyo mientras duermes; al despertar entra un robot NUEVO con tu mismo nombre ` +
  'que arranca solo con lo que escribas ahora (y con el mensaje que te dejaron para ese momento). Responde SOLO con un super resumen en Markdown (máximo 25 líneas): objetivo, qué hiciste, ' +
  'en qué quedaste, qué falta, qué esperas y por qué te duermes, y repos, ramas, PRs, archivos y documentos clave con su ruta. Incluye también lo que tenías en segundo plano (CI, PR, despertador, ' +
  'monitor) y el comando exacto para volver a lanzarlo, porque esas tareas de fondo se cortan al dormir. Sin saludos ni preguntas. No uses herramientas.';

const emitDormidos = () => broadcast({ type: 'dormidos', dormidos: listView() });
const miembros = d => (d.group ? dormidos.filter(x => x.group === d.group && !x.pending) : [d]);
const dropDormido = d => {
  const i = dormidos.indexOf(d);
  if (i >= 0) dormidos.splice(i, 1);
};
// Si ya no queda ningún dormido de la sala que dormía entera, deja de estar dormida (y, si quedó vacía, puede cerrarse).
function releaseGroup(id) {
  if (!id || dormidos.some(x => x.group === id)) return;
  const s = salas.find(x => x.id === id);
  if (s?.asleep) {
    s.asleep = false;
    saveSalas();
    emitSalas();
  }
  closeEmptyTeamSalas();
}

async function condFrom(c) {
  c = c || {};
  return normCond(c.kind === 'pr' || c.kind === 'nexus' ? await cleanWakeCond(c) : c);
}

/* ---------- dormir ---------- */
// Pide dormir a un robot. Cerrado: pide el resumen ya (o lo arma la oficina si está frío). Trabajando: queda anotado y al cerrar su
// turno finishTurn (turno.mjs) le pide el resumen; así lo usa también `office dormir` desde el propio robot. Lanza si no se puede.
async function requestDormir(r, { cond, text = '', group = '' }) {
  const why = blockedBy(r);
  if (why) throw new Error(`${r.name} no puede dormir ahora: ${why}.`);
  if (r.dormirReq || r.dormirPending) throw new Error(`${r.name} ya está por irse a dormir.`);
  const req = { cond, text: String(text).trim(), group };
  r.dormirReq = req;
  if (!closed(r)) {
    log(r, 'sys', `Se irá a dormir al cerrar su turno (${condText(cond)})`);
    emit(r);
    return { mode: 'al-cerrar-turno' };
  }
  if (isCold(r)) {
    // frío: despertarlo reescribiría toda su caché; el resumen lo arma la oficina, sin tokens
    await finishDormir(r, officeSummary(r), 'oficina');
    return { mode: 'oficina' };
  }
  await askSummary(r);
  return { mode: 'resumen' };
}
async function askSummary(r) {
  r.dormirPending = true;
  r.bubble = 'Escribo mi resumen y me voy a dormir';
  log(r, 'sys', `Le pediste el resumen para mandarlo a dormir (${condText(r.dormirReq.cond)})`);
  emit(r);
  try {
    await say(r, dormirAsk(r.dormirReq.cond));
  } catch (e) {
    r.dormirPending = false;
    r.dormirReq = null;
    emit(r);
    throw e;
  }
}
// Lo llama finishTurn al cerrar un turno con una petición de dormir anotada. true = pidió el resumen (el turno no sigue).
function dormirAtTurnEnd(r) {
  if (!r.dormirReq || r.dormirPending) return false;
  const why = blockedBy(r);
  if (why) {
    r.dormirReq = null;
    log(r, 'sys', `No se fue a dormir: ${why}`);
    broadcast({ type: 'notice', text: `😴 ${r.name} no pudo irse a dormir: ${why}.` });
    emit(r);
    return false;
  }
  askSummary(r).catch(e => log(r, 'sys', `No se pudo pedir el resumen para dormir: ${e.message}`));
  return true;
}

// Llegó su resumen: queda registrado, se cierra su consola (archivado) y duerme.
async function finishDormir(r, summary, by) {
  const req = r.dormirReq;
  r.dormirReq = null;
  r.dormirPending = false;
  const d = makeDormido(robotSnapshot(r), { summary, text: req.text, cond: req.cond, group: req.group });
  // Se registra antes de cerrar la consola (pending: no se guarda ni se lista todavía), así su sala no se cierra ni manda al
  // que coordina a su escritorio en el hueco.
  d.pending = true;
  dormidos.push(d);
  try {
    await removeRobot(r, 'mandado a dormir', summary, by);
  } catch (e) {
    dropDormido(d);
    throw e;
  }
  const a = archive.at(-1);
  if (a && a.name === d.name && a.summary === d.summary) {
    d.summaryPath = a.summaryPath || '';
    d.archId = a.id || '';
  }
  delete d.pending;
  saveDormidos();
  emitDormidos();
  broadcast({ type: 'notice', text: `😴 ${d.name} se fue a dormir: ${condText(d.cond)}` });
}

// Duerme una sala entera: cada robot con su resumen, y la sala queda dormida (conserva hilo y contexto).
async function dormirSala(s, { cond, text = '' }) {
  const inSala = [...robots.values()].filter(r => r.place?.sala === s.id);
  if (!inSala.length) throw new Error('La sala no tiene robots que mandar a dormir.');
  const blocked = inSala.map(r => [r.name, blockedBy(r)]).filter(([, why]) => why);
  if (blocked.length) throw new Error(`No puede dormir ahora: ${blocked.map(([n, why]) => `${n} (${why})`).join(', ')}.`);
  if (s.asleep) throw new Error('La sala ya duerme.');
  s.asleep = true;
  saveSalas();
  try {
    postThread(s, 'Oficina', `😴 La sala se fue a dormir: ${condText(cond)}${text ? `\n\nMensaje para el despertar: ${text}` : ''}`);
  } catch {
    /* el hilo es un extra */
  }
  const results = await Promise.allSettled(inSala.map(r => requestDormir(r, { cond, text, group: s.id })));
  if (results.every(x => x.status === 'rejected')) {
    s.asleep = false;
    saveSalas();
  }
  emitSalas();
  const failed = results.map((x, i) => (x.status === 'rejected' ? `${inSala[i].name}: ${x.reason.message}` : '')).filter(Boolean);
  if (failed.length === results.length) throw new Error(failed.join(' · '));
  return { robots: inSala.map(r => r.name), failed };
}

/* ---------- despertar ---------- */
const waking = new Set();
function wakePrompt(d, what, extra) {
  return (
    `Despiertas de dormir: eres el mismo robot ${d.name}${d.title ? ` («${d.title}»)` : ''}, te mandaron a dormir el ${new Date(d.sleptAt).toLocaleString('es')} y ahora te despertó esto: ${what}. ` +
    `No tienes tu conversación anterior: solo este resumen${d.summaryPath ? ` (también en ${d.summaryPath})` : ''}.\n\n---\n${d.summary}\n---\n\n` +
    (d.text ? `Mensaje que te dejaron para este momento:\n${d.text}\n\n` : '') +
    (extra ? `Mensaje extra al despertarte:\n${extra}\n\n` : '') +
    'Las tareas de fondo que tenías se cortaron al dormir: si hace falta, vuelve a lanzarlas con lo que dice el resumen y sigue desde ahí. ' +
    'Si necesitas más contexto, pídemelo o búscalo en los documentos que menciona y en la memoria del proyecto.' +
    (d.bg?.length ? `\n\n(La oficina veía en espera al irte: ${d.bg.join('; ')}.)` : '')
  );
}
// Despierta a un dormido (y a toda su sala, si durmió con ella). Si algún lanzamiento falla (sin cupo, cuenta agotada, nombre
// ocupado…), ese dormido se queda como está con su error y se reintenta en el siguiente tick; avisa una sola vez.
async function despertar(d, what, extra = '') {
  const group = miembros(d).filter(x => !waking.has(x.id));
  const errors = [];
  for (const m of group) {
    waking.add(m.id);
    try {
      await reenter(m, {
        prompt: wakePrompt(m, what, extra),
        origin: `Despertó de dormir: ${what}`,
        line: `Despertó de dormir: ${what}`
      });
      dropDormido(m);
      saveDormidos();
      broadcast({ type: 'notice', text: `⏰ ${m.name} despertó: ${what}` });
    } catch (e) {
      m.lastError = trunc(e.message, 240);
      m.nextCheck = 0;
      errors.push(`${m.name}: ${m.lastError}`);
      if (!m.errorNotified) {
        m.errorNotified = true;
        broadcast({ type: 'notice', text: `⚠ ${m.name} no pudo despertar (${m.lastError}). Lo reintento en el siguiente aviso.` });
      }
      saveDormidos();
    } finally {
      waking.delete(m.id);
    }
  }
  emitDormidos();
  releaseGroup(d.group);
  if (errors.length) throw new Error(errors.join(' · '));
}

let ticking = false;
async function tick() {
  if (!WORKSPACE || ticking || !dormidos.length) return;
  ticking = true;
  try {
    const ready = dormidos.filter(d => !d.pending);
    const leaders = ready.filter(d => !d.group || ready.findIndex(x => x.group === d.group) === ready.indexOf(d));
    for (const d of leaders) {
      if (waking.has(d.id)) continue;
      let due = isDue(d.cond),
        what = `llegó la hora (${condText(d.cond).replace('despierta ', '')})`;
      if (due === null) {
        if (Date.now() < (d.nextCheck || 0)) continue;
        d.nextCheck = Date.now() + POLL_MS;
        try {
          const c = await wakeCheck(d); // PR o Nexus: gh y la API de Nexus, sin gastar cuota
          if ((d.status || '') !== c.status || d.lastError) {
            d.status = c.status;
            d.lastError = '';
            saveDormidos();
            emitDormidos();
          }
          due = c.hit;
          what = c.what;
        } catch (e) {
          d.lastError = `no pude revisar la condición: ${trunc(e.stderr || e.message, 160)}`;
          saveDormidos();
          emitDormidos();
          continue;
        }
      }
      if (due) await despertar(d, what).catch(() => {});
    }
  } finally {
    ticking = false;
  }
}
setInterval(() => {
  tick().catch(() => {});
}, ROUTINE_TICK_MS);

/* ---------- API ---------- */
// Rutas: GET /api/dormidos · POST /api/robots/<n>/dormir · POST /api/salas/<id>/dormir · POST /api/dormidos/<id>/despertar
// · PUT /api/dormidos/<id> (condición y mensaje) · DELETE /api/dormidos/<id> (despedir). <id> es el id o el nombre.
async function dormirApi(req, res, url, parts) {
  if (parts[0] !== 'api') return false;
  if (req.method === 'GET' && url.pathname === '/api/dormidos') return send(res, 200, { dormidos: listView() });
  const fail = (e, code = 409) => send(res, code, { error: trunc(e.stderr || e.message, 300) });
  if (req.method === 'POST' && parts[1] === 'robots' && parts[2] && parts[3] === 'dormir') {
    const r = robots.get(parts[2]);
    if (!r) return send(res, 404, { error: `No hay un robot llamado ${parts[2]}.` });
    try {
      const b = await readBody(req);
      return send(res, 200, { ok: true, ...(await requestDormir(r, { cond: await condFrom(b.cond), text: b.text })) });
    } catch (e) {
      return fail(e);
    }
  }
  if (req.method === 'POST' && parts[1] === 'salas' && parts[2] && parts[3] === 'dormir') {
    const s = salas.find(x => x.id === parts[2]);
    if (!s) return send(res, 404, { error: 'Esa sala no existe.' });
    try {
      const b = await readBody(req);
      return send(res, 200, { ok: true, ...(await dormirSala(s, { cond: await condFrom(b.cond), text: b.text })) });
    } catch (e) {
      return fail(e);
    }
  }
  if (parts[1] !== 'dormidos' || !parts[2]) return false;
  const d = findDormido(parts[2]);
  if (!d) return send(res, 404, { error: `No hay un dormido llamado ${parts[2]}.` });
  if (req.method === 'POST' && parts[3] === 'despertar') {
    try {
      const { text } = await readBody(req);
      await despertar(d, 'lo despertaste a mano', String(text || '').trim());
      return send(res, 200, { ok: true });
    } catch (e) {
      return fail(e);
    }
  }
  if (req.method === 'PUT' && !parts[3]) {
    try {
      const b = await readBody(req);
      const cond = b.cond ? await condFrom(b.cond) : null;
      for (const m of miembros(d)) {
        if (cond) {
          m.cond = cond;
          delete m.base;
          m.status = '';
          m.nextCheck = 0;
        }
        if (b.text !== undefined) m.text = String(b.text).trim();
        m.lastError = '';
        m.errorNotified = false;
      }
      saveDormidos();
      emitDormidos();
      return send(res, 200, { ok: true });
    } catch (e) {
      return fail(e, 400);
    }
  }
  if (req.method === 'DELETE' && !parts[3]) {
    // Despedir: sale de los dormidos y no vuelve; su resumen ya está en el archivo.
    dropDormido(d);
    saveDormidos();
    emitDormidos();
    releaseGroup(d.group);
    if (!d.group) closeEmptyTeamSalas();
    broadcast({ type: 'notice', text: `${d.name} se despidió desde el dormitorio: su resumen sigue en el archivo.` });
    return send(res, 200, { ok: true });
  }
  return false;
}

export { condFrom, dormirApi, dormirAsk, dormirAtTurnEnd, dormirSala, finishDormir, requestDormir, despertar, tick as dormirTick, emitDormidos };
