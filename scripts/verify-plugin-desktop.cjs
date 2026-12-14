// Exercises the shipped renderer in a real, isolated debug WebView. Coordinates
// go through CDP Input, rather than HTMLElement.click(), so hit-area regressions
// in sandboxed iframes and SVG title-bar icons remain observable.
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const { searchLauncher } = require('./desktop-search.cjs');

const workspace = path.resolve(__dirname, '..');
const executable = process.env.QTOOLS_TEST_EXE || path.join(workspace, 'src-tauri/target/debug/qtools.exe');
const runDirectory = path.join(workspace, '.test-data', 'plugin-desktop-' + Date.now());
const artifacts = path.join(workspace, 'test-artifacts', 'plugin-desktop-' + Date.now());
const port = Number(process.env.QTOOLS_DEBUG_PORT || 9343);
const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
const quote = JSON.stringify;

async function waitFor(check, message, timeout = 20000) {
  const started = Date.now();
  let lastError;
  while (Date.now() - started < timeout) {
    try { const result = await check(); if (result) return result; } catch (error) { lastError = error; }
    await delay(100);
  }
  throw new Error(message + (lastError ? ': ' + lastError.message : ''));
}

async function requireFreePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  await new Promise(resolve => server.close(resolve));
}

async function targets() {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`);
  return response.json();
}

async function connect(target) {
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  let sequence = 0;
  const pending = new Map();
  socket.addEventListener('message', event => {
    const data = JSON.parse(String(event.data));
    if (!data.id || !pending.has(data.id)) return;
    const item = pending.get(data.id); pending.delete(data.id); clearTimeout(item.timer);
    if (data.error) item.reject(new Error(data.error.message)); else item.resolve(data.result);
  });
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('CDP timeout: ' + method)); }, 12000);
    pending.set(id, { resolve, reject, timer }); socket.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression, contextId) => {
    const result = await call('Runtime.evaluate', { expression, ...(contextId ? { contextId } : {}), awaitPromise: true, returnByValue: true, userGesture: true });
    if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
    return result.result.value;
  };
  const page = {
    call, evaluate, children: [], close: () => { page.children.forEach(child => child.close()); socket.close(); }, target,
    invoke: (command, args = {}) => evaluate(`window.__TAURI_INTERNALS__.invoke(${quote(command)},${quote(args)})`),
    screenshot: async name => {
      const result = await call('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(artifacts, name + '.png'), Buffer.from(result.data, 'base64'));
    },
  };
  await call('Page.enable');
  await call('Runtime.enable');
  return page;
}

async function pageMatching(predicate) {
  const target = await waitFor(async () => (await targets()).find(item => item.type === 'page' && predicate(item)), 'Native WebView did not appear');
  return connect(target);
}

async function pluginFrame(page) {
  const source = await page.evaluate('document.querySelector(".plugin-view iframe")?.src');
  const tree = await page.call('Page.getFrameTree');
  const descendants = root => [root, ...(root.childFrames || []).flatMap(descendants)];
  const frame = descendants(tree.frameTree).find(item => /^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]{16}\//.test(item.frame.url));
  if (!frame) {
    // WebView2 runs cross-origin sandboxed frames in their own CDP target.
    const available = await targets();
    const target = available.find(item => item.url === source);
    if (!target) throw new Error('Sandboxed plugin frame missing: ' + JSON.stringify({ tree, source, available }));
    const child = await connect(target);
    page.children.push(child);
    return { evaluate: child.evaluate, sessionId: new URL(source).pathname.split('/')[1] };
  }
  const world = await page.call('Page.createIsolatedWorld', { frameId: frame.frame.id, worldName: 'qtools-native-verification' });
  return {
    evaluate: expression => page.evaluate(expression, world.executionContextId),
    sessionId: new URL(frame.frame.url).pathname.split('/')[1],
  };
}

async function rect(page, selector, frame) {
  const dimensions = await (frame || page).evaluate(`(()=>{const element=document.querySelector(${quote(selector)});if(!element)throw new Error('Element missing: '+${quote(selector)});const r=element.getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height};})()`);
  if (frame) {
    const offset = await rect(page, '.plugin-view iframe');
    dimensions.x += offset.x; dimensions.y += offset.y;
  }
  assert.ok(dimensions.width > 0 && dimensions.height > 0, 'Element has no hit area: ' + selector);
  return dimensions;
}

async function click(page, selector, frame, fractionX = 0.5, fractionY = 0.5) {
  const area = await rect(page, selector, frame);
  const point = { x: area.x + area.width * fractionX, y: area.y + area.height * fractionY };
  await page.call('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
  await page.call('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
  await page.call('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
  await delay(60);
  return point;
}

async function type(page, selector, value, frame) {
  await click(page, selector, frame);
  await page.call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 });
  await page.call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 });
  await page.call('Input.insertText', { text: value });
  assert.equal(await (frame || page).evaluate(`document.querySelector(${quote(selector)}).value`), value, 'Physical text entry missed the input');
}

async function pressEscape(page) {
  for (const type of ['keyDown', 'keyUp']) {
    await page.call('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
  }
}

async function verifyWindowFrame(page, maximized = false) {
  const dimensions = await page.evaluate(`(() => {
    const frame = document.querySelector('.desktop-window-frame');
    if (!frame) return null;
    const bounds = frame.getBoundingClientRect();
    const style = getComputedStyle(frame);
    const content = frame.querySelector('.settings-shell,.plugin-view');
    return { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height,
      viewportWidth: innerWidth, viewportHeight: innerHeight,
      shadow: style.boxShadow, radius: style.borderRadius,
      maximized: frame.classList.contains('is-maximized'),
      contentHeight: content?.getBoundingClientRect().height,
      bodyBackground: getComputedStyle(document.body).backgroundColor };
  })()`);
  assert.ok(dimensions, 'Native window shadow frame is missing');
  assert.equal(dimensions.maximized, maximized, 'Window frame maximized state is stale');
  const inset = maximized ? 0 : 8;
  assert.equal(dimensions.x, inset, 'Wrong horizontal shadow inset');
  assert.equal(dimensions.y, inset, 'Wrong vertical shadow inset');
  assert.ok(Math.abs(dimensions.width - (dimensions.viewportWidth - inset * 2)) <= 1, 'Window frame width exceeds client area');
  assert.ok(Math.abs(dimensions.height - (dimensions.viewportHeight - inset * 2)) <= 1, 'Window frame height exceeds client area');
  assert.ok(Math.abs(dimensions.contentHeight - dimensions.height) <= 2, 'Window content does not fit its shadow frame');
  assert.equal(dimensions.bodyBackground, 'rgba(0, 0, 0, 0)', 'Window inset should remain transparent');
  assert.equal(dimensions.shadow === 'none', maximized, 'Restored windows need a shadow; maximized windows must fill the client area');
  assert.equal(dimensions.radius, maximized ? '0px' : '12px');
  return dimensions;
}

async function verifySettingsAppearance(settings) {
  const original = (await settings.invoke('bootstrap')).preferences;
  const read = () => settings.evaluate(`(() => {
    const style = getComputedStyle(document.documentElement);
    const color = selector => { const element = document.querySelector(selector); return element ? getComputedStyle(element).backgroundColor : null; };
    return {
      theme: document.documentElement.dataset.theme, skin: document.documentElement.dataset.skin,
      accent: style.getPropertyValue('--qtools-accent').trim(),
      sidebar: color('.settings-sidebar nav button.active'),
      skinCard: color('.theme-skin-card.selected'), swatch: color('.accent-swatch.selected'),
      mode: color('[aria-label="界面模式"]'),
      descriptions: [...document.querySelectorAll('.settings-heading p,.setting-description,.appearance-section-heading p')].map(element => getComputedStyle(element).color),
      title: getComputedStyle(document.querySelector('.settings-heading h1')).color,
      skinBorder: getComputedStyle(document.querySelector('.theme-skin-card.selected')).borderTopColor,
    };
  })()`);
  try {
    await click(settings, '.settings-sidebar nav button:nth-child(2)');
    await waitFor(() => settings.evaluate('!!document.querySelector(".theme-skin-card.selected")'), 'Appearance settings did not mount');
    const initial = await read();
    assert.ok(initial.descriptions.length >= 4 && initial.descriptions.every(color => color === 'rgb(75, 75, 75)'), 'Settings descriptions should be deep gray: ' + JSON.stringify(initial));
    assert.equal(initial.title, 'rgb(0, 0, 0)');
    await settings.evaluate('document.querySelector(\'.accent-swatch[aria-label="主题颜色：暖橙"]\').scrollIntoView({block:"center"})');
    await click(settings, '.accent-swatch[aria-label="主题颜色：暖橙"]');
    await waitFor(() => settings.evaluate('document.documentElement.style.getPropertyValue("--qtools-accent").toUpperCase()==="#D97732" && !document.querySelector(".accent-swatch.selected").disabled'), 'Accent color did not propagate after selection');
    const orange = await read();
    assert.equal(orange.skinBorder, 'rgb(217, 119, 50)');
    for (const key of ['sidebar', 'skinCard', 'swatch', 'mode']) assert.notEqual(orange[key], initial[key], 'Selected ' + key + ' background did not follow the accent');
    await settings.evaluate('document.querySelector(".theme-skin-card:nth-child(2)").scrollIntoView({block:"center"})');
    await click(settings, '.theme-skin-card:nth-child(2)');
    await waitFor(() => settings.evaluate('document.documentElement.dataset.skin==="ocean" && !document.querySelector(".theme-skin-card.selected").disabled'), 'Skin selection did not propagate');
    const ocean = await read();
    for (const key of ['sidebar', 'skinCard', 'swatch', 'mode']) assert.notEqual(ocean[key], orange[key], 'Selected ' + key + ' background did not follow the skin');
    await settings.evaluate(`(() => { const select = document.querySelector('[aria-label="界面模式"]'); select.value = 'dark'; select.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await waitFor(() => settings.evaluate('document.documentElement.dataset.theme==="dark" && !document.querySelector(".theme-skin-card.selected").disabled'), 'Dark mode did not propagate');
    const dark = await read();
    for (const key of ['sidebar', 'skinCard', 'swatch', 'mode']) assert.notEqual(dark[key], ocean[key], 'Selected ' + key + ' background did not follow dark mode');
    assert.ok(dark.descriptions.every(color => color !== 'rgb(75, 75, 75)' && color !== dark.title), 'Dark-mode descriptions lost their readable secondary color');
    await settings.screenshot('settings-appearance-dark-orange-ocean');
    console.log('PASS: settings descriptions are deep gray; selected navigation, skin, accent and mode backgrounds follow accent color, skin and light/dark changes.');
    return { initial, orange, ocean, dark };
  } finally {
    await settings.invoke('save_preferences', { preferences: original });
    await waitFor(() => settings.evaluate(`document.documentElement.dataset.theme===(${quote(original.theme)}==='system'?(matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light'):${quote(original.theme)}) && document.documentElement.dataset.skin===${quote(original.skin)} && document.documentElement.style.getPropertyValue('--qtools-accent').toUpperCase()===${quote(original.accentColor.toUpperCase())}`), 'Appearance preferences were not restored');
  }
}

