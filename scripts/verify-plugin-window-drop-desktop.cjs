'use strict';

// Windows desktop acceptance. FileDrop enters through the external OLE fixture;
// debugger calls only observe the real bridge or invoke the documented SDK.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');

const workspace = path.resolve(__dirname, '..');
const args = process.argv.slice(2);
function option(name, fallback) {
  const index = args.indexOf(name);
  if (index < 0) return fallback;
  assert(args[index + 1] && !args[index + 1].startsWith('--'), `${name} requires a value.`);
  return args[index + 1];
}
if (args.includes('--help')) {
  console.log('node scripts/verify-plugin-window-drop-desktop.cjs [--desktop-only] [--stress-visibility] [--probe-regions] [--executable <qtools.exe>] [--output <artifacts-directory>] [--debug-port <port>] [--skip-native-input] [--capture-native-shadow]');
  console.log('--skip-native-input runs real host SDK, window migration, controls and startup-failure recovery checks without native OLE drops or physical mouse gestures. Skipped checks and coverage limits are recorded; native file-drop and gesture acceptance is not claimed.');
  process.exit(0);
}
const skipNativeInput = args.includes('--skip-native-input');
const captureNativeShadow = args.includes('--capture-native-shadow');
const executable = path.resolve(option('--executable', process.env.QTOOLS_TEST_EXE || path.join(workspace, 'src-tauri/target/debug/qtools.exe')));
const runRoot = path.join(workspace, '.test-data', `plugin-window-drop-${Date.now()}-${process.pid}`);
const artifacts = path.resolve(option('--output', path.join(runRoot, 'artifacts')));
const example = path.join(workspace, 'plugins/window-drop-panel');
const fixtureScript = path.join(__dirname, 'shortcut-drop-native-fixture.ps1');
const checks = [];
const skippedChecks = [];
const ownedProcesses = new Set();
const pages = new Set();
const quote = JSON.stringify;
const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
const result = {
  passed: false, executable, runRoot, artifacts, startedAt: new Date().toISOString(),
  nativeInputSkipped: skipNativeInput,
  nativeInput: skipNativeInput ? 'Skipped by --skip-native-input; no native OLE drops or physical mouse gestures are sent.' : 'Windows WinForms FileDrop/OLE through shortcut-drop-native-fixture.ps1',
  checks, skippedChecks, screenshots: [], hostPids: [], nativeDrops: [], nativeWindowGestures: [], windowGeometry: [], shadowModes: [], nativeWindowGeometry: [], nativeShadows: [],
  coverageLimits: [
    'Only the display scale and monitor used by this run are exercised; no cross-monitor or mixed-DPI claim.',
    'DOM edge checks use WebView client bounds; native outer/client/frame rectangles are collected separately for only the owned host process without asserting platform-specific non-client insets.',
    ...(skipNativeInput ? [
      'Native input was explicitly skipped: file-drop delivery, CSS drop coordinates, drag hints, dropped metadata and explicit dropped-file reading are not exercised.',
      'Physical title-bar dragging and custom resize-edge gestures are not exercised; no synthetic or private drop event substitutes for native input.',
    ] : [
      'Physical title-bar dragging and the east/south custom resize edges are exercised; other resize directions rely on the direction-routing tests.',
      'The shared native fixture completes drops; escape cancellation and drag-out leave require separate manual acceptance.',
    ]),
  ],
};
let debugPort, host, hostError, hostLog, environment, launcher, settings, owner;
let dropSequence = 0;

