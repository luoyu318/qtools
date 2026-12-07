// Exercises the shipped renderer in a real, isolated debug WebView. Coordinates
// go through CDP Input, rather than HTMLElement.click(), so hit-area regressions
// in sandboxed iframes and SVG title-bar icons remain observable.
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const workspace = path.resolve(__dirname, '..');
const executable = process.env.QTOOLS_TEST_EXE || path.join(workspace, 'src-tauri/target/debug/qtools.exe');
const runDirectory = path.join(workspace, '.test-data', 'plugin-desktop-' + Date.now());
const artifacts = path.join(workspace, 'test-artifacts', 'plugin-desktop-' + Date.now());
const port = Number(process.env.QTOOLS_DEBUG_PORT || 9343);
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

async function requireFreePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  await new Promise(resolve => server.close(resolve));
}

async function targets() {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`);
  return response.json();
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
    const item = pending.get(data.id); pending.delete(data.id); clearTimeout(item.timer);
    if (data.error) item.reject(new Error(data.error.message)); else item.resolve(data.result);
  });
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('CDP timeout: ' + method)); }, 12000);
    pending.set(id, { resolve, reject, timer }); socket.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression, contextId) => {
    const result = await call('Runtime.evaluate', { expression, ...(contextId ? { contextId } : {}), awaitPromise: true, returnByValue: true, userGesture: true });
    if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
    return result.result.value;
  };
  const page = {
    call, evaluate, children: [], close: () => { page.children.forEach(child => child.close()); socket.close(); }, target,
    invoke: (command, args = {}) => evaluate(`window.__TAURI_INTERNALS__.invoke(${quote(command)},${quote(args)})`),
    screenshot: async name => {
      const result = await call('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(artifacts, name + '.png'), Buffer.from(result.data, 'base64'));
    },
  };
  await call('Page.enable');
  await call('Runtime.enable');
  return page;
}

async function pageMatching(predicate) {
  const target = await waitFor(async () => (await targets()).find(item => item.type === 'page' && predicate(item)), 'Native WebView did not appear');
  return connect(target);
}

async function pluginFrame(page) {
  const source = await page.evaluate('document.querySelector(".plugin-view iframe")?.src');
  const tree = await page.call('Page.getFrameTree');
  const descendants = root => [root, ...(root.childFrames || []).flatMap(descendants)];
  const frame = descendants(tree.frameTree).find(item => /^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]{16}\//.test(item.frame.url));
  if (!frame) {
    // WebView2 runs cross-origin sandboxed frames in their own CDP target.
    const available = await targets();
    const target = available.find(item => item.url === source);
    if (!target) throw new Error('Sandboxed plugin frame missing: ' + JSON.stringify({ tree, source, available }));
    const child = await connect(target);
    page.children.push(child);
    return { evaluate: child.evaluate, sessionId: new URL(source).pathname.split('/')[1] };
  }
  const world = await page.call('Page.createIsolatedWorld', { frameId: frame.frame.id, worldName: 'qtools-native-verification' });
  return {
    evaluate: expression => page.evaluate(expression, world.executionContextId),
    sessionId: new URL(frame.frame.url).pathname.split('/')[1],
  };
}

async function rect(page, selector, frame) {
  const dimensions = await (frame || page).evaluate(`(()=>{const element=document.querySelector(${quote(selector)});if(!element)throw new Error('Element missing: '+${quote(selector)});const r=element.getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height};})()`);
  if (frame) {
    const offset = await rect(page, '.plugin-view iframe');
    dimensions.x += offset.x; dimensions.y += offset.y;
  }
  assert.ok(dimensions.width > 0 && dimensions.height > 0, 'Element has no hit area: ' + selector);
  return dimensions;
}

async function click(page, selector, frame, fractionX = 0.5, fractionY = 0.5) {
  const area = await rect(page, selector, frame);
  const point = { x: area.x + area.width * fractionX, y: area.y + area.height * fractionY };
  await page.call('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
  await page.call('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
  await page.call('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
  await delay(60);
  return point;
}

async function type(page, selector, value, frame) {
  await click(page, selector, frame);
  await page.call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 });
  await page.call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 });
  await page.call('Input.insertText', { text: value });
  assert.equal(await (frame || page).evaluate(`document.querySelector(${quote(selector)}).value`), value, 'Physical text entry missed the input');
}

async function pressEscape(page) {
  for (const type of ['keyDown', 'keyUp']) {
    await page.call('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
  }
}

async function verifySettingsUi(mainPage, connections) {
  await mainPage.invoke('open_settings');
  const settings = await pageMatching(target => target.url.includes('?settings'));
  connections.push(settings);
  await waitFor(() => settings.evaluate('!!document.querySelector(".setting-name")'), 'Settings did not mount');
  const appearance = await settings.evaluate(`(() => {
    const titles = [...document.querySelectorAll('.settings-sidebar nav button:not(.active),.setting-name,.settings-heading h1')];
    const menu = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 });
    document.querySelector('.setting-name').dispatchEvent(menu);
    return {
      titleColors: titles.map(element => getComputedStyle(element).color),
      userSelect: getComputedStyle(document.querySelector('#root')).userSelect,
      menuSuppressed: menu.defaultPrevented,
    };
  })()`);
  assert.ok(appearance.titleColors.length > 5, 'Settings titles were not found');
  assert.ok(appearance.titleColors.every(color => color === 'rgb(0, 0, 0)'), 'Settings default titles must be black: ' + JSON.stringify(appearance));
  assert.equal(appearance.userSelect, 'none', 'Settings labels must not be selectable');
  assert.equal(appearance.menuSuppressed, true, 'Settings browser context menu must be suppressed');
  await settings.screenshot('settings-titles');
  await click(settings, '.settings-window-controls [aria-label="关闭"] svg');
  await waitFor(async () => !(await targets()).some(target => target.url.includes('?settings')), 'Settings Close did not close its window');
  await mainPage.invoke('show_main');
  console.log('PASS: native Settings titles are black, labels cannot be selected, default context menu is suppressed, and window closes.');
}

// Mounting the launcher recognizes live clipboard text and opens the super
// panel; leave that mode the way a user does so history views stay observable
// regardless of the machine's current clipboard content. Recognition lands one
// invoke roundtrip after mount, so let the launcher settle before checking.
async function leaveClipboardContext(page) {
  await delay(1000);
  if (await page.evaluate('document.querySelector(".search-input")?.placeholder === "搜索处理插件…"')) {
    await click(page, '.search-input');
    await page.call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
    await page.call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
  }
  await waitFor(() => page.evaluate('document.querySelector(".app-grid")?.getAttribute("aria-label")==="历史记录"'), 'Launcher did not return to the history view');
}

async function readyPlugin(page) {
  await waitFor(() => page.evaluate('!!document.querySelector(".plugin-view iframe") && !document.querySelector(".plugin-loading")'), 'Plugin did not become ready');
  return pluginFrame(page);
}

async function openBase64(page) {
  await waitFor(() => page.evaluate('!!document.querySelector(".search-input")'), 'Launcher search missing');
  await type(page, '.search-input', 'base64');
  await waitFor(() => page.evaluate('document.querySelector("#search-results")?.getAttribute("aria-busy")==="false" && !![...document.querySelectorAll(".app-card")].find(button=>button.querySelector(".app-name")?.textContent==="Base64 编码")'), 'Installed Base64 command missing from settled search');
  const selector = await page.evaluate('(()=>{const buttons=[...document.querySelectorAll(".app-card")];const index=buttons.findIndex(button=>button.querySelector(".app-name")?.textContent==="Base64 编码");return ".app-grid > li:nth-child("+(index+1)+") .app-card";})()');
  await click(page, selector);
  const frame = await readyPlugin(page);
  assert.equal(await page.evaluate('document.querySelectorAll(".plugin-view.is-embedded .window-controls").length'), 0, 'Embedded plugin must not show independent-window controls');
  assert.equal(await page.evaluate('document.querySelector(".plugin-header .detach-button").textContent'), '独立窗口');
  return frame;
}

function restoreTestWindow(pid, title) {
  assert.ok(Number.isSafeInteger(pid) && pid > 0, 'A test process ID is required to restore a native window');
  assert.ok(typeof title === 'string' && title.length > 0, 'The test plugin command title is required');
  const encodedTitle = Buffer.from(title, 'utf8').toString('base64');
  const source = `Add-Type @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public class QtoolsSmokeWindows {
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc callback, IntPtr lParam);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int length);
  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int command);
}
'@
$expectedTitle = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${encodedTitle}'))
[QtoolsSmokeWindows]::EnumWindows({ param($handle, $data)
  [uint32]$owner = 0
  [void][QtoolsSmokeWindows]::GetWindowThreadProcessId($handle, [ref]$owner)
  if ($owner -eq ${pid}) {
    $title = [System.Text.StringBuilder]::new(256)
    [void][QtoolsSmokeWindows]::GetWindowText($handle, $title, 256)
    if ($title.ToString() -ceq $expectedTitle) { [void][QtoolsSmokeWindows]::ShowWindowAsync($handle, 9) }
  }
  return $true
}, [IntPtr]::Zero) | Out-Null`;
  execFileSync('powershell.exe', ['-NoProfile', '-EncodedCommand', Buffer.from(source, 'utf16le').toString('base64')], { windowsHide: true, stdio: 'pipe' });
}

async function verifyPluginIcons(mainPage, connections) {
  const { createZip } = await import(pathToFileURL(path.join(workspace, 'tools/qtools-plugin/lib.mjs')).href);
  const pluginId = 'dev.qtools.icon-verification';
  const commandTitle = '图标验收';
  const keyword = 'qtools-icon-verification';
  const card = `[data-plugin-card=${quote(pluginId)}]`;
  const command = `.app-card[aria-label^=${quote(commandTitle + '，')}]`;
  const checks = [];
  const pass = message => { checks.push(message); console.log('PASS: ' + message); };
  // Page assets must use the session HTTP server. Host-side data URL icons do
  // not exercise the resource path used by a plugin's own <img> elements.
  const pageImages = [
    { path: 'dist/page-icon.svg', id: 'page-svg', type: 'image/svg+xml', bytes: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32"><rect width="32" height="32" rx="6" fill="#d86632"/><path d="M8 16h16M16 8v16" stroke="white" stroke-width="3"/></svg>') },
    { path: 'dist/page-icon.png', id: 'page-png', type: 'image/png', bytes: fs.readFileSync(path.join(workspace, 'src/assets/logo/png/32x32.png')) },
  ];
  const pageImageHtml = pageImages.map(image => `<img id="${image.id}" src="./${path.posix.basename(image.path)}" width="32" height="32" alt="${image.id}">`).join('');
  const assertIcon = async (page, selector, expected, description) => {
    await waitFor(() => page.evaluate(`(()=>{const element=document.querySelector(${quote(selector)});if(!element)return false;const image=element.querySelector('img');return ${expected === null ? "!image && !!element.querySelector('svg')" : `!!image && image.getAttribute('src')===${quote(expected)} && image.complete && image.naturalWidth>0`};})()`), description);
  };
  const assertPageImages = async (page, frame) => {
    const entryUrl = await page.evaluate('document.querySelector(".plugin-view iframe").src');
    for (const image of pageImages) {
      const url = new URL(path.posix.basename(image.path), entryUrl).href;
      const response = await fetch(url);
      assert.equal(response.status, 200, `Plugin page image GET failed: ${url}`);
      assert.equal(response.headers.get('content-type'), image.type, `Incorrect image MIME type: ${url}`);
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), image.bytes, `Image bytes changed in transit: ${url}`);
      const head = await fetch(url, { method: 'HEAD' });
      assert.equal(head.status, 200, `Plugin page image HEAD failed: ${url}`);
      assert.equal(head.headers.get('content-type'), image.type);
      assert.equal(head.headers.get('content-length'), String(image.bytes.length));
      assert.equal((await head.arrayBuffer()).byteLength, 0, 'HEAD must not return image bytes');
      await waitFor(() => frame.evaluate(`(()=>{const image=document.getElementById(${quote(image.id)});return !!image && image.currentSrc===${quote(url)} && image.complete && image.naturalWidth>0 && image.naturalHeight>0;})()`), `Plugin page did not decode its relative image: ${url}`);
    }
  };
  const install = async (version, icon, bytes) => {
    const manifest = {
      manifestVersion: 2, id: pluginId, version, name: '图标验收插件', description: 'Local icon display verification fixture.',
      engines: { qtools: '>=0.2.0, <1.0.0' }, entry: 'dist/index.html', ...(icon ? { icon } : {}),
      contributes: { commands: [{ id: 'main', title: commandTitle, keywords: [keyword] }] }, permissions: [],
    };
    const files = [
      { path: 'manifest.json', data: Buffer.from(JSON.stringify(manifest)) },
      { path: 'dist/index.html', data: Buffer.from('<!doctype html><html><head><meta charset="utf-8"><title>Icon fixture</title></head><body><p id="ready">Starting</p>' + pageImageHtml + '<script src="./qtools-sdk.js"></script><script src="./plugin.js"></script></body></html>') },
      { path: 'dist/plugin.js', data: Buffer.from("const qtools=QtoolsPlugin.createQtools({protocol:'qtools.plugin/2'});qtools.ready().then(()=>{document.querySelector('#ready').textContent='ready';});") },
      { path: 'dist/qtools-sdk.js', data: fs.readFileSync(path.join(workspace, 'packages/plugin-sdk/runtime.js')) },
      ...pageImages.map(image => ({ path: image.path, data: image.bytes })),
      ...(icon ? [{ path: icon, data: bytes }] : []),
    ];
    const archive = createZip(files);
    const fixtureDirectory = path.join(runDirectory, 'icon-fixtures');
    fs.mkdirSync(fixtureDirectory, { recursive: true });
    fs.writeFileSync(path.join(fixtureDirectory, version + '.qplugin'), archive);
    const packageBase64 = archive.toString('base64');
    const inspected = await mainPage.invoke('inspect_plugin', { packageBase64 });
    const installed = await mainPage.invoke('install_plugin', { packageBase64, expectedHash: inspected.packageHash, grantedPermissions: [] });
    const listed = (await mainPage.invoke('list_plugins')).find(plugin => plugin.id === pluginId);
    assert.ok(listed, 'Installed icon fixture missing from plugin list');
    assert.equal(installed.icon ?? null, listed.icon ?? null, 'Installation result and installed metadata must use the same image');
    const indexed = (await mainPage.invoke('search', { query: keyword, requestId: 901 })).items.find(entry => entry.target.pluginId === pluginId);
    assert.ok(indexed, 'Installed icon fixture missing from search index');
    assert.equal(indexed.icon ?? null, listed.icon ?? null, 'Search entries must retain the installed plugin icon');
    return listed.icon ?? null;
  };
  const openCommand = async expected => {
    await mainPage.invoke('show_main');
    await type(mainPage, '.search-input', keyword);
    await assertIcon(mainPage, command + ' .app-icon', expected, 'Search result did not display the expected plugin icon');
    await click(mainPage, command);
    const frame = await readyPlugin(mainPage);
    await assertIcon(mainPage, '.plugin-header-icon', expected, 'Embedded title bar did not display the expected plugin icon');
    await assertPageImages(mainPage, frame);
    return frame;
  };

  // Existing packages without an icon remain usable and show the same fallback
  // across the launcher and manager, without reading a manifest-relative URL.
  const base64 = (await mainPage.invoke('list_plugins')).find(plugin => plugin.id === 'dev.qtools.base64');
  assert.equal(base64.icon ?? null, null, 'Legacy package unexpectedly acquired a custom icon');
  await type(mainPage, '.search-input', 'base64');
  await assertIcon(mainPage, '.app-card .app-icon', null, 'Legacy plugin fallback icon missing from search');

  const png = fs.readFileSync(path.join(workspace, 'src/assets/logo/png/32x32.png'));
  const pngIcon = await install('0.1.0', 'dist/icon.png', png);
  assert.match(pngIcon, /^data:image\/png;base64,/);
  let frame = await openCommand(pngIcon);
  await mainPage.screenshot('custom-icon-page-images');
  pass('Plugin iframe decodes relative SVG and PNG images; GET and HEAD preserve their MIME types and bytes.');
  await click(mainPage, '.plugin-header .detach-button svg');
  const detached = await pageMatching(target => target.url.includes('pluginSession=' + frame.sessionId));
  connections.push(detached);
  const detachedFrame = await readyPlugin(detached);
  await assertIcon(detached, '.plugin-header-icon', pngIcon, 'Independent title bar lost the plugin icon');
  await assertPageImages(detached, detachedFrame);
  await detached.screenshot('custom-icon-detached');
  await click(detached, '.plugin-header .detach-button svg');
  frame = await readyPlugin(mainPage);
  await assertIcon(mainPage, '.plugin-header-icon', pngIcon, 'Returning to the main window lost the plugin icon');
  await assertPageImages(mainPage, frame);
  pass('Relative page images remain decoded after detaching the plugin and returning it to the main window.');
  await click(mainPage, '.plugin-header [aria-label="返回搜索"] svg');
  await waitFor(() => mainPage.evaluate('!!document.querySelector(".search-input") && document.querySelector(".app-grid")?.getAttribute("aria-label")==="历史记录"'), 'Launcher did not return to history');
  await assertIcon(mainPage, command + ' .app-icon', pngIcon, 'Recent command did not display the plugin icon');
  await mainPage.screenshot('custom-icon-history');
  pass('PNG icon is preserved through install, search, recent history, embedded launch and window migration.');

  await mainPage.invoke('open_settings');
  const settings = await pageMatching(target => target.url.includes('?settings'));
  connections.push(settings);
  await waitFor(() => settings.evaluate('document.querySelectorAll(".settings-sidebar nav button").length===6'), 'Settings navigation did not mount');
  await click(settings, '.settings-sidebar nav button:nth-child(5)');
  await assertIcon(settings, card + ' .plugin-card-icon', pngIcon, 'Plugin manager card did not display the custom icon');
  await assertIcon(settings, '[data-plugin-card="dev.qtools.base64"] .plugin-card-icon', null, 'Plugin manager legacy fallback is missing');
  await settings.screenshot('custom-icon-plugin-list');
  await click(settings, card);
  await assertIcon(settings, '.plugin-detail-icon', pngIcon, 'Plugin detail did not display the custom icon');
  pass('Installed plugin list and detail render the packaged image; packages without icons retain a fallback.');

  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" viewBox="0 0 48 48"><rect x="2" y="2" width="44" height="44" rx="10" fill="#d86632"/><path d="M13 24h22M24 13v22" stroke="white" stroke-width="5" stroke-linecap="round"/></svg>');
  const svgIcon = await install('0.1.1', 'images/icon.svg', svg);
  assert.match(svgIcon, /^data:image\/svg\+xml;base64,/);
  assert.notEqual(svgIcon, pngIcon);
  await assertIcon(settings, '.plugin-detail-icon', svgIcon, 'Open plugin detail kept a stale icon after upgrade');
  await settings.screenshot('custom-icon-updated-detail');
  await click(settings, '.plugin-detail-back');
  await assertIcon(settings, card + ' .plugin-card-icon', svgIcon, 'Plugin card kept a stale icon after upgrade');
  frame = await openCommand(svgIcon);
  await click(mainPage, '.plugin-header [aria-label="返回搜索"] svg');
  await assertIcon(mainPage, command + ' .app-icon', svgIcon, 'Recent history kept the previous package icon after upgrade');
  pass('A plugin upgrade refreshes its SVG image in an already-open manager and the launcher without restarting.');

  await install('0.1.2', 'dist/icon.png', Buffer.from('not a decodable image'));
  await assertIcon(settings, card + ' .plugin-card-icon', null, 'Malformed plugin icon did not fall back in manager');
  await openCommand(null);
  await click(mainPage, '.plugin-header [aria-label="返回搜索"] svg');
  await assertIcon(mainPage, command + ' .app-icon', null, 'Malformed plugin icon did not fall back in recent history');
  pass('A malformed icon does not prevent installation or launch and uses the default icon.');

  const restoredIcon = await install('0.1.3', 'dist/icon.png', png);
  await assertIcon(settings, card + ' .plugin-card-icon', restoredIcon, 'A valid upgrade did not recover from the fallback');
  await mainPage.call('Page.reload', { ignoreCache: true });
  await waitFor(() => mainPage.evaluate('!!document.querySelector(".search-input")'), 'Launcher did not remount after reload');
  await leaveClipboardContext(mainPage);
  await assertIcon(mainPage, command + ' .app-icon', restoredIcon, 'Installed icon did not survive renderer reload');
  assert.equal((await mainPage.invoke('list_plugins')).find(plugin => plugin.id === pluginId).icon, restoredIcon);
  pass('A later valid image recovers from fallback and persists through renderer reload.');
  return checks;
}

function saveResult(pid, checks) {
  fs.writeFileSync(path.join(artifacts, 'result.json'), JSON.stringify({ executable, executableSha256: crypto.createHash('sha256').update(fs.readFileSync(executable)).digest('hex'), runDirectory, testedAt: new Date().toISOString(), pid, ...checks, passed: true }, null, 2));
}

async function main() {
  assert.ok(fs.existsSync(executable), 'Build the debug desktop application first: ' + executable);
  await requireFreePort();
  fs.mkdirSync(runDirectory, { recursive: true }); fs.mkdirSync(artifacts, { recursive: true });
  const processHandle = spawn(executable, [], {
    cwd: workspace, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      QTOOLS_DATA_DIR: runDirectory,
      QTOOLS_CACHE_DIR: path.join(runDirectory, 'cache'),
      WEBVIEW2_USER_DATA_FOLDER: path.join(runDirectory, 'webview-profile'),
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port} --remote-debugging-address=127.0.0.1`,
    },
  });
  const log = fs.createWriteStream(path.join(artifacts, 'native.log'));
  processHandle.stdout.pipe(log); processHandle.stderr.pipe(log);
  const connections = [];
  let mainPage;
  try {
    mainPage = await pageMatching(target => process.env.QTOOLS_TEST_PRODUCTION === '1'
      ? /^(https?|tauri):\/\//.test(target.url) && !target.url.includes(':1420/') && !target.url.includes('?')
      : target.url.includes(':1420/') && !target.url.includes('?'));
    connections.push(mainPage);
    assert.equal(processHandle.exitCode, null, 'Isolated process exited; refusing to operate another instance');
    await waitFor(() => fs.existsSync(path.join(runDirectory, 'qtools.db')), 'Isolated database was not created');
    await waitFor(() => mainPage.evaluate('!!document.querySelector(".search-input")'), 'Launcher did not mount');
    const bootstrap = await mainPage.invoke('bootstrap');
    await mainPage.invoke('save_preferences', { preferences: { ...bootstrap.preferences, hideOnBlur: false,
      ...(process.env.QTOOLS_TEST_INTERACTIONS_ONLY === '1' ? { theme: 'light' } : {}) } });
    if (process.env.QTOOLS_TEST_INTERACTIONS_ONLY === '1') {
      await require('./verify-launcher-layout.cjs').verifyLauncherLayout(mainPage, {
        databasePath: path.join(runDirectory, 'qtools.db'),
      });
      await verifySettingsUi(mainPage, connections);
    }
    assert.equal((await mainPage.invoke('list_plugins')).length, 0, 'Test database must start without plugins');
    const packageBase64 = fs.readFileSync(path.join(workspace, 'plugins/base64/base64.qplugin')).toString('base64');
    const inspected = await mainPage.invoke('inspect_plugin', { packageBase64 });
    await mainPage.invoke('install_plugin', { packageBase64, expectedHash: inspected.packageHash, grantedPermissions: ['context.text'] });
    assert.equal((await mainPage.invoke('list_plugins')).length, 1);

    if (process.env.QTOOLS_TEST_ICONS_ONLY === '1') {
      const iconChecks = await verifyPluginIcons(mainPage, connections);
      saveResult(processHandle.pid, { iconChecks });
      console.log('Native plugin icon verification passed. Artifacts: ' + artifacts);
      return;
    }

    let frame = await openBase64(mainPage);
    const escapedSessionId = frame.sessionId;
    await type(mainPage, '#input', 'Esc 焦点回归验证 🙂', frame);
    assert.equal(await frame.evaluate('document.activeElement?.id'), 'input', 'Escape regression must start with focus inside the plugin frame');
    await pressEscape(mainPage);
    await waitFor(() => mainPage.evaluate('!document.querySelector(".plugin-view") && !!document.querySelector(".search-input") && document.activeElement===document.querySelector(".search-input")'), 'Physical Escape inside the plugin did not return focus to launcher search');
    await waitFor(() => mainPage.evaluate(`window.__TAURI_INTERNALS__.invoke("get_plugin_session_launch",{sessionId:${quote(escapedSessionId)}}).then(()=>false,error=>String(error)==="插件会话已结束。")`), 'Escape returned to search without ending the embedded plugin session');
    assert.equal(await mainPage.invoke('plugin:window|is_visible', { label: 'main' }), true, 'Escape from a plugin must keep launcher search visible');
    await mainPage.screenshot('embedded-escape-search');
    console.log('PASS: physical Escape from a focused plugin input ends its session and returns focus to visible launcher search.');
    frame = await openBase64(mainPage);
    const v1Capabilities = await mainPage.invoke('plugin_request', { sessionId: frame.sessionId, requestId: '1', method: 'plugin.capabilities', params: {} });
    assert.equal(v1Capabilities.protocol, 'qtools.plugin/1');
    assert.equal(v1Capabilities.limits.requestsPerMinute, 60);
    assert.ok(v1Capabilities.methods.includes('clipboard.readText'));
    assert.ok(!v1Capabilities.methods.includes('network.request'));
    console.log('PASS: installed manifest v1 retains protocol qtools.plugin/1 and reports only v1 capabilities.');
    const injected = await frame.evaluate('[...document.scripts].some(script=>script.src.endsWith("/__qtools_state_bridge__.js"))');
    assert.equal(injected, true, 'Already installed plugin must receive the host state bridge');
    const points = [[0.5, 0.5], [0.25, 0.25], [0.75, 0.75], [0.25, 0.75], [0.75, 0.25]];
    for (const [x, y] of points) {
      const sample = `坐标点击 ${x},${y} Qtools`;
      const encoded = Buffer.from(sample).toString('base64');
      await type(mainPage, '#input', sample, frame);
      await click(mainPage, '#encode', frame, x, y);
      await waitFor(async () => await frame.evaluate('document.querySelector("#output").value') === encoded, `Encode missed at ${x},${y}`);
      await type(mainPage, '#input', encoded, frame);
      await click(mainPage, '#decode', frame, x, y);
      await waitFor(async () => await frame.evaluate('document.querySelector("#output").value') === sample, `Decode missed at ${x},${y}`);
      await click(mainPage, '#clear', frame, x, y);
      assert.deepEqual(await frame.evaluate('[document.querySelector("#input").value, document.querySelector("#output").value]'), ['', ''], `Clear missed at ${x},${y}`);
    }
    console.log('PASS: embedded by default; physical encode/decode/clear clicks at center and all four quadrants.');
    await mainPage.screenshot('embedded-buttons');

    const draft = '原生窗口迁移时保留的输入🙂';
    await type(mainPage, '#input', draft, frame);
    await click(mainPage, '#encode', frame);
    const output = Buffer.from(draft).toString('base64');
    assert.equal(await frame.evaluate('document.querySelector("#output").value'), output);
    const sessionId = frame.sessionId;
    await click(mainPage, '.plugin-header .detach-button svg');
    let detached = await pageMatching(target => target.url.includes('pluginSession=' + sessionId)); connections.push(detached);
    let detachedFrame = await readyPlugin(detached);
    assert.deepEqual(await detachedFrame.evaluate('[document.querySelector("#input").value, document.querySelector("#output").value]'), [draft, output]);
    await waitFor(() => mainPage.evaluate('!!document.querySelector(".search-input")'), 'Source did not return to search after detach');
    assert.equal(await detached.evaluate('document.querySelectorAll(".window-controls button").length'), 3);
    await detached.screenshot('detached-preserved');

    await click(detached, '#input', detachedFrame);
    assert.equal(await detachedFrame.evaluate('document.activeElement?.id'), 'input', 'Detached Escape regression must start with focus inside the plugin');
    await pressEscape(detached);
    await delay(150);
    assert.ok((await targets()).some(target => target.url.includes('pluginSession=' + sessionId)), 'Escape closed the independent plugin window');
    assert.equal((await detached.invoke('get_plugin_session_launch', { sessionId })).activation.sessionId, sessionId, 'Escape ended the independent plugin session');
    assert.deepEqual(await detachedFrame.evaluate('[document.querySelector("#input").value, document.querySelector("#output").value]'), [draft, output], 'Escape changed independent plugin contents');
    console.log('PASS: physical Escape from a focused independent plugin input preserves its window, session and contents.');

    const label = 'plugin-' + sessionId;
    await click(detached, '[aria-label="最大化"] svg');
    await waitFor(() => detached.invoke('plugin:window|is_maximized', { label }), 'Clicking maximize SVG did not maximize');
    await waitFor(() => detached.evaluate('!!document.querySelector("[aria-label=还原]")'), 'Restore icon did not update');
    await click(detached, '[aria-label="还原"] svg');
    await waitFor(async () => !await detached.invoke('plugin:window|is_maximized', { label }), 'Clicking restore SVG did not restore');
    await click(detached, '[aria-label="最小化"] svg');
    await waitFor(() => detached.invoke('plugin:window|is_minimized', { label }), 'Clicking minimize SVG did not minimize');
    restoreTestWindow(processHandle.pid, await detached.evaluate('document.querySelector(".plugin-header strong").textContent'));
    await waitFor(async () => !await detached.invoke('plugin:window|is_minimized', { label }), 'Could not restore only the test window');
    console.log('PASS: SVG centers for independent-window maximize, restore and minimize.');

    // The interaction checks also run against builds whose independent windows
    // have no attach action. Leave the legacy attach/icon coverage below intact.
    if (process.env.QTOOLS_TEST_INTERACTIONS_ONLY === '1') {
      await click(detached, '[aria-label="关闭"] svg');
      await waitFor(async () => !(await targets()).some(target => target.url.includes('pluginSession=' + sessionId)), 'Clicking close SVG did not close the independent window');
      await mainPage.invoke('show_main');
      await waitFor(() => mainPage.evaluate('!!document.querySelector(".search-input")'), 'Launcher missing after independent close');
      await waitFor(() => mainPage.evaluate(`window.__TAURI_INTERNALS__.invoke("get_plugin_session_launch",{sessionId:${quote(sessionId)}}).then(()=>false,error=>String(error)==="插件会话已结束。")`), 'Independent Close left its plugin session active');
      console.log('PASS: independent Close SVG closes its window and ends the session; launcher opens again.');
      saveResult(processHandle.pid, { points, escapedSessionId, detachedSessionId: sessionId, interactionsOnly: true, embeddedEscape: true, detachedEscape: true });
      console.log('Native plugin interaction verification passed. Artifacts: ' + artifacts);
      return;
    }

    await click(detached, '.plugin-header .detach-button svg');
    frame = await readyPlugin(mainPage);
    assert.equal(frame.sessionId, sessionId, 'Attach must preserve the session identity');
    assert.deepEqual(await frame.evaluate('[document.querySelector("#input").value, document.querySelector("#output").value]'), [draft, output]);
    await waitFor(async () => !(await targets()).some(target => target.url.includes('pluginSession=' + sessionId)), 'Independent window survived attach');
    await mainPage.screenshot('reattached-preserved');
    await click(mainPage, '.plugin-header [aria-label="返回搜索"] svg');
    await waitFor(() => mainPage.evaluate('!!document.querySelector(".search-input")'), 'Back SVG click was intercepted');
    console.log('PASS: physical detach/attach SVG clicks preserve input and output; embedded Back SVG works.');

    frame = await openBase64(mainPage);
    const closeSession = frame.sessionId;
    await click(mainPage, '.plugin-header .detach-button svg');
    detached = await pageMatching(target => target.url.includes('pluginSession=' + closeSession)); connections.push(detached);
    detachedFrame = await readyPlugin(detached);
    assert.ok(detachedFrame);
    await click(detached, '[aria-label="关闭"] svg');
    await waitFor(async () => !(await targets()).some(target => target.url.includes('pluginSession=' + closeSession)), 'Clicking close SVG did not close the window');
    await waitFor(() => mainPage.evaluate('!!document.querySelector(".search-input")'), 'Launcher missing after independent close');
    console.log('PASS: independent Close SVG center closes the plugin and returns to launcher.');
    const iconChecks = await verifyPluginIcons(mainPage, connections);
    saveResult(processHandle.pid, { points, iconChecks });
    console.log('Native plugin verification passed. Artifacts: ' + artifacts);
  } catch (error) {
    for (let index = 0; index < connections.length; index++) await connections[index].screenshot('failure-' + index).catch(() => {});
    fs.writeFileSync(path.join(artifacts, 'failure.txt'), error.stack);
    throw error;
  } finally {
    if (mainPage && processHandle.exitCode === null) await mainPage.invoke('quit').catch(() => {});
    await delay(300);
    connections.forEach(page => page.close());
    if (processHandle.exitCode === null) processHandle.kill();
    log.end();
  }
}

main().catch(error => { console.error(error.stack); process.exitCode = 1; });
