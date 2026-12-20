import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

// Real WebView2 + native focus acceptance for internal plugin child windows.
// Runs only an owned host with isolated data, cache and WebView profiles.
// Requires the timer-tool 0.2.2 package (QTOOLS_TIMER_PACKAGE can override).
const port = Number(process.env.QTOOLS_DEBUG_PORT || 10328);
const evidenceDirectory = path.resolve(
  process.env.QTOOLS_UI_EVIDENCE_DIR || './.test-data/internal-window-native-' + Date.now(),
);
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
fs.mkdirSync(evidenceDirectory, { recursive: true });

const result = { port, evidenceDirectory, checks: {} };

async function targets(host = '127.0.0.1') {
  // ::1 端点在窗口增删后可能短暂无响应，fetch 不设超时会无限悬挂
  const response = await fetch(`http://${host}:${port}/json/list`, { signal: AbortSignal.timeout(5000) });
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
  socket.addEventListener('message', (event) => {
    const data = JSON.parse(String(event.data));
    if (!data.id || !pending.has(data.id)) return;
    const item = pending.get(data.id);
    pending.delete(data.id);
    clearTimeout(item.timer);
    if (data.error) item.reject(new Error(data.error.message));
    else item.resolve(data.result);
  });
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`CDP timeout: ${method}`));
    }, 15000);
    pending.set(id, { resolve, reject, timer });
    socket.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression) => {
    const check = await call('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    if (check.exceptionDetails) throw new Error(JSON.stringify(check.exceptionDetails).slice(0, 400));
    return check.result.value;
  };
  await call('Runtime.enable');
  await call('Page.enable');
  const consoleErrors = [];
  socket.addEventListener('message', (event) => {
    const data = JSON.parse(String(event.data));
    if (data.method === 'Runtime.exceptionThrown') {
      consoleErrors.push(`exception: ${JSON.stringify(data.params.exceptionDetails).slice(0, 300)}`);
    }
    if (data.method === 'Log.entryAdded' && data.params.entry.level === 'error') {
      const text = String(data.params.entry.text);
      if (!text.includes("Content-Security-Policy directive 'navigate-to'")) {
        consoleErrors.push(`log: ${text.slice(0, 300)}`);
      }
    }
  });
  await call('Log.enable');
  return {
    target,
    evaluate,
    call,
    consoleErrors,
    close: () => socket.close(),
    screenshot: async (name) => {
      const captured = await call('Page.captureScreenshot', { format: 'png' });
      const file = path.join(evidenceDirectory, `${name}.png`);
      fs.writeFileSync(file, Buffer.from(captured.data, 'base64'));
      return file;
    },
    bringToFront: async () => {
      await call('Page.bringToFront', {});
    },
  };
}

async function waitFor(check, message, timeout = 30000) {
  const started = Date.now();
  let lastError;
  while (Date.now() - started < timeout) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await delay(150);
  }
  throw new Error(`${message}${lastError ? `: ${lastError.message}` : ''}`);
}

function emitClick(frame, selector) {
  return frame.evaluate(`(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    if (!element) throw new Error('Missing element: ${selector}');
    const bounds = element.getBoundingClientRect();
    const options = {
      bubbles: true, cancelable: true, button: 0,
      clientX: bounds.left + bounds.width / 2,
      clientY: bounds.top + bounds.height / 2,
    };
    element.dispatchEvent(new PointerEvent('pointerdown', options));
    element.dispatchEvent(new MouseEvent('mousedown', options));
    element.dispatchEvent(new PointerEvent('pointerup', options));
    element.dispatchEvent(new MouseEvent('mouseup', options));
    element.click();
    return true;
  })()`);
}



