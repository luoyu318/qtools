// Observe the shipped Launcher through its real WebView and Tauri IPC. This
// harness never clicks an application/file result or invokes execute_entry.
// Usage: node scripts/verify-search-desktop.cjs <current.exe> [evidence-dir]
//        [--baseline <baseline.exe>] [--port 9371]
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { parseArgs } = require('node:util');

const workspace = path.resolve(__dirname, '..');
const json = JSON.stringify;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const fixtureTitle = 'Qtools isolated search verification';
const absentQuery = 'qtools-no-such-indexed-file-8dfe6674';

async function waitFor(check, message, timeout = 20000, interval = 20) {
  const start = performance.now();
  while (performance.now() - start < timeout) {
    const result = await check();
    if (result) return result;
    await sleep(interval);
  }
  throw new Error(message);
}

async function requireFreePort(port) {
  const server = net.createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  await new Promise(resolve => server.close(resolve));
}

async function connect(target) {
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  let sequence = 0;
  const pending = new Map();
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(String(data)); const item = pending.get(message.id);
    if (!item) return;
    pending.delete(message.id); clearTimeout(item.timer);
    if (message.error) item.reject(new Error(message.error.message)); else item.resolve(message.result);
  });
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++sequence; const timer = setTimeout(() => { pending.delete(id); reject(new Error('CDP timeout')); }, 20000);
    pending.set(id, { resolve, reject, timer }); socket.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async expression => {
    const result = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
    if (result.exceptionDetails) throw new Error('Renderer evaluation failed');
    return result.result.value;
  };
  return { call, evaluate, invoke: (command, args = {}) => evaluate(`window.__TAURI_INTERNALS__.invoke(${json(command)},${json(args)})`), close: () => socket.close() };
}

async function click(page, selector) {
  const point = await page.evaluate(`(()=>{const e=document.querySelector(${json(selector)});if(!e||e.disabled)throw Error('Click target unavailable');const r=e.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`);
  for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await page.call('Input.dispatchMouseEvent', {
    type, ...point, ...(type === 'mouseMoved' ? {} : { button: 'left', clickCount: 1 }),
  });
}

