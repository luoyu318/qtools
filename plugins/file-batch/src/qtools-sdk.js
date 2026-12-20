/* Qtools SDK. Plain script build is intentional: sandboxed opaque-origin frames
 * can load scripts without requiring module CORS or allowing same-origin access. */
(function installQtoolsSdk(root) {
  'use strict';
  const SDK_VERSION = '0.10.0';
  const LIMIT = 256 * 1024;
  const CHUNK = 64 * 1024;
  const MAX_TRANSFER = 256 * 1024 * 1024;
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
    if (configuredProtocol !== undefined && !['qtools.plugin/1', 'qtools.plugin/2', 'qtools.plugin/3'].includes(configuredProtocol)) throw error('E_UNSUPPORTED', 'Unsupported Qtools protocol.');
    let protocol = configuredProtocol || 'qtools.plugin/2';
    let port;
    let activation;
    let sequence = 0;
    let disposed = false;
    const pending = new Map();
    const listeners = new Map();
    const waiters = new Set();
    const operationCancels = new Set();
    // Keep cancelled allocations until their host response arrives so a late
    // transfer ID can still be released. Bound them even if a host never replies.
    const saveBegins = new Set();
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
      if (!['qtools.plugin/1', 'qtools.plugin/2', 'qtools.plugin/3'].includes(offered) || configuredProtocol && offered !== configuredProtocol) {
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
    async function request(method, params = {}, requestOptions = {}, lifecycle = {}) {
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
        const cancel = reason => {
          // Disposal of a JS Promise cannot roll back a completed host operation.
          // Transfer wrappers below also send the concrete host abort method.
          if (lifecycle.onAbandonedResult) {
            cleanup();
            pending.set(id, {
              resolve: value => { pending.delete(id); lifecycle.onAbandonedResult(value); },
              reject: () => { pending.delete(id); lifecycle.onAbandonedResult(); },
            });
            reject(reason);
          } else item.reject(reason);
          requestOptions.onCancel?.(id);
        };
        const abort = () => cancel(error('E_CANCELLED', 'Request cancelled.'));
        pending.set(id, item);
        signal?.addEventListener('abort', abort, { once: true });
        timer = setTimeout(() => cancel(error('E_TIMEOUT', 'The Qtools request timed out.')), requestOptions.timeoutMs ?? timeoutMs);
        try { lifecycle.onSent?.(id); port.postMessage({ protocol, id, method, params }); }
        catch { item.reject(error('E_CONTEXT_EXPIRED', 'The Qtools channel is closed.')); }
      });
    }
    let closeSubscriber;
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
    const dialogCall = method => (params = {}, opts = {}) => {
      let requestId;
      let aborted = false;
      const cancel = () => {
        if (requestId && !aborted) { aborted = true; release('dialog.abort', { requestId }); }
      };
      operationCancels.add(cancel);
      return request(method, params, {
        ...opts,
        timeoutMs: opts.timeoutMs ?? 300_000,
        onCancel: id => { cancel(); opts.onCancel?.(id); },
      }, { onSent: id => { requestId = id; } }).finally(() => operationCancels.delete(cancel));
    };
    const saveFile = (params = {}, opts = {}) => taskCall('context.saveFile', 'tasks.abort')(params, {
      ...opts,
      timeoutMs: opts.timeoutMs ?? 300_000,
    });
    const selectPaths = (params = {}, opts = {}) => taskCall('context.selectPaths', 'tasks.abort')(params, {
      ...opts,
      timeoutMs: opts.timeoutMs ?? 300_000,
    });

    async function writeContextFile(ref, data, writeOptions = {}) {
      if (typeof ref !== 'string' || !ref) throw error('E_INVALID_PARAMS', 'A saved file reference is required.');
      const source = data instanceof Uint8Array || data instanceof ArrayBuffer ? [data] : data;
      if (!source || typeof source[Symbol.asyncIterator] !== 'function' && typeof source[Symbol.iterator] !== 'function') {
        throw error('E_INVALID_PARAMS', 'File data must be bytes or an iterable of byte chunks.');
      }
      const { signal, timeoutMs: writeTimeout } = writeOptions;
      const opts = { signal, timeoutMs: writeTimeout };
      if (saveBegins.size >= 16) throw error('E_RATE_LIMITED', 'Too many file writes are waiting for the host.');
      let transferId;
      let completed = false;
      let released = false;
      let cancellation;
      let rejectCancellation;
      let iterator;
      let sourceFinished = false;
      let total = 0;
      const cancelled = new Promise((_, reject) => { rejectCancellation = reject; });
      // An already-aborted signal or disposal may reject this before the first
      // producer read races it. A handler also prevents an unhandled rejection.
      cancelled.catch(() => {});
      const releaseTransfer = () => {
        if (transferId && !completed && !released) { released = true; release('context.writeAbort', { transferId }); }
      };
      const cancelWith = reason => {
        if (completed || cancellation) return;
        cancellation = reason;
        releaseTransfer();
        rejectCancellation(reason);
      };
      const cancel = () => cancelWith(error('E_CONTEXT_EXPIRED', 'The plugin session has ended.'));
      const abort = () => cancelWith(error('E_CANCELLED', 'File write cancelled.'));
      const checkCancelled = () => { if (cancellation) throw cancellation; };
      const waitSource = async producer => {
        let timer;
        try {
          return await Promise.race([producer, cancelled, new Promise((_, reject) => {
            timer = setTimeout(() => reject(error('E_TIMEOUT', 'The file data producer timed out.')), writeTimeout ?? timeoutMs);
          })]);
        } finally { clearTimeout(timer); }
      };
      const transferOptions = { ...opts, onCancel: id => { releaseTransfer(); writeOptions.onCancel?.(id); } };
      operationCancels.add(cancel);
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
      try {
        checkCancelled();
        const allocation = {};
        let abandoned = false;
        saveBegins.add(allocation);
        try {
          const transfer = await request('context.writeBegin', { ref }, {
            ...opts,
            onCancel: id => { abandoned = true; writeOptions.onCancel?.(id); },
          }, {
            onAbandonedResult: result => {
              saveBegins.delete(allocation);
              if (typeof result?.transferId === 'string' && result.transferId) release('context.writeAbort', { transferId: result.transferId });
            },
          });
          if (typeof transfer?.transferId !== 'string' || !transfer.transferId) throw error('E_INTERNAL', 'The host returned an invalid file transfer.');
          transferId = transfer.transferId;
        } finally {
          if (!abandoned) saveBegins.delete(allocation);
        }
        checkCancelled();
        const asynchronous = typeof source[Symbol.asyncIterator] === 'function';
        iterator = asynchronous ? source[Symbol.asyncIterator]() : source[Symbol.iterator]();
        if (!iterator || typeof iterator.next !== 'function') throw error('E_INVALID_PARAMS', 'File data must provide a valid byte iterator.');
        while (true) {
          checkCancelled();
          const next = await waitSource(Promise.resolve().then(() => iterator.next()));
          if (!next || typeof next !== 'object') throw error('E_INVALID_PARAMS', 'The byte iterator returned an invalid result.');
          if (next.done) { sourceFinished = true; break; }
          // Match for-await's promise unwrapping for synchronous iterables.
          const part = asynchronous ? next.value : await waitSource(Promise.resolve(next.value));
          const bytes = part instanceof Uint8Array ? part : part instanceof ArrayBuffer ? new Uint8Array(part) : null;
          if (!bytes) throw error('E_INVALID_PARAMS', 'Each file chunk must be a Uint8Array or ArrayBuffer.');
          total += bytes.byteLength;
          if (total > MAX_TRANSFER) throw error('E_TOO_LARGE', 'File output exceeds the 256 MiB transfer limit.');
          for (let offset = 0; offset < bytes.length; offset += CHUNK) {
            checkCancelled();
            await request('context.writeChunk', {
              transferId,
              data: bytesToBase64(bytes.subarray(offset, offset + CHUNK)),
            }, transferOptions);
          }
        }
        checkCancelled();
        const result = await request('context.writeCommit', { transferId }, transferOptions);
        completed = true;
        return result;
      } finally {
        signal?.removeEventListener('abort', abort);
        operationCancels.delete(cancel);
        releaseTransfer();
        if (iterator && !sourceFinished && typeof iterator.return === 'function') {
          // A producer may be stuck inside next(), so its return() must never
          // delay releasing the host transfer or settling the cancelled write.
          try { Promise.resolve(iterator.return()).catch(() => {}); } catch { /* Preserve the original failure. */ }
        }
      }
    }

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
      const transferOptions = { ...opts, onCancel: id => { cancel(); writeOptions.onCancel?.(id); } };
      operationCancels.add(cancel);
      try {
        for await (const chunk of chunks) {
          const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
          for (let offset = 0; offset < bytes.length; offset += CHUNK) {
            if (signal?.aborted) throw error('E_CANCELLED', 'File write cancelled.');
            await request('fs.writeChunk', { transferId: transfer.transferId, data: bytesToBase64(bytes.subarray(offset, offset + CHUNK)) }, transferOptions);
          }
        }
        const result = await request('fs.writeCommit', { transferId: transfer.transferId }, transferOptions);
        completed = true;
        return result;
      } finally {
        operationCancels.delete(cancel);
        if (!completed) await request('fs.writeAbort', { transferId: transfer.transferId }, { timeoutMs: writeTimeout }).catch(() => {});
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
    const backendTasks = new Set();
    function backendEvent(name) {
      if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9_.:-]{0,79}$/i.test(name) || /^(host|backend)\./.test(name)) {
        throw error('E_INVALID_PARAMS', 'Invalid or reserved backend event name.');
      }
      return name;
    }
    function backendTask(options) {
      const taskId = options.taskId ?? root.crypto?.randomUUID?.() ?? `sdk-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      if (typeof taskId !== 'string' || !/^[a-z0-9][a-z0-9_.:-]{0,79}$/i.test(taskId)) throw error('E_INVALID_PARAMS', 'Invalid backend task ID.');
      if (backendTasks.has(taskId)) throw error('E_CONFLICT', 'Backend task already exists.');
      backendTasks.add(taskId);
      let sent = false;
      let cancelled = false;
      const cancel = () => {
        if (sent && !cancelled) {
          cancelled = true;
          release('backend.cancel', { taskId });
        }
      };
      operationCancels.add(cancel);
      options.signal?.addEventListener('abort', cancel, { once: true });
      return {
        call: (method, params) => request(method, { ...params, taskId }, {
          ...options,
          onCancel: id => { cancel(); options.onCancel?.(id); },
        }, { onSent: () => { sent = true; } }),
        finish(abandon) {
          if (abandon) cancel();
          options.signal?.removeEventListener('abort', cancel);
          operationCancels.delete(cancel);
          backendTasks.delete(taskId);
        },
      };
    }
    async function invokeBackend(method, params = {}, options = {}) {
      const task = backendTask(options);
      try { return await task.call('backend.invoke', { method, params }); }
      finally { task.finish(false); }
    }
    async function* streamBackend(method, params = {}, options = {}) {
      const task = backendTask(options);
      let open = false;
      try {
        let item = await task.call('backend.stream', { method, params });
        while (true) {
          open = true;
          if (typeof item?.done !== 'boolean') throw error('E_INTERNAL', 'Invalid backend stream response.');
          if (item.done) { open = false; return; }
          yield item.value;
          item = await task.call('backend.next', {});
        }
      } finally { task.finish(open); }
    }
    const api = {
      ready, request, on, dispose: stop,
      get protocol() { return protocol; },
      get activation() { return activation; },
      capabilities: opts => request('plugin.capabilities', {}, opts),
      backend: {
        invoke: invokeBackend,
        stream: streamBackend,
        cancel: (taskId, options) => request('backend.cancel', { taskId }, options),
        getStatus: options => request('backend.getStatus', {}, options),
        emit: (name, data = null, options) => request('backend.emit', { name: backendEvent(name), data }, options),
        broadcast: (name, data = null, options) => request('backend.broadcast', { name: backendEvent(name), data }, options),
        on(name, listener) {
          backendEvent(name);
          if (typeof listener !== 'function') throw error('E_INVALID_PARAMS', 'Expected a backend event listener.');
          return on('backend.event', payload => { if (payload?.name === name) listener(payload.data); });
        },
      },
      permissions: { query: opts => request('permissions.query', {}, opts), request: (spec, opts) => request('permissions.request', spec, { timeoutMs: 300_000, ...opts }) },
      context: { selectPaths, selectFiles: call('context.selectFiles'), selectImage: call('context.selectImage'), readFile: call('context.readFile'), closeFile: call('context.closeFile'), readChunks: readContextChunks, saveFile, writeFile: writeContextFile },
      storage: {
        get: (key, opts) => request('storage.get', { key }, opts),
        set: (key, value, opts) => request('storage.set', { key, value }, opts),
        delete: (key, opts) => request('storage.delete', { key }, opts),
        keys: (params = {}, opts) => request('storage.keys', params, opts),
        has: (key, opts) => request('storage.has', { key }, opts),
        getMany: (keys, opts) => request('storage.getMany', { keys }, opts),
        getUsage: opts => request('storage.getUsage', {}, opts),
      },
      system: {
        getTheme: opts => request('system.getTheme', {}, opts),
        getPaths: opts => request('system.getPaths', {}, opts),
        getInstalledApps: (params = {}, opts) => request('system.getInstalledApps', params, opts),
      },
      clipboard: { readText: opts => request('clipboard.readText', {}, opts), writeText: (text, opts) => request('clipboard.writeText', { text }, opts), readImage: opts => request('clipboard.readImage', {}, opts), writeImage: (image, opts) => request('clipboard.writeImage', image, opts) },
      ui: { notify: (message, title, opts) => request('ui.notify', { message, ...(title ? { title } : {}) }, opts), resize: call('ui.resize'), onFileDragDrop: listener => on('host.fileDragDrop', listener) },
      tray: {
        create: call('tray.create'), update: call('tray.update'),
        remove: opts => request('tray.remove', {}, opts), getState: opts => request('tray.getState', {}, opts),
        onEvent: listener => on('tray.event', listener),
      },
      window: {
        detach: opts => request('window.detach', {}, opts),
        show: opts => request('window.show', {}, opts), hide: opts => request('window.hide', {}, opts),
        focus: opts => request('window.focus', {}, opts), setOpacity: call('window.setOpacity'),
        setShape: call('window.setShape'), setHitTest: call('window.setHitTest'), setBackdrop: call('window.setBackdrop'),
        onCloseRequested(handler) {
          if (typeof handler !== 'function' || closeSubscriber) throw new TypeError('Expected one close handler');
          closeSubscriber = handler;
          const off = on('host.closeRequested', async event => {
            let action;
            try { action = await handler(event) ?? 'default'; } catch { action = 'cancel'; }
            await request('window.resolveClose', { requestId: event.requestId, action }).catch(() => {});
          });
          void request('window.watchClose', { enabled: true }).catch(() => {});
          return () => {
            if (closeSubscriber !== handler) return;
            off(); closeSubscriber = undefined;
            void request('window.watchClose', { enabled: false }).catch(() => {});
          };
        },
        getState: opts => request('window.getState', {}, opts),
        startDragging: opts => request('window.startDragging', {}, opts), startResize: call('window.startResize'),
        minimize: opts => request('window.minimize', {}, opts), maximize: opts => request('window.maximize', {}, opts),
        restore: opts => request('window.restore', {}, opts), close: opts => request('window.close', {}, opts),
        setSize: call('window.setSize'), setPosition: call('window.setPosition'), setTitle: call('window.setTitle'), setAlwaysOnTop: call('window.setAlwaysOnTop'),
        onStateChanged: listener => on('host.windowStateChanged', listener),
      },
      notifications: { show: call('notifications.show') },
      dialog: { confirm: dialogCall('dialog.confirm'), select: dialogCall('dialog.select'), prompt: dialogCall('dialog.prompt') },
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
