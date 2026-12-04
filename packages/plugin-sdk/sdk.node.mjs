import test from 'node:test';
import assert from 'node:assert/strict';
import { createQtools, QtoolsError } from './index.js';

function fixture(options = {}) {
  const listeners = new Map();
  const sent = [];
  const environment = { parent: {}, addEventListener: (name, listener) => listeners.set(name, listener), removeEventListener: name => listeners.delete(name) };
  let closed = false;
  const port = { start() {}, close() { closed = true; }, postMessage(data) { assert.equal(closed, false, 'must send cleanup before closing the port'); sent.push(data); } };
  const qtools = createQtools({ window: environment, timeoutMs: 50, ...options });
  const offer = (protocol = 'qtools.plugin/2', source = environment.parent) => listeners.get('message')?.({ source, data: { type: 'qtools:init', protocol }, ports: [port] });
  const receive = data => port.onmessage({ data: { protocol: 'qtools.plugin/2', ...data } });
  const activate = () => receive({ event: 'host.activate', payload: { sessionId: 'test', commandId: 'main', context: null, theme: 'light', query: '', invocation: 'search' } });
  return { qtools, sent, environment, offer, receive, activate, get closed() { return closed; } };
}

test('accepts only the parent init channel and sends ready before numbered calls', async () => {
  const f = fixture();
  f.offer('qtools.plugin/2', {});
  assert.equal(f.sent.length, 0);
  f.offer();
  assert.equal(f.sent[0].method, 'plugin.ready');
  f.activate();
  const first = f.qtools.storage.get('a');
  await Promise.resolve();
  assert.equal(f.sent[1].id, '1');
  f.receive({ id: '1', ok: true, result: { persisted: true } });
  assert.deepEqual(await first, { persisted: true });
  const second = f.qtools.storage.delete('a');
  await Promise.resolve();
  assert.equal(f.sent[2].id, '2');
  f.receive({ id: '2', ok: false, error: { code: 'E_PERMISSION_DENIED', message: 'Denied' } });
  await assert.rejects(second, reason => reason instanceof QtoolsError && reason.code === 'E_PERMISSION_DENIED');
  f.qtools.dispose();
});

test('handshake mismatch fails explicitly and rejects pending activation', async () => {
  const f = fixture({ protocol: 'qtools.plugin/1' });
  const activated = f.qtools.ready();
  f.offer('qtools.plugin/2');
  await assert.rejects(activated, { code: 'E_UNSUPPORTED' });
  assert.equal(f.closed, true);
});

test('disposal rejects in-flight RPC and removes listeners and the port', async () => {
  const f = fixture(); f.offer(); f.activate();
  const task = f.qtools.capabilities(); await Promise.resolve();
  f.receive({ event: 'host.dispose', payload: { reason: 'closed' } });
  await assert.rejects(task, { code: 'E_CONTEXT_EXPIRED' });
  assert.equal(f.closed, true);
  await assert.rejects(f.qtools.storage.get('x'), { code: 'E_CONTEXT_EXPIRED' });
});

test('timeout and abort release pending calls and ignore late responses', async () => {
  const f = fixture(); f.offer(); f.activate();
  await assert.rejects(f.qtools.request('storage.get', { key: 'x' }, { timeoutMs: 2 }), { code: 'E_TIMEOUT' });
  f.receive({ id: '1', ok: true, result: 'too late' });
  const controller = new AbortController();
  const task = f.qtools.request('storage.get', { key: 'y' }, { signal: controller.signal });
  await Promise.resolve(); controller.abort();
  await assert.rejects(task, { code: 'E_CANCELLED' });
  const before = f.sent.length;
  await assert.rejects(f.qtools.request('storage.set', { key: 'huge', value: 'x'.repeat(300_000) }), { code: 'E_TOO_LARGE' });
  assert.equal(f.sent.length, before);
  f.qtools.dispose();
});

test('event unsubscribe and state adapter delegate to the host bridge', async () => {
  const f = fixture(); let calls = 0; let registered;
  const off = f.qtools.on('host.themeChanged', () => calls++);
  f.environment.__qtoolsState = { register(adapter) { registered = adapter; return () => { registered = null; }; } };
  const adapter = { version: 1, snapshot: () => ({ value: 42 }), restore() {} };
  const unregister = f.qtools.state.register(adapter);
  assert.equal(registered, adapter); unregister(); assert.equal(registered, null);
  f.offer(); f.activate();
  f.receive({ event: 'host.themeChanged', payload: { theme: 'dark' } }); off();
  f.receive({ event: 'host.themeChanged', payload: { theme: 'light' } });
  assert.equal(calls, 1); f.qtools.dispose();
});