async function verifySettingsScrollLayout(settings) {
  const pages = [
    { title: '通用', ready: '.hotkey-recorder' },
    { title: '主题与外观', ready: '.theme-skin-card' },
    { title: '搜索', ready: '.entry-list > .entry-row' },
    { title: '快捷入口', ready: '.section-actions' },
    { title: '插件管理', ready: '.plugin-manager-workspace .plugin-library-tabs' },
    { title: '数据与关于', ready: '.about-brand' },
  ];
  const original = await settings.evaluate(`({ width: innerWidth, height: innerHeight,
    page: document.querySelector('.settings-sidebar nav button.active')?.textContent.trim() })`);
  const settle = () => settings.evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  const selectPage = async (index) => {
    await click(settings, '.settings-sidebar nav button:nth-child(' + (index + 1) + ')');
    await waitFor(() => settings.evaluate(`document.querySelector('.settings-sidebar nav button.active')?.textContent.trim()===${quote(pages[index].title)} && !!document.querySelector(${quote(pages[index].ready)})`), 'Settings page did not mount: ' + pages[index].title);
    await settle();
  };
  const measure = () => settings.evaluate(`(() => {
    const main = document.querySelector('.settings-main');
    const controls = document.querySelector('.settings-window-controls');
    const drag = document.querySelector('.settings-drag-region');
    const workspace = main.querySelector('.plugin-manager-workspace,.search-settings-workspace');
    const scroller = workspace || main;
    const bounds = element => { const r = element.getBoundingClientRect(); return { x:r.x, y:r.y, width:r.width, height:r.height, bottom:r.bottom, right:r.right }; };
    const controlHits = [...controls.querySelectorAll('button')].map(button => {
      const svg = button.querySelector('svg');
      const hit = element => { if (!element) return false; const r = element.getBoundingClientRect(); return r.width>0 && r.height>0 && document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)?.closest('button')===button; };
      return { label:button.getAttribute('aria-label'), button:hit(button), svg:hit(svg) };
    });
    const badge = document.querySelector('.settings-brand > .badge');
    return { main:bounds(main), controls:bounds(controls), drag:bounds(drag), scroller:bounds(scroller),
      overflow:getComputedStyle(scroller).overflowY, mainOverflow:getComputedStyle(main).overflowY,
      scrollTop:scroller.scrollTop, maxScroll:Math.max(0,scroller.scrollHeight-scroller.clientHeight),
      mainScrollTop:main.scrollTop, mainMaxScroll:Math.max(0,main.scrollHeight-main.clientHeight),
      pluginWorkspace:!!main.querySelector('.plugin-manager-workspace'), searchWorkspace:!!main.querySelector('.search-settings-workspace'),
      searchHeading:[...main.querySelectorAll('.settings-heading h1,.settings-heading p')].map(bounds),
      entryCount:main.querySelectorAll('.entry-list > .entry-row').length,
      badgeSize:getComputedStyle(badge).fontSize, controlHits,
      viewport:{width:innerWidth,height:innerHeight} };
  })()`);
  const checks = [];
  let failure;
  try {
    // The native WebView runs the shipped CSS at both viewport sizes. This is
    // renderer coverage; it does not claim that the HWND itself was resized.
    for (const [width, height] of [[940, 680], [680, 500]]) {
      await settings.call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 0, mobile: false });
      await waitFor(() => settings.evaluate(`innerWidth===${width} && innerHeight===${height}`), 'Settings viewport override did not take effect');
      for (const [index, page] of pages.entries()) {
        await selectPage(index);
        const baseline = await measure();
        const snapshots = [];
        for (const [position, ratio] of [['top', 0], ['middle', 0.5], ['bottom', 1]]) {
          await settings.evaluate(`(() => { const main=document.querySelector('.settings-main'); const scroller=main.querySelector('.plugin-manager-workspace,.search-settings-workspace')||main; scroller.scrollTop=(scroller.scrollHeight-scroller.clientHeight)*${ratio}; })()`);
          await settle();
          const value = await measure();
          const context = page.title + ' at ' + width + 'x' + height + ' / ' + position;
          assert.ok(value.main.width > 0 && value.main.height > 0 && value.scroller.height > 0, 'Settings scroll area collapsed: ' + context);
          assert.ok(value.main.y >= value.controls.bottom + 1.5, 'Settings main enters the window-control strip: ' + context + ' ' + JSON.stringify(value));
          assert.ok(value.scroller.y >= value.controls.bottom + 1.5, 'Settings scroller enters the window-control strip: ' + context);
          const overlapsDrag = value.drag.x < value.scroller.right && value.drag.right > value.scroller.x && value.drag.y < value.scroller.bottom - 0.5 && value.drag.bottom > value.scroller.y + 0.5;
          assert.equal(overlapsDrag, false, 'Drag region covers the settings scroller: ' + context);
          for (const key of ['x', 'y', 'width', 'height']) {
            assert.ok(Math.abs(value.controls[key] - baseline.controls[key]) <= 0.5, 'Window controls moved while scrolling (' + key + '): ' + context);
            assert.ok(Math.abs(value.scroller[key] - baseline.scroller[key]) <= 0.5, 'Scroll viewport moved while scrolling (' + key + '): ' + context);
          }
          assert.equal(value.controlHits.length, 3, 'Settings must retain three window controls: ' + context);
          assert.ok(value.controlHits.every(hit => hit.button && hit.svg), 'A window-control button or SVG is obscured: ' + context + ' ' + JSON.stringify(value.controlHits));
          assert.equal(value.badgeSize, '11px', 'Settings brand badge should use 11px text: ' + context);
          assert.ok(['auto', 'scroll'].includes(value.overflow), 'Expected the production scroll container: ' + context);
          assert.ok(Math.abs(value.scrollTop - value.maxScroll * ratio) <= 1, 'Settings did not reach requested scroll position: ' + context);
          assert.equal(value.pluginWorkspace, page.title === '插件管理', 'Plugin manager must keep its own workspace scroller: ' + context);
          if (value.pluginWorkspace) {
            assert.equal(value.mainOverflow, 'hidden', 'Plugin settings main must not become the scroll container');
            assert.equal(value.mainScrollTop, 0, 'Plugin settings main scrolled outside its workspace');
            assert.ok(value.mainMaxScroll <= 1, 'Plugin workspace overflowed the main layout: ' + context);
          }
          if (page.title === '搜索') {
            assert.equal(value.searchWorkspace, true, 'Search settings must keep their own workspace scroller: ' + context);
            assert.equal(value.mainScrollTop, 0, 'Search settings main scrolled outside its workspace: ' + context);
            assert.equal(value.searchHeading.length, 2, 'Search heading must retain its title and description: ' + context);
            for (const [headingIndex, heading] of value.searchHeading.entries()) {
              for (const key of ['x', 'y', 'width', 'height']) assert.ok(Math.abs(heading[key] - baseline.searchHeading[headingIndex][key]) <= 0.5, 'Search heading moved while scrolling (' + headingIndex + '/' + key + '): ' + context);
            }
            assert.ok(value.entryCount > 0 && value.maxScroll > 0, 'Search scroll coverage needs real indexed app rows: ' + context);
            if (position !== 'top') await settings.screenshot('settings-search-' + width + 'x' + height + '-' + position);
          } else if (width === 680 && position === 'bottom' && ['插件管理', '数据与关于'].includes(page.title)) {
            await settings.screenshot('settings-' + (value.pluginWorkspace ? 'plugins' : 'about') + '-' + width + 'x' + height + '-bottom');
          }
          snapshots.push({ position, ...value });
        }
        checks.push({ page: page.title, width, height, snapshots });
      }
    }
  } catch (error) { failure = error; throw error; }
  finally {
    try {
      await settings.call('Emulation.clearDeviceMetricsOverride');
      await waitFor(() => settings.evaluate(`innerWidth===${original.width} && innerHeight===${original.height}`), 'Settings viewport was not restored');
      const index = pages.findIndex(page => page.title === original.page);
      if (index >= 0) await selectPage(index);
    } catch (error) {
      if (!failure) throw error;
      console.error('Settings scroll verification cleanup failed: ' + error.message);
    }
  }
  console.log('PASS: all six settings pages keep controls and drag area clear at top/middle/bottom; 940x680 and 680x500 use CDP viewport emulation, not native window resizing.');
  return { mode: 'native-webview-cdp-viewport-emulation', checks };
}

