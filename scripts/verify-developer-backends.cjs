'use strict';

// Desktop acceptance for source-backed hybrid and headless developer projects.
// All source, dependencies, profiles, output and processes belong to this run.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { createRequire } = require('node:module');
const { spawn, execFileSync } = require('node:child_process');
const { fileURLToPath, pathToFileURL } = require('node:url');

const workspace = path.resolve(__dirname, '..');
const executable = path.resolve(process.env.QTOOLS_TEST_EXE || path.join(workspace, 'src-tauri/target/debug/qtools.exe'));
const portable = Boolean(process.env.QTOOLS_TEST_EXE);
const tooling = portable ? path.join(path.dirname(executable), 'resources/qtools-plugin') : path.join(workspace, 'tools/qtools-plugin');
const debugPort = Number(process.env.QTOOLS_DEBUG_PORT || 9387);
const runRoot = path.join(workspace, '.test-data', `developer-backends-${Date.now()}-${process.pid}`);
const artifacts = path.join(runRoot, 'artifacts');
const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
const fileHash = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const normalizedPath = file => path.resolve(file).replace(/^\\\\\?\\/, '').toLowerCase();
const pages = new Set();
const requests = new Map();
const fixtures = [];
const checks = [];
const result = {
  passed: false,
  executable,
  tooling,
  debugPort,
  runRoot,
  artifacts,
  startedAt: new Date().toISOString(),
  entryPoint: 'ordinary-host-settings-developer-center',
  checks,
  screenshots: [],
  hostPids: [],
};
let host;
let hostError;
let hostLog;
let launcher;
let settings;
let environment;
let packageTools;
let sdkSource;
let sessionTools;

function saveJson(name, value) {
  fs.writeFileSync(path.join(artifacts, name), `${JSON.stringify(value, null, 2)}\n`);
}

function hostIsAlive() {
  if (hostError) throw hostError;
  if (host && (host.exitCode !== null || host.signalCode !== null)) {
    throw new Error(`Test host ${host.pid} exited (${host.exitCode ?? host.signalCode}).`);
  }
}

async function waitFor(check, message, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    hostIsAlive();
    try {
      const value = await check();
      if (value) return value;
    } catch (error) { lastError = error; }
    await delay(150);
  }
  throw new Error(`${message}${lastError ? `: ${lastError.message}` : ''}`);
}

async function step(name, run) {
  const started = Date.now();
  try {
    const details = await run();
    checks.push({ name, passed: true, elapsedMs: Date.now() - started, ...(details === undefined ? {} : { details }) });
    saveJson('result.json', result);
    console.log(`PASS: ${name}`);
    return details;
  } catch (error) {
    checks.push({ name, passed: false, elapsedMs: Date.now() - started, error: error.message });
    throw error;
  }
}

async function targets() {
  const response = await fetch(`http://127.0.0.1:${debugPort}/json/list`, { signal: AbortSignal.timeout(2500) });
  assert(response.ok, `Desktop debugger returned ${response.status}.`);
  return response.json();
}

async function connectPage(target) {
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { socket.close(); reject(new Error('Desktop debugger connection timed out.')); }, 10_000);
    socket.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
    socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error('Desktop debugger connection failed.')); }, { once: true });
  });
  const pending = new Map();
  let sequence = 0;
  socket.addEventListener('message', event => {
    const message = JSON.parse(String(event.data));
    const call = pending.get(message.id);
    if (!call) return;
    pending.delete(message.id);
    clearTimeout(call.timer);
    if (message.error) call.reject(new Error(message.error.message));
    else call.resolve(message.result);
  });
  socket.addEventListener('close', () => {
    for (const call of pending.values()) { clearTimeout(call.timer); call.reject(new Error('Desktop debugger page closed.')); }
    pending.clear();
  });
  const request = (method, params = {}, timeoutMs = 30_000) => new Promise((resolve, reject) => {
    if (socket.readyState !== WebSocket.OPEN) { reject(new Error('Desktop debugger is disconnected.')); return; }
    const id = ++sequence;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Desktop debugger request timed out: ${method}`)); }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    socket.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression, contextId, timeoutMs) => {
    const response = await request('Runtime.evaluate', {
      expression, awaitPromise: true, returnByValue: true, userGesture: true,
      ...(contextId === undefined ? {} : { contextId }),
    }, timeoutMs);
    if (response.exceptionDetails) {
      const exception = response.exceptionDetails.exception;
      throw new Error(exception?.description || String(exception?.value || response.exceptionDetails.text || 'Desktop page evaluation failed.'));
    }
    return response.result?.value;
  };
  const page = {
    id: target.id,
    request,
    evaluate,
    invoke: (command, args = {}, timeoutMs) => evaluate(`window.__TAURI_INTERNALS__.invoke(${JSON.stringify(command)},${JSON.stringify(args)})`, undefined, timeoutMs),
    close: () => { pages.delete(page); socket.close(); },
  };
  pages.add(page);
  await request('Page.enable');
  return page;
}

async function pageMatching(predicate) {
  const target = await waitFor(async () => (await targets()).find(item => item.type === 'page' && predicate(item)), 'The desktop WebView did not become available');
  return connectPage(target);
}

async function pluginEvaluate(expression, current = launcher) {
  const source = await current.evaluate('document.querySelector(".plugin-frame-wrap iframe")?.src');
  assert(source, 'The main host developer view has no plugin iframe.');
  const { frameTree } = await current.request('Page.getFrameTree');
  const flatten = tree => [tree.frame, ...(tree.childFrames || []).flatMap(flatten)];
  const frames = flatten(frameTree).filter(frame => frame.id !== frameTree.frame.id && frame.url === source);
  let lastError;
  for (const frame of frames) {
    try {
      const world = await current.request('Page.createIsolatedWorld', { frameId: frame.id, worldName: 'qtools-developer-backend-acceptance' });
      return await current.evaluate(expression, world.executionContextId);
    } catch (error) { lastError = error; }
  }
  const target = (await targets()).find(item => item.url === source && item.webSocketDebuggerUrl);
  if (target) {
    const page = await connectPage(target);
    try { return await page.evaluate(expression); } finally { page.close(); }
  }
  throw new Error(`Cannot inspect the rendered plugin frame${lastError ? `: ${lastError.message}` : '.'}`);
}

async function screenshot(name, page = launcher) {
  const output = path.join(artifacts, name);
  const response = await page.request('Page.captureScreenshot', { format: 'png' });
  const bytes = Buffer.from(response.data, 'base64');
  assert(bytes.length > 1024, 'The desktop screenshot is empty.');
  assert(bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])), 'The desktop screenshot is not a PNG.');
  fs.writeFileSync(output, bytes);
  result.screenshots.push(output);
  return output;
}

function qtoolsProcesses() {
  const names = [...new Set(['qtools.exe', path.basename(executable).toLowerCase()])];
  const literals = names.map(name => `'${name.replaceAll("'", "''")}'`).join(',');
  const script = `$names = @(${literals}); @(Get-CimInstance Win32_Process | Where-Object { $names -contains $_.Name.ToLowerInvariant() } | Select-Object ProcessId, ParentProcessId, ExecutablePath) | ConvertTo-Json -Compress`;
  const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, encoding: 'utf8', timeout: 15_000 }).trim();
  const rows = output ? JSON.parse(output) : [];
  return Array.isArray(rows) ? rows : [rows];
}

function assertOnlyTestHost() {
  hostIsAlive();
  const processes = qtoolsProcesses();
  const baseline = new Set(result.existingHostPids);
  const unexpected = processes.filter(item => item.ProcessId !== host.pid && !baseline.has(item.ProcessId));
  assert.equal(unexpected.length, 0, `Running source created another Qtools host: ${JSON.stringify(unexpected)}`);
  assert(processes.some(item => item.ProcessId === host.pid), `Test host ${host.pid} is missing.`);
  return { pid: host.pid, otherExistingPids: [...baseline] };
}

async function assertPortAvailable() {
  assert(Number.isSafeInteger(debugPort) && debugPort >= 1024 && debugPort <= 65535, 'QTOOLS_DEBUG_PORT must be an integer from 1024 to 65535.');
  await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', () => reject(new Error(`Debugger port ${debugPort} is occupied; choose another QTOOLS_DEBUG_PORT.`)));
    server.listen(debugPort, '127.0.0.1', () => server.close(resolve));
  });
}

