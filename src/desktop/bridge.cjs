const { spawn } = require('node:child_process');
const readline = require('node:readline');

function startEngine(program, args, options = {}) {
  const child = spawn(program, args, { windowsHide: true, ...options });
  let seq = 0;
  let stopped;
  const pending = new Map();
  function fail(error) {
    stopped = error;
    for (const { reject } of pending.values()) reject(error);
    pending.clear();
  }
  child.once('error', fail);
  child.stdin.on('error', fail);
  child.stderr.on('data', (chunk) => console.error(chunk.toString()));
  child.once('exit', (code) => fail(new Error('Engine stopped (' + code + '). Restart Studio.')));
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    try {
      const { id, result, error } = JSON.parse(line);
      const request = pending.get(id);
      pending.delete(id);
      if (error) request?.reject(new Error(error));
      else request?.resolve(result);
    } catch (error) {
      fail(error);
    }
  });
  return {
    stop: () => child.kill(),
    request(method, params) {
      if (stopped) return Promise.reject(stopped);
      return new Promise((resolve, reject) => {
        const id = ++seq;
        pending.set(id, { resolve, reject });
        child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
      });
    },
  };
}
module.exports = { startEngine };