async function verifyScrollbarActivity(context, selectors, scrollNames, page, screenshotName) {
  const hoverAttribute = 'data-qtools-scrollbar-hover-test-' + crypto.randomBytes(8).toString('hex');
  const original = await context.evaluate(`(() => {
    const matches = [];
    [...document.styleSheets].forEach((sheet,sheetIndex) => {
      try { [...sheet.cssRules].forEach((rule,ruleIndex) => {
        if (rule.selectorText === '[data-qtools-scrolling]::-webkit-scrollbar-thumb:hover') matches.push({sheetIndex,ruleIndex,
          selector:rule.selectorText,color:rule.style.backgroundColor,priority:rule.style.getPropertyPriority('background')});
      }); } catch {}
    });
    if (matches.length !== 1) throw new Error('Expected one host scrolling-only hover rule, found ' + matches.length);
    return matches[0];
  })()`);
  assert.equal(original.color, 'rgba(135, 144, 162, 0.55)', 'Hover declaration must use the exact translucent color');
  assert.equal(original.priority, 'important', 'Hover declaration must retain its priority');
  const helpers = `
    const entries = Object.entries(${quote(selectors)}).map(([name,selector]) => {
      const element = document.querySelector(selector);
      if (!element) throw new Error('Scrollbar target missing: ' + selector);
      return [name,element];
    });
    const activeEntries = entries.filter(([name]) => ${quote(scrollNames)}.includes(name));
    const snapshot = () => Object.fromEntries(entries.map(([name,element]) => {
      const scrollbar = getComputedStyle(element,'::-webkit-scrollbar');
      return [name,{scrolling:element.hasAttribute('data-qtools-scrolling'),scrollTop:element.scrollTop,scrollLeft:element.scrollLeft,
        style:{width:scrollbar.width,height:scrollbar.height,thumb:getComputedStyle(element,'::-webkit-scrollbar-thumb').backgroundColor,
          track:getComputedStyle(element,'::-webkit-scrollbar-track').backgroundColor,corner:getComputedStyle(element,'::-webkit-scrollbar-corner').backgroundColor,
          button:getComputedStyle(element,'::-webkit-scrollbar-button').display}}];
    }));
    const scroll = () => Object.fromEntries(activeEntries.map(([name,element]) => {
      const maxTop = element.scrollHeight-element.clientHeight, maxLeft = element.scrollWidth-element.clientWidth;
      if (maxTop <= 1) throw new Error('Scrollbar target needs real overflow: ' + name);
      const beforeTop = element.scrollTop;
      element.scrollTop = maxTop * (beforeTop < maxTop/2 ? .75 : .25);
      if (maxLeft > 1) element.scrollLeft = maxLeft * (element.scrollLeft < maxLeft/2 ? .75 : .25);
      return [name,{beforeTop,afterTop:element.scrollTop,afterLeft:element.scrollLeft}];
    }));
    const settle = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  `;
  const read = () => context.evaluate(`(() => { ${helpers} return snapshot(); })()`);
  const thumbColor = (active,hovered) => active ? 'rgba(135, 144, 162, ' + (hovered ? '0.55' : '0.35') + ')' : 'rgba(0, 0, 0, 0)';
  const assertState = (states, activeNames, hovered, label) => {
    for (const [name,state] of Object.entries(states)) {
      const active = activeNames.includes(name);
      assert.equal(state.scrolling, active, 'Wrong scroll activity for ' + name + ' / ' + label);
      assert.deepEqual(state.style, {width:'5px',height:'5px',thumb:thumbColor(active,hovered),
        track:'rgba(0, 0, 0, 0)',corner:'rgba(0, 0, 0, 0)',button:'none'}, 'Wrong scrollbar style for ' + name + ' / ' + label);
    }
  };
  // Allow the production fade transition to finish, retaining exact colors.
  const waitState = (activeNames,hovered,label) => waitFor(async () => {
    const states=await read();
    return Object.entries(states).every(([name,state]) => state.scrolling===activeNames.includes(name) && state.style.thumb===thumbColor(activeNames.includes(name),hovered)) ? states : false;
  }, 'Scrollbars did not reach ' + label);
  const setHover = enabled => context.evaluate(`(() => { ${helpers} for (const [,element] of entries) element[${quote(enabled ? 'setAttribute' : 'removeAttribute')}](${quote(hoverAttribute)}${enabled ? ",''" : ''}); })()`);
  const activate = () => context.evaluate(`(async () => { ${helpers} const movements=scroll(); await settle(); return {movements,elements:snapshot()}; })()`);
  const checks = {mode:'scroll-activity-scoped-hover-rule'};
  try {
    // Keep the production scrolling gate and declarations intact. Replace only
    // :hover's trigger so OOP iframe pointer routing cannot affect CSS checks.
    await context.evaluate(`document.styleSheets[${original.sheetIndex}].cssRules[${original.ruleIndex}].selectorText=${quote('[data-qtools-scrolling][' + hoverAttribute + ']::-webkit-scrollbar-thumb')}`);
    await context.evaluate(`(async () => { ${helpers} await settle(); })()`);
    checks.initial = await waitState([],false,'initial hidden state');
    assertState(checks.initial, [], false, 'initial idle');
    await setHover(true);
    checks.idleHover = await read();
    assertState(checks.idleHover, [], true, 'idle hover stays hidden');
    await setHover(false);
    checks.scrolling = await activate();
    checks.scrolling.elements = await waitState(scrollNames,false,'visible scrolling state');
    assertState(checks.scrolling.elements, scrollNames, false, 'real scrolling');
    for (const [name,movement] of Object.entries(checks.scrolling.movements)) assert.ok(movement.afterTop > 0 && movement.afterTop !== movement.beforeTop, 'Target did not actually scroll: ' + name);
    await activate();
    await setHover(true);
    checks.hover = await waitState(scrollNames,true,'scrolling hover state');
    assertState(checks.hover, scrollNames, true, 'scrolling hover');
    await setHover(false);
    await activate();
    await waitState(scrollNames,false,'visible scrolling state before capture');
    if (page && screenshotName) await page.screenshot(screenshotName);
    // Observe several real position changes in one frame context. Exact idle
    // deadlines and timer independence belong to unit tests, not CDP timing.
    checks.continuation = await context.evaluate(`(async () => { ${helpers}
      const started=performance.now(), samples=[];
      for (let index=0;index<5;index++) {
        const movements=scroll(); await settle();
        samples.push({elapsed:performance.now()-started,movements,elements:snapshot()});
        if (index<4) await new Promise(resolve => setTimeout(resolve,200));
      }
      return samples;
    })()`);
    for (const sample of checks.continuation) {
      assertState(sample.elements, scrollNames, false, 'continued scrolling');
      for (const [name,movement] of Object.entries(sample.movements)) assert.notEqual(movement.afterTop, movement.beforeTop, 'Continued scrolling stopped changing position: ' + name);
    }
    checks.stopped = await waitState([],false,'naturally hidden state after scrolling stops');
    assertState(checks.stopped, [], false, 'stopped scrolling');
    await setHover(true);
    checks.stoppedHover = await read();
    assertState(checks.stoppedHover, [], true, 'hover cannot reveal an idle scrollbar');
    await setHover(false);
    if (page && screenshotName) await page.screenshot(screenshotName + '-idle');
  } finally {
    const restored = await context.evaluate(`(() => {
      document.querySelectorAll(${quote('[' + hoverAttribute + ']')}).forEach(element => element.removeAttribute(${quote(hoverAttribute)}));
      const rule=document.styleSheets[${original.sheetIndex}].cssRules[${original.ruleIndex}];
      rule.selectorText=${quote(original.selector)};
      return {selector:rule.selectorText,scopeRemoved:!document.querySelector(${quote('[' + hoverAttribute + ']')})};
    })()`);
    assert.equal(restored.selector, original.selector, 'Scrollbar check must restore the original hover selector');
    assert.equal(restored.scopeRemoved, true, 'Scrollbar hover test scope must be removed');
  }
  return checks;
}

async function verifyPluginScrollbars(frame, page, screenshotName) {
  const fixtureId = 'qtools-scrollbar-verification-' + crypto.randomBytes(8).toString('hex');
  const original = await frame.evaluate(`(() => {
    const input=document.querySelector('textarea#input');
    if (!input) throw new Error('Plugin scrollbar verification needs textarea#input');
    return {value:input.value,scrollTop:input.scrollTop,scrollLeft:input.scrollLeft,selectionStart:input.selectionStart,
      selectionEnd:input.selectionEnd,selectionDirection:input.selectionDirection,rootTop:document.scrollingElement.scrollTop,rootLeft:document.scrollingElement.scrollLeft,
      injected:!!document.querySelector('style[data-qtools-scrollbars]')};
  })()`);
  assert.equal(original.injected, true, 'Plugin frame must receive the host scrollbar stylesheet');
  try {
    await frame.evaluate(`(() => {
      document.querySelector('textarea#input').value=Array.from({length:100},(_,index) => '滚动条验证 '+index+' '+'Qtools '.repeat(25)).join('\\n');
      const nested=document.createElement('div'); nested.id=${quote(fixtureId)};
      nested.style.cssText='position:fixed;right:12px;bottom:12px;width:160px;height:72px;overflow:scroll;z-index:2147483647;background:white;color:black';
      const content=document.createElement('div'); content.style.cssText='width:640px;height:480px';
      content.textContent='Qtools nested scrollbar verification'; nested.append(content); document.body.append(nested);
    })()`);
    const checks=await verifyScrollbarActivity(frame,{html:'html',textarea:'textarea#input',nested:'#'+fixtureId},['textarea','nested'],page,screenshotName);
    assert.ok(checks.scrolling.movements.nested.afterLeft > 0, 'Nested plugin container must really scroll horizontally');
    console.log('PASS: plugin scrollbars hide while idle, appear only during real scrolling, renew during continued scrolling, and hide again; idle hover stays transparent.');
    return checks;
  } finally {
    const restored=await frame.evaluate(`(() => {
      document.getElementById(${quote(fixtureId)})?.remove();
      const state=${quote(original)},input=document.querySelector('textarea#input');
      input.value=state.value; input.setSelectionRange(state.selectionStart,state.selectionEnd,state.selectionDirection);
      input.scrollTop=state.scrollTop; input.scrollLeft=state.scrollLeft;
      document.scrollingElement.scrollTop=state.rootTop; document.scrollingElement.scrollLeft=state.rootLeft;
      return {value:input.value,fixtureRemoved:!document.getElementById(${quote(fixtureId)})};
    })()`);
    assert.equal(restored.value,original.value,'Scrollbar check must restore plugin input');
    assert.equal(restored.fixtureRemoved,true,'Scrollbar fixture must be removed');
  }
}

async function verifySettingsScrollbarActivity(mainPage, connections) {
  await mainPage.invoke('open_settings');
  const settings=await pageMatching(target => target.url.includes('?settings'));
  connections.push(settings);
  try {
    await waitFor(() => settings.evaluate('!!document.querySelector(".settings-sidebar nav button:nth-child(3)")'),'Settings did not mount for scrollbar check');
    await click(settings,'.settings-sidebar nav button:nth-child(3)');
    await waitFor(() => settings.evaluate('(()=>{const element=document.querySelector(".search-settings-workspace");return !!element && element.scrollHeight>element.clientHeight+1;})()'),'Search settings needs real indexed rows to scroll');
    const checks=await verifyScrollbarActivity(settings,{workspace:'.search-settings-workspace'},['workspace'],settings,'settings-scrollbar');
    console.log('PASS: settings search scrollbar is transparent while idle and hovered, appears during real scrolling, and naturally hides after scrolling stops.');
    return checks;
  } finally {
    await click(settings,'.settings-window-controls [aria-label="关闭"] svg');
    await waitFor(async () => !(await targets()).some(target => target.url.includes('?settings')),'Settings scrollbar test window did not close');
    await mainPage.invoke('show_main');
  }
}

async function verifySettingsUi(mainPage, connections) {
  await mainPage.invoke('open_settings');
  const settings = await pageMatching(target => target.url.includes('?settings'));
  connections.push(settings);
  await waitFor(() => settings.evaluate('!!document.querySelector(".setting-name")'), 'Settings did not mount');
  const appearance = await settings.evaluate(`(() => {
    const titles = [...document.querySelectorAll('.settings-sidebar nav button:not(.active),.setting-name,.settings-heading h1')];
    const menu = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 });
    document.querySelector('.setting-name').dispatchEvent(menu);
    return {
      titleColors: titles.map(element => getComputedStyle(element).color),
      userSelect: getComputedStyle(document.querySelector('#root')).userSelect,
      menuSuppressed: menu.defaultPrevented,
    };
  })()`);
  assert.ok(appearance.titleColors.length > 5, 'Settings titles were not found');
  assert.ok(appearance.titleColors.every(color => color === 'rgb(0, 0, 0)'), 'Settings default titles must be black: ' + JSON.stringify(appearance));
  assert.equal(appearance.userSelect, 'none', 'Settings labels must not be selectable');
  assert.equal(appearance.menuSuppressed, true, 'Settings browser context menu must be suppressed');
  assert.equal(await settings.evaluate('document.querySelectorAll(".window-pin").length'), 0, 'Always-on-top control should be exclusive to independent plugin windows');
  const restoredFrame = await verifyWindowFrame(settings);
  await settings.screenshot('settings-titles');
  const themeChanges = await verifySettingsAppearance(settings);
  const scrollLayout = await verifySettingsScrollLayout(settings);
  await click(settings, '.settings-window-controls [aria-label="最大化"] svg');
  await waitFor(() => settings.evaluate('!!document.querySelector(".desktop-window-frame.is-maximized") && !!document.querySelector("[aria-label=还原]")'), 'Settings frame did not fill the maximized window');
  const maximizedFrame = await verifyWindowFrame(settings, true);
  await settings.screenshot('settings-maximized-frame');
  await click(settings, '.settings-window-controls [aria-label="还原"] svg');
  await waitFor(() => settings.evaluate('!document.querySelector(".desktop-window-frame.is-maximized") && !!document.querySelector("[aria-label=最大化]")'), 'Settings frame did not restore its shadow inset');
  await verifyWindowFrame(settings);
  await click(settings, '.settings-window-controls [aria-label="关闭"] svg');
  await waitFor(async () => !(await targets()).some(target => target.url.includes('?settings')), 'Settings Close did not close its window');
  await mainPage.invoke('show_main');
  console.log('PASS: native Settings titles are black, labels cannot be selected, default context menu is suppressed, and window closes.');
  return { restoredFrame, maximizedFrame, themeChanges, scrollLayout };
}

