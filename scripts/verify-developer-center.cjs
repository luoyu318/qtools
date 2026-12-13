'use strict';

// Windows desktop acceptance for source projects in an ordinary Qtools host.
// Every file and process created by this check belongs to its fresh test root.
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
const sourceProject = path.resolve(process.env.QTOOLS_TEST_PLUGIN_PROJECT || path.join(workspace, '..', 'Qtools-Plugins/json-tool'));
const debugPort = Number(process.env.QTOOLS_DEBUG_PORT || 9377);
const runRoot = path.join(workspace, '.test-data', `developer-center-${Date.now()}-${process.pid}`);
const artifacts = path.join(runRoot, 'artifacts');
const templateProject = path.join(runRoot, 'static-template');
const importedProject = path.join(runRoot, 'json-project');
const templateName = '开发者中心静态验收';
const templatePluginId = 'dev.example.developer-center-check';
const markerId = 'developer-center-refresh-marker';
const markerText = '源码自动刷新已生效';
const inputJson = '{"message":"真实宿主联调成功","number":42}';
const cliInputJson = '{"message":"独立命令行联调成功","number":2026}';
const hostVersion = JSON.parse(fs.readFileSync(path.join(workspace, 'package.json'), 'utf8')).version;
const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

let host;
let hostError;
let settings;
let launcher;
let pluginOwner;
let client;
let hostLog;
let environment;
const hosts = [];
const pages = new Set();
const checks = [];
const result = {
  passed: false,
  executable,
  tooling,
  runRoot,
  artifacts,
  entryPoint: 'ordinary-host-settings-developer-center',
  startedAt: new Date().toISOString(),
  checks,
  hostPids: [],
  screenshots: [],
};

function saveJson(name, value) {
  fs.writeFileSync(path.join(artifacts, name), `${JSON.stringify(value, null, 2)}\n`);
}

