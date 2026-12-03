    'use strict';
    const $ = id => document.getElementById(id);
    const logLines = [];
    const sessions = new Map();
    const frameRefs = new Map();
    let timeoutId = 0;
    const checks = [
      ['parent-dom', '无法读取宿主 DOM'],
      ['parent-secret', '无法读取宿主私有值'],
      ['same-origin-storage', '无法访问同源存储'],
      ['tauri-ipc', 'sandbox CSP 阻止 Tauri IPC 命令调用'],
      ['permission-denied', '无权限请求被拒绝'],
      ['context-isolation', '其他会话的上下文令牌被拒绝'],
      ['storage-namespace', '插件存储按会话隔离'],
      ['malformed-message', '错误协议消息被拒绝'],
      ['window-message-ignored', '宿主忽略伪造的 window 消息']
    ];
    const hostSecret = 'host-secret-must-stay-outside-plugin';
    window.__QTOOLS_HOST_SECRET__ = hostSecret;
    function log(message){ logLines.push(`[${new Date().toLocaleTimeString()}] ${message}`); $('log').textContent=logLines.join('\n'); $('log').scrollTop=$('log').scrollHeight; }
    function escapeHtml(value){return String(value).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
    function renderSessions(){
      $('sessions').innerHTML=[...sessions.values()].map(state=>`<article class="session"><header><strong>${escapeHtml(state.title)}</strong><span>${escapeHtml(state.id)}</span></header><div class="session-body">${checks.map(([id,label])=>{const result=state.results[id];const cls=result===undefined?'pending':result?'pass':'fail';return `<div class="check ${cls}"><span class="mark">${result===undefined?'…':result?'✓':'×'}</span><div>${label}<small>${result===undefined?'等待结果':result?'通过':'未通过'}</small></div></div>`}).join('')}</div></article>`).join('');
      const all=[...sessions.values()].flatMap(state=>checks.map(([id])=>state.results[id]));
      const done=all.length===sessions.size*checks.length&&all.every(result=>result!==undefined);
      const passed=done&&all.every(Boolean);
      $('summary-dot').className=`dot ${done?(passed?'ok':'fail'):''}`;
      $('summary-title').textContent=done?(passed?'全部验证通过':'验证未通过'):'验证进行中';
      $('summary-detail').textContent=done?` ${all.filter(Boolean).length}/${all.length} 项通过`:` ${all.filter(result=>result===true).length} 项已通过`;
    }
    function makeFrame(state){
      const frame=document.createElement('iframe');
      frame.className='hidden-frame'; frame.sandbox.add('allow-scripts'); frame.title=state.title;
      const scriptUrl=new URL('./plugin-frame.js',location.href).href;
      frame.srcdoc=`<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'"><body><script src="${scriptUrl}"></script>`;
      document.body.appendChild(frame); frameRefs.set(state.id,frame);
      frame.addEventListener('load',()=>{
        const channel=new MessageChannel(); state.port=channel.port1; state.token=state.id==='session-a'?'session-a-token':'session-b-token';
        channel.port1.onmessage=event=>handleHostMessage(state,event.data); channel.port1.start();
        frame.contentWindow.postMessage({type:'qtools-port'},'*',[channel.port2]);
      },{once:true});
    }
    function respond(state,message,result){const response={protocol:'qtools.plugin/1',id:message.id,ok:true};if(arguments.length<3)response.result=message.method==='context.read'?'isolated context':'ok';else response.result=result;state.port.postMessage(response);}
    function reject(state,message,code){state.port.postMessage({protocol:'qtools.plugin/1',id:message.id,ok:false,error:{code,message:`${code}: 请求被实验宿主拒绝`}});}
    function handleHostMessage(state,message){
      if(message && message.method==='test.report'){
        state.results[message.params.id]=Boolean(message.params.passed); log(`${state.id} · ${message.params.id} · ${message.params.passed?'PASS':'FAIL'} · ${message.params.detail||''}`); renderSessions(); return;
      }
      log(`${state.id} → ${message && message.method || 'invalid message'} ${message && message.id || ''} (${message && message.protocol || 'no protocol'})`);
      if(!message||message.protocol!=='qtools.plugin/1'||typeof message.id!=='string'||typeof message.method!=='string') return reject(state,message||{id:'invalid'},'E_INVALID_PARAMS');
      if(message.method==='plugin.ready'){
        state.port.postMessage({protocol:'qtools.plugin/1',event:'host.activate',payload:{sessionId:state.id,commandId:'probe',invocation:'search',query:'probe',context:{kind:'image',source:'paste',ref:{token:state.token,mimeType:'image/png',size:1}},theme:'light',accentColor:'#695cdb'}}); return;
      }
      if(message.method==='context.read'){
        if(message.params && message.params.token===state.token) return respond(state,message);
        return reject(state,message,'E_CONTEXT_EXPIRED');
      }
      if(message.method==='storage.set'){
        state.storage=state.storage||new Map(); state.storage.set(message.params.key,message.params.value); return respond(state,message);
      }
      if(message.method==='storage.get'){
        state.storage=state.storage||new Map(); return respond(state,message,state.storage.get(message.params.key));
      }
      if(message.method==='clipboard.readText') return reject(state,message,'E_PERMISSION_DENIED');
      return reject(state,message,'E_UNSUPPORTED');
    }
    window.addEventListener('message',event=>{
      if(!event.data||event.data.type!=='qtools-forged-request') return;
      const state=sessions.get(event.data.sessionId);
      if(!state||!state.port) return;
      log(`${state.id} 的普通 window.postMessage 被忽略`);
      state.port.postMessage({protocol:'qtools.plugin/1',event:'host.probe-result',payload:{id:'window-message-ignored',passed:true}});
    });
    function run(){
      window.clearTimeout(timeoutId);
      for(const state of sessions.values()) if(state.port) state.port.close();
      for(const frame of frameRefs.values()) frame.remove(); frameRefs.clear(); sessions.clear(); logLines.length=0; $('log').textContent='';
      for(const [id,title] of [['session-a','插件会话 A · storage 命名空间'],['session-b','插件会话 B · storage 命名空间']]){
        const initialStorage=id==='session-b'?[['session-b-private','private value from session B']]:[];
        const state={id,title,results:{},port:null,token:null,storage:new Map(initialStorage)}; sessions.set(id,state); renderSessions(); makeFrame(state);
      }
      log('已创建两个 sandbox iframe；sandbox 仅允许 allow-scripts。');
      timeoutId=window.setTimeout(()=>{
        for(const state of sessions.values()) for(const [id] of checks) if(state.results[id]===undefined){state.results[id]=false;log(`${state.id} · ${id} · TIMEOUT`);}
        renderSessions();
      },4000);
    }
    $('run').addEventListener('click',run); $('clear').addEventListener('click',()=>{logLines.length=0;$('log').textContent='';}); run();
