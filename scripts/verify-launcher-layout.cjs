// Called with the isolated native WebView used by verify-plugin-desktop.cjs.
// Width cases resize the launcher surface inside that WebView, not its native window.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { observeLauncherSearch, searchLauncher } = require('./desktop-search.cjs');

const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
async function waitFor(check, message, diagnose, timeout = 20000) {
  const started = Date.now();
  let lastError;
  while (Date.now() - started < timeout) {
    try { const result = await check(); if (result) return result; } catch (error) { lastError = error; }
    await delay(80);
  }
  const details = diagnose ? await diagnose().catch(error => ({ diagnosticError: error.message })) : null;
  throw new Error(message + (lastError ? ': ' + lastError.message : '') + (details ? ': ' + JSON.stringify(details) : ''));
}

function transaction(database, change) {
  database.exec('BEGIN IMMEDIATE');
  try { change(); database.exec('COMMIT'); }
  catch (error) { database.exec('ROLLBACK'); throw error; }
}

async function key(page, key, code, windowsVirtualKeyCode, modifiers = 0, text) {
  for (const type of ['keyDown', 'keyUp']) {
    await page.call('Input.dispatchKeyEvent', {
      type, key, code, windowsVirtualKeyCode, modifiers,
      ...(type === 'keyDown' && text !== undefined ? { text, unmodifiedText: text } : {}),
    });
  }
}