function saveJson(name, value) { fs.writeFileSync(path.join(artifacts, name), `${JSON.stringify(value, null, 2)}\n`); }
function alive() {
  if (hostError) throw hostError;
  if (host && (host.exitCode !== null || host.signalCode !== null)) throw new Error(`Own test host ${host.pid} exited (${host.exitCode ?? host.signalCode}).`);
}
async function waitFor(check, message, timeoutMs = 35_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    alive();
    try { const value = await check(); if (value) return value; } catch (error) { lastError = error; }
    await delay(100);
  }
  throw new Error(`${message}${lastError ? `: ${lastError.message}` : ''}`);
}
async function step(name, run) {
  const started = Date.now();
  try {
    const details = await run();
    checks.push({ name, passed: true, elapsedMs: Date.now() - started, ...(details === undefined ? {} : { details }) });
    saveJson('result.json', result); console.log(`PASS: ${name}`); return details;
  } catch (error) {
    checks.push({ name, passed: false, elapsedMs: Date.now() - started, error: error.message });
    throw error;
  }
}
function skipCheck(name, reason) {
  skippedChecks.push({ name, reason });
  saveJson('result.json', result); console.log(`SKIP: ${name} (${reason})`);
}
async function nativeInputStep(name, run) {
  if (skipNativeInput) {
    skipCheck(name, '--skip-native-input disables real native OLE drops and physical mouse gestures; no substitute events are injected.');
    return;
  }
  return step(name, run);
}
async function reserveDebuggerPort() {
  const configured = option('--debug-port', process.env.QTOOLS_DEBUG_PORT);
  const requested = configured === undefined ? 0 : Number(configured);
  assert(Number.isSafeInteger(requested) && (requested === 0 || requested >= 1024 && requested <= 65535), 'Debugger port must be 1024–65535.');
  const server = net.createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(requested, '127.0.0.1', resolve); });
  debugPort = server.address().port;
  await new Promise(resolve => server.close(resolve));
  result.debugPort = debugPort;
}
async function targets() {
  const response = await fetch(`http://127.0.0.1:${debugPort}/json/list`, { signal: AbortSignal.timeout(2500) });
  assert(response.ok, `Debugger returned HTTP ${response.status}.`); return response.json();
}
async function connectPage(target) {
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { socket.close(); reject(new Error('Debugger connection timed out.')); }, 10_000);
    socket.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
    socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error('Debugger connection failed.')); }, { once: true });
  });
  const pending = new Map(), contexts = new Map();
  let sequence = 0;
  socket.addEventListener('message', event => {
    const message = JSON.parse(String(event.data));
    if (message.method === 'Runtime.executionContextCreated') contexts.set(message.params.context.id, message.params.context);
    if (message.method === 'Runtime.executionContextDestroyed') contexts.delete(message.params.executionContextId);
    if (message.method === 'Runtime.executionContextsCleared') contexts.clear();
    const call = pending.get(message.id); if (!call) return;
    pending.delete(message.id); clearTimeout(call.timer);
    if (message.error) call.reject(new Error(message.error.message)); else call.resolve(message.result);
  });
  socket.addEventListener('close', () => {
    for (const call of pending.values()) { clearTimeout(call.timer); call.reject(new Error('Debugger page closed.')); }
    pending.clear();
  });
  const request = (method, params = {}, timeoutMs = 20_000) => new Promise((resolve, reject) => {
    if (socket.readyState !== WebSocket.OPEN) { reject(new Error('Debugger disconnected.')); return; }
    const id = ++sequence;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Debugger timeout: ${method}`)); }, timeoutMs);
    pending.set(id, { resolve, reject, timer }); socket.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression, contextId) => {
    const response = await request('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true, ...(contextId === undefined ? {} : { contextId }) });
    if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description || response.exceptionDetails.text || 'Page evaluation failed.');
    return response.result?.value;
  };
  const page = { id: target.id, request, evaluate, contexts,
    invoke: (command, params = {}) => evaluate(`window.__TAURI_INTERNALS__.invoke(${quote(command)},${quote(params)})`),
    close: () => { pages.delete(page); socket.close(); },
  };
  pages.add(page);
  await request('Page.enable'); await request('Runtime.enable');
  return page;
}
async function pageMatching(predicate) {
  const target = await waitFor(async () => (await targets()).find(item => item.type === 'page' && predicate(item)), 'Own desktop WebView did not appear');
  return connectPage(target);
}
async function pluginEvaluate(expression, current = owner) {
  const source = await current.evaluate('document.querySelector(".plugin-frame-wrap iframe")?.src');
  assert(source, 'The current window has no plugin iframe.');
  const { frameTree } = await current.request('Page.getFrameTree');
  const frames = [];
  const collect = node => { frames.push(node.frame); for (const child of node.childFrames || []) collect(child); };
  collect(frameTree);
  const candidates = frames.filter(frame => frame.id !== frameTree.frame.id && frame.url === source);
  if (!candidates.length) candidates.push(...frames.filter(frame => frame.id !== frameTree.frame.id && frame.url !== 'about:blank'));
  let lastError;
  for (const frame of candidates) {
    for (const context of current.contexts.values()) {
      if (context.auxData?.frameId !== frame.id || context.auxData?.isDefault === false) continue;
      try {
        if (await current.evaluate('typeof qtools !== "undefined" && typeof qtools.window?.getState === "function"', context.id)) return await current.evaluate(expression, context.id);
      } catch (error) { lastError = error; }
    }
  }
  const target = (await targets()).find(item => item.url === source && item.webSocketDebuggerUrl);
  if (target) {
    const page = await connectPage(target);
    try { return await page.evaluate(expression); } finally { page.close(); }
  }
  throw new Error(`Plugin default execution context unavailable${lastError ? `: ${lastError.message}` : '.'}`);
}
async function clickLabel(page, label) {
  await waitFor(() => page.evaluate(`Boolean([...document.querySelectorAll('button[aria-label]')].find(button => button.getAttribute('aria-label') === ${quote(label)} && !button.disabled && button.getClientRects().length))`), `Button missing: ${label}`);
  await page.evaluate(`([...document.querySelectorAll('button[aria-label]')].find(button => button.getAttribute('aria-label') === ${quote(label)})).click()`);
}
async function clickText(page, text, scope = 'body') {
  await waitFor(() => page.evaluate(`Boolean([...document.querySelector(${quote(scope)}).querySelectorAll('button')].find(button => button.textContent.trim() === ${quote(text)} && !button.disabled && button.getClientRects().length))`), `Button missing: ${text}`);
  await page.evaluate(`([...document.querySelector(${quote(scope)}).querySelectorAll('button')].find(button => button.textContent.trim() === ${quote(text)})).click()`);
}
async function fill(page, selector, value) {
  await page.evaluate(`(() => { const element = document.querySelector(${quote(selector)}); if (!element) throw new Error('Input missing'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(element, ${quote(value)}); element.dispatchEvent(new Event('input', {bubbles:true})); })()`);
}
async function screenshot(name, current = owner || launcher) {
  const image = await current.request('Page.captureScreenshot', { format: 'png' });
  const output = path.join(artifacts, name);
  fs.writeFileSync(output, Buffer.from(image.data, 'base64')); result.screenshots.push(output); return output;
}
async function assertClientEdges(page, selector, name, expectedGap = 0) {
  const geometry = await waitFor(async () => {
    const measured = await page.evaluate(`(() => {
      const surface = document.querySelector(${quote(selector)});
      if (!surface || !surface.getClientRects().length) return null;
      const bounds = surface.getBoundingClientRect(), style = getComputedStyle(surface);
      return {
        viewport: { width: innerWidth, height: innerHeight, scale: devicePixelRatio },
        bounds: { left: bounds.left, top: bounds.top, right: bounds.right, bottom: bounds.bottom, width: bounds.width, height: bounds.height },
        edges: { left: bounds.left, top: bounds.top, right: innerWidth - bounds.right, bottom: innerHeight - bounds.bottom },
        borderRadius: style.borderRadius, boxShadow: style.boxShadow,
      };
    })()`);
    assert(measured, `${name} surface is missing.`);
    assert(measured.bounds.width > 0 && measured.bounds.height > 0, `${name} surface has no visible area.`);
    for (const [edge, gap] of Object.entries(measured.edges)) {
      assert(Math.abs(gap - expectedGap) <= 1.01, `${name} ${edge} edge should be ${expectedGap} CSS px from the WebView client edge: ${JSON.stringify(measured)}`);
    }
    return measured;
  }, `${name} did not fill the WebView client area`, 10_000);
  result.windowGeometry.push({ name, selector, ...geometry });
  return geometry;
}
async function assertShadowFrame(page, selector, name, expected = process.env.QTOOLS_TEST_CSS_SHADOW_FALLBACK === '1' ? 'shadow' : 'native') {
  const geometry = await waitFor(async () => page.evaluate(`(() => {
    const surface = document.querySelector(${quote(selector)});
    if (!surface || !surface.getClientRects().length) return null;
    const bounds = surface.getBoundingClientRect(), style = getComputedStyle(surface);
    const classes = surface.classList;
    const native = classes.contains('is-native-shadow') || classes.contains('is-native-shadow-frame');
    const fallback = classes.contains('is-custom-shadow-frame');
    const maximized = classes.contains('is-maximized');
    const mode = native ? 'native' : fallback || style.boxShadow !== 'none' ? 'css-fallback' : 'none';
    return {
      mode, maximized, className: surface.className,
      viewport: { width: innerWidth, height: innerHeight, scale: devicePixelRatio },
      bounds: { left: bounds.left, top: bounds.top, right: bounds.right, bottom: bounds.bottom, width: bounds.width, height: bounds.height },
      edges: { left: bounds.left, top: bounds.top, right: innerWidth - bounds.right, bottom: innerHeight - bounds.bottom },
      borderRadius: style.borderRadius, boxShadow: style.boxShadow,
    };
  })()`).then(value => {
    if (!value) return null;
    if (value.mode === 'css-fallback' && !value.maximized && expected !== 'none'
      && Object.values(value.edges).some(gap => Math.abs(gap - 16) > 1.01)) return null;
    return value;
  }), `${name} did not settle into its expected shadow frame`, 10_000);
  result.windowGeometry.push({ name, selector, ...geometry });
  result.shadowModes.push({ name, mode: geometry.mode, maximized: geometry.maximized, boxShadow: geometry.boxShadow, edges: geometry.edges });
  assert(geometry.bounds.width > 0 && geometry.bounds.height > 0, `${name} surface has no visible area.`);
  const tolerance = 1.01;
  const assertEdges = expectedGap => {
    for (const [edge, gap] of Object.entries(geometry.edges)) {
      assert(Math.abs(gap - expectedGap) <= tolerance, `${name} ${edge} edge should be ${expectedGap} CSS px in ${geometry.mode} mode: ${JSON.stringify(geometry)}`);
    }
  };
  if (expected === 'none') {
    assert.equal(geometry.mode, 'none', `${name} explicitly disables native and CSS shadows.`);
    assertEdges(0);
    assert.equal(geometry.boxShadow, 'none', `${name} unexpectedly draws a CSS shadow.`);
  } else if (expected === 'native') {
    assert.equal(geometry.mode, 'native', `${name} must use the Windows native shadow instead of CSS: ${JSON.stringify(geometry)}`);
    assertEdges(0);
    assert.equal(geometry.boxShadow, 'none', `${name} native shadow must stay outside the WebView client area.`);
  } else {
    assert(['native', 'css-fallback'].includes(geometry.mode), `${name} must use a native shadow or CSS fallback: ${JSON.stringify(geometry)}`);
    if (geometry.mode === 'native') {
      assertEdges(0);
      assert.equal(geometry.boxShadow, 'none', `${name} native shadow must stay outside the WebView client area.`);
    } else if (geometry.maximized) {
      assertEdges(0);
      assert.equal(geometry.boxShadow, 'none', `${name} maximized fallback must fill the client area without a CSS shadow.`);
    } else {
      assertEdges(16);
      assert.notEqual(geometry.boxShadow, 'none', `${name} CSS fallback must draw a visible shadow.`);
    }
  }
  return geometry;
}
function sampleNativeWindowGeometry(name) {
  alive();
  assert(host && ownedProcesses.has(host) && Number.isSafeInteger(host.pid), 'Native measurement requires this run\'s owned host process.');
  const helper = path.join(runRoot, 'read-owned-window-geometry.ps1');
  if (!fs.existsSync(helper)) fs.writeFileSync(helper, String.raw`param(
  [Parameter(Mandatory = $true)][ValidateRange(1, 2147483647)][int]$TargetProcessId,
  [Parameter(Mandatory = $true)][string]$ExpectedExecutable
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$ownedProcess = Get-Process -Id $TargetProcessId -ErrorAction Stop
$actualExecutable = [IO.Path]::GetFullPath($ownedProcess.Path)
$expectedPath = [IO.Path]::GetFullPath($ExpectedExecutable)
if (-not [string]::Equals($actualExecutable, $expectedPath, [StringComparison]::OrdinalIgnoreCase)) {
  throw 'The target PID does not belong to the expected test executable.'
}
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
public static class OwnedWindowGeometry {
  [StructLayout(LayoutKind.Sequential)] private struct RECT { public int left, top, right, bottom; }
  [StructLayout(LayoutKind.Sequential)] private struct POINT { public int x, y; }
  private delegate bool EnumWindowProc(IntPtr hwnd, IntPtr state);
  [DllImport("user32.dll", SetLastError = true)] private static extern bool EnumWindows(EnumWindowProc callback, IntPtr state);
  [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint processId);
  [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll", SetLastError = true)] private static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);
  [DllImport("user32.dll", SetLastError = true)] private static extern bool GetClientRect(IntPtr hwnd, out RECT rect);
  [DllImport("user32.dll", SetLastError = true)] private static extern bool ClientToScreen(IntPtr hwnd, ref POINT point);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int capacity);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowTextLength(IntPtr hwnd);
  [DllImport("user32.dll", SetLastError = true)] public static extern bool SetProcessDpiAwarenessContext(IntPtr context);
  [DllImport("dwmapi.dll")] private static extern int DwmGetWindowAttribute(IntPtr hwnd, int attribute, out RECT rect, int size);
  public class ScreenRect {
    public int left, top, right, bottom;
    public int width { get { return right - left; } }
    public int height { get { return bottom - top; } }
  }
  public class Insets { public int left, top, right, bottom; }
  public class WindowSample {
    public string hwnd, title;
    public uint processId;
    public ScreenRect outer, clientScreen, extendedFrameBounds;
    public Insets clientInsets;
    public int extendedFrameStatus;
  }
  private static ScreenRect ToRect(RECT rect) {
    return new ScreenRect { left = rect.left, top = rect.top, right = rect.right, bottom = rect.bottom };
  }
  public static WindowSample[] Read(uint targetProcessId) {
    var windows = new List<WindowSample>();
    EnumWindowProc callback = delegate(IntPtr hwnd, IntPtr state) {
      uint processId;
      GetWindowThreadProcessId(hwnd, out processId);
      if (processId != targetProcessId || !IsWindowVisible(hwnd)) return true;
      RECT outer, client;
      if (!GetWindowRect(hwnd, out outer) || !GetClientRect(hwnd, out client)) throw new Win32Exception(Marshal.GetLastWin32Error());
      var topLeft = new POINT { x = client.left, y = client.top };
      var bottomRight = new POINT { x = client.right, y = client.bottom };
      if (!ClientToScreen(hwnd, ref topLeft) || !ClientToScreen(hwnd, ref bottomRight)) throw new Win32Exception(Marshal.GetLastWin32Error());
      var text = new StringBuilder(Math.Max(1, GetWindowTextLength(hwnd) + 1));
      GetWindowText(hwnd, text, text.Capacity);
      var sample = new WindowSample {
        hwnd = "0x" + hwnd.ToInt64().ToString("X"), title = text.ToString(), processId = processId,
        outer = ToRect(outer),
        clientScreen = new ScreenRect { left = topLeft.x, top = topLeft.y, right = bottomRight.x, bottom = bottomRight.y },
        clientInsets = new Insets { left = topLeft.x - outer.left, top = topLeft.y - outer.top, right = outer.right - bottomRight.x, bottom = outer.bottom - bottomRight.y }
      };
      RECT extended;
      sample.extendedFrameStatus = DwmGetWindowAttribute(hwnd, 9, out extended, Marshal.SizeOf(typeof(RECT)));
      if (sample.extendedFrameStatus == 0) sample.extendedFrameBounds = ToRect(extended);
      windows.Add(sample);
      return true;
    };
    if (!EnumWindows(callback, IntPtr.Zero)) throw new Win32Exception(Marshal.GetLastWin32Error());
    GC.KeepAlive(callback);
    return windows.ToArray();
  }
}
'@
$dpiAware = [OwnedWindowGeometry]::SetProcessDpiAwarenessContext([IntPtr]::new(-4))
$dpiError = if ($dpiAware) { 0 } else { [Runtime.InteropServices.Marshal]::GetLastWin32Error() }
$sample = [pscustomobject]@{
  processId = $TargetProcessId
  executable = $actualExecutable
  processStartedAt = $ownedProcess.StartTime.ToUniversalTime().ToString('o')
  units = 'screen pixels; helper requests per-monitor DPI awareness v2'
  helperPerMonitorDpiAware = $dpiAware
  helperDpiAwarenessError = $dpiError
  windows = @([OwnedWindowGeometry]::Read([uint32]$TargetProcessId))
}
$sample | ConvertTo-Json -Depth 8 -Compress
`, 'utf8');
  const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', helper, '-TargetProcessId', String(host.pid), '-ExpectedExecutable', executable], {
    cwd: runRoot, windowsHide: true, encoding: 'utf8', timeout: 20_000, maxBuffer: 1024 * 1024,
  });
  alive();
  const measured = JSON.parse(output.trim());
  assert.equal(measured.processId, host.pid, 'Native geometry returned another process.');
  assert.equal(path.resolve(measured.executable).toLowerCase(), executable.toLowerCase(), 'Native geometry returned another executable.');
  assert(Array.isArray(measured.windows) && measured.windows.length > 0, 'The owned host has no visible native windows to measure.');
  for (const window of measured.windows) assert.equal(window.processId, host.pid, 'Native geometry included an unrelated window.');
  result.nativeWindowGeometry.push({ name, ...measured });
  return measured;
}
function sampleNativeShadow(name, measured, predicate) {
  if (!captureNativeShadow) return;
  alive();
  assert.equal(measured.processId, host.pid, 'Shadow evidence requires this run\'s owned host.');
  const selected = measured.windows.find(window => window.clientScreen.width > 0 && predicate(window));
  assert(selected, `Owned window for shadow evidence is missing: ${name}`);
  const outputDirectory = path.join(artifacts, `native-shadow-${name}`);
  const output = execFileSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass',
    '-File', path.join(__dirname, 'window-shadow-evidence.ps1'),
    '-TargetProcessId', String(host.pid), '-ExpectedExecutable', executable,
    '-TargetWindowHandle', selected.hwnd, '-OutputDirectory', outputDirectory,
  ], { cwd: workspace, windowsHide: true, encoding: 'utf8', timeout: 45_000, maxBuffer: 1024 * 1024 });
  const evidence = JSON.parse(output.trim());
  assert.equal(evidence.processId, host.pid);
  assert(evidence.captureSucceeded && evidence.targetVisibilityRestored && evidence.targetPositionRestored && evidence.backdropRemoved, 'Shadow evidence or window restoration did not complete.');
  result.nativeShadows.push({ name, outputDirectory, ...evidence });
  saveJson('result.json', result);
  const maxEdgeDarkening = 40;
  for (const [side, readings] of [['outer', evidence.clientEdgeDarkening], ['inner', evidence.clientInnerEdgeDarkening]]) {
    for (const edge of ['left', 'right', 'bottom', 'top']) {
      const darkening = readings[edge];
      assert(Number.isFinite(darkening) && darkening <= maxEdgeDarkening,
        `${name} ${side} ${edge} edge shows a possible 1px border. Mean darkening ${darkening}, limit ${maxEdgeDarkening}. See ${evidence.afterImage}`);
    }
  }
  alive();
  return evidence;
}
async function importProject(root, manifest) {
  await clickText(settings, '导入项目', 'section[aria-label=开发者中心]');
  await waitFor(() => settings.evaluate('Boolean(document.querySelector("form[aria-label=导入本地项目]"))'), 'Import form did not mount');
  await fill(settings, '#developer-project-root', root);
  await clickText(settings, '导入项目', 'form[aria-label=导入本地项目]');
  const project = await waitFor(async () => (await settings.invoke('dev_list_projects')).find(item => path.resolve(item.projectRoot).toLowerCase() === path.resolve(root).toLowerCase()), `Project did not import: ${manifest.id}`);
  assert.equal(project.sourcePluginId, manifest.id);
  assert.equal(project.pluginId, `${manifest.id}.dev.${project.id}`);
  assert.equal(project.manifest.id, project.pluginId);
  return project;
}
async function runProject(manifest) {
  await clickLabel(settings, `运行 ${manifest.name}`); owner = launcher;
  await installObservations(`Plugin did not become ready: ${manifest.name}`);
}
async function installObservations(message) {
  const expectedMode = owner === launcher ? 'embedded' : 'detached';
  return waitFor(() => pluginEvaluate(`(() => {
    if (typeof qtools === 'undefined' || !document.querySelector('#status')?.textContent.includes('已就绪')) return null;
    if (windowState?.mode !== ${quote(expectedMode)}) return null;
    if (window.__windowDropAcceptance) return window.__windowDropAcceptance.token;
    const log = {token:crypto.randomUUID(), events:[], requests:[], states:[]};
    qtools.ui.onFileDragDrop(event => {
      const bounds = document.querySelector('#chat').getBoundingClientRect();
      log.events.push({event, hintVisible:!document.querySelector('#drop-hint').hidden, bounds:{left:bounds.left,top:bounds.top,right:bounds.right,bottom:bounds.bottom}});
      if(log.events.length > 256) log.events.shift();
    });
    qtools.window.onStateChanged(state => {log.states.push(state); if(log.states.length>128)log.states.shift();});
    const original = MessagePort.prototype.postMessage;
    MessagePort.prototype.postMessage = function(message, ...rest) {
      if (message && typeof message.method === 'string') log.requests.push({method:message.method, params:message.params});
      return original.call(this, message, ...rest);
    };
    window.__windowDropAcceptance = log;
    return log.token;
  })()`), message);
}
async function detached() {
  const sessionId = await pluginEvaluate('qtools.activation.sessionId');
  await clickLabel(launcher, '独立窗口');
  owner = await pageMatching(target => target.url.includes(`?pluginSession=${sessionId}`));
  await waitFor(() => launcher.evaluate('Boolean(document.querySelector(".search-input")) && !document.querySelector(".plugin-view")'), 'Embedded view was not released after migration');
  await installObservations('Detached plugin did not become ready');
  assert.equal(await pluginEvaluate('qtools.activation.sessionId'), sessionId, 'Migration replaced the plugin session.');
  return { sessionId, targetId: owner.id, state: await pluginEvaluate('qtools.window.getState()') };
}
function spawnTracked(file, commandArgs, options) {
  const child = spawn(file, commandArgs, options); ownedProcesses.add(child); return child;
}
async function nativeWindowGesture(selector, logicalDelta, name) {
  assert(!skipNativeInput, 'Native mouse gestures are disabled by --skip-native-input.');
  const before = await pluginEvaluate('qtools.window.getState()');
  assert.equal(before.mode, 'detached'); assert.equal(before.frame, 'custom');
  assert.equal(before.minimized, false); assert.equal(before.maximized, false);
  const outer = await owner.evaluate(`(() => { const bounds=document.querySelector('.plugin-frame-wrap iframe').getBoundingClientRect();return {x:bounds.left,y:bounds.top,dpr:devicePixelRatio};})()`);
  const inner = await pluginEvaluate(`(() => {
    const element=document.querySelector(${quote(selector)});if(!element||!element.getClientRects().length)throw new Error('Gesture target is hidden');
    const bounds=element.getBoundingClientRect(),x=bounds.left+bounds.width*.25,y=bounds.top+bounds.height*.5;
    const hit=document.elementFromPoint(x,y);if(!hit||!element.contains(hit)||hit.closest('button'))throw new Error('Gesture target is obscured by a plugin control');
    return {x,y};
  })()`);
  const label=await owner.evaluate('window.__TAURI_INTERNALS__.metadata.currentWindow.label');
  const title=await owner.invoke('plugin:window|title',{label});
  const scriptPath=path.join(runRoot,'native-window-gesture.ps1');
  if(!fs.existsSync(scriptPath))fs.writeFileSync(scriptPath,`param([Parameter(Mandatory=$true)][string]$RequestFile)
$ErrorActionPreference='Stop'
$request=Get-Content -LiteralPath $RequestFile -Raw -Encoding UTF8|ConvertFrom-Json
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -ReferencedAssemblies System.Windows.Forms,System.Drawing -TypeDefinition @'
using System;
using System.Diagnostics;
using System.Text;
using System.Threading;
using System.Runtime.InteropServices;
using System.Windows.Forms;
public static class QtoolsOwnedWindowGesture {
  public delegate bool EnumProc(IntPtr handle,IntPtr unused);
  [StructLayout(LayoutKind.Sequential)] public struct Point {public int X;public int Y;}
  [StructLayout(LayoutKind.Sequential)] public struct Rect {public int Left;public int Top;public int Right;public int Bottom;}
  public sealed class Box {public int Left{get;set;}public int Top{get;set;}public int Right{get;set;}public int Bottom{get;set;}}
  public sealed class Evidence {public uint Pid{get;set;}public long Handle{get;set;}public uint UnderCursorPid{get;set;}public long UnderCursorRoot{get;set;}public int StartX{get;set;}public int StartY{get;set;}public int EndX{get;set;}public int EndY{get;set;}public Box Before{get;set;}public Box After{get;set;}}
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc callback,IntPtr unused);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr handle,out uint pid);
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr handle,StringBuilder text,int count);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr handle);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr handle);
  [DllImport("user32.dll")] static extern bool IsZoomed(IntPtr handle);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr handle);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr handle,out Rect bounds);
  [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr handle,out Rect bounds);
  [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr handle,ref Point point);
  [DllImport("user32.dll")] static extern bool SetCursorPos(int x,int y);
  [DllImport("user32.dll")] static extern bool GetCursorPos(out Point point);
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point point);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr handle,uint flags);
  [DllImport("user32.dll")] static extern void mouse_event(uint flags,uint x,uint y,uint data,UIntPtr extra);
  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  static Box BoxFor(Rect value){return new Box{Left=value.Left,Top=value.Top,Right=value.Right,Bottom=value.Bottom};}
  public static Evidence Run(uint pid,string executable,string title,int x,int y,int dx,int dy,int expectedWidth,int expectedHeight){
    if(pid==29908)throw new Exception("Production PID is forbidden");
    var process=Process.GetProcessById((int)pid);
    if(!String.Equals(process.MainModule.FileName,executable,StringComparison.OrdinalIgnoreCase))throw new Exception("Target executable identity mismatch");
    try{SetProcessDpiAwarenessContext(new IntPtr(-4));}catch{SetProcessDPIAware();}
    IntPtr target=IntPtr.Zero;int matches=0;
    EnumWindows(delegate(IntPtr handle,IntPtr unused){uint owner;GetWindowThreadProcessId(handle,out owner);if(owner!=pid||!IsWindowVisible(handle))return true;var text=new StringBuilder(512);GetWindowText(handle,text,text.Capacity);if(text.ToString()==title){target=handle;matches++;}return true;},IntPtr.Zero);
    if(matches!=1||target==IntPtr.Zero)throw new Exception("Expected exactly one owned visible target window");
    if(IsIconic(target)||IsZoomed(target))throw new Exception("Gesture requires a restored target window");
    SetForegroundWindow(target);Thread.Sleep(200);
    Rect before,client;if(!GetWindowRect(target,out before)||!GetClientRect(target,out client))throw new Exception("Target bounds unavailable");
    if(Math.Abs(client.Right-client.Left-expectedWidth)>3||Math.Abs(client.Bottom-client.Top-expectedHeight)>3)throw new Exception("Target client rectangle changed before gesture");
    if(x<2||y<2||x>=client.Right-1||y>=client.Bottom-1||Math.Abs(dx)>160||Math.Abs(dy)>160)throw new Exception("Gesture coordinates are outside the bounded target area");
    var start=new Point{X=x,Y=y};if(!ClientToScreen(target,ref start))throw new Exception("Client coordinate mapping failed");
    var area=Screen.FromHandle(target).WorkingArea;
    int endX=start.X+dx,endY=start.Y+dy;
    if(!area.Contains(start.X,start.Y)||!area.Contains(endX,endY)||before.Left+Math.Min(0,dx)<area.Left||before.Top+Math.Min(0,dy)<area.Top||before.Right+Math.Max(0,dx)>area.Right||before.Bottom+Math.Max(0,dy)>area.Bottom)throw new Exception("Gesture would reach a screen edge; refusing snapping or another monitor");
    if(!SetCursorPos(start.X,start.Y))throw new Exception("Could not position the cursor");Thread.Sleep(100);
    Point actual;if(!GetCursorPos(out actual)||Math.Abs(actual.X-start.X)>1||Math.Abs(actual.Y-start.Y)>1)throw new Exception("Cursor position changed before gesture");
    var under=WindowFromPoint(actual);var root=GetAncestor(under,2);uint underPid,rootPid;GetWindowThreadProcessId(under,out underPid);GetWindowThreadProcessId(root,out rootPid);
    if(root!=target||rootPid!=pid)throw new Exception("Target is obscured; refusing mouse input to another window");
    var evidence=new Evidence{Pid=pid,Handle=target.ToInt64(),UnderCursorPid=underPid,UnderCursorRoot=root.ToInt64(),StartX=start.X,StartY=start.Y,EndX=endX,EndY=endY,Before=BoxFor(before)};
    try{mouse_event(2,0,0,0,UIntPtr.Zero);Thread.Sleep(180);for(int step=1;step<=24;step++){if(!SetCursorPos(start.X+dx*step/24,start.Y+dy*step/24))throw new Exception("Cursor movement failed during gesture");Thread.Sleep(20);}Thread.Sleep(150);}
    finally{mouse_event(4,0,0,0,UIntPtr.Zero);}
    Thread.Sleep(250);Rect after;if(!GetWindowRect(target,out after))throw new Exception("Target disappeared after gesture");evidence.After=BoxFor(after);return evidence;
  }
}
'@
$evidence=[QtoolsOwnedWindowGesture]::Run([uint32]$request.pid,[string]$request.executable,[string]$request.title,[int]$request.x,[int]$request.y,[int]$request.dx,[int]$request.dy,[int]$request.expectedWidth,[int]$request.expectedHeight)
[IO.File]::WriteAllText([string]$request.resultPath,($evidence|ConvertTo-Json -Depth 6))
`, 'utf8');
  const resultPath=path.join(artifacts,`${name}-native.json`),requestFile=path.join(runRoot,`${name}-request.json`);
  const request={pid:host.pid,executable,title,x:Math.round((outer.x+inner.x)*outer.dpr),y:Math.round((outer.y+inner.y)*outer.dpr),dx:Math.round(logicalDelta.x*outer.dpr),dy:Math.round(logicalDelta.y*outer.dpr),expectedWidth:Math.round(before.width*before.scaleFactor),expectedHeight:Math.round(before.height*before.scaleFactor),resultPath};
  fs.writeFileSync(requestFile,JSON.stringify(request));
  const child=spawnTracked('powershell.exe',['-NoProfile','-STA','-File',scriptPath,'-RequestFile',requestFile],{cwd:workspace,windowsHide:true,stdio:['ignore','pipe','pipe']});
  let output='';child.stdout.on('data',chunk=>{output+=chunk;});child.stderr.on('data',chunk=>{output+=chunk;});
  let timeout;
  try{await Promise.race([new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',code=>code===0?resolve():reject(new Error(`Native window gesture failed (${code}): ${output}`)));}),new Promise((_,reject)=>{timeout=setTimeout(()=>reject(new Error('Native window gesture timed out')),20_000);})]);}finally{clearTimeout(timeout);}
  const native=JSON.parse(fs.readFileSync(resultPath,'utf8'));
  const after=await pluginEvaluate('qtools.window.getState()');
  const evidence={name,selector,request:{...request,resultPath:undefined},native,before,after};result.nativeWindowGestures.push(evidence);saveJson(`${name}-evidence.json`,evidence);return evidence;
}
async function nativeDrop(paths, name) {
  assert(!skipNativeInput, 'Native OLE drops are disabled by --skip-native-input.');
  const outer = await owner.evaluate(`(() => { const bounds = document.querySelector('.plugin-frame-wrap iframe').getBoundingClientRect(); return {x:bounds.left,y:bounds.top,dpr:devicePixelRatio}; })()`);
  const inner = await pluginEvaluate(`(() => { const bounds = document.querySelector('#chat').getBoundingClientRect(); return {x:bounds.left+bounds.width*.65,y:bounds.top+bounds.height*.45}; })()`);
  const label = await owner.evaluate('window.__TAURI_INTERNALS__.metadata.currentWindow.label');
  const title = await owner.invoke('plugin:window|title', { label });
  const before = await pluginEvaluate('window.__windowDropAcceptance.events.length');
  const sequence = ++dropSequence;
  const requestFile = path.join(runRoot, `native-drop-${sequence}.json`), resultPath = path.join(artifacts, `native-drop-${sequence}.json`);
  const request = {pid:host.pid,title,paths,x:Math.round((outer.x+inner.x)*outer.dpr),y:Math.round((outer.y+inner.y)*outer.dpr),resultPath};
  fs.writeFileSync(requestFile, JSON.stringify(request));
  const command = spawnTracked('powershell.exe', ['-NoProfile', '-STA', '-File', fixtureScript, '-RequestFile', requestFile], {cwd:workspace,windowsHide:true,stdio:['ignore','pipe','pipe']});
  let output = '';
  command.stdout.on('data', chunk => { output += chunk; }); command.stderr.on('data', chunk => { output += chunk; });
  const complete = new Promise((resolve, reject) => {
    command.once('error', reject);
    command.once('exit', code => code === 0 ? resolve() : reject(new Error(`Native OLE fixture failed (${code}): ${output}`)));
  });
  // Record the real hint before the system releases the button. No synthetic
  // drag event or private application notification is sent by this verifier.
  const hint = await Promise.race([
    waitFor(() => pluginEvaluate(`window.__windowDropAcceptance.events.slice(${before}).some(item => ['enter','over'].includes(item.event.phase) && item.hintVisible)`), 'Native enter/over did not display the DOM drop hint', 25_000),
    complete.then(() => waitFor(() => pluginEvaluate(`window.__windowDropAcceptance.events.slice(${before}).some(item => ['enter','over'].includes(item.event.phase) && item.hintVisible)`), 'Completed native drag had no DOM hint', 3000)),
  ]);
  assert(hint, 'No real native drag hint was observed.');
  await screenshot(`${name}-hint.png`).catch(() => {});
  let timeout;
  try {
    await Promise.race([complete, new Promise((_, reject) => { timeout=setTimeout(() => reject(new Error('Native OLE fixture timed out.')),30_000); })]);
  } finally { clearTimeout(timeout); }
  assert(fs.existsSync(resultPath), 'Native fixture did not save a result.');
  const native = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
  assert.notEqual(native.effect, 'None', 'Windows rejected the native file drop.');
  const event = await waitFor(() => pluginEvaluate(`window.__windowDropAcceptance.events.slice(${before}).find(item => item.event.phase==='drop')`), 'Native drop did not reach the SDK');
  const history = await pluginEvaluate(`window.__windowDropAcceptance.events.slice(${before})`);
  for (const item of history.filter(item => item.event.phase !== 'drop')) {
    assert.equal('items' in item.event, false, 'A path-bearing item was disclosed before drop.');
    assert(Object.keys(item.event).every(key=>['phase','position','reason'].includes(key)), 'Unexpected data was disclosed before drop.');
    for (const value of paths) assert.equal(JSON.stringify(item.event).includes(JSON.stringify(value).slice(1,-1)), false, 'A file path was disclosed before drop.');
  }
  assert(event.event.position.x >= event.bounds.left && event.event.position.x < event.bounds.right, 'Drag x is not in iframe CSS coordinates.');
  assert(event.event.position.y >= event.bounds.top && event.event.position.y < event.bounds.bottom, 'Drag y is not in iframe CSS coordinates.');
  assert(Math.abs(event.event.position.x-inner.x)<4 && Math.abs(event.event.position.y-inner.y)<4, 'Physical-to-CSS conversion shifted the drop.');
  assert.equal(await pluginEvaluate('document.querySelector("#drop-hint").hidden'), true, 'Hint remained visible after drop.');
  const details = {name,...native,scaleFactor:outer.dpr,request:{...request,resultPath:undefined},event:event.event,history};
  result.nativeDrops.push(details); saveJson(`native-drop-${sequence}-events.json`, details);
  return event.event;
}
async function checkEmbeddedMutations() {
  const state = await pluginEvaluate('qtools.window.getState()');
  assert.equal(state.mode, 'embedded'); assert.equal(state.frame, 'host');
  const rejected = await pluginEvaluate(`(async () => {
    const calls = {startDragging:()=>qtools.window.startDragging(),startResize:()=>qtools.window.startResize({direction:'East'}),minimize:()=>qtools.window.minimize(),maximize:()=>qtools.window.maximize(),restore:()=>qtools.window.restore(),close:()=>qtools.window.close(),setSize:()=>qtools.window.setSize({width:700,height:500}),setPosition:()=>qtools.window.setPosition({x:0,y:0}),setTitle:()=>qtools.window.setTitle({title:'ignored'}),setAlwaysOnTop:()=>qtools.window.setAlwaysOnTop({alwaysOnTop:true})};
    const results={};for(const [key,call] of Object.entries(calls)){try{await call();results[key]='UNEXPECTED_SUCCESS';}catch(error){results[key]=error.code;}}return results;
  })()`);
  for (const [method, code] of Object.entries(rejected)) assert.equal(code, 'E_UNSUPPORTED', `Embedded ${method} did not reject.`);
  assert.equal(await launcher.evaluate('Boolean(document.querySelector(".plugin-header"))'), true);
  return {state,rejected};
}
function createProject(kind) {
  const root = path.join(runRoot, `${kind}-project`);
  fs.mkdirSync(root, {recursive:true}); fs.cpSync(path.join(example, 'src'), path.join(root, 'src'), {recursive:true});
  const manifest = JSON.parse(fs.readFileSync(path.join(example, 'manifest.json'), 'utf8'));
  manifest.id = `dev.qtools.acceptance.window.${kind}`;
  manifest.name = `Window drop ${kind} acceptance`;
  manifest.contributes.commands[0].title = manifest.name;
  if (kind === 'desktop') {
    manifest.window.openMode = 'detached';
    manifest.window.closeBehavior = 'hideToTray';
    manifest.window.opacity = 0.85;
    manifest.window.shape = {type:'roundedRect',radius:16};
    manifest.tray = {tooltip:manifest.name, click:{type:'show',commandId:'main'}};
  }
  if (kind === 'host') delete manifest.window;
  if (kind === 'tiny') Object.assign(manifest.window,{width:128,height:96,minWidth:64,minHeight:64,maxWidth:256,maxHeight:256});
  fs.writeFileSync(path.join(root, 'manifest.json'), `${JSON.stringify(manifest,null,2)}\n`);
  return {root,manifest};
}
function makeFiles() {
  const directory = path.join(runRoot, 'drop-inputs'); fs.mkdirSync(directory);
  const text = path.join(directory,'中文 首段.txt'), empty = path.join(directory,'empty.txt'), folder = path.join(directory,'目录 不递归'), large = path.join(directory,'large-metadata.bin');
  const preview = 'Qtools real file drag preview\n中文内容按需读取。\n';
  fs.writeFileSync(text,preview); fs.writeFileSync(empty,''); fs.mkdirSync(folder); fs.writeFileSync(path.join(folder,'not-recursively-read.txt'),'Nested content must not be listed or read.');
  const descriptor = fs.openSync(large,'w'); fs.ftruncateSync(descriptor,300*1024*1024+17); fs.closeSync(descriptor);
  return {text,empty,folder,large,preview,paths:[text,empty,folder,large]};
}
async function stopOwned(child) {
  if (!child || !ownedProcesses.has(child) || !child.pid || child.exitCode !== null || child.signalCode !== null) return;
  assert.notEqual(child.pid,29908,'Refusing to stop the production process.');
  try { execFileSync('taskkill.exe',['/PID',String(child.pid),'/T','/F'],{windowsHide:true,stdio:'ignore',timeout:15_000}); } catch {}
  await Promise.race([new Promise(resolve=>child.once('exit',resolve)),delay(1500)]);
}
async function closeDetached() {
  const closing = owner;
  await closing.evaluate('setTimeout(() => document.querySelector(".window-controls .window-close").click(),0); true');
  await waitFor(async () => !(await targets()).some(target => target.id===closing.id),'Detached host window did not close');
  closing.close(); owner=launcher;
}
async function main() {
  assert.equal(process.platform,'win32','Native desktop acceptance requires Windows.');
  assert.equal(typeof WebSocket,'function','Use Node 22 or newer.');
  for (const file of [executable,...(skipNativeInput?[]:[fixtureScript]),path.join(example,'manifest.json'),path.join(example,'src/plugin.js')]) assert(fs.existsSync(file),`Required input missing: ${file}`);
  fs.mkdirSync(artifacts,{recursive:true}); fs.mkdirSync(runRoot,{recursive:true});
  const sourceDigest = crypto.createHash('sha256').update(fs.readFileSync(path.join(example,'manifest.json'))).update(fs.readFileSync(path.join(example,'src/plugin.js'))).digest('hex');
  const hostProject=createProject('host'),customProject=createProject('custom'),files=skipNativeInput?null:makeFiles();
  environment={...process.env,QTOOLS_DATA_DIR:path.join(runRoot,'data'),QTOOLS_CACHE_DIR:path.join(runRoot,'cache'),LOCALAPPDATA:path.join(runRoot,'localappdata'),APPDATA:path.join(runRoot,'appdata'),TEMP:path.join(runRoot,'temp'),TMP:path.join(runRoot,'temp'),WEBVIEW2_USER_DATA_FOLDER:path.join(runRoot,'webview')};
  for(const key of ['QTOOLS_DATA_DIR','QTOOLS_CACHE_DIR','LOCALAPPDATA','APPDATA','TEMP','WEBVIEW2_USER_DATA_FOLDER'])fs.mkdirSync(environment[key],{recursive:true});
  if (args.includes('--probe-regions')) {
    assert(!skipNativeInput, 'A physical input probe cannot be combined with --skip-native-input');
    result.probeRegions = true;
  }
  await reserveDebuggerPort();
  environment.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=`--remote-debugging-port=${debugPort} --remote-debugging-address=127.0.0.1`;
  hostLog=fs.createWriteStream(path.join(artifacts,'host.log'));
  try {
    await step('fresh isolated ordinary host imports host-default and custom source projects',async()=>{
      host=spawnTracked(executable,[],{cwd:path.dirname(executable),env:environment,windowsHide:true,stdio:['ignore','pipe','pipe']});
      host.once('error',error=>{hostError=error;});result.hostPids.push(host.pid);assert.notEqual(host.pid,29908);
      host.stdout.pipe(hostLog,{end:false});host.stderr.pipe(hostLog,{end:false});
      launcher=await pageMatching(target=>!target.url.includes('?')&&!target.url.startsWith('devtools:'));owner=launcher;
      await waitFor(()=>launcher.evaluate('Boolean(document.querySelector(".search-input"))'),'Launcher did not mount');
      await launcher.invoke('open_settings');settings=await pageMatching(target=>target.url.includes('?settings'));
      await waitFor(()=>settings.evaluate('Boolean(document.querySelector(".settings-shell"))'),'Settings did not mount');
      await settings.evaluate(`([...document.querySelectorAll('nav button')].find(button=>button.textContent.includes('开发者'))).click()`);
      await waitFor(()=>settings.evaluate('Boolean(document.querySelector("section[aria-label=开发者中心]"))'),'Developer center did not mount');
      assert.equal((await settings.invoke('dev_list_projects')).length,0,'Registry is not isolated.');
      hostProject.registration=await importProject(hostProject.root,hostProject.manifest);
      customProject.registration=await importProject(customProject.root,customProject.manifest);
      return {hostPid:host.pid,hostProject:hostProject.registration.id,customProject:customProject.registration.id};
    });
    await step('direct independent launch, shape, opacity, tray, close and restore', async () => {
      const example = createProject('desktop');
      const project = await importProject(example.root, example.manifest);
      await clickLabel(settings, '运行 ' + example.manifest.name);
      owner = await pageMatching(t => t.url.includes('?pluginSession='));
      await installObservations('Independent plugin did not become ready');
      const state = await pluginEvaluate('qtools.window.getState()');
      assert.equal(state.mode, 'detached');
      assert.equal(state.opacity, 0.85);
      assert.equal(state.shape.type, 'roundedRect');
      assert.equal(await launcher.evaluate('!!document.querySelector(".plugin-view")'), false);
      const session = await pluginEvaluate('qtools.activation.sessionId');
      const tray = await pluginEvaluate('qtools.tray.getState()');
      assert.equal(tray.config.tooltip, example.manifest.name);
      await pluginEvaluate('qtools.tray.update({tooltip:"Running",menu:[{id:"tools",label:"Tools",type:"submenu",items:[{id:"pause",type:"event",checked:true,label:"Pause"}]}],revision:' + tray.revision + '})');
      assert.equal(await pluginEvaluate('qtools.tray.update({revision:' + tray.revision + '}).then(()=>false,()=>true)'), true);
      await pluginEvaluate('qtools.window.setShape({shape:{type:"ellipse"}})');
      await pluginEvaluate('qtools.window.setOpacity({opacity:0.65})');
      await pluginEvaluate('qtools.window.setHitTest({mode:"passthrough"})');
      assert.equal((await pluginEvaluate('qtools.window.getState()')).hitTest.mode, 'passthrough');
      await pluginEvaluate('qtools.window.setHitTest({mode:"normal"})');
      await pluginEvaluate('qtools.window.setOpacity({opacity:0})');
      assert.equal((await pluginEvaluate('qtools.window.getState()')).hitTest.mode, 'passthrough');
      await pluginEvaluate('qtools.window.setOpacity({opacity:1})');
      if (args.includes('--probe-regions')) {
        const title = 'QtoolsProbe-' + crypto.randomUUID();
        await pluginEvaluate('qtools.window.setTitle({title:' + quote(title) + '})');
        await pluginEvaluate('qtools.window.setHitTest({mode:"regions",regions:[{type:"ellipse",unit:"ratio",x:0.4,y:0.4,width:0.2,height:0.2}]})');
        execFileSync('powershell.exe', ['-NoProfile','-NonInteractive','-WindowStyle','Hidden','-File',
          path.join(__dirname,'plugin-region-probe.ps1'),'-HostPid',String(host.pid),'-ExpectedExe',executable,'-WindowTitle',title],
          {windowsHide:true, timeout:20000});
        await pluginEvaluate('qtools.window.setHitTest({mode:"normal"})');
        result.nativeRegions = 'Center hit the plugin, outside click, wheel and captured drag reached the second process';
      }
      for (const effect of ['blur','acrylic','none']) {
        await pluginEvaluate('qtools.window.setBackdrop({backdrop:' + quote(effect) + '})');
        assert.equal((await pluginEvaluate('qtools.window.getState()')).backdrop, effect);
      }
      await pluginEvaluate('window.offClose=qtools.window.onCloseRequested(() => {window.cancelled=true;return "cancel"});true');
      await delay(120);
      await pluginEvaluate('qtools.window.close()');
      await waitFor(() => pluginEvaluate('window.cancelled'), 'close callback missing');
      await pluginEvaluate('window.offClose(); true');
      await delay(120);
      assert.equal((await pluginEvaluate('qtools.window.getState()')).visible, true);
      await pluginEvaluate('qtools.window.close()');
      const control = actionName => settings.invoke('desktop_control',{pluginId:project.pluginId,actionName,value:null});
      await waitFor(async () => (await control('get')).windows[0]?.visible === false, 'close did not hide to tray');
      assert.equal(await launcher.invoke('focus_plugin_window',{pluginId:project.pluginId,commandId:'main'}), true);
      assert.equal(await pluginEvaluate('qtools.activation.sessionId'), session);
      await control('recover');
      const restored = await pluginEvaluate('qtools.window.getState()');
      assert.equal(restored.opacity, 1);
      assert.equal(restored.shape.type, 'rect');
      await control('close');
      await waitFor(async () => !(await targets()).some(t => t.id === owner.id), 'forced close failed');
      owner.close(); owner = launcher;
      await waitFor(async () => !(await control('get')).tray, 'orphan tray after close');
      const input = {pluginId:project.pluginId, commandId:'main', invocation:'search', query:'', context:null};
      assert.equal(await launcher.invoke('focus_plugin_window', {pluginId:project.pluginId, commandId:'main', input}), true);
      owner = await pageMatching(t => t.url.includes('?pluginSession='));
      await installObservations('Search route failed to open directly');
      assert.notEqual(await pluginEvaluate('qtools.activation.sessionId'),session);
      await control('close');
      await waitFor(async () => !(await targets()).some(t => t.id === owner.id), 'search session did not close');
      owner.close(); owner = launcher;
      return {state, restored};
    });
    await step('packaged clock launches with its native outline, hides and restores', async () => {
      const packageBase64 = fs.readFileSync(path.join(workspace,'plugins/desktop-clock/desktop-clock.qplugin')).toString('base64');
      const inspected = await settings.invoke('inspect_plugin', {packageBase64});
      const pluginId = inspected.manifest.id;
      await settings.invoke('install_plugin',{packageBase64,expectedHash:inspected.packageHash,grantedPermissions:[]});
      const control = actionName => settings.invoke('desktop_control',{pluginId,actionName,value:null});
      const input = {pluginId, commandId:'main', invocation:'search', query:'clock', context:null};
      assert.equal(await launcher.invoke('focus_plugin_window',{pluginId,commandId:'main',input}),true);
      owner = await pageMatching(t => t.url.includes('?pluginSession='));
      await waitFor(() => pluginEvaluate('typeof button.onclick === "function"'), 'clock did not finish startup');
      const state = await pluginEvaluate('qtools.window.getState()');
      assert.equal(state.shape.type,'ellipse');
      assert.equal(state.width,state.height);
      await pluginEvaluate('slider.value="70";slider.dispatchEvent(new Event("change"))');
      await waitFor(() => pluginEvaluate('qtools.window.getState().then(s=>s.opacity===0.7)'), 'clock slider did not update opacity');
      if (args.includes('--stress-visibility')) {
        for (let i=0; i<100; i++) {
          await pluginEvaluate('qtools.window.hide()');
          const hidden = await control('get');
          assert.equal(hidden.windows.length,1);
          assert.equal(hidden.windows[0].visible,false);
          assert.equal(hidden.tray,true);
          await control('show');
          assert.equal((await control('get')).windows[0].visible,true);
        }
        result.visibilityCycles = 100;
      }
      await pluginEvaluate('button.click();true');
      await waitFor(async () => (await control('get')).windows[0]?.visible===false,'clock did not hide');
      await control('show');
      await waitFor(async () => (await control('get')).windows[0]?.visible===true,'clock did not restore');
      await control('exit');
      await waitFor(async () => !(await targets()).some(t => t.id === owner.id), 'clock window remained after exit');
      owner.close(); owner=launcher;
      assert.equal((await control('get')).tray,false);
      return state;
    });
    if (args.includes('--desktop-only')) {
      result.passed=true; result.completedAt=new Date().toISOString(); saveJson('result.json',result);
      console.log('PASS: independent desktop checks', artifacts);
      return;
    }
    await step('launcher and settings use native shadows without CSS gutters',async()=>{
      await launcher.invoke('show_main');
      const geometry={
        launcher:await assertShadowFrame(launcher,'.launcher','ordinary launcher'),
        settings:await assertShadowFrame(settings,'.desktop-window-frame','settings host frame'),
        native:sampleNativeWindowGeometry('ordinary launcher and settings'),
      };
      assert(geometry.native.windows.some(window=>window.title==='Qtools'&&window.clientScreen.width>0),'The ordinary launcher was not included in the native measurement.');
      await screenshot('00-launcher-flush.png',launcher);
      await screenshot('00-settings-flush.png',settings);
      if(captureNativeShadow){
        const {preferences}=await launcher.invoke('bootstrap');
        await launcher.invoke('save_preferences',{preferences:{...preferences,hideOnBlur:false}});
        try{
          sampleNativeShadow('launcher',geometry.native,window=>window.title==='Qtools');
          await launcher.invoke('hide_main');
          sampleNativeShadow('settings',geometry.native,window=>window.title==='Qtools 设置');
        }finally{
          await launcher.invoke('save_preferences',{preferences});
        }
      }
      return geometry;
    });
    await step('embedded SDK exposes capabilities and rejects every independent-window mutation',async()=>{
      await runProject(hostProject.manifest);
      const capabilities=await pluginEvaluate('qtools.capabilities()');
      assert(capabilities.methods.includes('window.getState'));assert(capabilities.events.includes('host.fileDragDrop'));assert(capabilities.events.includes('host.windowStateChanged'));
      const launcherGeometry=await assertShadowFrame(launcher,'.launcher','embedded launcher');
      const geometry={launcher:launcherGeometry,plugin:await assertClientEdges(launcher,'.plugin-view.is-embedded','embedded plugin',launcherGeometry.mode==='css-fallback'?16:0)};
      await screenshot('01-host-embedded.png');return {capabilities,geometry,...await checkEmbeddedMutations()};
    });
    await step('omitting window configuration selects the default host title bar after migration',async()=>{
      const migrated=await detached();assert.equal(migrated.state.mode,'detached');assert.equal(migrated.state.frame,'host');
      assert.equal(migrated.state.shadow,true,'The default host frame must use a native shadow.');
      assert.equal(await owner.evaluate('Boolean(document.querySelector(".plugin-header .window-controls"))'),true);
      assert.equal(await pluginEvaluate('document.querySelector("#titlebar").hidden'),true);
      assert.equal(await owner.evaluate('Boolean(document.querySelector("button[aria-label=使用自绘标题栏]"))'),false);
      const frameGeometry=await assertShadowFrame(owner,'.desktop-window-frame','default independent host frame');
      const geometry={frame:frameGeometry,plugin:await assertClientEdges(owner,'.plugin-view.is-detached','default independent plugin',frameGeometry.mode==='css-fallback'?16:0)};
      await screenshot('02-host-detached.png');
      if(skipNativeInput){
        skipCheck('default host title-bar independent view receives a real native file drop','--skip-native-input skips only the native-drop subcheck; default host migration, title-bar rendering and close still execute.');
      }else{
        const event=await nativeDrop([files.text],'03-host-native');assert.equal(event.items.length,1);assert.equal(event.items[0].path,files.text);assert.equal(event.errors.length,0);
        await screenshot('04-host-native-drop.png');
      }
      await clickLabel(owner,'最大化');
      await waitFor(()=>pluginEvaluate('qtools.window.getState().then(state=>state.maximized)'),'Default host frame did not maximize');
      geometry.maximizedFrame=await assertShadowFrame(owner,'.desktop-window-frame','maximized independent host frame');
      geometry.maximizedPlugin=await assertClientEdges(owner,'.plugin-view.is-detached','maximized independent host plugin');
      await clickLabel(owner,'还原');
      await waitFor(()=>pluginEvaluate('qtools.window.getState().then(state=>!state.maximized)'),'Default host frame did not restore');
      geometry.restoredFrame=await assertShadowFrame(owner,'.desktop-window-frame','restored independent host frame');
      geometry.restoredPlugin=await assertClientEdges(owner,'.plugin-view.is-detached','restored independent host plugin',geometry.restoredFrame.mode==='css-fallback'?16:0);
      geometry.native=sampleNativeWindowGeometry('restored default independent host window');
      sampleNativeShadow('default-plugin',geometry.native,window=>window.title===migrated.state.title||window.title.includes('Window drop host acceptance'));
      await closeDetached();return {...migrated,geometry};
    });
    await runProject(customProject.manifest);result.customEmbeddedSetup=await checkEmbeddedMutations();
    await nativeInputStep('embedded native OLE batch uses CSS coordinates and exposes metadata without reading files',async()=>{
      const event=await nativeDrop(files.paths,'05-embedded-native');assert.equal(event.items.length,4);assert.equal(event.errors.length,0);
      for(const item of event.items){assert(files.paths.includes(item.path));assert.equal(item.name,path.basename(item.path));if(item.path===files.folder){assert.equal(item.kind,'directory');assert.equal(item.size,null);}else{assert.equal(item.kind,'file');assert.equal(item.size,fs.statSync(item.path).size);}}
      assert.equal(event.items.some(item=>item.name==='not-recursively-read.txt'),false);
      assert.equal(await pluginEvaluate('window.__windowDropAcceptance.requests.some(item=>item.method.startsWith("fs."))'),false,'Metadata-only drop unexpectedly read files.');
      assert.equal(await pluginEvaluate('document.querySelector("#preview").hidden'),true);
      assert.equal(await pluginEvaluate('document.querySelectorAll("#files > li").length'),4);
      await screenshot('06-embedded-batch.png');return {items:event.items};
    });
    await nativeInputStep('reading a dropped file is an explicit button action and transfers only its first chunk',async()=>{
      await pluginEvaluate(`([...document.querySelectorAll('#files>li')].find(row=>row.querySelector('.file-name').textContent===${quote(path.basename(files.text))})).querySelector('button').click()`);
      await waitFor(()=>pluginEvaluate(`document.querySelector('#preview').textContent===${quote(files.preview)}`),'Explicit read did not display real file contents');
      await waitFor(()=>pluginEvaluate('window.__windowDropAcceptance.requests.some(item=>item.method==="fs.close")'),'Read transfer was not closed');
      const requests=await pluginEvaluate('window.__windowDropAcceptance.requests.filter(item=>item.method.startsWith("fs."))');
      assert.deepEqual(requests.map(item=>item.method),['fs.openRead','fs.readChunk','fs.close']);assert.equal(requests[0].params.path,files.text);assert.equal(requests[1].params.length,4096);
      assert.equal(await pluginEvaluate('window.__windowDropAcceptance.requests.some(item=>item.method.startsWith("network."))'),false);
      await screenshot('07-explicit-preview.png');return {requests};
    });
    await step('custom-frame migration preserves the plugin session and registered list state',async()=>{
      const before=await pluginEvaluate('({sessionId:qtools.activation.sessionId,entries:entries.slice()})');
      const migrated=await detached();assert.equal(migrated.state.frame,'custom');assert.equal(migrated.state.shadow,false,'The explicit shadow:false manifest option must remain disabled.');assert.equal(migrated.sessionId,before.sessionId);
      assert.deepEqual(await pluginEvaluate('entries'),before.entries);
      assert.equal(await owner.evaluate('Boolean(document.querySelector(".plugin-header"))'),false);
      assert.equal(await pluginEvaluate('document.querySelector("#titlebar").hidden'),false);
      assert.equal(await pluginEvaluate('document.querySelectorAll(".resize-edge").length'),8);
      const geometry={frame:await assertShadowFrame(owner,'.desktop-window-frame','custom independent frame','none'),plugin:await assertClientEdges(owner,'.plugin-view.is-detached','custom independent plugin')};
      await screenshot('08-custom-detached.png');return {before,migrated,geometry};
    });
    await nativeInputStep('custom independent view receives a second real native file drop',async()=>{
      const event=await nativeDrop(files.paths,'09-custom-native');assert.equal(event.items.length,4);assert.equal(event.errors.length,0);
      assert.equal(await pluginEvaluate('window.__windowDropAcceptance.requests.some(item=>item.method.startsWith("fs."))'),false);
      await screenshot('10-custom-batch.png');return {items:event.items};
    });
    await step('iframe recovery shortcut restores the host title bar and returns to custom without reloading',async()=>{
      const before=await pluginEvaluate('({token:window.__windowDropAcceptance.token,sessionId:qtools.activation.sessionId,entries:entries.slice()})');
      const source=await owner.evaluate('document.querySelector(".plugin-frame-wrap iframe").src');
      await pluginEvaluate('document.body.tabIndex=-1;document.body.focus();true');
      await owner.request('Input.dispatchKeyEvent',{type:'rawKeyDown',key:'F12',code:'F12',windowsVirtualKeyCode:123,modifiers:11});
      await owner.request('Input.dispatchKeyEvent',{type:'keyUp',key:'F12',code:'F12',windowsVirtualKeyCode:123,modifiers:11});
      await waitFor(()=>pluginEvaluate('qtools.window.getState().then(state=>state.frame==="host")'),'Recovery shortcut did not restore host frame');
      await waitFor(()=>owner.evaluate('Boolean(document.querySelector(".plugin-header .window-controls"))'),'Recovered host title bar did not render');
      await waitFor(()=>pluginEvaluate('document.querySelector("#titlebar").hidden'),'Plugin title bar did not hide in recovered host mode');await screenshot('11-recovered-host-frame.png');
      const geometry={recoveredHost:await assertShadowFrame(owner,'.desktop-window-frame','recovered host frame','none')};
      await clickLabel(owner,'使用自绘标题栏');
      await waitFor(()=>pluginEvaluate('qtools.window.getState().then(state=>state.frame==="custom")'),'Host action did not restore custom frame');
      await waitFor(()=>pluginEvaluate('!document.querySelector("#titlebar").hidden'),'Custom title bar did not return');
      assert.deepEqual(await pluginEvaluate('({token:window.__windowDropAcceptance.token,sessionId:qtools.activation.sessionId,entries:entries.slice()})'),before);
      assert.equal(await owner.evaluate('document.querySelector(".plugin-frame-wrap iframe").src'),source);
      geometry.restoredCustom=await assertShadowFrame(owner,'.desktop-window-frame','custom frame after recovery','none');
      await screenshot('12-custom-restored.png');return {iframePreserved:true,sessionId:before.sessionId,geometry};
    });
    await step('custom controls update native pin, maximize, restore and constrained size state',async()=>{
      await pluginEvaluate('document.querySelector("#pin").click();true');
      await waitFor(()=>pluginEvaluate('qtools.window.getState().then(state=>state.alwaysOnTop)'),'Pin button did not enable native topmost');
      await waitFor(()=>pluginEvaluate('document.querySelector("#pin").getAttribute("aria-pressed")==="true"'),'State event did not update the pin button');
      await pluginEvaluate('document.querySelector("#pin").click();true');
      await waitFor(()=>pluginEvaluate('qtools.window.getState().then(state=>!state.alwaysOnTop)'),'Pin button did not disable native topmost');
      await pluginEvaluate('document.querySelector("#maximize").click();true');
      await waitFor(()=>pluginEvaluate('qtools.window.getState().then(state=>state.maximized)'),'Maximize button did not maximize');
      await waitFor(()=>pluginEvaluate('document.body.classList.contains("is-maximized")'),'State event did not update maximize UI');
      const geometry={maximized:await assertShadowFrame(owner,'.desktop-window-frame','maximized custom frame','none')};
      await screenshot('13-maximized.png');await pluginEvaluate('document.querySelector("#maximize").click();true');
      await waitFor(()=>pluginEvaluate('qtools.window.getState().then(state=>!state.maximized)'),'Restore button did not restore');
      geometry.restored=await assertShadowFrame(owner,'.desktop-window-frame','restored custom frame','none');
      await pluginEvaluate('qtools.window.setSize({width:760,height:620})');
      const size=await waitFor(()=>pluginEvaluate('qtools.window.getState().then(state=>Math.abs(state.width-760)<2&&Math.abs(state.height-620)<2?state:null)'),'Native logical window size was not applied');
      const invalid=await pluginEvaluate('qtools.window.setSize({width:10,height:10}).then(()=>"UNEXPECTED_SUCCESS",error=>error.code)');assert.equal(invalid,'E_INVALID_PARAMS');
      const position={x:size.x+24,y:size.y+20};
      await pluginEvaluate(`qtools.window.setPosition(${quote(position)})`);
      const positioned=await waitFor(()=>pluginEvaluate(`qtools.window.getState().then(state=>Math.abs(state.x-${position.x})<2&&Math.abs(state.y-${position.y})<2?state:null)`),'Native window position did not roundtrip');
      const nativeTitle=`Qtools custom title acceptance ${process.pid}`;
      await pluginEvaluate(`qtools.window.setTitle({title:${quote(nativeTitle)}})`);
      const label=await owner.evaluate('window.__TAURI_INTERNALS__.metadata.currentWindow.label');
      await waitFor(async()=>await owner.invoke('plugin:window|title',{label})===nativeTitle,'Native window title did not roundtrip');
      geometry.resized=await assertShadowFrame(owner,'.desktop-window-frame','resized custom frame','none');
      await screenshot('14-resized.png');return {state:positioned,requestedPosition:position,nativeTitle,geometry,stateEvents:await pluginEvaluate('window.__windowDropAcceptance.states.length')};
    });
    await nativeInputStep('system mouse input drags the custom title bar and resizes its east and south edges',async()=>{
      // Use a small restored tool at a deterministic position so gestures stay
      // within the current monitor and do not trigger Windows snap handling.
      await pluginEvaluate('qtools.window.setSize({width:600,height:440})');
      await pluginEvaluate('qtools.window.setPosition({x:180,y:140})');
      await waitFor(()=>pluginEvaluate('qtools.window.getState().then(state=>Math.abs(state.width-600)<2&&Math.abs(state.height-440)<2?state:null)'),'Gesture setup size was not applied');
      const dragged=await nativeWindowGesture('#titlebar',{x:64,y:40},'15-titlebar-drag');
      assert(Math.abs((dragged.after.x-dragged.before.x)-64)<4,'Title-bar gesture did not move the native x position.');
      assert(Math.abs((dragged.after.y-dragged.before.y)-40)<4,'Title-bar gesture did not move the native y position.');
      assert(Math.abs(dragged.after.width-dragged.before.width)<2&&Math.abs(dragged.after.height-dragged.before.height)<2,'Title-bar gesture unexpectedly resized the window.');
      const east=await nativeWindowGesture('[data-resize="East"]',{x:48,y:0},'16-east-resize');
      assert(Math.abs((east.after.width-east.before.width)-48)<4,'East edge gesture did not resize the native width.');
      assert(Math.abs(east.after.height-east.before.height)<2,'East resize changed height.');
      const south=await nativeWindowGesture('[data-resize="South"]',{x:0,y:40},'17-south-resize');
      assert(Math.abs((south.after.height-south.before.height)-40)<4,'South edge gesture did not resize the native height.');
      assert(Math.abs(south.after.width-south.before.width)<2,'South resize changed width.');
      await screenshot('18-native-window-gestures.png');
      return {dragged,east,south,physicalResizeAutomated:true};
    });
    await step('custom minimize, restore and close buttons operate only on their own native window',async()=>{
      const sessionId=await pluginEvaluate('qtools.activation.sessionId');
      await pluginEvaluate('document.querySelector("#minimize").click();true');
      await waitFor(async()=>{const state=await owner.invoke('get_plugin_window_state',{sessionId});return state.minimized;},'Minimize button did not minimize');
      // The ordinary launcher restores an existing tool and resumes its session.
      // This avoids adding window permissions just for the acceptance script.
      assert.equal(await launcher.invoke('focus_plugin_window',{pluginId:customProject.registration.pluginId,commandId:'main'}),true);
      await waitFor(()=>pluginEvaluate('qtools.window.getState().then(state=>!state.minimized)'),'Minimized window did not restore');
      const closing=owner;await pluginEvaluate('setTimeout(()=>document.querySelector("#close").click(),0);true');
      await waitFor(async()=>!(await targets()).some(target=>target.id===closing.id),'Custom close button did not close the window');closing.close();owner=launcher;
      assert.equal(await launcher.evaluate('Boolean(document.querySelector(".search-input"))'),true);return {closedTarget:closing.id,hostPid:host.pid};
    });
    await step('a tiny custom window recovers usable host controls after a real source startup failure',async()=>{
      const tiny=createProject('tiny');
      tiny.registration=await importProject(tiny.root,tiny.manifest);
      await runProject(tiny.manifest);
      const migrated=await detached();
      assert.equal(migrated.state.frame,'custom');
      assert(migrated.state.width>=64&&migrated.state.width<=256,'Tiny custom width did not honor its manifest maximum.');
      assert(migrated.state.height>=64&&migrated.state.height<=256,'Tiny custom height did not honor its manifest maximum.');
      assert.equal(await owner.evaluate('Boolean(document.querySelector(".plugin-header"))'),false);
      const previousSource=await owner.evaluate('document.querySelector(".plugin-frame-wrap iframe").src');
      await screenshot('19-tiny-custom-before-failure.png');
      // Only this copied project is modified. The ordinary source watcher must
      // reload it and encounter a real SDK handshake timeout in the small view.
      fs.writeFileSync(path.join(tiny.root,'src/plugin.js'),'console.info("Intentional acceptance startup failure: source does not initialize the SDK.");\n');
      await waitFor(()=>owner.evaluate(`Boolean(document.querySelector('.plugin-failure'))||document.querySelector('.plugin-frame-wrap iframe')?.src!==${quote(previousSource)}`),'Saving the tiny source did not trigger the ordinary development watcher',20_000);
      const recovered=await waitFor(()=>owner.evaluate(`(() => {
        const failure=document.querySelector('.plugin-failure'),header=document.querySelector('.plugin-header .window-controls');
        if(!failure||!failure.getClientRects().length||!header||!header.getClientRects().length)return null;
        return {width:innerWidth,height:innerHeight,error:failure.innerText,customAction:Boolean(document.querySelector('button[aria-label="使用自绘标题栏"]')),headerControls:[...header.querySelectorAll('button')].map(button=>button.getAttribute('aria-label'))};
      })()`),'Startup failure did not recover the host title bar and error interface',45_000);
      assert(recovered.width>=520&&recovered.height>=380,'Recovered failure window is too small for host controls.');
      assert.equal(recovered.customAction,false,'Failed source still offers a return to its unusable custom title bar.');
      assert(recovered.headerControls.includes('关闭'),'Recovered native close control is missing.');
      const closeState=await owner.evaluate(`(() => {
        const button=[...document.querySelectorAll('.plugin-failure button')].find(item=>item.textContent.trim()==='关闭窗口');
        if(!button)return null;const bounds=button.getBoundingClientRect(),hit=document.elementFromPoint(bounds.left+bounds.width/2,bounds.top+bounds.height/2);
        return {disabled:button.disabled,visible:bounds.width>0&&bounds.height>0&&bounds.left>=0&&bounds.top>=0&&bounds.right<=innerWidth&&bounds.bottom<=innerHeight,hittable:hit===button||button.contains(hit)};
      })()`);
      assert(closeState&&!closeState.disabled&&closeState.visible&&closeState.hittable,'Failure close button is not usable in the recovered window.');
      await screenshot('20-tiny-startup-failure-recovered.png');
      const closing=owner;
      await clickText(closing,'关闭窗口','.plugin-failure');
      await waitFor(async()=>!(await targets()).some(target=>target.id===closing.id),'Failure escape action did not close its own tiny window');
      closing.close();owner=launcher;
      assert.equal(await launcher.evaluate('Boolean(document.querySelector(".search-input"))'),true);
      assert.equal(await settings.evaluate('Boolean(document.querySelector(".settings-shell"))'),true);
      return {projectId:tiny.registration.id,originalSize:migrated.state,recovered,closeState,closedTarget:closing.id,hostPid:host.pid};
    });
    const finalDigest=crypto.createHash('sha256').update(fs.readFileSync(path.join(example,'manifest.json'))).update(fs.readFileSync(path.join(example,'src/plugin.js'))).digest('hex');
    assert.equal(finalDigest,sourceDigest,'Original example source changed during acceptance.');
    result.passed=true;result.completedAt=new Date().toISOString();saveJson('result.json',result);
    console.log(`PASS: plugin window/drop desktop acceptance (${checks.length} checks${skipNativeInput?`; ${skippedChecks.length} checks skipped; native input acceptance not exercised`:''}).`);console.log(`Evidence: ${artifacts}`);
  }catch(error){
    result.error=error.stack||error.message;result.failedAt=new Date().toISOString();
    if(owner)await screenshot('failure-current.png').catch(()=>{});if(settings)await screenshot('failure-settings.png',settings).catch(()=>{});
    if(owner)await pluginEvaluate('({events:window.__windowDropAcceptance?.events,requests:window.__windowDropAcceptance?.requests,body:document.body.innerText})').then(value=>saveJson('failure-plugin.json',value)).catch(()=>{});
    saveJson('result.json',result);throw error;
  }finally{
    for(const page of [...pages])page.close();
    for(const child of ownedProcesses)await stopOwned(child);
    hostLog?.end();
  }
}
main().catch(error=>{console.error(error.stack||error.message);console.error(`Acceptance evidence: ${artifacts}`);process.exitCode=1;});
