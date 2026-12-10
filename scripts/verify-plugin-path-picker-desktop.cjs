'use strict';
// Focused Windows acceptance: real UI + Node SDK calls, native Windows pickers,
// and CDP attached only to the application launched with this isolated profile.
// Run after: npm run desktop:build -- --debug --no-bundle
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');

const workspace = path.resolve(__dirname, '..');
const executable = path.resolve(process.env.QTOOLS_TEST_EXE || path.join(workspace, 'src-tauri/target/debug/qtools.exe'));
const runRoot = path.join(workspace, '.test-data', 'plugin-path-picker-' + Date.now() + '-' + process.pid);
const artifacts = path.join(runRoot, 'test-artifacts');
const pluginId = 'dev.qtools.path-picker-test';
const keyword = 'path-picker-test';
const quote = JSON.stringify;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const checks = [];
const connections = new Set();
const helpers = new Set();
const pass = name => { checks.push(name); console.log('PASS: ' + name); };
let port;

async function waitFor(check, message, timeout = 20000) {
  const started = Date.now(); let last;
  while (Date.now() - started < timeout) {
    try { const value = await check(); if (value) return value; } catch (error) { last = error; }
    await delay(100);
  }
  throw new Error(message + (last ? ': ' + last.message : ''));
}

async function freePort() {
  const requested = Number(process.env.QTOOLS_DEBUG_PORT || 0);
  assert.ok(Number.isInteger(requested) && requested >= 0 && requested <= 65535, 'Invalid QTOOLS_DEBUG_PORT');
  const server = net.createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(requested, '127.0.0.1', resolve); });
  port = server.address().port;
  await new Promise(resolve => server.close(resolve));
}

async function targets() {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) });
  assert.ok(response.ok, 'CDP target list failed');
  return response.json();
}

async function connect(target) {
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { socket.close(); reject(new Error('CDP connection timed out')); }, 10000);
    socket.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
    socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error('CDP connection failed')); }, { once: true });
  });
  const pending = new Map(); let sequence = 0;
  const rejectPending = reason => { for (const item of pending.values()) { clearTimeout(item.timer); item.reject(reason); } pending.clear(); };
  socket.addEventListener('message', ({ data }) => {
    const value = JSON.parse(String(data)); const item = pending.get(value.id);
    if (!item) return;
    pending.delete(value.id); clearTimeout(item.timer);
    if (value.error) item.reject(new Error(value.error.message)); else item.resolve(value.result);
  });
  socket.addEventListener('close', () => rejectPending(new Error('CDP connection closed')));
  const call = (method, params = {}, timeout = 15000) => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('CDP timeout: ' + method)); }, timeout);
    pending.set(id, { resolve, reject, timer });
    try { socket.send(JSON.stringify({ id, method, params })); } catch (error) { clearTimeout(timer); pending.delete(id); reject(error); }
  });
  const evaluate = async (expression, contextId) => {
    const value = await call('Runtime.evaluate', { expression, ...(contextId ? { contextId } : {}), awaitPromise: true, returnByValue: true, userGesture: true });
    if (value.exceptionDetails) throw new Error(JSON.stringify(value.exceptionDetails));
    return value.result.value;
  };
  const connection = { target, call, evaluate, invoke: (command, params = {}) => evaluate(`window.__TAURI_INTERNALS__.invoke(${quote(command)},${quote(params)})`), close: () => { rejectPending(new Error('Acceptance connection closed')); socket.close(); } };
  connections.add(connection);
  await call('Page.enable'); await call('Runtime.enable');
  return connection;
}