async function query(page, label, text) {
  const existing = await page.evaluate('document.querySelector(".search-input")?.value');
  if (existing === text) {
    await click(page, '.search-input');
    for (const type of ['keyDown', 'keyUp']) await page.call('Input.dispatchKeyEvent', { type, key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 });
    const refresh = 'qtools-audit-refresh-' + Date.now();
    await page.call('Input.insertText', { text: refresh });
    await waitFor(() => page.evaluate(`document.querySelector('.search-input')?.value===${json(refresh)}`), 'WebView refresh input did not arrive');
  }
  await click(page, '.search-input');
  for (const type of ['keyDown', 'keyUp']) await page.call('Input.dispatchKeyEvent', { type, key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 });
  await page.evaluate(`window.__qtoolsSearchAudit.arm(${json(label)},${json(text)})`);
  if (text) await page.call('Input.insertText', { text });
  else for (const type of ['keyDown', 'keyUp']) await page.call('Input.dispatchKeyEvent', { type, key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
  await waitFor(() => page.evaluate(`document.querySelector('.search-input')?.value===${json(text)}`), 'WebView query input did not arrive');
}

function installObserver() {
  const native = window.__TAURI_INTERNALS__;
  if (!native || !native.callbacks || !native.runCallback || !native.convertFileSrc) throw Error('Tauri IPC observation unavailable');
  const ipc = window.chrome?.webview ?? window.ipc;
  if (!ipc || typeof ipc.postMessage !== 'function') throw Error('Tauri postMessage observation unavailable');
  const originalFetch = window.fetch;
  const originalPost = ipc.postMessage;
  const searchUrl = native.convertFileSrc('search', 'ipc');
  const state = { records: [], samples: [], active: null, armed: null, errors: [], executions: 0 };
  const now = () => performance.now();
  const input = () => document.querySelector('.search-input');
  const current = () => state.active && state.records.findLast(record => record.sequence > state.active.after && record.query === state.active.query);
  const app = () => [...document.querySelectorAll('.app-card')].find(button => button.querySelector('.app-name')?.textContent === 'Qtools isolated search verification');
  const observe = () => {
    const sample = state.active; if (!sample || input()?.value !== sample.query) return;
    const record = current(); const time = now(); const card = app();
    if (record?.responseAt != null && card && !card.disabled && sample.appAt == null) sample.appAt = time;
    if (record?.fileAt != null && document.querySelector('.file-result-row:not(:disabled)') && sample.fileAt == null) sample.fileAt = time;
    if (record?.responseAt != null && document.querySelector('#search-results')?.getAttribute('aria-busy') === 'false' && sample.settledAt == null) sample.settledAt = time;
    if (!sample.query && !document.querySelector('.file-search-section') && sample.hiddenAt == null) sample.hiddenAt = time;
    if (card && !card.disabled && record?.response?.filesPending && record?.fileAt == null) sample.appBeforeFiles = true;
  };
  document.addEventListener('input', event => {
    if (!event.target.matches?.('.search-input') || !state.armed || event.target.value !== state.armed.query) return;
    const armed = state.armed; state.armed = null;
    state.active = { ...armed, after: state.records.length, started: now(), appAt: null, fileAt: null, settledAt: null, hiddenAt: null, appBeforeFiles: false };
    state.samples.push(state.active);
  }, true);
  document.addEventListener('click', event => {
    if (!event.target.closest?.('[aria-label="清空搜索"]') || !state.armed || state.armed.query !== '') return;
    state.active = { ...state.armed, after: state.records.length, started: now(), appAt: null, fileAt: null, settledAt: null, hiddenAt: null, appBeforeFiles: false };
    state.armed = null; state.samples.push(state.active);
  }, true);
  const mutation = new MutationObserver(observe);
  mutation.observe(document.querySelector('#search-results'), { subtree: true, childList: true, attributes: true, attributeFilter: ['disabled', 'aria-busy'] });
  function captureChannel(record, id) {
    if (!Number.isSafeInteger(id)) return;
    const callback = native.callbacks.get(id);
    if (typeof callback !== 'function') { state.errors.push('missing-channel'); return; }
    record.channelId = id; record.channelCallback = callback; record.channelIndex = 0;
    native.callbacks.set(id, raw => {
      if (raw?.message?.fileSearchStatus) {
        const response = raw.message; record.fileAt = now(); record.fileStatus = response.fileSearchStatus.state;
        record.files = response.files ?? []; record.lastBatch = response;
      }
      if (Number.isSafeInteger(raw?.index)) record.channelIndex = Math.max(record.channelIndex, raw.index + 1);
      callback(raw);
    });
  }
  function recordSearch(args) {
    if (!args || typeof args.query !== 'string') { state.errors.push('invalid-search'); return null; }
    const record = { sequence: state.records.length + 1, query: args.query, sessionId: args.sessionId ?? null, requestId: args.requestId ?? null, channelId: null, invokedAt: now(), responseAt: null, fileAt: null, files: [], response: null };
    state.records.push(record);
    const match = typeof args.onFiles === 'string' && /^__CHANNEL__:\d+$/.exec(args.onFiles);
    if (match) captureChannel(record, Number(match[0].slice('__CHANNEL__:'.length)));
    return record;
  }
  const recordResponse = (record, response) => {
    if (!record || !response) return;
    record.response = response; record.responseAt = now();
    if (!response.filesPending && record.fileAt == null) { record.fileAt = record.responseAt; record.files = response.files ?? []; record.fileStatus = response.fileSearchStatus?.state ?? null; }
    queueMicrotask(observe);
  };
  const wrappedFetch = async function(resource, options) {
    const url = typeof resource === 'string' ? resource : resource instanceof URL ? resource.href : resource?.url;
    if (url !== searchUrl) return originalFetch.apply(this, arguments);
    let args; try { args = JSON.parse(options.body); } catch { state.errors.push('invalid-fetch-body'); return originalFetch.apply(this, arguments); }
    const record = recordSearch(args);
    const response = await originalFetch.apply(this, arguments);
    void response.clone().json().then(body => recordResponse(record, body), () => state.errors.push('invalid-search-response'));
    return response;
  };
  const wrappedPost = function(raw) {
    let message; try { message = JSON.parse(raw); } catch { state.errors.push('invalid-postmessage'); return; }
    if (message.cmd === 'search') {
      const record = recordSearch(message.payload);
      for (const field of ['callback', 'error']) {
        const id = Number(message[field]); const callback = native.callbacks.get(id);
        if (typeof callback !== 'function') { state.errors.push('missing-' + field); continue; }
        native.callbacks.set(id, value => {
          if (field === 'callback') recordResponse(record, value); else record.failedAt = now();
          callback(value);
        });
      }
    }
    if (message.cmd === 'execute_entry') state.executions++;
    return originalPost.call(this, raw);
  };
  if (!Reflect.set(window, 'fetch', wrappedFetch) || window.fetch !== wrappedFetch) throw Error('Could not observe Tauri fetch');
  if (!Reflect.set(ipc, 'postMessage', wrappedPost) || ipc.postMessage !== wrappedPost) { Reflect.set(window, 'fetch', originalFetch); throw Error('Could not observe Tauri postMessage'); }
  window.__qtoolsSearchAudit = {
    arm(label, value) { state.armed = { label, query: value }; },
    submitted(label) { return state.active?.label === label && Boolean(current()); },
    appAvailable(label) { observe(); return state.active?.label === label && state.active.appAt != null; },
    ready(label, files) { observe(); return Boolean(state.active?.label === label && state.active.settledAt != null && (!files || document.querySelector('.file-result-row:not(:disabled)'))); },
    async snapshot() {
      observe(); const sample = state.active; const record = current(); const rows = [...document.querySelectorAll('.file-result-row')];
      const digest = value => crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(value))).then(bytes => [...new Uint8Array(bytes)].map(byte => byte.toString(16).padStart(2, '0')).join(''));
      const elapsed = value => value == null ? null : +(value - sample.started).toFixed(3);
      return { sample: sample && { label: sample.label, queryHash: await digest(sample.query), appAvailableMs: elapsed(sample.appAt), firstFileMs: elapsed(sample.fileAt), settledMs: elapsed(sample.settledAt), filesHiddenMs: elapsed(sample.hiddenAt), appBeforeFiles: sample.appBeforeFiles,
        initialResponseMs: elapsed(record?.responseAt), fileChannelMs: elapsed(record?.fileAt), filesPendingInitial: record?.response?.filesPending ?? null, initialFileCount: record?.response?.files?.length ?? null,
        nativeFileStatus: record?.fileStatus ?? null, protocol: record ? (record.channelId === null ? 'combined' : 'channel') : null },
        inputMatches: Boolean(sample && input()?.value === sample.query), busy: document.querySelector('#search-results')?.getAttribute('aria-busy') === 'true',
        appEnabled: Boolean(app() && !app().disabled), fileCount: rows.length, enabledFiles: rows.filter(row => !row.disabled).length,
        domHash: await digest(rows.map(row => [row.querySelector('.file-result-name')?.textContent, row.querySelector('.file-result-path')?.textContent])),
        nativeFilesHash: await digest((record?.files ?? []).map(item => [item.id, item.target?.path, item.kind])), fileStatusClass: document.querySelector('.file-search-status')?.className ?? null,
        transportErrors: [...state.errors], executeCalls: state.executions };
    },
    restore() { mutation.disconnect(); if (!Reflect.set(ipc, 'postMessage', originalPost) || !Reflect.set(window, 'fetch', originalFetch)) throw Error('Could not restore Tauri observers'); delete window.__qtoolsSearchAudit; return true; },
  };
}