// Mounting the launcher recognizes live clipboard text and opens the super
// panel; leave that mode the way a user does so history views stay observable
// regardless of the machine's current clipboard content. Recognition lands one
// invoke roundtrip after mount, so let the launcher settle before checking.
async function leaveClipboardContext(page) {
  await delay(1000);
  if (await page.evaluate('document.querySelector(".search-input")?.placeholder === "搜索处理插件…"')) {
    await click(page, '.search-input');
    await page.call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
    await page.call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
  }
  await waitFor(() => page.evaluate('document.querySelector(".app-grid")?.getAttribute("aria-label")==="历史记录"'), 'Launcher did not return to the history view');
}

async function readyPlugin(page) {
  await waitFor(() => page.evaluate('!!document.querySelector(".plugin-view iframe") && !document.querySelector(".plugin-loading")'), 'Plugin did not become ready');
  return pluginFrame(page);
}

async function openBase64(page) {
  await waitFor(() => page.evaluate('!!document.querySelector(".search-input")'), 'Launcher search missing');
  await type(page, '.search-input', 'base64');
  await waitFor(() => page.evaluate('document.querySelector("#search-results")?.getAttribute("aria-busy")==="false" && !![...document.querySelectorAll(".app-card")].find(button=>button.querySelector(".app-name")?.textContent==="Base64 编码")'), 'Installed Base64 command missing from settled search');
  const selector = await page.evaluate('(()=>{const buttons=[...document.querySelectorAll(".app-card")];const index=buttons.findIndex(button=>button.querySelector(".app-name")?.textContent==="Base64 编码");return ".app-grid > li:nth-child("+(index+1)+") .app-card";})()');
  await click(page, selector);
  const frame = await readyPlugin(page);
  assert.equal(await page.evaluate('document.querySelectorAll(".plugin-view.is-embedded .window-controls").length'), 0, 'Embedded plugin must not show independent-window controls');
  assert.deepEqual(await page.evaluate(`(() => { const button=document.querySelector('.plugin-header .detach-button'); return {
    text:button.textContent.trim(), label:button.getAttribute('aria-label'), title:button.title, icons:button.querySelectorAll('svg').length,
  }; })()`), { text: '', label: '独立窗口', title: '独立窗口（Ctrl+D）', icons: 1 }, 'Embedded detach action must remain an accessible icon-only button');
  return frame;
}

async function pressDetachShortcut(page, nativePid) {
  if (nativePid !== undefined) {
    assert.ok(Number.isSafeInteger(nativePid) && nativePid > 0);
    assert.equal(await page.evaluate('document.hasFocus()'), true, 'The test WebView must have focus for native input');
    const source = `Add-Type -AssemblyName System.Windows.Forms
Add-Type @'
using System;
using System.Runtime.InteropServices;
public class QtoolsKeyTarget {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);
}
'@
[uint32]$owner = 0
[void][QtoolsKeyTarget]::GetWindowThreadProcessId([QtoolsKeyTarget]::GetForegroundWindow(), [ref]$owner)
if ($owner -ne ${nativePid}) { throw 'The foreground window does not belong to the test process' }
[System.Windows.Forms.SendKeys]::SendWait('^d')`;
    execFileSync('powershell.exe', ['-NoProfile', '-EncodedCommand', Buffer.from(source, 'utf16le').toString('base64')], { windowsHide: true, stdio: 'pipe' });
    return;
  }
  for (const type of ['keyDown', 'keyUp']) {
    await page.call('Input.dispatchKeyEvent', { type, key: 'd', code: 'KeyD', windowsVirtualKeyCode: 68, nativeVirtualKeyCode: 68, modifiers: 2 });
  }
}

async function verifyDetachShortcut(mainPage, connections, pid) {
  const nativeKeys = process.env.QTOOLS_TEST_NATIVE_KEYS === '1';
  const fields = '[document.querySelector("#input").value,document.querySelector("#output").value]';
  const sessions = {};
  for (const focus of ['input', 'header']) {
    await mainPage.invoke('show_main');
    const frame = await openBase64(mainPage);
    const draft = `Ctrl+D 迁移草稿 ${focus} 🙂`;
    const expected = [draft, Buffer.from(draft).toString('base64')];
    await type(mainPage, '#input', draft, frame);
    await click(mainPage, '#encode', frame);
    assert.deepEqual(await frame.evaluate(fields), expected);
    if (focus === 'input') {
      await click(mainPage, '#input', frame);
      assert.equal(await frame.evaluate('document.activeElement?.id'), 'input');
      assert.equal(await mainPage.evaluate('document.activeElement === document.querySelector(".plugin-view iframe")'), true);
    } else {
      await mainPage.evaluate('document.querySelector(".plugin-header .detach-button").focus()');
      assert.equal(await mainPage.evaluate('document.activeElement.matches(".detach-button")'), true);
    }
    const isDetached = target => target.type === 'page' && target.url.includes('pluginSession=' + frame.sessionId);
    await pressDetachShortcut(mainPage, nativeKeys ? pid : undefined);
    const target = await waitFor(async () => (await targets()).find(isDetached), `Ctrl+D failed to detach with focus on ${focus}`, 8000);
    const detached = await connect(target);
    connections.push(detached);
    const moved = await readyPlugin(detached);
    assert.equal(moved.sessionId, frame.sessionId);
    await waitFor(() => mainPage.evaluate('!!document.querySelector(".search-input") && !document.querySelector(".plugin-view")'), 'Launcher did not return to search');
    assert.deepEqual(await moved.evaluate(fields), expected);
    await click(detached, '#input', moved);
    await pressDetachShortcut(detached);
    await delay(250);
    assert.deepEqual((await targets()).filter(isDetached).map(item => item.id), [target.id]);
    assert.deepEqual(await moved.evaluate(fields), expected);
    await detached.screenshot('ctrl-d-' + focus);
    await click(detached, '[aria-label="关闭"] svg');
    await waitFor(async () => !(await targets()).some(isDetached), 'Independent plugin did not close');
    sessions[focus] = frame.sessionId;
    console.log(`PASS: Ctrl+D from ${focus} preserves the session, text and result in one independent window.`);
  }
  return { nativeKeys, sessions };
}

async function verifyLiveRepository(mainPage, connections) {
  const repositoryUrl = 'https://gitee.com/luoyu318/qtools-plugins';
  await mainPage.invoke('open_settings');
  const settings = await pageMatching(target => target.url.includes('?settings'));
  connections.push(settings);
  const pluginsTab = await waitFor(() => settings.evaluate(`[...document.querySelectorAll('.settings-sidebar nav button')].findIndex(button => button.textContent.trim() === '插件管理') + 1`), 'Plugin settings missing');
  await click(settings, `.settings-sidebar nav button:nth-child(${pluginsTab})`);
  await waitFor(() => settings.evaluate('!!document.querySelector(".plugin-library-tabs")'), 'Plugin manager missing');
  await click(settings, '.plugin-library-tabs button:nth-child(2)');
  await type(settings, '#plugin-repository-address', repositoryUrl);
  const scans = [];
  for (const selector of ['.plugin-repository-address button', '.plugin-repository-actions button:first-child']) {
    await settings.evaluate(`document.querySelector(${quote(selector)}).scrollIntoView({block:'center'})`);
    await click(settings, selector);
    await waitFor(() => settings.evaluate(`!!document.querySelector('.plugin-repository-error, .plugin-repository-status.is-checking, .plugin-repository-form [role="status"]')`), 'Repository check did not start');
    await waitFor(() => settings.evaluate(`!document.querySelector('.plugin-repository-status.is-checking, .plugin-repository-form [role="status"]')`), 'Repository check did not finish', 190000);
    assert.equal(await settings.evaluate(`document.querySelector('.plugin-repository-error, .plugin-repository-warnings')?.textContent || ''`), '');
    const [snapshot] = await settings.invoke('list_plugin_repositories');
    assert.equal(snapshot.repository.url, repositoryUrl);
    assert.ok(snapshot.checkedAt > (scans.at(-1)?.checkedAt ?? 0));
    assert.deepEqual(snapshot.warnings, []);
    assert.ok(snapshot.plugins.length >= 8 && snapshot.plugins.every(plugin => plugin.checksumVerified));
    const versions = Object.fromEntries(snapshot.plugins.map(({ manifest }) => [manifest.id, manifest.version]));
    assert.ok(versions['com.qtools.lan-transfer']);
    assert.equal(await settings.evaluate('document.querySelectorAll(".plugin-repository-candidate").length'), snapshot.plugins.length);
    await settings.screenshot('repository-' + (scans.length + 1));
    scans.push({ checkedAt: snapshot.checkedAt, versions });
    console.log(`PASS: repository check ${scans.length} returned ${snapshot.plugins.length} verified plugins including LAN transfer ${versions['com.qtools.lan-transfer']}.`);
  }
  assert.deepEqual(await mainPage.invoke('list_plugins'), []);
  return scans;
}

function restoreTestWindow(pid, title) {
  assert.ok(Number.isSafeInteger(pid) && pid > 0, 'A test process ID is required to restore a native window');
  assert.ok(typeof title === 'string' && title.length > 0, 'The test plugin command title is required');
  const encodedTitle = Buffer.from(title, 'utf8').toString('base64');
  const source = `Add-Type @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public class QtoolsSmokeWindows {
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc callback, IntPtr lParam);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int length);
  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int command);
}
'@
$expectedTitle = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${encodedTitle}'))
[QtoolsSmokeWindows]::EnumWindows({ param($handle, $data)
  [uint32]$owner = 0
  [void][QtoolsSmokeWindows]::GetWindowThreadProcessId($handle, [ref]$owner)
  if ($owner -eq ${pid}) {
    $title = [System.Text.StringBuilder]::new(256)
    [void][QtoolsSmokeWindows]::GetWindowText($handle, $title, 256)
    if ($title.ToString() -ceq $expectedTitle) { [void][QtoolsSmokeWindows]::ShowWindowAsync($handle, 9) }
  }
  return $true
}, [IntPtr]::Zero) | Out-Null`;
  execFileSync('powershell.exe', ['-NoProfile', '-EncodedCommand', Buffer.from(source, 'utf16le').toString('base64')], { windowsHide: true, stdio: 'pipe' });
}

