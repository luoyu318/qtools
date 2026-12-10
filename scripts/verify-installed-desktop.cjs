// Start an installed release executable in its own WebView2 profile, verify
// the production renderer and Rust bridge, then close only the child we started.
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const executable = path.resolve(process.argv[2] || '');
const evidenceDirectory = path.resolve(process.argv[3] || '');
const expectedVersion = process.env.QTOOLS_TEST_VERSION || JSON.parse(fs.readFileSync(path.join(__dirname, '../package.json'), 'utf8')).version;
const port = Number(process.argv[4] || 9361);
const portableMode = process.argv.includes('--portable');
if (!fs.existsSync(executable)) throw new Error('Installed executable not found: ' + executable);
if (!fs.existsSync(evidenceDirectory)) fs.mkdirSync(evidenceDirectory, { recursive: true });
const profile = path.join(evidenceDirectory, 'webview-profile');
fs.mkdirSync(profile, { recursive: true });
const roamingDirectory = portableMode ? path.join(path.dirname(executable), 'data') : path.join(evidenceDirectory, 'roaming');
const localDirectory = portableMode ? path.join(roamingDirectory, 'cache') : path.join(evidenceDirectory, 'local');
if (portableMode) {
  if (!fs.existsSync(path.join(path.dirname(executable), '.qtools-portable'))) throw new Error('Portable marker missing');
  if (fs.existsSync(roamingDirectory)) throw new Error('Portable verification requires a fresh unpacked directory');
} else {
  fs.mkdirSync(roamingDirectory, { recursive: true });
  fs.mkdirSync(localDirectory, { recursive: true });
}
const quote = JSON.stringify;
const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

async function assertFreePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  await new Promise(resolve => server.close(resolve));
}
async function waitFor(check, description, timeout = 25000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const result = await check().catch(() => null);
    if (result) return result;
    await delay(100);
  }
  throw new Error(description);
}

async function quitAndWait(child, requestQuit, timeout = 15000) {
  if (child.exitCode !== null || child.signalCode !== null) throw new Error('Installed app exited before quit was requested');
  let timer;
  let onExit;
  let onError;
  const exited = new Promise((resolve, reject) => {
    onExit = (code, signal) => {
      if (code === 0 && signal === null) resolve({ exitCode: code, signal });
      else reject(new Error(`Installed app did not exit cleanly after quit (code ${code}, signal ${signal})`));
    };
    onError = reject;
    child.once('exit', onExit);
    child.once('error', onError);
    timer = setTimeout(() => reject(new Error('Installed app did not exit after quit')), timeout);
  });
  try {
    // A successful quit can destroy the WebView before CDP returns its result.
    // Still surface a command failure if it arrives before the child exits.
    return await Promise.race([exited, requestQuit().then(() => exited)]);
  } finally {
    clearTimeout(timer);
    child.removeListener('exit', onExit);
    child.removeListener('error', onError);
  }
}

async function main() {
  await assertFreePort();
  const environment = { ...process.env, WEBVIEW2_USER_DATA_FOLDER: profile,
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port} --remote-debugging-address=127.0.0.1` };
  if (portableMode) {
    delete environment.QTOOLS_DATA_DIR; delete environment.QTOOLS_CACHE_DIR; delete environment.QTOOLS_TEST_DATA_DIR;
  } else {
    environment.QTOOLS_DATA_DIR = roamingDirectory; environment.QTOOLS_CACHE_DIR = localDirectory;
  }
  const child = spawn(executable, [], {
    cwd: path.dirname(executable), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: environment,
  });
  const logPath = path.join(evidenceDirectory, 'installed-app.log');
  const log = fs.createWriteStream(logPath); child.stdout.pipe(log); child.stderr.pipe(log);
  let socket;
  const pending = new Map();
  try {
    const target = await waitFor(async () => {
      if (child.exitCode !== null) throw new Error('Installed app exited with ' + child.exitCode);
      const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      return targets.find(item => item.type === 'page' && /^(https?|tauri):\/\//.test(item.url) && !item.url.includes('?'));
    }, 'Installed production WebView did not start');
    socket = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { socket.addEventListener('open', resolve, { once: true }); socket.addEventListener('error', reject, { once: true }); });
    let sequence = 0;
    socket.addEventListener('message', ({ data }) => {
      const message = JSON.parse(String(data));
      if (!pending.has(message.id)) return;
      const item = pending.get(message.id); pending.delete(message.id); clearTimeout(item.timer);
      if (message.error) item.reject(new Error(message.error.message)); else item.resolve(message.result);
    });
    const call = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++sequence;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('CDP timeout: ' + method)); }, 15000);
      pending.set(id, { resolve, reject, timer }); socket.send(JSON.stringify({ id, method, params }));
    });
    const evaluate = async expression => {
      const result = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
      if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
      return result.result.value;
    };
    const invoke = (command, args = {}) => evaluate(`window.__TAURI_INTERNALS__.invoke(${quote(command)},${quote(args)})`);
    await call('Runtime.enable');
    const title = await evaluate('document.title');
    const searchMounted = await waitFor(() => evaluate('!!document.querySelector(".search-input")'), 'Installed launcher did not mount');
    const bootstrap = await invoke('bootstrap');
    if (!bootstrap || typeof bootstrap.preferences?.theme !== 'string' || !bootstrap.status || bootstrap.version !== expectedVersion) {
      throw new Error('Installed Rust bootstrap response is incomplete');
    }
    const databasePath = path.join(roamingDirectory, 'qtools.db');
    await waitFor(async () => fs.existsSync(databasePath), 'Installed app did not use the isolated roaming profile');
    if (!fs.existsSync(path.join(localDirectory, 'icons'))) throw new Error('Expected isolated cache directory missing');
    const shutdown = await quitAndWait(child, () => invoke('quit'));
    const result = { passed: true, portableMode, version: bootstrap.version, executable, executableSha256: crypto.createHash('sha256').update(fs.readFileSync(executable)).digest('hex'), testedAt: new Date().toISOString(), targetUrl: target.url, title, searchMounted, bootstrapStatus: bootstrap.status, databasePath, cacheDirectory: localDirectory, shutdown };
    fs.writeFileSync(path.join(evidenceDirectory, 'result.json'), JSON.stringify(result, null, 2));
    console.log(JSON.stringify(result, null, 2));
  } finally {
    for (const item of pending.values()) { clearTimeout(item.timer); item.reject(new Error('Verification CDP session closed')); }
    pending.clear();
    if (socket) socket.close();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    log.end();
    await delay(200);
  }
}

main().catch(error => { console.error(error.stack); process.exitCode = 1; });
