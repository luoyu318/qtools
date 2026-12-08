// Exercise history updates in the shipped renderer with an isolated database.
// Only a hidden, locally generated shortcut and a no-permission fixture plugin
// are opened; no indexed personal application or normal user profile is used.
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { spawn, execFileSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

const workspace = path.resolve(__dirname, '..');
const executable = path.resolve(process.argv[2] || process.env.QTOOLS_TEST_EXE || path.join(workspace, 'src-tauri/target/release/qtools.exe'));
const evidence = path.resolve(process.argv[3] || path.join(workspace, 'test-artifacts', 'history-refresh-' + Date.now()));
const port = Number(process.argv[4] || process.env.QTOOLS_DEBUG_PORT || 9363);
const roaming = path.join(evidence, 'roaming');
const databasePath = path.join(roaming, 'qtools.db');
const quote = JSON.stringify;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitFor(check, description, timeout = 20000) {
  const started = Date.now(); let lastError;
  while (Date.now() - started < timeout) {
    try { const value = await check(); if (value) return value; } catch (error) { lastError = error; }
    await delay(80);
  }
  throw new Error(description + (lastError ? ': ' + lastError.message : ''));
}

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  await new Promise(resolve => server.close(resolve));
}

async function connect(target) {
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.addEventListener('open', resolve, { once: true }); socket.addEventListener('error', reject, { once: true }); });
  let sequence = 0; const pending = new Map();
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(String(data)); const item = pending.get(message.id);
    if (!item) return;
    pending.delete(message.id); clearTimeout(item.timer);
    if (message.error) item.reject(new Error(message.error.message)); else item.resolve(message.result);
  });
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('CDP timeout: ' + method)); }, 12000);
    pending.set(id, { resolve, reject, timer }); socket.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async expression => {
    const result = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
    if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
    return result.result.value;
  };
  return { call, evaluate, invoke: (command, args = {}) => evaluate(`window.__TAURI_INTERNALS__.invoke(${quote(command)},${quote(args)})`),
    close: () => { for (const item of pending.values()) { clearTimeout(item.timer); item.reject(new Error('Session closed')); } pending.clear(); socket.close(); } };
}

async function click(page, selector) {
  const point = await page.evaluate(`(() => { const button=document.querySelector(${quote(selector)}); if(!button || button.disabled) throw new Error('Enabled target missing'); const r=button.getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2}; })()`);
  for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
    await page.call('Input.dispatchMouseEvent', { type, ...point, ...(type === 'mouseMoved' ? {} : { button: 'left', clickCount: 1 }) });
  }
}