function focusTestWindow(pid, title) {
  assert.ok(Number.isSafeInteger(pid) && pid > 0, 'A test process ID is required to focus a native window');
  assert.ok(typeof title === 'string' && title.length > 0, 'An exact test window title is required');
  const encodedTitle = Buffer.from(title, 'utf8').toString('base64');
  const source = `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public class QtoolsFocusWindows {
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc callback, IntPtr lParam);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int length);
  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int command);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr SetFocus(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint attach, uint attachTo, bool enabled);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
}
'@
$expectedTitle = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${encodedTitle}'))
$matchedWindows = [System.Collections.Generic.List[IntPtr]]::new()
[QtoolsFocusWindows]::EnumWindows({ param($handle, $data)
  [uint32]$owner = 0
  [void][QtoolsFocusWindows]::GetWindowThreadProcessId($handle, [ref]$owner)
  if ($owner -eq ${pid}) {
    $text = [System.Text.StringBuilder]::new(256)
    [void][QtoolsFocusWindows]::GetWindowText($handle, $text, 256)
    if ($text.ToString() -ceq $expectedTitle) { $matchedWindows.Add($handle) }
  }
  return $true
}, [IntPtr]::Zero) | Out-Null
if ($matchedWindows.Count -ne 1) { throw "Expected exactly one PID-scoped test window, found $($matchedWindows.Count)" }
$target = $matchedWindows[0]
[uint32]$verifiedOwner = 0
$targetThread = [QtoolsFocusWindows]::GetWindowThreadProcessId($target, [ref]$verifiedOwner)
if ($verifiedOwner -ne ${pid}) { throw 'Test window owner changed before focus' }
$callingThread = [QtoolsFocusWindows]::GetCurrentThreadId()
$attached = $false
try {
  # Attach only to the isolated application's own UI thread, never to whatever
  # unrelated application happens to be in the foreground.
  if ($callingThread -ne $targetThread) { $attached = [QtoolsFocusWindows]::AttachThreadInput($callingThread, $targetThread, $true) }
  [void][QtoolsFocusWindows]::ShowWindowAsync($target, 9)
  [void][QtoolsFocusWindows]::BringWindowToTop($target)
  [void][QtoolsFocusWindows]::SetForegroundWindow($target)
  [void][QtoolsFocusWindows]::SetFocus($target)
} finally {
  if ($attached) { [void][QtoolsFocusWindows]::AttachThreadInput($callingThread, $targetThread, $false) }
}
$foreground = [QtoolsFocusWindows]::GetForegroundWindow() -eq $target
if (!$foreground) { throw 'Windows did not foreground the PID-scoped test window' }
@{ pid=${pid}; title=$expectedTitle; hwnd=$target.ToInt64().ToString(); foreground=$foreground } | ConvertTo-Json -Compress`;
  return JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-EncodedCommand', Buffer.from(source, 'utf16le').toString('base64')], { windowsHide: true, encoding: 'utf8', stdio: 'pipe' }));
}

async function verifyEmbeddedVisibility(mainPage, connections, pid, originalPreferences) {
  // Open this auxiliary window before creating the embedded session. The
  // open_settings command intentionally hides main and cannot test blur policy.
  await mainPage.invoke('open_settings');
  const settings = await pageMatching(target => target.url.includes('?settings'));
  connections.push(settings);
  await waitFor(() => settings.evaluate('!!document.querySelector(".settings-shell")'), 'Settings did not mount for the real-focus check');
  const focusSettings = async () => {
    const native = focusTestWindow(pid, 'Qtools 设置');
    await waitFor(async () => await settings.evaluate('document.hasFocus()') && !await mainPage.evaluate('document.hasFocus()'), 'PID-scoped settings focus did not really blur the main WebView');
    return native;
  };
  const showMain = async () => {
    await mainPage.invoke('show_main');
    await waitFor(async () => await mainPage.invoke('plugin:window|is_visible', { label:'main' }) && await mainPage.evaluate('document.hasFocus()'), 'Main window did not become visible and focused');
  };
  const checks = {};
  try {
    await mainPage.invoke('save_preferences', { preferences:{ ...originalPreferences, hideOnBlur:true } });
    await showMain();
    checks.searchInitiallyOnTop = await mainPage.invoke('plugin:window|is_always_on_top', { label:'main' });
    assert.equal(checks.searchInitiallyOnTop, true, 'Ordinary launcher search must keep its original topmost behavior');
    const frame = await openBase64(mainPage);
    const sessionId = frame.sessionId;
    const draft = '内嵌工具失焦后仍保留的草稿 🙂';
    await type(mainPage, '#input', draft, frame);
    await click(mainPage, '#encode', frame);
    const expected = [draft, Buffer.from(draft).toString('base64')];
    assert.deepEqual(await frame.evaluate('[document.querySelector("#input").value,document.querySelector("#output").value]'), expected);
    assert.equal((await mainPage.invoke('get_plugin_session_launch', { sessionId })).activation.sessionId, sessionId, 'Embedded session must still belong to the main window');
    assert.equal(await mainPage.invoke('plugin:window|is_always_on_top', { label:'main' }), false, 'An embedded tool must use normal native window stacking');

    const nativeFocus = await focusSettings();
    // Allow the actual native Focused(false) event to pass through Rust before
    // inspecting visibility; neither DOM blur events nor open_settings is used.
    await delay(250);
    checks.embedded = {
      nativeFocus, mainFocused:await mainPage.evaluate('document.hasFocus()'),
      mainVisible:await mainPage.invoke('plugin:window|is_visible', { label:'main' }), sessionId,
      alwaysOnTop:await mainPage.invoke('plugin:window|is_always_on_top', { label:'main' }),
      sessionIdAfterBlur:(await mainPage.invoke('get_plugin_session_launch', { sessionId })).activation.sessionId,
      values:await frame.evaluate('[document.querySelector("#input").value,document.querySelector("#output").value]'),
    };
    assert.equal(checks.embedded.mainFocused, false, 'Embedded visibility assertion requires a genuinely blurred main WebView');
    assert.equal(checks.embedded.mainVisible, true, 'hideOnBlur must not hide a main-owned embedded plugin');
    assert.equal(checks.embedded.alwaysOnTop, false, 'Blur must not pin the embedded tool above other applications');
    assert.equal(checks.embedded.sessionIdAfterBlur, sessionId, 'Blur ended or replaced the embedded session');
    assert.deepEqual(checks.embedded.values, expected, 'Blur discarded the embedded plugin draft or output');
    assert.equal(await mainPage.evaluate('!!document.querySelector(".plugin-view.is-embedded")'), true, 'Blur unmounted the embedded tool');
    await mainPage.screenshot('embedded-blurred-still-visible');

    await showMain();
    assert.equal(await mainPage.invoke('plugin:window|is_always_on_top', { label:'main' }), false, 'Showing an embedded tool again must not restore launcher topmost mode');
    await click(mainPage, '#input', frame);
    assert.equal(await frame.evaluate('document.activeElement?.id'), 'input', 'Escape must start inside the embedded plugin input');
    await pressEscape(mainPage);
    await waitFor(() => mainPage.evaluate('!document.querySelector(".plugin-view") && !!document.querySelector(".search-input") && document.activeElement===document.querySelector(".search-input")'), 'Explicit Escape did not exit the embedded plugin to search');
    await waitFor(() => mainPage.evaluate(`window.__TAURI_INTERNALS__.invoke("get_plugin_session_launch",{sessionId:${quote(sessionId)}}).then(()=>false,error=>String(error)==="插件会话已结束。")`), 'Explicit Escape left its embedded session active');
    await waitFor(() => mainPage.invoke('plugin:window|is_always_on_top', { label:'main' }), 'Exiting the embedded session did not restore launcher topmost mode');
    checks.escape = { sessionClosed:true, searchFocused:true, mainVisible:await mainPage.invoke('plugin:window|is_visible', { label:'main' }), alwaysOnTop:await mainPage.invoke('plugin:window|is_always_on_top', { label:'main' }) };
    assert.equal(checks.escape.mainVisible, true, 'Explicit Escape must leave launcher search visible');
    await mainPage.screenshot('embedded-explicit-escape-search');

    const searchFocus = await focusSettings();
    await waitFor(async () => !await mainPage.invoke('plugin:window|is_visible', { label:'main' }), 'Normal search must hide on real blur when hideOnBlur is enabled');
    checks.searchHideOnBlurTrue = { nativeFocus:searchFocus, mainFocused:await mainPage.evaluate('document.hasFocus()'), mainVisible:await mainPage.invoke('plugin:window|is_visible', { label:'main' }) };
    assert.equal(checks.searchHideOnBlurTrue.mainFocused, false);
    assert.equal(checks.searchHideOnBlurTrue.mainVisible, false);

    await mainPage.invoke('save_preferences', { preferences:{ ...originalPreferences, hideOnBlur:false } });
    await showMain();
    const retainedFocus = await focusSettings();
    await delay(250);
    checks.searchHideOnBlurFalse = { nativeFocus:retainedFocus, mainFocused:await mainPage.evaluate('document.hasFocus()'), mainVisible:await mainPage.invoke('plugin:window|is_visible', { label:'main' }) };
    assert.equal(checks.searchHideOnBlurFalse.mainFocused, false);
    assert.equal(checks.searchHideOnBlurFalse.mainVisible, true, 'Normal search must stay visible on blur when hideOnBlur is disabled');
    await mainPage.screenshot('search-blurred-hide-disabled');

    await showMain();
    const migratingFrame = await openBase64(mainPage);
    assert.equal(await mainPage.invoke('plugin:window|is_always_on_top', { label:'main' }), false);
    await click(mainPage, '.plugin-header .detach-button svg');
    const detached = await pageMatching(target => target.url.includes('pluginSession=' + migratingFrame.sessionId));
    connections.push(detached);
    await readyPlugin(detached);
    await waitFor(() => mainPage.invoke('plugin:window|is_always_on_top', { label:'main' }), 'Successful detach did not restore search topmost mode');
    checks.detached = { mainOnTop:await mainPage.invoke('plugin:window|is_always_on_top', { label:'main' }), initiallyOnTop:await detached.invoke('plugin:window|is_always_on_top', { label:'plugin-' + migratingFrame.sessionId }) };
    assert.equal(checks.detached.initiallyOnTop, false, 'Main stacking policy must not pin an independent plugin');
    await waitFor(() => detached.evaluate('!!document.querySelector(".window-pin:not(:disabled)")'), 'Independent pin button did not become ready');
    await click(detached, '.window-pin');
    await waitFor(() => detached.invoke('plugin:window|is_always_on_top', { label:'plugin-' + migratingFrame.sessionId }), 'Independent pin button no longer changes its own window');
    await showMain();
    checks.detached.pinnedAfterShowingMain = await detached.invoke('plugin:window|is_always_on_top', { label:'plugin-' + migratingFrame.sessionId });
    assert.equal(checks.detached.pinnedAfterShowingMain, true, 'Main stacking synchronization changed an independent window pin');
    await click(detached, '[aria-label="关闭"] svg');
    await waitFor(async () => !(await targets()).some(target => target.url.includes('pluginSession=' + migratingFrame.sessionId)), 'Independent test window did not close');

    await showMain();
    const revokedFrame = await openBase64(mainPage);
    assert.equal(await mainPage.invoke('plugin:window|is_always_on_top', { label:'main' }), false);
    await mainPage.invoke('set_plugin_enabled', { pluginId:'dev.qtools.base64', enabled:false });
    // Revocation is surfaced in the embedded pane so the user can read the
    // reason and choose "返回搜索"; the native launcher still leaves the
    // embedded normal stacking mode immediately.
    await waitFor(() => mainPage.evaluate('!!document.querySelector(".plugin-view .plugin-failure")'), 'Revoking the embedded plugin did not surface its failure state');
    await waitFor(() => mainPage.invoke('plugin:window|is_always_on_top', { label:'main' }), 'Revocation did not restore search topmost mode');
    checks.revocation = { sessionId:revokedFrame.sessionId, searchOnTop:true };
    await mainPage.invoke('set_plugin_enabled', { pluginId:'dev.qtools.base64', enabled:true });
    console.log('PASS: embedded tools remain visible with normal window stacking on real blur; Escape, detach and revocation restore search topmost mode; independent pin state and both hideOnBlur preferences are preserved.');
    return checks;
  } finally {
    await mainPage.invoke('save_preferences', { preferences:originalPreferences }).catch(() => {});
    if ((await targets()).some(target => target.url.includes('?settings'))) {
      await click(settings, '.settings-window-controls [aria-label="关闭"] svg').catch(() => {});
    }
    await mainPage.invoke('show_main').catch(() => {});
  }
}

