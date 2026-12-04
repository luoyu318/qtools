// Maintains the small, reviewable example projects. Generated project sources
// are checked in; rebuilding .qplugin archives does not run this generator.
import fs from 'node:fs/promises';

const examples = {
  preferences: {
    name: '插件偏好与状态示例', description: '独立存储、宿主主题与自定义窗口状态迁移。',
    permissions: [{ id: 'storage', reason: '保存本插件的文本偏好，不访问其他插件数据' }],
    fields: [{ id: 'text', label: '保存在本插件内的偏好', value: '你好，Qtools' }],
    actions: [{ id: 'save', title: '保存偏好' }, { id: 'load', title: '读取偏好' }],
    code: `if (action === 'save') { await qtools.storage.set('preference', value('text')); return {saved:true}; }
if (action === 'load') { const saved=await qtools.storage.get('preference'); if(typeof saved==='string')document.querySelector('#text').value=saved; return saved; }`,
  },
  network: {
    name: '插件联网示例', description: '精确来源授权、内网独立授权、响应分块与取消。',
    permissions: [{ id: 'network.request', reason: '只向用户确认的网址发起请求和下载数据' }, { id: 'network.private', reason: '仅在用户选择本机或内网测试服务时访问该服务' }],
    fields: [{ id: 'url', label: '请求网址', value: 'https://example.com/' }],
    actions: [{ id: 'grant-network', title: '申请来源授权' }, { id: 'grant-private', title: '申请内网授权' }, { id: 'request', title: 'GET 请求' }, { id: 'download', title: '分块下载并统计' }, { id: 'cancel', title: '取消请求' }],
    code: `const url=new URL(value('url'));
if(action==='grant-network')return qtools.permissions.request({permission:'network.request',scope:{kind:'origins',origins:[url.origin],methods:['GET'],allowHttp:url.protocol==='http:'},lifetime:'session'});
if(action==='grant-private')return qtools.permissions.request({permission:'network.private',scope:{hosts:[url.hostname],ports:[Number(url.port|| (url.protocol==='https:'?443:80))]},lifetime:'session'});
if(action==='request')return qtools.network.request({url:url.href,responseEncoding:'utf8'}, {signal:controller.signal});
if(action==='download'){let bytes=0;for await(const chunk of qtools.network.downloadChunks({url:url.href},{signal:controller.signal}))bytes+=chunk.length;return{bytes};}`,
  },
  'file-batch': {
    name: '插件文件批处理示例', description: '选择文件夹范围，将小型文本复制为大写结果文件。',
    permissions: [{ id: 'fs.read', reason: '读取用户授权目录中的小型文本文件用于转换' }, { id: 'fs.write', reason: '在用户授权目录内写入大写转换的结果副本' }],
    fields: [{ id: 'directory', label: '授权与处理的文件夹绝对路径', value: '' }],
    actions: [{ id: 'grant-read', title: '申请目录读取' }, { id: 'grant-write', title: '申请目录写入' }, { id: 'list', title: '列出目录' }, { id: 'batch', title: '最多转换 10 个 .txt 文件' }],
    code: `const directory=value('directory');if(!directory)throw new Error('请先填写绝对目录路径，在授权对话框里确认目录。');
if(action==='grant-read'||action==='grant-write')return qtools.permissions.request({permission:action==='grant-read'?'fs.read':'fs.write',scope:{kind:'paths',paths:[directory],recursive:true},lifetime:'session'});
const listing=await qtools.fs.list({path:directory});if(action==='list')return listing;
if(action==='batch'){const completed=[];for(const entry of listing.entries.filter(entry=>!entry.isDirectory&&/\\.txt$/i.test(entry.name)&&!entry.name.endsWith('.uppercase.txt')&&entry.size<=65536).slice(0,10)){const text=await qtools.fs.read({path:entry.path,encoding:'utf8'});const destination=entry.path+'.uppercase.txt';await qtools.fs.write({path:destination,data:text.data.toUpperCase(),encoding:'utf8',createNew:true});completed.push(destination);}return{completed};}`,
  },
  sync: {
    name: '插件授权上传示例', description: '明确确认本地文件和网络来源后上传；组合权限可以导出文件数据。',
    permissions: [{ id: 'fs.read', reason: '读取用户明确选择上传的单个本地文件内容' }, { id: 'network.request', reason: '把用户授权文件上传到确认的服务来源，文件内容会离开本机' }, { id: 'network.private', reason: '仅在用户选择本机或内网测试上传服务时访问它' }],
    fields: [{ id: 'path', label: '要上传的文件绝对路径', value: '' }, { id: 'url', label: '上传 URL（文件将离开本机）', value: 'https://example.com/upload' }],
    actions: [{ id: 'grant-read', title: '申请该文件读取' }, { id: 'grant-network', title: '申请上传来源' }, { id: 'grant-private', title: '申请内网测试服务' }, { id: 'upload', title: '确认上传文件' }, { id: 'cancel', title: '取消上传' }],
    code: `const url=new URL(value('url')),path=value('path');
if(action==='grant-read')return qtools.permissions.request({permission:'fs.read',scope:{kind:'paths',paths:[path],recursive:false},lifetime:'session'});
if(action==='grant-network')return qtools.permissions.request({permission:'network.request',scope:{kind:'origins',origins:[url.origin],methods:['POST'],allowHttp:url.protocol==='http:'},lifetime:'session'});
if(action==='grant-private')return qtools.permissions.request({permission:'network.private',scope:{hosts:[url.hostname],ports:[Number(url.port||(url.protocol==='https:'?443:80))]},lifetime:'session'});
if(action==='upload')return qtools.network.upload({url:url.href,method:'POST',path,responseEncoding:'utf8'},{signal:controller.signal});`,
  },
  'native-tool': {
    name: '插件可信本机工具示例', description: '明确选择程序、argv 与工作目录；程序具有当前用户权限。',
    permissions: [{ id: 'process.execute', reason: '仅在用户完全信任并确认后执行指定本机程序，程序具有当前用户权限' }],
    fields: [{ id: 'executable', label: '.exe 的绝对路径（解释器也必须明确选择）', value: '' }, { id: 'args', label: 'argv JSON 字符串数组', value: '["--version"]' }, { id: 'cwd', label: '工作目录（可留空）', value: '' }],
    actions: [{ id: 'grant-process', title: '申请完全信任授权' }, { id: 'execute', title: '执行程序' }, { id: 'cancel', title: '停止任务' }],
    code: `const executable=value('executable'),args=JSON.parse(value('args')),cwd=value('cwd');if(!Array.isArray(args)||args.some(arg=>typeof arg!=='string'))throw new Error('参数必须是字符串数组');
if(action==='grant-process')return qtools.permissions.request({permission:'process.execute',scope:{executable,args,...(cwd?{cwd}:{}),trusted:true},lifetime:'once'});
if(action==='execute')return qtools.process.execute({executable,args,...(cwd?{cwd}:{}),timeoutMs:10000},{signal:controller.signal,timeoutMs:300000});`,
  },
};
const escape = text => text.replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
const css = ':root{font-family:system-ui,sans-serif;color-scheme:light dark}body{margin:0;padding:18px}h1{font-size:20px}p{font-size:13px;opacity:.75}label{display:block;font-size:13px;margin:12px 0}input{box-sizing:border-box;width:100%;padding:8px;margin-top:6px;border:1px solid #8892a5;border-radius:6px;background:transparent;color:inherit}.actions{display:flex;gap:8px;flex-wrap:wrap}button{padding:8px 12px;border:1px solid #8892a5;border-radius:6px;background:transparent;color:inherit;cursor:pointer}button:focus-visible,input:focus-visible{outline:2px solid #526ee0}pre{white-space:pre-wrap;overflow-wrap:anywhere;border:1px solid #8892a5;padding:12px;border-radius:6px;min-height:60px}';
for (const [slug, definition] of Object.entries(examples)) {
  const root = new URL(`../../plugins/${slug}/`, import.meta.url);
  await fs.mkdir(new URL('src/', root), { recursive: true });
  const manifest = { manifestVersion: 2, id: `dev.qtools.example.${slug}`, version: '0.1.0', name: definition.name, description: definition.description, publisher: 'Qtools examples', engines: { qtools: '>=0.2.0, <1.0.0' }, entry: 'dist/index.html', contributes: { commands: [{ id: 'main', title: definition.name, keywords: [slug, '插件', '示例'] }] }, permissions: definition.permissions };
  await fs.writeFile(new URL('manifest.json', root), JSON.stringify(manifest, null, 2) + '\n');
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(definition.name)}</title><link rel="stylesheet" href="./plugin.css"></head><body><h1>${escape(definition.name)}</h1><p>${escape(definition.description)}</p>${definition.fields.map(field => `<label>${escape(field.label)}<input id="${field.id}" value="${escape(field.value)}" spellcheck="false"></label>`).join('')}<div class="actions">${definition.actions.map(action => `<button data-action="${action.id}">${escape(action.title)}</button>`).join('')}<button data-action="capabilities">查看能力</button><button data-action="grants">查看授权</button></div><pre id="result" role="status">等待 Qtools…</pre><script src="./qtools-sdk.js"></script><script src="./plugin.js"></script></body></html>\n`;
  await fs.writeFile(new URL('src/index.html', root), html);
  await fs.writeFile(new URL('src/plugin.css', root), css);
  const script = `const qtools=QtoolsPlugin.createQtools({protocol:'qtools.plugin/2'});window.exampleQtools=qtools;
