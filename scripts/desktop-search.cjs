// Observe searches submitted by the real launcher. A separate native search
// session would invalidate that launcher's session, so verification must use
// its existing query, request IDs and Channels.
const assert = require('node:assert/strict');

const observerKey = '__qtoolsDesktopSearchObserver';
const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

function installObserver(key) {
  if (window[key]) return;
  const native = window.__TAURI_INTERNALS__;
  const ipc = window.chrome?.webview ?? window.ipc;
  if (typeof native?.transformCallback !== 'function' || typeof native?.runCallback !== 'function'
    || typeof native?.unregisterCallback !== 'function' || typeof ipc?.postMessage !== 'function') {
    throw new Error('Native Tauri callback and IPC transports are required');
  }
  const originalFetch = window.fetch;
  const originalPostMessage = ipc.postMessage;
  const searchUrl = native.convertFileSrc('search', 'ipc');
  const state = { sequence: 0, records: [], errors: [], unmatched: [] };
  const recordError = error => {
    state.errors.push(String(error?.message ?? error));
    if (state.errors.length > 16) state.errors.shift();
  };
  const begin = (args, transport) => {
    if (!Number.isSafeInteger(args.sessionId) || !Number.isSafeInteger(args.requestId)
      || typeof args.query !== 'string' || !/^__CHANNEL__:\d+$/.test(args.onFiles)) {
      // Other app/test commands may share the native `search` command name.
      // Only observe launcher requests that carry the current channel protocol;
      // if the requested UI query itself is malformed, searchLauncher will time
      // out waiting for its matching record and still fail the verification.
      state.unmatched.push({ transport, keys: Object.keys(args ?? {}), query: args?.query });
      if (state.unmatched.length > 16) state.unmatched.shift();
      return null;
    }
    const record = { sequence: ++state.sequence, query: args.query, sessionId: args.sessionId,
      requestId: args.requestId, response: null, batch: null, error: null, channelEnded: false };
    state.records.push(record);
    if (state.records.length > 32) state.records.shift();
    const callback = Number(args.onFiles.slice('__CHANNEL__:'.length));
    let nextIndex = 0;
    let endIndex;
    const arrived = new Set();
    const relay = native.transformCallback(raw => {
      try {
        if ('end' in raw) {
          endIndex = raw.index;
          record.channelEnded = true;
        } else {
          if (raw.message?.sessionId === record.sessionId && raw.message?.requestId === record.requestId) {
            record.batch = raw.message;
          } else recordError(new Error('File batch did not match its launcher search token'));
          arrived.add(raw.index);
          while (arrived.delete(nextIndex)) nextIndex++;
        }
        native.runCallback(callback, raw);
      } finally {
        if (nextIndex === endIndex) native.unregisterCallback(relay);
      }
    });
    return { record, args: { ...args, onFiles: '__CHANNEL__:' + relay },
      discard: () => native.unregisterCallback(relay) };
  };
  const observerFetch = async function(input, options) {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url;
    if (url !== searchUrl) return originalFetch.apply(this, arguments);
    let observed;
    try { observed = begin(JSON.parse(options.body), 'fetch'); }
    catch (error) { recordError(error); return originalFetch.apply(this, arguments); }
    if (!observed) return originalFetch.apply(this, arguments);
    try {
      const response = await originalFetch.call(this, input, { ...options, body: JSON.stringify(observed.args) });
      void response.clone().json().then(body => {
        if (response.headers.get('Tauri-Response') === 'ok') observed.record.response = body;
        else observed.record.error = String(body);
      }).catch(recordError);
      return response;
    } catch (error) {
      observed.record.error = String(error);
      observed.discard();
      throw error;
    }
  };
  const observerPostMessage = function(raw) {
    let message;
    try { message = JSON.parse(raw); } catch { return originalPostMessage.apply(this, arguments); }
    if (message.cmd !== 'search') return originalPostMessage.apply(this, arguments);
    let observed;
    try { observed = begin(message.payload, 'postMessage'); }
    catch (error) { recordError(error); return originalPostMessage.apply(this, arguments); }
    if (!observed) return originalPostMessage.apply(this, arguments);
    let successRelay;
    let errorRelay;
    const finish = () => {
      native.unregisterCallback(successRelay);
      native.unregisterCallback(errorRelay);
    };
    successRelay = native.transformCallback(body => {
      observed.record.response = body;
      try { native.runCallback(message.callback, body); } finally { finish(); }
    });
    errorRelay = native.transformCallback(body => {
      observed.record.error = String(body);
      try { native.runCallback(message.error, body); } finally { finish(); }
    });
    try {
      return originalPostMessage.call(this, JSON.stringify({ ...message, payload: observed.args,
        callback: successRelay, error: errorRelay }));
    } catch (error) {
      observed.discard(); finish(); throw error;
    }
  };
  if (!Reflect.set(window, 'fetch', observerFetch) || window.fetch !== observerFetch) {
    throw new Error('Could not observe native search fetch transport');
  }
  if (!Reflect.set(ipc, 'postMessage', observerPostMessage) || ipc.postMessage !== observerPostMessage) {
    Reflect.set(window, 'fetch', originalFetch);
    throw new Error('Could not observe native search postMessage transport');
  }
  state.restore = () => {
    if (window.fetch !== observerFetch || ipc.postMessage !== observerPostMessage) {
      throw new Error('Restore outer transport hooks before the search observer');
    }
    if (!Reflect.set(window, 'fetch', originalFetch) || !Reflect.set(ipc, 'postMessage', originalPostMessage)) {
      throw new Error('Could not restore native search transports');
    }
    delete window[key];
    return window.fetch === originalFetch && ipc.postMessage === originalPostMessage;
  };
  window[key] = state;
}

