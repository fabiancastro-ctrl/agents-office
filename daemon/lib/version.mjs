// Oficina de Agentes · versión de la interfaz: un id por proceso y un hash del contenido de lo que se sirve.
// Sirve para que una pestaña abierta se dé cuenta de que el daemon (o el edificio) reinició con código nuevo.
// Sin importar base.mjs: lo usa también bin/office.mjs (el edificio), que no arranca una oficina.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BOOT_ID = crypto.randomBytes(6).toString('hex');

// Every file under a folder (recursive, sorted), so the hash does not depend on readdir order.
function filesUnder(dir) {
  const out = [];
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...filesUnder(p));
    else if (e.isFile()) out.push(p);
  }
  return out.sort();
}

// What each page is made of: the office page is web/; the building page is edificio/index.html plus the art it shares.
const TARGETS = {
  web: () => filesUnder(path.join(ROOT, 'web')),
  edificio: () => [path.join(ROOT, 'edificio', 'index.html'), path.join(ROOT, 'web', 'robot-art.js')]
};

// Content hash of the files of a page ('web' | 'edificio'). Cached by (path, mtime, size): a hot edit changes it, a
// plain `touch` or a checkout with the same content only costs one re-read.
const cache = new Map();
function buildOf(target) {
  const files = (TARGETS[target] || TARGETS.web)();
  const h = crypto.createHash('sha1');
  for (const f of files) {
    let st;
    try {
      st = fs.statSync(f);
    } catch {
      continue;
    }
    const sig = `${st.mtimeMs}:${st.size}`;
    let hit = cache.get(f);
    if (!hit || hit.sig !== sig) {
      hit = { sig, sum: crypto.createHash('sha1').update(fs.readFileSync(f)).digest('hex') };
      cache.set(f, hit);
    }
    h.update(`${path.relative(ROOT, f)}\0${hit.sum}\0`);
  }
  return h.digest('hex').slice(0, 12);
}

// { boot, build } for one page. `boot` changes with every process; `build` only when the served files change.
const versionOf = target => ({ boot: BOOT_ID, build: buildOf(target) });

export { BOOT_ID, buildOf, versionOf };
