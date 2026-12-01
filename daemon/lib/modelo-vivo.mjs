// Oficina de Agentes · cambiar el modelo y el esfuerzo de un robot ya lanzado.
// Parte de daemon/daemon.mjs, que carga los módulos de daemon/lib/ en orden y arranca la oficina.
// Escribe `/model …` y `/effort …` en la consola del robot (tmux) cuando espera; si trabaja, el pedido queda en r.liveQueued
// y se aplica al cerrar su turno (applyQueuedLive, que llama turno.mjs). r.modelPick / r.effortPick se actualizan ya, así un
// relevo o un relanzamiento conserva lo nuevo; r.born no se toca (guarda con qué nació).
import { robots, run, SESSION } from './base.mjs';
import { emit } from './estado.mjs';
import { log, saveState } from './persistencia.mjs';
import { normModel } from './turno.mjs';
import { pane } from './tmux.mjs';
import { liveCommands, liveReady, parseLive, refusalAfter } from './modelo-vivo-puro.mjs';

const sleep = ms => new Promise(res => setTimeout(res, ms));

// Types one command and presses Enter. send-keys -l: literal text, never key names.
async function typeLine(r, text) {
  const target = `${SESSION}:${r.name}`;
  await run('tmux', ['send-keys', '-t', target, '-l', text]);
  await sleep(300);
  await run('tmux', ['send-keys', '-t', target, 'Enter']);
}

// Sends the commands now. Marks r.liveCmdAt so the UserPromptSubmit hook (if Claude Code fires it for these) is ignored.
async function sendLive(r, change) {
  for (const cmd of liveCommands(change)) {
    r.liveCmdAt = Date.now();
    await typeLine(r, cmd);
    log(r, 'sys', `Cambio en caliente: escribí ${cmd} en su consola`);
    await sleep(900);
    try {
      const bad = refusalAfter(await pane(r), cmd);
      if (bad) log(r, 'sys', `Claude Code parece haber rechazado ${cmd}: ${bad}`);
    } catch {
      /* the screen could not be read: the log already says what was asked */
    }
  }
}

// → { applied: true } | { queued: true }; throws Error with a message for the user on bad input or a lost console.
async function setLive(r, body) {
  if (r.consoleLost) throw new Error(`La consola de ${r.name} está caída: revívelo primero.`);
  const change = parseLive(body, v => normModel(v, r.account));
  if (change.error) throw new Error(change.error);
  if (change.model) r.modelPick = change.model;
  if (change.effort) r.effortPick = change.effort;
  saveState();
  const what = [change.model && `modelo ${change.model}`, change.effort && `esfuerzo ${change.effort}`].filter(Boolean).join(' y ');
  if (!liveReady(r)) {
    r.liveQueued = { ...(r.liveQueued || {}), ...change };
    log(r, 'sys', `Pediste ${what}: se aplica cuando cierre su turno`);
    emit(r);
    return { queued: true };
  }
  r.liveQueued = null;
  log(r, 'sys', `Pediste ${what}`);
  emit(r);
  await sendLive(r, change);
  emit(r);
  return { applied: true };
}

// Turn closed: what was waiting goes now (turno.mjs calls this after setState). Never throws.
async function applyQueuedLive(r) {
  const change = r.liveQueued;
  if (!change || robots.get(r.name) !== r || !liveReady(r)) return;
  r.liveQueued = null;
  emit(r);
  try {
    await sendLive(r, change);
  } catch (e) {
    log(r, 'sys', `No se pudo aplicar el cambio de modelo o esfuerzo: ${e.message}`);
  }
  emit(r);
}

export { applyQueuedLive, setLive };
