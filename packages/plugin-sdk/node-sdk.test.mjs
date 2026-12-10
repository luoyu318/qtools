import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createNodeClient, qtools } from './node.js';

function fixture() {
  const calls = [], handlers = new Map(), stops = new Set(), activations = new Set();
  const transport = {
    activation: null,
    runtime: Object.freeze({ pluginId: 'dev.example.test', version: '1.0.0', sessionId: 'node-session', dataPath: 'data', nodeVersion: process.version }),
    ready() { return Promise.resolve(this.activation); },
    request(method, params, options) { calls.push({ method, params, options }); return Promise.resolve({ method, params }); },
    handle(method, handler) { handlers.set(method, handler); return () => handlers.delete(method); },
    onStop(handler) { stops.add(handler); return () => stops.delete(handler); },
    onActivate(handler) { activations.add(handler); return () => activations.delete(handler); },
  };
  return { calls, handlers, stops, activations, transport, sdk: createNodeClient(transport) };
}

test('Node entry keeps ESM and CJS singleton identity and reports missing host explicitly', async () => {
  assert.equal(createRequire(import.meta.url)('./node.cjs').qtools, qtools);
  await assert.rejects(qtools.storage.get('missing-host'), { code: 'E_CONTEXT_EXPIRED' });
});

test('Node host methods preserve payloads, request options and runtime metadata', async () => {
  const f = fixture();
  const controller = new AbortController();
  const options = { signal: controller.signal, timeoutMs: 1234 };
  await f.sdk.storage.set('result', { done: true }, options);
  await f.sdk.notifications.show({ message: 'Finished' });
  await f.sdk.dialog.prompt({ title: 'Name' });
  await f.sdk.context.saveFile({ suggestedName: 'export.bin' });
  assert.deepEqual(f.calls.map(call => call.method), ['storage.set', 'notifications.show', 'dialog.prompt', 'context.saveFile']);
  assert.equal(f.calls[0].options, options);
  assert.equal(f.sdk.runtime, f.transport.runtime);
  assert.equal(await f.sdk.ready(), null);
});

test('Node path picker forwards options and returns real paths or null without reshaping', async () => {
  const f = fixture();
  const paths = ['D:\\工作目录\\报告.txt', '\\\\server\\share\\other.txt'];
  const results = [paths, ['D:\\工作目录'], null];
  f.transport.request = (method, params, options) => {
    f.calls.push({ method, params, options });
    return Promise.resolve(results.shift());
  };
  const controller = new AbortController();
  const onCancel = () => {};
  const options = { signal: controller.signal, timeoutMs: 120_000, onCancel };
  assert.deepEqual(await f.sdk.context.selectPaths({ directory: false, multiple: true }, options), paths);
  assert.equal(f.calls[0].method, 'context.selectPaths');
  assert.equal(f.calls[0].params.directory, false);
  assert.equal(f.calls[0].params.multiple, true);
  assert.equal(typeof f.calls[0].params.taskId, 'string');
  assert.ok(f.calls[0].params.taskId);
  assert.deepEqual(f.calls[0].options, options);
  assert.deepEqual(await f.sdk.context.selectPaths({ directory: true }), ['D:\\工作目录']);
  assert.equal(f.calls[1].options.timeoutMs, 300_000);
  assert.equal(f.calls[1].params.directory, true);
  assert.equal(await f.sdk.context.selectPaths(), null);
  assert.deepEqual(Object.keys(f.calls[2].params), ['taskId']);
  assert.equal(f.calls[2].options.timeoutMs, 300_000);
  assert.equal(new Set(f.calls.map(call => call.params.taskId)).size, 3);
});

test('backend handlers and lifecycle hooks can be registered and removed', async () => {
  const f = fixture();
  const remove = f.sdk.backend.handle('double', ({ value }) => value * 2);
  assert.equal(await f.handlers.get('double')({ value: 8 }), 16);
  remove();
  assert.equal(f.handlers.size, 0);
  let closed = 0, activated = 0;
  const removeStop = f.sdk.lifecycle.onStop(() => { closed++; });
  const removeActivate = f.sdk.onActivate(() => { activated++; });
  for (const handler of f.stops) await handler();
  for (const handler of f.activations) await handler({});
  assert.equal(closed, 1); assert.equal(activated, 1);
  removeStop(); removeActivate();
  assert.equal(f.stops.size, 0); assert.equal(f.activations.size, 0);
  assert.throws(() => f.sdk.backend.handle('', () => {}), { code: 'E_INVALID_PARAMS' });
});
