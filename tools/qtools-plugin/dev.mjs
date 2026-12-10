import http from 'node:http';
import path from 'node:path';
import { pack, readProject } from './lib.mjs';

const resourceTypes = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
  ['.webp', 'image/webp'],
  ['.ico', 'image/x-icon'],
  ['.bmp', 'image/bmp'],
  ['.avif', 'image/avif'],
]);

const previewHtml = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>Qtools plugin developer preview</title><style>body{font:14px system-ui;margin:16px;background:#f5f6f9;color:#18202b}header{display:flex;gap:8px;align-items:center;flex-wrap:wrap}input{padding:8px;flex:1}button,select{padding:8px}p{margin:8px 0}iframe{width:100%;height:70vh;border:1px solid #ccd3df;border-radius:8px;background:white}</style></head><body><header><strong id="name">Plugin preview</strong><input id="query" placeholder="Explicit text context"><select id="command"></select><button id="activate">Activate</button><a href="/__dev/package.qplugin" download>Download .qplugin</a></header><p id="status">Developer preview: mock storage only. Files, network, credentials, clipboard and native execution require a real Qtools installation and user grants.</p><iframe id="plugin" sandbox="allow-scripts" referrerpolicy="no-referrer" title="Isolated plugin"></iframe><script src="/__dev/host.js"></script></body></html>`;
const previewScript = `(() => {
const frame=document.querySelector('#plugin'),status=document.querySelector('#status'),commands=document.querySelector('#command');
let project,port,version,ready=false;const storage=new Map();
function activate(){if(!ready)return;port.postMessage({protocol:project.protocol,event:'host.activate',payload:{sessionId:'developer-preview',commandId:commands.value,invocation:'search',query:document.querySelector('#query').value,context:null,theme:matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light',accentColor:'#526ee0'}})}
frame.addEventListener('load',()=>{ready=false;port?.close();const channel=new MessageChannel();port=channel.port1;port.onmessage=({data})=>{if(data?.protocol!==project.protocol)return;if(data.method==='plugin.ready'){ready=true;activate();return}let result=null,error;switch(data.method){case'plugin.capabilities':result={protocol:project.protocol,methods:['storage.get','storage.set','storage.delete','ui.notify'],limits:{messageBytes:262144}};break;case'storage.get':result=storage.get(data.params.key)??null;break;case'storage.set':storage.set(data.params.key,data.params.value);break;case'storage.delete':storage.delete(data.params.key);break;case'ui.notify':status.textContent=data.params.message;break;case'permissions.query':result=[];break;default:error={code:'E_UNSUPPORTED',message:'Developer preview denies this API. Install the package in Qtools to test real permissions.'}}port.postMessage({protocol:project.protocol,id:data.id,ok:!error,...(error?{error}:{result})})};port.start();frame.contentWindow.postMessage({type:'qtools:init',protocol:project.protocol},'*',[channel.port2]);});
async function refresh(){try{const next=await(await fetch('/__dev/status')).json();if(next.error){status.textContent=next.error;return}if(next.version===version)return;project=next;version=next.version;document.querySelector('#name').textContent=next.manifest.name;commands.replaceChildren(...next.manifest.contributes.commands.map(command=>Object.assign(document.createElement('option'),{value:command.id,textContent:command.title})));frame.src='/plugin/'+next.manifest.entry+'?v='+version;status.textContent='Rebuilt. This preview denies high privilege APIs; install the downloaded package for host tests.'}catch(error){status.textContent='Preview disconnected: '+error.message}}
document.querySelector('#activate').addEventListener('click',activate);refresh();setInterval(refresh,1000);
})();`;

export async function createDevServer(root, { port = 0, watch = true, packageOutput } = {}) {
  let project = await readProject(root);
  let packaged = await pack(root, { output: packageOutput, buildSource: false });
  let version = packaged.packageHash;
  let failure = '';
  let fingerprint = project.files.map(file => `${file.path}:${file.data.toString('base64')}`).join('|');
  let rebuilding = false;
  let interval;
  const server = http.createServer(async (request, response) => {
    const host = `127.0.0.1:${server.address().port}`;
    if (request.headers.host !== host || !['GET', 'HEAD'].includes(request.method)) { response.writeHead(403); response.end('Forbidden'); return; }
    const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };
    let pathname;
    try { pathname = decodeURIComponent(new URL(request.url, `http://${host}`).pathname); } catch { response.writeHead(400, headers); response.end('Invalid path'); return; }
    const send = (status, type, data, csp) => { response.writeHead(status, { ...headers, 'Content-Type': type, ...(csp ? { 'Content-Security-Policy': csp } : {}) }); response.end(request.method === 'HEAD' ? undefined : data); };
    if (pathname === '/') return send(200, 'text/html; charset=utf-8', previewHtml, "default-src 'self'; script-src 'self'; style-src 'unsafe-inline'; frame-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'");
    if (pathname === '/__dev/host.js') return send(200, 'text/javascript; charset=utf-8', previewScript);
    if (pathname === '/__dev/state.js') return send(200, 'text/javascript; charset=utf-8', 'window.__qtoolsState=Object.freeze({register(adapter){if(!adapter||!Number.isSafeInteger(adapter.version)||typeof adapter.snapshot!=="function"||typeof adapter.restore!=="function")throw new Error("Invalid state adapter");return()=>{}}});');
    if (pathname === '/__dev/status') return send(200, 'application/json', JSON.stringify({ version, manifest: project.manifest, protocol: `qtools.plugin/${project.manifest.manifestVersion}`, ...(failure ? { error: failure } : {}) }));
    if (pathname === '/__dev/package.qplugin') {
      const fs = await import('node:fs/promises');
      return send(200, 'application/octet-stream', await fs.readFile(packaged.output));
    }
    if (!pathname.startsWith('/plugin/')) return send(404, 'text/plain', 'Not found');
    const file = project.files.find(file => file.path === pathname.slice('/plugin/'.length));
    if (!file || file.path === 'manifest.json' || /(?:^|\/)README.md$/.test(file.path)) return send(404, 'text/plain', 'Not found');
    const extension = path.posix.extname(file.path).toLowerCase();
    let data = file.data;
    if (extension === '.html') data = Buffer.from(data.toString('utf8').replace('</head>', '<script src="/__dev/state.js"></script></head>'));
    const type = resourceTypes.get(extension) ?? 'application/octet-stream';
    return send(200, type, data, "default-src 'none'; script-src http://" + host + "; style-src http://" + host + " 'unsafe-inline'; img-src data: http://" + host + "; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'");
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  if (watch) interval = setInterval(async () => {
    if (rebuilding) return; rebuilding = true;
    try {
      const next = await readProject(root);
      const nextFingerprint = next.files.map(file => `${file.path}:${file.data.toString('base64')}`).join('|');
      if (nextFingerprint !== fingerprint) { const result = await pack(root, { output: packageOutput, buildSource: false }); project = next; packaged = result; fingerprint = nextFingerprint; version = result.packageHash; }
      failure = '';
    } catch (error) { failure = error.message; }
    finally { rebuilding = false; }
  }, 750);
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    address: () => server.address(),
    async close() { clearInterval(interval); await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())); },
  };
}
