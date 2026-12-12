import { z } from 'zod';
import { isRecord } from './values.js';

import { existsSync, accessSync, constants as fsConstants } from 'fs';
import { delimiter, join } from 'path';

import { createJsonRpcSubprocess } from './jsonrpc-subprocess.js';

const ACP_PROTOCOL_VERSION = 1;

const DEFAULT_DSH_ARGS = ['--profile', 'acp'];

const PROMPT_TIMEOUT_MS = 8 * 60 * 60 * 1000;

const BACKOFF_BASE_MS = 250;
const BACKOFF_CAP_MS = 5_000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms > 0 ? ms : 0));

const parseArgsString = (raw) => {
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(raw)) !== null) {
    out.push(m[1] ?? m[2] ?? m[3]);
  }
  return out;
};

const resolveOnPath = (command, env) => {
  if (command.includes('/') || (process.platform === 'win32' && command.includes('\\'))) {
    return { command, found: existsSync(command) };
  }
  const pathValue = env.PATH || env.Path || '';
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const dir of pathValue.split(delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = join(dir, command + ext);
      if (existsSync(candidate)) {
        try {
          accessSync(candidate, fsConstants.X_OK);
          return { command: candidate, found: true };
        } catch {

        }
      }
    }
  }
  return { command, found: false };
};

