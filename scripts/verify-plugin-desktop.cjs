// Exercises the shipped renderer in a real, isolated debug WebView. Coordinates
// go through CDP Input, rather than HTMLElement.click(), so hit-area regressions
// in sandboxed iframes and SVG title-bar icons remain observable.
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');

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

async function readyPlugin(page) {
  await waitFor(() => page.evaluate('!!document.querySelector(".plugin-view iframe") && !document.querySelector(".plugin-loading")'), 'Plugin did not become ready');
  return pluginFrame(page);
}

async function openBase64(page) {
  await waitFor(() => page.evaluate('!!document.querySelector(".search-input")'), 'Launcher search missing');
  await type(page, '.search-input', 'base64');
  await waitFor(() => page.evaluate('!![...document.querySelectorAll(".app-card")].find(button=>button.querySelector(".app-name")?.textContent==="Base64 编码")'), 'Installed Base64 command missing from search');
  const selector = await page.evaluate('(()=>{const buttons=[...document.querySelectorAll(".app-card")];const index=buttons.findIndex(button=>button.querySelector(".app-name")?.textContent==="Base64 编码");return ".app-grid > li:nth-child("+(index+1)+") .app-card";})()');
  await click(page, selector);
  const frame = await readyPlugin(page);
  assert.equal(await page.evaluate('document.querySelectorAll(".plugin-view.is-embedded .window-controls").length'), 0, 'Embedded plugin must not show independent-window controls');
  assert.equal(await page.evaluate('document.querySelector(".plugin-header .detach-button").textContent'), '独立窗口');
  return frame;
}

function restoreTestWindow(pid) {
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
[QtoolsSmokeWindows]::EnumWindows({ param($handle, $data)
  [uint32]$owner = 0
  [void][QtoolsSmokeWindows]::GetWindowThreadProcessId($handle, [ref]$owner)
  if ($owner -eq ${pid}) {
    $title = [System.Text.StringBuilder]::new(256)
    [void][QtoolsSmokeWindows]::GetWindowText($handle, $title, 256)
    if ($title.ToString() -eq 'Qtools 插件') { [void][QtoolsSmokeWindows]::ShowWindowAsync($handle, 9) }
  }
  return $true
}, [IntPtr]::Zero) | Out-Null`;
  execFileSync('powershell.exe', ['-NoProfile', '-EncodedCommand', Buffer.from(source, 'utf16le').toString('base64')], { windowsHide: true, stdio: 'pipe' });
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
    await mainPage.invoke('save_preferences', { preferences: { ...bootstrap.preferences, hideOnBlur: false } });
    assert.equal((await mainPage.invoke('list_plugins')).length, 0, 'Test database must start without plugins');
    const packageBase64 = fs.readFileSync(path.join(workspace, 'plugins/base64/base64.qplugin')).toString('base64');
    const inspected = await mainPage.invoke('inspect_plugin', { packageBase64 });
    await mainPage.invoke('install_plugin', { packageBase64, expectedHash: inspected.packageHash, grantedPermissions: ['context.text'] });
    assert.equal((await mainPage.invoke('list_plugins')).length, 1);

    let frame = await openBase64(mainPage);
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

    const label = 'plugin-' + sessionId;
    await click(detached, '[aria-label="最大化"] svg');
    await waitFor(() => detached.invoke('plugin:window|is_maximized', { label }), 'Clicking maximize SVG did not maximize');
    await waitFor(() => detached.evaluate('!!document.querySelector("[aria-label=还原]")'), 'Restore icon did not update');
    await click(detached, '[aria-label="还原"] svg');
    await waitFor(async () => !await detached.invoke('plugin:window|is_maximized', { label }), 'Clicking restore SVG did not restore');
    await click(detached, '[aria-label="最小化"] svg');
    await waitFor(() => detached.invoke('plugin:window|is_minimized', { label }), 'Clicking minimize SVG did not minimize');
    restoreTestWindow(processHandle.pid);
    await waitFor(async () => !await detached.invoke('plugin:window|is_minimized', { label }), 'Could not restore only the test window');
    console.log('PASS: SVG centers for independent-window maximize, restore and minimize.');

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
    fs.writeFileSync(path.join(artifacts, 'result.json'), JSON.stringify({ executable, executableSha256: crypto.createHash('sha256').update(fs.readFileSync(executable)).digest('hex'), runDirectory, testedAt: new Date().toISOString(), pid: processHandle.pid, points, passed: true }, null, 2));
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