async function replaceQuery(page, value) {
  const point = await page.evaluate(`(() => {
    const input = document.querySelector('.search-input');
    if (!input) throw new Error('Launcher search input missing');
    const rect = input.getBoundingClientRect();
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  })()`);
  await page.call('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
  await page.call('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
  await key(page, 'a', 'KeyA', 65, 2);
  if (value) await page.call('Input.insertText', { text: value });
  else await key(page, 'Backspace', 'Backspace', 8);
  assert.equal(await page.evaluate('document.querySelector(".search-input").value'), value, 'Physical launcher text entry missed');
}

async function verifyLauncherInteractions(page, { pass, waitForUi, readState }) {
  const fixtureKey = '__qtoolsLauncherInteractionFixture';
  const probeId = 'qtools-verification-nonexistent-execution-guard-probe';
  const preferences = (await page.invoke('bootstrap')).preferences;
  // Keep this observer below the narrowly scoped response fixture so it sees
  // the real native searches while that fixture can still synthesize a row.
  await observeLauncherSearch(page);
  let fixtureInstalled = false;
  let restorePreferences = false;
  let failure;
  const selectedIndex = () => page.evaluate('Number(document.querySelector("#search-results [aria-current=true]")?.dataset.index ?? -1)');
  const calls = () => page.evaluate(`window.${fixtureKey}.calls`);
  const clearCalls = () => page.evaluate(`window.${fixtureKey}.calls.length = 0`);
  const waitForResults = query => waitForUi(async () => {
    const state = await readState();
    return state.query === query && state.busy === 'false';
  }, 'Launcher interaction search did not settle for ' + JSON.stringify(query));
  const pointFor = selector => page.evaluate(`(() => {
    const button = document.querySelector(${JSON.stringify(selector)});
    if (!button || button.disabled) throw new Error('Enabled interaction target missing');
    button.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    const rect = button.getBoundingClientRect();
    const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
    if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight
      || document.elementFromPoint(x, y)?.closest('button') !== button) throw new Error('Interaction target is outside the visible native WebView');
    return { x, y };
  })()`);
  const click = async selector => {
    const point = await pointFor(selector);
    for (const type of ['mousePressed', 'mouseReleased']) {
      await page.call('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...point });
    }
  };
  const hover = async (selector, name) => {
    const before = await selectedIndex();
    const selectedSelector = selector + '.selected';
    const hoveredSelector = selector + ':not(.selected)';
    const point = await pointFor(hoveredSelector);
    await page.call('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
    // Let the real CSS background transition finish before comparing colors.
    await delay(180);
    const state = await page.evaluate(`(() => {
      const selected = document.querySelector(${JSON.stringify(selectedSelector)});
      const hovered = document.querySelector(${JSON.stringify(hoveredSelector)});
      if (!selected || !hovered) throw new Error('Need distinct selected and hovered results');
      const canvas = document.createElement('canvas'); canvas.width = canvas.height = 1;
      const context = canvas.getContext('2d', { willReadFrequently: true });
      const pixels = color => {
        context.clearRect(0, 0, 1, 1); context.fillStyle = color; context.fillRect(0, 0, 1, 1);
        return [...context.getImageData(0, 0, 1, 1).data];
      };
      const background = pixels(getComputedStyle(document.querySelector('.launcher')).backgroundColor);
      const selectedColor = pixels(getComputedStyle(selected).backgroundColor);
      const hoverColor = pixels(getComputedStyle(hovered).backgroundColor);
      const distance = color => Math.hypot(...color.slice(0, 3).map((value, index) => value - background[index]));
      return {
        selectedIndex: Number(selected.closest('[data-index]').dataset.index),
        selectedCount: document.querySelectorAll('#search-results button.selected').length,
        hoveredIndex: Number(hovered.closest('[data-index]').dataset.index),
        physicallyHovered: hovered.matches(':hover') && document.elementFromPoint(${point.x}, ${point.y})?.closest('button') === hovered,
        opaque: [background, selectedColor, hoverColor].every(color => color[3] === 255),
        selectedDistance: distance(selectedColor), hoverDistance: distance(hoverColor),
        background, selectedColor, hoverColor,
      };
    })()`);
    assert.equal(state.physicallyHovered, true, name + ' did not receive the real pointer hover');
    assert.equal(await selectedIndex(), before, name + ' hover changed the keyboard-selected index');
    assert.equal(state.selectedIndex, before, name + ' hover moved the selected class');
    assert.equal(state.selectedCount, 1, name + ' hover must preserve exactly one selected result');
    assert.notEqual(state.hoveredIndex, before, name + ' hover target must differ from selection');
    assert.equal(state.opaque, true, 'Result color comparison requires opaque launcher and result backgrounds');
    assert.ok(state.hoverDistance > 0 && state.hoverDistance + 0.5 < state.selectedDistance,
      name + ' hover background must be lighter than the selected result relative to the launcher background: ' + JSON.stringify(state));
    await page.screenshot('launcher-' + name + '-hover-preserves-selection');
    return state;
  };
  try {
    // An execution regression must not launch real indexed applications/files.
    // Use the native IPC fetch transport and leave list_entries, preferences,
    // and ordinary search requests untouched. This check covers renderer
    // command dispatch while the native launching side effect stays blocked.
    await page.evaluate(`(() => {
      if (window.${fixtureKey}) throw new Error('Launcher interaction fixture already installed');
      const native = window.__TAURI_INTERNALS__, original = window.fetch;
      const ipc = window.chrome?.webview;
      const originalPostMessage = ipc?.postMessage;
      if (typeof native?.invoke !== 'function' || typeof native?.convertFileSrc !== 'function') throw new Error('Native Tauri IPC unavailable');
      if (typeof originalPostMessage !== 'function') throw new Error('Native WebView2 IPC unavailable');
      const executeUrl = native.convertFileSrc('execute_entry', 'ipc');
      const searchUrl = native.convertFileSrc('search', 'ipc');
      const state = { calls: [], errors: [], search: null, fixtureToken: null, restore: () => {
        if (window.fetch !== fixtureFetch || ipc.postMessage !== fixturePostMessage) throw new Error('Restore outer transport hooks before the launcher fixture');
        if (!Reflect.set(window, 'fetch', original) || window.fetch !== original) throw new Error('Could not restore launcher IPC fetch');
        if (!Reflect.set(ipc, 'postMessage', originalPostMessage) || ipc.postMessage !== originalPostMessage) throw new Error('Could not restore launcher IPC postMessage');
        delete window.${fixtureKey}; return window.fetch === original;
      } };
      const fixtureResponse = args => {
        state.fixtureToken = { searchSessionId: args.sessionId, searchRequestId: args.requestId };
        // This renderer-only fallback never transfers its Channel to Rust.
        // End that callback explicitly, just as dropping a native Channel does.
        if (!/^__CHANNEL__:\\d+$/.test(args.onFiles)) throw new Error('Fixture search is missing its native Channel');
        const callback = Number(args.onFiles.slice('__CHANNEL__:'.length));
        queueMicrotask(() => native.runCallback(callback, { end: true, index: 0 }));
        return { ...state.search.response, requestId: args.requestId, filesPending: false };
      };
      const fixtureFetch = async function(input, options) {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url;
        if (url !== executeUrl && (url !== searchUrl || !state.search)) return original.apply(this, arguments);
        const reply = (value, ok = true) => new Response(JSON.stringify(value), {
          status: 200, headers: { 'Content-Type': 'application/json', 'Tauri-Response': ok ? 'ok' : 'error' },
        });
        try {
          const headers = new Headers(options?.headers);
          if (options?.method !== 'POST' || !headers.has('Tauri-Callback') || !headers.has('Tauri-Error')) throw new Error('Unsupported launcher IPC fetch shape');
          const args = JSON.parse(options.body);
          if (url === executeUrl) { state.calls.push({ command: 'execute_entry', ...args }); return reply(null); }
          if (args.query !== state.search.query) return original.apply(this, arguments);
          return reply(fixtureResponse(args));
        } catch (error) { state.errors.push(error.message); return reply(error.message, false); }
      };
      const fixturePostMessage = function(raw) {
        // An unrecognized fallback shape must never launch a native target.
        let message;
        try { message = JSON.parse(raw); }
        catch (error) { state.errors.push(error.message); throw error; }
        if (message.cmd !== 'execute_entry' && (message.cmd !== 'search' || !state.search || message.payload?.query !== state.search.query)) {
          return originalPostMessage.apply(this, arguments);
        }
        try {
          if (!Number.isSafeInteger(message.callback) || !Number.isSafeInteger(message.error)) throw new Error('Unsupported launcher IPC postMessage shape');
          const result = message.cmd === 'execute_entry'
            ? (state.calls.push({ command: 'execute_entry', ...message.payload }), null)
            : fixtureResponse(message.payload);
          queueMicrotask(() => native.runCallback(message.callback, result));
        } catch (error) {
          state.errors.push(error.message);
          if (Number.isSafeInteger(message.error)) queueMicrotask(() => native.runCallback(message.error, error.message));
          else throw error;
        }
      };
      if (!Reflect.set(window, 'fetch', fixtureFetch) || window.fetch !== fixtureFetch) throw new Error('Could not guard launcher execution IPC');
      if (!Reflect.set(ipc, 'postMessage', fixturePostMessage) || ipc.postMessage !== fixturePostMessage) {
        Reflect.set(window, 'fetch', original);
        throw new Error('Could not guard launcher fallback execution IPC');
      }
      window.${fixtureKey} = state;
    })()`);
    fixtureInstalled = true;
    // This ID cannot execute anything even if the transport hook is broken.
    assert.equal(await page.invoke('execute_entry', { id: probeId }), null, 'Execution guard probe must be intercepted');
    assert.deepEqual(await calls(), [{ command: 'execute_entry', id: probeId }], 'Execution guard did not observe native invoke transport');
    await clearCalls();

    const history = (await searchLauncher(page, '')).items.filter(entry => entry.source !== 'everything');
    assert.ok(history.length >= 3, 'Interaction verification requires three real history applications');
    assert.equal(await selectedIndex(), 0, 'History interaction verification must start at the first result');
    await key(page, 'ArrowRight', 'ArrowRight', 39);
    assert.equal(await selectedIndex(), 1, 'ArrowRight did not select the next history application');
    const appHover = await hover('.app-card', 'app');
    await key(page, 'ArrowRight', 'ArrowRight', 39);
    assert.equal(await selectedIndex(), 2, 'Pointer hover interfered with subsequent keyboard navigation');
    await key(page, 'ArrowLeft', 'ArrowLeft', 37);
    await key(page, 'Enter', 'Enter', 13);
    await waitForUi(async () => (await calls()).length === 1, 'Enter did not dispatch the selected application');
    assert.deepEqual(await calls(), [{ command: 'execute_entry', id: history[1].id }], 'Enter activated the hover result instead of keyboard selection');
    await waitForResults('');
    await waitForUi(() => page.evaluate('!!document.querySelector(".app-card:not(:disabled)")'), 'Guarded application activation did not finish');
    await clearCalls();
    await click('.app-card:not(.selected)');
    await waitForUi(async () => (await calls()).length === 1, 'Physical application click did not dispatch execution');
    assert.deepEqual(await calls(), [{ command: 'execute_entry', id: history[1].id }], 'Physical application click did not activate its own result');
    pass('Real application pointer hover keeps keyboard selection with a lighter background; arrows, Enter and physical click target the expected result (execution IPC safely guarded)');
    assert.equal(appHover.hoveredIndex, 0, 'Application hover fixture unexpectedly targeted a different card');

    for (const expectedIndex of [0, 1]) {
      await replaceQuery(page, '');
      await waitForResults('');
      await waitForUi(() => page.evaluate('!!document.querySelector(".app-card:not(:disabled)")'), 'Space verification requires an available application');
      assert.equal(await selectedIndex(), 0, 'Space verification must start with the default keyboard selection');
      if (expectedIndex === 1) await key(page, 'ArrowRight', 'ArrowRight', 39);
      assert.equal(await selectedIndex(), expectedIndex, 'Space verification did not reach the expected keyboard selection');
      await hover('.app-card', 'app-space-' + (expectedIndex ? 'arrow-selected' : 'default-selected'));
      await clearCalls();
      await key(page, ' ', 'Space', 32, 0, ' ');
      await waitForUi(async () => (await calls()).length === 1, 'Space did not dispatch the keyboard-selected application');
      assert.deepEqual(await calls(), [{ command: 'execute_entry', id: history[expectedIndex].id }],
        'Space activated the hovered application instead of the original keyboard selection');
      await waitForResults('');
      await waitForUi(() => page.evaluate('!!document.querySelector(".app-card:not(:disabled)")'), 'Guarded Space activation did not finish');
      assert.equal(await page.evaluate('document.activeElement === document.querySelector(".search-input") && !document.querySelector(".plugin-view")'), true,
        'Guarded Space application activation moved focus away from launcher search or opened a plugin');
      pass('A physical Space key activates the ' + (expectedIndex ? 'arrow-selected' : 'default-selected')
        + ' application while another application is hovered (execution IPC safely guarded)');
    }

    if (!preferences.fileSearchEnabled) {
      restorePreferences = true;
      await page.invoke('save_preferences', { preferences: { ...preferences, fileSearchEnabled: true } });
    }
    let nativeFiles = await searchLauncher(page, 'qtools');
    let fileQuery = 'qtools', fileResponse = nativeFiles;
    const realFiles = nativeFiles.files.filter(entry => entry.source === 'everything' && ['file', 'directory'].includes(entry.kind));
    const usesFileFixture = realFiles.length < 2;
    if (usesFileFixture) {
      fileQuery = 'qtools-hover-fixture';
      fileResponse = {
        ...nativeFiles, items: history.slice(0, 2),
        files: [0, 1].map(index => ({
          id: 'qtools-verification-hover-file-' + index, title: 'qtools-hover-' + index + '.txt',
          subtitle: 'Qtools isolated renderer verification', kind: 'file', source: 'everything',
          target: { type: 'shell', path: 'QTOOLS_VERIFICATION_NEVER_EXECUTE_' + index },
          icon: null, aliases: [], hidden: false,
        })), fileSearchStatus: { state: 'ready', message: null },
      };
      await page.evaluate(`window.${fixtureKey}.search = ${JSON.stringify({ query: fileQuery, response: fileResponse })}`);
    }
    if (usesFileFixture) {
      // The fixture wrapper intentionally answers search without reaching the
      // native observer. Drive the same real renderer path and wait for its
      // app response/UI state directly; fixtureToken captures the exact token
      // emitted by that request.
      await replaceQuery(page, fileQuery);
      await waitForResults(fileQuery);
    } else {
      nativeFiles = await searchLauncher(page, fileQuery);
      fileResponse = nativeFiles;
    }
    await waitForUi(() => page.evaluate('document.querySelectorAll(".file-result-row").length >= 2'), 'File hover verification needs two rendered file rows');
    const appCount = await page.evaluate('document.querySelectorAll(".app-card").length');
    for (let step = 0; step <= appCount + 1; step++) {
      if (await page.evaluate('!!document.querySelector(".file-result-row.selected")')) break;
      await key(page, 'ArrowDown', 'ArrowDown', 40);
    }
    assert.equal(await selectedIndex(), appCount, 'ArrowDown did not reach the first file result');
    await hover('.file-result-row', 'file');
    await key(page, 'ArrowDown', 'ArrowDown', 40);
    assert.equal(await selectedIndex(), appCount + 1, 'File hover interfered with subsequent ArrowDown navigation');
    await key(page, 'ArrowUp', 'ArrowUp', 38);
    await clearCalls();
    await key(page, 'Enter', 'Enter', 13);
    await waitForUi(async () => (await calls()).length === 1, 'Enter did not dispatch the selected file');
    const fileToken = usesFileFixture ? await page.evaluate(`window.${fixtureKey}.fixtureToken`)
      : { searchSessionId: nativeFiles.sessionId, searchRequestId: nativeFiles.requestId };
    assert.ok(Number.isSafeInteger(fileToken?.searchSessionId) && Number.isSafeInteger(fileToken?.searchRequestId),
      'File execution verification needs the current renderer session and request token');
    assert.deepEqual(await calls(), [{ command: 'execute_entry', id: fileResponse.files[0].id, ...fileToken }],
      'File Enter must dispatch the keyboard-selected file with its current search token');
    assert.deepEqual(await page.evaluate(`window.${fixtureKey}.errors`), [], 'Launcher IPC fixture reported errors');
    pass((usesFileFixture ? 'Deterministic search-response renderer fixture (Everything returned fewer than two files)' : 'Real Everything file results')
      + ': pointer hover preserves file keyboard selection with a lighter background; arrows and Enter target the selected file (execution IPC safely guarded)');
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    try {
      try {
        if (fixtureInstalled) assert.equal(await page.evaluate(`window.${fixtureKey}.restore()`), true, 'Launcher IPC fetch was not restored');
      } finally {
        if (restorePreferences) await page.invoke('save_preferences', { preferences });
      }
      await replaceQuery(page, '');
      await waitForResults('');
    } catch (error) {
      if (!failure) throw error;
      console.error('Launcher interaction cleanup failed: ' + error.message);
    }
  }
}

async function verifyLauncherLayout(page, { databasePath } = {}) {
  const checks = [];
  const pass = description => { checks.push(description); console.log('PASS: ' + description); };
  const readState = () => page.evaluate(`(() => {
    const list = document.querySelector('.app-grid.is-history');
    const style = list && getComputedStyle(list);
    const bounds = list?.getBoundingClientRect();
    const cards = list ? [...list.children].map(item => item.getBoundingClientRect()) : [];
    const rows = [...new Set(cards.map(rect => Math.round(rect.top)))];
    return {
      query: document.querySelector('.search-input')?.value,
      busy: document.querySelector('#search-results')?.getAttribute('aria-busy'),
      width: list?.clientWidth, count: cards.length,
      rowCounts: rows.map(top => cards.filter(rect => Math.round(rect.top) === top).length),
      noOverflow: !!list && list.scrollWidth <= list.clientWidth + 1 && cards.every(rect =>
        rect.left >= bounds.left + parseFloat(style.paddingLeft) - 1
        && rect.right <= bounds.right - parseFloat(style.paddingRight) + 1),
      titles: [...document.querySelectorAll('.app-name')].slice(0, 3).map(item => item.textContent),
    };
  })()`);
  const diagnose = async () => ({ ui: await readState(), status: (await page.invoke('bootstrap')).status });
  const waitForUi = (check, message) => waitFor(check, message, diagnose);
  await waitForUi(() => page.evaluate('!!document.querySelector(".search-input")'), 'Launcher did not mount');
  const initial = await page.evaluate(`(() => {
    const input = document.querySelector('.search-input');
    const root = document.querySelector('#root');
    const menu = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 });
    root.dispatchEvent(menu);
    return {
      width: window.innerWidth,
      placeholderWeight: getComputedStyle(input, '::placeholder').fontWeight,
      rootSelection: getComputedStyle(root).userSelect,
      inputSelection: getComputedStyle(input).userSelect,
      contextMenuPrevented: menu.defaultPrevented,
      query: input.value,
      styleWidth: document.querySelector('.launcher').style.getPropertyValue('width'),
      widthPriority: document.querySelector('.launcher').style.getPropertyPriority('width'),
    };
  })()`);
  assert.ok(Math.abs(initial.width - 800) <= 1, 'Default native launcher width should be 800px: ' + initial.width);
  assert.equal(initial.placeholderWeight, '400', 'Search placeholder should use normal font weight');
  assert.equal(initial.rootSelection, 'none', 'Launcher chrome text should not be selectable');
  assert.equal(initial.inputSelection, 'text', 'Search input text should remain selectable');
  assert.equal(initial.contextMenuPrevented, true, 'Launcher contextmenu event should suppress the default menu');
  pass('Native launcher defaults to 800px; placeholder, text selection and contextmenu styles are correct');

  assert.ok(typeof databasePath === 'string' && path.isAbsolute(databasePath), 'An absolute isolated databasePath is required');
  const isolatedRoot = fs.realpathSync(path.join(__dirname, '../.test-data'));
  const resolvedDatabase = fs.realpathSync(databasePath);
  const relativeDatabase = path.relative(isolatedRoot, resolvedDatabase);
  assert.ok(!path.isAbsolute(relativeDatabase) && !relativeDatabase.startsWith('..'), 'Refusing to write outside the isolated .test-data directory');
  assert.match(relativeDatabase, /^plugin-desktop-\d+[\\/]qtools\.db$/, 'Refusing to write outside an isolated plugin-desktop run');

  let database;
  let previousUsage;
  let seeded = false;
  let failure;
  try {
    const entries = await waitFor(async () => {
      const status = (await page.invoke('bootstrap')).status;
      const visible = (await page.invoke('list_entries')).filter(entry => !entry.hidden && entry.kind === 'app');
      return !status.scanning && visible.length >= 30 ? visible : false;
    }, 'Need at least 30 indexed visible native apps for history layout verification', async () => ({
      ...(await diagnose()), visibleApps: (await page.invoke('list_entries')).filter(entry => !entry.hidden && entry.kind === 'app').length,
    }));
    database = new DatabaseSync(resolvedDatabase);
    database.exec('PRAGMA busy_timeout = 5000');
    const selectUsage = database.prepare('SELECT id, last_used, count FROM usage WHERE id = ?');
    const saveUsage = database.prepare('INSERT OR REPLACE INTO usage (id, last_used, count) VALUES (?, ?, ?)');
    previousUsage = entries.slice(0, 30).map(entry => ({ id: entry.id, previous: selectUsage.get(entry.id) }));
    transaction(database, () => previousUsage.forEach((item, index) => saveUsage.run(item.id, Date.now() - index, 1)));
    seeded = true;
    await replaceQuery(page, 'qtools-layout-history-refresh');
    await waitForUi(async () => (await readState()).busy === 'false', 'Native search did not settle before refreshing seeded history');
    await replaceQuery(page, '');
    await waitForUi(async () => {
      const state = await readState();
      return state.query === '' && state.busy === 'false' && state.count >= 14;
    }, 'Real native history did not read the seeded isolated usage records');
    await verifyLauncherInteractions(page, { pass, waitForUi, readState });
    for (const [gridWidth, expectedCount] of [[782, 14], [342, 6], [974, 18]]) {
      await page.evaluate(`(() => {
        const launcher = document.querySelector('.launcher');
        const style = getComputedStyle(launcher);
        const borders = parseFloat(style.borderLeftWidth) + parseFloat(style.borderRightWidth);
        launcher.style.width = (${gridWidth} + borders) + 'px';
      })()`);
      await waitForUi(async () => {
        const layout = await readState();
        return layout?.width === gridWidth && layout.count === expectedCount;
      }, 'History capacity did not follow launcher surface width ' + gridWidth);
      const layout = await readState();
      assert.deepEqual(layout.rowCounts, [expectedCount / 2, expectedCount / 2], 'History must occupy exactly two rows: ' + JSON.stringify(layout));
      assert.equal(layout.noOverflow, true, 'History overflowed its available width: ' + JSON.stringify(layout));
      assert.ok(Math.abs(await page.evaluate('window.innerWidth') - 800) <= 1, 'Surface layout test unexpectedly resized the native window');
      if (gridWidth === 782) await page.screenshot('launcher-history-800-window');
      pass('Launcher surface grid ' + gridWidth + 'px shows ' + expectedCount + ' history apps in two rows without horizontal overflow');
    }
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    try {
      try {
        if (seeded) transaction(database, () => {
          const save = database.prepare('INSERT OR REPLACE INTO usage (id, last_used, count) VALUES (?, ?, ?)');
          const remove = database.prepare('DELETE FROM usage WHERE id = ?');
          for (const item of previousUsage) {
            if (item.previous) save.run(item.previous.id, item.previous.last_used, item.previous.count);
            else remove.run(item.id);
          }
        });
      } finally {
        database?.close();
        await page.evaluate(`(() => {
          const launcher = document.querySelector('.launcher');
          if (${JSON.stringify(initial.styleWidth)}) launcher?.style.setProperty('width', ${JSON.stringify(initial.styleWidth)}, ${JSON.stringify(initial.widthPriority)});
          else launcher?.style.removeProperty('width');
        })()`);
      }
      if (seeded) {
        await replaceQuery(page, 'qtools-layout-native-refresh');
        await waitForUi(async () => (await readState()).busy === 'false', 'Native search did not recover after restoring usage');
        await replaceQuery(page, initial.query);
        await waitForUi(async () => {
          const state = await readState();
          return state.query === initial.query && state.busy === 'false';
        }, 'Native launcher did not refresh after restoring usage');
      }
    } catch (error) {
      if (!failure) throw error;
      console.error('Launcher layout cleanup failed: ' + error.message);
    }
  }
  return checks;
}

module.exports = { verifyLauncherLayout };
