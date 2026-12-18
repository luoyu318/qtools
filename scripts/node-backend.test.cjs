// Exercise the real bootstrap in a separate Node process over a local pipe.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const workspace = path.resolve(__dirname, '..');
const bootstrap = path.join(workspace, 'src-tauri/src/node_bootstrap.cjs');
const sdk = path.join(workspace, 'packages/plugin-sdk/node.js');
const cjsSdk = path.join(workspace, 'packages/plugin-sdk/node.cjs');
const esmImport = `import { qtools } from ${JSON.stringify(pathToFileURL(sdk).href)};\n`;
const initial = { sessionId: 'ui-first', commandId: 'first', invocation: 'search', query: 'first', context: null, theme: 'light', accentColor: '#526ee0' };

function deadline(promise, label, milliseconds = 8000) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(label)), milliseconds); })]).finally(() => clearTimeout(timer));
}

async function backend(t, source, { extension = 'mjs', initialize = true, host, runtimeEnv = {} } = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'qtools-node-transport-'));
  const entry = path.join(directory, `index.${extension}`);
  await fs.writeFile(entry, source);
  const token = randomUUID();
  const address = process.platform === 'win32' ? `\\\\.\\pipe\\qtools-test-${randomUUID()}` : path.join(directory, 'host.sock');
  const frames = [], waiters = new Set();
  let socket, buffered = '', stdout = '', stderr = '', child;
  const server = net.createServer();
  t.after(async () => {
    if (child && child.exitCode === null) child.kill();
    socket?.destroy();
    await new Promise(resolve => server.close(resolve));
    if (child) await deadline(new Promise(resolve => child.exitCode !== null || child.signalCode ? resolve() : child.once('exit', resolve)), 'Backend cleanup timed out').catch(() => {});
    for (const waiter of waiters) waiter.reject(new Error('Fixture closed.'));
    const temporaryRoot = path.resolve(os.tmpdir()) + path.sep;
    assert.ok(path.resolve(directory).startsWith(temporaryRoot) && path.basename(directory).startsWith('qtools-node-transport-'));
    await fs.rm(directory, { recursive: true, force: true });
  });
  const send = (message, overrides = {}) => socket.write(JSON.stringify({ ...message, auth: token, ...overrides }) + '\n');
  const connected = new Promise((resolve, reject) => {
    server.once('error', reject);
    server.once('connection', connection => {
      socket = connection;
      socket.on('error', () => {});
      socket.on('data', chunk => {
        buffered += chunk.toString();
        for (let end; (end = buffered.indexOf('\n')) >= 0;) {
          const frame = JSON.parse(buffered.slice(0, end));
          buffered = buffered.slice(end + 1);
          assert.equal(frame.auth, token, 'Every backend response must authenticate.');
          if (frame.kind === 'host' && host) {
            Promise.resolve().then(() => host(frame)).then(result => {
              if (!socket.destroyed) send({ kind: 'result', id: frame.id, ok: true, result });
            }, failure => {
              if (!socket.destroyed) send({ kind: 'result', id: frame.id, ok: false, error: { code: failure.code || 'E_TEST', message: failure.message } });
            });
          }
          const waiter = [...waiters].find(item => item.matches(frame));
          if (waiter) { waiters.delete(waiter); waiter.resolve(frame); }
          else frames.push(frame);
        }
      });
      resolve();
    });
    server.listen(address);
  });
  await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
  const bundled = path.join(workspace, 'src-tauri/vendor/node/node.exe');
  const executable = process.platform === 'win32' ? bundled : process.execPath;
  child = spawn(executable, [bootstrap], {
    cwd: directory, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, QTOOLS_PLUGIN_PIPE: address, QTOOLS_PLUGIN_TOKEN: token,
      QTOOLS_PLUGIN_ID: 'dev.example.transport', QTOOLS_PLUGIN_VERSION: '0.1.0',
      QTOOLS_PLUGIN_SOURCE_ID: '', QTOOLS_PLUGIN_PROJECT_ID: '',
      QTOOLS_PLUGIN_SESSION: 'node-session', QTOOLS_PLUGIN_DATA: directory, QTOOLS_PLUGIN_ENTRY: entry,
      ...runtimeEnv },
  });
  child.stdout.on('data', chunk => { stdout = (stdout + chunk).slice(-1024 * 1024); });
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-1024 * 1024); });
  const exited = new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', (code, signal) => resolve({ code, signal })); });
  await deadline(connected, 'Bootstrap did not connect.');
  const next = matches => {
    const index = frames.findIndex(matches);
    if (index >= 0) return Promise.resolve(frames.splice(index, 1)[0]);
    let waiter;
    return deadline(new Promise((resolve, reject) => { waiter = { matches, resolve, reject }; waiters.add(waiter); }), 'Expected backend frame missing.').finally(() => waiters.delete(waiter));
  };
  if (initialize) send({ kind: 'init', activation: initial });
  return { send, next, exited, directory, frames, socket, get stdout() { return stdout; }, get stderr() { return stderr; },
    ready: () => next(frame => frame.kind === 'ready'),
    invoke: async (method, params = {}, id = randomUUID()) => { send({ kind: 'invoke', method, params, id }); return next(frame => frame.kind === 'result' && frame.id === id); },
  };
}

