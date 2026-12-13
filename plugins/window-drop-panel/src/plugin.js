'use strict';
const qtools = QtoolsPlugin.createQtools({ protocol: 'qtools.plugin/3' });
const find = selector => document.querySelector(selector);
const status = find('#status');
const chat = find('#chat');
const fileList = find('#files');
const dropHint = find('#drop-hint');
let windowState;
let entries = [];
let disposed = false;
let readGeneration = 0;

function showError(error) { status.textContent = `${error.code || 'ERROR'}：${error.message}`; }
function contains(position) {
  if (!position) return false;
  const bounds = chat.getBoundingClientRect();
  return position.x >= bounds.left && position.x < bounds.right && position.y >= bounds.top && position.y < bounds.bottom;
}
function sizeLabel(item) {
  if (item.kind === 'directory') return '文件夹 · 不自动读取';
  if (item.size === null) return '大小暂不可用';
  if (item.size < 1024) return `${item.size} B`;
  return `${(item.size / 1024).toFixed(1)} KiB`;
}
async function previewFile(item) {
  const generation = ++readGeneration;
  let transfer;
  try {
    status.textContent = '正在读取文件首段…';
    transfer = await qtools.fs.openRead({ path: item.path });
    const chunk = await qtools.fs.readChunk({ transferId: transfer.transferId, offset: 0, length: 4096 });
    if (disposed || generation !== readGeneration) return;
    const bytes = Uint8Array.from(atob(chunk.data), character => character.charCodeAt(0));
    const preview = find('#preview');
    preview.textContent = new TextDecoder('utf-8', { fatal: false }).decode(bytes) || '（空文件）';
    preview.hidden = false;
    status.textContent = `已读取 ${item.name} 的前 ${bytes.length} 字节，未上传文件。`;
  } catch (error) { if (!disposed && generation === readGeneration) showError(error); }
  finally { if (transfer) await qtools.fs.close({ transferId: transfer.transferId }).catch(() => {}); }
}
function renderFiles() {
  fileList.replaceChildren();
  for (const item of entries) {
    const row = document.createElement('li');
    const kind = document.createElement('span'); kind.className = 'file-kind'; kind.textContent = item.kind === 'directory' ? 'DIR' : 'FILE';
    const description = document.createElement('span'); description.className = 'file-description';
    const name = document.createElement('span'); name.className = 'file-name'; name.textContent = item.name;
    const size = document.createElement('span'); size.className = 'file-size'; size.textContent = sizeLabel(item);
    description.append(name, size); row.append(kind, description);
    if (item.kind === 'file') {
      const read = document.createElement('button'); read.textContent = '读取首段';
      read.addEventListener('click', () => { void previewFile(item); }); row.append(read);
    }
    fileList.append(row);
  }
  find('#summary').textContent = entries.length ? `已接收 ${entries.length} 项 · 文件保留在本机` : '尚未接收文件';
}
function applyWindowState(state) {
  windowState = state;
  const custom = state.mode === 'detached' && state.frame === 'custom';
  document.body.classList.toggle('is-custom', custom);
  document.body.classList.toggle('is-resizable', state.resizable);
  document.body.classList.toggle('is-maximized', state.maximized);
  find('#titlebar').hidden = !custom;
  find('#embedded-hint').hidden = state.mode === 'detached';
  find('#mode').textContent = state.mode === 'embedded' ? '宿主内运行' : custom ? '自绘独立窗口' : '宿主标题栏';
  find('#pin').setAttribute('aria-pressed', String(state.alwaysOnTop));
  find('#maximize').disabled = !state.maximizable;
  find('#maximize').setAttribute('aria-label', state.maximized ? '还原窗口' : '最大化窗口');
  find('#maximize').title = state.maximized ? '还原' : '最大化';
}

const offDrag = qtools.ui.onFileDragDrop(event => {
  const inside = event.phase !== 'leave' && contains(event.position);
  dropHint.hidden = !(inside && (event.phase === 'enter' || event.phase === 'over'));
  if (event.phase !== 'drop' || !inside) return;
  entries = event.items.slice();
  ++readGeneration;
  find('#preview').hidden = true;
  renderFiles();
  status.textContent = event.errors.length
    ? `已接收 ${entries.length} 项，${event.errors.length} 项未接收：${event.errors.map(error => error.message).join('；')}`
    : `已接收 ${entries.length} 项。点击「读取首段」才会读取内容。`;
});
const offWindow = qtools.window.onStateChanged(applyWindowState);
qtools.state.register({
  version: 1,
  snapshot: () => ({ entries, status: status.textContent }),
  restore: saved => {
    entries = Array.isArray(saved.entries) ? saved.entries.slice(0, 64) : [];
    renderFiles(); status.textContent = typeof saved.status === 'string' ? saved.status : '已恢复面板。';
  },
});
qtools.on('host.themeChanged', theme => { document.documentElement.style.colorScheme = theme.theme; });
qtools.on('host.suspend', () => { dropHint.hidden = true; });
qtools.on('host.dispose', () => { disposed = true; ++readGeneration; dropHint.hidden = true; offDrag(); offWindow(); });
find('#clear').addEventListener('click', () => {
  entries = []; ++readGeneration; renderFiles(); find('#preview').hidden = true; status.textContent = '列表已清空。';
});
find('#titlebar').addEventListener('mousedown', event => {
  if (event.button !== 0 || event.target.closest('button') || windowState?.mode !== 'detached') return;
  event.preventDefault(); void qtools.window.startDragging().catch(showError);
});
find('#titlebar').addEventListener('dblclick', event => {
  if (event.target.closest('button') || !windowState?.maximizable) return;
  void (windowState.maximized ? qtools.window.restore() : qtools.window.maximize()).catch(showError);
});
find('#minimize').addEventListener('click', () => { void qtools.window.minimize().catch(showError); });
find('#maximize').addEventListener('click', () => { void (windowState?.maximized ? qtools.window.restore() : qtools.window.maximize()).catch(showError); });
find('#close').addEventListener('click', () => { void qtools.window.close().catch(showError); });
find('#pin').addEventListener('click', () => { void qtools.window.setAlwaysOnTop({ alwaysOnTop: !windowState?.alwaysOnTop }).catch(showError); });
for (const edge of document.querySelectorAll('[data-resize]')) edge.addEventListener('mousedown', event => {
  if (event.button !== 0 || !windowState?.resizable) return;
  event.preventDefault(); void qtools.window.startResize({ direction: edge.dataset.resize }).catch(showError);
});

async function start() {
  await qtools.ready();
  const capabilities = await qtools.capabilities();
  if (!capabilities.methods.includes('window.getState') || !capabilities.events?.includes('host.fileDragDrop')) {
    status.textContent = '当前宿主缺少窗口或拖放接口，请使用 Qtools 0.4.2 或更新版本。';
    return;
  }
  applyWindowState(await qtools.window.getState());
  status.textContent = '已就绪。请从文件管理器拖入文件或文件夹。';
}
start().catch(showError);
