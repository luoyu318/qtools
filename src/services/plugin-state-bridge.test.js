import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { Window } from 'happy-dom';
import { afterEach, describe, expect, it } from 'vitest';

const source = readFileSync(new URL('./plugin-state-bridge.js', import.meta.url), 'utf8');
const windows = [];

function fakePort() {
  return {
    onmessage: null,
    listeners: [],
    replies: [],
    start() {},
    addEventListener(name, listener) { if (name === 'message') this.listeners.push(listener); },
    postMessage(message) { this.replies.push(message); },
    async receive(data) {
      const event = { data };
      // Browser event callbacks may reach a microtask checkpoint before the
      // next listener runs. A bridge microtask must not release restore early.
      for (const listener of this.listeners) {
        listener(event);
        // Drain the bridge's promise continuations as part of that checkpoint,
        // without letting a new timer task run before the remaining listener.
        for (let checkpoint = 0; checkpoint < 3; checkpoint++) await Promise.resolve();
      }
      await this.onmessage?.(event);
    },
  };
}

function bridge(html = '', connect = true, escapeToHost = false, developmentConsole = false, restoreWindowFrame = false, detachToHost = false) {
  const window = new Window();
  windows.push(window);
  const document = window.document;
  document.body.innerHTML = html;
  vm.runInNewContext(source, { window, document, TextEncoder, queueMicrotask, setTimeout, clearTimeout });
  const sendInit = (type, port, sourceWindow = window.parent) => {
    window.dispatchEvent(new window.MessageEvent('message', { source: sourceWindow, data: { type, escapeToHost, developmentConsole, restoreWindowFrame, detachToHost }, ports: [port] }));
  };
  const statePort = fakePort();
  if (connect) sendInit('qtools:state-init', statePort);
  const pluginPort = fakePort();
  sendInit('qtools:init', pluginPort);
  let sequence = 0;
  return {
    window, document, pluginPort, statePort, sendInit,
    activate: async () => {
      await pluginPort.receive({ protocol: 'qtools.plugin/1', event: 'host.activate', payload: {} });
      await Promise.resolve();
    },
    async request(method, state) {
      const id = String(++sequence);
      await statePort.receive({ id, method, ...(state === undefined ? {} : { state }) });
      return statePort.replies.find(reply => reply.id === id);
    },
  };
}

afterEach(() => {
  for (const window of windows.splice(0)) window.happyDOM.abort();
});

