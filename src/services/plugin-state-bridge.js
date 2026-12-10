// Served by Qtools inside sandboxed plugin frames, including already installed plugins.
// Transfers bounded JSON state; never evaluates plugin-supplied HTML or source.
(() => {
  'use strict';
  const MAX_BYTES = 256 * 1024;
  const MAX_FIELDS = 1000;
  const MAX_STATUSES = 200;
  const excludedInputTypes = new Set(['password', 'file']);
  let statePort;
  let escapeToHost = false;
  let composing = false;
  let customAdapter;
  let activated = false;
  const activationWaiters = new Set();
  const reports = [];
  let reportWindow = Date.now();
  let reportCount = 0;

  // Keyboard events stay inside the sandboxed frame. Use the host-owned
  // transport so embedded plugins retain the launcher's Escape shortcut.
  window.addEventListener('compositionstart', () => { composing = true; }, true);
  window.addEventListener('compositionend', () => { composing = false; }, true);
  window.addEventListener('keydown', event => {
    if (!escapeToHost || !statePort || event.key !== 'Escape' || event.isComposing || composing || event.keyCode === 229) return;
    event.preventDefault();
    event.stopPropagation();
    statePort.postMessage({ event: 'runtime.escape' });
  }, true);

  const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  const integer = value => Number.isSafeInteger(value) && value >= 0;
  const position = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1e9;
  const scrollState = value => object(value) && position(value.top) && position(value.left);
  const fieldType = element => element.tagName === 'INPUT' ? element.type.toLowerCase() : element.tagName === 'SELECT' ? element.type : 'textarea';
  const fields = () => [...document.querySelectorAll('input, textarea, select')]
    .filter(element => element.tagName !== 'INPUT' || !excludedInputTypes.has(element.type.toLowerCase()));
  const statuses = () => [...document.querySelectorAll('[role="status"]')]
    .filter(element => element.childElementCount === 0 && !['INPUT', 'TEXTAREA', 'SELECT'].includes(element.tagName));
  const validateSize = value => {
    if (new TextEncoder().encode(JSON.stringify(value)).byteLength > MAX_BYTES) throw new Error('插件界面状态超过 256 KB，无法迁移。');
  };
  const jsonCopy = value => {
    const text = JSON.stringify(value, (_key, item) => {
      if (['undefined', 'function', 'symbol', 'bigint'].includes(typeof item) || typeof item === 'number' && !Number.isFinite(item)) {
        throw new Error('自定义状态必须是完整的 JSON 数据。');
      }
      return item;
    });
    if (typeof text !== 'string' || new TextEncoder().encode(text).byteLength > MAX_BYTES) throw new Error('插件界面状态超过 256 KB，无法迁移。');
    return JSON.parse(text);
  };
  const check = (condition, message = '插件界面状态无效，迁移已取消。') => {
    if (!condition) throw new Error(message);
  };
  Object.defineProperty(window, '__qtoolsState', { configurable: false, writable: false, value: Object.freeze({
    register(adapter) {
      check(object(adapter) && integer(adapter.version) && adapter.version > 0 && adapter.version <= 1e6
        && typeof adapter.snapshot === 'function' && typeof adapter.restore === 'function', '自定义状态适配器无效。');
      check(!customAdapter, '已有自定义状态适配器，请先取消注册。');
      customAdapter = adapter;
      return () => { if (customAdapter === adapter) customAdapter = undefined; };
    },
  }) });
  const report = payload => {
    const now = Date.now();
    if (now - reportWindow > 60_000) { reportWindow = now; reportCount = 0; }
    if (++reportCount > 30) return;
    if (statePort) statePort.postMessage({ event: 'runtime.report', payload });
    else if (reports.length < 20) reports.push(payload);
  };
  const errorName = value => ['Error', 'TypeError', 'RangeError', 'ReferenceError', 'SyntaxError', 'URIError', 'EvalError', 'AggregateError'].includes(value) ? value : 'Error';
  const sourceName = value => typeof value === 'string' ? value.split(/[?#]/)[0].split('/').at(-1).replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 96) : '';
  window.addEventListener('error', event => report({ kind: 'error', name: errorName(event.error?.name), source: sourceName(event.filename), line: event.lineno || 0, column: event.colno || 0 }));
  window.addEventListener('unhandledrejection', event => report({ kind: 'unhandledrejection', name: errorName(event.reason?.name) }));
  if (window.console) for (const level of ['debug', 'info', 'log', 'warn', 'error']) {
    const original = window.console[level];
    if (typeof original !== 'function') continue;
    window.console[level] = function (...args) {
      report({ kind: 'console', level, argumentCount: Math.min(args.length, 100) });
      return original.apply(this, args);
    };
  }
  const uniqueIds = () => {
    const ids = new Map();
    for (const element of document.querySelectorAll('[id]')) {
      if (element.id) ids.set(element.id, (ids.get(element.id) || 0) + 1);
    }
    return ids;
  };
  const keyFor = (element, index, ids, isField) => ({
    id: element.id && ids.get(element.id) === 1 ? element.id : null,
    index,
    tag: element.tagName.toLowerCase(),
    ...(isField ? { type: fieldType(element) } : {}),
  });
  const keyValid = (key, isField) => object(key) && integer(key.index) && key.index < (isField ? MAX_FIELDS : MAX_STATUSES)
    && (key.id === null || typeof key.id === 'string' && key.id.length > 0 && key.id.length <= 1024)
    && typeof key.tag === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(key.tag)
    && (!isField || ['input', 'textarea', 'select'].includes(key.tag) && typeof key.type === 'string'
      && key.type.length <= 64 && !excludedInputTypes.has(key.type));
  const resolveKey = (key, list, ids, isField) => {
    check(keyValid(key, isField));
    const element = key.id !== null ? (ids.get(key.id) === 1 ? document.getElementById(key.id) : null) : list[key.index];
    check(element && list.includes(element) && element.tagName.toLowerCase() === key.tag
      && (!isField || fieldType(element) === key.type), '插件界面结构发生变化，内容已保留在原窗口。');
    return element;
  };

  function snapshot() {
    const elements = fields();
    const messages = statuses();
    check(elements.length <= MAX_FIELDS && messages.length <= MAX_STATUSES, '插件表单过大，无法完整迁移。');
    const ids = uniqueIds();
    const state = {
      version: 1,
      fields: elements.map((element, index) => {
        const saved = {
          key: keyFor(element, index, ids, true),
          value: element.value,
          scroll: { top: Math.max(0, element.scrollTop), left: Math.max(0, element.scrollLeft) },
        };
        if (element.tagName === 'INPUT' && ['checkbox', 'radio'].includes(element.type)) saved.checked = element.checked;
        if (element.tagName === 'SELECT') {
          saved.optionCount = element.options.length;
          saved.selected = [...element.options].flatMap((option, optionIndex) => option.selected ? [{ index: optionIndex, value: option.value }] : []);
        }
        try {
          if (integer(element.selectionStart) && integer(element.selectionEnd)) {
            saved.selection = { start: element.selectionStart, end: element.selectionEnd, direction: element.selectionDirection || 'none' };
          }
        } catch { /* Not every input type exposes a selection. */ }
        return saved;
      }),
      statuses: messages.map((element, index) => ({ key: keyFor(element, index, ids, false), text: element.textContent, error: element.classList.contains('error') })),
      focus: elements.indexOf(document.activeElement) < 0 ? null : elements.indexOf(document.activeElement),
      scroll: { top: Math.max(0, window.scrollY), left: Math.max(0, window.scrollX) },
    };
    validateSize(state);
    return state;
  }

  function restore(state) {
    validateSize(state);
    check(object(state) && state.version === 1 && Array.isArray(state.fields) && state.fields.length <= MAX_FIELDS
      && Array.isArray(state.statuses) && state.statuses.length <= MAX_STATUSES && scrollState(state.scroll)
      && (state.focus === null || integer(state.focus) && state.focus < state.fields.length));
    const elements = fields();
    const messages = statuses();
    const ids = uniqueIds();
    const seen = new Set();
    // Validate every target before applying any value so a bad snapshot cannot partially clear the form.
    const restoredFields = state.fields.map(saved => {
      check(object(saved) && typeof saved.value === 'string' && scrollState(saved.scroll));
      const element = resolveKey(saved.key, elements, ids, true);
      check(!seen.has(element));
      seen.add(element);
      const checkable = element.tagName === 'INPUT' && ['checkbox', 'radio'].includes(element.type);
      check(checkable ? typeof saved.checked === 'boolean' : saved.checked === undefined);
      if (element.tagName === 'SELECT') {
        check(integer(saved.optionCount) && saved.optionCount === element.options.length && Array.isArray(saved.selected)
          && saved.selected.length <= element.options.length && (element.multiple || saved.selected.length <= 1));
        const selectedIndices = new Set();
        for (const option of saved.selected) {
          check(object(option) && integer(option.index) && option.index < element.options.length
            && typeof option.value === 'string' && element.options[option.index].value === option.value && !selectedIndices.has(option.index));
          selectedIndices.add(option.index);
        }
      } else check(saved.selected === undefined && saved.optionCount === undefined);
      if (saved.selection !== undefined) {
        const selection = saved.selection;
        check(element.tagName !== 'SELECT' && object(selection) && integer(selection.start) && integer(selection.end)
          && selection.start <= selection.end && selection.end <= saved.value.length && ['none', 'forward', 'backward'].includes(selection.direction)
          && typeof element.setSelectionRange === 'function' && element.selectionStart !== null);
      }
      return { saved, element };
    });
    const restoredStatuses = state.statuses.map(saved => {
      check(object(saved) && typeof saved.text === 'string' && typeof saved.error === 'boolean');
      const element = resolveKey(saved.key, messages, ids, false);
      check(!seen.has(element));
      seen.add(element);
      return { saved, element };
    });

    for (const { saved, element } of restoredFields) {
      if (element.tagName === 'SELECT') {
        const selected = new Set(saved.selected.map(option => option.index));
        // Clear first: select-one controls may otherwise reselect an earlier option.
        element.selectedIndex = -1;
        for (let index = 0; index < element.options.length; index++) element.options[index].selected = selected.has(index);
      } else element.value = saved.value;
      if (saved.checked !== undefined) element.checked = saved.checked;
      if (saved.selection !== undefined) element.setSelectionRange(saved.selection.start, saved.selection.end, saved.selection.direction);
    }
    for (const { saved, element } of restoredStatuses) {
      element.textContent = saved.text;
      element.classList.toggle('error', saved.error);
    }
    if (state.focus !== null) restoredFields[state.focus].element.focus({ preventScroll: true });
    for (const { saved, element } of restoredFields) {
      element.scrollTop = saved.scroll.top;
      element.scrollLeft = saved.scroll.left;
    }
    window.scrollTo(state.scroll.left, state.scroll.top);
  }

  const afterActivation = () => activated ? Promise.resolve() : new Promise((resolve, reject) => {
    const ready = () => { clearTimeout(timeout); activationWaiters.delete(ready); resolve(); };
    const timeout = setTimeout(() => { activationWaiters.delete(ready); reject(new Error('插件尚未完成激活，无法恢复内容。')); }, 10_000);
    activationWaiters.add(ready);
  });

  window.addEventListener('message', event => {
    if (event.source !== window.parent || !event.data || event.ports.length !== 1) return;
    if (event.data.type === 'qtools:init') {
      event.ports[0].addEventListener('message', message => {
        if (!['qtools.plugin/1', 'qtools.plugin/2', 'qtools.plugin/3'].includes(message.data?.protocol) || message.data.event !== 'host.activate') return;
        // A microtask checkpoint may run between separate event listeners. Wait
        // for the next task so every listener for this activation has finished.
        setTimeout(() => {
          activated = true;
          for (const ready of [...activationWaiters]) ready();
        }, 0);
      });
      event.ports[0].start();
      return;
    }
    if (event.data.type !== 'qtools:state-init' || statePort) return;
    statePort = event.ports[0];
    escapeToHost = event.data.escapeToHost === true;
    for (const payload of reports.splice(0)) statePort.postMessage({ event: 'runtime.report', payload });
    statePort.onmessage = async ({ data }) => {
      if (!object(data) || typeof data.id !== 'string' || !data.id.length || data.id.length > 64) return;
      try {
        if (data.method === 'ready') {
          await afterActivation();
          statePort.postMessage({ id: data.id, ok: true });
        } else if (data.method === 'snapshot') {
          const adapter = customAdapter;
          const state = adapter ? jsonCopy({ version: 2, custom: { version: adapter.version, data: await adapter.snapshot() } }) : snapshot();
          validateSize(state);
          statePort.postMessage({ id: data.id, ok: true, state });
        }
        else if (data.method === 'restore') {
          await afterActivation();
          if (object(data.state) && data.state.version === 2) {
            const state = jsonCopy(data.state);
            const adapter = customAdapter;
            check(object(state.custom) && integer(state.custom.version) && adapter && adapter.version === state.custom.version,
              '自定义状态适配器缺失或版本不匹配，内容已保留在原窗口。');
            await adapter.restore(state.custom.data);
          } else restore(data.state);
          statePort.postMessage({ id: data.id, ok: true });
        } else throw new Error('不支持的插件界面状态操作。');
      } catch (error) {
        statePort.postMessage({ id: data.id, ok: false, error: error && typeof error.message === 'string' ? error.message.slice(0, 512) : '插件界面状态迁移失败。' });
      }
    };
    statePort.start();
  });
})();
