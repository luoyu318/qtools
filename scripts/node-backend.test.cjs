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
  const sessions = new Map();
  let generation = 0;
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
  const send = (message, overrides = {}) => {
    if (message.sessionId && message.sessionId !== 'node-session' && message.uiSession === undefined
      && ['invoke', 'stream', 'next', 'cancel', 'cancelSession', 'backendEvent'].includes(message.kind)) {
      if (!sessions.has(message.sessionId)) sessions.set(message.sessionId, { generation: String(++generation), opened: false });
      const session = sessions.get(message.sessionId);
      const opening = ['invoke', 'stream', 'backendEvent'].includes(message.kind) && !session.opened;
      session.opened ||= opening;
      message = { ...message, uiSession: true, sessionGeneration: session.generation, ...(opening ? { openSession: true } : {}) };
    }
    return socket.write(JSON.stringify({ ...message, auth: token, ...overrides }) + '\n');
  };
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
    request: async message => {
      const id = message.id ?? randomUUID();
      send({ ...message, id });
      return next(frame => frame.kind === 'result' && frame.id === id);
    },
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

test('backend streams pull one value at a time, reject other views and release failed producers', async context => {
  const fixture = await backend(context, esmImport + `
let produced = 0, closed = 0;
qtools.backend.handle('stream', async function* ({ large }, { sessionId, taskId }) {
  try {
    yield { sessionId, taskId, count: ++produced };
    yield large ? 'x'.repeat(256 * 1024) : ++produced;
  } finally { closed++; }
});
qtools.backend.handle('status', () => ({ produced, closed }));
`);
  await fixture.ready();
  const pull = (kind, sessionId = 'view', params = {}) => {
    const id = randomUUID();
    fixture.send({ kind, method: 'stream', id, sessionId, taskId: 'job', params });
    return fixture.next(frame => frame.kind === 'result' && frame.id === id);
  };
  assert.deepEqual((await pull('stream')).result, { done: false, value: { sessionId: 'view', taskId: 'job', count: 1 } });
  assert.deepEqual((await fixture.invoke('status')).result, { produced: 1, closed: 0 });
  assert.equal((await pull('stream')).error.code, 'E_CONFLICT');
  assert.equal((await pull('next', 'other')).error.code, 'E_CONTEXT_EXPIRED');
  assert.equal((await pull('cancel', 'other')).error.code, 'E_CONTEXT_EXPIRED');
  assert.deepEqual((await pull('next')).result, { done: false, value: 2 });
  assert.deepEqual((await pull('next')).result, { done: true });
  await pull('stream', 'view', { large: true });
  assert.equal((await pull('next')).error.code, 'E_TOO_LARGE');
  assert.equal((await pull('next')).error.code, 'E_CONTEXT_EXPIRED');
  await pull('stream');
  fixture.send({ kind: 'cancelSession', sessionId: 'view' });
  assert.equal((await pull('next')).error.code, 'E_CONTEXT_EXPIRED');
  assert.deepEqual((await fixture.invoke('status')).result, { produced: 4, closed: 3 });
});

test('backend cancellation aborts the producer before late results and supports reuse', async context => {
  const fixture = await backend(context, esmImport + `
let aborted = 0;
qtools.backend.handle('wait', (_, { signal }) => new Promise(resolve => {
  signal.addEventListener('abort', () => { aborted++; resolve('late'); });
  void qtools.storage.set('waiting', true);
}));
qtools.backend.handle('status', () => aborted);
`, { host: () => null });
  await fixture.ready();
  for (const kind of ['cancel', 'cancelRequest', 'cancelSession']) {
    const id = randomUUID();
    const target = { taskId: 'work', sessionId: 'mine' };
    fixture.send({ kind: 'invoke', method: 'wait', params: {}, id, ...target });
    await fixture.next(frame => frame.method === 'storage.set');
    fixture.send({ kind, id: kind === 'cancel' ? randomUUID() : id, ...target });
    assert.equal((await fixture.next(frame => frame.id === id)).error.code, 'E_CANCELLED');
  }
  assert.equal((await fixture.invoke('status')).result, 3);
});

