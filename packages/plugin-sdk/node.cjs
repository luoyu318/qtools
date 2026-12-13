'use strict';

const TRANSPORT = Symbol.for('qtools.node');

function unavailable() {
  const error = new Error('The Node plugin SDK must run inside a Qtools plugin backend.');
  error.code = 'E_CONTEXT_EXPIRED';
  throw error;
}

/** Wrap the host-injected transport without opening another IPC connection. */
function createNodeClient(transport) {
  const current = () => transport ?? globalThis[TRANSPORT] ?? unavailable();
  const request = (method, params = {}, options) => {
    try { return Promise.resolve(current().request(method, params, options)); }
    catch (error) { return Promise.reject(error); }
  };
  const call = method => (params = {}, options) => request(method, params, options);
  const selectPaths = (params = {}, options = {}) => request('context.selectPaths', {
    ...params,
    taskId: params.taskId || globalThis.crypto?.randomUUID?.() || `sdk-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  }, { ...options, timeoutMs: options.timeoutMs ?? 300_000 });
  const qtools = {
    protocol: 'qtools.plugin/3',
    get activation() { return current().activation; },
    get runtime() { return current().runtime; },
    ready: options => Promise.resolve().then(() => current().ready(options)),
    request,
    capabilities: options => request('plugin.capabilities', {}, options),
    backend: {
      handle: (method, handler) => {
        if (typeof method !== 'string' || !method || typeof handler !== 'function') {
          const error = new TypeError('backend.handle requires a method name and a function.');
          error.code = 'E_INVALID_PARAMS';
          throw error;
        }
        return current().handle(method, handler);
      },
    },
    lifecycle: {
      onStop: handler => current().onStop(handler),
      onActivate: handler => current().onActivate(handler),
    },
    onActivate: handler => current().onActivate(handler),
    storage: {
      get: (key, options) => request('storage.get', { key }, options),
      set: (key, value, options) => request('storage.set', { key, value }, options),
      delete: (key, options) => request('storage.delete', { key }, options),
    },
    clipboard: {
      readText: options => request('clipboard.readText', {}, options),
      writeText: (text, options) => request('clipboard.writeText', { text }, options),
      readImage: options => request('clipboard.readImage', {}, options),
      writeImage: call('clipboard.writeImage'),
    },
    notifications: { show: call('notifications.show') },
    dialog: {
      confirm: call('dialog.confirm'),
      select: call('dialog.select'),
      prompt: call('dialog.prompt'),
    },
    context: {
      selectPaths,
      selectFiles: call('context.selectFiles'),
      selectImage: call('context.selectImage'),
      saveFile: call('context.saveFile'),
    },
    ui: {
      notify: (message, title, options) => request('ui.notify', { message, ...(title ? { title } : {}) }, options),
      resize: call('ui.resize'),
    },
    shell: { openUrl: (url, options) => request('shell.openUrl', { url }, options) },
    diagnostics: { report: call('runtime.report') },
    // Compatibility only. These methods never enable a separate approval flow.
    permissions: {
      query: options => request('permissions.query', {}, options),
      request: (spec, options) => request('permissions.request', spec, options),
    },
  };
  return Object.freeze(qtools);
}

const qtools = createNodeClient();
module.exports = { qtools, createNodeClient, SDK_VERSION: '0.7.0-rc.1' };