async function frameFor(page) {
  const source = await page.evaluate('document.querySelector(".plugin-view iframe")?.src');
  const tree = await page.call('Page.getFrameTree');
  const descendants = root => [root, ...(root.childFrames || []).flatMap(descendants)];
  const child = descendants(tree.frameTree).find(item => item.frame.url === source);
  if (child) {
    const world = await page.call('Page.createIsolatedWorld', { frameId: child.frame.id, worldName: 'qtools-path-picker-acceptance' });
    // Isolated worlds share the DOM, not window.__qtoolsTest. All automation
    // below clicks real buttons and reads DOM output produced by the main world.
    return { evaluate: expression => page.evaluate(expression, world.executionContextId) };
  }
  return connect(await waitFor(async () => (await targets()).find(item => item.url === source), 'Plugin iframe CDP target did not appear'));
}

async function rect(page, selector, frame) {
  const box = await (frame || page).evaluate(`(()=>{const e=document.querySelector(${quote(selector)});if(!e)throw new Error('Missing '+${quote(selector)});e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();return{x:r.x,y:r.y,width:r.width,height:r.height};})()`);
  if (frame) { const outer = await rect(page, '.plugin-view iframe'); box.x += outer.x; box.y += outer.y; }
  assert.ok(box.width > 0 && box.height > 0, 'Element has no hit area: ' + selector);
  return box;
}

async function click(page, selector, frame) {
  const box = await rect(page, selector, frame); const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  await page.call('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
  await page.call('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
  await page.call('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
}

async function type(page, selector, text) {
  await click(page, selector);
  await page.call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 });
  await page.call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 });
  await page.call('Input.insertText', { text });
}

function nativePicker(processId, options = {}) {
  const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(workspace, 'scripts/select-native-test-file.ps1'), '-ApplicationProcessId', String(processId)];
  if (options.paths) args.push('-PathsEncoded', Buffer.from(JSON.stringify(options.paths), 'utf8').toString('base64'));
  if (options.directory) args.push('-Directory');
  if (options.cancel) args.push('-Cancel');
  if (options.waitOnly) args.push('-WaitOnly');
  if (options.timeoutSeconds !== undefined) args.push('-TimeoutSeconds', String(options.timeoutSeconds));
  return new Promise((resolve, reject) => {
    const helper = spawn('powershell.exe', args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    helpers.add(helper); let stdout = '', stderr = '';
    const timer = setTimeout(() => { helper.kill(); reject(new Error('Native picker helper timed out')); }, 35000);
    helper.stdout.on('data', chunk => { stdout += chunk; }); helper.stderr.on('data', chunk => { stderr += chunk; });
    helper.once('error', error => { clearTimeout(timer); helpers.delete(helper); reject(error); });
    helper.once('exit', code => {
      clearTimeout(timer); helpers.delete(helper);
      if (code !== 0) { reject(new Error('Native picker helper failed: ' + (stderr || stdout))); return; }
      try { resolve(JSON.parse(stdout.trim().split(/\r?\n/).at(-1))); } catch { reject(new Error('Native picker helper returned invalid JSON: ' + stdout)); }
    });
  });
}

const readState = frame => frame.evaluate('JSON.parse(document.querySelector("#state").textContent)');
const diagnostics = page => page.invoke('plugin_diagnostics', { pluginId });
async function settled(frame, id) {
  return waitFor(async () => { const entry = (await readState(frame)).operations.find(item => item.id === id); return entry?.status !== 'pending' && entry; }, 'Picker SDK promise did not settle');
}

async function noNativePicker(processId) {
  await waitFor(async () => !(await nativePicker(processId, { waitOnly: true, timeoutSeconds: 0 })).present, 'Native picker stayed open', 12000);
}

async function noPickerTasks(page) {
  await waitFor(async () => !(await diagnostics(page)).tasks.some(item => item.method === 'context.selectPaths'), 'Host retained a path picker task');
}

function assertPaths(actual, expected, directory = false) {
  assert.ok(Array.isArray(actual), 'Path selection must return an array');
  assert.equal(actual.length, expected.length);
  for (const selected of actual) {
    assert.equal(typeof selected, 'string'); assert.ok(path.win32.isAbsolute(selected), 'Expected a real absolute Windows path');
    assert.equal(fs.statSync(selected).isDirectory(), directory, 'Selected path has the wrong filesystem type');
    assert.equal(selected, fs.realpathSync.native(selected), 'Selected path was not normalized to its real path');
  }
  assert.deepEqual([...actual].sort(), expected.map(item => fs.realpathSync.native(item)).sort());
}