test('backend events preserve the calling session and separate host events from broadcasts', async context => {
  const fixture = await backend(context, esmImport + `
const received = [];
qtools.on('host.changed', value => received.push(value));
const unsubscribe = qtools.backend.on('message', async (value, sender) => {
  unsubscribe();
  await qtools.backend.emit('answer', value, sender);
  await qtools.backend.broadcast('refresh', { count: received.length });
});
qtools.backend.handle('received', () => received);
`, { host: () => 1 });
  await fixture.ready();
  fixture.send({ kind: 'hostEvent', event: 'host.changed', payload: 123 });
  fixture.send({ kind: 'backendEvent', sessionId: 'other-view', id: 'message', payload: { name: 'message', data: [1, 2] } });
  assert.deepEqual((await fixture.next(frame => frame.method === 'backend.emit')).params, { name: 'answer', data: [1, 2], sessionId: 'other-view' });
  assert.deepEqual((await fixture.next(frame => frame.method === 'backend.broadcast')).params, { name: 'refresh', data: { count: 1 } });
  fixture.send({ kind: 'backendEvent', id: 'message2', payload: { name: 'message', data: 'ignored' } });
  assert.deepEqual((await fixture.invoke('received')).result, [123]);
  assert.equal(fixture.frames.some(frame => frame.method === 'backend.emit'), false);
});

test('closed UI sessions reject delayed calls, events, activation and replayed opens', async context => {
  const fixture = await backend(context, esmImport + `
const effects = [];
qtools.backend.handle('write', () => { effects.push('invoke'); return true; });
qtools.backend.handle('stream', function* () { effects.push('stream'); yield true; });
qtools.backend.on('write', () => effects.push('event'));
qtools.backend.handle('effects', () => effects);
`);
  await fixture.ready();
  const identity = { uiSession: true, sessionId: 'closed', sessionGeneration: '1' };
  assert.equal((await fixture.request({ kind: 'invoke', method: 'effects', params: {}, ...identity, openSession: true })).ok, true);
  fixture.send({ kind: 'cancelSession', ...identity });
  for (const message of [
    { kind: 'invoke', method: 'write', params: {} },
    { kind: 'stream', method: 'stream', params: {}, taskId: 'stream' },
    { kind: 'backendEvent', payload: { name: 'write', data: null } },
    { kind: 'invoke', method: 'write', params: {}, openSession: true },
  ]) {
    assert.equal((await fixture.request({ ...message, ...identity })).error.code, 'E_CONTEXT_EXPIRED');
  }
  fixture.send({ kind: 'activate', activation: { ...initial, sessionId: 'closed' } });
  assert.equal((await fixture.request({ kind: 'invoke', method: 'write', params: {}, ...identity })).error.code, 'E_CONTEXT_EXPIRED');
  assert.deepEqual((await fixture.invoke('effects')).result, []);
});

test('UI closure fences calls and events waiting for an activation handler', async context => {
  const fixture = await backend(context, esmImport + `
const effects = [];
qtools.onActivate(async activation => {
  if (activation.commandId === 'blocked') await qtools.storage.set('blocked', true);
});
qtools.backend.handle('write', () => { effects.push('invoke'); return true; });
qtools.backend.handle('stream', function* () { effects.push('stream'); yield true; });
qtools.backend.on('write', () => effects.push('event'));
qtools.backend.handle('effects', () => effects);
`);
  await fixture.ready();
  fixture.send({ kind: 'activate', activation: { ...initial, commandId: 'blocked' } });
  const activation = await fixture.next(frame => frame.kind === 'host' && frame.method === 'storage.set');
  const invoke = fixture.request({ kind: 'invoke', method: 'write', params: {}, sessionId: 'closing', taskId: 'invoke' });
  const stream = fixture.request({ kind: 'stream', method: 'stream', params: {}, sessionId: 'closing', taskId: 'stream' });
  const event = fixture.request({ kind: 'backendEvent', sessionId: 'closing', payload: { name: 'write', data: null } });
  fixture.send({ kind: 'cancelSession', sessionId: 'closing' });
  assert.equal((await invoke).error.code, 'E_CANCELLED');
  assert.equal((await stream).error.code, 'E_CANCELLED');
  fixture.send({ kind: 'result', id: activation.id, ok: true, result: null });
  assert.equal((await event).error.code, 'E_CONTEXT_EXPIRED');
  assert.deepEqual((await fixture.invoke('effects')).result, []);
});

