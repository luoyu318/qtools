'use strict';

const net = require('node:net');
const { pathToFileURL } = require('node:url');
const MAX_FRAME = 1024 * 1024;
const pending = new Map();
const handlers = new Map();
const listeners = new Map();
const calls = new Map();
const uiSessions = new Map();
let lastUiGeneration = 0n;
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
async function runActivationHandlers() {
  if (activation?.invocation === 'background') return;
  await Promise.allSettled([...activationHandlers].map(handler => Promise.resolve().then(() => handler(activation))));
}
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
function publish(name, data, sender) {
  for (const listener of [...(listeners.get(name) || [])]) {
    Promise.resolve().then(() => listener(data, sender)).catch(failure => console.error(failure));
  }
}
function releaseCall(call, failure) {
  if (calls.get(call.key) !== call) return;
  calls.delete(call.key);
  clearTimeout(call.timer);
  if (failure) {
    call.controller.abort(failure);
    call.reject?.(failure);
    Promise.resolve().then(() => call.iterator?.return?.()).catch(() => {});
  }
}
function cancelCalls(matches) {
  let cancelled = false;
  for (const call of calls.values()) {
    if (!matches(call)) continue;
    releaseCall(call, error('E_CANCELLED', 'Backend task cancelled.'));
    cancelled = true;
  }
  return cancelled;
}
function taskKey(message) {
  return JSON.stringify([message.sessionId, message.uiSession ? message.sessionGeneration : null, message.taskId ?? `#${message.id}`]);
}
function sessionGeneration(message) {
  const generation = message.sessionGeneration;
  if (typeof message.sessionId !== 'string' || !message.sessionId || message.sessionId.length > 128
    || typeof generation !== 'string' || !/^[1-9][0-9]{0,19}$/.test(generation)) {
    throw error('E_INVALID_PARAMS', 'Invalid backend session.');
  }
  return BigInt(generation);
}
function authorizeSession(message, allowOpen = false) {
  if (!message.uiSession) {
    if (message.sessionId !== process.env.QTOOLS_PLUGIN_SESSION) throw error('E_CONTEXT_EXPIRED', 'Backend session expired.');
    return;
  }
  const generation = sessionGeneration(message);
  if (allowOpen && message.openSession) {
    if (generation <= lastUiGeneration || uiSessions.has(message.sessionId)) throw error('E_CONTEXT_EXPIRED', 'Backend session expired.');
    if (uiSessions.size >= 128) throw error('E_RATE_LIMITED', 'Too many backend UI sessions.');
    uiSessions.set(message.sessionId, message.sessionGeneration);
    lastUiGeneration = generation;
  }
  if (uiSessions.get(message.sessionId) !== message.sessionGeneration) throw error('E_CONTEXT_EXPIRED', 'Backend session expired.');
}
function closeSession(message) {
  const generation = sessionGeneration(message);
  if (generation > lastUiGeneration) lastUiGeneration = generation;
  if (uiSessions.get(message.sessionId) !== message.sessionGeneration) return;
  uiSessions.delete(message.sessionId);
  cancelCalls(call => call.sessionId === message.sessionId && call.sessionGeneration === message.sessionGeneration);
}
async function runCall(message) {
  const key = taskKey(message);
  let call = calls.get(key);
  if (message.kind === 'next') {
    if (!call?.iterator) throw error('E_CONTEXT_EXPIRED', 'Backend stream expired.');
    if (call.reject) throw error('E_CONFLICT', 'Backend stream already reading.');
    clearTimeout(call.timer);
  } else {
    if (call) throw error('E_CONFLICT', 'Backend task already exists.');
    if (calls.size >= 128) throw error('E_RATE_LIMITED', 'Too many backend tasks.');
    call = { key, controller: new AbortController(), sessionId: message.sessionId, sessionGeneration: message.sessionGeneration };
    calls.set(key, call);
  }
  call.requestId = message.id;
  const cancelled = new Promise((_, reject) => { call.reject = reject; });
  const produce = async () => {
    if (message.kind !== 'next') {
      await activationQueue;
      authorizeSession(message);
      const signal = call.controller.signal;
      signal.throwIfAborted();
      const handler = handlers.get(message.method);
      if (!handler) throw error('E_UNSUPPORTED', `Unknown backend method: ${message.method}`);
      const result = await handler(message.params, { signal, sessionId: message.sessionId, taskId: message.taskId ?? message.id });
      if (message.kind === 'invoke') return result ?? null;
      const factory = result?.[Symbol.asyncIterator] ?? result?.[Symbol.iterator];
      if (typeof factory !== 'function' || typeof result === 'string') throw error('E_INVALID_PARAMS', 'Backend stream handler must return an iterable.');
      call.iterator = factory.call(result);
      if (signal.aborted) {
        await call.iterator.return?.();
        signal.throwIfAborted();
      }
    }
    const item = await call.iterator.next();
    return item.done ? { done: true } : { done: false, value: item.value ?? null };
  };
  try {
    const result = await Promise.race([produce(), cancelled]);
    call.controller.signal.throwIfAborted();
    if (call.iterator && !result.done) {
      if (Buffer.byteLength(JSON.stringify(result)) > 256 * 1024) throw error('E_TOO_LARGE', 'Backend stream item exceeds 256 KiB.');
      call.timer = setTimeout(() => releaseCall(call, error('E_TIMEOUT', 'Backend stream expired.')), 60000);
      call.timer.unref();
      call.reject = null;
    } else {
      releaseCall(call);
    }
    return result;
  } catch (failure) {
    releaseCall(call, failure);
    throw failure;
  }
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
  on(name, listener) {
    if (typeof name !== 'string' || !name || typeof listener !== 'function') throw error('E_INVALID_PARAMS', 'Invalid event listener.');
    const group = listeners.get(name) || new Set();
    group.add(listener);
    listeners.set(name, group);
    return () => {
      group.delete(listener);
      if (!group.size && listeners.get(name) === group) listeners.delete(name);
    };
  },
  onStop(handler) { if (typeof handler !== 'function') throw new TypeError('Expected a stop handler.'); stopHandlers.add(handler); return () => stopHandlers.delete(handler); },
  onActivate(handler) { if (typeof handler !== 'function') throw new TypeError('Expected an activation handler.'); activationHandlers.add(handler); return () => activationHandlers.delete(handler); },
};
globalThis[Symbol.for('qtools.node')] = Object.freeze(transport);
async function stop() {
  if (stopping) return;
  stopping = true;
  const failure = error('E_CONTEXT_EXPIRED', 'Backend is stopping.');
  cancelCalls(() => true);
  uiSessions.clear();
  listeners.clear();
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
    case 'hostEvent':
      if (typeof message.event === 'string' && message.event.startsWith('host.')) publish(message.event, message.payload);
      break;
    case 'cancelSession': closeSession(message); break;
    case 'cancelRequest': cancelCalls(call => call.requestId === message.id); break;
    case 'backendEvent':
    case 'cancel':
    case 'next':
    case 'stream':
    case 'invoke': {
      try {
        if (stopping) return;
        message.sessionId ??= process.env.QTOOLS_PLUGIN_SESSION;
        authorizeSession(message, ['backendEvent', 'stream', 'invoke'].includes(message.kind));
        let result;
        if (message.kind === 'backendEvent') {
          await activationQueue;
          authorizeSession(message);
          publish(`backend.${message.payload.name}`, message.payload.data, { sessionId: message.sessionId });
          result = null;
        } else if (message.kind === 'cancel') {
          result = cancelCalls(call => call.key === taskKey(message));
        } else {
          result = await runCall(message);
        }
        send({ kind: 'result', id: message.id, ok: true, result: result ?? null });
      } catch (failure) {
        if (!stopping) send({ kind: 'result', id: message.id, ok: false, error: { code: failure?.code ?? 'E_PLUGIN', message: String(failure?.message ?? failure).slice(0, 1000) } });
      }
      break;
    }
    case 'tray': publish('tray.event', message.event); break;
    case 'activate':
      if (!message.activation || typeof message.activation !== 'object') throw error('E_INVALID_PARAMS', 'Activation missing.');
      activationQueue = activationQueue.then(async () => {
        activation = message.activation;
        await runActivationHandlers();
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
    await activationQueue.then(runActivationHandlers);
    send({ kind: 'ready' });
  } catch (failure) {
    // Log content is developer output, never capability-audit metadata.
    console.error(failure);
    process.exitCode = 1;
    try { send({ kind: 'fatal', error: { code: failure.code ?? 'E_PLUGIN_LOAD', message: 'Node backend entry failed to load.' } }); } catch {}
    socket.end();
  }
});