const {spawn} = await import('node:child_process');
const {createHash} = await import('node:crypto');
const {DatabaseSync} = await import('node:sqlite');
const assert = (await import('node:assert/strict')).default;
const root = path.resolve(evidenceDirectory);
const exe = path.resolve('src-tauri/target/debug/qtools.exe');
const pkg = path.resolve(process.env.QTOOLS_TIMER_PACKAGE || '../Qtools-Plugins/deliverables/timer-tool-0.2.2.qplugin');
const id = 'dev.qtools.timer-tool';
const connections=[];
let host;
let hostOut;
const environment={...process.env,QTOOLS_DATA_DIR:path.join(root,'data'),QTOOLS_CACHE_DIR:path.join(root,'cache'),LOCALAPPDATA:path.join(root,'localappdata'),APPDATA:path.join(root,'appdata'),TEMP:path.join(root,'temp'),TMP:path.join(root,'temp'),WEBVIEW2_USER_DATA_FOLDER:path.join(root,'webview'),WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:`--remote-debugging-port=${port} --remote-debugging-address=127.0.0.1`};
for(const key of ['QTOOLS_DATA_DIR','QTOOLS_CACHE_DIR','LOCALAPPDATA','APPDATA','TEMP','WEBVIEW2_USER_DATA_FOLDER'])fs.mkdirSync(environment[key],{recursive:true});
result.startedAt=new Date().toISOString();result.executable=exe;result.exeSha256=createHash('sha256').update(fs.readFileSync(exe)).digest('hex');result.packageSha256=createHash('sha256').update(fs.readFileSync(pkg)).digest('hex');result.hostPids=[];
const save=()=>fs.writeFileSync(path.join(root,'result.json'),JSON.stringify(result,null,2));
const open=async(t)=>{assert(t,'CDP target missing');const c=await connect(t);connections.push(c);return c};
const step=async(name,fn)=>{try{result.checks[name]={passed:true,details:await fn()};save();console.log('PASS '+name)}catch(e){result.checks[name]={passed:false,error:String(e)};throw e}};
const invoke=(c,method,args={})=>c.evaluate(`window.__TAURI_INTERNALS__.invoke(${JSON.stringify(method)},${JSON.stringify(args)})`);
const input=(commandId,invocation='shortcut')=>({pluginId:id,commandId,invocation,query:'',context:null});
const start=async()=>{
 hostOut=fs.openSync(path.join(root,'host-'+result.hostPids.length+'.log'),'a');
 host=spawn(exe,[],{cwd:path.dirname(exe),env:environment,windowsHide:true,stdio:['ignore',hostOut,hostOut]});result.hostPids.push(host.pid);save();
 return waitFor(async()=>{if(host.exitCode!==null)throw Error('host exited '+host.exitCode);const t=(await targets()).find(x=>x.type==='page'&&x.url==='http://tauri.localhost/');if(!t)return false;const c=await open(t);if(await c.evaluate('Boolean(window.__TAURI_INTERNALS__?.invoke)'))return c;return false},'launcher',45000);
};
const stop=async()=>{for(const c of connections.splice(0))c.close();if(host&&host.exitCode===null){execFileSync('taskkill',['/PID',String(host.pid),'/T','/F'],{windowsHide:true});await delay(800)}if(hostOut!==undefined){fs.closeSync(hostOut);hostOut=undefined}};
const pairs=async()=>{
 const all=[];for(const endpoint of ['127.0.0.1','[::1]']){try{all.push(...await targets(endpoint))}catch{}}
 const ts=[...new Map(all.map(t=>[t.id,t])).values()];return ts.filter(t=>t.type==='page'&&t.url.includes('pluginSession=')).map(t=>{const sid=new URL(t.url).searchParams.get('pluginSession');return {sid,top:t,frame:ts.find(f=>f.url.includes('/'+sid+'/dist/index.html'))}}).filter(p=>p.frame);
};
try{
 // Never attach the test to a debugger belonging to a pre-existing host.
 const {createServer}=await import('node:net');
 for(const address of ['127.0.0.1','::1'])await new Promise((resolve,reject)=>{const server=createServer();server.once('error',reject);server.listen(port,address,()=>server.close(resolve));});
 let launcher=await start();
 await step('isolated install and running backend',async()=>{
  const packageBase64=fs.readFileSync(pkg).toString('base64');const inspection=await invoke(launcher,'inspect_plugin',{packageBase64});assert.equal(inspection.packageHash,result.packageSha256);
  await invoke(launcher,'install_plugin',{packageBase64,expectedHash:inspection.packageHash,grantedPermissions:[],devReinstall:true,allowDowngrade:false,resetData:false});
  const runtime=await waitFor(async()=>(await invoke(launcher,'list_plugin_runtimes')).find(r=>r.pluginId===id&&r.status==='running'),'backend running');return {runtime,version:'0.2.2'};
 });
 await step('internal shortcut binding rejected, public binding remains usable',async()=>{
  await assert.rejects(invoke(launcher,'set_plugin_shortcut',{pluginId:id,commandId:'compact',shortcut:'Ctrl+Alt+Shift+F11'}),/内部子窗/);
  const bound=await invoke(launcher,'set_plugin_shortcut',{pluginId:id,commandId:'main',shortcut:'Ctrl+Alt+Shift+F12'});assert(bound.some(b=>b.commandId==='main'&&b.active));
  const cleared=await invoke(launcher,'set_plugin_shortcut',{pluginId:id,commandId:'main',shortcut:null});assert(!cleared.some(b=>b.commandId==='main'));return {bound,cleared};
 });
 await step('host cannot spoof shortcut invocation to open internal command',async()=>{
  const errors=[];for(const invocation of ['search','shortcut']){try{await invoke(launcher,'start_plugin_session',{input:input('compact',invocation)});throw Error('unexpected success')}catch(e){assert.match(String(e),/内部子窗/);errors.push(String(e))}}return errors;
 });
 await step('main opens and plugin backend creates separate internal window',async()=>{
  await invoke(launcher,'focus_plugin_window',{pluginId:id,commandId:'main',input:input('main','search')});
  const mp=await waitFor(async()=>(await pairs())[0],'main pair');const main=await open(mp.frame);
  await waitFor(()=>main.evaluate(`Boolean(document.querySelector('button[aria-label="打开浮窗"]'))`),'main UI');await emitClick(main,'button[aria-label="打开浮窗"]');
  const cp=await waitFor(async()=>(await pairs()).find(p=>p.sid!==mp.sid),'child pair');const child=await open(cp.frame);const top=await open(cp.top);const mainTop=await open(mp.top);
  await waitFor(()=>child.evaluate(`Boolean(document.querySelector('.compact-window-card'))`),'child UI');assert.notEqual(mp.sid,cp.sid);
  result.sessions={main:mp.sid,child:cp.sid};globalThis.testWindows={mp,cp,main,child,top,mainTop};return result.sessions;
 });
 const {mp,cp,main,child,top,mainTop}=globalThis.testWindows;
 const state=()=>invoke(top,'get_plugin_window_state',{sessionId:cp.sid});
 await step('repeat plugin open reuses same child session',async()=>{await emitClick(main,'button[aria-label="打开浮窗"]');await delay(700);const windows=await pairs();assert.equal(windows.length,2);assert(windows.some(w=>w.sid===cp.sid));return windows.map(w=>w.sid)});
 await step('pin and unpin reach native window state',async()=>{
  await waitFor(()=>child.evaluate(`Boolean(document.querySelector('button[aria-pressed]:not(:disabled)'))`),'pin enabled');if((await state()).alwaysOnTop){await emitClick(child,'button[aria-label="取消置顶"]');await delay(300)}
  await emitClick(child,'button[aria-label="浮窗置顶"]');await delay(400);const pinned=await state();assert(pinned.alwaysOnTop);assert.equal(await child.evaluate(`document.querySelector('[aria-label="取消置顶"]').getAttribute('aria-pressed')`),'true');
  await emitClick(child,'button[aria-label="取消置顶"]');await delay(400);const unpinned=await state();assert.equal(unpinned.alwaysOnTop,false);return {pinned,unpinned};
 });
 await step('real focus changes drive native opacity',async()=>{
  execFileSync('pwsh',['-NoProfile','-File',path.resolve('scripts/internal-window-focus-fixture.ps1'),'-ProcessId',String(host.pid)],{windowsHide:true});await delay(700);const focused=await state();
  execFileSync('pwsh',['-NoProfile','-File',path.resolve('scripts/internal-window-focus-fixture.ps1'),'-ProcessId',String(host.pid),'-Main'],{windowsHide:true});await delay(700);const blurred=await state();
  execFileSync('pwsh',['-NoProfile','-File',path.resolve('scripts/internal-window-focus-fixture.ps1'),'-ProcessId',String(host.pid)],{windowsHide:true});await delay(700);const refocused=await state();
  assert.equal(focused.opacity,1);assert.equal(blurred.opacity,0.55);assert.equal(refocused.opacity,1);return {focused,blurred,refocused};
 });
 await step('launcher application and command searches omit internal command',async()=>{
  await launcher.evaluate('location.reload()');await waitFor(()=>launcher.evaluate(`Boolean(document.querySelector('.search-input'))`),'search');
  const observations={};for(const q of ['定时提醒','浮窗',':']){await launcher.evaluate(`(()=>{const e=document.querySelector('.search-input');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,${JSON.stringify(q)});e.dispatchEvent(new Event('input',{bubbles:true}))})()`);await delay(700);observations[q]=await launcher.evaluate(`document.body.innerText`);assert(!observations[q].includes('桌面浮窗显示下一条事项'));assert(!await launcher.evaluate(`Boolean(document.querySelector('[data-entry-id="plugin:dev.qtools.timer-tool/compact"]'))`));}
  assert(observations['定时提醒'].includes('定时提醒'));assert(!observations['浮窗'].includes('浮窗'));await launcher.screenshot('launcher-command-search');return observations;
 });
 await top.screenshot('internal-child');await mainTop.screenshot('main-with-child');
 await step('restart drops seeded legacy internal shortcut from registry and database',async()=>{
  await stop();const db=new DatabaseSync(path.join(root,'data','qtools.db'));const seed=[{pluginId:id,commandId:'compact',shortcut:'Ctrl+Alt+Shift+F11'}];db.prepare("INSERT OR REPLACE INTO preferences(key,value) VALUES('plugin-command-shortcuts',?)").run(JSON.stringify(seed));db.close();
  launcher=await start();await waitFor(()=>invoke(launcher,'list_plugin_shortcuts').then(x=>x.length===0),'legacy binding dropped');
  const check=new DatabaseSync(path.join(root,'data','qtools.db'),{readOnly:true});const row=check.prepare("SELECT value FROM preferences WHERE key='plugin-command-shortcuts'").get();check.close();assert.deepEqual(JSON.parse(row.value),[]);
  await assert.rejects(invoke(launcher,'start_plugin_session',{input:input('compact')}),/内部子窗/);return {seed,after:row.value};
 });
 result.ok=true;
}catch(e){result.error=e.stack;process.exitCode=1;console.error(e)}
finally{await stop();result.completedAt=new Date().toISOString();result.cleanup='Only owned isolated host process trees were stopped';save();console.log('Evidence: '+root)}
