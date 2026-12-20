import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

// Live public GitHub repository discovery, download and installation in an
// isolated real host. No mocked IPC/network; never uses a user profile.
const port = Number(process.env.QTOOLS_DEBUG_PORT || 10348);
const evidenceDirectory = path.resolve(
  process.env.QTOOLS_UI_EVIDENCE_DIR || './.test-data/github-online-' + Date.now(),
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
    }, 180000);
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

const {spawn} = await import('node:child_process');
const {createHash} = await import('node:crypto');
const assert = (await import('node:assert/strict')).default;
const root = path.resolve(evidenceDirectory);
const exe = path.resolve('src-tauri/target/debug/qtools.exe');

const connections=[];
let host;
let hostOut;
const environment={...process.env,QTOOLS_DATA_DIR:path.join(root,'data'),QTOOLS_CACHE_DIR:path.join(root,'cache'),LOCALAPPDATA:path.join(root,'localappdata'),APPDATA:path.join(root,'appdata'),TEMP:path.join(root,'temp'),TMP:path.join(root,'temp'),WEBVIEW2_USER_DATA_FOLDER:path.join(root,'webview'),WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:`--remote-debugging-port=${port} --remote-debugging-address=127.0.0.1`};
for(const key of ['QTOOLS_DATA_DIR','QTOOLS_CACHE_DIR','LOCALAPPDATA','APPDATA','TEMP','WEBVIEW2_USER_DATA_FOLDER'])fs.mkdirSync(environment[key],{recursive:true});
result.startedAt=new Date().toISOString();result.executable=exe;result.exeSha256=createHash('sha256').update(fs.readFileSync(exe)).digest('hex');result.hostPids=[];
const save=()=>fs.writeFileSync(path.join(root,'result.json'),JSON.stringify(result,null,2));
const open=async(t)=>{assert(t,'CDP target missing');const c=await connect(t);connections.push(c);return c};
const invoke=(c,method,args={})=>c.evaluate(`window.__TAURI_INTERNALS__.invoke(${JSON.stringify(method)},${JSON.stringify(args)})`);
const start=async()=>{
 hostOut=fs.openSync(path.join(root,'host-'+result.hostPids.length+'.log'),'a');
 host=spawn(exe,[],{cwd:path.dirname(exe),env:environment,windowsHide:true,stdio:['ignore',hostOut,hostOut]});result.hostPids.push(host.pid);save();
 return waitFor(async()=>{if(host.exitCode!==null)throw Error('host exited '+host.exitCode);const t=(await targets()).find(x=>x.type==='page'&&x.url==='http://tauri.localhost/');if(!t)return false;const c=await open(t);if(await c.evaluate('Boolean(window.__TAURI_INTERNALS__?.invoke)'))return c;return false},'launcher',45000);
};
const stop=async()=>{for(const c of connections.splice(0))c.close();if(host&&host.exitCode===null){execFileSync('taskkill',['/PID',String(host.pid),'/T','/F'],{windowsHide:true});await delay(800)}if(hostOut!==undefined){fs.closeSync(hostOut);hostOut=undefined}};
const repositoryUrl=process.env.QTOOLS_TEST_REPOSITORY || 'https://github.com/luoyu318/qtools-plugins';
result.repositoryUrl=repositoryUrl;
try {
 const {createServer}=await import('node:net');
 for(const address of ['127.0.0.1','::1'])await new Promise((resolve,reject)=>{const server=createServer();server.once('error',reject);server.listen(port,address,()=>server.close(resolve));});
 const launcher=await start();
 assert.deepEqual(await invoke(launcher,'list_plugins'),[]);
 assert.deepEqual(await invoke(launcher,'list_plugin_repositories'),[]);
 await invoke(launcher,'open_settings');
 const settings=await waitFor(async()=>{const t=(await targets()).find(t=>t.type==='page'&&t.url.includes('?settings'));return t&&open(t)},'settings');
 await waitFor(()=>settings.evaluate("Boolean(document.querySelector('.settings-shell'))"),'settings mounted');
 await settings.evaluate(`(()=>{[...document.querySelectorAll('nav button')].find(b=>b.textContent.includes('插件管理')).click()})()`);
 await waitFor(()=>settings.evaluate(`Boolean([...document.querySelectorAll('button')].find(b=>b.textContent.includes('仓库订阅')))`),'repository tab');
 await settings.evaluate(`(()=>{[...document.querySelectorAll('button')].find(b=>b.textContent.includes('仓库订阅')).click()})()`);
 await waitFor(()=>settings.evaluate(`Boolean(document.querySelector('#plugin-repository-address'))`),'repository address');
 await settings.evaluate(`(()=>{const e=document.querySelector('#plugin-repository-address');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,${JSON.stringify(repositoryUrl)});e.dispatchEvent(new Event('input',{bubbles:true}))})()`);
 await settings.evaluate(`document.querySelector('.plugin-repository-form').requestSubmit()`);
 const snapshot=await waitFor(async()=>{const rows=await invoke(launcher,'list_plugin_repositories');return rows.find(r=>r.repository.url===repositoryUrl&&(r.checkedAt||r.lastError))},'online repository scan',180000);
 result.snapshot=snapshot;
 await delay(500);await settings.screenshot('repository-result');
 if(snapshot.lastError)throw Error(snapshot.lastError);
 const candidate=snapshot.plugins.find(c=>c.compatible&&(!c.manifest.backend));assert(candidate,'No compatible UI-only package discovered');
 result.candidate=candidate;
 const args={repositoryUrl,pluginId:candidate.manifest.id,expectedHash:candidate.packageHash};
 result.inspection=await invoke(settings,'inspect_repository_plugin',{...args,jobId:'github-live-inspect'});
 assert.equal(result.inspection.inspected.packageHash,candidate.packageHash);
 result.installed=await invoke(settings,'install_repository_plugin',{...args,grantedPermissions:[],allowDowngrade:false,devReinstall:false,resetData:false,confirmSourceChange:false});
 result.plugins=await invoke(launcher,'list_plugins');result.sources=await invoke(launcher,'list_plugin_sources');
 assert.equal(result.sources[candidate.manifest.id],repositoryUrl);assert(result.plugins.some(p=>p.id===candidate.manifest.id&&p.packageHash===candidate.packageHash));
 const marker=path.join(root,'data','plugins',candidate.manifest.id,'.qtools-package-sha256');assert.equal(fs.readFileSync(marker,'utf8').trim(),candidate.packageHash);
 await settings.screenshot('installed');result.ok=true;
} catch(e){result.error=e.stack;process.exitCode=1;console.error(e)}
finally{await stop();result.completedAt=new Date().toISOString();result.cleanup='Owned isolated host process tree stopped';save();console.log('Evidence: '+root)}