function hostIsAlive() {
  if (hostError) throw hostError;
  if (host && (host.exitCode !== null || host.signalCode !== null)) throw new Error(`Test host ${host.pid} exited (${host.exitCode ?? host.signalCode}).`);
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
  if (!response.ok) throw new Error(`Desktop debugger returned ${response.status}.`);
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
  const request = (method, params = {}, timeoutMs = 20_000) => new Promise((resolve, reject) => {
    if (socket.readyState !== WebSocket.OPEN) { reject(new Error('Desktop debugger is disconnected.')); return; }
    const id = ++sequence;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Desktop debugger request timed out: ${method}`)); }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    socket.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression, contextId) => {
    const response = await request('Runtime.evaluate', {
      expression, awaitPromise: true, returnByValue: true, userGesture: true,
      ...(contextId === undefined ? {} : { contextId }),
    });
    if (response.exceptionDetails) {
      const exception = response.exceptionDetails.exception;
      throw new Error(exception?.description || String(exception?.value ?? response.exceptionDetails.text ?? 'Desktop page evaluation failed.'));
    }
    return response.result?.value;
  };
  const page = {
    id: target.id,
    request,
    evaluate,
    invoke: (command, args = {}) => evaluate(`window.__TAURI_INTERNALS__.invoke(${JSON.stringify(command)},${JSON.stringify(args)})`),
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

async function clickText(page, text, scope = 'body') {
  await waitFor(() => page.evaluate(`(() => { const root = document.querySelector(${JSON.stringify(scope)}); return Boolean(root && [...root.querySelectorAll('button')].find(item => item.textContent.replace(/\\s+/g, ' ').trim() === ${JSON.stringify(text)} && !item.disabled && item.getClientRects().length)); })()`), `Enabled button did not become available: ${text}`);
  await page.evaluate(`(() => {
    const root = document.querySelector(${JSON.stringify(scope)});
    const button = root && [...root.querySelectorAll('button')].find(item => item.textContent.replace(/\\s+/g, ' ').trim() === ${JSON.stringify(text)});
    if (!button || button.disabled) throw new Error('Enabled button not found: ' + ${JSON.stringify(text)});
    button.click();
  })()`);
}

async function clickLabel(page, label) {
  await waitFor(() => page.evaluate(`Boolean([...document.querySelectorAll('button[aria-label]')].find(item => item.getAttribute('aria-label') === ${JSON.stringify(label)} && !item.disabled && item.getClientRects().length))`), `Enabled button did not become available: ${label}`);
  await page.evaluate(`(() => {
    const button = [...document.querySelectorAll('button[aria-label]')].find(item => item.getAttribute('aria-label') === ${JSON.stringify(label)});
    if (!button || button.disabled) throw new Error('Enabled button not found: ' + ${JSON.stringify(label)});
    button.click();
  })()`);
}

async function fill(page, selector, value) {
  await page.evaluate(`(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    if (!element) throw new Error('Input not found: ' + ${JSON.stringify(selector)});
    const prototype = element.tagName === 'SELECT' ? HTMLSelectElement.prototype : element.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value').set.call(element, ${JSON.stringify(value)});
    element.dispatchEvent(new Event(element.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
  })()`);
}

async function pluginEvaluate(expression, owner = pluginOwner || launcher) {
  const iframeSource = await owner.evaluate('document.querySelector(".plugin-frame-wrap iframe")?.src');
  assert(iframeSource, 'The current plugin owner has no plugin iframe.');
  const { frameTree } = await owner.request('Page.getFrameTree');
  const frames = [];
  const collect = tree => { frames.push(tree.frame); for (const child of tree.childFrames || []) collect(child); };
  collect(frameTree);
  const candidates = frames.filter(frame => frame.id !== frameTree.frame.id && frame.url === iframeSource);
  if (!candidates.length) candidates.push(...frames.filter(frame => frame.id !== frameTree.frame.id && frame.url !== 'about:blank'));
  let lastError;
  for (const frame of candidates) {
    try {
      const world = await owner.request('Page.createIsolatedWorld', { frameId: frame.id, worldName: 'qtools-desktop-acceptance' });
      return await owner.evaluate(expression, world.executionContextId);
    } catch (error) { lastError = error; }
  }
  // Some WebView2 builds expose sandboxed frames as separate debugger targets.
  const target = (await targets()).find(item => item.url === iframeSource && item.webSocketDebuggerUrl);
  if (target) {
    const page = await connectPage(target);
    try { return await page.evaluate(expression); } finally { page.close(); }
  }
  throw new Error(`Cannot inspect the rendered plugin frame${lastError ? `: ${lastError.message}` : '.'}`);
}

async function screenshot(name, currentClient, owner = settings) {
  const output = path.join(artifacts, name);
  if (currentClient) {
    const status = await currentClient.request('status');
    const response = await currentClient.request('screenshot', { generation: status.generation, viewId: status.activeView?.viewId });
    const { decodePngScreenshot } = await import(pathToFileURL(path.join(tooling, 'session-client.mjs')).href);
    fs.writeFileSync(output, decodePngScreenshot(response));
  } else {
    const response = await owner.request('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(output, Buffer.from(response.data, 'base64'));
  }
  result.screenshots.push(output);
  return output;
}

async function runCli(args, json = true) {
  return new Promise((resolve, reject) => {
    const command = spawn(nodeExecutable, [cli, ...args], { cwd: path.dirname(executable), env: environment, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    const timer = setTimeout(() => { command.kill(); reject(new Error(`Independent CLI timed out: ${args.slice(0, 2).join(' ')}`)); }, 60_000);
    command.stdout.on('data', chunk => { stdout += chunk; });
    command.stderr.on('data', chunk => { stderr += chunk; });
    command.once('error', error => { clearTimeout(timer); reject(error); });
    command.once('exit', code => {
      clearTimeout(timer);
      if (code !== 0) { reject(new Error(`Independent CLI failed (${code}): ${stderr || stdout}`)); return; }
      try { resolve(json ? JSON.parse(stdout) : stdout); } catch (error) { reject(new Error(`Independent CLI returned invalid JSON: ${error.message}`)); }
    });
  });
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
  const unexpected = processes.filter(process => process.ProcessId !== host.pid && !baseline.has(process.ProcessId));
  assert.equal(unexpected.length, 0, `Running a project created another Qtools process: ${JSON.stringify(unexpected)}`);
  assert(processes.some(process => process.ProcessId === host.pid), `Test host ${host.pid} is missing from the process list.`);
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
  hostError = undefined;
  host = spawn(executable, [], { cwd: path.dirname(executable), env: environment, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  hosts.push(host);
  if (host.pid) result.hostPids.push(host.pid);
  host.once('error', error => { hostError = error; });
  host.stdout.pipe(hostLog, { end: false });
  host.stderr.pipe(hostLog, { end: false });
  launcher = await pageMatching(target => !target.url.includes('?') && !target.url.startsWith('devtools:'));
  pluginOwner = launcher;
  await waitFor(() => launcher.evaluate('Boolean(document.querySelector(".search-input"))'), 'Launcher did not mount');
  await launcher.invoke('open_settings');
  settings = await pageMatching(target => target.url.includes('?settings'));
  await waitFor(() => settings.evaluate('Boolean(document.querySelector(".settings-shell"))'), 'Settings did not mount');
  await openDeveloperTab();
  return launcher;
}

async function openDeveloperTab() {
  await settings.evaluate(`(() => {
    const button = [...document.querySelectorAll('nav button')].find(item => item.textContent.includes('开发者'));
    if (!button) throw new Error('Developer settings navigation is missing.');
    button.click();
  })()`);
  await waitFor(() => settings.evaluate('Boolean(document.querySelector("section[aria-label=开发者中心]"))'), 'Developer center did not mount');
}

async function connectProject(projectRoot) {
  if (client) { await client.close(); client = undefined; }
  const { waitForSessionDescriptor, SessionClient } = await import(pathToFileURL(path.join(tooling, 'session-client.mjs')).href);
  const descriptor = await waitForSessionDescriptor({ projectRoot, timeoutMs: 45_000 });
  assert.equal(descriptor.pid, host.pid, 'Project execution must use the ordinary host process.');
  client = await SessionClient.fromDescriptor(descriptor);
  await client.connect();
  return waitFor(async () => {
    const status = await client.request('status');
    return status.viewReady && status.runtimeReady && status.state === 'ready' ? status : null;
  }, 'The project did not render inside the current host');
}

async function returnToProjects() {
  if (await launcher.evaluate('Boolean(document.querySelector("button[aria-label=返回搜索]"))')) await clickLabel(launcher, '返回搜索');
  await waitFor(() => launcher.evaluate('Boolean(document.querySelector(".search-input"))'), 'Returning to search failed');
  assert(await settings.evaluate('Boolean(document.querySelector("section[aria-label=开发者中心]")) && !document.querySelector(".plugin-view")'), 'The developer center must remain a project-management page.');
}

const projectScope = id => `.developer-project-card[data-project-id="${id}"]`;

async function expandProject(id) {
  const scope = projectScope(id);
  await settings.evaluate(`(() => { const card = document.querySelector(${JSON.stringify(scope)}); if (!card) throw new Error('Project card missing'); const toggle = card.querySelector('.developer-project-select'); if (toggle.getAttribute('aria-expanded') !== 'true') toggle.click(); })()`);
  await waitFor(() => settings.evaluate(`Boolean(document.querySelector(${JSON.stringify(`${scope} .developer-project-details:not([hidden])`)}))`), 'Project settings did not expand below their card');
  return scope;
}

async function registeredProjects() {
  const projects = await settings.invoke('dev_list_projects');
  assert(projects.some(project => project.pluginId === result.templatePluginId), 'Created project registration disappeared.');
  assert(projects.some(project => project.pluginId === result.importedPluginId), 'Imported project registration disappeared.');
  const visibleNames = await settings.evaluate('[...document.querySelectorAll(".developer-project-title strong")].map(item => item.textContent)');
  assert(visibleNames.includes(templateName), 'Created project is missing from the visible list.');
  assert(visibleNames.includes(result.importedName), 'Imported project is missing from the visible list.');
  return projects;
}

async function closeConnections() {
  if (client) { await client.close().catch(() => {}); client = undefined; }
  for (const page of [...pages]) page.close();
  settings = undefined;
}

async function stopTestHost(process) {
  if (!process || process.exitCode !== null || !process.pid) return;
  // PID-scoped cleanup includes this test's WebView2 children and cannot touch
  // another installed Qtools instance.
  try { execFileSync('taskkill.exe', ['/PID', String(process.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 15_000 }); } catch {}
  if (process.exitCode === null) {
    await Promise.race([new Promise(resolve => process.once('exit', resolve)), delay(5000)]);
    if (process.exitCode === null) process.kill();
  }
}

async function main() {
  assert.equal(process.platform, 'win32', 'Desktop acceptance requires Windows WebView2.');
  assert.equal(typeof WebSocket, 'function', 'Run this verifier with Node 22 or newer.');
  for (const file of [executable, nodeExecutable, cli, path.join(tooling, 'session-client.mjs'), path.join(sourceProject, 'manifest.json'), path.join(sourceProject, 'src/plugin.js')]) {
    assert(fs.existsSync(file), `Required test input is missing: ${file}`);
  }
  fs.mkdirSync(artifacts, { recursive: true });
  const originalManifestPath = path.join(sourceProject, 'manifest.json');
  const originalScriptPath = path.join(sourceProject, 'src/plugin.js');
  const hash = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  const originalHashes = [hash(originalManifestPath), hash(originalScriptPath)];
  const sourceManifest = JSON.parse(fs.readFileSync(originalManifestPath, 'utf8'));
  result.importedSourcePluginId = sourceManifest.id;
  result.importedName = sourceManifest.name;
  const excluded = new Set(['.git', '.qtools', 'node_modules', 'dist', 'tooling']);
  fs.cpSync(sourceProject, importedProject, {
    recursive: true,
    filter: file => !fs.lstatSync(file).isSymbolicLink() && (file === sourceProject || !excluded.has(path.basename(file)) && !file.endsWith('.qplugin')),
  });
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
  const oldLocalAppData = process.env.LOCALAPPDATA;
  const oldAppData = process.env.APPDATA;
  // Descriptor validation and independent CLI discovery must share the host's
  // isolated profile instead of reading the developer's regular application data.
  process.env.LOCALAPPDATA = environment.LOCALAPPDATA;
  process.env.APPDATA = environment.APPDATA;
  result.existingHostPids = qtoolsProcesses().map(process => process.ProcessId);
  hostLog = fs.createWriteStream(path.join(artifacts, 'host.log'));
  let validManifest;
  const manifestPath = path.join(importedProject, 'manifest.json');

  try {
    await step('ordinary host opens the developer center in settings', async () => {
      launcher = await startHost();
      assert.equal((await settings.invoke('dev_list_projects')).length, 0, 'The test must start with a fresh development registry.');
      assert.equal(await settings.evaluate('/隔离实例/.test(document.body.innerText)'), false, 'The removed isolated-instance control is still visible.');
      assertOnlyTestHost();
      await screenshot('01-developer-center.png');
      return { pid: host.pid, settingsTarget: settings.id };
    });

    await step('create a static template through the actual settings form', async () => {
      await clickText(settings, '新建插件', 'section[aria-label=开发者中心]');
      await waitFor(() => settings.evaluate('Boolean(document.querySelector("form[aria-label=新建插件项目]"))'), 'Create project form did not open');
      await fill(settings, '#developer-project-root', templateProject);
      await fill(settings, '#developer-project-name', templateName);
      await fill(settings, '#developer-plugin-id', templatePluginId);
      await fill(settings, '#developer-template', 'ui');
      await clickText(settings, '创建项目', 'form[aria-label=新建插件项目]');
      const project = await waitFor(async () => (await settings.invoke('dev_list_projects')).find(item => path.resolve(item.projectRoot).toLowerCase() === path.resolve(templateProject).toLowerCase()), 'The static project was not created', 90_000);
      assert.equal(project.sourcePluginId, templatePluginId);
      assert.equal(project.pluginId, `${templatePluginId}.dev.${project.id}`);
      assert.equal(project.manifest.id, project.pluginId);
      result.templateProjectId = project.id;
      result.templatePluginId = project.pluginId;
      await waitFor(() => settings.evaluate(`Boolean([...document.querySelectorAll('.developer-project-title strong')].find(item => item.textContent === ${JSON.stringify(templateName)}))`), 'The created project did not appear in the list');
      assert(fs.existsSync(path.join(templateProject, 'src/index.html')));
      return { projectId: project.id, projectRoot: project.projectRoot, mode: project.mode };
    });

    await step('run the static plugin inside the main host page while settings retains its project card', async () => {
      await clickLabel(settings, `运行 ${templateName}`);
      const status = await connectProject(templateProject);
      assert.equal(status.isolated, false);
      assert.equal(status.activeView?.windowLabel, 'main');
      assert.equal(status.pluginId, result.templatePluginId);
      assert(await settings.evaluate('Boolean(document.querySelector(".developer-project-list")) && !document.querySelector(".plugin-view")'), 'The settings window became a plugin runtime.');
      assert(await launcher.evaluate('Boolean(document.querySelector(".plugin-header-actions button[aria-label=独立窗口]"))'), 'The right header is missing the independent-window action.');
      await waitFor(() => pluginEvaluate('document.querySelector("#status")?.textContent === "Ready"'), 'The real host activation did not reach the static template');
      const inspect = await client.request('inspect', { generation: status.generation, viewId: status.activeView.viewId });
      assert(inspect.elements.some(element => element.target === '#save'), 'The static plugin interface was not rendered.');
      saveJson('static-template-status.json', status);
      await screenshot('02-static-template.png', client);
      return { ...assertOnlyTestHost(), generation: status.generation };
    });

    await step('import real JSON source through the form without modifying the original', async () => {
      await returnToProjects();
      await clickText(settings, '导入项目', 'section[aria-label=开发者中心]');
      await waitFor(() => settings.evaluate('Boolean(document.querySelector("form[aria-label=导入本地项目]"))'), 'Import form did not open');
      await fill(settings, '#developer-project-root', importedProject);
      await clickText(settings, '导入项目', 'form[aria-label=导入本地项目]');
      const project = await waitFor(async () => (await settings.invoke('dev_list_projects')).find(item => path.resolve(item.projectRoot).toLowerCase() === path.resolve(importedProject).toLowerCase()), 'The JSON project was not imported');
      assert.equal(project.sourcePluginId, sourceManifest.id);
      assert.equal(project.pluginId, `${sourceManifest.id}.dev.${project.id}`);
      assert.equal(project.manifest.id, project.pluginId);
      result.importedProjectId = project.id;
      result.importedPluginId = project.pluginId;
      await waitFor(() => settings.evaluate(`Boolean([...document.querySelectorAll('.developer-project-title strong')].find(item => item.textContent === ${JSON.stringify(sourceManifest.name)}))`), 'Imported source did not appear in the visible list');
      assert.equal(project.mode, 'static');
      return { projectId: project.id, originalSource: sourceProject, testCopy: importedProject };
    });

    await step('each project expands below its own card and preserves independent form state when collapsed', async () => {
      const templateScope = await expandProject(result.templateProjectId);
      const importedScope = await expandProject(result.importedProjectId);
      await fill(settings, `${templateScope} .developer-run-form input`, 'template command draft');
      await fill(settings, `${importedScope} .developer-run-form input`, 'imported command draft');
      const structure = await settings.evaluate(`(() => [...document.querySelectorAll('.developer-project-card')].map(card => ({ id: card.dataset.projectId, ownDetails: card.querySelector('.developer-project-details')?.parentElement === card, expanded: card.querySelector('.developer-project-select')?.getAttribute('aria-expanded'), controls: card.querySelector('.developer-project-select')?.getAttribute('aria-controls'), detailsId: card.querySelector('.developer-project-details')?.id })))()`);
      assert.equal(structure.length, 2);
      assert(structure.every(card => card.ownDetails && card.expanded === 'true' && card.controls === card.detailsId), 'Project details are detached from their own cards.');
      await settings.evaluate(`document.querySelector(${JSON.stringify(`${templateScope} .developer-project-select`)}).click()`);
      assert.equal(await settings.evaluate(`document.querySelector(${JSON.stringify(`${templateScope} .developer-project-details`)}).hidden`), true);
      assert.equal(await settings.evaluate(`document.querySelector(${JSON.stringify(`${importedScope} .developer-project-details`)}).hidden`), false);
      await expandProject(result.templateProjectId);
      assert.equal(await settings.evaluate(`document.querySelector(${JSON.stringify(`${templateScope} .developer-run-form input`)}).value`), 'template command draft');
      assert.equal(await settings.evaluate(`document.querySelector(${JSON.stringify(`${importedScope} .developer-run-form input`)}).value`), 'imported command draft');
      await fill(settings, `${importedScope} .developer-run-form input`, '');
      await screenshot('02-project-card-details.png');
      return { cards: structure, draftsPreserved: true, independentlyCollapsed: true };
    });

    await step('switch projects in the same host and format real JSON in its UI', async () => {
      await clickLabel(settings, `运行 ${sourceManifest.name}`);
      const status = await connectProject(importedProject);
      assert.equal(status.pluginId, result.importedPluginId);
      assert.equal(status.activeView?.windowLabel, 'main');
      const params = { generation: status.generation, viewId: status.activeView.viewId };
      await client.request('action', { ...params, target: '#source', action: 'fill', value: inputJson });
      await client.request('action', { ...params, target: '#btnFormat', action: 'click' });
      const formatted = await waitFor(async () => {
        const value = await pluginEvaluate('document.querySelector("#source")?.value');
        return value?.includes('\n') && JSON.stringify(JSON.parse(value)) === JSON.stringify(JSON.parse(inputJson)) ? value : null;
      }, 'The JSON source was not actually formatted');
      const renderedResult = await pluginEvaluate('document.querySelector("#resultBody")?.textContent');
      assert(renderedResult.includes('真实宿主联调成功'), 'The actual JSON result pane did not render the parsed data.');
      fs.writeFileSync(path.join(artifacts, 'formatted-result.json'), `${formatted}\n`);
      await screenshot('03-json-formatted.png', client);
      result.firstJsonGeneration = status.generation;
      return { ...assertOnlyTestHost(), generation: status.generation, formattedResult: formatted };
    });

    await step('source edits automatically refresh the real plugin interface', async () => {
      fs.appendFileSync(path.join(importedProject, 'src/plugin.js'), `\n;(() => { const marker = document.createElement('button'); marker.id = ${JSON.stringify(markerId)}; marker.textContent = ${JSON.stringify(markerText)}; marker.style.cssText = 'position:fixed;right:12px;bottom:12px;z-index:2147483647;padding:6px 12px'; marker.addEventListener('click', () => console.info('developer console verified', { value: 42 })); document.body.append(marker); })();\n`);
      const status = await waitFor(async () => {
        const next = await client.request('status');
        if (next.generation <= result.firstJsonGeneration || !next.viewReady || next.state !== 'ready') return null;
        const inspect = await client.request('inspect', { generation: next.generation, viewId: next.activeView?.viewId });
        return inspect.elements.some(element => element.target === `#${markerId}` && element.name === markerText) ? next : null;
      }, 'Saving source did not refresh the visible plugin');
      assert.equal(await pluginEvaluate(`document.querySelector(${JSON.stringify(`#${markerId}`)})?.textContent`), markerText);
      result.reloadedGeneration = status.generation;
      saveJson('source-reload-status.json', status);
      await screenshot('04-source-refreshed.png', client);
      return { ...assertOnlyTestHost(), generation: status.generation, visibleMarker: markerText };
    });

    await step('invalid manifest keeps the last working plugin and recovery refreshes it', async () => {
      validManifest = fs.readFileSync(manifestPath, 'utf8');
      fs.writeFileSync(manifestPath, '{invalid manifest');
      const failed = await waitFor(async () => (await settings.invoke('dev_list_projects')).find(project => project.id === result.importedProjectId && project.lastError), 'A broken source manifest was not reported');
      const working = await client.request('status');
      assert.equal(working.generation, result.reloadedGeneration, 'A failed source update replaced the working generation.');
      assert.equal(working.viewReady, true, 'A failed source update discarded the working plugin view.');
      assert.equal(await pluginEvaluate(`document.querySelector(${JSON.stringify(`#${markerId}`)})?.textContent`), markerText);
      saveJson('invalid-manifest-project.json', failed);
      await screenshot('05-invalid-manifest-preserved.png', client);
      fs.writeFileSync(manifestPath, validManifest);
      validManifest = undefined;
      const recovered = await waitFor(async () => {
        const projects = await settings.invoke('dev_list_projects');
        const project = projects.find(item => item.id === result.importedProjectId);
        const status = await client.request('status');
        return project && !project.lastError && status.generation > working.generation && status.viewReady && status.state === 'ready' ? status : null;
      }, 'The development project did not recover after the manifest was restored');
      await waitFor(() => pluginEvaluate(`document.querySelector(${JSON.stringify(`#${markerId}`)})?.textContent === ${JSON.stringify(markerText)}`), 'The recovered plugin did not render its current source');
      result.recoveredGeneration = recovered.generation;
      await screenshot('06-manifest-recovered.png', client);
      return { error: failed.lastError, preservedGeneration: working.generation, recoveredGeneration: recovered.generation };
    });

    await step('independent CLI performs status, inspect, actions and a real screenshot', async () => {
      const status = await runCli(['session', 'status', '--project', importedProject, '--json']);
      assert.equal(status.pluginId, result.importedPluginId);
      assert.equal(status.activeView?.windowLabel, 'main');
      const inspect = await runCli(['session', 'inspect', '--project', importedProject, '--json']);
      assert(inspect.elements.some(element => element.target === '#source'));
      const fillResult = await runCli(['session', 'action', '--project', importedProject, '--target', '#source', '--fill', '--text', cliInputJson, '--json']);
      const clickResult = await runCli(['session', 'action', '--project', importedProject, '--target', '#btnFormat', '--click', '--json']);
      assert.equal(fillResult.action, 'fill');
      assert.equal(clickResult.action, 'click');
      const formatted = await waitFor(async () => {
        const value = await pluginEvaluate('document.querySelector("#source")?.value');
        return value?.includes('\n') && JSON.stringify(JSON.parse(value)) === JSON.stringify(JSON.parse(cliInputJson)) ? value : null;
      }, 'The independent CLI did not change the actual plugin UI');
      const output = path.join(artifacts, '07-independent-cli.png');
      const image = await runCli(['session', 'screenshot', '--project', importedProject, '--out', output, '--json']);
      assert(image.bytes > 1024 && fs.statSync(output).size === image.bytes, 'The CLI screenshot was not saved.');
      assert(fs.readFileSync(output).subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])), 'The CLI screenshot is not a PNG.');
      result.screenshots.push(output);
      saveJson('independent-cli-status.json', status);
      saveJson('independent-cli-inspect.json', inspect);
      fs.writeFileSync(path.join(artifacts, 'independent-cli-formatted.json'), `${formatted}\n`);
      return { generation: status.generation, actions: [fillResult.action, clickResult.action], screenshot: output, bytes: image.bytes };
    });

    await step('main-page debugging and card-local project logs use the active development session', async () => {
      await clickLabel(launcher, '调试开发插件');
      const status = await client.request('status');
      await client.request('action', { generation: status.generation, viewId: status.activeView.viewId, target: `#${markerId}`, action: 'click' });
      await waitFor(async () => {
        const logs = await settings.invoke('dev_project_logs', { projectId: result.importedProjectId, cursor: 0, limit: 200 });
        return logs.items.some(item => item.source === 'console' && item.message.includes('developer console verified') && item.message.includes('42'));
      }, 'The source console body did not reach the developer log');
      await launcher.invoke('dev_open_devtools', { sessionId: status.activeView.pluginSessionId });
      const scope = await expandProject(result.importedProjectId);
      await clickText(settings, '查看日志', scope);
      await waitFor(() => settings.evaluate(`Boolean(document.querySelector(${JSON.stringify(`${scope} .developer-output pre`)})?.textContent)`), 'The project log panel did not show real log entries');
      const logs = await settings.invoke('dev_project_logs', { projectId: result.importedProjectId, cursor: 0, limit: 200 });
      assert(logs.items.length > 0);
      saveJson('project-logs.json', logs);
      return { devtoolsInvokeSucceeded: true, devtoolsTargetObserved: (await targets()).some(target => target.url.startsWith('devtools:')), logEntries: logs.items.length };
    });

    await step('the matching project card packages source into a validated release archive', async () => {
      const scope = await expandProject(result.importedProjectId);
      await clickText(settings, '打包插件', scope);
      const output = await waitFor(() => settings.evaluate(`document.querySelector(${JSON.stringify(`${scope} .developer-package-result code`)})?.textContent`), 'The project package was not generated', 120_000);
      assert(output.startsWith(importedProject), 'The test package was written outside its source copy.');
      const bytes = fs.readFileSync(output);
      assert(bytes.length > 0);
      const validation = await runCli(['validate', output, '--host-version', hostVersion], false);
      const { validateArchive } = await import(pathToFileURL(path.join(tooling, 'lib.mjs')).href);
      const archive = validateArchive(bytes, hostVersion);
      assert.equal(archive.manifest.id, sourceManifest.id);
      assert.equal(path.basename(output), `${sourceManifest.id}-${sourceManifest.version}.qplugin`, 'The release filename contains the generated development identity.');
      assert.equal(archive.manifest.entry, sourceManifest.entry, 'Release packaging did not preserve the production entry.');
      assert(!Object.hasOwn(archive.manifest, 'development'), 'A release archive contains local development settings.');
      assert(archive.files.some(file => file.path === archive.manifest.entry));
      assert(!archive.files.some(file => file.path.startsWith('.qtools/')), 'A release archive contains local session data.');
      result.package = { path: output, bytes: bytes.length, hash: archive.packageHash, files: archive.files.map(file => file.path) };
      fs.writeFileSync(path.join(artifacts, 'package-validation.txt'), validation);
      return result.package;
    });

    await step('returning and reopening settings retains both development projects', async () => {
      await returnToProjects();
      await registeredProjects();
      await screenshot('08-project-list.png');
      const closedTarget = settings.id;
      await settings.evaluate('setTimeout(() => document.querySelector(".window-controls .window-close").click(), 0); true');
      await waitFor(async () => !(await targets()).some(target => target.id === closedTarget), 'The settings window did not close');
      settings.close();
      settings = undefined;
      await launcher.invoke('open_settings');
      settings = await pageMatching(target => target.url.includes('?settings'));
      await waitFor(() => settings.evaluate('Boolean(document.querySelector(".settings-shell"))'), 'Settings did not reopen');
      await openDeveloperTab();
      await waitFor(() => settings.evaluate('Boolean(document.querySelector(".developer-project-list"))'), 'The registered project list did not reopen');
      assert.equal(await settings.evaluate('document.querySelectorAll(".developer-project-details:not([hidden])").length'), 0, 'Existing projects must reopen collapsed.');
      const projects = await registeredProjects();
      saveJson('registered-projects.json', projects);
      return { projectIds: projects.map(project => project.id), ...assertOnlyTestHost() };
    });

    await step('a full ordinary-host restart restores persistent project registration', async () => {
      await closeConnections();
      await stopTestHost(host);
      host = undefined;
      await waitFor(async () => { try { await assertPortAvailable(); return true; } catch { return false; } }, 'The first test host did not release its debugger port', 20_000);
      launcher = await startHost();
      await waitFor(() => settings.evaluate('document.querySelectorAll(".developer-project-card").length === 2'), 'Development projects did not survive a host restart');
      const projects = await registeredProjects();
      await clickLabel(settings, `运行 ${sourceManifest.name}`);
      const status = await connectProject(importedProject);
      assert.equal(status.pluginId, result.importedPluginId);
      await waitFor(() => pluginEvaluate(`Boolean(document.querySelector(${JSON.stringify(`#${markerId}`)}))`), 'The restored project did not run its actual source');
      await screenshot('09-restarted-project.png', client);
      saveJson('restart-status.json', status);
      return { projectIds: projects.map(project => project.id), ...assertOnlyTestHost() };
    });

    await step('search opens a development command in the same main host page', async () => {
      await returnToProjects();
      await fill(launcher, '.search-input', sourceManifest.name);
      const commandTitle = sourceManifest.contributes.commands[0].title;
      await waitFor(() => launcher.evaluate(`Boolean([...document.querySelectorAll('.app-grid button')].find(button => button.textContent.includes(${JSON.stringify(commandTitle)}) && !button.disabled))`), 'The development command did not appear in actual launcher search');
      await launcher.evaluate(`([...document.querySelectorAll('.app-grid button')].find(button => button.textContent.includes(${JSON.stringify(commandTitle)}))).click()`);
      const searched = await connectProject(importedProject);
      assert.equal(searched.activeView.windowLabel, 'main');
      await waitFor(() => pluginEvaluate(`Boolean(document.querySelector(${JSON.stringify(`#${markerId}`)}))`, launcher), 'The search command did not render the source plugin in the launcher');
      await screenshot('10-search-source-command.png', client);
      return { searchWindow: searched.activeView.windowLabel, ...assertOnlyTestHost() };
    });

    await step('the independent-window action migrates the live development interface and agent target', async () => {
      const before = await client.request('status');
      const preserved = '{"message":"独立窗口保留当前输入","number":2026}';
      await client.request('action', { generation: before.generation, viewId: before.activeView.viewId, target: '#source', action: 'fill', value: preserved });
      await clickLabel(launcher, '独立窗口');
      const target = await pageMatching(item => item.url.includes('?pluginSession='));
      pluginOwner = target;
      const migrated = await waitFor(async () => { const status = await client.request('status'); return status.viewReady && status.runtimeReady && status.activeView?.windowLabel.startsWith('plugin-') ? status : null; }, 'The development binding did not follow the independent window');
      assert.equal(migrated.activeView.pluginSessionId, before.activeView.pluginSessionId, 'Moving the interface unnecessarily replaced the session.');
      assert.equal(migrated.generation, before.generation);
      await waitFor(() => pluginEvaluate(`document.querySelector('#source')?.value === ${JSON.stringify(preserved)}`), 'The independent window lost the current plugin input');
      await waitFor(() => launcher.evaluate('Boolean(document.querySelector(".search-input")) && !document.querySelector(".plugin-view")'), 'The original main-page view was not released after migration');
      assert(await target.evaluate('Boolean(document.querySelector(".plugin-view.is-detached .window-controls")) && Boolean(document.querySelector("button[aria-label=重载开发插件]"))'), 'The independent window lost its native or developer controls.');
      const status = await runCli(['session', 'status', '--project', importedProject, '--json']);
      assert.equal(status.activeView.windowLabel, migrated.activeView.windowLabel);
      const inspect = await runCli(['session', 'inspect', '--project', importedProject, '--json']);
      assert(inspect.elements.some(element => element.target === '#source'));
      await runCli(['session', 'action', '--project', importedProject, '--target', '#btnFormat', '--click', '--json']);
      await waitFor(() => pluginEvaluate('document.querySelector("#source")?.value.includes("\\n")'), 'Agent actions did not reach the independent window');
      await screenshot('11-independent-window-input.png', client);
      saveJson('independent-window-status.json', migrated);
      return { windowLabel: migrated.activeView.windowLabel, sessionId: migrated.activeView.pluginSessionId, inputPreserved: true, agentTargetFollowed: true, ...assertOnlyTestHost() };
    });

    await step('source saves and manual reload keep the independent window usable before a fresh main-page run', async () => {
      const before = await client.request('status');
      const detached = pluginOwner;
      const independentMarker = 'independent-window-source-refresh';
      fs.appendFileSync(path.join(importedProject, 'src/plugin.js'), `\n;(() => { const element = document.createElement('p'); element.id = ${JSON.stringify(independentMarker)}; element.textContent = 'Independent source refresh verified'; document.body.append(element); })();\n`);
      const refreshed = await waitFor(async () => {
        const status = await client.request('status');
        return status.generation > before.generation && status.state === 'ready' && status.viewReady && status.runtimeReady ? status : null;
      }, 'Saving source did not reload the independent development window');
      assert.equal(refreshed.activeView.windowLabel, before.activeView.windowLabel, 'Reload created a different independent window.');
      assert.notEqual(refreshed.activeView.pluginSessionId, before.activeView.pluginSessionId);
      await waitFor(() => pluginEvaluate(`Boolean(document.querySelector('#${independentMarker}'))`), 'The independent window did not display the saved source');
      await assert.rejects(() => detached.invoke('dev_run_project', { projectId: result.importedProjectId, expectedSessionId: before.activeView.pluginSessionId }), /已更新|已结束|过期|失效|不匹配/);
      assert.equal((await client.request('status')).activeView?.pluginSessionId, refreshed.activeView.pluginSessionId, 'An obsolete reload replaced the current independent session.');
      await clickLabel(detached, '重载开发插件');
      const reloaded = await waitFor(async () => {
        const status = await client.request('status');
        return status.generation > refreshed.generation && status.state === 'ready' && status.viewReady && status.runtimeReady ? status : null;
      }, 'The independent-window reload button did not produce a ready development session');
      assert.equal(reloaded.activeView.windowLabel, refreshed.activeView.windowLabel, 'Manual reload moved the independent plugin to a different window.');
      assert.notEqual(reloaded.activeView.pluginSessionId, refreshed.activeView.pluginSessionId);
      await waitFor(() => pluginEvaluate(`Boolean(document.querySelector('#${independentMarker}'))`), 'Manual reload did not keep the latest source visible in the independent window');
      await clickLabel(detached, '调试开发插件');
      const inspect = await runCli(['session', 'inspect', '--project', importedProject, '--json']);
      assert(inspect.elements.some(element => element.target === '#source'));
      const output = path.join(artifacts, '12-independent-source-refreshed.png');
      const image = await runCli(['session', 'screenshot', '--project', importedProject, '--out', output, '--json']);
      assert(image.bytes > 1024 && fs.statSync(output).size === image.bytes);
      result.screenshots.push(output);
      assert.equal((await targets()).filter(item => item.type === 'page' && item.url.includes('?pluginSession=')).length, 1, 'Reload left duplicate independent windows.');
      await detached.evaluate('setTimeout(() => document.querySelector(".window-controls .window-close").click(), 0); true');
      await waitFor(async () => !(await targets()).some(item => item.id === detached.id), 'The refreshed independent window did not close');
      detached.close(); pluginOwner = launcher;
      await waitFor(async () => !(await client.request('status')).activeView, 'Closing the refreshed window left a stale developer view');
      await clickLabel(settings, `运行 ${sourceManifest.name}`);
      const rerun = await connectProject(importedProject);
      assert.equal(rerun.activeView.windowLabel, 'main');
      await waitFor(() => pluginEvaluate(`Boolean(document.querySelector('#${independentMarker}'))`), 'Running again from the project card did not open current source in the main page');
      await screenshot('13-main-page-rerun.png', client);
      saveJson('independent-window-refresh.json', { before, refreshed, reloaded, rerun });
      return { windowLabel: refreshed.activeView.windowLabel, sourceRefreshed: true, manualReloadVerified: true, staleRequestRejected: true, closeCleanedBinding: true, rerunWindow: rerun.activeView.windowLabel, ...assertOnlyTestHost() };
    });

    assert.deepEqual([hash(originalManifestPath), hash(originalScriptPath)], originalHashes, 'The verifier modified the original plugin source.');
    result.originalSourcePreserved = true;
    result.passed = true;
    result.completedAt = new Date().toISOString();
    saveJson('result.json', result);
    console.log(`PASS: developer center desktop acceptance completed (${checks.length} checks).`);
    console.log(`Evidence: ${artifacts}`);
  } catch (error) {
    result.error = error.stack || error.message;
    result.failedAt = new Date().toISOString();
    if (settings) await screenshot('failure-settings.png').catch(() => {});
    if (launcher) await screenshot('failure-main.png', undefined, launcher).catch(() => {});
    if (pluginOwner && pluginOwner !== launcher) await screenshot('failure-independent.png', undefined, pluginOwner).catch(() => {});
    if (client) await client.request('status').then(status => saveJson('failure-status.json', status)).catch(() => {});
    saveJson('result.json', result);
    throw error;
  } finally {
    if (validManifest !== undefined) fs.writeFileSync(manifestPath, validManifest);
    await closeConnections();
    for (const process of hosts) await stopTestHost(process);
    hostLog.end();
    if (oldLocalAppData === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = oldLocalAppData;
    if (oldAppData === undefined) delete process.env.APPDATA; else process.env.APPDATA = oldAppData;
  }
}

main().catch(error => {
  console.error(error.stack || error.message);
  console.error(`Acceptance evidence: ${artifacts}`);
  process.exitCode = 1;
});