function createFixture() {
  const project = path.join(runRoot, 'fixture'); const source = path.join(project, 'src'); const backend = path.join(project, 'backend');
  fs.mkdirSync(source, { recursive: true }); fs.mkdirSync(backend, { recursive: true });
  const resources = path.join(runRoot, 'fixtures', '\u4e2d\u6587 \u8def\u5f84'); fs.mkdirSync(resources, { recursive: true });
  const directory = path.join(resources, '\u9009\u62e9\u7684 \u76ee\u5f55'); fs.mkdirSync(directory);
  const files = ['\u7b2c\u4e00\u4e2a \u6587\u4ef6.txt', '\u7b2c\u4e8c\u4e2a \u6587\u4ef6.txt'].map(name => path.join(resources, name));
  for (const [index, file] of files.entries()) fs.writeFileSync(file, 'Path picker fixture ' + index + '\n');
  const manifest = { manifestVersion: 3, id: pluginId, version: '1.0.0', name: 'Path Picker Acceptance', description: 'Isolated native path picker acceptance fixture.', publisher: 'Qtools test', engines: { qtools: '>=0.4.0, <1.0.0', node: '>=24.0.0, <25.0.0' }, entry: 'dist/index.html', backend: 'backend/index.mjs', lifecycle: 'on-demand', capabilities: [{ id: 'context.paths.selected', reason: 'Select fixture files and directories for native acceptance' }], contributes: { commands: [{ id: 'main', title: 'Path Picker Acceptance', keywords: [keyword] }] }, data: { version: 1, compatibleVersions: [] } };
  fs.writeFileSync(path.join(project, 'manifest.json'), JSON.stringify(manifest, null, 2));
  const sdkSource = path.join(workspace, 'packages/plugin-sdk'); const sdkDirectory = path.join(project, 'node_modules', '@qtools', 'plugin-sdk');
  fs.mkdirSync(sdkDirectory, { recursive: true });
  for (const name of ['package.json', 'index.js', 'index.d.ts', 'runtime.js', 'node.js', 'node.cjs', 'node.d.ts']) fs.copyFileSync(path.join(sdkSource, name), path.join(sdkDirectory, name));
  fs.copyFileSync(path.join(sdkSource, 'runtime.js'), path.join(source, 'qtools-sdk.js'));
  const sdkVersion = JSON.parse(fs.readFileSync(path.join(sdkSource, 'package.json'), 'utf8')).version;
  fs.writeFileSync(path.join(project, 'package.json'), JSON.stringify({ name: 'path-picker-acceptance', private: true, type: 'module', dependencies: { '@qtools/plugin-sdk': sdkVersion } }, null, 2));
  fs.writeFileSync(path.join(source, 'index.html'), `<!doctype html><html><head><meta charset="UTF-8"><style>body{font:13px Segoe UI,sans-serif;margin:12px}button{padding:7px;margin:3px}#state{display:block;max-height:220px;overflow:auto;white-space:pre-wrap;word-break:break-all}</style></head><body data-ready="false"><h1>Path Picker Acceptance</h1><div><button id="ui-file">UI file</button><button id="ui-files">UI files</button><button id="ui-directory">UI directory</button><button id="ui-cancel">UI cancel</button><button id="ui-abort">UI abortable file</button><button id="ui-after-abort">UI file after abort</button><button id="node-file">Node file</button><button id="node-directory">Node directory</button><button id="abort">Abort current request</button></div><output id="state"></output><script src="./qtools-sdk.js"></script><script src="./plugin.js"></script></body></html>`);
  fs.writeFileSync(path.join(source, 'plugin.js'), `'use strict';
const q=QtoolsPlugin.createQtools({protocol:'qtools.plugin/3'});
const state={capabilities:null,nodeCapabilities:null,contextEvents:0,current:null,operations:[],error:null};
const controllers=new Map();
const render=()=>{document.querySelector('#state').textContent=JSON.stringify(state)};
q.on('host.context',()=>{state.contextEvents++;render()});
function begin(source,params={},abortable=false){
  const entry={id:String(state.operations.length+1),source,params,status:'pending',settlements:0};
  state.operations.push(entry);state.current=entry.id;
  const controller=abortable?new AbortController():null;
  if(controller)controllers.set(entry.id,controller);
  const request=source==='node'?q.backend.invoke('pick',params,{timeoutMs:300000}):q.context.selectPaths(params,controller?{signal:controller.signal}:{});
  request.then(value=>{entry.status='fulfilled';entry.value=value;entry.settlements++;render()},error=>{entry.status='rejected';entry.error={code:error.code,message:error.message};entry.settlements++;render()}).finally(()=>controllers.delete(entry.id));
  render();return entry.id;
}
function abort(){controllers.get(state.current)?.abort()}
window.__qtoolsTest={sdk:q,state,begin,abort};
const cases={'ui-file':['ui',{}],'ui-files':['ui',{multiple:true}],'ui-directory':['ui',{directory:true}],'ui-cancel':['ui',{}],'ui-abort':['ui',{},true],'ui-after-abort':['ui',{}],'node-file':['node',{}],'node-directory':['node',{directory:true}]};
for(const [id,args]of Object.entries(cases))document.querySelector('#'+id).addEventListener('click',()=>begin(...args));
document.querySelector('#abort').addEventListener('click',abort);
render();
q.ready().then(async()=>{state.capabilities=await q.capabilities();state.nodeCapabilities=await q.backend.invoke('capabilities',{});document.body.dataset.ready='true';render()}).catch(error=>{state.error={code:error.code,message:error.message};render()});
`);
  fs.writeFileSync(path.join(backend, 'index.mjs'), `import {qtools as q} from '@qtools/plugin-sdk/node';
q.backend.handle('pick',params=>q.context.selectPaths(params));
q.backend.handle('capabilities',()=>q.capabilities());
`);
  const packagePath = path.join(runRoot, 'fixture.qplugin');
  execFileSync(process.execPath, [path.join(workspace, 'tools/qtools-plugin/bin/qtools-plugin.mjs'), 'pack', project, '--out', packagePath], { cwd: workspace, windowsHide: true, stdio: 'pipe' });
  return { packagePath, files, directory };
}

