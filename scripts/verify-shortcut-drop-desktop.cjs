// Real Windows FileDrop/OLE regression. The drop goes through an external
// WinForms source, system mouse input, WebView2 and Tauri's native drag handler.
// No JavaScript drag event or private test-only application command is used.
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const { searchLauncher } = require('./desktop-search.cjs');

const workspace = path.resolve(__dirname, '..');
const executable = process.env.QTOOLS_TEST_EXE || path.join(workspace, 'src-tauri/target/debug/qtools.exe');
const runStamp = Date.now();
const runDirectory = path.join(workspace, '.test-data', 'shortcut-drop-' + runStamp);
const artifacts = path.join(workspace, 'test-artifacts', 'shortcut-drop-' + runStamp);
const port = Number(process.env.QTOOLS_DEBUG_PORT || 9345);
const quote = JSON.stringify;
const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

async function waitFor(check, message, timeout = 20000) {
  const start = Date.now(); let lastError;
  while (Date.now() - start < timeout) {
    try { const value = await check(); if (value) return value; } catch (error) { lastError = error; }
    await delay(100);
  }
  throw new Error(message + (lastError ? ': ' + lastError.message : ''));
}

async function requireFreePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  await new Promise(resolve => server.close(resolve));
}

async function targets() { return (await fetch(`http://127.0.0.1:${port}/json/list`)).json(); }
async function connect(target) {
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.addEventListener('open', resolve, { once: true }); socket.addEventListener('error', reject, { once: true }); });
  let sequence = 0; const pending = new Map();
  socket.addEventListener('message', event => {
    const data = JSON.parse(String(event.data)); if (!data.id || !pending.has(data.id)) return;
    const item = pending.get(data.id); pending.delete(data.id); clearTimeout(item.timer);
    if (data.error) item.reject(new Error(data.error.message)); else item.resolve(data.result);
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
  await call('Page.enable');
  return { call, evaluate, target, close: () => socket.close(),
    invoke: (command, args = {}) => evaluate(`window.__TAURI_INTERNALS__.invoke(${quote(command)},${quote(args)})`),
    screenshot: async name => {
      const value = await call('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(artifacts, name + '.png'), Buffer.from(value.data, 'base64'));
    },
  };
}
async function pageMatching(predicate) {
  const target = await waitFor(async () => (await targets()).find(item => item.type === 'page' && predicate(item)), 'Isolated WebView did not appear');
  return connect(target);
}
async function rect(page, selector) {
  return page.evaluate(`(()=>{const e=document.querySelector(${quote(selector)});if(!e)throw new Error('Element missing: '+${quote(selector)});const r=e.getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height,dpr:devicePixelRatio};})()`);
}
async function click(page, selector) {
  const r = await rect(page, selector); assert.ok(r.width > 0 && r.height > 0, 'Missing hit area: ' + selector);
  const point = { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  await page.call('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
  await page.call('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
  await page.call('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
  await delay(80);
}
async function clickText(page, text) {
  const selector = await page.evaluate(`(()=>{const buttons=[...document.querySelectorAll('button')];const b=buttons.find(e=>e.textContent.trim()===${quote(text)});if(!b)throw new Error('Button missing: '+${quote(text)});b.dataset.nativeTestButton='target';return '[data-native-test-button="target"]';})()`);
  await click(page, selector);
  await page.evaluate('document.querySelectorAll("[data-native-test-button]").forEach(e=>delete e.dataset.nativeTestButton)');
}
async function type(page, selector, text) {
  await click(page, selector);
  await page.call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 });
  await page.call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 });
  await page.call('Input.insertText', { text });
  assert.equal(await page.evaluate(`document.querySelector(${quote(selector)}).value`), text);
}
function powershell(source) {
  return execFileSync('powershell.exe', ['-NoProfile', '-STA', '-EncodedCommand', Buffer.from(source, 'utf16le').toString('base64')], { windowsHide: true, stdio: 'pipe', timeout: 25000 }).toString();
}

function makeFixtures() {
  fs.mkdirSync(runDirectory, { recursive: true }); fs.mkdirSync(artifacts, { recursive: true });
  const folder = path.join(runDirectory, '中文 文件夹'); fs.mkdirSync(folder);
  const text = path.join(runDirectory, '常用 文档.txt'); fs.writeFileSync(text, 'Qtools native drag verification');
  const exe = path.join(runDirectory, '便携 程序.exe'); fs.copyFileSync(path.join(process.env.SystemRoot, 'System32', 'where.exe'), exe);
  fs.copyFileSync(exe, path.join(folder, 'do-not-import-recursively.exe'));
  const link = path.join(runDirectory, '保留参数快捷方式.lnk');
  const launchScript = path.join(runDirectory, 'launch-target.ps1');
  const launchMarker = path.join(runDirectory, 'launch-result.json');
  // Windows PowerShell 5.1 requires a BOM to parse Chinese paths in script text.
  fs.writeFileSync(launchScript, `\uFEFF[IO.File]::WriteAllText(${ps(launchMarker)}, ([ordered]@{ argument=$args[0]; cwd=[Environment]::CurrentDirectory } | ConvertTo-Json -Compress))`, 'utf8');
  powershell(`$s=(New-Object -ComObject WScript.Shell).CreateShortcut(${ps(link)});$s.TargetPath=Join-Path $PSHOME 'powershell.exe';$s.Arguments='-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "${launchScript.replaceAll('"', '""')}" "with argument 中文"';$s.WorkingDirectory=${ps(folder)};$s.WindowStyle=7;$s.Save()`);
  const url = path.join(runDirectory, '项目文档.url'); fs.writeFileSync(url, '[InternetShortcut]\r\nURL=https://example.com/qtools?from=shortcut\r\n', 'utf8');
  const badUrl = path.join(runDirectory, '需要确认.url'); fs.writeFileSync(badUrl, '[InternetShortcut]\r\nURL=not-a-valid-url\r\n', 'utf8');
  const explorerFolder = path.join(runDirectory, 'Explorer source fixture'); fs.mkdirSync(explorerFolder);
  const explorerText = path.join(explorerFolder, 'Explorer 来源校验.txt'); fs.writeFileSync(explorerText, 'Real Explorer drag source');
  return { folder, text, exe, link, url, badUrl, launchMarker, explorerFolder, explorerText };
}
function ps(value) { return "'" + value.replaceAll("'", "''") + "'"; }

let dropSequence = 0;
async function nativeDrop(page, processId, paths, selector = '[data-testid="shortcut-drop-panel"]', fractionX = 0.5, fractionY = 0.5) {
  const r = await rect(page, selector);
  const requestFile = path.join(runDirectory, `native-drop-${++dropSequence}.json`);
  const resultPath = path.join(artifacts, `native-drop-${dropSequence}.json`);
  fs.writeFileSync(requestFile, JSON.stringify({ pid: processId, title: 'Qtools 设置', paths, x: Math.round((r.x + r.width * fractionX) * r.dpr), y: Math.round((r.y + r.height * fractionY) * r.dpr), resultPath }));
  execFileSync('powershell.exe', ['-NoProfile', '-STA', '-File', path.join(__dirname, 'shortcut-drop-native-fixture.ps1'), '-RequestFile', requestFile], { windowsHide: true, stdio: 'pipe', timeout: 25000 });
  const result = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
  assert.notEqual(result.effect, 'None', 'Windows rejected native FileDrop');
  await delay(250);
  return { ...result, dpr: r.dpr, paths };
}

async function explorerDrop(page, processId, fixture) {
  const r = await rect(page, '[data-testid="shortcut-drop-panel"]');
  const requestFile = path.join(runDirectory, `native-drop-${++dropSequence}.json`);
  const resultPath = path.join(artifacts, `native-drop-${dropSequence}.json`);
  fs.writeFileSync(requestFile, JSON.stringify({ mode: 'explorer', pid: processId, title: 'Qtools 设置', paths: [fixture.explorerText], explorerFolder: fixture.explorerFolder, x: Math.round((r.x + r.width * 0.6) * r.dpr), y: Math.round((r.y + r.height * 0.6) * r.dpr), resultPath }));
  execFileSync('powershell.exe', ['-NoProfile', '-STA', '-File', path.join(__dirname, 'shortcut-drop-native-fixture.ps1'), '-RequestFile', requestFile], { windowsHide: true, stdio: 'pipe', timeout: 30000 });
  return { ...JSON.parse(fs.readFileSync(resultPath, 'utf8')), dpr: r.dpr, paths: [fixture.explorerText] };
}

async function main() {
  assert.ok(fs.existsSync(executable), 'Build current debug desktop application first.');
  await requireFreePort();
  const fixture = makeFixtures();
  let processHandle;
  const connections = [];
  const spawnApplication = () => spawn(executable, [], { cwd: workspace, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: {
    ...process.env, QTOOLS_TEST_DATA_DIR: runDirectory, WEBVIEW2_USER_DATA_FOLDER: path.join(runDirectory, 'webview-profile'),
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port} --remote-debugging-address=127.0.0.1`,
  } });
  let mainPage; let settingsPage;
  let reviewMeasurements;
  const nativeDrops = [];
  const openSettings = async () => {
    mainPage = await pageMatching(target => !target.url.includes('?')); connections.push(mainPage);
    await waitFor(() => mainPage.evaluate('!!document.querySelector(".search-input")'), 'Launcher not ready');
    await mainPage.invoke('open_settings');
    settingsPage = await pageMatching(target => target.url.includes('?settings')); connections.push(settingsPage);
    await waitFor(() => settingsPage.evaluate('!!document.querySelector(".settings-sidebar")'), 'Settings not ready');
    await clickText(settingsPage, '快捷入口');
    await waitFor(() => settingsPage.evaluate('!!document.querySelector("[data-testid=shortcut-drop-panel]")'), 'Shortcut drop panel missing');
    await mainPage.invoke('hide_main');
  };
  const customEntries = async () => (await settingsPage.invoke('list_entries')).filter(entry => entry.source === 'custom');
  const log = fs.createWriteStream(path.join(artifacts, 'native.log'));
  try {
    processHandle = spawnApplication(); processHandle.stdout.pipe(log, { end: false }); processHandle.stderr.pipe(log, { end: false });
    await openSettings();
    assert.equal(processHandle.exitCode, null, 'Isolated app exited; refusing to operate an existing instance');
    assert.ok(fs.existsSync(path.join(runDirectory, 'qtools.db')), 'Isolated DB missing');
    assert.equal((await customEntries()).length, 0);

    nativeDrops.push(await nativeDrop(settingsPage, processHandle.pid, [fixture.exe, fixture.folder, fixture.text, fixture.link, fixture.url]));
    await waitFor(async () => (await customEntries()).length === 5, 'Native batch drag did not add all supported items');
    let entries = await customEntries();
    assert.equal(entries.find(entry => entry.target.path === fixture.exe)?.kind, 'file');
    assert.equal(entries.find(entry => entry.target.path === fixture.folder)?.kind, 'directory');
    assert.equal(entries.find(entry => entry.target.path === fixture.text)?.title, '常用 文档.txt');
    assert.ok(entries.some(entry => entry.target.path === fixture.link), 'LNK source must be preserved');
    assert.ok(entries.some(entry => entry.target.type === 'url' && entry.target.url === 'https://example.com/qtools?from=shortcut'));
    assert.equal(entries.some(entry => entry.target.path?.includes('do-not-import-recursively')), false);
    assert.equal(fs.existsSync(fixture.launchMarker), false, 'Adding a shortcut must not execute it');
    await settingsPage.screenshot('native-batch-added');
    console.log('PASS: external native FileDrop adds exe/folder/document/lnk/url; no recursive import or execution.');

    const original = entries.find(entry => entry.target.path === fixture.exe);
    await settingsPage.invoke('save_shortcut', { input: { id: original.id, title: '保留的自定义名称', kind: original.kind, target: fixture.exe, aliases: ['keep-alias'] } });
    await settingsPage.invoke('set_entry_state', { id: original.id, hidden: true, aliases: ['state-alias'] });
    nativeDrops.push(await nativeDrop(settingsPage, processHandle.pid, [fixture.exe, fixture.exe.toUpperCase()], '.settings-main', 0.8, 0.8));
    await delay(350); entries = await customEntries();
    const duplicate = entries.find(entry => entry.id === original.id);
    assert.equal(entries.length, 5); assert.equal(duplicate.title, '保留的自定义名称');
    assert.ok(duplicate.aliases.includes('keep-alias')); assert.ok(duplicate.aliases.includes('state-alias')); assert.equal(duplicate.hidden, true);
    await settingsPage.screenshot('duplicate-preserved');
    console.log('PASS: repeated and case-variant paths preserve custom title, aliases and visibility.');

    nativeDrops.push(await nativeDrop(settingsPage, processHandle.pid, [fixture.badUrl]));
    await waitFor(() => settingsPage.evaluate('!!document.querySelector("[data-testid=shortcut-drop-dialog]")'), 'Uncertain target did not open review dialog');
    reviewMeasurements = await rect(settingsPage, '[data-testid="shortcut-drop-dialog"]');
    assert.ok(reviewMeasurements.width >= 650, 'Review dialog must fit its two-column form on the settings window');
    await settingsPage.screenshot('review-required');
    // Stable field selectors are agreed with the component implementation.
    await type(settingsPage, '[data-testid="drop-target"]', 'https://example.com/corrected');
    await click(settingsPage, '[data-testid="drop-save"]');
    await waitFor(async () => (await customEntries()).some(entry => entry.target.url === 'https://example.com/corrected'), 'Corrected review item was not saved');
    console.log('PASS: uncertain URL can be corrected and saved in the review dialog.');

    entries = await customEntries();
    const linkEntry = entries.find(entry => entry.target.path === fixture.link);
    await mainPage.invoke('execute_entry', { id: linkEntry.id });
    await waitFor(() => fs.existsSync(fixture.launchMarker), 'LNK execution did not preserve the original command');
    const launched = JSON.parse(fs.readFileSync(fixture.launchMarker, 'utf8').replace(/^\uFEFF/, ''));
    assert.equal(launched.argument, 'with argument 中文');
    assert.equal(launched.cwd.toLowerCase(), fixture.folder.toLowerCase());
    await mainPage.invoke('show_main');
    const search = await searchLauncher(mainPage, '常用 文档');
    assert.ok(search.items.some(entry => entry.target.path === fixture.text));
    console.log('PASS: searchable shortcuts and LNK launch retain arguments and working directory.');

    nativeDrops.push(await explorerDrop(settingsPage, processHandle.pid, fixture));
    await waitFor(async () => (await customEntries()).some(entry => entry.target.path === fixture.explorerText), 'Real Explorer drag did not add the file');
    console.log('PASS: a real Windows Explorer source drags a file into the shortcut panel.');
    entries = await customEntries();
    const expectedIds = entries.map(entry => entry.id).sort();
    await mainPage.invoke('quit');
    await waitFor(() => processHandle.exitCode !== null, 'Test app did not exit');
    connections.forEach(connection => connection.close()); connections.length = 0;
    await delay(600);
    processHandle = spawnApplication(); processHandle.stdout.pipe(log, { end: false }); processHandle.stderr.pipe(log, { end: false });
    await openSettings();
    assert.deepEqual((await customEntries()).map(entry => entry.id).sort(), expectedIds);
    await settingsPage.screenshot('persisted-after-restart');
    console.log('PASS: custom shortcuts persist after restarting the isolated application.');
    fs.writeFileSync(path.join(artifacts, 'result.json'), JSON.stringify({ executable, runDirectory, testedAt: new Date().toISOString(), nativeDrops, reviewMeasurements, passed: true }, null, 2));
    console.log('Native shortcut drop verification passed. Artifacts: ' + artifacts);
  } catch (error) {
    await settingsPage?.screenshot('failure').catch(() => {});
    fs.writeFileSync(path.join(artifacts, 'failure.txt'), error.stack);
    throw error;
  } finally {
    if (mainPage && processHandle?.exitCode === null) await mainPage.invoke('quit').catch(() => {});
    await delay(300); connections.forEach(connection => connection.close());
    if (processHandle?.exitCode === null) processHandle.kill();
    log.end();
  }
}
main().catch(error => { console.error(error.stack); process.exitCode = 1; });
