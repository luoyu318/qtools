// Focused installation-preview UI regression in an isolated native WebView.
// Local packages use a real file input, inspection and installation. Repository
// discovery/inspection use deterministic IPC-fetch responses; repository install
// is never requested. This script does not exercise a public repository/network.
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const workspace = path.resolve(__dirname, '..');
const executable = process.env.QTOOLS_TEST_EXE || path.join(workspace, 'src-tauri/target/debug/qtools.exe');
const stamp = Date.now();
const runDirectory = path.join(workspace, '.test-data', 'plugin-install-preview-' + stamp);
const artifacts = path.join(workspace, 'test-artifacts', 'plugin-install-preview-' + stamp);
const port = Number(process.env.QTOOLS_DEBUG_PORT || 9369);
const quote = JSON.stringify;
const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
const dialog = '.plugin-install-dialog[role="dialog"][aria-modal="true"]';
const body = dialog + ' .plugin-install-dialog-body';
const footer = dialog + ' .plugin-review-actions';
const checks = [];
const measurements = [];
const pass = name => { checks.push(name); console.log('PASS: ' + name); };

async function waitFor(check, message, timeout = 20000) {
  const start = Date.now(); let last;
  while (Date.now() - start < timeout) {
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
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.addEventListener('open', resolve, { once: true }); socket.addEventListener('error', reject, { once: true }); });
  let sequence = 0; const pending = new Map();
  const page = { target, fileChooser: null, close: () => socket.close() };
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(String(data));
    if (message.method === 'Page.fileChooserOpened') page.fileChooser = message.params;
    if (!message.id || !pending.has(message.id)) return;
    const item = pending.get(message.id); pending.delete(message.id); clearTimeout(item.timer);
    if (message.error) item.reject(new Error(message.error.message)); else item.resolve(message.result);
  });
  page.call = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('CDP timeout: ' + method)); }, 12000);
    pending.set(id, { resolve, reject, timer }); socket.send(JSON.stringify({ id, method, params }));
  });
  page.evaluate = async expression => {
    const result = await page.call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
    if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
    return result.result.value;
  };
  page.invoke = (command, args = {}) => page.evaluate(`window.__TAURI_INTERNALS__.invoke(${quote(command)},${quote(args)})`);
  page.screenshot = async name => {
    const result = await page.call('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(artifacts, name + '.png'), Buffer.from(result.data, 'base64'));
  };
  await page.call('Page.enable'); await page.call('Runtime.enable');
  return page;
}

async function pageMatching(predicate) {
  const target = await waitFor(async () => (await targets()).find(item => item.type === 'page' && predicate(item)), 'Isolated native WebView missing');
  return connect(target);
}

async function click(page, selector) {
  const area = await page.evaluate(`(()=>{const e=document.querySelector(${quote(selector)});if(!e)throw new Error('Missing element '+${quote(selector)});const r=e.getBoundingClientRect();return{x:r.x,y:r.y,width:r.width,height:r.height};})()`);
  assert.ok(area.width > 0 && area.height > 0, 'Element has no hit area: ' + selector);
  const point = { x: area.x + area.width / 2, y: area.y + area.height / 2 };
  assert.equal(await page.evaluate(`(()=>{const e=document.querySelector(${quote(selector)});const hit=document.elementFromPoint(${point.x},${point.y});return !!hit&&(hit===e||e.contains(hit));})()`), true, 'Element is clipped or covered: ' + selector);
  for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
    await page.call('Input.dispatchMouseEvent', { type, ...point, ...(type === 'mouseMoved' ? {} : { button: 'left', clickCount: 1 }) });
  }
  await delay(60);
}

