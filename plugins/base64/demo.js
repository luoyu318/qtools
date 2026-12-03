const frame = document.querySelector('#plugin');
const status = document.querySelector('#connection');
let port;
let ready = false;

frame.addEventListener('load', () => {
  const channel = new MessageChannel();
  port = channel.port1;
  port.onmessage = ({ data }) => {
    if (data?.protocol === 'qtools.plugin/1' && data.method === 'plugin.ready') {
      ready = true;
      status.textContent = '插件已通过隔离通道就绪。可测试搜索激活和超级面板文本上下文。';
      port.postMessage({ protocol: 'qtools.plugin/1', id: data.id, ok: true, result: { ready: true } });
    }
  };
  port.start();
  frame.contentWindow.postMessage({ type: 'qtools:init' }, '*', [channel.port2]);
});

function activate(commandId, invocation) {
  if (!ready || !port) {
    status.textContent = '插件尚未就绪，请稍候再试。';
    return;
  }
  const text = document.querySelector('#context-text').value;
  const payload = {
    sessionId: 'base64-demo-session',
    commandId,
    invocation,
    query: text,
    theme: 'light',
    accentColor: '#526ee0',
  };
  if (invocation === 'superPanel') {
    payload.context = { kind: 'text', source: 'paste', mimeType: 'text/plain', text };
  }
  port.postMessage({
    protocol: 'qtools.plugin/1',
    event: 'host.activate',
    payload,
  });
}

document.querySelector('#search-encode').addEventListener('click', () => activate('encode-text', 'search'));
document.querySelector('#panel-decode').addEventListener('click', () => activate('decode-text', 'superPanel'));
