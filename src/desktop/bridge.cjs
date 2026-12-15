const { spawn } = require('node:child_process');
const readline = require('node:readline');

const DEFAULT_TIMEOUT_MS = 120_000;

function startEngine(program, args, options = {}) {
  const { timeoutMs = DEFAULT_TIMEOUT_MS, ...spawnOptions } = options;
  const child = spawn(program, args, { windowsHide: true, ...spawnOptions });
  let seq = 0;
  let stopped;
  const pending = new Map();

  function clearPending(id) {
    const entry = pending.get(id);
    if (!entry) return undefined;
    pending.delete(id);
    if (entry.timer) clearTimeout(entry.timer);
    return entry;
  }

  function fail(error) {
    if (stopped) return;
    stopped = error;
    for (const [id] of [...pending.entries()]) {
      const entry = clearPending(id);
      entry?.reject(error);
    }
  }

  child.once('error', fail);
  child.stdin.on('error', fail);
  child.stderr.on('data', (chunk) => console.error(chunk.toString()));
  child.once('exit', (code) => fail(new Error('Engine stopped (' + code + '). Restart Studio.')));

  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let payload;
    try {
      payload = JSON.parse(trimmed);
    } catch {
      console.warn('Ignoring non-JSON engine stdout line:', trimmed.slice(0, 200));
      return;
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      console.warn('Ignoring malformed engine stdout payload.');
      return;
    }
    const { id, result, error } = payload;
    const request = clearPending(id);
    if (!request) return;
    if (error) request.reject(new Error(String(error)));
    else request.resolve(result);
  });

  function stop() {
    if (!stopped) stopped = new Error('Engine stopped.');
    for (const [id] of [...pending.entries()]) {
      const entry = clearPending(id);
      entry?.reject(stopped);
    }
    try {
      child.stdin.end();
    } catch {
      // Ignore already-closed stdin.
    }
    if (!child.killed) child.kill();
  }

  return {
    stop,
    request(method, params) {
      if (stopped) return Promise.reject(stopped);
      return new Promise((resolve, reject) => {
        const id = ++seq;
        let line;
        try {
          line = JSON.stringify({ id, method, params }) + '\n';
        } catch (error) {
          reject(error);
          return;
        }
        const timer =
          timeoutMs > 0
            ? setTimeout(() => {
                const entry = clearPending(id);
                entry?.reject(new Error(`Engine request timed out (${method}).`));
              }, timeoutMs)
            : null;
        pending.set(id, { resolve, reject, timer });
        try {
          child.stdin.write(line);
        } catch (error) {
          clearPending(id);
          reject(error);
        }
      });
    },
  };
}
module.exports = { startEngine };
