const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { spawn } = require('node:child_process');
const assert = require('node:assert/strict');

async function main() {
  const browserPath = [
    process.env.QTOOLS_TEST_BROWSER,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  ].filter(Boolean).find(file => fs.existsSync(file));
  assert.ok(browserPath, 'Set QTOOLS_TEST_BROWSER to a Chromium browser executable.');
  const profilePath = fs.mkdtempSync(path.join(os.tmpdir(), 'qtools-preview-'));
  const browser = spawn(browserPath, [
    '--headless=new', '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--disable-popup-blocking', '--remote-debugging-port=0',
    '--user-data-dir=' + profilePath, 'about:blank',
  ], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  let socket;
  try {
    const endpoint = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Browser startup timeout')), 15000);
      browser.once('error', error => { clearTimeout(timeout); reject(error); });
      browser.once('exit', code => { clearTimeout(timeout); reject(new Error('Browser exited ' + code)); });
      browser.stderr.on('data', chunk => {
        const match = String(chunk).match(/DevTools listening on (ws:\/\/\S+)/);
        if (match) { clearTimeout(timeout); resolve(match[1]); }
      });
    });
    socket = new WebSocket(endpoint);
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true });
      socket.addEventListener('error', reject, { once: true });
    });
    let sequence = 0;
    const pending = new Map();
    socket.addEventListener('message', event => {
      const data = JSON.parse(String(event.data));
      if (!data.id) return;
      const callback = pending.get(data.id);
      if (!callback) return;
      pending.delete(data.id);
      clearTimeout(callback.timer);
      if (data.error) callback.reject(new Error(data.error.message));
      else callback.resolve(data.result);
    });
    function call(method, params = {}, sessionId) {
      return new Promise((resolve, reject) => {
        const id = ++sequence;
        const timer = setTimeout(() => { pending.delete(id); reject(new Error('Timeout: ' + method)); }, 10000);
        pending.set(id, { resolve, reject, timer });
        socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      });
    }
    async function evaluate(sessionId, expression) {
      const response = await call('Runtime.evaluate', {
        expression, returnByValue: true, awaitPromise: true, userGesture: true,
      }, sessionId);
      if (response.exceptionDetails) throw new Error(JSON.stringify(response.exceptionDetails));
      return response.result.value;
    }
    async function waitFor(check, message) {
      const start = Date.now();
      while (Date.now() - start < 7000) {
        if (await check()) return;
        await new Promise(resolve => setTimeout(resolve, 80));
      }
      throw new Error(message);
    }
    const url = pathToFileURL(path.resolve(__dirname, '../docs/prototype/index.html')).href;
    const { targetId } = await call('Target.createTarget', { url });
    const { sessionId: mainSession } = await call('Target.attachToTarget', { targetId, flatten: true });
    await call('Page.enable', {}, mainSession);
    await call('Emulation.setDeviceMetricsOverride', {
      width: 1180, height: 900, deviceScaleFactor: 1, mobile: false,
    }, mainSession);
    await waitFor(() => evaluate(mainSession, "typeof render==='function' && document.getElementById('results').children.length>0"), 'Page failed to load');
    assert.equal(await evaluate(mainSession, "document.querySelectorAll('#home-favorites,.favorite,[data-pin]').length"), 0);
    assert.deepEqual(await evaluate(mainSession, "[...document.querySelectorAll('#results [data-open]')].map(item=>item.dataset.open)"), ['code', 'wechat', 'chrome', 'project', 'notepad']);
    const historySize = await evaluate(mainSession, "(()=>{const a=document.querySelector('.result').getBoundingClientRect();return [a.width,a.height];})()");
    assert.ok(Math.abs(historySize[0] - historySize[1]) < 1, JSON.stringify(historySize));
    await evaluate(mainSession, "document.getElementById('query').focus();document.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true}));");
    assert.equal(await evaluate(mainSession, 'selected'), 1);
    await evaluate(mainSession, "document.getElementById('query').value='json';document.getElementById('query').dispatchEvent(new Event('input'));");
    assert.equal(await evaluate(mainSession, "getComputedStyle(document.getElementById('results')).display"), 'grid');
    const searchSize = await evaluate(mainSession, "(()=>{const a=document.querySelector('.result').getBoundingClientRect();return [a.width,a.height];})()");
    assert.ok(Math.abs(historySize[0] - searchSize[0]) < 1 && Math.abs(historySize[1] - searchSize[1]) < 1);
    assert.equal(await evaluate(mainSession, "document.querySelectorAll('.result-subtitle,.result-kind,[data-pin]').length"), 0);
    await evaluate(mainSession, "document.getElementById('query').value='i';document.getElementById('query').dispatchEvent(new Event('input'));document.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true}));");
    assert.equal(await evaluate(mainSession, 'selected'), 6);
    await evaluate(mainSession, "document.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowLeft',bubbles:true}));");
    assert.equal(await evaluate(mainSession, 'selected'), 5);
    await evaluate(mainSession, "document.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true}));document.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowUp',bubbles:true}));");
    assert.equal(await evaluate(mainSession, 'selected'), 0);
    const searchScreenshot = await call('Page.captureScreenshot', { format: 'png' }, mainSession);
    const searchScreenshotPath = path.join(profilePath, 'qtools-search-preview.png');
    fs.writeFileSync(searchScreenshotPath, Buffer.from(searchScreenshot.data, 'base64'));
    await evaluate(mainSession, "document.getElementById('query').value='no-such-entry';document.getElementById('query').dispatchEvent(new Event('input'));");
    assert.equal(await evaluate(mainSession, "!document.getElementById('empty').hidden&&document.getElementById('results').hidden"), true);
    await evaluate(mainSession, "document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));");
    assert.equal(await evaluate(mainSession, "document.getElementById('results').children.length"), 5);
    await evaluate(mainSession, "document.querySelector('[data-open=notepad]').click();showLauncher();");
    assert.equal(await evaluate(mainSession, "document.querySelector('#results [data-open]').dataset.open"), 'notepad');
    assert.equal(await evaluate(mainSession, "document.querySelectorAll('#results [data-open=notepad]').length"), 1);
    await evaluate(mainSession, "openSettings();renderSettings('about');document.getElementById('clear-recent').click();closeSettings();");
    assert.equal(await evaluate(mainSession, "!document.getElementById('empty').hidden&&document.getElementById('results').children.length===0"), true);
    await evaluate(mainSession, "document.getElementById('query').value='json';document.getElementById('query').dispatchEvent(new Event('input'));document.querySelector('[data-open=json]').click();backToSearch();document.getElementById('query').value='';render();");
    assert.deepEqual(await evaluate(mainSession, "[...document.querySelectorAll('#results [data-open]')].map(item=>item.dataset.open)"), ['json']);
    await evaluate(mainSession, "recent=['code','wechat','chrome','project','notepad'];render();document.getElementById('query').focus();");
    const screenshot = await call('Page.captureScreenshot', { format: 'png' }, mainSession);
    const screenshotPath = path.join(profilePath, 'qtools-home-preview.png');
    fs.writeFileSync(screenshotPath, Buffer.from(screenshot.data, 'base64'));
    await call('Emulation.setDeviceMetricsOverride', {
      width: 390, height: 844, deviceScaleFactor: 1, mobile: false,
    }, mainSession);
    assert.equal(await evaluate(mainSession, "getComputedStyle(document.getElementById('results')).gridTemplateColumns.split(/\\s+/).length"), 3);
    assert.equal(await evaluate(mainSession, 'document.documentElement.scrollWidth<=window.innerWidth'), true);
    await evaluate(mainSession, "document.getElementById('query').value='i';document.getElementById('query').dispatchEvent(new Event('input'));document.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true}));");
    assert.equal(await evaluate(mainSession, 'selected'), 3);
    assert.equal(await evaluate(mainSession, 'document.documentElement.scrollWidth<=window.innerWidth'), true);
    await evaluate(mainSession, "document.getElementById('query').value='';render();");
    await call('Emulation.setDeviceMetricsOverride', {
      width: 1180, height: 900, deviceScaleFactor: 1, mobile: false,
    }, mainSession);
    console.log('PASS: history-only homepage, matching square search cards, four-way navigation at desktop/mobile widths, empty states, recent ordering and deduplication.');

    for (const [id, input] of [['json', '{"test":42}'], ['time', '1796169600'], ['calc', '21*2']]) {
      await evaluate(mainSession, `openTool(${JSON.stringify(id)});document.getElementById('tool-input').value=${JSON.stringify(input)};saveDraft();detachTool();`);
      let childTarget;
      await waitFor(async () => {
        const { targetInfos } = await call('Target.getTargets');
        childTarget = targetInfos.find(item => item.type === 'page' && item.url.includes('tool=' + id));
        return Boolean(childTarget);
      }, 'Popup target missing: ' + id);
      const { sessionId: childSession } = await call('Target.attachToTarget', { targetId: childTarget.targetId, flatten: true });
      try {
        await waitFor(() => evaluate(mainSession, `tool===null&&detachedWindows.get(${JSON.stringify(id)})?.ready===true`), 'Detach handshake failed: ' + id);
      } catch (error) {
        console.error('Main state:', await evaluate(mainSession, "({tool,origin:location.origin,messageOrigin,entries:[...detachedWindows.values()].map(e=>({ready:e.ready,closed:e.window.closed}))})"));
        console.error('Child state:', await evaluate(childSession, "({tool,isDetached,origin:location.origin,messageOrigin,opener:!!window.opener,session:windowSession,title:document.title,body:document.getElementById('tool-body').textContent})"));
        throw error;
      }
      assert.equal(await evaluate(childSession, "document.getElementById('tool-input').value"), input);
      assert.equal(await evaluate(childSession, "document.body.classList.contains('detached')"), true);
      await evaluate(mainSession, `activate(${JSON.stringify(id)});`);
      assert.equal(await evaluate(mainSession, 'tool'), null, 'Should focus existing popup');
      const updated = id === 'json' ? '{"changed":true}' : id === 'time' ? '1796169600000' : '6*7';
      await evaluate(childSession, `document.getElementById('tool-input').value=${JSON.stringify(updated)};document.getElementById('tool-input').dispatchEvent(new Event('input'));`);
      await waitFor(() => evaluate(mainSession, `drafts[${JSON.stringify(id)}]===${JSON.stringify(updated)}`), 'Draft synchronization failed');
      await evaluate(mainSession, "setTheme('dark');hideLauncher();");
      await waitFor(() => evaluate(childSession, "document.body.classList.contains('dark')"), 'Detached theme did not update');
      assert.equal(await evaluate(childSession, "document.getElementById('launcher').hidden"), false);
      if (id === 'json') {
        await evaluate(childSession, "document.getElementById('format-json').click();");
        assert.equal(await evaluate(childSession, "JSON.parse(document.getElementById('tool-input').value).changed"), true);
        await evaluate(childSession, "document.getElementById('compact-json').click();");
      } else if (id === 'time') {
        await evaluate(childSession, 'convertTime();');
        assert.equal(await evaluate(childSession, "document.getElementById('time-output').children.length"), 10);
      } else {
        await evaluate(childSession, 'calculate();');
        assert.equal(await evaluate(childSession, "document.getElementById('calc-answer').textContent"), '42');
      }
      await evaluate(mainSession, 'showLauncher();');
      if (id === 'calc') {
        await call('Target.closeTarget', { targetId: childTarget.targetId });
        await waitFor(() => evaluate(mainSession, "!detachedWindows.has('calc')||detachedWindows.get('calc').window.closed"), 'Popup did not close');
        await evaluate(mainSession, "openTool('calc');");
      } else {
        await evaluate(childSession, 'returnToMain();');
        await waitFor(() => evaluate(mainSession, `tool===${JSON.stringify(id)}&&!detachedWindows.has(${JSON.stringify(id)})`), 'Return handshake failed');
      }
      assert.equal(await evaluate(mainSession, "document.getElementById('tool-input').value"), updated);
      await evaluate(mainSession, 'backToSearch();');
      console.log('PASS: ' + id + ' detach, content transfer, singleton focus, draft sync, ' + (id === 'calc' ? 'close and reopen' : 'return to main') + '.');
    }
    await evaluate(mainSession, "openTool('json');window.open=()=>null;detachTool();");
    assert.equal(await evaluate(mainSession, 'tool'), 'json');
    assert.equal(await evaluate(mainSession, "document.getElementById('tool-input').value"), '{"changed":true}');
    assert.equal(await evaluate(mainSession, 'detachedWindows.size'), 0);
    console.log('PASS: blocked popup retains tool and draft.');
    console.log('Screenshot: ' + screenshotPath);
    console.log('Search screenshot: ' + searchScreenshotPath);
    await call('Browser.close');
  } finally {
    if (socket) socket.close();
    browser.kill();
  }
}
main().catch(error => { console.error(error.stack); process.exitCode = 1; });
