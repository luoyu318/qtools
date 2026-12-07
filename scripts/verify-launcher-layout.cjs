// Called with the isolated native WebView used by verify-plugin-desktop.cjs.
// Width cases resize the launcher surface inside that WebView, not its native window.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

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

async function key(page, key, code, windowsVirtualKeyCode, modifiers = 0) {
  for (const type of ['keyDown', 'keyUp']) {
    await page.call('Input.dispatchKeyEvent', { type, key, code, windowsVirtualKeyCode, modifiers });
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