test('ESM waits for initial activation, supports top-level ready and host RPC before reporting ready', async t => {
  const calls = [];
  const f = await backend(t, esmImport + `
const first = await qtools.ready();
await qtools.storage.set('boot', { commandId: first.commandId });
qtools.backend.handle('activation', () => ({ first, current: qtools.activation, runtime: qtools.runtime }));
`, { host: request => { calls.push(request); return null; } });
  await f.ready();
  assert.equal(calls[0].method, 'storage.set');
  assert.equal(calls[0].params.value.commandId, 'first');
  const response = await f.invoke('activation');
  assert.equal(response.ok, true);
  assert.deepEqual(response.result.first, initial);
  assert.equal(response.result.runtime.sessionId, 'node-session');
  assert.equal(response.result.runtime.nodeVersion, '24.13.0');
  assert.equal(response.result.runtime.sourcePluginId, 'dev.example.transport');
  assert.equal(response.result.runtime.development, false);
  assert.equal(Object.hasOwn(response.result.runtime, 'projectId'), false);
  f.send({ kind: 'stop' });
  assert.equal((await deadline(f.exited, 'Stop did not finish.')).code, 0);
});

test('development runtime exposes stable host identity and original source identity separately', async t => {
  const f = await backend(t, esmImport + `
qtools.backend.handle('identity', () => ({ runtime: qtools.runtime, frozen: Object.isFrozen(qtools.runtime) }));
`, { runtimeEnv: {
    QTOOLS_PLUGIN_ID: 'dev.example.transport.dev.a1b2c3',
    QTOOLS_PLUGIN_SOURCE_ID: 'dev.example.transport',
    QTOOLS_PLUGIN_PROJECT_ID: 'a1b2c3',
  } });
  await f.ready();
  const response = await f.invoke('identity');
  assert.equal(response.ok, true);
  assert.equal(response.result.frozen, true);
  assert.equal(response.result.runtime.pluginId, 'dev.example.transport.dev.a1b2c3');
  assert.equal(response.result.runtime.sourcePluginId, 'dev.example.transport');
  assert.equal(response.result.runtime.projectId, 'a1b2c3');
  assert.equal(response.result.runtime.development, true);
  assert.equal(response.result.runtime.dataPath, f.directory);
});