test('chunk reader closes its host transfer when a consumer stops early', async () => {
  const f = fixture(); f.offer(); f.activate();
  const iterator = f.qtools.fs.readChunks('C:\\example.bin');
  const next = iterator.next(); await new Promise(resolve => setImmediate(resolve));
  f.receive({ id: '1', ok: true, result: { transferId: 'transfer-1', size: 10 } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.sent.at(-1).method, 'fs.readChunk');
  f.receive({ id: '2', ok: true, result: { data: 'YWJj', eof: false } });
  assert.deepEqual((await next).value, new Uint8Array([97, 98, 99]));
  const finish = iterator.return(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.sent.at(-1).method, 'fs.close');
  f.receive({ id: '3', ok: true, result: null }); await finish; f.qtools.dispose();
});

test('network AbortSignal sends the concrete task abort rather than only rejecting the Promise', async () => {
  const f = fixture(); f.offer(); f.activate();
  const controller = new AbortController();
  const task = f.qtools.network.request({ url: 'https://example.com/', taskId: 'test-task' }, { signal: controller.signal });
  const rejected = assert.rejects(task, { code: 'E_CANCELLED' });
  await new Promise(resolve => setImmediate(resolve)); controller.abort();
  await rejected; await new Promise(resolve => setImmediate(resolve));
  const cancellation = f.sent.find(message => message.method === 'network.abort');
  assert.deepEqual(cancellation.params, { taskId: 'test-task' });
  f.receive({ id: cancellation.id, ok: true, result: { cancelled: true } }); f.qtools.dispose();
});

test('failed chunked write sends writeAbort and never commits a partial file', async () => {
  const f = fixture(); f.offer(); f.activate();
  const write = f.qtools.fs.writeChunks('C:\\result', [new Uint8Array([1, 2, 3])]);
  const rejected = assert.rejects(write, { code: 'E_PERMISSION_EXPIRED' });
  await new Promise(resolve => setImmediate(resolve));
  f.receive({ id: '1', ok: true, result: { transferId: 'write-1' } });
  await new Promise(resolve => setImmediate(resolve));
  f.receive({ id: '2', ok: false, error: { code: 'E_PERMISSION_EXPIRED', message: 'Revoked' } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.sent.at(-1).method, 'fs.writeAbort');
  f.receive({ id: '3', ok: true, result: null });
  await rejected; assert.equal(f.sent.some(message => message.method === 'fs.writeCommit'), false); f.qtools.dispose();
});

test('context reader follows nextOffset and closes its reference after EOF', async () => {
  const f = fixture(); f.offer(); f.activate();
  const iterator = f.qtools.context.readChunks('selected-file');
  const first = iterator.next(); await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.sent.at(-1).params, { ref: 'selected-file', offset: 0, length: 65536 });
  f.receive({ id: '1', ok: true, result: { dataBase64: 'YWJj', offset: 0, nextOffset: 3, eof: true, size: 3 } });
  assert.deepEqual((await first).value, new Uint8Array([97, 98, 99]));
  const finished = iterator.next(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.sent.at(-1).method, 'context.closeFile');
  // A host that auto-closes at EOF may return not-found; cleanup remains idempotent.
  f.receive({ id: '2', ok: false, error: { code: 'E_NOT_FOUND', message: 'Already closed' } });
  assert.equal((await finished).done, true); f.qtools.dispose();
});

test('explicit disposal sends concrete cancellation for active host tasks before closing the port', async () => {
  const f = fixture(); f.offer(); f.activate();
  const network = f.qtools.network.request({ url: 'https://example.com/', taskId: 'network-task' });
  const process = f.qtools.process.execute({ executable: 'C:\\tool.exe', taskId: 'process-task' });
  const rejected = Promise.all([
    assert.rejects(network, { code: 'E_CONTEXT_EXPIRED' }),
    assert.rejects(process, { code: 'E_CONTEXT_EXPIRED' }),
  ]);
  await new Promise(resolve => setImmediate(resolve));
  f.qtools.dispose();
  assert.deepEqual(f.sent.slice(-2).map(({ method, params }) => ({ method, params })), [
    { method: 'network.abort', params: { taskId: 'network-task' } },
    { method: 'process.abort', params: { taskId: 'process-task' } },
  ]);
  assert.equal(f.closed, true);
  await rejected;
});

test('disposal releases file, download and context streams while consumers are paused at yield', async () => {
  for (const kind of ['file', 'network', 'context']) {
    const f = fixture(); f.offer(); f.activate();
    const iterator = kind === 'file' ? f.qtools.fs.readChunks('C:\\file.txt')
      : kind === 'network' ? f.qtools.network.downloadChunks({ url: 'https://example.com/file' })
        : f.qtools.context.readChunks('selected-file');
    const next = iterator.next(); await new Promise(resolve => setImmediate(resolve));
    if (kind !== 'context') {
      f.receive({ id: '1', ok: true, result: { transferId: 'stream-1', size: 100 } });
      await new Promise(resolve => setImmediate(resolve));
    }
    f.receive({ id: f.sent.at(-1).id, ok: true, result: kind === 'context'
      ? { dataBase64: 'YQ==', offset: 0, nextOffset: 1, eof: false, size: 100 }
      : { data: 'YQ==', offset: 0, eof: false } });
    assert.deepEqual((await next).value, new Uint8Array([97]));
    f.qtools.dispose();
    assert.equal(f.sent.at(-1).method, kind === 'file' ? 'fs.close' : kind === 'network' ? 'network.close' : 'context.closeFile');
    assert.deepEqual(f.sent.at(-1).params, kind === 'context' ? { ref: 'selected-file' } : { transferId: 'stream-1' });
    await iterator.return();
  }
});

test('disposal aborts an incomplete write even while its input producer is waiting', async () => {
  const f = fixture(); f.offer(); f.activate();
  let resume;
  const gate = new Promise(resolve => { resume = resolve; });
  async function* chunks() { yield new Uint8Array([1]); await gate; yield new Uint8Array([2]); }
  const write = f.qtools.fs.writeChunks('C:\\result', chunks());
  const rejected = assert.rejects(write, { code: 'E_CONTEXT_EXPIRED' });
  await new Promise(resolve => setImmediate(resolve));
  f.receive({ id: '1', ok: true, result: { transferId: 'write-paused' } });
  await new Promise(resolve => setImmediate(resolve));
  f.receive({ id: '2', ok: true, result: {} });
  await new Promise(resolve => setImmediate(resolve));
  f.qtools.dispose();
  assert.equal(f.sent.at(-1).method, 'fs.writeAbort');
  assert.deepEqual(f.sent.at(-1).params, { transferId: 'write-paused' });
  resume(); await rejected;
  assert.equal(f.sent.some(message => message.method === 'fs.writeCommit'), false);
});
