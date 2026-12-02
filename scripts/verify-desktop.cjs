// Runs the real debug application with an isolated SQLite database. No production
// command, test-only IPC endpoint, or browser dependency is added to the app.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');

const workspace = path.resolve(__dirname, '..');
const executable = path.join(workspace, 'src-tauri/target/debug/qtools.exe');
const runDirectory = path.join(workspace, '.test-data', 'desktop-' + Date.now());
const artifacts = path.join(workspace, 'test-artifacts');
const port = Number(process.env.QTOOLS_DEBUG_PORT || 9337);
const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
const quote = JSON.stringify;

async function waitFor(check, message, timeout = 20000) {
  const started = Date.now();
  let lastError;
  while (Date.now() - started < timeout) {
    try { const result = await check(); if (result) return result; } catch (error) { lastError = error; }
    await delay(100);
  }
  throw new Error(message + (lastError ? ': ' + lastError.message : ''));
}

async function connect(target) {
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  let sequence = 0;
  const pending = new Map();
  socket.addEventListener('message', event => {
    const data = JSON.parse(String(event.data));
    if (!data.id || !pending.has(data.id)) return;
    const call = pending.get(data.id); pending.delete(data.id); clearTimeout(call.timer);
    if (data.error) call.reject(new Error(data.error.message)); else call.resolve(data.result);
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
  return {
    call, evaluate, close: () => socket.close(),
    invoke: (command, args = {}) => evaluate(`window.__TAURI_INTERNALS__.invoke(${quote(command)},${quote(args)})`),
    screenshot: async name => {
      const screenshot = await call('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(artifacts, name + '.png'), Buffer.from(screenshot.data, 'base64'));
    },
  };
}

async function targets() {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`);
  return response.json();
}
async function pageMatching(predicate) {
  const target = await waitFor(async () => (await targets()).find(item => item.type === 'page' && predicate(item)), 'Native WebView did not appear');
  return connect(target);
}
async function input(page, selector, value) {
  await page.evaluate(`(()=>{const element=document.querySelector(${quote(selector)});if(!element)throw new Error('Input missing');const proto=element.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;Object.getOwnPropertyDescriptor(proto,'value').set.call(element,${quote(value)});element.dispatchEvent(new Event('input',{bubbles:true}));element.focus();})()`);
}
async function clickText(page, text) {
  await page.evaluate(`(()=>{const button=[...document.querySelectorAll('button')].find(button=>button.textContent.trim()===${quote(text)});if(!button)throw new Error('Button missing: '+${quote(text)});button.click();})()`);
}

async function main() {
  assert.ok(fs.existsSync(executable), 'Build the debug desktop application first.');
  fs.mkdirSync(runDirectory, { recursive: true }); fs.mkdirSync(artifacts, { recursive: true });
  execFileSync('powershell.exe', ['-NoProfile', '-File', path.join(__dirname, 'desktop-fixture.ps1'), '-FixtureDirectory', runDirectory], { windowsHide: true, stdio: 'pipe' });
  const launch = () => spawn(executable, [], {
    cwd: workspace, windowsHide: true, stdio: 'ignore',
    env: { ...process.env, QTOOLS_TEST_DATA_DIR: runDirectory, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port} --remote-debugging-address=127.0.0.1` },
  });
  let processHandle = launch();
  let mainPage;
  const connections = [];
  try {
    mainPage = await pageMatching(target => !target.url.includes('?'));
    connections.push(mainPage);
    await waitFor(() => mainPage.evaluate('!!document.querySelector(".search-input")'), 'Launcher did not mount');
    let bootstrap = await mainPage.invoke('bootstrap');
    console.log('Desktop bootstrap:', JSON.stringify(bootstrap));
    await waitFor(async () => {
      bootstrap = await mainPage.invoke('bootstrap');
      return !bootstrap.status.scanning;
    }, 'App indexing did not finish', 60000);
    assert.ok(bootstrap.status.count > 0, bootstrap.status.error || 'No applications found');
    assert.equal(bootstrap.status.error, null);
    assert.equal(await mainPage.evaluate('!!document.querySelector(".empty-state")'), true);
    const entries = await mainPage.invoke('list_entries');
    const nativeIcons = entries.filter(item => item.kind === 'app' && item.icon).length;
    console.log(`PASS: indexed ${bootstrap.status.count} real applications; cached ${nativeIcons} native icons.`);
    await mainPage.screenshot('desktop-home');
    const iconEntry = entries.find(item => item.kind === 'app' && item.icon);
    assert.ok(iconEntry, 'No native application icon was extracted');
    await input(mainPage, '.search-input', iconEntry.title);
    await waitFor(() => mainPage.evaluate('!![...document.querySelectorAll(".native-icon")].find(image=>image.complete&&image.naturalWidth>0)'), 'Native icons were blocked or failed to load');
    await mainPage.screenshot('desktop-search');

    await input(mainPage, '.search-input', 'json');
    await waitFor(() => mainPage.evaluate('!!document.querySelector(".app-card")'), 'Search did not return JSON');
    assert.equal(await mainPage.evaluate('getComputedStyle(document.querySelector(".app-grid")).display'), 'grid');
    await mainPage.evaluate('document.querySelector(".app-card").click()');
    await waitFor(() => mainPage.evaluate('!!document.querySelector("#tool-input")'), 'JSON tool did not open');
    await waitFor(() => mainPage.evaluate('window.innerHeight>400'), 'Main window did not expand for the editor');
    await input(mainPage, '#tool-input', '{"native":true,"count":42}');
    await clickText(mainPage, '格式化');
    assert.equal(await mainPage.evaluate('JSON.parse(document.querySelector("#tool-input").value).count'), 42);
    const expectedDraft = await mainPage.evaluate('document.querySelector("#tool-input").value');
    await clickText(mainPage, '独立窗口');
    const jsonPage = await pageMatching(target => target.url.includes('tool=json')); connections.push(jsonPage);
    await waitFor(() => jsonPage.evaluate('!!document.querySelector("#tool-input")'), 'Detached JSON editor missing');
    assert.equal(await jsonPage.evaluate('document.querySelector("#tool-input").value'), expectedDraft);
    await waitFor(() => mainPage.evaluate('!!document.querySelector(".search-input")'), 'Main panel did not return to search');
    assert.equal(await mainPage.invoke('record_tool_use', { id: 'json' }), true);
    assert.equal((await targets()).filter(target => target.url.includes('tool=json')).length, 1);
    await input(jsonPage, '#tool-input', '{"detached":"kept"}');
    await clickText(jsonPage, '格式化');
    const detachedDraft = await jsonPage.evaluate('document.querySelector("#tool-input").value');
    await jsonPage.screenshot('desktop-json-window');
    await clickText(jsonPage, '返回主窗口');
    await waitFor(() => mainPage.evaluate('!!document.querySelector("#tool-input")'), 'Attach did not restore editor');
    assert.equal(await mainPage.evaluate('document.querySelector("#tool-input").value'), detachedDraft);
    await mainPage.evaluate('document.querySelector("[aria-label=返回搜索]").click()');
    await waitFor(() => mainPage.evaluate('!!document.querySelector(".search-input")'), 'Search not restored');
    console.log('PASS: JSON editing, native detached window, content migration and return.');

    const fixtureShortcut = path.join(runDirectory, 'Qtools launch test.lnk');
    await mainPage.invoke('save_shortcut', { input: { title: 'Qtools smoke launch', kind: 'file', target: fixtureShortcut, aliases: ['qtoolssmoke'] } });
    let results = await mainPage.invoke('search', { query: 'qtoolssmoke', requestId: 1 });
    assert.equal(results.items.length, 1);
    const fixtureId = results.items[0].id;
    await mainPage.invoke('execute_entry', { id: fixtureId });
    await waitFor(() => fs.existsSync(path.join(runDirectory, 'launch-result.txt')), 'Real shortcut launch did not preserve command arguments');
    assert.equal(fs.readFileSync(path.join(runDirectory, 'launch-result.txt'), 'utf8').toLowerCase(), runDirectory.toLowerCase());
    results = await mainPage.invoke('search', { query: '', requestId: 2 });
    assert.equal(results.items[0].id, fixtureId);
    await mainPage.invoke('set_entry_state', { id: fixtureId, hidden: true, aliases: ['qtoolssmoke'] });
    assert.equal((await mainPage.invoke('search', { query: 'qtoolssmoke', requestId: 3 })).items.length, 0);
    await mainPage.invoke('set_entry_state', { id: fixtureId, hidden: false, aliases: ['qtoolssmoke'] });
    console.log('PASS: real Windows shortcut execution, arguments, working directory, history and hidden entries.');

    await mainPage.invoke('hide_main');
    execFileSync('powershell.exe', ['-NoProfile', '-File', path.join(__dirname, 'desktop-fixture.ps1'), '-FixtureDirectory', runDirectory, '-SendShortcut'], { windowsHide: true, stdio: 'pipe' });
    await waitFor(() => mainPage.invoke('plugin:window|is_visible', { label: 'main' }), 'Global Alt+Space shortcut did not show the launcher');
    console.log('PASS: real global Alt+Space shortcut calls the launcher.');
    await mainPage.invoke('open_settings');
    const settingsPage = await pageMatching(target => target.url.includes('?settings')); connections.push(settingsPage);
    await waitFor(() => settingsPage.evaluate('!!document.querySelector(".settings-shell")'), 'Settings not loaded');
    const preferences = { ...bootstrap.preferences, theme: 'dark' };
    await settingsPage.invoke('save_preferences', { preferences });
    await waitFor(() => settingsPage.evaluate('document.documentElement.dataset.theme==="dark"'), 'Theme not applied in settings');
    await waitFor(() => mainPage.evaluate('document.documentElement.dataset.theme==="dark"'), 'Theme not synchronized');
    await waitFor(() => settingsPage.evaluate('getComputedStyle(document.querySelector("nav button.active")).backgroundColor==="rgb(56, 52, 79)"'), 'Dark theme colors did not finish applying');
    await assert.rejects(() => settingsPage.invoke('save_preferences', { preferences: { ...preferences, hotkey: 'ThisIsNotAShortcut' } }));
    assert.equal((await settingsPage.invoke('bootstrap')).preferences.hotkey, preferences.hotkey);
    await settingsPage.screenshot('desktop-settings');
    await settingsPage.invoke('open_tool_from_settings', { id: 'calc' });
    const calcPage = await pageMatching(target => target.url.includes('tool=calc')); connections.push(calcPage);
    await waitFor(() => calcPage.evaluate('!!document.querySelector("#tool-input")'), 'Calculator not loaded');
    await input(calcPage, '#tool-input', '(6+8)*3'); await clickText(calcPage, '计算');
    assert.equal(await calcPage.evaluate('document.querySelector(".calc-answer").textContent'), '42');
    console.log('PASS: native settings, synchronized theme and opening an independent calculator.');
    await mainPage.invoke('show_main');
    await input(mainPage, '.search-input', 'json');
    await waitFor(() => mainPage.evaluate('!!document.querySelector(".app-card")'), 'JSON search unavailable');
    await mainPage.evaluate('document.querySelector(".app-card").click()');
    await waitFor(() => mainPage.evaluate('!!document.querySelector("#tool-input")'), 'JSON editor unavailable');
    const exitDraft = '{"exit":"saved"}';
    await input(mainPage, '#tool-input', exitDraft);
    await input(calcPage, '#tool-input', '(10+11)*2');
    await mainPage.invoke('quit').catch(() => {});
    await waitFor(() => processHandle.exitCode !== null, 'Application did not quit');
    connections.forEach(page => page.close()); connections.length = 0;
    processHandle = launch();
    mainPage = await pageMatching(target => !target.url.includes('?')); connections.push(mainPage);
    await waitFor(() => mainPage.evaluate('!!document.querySelector(".search-input")'), 'Restart did not load');
    assert.equal((await mainPage.invoke('bootstrap')).preferences.theme, 'dark');
    assert.equal(await mainPage.invoke('get_draft', { id: 'json' }), exitDraft);
    assert.equal(await mainPage.invoke('get_draft', { id: 'calc' }), '(10+11)*2');
    assert.ok((await mainPage.invoke('search', { query: '', requestId: 4 })).items.some(item => item.id === fixtureId));
    await mainPage.invoke('clear_history');
    assert.equal((await mainPage.invoke('search', { query: '', requestId: 5 })).items.length, 0);
    assert.equal(await mainPage.invoke('get_draft', { id: 'json' }), exitDraft);
    console.log('PASS: active main/detached editors flush before exit, restart persistence and scoped history clearing.');
    await mainPage.invoke('quit').catch(() => {});
    console.log('Desktop verification passed. Screenshots: ' + artifacts);
    mainPage = undefined;
  } finally {
    if (mainPage) await mainPage.invoke('quit').catch(() => {});
    connections.forEach(page => page.close());
    if (processHandle.exitCode === null) processHandle.kill();
  }
}
main().catch(error => { console.error(error.stack); process.exitCode = 1; });