test('CommonJS registers handlers and stop callbacks execute before exit', async t => {
  const f = await backend(t, `const { qtools } = require(${JSON.stringify(cjsSdk)});
qtools.backend.handle('double', ({ value }) => value * 2);
qtools.backend.handle('bad', () => { throw Object.assign(new Error('bad input'), { code: 'E_INPUT' }); });
qtools.lifecycle.onStop(() => require('node:fs').writeFileSync(require('node:path').join(qtools.runtime.dataPath, 'stopped'), 'done'));
`, { extension: 'cjs' });
  await f.ready();
  assert.equal((await f.invoke('double', { value: 21 })).result, 42);
  assert.equal((await f.invoke('bad')).error.code, 'E_INPUT');
  assert.equal((await f.invoke('missing')).error.code, 'E_UNSUPPORTED');
  f.send({ kind: 'stop' });
  assert.equal((await deadline(f.exited, 'Stop callback did not finish.')).code, 0);
  assert.equal(await fs.readFile(path.join(f.directory, 'stopped'), 'utf8'), 'done');
});

test('async activation handlers finish in order before the following backend invocation', async t => {
  const f = await backend(t, esmImport + `
const seen = [];
qtools.onActivate(async activation => {
  await qtools.storage.set('activation', activation.commandId);
  seen.push(activation.commandId);
});
qtools.backend.handle('seen', () => ({ seen, current: qtools.activation.commandId }));
`, { host: async () => { await new Promise(resolve => setTimeout(resolve, 30)); return null; } });
  await f.ready();
  f.send({ kind: 'activate', activation: { ...initial, commandId: 'second' } });
  f.send({ kind: 'activate', activation: { ...initial, commandId: 'third' } });
  assert.deepEqual((await f.invoke('seen')).result, { seen: ['first', 'second', 'third'], current: 'third' });
});

test('backend load errors produce fatal diagnostics and a failing exit', async t => {
  const f = await backend(t, 'throw new Error("entry-load-fixture");');
  const frame = await f.next(frame => frame.kind === 'fatal');
  assert.equal(frame.error.code, 'E_PLUGIN_LOAD');
  assert.equal((await deadline(f.exited, 'Failed entry did not exit.')).code, 1);
  assert.match(f.stderr, /entry-load-fixture/);
});

test('host authentication failure closes the channel before executing a handler', async t => {
  const f = await backend(t, esmImport + `qtools.backend.handle('probe', () => { console.log('must-not-run'); });`);
  await f.ready();
  f.send({ kind: 'invoke', id: 'wrong-auth', method: 'probe', params: {} }, { auth: 'invalid-token' });
  assert.equal((await deadline(f.exited, 'Unauthenticated channel remained open.')).code, 1);
  assert.equal(f.stdout.includes('must-not-run'), false);
  assert.match(f.stderr, /Host authentication failed/);
});

test('oversized unterminated host frames close the backend with a failing exit', async t => {
  const f = await backend(t, esmImport);
  await f.ready();
  f.socket.write(Buffer.alloc(1024 * 1024 + 1, 0x78));
  assert.equal((await deadline(f.exited, 'Oversized channel remained open.')).code, 1);
  assert.match(f.stderr, /Frame too large/);
});

test('oversized backend results return an error and leave the transport usable', async t => {
  const f = await backend(t, esmImport + `
qtools.backend.handle('large', () => 'x'.repeat(1024 * 1024));
qtools.backend.handle('small', () => 'ok');
`);
  await f.ready();
  assert.equal((await f.invoke('large')).error.code, 'E_TOO_LARGE');
  assert.equal((await f.invoke('small')).result, 'ok');
});

test('disconnect rejects pending host calls before stop cleanup runs', async t => {
  const f = await backend(t, esmImport + `
import fs from 'node:fs/promises';
import path from 'node:path';
let pending;
qtools.backend.handle('pending', () => {
  pending = qtools.request('storage.get', { key: 'never' }).catch(error => error.code);
  return true;
});
qtools.lifecycle.onStop(async () => { await fs.writeFile(path.join(qtools.runtime.dataPath, 'rejected'), await pending); });
`);
  await f.ready();
  assert.equal((await f.invoke('pending')).result, true);
  await f.next(frame => frame.kind === 'host');
  f.socket.destroy();
  await deadline(f.exited, 'Disconnected backend did not exit.');
  assert.equal(await fs.readFile(path.join(f.directory, 'rejected'), 'utf8'), 'E_CONTEXT_EXPIRED');
});