const audit = (page, method, ...args) => page.evaluate(`window.__qtoolsSearchAudit.${method}(...${json(args)})`);
const errorDigest = error => ({ name: error?.name ?? 'Error', message: String(error?.message ?? error).slice(0, 2000), sha256: hash(String(error?.stack ?? error)) });

function processSnapshot(rootPid) {
  const script = String.raw`$ErrorActionPreference = 'Stop'
$RootId = ${rootPid}
$all = @(Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name)
$ids = [Collections.Generic.HashSet[int]]::new()
[void]$ids.Add($RootId)
do {
  $changed = $false
  foreach ($process in $all) {
    if ($ids.Contains([int]$process.ParentProcessId) -and $ids.Add([int]$process.ProcessId)) { $changed = $true }
  }
} while ($changed)
$rows = @(foreach ($process in ($all | Where-Object { $ids.Contains([int]$_.ProcessId) } | Sort-Object ProcessId)) {
  $item = Get-Process -Id ([int]$process.ProcessId) -ErrorAction SilentlyContinue
  if ($item) {
    [pscustomobject]@{
      pid = [int]$process.ProcessId
      parentPid = [int]$process.ParentProcessId
      name = [string]$process.Name
      cpuMs = if ($null -ne $item.CPU) { [long]($item.CPU * 1000) } else { $null }
      privateBytes = [long]$item.PrivateMemorySize64
      workingSetBytes = [long]$item.WorkingSet64
      threads = [int]$item.Threads.Count
      handles = [int]$item.HandleCount
    }
  }
})
ConvertTo-Json -InputObject @($rows) -Compress`;
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 20000 });
  if (result.status !== 0) return { unavailable: true, reason: String(result.error?.message ?? result.stderr ?? `PowerShell exited ${result.status}`).trim().slice(0, 500) };
  try { const processes = JSON.parse(result.stdout.trim()); return { sampledAt: new Date().toISOString(), processCount: processes.length, processes }; }
  catch (error) { return { unavailable: true, reason: String(error?.message ?? error).slice(0, 500) }; }
}

