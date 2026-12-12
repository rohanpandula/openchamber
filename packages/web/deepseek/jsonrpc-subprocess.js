import { asNonEmptyString } from './values.js';
import { spawn } from 'child_process';
import readline from 'readline';

export function createJsonRpcSubprocess({
  command,
  args = [],
  cwd,
  env,
  requestTimeout = 20_000,
  onRequest,
  onNotification,
  onError,
  onExit,
}) {
  let nextId = 1;
  let alive = false;
  let shuttingDown = false;

  const pending = new Map();

  const child = spawn(command, args, {
    cwd,
    env: env || process.env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  alive = true;

  const rl = readline.createInterface({
    input: child.stdout,
    crlfDelay: Infinity,
  });

  const stderrChunks = [];
  if (child.stderr) {
    child.stderr.on('data', (chunk) => {
      stderrChunks.push(chunk);
      if (onError) {
        const text = chunk.toString('utf8').trim();
        if (text) {
          onError(new Error(`[stderr] ${text}`));
        }
      }
    });
  }

  rl.on('line', (line) => {
    if (!line.trim()) {
      return;
    }

    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      if (onError) {
        onError(new Error(`JSON parse error: ${line.slice(0, 200)}`));
      }
      return;
    }

    if (msg.id != null && !msg.method) {
      const entry = pending.get(msg.id);
      if (entry) {
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          const errMsg = asNonEmptyString(msg.error.message)
            || asNonEmptyString(msg.error.data)
            || JSON.stringify(msg.error)
            || 'Unknown JSON-RPC error';
          entry.reject(new Error(errMsg));
        } else {
          entry.resolve(msg.result);
        }
      }
      return;
    }

    if (msg.id != null && msg.method) {
      if (onRequest) {
        onRequest(msg.id, msg.method, msg.params);
      }
      return;
    }

    if (msg.method && msg.id == null) {
      if (onNotification) {
        onNotification(msg.method, msg.params);
      }
      return;
    }

  });

  child.once('error', (err) => {
    alive = false;
    rejectAllPending(err);
    if (onError) {
      onError(err);
    }
  });

  child.once('exit', (code, signal) => {
    alive = false;
    rejectAllPending(new Error(`Process exited (code=${code}, signal=${signal})`));
    rl.close();
    if (onExit) {
      onExit(code, signal);
    }
  });

  function rejectAllPending(reason) {
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(reason);
    }
    pending.clear();
  }

  function writeLine(obj) {
    if (!alive || !child.stdin || child.stdin.destroyed) {
      throw new Error('Subprocess stdin not writable');
    }

    const framed = obj && obj.jsonrpc === undefined ? { jsonrpc: '2.0', ...obj } : obj;
    child.stdin.write(JSON.stringify(framed) + '\n');
  }

  function sendRequest(method, params, options) {
    return new Promise((resolve, reject) => {
      if (!alive) {
        return reject(new Error('Subprocess is not alive'));
      }

      const id = nextId++;
      const timeout = options?.timeout ?? requestTimeout;

      const timer = setTimeout(() => {
        const entry = pending.get(id);
        if (entry) {
          pending.delete(id);
          entry.reject(new Error(`Request timeout: ${method} (id=${id}, ${timeout}ms)`));
        }
      }, timeout);

      pending.set(id, { resolve, reject, timer });

      try {
        const msg = { id, method };
        if (params !== undefined && params !== null) {
          msg.params = params;
        }
        writeLine(msg);
      } catch (err) {
        pending.delete(id);
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  function sendResponse(id, result, error) {
    if (!alive) {
      return;
    }
    if (error) {
      writeLine({ id, error });
    } else {
      writeLine({ id, result: result ?? null });
    }
  }

  function sendNotification(method, params) {
    if (!alive) {
      return;
    }
    const msg = { method };
    if (params !== undefined && params !== null) {
      msg.params = params;
    }
    writeLine(msg);
  }

  function shutdown(options) {
    if (!alive || shuttingDown) {
      return Promise.resolve();
    }
    shuttingDown = true;

    return new Promise((resolve) => {
      const grace = options?.grace ?? 5000;

      const forceTimer = setTimeout(() => {
        kill();
        resolve();
      }, grace);

      child.once('exit', () => {
        clearTimeout(forceTimer);
        resolve();
      });

      try {
        sendNotification('shutdown');
      } catch {

      }

      try {
        if (child.stdin && !child.stdin.destroyed) {
          child.stdin.end();
        }
      } catch {

      }
    });
  }

  function kill() {
    if (!child.killed) {
      try {
        if (process.platform === 'win32') {
          spawn('taskkill', ['/T', '/F', '/PID', String(child.pid)], { shell: true });
        } else {
          child.kill('SIGKILL');
        }
      } catch {

      }
    }
    alive = false;
    rejectAllPending(new Error('Subprocess killed'));
  }

  function isAlive() {
    return alive;
  }

  function pid() {
    return child.pid;
  }

  return {
    sendRequest,
    sendResponse,
    sendNotification,
    shutdown,
    kill,
    isAlive,
    pid,
  };
}