async function query(page, text) {
  await click(page, '.search-input');
  for (const type of ['keyDown', 'keyUp']) await page.call('Input.dispatchKeyEvent', { type, key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 });
  if (text) await page.call('Input.insertText', { text });
  else for (const type of ['keyDown', 'keyUp']) await page.call('Input.dispatchKeyEvent', { type, key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
  await waitFor(() => page.evaluate(`document.querySelector('.search-input')?.value===${quote(text)} && document.querySelector('#search-results')?.getAttribute('aria-busy')==='false'`), 'Query did not settle');
}

async function fixturePlugin() {
  const { createZip } = await import(pathToFileURL(path.join(workspace, 'tools/qtools-plugin/lib.mjs')).href);
  const manifest = {
    manifestVersion: 2, id: 'dev.qtools.history-refresh', version: '1.0.0', name: 'History refresh fixture',
    engines: { qtools: '>=0.2.0, <1.0.0' }, entry: 'dist/index.html',
    contributes: { commands: [{ id: 'main', title: 'History plugin fixture', keywords: ['qtools-history-fixture'] }] }, permissions: [],
  };
  return createZip([
    { path: 'manifest.json', data: Buffer.from(JSON.stringify(manifest)) },
    { path: 'dist/index.html', data: Buffer.from('<!doctype html><html><head><meta charset="utf-8"></head><body>History fixture<script src="sdk.js"></script><script src="main.js"></script></body></html>') },
    { path: 'dist/main.js', data: Buffer.from("QtoolsPlugin.createQtools({protocol:'qtools.plugin/2'}).ready();") },
    { path: 'dist/sdk.js', data: fs.readFileSync(path.join(workspace, 'packages/plugin-sdk/runtime.js')) },
  ]);
}

function shortcutFixtures() {
  const directory = path.join(evidence, 'fixtures'); fs.mkdirSync(directory, { recursive: true });
  const ps = text => "'" + text.replaceAll("'", "''") + "'";
  const shortcuts = ['A', 'B'].map(label => {
    const marker = path.join(directory, label + '.txt');
    const script = path.join(directory, label + '.ps1');
    fs.writeFileSync(script, '\uFEFF[IO.File]::WriteAllText(' + ps(marker) + ", 'launched')", 'utf8');
    return { label, marker, script, shortcut: path.join(directory, label + '.lnk') };
  });
  const source = shortcuts.map(item => `$s=(New-Object -ComObject WScript.Shell).CreateShortcut(${ps(item.shortcut)});$s.TargetPath=Join-Path $PSHOME 'powershell.exe';$s.Arguments='-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "${item.script.replaceAll("'", "''")}"';$s.WorkingDirectory=${ps(directory)};$s.WindowStyle=7;$s.Save()`).join('\n');
  execFileSync('powershell.exe', ['-NoProfile', '-EncodedCommand', Buffer.from(source, 'utf16le').toString('base64')], { windowsHide: true, stdio: 'pipe', timeout: 15000 });
  return shortcuts;
}

async function main() {
  assert.ok(fs.existsSync(executable), 'Executable missing: ' + executable);
  assert.ok(!fs.existsSync(databasePath), 'Refusing to reuse an existing data profile');
  await freePort();
  fs.mkdirSync(roaming, { recursive: true });
  const fixtures = shortcutFixtures();
  const child = spawn(executable, [], { cwd: path.dirname(executable), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: {
    ...process.env, QTOOLS_DATA_DIR: roaming, QTOOLS_CACHE_DIR: path.join(evidence, 'cache'), WEBVIEW2_USER_DATA_FOLDER: path.join(evidence, 'webview-profile'),
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port} --remote-debugging-address=127.0.0.1`,
  } });
  const log = fs.createWriteStream(path.join(evidence, 'app.log')); child.stdout.pipe(log); child.stderr.pipe(log);
  let page; let database; const checks = [];
  const result = { executable, sha256: crypto.createHash('sha256').update(fs.readFileSync(executable)).digest('hex'), testedAt: new Date().toISOString(), checks };
  try {
    const target = await waitFor(async () => {
      if (child.exitCode !== null) throw new Error('App exited: ' + child.exitCode);
      return (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(item => item.type === 'page' && /^(https?|tauri):\/\//.test(item.url) && !item.url.includes('?'));
    }, 'Isolated native WebView did not appear');
    page = await connect(target);
    await waitFor(() => page.evaluate('!!document.querySelector(".search-input")'), 'Launcher missing');
    const bootstrap = await page.invoke('bootstrap'); result.version = bootstrap.version;
    await page.invoke('save_preferences', { preferences: { ...bootstrap.preferences, hideOnBlur: false, fileSearchEnabled: false } });
    await waitFor(async () => !(await page.invoke('bootstrap')).status.scanning, 'Indexing did not finish', 60000);
    for (const fixture of fixtures) await page.invoke('save_shortcut', { input: { title: 'History fixture ' + fixture.label, kind: 'file', target: fixture.shortcut, aliases: [] } });
    const archive = await fixturePlugin(); const packageBase64 = archive.toString('base64');
    fs.writeFileSync(path.join(evidence, 'history-fixture.qplugin'), archive);
    const inspected = await page.invoke('inspect_plugin', { packageBase64 });
    await page.invoke('install_plugin', { packageBase64, expectedHash: inspected.packageHash, grantedPermissions: [] });
    const entries = await page.invoke('list_entries');
    const appA = entries.find(item => item.title === 'History fixture A');
    const appB = entries.find(item => item.title === 'History fixture B');
    const plugin = entries.find(item => item.id === 'plugin:dev.qtools.history-refresh/main');
    assert.ok(appA && appB && plugin, 'Test fixture entries missing');
    assert.equal(fs.realpathSync(databasePath), path.join(fs.realpathSync(roaming), 'qtools.db'), 'Isolation root mismatch');
    database = new DatabaseSync(databasePath); database.exec('PRAGMA busy_timeout=5000');
    const seed = rows => {
      database.exec('BEGIN IMMEDIATE');
      try {
        database.exec('DELETE FROM usage');
        const insert = database.prepare('INSERT INTO usage (id,last_used,count) VALUES (?,?,?)');
        for (const [entry, time, count = 1] of rows) insert.run(entry.id, time, count);
        database.exec('COMMIT');
      } catch (error) { database.exec('ROLLBACK'); throw error; }
    };
    const names = () => page.evaluate('[...document.querySelectorAll(".app-name")].map(item=>item.textContent)');
    const titlesById = new Map(entries.map(entry => [entry.id, entry.title]));
    // Read this already isolated database while a plugin or hidden launcher is
    // active. Starting a probe search would invalidate the real UI's session.
    const usage = () => database.prepare('SELECT id,last_used,count FROM usage ORDER BY last_used DESC').all();
    const persistedHistory = () => usage().filter(item => titlesById.has(item.id)).map(item => titlesById.get(item.id));
    const refreshSeededHistory = async expected => {
      await page.invoke('show_main');
      await query(page, 'qtools-history-seed-refresh'); await query(page, '');
      await waitFor(async () => JSON.stringify(await names()) === JSON.stringify(expected), 'Seeded history was not displayed');
    };
    const check = async (name, run) => {
      try { await run(); checks.push({ name, passed: true, ui: await names(), persistedUsage: usage() }); console.log('PASS: ' + name); }
      catch (error) {
        const failure = { name, passed: false, error: error.message, ui: await names(), persistedUsage: usage() }; checks.push(failure);
        console.error('FAIL: ' + JSON.stringify(failure));
      }
    };
    const time = Date.now() - 10000;
    await check('Real shortcut launch refreshes history on next show', async () => {
      seed([[appA, time + 2], [appB, time + 1]]);
      await refreshSeededHistory([appA.title, appB.title]);
      await click(page, '.app-card[aria-label^=' + quote(appB.title + '，') + ']');
      await waitFor(() => fs.existsSync(fixtures[1].marker), 'Controlled Windows shortcut did not execute');
      await waitFor(() => persistedHistory()[0] === appB.title, 'Successful launch did not update usage');
      await page.invoke('show_main');
      await waitFor(async () => (await names())[0] === appB.title, 'Launched app did not move to the front', 3500);
    });
    await check('Empty-query plugin activation refreshes history when returning', async () => {
      seed([[appA, time + 2], [plugin, time + 1]]);
      await refreshSeededHistory([appA.title, plugin.title]);
      await click(page, '.app-card[aria-label^=' + quote(plugin.title + '，') + ']');
      await waitFor(() => page.evaluate('!!document.querySelector(".plugin-view")'), 'Fixture plugin did not open');
      await waitFor(() => persistedHistory()[0] === plugin.title, 'Plugin activation did not update usage');
      await click(page, '[aria-label="返回搜索"]');
      await waitFor(() => page.evaluate('!!document.querySelector(".search-input")'), 'Plugin did not return to search');
      assert.equal(await page.evaluate('document.querySelector(".search-input").value'), '');
      await waitFor(async () => (await names())[0] === plugin.title, 'Plugin history remains stale after returning', 3500);
    });
    await check('Showing launcher catches up if a hidden usage notification is absent', async () => {
      seed([[appA, time + 2], [appB, time + 1]]);
      await refreshSeededHistory([appA.title, appB.title]);
      await page.invoke('hide_main');
      // Mutate only this isolated database, deliberately without an event, to
      // verify the launcher-shown contract independently of event delivery.
      seed([[appB, Date.now()], [appA, time + 2]]);
      assert.equal(persistedHistory()[0], appB.title);
      await page.invoke('show_main');
      await waitFor(async () => (await names())[0] === appB.title, 'Showing launcher retained cached history', 3500);
    });
    result.passed = checks.every(item => item.passed);
  } catch (error) { result.passed = false; result.error = error.stack; throw error; }
  finally {
    database?.close();
    if (page && child.exitCode === null) {
      await page.invoke('quit').catch(() => {});
      try { await waitFor(() => child.exitCode !== null, 'Application did not exit', 5000); } catch {}
    }
    result.exitCode = child.exitCode;
    fs.writeFileSync(path.join(evidence, 'result.json'), JSON.stringify(result, null, 2));
    page?.close();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    log.end();
  }
  console.log(JSON.stringify(result, null, 2));
  if (!result.passed) process.exitCode = 1;
}

main().catch(error => { console.error(error.stack); process.exitCode = 1; });