async function run(executable, directory, port, kind) {
  assert.ok(fs.existsSync(executable), 'Specified executable does not exist'); assert.ok(!fs.existsSync(directory), 'Profile path already exists'); await requireFreePort(port);
  fs.mkdirSync(directory, { recursive: true });
  const data = path.join(directory, 'data'); const cache = path.join(directory, 'cache'); const webview = path.join(directory, 'webview');
  for (const item of [data, cache, webview]) fs.mkdirSync(item);
  const fixtureDir = path.join(directory, 'fixture'); fs.mkdirSync(fixtureDir);
  const fixturePath = path.join(fixtureDir, 'safe-search-entry.txt'); fs.writeFileSync(fixturePath, 'Generated search fixture; it is never opened by this test.\n');
  const env = { ...process.env, QTOOLS_DATA_DIR: data, QTOOLS_CACHE_DIR: cache, WEBVIEW2_USER_DATA_FOLDER: webview, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port} --remote-debugging-address=127.0.0.1` };
  delete env.QTOOLS_TEST_DATA_DIR;
  const result = { kind, exeSha256: hash(fs.readFileSync(executable)), profileSha256: hash(directory), checks: [], timings: [], measurement: 'WebView input/click to MutationObserver DOM timing; includes debounce/IPC/render; not physical paint or a sampled peak' };
  const child = spawn(executable, [], { cwd: path.dirname(executable), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env });
  const logs = { stdout: { bytes: 0, sha: crypto.createHash('sha256') }, stderr: { bytes: 0, sha: crypto.createHash('sha256') } };
  for (const key of Object.keys(logs)) child[key].on('data', chunk => { logs[key].bytes += chunk.length; logs[key].sha.update(chunk); });
  let page; let observer = false; let prefs; let phase = 'startup';
  const check = async (name, action) => { phase = name; const detail = await action(); result.checks.push({ name, passed: true, ...detail }); console.log(`PASS ${kind}: ${name}`); };
  const setFiles = async enabled => { prefs = await page.invoke('save_preferences', { preferences: { ...prefs, fileSearchEnabled: enabled } }); };
  try {
    const target = await waitFor(async () => {
      if (child.exitCode !== null) throw Error('Isolated Qtools exited before CDP attachment');
      try { return (await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1200) })).json()).find(item => item.type === 'page' && /^(https?|tauri):\/\//.test(item.url) && !item.url.includes('?')); } catch { return false; }
    }, 'Isolated WebView did not appear');
    page = await connect(target); await waitFor(() => page.evaluate('!!document.querySelector(".search-input")&&!!document.querySelector("#search-results")'), 'Launcher did not load');
    const bootstrap = await page.invoke('bootstrap'); result.version = bootstrap.version; prefs = bootstrap.preferences;
    await setFiles(true); await page.invoke('save_preferences', { preferences: { ...prefs, hideOnBlur: false } }); prefs = (await page.invoke('bootstrap')).preferences;
    await waitFor(async () => !(await page.invoke('bootstrap')).status.scanning, 'Isolated app scan did not settle', 60000, 100);
    await page.invoke('save_shortcut', { input: { title: fixtureTitle, kind: 'file', target: fixturePath, aliases: [absentQuery, 'hosts'] } });
    await page.evaluate(`(${installObserver.toString()})()`); observer = true;
    result.resourcesBeforeWorkload = processSnapshot(child.pid);
    const everything = await page.invoke('check_everything'); result.everythingState = everything.state;
    assert.equal(everything.state, 'ready', 'Everything must be available for desktop verification');
    await check('App search returns the local fixture while keeping search API responses observable', async () => {
      await query(page, 'app-and-file-search', absentQuery);
      await waitFor(() => audit(page, 'submitted', 'app-and-file-search'), 'App query was not submitted');
      await waitFor(() => audit(page, 'ready', 'app-and-file-search', false), 'App query did not settle');
      const snapshot = await audit(page, 'snapshot'); assert.equal(snapshot.appEnabled, true); assert.equal(snapshot.executeCalls, 0); assert.deepEqual(snapshot.transportErrors, []);
      result.timings.push(snapshot.sample); return { protocol: snapshot.sample.protocol, appAvailableMs: snapshot.sample.appAvailableMs, filesPendingInitial: snapshot.sample.filesPendingInitial, appBeforeFiles: snapshot.sample.appBeforeFiles, executeCalls: 0 };
    });
    let hosts;
    await check('Real Everything file batch reaches the launcher DOM', async () => {
      await query(page, 'hosts-files', 'hosts');
      try { await waitFor(() => audit(page, 'ready', 'hosts-files', true), 'Everything file batch did not render'); }
      catch { throw new Error('Everything file batch did not render: ' + JSON.stringify(await audit(page, 'snapshot'))); }
      hosts = await audit(page, 'snapshot'); assert.ok(hosts.fileCount > 0 && hosts.fileCount <= 40); assert.equal(hosts.sample.nativeFileStatus, 'ready'); assert.equal(hosts.executeCalls, 0); assert.deepEqual(hosts.transportErrors, []);
      result.timings.push(hosts.sample); return { fileCount: hosts.fileCount, domHash: hosts.domHash, nativeFilesHash: hosts.nativeFilesHash, fileChannelMs: hosts.sample.fileChannelMs, protocol: hosts.sample.protocol };
    });
    await check('Latest query remains stable after a rapid newer input', async () => {
      await query(page, 'obsolete-query', absentQuery); await waitFor(() => audit(page, 'submitted', 'obsolete-query'), 'Obsolete query was not submitted');
      await query(page, 'latest-hosts', 'hosts'); await waitFor(() => audit(page, 'ready', 'latest-hosts', true), 'Latest query did not settle'); await sleep(600);
      const current = await audit(page, 'snapshot'); assert.equal(current.inputMatches, true); assert.equal(current.busy, false); assert.equal(current.domHash, hosts.domHash); assert.equal(current.executeCalls, 0); result.timings.push(current.sample);
      return { stabilityWindowMs: 600, latestDomHash: current.domHash };
    });
    await check('Clearing the launcher hides file results promptly', async () => {
      await query(page, 'clear-precondition', 'hosts'); await waitFor(() => audit(page, 'ready', 'clear-precondition', true), 'Clear precondition search did not settle');
      await page.evaluate('window.__qtoolsSearchAudit.arm("clear"," ")');
      // The clear button changes input to empty; arm directly at the click boundary.
      await page.evaluate('window.__qtoolsSearchAudit.arm("clear","")'); await click(page, '[aria-label="清空搜索"]');
      await waitFor(() => audit(page, 'ready', 'clear', false), 'Clear did not settle');
      const cleared = await audit(page, 'snapshot'); assert.equal(cleared.fileCount, 0); assert.ok(cleared.sample.settledMs < 1000); assert.equal(cleared.executeCalls, 0); result.timings.push(cleared.sample);
      return { filesHiddenMs: cleared.sample.filesHiddenMs, settledMs: cleared.sample.settledMs };
    });
    await check('Disabling file search settles without exposing stale rows', async () => {
      await setFiles(false); await query(page, 'files-disabled', absentQuery); await waitFor(() => audit(page, 'ready', 'files-disabled', false), 'Disabled-file query did not settle');
      const disabled = await audit(page, 'snapshot'); assert.equal(disabled.fileCount, 0); assert.equal(disabled.executeCalls, 0); assert.deepEqual(disabled.transportErrors, []);
      return { fileCount: disabled.fileCount, settledMs: disabled.sample.settledMs };
    });
    result.passed = true;
  } catch (error) { result.passed = false; result.failurePhase = phase; result.error = errorDigest(error); }
  finally {
    result.resourcesBeforeCleanup = processSnapshot(child.pid);
    if (page && observer) { try { await page.evaluate('window.__qtoolsSearchAudit.restore()'); } catch (error) { result.observerRestoreError = errorDigest(error); } }
    if (page && child.exitCode === null) { await page.invoke('quit').catch(() => {}); try { await waitFor(() => child.exitCode !== null, 'App did not quit', 5000, 50); } catch {} }
    page?.close();
    if (child.exitCode === null && child.signalCode === null && child.pid) {
      const killed = spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'pipe', timeout: 10000 });
      result.forcedOwnedCleanup = { status: killed.status };
    }
    result.exitCode = child.exitCode;
    result.logs = Object.fromEntries(Object.entries(logs).map(([name, item]) => [name, { bytes: item.bytes, sha256: item.sha.digest('hex') }]));
    fs.writeFileSync(path.join(directory, 'result.json'), JSON.stringify(result, null, 2));
  }
  return result;
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { baseline: { type: 'string' }, port: { type: 'string', default: '9371' }, help: { type: 'boolean' } } });
  if (values.help) { console.log('node scripts/verify-search-desktop.cjs <current.exe> [new-evidence-dir] [--baseline <baseline.exe>] [--port 9371]'); return; }
  assert.ok(positionals[0], 'Specify the release executable explicitly'); assert.ok(positionals.length <= 2, 'Unexpected argument');
  const current = path.resolve(positionals[0]); const evidence = path.resolve(positionals[1] || path.join(workspace, 'test-artifacts', 'search-desktop-' + Date.now()));
  const port = Number(values.port); assert.ok(Number.isInteger(port) && port >= 1024 && port <= 65535, 'Invalid CDP port'); assert.ok(!fs.existsSync(evidence), 'Evidence directory already exists'); fs.mkdirSync(evidence, { recursive: true });
  const runs = [];
  if (values.baseline) runs.push(await run(path.resolve(values.baseline), path.join(evidence, 'baseline'), port, 'baseline'));
  runs.push(await run(current, path.join(evidence, 'current'), port, 'current'));
  const comparisons = runs.length === 2 ? runs[1].timings.map(sample => {
    const baseline = runs[0].timings.find(item => item.label === sample.label); if (!baseline) return null;
    return { scenario: sample.label, baselineAppMs: baseline.appAvailableMs, currentAppMs: sample.appAvailableMs,
      baselineSettledMs: baseline.settledMs, currentSettledMs: sample.settledMs,
      appSpeedup: baseline.appAvailableMs && sample.appAvailableMs ? +(baseline.appAvailableMs / sample.appAvailableMs).toFixed(3) : null };
  }).filter(Boolean) : [];
  const summary = { testedAt: new Date().toISOString(), passed: runs.every(run => run.passed), runs, comparisons,
    comparisonLimit: 'One observation per scenario; not statistically powered and not a physical-paint measurement. Resource snapshots are point samples, not peaks. No application or file entry was executed.' };
  fs.writeFileSync(path.join(evidence, 'result.json'), JSON.stringify(summary, null, 2)); console.log(JSON.stringify(summary, null, 2)); if (!summary.passed) process.exitCode = 1;
}

main().catch(error => { console.error(JSON.stringify({ passed: false, error: errorDigest(error) })); process.exitCode = 1; });
