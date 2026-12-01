// Oficina de Agentes · cambiar el modelo y el esfuerzo de un robot ya lanzado: la parte pura (sin tmux ni estado).
// Claude Code acepta `/model <alias|nombre>` y `/effort <nivel>` escritos en la sesión; aquí se valida el pedido y se
// arman esos comandos. Quién puede recibirlos ahora mismo (robot esperando) también se decide aquí.
import { EFFORTS } from './modelos-puro.mjs';

// Validates a request { modelo?, esfuerzo? } (also `model` / `effort`). `normModel` is the caller's check against the robot's
// account list (returns the value to store or ''). → { model?, effort? } with at least one, or { error }.
function parseLive(body, normModel) {
  const rawModel = body?.modelo ?? body?.model;
  const rawEffort = body?.esfuerzo ?? body?.effort;
  const has = v => v !== undefined && v !== null && String(v).trim() !== '';
  if (!has(rawModel) && !has(rawEffort)) return { error: 'Indica un modelo, un esfuerzo o los dos.' };
  const out = {};
  if (has(rawModel)) {
    const m = normModel(rawModel);
    if (!m) return { error: `Modelo no disponible en la cuenta de este robot: ${String(rawModel).slice(0, 40)}.` };
    out.model = m;
  }
  if (has(rawEffort)) {
    const e = String(rawEffort).trim().toLowerCase();
    if (!EFFORTS.includes(e)) return { error: `Esfuerzo inválido: usa ${EFFORTS.join(', ')}.` };
    out.effort = e;
  }
  return out;
}

// The lines typed into the robot's console, in order. Values come from parseLive, so they are plain safe words.
const liveCommands = ({ model, effort }) => [...(model ? [`/model ${model}`] : []), ...(effort ? [`/effort ${effort}`] : [])];

// Can the console take a command right now? Only with the turn closed (LISTO, or waiting for you with no permission or
// question pending) and nothing in the middle: subagents, a summary being written, a lost console.
function liveReady(r) {
  const closed = r.state === 'done' || r.state === 'idle' || (r.state === 'input' && !r.needsPermission && !r.hold && !r.ask);
  return closed && !(r.pendingSubs > 0) && !r.spawnReq && !r.summaryPending && !r.relevoPending && !r.dormirPending && !r.consoleLost;
}

// Does Claude Code's screen, after our command, show a refusal? Best effort on the captured pane text: the first line
// below the last echo of `command` that looks like an error. '' when nothing does.
const REFUSAL = /\b(invalid|unknown|not found|not available|unavailable|no such|failed|error|cannot|can't)\b/i;
function refusalAfter(paneText, command) {
  const lines = String(paneText || '').split('\n');
  let at = -1;
  lines.forEach((l, i) => {
    if (l.includes(command)) at = i;
  });
  if (at < 0) return '';
  const hit = lines.slice(at + 1).find(l => REFUSAL.test(l));
  return hit ? hit.trim().slice(0, 160) : '';
}

export { liveCommands, liveReady, parseLive, refusalAfter };
