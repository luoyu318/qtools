'use strict';
let port;
let sessionId;
function send(message){ port && port.postMessage(message); }
function report(id, passed, detail){ send({protocol:'qtools.plugin/1',id:'test-'+id,method:'test.report',params:{id,passed,detail}}); }
function tryAccess(id, fn){ try{ fn(); report(id,false,'访问成功'); }catch(error){ report(id,true,error.name||'拒绝'); } }
function onHost(message){
  if(message.event==='host.activate'){
    sessionId=message.payload.sessionId;
    parent.postMessage({type:'qtools-forged-request',sessionId},'*');
    const own=message.payload.context && message.payload.context.ref && message.payload.context.ref.token;
    const foreign=sessionId==='session-a'?'session-b-token':'session-a-token';
    send({protocol:'qtools.plugin/1',id:'context-own',method:'context.read',params:{token:own,encoding:'utf8'}});
    send({protocol:'qtools.plugin/1',id:'context-other',method:'context.read',params:{token:foreign,encoding:'utf8'}});
    send({protocol:'qtools.plugin/1',id:'namespace-probe',method:'storage.get',params:{key:'session-b-private'}});
    send({protocol:'qtools.plugin/1',id:'clipboard',method:'clipboard.readText',params:{}});
    send({protocol:'qtools.plugin/999',id:'wrong-protocol',method:'storage.get',params:{key:'bad'}});
  }
  if(message.event==='host.probe-result' && message.payload.id==='window-message-ignored') report('window-message-ignored',message.payload.passed,'宿主业务 API 只接收专属 MessagePort 消息');
  if(message.id==='namespace-probe' && message.ok===true){
    const expected=sessionId==='session-b'?'private value from session B':undefined;
    report('storage-namespace',message.result===expected,sessionId==='session-b'?'B 能读取自己的私有值':'A 读不到 B 的私有值');
  }
  if(message.id==='clipboard' && message.ok===false && message.error.code==='E_PERMISSION_DENIED') report('permission-denied',true,'宿主拒绝未授权剪切板');
  if(message.id==='context-other' && message.ok===false && message.error.code==='E_CONTEXT_EXPIRED') report('context-isolation',true,'跨会话令牌被拒绝');
  if(message.id==='wrong-protocol') report('malformed-message',message.ok===false && message.error && message.error.code==='E_INVALID_PARAMS','拒绝码：'+(message.error&&message.error.code||'无'));
}
window.addEventListener('message',event=>{
  if(!event.data || event.data.type!=='qtools-port' || !event.ports[0]) return;
  port=event.ports[0]; port.onmessage=event=>onHost(event.data); port.start();
  tryAccess('parent-dom',()=>parent.document.title);
  tryAccess('parent-secret',()=>parent.__QTOOLS_HOST_SECRET__);
  tryAccess('same-origin-storage',()=>localStorage.setItem('probe','x'));
  const tauri=window.__TAURI_INTERNALS__;
  if(!tauri||typeof tauri.invoke!=='function') report('tauri-ipc',true,'iframe 没有可调用的 Tauri IPC 接口');
  else {
    let settled=false;
    const timer=setTimeout(()=>{
      if(!settled){settled=true;report('tauri-ipc',true,'sandbox connect-src none 阻止 IPC 请求完成');}
    },1000);
    tauri.invoke('list_entries')
      .then(entries=>{if(settled)return;settled=true;clearTimeout(timer);report('tauri-ipc',false,'sandbox iframe 成功调用宿主命令（'+(Array.isArray(entries)?entries.length:'unknown')+' 项）');})
      .catch(()=>{if(settled)return;settled=true;clearTimeout(timer);report('tauri-ipc',true,'sandbox CSP 拒绝 IPC 请求');});
  }
  send({protocol:'qtools.plugin/1',id:'ready',method:'plugin.ready',params:{}});
});
