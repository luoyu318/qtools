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
  let detachToHost = false;
  let developmentConsole = false;
  let restoreWindowFrame = false;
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
    if (restoreWindowFrame && statePort && event.ctrlKey && event.altKey && event.shiftKey
      && event.key === 'F12' && !event.isComposing && !composing && event.keyCode !== 229) {
      event.preventDefault();
      event.stopPropagation();
      statePort.postMessage({ event: 'runtime.restore-window-frame' });
      return;
    }
    if (developmentConsole && statePort && (event.ctrlKey || event.metaKey) && !event.isComposing) {
      const key = event.key.toLowerCase();
      if (key === 'r' || key === 'i' && event.shiftKey) {
        event.preventDefault();
        event.stopPropagation();
        statePort.postMessage({ event: key === 'r' ? 'runtime.development-reload' : 'runtime.development-debug' });
        return;
      }
    }
    if (detachToHost && statePort && event.ctrlKey !== event.metaKey && !event.altKey && !event.shiftKey
      && (event.code === 'KeyD' || event.key.toLowerCase() === 'd')
      && !event.isComposing && !composing && event.keyCode !== 229) {
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) statePort.postMessage({ event: 'runtime.detach' });
      return;
    }
    if (!escapeToHost || !statePort || event.key !== 'Escape' || event.isComposing || composing || event.keyCode === 229) return;
    event.preventDefault();
    event.stopPropagation();
    statePort.postMessage({ event: 'runtime.escape' });
  }, true);

  const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  const devReply = (request, result, error) => {
    window.parent.postMessage({
      type: 'qtools:dev-result',
      requestId: request.requestId,
      generation: request.generation,
      viewId: request.viewId,
      ...(error ? { error: String(error).slice(0, 512) } : { result }),
    }, '*');
  };
  const inspectPage = () => {
    const elements = [...document.querySelectorAll('button, a[href], input:not([type="password"]):not([type="file"]), textarea, select, [role="button"], [role="link"], [role="checkbox"], [role="radio"], [role="switch"], [tabindex]:not([tabindex="-1"])')]
      .filter(element => {
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
      }).slice(0, 500);
    const ids = new Map();
    for (const element of document.querySelectorAll('[id]')) if (element.id) ids.set(element.id, (ids.get(element.id) || 0) + 1);
    const selectorFor = element => {
      if (element.id && ids.get(element.id) === 1) return `#${CSS.escape(element.id)}`;
      const parts = [];
      for (let current = element; current && current !== document.documentElement && parts.length < 6; current = current.parentElement) {
        let part = current.tagName.toLowerCase();
        if (current.id && ids.get(current.id) === 1) { parts.unshift(`#${CSS.escape(current.id)}`); break; }
        const siblings = current.parentElement ? [...current.parentElement.children].filter(item => item.tagName === current.tagName) : [];
        if (siblings.length > 1) part += `:nth-of-type(${siblings.indexOf(current) + 1})`;
        parts.unshift(part);
      }
      return parts.join(' > ');
    };
    return {
      title: document.title.slice(0, 256),
      url: location.pathname.slice(0, 1024),
      elements: elements.map(element => {
        const rect = element.getBoundingClientRect();
        const label = element.getAttribute('aria-label') || element.getAttribute('title') || element.innerText || element.textContent || '';
        return {
          target: selectorFor(element),
          tag: element.tagName.toLowerCase(),
          role: (element.getAttribute('role') || '').slice(0, 64),
          name: label.replace(/\s+/g, ' ').trim().slice(0, 240),
          disabled: Boolean(element.disabled || element.getAttribute('aria-disabled') === 'true'),
          bounds: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
        };
      }),
    };
  };
  const performDevAction = request => {
    const target = typeof request.params?.target === 'string' ? request.params.target : '';
    if (!target || target.length > 512) throw new Error('目标选择器必须是 1 到 512 个字符。');
    let element;
    try { element = document.querySelector(target); } catch { throw new Error('目标 CSS 选择器无效。'); }
    if (!(element instanceof HTMLElement)) throw new Error('没有找到可操作的页面元素。');
    if (request.params.action === 'click') {
      if (element.matches(':disabled, [aria-disabled="true"]')) throw new Error('目标控件当前不可用。');
      element.click();
      return { action: 'click', target };
    }
    if (request.params.action === 'fill') {
      if (!['INPUT', 'TEXTAREA', 'SELECT'].includes(element.tagName)
        || element instanceof HTMLInputElement && ['password', 'file'].includes(element.type.toLowerCase())) {
        throw new Error('fill 只允许普通文本框、文本域或下拉框。');
      }
      const value = request.params.value;
      if (typeof value !== 'string' || value.length > 16_384) throw new Error('填入内容必须是 16 KiB 以内的文本。');
      const prototype = element.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype
        : element.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
      if (!setter) throw new Error('目标控件无法设置文本。');
      setter.call(element, value);
      element.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value }));
      element.dispatchEvent(new Event('change', { bubbles: true }));
      return { action: 'fill', target, characters: value.length };
    }
    if (request.params.action === 'key') {
      const key = request.params.value;
      if (typeof key !== 'string' || !/^[\w -]{1,40}$/.test(key)) throw new Error('按键名称无效。');
      element.focus();
      const init = { key, bubbles: true, cancelable: true };
      element.dispatchEvent(new KeyboardEvent('keydown', init));
      element.dispatchEvent(new KeyboardEvent('keyup', init));
      return { action: 'key', target, key };
    }
    throw new Error('不支持的开发操作。');
  };
  const handleDevMessage = event => {
    const request = event.data;
    if (event.source !== window.parent || event.ports.length !== 0 || !object(request)
      || request.type !== 'qtools:dev-control' || typeof request.requestId !== 'string'
      || !/^[\w-]{1,80}$/.test(request.requestId) || !Number.isSafeInteger(request.generation)
      || typeof request.viewId !== 'string' || request.viewId.length > 160) return;
    try {
      if (request.operation === 'inspect') devReply(request, inspectPage());
      else if (request.operation === 'action') devReply(request, performDevAction(request));
      else devReply(request, null, '不支持的开发界面操作。');
    } catch (error) {
      devReply(request, null, error && typeof error.message === 'string' ? error.message : '开发界面操作失败。');
    }
  };
  window.addEventListener('message', handleDevMessage);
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
  const developmentText = values => {
    const seen = new WeakSet();
    return values.slice(0, 20).map(value => {
      if (typeof value === 'string') return value.slice(0, 4096);
      try {
        if (value && typeof value === 'object' && typeof value.message === 'string' && typeof value.stack === 'string') return value.stack.slice(0, 4096);
        let count = 0;
        return JSON.stringify(value, (_key, item) => {
          if (++count > 100) return '[truncated]';
          if (typeof item === 'bigint') return String(item);
          if (item && typeof item === 'object') {
            if (seen.has(item)) return '[circular]';
            seen.add(item);
          }
          return typeof item === 'string' ? item.slice(0, 4096) : item;
        })?.slice(0, 4096) ?? String(value).slice(0, 4096);
      } catch { return '[unavailable]'; }
    }).join(' ').slice(0, 4096);
  };
  const developmentMessage = values => developmentConsole ? { developmentMessage: developmentText(values) } : {};
  window.addEventListener('error', event => report({ kind: 'error', name: errorName(event.error?.name), source: sourceName(event.filename), line: event.lineno || 0, column: event.colno || 0, ...developmentMessage([event.error || event.message]) }));
  window.addEventListener('unhandledrejection', event => report({ kind: 'unhandledrejection', name: errorName(event.reason?.name), ...developmentMessage([event.reason]) }));
  if (window.console) for (const level of ['debug', 'info', 'log', 'warn', 'error']) {
    const original = window.console[level];
    if (typeof original !== 'function') continue;
    window.console[level] = function (...args) {
      report({ kind: 'console', level, argumentCount: Math.min(args.length, 100), ...developmentMessage(args) });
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
    detachToHost = event.data.detachToHost === true;
    developmentConsole = event.data.developmentConsole === true;
    restoreWindowFrame = event.data.restoreWindowFrame === true;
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