test('timeout and AbortSignal cancel the actual host task and release pending requests', async t => {
  const f = await backend(t, esmImport + `
qtools.backend.handle('timeout', async () => {
  try { await qtools.request('process.execute', { taskId: 'timed-task' }, { timeoutMs: 20 }); }
  catch (error) { return error.code; }
});
qtools.backend.handle('abort', async () => {
  const controller = new AbortController();
  const pending = qtools.request('dialog.prompt', { title: 'never' }, { signal: controller.signal });
  controller.abort();
  try { await pending; } catch (error) { return error.code; }
});
`);
  await f.ready();
  assert.equal((await f.invoke('timeout')).result, 'E_TIMEOUT');
  const cancelled = await f.next(frame => frame.kind === 'host' && frame.method === 'tasks.abort');
  assert.equal(cancelled.params.taskId, 'timed-task');
  assert.equal((await f.invoke('abort')).result, 'E_CANCELLED');
  const dialog = await f.next(frame => frame.kind === 'host' && frame.method === 'dialog.prompt');
  const aborted = await f.next(frame => frame.kind === 'host' && frame.method === 'dialog.abort');
  assert.equal(aborted.params.requestId, dialog.id);
});

test('a host that closes before init still lets the bootstrap exit cleanly', async t => {
  const f = await backend(t, 'throw new Error("must-not-load");', { initialize: false });
  f.socket.destroy();
  await deadline(f.exited, 'Bootstrap hung before init.');
  assert.equal(f.frames.some(frame => frame.kind === 'ready'), false);
  assert.equal(f.stderr.includes('must-not-load'), false);
});

test('Node native path selection preserves file, directory and cancelled results over the real bootstrap', async t => {
  const f = await backend(t, esmImport + `
qtools.backend.handle('pick', params => qtools.context.selectPaths(params));
`);
  await f.ready();
  for (const [options, paths] of [
    [{}, ['D:\\用户 文件夹\\文件 example.txt']],
    [{ directory: true, multiple: true }, ['D:\\用户 文件夹', 'D:\\另一目录']],
    [{}, null],
  ]) {
    const pending = f.invoke('pick', options);
    const request = await f.next(frame => frame.kind === 'host' && frame.method === 'context.selectPaths');
    assert.deepEqual(request.params, { ...options, taskId: request.params.taskId });
    assert.ok(request.params.taskId);
    f.send({ kind: 'result', id: request.id, ok: true, result: paths });
    assert.deepEqual((await pending).result, paths);
  }
});

test('Node native path AbortSignal and timeout abort their host tasks and ignore late paths', async t => {
  const f = await backend(t, esmImport + `
qtools.backend.handle('timeout', async () => {
  try { await qtools.context.selectPaths({}, { timeoutMs: 20 }); }
  catch (error) { return error.code; }
});
qtools.backend.handle('abort', async () => {
  const controller = new AbortController();
  const pending = qtools.context.selectPaths({ directory: true }, { signal: controller.signal });
  controller.abort();
  try { await pending; } catch (error) { return error.code; }
});
qtools.backend.handle('usable', () => 'ready');
`);
  await f.ready();
  const ids = new Set();
  for (const [method, code] of [['timeout', 'E_TIMEOUT'], ['abort', 'E_CANCELLED']]) {
    assert.equal((await f.invoke(method)).result, code);
    const request = await f.next(frame => frame.kind === 'host' && frame.method === 'context.selectPaths');
    const cancel = await f.next(frame => frame.kind === 'host' && frame.method === 'tasks.abort');
    assert.deepEqual(cancel.params, { taskId: request.params.taskId });
    assert.equal(ids.has(request.params.taskId), false);
    ids.add(request.params.taskId);
    f.send({ kind: 'result', id: request.id, ok: true, result: ['D:\\late-path'] });
  }
  assert.equal((await f.invoke('usable')).result, 'ready');
});