const output=document.querySelector('#result');const value=id=>document.getElementById(id).value.trim();let controller=new AbortController();
qtools.on('host.activate',()=>{output.textContent='已就绪。只有点击操作按钮后才会申请权限或执行。'});
qtools.on('host.themeChanged',theme=>{document.documentElement.style.colorScheme=theme.theme;});
qtools.state.register({version:1,snapshot:()=>({fields:Object.fromEntries([...document.querySelectorAll('input')].map(input=>[input.id,input.value])),output:output.textContent}),restore:saved=>{for(const[id,text]of Object.entries(saved.fields))document.getElementById(id).value=text;output.textContent=saved.output;}});
async function run(action){if(action==='capabilities')return qtools.capabilities();if(action==='grants')return qtools.permissions.query();${definition.code}\nthrow new Error('Unknown action: '+action);}
for(const button of document.querySelectorAll('button[data-action]'))button.addEventListener('click',async()=>{const action=button.dataset.action;if(action==='cancel'){controller.abort();output.textContent='已请求取消；已完成的写入或传输无法撤回。';return;}controller=new AbortController();button.disabled=true;try{const result=await run(action);output.textContent=JSON.stringify(result??null,null,2);}catch(error){output.textContent=(error.code||'ERROR')+': '+error.message;}finally{button.disabled=false;}});\n`;
  await fs.writeFile(new URL('src/plugin.js', root), script);
  await fs.copyFile(new URL('../../packages/plugin-sdk/runtime.js', import.meta.url), new URL('src/qtools-sdk.js', root));
  await fs.writeFile(new URL('README.md', root), `# ${definition.name}\n\n${definition.description}\n\n在仓库根目录执行 \`npm run plugin:examples\`；也可直接执行 \`npm run plugin -- pack plugins/${slug} --out plugins/${slug}/${slug}.qplugin\`。安装包在设置 → 插件中检查并安装。源码位于 src/，按钮显式触发操作；拒绝授权时会显示后端错误码。开发预览运行 \`npm run plugin -- dev plugins/${slug}\`，高权限能力必须在真实宿主中验收。\n\n权限：${definition.permissions.map(permission => `\`${permission.id}\``).join('、')}。各权限用途见 manifest.json；网络与文件组合可外传文件内容，可信本机程序具有当前用户权限。请使用专用测试目录与测试服务。\n\n共享 SDK 的版本随 \`npm run plugin:examples\` 同步；开发完整说明见 [开发指南](../../docs/plugins/developer-guide.md)。\n`);
}
console.log('Updated five example source projects.');