async function verifyPluginIcons(mainPage, connections) {
  const { createZip } = await import(pathToFileURL(path.join(workspace, 'tools/qtools-plugin/lib.mjs')).href);
  const pluginId = 'dev.qtools.icon-verification';
  const commandTitle = '图标验收';
  const keyword = 'qtools-icon-verification';
  const card = `[data-plugin-card=${quote(pluginId)}]`;
  const command = `.app-card[aria-label^=${quote(commandTitle + '，')}]`;
  const checks = [];
  const pass = message => { checks.push(message); console.log('PASS: ' + message); };
  // Page assets must use the session HTTP server. Host-side data URL icons do
  // not exercise the resource path used by a plugin's own <img> elements.
  const pageImages = [
    { path: 'dist/page-icon.svg', id: 'page-svg', type: 'image/svg+xml', bytes: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32"><rect width="32" height="32" rx="6" fill="#d86632"/><path d="M8 16h16M16 8v16" stroke="white" stroke-width="3"/></svg>') },
    { path: 'dist/page-icon.png', id: 'page-png', type: 'image/png', bytes: fs.readFileSync(path.join(workspace, 'src/assets/logo/png/32x32.png')) },
  ];
  const pageImageHtml = pageImages.map(image => `<img id="${image.id}" src="./${path.posix.basename(image.path)}" width="32" height="32" alt="${image.id}">`).join('');
  const assertIcon = async (page, selector, expected, description) => {
    await waitFor(() => page.evaluate(`(()=>{const element=document.querySelector(${quote(selector)});if(!element)return false;const image=element.querySelector('img');return ${expected === null ? "!image && !!element.querySelector('svg')" : `!!image && image.getAttribute('src')===${quote(expected)} && image.complete && image.naturalWidth>0`};})()`), description);
  };
  const assertPageImages = async (page, frame) => {
    const entryUrl = await page.evaluate('document.querySelector(".plugin-view iframe").src');
    for (const image of pageImages) {
      const url = new URL(path.posix.basename(image.path), entryUrl).href;
      const response = await fetch(url);
      assert.equal(response.status, 200, `Plugin page image GET failed: ${url}`);
      assert.equal(response.headers.get('content-type'), image.type, `Incorrect image MIME type: ${url}`);
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), image.bytes, `Image bytes changed in transit: ${url}`);
      const head = await fetch(url, { method: 'HEAD' });
      assert.equal(head.status, 200, `Plugin page image HEAD failed: ${url}`);
      assert.equal(head.headers.get('content-type'), image.type);
      assert.equal(head.headers.get('content-length'), String(image.bytes.length));
      assert.equal((await head.arrayBuffer()).byteLength, 0, 'HEAD must not return image bytes');
      await waitFor(() => frame.evaluate(`(()=>{const image=document.getElementById(${quote(image.id)});return !!image && image.currentSrc===${quote(url)} && image.complete && image.naturalWidth>0 && image.naturalHeight>0;})()`), `Plugin page did not decode its relative image: ${url}`);
    }
  };
  const install = async (version, icon, bytes) => {
    const manifest = {
      manifestVersion: 2, id: pluginId, version, name: '图标验收插件', description: 'Local icon display verification fixture.',
      engines: { qtools: '>=0.2.0, <1.0.0' }, entry: 'dist/index.html', ...(icon ? { icon } : {}),
      contributes: { commands: [{ id: 'main', title: commandTitle, keywords: [keyword] }] }, permissions: [],
    };
    const files = [
      { path: 'manifest.json', data: Buffer.from(JSON.stringify(manifest)) },
      { path: 'dist/index.html', data: Buffer.from('<!doctype html><html><head><meta charset="utf-8"><title>Icon fixture</title></head><body><p id="ready">Starting</p>' + pageImageHtml + '<script src="./qtools-sdk.js"></script><script src="./plugin.js"></script></body></html>') },
      { path: 'dist/plugin.js', data: Buffer.from("const qtools=QtoolsPlugin.createQtools({protocol:'qtools.plugin/2'});qtools.ready().then(()=>{document.querySelector('#ready').textContent='ready';});") },
      { path: 'dist/qtools-sdk.js', data: fs.readFileSync(path.join(workspace, 'packages/plugin-sdk/runtime.js')) },
      ...pageImages.map(image => ({ path: image.path, data: image.bytes })),
      ...(icon ? [{ path: icon, data: bytes }] : []),
    ];
    const archive = createZip(files);
    const fixtureDirectory = path.join(runDirectory, 'icon-fixtures');
    fs.mkdirSync(fixtureDirectory, { recursive: true });
    fs.writeFileSync(path.join(fixtureDirectory, version + '.qplugin'), archive);
    const packageBase64 = archive.toString('base64');
    const inspected = await mainPage.invoke('inspect_plugin', { packageBase64 });
    const installed = await mainPage.invoke('install_plugin', { packageBase64, expectedHash: inspected.packageHash, grantedPermissions: [] });
    const listed = (await mainPage.invoke('list_plugins')).find(plugin => plugin.id === pluginId);
    assert.ok(listed, 'Installed icon fixture missing from plugin list');
    assert.equal(installed.icon ?? null, listed.icon ?? null, 'Installation result and installed metadata must use the same image');
    await mainPage.invoke('show_main');
    const indexed = (await searchLauncher(mainPage, keyword)).items.find(entry => entry.target.pluginId === pluginId);
    assert.ok(indexed, 'Installed icon fixture missing from search index');
    assert.equal(indexed.icon ?? null, listed.icon ?? null, 'Search entries must retain the installed plugin icon');
    return listed.icon ?? null;
  };
  const openCommand = async expected => {
    await mainPage.invoke('show_main');
    await type(mainPage, '.search-input', keyword);
    await assertIcon(mainPage, command + ' .app-icon', expected, 'Search result did not display the expected plugin icon');
    await click(mainPage, command);
    const frame = await readyPlugin(mainPage);
    await assertIcon(mainPage, '.plugin-header-icon', expected, 'Embedded title bar did not display the expected plugin icon');
    await assertPageImages(mainPage, frame);
    return frame;
  };

  // Existing packages without an icon remain usable and show the same fallback
  // across the launcher and manager, without reading a manifest-relative URL.
  const base64 = (await mainPage.invoke('list_plugins')).find(plugin => plugin.id === 'dev.qtools.base64');
  assert.equal(base64.icon ?? null, null, 'Legacy package unexpectedly acquired a custom icon');
  await type(mainPage, '.search-input', 'base64');
  await assertIcon(mainPage, '.app-card .app-icon', null, 'Legacy plugin fallback icon missing from search');

  const png = fs.readFileSync(path.join(workspace, 'src/assets/logo/png/32x32.png'));
  const pngIcon = await install('0.1.0', 'dist/icon.png', png);
  assert.match(pngIcon, /^data:image\/png;base64,/);
  let frame = await openCommand(pngIcon);
  await mainPage.screenshot('custom-icon-page-images');
  pass('Plugin iframe decodes relative SVG and PNG images; GET and HEAD preserve their MIME types and bytes.');
  await click(mainPage, '.plugin-header .detach-button svg');
  const detached = await pageMatching(target => target.url.includes('pluginSession=' + frame.sessionId));
  connections.push(detached);
  const detachedFrame = await readyPlugin(detached);
  await assertIcon(detached, '.plugin-header-icon', pngIcon, 'Independent title bar lost the plugin icon');
  await assertPageImages(detached, detachedFrame);
  await detached.screenshot('custom-icon-detached');
  await click(detached, '.plugin-header .detach-button svg');
  frame = await readyPlugin(mainPage);
  await assertIcon(mainPage, '.plugin-header-icon', pngIcon, 'Returning to the main window lost the plugin icon');
  await assertPageImages(mainPage, frame);
  pass('Relative page images remain decoded after detaching the plugin and returning it to the main window.');
  await click(mainPage, '.plugin-header [aria-label="返回搜索"] svg');
  await waitFor(() => mainPage.evaluate('!!document.querySelector(".search-input") && document.querySelector(".app-grid")?.getAttribute("aria-label")==="历史记录"'), 'Launcher did not return to history');
  await assertIcon(mainPage, command + ' .app-icon', pngIcon, 'Recent command did not display the plugin icon');
  await mainPage.screenshot('custom-icon-history');
  pass('PNG icon is preserved through install, search, recent history, embedded launch and window migration.');

  await mainPage.invoke('open_settings');
  const settings = await pageMatching(target => target.url.includes('?settings'));
  connections.push(settings);
  await waitFor(() => settings.evaluate('document.querySelectorAll(".settings-sidebar nav button").length===6'), 'Settings navigation did not mount');
  await click(settings, '.settings-sidebar nav button:nth-child(5)');
  await assertIcon(settings, card + ' .plugin-card-icon', pngIcon, 'Plugin manager card did not display the custom icon');
  await assertIcon(settings, '[data-plugin-card="dev.qtools.base64"] .plugin-card-icon', null, 'Plugin manager legacy fallback is missing');
  await settings.screenshot('custom-icon-plugin-list');
  await click(settings, card);
  await assertIcon(settings, '.plugin-detail-icon', pngIcon, 'Plugin detail did not display the custom icon');
  pass('Installed plugin list and detail render the packaged image; packages without icons retain a fallback.');

  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" viewBox="0 0 48 48"><rect x="2" y="2" width="44" height="44" rx="10" fill="#d86632"/><path d="M13 24h22M24 13v22" stroke="white" stroke-width="5" stroke-linecap="round"/></svg>');
  const svgIcon = await install('0.1.1', 'images/icon.svg', svg);
  assert.match(svgIcon, /^data:image\/svg\+xml;base64,/);
  assert.notEqual(svgIcon, pngIcon);
  await assertIcon(settings, '.plugin-detail-icon', svgIcon, 'Open plugin detail kept a stale icon after upgrade');
  await settings.screenshot('custom-icon-updated-detail');
  await click(settings, '.plugin-detail-back');
  await assertIcon(settings, card + ' .plugin-card-icon', svgIcon, 'Plugin card kept a stale icon after upgrade');
  frame = await openCommand(svgIcon);
  await click(mainPage, '.plugin-header [aria-label="返回搜索"] svg');
  await assertIcon(mainPage, command + ' .app-icon', svgIcon, 'Recent history kept the previous package icon after upgrade');
  pass('A plugin upgrade refreshes its SVG image in an already-open manager and the launcher without restarting.');

  await install('0.1.2', 'dist/icon.png', Buffer.from('not a decodable image'));
  await assertIcon(settings, card + ' .plugin-card-icon', null, 'Malformed plugin icon did not fall back in manager');
  await openCommand(null);
  await click(mainPage, '.plugin-header [aria-label="返回搜索"] svg');
  await assertIcon(mainPage, command + ' .app-icon', null, 'Malformed plugin icon did not fall back in recent history');
  pass('A malformed icon does not prevent installation or launch and uses the default icon.');

  const restoredIcon = await install('0.1.3', 'dist/icon.png', png);
  await assertIcon(settings, card + ' .plugin-card-icon', restoredIcon, 'A valid upgrade did not recover from the fallback');
  await mainPage.call('Page.reload', { ignoreCache: true });
  await waitFor(() => mainPage.evaluate('!!document.querySelector(".search-input")'), 'Launcher did not remount after reload');
  await leaveClipboardContext(mainPage);
  await assertIcon(mainPage, command + ' .app-icon', restoredIcon, 'Installed icon did not survive renderer reload');
  assert.equal((await mainPage.invoke('list_plugins')).find(plugin => plugin.id === pluginId).icon, restoredIcon);
  pass('A later valid image recovers from fallback and persists through renderer reload.');
  return checks;
}

