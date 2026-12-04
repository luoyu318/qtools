// Native v2 verification. Uses an isolated application data/profile directory,
// real SDK RPC, real host consent UI, and physical CDP mouse/text events.
// It never attaches to, changes, or terminates an existing user instance.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const http = require('node:http');
const zlib = require('node:zlib');
const readline = require('node:readline');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');

const workspace = path.resolve(__dirname, '..');
const executable = process.env.QTOOLS_TEST_EXE || path.join(workspace, 'src-tauri/target/debug/qtools.exe');
const stamp = Date.now();
const runRoot = path.join(workspace, '.test-data', 'plugin-platform-' + stamp);
const dataDirectory = path.join(runRoot, 'data');
const cacheDirectory = path.join(runRoot, 'cache');
const resources = path.join(runRoot, 'resources');
const artifacts = path.join(workspace, 'test-artifacts', 'plugin-platform-' + stamp);
const port = Number(process.env.QTOOLS_DEBUG_PORT || 9357);
const pluginId = 'dev.qtools.native-verification';
const quote = JSON.stringify;
const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
const checks = [];
const skipped = [];
const pass = name => { checks.push(name); console.log('PASS: ' + name); };

async function waitFor(check, description, timeout = 20000) {
  const start = Date.now(); let last;
  while (Date.now() - start < timeout) {
    try { const result = await check(); if (result) return result; } catch (error) { last = error; }
    await delay(80);
  }
  throw new Error(description + (last ? ': ' + last.message : ''));
}
async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  await new Promise(resolve => server.close(resolve));
}
async function targets() { return (await fetch(`http://127.0.0.1:${port}/json/list`)).json(); }
async function connect(target) {
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.addEventListener('open', resolve, { once: true }); socket.addEventListener('error', reject, { once: true }); });
  const pending = new Map(); let sequence = 0;
  const page = { target, children: [], dialog: null };
  socket.addEventListener('message', ({ data }) => {
    const value = JSON.parse(String(data));
    if (value.method === 'Page.javascriptDialogOpening') page.dialog = value.params;
    if (!value.id || !pending.has(value.id)) return;
    const item = pending.get(value.id); pending.delete(value.id); clearTimeout(item.timer);
    if (value.error) item.reject(new Error(value.error.message)); else item.resolve(value.result);
  });
  page.call = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('CDP timeout: ' + method)); }, 20000);
    pending.set(id, { resolve, reject, timer }); socket.send(JSON.stringify({ id, method, params }));
  });
  page.evaluate = async (expression, contextId) => {
    const result = await page.call('Runtime.evaluate', { expression, ...(contextId ? { contextId } : {}), awaitPromise: true, returnByValue: true, userGesture: true });
    if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
    return result.result.value;
  };
  page.invoke = (command, args = {}) => page.evaluate(`window.__TAURI_INTERNALS__.invoke(${quote(command)},${quote(args)})`);
  page.screenshot = async name => { const result = await page.call('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(artifacts, name + '.png'), Buffer.from(result.data, 'base64')); };
  page.close = () => { page.children.forEach(child => child.close()); socket.close(); };
  await page.call('Page.enable'); await page.call('Runtime.enable');
  return page;
}
async function pageMatching(predicate) {
  const target = await waitFor(async () => (await targets()).find(item => item.type === 'page' && predicate(item)), 'Native application page missing');
  return connect(target);
}
async function pluginFrame(page) {
  const source = await page.evaluate('document.querySelector(".plugin-view iframe")?.src');
  const tree = await page.call('Page.getFrameTree');
  const descendants = root => [root, ...(root.childFrames || []).flatMap(descendants)];
  const entry = descendants(tree.frameTree).find(item => item.frame.url === source);
  if (entry) {
    const world = await page.call('Page.createIsolatedWorld', { frameId: entry.frame.id, worldName: 'qtools-platform-verification' });
    return { evaluate: expression => page.evaluate(expression, world.executionContextId), sessionId: new URL(source).pathname.split('/')[1] };
  }
  const target = await waitFor(async () => (await targets()).find(item => item.url === source), 'Sandbox iframe CDP target missing');
  const child = await connect(target); page.children.push(child);
  return { evaluate: child.evaluate, sessionId: new URL(source).pathname.split('/')[1] };
}
async function readyPlugin(page) {
  await waitFor(() => page.evaluate('!!document.querySelector(".plugin-view iframe") && !document.querySelector(".plugin-loading")'), 'Plugin handshake/restore did not finish');
  const frame = await pluginFrame(page);
  await waitFor(() => frame.evaluate('document.querySelector("#ready")?.textContent === "ready"'), 'SDK fixture did not activate');
  return frame;
}
async function rect(page, selector, frame) {
  const dimensions = await (frame || page).evaluate(`(()=>{const e=document.querySelector(${quote(selector)});if(!e)throw new Error('Missing element '+${quote(selector)});e.scrollIntoView({block:'center',inline:'nearest'});const r=e.getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height};})()`);
  if (frame) { const offset = await rect(page, '.plugin-view iframe'); dimensions.x += offset.x; dimensions.y += offset.y; }
  assert.ok(dimensions.width > 0 && dimensions.height > 0, 'Element has no hit area: ' + selector);
  return dimensions;
}
async function click(page, selector, frame) {
  const area = await rect(page, selector, frame);
  const point = { x: area.x + area.width / 2, y: area.y + area.height / 2 };
  await page.call('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
  await page.call('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
  await page.call('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
  await delay(40);
}
async function clickLabel(page, text) {
  const area = await page.evaluate(`(()=>{const element=[...document.querySelectorAll('.plugin-consent label')].find(item=>item.textContent.includes(${quote(text)}));if(!element)throw new Error('Missing label '+${quote(text)});element.scrollIntoView({block:'center'});const r=element.getBoundingClientRect();return{x:r.x,y:r.y,width:r.width,height:r.height};})()`);
  const point = { x: area.x + area.width / 2, y: area.y + area.height / 2 };
  await page.call('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
  await page.call('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
  await page.call('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
  await delay(40);
}
async function clickButtonContaining(page, text) {
  const area = await page.evaluate(`(()=>{const element=[...document.querySelectorAll('button')].find(item=>item.textContent.includes(${quote(text)}));if(!element)throw new Error('Missing button '+${quote(text)});element.scrollIntoView({block:'center'});element.setAttribute('data-native-verification','target');const r=element.getBoundingClientRect();return{x:r.x,y:r.y,width:r.width,height:r.height};})()`);
  const point = { x: area.x + area.width / 2, y: area.y + area.height / 2 };
  await page.call('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
  await page.call('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
  await page.call('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
  await delay(40);
}
async function type(page, selector, value, frame) {
  await click(page, selector, frame);
  await page.call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 });
  await page.call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 });
  await page.call('Input.insertText', { text: value });
  assert.equal(await (frame || page).evaluate(`document.querySelector(${quote(selector)}).value`), value, 'Text input missed the actual field');
}
async function chooseSession(page) {
  // A real select event goes through React's controlled field; buttons/input
  // hit-testing remains physical CDP input throughout this harness.
  await page.evaluate(`(()=>{const s=document.querySelector('[role=dialog] select');s.value='session';s.dispatchEvent(new Event('change',{bubbles:true}));})()`);
}
async function answerDialog(page, expected, accept = true) {
  const dialog = await waitFor(() => page.dialog, 'Expected actual JavaScript confirmation was not shown');
  assert.match(dialog.message, expected);
  page.dialog = null;
  await page.call('Page.handleJavaScriptDialog', { accept });
}
async function beginRpc(page, frame, method, params) {
  await type(page, '#method', method, frame); await type(page, '#params', JSON.stringify(params), frame);
  await click(page, '#call', frame);
}
async function rpcResult(frame) {
  return waitFor(async () => {
    const value = await frame.evaluate('document.querySelector("#result").textContent');
    return value && value !== 'pending' ? JSON.parse(value) : null;
  }, 'SDK RPC did not settle');
}
async function rpc(page, frame, method, params = {}) { await beginRpc(page, frame, method, params); return rpcResult(frame); }
async function grant(page, frame, permission, scope, configure) {
  await beginRpc(page, frame, 'permissions.request', { permission, scope, lifetime: 'session' });
  await waitFor(() => page.evaluate('!!document.querySelector("[role=dialog]")'), 'Host consent modal was not shown for ' + permission);
  assert.match(await page.evaluate('document.querySelector("[role=dialog]").textContent'), /Qtools 权限授权/);
  assert.match(await page.evaluate('document.querySelector(".plugin-consent-identity").textContent'), /dev\.qtools\.native-verification.*版本 \d+\.\d+\.\d+包 SHA-256：[a-f0-9]{64}/);
  await chooseSession(page);
  if (configure) await configure();
  await page.screenshot('grant-' + permission.replaceAll('.', '-'));
  const clicked = click(page, '[role=dialog] button[type=submit]');
  if (permission === 'process.execute') await answerDialog(page, /SHA-256：[a-f0-9]{64}/);
  await clicked;
  const result = await rpcResult(frame); assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.result.permission, permission); assert.equal(result.result.lifetime, 'session');
  return result.result;
}

async function selectNativeFile(processId, filePath) {
  const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(workspace, 'scripts/select-native-test-file.ps1'), '-ApplicationProcessId', String(processId), ...(filePath ? ['-FilePath', filePath] : ['-Cancel'])];
  await new Promise((resolve, reject) => {
    const helper = spawn('powershell.exe', args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    helper.stdout.on('data', chunk => { output += chunk; }); helper.stderr.on('data', chunk => { output += chunk; });
    helper.on('error', reject);
    helper.on('exit', code => code === 0 ? resolve() : reject(new Error('Native file selection failed: ' + output)));
  });
}

// Retains a materialized clipboard copy in one STA process. Nothing private is
// written to disk or test artifacts. An unknown/delayed clipboard format makes
// the write tests skip, rather than discarding the user's clipboard contents.
async function preserveClipboard() {
  const script = path.join(runRoot, 'preserve-clipboard.ps1');
  fs.writeFileSync(script, `Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$saved = New-Object System.Windows.Forms.DataObject
$clones = New-Object System.Collections.Generic.List[System.IDisposable]
$original = [System.Windows.Forms.Clipboard]::GetDataObject()
$safe = $true
$empty = $null -eq $original
$changed = $false
try {
  if (!$empty) {
    foreach ($format in $original.GetFormats($false)) {
      try {
        $value = $original.GetData($format, $false)
        if ($null -eq $value) { $safe = $false; break }
        if ($value -is [string] -or $value -is [ValueType]) { $copy = $value }
        elseif ($value -is [byte[]] -or $value -is [string[]]) { $copy = $value.Clone() }
        elseif ($value -is [System.Drawing.Image]) {
          if ([long]$value.Width * $value.Height -gt 16000000) { $safe = $false; break }
          $copy = $value.Clone(); $clones.Add($copy)
        }
        elseif ($value -is [System.IO.Stream] -and $value.CanRead -and $value.CanSeek) {
          if ($value.Length -gt 67108864) { $safe = $false; break }
          $position = $value.Position; $value.Position = 0
          $copy = New-Object System.IO.MemoryStream; $value.CopyTo($copy)
          $copy.Position = 0; $value.Position = $position; $clones.Add($copy)
        }
        elseif ($value -is [System.Collections.Specialized.StringCollection]) {
          $copy = New-Object System.Collections.Specialized.StringCollection
          $copy.AddRange([string[]]$value)
        }
        else { $safe = $false; break }
        $saved.SetData($format, $false, $copy)
      }
      catch { $safe = $false; break }
    }
  }
  [Console]::WriteLine((@{ ready = $true; canWrite = $safe } | ConvertTo-Json -Compress))
  while ($null -ne ($command = [Console]::ReadLine())) {
    if ($command -eq 'prepare') {
      if (!$safe) { throw 'Clipboard contains a format that cannot be safely preserved.' }
      $changed = $true
      [Console]::WriteLine('{"prepared":true}')
    }
    elseif ($command -eq 'restore') { break }
  }
}
finally {
  if ($changed) {
    if ($empty) { [System.Windows.Forms.Clipboard]::Clear() }
    else { [System.Windows.Forms.Clipboard]::SetDataObject($saved, $true, 10, 100) }
  }
  foreach ($clone in $clones) { $clone.Dispose() }
  [Console]::WriteLine('{"restored":true}')
}
`);
  const helper = spawn('powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', script], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const messages = []; let failure = ''; let finished = false;
  readline.createInterface({ input: helper.stdout }).on('line', line => { try { messages.push(JSON.parse(line)); } catch { /* Ignore PowerShell initialization output. */ } });
  helper.stderr.on('data', chunk => { failure += chunk.toString(); });
  helper.on('error', error => { failure = error.message; finished = true; });
  helper.on('exit', () => { finished = true; });
  const message = key => waitFor(() => {
    const item = messages.find(value => value[key]);
    if (item) return item;
    if (finished) throw new Error('Clipboard preservation helper stopped: ' + failure);
    return null;
  }, 'Clipboard preservation helper did not report ' + key, 15000);
  const ready = await message('ready');
  let restored = false;
  return {
    canWrite: ready.canWrite,
    prepare: async () => { helper.stdin.write('prepare\n'); await message('prepared'); },
    restore: async () => {
      if (restored) return;
      helper.stdin.end('restore\n'); await message('restored'); restored = true;
    },
  };
}

function tinyPng() {
  const crc32 = bytes => {
    let value = 0xffffffff;
    for (const byte of bytes) { value ^= byte; for (let bit = 0; bit < 8; bit++) value = value >>> 1 ^ (value & 1 ? 0xedb88320 : 0); }
    return (value ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, bytes) => {
    const body = Buffer.concat([Buffer.from(type), bytes]);
    const length = Buffer.alloc(4); length.writeUInt32BE(bytes.length);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13); header.writeUInt32BE(1, 0); header.writeUInt32BE(1, 4); header[8] = 8; header[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', zlib.deflateSync(Buffer.from([0, 32, 96, 160, 255]))), chunk('IEND', Buffer.alloc(0))]);
}

function createFixture() {
  const project = path.join(runRoot, 'fixture'); const source = path.join(project, 'src');
  fs.mkdirSync(source, { recursive: true }); fs.mkdirSync(resources, { recursive: true }); fs.mkdirSync(dataDirectory, { recursive: true }); fs.mkdirSync(cacheDirectory, { recursive: true }); fs.mkdirSync(artifacts, { recursive: true });
  fs.writeFileSync(path.join(resources, 'original.txt'), 'native fixture original');
  fs.writeFileSync(path.join(resources, 'selected.png'), tinyPng());
  const permissions = ['storage', 'ui.notify', 'context.files.selected', 'context.image', 'network.request', 'network.private', 'fs.read', 'fs.write', 'fs.delete', 'process.execute', 'clipboard.readText', 'clipboard.writeText', 'clipboard.readImage', 'clipboard.writeImage'];
  fs.writeFileSync(path.join(project, 'manifest.json'), JSON.stringify({ manifestVersion: 2, id: pluginId, version: '1.0.0', name: '插件平台原生验收', publisher: 'Qtools test fixture', engines: { qtools: '>=0.2.0, <1.0.0' }, entry: 'dist/index.html', contributes: { commands: [{ id: 'verify', title: '插件平台验收', keywords: ['platformverify'] }] }, permissions: permissions.map(id => ({ id, reason: '原生隔离环境中验证此能力的授权和执行结果' })) }, null, 2));
  fs.copyFileSync(path.join(workspace, 'packages/plugin-sdk/runtime.js'), path.join(source, 'sdk.js'));
  fs.writeFileSync(path.join(source, 'index.html'), '<!doctype html><html><head><meta charset="UTF-8"><link rel="stylesheet" href="./fixture.css"><script defer src="./sdk.js"></script><script defer src="./fixture.js"></script></head><body><div id="ready">loading</div><label>method<input id="method"></label><label>params<textarea id="params">{}</textarea></label><button id="call">Request</button><output id="result"></output><label>note<input id="note"></label><button id="increment">Increment</button><span id="count">0</span><button id="diagnostic">Diagnostic</button><pre id="events"></pre></body></html>');
  fs.writeFileSync(path.join(source, 'fixture.css'), 'body{margin:12px;font:12px Segoe UI,sans-serif;background:#fff;color:#222}label{display:block;margin:6px 0}input,textarea{display:block;width:92%;padding:6px;font:12px Consolas}textarea{height:56px}button{padding:7px 14px;margin:3px}output{display:block;white-space:pre-wrap;word-break:break-all;max-height:130px;overflow:auto;background:#eee}#events{max-height:55px;overflow:auto;font-size:9px}');
  fs.writeFileSync(path.join(source, 'fixture.js'), `'use strict';
const qtools=QtoolsPlugin.createQtools({protocol:'qtools.plugin/2',timeoutMs:120000});
let count=0;let events=[];
const render=()=>{document.querySelector('#count').textContent=String(count);document.querySelector('#events').textContent=JSON.stringify(events);};
qtools.state.register({version:1,snapshot:()=>({count,note:document.querySelector('#note').value,events}),restore:state=>{count=state.count;events=state.events;document.querySelector('#note').value=state.note;render();}});
for(const event of ['host.activate','host.context','host.themeChanged','host.suspend','host.resume','host.permissionsChanged'])qtools.on(event,payload=>{events.push({event,payload});if(events.length>40)events.shift();render();});
qtools.ready().then(()=>document.querySelector('#ready').textContent='ready');
document.querySelector('#call').addEventListener('click',async()=>{const output=document.querySelector('#result');output.textContent='pending';try{const result=await qtools.request(document.querySelector('#method').value,JSON.parse(document.querySelector('#params').value));output.textContent=JSON.stringify({ok:true,result});}catch(error){output.textContent=JSON.stringify({ok:false,error:{code:error.code,message:error.message}});}});
document.querySelector('#increment').addEventListener('click',()=>{count++;render();});
document.querySelector('#diagnostic').addEventListener('click',()=>{console.warn('private diagnostic body must never be stored');setTimeout(()=>{throw new TypeError('private exception token must never be stored');},0);});
`);
  const output = path.join(project, 'fixture.qplugin');
  execFileSync(process.execPath, [path.join(workspace, 'tools/qtools-plugin/bin/qtools-plugin.mjs'), 'pack', project, '--out', output], { cwd: workspace, windowsHide: true, stdio: 'pipe' });
  return output;
}

function variantPackage(version, data, marker) {
  const project = path.join(runRoot, 'fixture');
  const manifestPath = path.join(project, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  manifest.version = version; manifest.data = data;
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  fs.appendFileSync(path.join(project, 'src/fixture.js'), '\n// ' + marker + '\n');
  const output = path.join(project, marker + '.qplugin');
  execFileSync(process.execPath, [path.join(workspace, 'tools/qtools-plugin/bin/qtools-plugin.mjs'), 'pack', project, '--out', output], { cwd: workspace, windowsHide: true, stdio: 'pipe' });
  return fs.readFileSync(output).toString('base64');
}

async function main() {
  assert.ok(fs.existsSync(executable), 'Build the debug desktop application first: ' + executable);
  await freePort(); const packagePath = createFixture();
  let requests = 0; let slowRequested = false; let slowClosed = false;
  const server = http.createServer((request, response) => {
    requests++;
    if (request.url === '/slow') { slowRequested = true; response.on('close', () => { slowClosed = true; }); return; }
    response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify({ fixture: 'qtools-network', method: request.method }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const networkPort = server.address().port; const origin = 'http://127.0.0.1:' + networkPort;
  const isProduction = process.env.QTOOLS_TEST_PRODUCTION === '1';
  const child = spawn(executable, [], { cwd: workspace, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env,
    QTOOLS_DATA_DIR: dataDirectory, QTOOLS_CACHE_DIR: cacheDirectory,
    WEBVIEW2_USER_DATA_FOLDER: path.join(runRoot, 'profile'), WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port} --remote-debugging-address=127.0.0.1` } });
  const log = fs.createWriteStream(path.join(artifacts, 'native.log')); child.stdout.pipe(log); child.stderr.pipe(log);
  const connections = []; let mainPage; let clipboard; let crossVolumeFile;
  try {
    mainPage = await pageMatching(target => (isProduction
      ? /^(https?|tauri):\/\//.test(target.url) && !target.url.includes('?')
      : target.url.includes(':1420/') && !target.url.includes('?'))); connections.push(mainPage);
    console.log('Native WebView target:', JSON.stringify(mainPage.target));
    assert.equal(child.exitCode, null, 'Test instance exited; refusing to touch an existing application');
    await waitFor(() => fs.existsSync(path.join(dataDirectory, 'qtools.db')), 'Test instance did not create its isolated database');
    await waitFor(() => mainPage.evaluate('!!document.querySelector(".search-input")'), 'Launcher did not mount');
    const bootstrap = await mainPage.invoke('bootstrap');
    await mainPage.invoke('save_preferences', { preferences: { ...bootstrap.preferences, hideOnBlur: false } });
    assert.deepEqual(await mainPage.invoke('list_plugins'), []);
    const packageBase64 = fs.readFileSync(packagePath).toString('base64');
    const inspected = await mainPage.invoke('inspect_plugin', { packageBase64 });
    await mainPage.invoke('install_plugin', { packageBase64, expectedHash: inspected.packageHash, grantedPermissions: [] });
    await type(mainPage, '.search-input', 'platformverify');
    await waitFor(() => mainPage.evaluate('[...document.querySelectorAll(".app-card")].some(button=>button.textContent.includes("插件平台验收"))'), 'Plugin command not indexed');
    const commandSelector = await mainPage.evaluate('(()=>{const buttons=[...document.querySelectorAll(".app-card")];return ".app-grid>li:nth-child("+(buttons.findIndex(button=>button.textContent.includes("插件平台验收"))+1)+") .app-card";})()');
    await click(mainPage, commandSelector); let frame = await readyPlugin(mainPage);
    const sessionId = frame.sessionId;
    const capabilities = await rpc(mainPage, frame, 'plugin.capabilities'); assert.equal(capabilities.ok, true); assert.equal(capabilities.result.protocol, 'qtools.plugin/2');
    pass('CLI-packed manifest v2 installs, indexes, and activates with the shipped SDK in a sandboxed WebView2');

    const denied = await rpc(mainPage, frame, 'fs.read', { path: path.join(resources, 'original.txt') }); assert.equal(denied.ok, false); assert.equal(denied.error.code, 'E_PERMISSION_DENIED');
    await beginRpc(mainPage, frame, 'permissions.request', { permission: 'storage', scope: {} });
    await waitFor(() => mainPage.evaluate('!!document.querySelector("[role=dialog]")'), 'Deny consent modal missing');
    await click(mainPage, '[role=dialog] footer button:first-child');
    assert.equal((await rpcResult(frame)).error.code, 'E_PERMISSION_DENIED');
    assert.deepEqual(await mainPage.invoke('list_plugin_grants', { pluginId }), []);
    pass('Unapproved APIs fail; rejecting host consent creates no grant');

    await beginRpc(mainPage, frame, 'context.selectFiles', {});
    await selectNativeFile(child.pid);
    assert.deepEqual(await rpcResult(frame), { ok: true, result: null });
    assert.equal(await frame.evaluate('JSON.parse(document.querySelector("#events").textContent).filter(item=>item.event==="host.context"&&item.payload!=null).length'), 0);
    await clickButtonContaining(mainPage, '添加文件');
    await selectNativeFile(child.pid, path.join(resources, 'original.txt'));
    const selectedContext = await waitFor(() => frame.evaluate('JSON.parse(document.querySelector("#events").textContent).find(item=>item.event==="host.context"&&item.payload?.kind==="files")?.payload'), 'Selected file context event missing');
    assert.equal(selectedContext.items[0].name, 'original.txt');
    const selectedChunk = await rpc(mainPage, frame, 'context.readFile', { ref: selectedContext.items[0].ref });
    assert.equal(selectedChunk.ok, true, JSON.stringify(selectedChunk));
    assert.equal(Buffer.from(selectedChunk.result.dataBase64, 'base64').toString(), 'native fixture original');
    await beginRpc(mainPage, frame, 'context.selectImage', {});
    await selectNativeFile(child.pid, path.join(resources, 'selected.png'));
    const selectedImage = await rpcResult(frame); assert.equal(selectedImage.ok, true, JSON.stringify(selectedImage));
    assert.equal(selectedImage.result.items[0].mimeType, 'image/png');
    const selectedImageBytes = await rpc(mainPage, frame, 'context.readFile', { ref: selectedImage.result.items[0].ref });
    assert.equal(selectedImageBytes.ok, true, JSON.stringify(selectedImageBytes));
    assert.deepEqual(Buffer.from(selectedImageBytes.result.dataBase64, 'base64'), tinyPng());
    await mainPage.screenshot('selected-context');
    pass('Native file/image dialogs send context only after explicit selection; cancellation sends no content and selected references return exact bytes');

    const writeGrant = await grant(mainPage, frame, 'fs.write', { kind: 'paths', paths: [resources] }, async () => click(mainPage, '[role=dialog] input[type=checkbox]'));
    const readGrant = await grant(mainPage, frame, 'fs.read', { kind: 'paths', paths: [resources] }, async () => click(mainPage, '[role=dialog] input[type=checkbox]'));
    assert.equal(writeGrant.scope.recursive, true);
    const writtenPath = path.join(resources, 'written.txt'); const text = '真实 WebView2 文件写入🙂';
    const written = await rpc(mainPage, frame, 'fs.write', { path: writtenPath, data: text }); assert.equal(written.ok, true, JSON.stringify(written));
    assert.equal(fs.readFileSync(writtenPath, 'utf8'), text);
    const read = await rpc(mainPage, frame, 'fs.read', { path: writtenPath }); assert.equal(read.result.data, text);
    const outside = path.join(runRoot, 'outside.txt'); fs.writeFileSync(outside, 'out of scope');
    const outOfScope = await rpc(mainPage, frame, 'fs.read', { path: outside }); assert.equal(outOfScope.ok, false);
    pass('Host-approved directory grants permit real read/write and deny files outside the chosen scope');

    await mainPage.invoke('revoke_plugin_grant', { grantId: writeGrant.grantId });
    await mainPage.invoke('revoke_plugin_grant', { grantId: readGrant.grantId });
    const allFilesWrite = await grant(mainPage, frame, 'fs.write', { kind: 'all-user-accessible' }, async () => clickLabel(mainPage, '高级：当前用户可访问的所有本机文件'));
    const allFilesRead = await grant(mainPage, frame, 'fs.read', { kind: 'all-user-accessible' }, async () => clickLabel(mainPage, '高级：当前用户可访问的所有本机文件'));
    assert.equal(allFilesWrite.scope.kind, 'all-user-accessible');
    assert.equal(allFilesRead.scope.kind, 'all-user-accessible');
    crossVolumeFile = path.join(os.tmpdir(), 'qtools-plugin-cross-volume-' + stamp + '.txt');
    const crossVolumeText = '跨本机磁盘读写验收🙂';
    assert.notEqual(path.parse(crossVolumeFile).root.toLowerCase(), path.parse(writtenPath).root.toLowerCase(), 'Cross-volume fixture must use distinct Windows drives');
    const broadWriteC = await rpc(mainPage, frame, 'fs.write', { path: crossVolumeFile, data: crossVolumeText }); assert.equal(broadWriteC.ok, true, JSON.stringify(broadWriteC));
    const broadWriteD = await rpc(mainPage, frame, 'fs.write', { path: outside, data: crossVolumeText }); assert.equal(broadWriteD.ok, true, JSON.stringify(broadWriteD));
    assert.equal(fs.readFileSync(crossVolumeFile, 'utf8'), crossVolumeText);
    assert.equal(fs.readFileSync(outside, 'utf8'), crossVolumeText);
    assert.equal((await rpc(mainPage, frame, 'fs.read', { path: crossVolumeFile })).result.data, crossVolumeText);
    assert.equal((await rpc(mainPage, frame, 'fs.read', { path: outside })).result.data, crossVolumeText);
    pass('The explicit all-user-accessible grant reads and writes user files on both C: and D:');

    await grant(mainPage, frame, 'network.request', { kind: 'origins', origins: [origin], methods: ['GET'] }, async () => click(mainPage, '[role=dialog] input[type=checkbox]'));
    const privateDenied = await rpc(mainPage, frame, 'network.request', { url: origin + '/fixture' }); assert.equal(privateDenied.ok, false); assert.equal(requests, 0);
    await grant(mainPage, frame, 'network.private', { hosts: ['127.0.0.1'], ports: [networkPort] });
    const network = await rpc(mainPage, frame, 'network.request', { url: origin + '/fixture' }); assert.equal(network.ok, true, JSON.stringify(network)); assert.equal(JSON.parse(network.result.data).fixture, 'qtools-network'); assert.equal(requests, 1);
    pass('Real HTTP requires both an origin/method grant and a separate loopback/port grant');

    await beginRpc(mainPage, frame, 'network.request', { url: origin + '/slow', taskId: 'suspension-network', timeoutMs: 60000 });
    await waitFor(async () => slowRequested && (await mainPage.invoke('plugin_diagnostics', { pluginId })).tasks.some(task => task.method === 'network.request'), 'Slow HTTP task did not begin');
    await mainPage.invoke('hide_main');
    await waitFor(() => frame.evaluate('JSON.parse(document.querySelector("#events").textContent).some(item=>item.event==="host.suspend")'), 'Hidden-window suspension event missing');
    const interrupted = await rpcResult(frame); assert.equal(interrupted.ok, false); assert.ok(['E_CANCELLED', 'E_SUSPENDED'].includes(interrupted.error.code), JSON.stringify(interrupted));
    await waitFor(async () => slowClosed && (await mainPage.invoke('plugin_diagnostics', { pluginId })).tasks.length === 0, 'Suspension did not stop the real network connection/task');
    const suspendedRead = await rpc(mainPage, frame, 'fs.read', { path: writtenPath }); assert.equal(suspendedRead.ok, false); assert.equal(suspendedRead.error.code, 'E_SUSPENDED');
    await mainPage.invoke('show_main');
    await waitFor(() => frame.evaluate('JSON.parse(document.querySelector("#events").textContent).some(item=>item.event==="host.resume")'), 'Shown-window resume event missing');
    assert.equal((await rpc(mainPage, frame, 'fs.read', { path: writtenPath })).result.data, text);
    pass('Hiding the real window stops active HTTP work, blocks new calls, and resumes with existing session grants');

    const clipboardDenied = await rpc(mainPage, frame, 'clipboard.readText'); assert.equal(clipboardDenied.ok, false); assert.equal(clipboardDenied.error.code, 'E_PERMISSION_DENIED');
    clipboard = await preserveClipboard();
    if (clipboard.canWrite) {
      for (const permission of ['clipboard.readText', 'clipboard.writeText', 'clipboard.readImage', 'clipboard.writeImage']) await grant(mainPage, frame, permission, {});
      await clipboard.prepare();
      const clipboardText = 'Qtools clipboard native verification 🙂';
      const writtenClipboard = await rpc(mainPage, frame, 'clipboard.writeText', { text: clipboardText }); assert.equal(writtenClipboard.ok, true, JSON.stringify(writtenClipboard));
      assert.equal((await rpc(mainPage, frame, 'clipboard.readText')).result, clipboardText);
      const writtenImage = await rpc(mainPage, frame, 'clipboard.writeImage', { dataBase64: tinyPng().toString('base64') }); assert.equal(writtenImage.ok, true, JSON.stringify(writtenImage));
      const image = await rpc(mainPage, frame, 'clipboard.readImage'); assert.equal(image.ok, true, JSON.stringify(image)); assert.equal(image.result.source, 'clipboard');
      const reference = image.result.items[0].ref;
      const imageChunk = await rpc(mainPage, frame, 'context.readFile', { ref: reference }); assert.equal(imageChunk.ok, true); assert.equal(imageChunk.result.eof, true);
      assert.equal(Buffer.from(imageChunk.result.dataBase64, 'base64').readUInt32BE(0), 0x89504e47);
      const expiredImage = await rpc(mainPage, frame, 'context.readFile', { ref: reference }); assert.equal(expiredImage.ok, false); assert.equal(expiredImage.error.code, 'E_CONTEXT_EXPIRED');
      await clipboard.restore(); clipboard = null;
      pass('Authorized clipboard text/image round-trips and bounded image references work; the original clipboard is restored');
    } else {
      await clipboard.restore(); clipboard = null;
      skipped.push('Clipboard write round-trip: the original clipboard includes an unsupported preservation format; it was left untouched.');
      console.log('SKIP: ' + skipped.at(-1));
    }

    const nativeExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');
    const nativeArgs = ['/d', '/c', 'echo qtools-platform-native'];
    await grant(mainPage, frame, 'process.execute', { executable: nativeExe, args: nativeArgs }, async () => click(mainPage, '[role=dialog] input[type=checkbox]'));
    await beginRpc(mainPage, frame, 'process.execute', { executable: nativeExe, args: nativeArgs, timeoutMs: 10000 });
    await answerDialog(mainPage, /SHA-256：[a-f0-9]{64}/);
    const native = await rpcResult(frame); assert.equal(native.ok, true, JSON.stringify(native)); assert.match(native.result.stdout, /qtools-platform-native/); assert.equal(native.result.exitCode, 0);
    pass('Trusted native execution shows host-computed executable hash and launches the granted argument array');

    await type(mainPage, '#note', '自定义 JavaScript 状态及编辑内容', frame);
    for (let index = 0; index < 3; index++) await click(mainPage, '#increment', frame);
    await click(mainPage, '.plugin-header .detach-button svg');
    const detached = await pageMatching(target => target.url.includes('pluginSession=' + sessionId)); connections.push(detached);
    let detachedFrame = await readyPlugin(detached);
    assert.equal(await detachedFrame.evaluate('document.querySelector("#count").textContent'), '3');
    assert.equal(await detachedFrame.evaluate('document.querySelector("#note").value'), '自定义 JavaScript 状态及编辑内容');
    await click(detached, '.plugin-header .detach-button svg'); frame = await readyPlugin(mainPage);
    assert.equal(frame.sessionId, sessionId); assert.equal(await frame.evaluate('document.querySelector("#count").textContent'), '3');
    pass('Custom application state restores across real detach/attach windows and preserves session identity');

    await mainPage.invoke('save_preferences', { preferences: { ...bootstrap.preferences, hideOnBlur: false, theme: 'dark' } });
    await waitFor(() => frame.evaluate('JSON.parse(document.querySelector("#events").textContent).some(item=>item.event==="host.themeChanged"&&item.payload.theme==="dark")'), 'Live theme event missing');
    await click(mainPage, '#diagnostic', frame); await delay(100);
    const diagnostic = await mainPage.invoke('plugin_diagnostics', { pluginId });
    assert.ok(diagnostic.audit.some(item => item.method === 'runtime.report'));
    assert.ok(diagnostic.runtime.some(item => item.kind === 'console' && item.metadata.level === 'warn'));
    assert.ok(diagnostic.runtime.some(item => item.kind === 'error'), JSON.stringify(diagnostic.runtime));
    assert.doesNotMatch(JSON.stringify(diagnostic), /private diagnostic body|private exception token|真实 WebView2 文件写入/);
    await mainPage.invoke('revoke_plugin_grant', { grantId: allFilesRead.grantId });
    await waitFor(() => frame.evaluate('JSON.parse(document.querySelector("#events").textContent).some(item=>item.event==="host.permissionsChanged")'), 'Runtime permission event missing');
    const revoked = await rpc(mainPage, frame, 'fs.read', { path: writtenPath }); assert.equal(revoked.ok, false);
    pass('Theme and permission events are live; revoked scopes stop later reads; diagnostics exclude runtime content');

    await mainPage.invoke('open_settings'); const settings = await pageMatching(target => target.url.includes('?settings')); connections.push(settings);
    await waitFor(() => settings.evaluate('!!document.querySelector(".settings-sidebar")'), 'Settings did not mount');
    await click(settings, '.settings-sidebar nav button:nth-child(6)');
    await waitFor(() => settings.evaluate('!!document.querySelector(".plugin-installed-card")'), 'Installed plugin card missing');
    await click(settings, '.plugin-platform-actions button');
    await waitFor(() => settings.evaluate('document.querySelectorAll(".plugin-resource-grant").length>0'), 'Permission center did not show real scope grants');
    assert.match(await settings.evaluate('document.querySelector(".plugin-resource-grants").textContent'), /本次会话/);
    await settings.evaluate('document.querySelector(".plugin-resource-grants").scrollIntoView({block:"start"})');
    await settings.screenshot('permission-center');
    pass('Settings permission center shows the real package-pinned resource scopes and grant lifetimes');

    await clickButtonContaining(settings, '运行诊断与备份');
    await waitFor(() => settings.evaluate('!!document.querySelector("section[aria-label$=运行诊断]")'), 'Plugin runtime diagnostic view did not open');
    const diagnosticView = await settings.evaluate('document.querySelector("section[aria-label$=运行诊断]").textContent');
    assert.match(diagnosticView, /运行事件/);
    assert.match(diagnosticView, /name": "Error"/);
    assert.doesNotMatch(diagnosticView, /private diagnostic body|private exception token|真实 WebView2 文件写入/);
    await settings.screenshot('runtime-diagnostics');
    const downloads = path.join(artifacts, 'downloads'); fs.mkdirSync(downloads, { recursive: true });
    await settings.call('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads });
    await clickButtonContaining(settings, '导出诊断');
    const diagnosticExport = path.join(downloads, pluginId + '-diagnostics.json');
    await waitFor(async () => fs.existsSync(diagnosticExport), 'Diagnostic JSON export was not saved');
    const exportedDiagnostic = JSON.parse(fs.readFileSync(diagnosticExport, 'utf8'));
    assert.ok(exportedDiagnostic.runtime.some(item => item.kind === 'console'));
    assert.doesNotMatch(JSON.stringify(exportedDiagnostic), /private diagnostic body|private exception token|真实 WebView2 文件写入/);
    pass('The settings diagnostic view displays runtime metadata and excludes private content');

    await mainPage.invoke('show_main');
    await waitFor(() => mainPage.evaluate('document.visibilityState === "visible"'), 'Main window did not resume after settings');
    await grant(mainPage, frame, 'storage', {});
    const storedPrefs = await rpc(mainPage, frame, 'storage.set', { key: 'upgrade-prefs', value: { fixture: 'preserve-on-upgrade' } });
    assert.equal(storedPrefs.ok, true, JSON.stringify(storedPrefs));
    await assert.rejects(mainPage.invoke('install_plugin', { packageBase64, expectedHash: inspected.packageHash, grantedPermissions: [] }), /相同版本和内容/);
    const developmentPackage = variantPackage('1.0.0', { version: 1 }, 'development-reinstall');
    const developmentInfo = await mainPage.invoke('inspect_plugin', { packageBase64: developmentPackage });
    const developmentArgs = { packageBase64: developmentPackage, expectedHash: developmentInfo.packageHash, grantedPermissions: [] };
    await assert.rejects(mainPage.invoke('install_plugin', developmentArgs), /开发重装/);
    await mainPage.invoke('install_plugin', { ...developmentArgs, devReinstall: true });
    assert.deepEqual(await mainPage.invoke('list_plugin_grants', { pluginId }), []);
    const incompatiblePackage = variantPackage('2.0.0', { version: 2 }, 'incompatible-data');
    const incompatibleInfo = await mainPage.invoke('inspect_plugin', { packageBase64: incompatiblePackage });
    const incompatibleArgs = { packageBase64: incompatiblePackage, expectedHash: incompatibleInfo.packageHash, grantedPermissions: [] };
    await assert.rejects(mainPage.invoke('install_plugin', incompatibleArgs), /不兼容/);
    assert.equal((await mainPage.invoke('list_plugins'))[0].version, '1.0.0');
    await mainPage.invoke('install_plugin', { ...incompatibleArgs, resetData: true });
    const backup = (await mainPage.invoke('list_plugin_data_backups', { pluginId }))[0]; assert.equal(backup.version, '1.0.0');
    async function activateAgain() {
      // Updating ends the old session. Its view offers an explicit return to
      // search, rather than silently replacing the user's current tool.
      if (await mainPage.evaluate('!!document.querySelector(".plugin-failure button")')) {
        await click(mainPage, '.plugin-failure button');
      }
      await waitFor(() => mainPage.evaluate('!!document.querySelector(".search-input")'), 'Launcher not restored after package update');
      await type(mainPage, '.search-input', 'platformverify');
      await waitFor(() => mainPage.evaluate('!!document.querySelector(".app-card")'), 'Updated plugin not indexed');
      await click(mainPage, '.app-card'); return readyPlugin(mainPage);
    }
    frame = await activateAgain(); await grant(mainPage, frame, 'storage', {});
    const clearedData = await rpc(mainPage, frame, 'storage.get', { key: 'upgrade-prefs' }); assert.equal(clearedData.ok, true); assert.equal(clearedData.result, null);
    await assert.rejects(mainPage.invoke('install_plugin', developmentArgs), /降级/);
    await mainPage.invoke('install_plugin', { ...developmentArgs, allowDowngrade: true });
    await mainPage.invoke('restore_plugin_data_backup', { pluginId, backupId: backup.id });
    frame = await activateAgain(); await grant(mainPage, frame, 'storage', {});
    const restoredData = await rpc(mainPage, frame, 'storage.get', { key: 'upgrade-prefs' }); assert.equal(restoredData.ok, true); assert.deepEqual(restoredData.result, { fixture: 'preserve-on-upgrade' });
    pass('Real installs reject identical/changed same-version packages and incompatible data; explicit reinstall/reset/downgrade revoke old authority and preserve restorable backups');

    fs.writeFileSync(path.join(artifacts, 'result.json'), JSON.stringify({ passed: true, executable, executableSha256: crypto.createHash('sha256').update(fs.readFileSync(executable)).digest('hex'), runRoot, pid: child.pid, testedAt: new Date().toISOString(), checks, skipped }, null, 2));
    console.log('Native plugin platform verification passed: ' + artifacts);
  } catch (error) {
    for (let index = 0; index < connections.length; index++) await connections[index].screenshot('failure-' + index).catch(() => {});
    const pageState = mainPage ? await mainPage.evaluate('JSON.stringify({url:location.href,title:document.title,text:document.body?.innerText?.slice(0,3000)})').catch(details => 'inspection failed: ' + details.message) : 'main page not connected';
    const frameState = mainPage ? await pluginFrame(mainPage).then(frame => frame.evaluate('document.body.innerText')).catch(() => 'unavailable') : 'unavailable';
    fs.writeFileSync(path.join(artifacts, 'failure.txt'), error.stack + '\n\nWebView state: ' + pageState + '\n\nFrame: ' + frameState);
    if (process.env.QTOOLS_VERIFY_DEBUG_FAILURE === '1') {
      console.error('Failure inspection: owned PID ' + child.pid + ', profile ' + runRoot + '; send a newline to finish cleanup.');
      await new Promise(resolve => process.stdin.once('data', resolve));
    }
    throw error;
  } finally {
    if (clipboard) await clipboard.restore();
    if (mainPage && child.exitCode === null) await mainPage.invoke('quit').catch(() => {});
    await delay(250); connections.forEach(page => page.close());
    if (child.exitCode === null) child.kill();
    if (crossVolumeFile && path.dirname(path.resolve(crossVolumeFile)).toLowerCase() === path.resolve(os.tmpdir()).toLowerCase() && path.basename(crossVolumeFile).startsWith('qtools-plugin-cross-volume-')) fs.rmSync(crossVolumeFile, { force: true });
    log.end(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  }
}
main().catch(error => { console.error(error.stack); process.exitCode = 1; });
