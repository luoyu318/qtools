'use strict';
// Focused desktop acceptance for the Qtools v3 plugin runtime.  All files,
// database state, WebView profile, and processes live under a fresh run root.
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const net = require('node:net');
const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const workspace = path.resolve(__dirname, '..');
const executable = process.env.QTOOLS_TEST_EXE || path.join(workspace, 'src-tauri/target/debug/qtools.exe');
const port = Number(process.env.QTOOLS_DEBUG_PORT || 9371);
const stamp = Date.now();
const runRoot = path.join(workspace, '.test-data', 'plugin-runtime-' + stamp);
const artifacts = path.join(workspace, 'test-artifacts', 'plugin-runtime-' + stamp);
const quote = JSON.stringify;
const checks = [];
const pass = name => { checks.push(name); console.log('PASS: ' + name); };
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(check, message, timeout = 20000) {
  const started = Date.now(); let last;
  while (Date.now() - started < timeout) {
    try { const value = await check(); if (value) return value; } catch (error) { last = error; }
    await delay(80);
  }
  throw new Error(message + (last ? ': ' + last.message : ''));
}
async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  await new Promise(resolve => server.close(resolve));
}
async function targets() { return (await fetch(`http://127.0.0.1:${port}/json/list`)).json(); }
async function connect(target) {
  const socket = new WebSocket(target.webSocketDebuggerUrl); await new Promise((resolve, reject) => { socket.addEventListener('open', resolve, { once: true }); socket.addEventListener('error', reject, { once: true }); });
  const pending = new Map(); let seq = 0;
  socket.addEventListener('message', event => { const value = JSON.parse(String(event.data)); const item = pending.get(value.id); if (!item) return; pending.delete(value.id); clearTimeout(item.timer); value.error ? item.reject(new Error(value.error.message)) : item.resolve(value.result); });
  const call = (method, params = {}) => new Promise((resolve, reject) => { const id = ++seq; const timer = setTimeout(() => { pending.delete(id); reject(new Error('CDP timeout: ' + method)); }, 20000); pending.set(id, { resolve, reject, timer }); socket.send(JSON.stringify({ id, method, params })); });
  const evaluate = async (expression, contextId) => { const value = await call('Runtime.evaluate', { expression, ...(contextId ? { contextId } : {}), awaitPromise: true, returnByValue: true, userGesture: true }); if (value.exceptionDetails) throw new Error(JSON.stringify(value.exceptionDetails)); return value.result.value; };
  await call('Page.enable'); await call('Runtime.enable');
  return { target, call, evaluate, close: () => socket.close() };
}
async function pageMatching(predicate) { return connect(await waitFor(async () => (await targets()).find(item => item.type === 'page' && predicate(item)), 'WebView page did not appear')); }
async function frameFor(page) {
  const source = await page.evaluate('document.querySelector(".plugin-view iframe")?.src');
  const tree = await page.call('Page.getFrameTree');
  const flat = root => [root, ...(root.childFrames || []).flatMap(flat)];
  const child = flat(tree.frameTree).find(item => item.frame.url === source);
  if (child) { const world = await page.call('Page.createIsolatedWorld', { frameId: child.frame.id, worldName: 'qtools-runtime-acceptance' }); return { evaluate: expression => page.evaluate(expression, world.executionContextId), sessionId: new URL(source).pathname.split('/')[1] }; }
  const target = await waitFor(async () => (await targets()).find(item => item.url === source), 'Plugin iframe target did not appear');
  const connection = await connect(target); return { evaluate: connection.evaluate, sessionId: new URL(source).pathname.split('/')[1], close: connection.close };
}
async function rect(page, selector, frame) { const box = await (frame || page).evaluate(`(()=>{const e=document.querySelector(${quote(selector)});if(!e)throw new Error('missing '+${quote(selector)});e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();return{x:r.x,y:r.y,width:r.width,height:r.height};})()`); if (frame) { const outer = await rect(page, '.plugin-view iframe'); box.x += outer.x; box.y += outer.y; } return box; }
async function click(page, selector, frame) { const box = await rect(page, selector, frame); const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 }; await page.call('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point }); await page.call('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point }); await page.call('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point }); await delay(60); }
async function type(page, selector, value) { const box = await rect(page, selector); const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 }; await page.call('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point }); await page.call('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point }); await page.call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 }); await page.call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 }); await page.call('Input.insertText', { text: value }); }
async function readyPlugin(page) { await waitFor(() => page.evaluate('!!document.querySelector(".plugin-view iframe") && !document.querySelector(".plugin-loading")'), 'Plugin UI did not load'); const frame = await frameFor(page); await waitFor(() => frame.evaluate('document.body?.dataset.ready === "true"'), 'Plugin SDK did not report ready'); return frame; }
function createFixture() {
  const project = path.join(runRoot, 'fixture'); const source = path.join(project, 'src'); const backend = path.join(project, 'backend'); fs.mkdirSync(source, { recursive: true }); fs.mkdirSync(backend, { recursive: true });
  const runtime = fs.readFileSync(path.join(workspace, 'packages/plugin-sdk/runtime.js'), 'utf8'); fs.writeFileSync(path.join(source, 'qtools-sdk.js'), runtime);
  const manifest = { manifestVersion: 3, id: 'dev.example.runtime-acceptance', version: '1.0.0', name: 'Node Runtime Acceptance', description: 'Qtools v3 runtime acceptance fixture.', publisher: 'Qtools test', engines: { qtools: '>=0.4.0, <1.0.0', node: '>=24.0.0, <25.0.0' }, entry: 'dist/index.html', backend: 'backend/index.mjs', lifecycle: 'on-demand', capabilities: [{ id: 'storage', reason: 'Store test state' }], contributes: { commands: [{ id: 'main', title: 'Node Runtime Acceptance', keywords: ['runtime-acceptance'] }] }, data: { version: 1, compatibleVersions: [] } };
  fs.writeFileSync(path.join(project, 'manifest.json'), JSON.stringify(manifest, null, 2));
  const sdkDirectory = path.join(project, 'node_modules', '@qtools', 'plugin-sdk'); fs.mkdirSync(sdkDirectory, { recursive: true });
  for (const name of ['package.json', 'index.js', 'index.d.ts', 'runtime.js', 'node.js', 'node.cjs', 'node.d.ts']) fs.copyFileSync(path.join(workspace, 'packages/plugin-sdk', name), path.join(sdkDirectory, name));
  fs.writeFileSync(path.join(project, 'package.json'), JSON.stringify({ name: 'runtime-acceptance', private: true, type: 'module', dependencies: { '@qtools/plugin-sdk': '0.4.0' }, scripts: { build: 'qtools-plugin build .', pack: 'qtools-plugin pack .' } }, null, 2));
  fs.writeFileSync(path.join(source, 'index.html'), '<!doctype html><html><body data-ready="false"><h1>Node Runtime Acceptance</h1><output id="result"></output><script src="./qtools-sdk.js"></script><script src="./plugin.js"></script></body></html>');
  fs.writeFileSync(path.join(source, 'plugin.js'), `const q=QtoolsPlugin.createQtools({protocol:'qtools.plugin/3'});window.__qtoolsTest=q;q.ready().then(async a=>{document.body.dataset.ready='true';document.querySelector('#result').textContent=JSON.stringify(await q.backend.invoke('echo',{query:a.query}));});`);
  fs.writeFileSync(path.join(backend, 'index.mjs'), `import { qtools as q } from '@qtools/plugin-sdk/node';import fs from 'node:fs/promises';import {spawn} from 'node:child_process';import path from 'node:path';q.backend.handle('trayTest',async()=>{const state=await q.tray.create({tooltip:'Node tray',menu:[{id:'refresh',label:'Refresh',type:'event'}]});return q.tray.update({revision:state.revision,tooltip:'Node tray updated'})});q.backend.handle('echo',p=>({echo:p.query||'',node:q.runtime.nodeVersion,activation:q.activation?.invocation||''}));q.backend.handle('write',async({text='ok'}={})=>{const file=path.join(q.runtime.dataPath,'acceptance.txt');await fs.writeFile(file,text);return {file,text};});q.backend.handle('child',async()=>{const child=spawn(process.execPath,['-e','process.stdout.write("child-ok")'],{windowsHide:true});let out='';child.stdout.on('data',b=>out+=b);const [code]=await new Promise(r=>child.on('exit',(...a)=>r(a)));return {code,stdout:out};});q.backend.handle('crash',()=>{setImmediate(()=>process.exit(37));return {scheduled:true};});q.lifecycle.onStop(()=>fs.appendFile(path.join(q.runtime.dataPath,'stopped.txt'),'stopped'));
`);
  return project;
}
function pack(project) { const output = path.join(runRoot, 'fixture.qplugin'); execFileSync(process.execPath, [path.join(workspace, 'tools/qtools-plugin/bin/qtools-plugin.mjs'), 'pack', project, '--out', output], { cwd: workspace, windowsHide: true, stdio: 'pipe' }); return output; }
async function main() {
  assert.ok(fs.existsSync(executable), 'Desktop debug executable missing; run npm run desktop:build -- --debug --no-bundle'); await freePort(); fs.mkdirSync(artifacts, { recursive: true }); fs.mkdirSync(runRoot, { recursive: true }); const packagePath = pack(createFixture());
  const child = spawn(executable, [], { cwd: workspace, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, QTOOLS_DATA_DIR: path.join(runRoot, 'data'), QTOOLS_CACHE_DIR: path.join(runRoot, 'cache'), WEBVIEW2_USER_DATA_FOLDER: path.join(runRoot, 'profile'), WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port} --remote-debugging-address=127.0.0.1` } });
  const log = fs.createWriteStream(path.join(artifacts, 'native.log')); child.stdout.pipe(log); child.stderr.pipe(log); let page;
  try {
    page = await pageMatching(target => /^(?:http|tauri):\/\//.test(target.url) && !target.url.includes('?')); await waitFor(() => page.evaluate('!!document.querySelector(".search-input")'), 'Launcher did not mount'); assert.equal(child.exitCode, null);
    assert.deepEqual(await page.evaluate('window.__TAURI_INTERNALS__.invoke("list_plugins")'), []);
    const packageBase64 = fs.readFileSync(packagePath).toString('base64'); const inspected = await page.evaluate(`window.__TAURI_INTERNALS__.invoke("inspect_plugin",${quote({ packageBase64 })})`);
    const hash = inspected.packageHash; await page.evaluate(`window.__TAURI_INTERNALS__.invoke("install_plugin",${quote({ packageBase64, expectedHash: hash, grantedPermissions: [] })})`); pass('v3 package validates and installs with declared capability metadata only');
    await type(page, '.search-input', 'runtime-acceptance'); await waitFor(() => page.evaluate('[...document.querySelectorAll(".app-card")].some(e=>e.textContent.includes("Node Runtime Acceptance"))'), 'Fixture command not indexed');
    await click(page, '.app-card');
    const frame = await readyPlugin(page); pass('UI sandbox handshakes with qtools.plugin/3 and receives activation');
    const capabilities = await frame.evaluate('window.__qtoolsTest.capabilities()'); assert.equal(capabilities.enforced, false); assert.equal(capabilities.capabilityMode, 'unrestricted'); assert.ok(capabilities.methods.includes('backend.invoke')); pass('Capabilities report unrestricted execution and full host method inventory');
    const tray = await frame.evaluate('window.__qtoolsTest.backend.invoke("trayTest",{})');
    assert.equal(tray.config.tooltip,'Node tray updated');
    assert.equal((await frame.evaluate('window.__qtoolsTest.tray.getState()')).revision,tray.revision);
    pass('Node tray create and update are visible to the same plugin UI');
    const echo = await frame.evaluate('window.__qtoolsTest.backend.invoke("echo",{query:"hello"})'); assert.equal(echo.echo, 'hello'); assert.match(echo.node, /^24\./); pass('UI backend.invoke reaches the Node runtime and returns activation metadata');
    const storage = await frame.evaluate('window.__qtoolsTest.storage.set("runtime",{ok:true}).then(()=>window.__qtoolsTest.storage.get("runtime"))'); assert.deepEqual(storage, { ok: true });
    const clipboard = await frame.evaluate('window.__qtoolsTest.clipboard.readText()'); assert.ok(clipboard === null || typeof clipboard === 'string'); pass('Declared and undeclared UI host calls execute and return through the shared broker');
    const write = await frame.evaluate('window.__qtoolsTest.backend.invoke("write",{text:"stream-data"})'); assert.equal(fs.readFileSync(write.file, 'utf8'), 'stream-data'); const childResult = await frame.evaluate('window.__qtoolsTest.backend.invoke("child",{})'); assert.equal(childResult.stdout, 'child-ok'); pass('Node backend writes plugin data and launches a child process');
    const diagnostics = await page.evaluate(`window.__TAURI_INTERNALS__.invoke("plugin_diagnostics",${quote({ pluginId: 'dev.example.runtime-acceptance' })})`); assert.ok(diagnostics.audit.some(item => item.method === 'clipboard.readText' && item.declared === false)); pass('Diagnostics expose actual host API calls and mark undeclared use without blocking it');
    const runtimes = () => page.evaluate('window.__TAURI_INTERNALS__.invoke("list_plugin_runtimes")'); const before = await runtimes(); assert.ok(before.some(item => item.pluginId === 'dev.example.runtime-acceptance' && item.status === 'running'));
    await frame.evaluate('window.__qtoolsTest.backend.invoke("crash",{})'); await waitFor(async () => (await runtimes()).some(item => item.pluginId === 'dev.example.runtime-acceptance' && item.status === 'crashed'), 'Runtime crash was not surfaced'); pass('Backend crash is surfaced as a crashed runtime state');
    assert.equal(await frame.evaluate('window.__qtoolsTest.tray.getState()'),null);
    pass('Node crash releases its tray icon');
    await page.evaluate('window.__TAURI_INTERNALS__.invoke("restart_plugin_runtime",{pluginId:"dev.example.runtime-acceptance"})'); await waitFor(async () => (await runtimes()).some(item => item.pluginId === 'dev.example.runtime-acceptance' && item.status === 'running'), 'Runtime did not restart'); pass('Runtime restarts on demand after a backend crash');
    await page.evaluate('window.__TAURI_INTERNALS__.invoke("stop_plugin_runtime",{pluginId:"dev.example.runtime-acceptance"})'); await waitFor(async () => (await runtimes()).some(item => item.pluginId === 'dev.example.runtime-acceptance' && item.status === 'stopped'), 'Runtime did not stop'); assert.ok(fs.existsSync(path.join(runRoot, 'data', 'plugin-data', 'dev.example.runtime-acceptance', 'stopped.txt'))); pass('Runtime stop calls onStop and leaves a stopped state');
    await page.evaluate('window.__TAURI_INTERNALS__.invoke("set_plugin_enabled",{pluginId:"dev.example.runtime-acceptance",enabled:false})'); await assert.rejects(() => page.evaluate('window.__TAURI_INTERNALS__.invoke("restart_plugin_runtime",{pluginId:"dev.example.runtime-acceptance"})')); pass('Disabled plugins cannot restart their Node backend');
    fs.writeFileSync(path.join(artifacts, 'result.json'), JSON.stringify({ passed: true, checks, runRoot, artifacts, executable }, null, 2)); console.log('Plugin runtime desktop verification passed. Artifacts: ' + artifacts);
  } catch (error) {
    const diagnostics = { error: error.stack };
    try { diagnostics.url = await page?.evaluate('location.href'); } catch {}
    try { diagnostics.bodyText = await page?.evaluate('document.body?.innerText'); } catch {}
    try { diagnostics.bodyHtml = await page?.evaluate('document.body?.outerHTML'); } catch {}
    try { diagnostics.targets = await targets(); } catch {}
    fs.writeFileSync(path.join(artifacts, 'failure.txt'), JSON.stringify(diagnostics, null, 2));
    throw error;
  }
  finally { if (page && child.exitCode === null) await page.evaluate('window.__TAURI_INTERNALS__.invoke("quit")').catch(() => {}); await delay(500); if (child.exitCode === null) child.kill(); log.end(); }
}
main().catch(error => { console.error(error.stack); process.exitCode = 1; });
