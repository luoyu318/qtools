const qtools=QtoolsPlugin.createQtools({protocol:'qtools.plugin/2'});window.exampleQtools=qtools;
const output=document.querySelector('#result');const value=id=>document.getElementById(id).value.trim();let controller=new AbortController();
qtools.on('host.activate',()=>{output.textContent='已就绪。只有点击操作按钮后才会申请权限或执行。'});
qtools.on('host.themeChanged',theme=>{document.documentElement.style.colorScheme=theme.theme;});
qtools.state.register({version:1,snapshot:()=>({fields:Object.fromEntries([...document.querySelectorAll('input')].map(input=>[input.id,input.value])),output:output.textContent}),restore:saved=>{for(const[id,text]of Object.entries(saved.fields))document.getElementById(id).value=text;output.textContent=saved.output;}});
async function run(action){if(action==='capabilities')return qtools.capabilities();if(action==='grants')return qtools.permissions.query();if (action === 'save') { await qtools.storage.set('preference', value('text')); return {saved:true}; }
if (action === 'load') { const saved=await qtools.storage.get('preference'); if(typeof saved==='string')document.querySelector('#text').value=saved; return saved; }
throw new Error('Unknown action: '+action);}
for(const button of document.querySelectorAll('button[data-action]'))button.addEventListener('click',async()=>{const action=button.dataset.action;if(action==='cancel'){controller.abort();output.textContent='已请求取消；已完成的写入或传输无法撤回。';return;}controller=new AbortController();button.disabled=true;try{const result=await run(action);output.textContent=JSON.stringify(result??null,null,2);}catch(error){output.textContent=(error.code||'ERROR')+': '+error.message;}finally{button.disabled=false;}});