async function clickText(page, text) {
  const selector = await page.evaluate(`(()=>{document.querySelectorAll('[data-install-test-button]').forEach(e=>delete e.dataset.installTestButton);const e=[...document.querySelectorAll('button')].find(item=>item.textContent.trim()===${quote(text)});if(!e)throw new Error('Missing button '+${quote(text)});e.dataset.installTestButton='target';return '[data-install-test-button="target"]';})()`);
  await click(page, selector);
}
async function pressEscape(page) {
  for (const type of ['keyDown', 'keyUp']) await page.call('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
}

async function choosePackage(page, packagePath) {
  // Intercept Chromium's chooser after clicking the real label. Supplying the
  // selected path triggers File/input/change without automating an OS dialog.
  page.fileChooser = null;
  await page.call('Page.setInterceptFileChooserDialog', { enabled: true });
  try {
    await click(page, '.plugin-install-button');
    const chooser = await waitFor(() => page.fileChooser, 'Clicking local install did not open the file chooser');
    assert.ok(chooser.backendNodeId, 'File chooser did not identify its input');
    await page.call('DOM.setFileInputFiles', { files: [packagePath], backendNodeId: chooser.backendNodeId });
  } finally { await page.call('Page.setInterceptFileChooserDialog', { enabled: false }); }
  await waitFor(() => page.evaluate(`!!document.querySelector(${quote(dialog)})`), 'Selecting a local package did not open its modal preview');
}

function resizeTestWindow(pid, title, width, height, dpr) {
  assert.ok(Number.isSafeInteger(pid) && pid > 0 && Number.isFinite(dpr) && dpr > 0);
  const encodedTitle = Buffer.from(title, 'utf8').toString('base64');
  const source = `Add-Type @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public class QtoolsInstallPreviewWindow {
  public delegate bool EnumProc(IntPtr hwnd, IntPtr data);
  [StructLayout(LayoutKind.Sequential)] public struct Rect { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc callback, IntPtr data);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int length);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hwnd, out Rect rect);
  [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr hwnd, out Rect rect);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int width, int height, uint flags);
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr context);
}
'@
[void][QtoolsInstallPreviewWindow]::SetProcessDpiAwarenessContext([IntPtr]::new(-4))
$expectedTitle = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encodedTitle}'))
$script:previewWindow = [IntPtr]::Zero
[void][QtoolsInstallPreviewWindow]::EnumWindows({ param($handle, $data)
  [uint32]$owner = 0
  [void][QtoolsInstallPreviewWindow]::GetWindowThreadProcessId($handle, [ref]$owner)
  if ($owner -eq ${pid}) {
    $windowTitle = [Text.StringBuilder]::new(256)
    [void][QtoolsInstallPreviewWindow]::GetWindowText($handle, $windowTitle, 256)
    if ($windowTitle.ToString() -ceq $expectedTitle) { $script:previewWindow = $handle }
  }
  return $true
}, [IntPtr]::Zero)
if ($script:previewWindow -eq [IntPtr]::Zero) { throw 'The isolated settings window was not found.' }
$outer = New-Object QtoolsInstallPreviewWindow+Rect
$client = New-Object QtoolsInstallPreviewWindow+Rect
[void][QtoolsInstallPreviewWindow]::GetWindowRect($script:previewWindow, [ref]$outer)
[void][QtoolsInstallPreviewWindow]::GetClientRect($script:previewWindow, [ref]$client)
$targetWidth = ${Math.round(width * dpr)} + ($outer.Right - $outer.Left) - ($client.Right - $client.Left)
$targetHeight = ${Math.round(height * dpr)} + ($outer.Bottom - $outer.Top) - ($client.Bottom - $client.Top)
if (![QtoolsInstallPreviewWindow]::SetWindowPos($script:previewWindow, [IntPtr]::Zero, 0, 0, $targetWidth, $targetHeight, 22)) { throw 'Could not resize the isolated settings window.' }`;
  execFileSync('powershell.exe', ['-NoProfile', '-EncodedCommand', Buffer.from(source, 'utf16le').toString('base64')], { windowsHide: true, stdio: 'pipe', timeout: 15000 });
}

async function assertModalLayout(page, name) {
  const layout = await page.evaluate(`(()=>{
    const d=document.querySelector(${quote(dialog)}), b=document.querySelector(${quote(body)}), f=document.querySelector(${quote(footer)}), p=f?.querySelector('.primary');
    if(!d||!b||!f||!p)throw new Error('Install dialog structure missing');
    const rect=e=>{const r=e.getBoundingClientRect();return{x:r.x,y:r.y,width:r.width,height:r.height,bottom:r.bottom,right:r.right};};
    const r=p.getBoundingClientRect(), hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);
    return{viewport:{width:innerWidth,height:innerHeight},dialog:rect(d),body:{...rect(b),clientHeight:b.clientHeight,scrollHeight:b.scrollHeight,scrollTop:b.scrollTop,overflowY:getComputedStyle(b).overflowY},footer:rect(f),primary:rect(p),primaryVisible:!!hit&&(hit===p||p.contains(hit)),focusInside:d.contains(document.activeElement),backgroundScroll:document.querySelector('.plugin-manager-workspace').scrollTop};
  })()`);
  assert.ok(layout.dialog.y >= -1 && layout.dialog.bottom <= layout.viewport.height + 1, name + ': dialog must fit the viewport');
  assert.ok(layout.dialog.x >= -1 && layout.dialog.right <= layout.viewport.width + 1, name + ': dialog must fit the viewport width');
  assert.ok(layout.body.clientHeight > 0 && layout.body.scrollHeight > layout.body.clientHeight, name + ': long preview must have a scrollable body');
  assert.ok(['auto', 'scroll'].includes(layout.body.overflowY), name + ': body needs its own scrolling');
  assert.ok(layout.footer.bottom <= layout.dialog.bottom + 1 && layout.footer.y >= layout.body.bottom - 2, name + ': footer must stay outside scrolling content');
  assert.equal(layout.primaryVisible, true, name + ': install action must stay reachable');
  assert.equal(layout.focusInside, true, name + ': focus must stay inside the modal');
  measurements.push({ name, ...layout });
  return layout;
}

async function scrollPreview(page, name) {
  const before = await assertModalLayout(page, name + '-before-scroll');
  await page.call('Input.dispatchMouseEvent', { type: 'mouseWheel', x: before.body.x + before.body.width / 2, y: before.body.y + before.body.height / 2, deltaX: 0, deltaY: 1600 });
  await waitFor(() => page.evaluate(`document.querySelector(${quote(body)}).scrollTop>0`), name + ': wheel did not scroll preview content');
  const after = await assertModalLayout(page, name + '-after-scroll');
  assert.ok(Math.abs(before.footer.y - after.footer.y) < 1, name + ': footer moved with body scroll');
  assert.equal(after.backgroundScroll, before.backgroundScroll, name + ': scrolling preview moved the background page');
}

async function assertClosed(page, focusSelector) {
  await waitFor(() => page.evaluate(`!document.querySelector(${quote(dialog)})`), 'Installation preview did not close');
  await waitFor(() => page.evaluate(`(()=>{const e=document.querySelector(${quote(focusSelector)});return !!e&&(document.activeElement===e||e.contains(document.activeElement));})()`), 'Closing preview did not restore focus to its trigger');
  assert.equal(await page.invoke('plugin:window|is_visible', { label: 'settings' }), true, 'Closing a preview must keep Settings open');
}

async function makeFixture() {
  const { createZip } = await import(pathToFileURL(path.join(workspace, 'tools/qtools-plugin/lib.mjs')).href);
  const permissions = ['storage', 'context.text', 'context.image', 'context.files.selected', 'clipboard.readText', 'clipboard.writeText', 'clipboard.readImage', 'clipboard.writeImage', 'ui.notify', 'ui.resize', 'shell.openUrl', 'network.request', 'fs.read', 'fs.write'];
  const manifest = {
    manifestVersion: 2, id: 'dev.qtools.install-preview-native', version: '1.0.0', name: '安装弹窗原生验收',
    description: '用于真实文件选择、检查、权限勾选和安装的隔离验收插件。', publisher: 'Qtools local verification fixture',
    engines: { qtools: '>=0.3.0, <1.0.0' }, entry: 'index.html',
    contributes: { commands: Array.from({ length: 12 }, (_, index) => ({ id: 'command-' + index, title: '弹窗验收命令 ' + (index + 1), keywords: ['preview-' + index] })) },
    permissions: permissions.map(id => ({ id, reason: '仅供安装前检查布局验收，逐项确认此能力的用途和授权选择。' })),
  };
  const archive = createZip([
    { path: 'manifest.json', data: Buffer.from(JSON.stringify(manifest)) },
    { path: 'index.html', data: Buffer.from('<!doctype html><html><head><meta charset="utf-8"><title>Preview verification</title></head><body>This fixture is installed but never launched.</body></html>') },
  ]);
  const packagePath = path.join(runDirectory, '安装预览 验收.qplugin');
  fs.writeFileSync(packagePath, archive);
  return { packagePath, manifest };
}

async function repositoryFixture(page, manifest) {
  const repositoryUrl = 'https://github.com/qtools-verification/install-preview-fixture';
  const candidates = Array.from({ length: 7 }, (_, index) => ({
    manifest: { ...manifest, id: 'dev.qtools.install-preview-repository-' + index, name: '仓库弹窗验收 ' + (index + 1) },
    packageHash: crypto.createHash('sha256').update('repository-preview-' + index).digest('hex'),
    compatible: true, compressedBytes: 2048, unpackedBytes: 8192, checksumVerified: true,
    releaseUrl: repositoryUrl + '/releases/tag/v1.0.0',
    releaseNotes: Array.from({ length: 25 }, (_, line) => '发行说明第 ' + (line + 1) + ' 行：用于确认长内容只在预览弹窗内部滚动。').join('\n'),
  }));
  const snapshot = { repository: { url: repositoryUrl, platform: 'github', owner: 'qtools-verification', name: 'install-preview-fixture' }, plugins: candidates, checkedAt: Date.now(), warnings: [], lastError: null };
  const transport = await page.evaluate(`(()=>{
    const snapshot=${quote(snapshot)};
    // Tauri defines both __TAURI_INTERNALS__ and its invoke/ipc/postMessage
    // properties as non-writable and non-configurable. Intercept only these
    // native IPC fetch URLs, preserving invoke/callback handling and all other
    // native requests. This is a renderer fixture, not a backend/network test.
    const native=window.__TAURI_INTERNALS__;
    if(!native||typeof native.invoke!=='function'||typeof native.convertFileSrc!=='function')throw new Error('Native Tauri IPC is unavailable');
    const original=window.fetch;
    const commands=['list_plugin_repositories','refresh_plugin_repository','inspect_repository_plugin','install_repository_plugin'];
    const urls=new Map(commands.map(command=>[native.convertFileSrc(command,'ipc'),command]));
    const state={calls:[],errors:[],restore:()=>{
      if(!Reflect.set(window,'fetch',original)||window.fetch!==original)throw new Error('Could not restore native IPC fetch');
    }};
    const fixtureFetch=async function(input,options){
      const url=typeof input==='string'?input:input instanceof URL?input.href:input?.url;
      const command=urls.get(url);
      if(!command)return original.apply(this,arguments);
      state.calls.push(command);
      const reply=(value,ok=true)=>new Response(JSON.stringify(value),{status:200,headers:{'Content-Type':'application/json','Tauri-Response':ok?'ok':'error'}});
      try{
        const headers=new Headers(options?.headers);
        if(options?.method!=='POST'||!headers.has('Tauri-Callback')||!headers.has('Tauri-Error'))throw new Error('Unsupported native IPC fetch shape for '+command);
        const args=JSON.parse(options.body);
        if(command==='list_plugin_repositories')return reply([snapshot]);
        if(args.repositoryUrl!==snapshot.repository.url)throw new Error('Unexpected repository fixture source for '+command);
        if(command==='refresh_plugin_repository')return reply(snapshot);
        if(command==='install_repository_plugin')throw new Error('Repository UI fixture must never install a package');
        const candidate=snapshot.plugins.find(item=>item.manifest.id===args.pluginId&&item.packageHash===args.expectedHash);
        if(!candidate)throw new Error('Unknown repository UI fixture candidate');
        return reply({inspected:{manifest:candidate.manifest,packageHash:candidate.packageHash,compressedBytes:candidate.compressedBytes,unpackedBytes:candidate.unpackedBytes},repositoryUrl:snapshot.repository.url,previousSource:null,requiresSourceConfirmation:true,checksumVerified:true,releaseUrl:candidate.releaseUrl,releaseNotes:candidate.releaseNotes});
      }catch(error){
        state.errors.push(error.message);
        return reply(error.message,false);
      }
    };
    if(!Reflect.set(window,'fetch',fixtureFetch)||window.fetch!==fixtureFetch)throw new Error('Could not install deterministic repository IPC fetch fixture');
    window.__qtoolsInstallPreviewFixture=state;
    const descriptor=(object,key)=>{const d=Object.getOwnPropertyDescriptor(object,key);return d?{writable:d.writable??null,configurable:d.configurable,accessor:!!(d.get||d.set)}:null;};
    return {method:'native Tauri IPC fetch responses',global:descriptor(window,'__TAURI_INTERNALS__'),invoke:descriptor(native,'invoke'),fetch:descriptor(window,'fetch')};
  })()`);
  // Fail at fixture setup rather than silently allowing native discovery to
  // reach a public server. Reset this probe so later calls prove UI coverage.
  const probe = await page.invoke('list_plugin_repositories');
  assert.equal(probe?.[0]?.repository?.url, repositoryUrl, 'Repository IPC fetch fixture was not reached by native invoke');
  assert.equal(probe[0].plugins.length, candidates.length, 'Repository IPC fetch fixture returned the wrong candidates');
  assert.deepEqual(await page.evaluate('window.__qtoolsInstallPreviewFixture.calls'), ['list_plugin_repositories'], 'Repository fixture probe did not use the expected IPC transport');
  assert.deepEqual(await page.evaluate('window.__qtoolsInstallPreviewFixture.errors'), [], 'Repository fixture probe failed');
  await page.evaluate('window.__qtoolsInstallPreviewFixture.calls.length=0');
  return { repositoryUrl, candidate: candidates.at(-1), transport };
}

async function main() {
  assert.ok(fs.existsSync(executable), 'Build the current desktop executable first: ' + executable);
  await freePort();
  fs.mkdirSync(runDirectory, { recursive: true }); fs.mkdirSync(artifacts, { recursive: true });
  const fixture = await makeFixture();
  const processHandle = spawn(executable, [], { cwd: workspace, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: {
    ...process.env, QTOOLS_DATA_DIR: runDirectory, QTOOLS_CACHE_DIR: path.join(runDirectory, 'cache'),
    WEBVIEW2_USER_DATA_FOLDER: path.join(runDirectory, 'webview-profile'),
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port} --remote-debugging-address=127.0.0.1`,
  } });
  const log = fs.createWriteStream(path.join(artifacts, 'native.log'));
  processHandle.stdout.pipe(log, { end: false }); processHandle.stderr.pipe(log, { end: false });
  const pages = []; let mainPage; let settings;
  try {
    mainPage = await pageMatching(target => !target.url.includes('?') && (process.env.QTOOLS_TEST_PRODUCTION === '1' ? /^(https?|tauri):\/\//.test(target.url) && !target.url.includes(':1420/') : target.url.includes(':1420/'))); pages.push(mainPage);
    assert.equal(processHandle.exitCode, null, 'The isolated application exited; refusing to operate another process');
    await waitFor(() => fs.existsSync(path.join(runDirectory, 'qtools.db')), 'Isolated database missing');
    await waitFor(() => mainPage.evaluate('!!document.querySelector(".search-input")'), 'Launcher did not mount');
    const bootstrap = await mainPage.invoke('bootstrap');
    await mainPage.invoke('save_preferences', { preferences: { ...bootstrap.preferences, hideOnBlur: false } });
    await mainPage.invoke('open_settings');
    settings = await pageMatching(target => target.url.includes('?settings')); pages.push(settings);
    await waitFor(() => settings.evaluate('!!document.querySelector(".settings-sidebar")'), 'Settings did not mount');
    await clickText(settings, '插件管理');
    await waitFor(() => settings.evaluate('!!document.querySelector(".plugin-install-button")'), 'Plugin manager did not mount');
    assert.deepEqual(await settings.invoke('list_plugins'), [], 'Isolation requires no existing plugins');

    await choosePackage(settings, fixture.packagePath);
    assert.equal(await settings.evaluate('document.querySelector("#plugin-review-title").textContent'), fixture.manifest.name);
    assert.equal(await settings.evaluate('[...document.querySelectorAll(".plugin-permissions input")].every(input=>!input.checked)'), true, 'First installation must start without grants');
    await assertModalLayout(settings, 'local-default');
    await settings.screenshot('local-preview-default');
    resizeTestWindow(processHandle.pid, 'Qtools 设置', 760, 500, await settings.evaluate('devicePixelRatio'));
    await waitFor(() => settings.evaluate('Math.abs(innerHeight-500)<=3 && Math.abs(innerWidth-760)<=3'), 'Settings did not reach the short native viewport');
    await scrollPreview(settings, 'local-short-window');
    await settings.screenshot('local-preview-short-scrolled');
    await click(settings, footer + ' button:not(.primary)');
    await assertClosed(settings, '.plugin-install-button');
    assert.deepEqual(await settings.invoke('list_plugins'), [], 'Cancelling preview must not install the package');
    pass('A real selected local file opens a focused modal; its short-window body scrolls while the action footer stays reachable; Cancel restores its trigger without installing.');

    await choosePackage(settings, fixture.packagePath);
    await pressEscape(settings);
    await assertClosed(settings, '.plugin-install-button');
    pass('Escape closes only the installation preview, keeps Settings visible and restores local-install focus.');

    await choosePackage(settings, fixture.packagePath);
    await settings.evaluate('document.querySelector(".plugin-permissions input").scrollIntoView({block:"center"})');
    await click(settings, '.plugin-permissions input');
    await click(settings, footer + ' .primary');
    await waitFor(async () => (await settings.invoke('list_plugins')).some(plugin => plugin.id === fixture.manifest.id), 'Confirming the modal did not install the real local package');
    await waitFor(() => settings.evaluate(`!document.querySelector(${quote(dialog)})`), 'Successful install did not dismiss the preview');
    const installed = (await settings.invoke('list_plugins')).find(plugin => plugin.id === fixture.manifest.id);
    assert.deepEqual(installed.grantedPermissions, ['storage'], 'Real installation did not retain the selected permission');
    await settings.screenshot('local-installed');
    pass('Confirming the same modal installs the real package into the isolated database with exactly the selected permission.');

    const repository = await repositoryFixture(settings, fixture.manifest);
    await clickText(settings, '从仓库安装');
    await waitFor(() => settings.evaluate(`(()=>{
      const rows=document.querySelectorAll('.plugin-repository-candidate'),state=window.__qtoolsInstallPreviewFixture;
      if(rows.length===7&&!rows[0].querySelector('button').disabled)return true;
      throw new Error('rows='+rows.length+'; fixture calls='+JSON.stringify(state.calls)+'; fixture errors='+JSON.stringify(state.errors));
    })()`), 'Deterministic repository UI fixture did not load');
    const candidateSelector = '.plugin-repository-candidate:last-child > button';
    await settings.evaluate(`document.querySelector(${quote(candidateSelector)}).scrollIntoView({block:'center'})`);
    const backgroundScroll = await settings.evaluate('document.querySelector(".plugin-manager-workspace").scrollTop');
    assert.ok(backgroundScroll > 0, 'Repository fixture must scroll the underlying page before opening preview');
    await click(settings, candidateSelector);
    await waitFor(() => settings.evaluate(`!!document.querySelector(${quote(dialog)})`), 'Repository selection did not open its modal');
    assert.equal(await settings.evaluate('document.querySelector(".plugin-library-tabs button[aria-pressed=true]").textContent.trim()'), '仓库订阅', 'Opening repository preview changed the active page');
    assert.equal(await settings.evaluate('document.querySelector(".plugin-repositories").hidden'), false, 'Repository page was replaced by the installed list');
    assert.equal(await settings.evaluate('document.querySelector(".plugin-manager-workspace").scrollTop'), backgroundScroll, 'Opening preview moved the repository page');
    assert.equal(await settings.evaluate(`document.querySelector(${quote(dialog)}).textContent.includes(${quote(repository.repositoryUrl)})`), true, 'Repository preview omitted the chosen source');
    assert.equal(await settings.evaluate('document.querySelector("#plugin-review-title").textContent'), repository.candidate.manifest.name);
    await scrollPreview(settings, 'repository-short-window');
    await settings.screenshot('repository-preview-short-scrolled');
    await click(settings, dialog + ' [aria-label="关闭安装预览"]');
    await assertClosed(settings, candidateSelector);
    assert.equal(await settings.evaluate('document.querySelector(".plugin-manager-workspace").scrollTop'), backgroundScroll, 'Closing preview lost the repository scroll position');
    assert.equal(await settings.evaluate('document.querySelector(".plugin-library-tabs button[aria-pressed=true]").textContent.trim()'), '仓库订阅');
    const repositoryCalls = await settings.evaluate('window.__qtoolsInstallPreviewFixture.calls');
    for (const command of ['list_plugin_repositories', 'refresh_plugin_repository', 'inspect_repository_plugin']) {
      assert.ok(repositoryCalls.includes(command), 'Renderer did not exercise repository fixture command: ' + command);
    }
    assert.deepEqual(await settings.evaluate('window.__qtoolsInstallPreviewFixture.errors'), [], 'Repository IPC fetch fixture reported an error');
    assert.equal(await settings.evaluate('window.__qtoolsInstallPreviewFixture.calls.includes("install_repository_plugin")'), false, 'Repository preview must not request installation');
    assert.equal((await settings.invoke('list_plugins')).length, 1, 'Cancelling repository preview changed installed plugins');
    await settings.screenshot('repository-restored');
    pass('Repository inspection opens on the current repository page; short-window scrolling leaves its footer fixed, and Close restores the clicked candidate and original page scroll without installing.');

    fs.writeFileSync(path.join(artifacts, 'result.json'), JSON.stringify({ passed: true, executable, executableSha256: crypto.createHash('sha256').update(fs.readFileSync(executable)).digest('hex'), pid: processHandle.pid, testedAt: new Date().toISOString(), runDirectory, checks, measurements, repositoryFixture: { transport: repository.transport, calls: repositoryCalls }, coverage: { localFileChooser: 'Chromium chooser interception and DOM.setFileInputFiles; OS dialog chrome is not automated', localInspectionAndInstall: 'real native backend', repository: 'real renderer and native Tauri invoke/callback transport with deterministic IPC-fetch list/refresh/inspect responses; native repository discovery, public network and repository install are not exercised' } }, null, 2));
    console.log('Native installation preview verification passed. Artifacts: ' + artifacts);
  } catch (error) {
    for (let index = 0; index < pages.length; index++) await pages[index].screenshot('failure-' + index).catch(() => {});
    fs.writeFileSync(path.join(artifacts, 'failure.txt'), error.stack); throw error;
  } finally {
    if (settings) await settings.evaluate('window.__qtoolsInstallPreviewFixture?.restore()').catch(() => {});
    if (mainPage && processHandle.exitCode === null) await mainPage.invoke('quit').catch(() => {});
    await delay(300); pages.forEach(page => page.close());
    if (processHandle.exitCode === null) processHandle.kill();
    log.end();
  }
}

main().catch(error => { console.error(error.stack); process.exitCode = 1; });
