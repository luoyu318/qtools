const { decodeBase64ToUtf8, encodeUtf8ToBase64 } = window.QtoolsBase64;
const input = document.querySelector('#input');
const output = document.querySelector('#output');
const message = document.querySelector('#message');
const state = document.querySelector('#session-state');
const modeLabel = document.querySelector('#mode-label');
let activePort;

function showMessage(text, isError = false) {
  message.textContent = text;
  message.classList.toggle('error', isError);
}

function convert(mode, announce = true) {
  try {
    output.value = mode === 'encode' ? encodeUtf8ToBase64(input.value) : decodeBase64ToUtf8(input.value);
    if (announce) showMessage(mode === 'encode' ? '已完成 UTF-8 Base64 编码。' : '已完成 Base64 UTF-8 解码。');
  } catch (error) {
    output.value = '';
    showMessage(error instanceof Error ? error.message : '转换失败。', true);
  }
}

function activate(activation) {
  const contextText = activation.context?.kind === 'text' ? activation.context.text : '';
  input.value = contextText || activation.query || '';
  const command = activation.commandId;
  const mode = command === 'decode-text' ? 'decode' : 'encode';
  modeLabel.textContent = activation.invocation === 'superPanel'
    ? '已载入超级面板文本上下文'
    : 'UTF-8 文本与标准 Base64';
  if (input.value) convert(mode);
  else {
    output.value = '';
    showMessage(`已就绪：${mode === 'encode' ? '编码' : '解码'}模式。`);
  }
  input.focus();
}

function handleHostMessage(data) {
  if (data?.protocol !== 'qtools.plugin/1') return;
  if (data.event === 'host.activate') activate(data.payload);
  if (data.event === 'host.context' && data.payload?.kind === 'text') {
    input.value = data.payload.text;
    showMessage('已载入新的文本上下文。');
  }
  if (data.event === 'host.themeChanged') {
    document.documentElement.dataset.theme = data.payload.theme;
  }
  if (data.event === 'host.suspend') {
    state.textContent = '已暂停';
    state.classList.remove('ready');
  }
  if (data.event === 'host.dispose') {
    state.textContent = '会话已关闭';
    state.classList.remove('ready');
    input.disabled = true;
  }
}

window.addEventListener('message', (event) => {
  if (event.source !== window.parent || event.data?.type !== 'qtools:init' || event.ports.length !== 1 || activePort) return;

  activePort = event.ports[0];
  activePort.onmessage = ({ data }) => {
    if (data?.protocol === 'qtools.plugin/1' && data.event) handleHostMessage(data);
  };
  activePort.start();
  state.textContent = '已连接';
  state.classList.add('ready');
  activePort.postMessage({
    protocol: 'qtools.plugin/1',
    id: 'ready-1',
    method: 'plugin.ready',
    params: {},
  });
});

document.querySelector('#encode').addEventListener('click', () => convert('encode'));
document.querySelector('#decode').addEventListener('click', () => convert('decode'));
document.querySelector('#clear').addEventListener('click', () => {
  input.value = '';
  output.value = '';
  showMessage('已清空。');
  input.focus();
});
