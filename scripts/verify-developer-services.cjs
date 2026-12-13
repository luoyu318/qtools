'use strict';

// Real framework services rendered by an ordinary desktop host. Optional seed
// projects are copied before editing; all host data and outputs stay in runRoot.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const workspace = path.resolve(__dirname, '..');
const executable = path.resolve(process.env.QTOOLS_TEST_EXE || path.join(workspace, 'src-tauri/target/debug/qtools.exe'));
const portable = Boolean(process.env.QTOOLS_TEST_EXE);
const tooling = portable ? path.join(path.dirname(executable), 'resources/qtools-plugin') : path.join(workspace, 'tools/qtools-plugin');
const cli = path.join(tooling, 'bin/qtools-plugin.mjs');
const nodeExecutable = portable ? path.join(path.dirname(executable), 'node/node.exe') : process.execPath;
const debugPort = Number(process.env.QTOOLS_DEBUG_PORT || 9387);
const runRoot = path.join(workspace, '.test-data', `developer-services-${Date.now()}-${process.pid}`);
const artifacts = path.join(runRoot, 'artifacts');
const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
const checks = [];
const result = { passed: false, executable, tooling, runRoot, artifacts, startedAt: new Date().toISOString(), checks, projects: [], screenshots: [] };
const processes = [];
const pages = new Set();
const streams = [];
let host;
let hostError;
let service;
let launcher;
let settings;
let client;
let environment;

function saveJson(name, value) {
  fs.writeFileSync(path.join(artifacts, name), `${JSON.stringify(value, null, 2)}\n`);
}

function checkProcesses() {
  if (hostError) throw hostError;
  for (const process of [host, service]) {
    if (process && (process.exitCode !== null || process.signalCode !== null)) throw new Error(`Test process ${process.pid} exited (${process.exitCode ?? process.signalCode}).`);
  }
}

