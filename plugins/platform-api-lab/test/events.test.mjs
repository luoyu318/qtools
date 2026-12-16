import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const script = readFileSync(new URL('../src/plugin.js', import.meta.url), 'utf8');

async function fixture(emit) {
  const nodes = new Map();
  const document = {
    body: { dataset: {} }, documentElement: { style: {} },
    querySelectorAll: () => [document.querySelector('#event')],
    querySelector(selector) {
      if (!nodes.has(selector)) nodes.set(selector, {
        dataset: {}, addEventListener(name, fn) { this[name] = fn; },
      });
      return nodes.get(selector);
    },
  };
  const backend = {
    on(name, listener) {
      assert.equal(name, 'lab.node.pong');
      this.reply = listener;
      return () => { this.reply = null; };
    },
    emit,
  };
  const client = { backend, ready: async () => ({ theme: 'light' }), on() {} };
  await runInNewContext(script, { document, QtoolsPlugin: { createQtools: () => client }, setTimeout, clearTimeout });
  return { backend, button: nodes.get('#event'), status: nodes.get('#status'), result: nodes.get('#result') };
}

test('a reply arriving before emit resolves stays visible', async () => {
  const ui = await fixture(async function (name, payload) {
    assert.equal(name, 'lab.ui.ping');
    this.reply({ ...payload, source: 'event' });
  });
  await ui.button.click();
  assert.equal(ui.status.textContent, '收到 Node 后台事件');
  assert.equal(JSON.parse(ui.result.textContent).source, 'event');
  assert.equal(ui.backend.reply, null);
});

test('late replies from a previous ping cannot complete a new ping', async () => {
  const messages = [];
  const ui = await fixture(async (_, payload) => { messages.push(payload); });
  const first = ui.button.click();
  ui.backend.reply(messages[0]);
  await first;
  const second = ui.button.click();
  ui.backend.reply(messages[0]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ui.button.disabled, true);
  ui.backend.reply(messages[1]);
  await second;
  assert.equal(JSON.parse(ui.result.textContent).message, messages[1].message);
  assert.equal(ui.button.disabled, false);
});

test('failed send clears its listener and releases the event button', async () => {
  const ui = await fixture(async () => { throw new Error('offline'); });
  await ui.button.click();
  assert.equal(ui.status.dataset.error, 'true');
  assert.equal(ui.backend.reply, null);
  assert.equal(ui.button.disabled, false);
});
