'use strict';

const TRANSPORT = Symbol.for('qtools.node');

function unavailable() {
  const error = new Error('The Node plugin SDK must run inside a Qtools plugin backend.');
  error.code = 'E_CONTEXT_EXPIRED';
  throw error;
}

/** Wrap the host-injected transport without opening another IPC connection. */
function createNodeClient(transport) {
  const searchProviders = new Set();
  const current = () => transport ?? globalThis[TRANSPORT] ?? unavailable();
  const request = (method, params = {}, options) => {
    try { return Promise.resolve(current().request(method, params, options)); }
    catch (error) { return Promise.reject(error); }
  };
  const call = method => (params = {}, options) => request(method, params, options);
  const backendEvent = name => {
    if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9_.:-]{0,79}$/i.test(name) || /^(host|backend)\./.test(name)) {
      throw Object.assign(new TypeError('Invalid or reserved backend event name.'), { code: 'E_INVALID_PARAMS' });
    }
    return name;
  };
  const commandId = id => {
    if (typeof id !== 'string' || id.length > 48 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)) {
      throw Object.assign(new TypeError('Invalid plugin command id.'), { code: 'E_INVALID_PARAMS' });
    }
    return id;
  };
  const on = (name, listener) => {
    if (!current().on) throw Object.assign(new Error('Host does not support event subscriptions.'), { code: 'E_UNSUPPORTED' });
    return current().on(name, listener);
  };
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
    tray: {
        create: call('tray.create'), update: call('tray.update'),
        remove: opts => request('tray.remove', {}, opts), getState: opts => request('tray.getState', {}, opts),
        onEvent: listener => on('tray.event', listener),
      },
    window: { show: call('window.show') },
    capabilities: options => request('plugin.capabilities', {}, options),
    on,
    backend: {
      on: (name, listener) => on(`backend.${backendEvent(name)}`, listener),
      emit: (name, data = null, options = {}) => request('backend.emit', {
        name: backendEvent(name), data, sessionId: options.sessionId ?? current().activation?.sessionId,
      }, options),
      broadcast: (name, data = null, options) => request('backend.broadcast', { name: backendEvent(name), data }, options),
      getStatus: options => request('backend.getStatus', {}, options),
      handle: (method, handler) => {
        if (typeof method !== 'string' || !method || typeof handler !== 'function') {
          const error = new TypeError('backend.handle requires a method name and a function.');
          error.code = 'E_INVALID_PARAMS';
          throw error;
        }
        return current().handle(method, handler);
      },
    },
    commands: {
      register: (id, handler) => {
        const validId = commandId(id);
        if (typeof handler !== 'function') {
          throw Object.assign(new TypeError('commands.register requires a handler function.'), { code: 'E_INVALID_PARAMS' });
        }
        return current().handle(`command.${validId}`, handler);
      },
    },
    search: {
      registerProvider: (id, provider) => {
        const validId = commandId(id);
        if (!provider || typeof provider.search !== 'function' || typeof provider.execute !== 'function') {
          throw Object.assign(new TypeError('search.registerProvider requires search and execute functions.'), { code: 'E_INVALID_PARAMS' });
        }
        if (searchProviders.has(validId)) {
          throw Object.assign(new Error(`Search provider already registered: ${validId}`), { code: 'E_CONFLICT' });
        }
        const backend = current();
        const removeSearch = backend.handle(`search.query.${validId}`, ({ query }, call) => provider.search(query, call));
        let removeExecute;
        try {
          removeExecute = backend.handle(`search.execute.${validId}`, (result, call) => provider.execute(result, call));
        } catch (error) {
          removeSearch();
          throw error;
        }
        searchProviders.add(validId);
        let registered = true;
        return () => {
          if (!registered) return;
          registered = false;
          removeSearch();
          removeExecute();
          searchProviders.delete(validId);
        };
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
      keys: (params = {}, options) => request('storage.keys', params, options),
      has: (key, options) => request('storage.has', { key }, options),
      getMany: (keys, options) => request('storage.getMany', { keys }, options),
      getUsage: options => request('storage.getUsage', {}, options),
    },
    system: {
      getTheme: options => request('system.getTheme', {}, options),
      getPaths: options => request('system.getPaths', {}, options),
      getInstalledApps: (params = {}, options) => request('system.getInstalledApps', params, options),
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
module.exports = { qtools, createNodeClient, SDK_VERSION: '0.10.0' };