async function startHost() {
  await assertPortAvailable();
  host = spawn(executable, [], { cwd: path.dirname(executable), env: environment, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  if (host.pid) result.hostPids.push(host.pid);
  host.once('error', error => { hostError = error; });
  host.stdout.pipe(hostLog, { end: false });
  host.stderr.pipe(hostLog, { end: false });
  launcher = await pageMatching(target => !target.url.includes('?') && !target.url.startsWith('devtools:'));
  await waitFor(() => launcher.evaluate('Boolean(document.querySelector(".search-input"))'), 'Launcher did not mount');
  await launcher.invoke('open_settings');
  settings = await pageMatching(target => target.url.includes('?settings'));
  await waitFor(() => settings.evaluate('Boolean(document.querySelector(".settings-shell"))'), 'Settings did not mount');
  await settings.evaluate(`(() => {
    const button = [...document.querySelectorAll('nav button')].find(item => item.textContent.includes('开发者'));
    if (!button) throw new Error('Developer settings navigation is missing.');
    button.click();
  })()`);
  await waitFor(() => settings.evaluate('Boolean(document.querySelector("section[aria-label=开发者中心]"))'), 'Developer center did not mount');
}

function installLocalSdk(root) {
  const destination = path.join(root, 'node_modules/@qtools/plugin-sdk');
  fs.mkdirSync(destination, { recursive: true });
  const metadata = JSON.parse(fs.readFileSync(path.join(sdkSource, 'package.json'), 'utf8'));
  for (const relative of new Set(['package.json', ...(metadata.files || [])])) {
    const source = path.resolve(sdkSource, relative);
    assert(!path.relative(sdkSource, source).startsWith('..'), 'An SDK package file escapes its local directory.');
    const info = fs.lstatSync(source);
    assert(info.isFile() && !info.isSymbolicLink(), `Expected an ordinary SDK package file: ${source}`);
    const output = path.join(destination, relative);
    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.copyFileSync(source, output);
  }
  return { package: metadata.name, version: metadata.version, source: sdkSource, destination };
}

function instrumentBackend(fixture) {
  fs.appendFileSync(fixture.backend, `\nconst acceptanceRevision = "initial";
qtools.backend.handle('acceptance.runtime', () => ({ pid: process.pid, source: import.meta.url, revision: acceptanceRevision, pluginId: qtools.runtime.pluginId, sourcePluginId: qtools.runtime.sourcePluginId, projectId: qtools.runtime.projectId, development: qtools.runtime.development, dataPath: qtools.runtime.dataPath, nodeVersion: process.version }));
console.log('developer-backend-acceptance:${fixture.template}:' + acceptanceRevision);
`);
}

async function readyStatus(fixture, previous) {
  return waitFor(async () => {
    const status = await settings.invoke('dev_status');
    if (status.pluginId !== fixture.pluginId || !status.runtimeReady || !status.viewReady || status.state !== 'ready') return null;
    if (previous && (status.generation <= previous.generation || status.activeView?.pluginSessionId === previous.activeView?.pluginSessionId)) return null;
    assert.equal(status.isolated, false, 'A developer project opened an isolated host.');
    assert.equal(status.activeView?.windowLabel, 'main');
    assert.equal(status.sourcePluginId, fixture.sourcePluginId);
    assert(status.activeView?.pluginSessionId, 'The running source has no authenticated view session.');
    return status;
  }, `${fixture.template} source did not become ready in the current host`);
}

async function runProject(fixture, text = `${fixture.template}-source-activation`) {
  const launch = await settings.invoke('dev_open_project', { projectId: fixture.id, text });
  const status = await readyStatus(fixture);
  assert.equal(launch.activation.sessionId, status.activeView.pluginSessionId);
  assert.equal(launch.development?.projectId, fixture.id);
  assert.equal(launch.development?.sourcePluginId, fixture.sourcePluginId);
  assert.equal(launch.development?.pluginId, fixture.pluginId);
  assert.equal(await settings.evaluate('Boolean(document.querySelector(".developer-plugin-host, .plugin-frame-wrap iframe"))'), false, 'Developer management must remain in settings.');
  if (fixture.template === 'hybrid') {
    await waitFor(async () => {
      const value = await pluginEvaluate('document.querySelector("#status")?.textContent');
      try { const echo = JSON.parse(value); return echo.text === text && /^v24\./.test(echo.nodeVersion) ? echo : null; }
      catch { return null; }
    }, 'The hybrid template did not call its actual source backend from its rendered UI');
  } else {
    await waitFor(() => launcher.evaluate('Boolean(document.querySelector(".plugin-headless-view")) && !document.querySelector(".plugin-frame-wrap iframe")'), 'The Node template did not show its headless runtime view in the main host');
    assert.equal(launch.runtime.manifest.entry ?? '', '');
  }
  return status;
}

async function rpc(status, method, params = {}, page = launcher) {
  const sessionId = status.activeView.pluginSessionId;
  const requestId = (requests.get(sessionId) || 1_000_000) + 1;
  requests.set(sessionId, requestId);
  // Template UI calls finish before these authenticated host-broker probes.
  // Each reload has a fresh session and therefore its own request sequence.
  return page.invoke('plugin_request', { sessionId, requestId: String(requestId), method, params });
}

async function backend(status, method, params = {}, page = launcher) {
  return rpc(status, 'backend.invoke', { method, params }, page);
}

async function runtimeProof(fixture, status, revision) {
  const proof = await backend(status, 'acceptance.runtime');
  assert.equal(proof.revision, revision);
  assert.match(proof.nodeVersion, /^v24\./);
  assert.equal(proof.pluginId, fixture.pluginId);
  assert.equal(proof.sourcePluginId, fixture.sourcePluginId);
  assert.equal(proof.projectId, fixture.id);
  assert.equal(proof.development, true);
  assert.equal(normalizedPath(fileURLToPath(proof.source)), normalizedPath(fixture.backend), 'The backend did not execute the project source file.');
  assert.equal(normalizedPath(proof.dataPath), normalizedPath(path.join(environment.QTOOLS_DATA_DIR, 'plugin-data', fixture.pluginId)), 'The backend wrote outside the isolated plugin data directory.');
  const runtime = (await settings.invoke('list_plugin_runtimes')).find(item => item.pluginId === fixture.pluginId);
  assert.equal(runtime?.status, 'running');
  assert.equal(runtime.pid, proof.pid);
  return proof;
}

function verifyExport(output, expectedBytes, fixture) {
  assert.equal(output.bytes, expectedBytes);
  assert.equal(path.dirname(normalizedPath(output.path)), normalizedPath(path.join(environment.QTOOLS_DATA_DIR, 'plugin-data', fixture.pluginId)));
  assert.equal(fs.statSync(output.path).size, expectedBytes);
  const file = fs.openSync(output.path, 'r');
  try {
    const first = Buffer.alloc(64);
    const last = Buffer.alloc(64);
    assert.equal(fs.readSync(file, first, 0, first.length, 0), first.length);
    assert.equal(fs.readSync(file, last, 0, last.length, expectedBytes - last.length), last.length);
    assert(first.equals(Buffer.alloc(first.length, 0x51)) && last.equals(Buffer.alloc(last.length, 0x51)), 'The export file contains unexpected data.');
  } finally { fs.closeSync(file); }
  fixture.exports.push({ path: output.path, bytes: expectedBytes, hash: fileHash(output.path) });
  return output;
}

async function assertRejected(command, args, expected, page = settings) {
  const outcome = await page.evaluate(`window.__TAURI_INTERNALS__.invoke(${JSON.stringify(command)},${JSON.stringify(args)}).then(value => ({ ok: true, value }), error => ({ ok: false, error: typeof error === 'string' ? error : JSON.stringify(error) }))`);
  assert.equal(outcome.ok, false, `The host unexpectedly accepted ${command}.`);
  assert.match(outcome.error, expected, `${command} failed for an unrelated reason.`);
  return { command, error: outcome.error };
}

function sameIdRelease(fixture) {
  const manifest = {
    manifestVersion: 3, id: fixture.pluginId, name: `${fixture.template} release boundary`, version: '0.2.0',
    engines: { qtools: '*' }, entry: 'index.html',
    contributes: { commands: [{ id: 'main', title: 'Release boundary', keywords: ['release-boundary'] }] },
    capabilities: [], data: { version: 1, compatibleVersions: [] },
  };
  const bytes = packageTools.createZip([
    { path: 'manifest.json', data: Buffer.from(JSON.stringify(manifest)) },
    { path: 'index.html', data: Buffer.from('<!doctype html><html><body>Release boundary fixture</body></html>') },
  ]);
  const archive = packageTools.validateArchive(bytes);
  assert.equal(archive.manifest.id, fixture.pluginId);
  const output = path.join(artifacts, `${fixture.template}-same-id.qplugin`);
  fs.writeFileSync(output, bytes);
  return { packagePath: output, expectedHash: archive.packageHash };
}

async function verifyManagementBoundary(fixture, status) {
  const packaged = await settings.invoke('list_plugins');
  assert(!packaged.some(item => fixtures.some(project => item.id === project.pluginId)), 'Developer projects leaked into the ordinary package list.');
  const release = sameIdRelease(fixture);
  const denied = [];
  denied.push(await assertRejected('inspect_plugin', { packagePath: release.packagePath }, /开发/));
  denied.push(await assertRejected('install_plugin', { ...release, grantedPermissions: [], devReinstall: true, resetData: true }, /开发/));
  denied.push(await assertRejected('uninstall_plugin', { pluginId: fixture.pluginId }, /开发/));
  denied.push(await assertRejected('set_plugin_enabled', { pluginId: fixture.pluginId, enabled: false }, /开发/));
  const current = await settings.invoke('dev_status');
  assert.equal(current.activeView?.pluginSessionId, status.activeView.pluginSessionId, 'A rejected package operation ended the working development session.');
  const proof = await runtimeProof(fixture, current, fixture.revision);
  assert.deepEqual(await rpc(current, 'storage.get', { key: 'developer-backend-state' }), fixture.stored);
  assertOnlyTestHost();
  return { denied, pid: proof.pid, visiblePackages: packaged.map(item => item.id) };
}

async function verifySaveRestart(fixture, previous, previousProof) {
  const revision = `saved-${fixture.template}`;
  const original = fs.readFileSync(fixture.backend, 'utf8');
  assert(original.includes('const acceptanceRevision = "initial";'));
  const temporary = path.join(fixture.root, '.qtools', 'acceptance-backend.tmp');
  fs.mkdirSync(path.dirname(temporary), { recursive: true });
  fs.writeFileSync(temporary, original.replace('const acceptanceRevision = "initial";', `const acceptanceRevision = ${JSON.stringify(revision)};`));
  fs.renameSync(temporary, fixture.backend);
  fixture.revision = revision;
  const status = await readyStatus(fixture, previous);
  if (fixture.template === 'hybrid') {
    await waitFor(async () => {
      try { return JSON.parse(await pluginEvaluate('document.querySelector("#status")?.textContent')).text === `${fixture.template}-source-activation`; }
      catch { return false; }
    }, 'The hybrid UI did not reconnect to the replaced source backend');
  }
  const proof = await runtimeProof(fixture, status, revision);
  assert.notEqual(proof.pid, previousProof.pid, 'Saving backend source reused the old Node process.');
  assert.deepEqual(await rpc(status, 'storage.get', { key: 'developer-backend-state' }), fixture.stored, 'Source restart lost plugin storage.');
  const logs = await waitFor(async () => {
    const value = await settings.invoke('dev_project_logs', { projectId: fixture.id, cursor: 0, limit: 500 });
    return value.items.some(item => item.source === 'node' && item.message.includes(`developer-backend-acceptance:${fixture.template}:${revision}`)) ? value : null;
  }, 'Source backend output was not available in the developer project logs');
  await assertRejected('dev_run_project', { projectId: fixture.id, expectedSessionId: previous.activeView.pluginSessionId }, /会话/, launcher);
  assert.equal((await settings.invoke('dev_status')).activeView?.pluginSessionId, status.activeView.pluginSessionId, 'An obsolete refresh replaced the current session.');
  saveJson(`${fixture.template}-source-restart.json`, { previous, current: status, previousPid: previousProof.pid, proof, logs });
  await screenshot(`${fixture.template}-source-restarted.png`);
  return { status, proof, logEntries: logs.items.length };
}

async function verifyRemovePreservesData(fixture) {
  const sourceHashes = Object.fromEntries(['manifest.json', 'backend/index.mjs', 'node_modules/@qtools/plugin-sdk/node.cjs', ...(fixture.template === 'hybrid' ? ['src/index.html', 'src/plugin.js'] : [])]
    .map(relative => [relative, fileHash(path.join(fixture.root, relative))]));
  await settings.invoke('dev_remove_project', { projectId: fixture.id });
  await waitFor(async () => !(await settings.invoke('dev_list_projects')).some(item => item.id === fixture.id), 'Removing the development registration did not update the project list');
  for (const [relative, hash] of Object.entries(sourceHashes)) assert.equal(fileHash(path.join(fixture.root, relative)), hash, `Removing a development registration changed ${relative}.`);
  for (const output of fixture.exports) {
    assert.equal(fs.statSync(output.path).size, output.bytes, 'Removing a development registration deleted backend data.');
    assert.equal(fileHash(output.path), output.hash);
  }
  const removedRuntime = (await settings.invoke('list_plugin_runtimes')).find(item => item.pluginId === fixture.pluginId);
  assert(!removedRuntime || removedRuntime.status !== 'running', 'Removing a development registration left its backend running.');

  const restored = await settings.invoke('dev_import_project', { projectRoot: fixture.root });
  assert.equal(restored.id, fixture.id, 'Reimporting the same source changed its stable development identity.');
  assert.equal(restored.pluginId, fixture.pluginId);
  assert.equal(restored.sourcePluginId, fixture.sourcePluginId);
  const status = await runProject(fixture, `${fixture.template}-restored-activation`);
  const proof = await runtimeProof(fixture, status, fixture.revision);
  assert.deepEqual(await rpc(status, 'storage.get', { key: 'developer-backend-state' }), fixture.stored, 'Reimporting the source did not restore the preserved plugin storage.');
  assert(!(await settings.invoke('list_plugins')).some(item => item.id === fixture.pluginId));
  saveJson(`${fixture.template}-remove-and-reimport.json`, { sourceHashes, preservedExports: fixture.exports, status, proof });
  await screenshot(`${fixture.template}-reimported.png`);
  await settings.invoke('dev_remove_project', { projectId: fixture.id });
  return { projectId: fixture.id, sourceFilesPreserved: Object.keys(sourceHashes), storage: fixture.stored, exports: fixture.exports, reimportedPid: proof.pid };
}

function sourceIdentityHashes(root) {
  return Object.fromEntries(['manifest.json', 'package.json', 'src/index.html', 'src/plugin.js', 'backend/index.mjs']
    .map(relative => [relative, fileHash(path.join(root, relative))]));
}

function assertSourceIdentityHashes(root, expected) {
  assert.deepEqual(sourceIdentityHashes(root), expected, 'A host development operation changed project source files.');
}

function addIdentityHandlers(root) {
  fs.appendFileSync(path.join(root, 'backend/index.mjs'), `
import { readFile as identityReadFile, writeFile as identityWriteFile } from 'node:fs/promises';
qtools.backend.handle('identity.read', async () => ({
  pid: process.pid, pluginId: qtools.runtime.pluginId, sourcePluginId: qtools.runtime.sourcePluginId,
  projectId: qtools.runtime.projectId, development: qtools.runtime.development, dataPath: qtools.runtime.dataPath,
  stored: await qtools.storage.get('identity'),
  file: await identityReadFile(path.join(qtools.runtime.dataPath, 'identity.txt'), 'utf8').catch(error => { if (error.code === 'ENOENT') return null; throw error; }),
}));
qtools.backend.handle('identity.write', async ({ value }) => {
  await mkdir(qtools.runtime.dataPath, { recursive: true });
  await identityWriteFile(path.join(qtools.runtime.dataPath, 'identity.txt'), value);
  await qtools.storage.set('identity', value);
  return value;
});
qtools.backend.handle('identity.delete', ({ key }) => qtools.storage.delete(key));
`);
}

async function restartTestHost(beforeStart) {
  for (const page of [...pages]) page.close();
  const previous = host;
  launcher = undefined;
  settings = undefined;
  await stopTestHost();
  host = undefined;
  hostError = undefined;
  if (beforeStart) await beforeStart();
  await waitFor(async () => { try { await assertPortAvailable(); return true; } catch { return false; } }, 'The previous test host did not release its debugger port', 20_000);
  await startHost();
  assert.notEqual(host.pid, previous.pid);
  return { previousPid: previous.pid, currentPid: host.pid };
}

async function openFormalIdentity(sourcePluginId) {
  const query = 'Identity coexistence acceptance';
  await waitFor(() => launcher.evaluate('Boolean(document.querySelector(".search-input"))'), 'The launcher was unavailable before opening the installed release');
  await launcher.evaluate(`(() => {
    const input = document.querySelector('.search-input');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(query)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await waitFor(() => launcher.evaluate(`Boolean([...document.querySelectorAll('.app-card')].find(button => button.querySelector('.app-name')?.textContent.trim() === ${JSON.stringify(query)} && !button.disabled))`), 'The installed release command did not appear in actual launcher search');
  await launcher.evaluate(`(() => {
    const command = [...document.querySelectorAll('.app-card')].find(button => button.querySelector('.app-name')?.textContent.trim() === ${JSON.stringify(query)} && !button.disabled);
    if (!command) throw new Error('The installed release search command is missing.');
    command.click();
  })()`);
  await waitFor(async () => {
    try { return JSON.parse(await pluginEvaluate('document.querySelector("#status")?.textContent')).text === query; }
    catch { return false; }
  }, 'The installed release did not finish its actual embedded SDK handshake and backend activation');
  const source = await launcher.evaluate('document.querySelector(".plugin-frame-wrap iframe")?.src');
  const sessionId = new URL(source).pathname.split('/').filter(Boolean)[0];
  assert(sessionId, 'The installed release iframe has no runtime session.');
  const launch = await launcher.invoke('get_plugin_session_launch', { sessionId });
  assert.equal(launch.activation.sessionId, sessionId);
  assert.equal(launch.runtime.manifest.id, sourcePluginId);
  assert.equal(launch.development ?? null, null, 'The installed release was classified as a development project.');
  await waitFor(() => launcher.evaluate('Boolean(document.querySelector("button[aria-label=独立窗口]:not(:disabled)"))'), 'The installed release never enabled its independent-window action');
  await launcher.evaluate('document.querySelector("button[aria-label=独立窗口]").click()');
  const page = await pageMatching(target => target.url.includes(`?pluginSession=${sessionId}`));
  await waitFor(async () => {
    try { return JSON.parse(await pluginEvaluate('document.querySelector("#status")?.textContent', page)).text === query; }
    catch { return false; }
  }, 'The installed release did not render and activate its real independent view');
  await waitFor(() => launcher.evaluate('Boolean(document.querySelector(".search-input")) && !document.querySelector(".plugin-frame-wrap iframe")'), 'The installed release migration did not release its embedded view');
  const status = { pluginId: sourcePluginId, activeView: { pluginSessionId: sessionId } };
  const capabilities = await rpc(status, 'plugin.capabilities', {}, page);
  assert.equal(capabilities.pluginId, sourcePluginId);
  assert.equal(capabilities.sourcePluginId, sourcePluginId);
  assert.equal(capabilities.development, false);
  assert.equal(capabilities.projectId ?? null, null);
  const proof = await backend(status, 'identity.read', {}, page);
  assert.equal(proof.pluginId, sourcePluginId);
  assert.equal(proof.sourcePluginId, sourcePluginId);
  assert.equal(proof.development ?? false, false);
  const geometry = await rpc(status, 'window.getState', {}, page);
  return { launch, status, page, proof, geometry };
}

async function assertIdentityCli(fixture, status, other, page = launcher) {
  const descriptor = await sessionTools.waitForSessionDescriptor({ projectRoot: fixture.root, timeoutMs: 15_000 });
  assert.equal(descriptor.pid, host.pid, 'The developer CLI connected to a different host process.');
  const client = await sessionTools.SessionClient.fromDescriptor(descriptor);
  let current;
  try {
    await client.connect();
    current = await client.request('status');
    assert.equal(normalizedPath(current.projectRoot), normalizedPath(fixture.root));
    assert.equal(current.pluginId, fixture.pluginId);
    assert.equal(current.sourcePluginId, fixture.sourcePluginId);
    assert.equal(current.activeView?.pluginSessionId, status.activeView.pluginSessionId);
    assert.equal(current.runtimeReady, true);
    assert.equal(current.viewReady, true);
  } finally { await client.close(); }
  assert.equal(await sessionTools.findSessionDescriptor({ projectRoot: other.root }), null, 'The other source directory discovered the current project CLI session.');
  const capabilities = await rpc(status, 'plugin.capabilities', {}, page);
  assert.equal(capabilities.pluginId, fixture.pluginId);
  assert.equal(capabilities.sourcePluginId, fixture.sourcePluginId);
  assert.equal(capabilities.projectId, fixture.id);
  assert.equal(capabilities.development, true);
  return { current, otherProjectUndiscoverable: true, capabilities };
}

function identityGeometry(state) {
  return Object.fromEntries(['width', 'height', 'x', 'y'].map(key => [key, state[key]]));
}

function assertIdentityGeometry(actual, expected, message) {
  for (const key of ['width', 'height', 'x', 'y']) assert(Math.abs(actual[key] - expected[key]) < 2, `${message}: ${key} expected ${expected[key]}, received ${actual[key]}.`);
}

async function detachDevelopmentIdentity(fixture, status, text) {
  const sessionId = status.activeView.pluginSessionId;
  await waitFor(() => launcher.evaluate('Boolean(document.querySelector("button[aria-label=独立窗口]:not(:disabled)"))'), 'The development interface did not enable its independent-window action');
  await launcher.evaluate('document.querySelector("button[aria-label=独立窗口]").click()');
  const page = await pageMatching(target => target.url.includes(`?pluginSession=${sessionId}`));
  const current = await waitFor(async () => {
    const value = await settings.invoke('dev_status');
    return value.pluginId === fixture.pluginId && value.activeView?.pluginSessionId === sessionId
      && value.activeView.windowLabel === `plugin-${sessionId}` && value.runtimeReady && value.viewReady && value.state === 'ready' ? value : null;
  }, 'The development binding did not follow its original session into an independent window');
  await waitFor(async () => {
    try { return JSON.parse(await pluginEvaluate('document.querySelector("#status")?.textContent', page)).text === text; }
    catch { return false; }
  }, 'The development interface did not activate its real backend after migration');
  await waitFor(() => launcher.evaluate('Boolean(document.querySelector(".search-input")) && !document.querySelector(".plugin-frame-wrap iframe")'), 'The development migration did not release its embedded view');
  const launch = await page.invoke('get_plugin_session_launch', { sessionId });
  assert.equal(launch.runtime.manifest.id, fixture.pluginId);
  assert.equal(launch.development.sourcePluginId, fixture.sourcePluginId);
  return { status: current, page, launch };
}

async function assertDevelopmentIdentity(fixture) {
  const { status, page } = fixture.independent;
  const launch = await page.invoke('get_plugin_session_launch', { sessionId: status.activeView.pluginSessionId });
  assert.equal(launch.activation.sessionId, status.activeView.pluginSessionId, 'Another development project replaced this independent session.');
  const proof = await backend(status, 'identity.read', {}, page);
  assert.equal(proof.pluginId, fixture.pluginId);
  assert.equal(proof.sourcePluginId, fixture.sourcePluginId);
  assert.equal(proof.projectId, fixture.id);
  assert.equal(proof.pid, fixture.identityPid, 'Another development project restarted this backend.');
  assert.equal(proof.stored, fixture.identityValue);
  assert.equal(proof.file, fixture.identityValue);
  const geometry = await rpc(status, 'window.getState', {}, page);
  assertIdentityGeometry(geometry, fixture.windowGeometry, 'Another identity changed the development window geometry');
  return { proof, geometry: identityGeometry(geometry) };
}

async function assertFormalIdentity(formal, value, expectedPid = formal.proof.pid) {
  const launch = await formal.page.invoke('get_plugin_session_launch', { sessionId: formal.launch.activation.sessionId });
  assert.equal(launch.activation.sessionId, formal.launch.activation.sessionId, 'A development operation replaced the installed release session.');
  assert.equal(launch.runtime.manifest.id, formal.proof.pluginId);
  const proof = await backend(formal.status, 'identity.read', {}, formal.page);
  assert.equal(proof.pid, expectedPid, 'A development operation restarted the installed release backend.');
  assert.equal(proof.stored, value, 'Development storage changed the installed release KV namespace.');
  assert.equal(proof.file, value, 'Development file writes changed the installed release data directory.');
  assertIdentityGeometry(await rpc(formal.status, 'window.getState', {}, formal.page), formal.geometry, 'A development operation changed the installed release window geometry');
  return proof;
}

function identityFixture(root, project) {
  assert.equal(project.pluginId, `${project.sourcePluginId}.dev.${project.id}`);
  assert.equal(project.manifest.id, project.pluginId);
  return { template: 'hybrid', root, id: project.id, pluginId: project.pluginId, sourcePluginId: project.sourcePluginId, backend: path.join(root, 'backend/index.mjs'), revision: 'initial', exports: [] };
}

async function verifyIdentityCoexistence() {
  const sourcePluginId = 'dev.example.identity-coexistence';
  const rootA = path.join(runRoot, 'same-source-a');
  const rootB = path.join(runRoot, 'same-source-b');
  const { initProject } = await import(pathToFileURL(path.join(tooling, 'templates.mjs')).href);
  let formal;
  let fixtureA;
  let fixtureB;
  let sourceHashes;
  let sourceHashesB;
  let packageHash;

  await step('install a release with the unchanged source identity and open its real independent session', async () => {
    await initProject(rootA, { template: 'hybrid', id: sourcePluginId, name: 'Identity coexistence acceptance' });
    const manifestPath = path.join(rootA, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    manifest.window = { frame: 'host', position: 'remember' };
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    installLocalSdk(rootA);
    instrumentBackend({ backend: path.join(rootA, 'backend/index.mjs'), template: 'hybrid' });
    addIdentityHandlers(rootA);
    fs.cpSync(rootA, rootB, { recursive: true });
    sourceHashes = sourceIdentityHashes(rootA);
    sourceHashesB = sourceHashes;
    assertSourceIdentityHashes(rootB, sourceHashes);
    const packed = await packageTools.pack(rootA, { output: path.join(artifacts, `${sourcePluginId}-0.1.0.qplugin`) });
    assert.equal(packed.manifest.id, sourcePluginId);
    const inspected = await settings.invoke('inspect_plugin', { packagePath: packed.output });
    packageHash = inspected.packageHash;
    await settings.invoke('install_plugin', { packagePath: packed.output, expectedHash: packageHash, grantedPermissions: [] });
    formal = await openFormalIdentity(sourcePluginId);
    assert.equal(normalizedPath(formal.proof.dataPath), normalizedPath(path.join(environment.QTOOLS_DATA_DIR, 'plugin-data', sourcePluginId)));
    await backend(formal.status, 'identity.write', { value: 'production-data' }, formal.page);
    await assertFormalIdentity(formal, 'production-data');
    return { sourcePluginId, packageHash, sessionId: formal.launch.activation.sessionId, backendPid: formal.proof.pid };
  });

  await step('two directories with the installed source ID receive different stable development IDs without rewriting source', async () => {
    const importedA = await settings.invoke('dev_import_project', { projectRoot: rootA });
    const importedB = await settings.invoke('dev_import_project', { projectRoot: rootB });
    fixtureA = identityFixture(rootA, importedA);
    fixtureB = identityFixture(rootB, importedB);
    assert.equal(fixtureA.sourcePluginId, sourcePluginId);
    assert.equal(fixtureB.sourcePluginId, sourcePluginId);
    assert.notEqual(fixtureA.pluginId, fixtureB.pluginId);
    assert.notEqual(fixtureA.id, fixtureB.id);
    const repeated = await settings.invoke('dev_import_project', { projectRoot: rootA });
    assert.equal(repeated.id, fixtureA.id);
    assert.equal(repeated.pluginId, fixtureA.pluginId);
    for (const root of [rootA, rootB]) assertSourceIdentityHashes(root, sourceHashes);
    const installed = await settings.invoke('list_plugins');
    assert.deepEqual(installed.map(item => item.id), [sourcePluginId]);
    assert.equal(installed[0].packageHash, packageHash);
    await assertFormalIdentity(formal, 'production-data');
    saveJson('identity-projects.json', { importedA, importedB, repeated, installed, sourceHashes });
    return { sourcePluginId, developmentIds: [fixtureA.pluginId, fixtureB.pluginId], projectIds: [fixtureA.id, fixtureB.id] };
  });

  for (const [fixture, value] of [[fixtureA, 'development-a'], [fixtureB, 'development-b']]) {
    await step(`${value} isolates SDK KV, Node files and backend process from the release and other source directory`, async () => {
      const status = await runProject(fixture, value);
      const cli = await assertIdentityCli(fixture, status, fixture === fixtureA ? fixtureB : fixtureA);
      const before = await backend(status, 'identity.read');
      assert.equal(before.stored ?? null, null, 'A new development project inherited another identity storage.');
      assert.equal(before.file, null, 'A new development project inherited another identity file.');
      assert.equal(before.pluginId, fixture.pluginId);
      assert.equal(before.sourcePluginId, sourcePluginId);
      assert.equal(before.projectId, fixture.id);
      assert.equal(before.development, true);
      assert.notEqual(before.pid, formal.proof.pid);
      assert.equal(normalizedPath(before.dataPath), normalizedPath(path.join(environment.QTOOLS_DATA_DIR, 'plugin-data', fixture.pluginId)));
      await backend(status, 'identity.write', { value });
      const after = await backend(status, 'identity.read');
      assert.equal(after.stored, value);
      assert.equal(after.file, value);
      fixture.identityPid = after.pid;
      fixture.identityValue = value;
      fixture.independent = await detachDevelopmentIdentity(fixture, status, value);
      const expectedGeometry = fixture === fixtureA ? { width: 680, height: 480, x: 100, y: 100 } : { width: 760, height: 560, x: 220, y: 160 };
      await rpc(fixture.independent.status, 'window.setSize', { width: expectedGeometry.width, height: expectedGeometry.height }, fixture.independent.page);
      await rpc(fixture.independent.status, 'window.setPosition', { x: expectedGeometry.x, y: expectedGeometry.y }, fixture.independent.page);
      const actualGeometry = await waitFor(async () => {
        const state = await rpc(fixture.independent.status, 'window.getState', {}, fixture.independent.page);
        assertIdentityGeometry(state, expectedGeometry, 'The development window did not apply its own geometry');
        return state;
      }, 'The development window geometry did not settle');
      fixture.windowGeometry = identityGeometry(actualGeometry);
      if (fixture === fixtureB) {
        assert.notEqual(after.pid, fixtureA.identityPid);
        assert.equal(fs.readFileSync(path.join(environment.QTOOLS_DATA_DIR, 'plugin-data', fixtureA.pluginId, 'identity.txt'), 'utf8'), fixtureA.identityValue);
        await assertDevelopmentIdentity(fixtureA);
      }
      await assertFormalIdentity(formal, 'production-data');
      return { ...after, cli, windowGeometry: fixture.windowGeometry };
    });
  }

  await step('saving one same-source backend refreshes only its independent session while the release and other development project stay live', async () => {
    const before = fixtureB.independent.status;
    const previousPid = fixtureB.identityPid;
    const nextRevision = 'identity-source-updated';
    assertSourceIdentityHashes(rootA, sourceHashes);
    assertSourceIdentityHashes(rootB, sourceHashesB);
    const source = fs.readFileSync(fixtureB.backend, 'utf8');
    assert(source.includes('const acceptanceRevision = "initial";'));
    fs.writeFileSync(fixtureB.backend, source.replace('const acceptanceRevision = "initial";', `const acceptanceRevision = ${JSON.stringify(nextRevision)};`));
    fixtureB.revision = nextRevision;
    sourceHashesB = { ...sourceHashesB, 'backend/index.mjs': fileHash(fixtureB.backend) };
    const refreshed = await waitFor(async () => {
      const current = await settings.invoke('dev_status');
      return current.pluginId === fixtureB.pluginId && current.generation > before.generation
        && current.activeView?.windowLabel === before.activeView.windowLabel
        && current.activeView.pluginSessionId !== before.activeView.pluginSessionId
        && current.runtimeReady && current.viewReady && current.state === 'ready' ? current : null;
    }, 'The changed same-source backend did not reload its own independent window');
    fixtureB.independent.status = refreshed;
    const page = fixtureB.independent.page;
    await waitFor(async () => {
      try { return JSON.parse(await pluginEvaluate('document.querySelector("#status")?.textContent', page)).text === fixtureB.identityValue; }
      catch { return false; }
    }, 'The saved same-source backend did not reactivate its independent UI');
    const runtime = await backend(refreshed, 'acceptance.runtime', {}, page);
    assert.equal(runtime.revision, nextRevision);
    assert.equal(runtime.pluginId, fixtureB.pluginId);
    assert.equal(runtime.sourcePluginId, sourcePluginId);
    assert.equal(runtime.projectId, fixtureB.id);
    assert.notEqual(runtime.pid, previousPid, 'The source backend process was not replaced.');
    fixtureB.identityPid = runtime.pid;
    const cli = await assertIdentityCli(fixtureB, refreshed, fixtureA, page);
    const currentB = await assertDevelopmentIdentity(fixtureB);
    const preservedA = await assertDevelopmentIdentity(fixtureA);
    await assertFormalIdentity(formal, 'production-data');
    assertSourceIdentityHashes(rootA, sourceHashes);
    assertSourceIdentityHashes(rootB, sourceHashesB);
    await screenshot('same-source-b-refreshed.png', page);
    return { previousSessionId: before.activeView.pluginSessionId, sessionId: refreshed.activeView.pluginSessionId, previousPid, runtime, currentB, preservedA, cli };
  });

  await step('stopping and removing development registrations preserve the installed release session and backend', async () => {
    await settings.invoke('dev_stop_project', { projectId: fixtureB.id });
    await assertFormalIdentity(formal, 'production-data');
    await settings.invoke('dev_remove_project', { projectId: fixtureA.id });
    await assertFormalIdentity(formal, 'production-data');
    const repeated = await settings.invoke('dev_import_project', { projectRoot: rootA });
    assert.equal(repeated.pluginId, fixtureA.pluginId);
    const status = await runProject(fixtureA, 'development-a-restored');
    const proof = await backend(status, 'identity.read');
    assert.equal(proof.stored, fixtureA.identityValue);
    assert.equal(proof.file, fixtureA.identityValue);
    for (const root of [rootA, rootB]) assertSourceIdentityHashes(root, root === rootB ? sourceHashesB : sourceHashes);
    return { preservedFormalSession: formal.launch.activation.sessionId, restoredProject: repeated, restoredData: proof };
  });

  await step('developer packaging uses the original source ID in the archive and filename', async () => {
    const packed = await settings.invoke('dev_pack_project', { projectId: fixtureA.id }, 120_000);
    const archive = packageTools.validateArchive(fs.readFileSync(packed.path));
    assert.equal(archive.manifest.id, sourcePluginId);
    assert.equal(path.basename(packed.path), `${sourcePluginId}-${archive.manifest.version}.qplugin`);
    assert.equal(archive.manifest.entry, 'dist/index.html');
    assert(!Object.hasOwn(archive.manifest, 'development'));
    assert(!JSON.stringify(archive.manifest).includes(`.dev.${fixtureA.id}`));
    for (const root of [rootA, rootB]) assertSourceIdentityHashes(root, root === rootB ? sourceHashesB : sourceHashes);
    await assertFormalIdentity(formal, 'production-data');
    return { path: packed.path, sourcePluginId, packageHash: archive.packageHash, files: archive.files.length };
  });

  await step('host restart and reimport retain both stable development identities and their independent data', async () => {
    const restarted = await restartTestHost();
    const restored = await settings.invoke('dev_list_projects');
    assert.equal(restored.length, 2);
    formal = await openFormalIdentity(sourcePluginId);
    await assertFormalIdentity(formal, 'production-data');
    for (const fixture of [fixtureA, fixtureB]) {
      const imported = await settings.invoke('dev_import_project', { projectRoot: fixture.root });
      assert.equal(imported.id, fixture.id);
      assert.equal(imported.pluginId, fixture.pluginId);
      assert.equal(imported.sourcePluginId, sourcePluginId);
      const status = await runProject(fixture, `${fixture.identityValue}-after-restart`);
      await assertIdentityCli(fixture, status, fixture === fixtureA ? fixtureB : fixtureA);
      const proof = await backend(status, 'identity.read');
      assert.equal(proof.stored, fixture.identityValue);
      assert.equal(proof.file, fixture.identityValue);
      fixture.identityPid = proof.pid;
      fixture.independent = await detachDevelopmentIdentity(fixture, status, `${fixture.identityValue}-after-restart`);
      const restoredGeometry = await rpc(fixture.independent.status, 'window.getState', {}, fixture.independent.page);
      assertIdentityGeometry(restoredGeometry, fixture.windowGeometry, 'The restarted development window lost its own persisted geometry');
      if (fixture === fixtureB) await assertDevelopmentIdentity(fixtureA);
      await assertFormalIdentity(formal, 'production-data');
      assertSourceIdentityHashes(fixture.root, fixture === fixtureB ? sourceHashesB : sourceHashes);
    }
    return { ...restarted, identities: restored.map(item => ({ id: item.id, pluginId: item.pluginId, sourcePluginId: item.sourcePluginId })), restoredWindows: [fixtureA, fixtureB].map(fixture => ({ pluginId: fixture.pluginId, ...fixture.windowGeometry })) };
  });

  await step('removing both same-source development projects leaves the release installed and live', async () => {
    for (const fixture of [fixtureA, fixtureB]) {
      await settings.invoke('dev_remove_project', { projectId: fixture.id });
      await assertFormalIdentity(formal, 'production-data');
      assertSourceIdentityHashes(fixture.root, fixture === fixtureB ? sourceHashesB : sourceHashes);
    }
    assert.deepEqual(await settings.invoke('dev_list_projects'), []);
    assert.deepEqual((await settings.invoke('list_plugins')).map(item => item.id), [sourcePluginId]);
    return { sourcePluginId, packageHash, formalSession: formal.launch.activation.sessionId };
  });

  return { sourcePluginId, sourceRoot: rootA, formal, initProject, sourceHashes };
}

function legacyIdentityProject(root, sourceManifest) {
  const canonical = fs.realpathSync(root);
  const packageHash = crypto.createHash('sha256').update(canonical.replace(/^\\\\\?\\/, '').replaceAll('\\', '/').toLowerCase()).digest('hex');
  const manifest = { ...sourceManifest, entry: 'src/index.html', lifecycle: 'on-demand' };
  delete manifest.development;
  return {
    project: { id: packageHash.slice(0, 24), projectRoot: canonical, pluginId: sourceManifest.id, name: sourceManifest.name, version: sourceManifest.version, mode: 'static', developmentEntry: 'src/index.html', manifest, running: false, lastError: null, updatedAt: Date.now() },
    packageHash,
    effectiveId: `${sourceManifest.id}.dev.${packageHash.slice(0, 24)}`,
  };
}

async function verifyLegacyIdentityMigration(coexistence) {
  const entries = [];
  let inactiveProject;
  let formal;
  await step('prepare v1 development registrations with owned old data, existing target data and an installed-source conflict', async () => {
    for (const [kind, sourcePluginId] of [['owned', 'dev.example.legacy-owned'], ['existing-target', 'dev.example.legacy-target'], ['formal-conflict', coexistence.sourcePluginId]]) {
      const root = path.join(runRoot, `legacy-${kind}`);
      fs.cpSync(coexistence.sourceRoot, root, { recursive: true, filter: file => !['.qtools', 'dist'].includes(path.relative(coexistence.sourceRoot, file).split(path.sep)[0]) && !file.endsWith('.qplugin') });
      const sourceManifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
      sourceManifest.id = sourcePluginId;
      sourceManifest.name = `Legacy ${kind} acceptance`;
      fs.writeFileSync(path.join(root, 'manifest.json'), `${JSON.stringify(sourceManifest, null, 2)}\n`);
      const legacy = legacyIdentityProject(root, sourceManifest);
      entries.push({ kind, root, ...legacy, sourceHashes: sourceIdentityHashes(root), sourceValue: `legacy-${kind}-data`, targetValue: kind === 'existing-target' ? 'already-created-target-data' : `legacy-${kind}-data` });
    }
    const missingRoot = path.join(runRoot, 'missing-legacy-source');
    assert.equal(fs.existsSync(missingRoot), false);
    const missingKey = crypto.createHash('sha256').update(missingRoot.replaceAll('\\', '/').toLowerCase()).digest('hex').slice(0, 24);
    inactiveProject = { ...entries.find(entry => entry.kind === 'formal-conflict').project, id: missingKey, projectRoot: missingRoot, name: 'Missing legacy source acceptance' };
    return entries.map(entry => ({ kind: entry.kind, projectId: entry.project.id, sourcePluginId: entry.project.pluginId, effectiveId: entry.effectiveId }));
  });

  await step('migrate the isolated v1 registry without overwriting target state or borrowing installed release data', async () => {
    const restarted = await restartTestHost(() => {
      const { DatabaseSync } = require('node:sqlite');
      const database = new DatabaseSync(path.join(environment.QTOOLS_DATA_DIR, 'qtools.db'));
      try {
        database.exec('BEGIN IMMEDIATE');
        for (const entry of entries) {
          if (entry.kind === 'formal-conflict') continue;
          const permissions = entry.project.manifest.capabilities.map(item => item.id);
          database.prepare('INSERT INTO plugins(id,manifest,package_hash,enabled,permissions,installed_at) VALUES (?,?,?,?,?,?)')
            .run(entry.project.pluginId, JSON.stringify(entry.project.manifest), entry.packageHash, 1, JSON.stringify(permissions), Date.now());
          database.prepare('INSERT INTO plugin_storage(plugin_id,key,value) VALUES (?,?,?)').run(entry.project.pluginId, 'identity', JSON.stringify(entry.sourceValue));
          database.prepare('INSERT INTO plugin_storage(plugin_id,key,value) VALUES (?,?,?)').run(entry.project.pluginId, 'legacy-only', JSON.stringify('preserved-legacy-value'));
          const sourceData = path.join(environment.QTOOLS_DATA_DIR, 'plugin-data', entry.project.pluginId);
          fs.mkdirSync(sourceData, { recursive: true });
          fs.writeFileSync(path.join(sourceData, 'identity.txt'), entry.sourceValue);
          fs.writeFileSync(path.join(sourceData, 'legacy-only.txt'), 'preserved-legacy-file');
          if (entry.kind === 'existing-target') {
            database.prepare('INSERT INTO plugin_storage(plugin_id,key,value) VALUES (?,?,?)').run(entry.effectiveId, 'identity', JSON.stringify(entry.targetValue));
            const targetData = path.join(environment.QTOOLS_DATA_DIR, 'plugin-data', entry.effectiveId);
            fs.mkdirSync(targetData, { recursive: true });
            fs.writeFileSync(path.join(targetData, 'identity.txt'), entry.targetValue);
            fs.writeFileSync(path.join(targetData, 'target-only.txt'), 'preserved-target-file');
          }
        }
        database.exec('COMMIT');
      } catch (error) { try { database.exec('ROLLBACK'); } catch {} throw error; }
      finally { database.close(); }
      fs.writeFileSync(path.join(environment.QTOOLS_DATA_DIR, 'developer-projects.json'), `${JSON.stringify({ version: 1, projects: [...entries.map(entry => entry.project), inactiveProject] }, null, 2)}\n`);
    });
    const restored = await settings.invoke('dev_list_projects');
    assert.equal(restored.length, entries.length + 1);
    for (const entry of entries) {
      const project = restored.find(item => item.id === entry.project.id);
      assert(project, `Legacy project registration disappeared: ${entry.kind}`);
      assert.equal(project.lastError ?? null, null);
      assert.equal(project.sourcePluginId, entry.project.pluginId);
      assert.equal(project.pluginId, entry.effectiveId);
      assert.equal(project.manifest.id, entry.effectiveId);
      entry.fixture = identityFixture(entry.root, project);
      assertSourceIdentityHashes(entry.root, entry.sourceHashes);
    }
    formal = await openFormalIdentity(coexistence.sourcePluginId);
    await assertFormalIdentity(formal, 'production-data');
    assert.deepEqual((await settings.invoke('list_plugins')).map(item => item.id), [coexistence.sourcePluginId]);
    saveJson('identity-legacy-registry.json', { restored, seeded: entries.map(({ kind, project, packageHash, effectiveId }) => ({ kind, project, packageHash, effectiveId })) });
    return { ...restarted, restoredIdentities: restored.map(item => ({ sourcePluginId: item.sourcePluginId, pluginId: item.pluginId })) };
  });

  await step('an inactive old registration cannot stop, remove or read logs from an installed release with the same source ID', async () => {
    const inactive = (await settings.invoke('dev_list_projects')).find(item => item.id === inactiveProject.id);
    assert(inactive?.lastError, 'The missing legacy source was not reported as unavailable.');
    assert.equal(inactive.running, false, 'An inactive legacy registration claimed the installed release session.');
    const logs = await settings.invoke('dev_project_logs', { projectId: inactiveProject.id, cursor: 0, limit: 200 });
    assert(!logs.items.some(item => item.source === 'node'), 'The unavailable source exposed installed release backend logs.');
    await settings.invoke('dev_stop_project', { projectId: inactiveProject.id });
    await assertFormalIdentity(formal, 'production-data');
    await settings.invoke('dev_remove_project', { projectId: inactiveProject.id });
    await assertFormalIdentity(formal, 'production-data');
    assert(!(await settings.invoke('dev_list_projects')).some(item => item.id === inactiveProject.id));
    return { inactiveProjectId: inactiveProject.id, lastError: inactive.lastError, releaseSessionPreserved: true, releasePid: formal.proof.pid };
  });

  for (const entry of entries) {
    await step(`legacy ${entry.kind} migration preserves ownership and both source and target data`, async () => {
      const status = await runProject(entry.fixture, `legacy-${entry.kind}-activation`);
      const proof = await backend(status, 'identity.read');
      assert.equal(proof.pluginId, entry.effectiveId);
      assert.equal(proof.sourcePluginId, entry.project.pluginId);
      assert.equal(proof.projectId, entry.project.id);
      const targetData = path.join(environment.QTOOLS_DATA_DIR, 'plugin-data', entry.effectiveId);
      const sourceData = path.join(environment.QTOOLS_DATA_DIR, 'plugin-data', entry.project.pluginId);
      if (entry.kind === 'formal-conflict') {
        assert.equal(proof.stored ?? null, null, 'An old registry record copied installed release KV into development.');
        assert.equal(proof.file, null, 'An old registry record copied installed release files into development.');
      } else {
        assert.equal(proof.stored, entry.targetValue);
        assert.equal(proof.file, entry.targetValue);
        assert.equal(await rpc(status, 'storage.get', { key: 'legacy-only' }), 'preserved-legacy-value');
        assert.equal(fs.readFileSync(path.join(sourceData, 'identity.txt'), 'utf8'), entry.sourceValue, 'Migration removed or rewrote the legacy data copy.');
        assert.equal(fs.readFileSync(path.join(sourceData, 'legacy-only.txt'), 'utf8'), 'preserved-legacy-file');
        if (entry.kind === 'owned') {
          assert.equal(fs.readFileSync(path.join(targetData, 'legacy-only.txt'), 'utf8'), 'preserved-legacy-file');
        } else {
          assert.equal(fs.readFileSync(path.join(targetData, 'target-only.txt'), 'utf8'), 'preserved-target-file');
          assert.equal(fs.existsSync(path.join(targetData, 'legacy-only.txt')), false, 'Migration merged into an already existing target Node data directory.');
        }
        const { DatabaseSync } = require('node:sqlite');
        const database = new DatabaseSync(path.join(environment.QTOOLS_DATA_DIR, 'qtools.db'), { readOnly: true });
        try {
          assert.equal(database.prepare('SELECT id FROM plugins WHERE id=?').get(entry.project.pluginId), undefined, 'An owned legacy plugin registration was not retired.');
          assert.equal(JSON.parse(database.prepare('SELECT value FROM plugin_storage WHERE plugin_id=? AND key=?').get(entry.project.pluginId, 'identity').value), entry.sourceValue);
        } finally { database.close(); }
      }
      await settings.invoke('dev_stop_project', { projectId: entry.fixture.id });
      await assertFormalIdentity(formal, 'production-data');
      assertSourceIdentityHashes(entry.root, entry.sourceHashes);
      return { kind: entry.kind, proof, legacyCopyPreserved: entry.kind !== 'formal-conflict', sourceFilesPreserved: true };
    });
  }

  await step('migrated registrations survive another restart and can be removed without harming the release', async () => {
    const owned = entries.find(entry => entry.kind === 'owned');
    const ownedStatus = await runProject(owned.fixture, 'delete-migrated-key');
    await backend(ownedStatus, 'identity.delete', { key: 'legacy-only' });
    assert.equal(await rpc(ownedStatus, 'storage.get', { key: 'legacy-only' }), null);
    const restarted = await restartTestHost();
    formal = await openFormalIdentity(coexistence.sourcePluginId);
    await assertFormalIdentity(formal, 'production-data');
    const restoredStatus = await runProject(owned.fixture, 'verify-migration-once');
    assert.equal(await rpc(restoredStatus, 'storage.get', { key: 'legacy-only' }), null, 'Restart revived a key removed from migrated development data.');
    for (const entry of entries) {
      const reimported = await settings.invoke('dev_import_project', { projectRoot: entry.root });
      assert.equal(reimported.pluginId, entry.effectiveId);
      await settings.invoke('dev_remove_project', { projectId: reimported.id });
      await assertFormalIdentity(formal, 'production-data');
      assertSourceIdentityHashes(entry.root, entry.sourceHashes);
    }
    await settings.invoke('uninstall_plugin', { pluginId: coexistence.sourcePluginId });
    assert.deepEqual(await settings.invoke('dev_list_projects'), []);
    assert.deepEqual(await settings.invoke('list_plugins'), []);
    return { ...restarted, migrationDoesNotReviveDeletedKeys: true, onlyTestFixturesRemoved: true, ...assertOnlyTestHost() };
  });
}

async function stopTestHost() {
  if (!host || host.exitCode !== null || !host.pid) return;
  // Kill only this child PID and its tree, never an executable name or a
  // process discovered in the baseline of the user's existing applications.
  try { execFileSync('taskkill.exe', ['/PID', String(host.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 15_000 }); } catch {}
  if (host.exitCode === null) {
    await Promise.race([new Promise(resolve => host.once('exit', resolve)), delay(5000)]);
    if (host.exitCode === null) host.kill();
  }
}

async function main() {
  assert.equal(process.platform, 'win32', 'Desktop acceptance requires Windows WebView2.');
  assert.equal(typeof WebSocket, 'function', 'Run this verifier with Node 22 or newer.');
  for (const file of [executable, path.join(tooling, 'templates.mjs'), path.join(tooling, 'lib.mjs')]) assert(fs.existsSync(file), `Required local test input is missing: ${file}`);
  sdkSource = path.dirname(createRequire(path.join(tooling, 'templates.mjs')).resolve('@qtools/plugin-sdk/node'));
  packageTools = await import(pathToFileURL(path.join(tooling, 'lib.mjs')).href);
  sessionTools = await import(pathToFileURL(path.join(tooling, 'session-client.mjs')).href);
  fs.mkdirSync(artifacts, { recursive: true });
  environment = {
    ...process.env,
    QTOOLS_DATA_DIR: path.join(runRoot, 'data'),
    QTOOLS_CACHE_DIR: path.join(runRoot, 'cache'),
    LOCALAPPDATA: path.join(runRoot, 'localappdata'),
    APPDATA: path.join(runRoot, 'appdata'),
    TEMP: path.join(runRoot, 'temp'),
    TMP: path.join(runRoot, 'temp'),
    WEBVIEW2_USER_DATA_FOLDER: path.join(runRoot, 'webview'),
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${debugPort} --remote-debugging-address=127.0.0.1`,
  };
  for (const name of ['QTOOLS_DATA_DIR', 'QTOOLS_CACHE_DIR', 'LOCALAPPDATA', 'APPDATA', 'TEMP', 'WEBVIEW2_USER_DATA_FOLDER']) fs.mkdirSync(environment[name], { recursive: true });
  result.sdkSource = sdkSource;
  result.existingHostPids = qtoolsProcesses().map(item => item.ProcessId);
  hostLog = fs.createWriteStream(path.join(artifacts, 'host.log'));
  const oldLocalAppData = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = environment.LOCALAPPDATA;
  try {
    await step('ordinary host opens a fresh developer center', async () => {
      await startHost();
      assert.deepEqual(await settings.invoke('dev_list_projects'), []);
      assert.deepEqual(await settings.invoke('list_plugins'), []);
      return assertOnlyTestHost();
    });

    await step('create hybrid and Node templates and copy only the local SDK dependency', async () => {
      for (const template of ['hybrid', 'node']) {
        const root = path.join(runRoot, `${template}-template`);
        const sourcePluginId = `dev.example.developer-backend-${template}`;
        const project = await settings.invoke('dev_create_project', { projectRoot: root, template, id: sourcePluginId, name: `开发后台验收 ${template}` }, 90_000);
        assert.equal(project.sourcePluginId, sourcePluginId);
        assert.equal(project.pluginId, `${sourcePluginId}.dev.${project.id}`);
        assert.equal(project.manifest.id, project.pluginId);
        assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8')).id, sourcePluginId, 'Registering source changed the manifest on disk.');
        const fixture = { template, root, sourcePluginId, pluginId: project.pluginId, id: project.id, backend: path.join(root, 'backend/index.mjs'), revision: 'initial', exports: [] };
        fixtures.push(fixture);
        assert.equal(project.mode, template === 'node' ? 'node' : 'static');
        assert(fs.existsSync(fixture.backend));
        // The CLI creates an initial UI preview. Preserve that evidence outside
        // the project so source execution cannot fall back to generated files.
        const releaseOutput = path.resolve(root, 'dist');
        if (fs.existsSync(releaseOutput)) {
          const preservedOutput = path.resolve(artifacts, `${template}-initial-dist`);
          assert.equal(normalizedPath(path.dirname(releaseOutput)), normalizedPath(root));
          assert.equal(normalizedPath(path.dirname(preservedOutput)), normalizedPath(artifacts));
          fs.renameSync(releaseOutput, preservedOutput);
          fixture.initialReleaseOutput = preservedOutput;
        }
        assert(!fs.existsSync(releaseOutput), 'The source fixture retained release build output.');
        fixture.sdk = installLocalSdk(root);
        instrumentBackend(fixture);
      }
      assert.equal((await settings.invoke('dev_list_projects')).length, 2);
      assert.deepEqual(await settings.invoke('list_plugins'), [], 'Development registration appeared in ordinary plugin management.');
      return fixtures.map(({ template, root, id, sdk, initialReleaseOutput }) => ({ template, root, id, sdk, initialReleaseOutput }));
    });

    for (const fixture of fixtures) {
      let status;
      let proof;
      await step(`${fixture.template} executes the source backend in the current host`, async () => {
        status = await runProject(fixture);
        const runtime = (await settings.invoke('list_plugin_runtimes')).find(item => item.pluginId === fixture.pluginId);
        assert.equal(runtime?.status, 'running');
        assert(Number.isSafeInteger(runtime.pid) && runtime.pid > 0, 'The source backend has no running Node process.');
        assert(!fs.existsSync(path.join(fixture.root, 'dist')), 'Source execution required a release build.');
        await screenshot(`${fixture.template}-source-running.png`);
        saveJson(`${fixture.template}-initial-status.json`, { status, runtime });
        return { ...assertOnlyTestHost(), generation: status.generation, backendPid: runtime.pid };
      });

      await step(`${fixture.template} echo and streamed export use the real Node backend`, async () => {
        let output;
        if (fixture.template === 'hybrid') {
          // The template's own save button invokes its original export handler.
          await pluginEvaluate('document.querySelector("#save").click(); true');
          output = await waitFor(async () => {
            try {
              const value = JSON.parse(await pluginEvaluate('document.querySelector("#status")?.textContent'));
              return value.path && value.bytes === 8 * 1024 * 1024 ? value : null;
            } catch { return null; }
          }, 'The hybrid template save action did not produce its backend export');
          verifyExport(output, 8 * 1024 * 1024, fixture);
        } else {
          output = await backend(status, 'export', { name: 'node-source-export.bin', mebibytes: 1 });
          verifyExport(output, 1024 * 1024, fixture);
        }
        proof = await runtimeProof(fixture, status, 'initial');
        const echo = await backend(status, 'echo', { text: `${fixture.template}-authenticated-echo`, count: 42 });
        assert.equal(echo.text, `${fixture.template}-authenticated-echo`);
        assert.equal(echo.count, 42);
        assert.match(echo.nodeVersion, /^v24\./);
        fixture.stored = { template: fixture.template, text: '保留开发数据', count: 42 };
        await rpc(status, 'storage.set', { key: 'developer-backend-state', value: fixture.stored });
        assert.deepEqual(await rpc(status, 'storage.get', { key: 'developer-backend-state' }), fixture.stored);
        saveJson(`${fixture.template}-source-runtime-proof.json`, proof);
        return { echo, export: output, storage: fixture.stored, source: proof.source, backendPid: proof.pid };
      });

      await step(`${fixture.template} saving backend source restarts its process and view session`, async () => {
        const restarted = await verifySaveRestart(fixture, status, proof);
        status = restarted.status;
        proof = restarted.proof;
        return { generation: status.generation, sessionId: status.activeView.pluginSessionId, backendPid: proof.pid, revision: proof.revision, logEntries: restarted.logEntries };
      });

      await step(`${fixture.template} rejects package management of its registered source identity`, () => verifyManagementBoundary(fixture, status));
      await step(`${fixture.template} removal and reimport preserve source, storage and exported data`, () => verifyRemovePreservesData(fixture));
    }

    await step('only the test host ran and all developer registrations were removed safely', async () => {
      assert.deepEqual(await settings.invoke('dev_list_projects'), []);
      assert.deepEqual(await settings.invoke('list_plugins'), []);
      for (const fixture of fixtures) assert(fs.existsSync(fixture.backend));
      return assertOnlyTestHost();
    });
    const coexistence = await verifyIdentityCoexistence();
    await verifyLegacyIdentityMigration(coexistence);
    result.passed = true;
    result.completedAt = new Date().toISOString();
    saveJson('result.json', result);
    console.log(`PASS: developer backend desktop acceptance completed (${checks.length} checks).`);
    console.log(`Evidence: ${artifacts}`);
  } catch (error) {
    result.error = error.stack || error.message;
    result.failedAt = new Date().toISOString();
    if (launcher) {
      await screenshot('failure-main.png').catch(() => {});
      await launcher.evaluate('document.body?.innerText').then(value => fs.writeFileSync(path.join(artifacts, 'failure-main-body.txt'), value || '')).catch(() => {});
    }
    if (settings) {
      await screenshot('failure-settings.png', settings).catch(() => {});
      await settings.invoke('dev_status').then(value => saveJson('failure-status.json', value)).catch(() => {});
      await settings.invoke('dev_list_projects').then(value => saveJson('failure-projects.json', value)).catch(() => {});
      await settings.invoke('list_plugin_runtimes').then(value => saveJson('failure-runtimes.json', value)).catch(() => {});
      await settings.evaluate('document.body?.innerText').then(value => fs.writeFileSync(path.join(artifacts, 'failure-body.txt'), value || '')).catch(() => {});
    }
    for (const fixture of fixtures) {
      const runtimeLog = path.join(environment.QTOOLS_DATA_DIR, 'plugin-data', fixture.pluginId, 'runtime.log');
      if (fs.existsSync(runtimeLog)) fs.copyFileSync(runtimeLog, path.join(artifacts, `${fixture.template}-runtime.log`));
    }
    saveJson('result.json', result);
    throw error;
  } finally {
    for (const page of [...pages]) page.close();
    await stopTestHost();
    hostLog.end();
    if (oldLocalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = oldLocalAppData;
  }
}

main().catch(error => {
  console.error(error.stack || error.message);
  console.error(`Acceptance evidence: ${artifacts}`);
  process.exitCode = 1;
});
