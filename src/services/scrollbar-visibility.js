// Shared by the host and sandboxed plugins. Observe scrolling without changing
// their content, overflow, input handling or reserved scrollbar space.
(() => {
  'use strict';
  const attribute = 'data-qtools-scrolling';
  const timers = new WeakMap();
  const showWhileScrolling = element => {
    if (!element) return;
    const pending = timers.get(element);
    if (pending !== undefined) window.clearTimeout(pending);
    element.setAttribute(attribute, '');
    timers.set(element, window.setTimeout(() => {
      element.removeAttribute(attribute);
      timers.delete(element);
    }, 700));
  };

  // Scroll does not bubble. Capture also covers textareas and scrollports that
  // a plugin adds later, without attaching handlers to each individual element.
  document.addEventListener('scroll', event => {
    const target = event.target;
    if (target === document || target === document.scrollingElement) {
      showWhileScrolling(document.documentElement);
      if (document.scrollingElement !== document.documentElement) {
        showWhileScrolling(document.scrollingElement);
      }
    } else if (target?.nodeType === 1) {
      showWhileScrolling(target);
    }
  }, { capture: true, passive: true });
})();