function saveResult(pid, checks) {
  fs.writeFileSync(path.join(artifacts, 'result.json'), JSON.stringify({ executable, executableSha256: crypto.createHash('sha256').update(fs.readFileSync(executable)).digest('hex'), runDirectory, testedAt: new Date().toISOString(), pid, ...checks, passed: true }, null, 2));
}

async function main() {
  assert.ok(fs.existsSync(executable), 'Build the debug desktop application first: ' + executable);
  await requireFreePort();
  fs.mkdirSync(runDirectory, { recursive: true }); fs.mkdirSync(artifacts, { recursive: true });
  const processHandle = spawn(executable, [], {
    cwd: workspace, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      QTOOLS_DATA_DIR: runDirectory,
      QTOOLS_CACHE_DIR: path.join(runDirectory, 'cache'),
      WEBVIEW2_USER_DATA_FOLDER: path.join(runDirectory, 'webview-profile'),
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port} --remote-debugging-address=127.0.0.1`,
    },
  });
  const log = fs.createWriteStream(path.join(artifacts, 'native.log'));
  processHandle.stdout.pipe(log); processHandle.stderr.pipe(log);
  const connections = [];
  let mainPage;
  try {
    mainPage = await pageMatching(target => process.env.QTOOLS_TEST_PRODUCTION === '1'
      ? /^(https?|tauri):\/\//.test(target.url) && !target.url.includes(':1420/') && !target.url.includes('?')
      : target.url.includes(':1420/') && !target.url.includes('?'));
    connections.push(mainPage);
    assert.equal(processHandle.exitCode, null, 'Isolated process exited; refusing to operate another instance');
    await waitFor(() => fs.existsSync(path.join(runDirectory, 'qtools.db')), 'Isolated database was not created');
    await waitFor(() => mainPage.evaluate('!!document.querySelector(".search-input")'), 'Launcher did not mount');
    const bootstrap = await mainPage.invoke('bootstrap');
    await mainPage.invoke('save_preferences', { preferences: { ...bootstrap.preferences, hideOnBlur: false,
      ...(process.env.QTOOLS_TEST_INTERACTIONS_ONLY === '1' ? { theme: 'light' } : {}) } });
    let settingsChecks;
    if (process.env.QTOOLS_TEST_INTERACTIONS_ONLY === '1' && process.env.QTOOLS_TEST_PLUGIN_SCROLLBARS_ONLY !== '1' && process.env.QTOOLS_TEST_EMBEDDED_VISIBILITY_ONLY !== '1') {
      await require('./verify-launcher-layout.cjs').verifyLauncherLayout(mainPage, {
        databasePath: path.join(runDirectory, 'qtools.db'),
      });
      settingsChecks = await verifySettingsUi(mainPage, connections);
    }
    assert.equal((await mainPage.invoke('list_plugins')).length, 0, 'Test database must start without plugins');
    if (process.env.QTOOLS_TEST_LIVE_REPOSITORY_ONLY === '1') {
      const scans = await verifyLiveRepository(mainPage, connections);
      saveResult(processHandle.pid, { scans });
      console.log('Live repository verification passed. Artifacts: ' + artifacts);
      return;
    }
    const packageBase64 = fs.readFileSync(path.join(workspace, 'plugins/base64/base64.qplugin')).toString('base64');
    const inspected = await mainPage.invoke('inspect_plugin', { packageBase64 });
    await mainPage.invoke('install_plugin', { packageBase64, expectedHash: inspected.packageHash, grantedPermissions: ['context.text'] });
    assert.equal((await mainPage.invoke('list_plugins')).length, 1);

    if (process.env.QTOOLS_TEST_DETACH_SHORTCUT_ONLY === '1') {
      const detachShortcut = await verifyDetachShortcut(mainPage, connections, processHandle.pid);
      saveResult(processHandle.pid, { detachShortcut });
      console.log('Native detach shortcut verification passed. Artifacts: ' + artifacts);
      return;
    }

    if (process.env.QTOOLS_TEST_EMBEDDED_VISIBILITY_ONLY === '1') {
      const embeddedVisibility = await verifyEmbeddedVisibility(mainPage, connections, processHandle.pid, bootstrap.preferences);
      saveResult(processHandle.pid, { embeddedVisibilityOnly:true, embeddedVisibility });
      console.log('Native embedded visibility verification passed. Artifacts: ' + artifacts);
      return;
    }

    if (process.env.QTOOLS_TEST_ICONS_ONLY === '1') {
      const iconChecks = await verifyPluginIcons(mainPage, connections);
      saveResult(processHandle.pid, { iconChecks });
      console.log('Native plugin icon verification passed. Artifacts: ' + artifacts);
      return;
    }

    if (process.env.QTOOLS_TEST_PLUGIN_SCROLLBARS_ONLY === '1') {
      const frame = await openBase64(mainPage);
      const draft = '滚动条专项检查保留的内容 🙂';
      await type(mainPage, '#input', draft, frame);
      await click(mainPage, '#encode', frame);
      const expected = [draft, Buffer.from(draft).toString('base64')];
      const embedded = await verifyPluginScrollbars(frame, mainPage, 'embedded-scrollbar');
      assert.deepEqual(await frame.evaluate('[document.querySelector("#input").value,document.querySelector("#output").value]'), expected, 'Embedded scrollbar check changed plugin state');
      const sessionId = frame.sessionId;
      await click(mainPage, '.plugin-header .detach-button svg');
      const detached = await pageMatching(target => target.url.includes('pluginSession=' + sessionId));
      connections.push(detached);
      const detachedFrame = await readyPlugin(detached);
      const independent = await verifyPluginScrollbars(detachedFrame, detached, 'detached-scrollbar');
      assert.deepEqual(await detachedFrame.evaluate('[document.querySelector("#input").value,document.querySelector("#output").value]'), expected, 'Detached scrollbar check or migration changed plugin state');
      await detached.screenshot('detached-preserved');
      await click(detached, '[aria-label="关闭"] svg');
      await waitFor(async () => !(await targets()).some(target => target.url.includes('pluginSession=' + sessionId)), 'Scrollbar test window did not close');
      await waitFor(() => mainPage.evaluate(`window.__TAURI_INTERNALS__.invoke("get_plugin_session_launch",{sessionId:${quote(sessionId)}}).then(()=>false,error=>String(error)==="插件会话已结束。")`), 'Scrollbar test left its plugin session active');
      const settingsScrollbars=await verifySettingsScrollbarActivity(mainPage,connections);
      saveResult(processHandle.pid, { pluginScrollbarsOnly:true, pluginScrollbars:{embedded,detached:independent}, settingsScrollbars, statePreserved:true, sessionClosed:true });
      console.log('Native plugin scrollbar verification passed. Artifacts: ' + artifacts);
      return;
    }

    let frame = await openBase64(mainPage);
    const escapedSessionId = frame.sessionId;
    await type(mainPage, '#input', 'Esc 焦点回归验证 🙂', frame);
    assert.equal(await frame.evaluate('document.activeElement?.id'), 'input', 'Escape regression must start with focus inside the plugin frame');
    await pressEscape(mainPage);
    await waitFor(() => mainPage.evaluate('!document.querySelector(".plugin-view") && !!document.querySelector(".search-input") && document.activeElement===document.querySelector(".search-input")'), 'Physical Escape inside the plugin did not return focus to launcher search');
    await waitFor(() => mainPage.evaluate(`window.__TAURI_INTERNALS__.invoke("get_plugin_session_launch",{sessionId:${quote(escapedSessionId)}}).then(()=>false,error=>String(error)==="插件会话已结束。")`), 'Escape returned to search without ending the embedded plugin session');
    assert.equal(await mainPage.invoke('plugin:window|is_visible', { label: 'main' }), true, 'Escape from a plugin must keep launcher search visible');
    await mainPage.screenshot('embedded-escape-search');
    console.log('PASS: physical Escape from a focused plugin input ends its session and returns focus to visible launcher search.');
    frame = await openBase64(mainPage);
    const v1Capabilities = await mainPage.invoke('plugin_request', { sessionId: frame.sessionId, requestId: '1', method: 'plugin.capabilities', params: {} });
    assert.equal(v1Capabilities.protocol, 'qtools.plugin/1');
    assert.equal(v1Capabilities.limits.requestsPerMinute, 60);
    assert.ok(v1Capabilities.methods.includes('clipboard.readText'));
    assert.ok(!v1Capabilities.methods.includes('network.request'));
    console.log('PASS: installed manifest v1 retains protocol qtools.plugin/1 and reports only v1 capabilities.');
    const injected = await frame.evaluate('[...document.scripts].some(script=>script.src.endsWith("/__qtools_state_bridge__.js"))');
    assert.equal(injected, true, 'Already installed plugin must receive the host state bridge');
    const points = [[0.5, 0.5], [0.25, 0.25], [0.75, 0.75], [0.25, 0.75], [0.75, 0.25]];
    for (const [x, y] of points) {
      const sample = `坐标点击 ${x},${y} Qtools`;
      const encoded = Buffer.from(sample).toString('base64');
      await type(mainPage, '#input', sample, frame);
      await click(mainPage, '#encode', frame, x, y);
      await waitFor(async () => await frame.evaluate('document.querySelector("#output").value') === encoded, `Encode missed at ${x},${y}`);
      await type(mainPage, '#input', encoded, frame);
      await click(mainPage, '#decode', frame, x, y);
      await waitFor(async () => await frame.evaluate('document.querySelector("#output").value') === sample, `Decode missed at ${x},${y}`);
      await click(mainPage, '#clear', frame, x, y);
      assert.deepEqual(await frame.evaluate('[document.querySelector("#input").value, document.querySelector("#output").value]'), ['', ''], `Clear missed at ${x},${y}`);
    }
    console.log('PASS: embedded by default; physical encode/decode/clear clicks at center and all four quadrants.');
    const embeddedScrollbars = await verifyPluginScrollbars(frame, mainPage, 'embedded-scrollbar');
    await mainPage.screenshot('embedded-buttons');

    const draft = '原生窗口迁移时保留的输入🙂';
    await type(mainPage, '#input', draft, frame);
    await click(mainPage, '#encode', frame);
    const output = Buffer.from(draft).toString('base64');
    assert.equal(await frame.evaluate('document.querySelector("#output").value'), output);
    const sessionId = frame.sessionId;
    await click(mainPage, '.plugin-header .detach-button svg');
    let detached = await pageMatching(target => target.url.includes('pluginSession=' + sessionId)); connections.push(detached);
    let detachedFrame = await readyPlugin(detached);
    assert.deepEqual(await detachedFrame.evaluate('[document.querySelector("#input").value, document.querySelector("#output").value]'), [draft, output]);
    await waitFor(() => mainPage.evaluate('!!document.querySelector(".search-input")'), 'Source did not return to search after detach');
    assert.equal(await detached.evaluate('document.querySelectorAll(".window-controls button").length'), 4);
    await waitFor(() => detached.evaluate('document.querySelector(".window-pin")?.getAttribute("aria-pressed")==="false" && !document.querySelector(".window-pin").disabled'), 'Independent pin control did not load the native state');
    const restoredFrame = await verifyWindowFrame(detached);
    const detachedScrollbars = await verifyPluginScrollbars(detachedFrame, detached, 'detached-scrollbar');
    await detached.screenshot('detached-preserved');

    await click(detached, '#input', detachedFrame);
    assert.equal(await detachedFrame.evaluate('document.activeElement?.id'), 'input', 'Detached Escape regression must start with focus inside the plugin');
    await pressEscape(detached);
    await delay(150);
    assert.ok((await targets()).some(target => target.url.includes('pluginSession=' + sessionId)), 'Escape closed the independent plugin window');
    assert.equal((await detached.invoke('get_plugin_session_launch', { sessionId })).activation.sessionId, sessionId, 'Escape ended the independent plugin session');
    assert.deepEqual(await detachedFrame.evaluate('[document.querySelector("#input").value, document.querySelector("#output").value]'), [draft, output], 'Escape changed independent plugin contents');
    console.log('PASS: physical Escape from a focused independent plugin input preserves its window, session and contents.');

    const label = 'plugin-' + sessionId;
    const launcherTop = await mainPage.invoke('plugin:window|is_always_on_top', { label: 'main' });
    assert.equal(await detached.invoke('plugin:window|is_always_on_top', { label }), false, 'New independent windows should not start pinned');
    await click(detached, '.window-pin svg');
    await waitFor(() => detached.invoke('plugin:window|is_always_on_top', { label }), 'Pin SVG did not make the independent window always on top');
    await waitFor(() => detached.evaluate('document.querySelector(".window-pin").getAttribute("aria-pressed")==="true" && document.querySelector(".window-pin").title==="取消置顶"'), 'Pin icon did not reflect native always-on-top state');
    assert.equal(await mainPage.invoke('plugin:window|is_always_on_top', { label: 'main' }), launcherTop, 'Pinning a plugin changed the launcher always-on-top state');
    await detached.screenshot('detached-pinned-shadow');
    await click(detached, '[aria-label="最大化"] svg');
    await waitFor(() => detached.invoke('plugin:window|is_maximized', { label }), 'Clicking maximize SVG did not maximize');
    await waitFor(() => detached.evaluate('!!document.querySelector("[aria-label=还原]")'), 'Restore icon did not update');
    await waitFor(() => detached.evaluate('!!document.querySelector(".desktop-window-frame.is-maximized")'), 'Independent frame did not fill the maximized window');
    const maximizedFrame = await verifyWindowFrame(detached, true);
    await click(detached, '[aria-label="还原"] svg');
    await waitFor(async () => !await detached.invoke('plugin:window|is_maximized', { label }), 'Clicking restore SVG did not restore');
    await waitFor(() => detached.evaluate('!document.querySelector(".desktop-window-frame.is-maximized")'), 'Independent frame did not restore its shadow inset');
    await verifyWindowFrame(detached);
    assert.equal(await detached.invoke('plugin:window|is_always_on_top', { label }), true, 'Maximize/restore lost the pinned state');
    await click(detached, '.window-pin svg');
    await waitFor(async () => !await detached.invoke('plugin:window|is_always_on_top', { label }), 'Unpin SVG did not clear the native always-on-top state');
    await waitFor(() => detached.evaluate('document.querySelector(".window-pin").getAttribute("aria-pressed")==="false" && document.querySelector(".window-pin").title==="置顶"'), 'Unpin icon did not reflect native always-on-top state');
    console.log('PASS: physical pin/unpin SVG clicks change only the independent window; its shadow frame follows maximize/restore and the pinned state persists.');
    await click(detached, '[aria-label="最小化"] svg');
    await waitFor(() => detached.invoke('plugin:window|is_minimized', { label }), 'Clicking minimize SVG did not minimize');
    restoreTestWindow(processHandle.pid, await detached.evaluate('document.querySelector(".plugin-header strong").textContent'));
    await waitFor(async () => !await detached.invoke('plugin:window|is_minimized', { label }), 'Could not restore only the test window');
    console.log('PASS: SVG centers for independent-window maximize, restore and minimize.');

    // The interaction checks also run against builds whose independent windows
    // have no attach action. Leave the legacy attach/icon coverage below intact.
    if (process.env.QTOOLS_TEST_INTERACTIONS_ONLY === '1') {
      await click(detached, '[aria-label="关闭"] svg');
      await waitFor(async () => !(await targets()).some(target => target.url.includes('pluginSession=' + sessionId)), 'Clicking close SVG did not close the independent window');
      await mainPage.invoke('show_main');
      await waitFor(() => mainPage.evaluate('!!document.querySelector(".search-input")'), 'Launcher missing after independent close');
      await waitFor(() => mainPage.evaluate(`window.__TAURI_INTERNALS__.invoke("get_plugin_session_launch",{sessionId:${quote(sessionId)}}).then(()=>false,error=>String(error)==="插件会话已结束。")`), 'Independent Close left its plugin session active');
      console.log('PASS: independent Close SVG closes its window and ends the session; launcher opens again.');
      saveResult(processHandle.pid, { points, escapedSessionId, detachedSessionId: sessionId, interactionsOnly: true, embeddedEscape: true, detachedEscape: true, alwaysOnTop: true, windowFrames: { restoredFrame, maximizedFrame }, settingsChecks, pluginScrollbars: { embedded:embeddedScrollbars, detached:detachedScrollbars } });
      console.log('Native plugin interaction verification passed. Artifacts: ' + artifacts);
      return;
    }

    await click(detached, '.plugin-header .detach-button svg');
    frame = await readyPlugin(mainPage);
    assert.equal(frame.sessionId, sessionId, 'Attach must preserve the session identity');
    assert.deepEqual(await frame.evaluate('[document.querySelector("#input").value, document.querySelector("#output").value]'), [draft, output]);
    await waitFor(async () => !(await targets()).some(target => target.url.includes('pluginSession=' + sessionId)), 'Independent window survived attach');
    await mainPage.screenshot('reattached-preserved');
    await click(mainPage, '.plugin-header [aria-label="返回搜索"] svg');
    await waitFor(() => mainPage.evaluate('!!document.querySelector(".search-input")'), 'Back SVG click was intercepted');
    console.log('PASS: physical detach/attach SVG clicks preserve input and output; embedded Back SVG works.');

    frame = await openBase64(mainPage);
    const closeSession = frame.sessionId;
    await click(mainPage, '.plugin-header .detach-button svg');
    detached = await pageMatching(target => target.url.includes('pluginSession=' + closeSession)); connections.push(detached);
    detachedFrame = await readyPlugin(detached);
    assert.ok(detachedFrame);
    await click(detached, '[aria-label="关闭"] svg');
    await waitFor(async () => !(await targets()).some(target => target.url.includes('pluginSession=' + closeSession)), 'Clicking close SVG did not close the window');
    await waitFor(() => mainPage.evaluate('!!document.querySelector(".search-input")'), 'Launcher missing after independent close');
    console.log('PASS: independent Close SVG center closes the plugin and returns to launcher.');
    const iconChecks = await verifyPluginIcons(mainPage, connections);
    saveResult(processHandle.pid, { points, iconChecks });
    console.log('Native plugin verification passed. Artifacts: ' + artifacts);
  } catch (error) {
    for (let index = 0; index < connections.length; index++) await connections[index].screenshot('failure-' + index).catch(() => {});
    fs.writeFileSync(path.join(artifacts, 'failure.txt'), error.stack);
    throw error;
  } finally {
    if (mainPage && processHandle.exitCode === null) await mainPage.invoke('quit').catch(() => {});
    await delay(300);
    connections.forEach(page => page.close());
    if (processHandle.exitCode === null) processHandle.kill();
    log.end();
  }
}

main().catch(error => { console.error(error.stack); process.exitCode = 1; });