describe('sandboxed plugin form-state bridge', () => {
  it('relays the embedded-window shortcut only when the host enables it', () => {
    const context = bridge('', true, false, false, false, true);
    for (const modifiers of [{ ctrlKey: true }, { metaKey: true }]) {
      const event = new context.window.KeyboardEvent('keydown', { key: 'D', bubbles: true, cancelable: true, ...modifiers });
      context.document.body.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
    }
    expect(context.statePort.replies).toEqual([{ event: 'runtime.detach' }, { event: 'runtime.detach' }]);

    const disabled = bridge();
    const disabledEvent = new disabled.window.KeyboardEvent('keydown', { key: 'd', ctrlKey: true, bubbles: true, cancelable: true });
    disabled.document.body.dispatchEvent(disabledEvent);
    expect(disabledEvent.defaultPrevented).toBe(false);
    expect(disabled.statePort.replies).toEqual([]);
  });

  it('relays Ctrl+D from plugin editors before plugin handlers and ignores key repeats', () => {
    const editing = bridge('<input><textarea></textarea><select><option>one</option></select><div contenteditable="true"><span id="editable-child">text</span></div><div role="textbox" tabindex="0"></div>', true, false, false, false, true);
    const targets = editing.document.querySelectorAll('input, textarea, select, #editable-child, [role="textbox"]');
    let pluginKeys = 0;
    for (const target of targets) {
      target.addEventListener('keydown', () => { pluginKeys++; });
      for (const repeat of [false, true]) {
        const event = new editing.window.KeyboardEvent('keydown', { key: 'd', ctrlKey: true, repeat, bubbles: true, cancelable: true });
        target.dispatchEvent(event);
        expect(event.defaultPrevented).toBe(true);
      }
    }
    expect(pluginKeys).toBe(0);
    expect(editing.statePort.replies).toEqual(Array.from(targets, () => ({ event: 'runtime.detach' })));
  });

  it('leaves composition and other combinations alone when the detach shortcut is enabled', () => {
    const editing = bridge('<textarea></textarea>', true, false, false, false, true);
    const editor = editing.document.querySelector('textarea');
    for (const options of [
      { altKey: true }, { shiftKey: true }, { ctrlKey: false }, { ctrlKey: true, metaKey: true },
      { isComposing: true }, { keyCode: 229 }, { key: 'f' },
    ]) {
      const event = new editing.window.KeyboardEvent('keydown', { key: 'd', ctrlKey: true, bubbles: true, cancelable: true, ...options });
      editor.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
    }
    editor.dispatchEvent(new editing.window.CompositionEvent('compositionstart', { bubbles: true }));
    const composingEvent = new editing.window.KeyboardEvent('keydown', { key: 'd', code: 'KeyD', ctrlKey: true, bubbles: true, cancelable: true });
    editor.dispatchEvent(composingEvent);
    expect(composingEvent.defaultPrevented).toBe(false);
    expect(editing.statePort.replies).toEqual([]);
    editor.dispatchEvent(new editing.window.CompositionEvent('compositionend', { bubbles: true }));
    editor.dispatchEvent(new editing.window.KeyboardEvent('keydown', { key: 'Unidentified', code: 'KeyD', ctrlKey: true, bubbles: true, cancelable: true }));
    expect(editing.statePort.replies).toEqual([{ event: 'runtime.detach' }]);
  });

  it('relays the frame recovery shortcut only when the detached host enables it', () => {
    for (const enabled of [false, true]) {
      const context = bridge('<input>', true, false, false, enabled);
      const input = context.document.querySelector('input');
      let pluginKeys = 0;
      input.addEventListener('keydown', () => { pluginKeys++; });
      const event = new context.window.KeyboardEvent('keydown', {
        key: 'F12', ctrlKey: true, altKey: true, shiftKey: true, bubbles: true, cancelable: true,
      });
      input.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(enabled);
      expect(pluginKeys).toBe(enabled ? 0 : 1);
      expect(context.statePort.replies).toEqual(enabled ? [{ event: 'runtime.restore-window-frame' }] : []);
    }
  });

  it('leaves ordinary debugger keys and composition untouched during frame recovery', () => {
    const context = bridge('<input>', true, false, false, true);
    for (const options of [{ shiftKey: false }, { altKey: false }, { ctrlKey: false }, { isComposing: true }, { keyCode: 229 }]) {
      const event = new context.window.KeyboardEvent('keydown', {
        key: 'F12', ctrlKey: true, altKey: true, shiftKey: true, bubbles: true, cancelable: true, ...options,
      });
      context.document.querySelector('input').dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
    }
    expect(context.statePort.replies).toEqual([]);
  });

  it('relays Escape from a focused embedded plugin control before plugin handlers can swallow it', () => {
    const context = bridge('<textarea id="editor">draft</textarea>', true, true);
    const editor = context.document.querySelector('#editor');
    editor.focus();
    let pluginKeys = 0;
    editor.addEventListener('keydown', event => { pluginKeys++; event.stopPropagation(); });
    const event = new context.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    editor.dispatchEvent(event);
    expect(context.document.activeElement).toBe(editor);
    expect(event.defaultPrevented).toBe(true);
    expect(pluginKeys).toBe(0);
    expect(context.statePort.replies).toContainEqual({ event: 'runtime.escape' });
  });

  it('leaves Escape in detached plugins and before the host transport connects', () => {
    for (const context of [bridge('<input>', true, false), bridge('<input>', false, true)]) {
      const input = context.document.querySelector('input');
      input.focus();
      const event = new context.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      input.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
      expect(context.statePort.replies).toEqual([]);
    }
  });

  it('lets Escape cancel IME composition without leaving the plugin', () => {
    const context = bridge('<textarea></textarea>', true, true);
    const editor = context.document.querySelector('textarea');
    const escape = options => {
      const event = new context.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, ...options });
      editor.dispatchEvent(event);
      return event;
    };
    expect(escape({ isComposing: true }).defaultPrevented).toBe(false);
    expect(escape({ keyCode: 229 }).defaultPrevented).toBe(false);
    editor.dispatchEvent(new context.window.CompositionEvent('compositionstart', { bubbles: true }));
    expect(escape().defaultPrevented).toBe(false);
    expect(context.statePort.replies).toEqual([]);
    editor.dispatchEvent(new context.window.CompositionEvent('compositionend', { bubbles: true }));
    expect(escape().defaultPrevented).toBe(true);
    expect(context.statePort.replies).toEqual([{ event: 'runtime.escape' }]);
  });

  it('transfers async custom application state and refuses duplicate registration', async () => {
    const context = bridge('<input id="form" value="ordinary">');
    await context.activate();
    let application = { tabs: [{ title: '文档', content: '编辑内容' }], selected: 0 };
    const restore = async data => { application = data; };
    const unregister = context.window.__qtoolsState.register({ version: 3, snapshot: async () => application, restore });
    expect(() => context.window.__qtoolsState.register({ version: 3, snapshot: () => ({}), restore })).toThrow('先取消注册');
    const captured = await context.request('snapshot');
    expect(captured).toMatchObject({ ok: true, state: { version: 2, custom: { version: 3, data: application } } });
    application = { tabs: [], selected: -1 };
    expect((await context.request('restore', captured.state)).ok).toBe(true);
    expect(application.tabs[0].content).toBe('编辑内容');
    unregister();
    expect((await context.request('snapshot')).state.version).toBe(1);
    expect((await context.request('restore', captured.state))).toMatchObject({ ok: false, error: expect.stringContaining('版本不匹配') });
  });

  it('rejects invalid or oversized custom snapshots and propagates restore failures', async () => {
    const context = bridge('<input id="form" value="preserved">');
    await context.activate();
    let snapshotValue = { value: 'x'.repeat(256 * 1024) };
    const unregister = context.window.__qtoolsState.register({ version: 1, snapshot: () => snapshotValue, restore: () => { throw new Error('Editor refused state'); } });
    expect((await context.request('snapshot')).ok).toBe(false);
    snapshotValue = { value: Number.NaN };
    expect((await context.request('snapshot')).ok).toBe(false);
    snapshotValue = { value: undefined };
    expect((await context.request('snapshot')).ok).toBe(false);
    snapshotValue = { value: 'valid' };
    const captured = await context.request('snapshot');
    expect((await context.request('restore', captured.state))).toMatchObject({ ok: false, error: 'Editor refused state' });
    expect(context.document.querySelector('#form').value).toBe('preserved');
    unregister();
    const cycle = {}; cycle.self = cycle;
    context.window.__qtoolsState.register({ version: 1, snapshot: () => cycle, restore: () => {} });
    expect((await context.request('snapshot')).ok).toBe(false);
  });

  it('reports bounded runtime metadata without error messages, console bodies or URL queries', () => {
    const context = bridge();
    context.window.dispatchEvent(new context.window.ErrorEvent('error', {
      error: new TypeError('secret token=123'), message: 'private body', filename: 'http://localhost/runtime/plugin.js?token=secret', lineno: 5, colno: 12,
    }));
    context.window.console.warn('secret console body', { password: 'secret' });
    const reports = context.statePort.replies.filter(reply => reply.event === 'runtime.report');
    expect(reports).toContainEqual({ event: 'runtime.report', payload: { kind: 'error', name: 'TypeError', source: 'plugin.js', line: 5, column: 12 } });
    expect(reports).toContainEqual({ event: 'runtime.report', payload: { kind: 'console', level: 'warn', argumentCount: 2 } });
    expect(JSON.stringify(reports)).not.toMatch(/secret|password|private body|localhost/);
    for (let count = 0; count < 100; count++) context.window.console.log('ignored');
    expect(context.statePort.replies.filter(reply => reply.event === 'runtime.report').length).toBe(30);
  });

  it('includes bounded console text only when the host enables source development logging', () => {
    const context = bridge('', true, false, true);
    const cyclic = { value: 42 }; cyclic.self = cyclic;
    context.window.console.info('source log', cyclic, 9n);
    context.window.console.warn('x'.repeat(8000));
    context.window.dispatchEvent(new context.window.ErrorEvent('error', { error: new TypeError('source failure'), filename: 'plugin.js' }));
    const reports = context.statePort.replies.filter(reply => reply.event === 'runtime.report');
    expect(reports[0].payload.developmentMessage).toContain('source log {"value":42,"self":"[circular]"} "9"');
    expect(reports[1].payload.developmentMessage).toHaveLength(4096);
    expect(reports[2].payload.developmentMessage).toContain('source failure');
  });

  it('routes developer shortcuts from inside the frame only for source projects', () => {
    for (const enabled of [false, true]) {
      const context = bridge('', true, false, enabled);
      for (const key of [new context.window.KeyboardEvent('keydown', { key: 'r', ctrlKey: true, cancelable: true }),
        new context.window.KeyboardEvent('keydown', { key: 'I', ctrlKey: true, shiftKey: true, cancelable: true })]) {
        context.window.dispatchEvent(key);
        expect(key.defaultPrevented).toBe(enabled);
      }
      expect(context.statePort.replies).toEqual(enabled ? [{ event: 'runtime.development-reload' }, { event: 'runtime.development-debug' }] : []);
    }
  });

  it('accepts v2 activation before restoring state', async () => {
    const context = bridge('<input value="draft">');
    const captured = await context.request('snapshot');
    await context.pluginPort.receive({ protocol: 'qtools.plugin/2', event: 'host.activate', payload: {} });
    expect((await context.request('restore', captured.state)).ok).toBe(true);
  });

  it('accepts v3 activation before restoring state', async () => {
    const context = bridge('<input value="draft">');
    const captured = await context.request('snapshot');
    await context.pluginPort.receive({ protocol: 'qtools.plugin/3', event: 'host.activate', payload: {} });
    expect((await context.request('restore', captured.state)).ok).toBe(true);
  });

  it('preserves empty and readonly values, selection, focus, scroll and status text without input events', async () => {
    const context = bridge('<textarea id="input">original</textarea><textarea id="output" readonly></textarea><p id="message" role="status"></p>');
    await context.activate();
    const input = context.document.querySelector('#input');
    const output = context.document.querySelector('#output');
    const message = context.document.querySelector('#message');
    input.value = '';
    output.value = '转换结果 🧩';
    output.focus();
    output.setSelectionRange(1, 4, 'backward');
    output.scrollTop = 18;
    output.scrollLeft = 7;
    message.textContent = '已清空。';
    message.classList.add('error');
    const captured = await context.request('snapshot');
    expect(captured.ok).toBe(true);
    let changes = 0;
    context.document.addEventListener('input', () => changes++);
    context.document.addEventListener('change', () => changes++);
    input.value = 'activated query';
    output.value = 'new output';
    message.textContent = 'new status';
    message.classList.remove('error');
    expect((await context.request('restore', captured.state)).ok).toBe(true);
    expect(input.value).toBe('');
    expect(output.value).toBe('转换结果 🧩');
    expect(context.document.activeElement).toBe(output);
    expect(output.selectionStart).toBe(1);
    expect(output.selectionEnd).toBe(4);
    expect(output.selectionDirection).toBe('backward');
    expect(output.scrollTop).toBe(18);
    expect(output.scrollLeft).toBe(7);
    expect(message.textContent).toBe('已清空。');
    expect(message.classList.contains('error')).toBe(true);
    expect(changes).toBe(0);
  });

  it('restores checkboxes, radio buttons, single selects and multiple selects', async () => {
    const context = bridge('<input id="check" type="checkbox"><input type="radio" name="choice" id="a"><input type="radio" name="choice" id="b"><select id="one"><option value="a">A</option><option value="b">B</option></select><select id="many" multiple><option value="x">X</option><option value="y">Y</option><option value="z">Z</option></select>');
    await context.activate();
    const check = context.document.querySelector('#check');
    const a = context.document.querySelector('#a');
    const b = context.document.querySelector('#b');
    const one = context.document.querySelector('#one');
    const many = context.document.querySelector('#many');
    check.checked = true;
    b.checked = true;
    one.selectedIndex = 1;
    many.options[0].selected = true;
    many.options[2].selected = true;
    const captured = await context.request('snapshot');
    check.checked = false;
    a.checked = true;
    one.selectedIndex = 0;
    many.options[0].selected = false;
    many.options[1].selected = true;
    many.options[2].selected = false;
    expect((await context.request('restore', captured.state)).ok).toBe(true);
    expect(check.checked).toBe(true);
    expect(a.checked).toBe(false);
    expect(b.checked).toBe(true);
    expect(one.value).toBe('b');
    expect([...many.selectedOptions].map(option => option.value)).toEqual(['x', 'z']);
  });

  it('does not capture or restore password and file controls', async () => {
    const context = bridge('<input id="secret" type="password" value="private-password"><input id="file" type="file"><input id="normal" value="ordinary">');
    await context.activate();
    const captured = await context.request('snapshot');
    expect(JSON.stringify(captured)).not.toContain('private-password');
    expect(captured.state.fields).toHaveLength(1);
    captured.state.fields[0].key = { id: 'secret', index: 0, tag: 'input', type: 'password' };
    captured.state.fields[0].value = 'overwritten';
    expect((await context.request('restore', captured.state)).ok).toBe(false);
    expect(context.document.querySelector('#secret').value).toBe('private-password');
  });

  it('waits for the next task when activation listeners have intervening microtask checkpoints', async () => {
    const context = bridge('<textarea id="input">draft</textarea>');
    // Emulate the plugin overwriting its form during activation.
    context.pluginPort.onmessage = () => { context.document.querySelector('#input').value = 'activation query'; };
    const captured = await context.request('snapshot');
    const restoring = context.request('restore', captured.state);
    await Promise.resolve();
    expect(context.statePort.replies).toHaveLength(1);
    await context.activate();
    expect((await restoring).ok).toBe(true);
    expect(context.document.querySelector('#input').value).toBe('draft');
    expect((await context.request('ready')).ok).toBe(true);
  });

  it('uses stable unique ids when fields are reordered', async () => {
    const context = bridge('<input id="first" value="first"><input id="second" value="second">');
    await context.activate();
    const captured = await context.request('snapshot');
    const first = context.document.querySelector('#first');
    const second = context.document.querySelector('#second');
    first.before(second);
    first.value = 'x';
    second.value = 'y';
    expect((await context.request('restore', captured.state)).ok).toBe(true);
    expect(first.value).toBe('first');
    expect(second.value).toBe('second');
  });

  it('validates the complete snapshot before changing the first field', async () => {
    const context = bridge('<input id="first" value="old-first"><input id="second" value="old-second">');
    await context.activate();
    const captured = await context.request('snapshot');
    context.document.querySelector('#first').value = 'keep-first';
    captured.state.fields[1].key.id = 'missing';
    expect((await context.request('restore', captured.state)).ok).toBe(false);
    expect(context.document.querySelector('#first').value).toBe('keep-first');
  });

  it('rejects excessive UTF-8 data rather than silently truncating it', async () => {
    const context = bridge('<textarea id="input"></textarea>');
    await context.activate();
    const input = context.document.querySelector('#input');
    input.value = '中'.repeat(90000);
    expect((await context.request('snapshot')).ok).toBe(false);
    input.value = 'kept';
    const captured = await context.request('snapshot');
    captured.state.fields[0].value = '中'.repeat(90000);
    expect((await context.request('restore', captured.state)).ok).toBe(false);
    expect(input.value).toBe('kept');
  });

  it('rejects duplicate targets and changed select options', async () => {
    const context = bridge('<input id="first" value="old"><select id="select"><option value="a">A</option></select>');
    await context.activate();
    const captured = await context.request('snapshot');
    context.document.querySelector('#first').value = 'kept';
    captured.state.fields[1] = captured.state.fields[0];
    expect((await context.request('restore', captured.state)).ok).toBe(false);
    const fresh = await context.request('snapshot');
    context.document.querySelector('option').value = 'changed';
    expect((await context.request('restore', fresh.state)).ok).toBe(false);
    expect(context.document.querySelector('#first').value).toBe('kept');
  });

  it('treats hostile status strings as plain text and preserves status elements with children', async () => {
    const context = bridge('<p id="plain" role="status"></p><div id="rich" role="status"><strong>keep child</strong></div>');
    await context.activate();
    const captured = await context.request('snapshot');
    expect(captured.state.statuses).toHaveLength(1);
    captured.state.statuses[0].text = '<img src=x onerror="window.stolen=true">';
    expect((await context.request('restore', captured.state)).ok).toBe(true);
    expect(context.document.querySelector('#plain').textContent).toBe(captured.state.statuses[0].text);
    expect(context.document.querySelector('#plain img')).toBeNull();
    expect(context.document.querySelector('#rich strong').textContent).toBe('keep child');
  });

  it('ignores initialization from a window other than the parent', async () => {
    const context = bridge('<input value="kept">', false);
    const attacker = fakePort();
    context.sendInit('qtools:state-init', attacker, null);
    await attacker.receive({ id: 'evil', method: 'snapshot' });
    expect(attacker.onmessage).toBeNull();
    expect(attacker.replies).toEqual([]);
    context.sendInit('qtools:state-init', context.statePort);
    expect((await context.request('snapshot')).state.fields[0].value).toBe('kept');
  });
});
