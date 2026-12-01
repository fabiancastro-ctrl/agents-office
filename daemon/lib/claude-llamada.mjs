// Oficina de Agentes · una llamada `claude -p` que termina sola, compartida por el coordinador de la oficina
// (daemon/lib/coordinador.mjs) y el del edificio (daemon/lib/coordinador-edificio.mjs).
// Solo lanza el proceso y lee su stream-json; no conoce la oficina ni el edificio. Sin dependencias del daemon.
import { spawn } from 'node:child_process';
import { streamEvent } from './coordinador-puro.mjs';

const clipText = (s, n) => {
  const t = String(s ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

// Runs `bin args` in `cwd` and resolves with { text, usage }. `onText(streamedSoFar, force)` is called as the reply is
// written, at most every 120 ms unless `force`. Rejects with a readable Error on failure, timeout or a failed result.
function runClaude({ bin, args, cwd, env, timeoutMs, onText = () => {} }) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let buf = '',
      err = '',
      final = null,
      streamed = '',
      pushedAt = 0,
      done = false;
    const finish = (fn, v) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      fn(v);
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(reject, new Error('El coordinador tardó demasiado y lo corté.'));
    }, timeoutMs);
    const push = force => {
      if (!force && Date.now() - pushedAt < 120) return;
      pushedAt = Date.now();
      onText(streamed, force);
    };
    const onLine = line => {
      const ev = streamEvent(line);
      if (!ev) return;
      if (ev.delta) {
        streamed += ev.delta;
        push(false);
      } else if (ev.text && !streamed) {
        streamed = ev.text;
        push(true);
      } else if (ev.result) final = ev.result;
    };
    child.stdout.on('data', d => {
      buf += d;
      const lines = buf.split('\n');
      buf = lines.pop();
      lines.forEach(onLine);
    });
    child.stderr.on('data', d => {
      err = (err + d).slice(-600);
    });
    child.on('error', e => finish(reject, new Error(`No pude lanzar claude: ${e.message}`)));
    child.on('close', code => {
      if (buf.trim()) onLine(buf);
      push(true);
      if (final && !final.error) return finish(resolve, { text: final.text || streamed, usage: final });
      finish(reject, new Error(clipText(final?.error || err || `claude terminó con código ${code} sin responder.`, 300)));
    });
  });
}

// The `--model` / `--effort` pair of a coordinator call. The values were checked against the account's list when they were
// stored, so they are plain strings; an empty effort means «Claude Code's own» and adds no flag.
const modelArgs = (model, effort) => ['--model', model, ...(effort ? ['--effort', effort] : [])];

export { modelArgs, runClaude };
