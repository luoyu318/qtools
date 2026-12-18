'use strict';

const net = require('node:net');
const { pathToFileURL } = require('node:url');
const MAX_FRAME = 1024 * 1024;
const pending = new Map();
const handlers = new Map();
const stopHandlers = new Set();
const activationHandlers = new Set();
let activation = null;
let sequence = 0;
let buffer = Buffer.alloc(0);
let stopping = false;
let initResolve;
let initReject;
const init = new Promise((resolve, reject) => { initResolve = resolve; initReject = reject; });
// A failed connection may close before its connect callback can await init.
void init.catch(() => {});
let activationQueue = Promise.resolve();
const socket = net.createConnection(process.env.QTOOLS_PLUGIN_PIPE);
const error = (code, message) => Object.assign(new Error(message), { code });
function send(message) {
  const frame = Buffer.from(JSON.stringify({ ...message, auth: process.env.QTOOLS_PLUGIN_TOKEN }));
  if (frame.length > MAX_FRAME) throw error('E_TOO_LARGE', 'Backend message exceeds 1 MiB.');
  if (socket.destroyed) throw error('E_CONTEXT_EXPIRED', 'Backend channel closed.');
  socket.write(Buffer.concat([frame, Buffer.from('\n')]));
}
function settle(id, failure, value) {
  const task = pending.get(id);
  if (!task) return;
  pending.delete(id); clearTimeout(task.timer);
  task.signal?.removeEventListener('abort', task.abort);
  failure ? task.reject(failure) : task.resolve(value);
}
function cancelHost(id, method, params) {
  // Dialog IDs are independently owned; cancellation stays idempotent.
  if (method.startsWith('dialog.')) send({ kind: 'host', id: `cancel-${++sequence}`, method: 'dialog.abort', params: { requestId: id } });
  if (params?.taskId) send({ kind: 'host', id: `cancel-${++sequence}`, method: 'tasks.abort', params: { taskId: params.taskId } });
}
function rejectPending(failure) {
  for (const id of pending.keys()) settle(id, failure);
}
function disconnect(failure) {
  process.exitCode = 1;
  initReject(failure);
  rejectPending(failure);
  console.error(failure);
  socket.destroy();
}
const transport = {
  get activation() { return activation; },
  runtime: Object.freeze({
    pluginId: process.env.QTOOLS_PLUGIN_ID,
    sourcePluginId: process.env.QTOOLS_PLUGIN_SOURCE_ID || process.env.QTOOLS_PLUGIN_ID,
    projectId: process.env.QTOOLS_PLUGIN_PROJECT_ID || undefined,
    development: Boolean(process.env.QTOOLS_PLUGIN_PROJECT_ID),
    version: process.env.QTOOLS_PLUGIN_VERSION,
    sessionId: process.env.QTOOLS_PLUGIN_SESSION,
    dataPath: process.env.QTOOLS_PLUGIN_DATA,
    nodeVersion: process.versions.node,
  }),
  ready: (options = {}) => options.signal?.aborted
    ? Promise.reject(error('E_CANCELLED', 'Request cancelled.')) : init,
  request(method, params = {}, options = {}) {
    if (stopping) return Promise.reject(error('E_CONTEXT_EXPIRED', 'Backend is stopping.'));
    if (typeof method !== 'string' || !method || method.length > 80 || !params || typeof params !== 'object' || Array.isArray(params)) return Promise.reject(error('E_INVALID_PARAMS', 'Invalid host request.'));
    if (options.signal?.aborted) return Promise.reject(error('E_CANCELLED', 'Request cancelled.'));
    if (pending.size >= 128) return Promise.reject(error('E_RATE_LIMITED', 'Too many pending host requests.'));
    const id = String(++sequence);
    return new Promise((resolve, reject) => {
      const cancel = code => {
        try { cancelHost(id, method, params); } catch {}
        try { options.onCancel?.(id); } catch {}
        settle(id, error(code, code === 'E_TIMEOUT' ? 'Host request timed out.' : 'Request cancelled.'));
      };
      const abort = () => cancel('E_CANCELLED');
      const timeoutMs = options.timeoutMs ?? (method.startsWith('dialog.') ? 300000 : 30000);
      if (!Number.isFinite(timeoutMs) || timeoutMs < 1 || timeoutMs > 600000) { reject(error('E_INVALID_PARAMS', 'Invalid request timeout.')); return; }
      const timer = setTimeout(() => cancel('E_TIMEOUT'), timeoutMs);
      pending.set(id, { resolve, reject, timer, signal: options.signal, abort });
      options.signal?.addEventListener('abort', abort, { once: true });
      try { send({ kind: 'host', id, method, params }); } catch (failure) { settle(id, failure); }
    });
  },
  handle(method, handler) {
    if (typeof method !== 'string' || !method || method.length > 80 || typeof handler !== 'function') throw error('E_INVALID_PARAMS', 'Invalid backend handler.');
    if (handlers.has(method)) throw error('E_CONFLICT', `Backend handler already registered: ${method}`);
    handlers.set(method, handler);
    return () => { if (handlers.get(method) === handler) handlers.delete(method); };
  },
  onStop(handler) { if (typeof handler !== 'function') throw new TypeError('Expected a stop handler.'); stopHandlers.add(handler); return () => stopHandlers.delete(handler); },
  onActivate(handler) { if (typeof handler !== 'function') throw new TypeError('Expected an activation handler.'); activationHandlers.add(handler); return () => activationHandlers.delete(handler); },
};
globalThis[Symbol.for('qtools.node')] = Object.freeze(transport);
async function stop() {
  if (stopping) return;
  stopping = true;
  const failure = error('E_CONTEXT_EXPIRED', 'Backend is stopping.');
  initReject(failure);
  rejectPending(failure);
  const exitCode = process.exitCode || 0;
  const force = setTimeout(() => process.exit(exitCode), 1500);
  await Promise.allSettled([...stopHandlers].map(handler => Promise.resolve().then(handler)));
  clearTimeout(force); socket.end(); process.exit(exitCode);
}
async function receive(message) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) throw error('E_INVALID_PARAMS', 'Invalid host frame.');
  if (message.auth !== process.env.QTOOLS_PLUGIN_TOKEN) throw error('E_PERMISSION_DENIED', 'Host authentication failed.');
  if (message.kind !== 'init' && activation === null) throw error('E_INVALID_PARAMS', 'Initial activation not received.');
  switch (message.kind) {
    case 'init':
      if (activation !== null) throw error('E_CONFLICT', 'Initial activation already received.');
      if (!message.activation || typeof message.activation !== 'object') throw error('E_INVALID_PARAMS', 'Initial activation missing.');
      activation = message.activation;
      initResolve(activation);
      break;
    case 'result': settle(message.id, message.ok ? null : error(message.error?.code ?? 'E_INTERNAL', message.error?.message ?? 'Host request failed.'), message.result); break;
    case 'invoke': {
      try {
        // Activations can await host RPC. Only backend invocations wait here;
        // result frames must remain free to settle those activation requests.
        await activationQueue;
        if (stopping) return;
        const handler = handlers.get(message.method);
        if (!handler) throw error('E_UNSUPPORTED', `Unknown backend method: ${message.method}`);
        const result = await handler(message.params);
        send({ kind: 'result', id: message.id, ok: true, result: result ?? null });
      } catch (failure) { send({ kind: 'result', id: message.id, ok: false, error: { code: failure.code ?? 'E_PLUGIN', message: String(failure.message ?? failure).slice(0, 1000) } }); }
      break;
    }
    case 'activate':
      if (!message.activation || typeof message.activation !== 'object') throw error('E_INVALID_PARAMS', 'Activation missing.');
      activationQueue = activationQueue.then(async () => {
        activation = message.activation;
        await Promise.allSettled([...activationHandlers].map(handler => Promise.resolve().then(() => handler(activation))));
      });
      await activationQueue;
      break;
    case 'stop': await stop(); break;
    default: throw error('E_INVALID_PARAMS', 'Unknown host frame.');
  }
}
socket.on('data', chunk => {
  buffer = Buffer.concat([buffer, chunk]);
  while (true) {
    const end = buffer.indexOf(10);
    if (end < 0) break;
    if (end > MAX_FRAME) { disconnect(error('E_TOO_LARGE', 'Frame too large.')); return; }
    const frame = buffer.subarray(0, end); buffer = buffer.subarray(end + 1);
    try { void receive(JSON.parse(frame)).catch(disconnect); }
    catch { disconnect(error('E_INVALID_PARAMS', 'Invalid host frame.')); return; }
  }
  if (buffer.length > MAX_FRAME) disconnect(error('E_TOO_LARGE', 'Frame too large.'));
});
socket.on('error', failure => { if (!stopping) disconnect(failure); });
socket.on('close', () => {
  const failure = error('E_CONTEXT_EXPIRED', 'Host disconnected.');
  initReject(failure);
  rejectPending(failure);
  void stop();
});
socket.once('connect', async () => {
  try {
    await init;
    // Windows environment values can arrive with a native path separator;
    // normalize before converting to a file URL so Node never treats the
    // drive prefix as a standalone module path.
    const entryPath = process.env.QTOOLS_PLUGIN_ENTRY.replaceAll('\\', '/');
    await import(pathToFileURL(entryPath).href);
    await activationQueue.then(async () => {
      await Promise.allSettled([...activationHandlers].map(handler => Promise.resolve().then(() => handler(activation))));
    });
    send({ kind: 'ready' });
  } catch (failure) {
    // Log content is developer output, never capability-audit metadata.
    console.error(failure);
    process.exitCode = 1;
    try { send({ kind: 'fatal', error: { code: failure.code ?? 'E_PLUGIN_LOAD', message: 'Node backend entry failed to load.' } }); } catch {}
    socket.end();
  }
});