async function main() {
  assert.equal(process.platform, 'win32', 'This acceptance script requires Windows');
  assert.ok(fs.existsSync(executable), 'Desktop executable missing; run npm run desktop:build -- --debug --no-bundle');
  fs.mkdirSync(artifacts, { recursive: true });
  for (const name of ['data', 'cache', 'profile', 'appdata', 'localappdata', 'temp']) fs.mkdirSync(path.join(runRoot, name));
  const fixture = createFixture(); await freePort();
  console.log('Path picker acceptance artifacts: ' + artifacts);
  const child = spawn(executable, [], { cwd: workspace, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, QTOOLS_DATA_DIR: path.join(runRoot, 'data'), QTOOLS_CACHE_DIR: path.join(runRoot, 'cache'), APPDATA: path.join(runRoot, 'appdata'), LOCALAPPDATA: path.join(runRoot, 'localappdata'), TEMP: path.join(runRoot, 'temp'), TMP: path.join(runRoot, 'temp'), WEBVIEW2_USER_DATA_FOLDER: path.join(runRoot, 'profile'), WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port} --remote-debugging-address=127.0.0.1` } });
  let spawnError; child.once('error', error => { spawnError = error; });
  const log = fs.createWriteStream(path.join(artifacts, 'native.log')); child.stdout.pipe(log, { end: false }); child.stderr.pipe(log, { end: false });
  let page, frame;
  try {
    const target = await waitFor(async () => {
      if (spawnError) throw spawnError;
      assert.equal(child.exitCode, null, 'Owned desktop process exited before CDP connected');
      return (await targets()).find(item => item.type === 'page' && /^(?:https?:\/\/tauri\.localhost|tauri:\/\/localhost|http:\/\/localhost(?::\d+)?)(?:\/|$)/.test(item.url) && !item.url.includes('?'));
    }, 'Owned application CDP page did not appear', 30000);
    page = await connect(target);
    await waitFor(() => page.evaluate('!!document.querySelector(".search-input")'), 'Launcher did not mount');
    assert.deepEqual(await page.invoke('list_plugins'), [], 'Acceptance profile must start without installed plugins');
    const bootstrap = await page.invoke('bootstrap');
    await page.invoke('save_preferences', { preferences: { ...bootstrap.preferences, hideOnBlur: false } });
    const packageBase64 = fs.readFileSync(fixture.packagePath).toString('base64');
    const inspected = await page.invoke('inspect_plugin', { packageBase64 });
    await page.invoke('install_plugin', { packageBase64, expectedHash: inspected.packageHash, grantedPermissions: [] });
    await type(page, '.search-input', keyword);
    await waitFor(() => page.evaluate('[...document.querySelectorAll(".app-card")].some(e=>e.textContent.includes("Path Picker Acceptance"))'), 'Fixture command did not appear');
    await click(page, '.app-card');
    await waitFor(() => page.evaluate('!!document.querySelector(".plugin-view iframe") && !document.querySelector(".plugin-loading")'), 'Plugin iframe did not mount');
    frame = await frameFor(page);
    await waitFor(async () => { const state = await readState(frame); if (state.error) throw new Error(JSON.stringify(state.error)); return frame.evaluate('document.body.dataset.ready === "true"'); }, 'Hybrid plugin SDKs did not become ready');
    const initial = await readState(frame);
    for (const capability of [initial.capabilities, initial.nodeCapabilities]) {
      assert.ok(capability.methods.includes('context.selectPaths'), 'UI and Node must advertise context.selectPaths');
      assert.equal(capability.enforced, false); assert.equal(capability.capabilityMode, 'unrestricted');
    }
    assert.equal(initial.contextEvents, 0);
    pass('Hybrid v3 fixture uses current UI/Node SDK sources and both advertise context.selectPaths');

    async function begin(button) {
      const previous = (await readState(frame)).operations.length;
      await click(page, '#' + button, frame);
      return waitFor(async () => { const state = await readState(frame); return state.operations.length === previous + 1 && state.current; }, 'Fixture button did not start ' + button);
    }
    async function choose(button, selection, expected) {
      const id = await begin(button);
      await nativePicker(child.pid, selection);
      const result = await settled(frame, id);
      assert.equal(result.status, 'fulfilled', JSON.stringify(result)); assert.equal(result.settlements, 1);
      if (expected === null) assert.equal(result.value, null); else assertPaths(result.value, expected, !!selection.directory);
      await noNativePicker(child.pid); await noPickerTasks(page);
      assert.equal((await readState(frame)).contextEvents, 0, 'Path selection must not emit host.context');
      return result;
    }

    await choose('ui-file', { paths: [fixture.files[0]] }, [fixture.files[0]]);
    pass('UI default single-file selection returns one real absolute path with Chinese characters and spaces');
    await choose('ui-files', { paths: fixture.files }, fixture.files);
    pass('UI multiple-file selection returns both exact real paths');
    await choose('ui-directory', { directory: true, paths: [fixture.directory] }, [fixture.directory]);
    pass('UI directory selection returns the exact existing directory path');
    await choose('ui-cancel', { cancel: true }, null);
    pass('Native Cancel resolves to null and leaves no picker window or host task');
    await choose('node-directory', { directory: true, paths: [fixture.directory] }, [fixture.directory]);
    await choose('node-file', { paths: [fixture.files[1]] }, [fixture.files[1]]);
    pass('Node backend pick handler selects both a real directory and file through the current Node SDK');

    const abortedId = await begin('ui-abort');
    assert.equal((await nativePicker(child.pid, { waitOnly: true })).present, true);
    await waitFor(async () => (await diagnostics(page)).tasks.some(item => item.method === 'context.selectPaths'), 'Abortable native path picker task did not start');
    // Main-world abort is triggered through a shared DOM button. Runtime.evaluate
    // can click this button even while the Windows modal disables mouse input.
    await frame.evaluate('document.querySelector("#abort").click()');
    const aborted = await settled(frame, abortedId);
    assert.equal(aborted.status, 'rejected'); assert.equal(aborted.error.code, 'E_CANCELLED'); assert.equal(aborted.settlements, 1);
    await nativePicker(child.pid, { paths: [fixture.files[0]] });
    await noNativePicker(child.pid); await noPickerTasks(page); await delay(250);
    assert.deepEqual(await settled(frame, abortedId), aborted, 'A late native selection changed the aborted promise result');
    assert.equal((await readState(frame)).contextEvents, 0);
    const audit = await diagnostics(page);
    assert.ok(audit.audit.some(item => item.method === 'tasks.abort'), 'AbortSignal must reach host tasks.abort');
    const cancelledCall = audit.audit.filter(item => item.method === 'context.selectPaths' && item.source === 'ui').at(-1);
    assert.equal(cancelledCall?.code, 'E_CANCELLED', 'The host must discard the late selection after AbortSignal');
    await choose('ui-after-abort', { paths: [fixture.files[1]] }, [fixture.files[1]]);
    pass('AbortSignal rejects once, discards a later native selection, closes the dialog, and releases the next picker');
    assert.equal((await readState(frame)).contextEvents, 0);
    pass('All selections and cancellations preserve zero host.context events');
    fs.writeFileSync(path.join(artifacts, 'result.json'), JSON.stringify({ passed: true, checks, executable, pid: child.pid, port, runRoot, artifacts, testedAt: new Date().toISOString(), finalState: await readState(frame), diagnostics: await diagnostics(page) }, null, 2));
    console.log('Path picker desktop verification passed: ' + artifacts);
  } catch (error) {
    const failure = { error: error.stack, pid: child.pid, port, runRoot, executable };
    try { failure.targets = await targets(); } catch {}
    try { failure.page = await page?.evaluate('({url:location.href,text:document.body?.innerText})'); } catch {}
    try { failure.fixture = await readState(frame); } catch {}
    try { failure.diagnostics = await diagnostics(page); } catch {}
    try { const image = await page?.call('Page.captureScreenshot', { format: 'png' }, 3000); if (image) fs.writeFileSync(path.join(artifacts, 'failure.png'), Buffer.from(image.data, 'base64')); } catch {}
    fs.writeFileSync(path.join(artifacts, 'failure.json'), JSON.stringify(failure, null, 2));
    throw error;
  } finally {
    // Only the spawned PID is queried or closed. Never use process-name kills,
    // other WebView profiles, or a debugging endpoint belonging to a user app.
    if (child.exitCode === null && child.pid) {
      try { if ((await nativePicker(child.pid, { waitOnly: true, timeoutSeconds: 0 })).present) await nativePicker(child.pid, { cancel: true, timeoutSeconds: 1 }); } catch (error) { console.error('Owned picker cleanup: ' + error.message); }
      try { if (page) await page.call('Runtime.evaluate', { expression: 'window.__TAURI_INTERNALS__.invoke("quit")', awaitPromise: false }, 2000); } catch {}
    }
    for (const connection of connections) connection.close();
    for (const helper of helpers) helper.kill();
    const deadline = Date.now() + 2000;
    while (child.exitCode === null && Date.now() < deadline) await delay(50);
    if (child.exitCode === null && child.pid) {
      try { execFileSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'pipe' }); } catch { child.kill(); }
    }
    log.end();
  }
}

main().catch(error => { console.error(error.stack); process.exitCode = 1; });
