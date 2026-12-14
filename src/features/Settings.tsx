import { useEffect, useState } from 'react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { ArrowLeft, Check, ChevronRight, Code2, Command, Database, Folder, Keyboard, LoaderCircle, Palette, Plus, Puzzle, RefreshCw, Search, Settings2, Trash2, X } from 'lucide-react';
import { AppIcon } from '../components/AppIcon';
import { BrandLogo } from '../components/BrandLogo';
import { GiteeIcon } from '../components/GiteeIcon';
import { WindowControls } from '../components/WindowControls';
import { desktop, errorText, request } from '../services/api';
import { useEvent } from '../hooks';
import { PluginManager } from './PluginManager';
import { ShortcutDropPanel } from './ShortcutDropPanel';
import { accentColors, themeSkins, type Bootstrap, type Entry, type FileSearchStatus, type Preferences, type ShortcutInput, type UpdateStatus } from '../types';
import { DeveloperWorkspace } from './DeveloperWorkspace';

type Page = 'general' | 'appearance' | 'search' | 'shortcuts' | 'plugins' | 'developer' | 'about';
const pages = [
  { id: 'general', title: '通用', icon: Settings2, description: '让 Qtools 适应你的使用习惯。' },
  { id: 'appearance', title: '主题与外观', icon: Palette, description: '更换界面风格与主题颜色。' },
  { id: 'search', title: '搜索', icon: Search, description: '管理应用、搜索别名和可见性。' },
  { id: 'shortcuts', title: '快捷入口', icon: Folder, description: '把常用文件、目录和网址变成可搜索入口。' },
  { id: 'plugins', title: '插件管理', icon: Puzzle, description: '安装本地插件，查看能力声明、宿主 API 使用和后台运行状态。' },
  { id: 'developer', title: '开发者', icon: Code2, description: '管理本地源码项目，在宿主中实时运行和调试插件。' },
  { id: 'about', title: '数据与关于', icon: Database, description: '你的设置、历史和插件数据保存在本机。' },
] as const;

function Toggle({ checked, onChange, label, disabled }: { checked: boolean; onChange: () => void; label: string; disabled?: boolean }) {
  return <button className="toggle" role="switch" aria-checked={checked} aria-label={label} onClick={onChange} disabled={disabled}><span /></button>;
}
function Row({ title, description, children }: { title: string; description?: string; children: React.ReactNode }) {
  return <div className="setting-row"><div><div className="setting-name">{title}</div>{description && <div className="setting-description">{description}</div>}</div><div className="setting-control">{children}</div></div>;
}