async function waitFor(check, message, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    checkProcesses();
    try { const value = await check(); if (value) return value; } catch (error) { lastError = error; }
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

async function assertPortAvailable(port) {
  assert(Number.isInteger(port) && port >= 1024 && port <= 65535, 'Test ports must be integers from 1024 to 65535.');
  await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', () => reject(new Error(`Test port ${port} is occupied.`)));
    server.listen(port, '127.0.0.1', () => server.close(resolve));
  });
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
  const contexts = new Map();
  let sequence = 0;
  socket.addEventListener('message', event => {
    const message = JSON.parse(String(event.data));
    if (message.method === 'Runtime.executionContextCreated') contexts.set(message.params.context.id, message.params.context);
    if (message.method === 'Runtime.executionContextDestroyed') contexts.delete(message.params.executionContextId);
    if (message.method === 'Runtime.executionContextsCleared') contexts.clear();
    const call = pending.get(message.id);
    if (!call) return;
    pending.delete(message.id);
    clearTimeout(call.timer);
    if (message.error) call.reject(new Error(message.error.message)); else call.resolve(message.result);
  });
  socket.addEventListener('close', () => {
    for (const call of pending.values()) { clearTimeout(call.timer); call.reject(new Error('Desktop debugger page closed.')); }
    pending.clear();
  });
  const request = (method, params = {}) => new Promise((resolve, reject) => {
    if (socket.readyState !== WebSocket.OPEN) { reject(new Error('Desktop debugger is disconnected.')); return; }
    const id = ++sequence;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Desktop debugger request timed out: ${method}`)); }, 20_000);
    pending.set(id, { resolve, reject, timer });
    socket.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression, contextId) => {
    const response = await request('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true, ...(contextId === undefined ? {} : { contextId }) });
    if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description || response.exceptionDetails.text);
    return response.result?.value;
  };
  const page = { id: target.id, request, evaluate, contexts, invoke: (command, args = {}) => evaluate(`window.__TAURI_INTERNALS__.invoke(${JSON.stringify(command)},${JSON.stringify(args)})`), close: () => { pages.delete(page); socket.close(); } };
  pages.add(page);
  await request('Page.enable');
  await request('Runtime.enable');
  return page;
}

async function pageMatching(predicate) {
  const target = await waitFor(async () => (await targets()).find(item => item.type === 'page' && predicate(item)), 'The desktop WebView did not become available');
  return connectPage(target);
}

async function clickText(text, scope = 'body') {
  await waitFor(() => settings.evaluate(`(() => { const root = document.querySelector(${JSON.stringify(scope)}); return Boolean(root && [...root.querySelectorAll('button')].find(item => item.textContent.replace(/\\s+/g, ' ').trim() === ${JSON.stringify(text)} && !item.disabled && item.getClientRects().length)); })()`), `Enabled button did not become available: ${text}`);
  await settings.evaluate(`(() => { const root = document.querySelector(${JSON.stringify(scope)}); const button = root && [...root.querySelectorAll('button')].find(item => item.textContent.replace(/\\s+/g, ' ').trim() === ${JSON.stringify(text)}); if (!button || button.disabled) throw new Error('Enabled button not found: ' + ${JSON.stringify(text)}); button.click(); })()`);
}

async function fill(selector, value) {
  await settings.evaluate(`(() => { const element = document.querySelector(${JSON.stringify(selector)}); if (!element) throw new Error('Input not found.'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(element, ${JSON.stringify(value)}); element.dispatchEvent(new Event('input', { bubbles: true })); })()`);
}

async function pluginEvaluate(expression) {
  const iframeSource = await launcher.evaluate('document.querySelector(".plugin-frame-wrap iframe")?.src');
  assert(iframeSource, 'The main host window has no plugin iframe.');
  const { frameTree } = await launcher.request('Page.getFrameTree');
  const frames = [];
  const collect = tree => { frames.push(tree.frame); for (const child of tree.childFrames || []) collect(child); };
  collect(frameTree);
  for (const frame of frames.filter(frame => frame.url === iframeSource && frame.id !== frameTree.frame.id)) {
    const context = [...launcher.contexts.values()].find(context => context.auxData?.frameId === frame.id && context.auxData?.isDefault);
    if (context) return launcher.evaluate(expression, context.id);
    const world = await launcher.request('Page.createIsolatedWorld', { frameId: frame.id, worldName: 'qtools-framework-acceptance' });
    return launcher.evaluate(expression, world.executionContextId);
  }
  const target = (await targets()).find(item => item.url === iframeSource && item.webSocketDebuggerUrl);
  if (target) { const page = await connectPage(target); try { return await page.evaluate(expression); } finally { page.close(); } }
  throw new Error('Cannot inspect the actual plugin iframe.');
}

async function capture(name, page = launcher) {
  const image = await page.request('Page.captureScreenshot', { format: 'png' });
  const output = path.join(artifacts, name);
  fs.writeFileSync(output, Buffer.from(image.data, 'base64'));
  result.screenshots.push(output);
  return output;
}

function readStoredText(pluginId) {
  const { DatabaseSync } = require('node:sqlite');
  const database = new DatabaseSync(path.join(environment.QTOOLS_DATA_DIR, 'qtools.db'), { readOnly: true });
  try {
    const row = database.prepare('SELECT value FROM plugin_storage WHERE plugin_id=? AND key=?').get(pluginId, 'text');
    return row ? JSON.parse(row.value) : undefined;
  } finally { database.close(); }
}

async function runCommand(executablePath, args, cwd, logName, timeoutMs = 180_000) {
  return new Promise((resolve, reject) => {
    const command = spawn(executablePath, args, { cwd, windowsHide: true, env: environment || process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    processes.push(command);
    let output = '';
    command.stdout.on('data', chunk => { output += chunk; });
    command.stderr.on('data', chunk => { output += chunk; });
    const timer = setTimeout(() => { void stopProcess(command); reject(new Error(`Command timed out: ${args[0]}`)); }, timeoutMs);
    command.once('error', error => { clearTimeout(timer); reject(error); });
    command.once('exit', code => {
      clearTimeout(timer);
      fs.writeFileSync(path.join(artifacts, logName), output);
      if (code !== 0) reject(new Error(`Command failed (${code}); see ${logName}: ${output.slice(-2000)}`)); else resolve(output);
    });
  });
}

async function stopProcess(process) {
  if (!process || process.exitCode !== null || process.signalCode !== null || !process.pid) return;
  // Only the exact PID created by this verifier and its descendants are stopped.
  try { execFileSync('taskkill.exe', ['/PID', String(process.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 15_000 }); } catch {}
  if (process.exitCode === null && process.signalCode === null) await Promise.race([new Promise(resolve => process.once('exit', resolve)), delay(5000)]);
}

async function prepareProject(template) {
  const root = path.join(runRoot, template);
  const seed = process.env[`QTOOLS_TEST_${template.toUpperCase()}_PROJECT`];
  if (seed) {
    const original = path.resolve(seed);
    assert(fs.existsSync(path.join(original, 'manifest.json')), `Seed project missing: ${original}`);
    const excluded = new Set(['.git', '.qtools', 'dist']);
    fs.cpSync(original, root, { recursive: true, filter: file => {
      const relative = path.relative(original, file);
      const topLevel = relative.split(path.sep)[0];
      return !fs.lstatSync(file).isSymbolicLink() && !excluded.has(topLevel) && !file.endsWith('.qplugin');
    } });
  } else {
    await runCommand(nodeExecutable, [cli, 'init', root, '--template', template, '--id', `dev.example.${template}-service-check`, '--name', `${template} service acceptance`], workspace, `${template}-init.log`);
  }
  const packageFile = path.join(root, 'package.json');
  const metadata = JSON.parse(fs.readFileSync(packageFile, 'utf8'));
  assert.equal(metadata.scripts.dev, 'vite --host 127.0.0.1');
  assert.equal(metadata.qtools.build, 'npm run build');
  if (!fs.existsSync(path.join(root, 'node_modules/vite/bin/vite.js'))) {
    const npmCli = process.env.npm_execpath || path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');
    assert(fs.existsSync(npmCli), 'npm CLI missing; supply template projects with installed dependencies through QTOOLS_TEST_REACT_PROJECT and QTOOLS_TEST_VUE_PROJECT.');
    await runCommand(process.execPath, [npmCli, 'install', '--ignore-scripts', '--no-audit', '--no-fund'], root, `${template}-install.log`);
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
  assert.equal(manifest.development.entry, 'http://127.0.0.1:5173/');
  assert.equal(manifest.entry, 'dist/index.html');
  assert(!fs.existsSync(path.join(root, 'dist')), 'A development service should run without release assets.');
  const app = path.join(root, template === 'react' ? 'src/App.jsx' : 'src/App.vue');
  const project = { template, root, manifest, app, source: fs.readFileSync(app, 'utf8') };
  result.projects.push({ template, root, sourcePluginId: manifest.id, seed: seed ? path.resolve(seed) : undefined, initialSourceHash: crypto.createHash('sha256').update(project.source).digest('hex') });
  return project;
}

async function startService(project) {
  await assertPortAvailable(5173);
  const output = fs.createWriteStream(path.join(artifacts, `${project.template}-vite.log`));
  streams.push(output);
  service = spawn(nodeExecutable, [path.join(project.root, 'node_modules/vite/bin/vite.js'), '--host', '127.0.0.1'], { cwd: project.root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  processes.push(service);
  service.stdout.pipe(output, { end: false });
  service.stderr.pipe(output, { end: false });
  await waitFor(async () => { const response = await fetch(project.manifest.development.entry, { signal: AbortSignal.timeout(1000) }); return response.ok && (await response.text()).includes('/@vite/client'); }, 'The real Vite server did not start');
}

async function connectProject(project) {
  if (client) { await client.close(); client = undefined; }
  const { waitForSessionDescriptor, SessionClient } = await import(pathToFileURL(path.join(tooling, 'session-client.mjs')).href);
  const descriptor = await waitForSessionDescriptor({ projectRoot: project.root, timeoutMs: 45_000 });
  assert.equal(descriptor.pid, host.pid, 'Development must use the ordinary host process.');
  assert(descriptor.capabilities.includes('load-source'));
  client = await SessionClient.fromDescriptor(descriptor);
  await client.connect();
  return waitFor(async () => { const status = await client.request('status'); return status.state === 'ready' && status.viewReady ? status : null; }, 'The framework plugin did not become ready in the ordinary host');
}

async function verifyFramework(project) {
  const { template } = project;
  await step(`${template}: start the actual Vite service and import through settings`, async () => {
    await startService(project);
    await clickText('导入项目', 'section[aria-label=开发者中心]');
    await waitFor(() => settings.evaluate('Boolean(document.querySelector("form[aria-label=导入本地项目]"))'), 'The import form did not open');
    await fill('#developer-project-root', project.root);
    await clickText('导入项目', 'form[aria-label=导入本地项目]');
    const imported = await waitFor(async () => (await settings.invoke('dev_list_projects')).find(item => path.resolve(item.projectRoot).toLowerCase() === path.resolve(project.root).toLowerCase()), 'The framework project was not registered');
    assert.equal(imported.mode, 'server');
    assert.equal(imported.sourcePluginId, project.manifest.id);
    assert.equal(imported.pluginId, `${project.manifest.id}.dev.${imported.id}`);
    assert.equal(imported.manifest.id, imported.pluginId);
    project.id = imported.id;
    project.pluginId = imported.pluginId;
    result.projects.find(item => item.root === project.root).pluginId = imported.pluginId;
    await waitFor(() => settings.evaluate(`Boolean(document.querySelector('button[aria-label=${JSON.stringify(`运行 ${project.manifest.name}`)}]:not(:disabled)'))`), 'The framework run button did not become available');
    await settings.evaluate(`document.querySelector('button[aria-label=${JSON.stringify(`运行 ${project.manifest.name}`)}]').click()`);
    const status = await connectProject(project);
    assert.equal(status.isolated, false);
    assert.equal(status.activeView.windowLabel, 'main');
    assert.equal(await settings.evaluate('Boolean(document.querySelector(".developer-plugin-host, .plugin-frame-wrap iframe"))'), false, 'Project management must stay in settings.');
    await waitFor(() => pluginEvaluate('document.querySelector("p[role=status]")?.textContent === "Ready"'), 'The real host activation did not reach the framework template');
    assert.equal(await launcher.evaluate('Boolean(document.querySelector(".plugin-header-actions button[aria-label=独立窗口]"))'), true, 'The main plugin header must expose its independent-window action.');
    await capture(`${template}-01-ready.png`);
    project.initialStatus = status;
    saveJson(`${template}-status.json`, status);
    return { hostPid: host.pid, servicePid: service.pid, mode: imported.mode, releaseDistAbsent: !fs.existsSync(path.join(project.root, 'dist')) };
  });

  const input = `Preserve ${template} editor state after live source updates`;
  await step(`${template}: real SDK storage writes the host database`, async () => {
    const status = await client.request('status');
    const params = { generation: status.generation, viewId: status.activeView.viewId };
    await client.request('action', { ...params, target: 'textarea', action: 'fill', value: input });
    await client.request('action', { ...params, target: 'button', action: 'click' });
    await waitFor(() => pluginEvaluate('document.querySelector("p[role=status]")?.textContent === "Saved in this plugin namespace"'), 'The framework save button did not complete its real SDK call');
    assert.equal(readStoredText(project.pluginId), input, 'The SDK did not store the editor contents in the host database.');
    assert.equal(readStoredText(project.manifest.id), undefined, 'Development storage leaked into the source plugin namespace.');
    return { pluginId: project.pluginId, sourcePluginId: project.manifest.id, key: 'text', hostDatabaseVerified: true };
  });

  await step(`${template}: HMR changes the rendered UI and preserves editor state`, async () => {
    const before = await client.request('status');
    const documentMarker = `${template}-${crypto.randomBytes(8).toString('hex')}`;
    await pluginEvaluate(`document.documentElement.dataset.frameworkDocument = ${JSON.stringify(documentMarker)}`);
    const originalTitle = `Qtools ${template === 'react' ? 'React' : 'Vue'} plugin`;
    const changedTitle = `Qtools ${template} live update verified`;
    assert(project.source.includes(originalTitle), 'The project is not the expected final template.');
    fs.writeFileSync(project.app, project.source.replace(originalTitle, changedTitle));
    await waitFor(() => pluginEvaluate(`document.querySelector('h1')?.textContent === ${JSON.stringify(changedTitle)}`), 'Vite did not update the actual plugin interface');
    assert.equal(await pluginEvaluate('document.querySelector("textarea")?.value'), input, 'The framework lost its editor state during HMR.');
    assert.equal(await pluginEvaluate('document.documentElement.dataset.frameworkDocument'), documentMarker, 'A full document reload replaced the HMR update.');
    const after = await client.request('status');
    assert.equal(after.generation, before.generation, 'The host rebuilt a release generation during framework HMR.');
    assert.equal(after.activeView.pluginSessionId, before.activeView.pluginSessionId, 'The host replaced the plugin session during HMR.');
    await capture(`${template}-02-hmr-input-preserved.png`);
    saveJson(`${template}-hmr-status.json`, after);
    return { title: changedTitle, editorPreserved: true, documentPreserved: true, sessionPreserved: true, generation: after.generation };
  });

  await step(`${template}: SDK storage remains connected after HMR`, async () => {
    const status = await client.request('status');
    const nextInput = `${input}; SDK after HMR`;
    await client.request('action', { generation: status.generation, viewId: status.activeView.viewId, target: 'textarea', action: 'fill', value: nextInput });
    await client.request('action', { generation: status.generation, viewId: status.activeView.viewId, target: 'button', action: 'click' });
    await waitFor(() => readStoredText(project.pluginId) === nextInput, 'The SDK bridge stopped writing to the host database after HMR');
    const logs = await settings.invoke('dev_project_logs', { projectId: project.id, cursor: 0, limit: 200 });
    saveJson(`${template}-logs.json`, logs);
    await launcher.evaluate(`(() => { const button = document.querySelector('button[aria-label="返回搜索"]'); if (!button || button.disabled) throw new Error('The main plugin back button is unavailable.'); button.click(); })()`);
    await waitFor(() => launcher.evaluate('Boolean(document.querySelector(".search-input")) && !document.querySelector(".plugin-view")'), 'The main host did not return to search');
    assert.equal(await settings.evaluate('Boolean(document.querySelector("section[aria-label=开发者中心]"))'), true, 'The developer center must remain available after leaving the plugin.');
    await settings.invoke('dev_stop_project', { projectId: project.id });
    await client.close();
    client = undefined;
    await stopProcess(service);
    service = undefined;
    fs.writeFileSync(project.app, project.source);
    return { logEntries: logs.items.length, serviceStopped: true };
  });
}

async function main() {
  assert.equal(process.platform, 'win32', 'Desktop acceptance requires Windows WebView2.');
  assert.equal(typeof WebSocket, 'function', 'Run this verifier with Node 22 or newer.');
  assert(fs.existsSync(executable), `Desktop executable missing: ${executable}`);
  assert(fs.existsSync(cli), `Plugin CLI missing: ${cli}`);
  fs.mkdirSync(artifacts, { recursive: true });
  const projects = [];
  const oldLocalAppData = process.env.LOCALAPPDATA;
  const oldAppData = process.env.APPDATA;
  try {
    for (const template of ['react', 'vue']) projects.push(await prepareProject(template));
    environment = {
      ...process.env,
      QTOOLS_DATA_DIR: path.join(runRoot, 'data'), QTOOLS_CACHE_DIR: path.join(runRoot, 'cache'),
      LOCALAPPDATA: path.join(runRoot, 'localappdata'), APPDATA: path.join(runRoot, 'appdata'),
      TEMP: path.join(runRoot, 'temp'), TMP: path.join(runRoot, 'temp'), WEBVIEW2_USER_DATA_FOLDER: path.join(runRoot, 'webview'),
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${debugPort} --remote-debugging-address=127.0.0.1`,
    };
    for (const key of ['QTOOLS_DATA_DIR', 'QTOOLS_CACHE_DIR', 'LOCALAPPDATA', 'APPDATA', 'TEMP', 'WEBVIEW2_USER_DATA_FOLDER']) fs.mkdirSync(environment[key], { recursive: true });
    process.env.LOCALAPPDATA = environment.LOCALAPPDATA;
    process.env.APPDATA = environment.APPDATA;
    await step('ordinary host opens its developer center', async () => {
      await assertPortAvailable(debugPort);
      const output = fs.createWriteStream(path.join(artifacts, 'host.log'));
      streams.push(output);
      host = spawn(executable, [], { cwd: path.dirname(executable), env: environment, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      processes.push(host);
      host.once('error', error => { hostError = error; });
      host.stdout.pipe(output, { end: false }); host.stderr.pipe(output, { end: false });
      launcher = await pageMatching(target => !target.url.includes('?') && !target.url.startsWith('devtools:'));
      await waitFor(() => launcher.evaluate('Boolean(document.querySelector(".search-input"))'), 'The launcher did not mount');
      await launcher.invoke('open_settings');
      settings = await pageMatching(target => target.url.includes('?settings'));
      await waitFor(() => settings.evaluate('Boolean(document.querySelector(".settings-shell"))'), 'Settings did not mount');
      await settings.evaluate(`[...document.querySelectorAll('nav button')].find(button => button.textContent.includes('开发者')).click()`);
      await waitFor(() => settings.evaluate('Boolean(document.querySelector("section[aria-label=开发者中心]"))'), 'The developer center did not mount');
      return { hostPid: host.pid };
    });
    for (const project of projects) await verifyFramework(project);
    result.passed = true;
    result.completedAt = new Date().toISOString();
    saveJson('result.json', result);
    console.log(`PASS: framework desktop acceptance completed (${checks.length} checks).`);
    console.log(`Evidence: ${artifacts}`);
  } catch (error) {
    result.error = error.stack || error.message;
    result.failedAt = new Date().toISOString();
    if (launcher) await capture('failure-main.png').catch(() => {});
    if (settings) await capture('failure-settings.png', settings).catch(() => {});
    if (client) await client.request('status').then(status => saveJson('failure-status.json', status)).catch(() => {});
    saveJson('result.json', result);
    throw error;
  } finally {
    if (client) await client.close().catch(() => {});
    for (const page of [...pages]) page.close();
    for (const process of [...processes].reverse()) await stopProcess(process);
    for (const project of projects) fs.writeFileSync(project.app, project.source);
    for (const stream of streams) stream.end();
    if (oldLocalAppData === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = oldLocalAppData;
    if (oldAppData === undefined) delete process.env.APPDATA; else process.env.APPDATA = oldAppData;
  }
}

main().catch(error => {
  console.error(error.stack || error.message);
  console.error(`Acceptance evidence: ${artifacts}`);
  process.exitCode = 1;
});
