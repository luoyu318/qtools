/* Qtools SDK. Plain script build is intentional: sandboxed opaque-origin frames
 * can load scripts without requiring module CORS or allowing same-origin access. */
(function installQtoolsSdk(root) {
  'use strict';
  const SDK_VERSION = '0.2.0';
  const LIMIT = 256 * 1024;
  const CHUNK = 64 * 1024;
  class QtoolsError extends Error {
    constructor(code, message) { super(message); this.name = 'QtoolsError'; this.code = code; }
  }
  const error = (code, message) => new QtoolsError(code, message);
  const jsonSize = value => new TextEncoder().encode(JSON.stringify(value)).length;
  const bytesToBase64 = bytes => {
    const parts = [];
    for (let offset = 0; offset < bytes.length; offset += 0x8000) parts.push(String.fromCharCode(...bytes.subarray(offset, offset + 0x8000)));
    return btoa(parts.join(''));
  };
  const base64ToBytes = data => Uint8Array.from(atob(data), character => character.charCodeAt(0));

  function createQtools(options = {}) {
    const environment = options.window || root.window || root;
    const configuredProtocol = options.protocol;
    if (configuredProtocol !== undefined && !['qtools.plugin/1', 'qtools.plugin/2'].includes(configuredProtocol)) throw error('E_UNSUPPORTED', 'Unsupported Qtools protocol.');
    let protocol = configuredProtocol || 'qtools.plugin/2';
    let port;
    let activation;
    let sequence = 0;
    let disposed = false;
    const pending = new Map();
    const listeners = new Map();
    const waiters = new Set();
    const operationCancels = new Set();
    const timeoutMs = options.timeoutMs ?? 15_000;
    if (!Number.isFinite(timeoutMs) || timeoutMs < 1 || timeoutMs > 300_000) throw error('E_INVALID_PARAMS', 'Invalid SDK timeout.');

    function emit(name, payload) {
      for (const listener of [...(listeners.get(name) || [])]) {
        try { listener(payload); }
        catch (failure) { setTimeout(() => { throw failure; }, 0); }
      }
    }
    function release(method, params) {
      // Cleanup must be sent synchronously while the port is still open.
      // An async request() would resume after dispose() closed the channel.
      if (!port || !activation || sequence >= Number.MAX_SAFE_INTEGER) return;
      try { port.postMessage({ protocol, id: String(++sequence), method, params }); }
      catch { /* The host also releases resources when the session ends. */ }
    }
    function stop(reason = error('E_CONTEXT_EXPIRED', 'The plugin session has ended.')) {
      if (disposed) return;
      disposed = true;
      environment.removeEventListener('message', initialize);
      for (const item of pending.values()) item.reject(reason);
      pending.clear();
      for (const waiter of [...waiters]) waiter.reject(reason);
      waiters.clear();
      for (const cancel of operationCancels) cancel();
      operationCancels.clear();
      port?.close();
      port = undefined;
      listeners.clear();
    }
    function receive({ data }) {
      if (!data || data.protocol !== protocol || disposed) return;
      if (typeof data.event === 'string') {
        if (data.event === 'host.activate') {
          activation = data.payload;
          for (const waiter of [...waiters]) waiter.resolve(activation);
        }
        emit(data.event, data.payload);
        if (data.event === 'host.dispose') stop();
        return;
      }
      if (typeof data.id !== 'string') return;
      const item = pending.get(data.id);
      if (!item) return;
      if (data.ok === true) item.resolve(data.result);
      else if (data.ok === false) item.reject(error(typeof data.error?.code === 'string' ? data.error.code : 'E_INTERNAL', typeof data.error?.message === 'string' ? data.error.message : 'The host rejected this request.'));
    }
    function initialize(event) {
      if (disposed || port || event.source !== environment.parent || event.data?.type !== 'qtools:init' || event.ports?.length !== 1) return;
      const offered = event.data.protocol || configuredProtocol || 'qtools.plugin/1';
      if (!['qtools.plugin/1', 'qtools.plugin/2'].includes(offered) || configuredProtocol && offered !== configuredProtocol) {
        event.ports[0].close();
        stop(error('E_UNSUPPORTED', 'The host and plugin protocol versions differ.'));
        return;
      }
      protocol = offered;
      port = event.ports[0];
      port.onmessage = receive;
      port.onmessageerror = () => stop(error('E_INVALID_PARAMS', 'The host sent an unreadable message.'));
      port.start();
      port.postMessage({ protocol, id: 'ready', method: 'plugin.ready', params: {} });
    }
    environment.addEventListener('message', initialize);

    function ready(requestOptions = {}) {
      if (disposed) return Promise.reject(error('E_CONTEXT_EXPIRED', 'The plugin session has ended.'));
      if (activation) return Promise.resolve(activation);
      return new Promise((resolve, reject) => {
        const signal = requestOptions.signal;
        if (signal?.aborted) { reject(error('E_CANCELLED', 'Request cancelled.')); return; }
        let timer;
        const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); waiters.delete(waiter); };
        const waiter = { resolve: value => { cleanup(); resolve(value); }, reject: reason => { cleanup(); reject(reason); } };
        const abort = () => waiter.reject(error('E_CANCELLED', 'Request cancelled.'));
        waiters.add(waiter);
        signal?.addEventListener('abort', abort, { once: true });
        timer = setTimeout(() => waiter.reject(error('E_TIMEOUT', 'Qtools did not activate the plugin in time.')), requestOptions.timeoutMs ?? timeoutMs);
      });
    }
    async function request(method, params = {}, requestOptions = {}) {
      if (typeof method !== 'string' || !method || method.length > 80) throw error('E_INVALID_PARAMS', 'Invalid method.');
      if (params === null || typeof params !== 'object' || Array.isArray(params)) throw error('E_INVALID_PARAMS', 'Params must be an object.');
      const signal = requestOptions.signal;
      if (signal?.aborted) throw error('E_CANCELLED', 'Request cancelled.');
      await ready(requestOptions);
      if (signal?.aborted) throw error('E_CANCELLED', 'Request cancelled.');
      if (disposed || !port) throw error('E_CONTEXT_EXPIRED', 'The plugin session has ended.');
      let size;
      try { size = jsonSize(params); } catch { throw error('E_INVALID_PARAMS', 'Params must be JSON serializable.'); }
      if (size > LIMIT) throw error('E_TOO_LARGE', 'Request params exceed 256 KiB; use chunked transfers.');
      if (sequence >= Number.MAX_SAFE_INTEGER) throw error('E_TOO_LARGE', 'The session request sequence is exhausted.');
      const id = String(++sequence);
      return new Promise((resolve, reject) => {
        let timer;
        const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); pending.delete(id); };
        const item = { resolve: value => { cleanup(); resolve(value); }, reject: reason => { cleanup(); reject(reason); } };
        const abort = () => {
          // Disposal of a JS Promise cannot roll back a completed host operation.
          // Transfer wrappers below also send the concrete host abort method.
          item.reject(error('E_CANCELLED', 'Request cancelled.'));
          requestOptions.onCancel?.(id);
        };
        pending.set(id, item);
        signal?.addEventListener('abort', abort, { once: true });
        timer = setTimeout(() => {
          item.reject(error('E_TIMEOUT', 'The Qtools request timed out.'));
          requestOptions.onCancel?.(id);
        }, requestOptions.timeoutMs ?? timeoutMs);
        try { port.postMessage({ protocol, id, method, params }); }
        catch { item.reject(error('E_CONTEXT_EXPIRED', 'The Qtools channel is closed.')); }
      });
    }
    function on(name, listener) {
      if (typeof name !== 'string' || typeof listener !== 'function') throw error('E_INVALID_PARAMS', 'An event name and listener are required.');
      if (disposed) return () => {};
      const group = listeners.get(name) || new Set();
      group.add(listener); listeners.set(name, group);
      return () => { group.delete(listener); if (!group.size) listeners.delete(name); };
    }
    const call = method => (params = {}, opts) => request(method, params, opts);
    const taskCall = (method, abortMethod) => (params = {}, opts = {}) => {
      const taskId = params.taskId || root.crypto?.randomUUID?.() || `sdk-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const cancel = () => release(abortMethod, { taskId });
      const configured = { ...opts, timeoutMs: opts.timeoutMs ?? (params.timeoutMs ?? 30_000) + 1000, onCancel: id => { cancel(); opts.onCancel?.(id); } };
      operationCancels.add(cancel);
      return request(method, { ...params, taskId }, configured).finally(() => operationCancels.delete(cancel));
    };

    async function* readChunks(path, readOptions = {}) {
      const transfer = await request('fs.openRead', { path }, readOptions);
      let offset = 0;
      let closed = false;
      const cancel = () => { if (!closed) release('fs.close', { transferId: transfer.transferId }); };
      operationCancels.add(cancel);
      try {
        while (true) {
          if (readOptions.signal?.aborted) throw error('E_CANCELLED', 'File read cancelled.');
          const chunk = await request('fs.readChunk', { transferId: transfer.transferId, offset, length: CHUNK }, readOptions);
          const bytes = base64ToBytes(chunk.data);
          if (bytes.length > CHUNK || !bytes.length && !chunk.eof) throw error('E_INTERNAL', 'The host returned an invalid file chunk.');
          offset += bytes.length;
          if (bytes.length) yield bytes;
          if (chunk.eof) break;
        }
      } finally {
        operationCancels.delete(cancel);
        closed = true;
        await request('fs.close', { transferId: transfer.transferId }).catch(() => {});
      }
    }
    async function writeChunks(path, chunks, writeOptions = {}) {
      const { expectedVersion, createNew, signal, timeoutMs: writeTimeout } = writeOptions;
      const opts = { signal, timeoutMs: writeTimeout };
      const transfer = await request('fs.writeBegin', { path, ...(expectedVersion === undefined ? {} : { expectedVersion }), ...(createNew === undefined ? {} : { createNew }) }, opts);
      let completed = false;
      const cancel = () => { if (!completed) release('fs.writeAbort', { transferId: transfer.transferId }); };
      operationCancels.add(cancel);
      try {
        for await (const chunk of chunks) {
          const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
          for (let offset = 0; offset < bytes.length; offset += CHUNK) {
            if (signal?.aborted) throw error('E_CANCELLED', 'File write cancelled.');
            await request('fs.writeChunk', { transferId: transfer.transferId, data: bytesToBase64(bytes.subarray(offset, offset + CHUNK)) }, opts);
          }
        }
        const result = await request('fs.writeCommit', { transferId: transfer.transferId }, opts);
        completed = true;
        return result;
      } finally {
        operationCancels.delete(cancel);
        if (!completed) await request('fs.writeAbort', { transferId: transfer.transferId }).catch(() => {});
      }
    }
    async function* downloadChunks(params, readOptions = {}) {
      const transfer = await taskCall('network.download', 'network.abort')(params, readOptions);
      let closed = false;
      const cancel = () => { if (!closed) release('network.close', { transferId: transfer.transferId }); };
      operationCancels.add(cancel);
      try {
        let offset = 0;
        while (true) {
          if (readOptions.signal?.aborted) throw error('E_CANCELLED', 'Download cancelled.');
          const chunk = await request('network.readChunk', { transferId: transfer.transferId, offset, length: CHUNK }, readOptions);
          const bytes = base64ToBytes(chunk.data);
          if (bytes.length > CHUNK || !bytes.length && !chunk.eof) throw error('E_INTERNAL', 'The host returned an invalid download chunk.');
          offset += bytes.length;
          if (bytes.length) yield bytes;
          if (chunk.eof) break;
        }
      } finally {
        operationCancels.delete(cancel);
        closed = true;
        await request('network.close', { transferId: transfer.transferId }).catch(() => {});
      }
    }
    async function* readContextChunks(ref, readOptions = {}) {
      let closed = false;
      const cancel = () => { if (!closed) release('context.closeFile', { ref }); };
      operationCancels.add(cancel);
      try {
        let offset = 0;
        while (true) {
          const chunk = await request('context.readFile', { ref, offset, length: CHUNK }, readOptions);
          const bytes = base64ToBytes(chunk.dataBase64);
          if (bytes.length > CHUNK || !bytes.length && !chunk.eof || !Number.isSafeInteger(chunk.nextOffset) || chunk.nextOffset !== offset + bytes.length) throw error('E_INTERNAL', 'The host returned an invalid context chunk.');
          offset = chunk.nextOffset;
          if (bytes.length) yield bytes;
          if (chunk.eof) break;
        }
      } finally {
        operationCancels.delete(cancel);
        closed = true;
        await request('context.closeFile', { ref }).catch(() => {});
      }
    }
    const api = {
      ready, request, on, dispose: stop,
      get protocol() { return protocol; },
      get activation() { return activation; },
      capabilities: opts => request('plugin.capabilities', {}, opts),
      permissions: { query: opts => request('permissions.query', {}, opts), request: (spec, opts) => request('permissions.request', spec, { timeoutMs: 300_000, ...opts }) },
      context: { selectFiles: call('context.selectFiles'), selectImage: call('context.selectImage'), readFile: call('context.readFile'), closeFile: call('context.closeFile'), readChunks: readContextChunks },
      storage: { get: (key, opts) => request('storage.get', { key }, opts), set: (key, value, opts) => request('storage.set', { key, value }, opts), delete: (key, opts) => request('storage.delete', { key }, opts) },
      clipboard: { readText: opts => request('clipboard.readText', {}, opts), writeText: (text, opts) => request('clipboard.writeText', { text }, opts), readImage: opts => request('clipboard.readImage', {}, opts), writeImage: (image, opts) => request('clipboard.writeImage', image, opts) },
      ui: { notify: (message, title, opts) => request('ui.notify', { message, ...(title ? { title } : {}) }, opts), resize: call('ui.resize') },
      shell: { openUrl: (url, opts) => request('shell.openUrl', { url }, opts) },
      network: { request: taskCall('network.request', 'network.abort'), upload: taskCall('network.upload', 'network.abort'), download: taskCall('network.download', 'network.abort'), abort: call('network.abort'), readChunk: call('network.readChunk'), close: call('network.close'), downloadChunks },
      fs: {
        stat: call('fs.stat'), list: call('fs.list'), read: call('fs.read'), write: call('fs.write'), mkdir: call('fs.mkdir'), move: call('fs.move'), delete: call('fs.delete'),
        openRead: call('fs.openRead'), readChunk: call('fs.readChunk'), close: call('fs.close'), writeBegin: call('fs.writeBegin'), writeChunk: call('fs.writeChunk'), writeCommit: call('fs.writeCommit'), writeAbort: call('fs.writeAbort'),
        watch: call('fs.watch'), poll: call('fs.poll'), unwatch: call('fs.unwatch'), readChunks, writeChunks,
      },
      process: { execute: taskCall('process.execute', 'process.abort'), abort: call('process.abort') },
      tasks: { abort: call('tasks.abort') },
      diagnostics: { report: call('runtime.report') },
      state: { register: adapter => {
        const bridge = environment.__qtoolsState;
        if (!bridge || typeof bridge.register !== 'function') throw error('E_UNSUPPORTED', 'This host does not support custom plugin state.');
        return bridge.register(adapter);
      } },
    };
    for (const value of Object.values(api)) if (value && typeof value === 'object') Object.freeze(value);
    return Object.freeze(api);
  }
  root.QtoolsPlugin = Object.freeze({ createQtools, QtoolsError, SDK_VERSION });
})(globalThis);
