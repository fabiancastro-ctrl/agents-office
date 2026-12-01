// Oficina de Agentes · modelos y esfuerzo que ofrece cada cuenta de Claude.
// Opus, Sonnet y Haiku siempre están; los demás (p. ej. Fable) los guarda Claude Code en el .claude.json de la carpeta de
// configuración de la cuenta, clave `additionalModelOptionsCache`. Solo se lee esa clave y nunca se escribe el archivo.
// Lo puro está en modelos-puro.mjs; aquí se lee el archivo con una caché corta y tolerante a archivo ausente o roto.
import fs from 'node:fs';
import path from 'node:path';
import { accounts, activeAccount, claudeJsonOf, normAccount, PRINCIPAL } from './cuentas.mjs';
import { BASE_MODELS, EFFORTS, listOf, normEffort, parseModels, pickModel } from './modelos-puro.mjs';

/* ---------- reading (short cache, tolerant) ---------- */
const TTL_MS = 15000;
const cache = new Map();
function jsonPathOf(id) {
  // Tests and unusual setups: OFFICE_PRINCIPAL_DIR is the principal's configuration folder.
  if (!normAccount(id) && process.env.OFFICE_PRINCIPAL_DIR)
    return path.join(path.resolve(process.env.OFFICE_PRINCIPAL_DIR), '.claude.json');
  return claudeJsonOf(id);
}
// Extra models of an account ('' = principal); parseModels entries with their `full` name.
function extraOf(id, t = Date.now()) {
  const file = jsonPathOf(id);
  const hit = cache.get(file);
  if (hit && t - hit.at < TTL_MS) return hit.extra;
  let extra = [];
  try {
    extra = parseModels(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch {
    /* absent or broken: only the three base models */
  }
  cache.set(file, { at: t, extra });
  return extra;
}
const clearModelCache = () => cache.clear();

// The account a request names ('' = principal); empty or unknown → the active one.
const accountOrActive = v => (v === undefined || v === null || String(v).trim() === '' ? activeAccount() : normAccount(v));
const modelsOf = id => listOf(extraOf(normAccount(id)));
// Is this model on the account's list? Returns the value to store, or ''.
const normModelFor = (v, id) => pickModel(v, extraOf(normAccount(id)));
// At the entry points (forms, API, routines) the robot's account may not be known yet: any registered account's list counts.
// robotFlags re-checks against the robot's real account at launch.
function normModelAny(v) {
  for (const a of accounts()) {
    const hit = pickModel(v, extraOf(a.principal ? '' : a.id));
    if (hit) return hit;
  }
  return '';
}
// A stored coordinator choice against the active account's list; '' when it is gone (the caller falls back to its default).
const normModelActive = v => normModelFor(v, activeAccount());

export {
  accountOrActive,
  BASE_MODELS,
  clearModelCache,
  EFFORTS,
  modelsOf,
  normEffort,
  normModelActive,
  normModelAny,
  normModelFor,
  parseModels,
  pickModel,
  PRINCIPAL
};