export const createDeepSeekAppServerAdapter = (deps = {}) => {
  const {
    crypto,
    env = process.env,
    logger = console,
    now = () => Date.now(),
    onSessionUpdate = () => {},
    onPermissionRequest = () => {},
    onUnknownNotification = () => {},
  } = deps;

  const processes = new Map();
  const connecting = new Map();

  const pendingPermissions = new Map();
  let shutdownRequested = false;

  const createRequestId = () => `per_dsh_${crypto.randomUUID()}`;

  const resolveBinary = () => {
    const command = env.DEEPSEEK_DSH_BIN || 'dsh';
    const args = env.DEEPSEEK_DSH_ARGS ? parseArgsString(env.DEEPSEEK_DSH_ARGS) : DEFAULT_DSH_ARGS.slice();
    return { command, args };
  };

  const isAvailable = () => resolveOnPath(resolveBinary().command, env).found;

  const handleInboundRequest = (handle, id, method, params) => {
    if (method === 'session/request_permission') {
      const requestId = createRequestId();
      const respond = (result, error) => {
        if (!handle.proc.isAlive()) return;
        handle.proc.sendResponse(id, result, error);
      };
      pendingPermissions.set(requestId, { respond, sessionId: params?.sessionId, params, owner: handle });
      onPermissionRequest({
        requestId,
        sessionId: params?.sessionId,
        directory: handle.directory,
        params,
      });
      return;
    }

    handle.proc.sendResponse(id, null);
  };

  const handleInboundNotification = (handle, method, params) => {
    if (method === 'session/update') {
      const sessionId = params?.sessionId;
      const state = handle.sessions.get(sessionId);
      if (state && params?.update) {
        if (Array.isArray(params.update.configOptions)) {
          state.configOptions = params.update.configOptions;
        }
      }
      onSessionUpdate({ sessionId, directory: handle.directory, update: params?.update });
      return;
    }
    onUnknownNotification(method, params);
  };

  let spawnCount = 0;

  const spawnProcess = (directory) => {
    spawnCount += 1;
    const { command, args } = resolveBinary();

    const handle = {
      proc: null,
      directory,
      initPromise: null,
      restarts: 0,
      diedAt: null,
      sessions: new Map(),
    };

    const proc = createJsonRpcSubprocess({
      command,
      args,
      cwd: directory,
      env,
      onRequest: (id, method, params) => handleInboundRequest(handle, id, method, params),
      onNotification: (method, params) => handleInboundNotification(handle, method, params),
      onError: (err) => logger.warn?.(`[deepseek-appserver] ${directory}: ${err?.message ?? err}`),
      onExit: (code, signal) => {
        handle.diedAt = now();
        const reason = new Error(`dsh acp exited (code=${code}, signal=${signal})`);

        for (const [requestId, pending] of pendingPermissions) {
          if (pending.owner !== handle) continue;
          pendingPermissions.delete(requestId);
          try { pending.respond({ outcome: { outcome: 'cancelled' } }); } catch {  }
        }
        if (!shutdownRequested) {
          logger.warn?.(`[deepseek-appserver] ${directory}: ${reason.message}`);
          handle.pendingExitReason = reason;
        }
      },
    });
    handle.proc = proc;

    handle.initPromise = (async () => {
      try {
        const result = await proc.sendRequest('initialize', {
          protocolVersion: ACP_PROTOCOL_VERSION,
          clientCapabilities: {},
          clientInfo: { name: 'openchamber-deepseek-adapter', version: '1.0.0' },
        });
        handle.protocolVersion = result?.protocolVersion ?? ACP_PROTOCOL_VERSION;
        handle.agentCapabilities = result?.agentCapabilities ?? {};
      } catch (err) {

        try { await proc.shutdown({ grace: 0 }); } catch {  }
        throw err;
      }
    })();

    return handle;
  };

  const connectProcess = async (directory) => {

    const inFlight = connecting.get(directory);
    if (inFlight) return inFlight;
    const pending = connectProcessInner(directory);
    connecting.set(directory, pending);
    try {
      return await pending;
    } finally {
      connecting.delete(directory);
    }
  };

  const connectProcessInner = async (directory) => {
    let handle = processes.get(directory);
    if (handle && handle.proc.isAlive()) {
      await handle.initPromise;
      return handle;
    }
    if (handle && !handle.proc.isAlive()) {

      const wanted = Math.min(BACKOFF_BASE_MS * 2 ** handle.restarts, BACKOFF_CAP_MS);
      const elapsed = handle.diedAt ? now() - handle.diedAt : wanted;
      if (elapsed < wanted) await sleep(wanted - elapsed);
    }
    const restarts = handle ? handle.restarts + 1 : 0;
    handle = spawnProcess(directory);
    handle.restarts = restarts;
    try {
      await handle.initPromise;
      handle.restarts = 0;
    } catch (err) {
      handle.restarts = restarts + 1;
      throw err;
    }
    processes.set(directory, handle);
    return handle;
  };

  const sessionState = (handle, sessionId) => handle.sessions.get(sessionId) ?? null;

  const adoptResponse = (handle, directory, result) => {
    if (result?.sessionId) {
      handle.sessions.set(result.sessionId, {
        sessionId: result.sessionId,
        directory,
        configOptions: Array.isArray(result.configOptions) ? result.configOptions : [],
        models: result.models ?? null,
      });
    }
    return result;
  };

  return {

    isAvailable,

    resolveBinary,

    newSession: async ({ directory, mcpServers = [] }) => {
      const handle = await connectProcess(directory);
      const result = await handle.proc.sendRequest('session/new', {
        cwd: directory,
        mcpServers,
      });
      return adoptResponse(handle, directory, result);
    },

    resumeSession: async ({ directory, sessionId, mcpServers = [] }) => {
      const handle = await connectProcess(directory);
      const result = await handle.proc.sendRequest('session/resume', {
        sessionId,
        cwd: directory,
        mcpServers,
      });
      return adoptResponse(handle, directory, result);
    },

    listSessions: async ({ directory, cursor }) => {
      const handle = await connectProcess(directory);
      const params = { cwd: directory };
      if (cursor) params.cursor = cursor;
      return handle.proc.sendRequest('session/list', params);
    },

    setConfigOption: async ({ directory, sessionId, configId, value }) => {
      const handle = await connectProcess(directory);
      const result = await handle.proc.sendRequest('session/set_config_option', {
        sessionId,
        configId,
        value,
      });
      const state = sessionState(handle, sessionId);
      if (state && Array.isArray(result?.configOptions)) {
        state.configOptions = result.configOptions;
      }
      return result;
    },

    prompt: async ({ directory, sessionId, contentBlocks, signal }) => {
      const handle = await connectProcess(directory);
      const onAbort = () => {
        try {
          handle.proc.sendNotification('session/cancel', { sessionId });
        } catch {

        }
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        const result = await handle.proc.sendRequest(
          'session/prompt',
          { sessionId, prompt: contentBlocks },
          { timeout: PROMPT_TIMEOUT_MS },
        );
        return { stopReason: result?.stopReason ?? 'end_turn' };
      } finally {
        signal?.removeEventListener('abort', onAbort);
      }
    },

    cancel: async ({ directory, sessionId }) => {
      const handle = processes.get(directory);
      if (!handle || !handle.proc.isAlive()) return;
      handle.proc.sendNotification('session/cancel', { sessionId });
    },

    closeSession: async ({ directory, sessionId }) => {
      const handle = processes.get(directory);
      if (!handle || !handle.proc.isAlive()) return null;
      try {
        return await handle.proc.sendRequest('session/close', { sessionId });
      } catch {
        return null;
      } finally {
        handle.sessions.delete(sessionId);
      }
    },

    resolvePermission: (requestId, optionId) => {
      const entry = pendingPermissions.get(requestId);
      if (!entry) return false;
      pendingPermissions.delete(requestId);
      if (optionId) {
        entry.respond({ outcome: { outcome: 'selected', optionId } });
      } else {
        entry.respond({ outcome: { outcome: 'cancelled' } });
      }
      return true;
    },

    hasPermissionRequest: (requestId) => pendingPermissions.has(requestId),

    getSessionConfig: ({ directory, sessionId }) => {
      const handle = processes.get(directory);
      return handle ? sessionState(handle, sessionId) : null;
    },

    hasSession: ({ directory, sessionId }) => {
      const handle = processes.get(directory);
      return Boolean(handle && handle.proc.isAlive() && handle.sessions.has(sessionId));
    },

    shutdown: async () => {
      shutdownRequested = true;
      const handles = [...processes.values()];
      processes.clear();
      await Promise.allSettled(handles.map((h) => h.proc.shutdown({ grace: 1000 })));
    },

    _processes: processes,

    _spawnCount: () => spawnCount,
  };
};

export const partsToAcpContentBlocks = (parts = []) => {
  const blocks = [];
  const textChunks = [];
  for (const part of Array.isArray(parts) ? parts : []) {
    if (!isRecord(part)) continue;
    const imageUrl = part.type === 'image' ? part.dataUrl : z.string().safeParse(part.mime).data?.startsWith('image/') ? part.url : null;
    if (z.string().safeParse(imageUrl).success) {
      const match = /^data:([^;]+);base64,(.*)$/.exec(imageUrl);
      if (match) {
        if (textChunks.length) {
          blocks.push({ type: 'text', text: textChunks.join('\n') });
          textChunks.length = 0;
        }
        blocks.push({ type: 'image', mimeType: match[1] || 'image/png', data: match[2] });
        continue;
      }
    }
    if (part.type === 'file' && z.string().safeParse(part.path).success) {
      textChunks.push(`File: ${part.path}`);
      continue;
    }
    if (z.string().safeParse(part.text).success) textChunks.push(part.text);
    else if (z.string().safeParse(part.content).success) textChunks.push(part.content);
  }
  if (textChunks.length) blocks.push({ type: 'text', text: textChunks.join('\n') });
  return blocks;
};