export function SettingsView({ bootstrap, notify, onBack }: {
  bootstrap: Bootstrap; notify: (message: string) => void; onBack?: () => void;
}) {
  const [page, setPage] = useState<Page>('general');
  const [pluginDetailOpen, setPluginDetailOpen] = useState(false);
  const [pluginModalOpen, setPluginModalOpen] = useState(false);
  const [preferences, setPreferences] = useState(bootstrap.preferences);
  const [fileSearchStatus, setFileSearchStatus] = useState<FileSearchStatus | null>(null);
  const [accentDraft, setAccentDraft] = useState(bootstrap.preferences.accentColor);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [status, setStatus] = useState(bootstrap.status);
  const [filter, setFilter] = useState('');
  const [busy, setBusy] = useState(false);
  const [hotkey, setHotkey] = useState(bootstrap.preferences.hotkey);
  const [recording, setRecording] = useState(false);
  const [editing, setEditing] = useState<Entry | null>(null);
  const [aliasText, setAliasText] = useState('');
  const [shortcut, setShortcut] = useState<ShortcutInput | null>(null);
  const [shortcutAliases, setShortcutAliases] = useState('');
  const [confirmClear, setConfirmClear] = useState(false);
  const [dropModalOpen, setDropModalOpen] = useState(false);
  const [updateStatus, setUpdateStatus] = useState<UpdateStatus>({ state: 'idle', currentVersion: bootstrap.version, checkedAt: null, error: null });
  const [updateBusy, setUpdateBusy] = useState(false);
  const [installRequested, setInstallRequested] = useState(false);
  const loadEntries = () => request<Entry[]>('list_entries').then(setEntries).catch(error => notify(errorText(error)));
  useEffect(() => { void loadEntries(); }, []);
  useEvent('entries-changed', () => { void loadEntries(); });
  useEvent<Bootstrap['status']>('index-state', setStatus);
  useEvent<Preferences>('preferences-changed', prefs => {
    setPreferences(prefs); setAccentDraft(prefs.accentColor); setHotkey(prefs.hotkey);
    if (!prefs.fileSearchEnabled) setFileSearchStatus({ state: 'disabled', message: null });
    else setFileSearchStatus(current => current?.state === 'disabled' ? null : current);
  });
  useEvent<UpdateStatus>('update-status', next => {
    setUpdateStatus(next);
    if (next.state === 'failed' || next.state === 'recovery-required') setInstallRequested(false);
  });
  useEffect(() => {
    if (!desktop || page !== 'about') return;
    void request<UpdateStatus>('get_update_status').then(setUpdateStatus).catch(error => notify(errorText(error)));
  }, [page]);
  useEffect(() => {
    if (!desktop || page !== 'search' || !preferences.fileSearchEnabled) return;
    if (fileSearchStatus && fileSearchStatus.state !== 'disabled') return;
    let current = true;
    request<FileSearchStatus>('check_everything').then(result => {
      if (current) setFileSearchStatus(result);
    }).catch(error => {
      if (current) setFileSearchStatus({ state: 'error', message: errorText(error) });
    });
    return () => { current = false; };
  }, [page, preferences.fileSearchEnabled, fileSearchStatus?.state]);
  const save = async (changes: Partial<Preferences>) => {
    setBusy(true);
    try {
      const updated = await request<Preferences>('save_preferences', { preferences: { ...preferences, ...changes } });
      setPreferences(updated); setAccentDraft(updated.accentColor); setHotkey(updated.hotkey); setStatus(current => ({ ...current, shortcutError: null }));
      if (changes.fileSearchEnabled === false) {
        setFileSearchStatus({ state: 'disabled', message: null });
      }
      notify('设置已保存');
    } catch (error) { setHotkey(preferences.hotkey); notify(errorText(error)); }
    finally { setBusy(false); }
  };
  const changeVisibility = async (entry: Entry) => {
    try { await request('set_entry_state', { id: entry.id, hidden: !entry.hidden, aliases: entry.aliases }); await loadEntries(); }
    catch (error) { notify(errorText(error)); }
  };
  const saveAliases = async () => {
    if (!editing) return;
    try {
      await request('set_entry_state', { id: editing.id, hidden: editing.hidden, aliases: aliasText.split(/[,，\n]/).map(value => value.trim()).filter(Boolean) });
      setEditing(null); await loadEntries(); notify('别名已保存');
    } catch (error) { notify(errorText(error)); }
  };
  const saveShortcut = async () => {
    if (!shortcut) return;
    setBusy(true);
    try {
      await request('save_shortcut', { input: { ...shortcut, aliases: shortcutAliases.split(/[,，\n]/).map(value => value.trim()).filter(Boolean) } });
      setShortcut(null); await loadEntries(); notify('快捷入口已保存，现在可以搜索打开');
    } catch (error) { notify(errorText(error)); }
    finally { setBusy(false); }
  };
  const update = async (command: string, args: Record<string, unknown> = {}) => {
    const installing = command === 'install_update';
    setInstallRequested(false);
    setUpdateBusy(true);
    try {
      if (installing) {
        await request<void>(command, args);
        setInstallRequested(true);
        return;
      }
      const next = await request<UpdateStatus>(command, args);
      setUpdateStatus(next);
      if (command === 'check_for_updates' && next.state === 'available') notify(`发现 Qtools ${next.availableVersion || ''} 更新`);
    } catch (error) {
      const message = errorText(error);
      if (installing) {
        setInstallRequested(false);
        setUpdateStatus(current => ({ ...current, state: 'failed', error: message }));
      }
      notify(message);
    }
    finally { setUpdateBusy(false); }
  };
  const current = pages.find(item => item.id === page)!;
  const filtered = entries.filter(entry => [entry.title, ...entry.aliases].some(text => text.toLowerCase().includes(filter.toLowerCase())));
  const hasOtherModal = Boolean(editing || shortcut || confirmClear);
  const hasModal = hasOtherModal || dropModalOpen;
  const handleWindowDragMouseDown = (event: React.MouseEvent) => {
    if (!desktop || event.button !== 0) return;
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (target.closest('button, a, input, select, textarea, [role="button"]')) return;
    if (!event.currentTarget.matches('.settings-drag-region') && !target.closest('.settings-heading, .plugin-manager-heading')) return;
    const window = getCurrentWindow();
    const action = event.detail === 2 ? window.toggleMaximize() : window.startDragging();
    void action.catch(error => notify(errorText(error)));
  };
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (dropModalOpen) return;
      if (page === 'plugins' && (pluginDetailOpen || pluginModalOpen)) return;
      event.preventDefault();
      event.stopPropagation();
      if (hasModal) { setEditing(null); setShortcut(null); setConfirmClear(false); return; }
      if (recording) { setRecording(false); return; }
      if (desktop) void getCurrentWindow().close().catch(error => notify(errorText(error)));
      else onBack?.();
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [hasModal, dropModalOpen, recording, onBack, notify, page, pluginDetailOpen, pluginModalOpen]);
  return <div className="settings-shell">
    <div className="settings-drag-region" onMouseDown={handleWindowDragMouseDown} aria-hidden="true" />
    <div className="settings-window-controls"><WindowControls /></div>
    <div className="settings-layout">
    <aside className="settings-sidebar">
      <div className="settings-brand"><BrandLogo /><strong>Qtools</strong><span className="badge">设置</span></div>
      <nav aria-label="设置导航">{pages.map(item => <button key={item.id} className={page === item.id ? 'active' : ''} onClick={() => setPage(item.id)}><item.icon size={16} />{item.title}</button>)}</nav>
      <div className="sidebar-bottom"><Keyboard size={14} />{preferences.hotkey.replaceAll('+', ' + ')}</div>
    </aside>
    <main className={`settings-main${page === 'plugins' ? ' plugin-settings-main' : page === 'search' ? ' search-settings-main' : page === 'developer' ? ' developer-settings-main' : ''}`} onMouseDown={handleWindowDragMouseDown}>
      {page !== 'plugins' && page !== 'developer' && <header className="settings-heading"><div><h1>{current.title}</h1><p>{current.description}</p></div>{onBack && <button className="button small" onClick={onBack}><ArrowLeft size={14} />返回搜索</button>}</header>}
      {!desktop && page !== 'plugins' && page !== 'search' && page !== 'developer' && <div className="notice">浏览器预览使用示例应用。系统快捷键、索引和独立窗口请在桌面版体验。</div>}
      {page === 'general' && <>
        {status.shortcutError && <div className="notice error">{status.shortcutError}</div>}
        <div className="settings-group">
          <Row title="呼出快捷键" description="点击录制，再按下新的组合键；发生冲突时保留旧组合。">
            <button className={`hotkey-recorder ${recording ? 'recording' : ''}`} onClick={() => setRecording(true)} onBlur={() => setRecording(false)} disabled={busy}
              onKeyDown={event => {
                if (!recording) return;
                event.preventDefault(); event.stopPropagation();
                if (event.key === 'Escape') { setRecording(false); return; }
                if (['Alt', 'Control', 'Shift', 'Meta'].includes(event.key)) return;
                const parts = [event.ctrlKey && 'Ctrl', event.altKey && 'Alt', event.shiftKey && 'Shift', event.metaKey && 'Super'].filter(Boolean);
                if (!parts.length) { notify('请至少使用 Ctrl、Alt、Shift 或 Win 中的一个修饰键'); return; }
                const key = event.code === 'Space' ? 'Space' : event.code.startsWith('Key') ? event.code.slice(3) : event.code.startsWith('Digit') ? event.code.slice(5) : event.code;
                const next = [...parts, key].join('+'); setHotkey(next); setRecording(false); void save({ hotkey: next });
              }}><Command size={14} />{recording ? '请按下组合键…' : hotkey.replaceAll('+', ' + ')}</button>
          </Row>
          <Row title="开机启动" description="登录 Windows 后在后台运行，不打断当前工作。"><Toggle checked={preferences.autostart} onChange={() => void save({ autostart: !preferences.autostart })} label="开机启动" disabled={busy} /></Row>
          <Row title="失去焦点后隐藏" description="搜索面板失去焦点后自动隐藏，插件独立窗口会保留。"><Toggle checked={preferences.hideOnBlur} onChange={() => void save({ hideOnBlur: !preferences.hideOnBlur })} label="失去焦点后隐藏" disabled={busy} /></Row>
          <Row title="显示位置"><select value={preferences.screen} onChange={event => void save({ screen: event.target.value as Preferences['screen'] })} disabled={busy} aria-label="显示位置"><option value="mouse">鼠标所在屏幕</option><option value="last">上次使用屏幕</option></select></Row>
        </div>
      </>}
      {page === 'appearance' && <>
        <Row title="界面模式" description="跟随 Windows 深浅色设置，或固定使用浅色、深色界面。">
          <select value={preferences.theme} onChange={event => void save({ theme: event.target.value as Preferences['theme'] })} disabled={busy} aria-label="界面模式"><option value="system">跟随系统</option><option value="light">浅色</option><option value="dark">深色</option></select>
        </Row>
        <section className="appearance-section" aria-labelledby="skin-heading">
          <div className="appearance-section-heading"><div><h2 id="skin-heading">主题皮肤</h2><p>选择一款预设界面风格，后续会增加自定义皮肤。</p></div></div>
          <div className="theme-skin-grid">
            {themeSkins.map(skin => <button key={skin.id} type="button" className={`theme-skin-card${preferences.skin === skin.id ? ' selected' : ''}`} aria-pressed={preferences.skin === skin.id} onClick={() => void save({ skin: skin.id })} disabled={busy}>
              <span className="theme-skin-preview" aria-hidden="true" style={{ background: skin.colors[0] }}><span style={{ background: skin.colors[1] }} /><i style={{ background: skin.colors[2] }} /><i style={{ background: skin.colors[1] }} /></span>
              <span className="theme-skin-copy"><strong>{skin.name}</strong><span>{skin.description}</span></span>
              {preferences.skin === skin.id && <Check className="theme-skin-check" size={15} />}
            </button>)}
          </div>
        </section>
        <section className="appearance-section accent-section" aria-labelledby="accent-heading">
          <div className="appearance-section-heading"><div><h2 id="accent-heading">主题颜色</h2><p>选择一款预设颜色，或选取自定义颜色后应用。</p></div><div className="accent-actions"><code className="accent-value">{accentDraft.toUpperCase()}</code><button type="button" className="button primary small" disabled={busy || accentDraft.toLowerCase() === preferences.accentColor.toLowerCase()} onClick={() => void save({ accentColor: accentDraft })}>应用颜色</button></div></div>
          <div className="accent-options" role="group" aria-label="预设主题颜色">
            {accentColors.map(color => <button type="button" key={color.value} className={`accent-swatch${accentDraft.toLowerCase() === color.value.toLowerCase() ? ' selected' : ''}`} aria-label={`主题颜色：${color.name}`} aria-pressed={accentDraft.toLowerCase() === color.value.toLowerCase()} title={color.name} onClick={() => { setAccentDraft(color.value); void save({ accentColor: color.value }); }} disabled={busy}>
              <span style={{ background: color.value }} />{color.name}
            </button>)}
            <label className={`accent-custom${!accentColors.some(color => color.value.toLowerCase() === accentDraft.toLowerCase()) ? ' selected' : ''}`} title="自定义主题颜色">
              <input type="color" value={accentDraft} onChange={event => setAccentDraft(event.target.value.toUpperCase())} disabled={busy} aria-label="自定义主题颜色" />
              <span className="accent-custom-chip"><Palette size={15} /></span><span>自定义</span>
            </label>
          </div>
        </section>
      </>}
      {page === 'search' && <div className="search-settings-workspace">
        {!desktop && <div className="notice">浏览器预览使用示例应用。系统快捷键、索引和独立窗口请在桌面版体验。</div>}
        <div className="index-summary"><div className="summary-icon"><Search size={21} /></div><div><strong>{status.scanning ? '正在更新应用列表' : `已收录 ${status.count} 个应用`}</strong><p>{status.updatedAt ? `最近更新 ${new Date(status.updatedAt).toLocaleTimeString('zh-CN')}` : '从开始菜单和 Windows 应用列表发现应用'}</p></div><button className="button small" disabled={status.scanning} onClick={() => void request('refresh_index').catch(error => notify(errorText(error)))}>{status.scanning ? <LoaderCircle className="spin" size={14} /> : <RefreshCw size={14} />}刷新</button></div>
        {status.error && <div className="notice error">{status.error}</div>}
        <Row title="搜索文件名" description="开启后使用后台运行的标准版或 Portable 版 Everything 搜索文件名和路径；不会读取文件内容。"><Toggle label="搜索文件名" checked={preferences.fileSearchEnabled} onChange={() => void save({ fileSearchEnabled: !preferences.fileSearchEnabled })} disabled={busy} /></Row>
        {preferences.fileSearchEnabled && fileSearchStatus && <div className="notice" role="status">
          <span>{fileSearchStatus.message || (fileSearchStatus.state === 'ready' ? 'Everything 已连接，可以搜索文件名。' : '正在检查 Everything 状态…')}</span>
          {fileSearchStatus.state !== 'ready' && <button className="button small" onClick={() => void request<FileSearchStatus>('check_everything').then(setFileSearchStatus).catch(error => notify(errorText(error)))}>重新检测</button>}
          {fileSearchStatus.state === 'ipc-unavailable' && <button className="button small" onClick={() => void request('open_everything_download').catch(error => notify(errorText(error)))}>下载 Everything</button>}
        </div>}
        <Row title="拼音与首字母匹配" description="例如输入 wx 搜索微信，vscode 搜索 Visual Studio Code。"><Toggle label="拼音与首字母匹配" checked={preferences.pinyin} onChange={() => void save({ pinyin: !preferences.pinyin })} disabled={busy} /></Row>
        <label className="filter-input"><Search size={15} /><input placeholder="筛选应用或别名…" value={filter} onChange={event => setFilter(event.target.value)} aria-label="筛选应用或别名" /></label>
        <div className="entry-list">{filtered.slice(0, 150).map(entry => <div className="entry-row" key={entry.id}><AppIcon entry={entry} /><div className="entry-copy"><strong>{entry.title}</strong><span title={entry.subtitle}>{entry.aliases.length ? entry.aliases.join('、') : entry.subtitle}</span></div><button className="text-button" onClick={() => { setEditing(entry); setAliasText(entry.aliases.join(', ')); }}>别名</button><Toggle label={`显示${entry.title}`} checked={!entry.hidden} onChange={() => void changeVisibility(entry)} /></div>)}</div>
        {filtered.length > 150 && <p className="helper">仅展示前 150 项，请输入名称缩小范围。</p>}
      </div>}
      {page === 'shortcuts' && <>
        <div className="section-actions"><span>{entries.filter(entry => entry.source === 'custom').length} 个自定义入口</span><button className="button primary" onClick={() => { setShortcut({ title: '', kind: 'directory', target: '', aliases: [] }); setShortcutAliases(''); }}><Plus size={15} />添加入口</button></div>
        <ShortcutDropPanel entries={entries} onEntriesChanged={loadEntries} notify={notify} blocked={hasOtherModal} onModalChange={setDropModalOpen}
          onEdit={input => { setShortcut(input); setShortcutAliases(input.aliases.join(', ')); }} />
        <div className="entry-list">{entries.filter(entry => entry.source === 'custom').map(entry => <div className="entry-row" key={entry.id} data-entry-id={entry.id}><AppIcon entry={entry} /><div className="entry-copy"><strong>{entry.title}</strong><span title={entry.subtitle}>{entry.subtitle}</span></div><button className="text-button" onClick={() => { setShortcut({ id: entry.id, title: entry.title, kind: entry.kind as ShortcutInput['kind'], target: entry.target.type === 'url' ? entry.target.url : entry.target.type === 'shell' ? entry.target.path : '', aliases: entry.aliases }); setShortcutAliases(entry.aliases.join(', ')); }}>编辑</button><button className="icon-button" aria-label={`删除${entry.title}`} onClick={() => void request('delete_shortcut', { id: entry.id }).then(loadEntries).catch(error => notify(errorText(error)))}><Trash2 size={15} /></button></div>)}</div>
        {!entries.some(entry => entry.source === 'custom') && <div className="empty-state settings-empty"><Folder size={30} /><strong>把常用入口放进搜索框</strong><span>添加文件夹、便携程序、文件或网址。</span></div>}
      </>}
      {page === 'plugins' && <PluginManager notify={notify} onBack={onBack} onDetailChange={setPluginDetailOpen} onModalChange={setPluginModalOpen} />}
      {page === 'developer' && <DeveloperWorkspace notify={notify} />}
      {page === 'about' && <>
        <div className="about-brand"><BrandLogo large /><h2>Qtools</h2><span>版本 {bootstrap.version}</span><p>想到，即可到达。</p></div>
        <Row title="Gitee 开源仓库" description="查看源代码、提交问题或了解项目更新。"><button className="button small about-repository-link" type="button" onClick={() => void request('open_project_repository').catch(error => notify(errorText(error)))}><GiteeIcon />在 Gitee 查看<ChevronRight size={13} /></button></Row>
        <Row title="历史记录" description="只保存已执行入口的使用次数与时间，不保存原始搜索词。"><button className="button small" onClick={() => setConfirmClear(true)}><Trash2 size={14} />清空记录</button></Row>
        <Row title="本地数据" description="设置、快捷入口、使用记录和插件数据保存在本机 SQLite 数据库。"><span className="badge"><Check size={12} />本地优先</span></Row>
        <section className="update-panel" aria-labelledby="update-heading">
          <div className="update-panel-heading"><div><h2 id="update-heading">版本与更新</h2><p>从公开 Gitee 更新源检查稳定版。默认只检查，不会自动安装。</p></div><button className="button small" disabled={!desktop || updateBusy || ['checking', 'downloading', 'preparing', 'applying'].includes(updateStatus.state)} onClick={() => void update('check_for_updates')}><RefreshCw size={13} className={updateStatus.state === 'checking' ? 'spin' : ''} />检查更新</button></div>
          <div className="update-panel-status"><span>当前版本 <b>{updateStatus.currentVersion || bootstrap.version}</b></span><span>发行类型 <b>{updateStatus.distribution || 'unknown'}</b></span><span>状态 <b>{updateStatus.state}</b></span></div>
          {updateStatus.error && <div className="notice error">{updateStatus.error}</div>}
          {updateStatus.state === 'available' && <div className="update-available"><div><strong>Qtools {updateStatus.availableVersion}</strong><span>{updateStatus.bytes ? `${Math.round(updateStatus.bytes / 1024 / 1024)} MB` : '可用更新'}{updateStatus.notes ? ` · ${updateStatus.notes}` : ''}</span></div><div className="update-panel-actions"><button className="button primary small" disabled={updateBusy} onClick={() => void update('download_update')}><LoaderCircle size={13} className={updateBusy ? 'spin' : ''} />下载更新</button><button className="button small" onClick={() => void update('ignore_update', { version: updateStatus.availableVersion })}>忽略</button></div></div>}
          {updateStatus.state === 'downloading' && <div className="notice">正在下载更新… {updateStatus.downloadedBytes && updateStatus.bytes ? `${Math.round(updateStatus.downloadedBytes / updateStatus.bytes * 100)}%` : ''}<button className="button small" onClick={() => void update('cancel_update')}>取消</button></div>}
          {updateStatus.state === 'ready' && <div className="update-available"><div><strong>更新包已验证</strong><span>退出并重启后完成更新。</span></div><button className="button primary small" disabled={updateBusy || installRequested} onClick={() => void update('install_update')}>{updateBusy ? '正在启动…' : installRequested ? '更新已启动' : '重启并更新'}</button></div>}
          {(updateStatus.state === 'preparing' || updateStatus.state === 'applying' || installRequested) && <div className="notice" role="status">{updateStatus.state === 'preparing' ? '正在准备更新并安全关闭插件…' : installRequested ? '更新已启动，Qtools 将退出并完成更新。' : '正在应用更新并重启 Qtools…'}</div>}
          {!desktop && <div className="helper">浏览器预览不会连接远程更新源，请使用桌面版测试。</div>}
        </section>
        <Row title="退出 Qtools" description="退出后全局快捷键和托盘入口将停止工作。"><button className="button small" onClick={() => void request('quit').catch(error => notify(errorText(error)))}>退出<ChevronRight size={14} /></button></Row>
      </>}
    </main>
    </div>
    {(editing || shortcut || confirmClear) && <div className="dialog-backdrop">
      <section className="edit-dialog" role="dialog" aria-modal="true" aria-labelledby="dialog-title">
        <header><h2 id="dialog-title">{editing ? `编辑别名 · ${editing.title}` : shortcut ? shortcut.id ? '编辑快捷入口' : '添加快捷入口' : '清空历史记录'}</h2><button className="icon-button" aria-label="关闭" onClick={() => { setEditing(null); setShortcut(null); setConfirmClear(false); }}><X size={17} /></button></header>
        {editing && <><label className="field-label" htmlFor="aliases">使用逗号分隔多个别名</label><input id="aliases" autoFocus className="text-input" value={aliasText} onChange={event => setAliasText(event.target.value)} /><div className="dialog-actions"><button className="button primary" onClick={() => void saveAliases()}>保存别名</button></div></>}
        {shortcut && <form onSubmit={event => { event.preventDefault(); void saveShortcut(); }}>
          <label className="field-label" htmlFor="shortcut-title">名称</label><input id="shortcut-title" className="text-input" autoFocus required maxLength={80} value={shortcut.title} onChange={event => setShortcut({ ...shortcut, title: event.target.value })} />
          <label className="field-label" htmlFor="shortcut-kind">类型</label><select id="shortcut-kind" value={shortcut.kind} onChange={event => setShortcut({ ...shortcut, kind: event.target.value as ShortcutInput['kind'] })}><option value="directory">文件夹</option><option value="file">文件 / 应用</option><option value="url">网址</option></select>
          <label className="field-label" htmlFor="shortcut-target">{shortcut.kind === 'url' ? '完整网址（http / https）' : '完整路径'}</label><input id="shortcut-target" className="text-input" required value={shortcut.target} placeholder={shortcut.kind === 'url' ? 'https://example.com' : 'D:\\Workspace'} onChange={event => setShortcut({ ...shortcut, target: event.target.value })} />
          <label className="field-label" htmlFor="shortcut-aliases">别名（可选，逗号分隔）</label><input id="shortcut-aliases" className="text-input" value={shortcutAliases} onChange={event => setShortcutAliases(event.target.value)} />
          <div className="dialog-actions"><button className="button primary" disabled={busy}>{busy ? '保存中…' : '保存入口'}</button></div>
        </form>}
        {confirmClear && <><p className="helper">这会清空使用记录，快捷入口、设置和插件数据会保留。</p><div className="dialog-actions"><button className="button" onClick={() => setConfirmClear(false)}>取消</button><button className="button primary" onClick={() => void request('clear_history').then(() => { setConfirmClear(false); notify('历史记录已清空'); }).catch(error => notify(errorText(error)))}>确认清空</button></div></>}
      </section>
    </div>}
  </div>;
}