async function observeLauncherSearch(page) {
  await page.evaluate('(' + installObserver.toString() + ')(' + JSON.stringify(observerKey) + ')');
  return {
    read: () => page.evaluate(`(() => { const state = window.${observerKey};
      return { sequence: state.sequence, records: state.records, errors: state.errors, unmatched: state.unmatched }; })()`),
    restore: () => page.evaluate(`window.${observerKey}.restore()`),
  };
}

async function replaceLauncherQuery(page, value) {
  const point = await page.evaluate(`(() => {
    const input = document.querySelector('.search-input');
    if (!input || document.querySelector('.plugin-view')) throw new Error('Launcher search is not available');
    const rect = input.getBoundingClientRect();
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  })()`);
  for (const type of ['mousePressed', 'mouseReleased']) {
    await page.call('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...point });
  }
  for (const type of ['keyDown', 'keyUp']) {
    await page.call('Input.dispatchKeyEvent', { type, key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 });
  }
  if (value) await page.call('Input.insertText', { text: value });
  else for (const type of ['keyDown', 'keyUp']) {
    await page.call('Input.dispatchKeyEvent', { type, key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
  }
  assert.equal(await page.evaluate('document.querySelector(".search-input")?.value'), value, 'Physical launcher query entry missed');
}

async function searchLauncher(page, query, { waitForFiles = true, timeout = 20000 } = {}) {
  const observer = await observeLauncherSearch(page);
  const before = (await observer.read()).sequence;
  if (await page.evaluate('document.querySelector(".search-input")?.value') === query) {
    // React ignores an unchanged value. A real intermediate edit refreshes it
    // without inventing a request ID or replacing the launcher's session.
    await replaceLauncherQuery(page, 'qtools-verification-refresh-' + Date.now());
  }
  await replaceLauncherQuery(page, query);
  const started = Date.now();
  let snapshot;
  while (Date.now() - started < timeout) {
    snapshot = await observer.read();
    assert.deepEqual(snapshot.errors, [], 'Native search observation failed');
    const malformed = snapshot.unmatched.findLast(item => item.query === query);
    if (malformed) {
      throw new Error('Active launcher search did not carry its session token and file Channel: '
        + JSON.stringify({ transport: malformed.transport, keys: malformed.keys }));
    }
    const record = snapshot.records.findLast(item => item.sequence > before && item.query === query);
    if (record?.error) throw new Error('Native launcher search failed: ' + record.error);
    if (record?.response && (!waitForFiles || !record.response.filesPending || record.batch)) {
      const settled = await page.evaluate(`document.querySelector('.search-input')?.value === ${JSON.stringify(query)}
        && ${waitForFiles ? "document.querySelector('#search-results')?.getAttribute('aria-busy') === 'false'" : "!document.querySelector('.app-card:disabled')"}`);
      if (settled) return { ...record.response, sessionId: record.sessionId,
        files: record.batch?.files ?? record.response.files,
        filesPending: Boolean(record.response.filesPending && !record.batch),
        fileSearchStatus: record.batch?.fileSearchStatus ?? record.response.fileSearchStatus };
    }
    await delay(40);
  }
  throw new Error('Launcher search did not settle for ' + JSON.stringify(query) + ': ' + JSON.stringify(snapshot));
}

module.exports = { observeLauncherSearch, replaceLauncherQuery, searchLauncher };