test('late session and request cancellations preserve newer generations and other views', async context => {
  const fixture = await backend(context, esmImport + `
let aborted = 0;
qtools.backend.handle('wait', ({ label }, { signal }) => new Promise(resolve => {
  signal.addEventListener('abort', () => { aborted++; resolve('late'); });
  void qtools.storage.set('waiting', label);
}));
qtools.backend.handle('status', () => aborted);
`, { host: () => null });
  await fixture.ready();
  const oldIdentity = { uiSession: true, sessionId: 'reused', sessionGeneration: '1' };
  const oldId = randomUUID();
  const oldCall = fixture.request({ kind: 'invoke', id: oldId, method: 'wait', params: { label: 'old' }, taskId: 'work', ...oldIdentity, openSession: true });
  await fixture.next(frame => frame.kind === 'host' && frame.params.value === 'old');
  fixture.send({ kind: 'cancelSession', ...oldIdentity });
  assert.equal((await oldCall).error.code, 'E_CANCELLED');
  const newIdentity = { ...oldIdentity, sessionGeneration: '2' };
  const newId = randomUUID();
  const newCall = fixture.request({ kind: 'invoke', id: newId, method: 'wait', params: { label: 'new' }, taskId: 'work', ...newIdentity, openSession: true });
  await fixture.next(frame => frame.kind === 'host' && frame.params.value === 'new');
  const otherIdentity = { uiSession: true, sessionId: 'other', sessionGeneration: '3' };
  const otherCall = fixture.request({ kind: 'invoke', method: 'wait', params: { label: 'other' }, taskId: 'work', ...otherIdentity, openSession: true });
  await fixture.next(frame => frame.kind === 'host' && frame.params.value === 'other');
  fixture.send({ kind: 'cancelSession', ...oldIdentity });
  fixture.send({ kind: 'cancelRequest', id: oldId });
  assert.equal((await fixture.invoke('status')).result, 1);
  fixture.send({ kind: 'cancelRequest', id: newId });
  assert.equal((await newCall).error.code, 'E_CANCELLED');
  assert.equal((await fixture.invoke('status')).result, 2);
  fixture.send({ kind: 'cancelSession', ...otherIdentity });
  assert.equal((await otherCall).error.code, 'E_CANCELLED');
  assert.equal((await fixture.invoke('status')).result, 3);
});

test('headless calls retain the runtime session across UI activation changes', async context => {
  const fixture = await backend(context, esmImport + `
qtools.backend.handle('identity', (_, { sessionId }) => ({ sessionId, activationSession: qtools.activation.sessionId }));
`);
  await fixture.ready();
  assert.deepEqual((await fixture.invoke('identity')).result, { sessionId: 'node-session', activationSession: 'ui-first' });
  fixture.send({ kind: 'activate', activation: { ...initial, sessionId: 'ui-second' } });
  assert.deepEqual((await fixture.invoke('identity')).result, { sessionId: 'node-session', activationSession: 'ui-second' });
  const explicit = await fixture.request({ kind: 'invoke', method: 'identity', params: {}, sessionId: 'node-session' });
  assert.equal(explicit.result.sessionId, 'node-session');
  const empty = await fixture.request({ kind: 'invoke', method: 'identity', params: {}, sessionId: '' });
  assert.equal(empty.error.code, 'E_CONTEXT_EXPIRED');
  const expired = await fixture.request({ kind: 'invoke', method: 'identity', params: {}, sessionId: 'ui-first', uiSession: false });
  assert.equal(expired.error.code, 'E_CONTEXT_EXPIRED');
});

test('UI session capacity is bounded and repeated close/open cycles release capacity', async context => {
  const fixture = await backend(context, esmImport + `qtools.backend.handle('probe', () => true);`);
  await fixture.ready();
  const open = (sessionId, generation) => fixture.request({
    kind: 'invoke', method: 'probe', params: {}, sessionId,
    uiSession: true, sessionGeneration: String(generation), openSession: true,
  });
  const close = (sessionId, generation) => fixture.send({ kind: 'cancelSession', sessionId, uiSession: true, sessionGeneration: String(generation) });
  for (let index = 1; index <= 128; index++) assert.equal((await open(`view-${index}`, index)).ok, true);
  assert.equal((await open('overflow', 129)).error.code, 'E_RATE_LIMITED');
  close('view-1', 1);
  assert.equal((await open('replacement', 130)).ok, true);
  close('replacement', 130);
  for (let index = 2; index <= 128; index++) close(`view-${index}`, index);
  for (let generation = 131; generation <= 388; generation++) {
    assert.equal((await open('churn', generation)).ok, true);
    close('churn', generation);
  }
  assert.equal((await open('view-1', 1)).error.code, 'E_CONTEXT_EXPIRED');
  assert.equal((await open('churn', 389)).ok, true);
  assert.equal((await fixture.invoke('probe')).result, true);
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

test('background command startup skips activation handlers until a UI activation', async t => {
  const f = await backend(t, esmImport + `
const activations = [];
qtools.onActivate(activation => activations.push(activation.invocation));
qtools.backend.handle('activations', () => activations);
`, { initialize: false });
  f.send({ kind: 'init', activation: { ...initial, invocation: 'background', commandId: '' } });
  await f.ready();
  assert.deepEqual((await f.invoke('activations')).result, []);
  f.send({ kind: 'activate', activation: initial });
  assert.deepEqual((await f.invoke('activations')).result, ['search']);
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
