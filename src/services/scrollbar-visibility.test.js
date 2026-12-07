import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { Window } from 'happy-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const source = readFileSync(new URL('./scrollbar-visibility.js', import.meta.url), 'utf8');
const attribute = 'data-qtools-scrolling';
const windows = [];

function visibility(html = '') {
  const window = new Window();
  windows.push(window);
  const document = window.document;
  document.body.innerHTML = html;
  // The same script runs as a host import and inside sandboxed plugin pages.
  // Use real DOM event propagation with one controllable browser timer clock.
  vi.spyOn(window, 'setTimeout').mockImplementation((handler, delay, ...args) => setTimeout(handler, delay, ...args));
  vi.spyOn(window, 'clearTimeout').mockImplementation(timer => clearTimeout(timer));
  vm.runInNewContext(source, { window, document });
  return {
    window,
    document,
    scroll: element => element.dispatchEvent(new window.Event('scroll', { bubbles: false })),
  };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
  for (const window of windows.splice(0)) window.happyDOM.abort();
  vi.clearAllTimers();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('shared scrollbar visibility', () => {
  it('starts hidden and never reveals a scrollbar from hover alone', () => {
    const { window, document, scroll } = visibility('<div id="list"></div>');
    const list = document.querySelector('#list');
    const hover = () => {
      for (const type of ['mouseenter', 'mouseover', 'pointerenter', 'pointermove']) {
        list.dispatchEvent(new window.MouseEvent(type, { bubbles: true }));
      }
    };
    expect(document.querySelectorAll(`[${attribute}]`)).toHaveLength(0);
    hover();
    vi.advanceTimersByTime(1000);
    expect(document.querySelectorAll(`[${attribute}]`)).toHaveLength(0);

    scroll(list);
    expect(list.hasAttribute(attribute)).toBe(true);
    vi.advanceTimersByTime(700);
    hover();
    expect(list.hasAttribute(attribute)).toBe(false);
  });

  it('captures a non-bubbling nested scroll and marks only the element that scrolled', () => {
    const { document, scroll } = visibility('<div id="outer"><textarea id="inner"></textarea></div>');
    const outer = document.querySelector('#outer');
    const inner = document.querySelector('#inner');
    let markedBeforeTargetHandler = false;
    inner.addEventListener('scroll', event => {
      markedBeforeTargetHandler = inner.hasAttribute(attribute);
      event.stopPropagation();
    });

    scroll(inner);

    expect(markedBeforeTargetHandler).toBe(true);
    expect(inner.getAttribute(attribute)).toBe('');
    expect(outer.hasAttribute(attribute)).toBe(false);
    expect(document.body.hasAttribute(attribute)).toBe(false);
    expect(document.documentElement.hasAttribute(attribute)).toBe(false);
  });

  it('maps document and root scroll events to the root scrollbar, including a body scrollingElement', () => {
    for (const useBody of [false, true]) {
      const { document, scroll } = visibility('<div id="unrelated"></div>');
      const root = useBody ? document.body : document.documentElement;
      Object.defineProperty(document, 'scrollingElement', { configurable: true, get: () => root });
      for (const target of [document, root]) {
        scroll(target);
        expect(document.documentElement.getAttribute(attribute)).toBe('');
        expect(root.getAttribute(attribute)).toBe('');
        expect(document.querySelector('#unrelated').hasAttribute(attribute)).toBe(false);
        vi.advanceTimersByTime(700);
        expect(document.querySelectorAll(`[${attribute}]`)).toHaveLength(0);
      }
    }
  });

  it('hides exactly 700ms after the latest scroll instead of the first scroll', () => {
    const { document, scroll } = visibility('<div id="list"></div>');
    const list = document.querySelector('#list');
    scroll(list);
    vi.advanceTimersByTime(699);
    expect(list.hasAttribute(attribute)).toBe(true);
    scroll(list);
    vi.advanceTimersByTime(1);
    expect(list.hasAttribute(attribute)).toBe(true);
    vi.advanceTimersByTime(698);
    expect(list.hasAttribute(attribute)).toBe(true);
    vi.advanceTimersByTime(1);
    expect(list.hasAttribute(attribute)).toBe(false);
  });

  it('keeps each scrollport timer independent when nested elements scroll at different times', () => {
    const { document, scroll } = visibility('<div id="outer"><div id="inner"></div></div>');
    const outer = document.querySelector('#outer');
    const inner = document.querySelector('#inner');
    scroll(outer);
    vi.advanceTimersByTime(400);
    scroll(inner);
    expect(outer.hasAttribute(attribute)).toBe(true);
    expect(inner.hasAttribute(attribute)).toBe(true);
    vi.advanceTimersByTime(300);
    expect(outer.hasAttribute(attribute)).toBe(false);
    expect(inner.hasAttribute(attribute)).toBe(true);
    vi.advanceTimersByTime(399);
    expect(inner.hasAttribute(attribute)).toBe(true);
    vi.advanceTimersByTime(1);
    expect(inner.hasAttribute(attribute)).toBe(false);
  });

  it('handles new scrollports without registration and safely clears a removed element', () => {
    const { document, scroll } = visibility('<main id="mount"></main>');
    const mount = document.querySelector('#mount');
    const list = document.createElement('textarea');
    mount.append(list);
    expect(list.hasAttribute(attribute)).toBe(false);

    scroll(list);

    expect(list.getAttribute(attribute)).toBe('');
    expect(mount.hasAttribute(attribute)).toBe(false);
    list.remove();
    expect(() => vi.advanceTimersByTime(700)).not.toThrow();
    expect(list.hasAttribute(attribute)).toBe(false);
  });
});
