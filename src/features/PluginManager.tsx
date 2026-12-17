import { useEffect, useRef, useState } from 'react';
import { getCurrentWebview, type DragDropEvent } from '@tauri-apps/api/webview';
import { Activity, ArrowLeft, Check, Command, GitBranch, MoreHorizontal, PackageOpen, Search, ShieldCheck, Trash2, Upload, X } from 'lucide-react';
import { PluginIcon } from '../components/PluginIcon';
import { useEvent } from '../hooks';
import { desktop, errorText, request } from '../services/api';
import { capabilityNames, declaredCapabilities } from '../services/plugin-capabilities';
import { PluginRuntimePanel } from './PluginRuntimePanel';
import { PluginRepositories } from './PluginRepositories';
import { PluginInstallDialog } from './PluginInstallDialog';
import { PluginCommandPanel } from './PluginCommandPanel';
import { pluginVersionOrder } from '../services/plugin-version';
import type { InspectedPlugin, PluginDescriptor, PluginDiagnostic, RepositoryInspection } from '../types';
import '../plugin-platform.css';

type DesktopPrefs = { openMode?: string; closeBehavior?: string; commands?: Record<string, string> };
interface DesktopStatus {
  prefs: DesktopPrefs; tray: boolean;
  windows: { command: string; visible: boolean; minimized: boolean; safe: boolean; hit: {mode: string} }[];
}

function DesktopPanel({ plugin, notify }: { plugin: PluginDescriptor; notify: (message: string) => void }) {
  const [status, setStatus] = useState<DesktopStatus>();
  const serial = useRef(0);
  async function control(actionName: string, value: DesktopPrefs | null = null) {
    const token = ++serial.current;
    try {
      const next = await request<DesktopStatus>('desktop_control', { pluginId: plugin.id, actionName, value });
      if (token === serial.current && next?.prefs && Array.isArray(next.windows)) setStatus(next);
    } catch (error) { if (actionName !== 'get') notify(errorText(error)); }
  }
  useEffect(() => {
    const refresh = () => void control('get');
    refresh();
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, [plugin.id]);
  if (!status) return null;
  const { prefs, windows, tray } = status;
  const views = plugin.commands.filter(c => !c.mode || c.mode === 'view');
  const save = (patch: DesktopPrefs) => void control('save', { ...prefs, ...patch });
  const mode = (id?: string) => <select aria-label={id ? '打开方式 ' + id : '默认打开方式'}
    value={(id ? prefs.commands?.[id] : prefs.openMode) ?? ''}
    onChange={e => {
      const value = e.target.value || undefined;
      if (!id) return save({ openMode: value });
      const commands = { ...prefs.commands };
      if (value) commands[id] = value;
      else delete commands[id];
      save({ commands });
    }}>
    <option value="">{id ? '使用默认方式' : '跟随插件'}</option>
    <option value="embedded">主搜索框</option><option value="detached">独立窗口</option>
  </select>;
  return <section><h3>窗口与托盘</h3>
    {views.length > 0 && <>
      <label className="plugin-detail-info-row">默认打开方式{mode()}</label>
      {views.length > 1 && views.map(c => <label className="plugin-detail-info-row" key={c.id}>{c.title}{mode(c.id)}</label>)}
      <label className="plugin-detail-info-row">关闭独立窗口时<select value={prefs.closeBehavior ?? ''}
        onChange={e => save({ closeBehavior: e.target.value || undefined })}>
        <option value="">跟随插件</option><option value="close">关闭窗口</option><option value="hideToTray">隐藏到托盘</option>
      </select></label>
    </>}
    <p>专属托盘{tray ? '已启用' : '未启用'} · {windows.length ? windows.map(w => w.command + ' ' + (w.minimized ? '最小化' : !w.visible ? '已隐藏' : w.safe ? '安全布局' : w.hit.mode === 'passthrough' ? '鼠标穿透' : '已显示')).join('、') : '无独立窗口'}</p>
    <div style={{display:'flex', gap:6, flexWrap:'wrap'}}>
      {windows.length > 0 && [['show','显示'],['recover','恢复可操作窗口'],['resetLayout','恢复插件布局'],['close','强制关闭窗口']].map(([key,title]) =>
        <button className="button small" key={key} onClick={() => void control(key)}>{title}</button>)}
      <button className="button small" onClick={() => void control('exit')}>退出插件</button>
      <button className="button small" onClick={() => void control('save', {})}>重置偏好</button>
      <button className="button small" onClick={() => void control('get')}>刷新状态</button>
    </div>
  </section>;
}

function Toggle({ checked, onChange, label, disabled }: { checked: boolean; onChange: () => void; label: string; disabled?: boolean }) {
  return <button className="toggle" role="switch" aria-checked={checked} aria-label={label} onClick={onChange} disabled={disabled}><span /></button>;
}

function encodeBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let encoded = '';
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    encoded += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(encoded);
}

export { pluginVersionOrder } from '../services/plugin-version';

const detailRoute = (id: string, tab: PluginDetailTab) => `#plugin/${encodeURIComponent(id)}/${tab}`;
function readDetailRoute(): { id: string; tab: PluginDetailTab } | null {
  const match = window.location.hash.match(/^#plugin\/([^/]+)\/(overview|permissions|diagnostics)$/);
  if (!match) return null;
  try { return { id: decodeURIComponent(match[1]), tab: match[2] as PluginDetailTab }; }
  catch { return null; }
}
function clearDetailRoute() {
  if (window.location.hash.startsWith('#plugin/')) window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
}

type PluginDetailTab = 'overview' | 'permissions' | 'diagnostics';

function PluginAccessPanel({ plugin, notify, section }: { plugin: PluginDescriptor; notify: (message: string) => void; section: Exclude<PluginDetailTab, 'overview'> }) {
  const [diagnostic, setDiagnostic] = useState<PluginDiagnostic | null>(null);
  const [backups, setBackups] = useState<{ id: string; createdAt: number; version: string }[]>([]);
  const [busy, setBusy] = useState(false);
  const [credentials, setCredentials] = useState(false);
  const [credentialId, setCredentialId] = useState('');
  const [origin, setOrigin] = useState('');
  const [headerName, setHeaderName] = useState('Authorization');
  const [secret, setSecret] = useState('');
  const [savedCredentials, setSavedCredentials] = useState<{ credentialId: string; origin: string; headerName: string; packageHash: string }[]>([]);
  const loadUsage = async () => {
    const details = await request<PluginDiagnostic>('plugin_diagnostics', { pluginId: plugin.id });
    setDiagnostic(details || {});
  };
  useEffect(() => { if (section === 'permissions') void loadUsage().catch(error => notify(errorText(error))); }, [plugin.id, plugin.packageHash, section]);
  const inspect = async () => {
    setBusy(true);
    try {
      const [details, saved] = await Promise.all([
        request<PluginDiagnostic>('plugin_diagnostics', { pluginId: plugin.id }),
        request<typeof backups>('list_plugin_data_backups', { pluginId: plugin.id }),
      ]);
      setDiagnostic(details || {}); setBackups(Array.isArray(saved) ? saved : []);
    } catch (error) { notify(errorText(error)); }
    finally { setBusy(false); }
  };
  const restore = async (backupId: string) => {
    if (!window.confirm(`恢复“${plugin.name}”的数据备份？当前运行中的插件会话将结束，插件独立存储将替换为此备份。`)) return;
    setBusy(true);
    try { await request('restore_plugin_data_backup', { pluginId: plugin.id, backupId }); notify('插件数据备份已恢复。'); await inspect(); }
    catch (error) { notify(errorText(error)); }
    finally { setBusy(false); }
  };
  const saveCredential = async () => {
    if (!credentialId.trim() || !origin.trim() || !headerName.trim() || !secret) { notify('请填写凭据 ID、完整来源、请求头名称和密钥。'); return; }
    setBusy(true);
    try {
      await request('set_plugin_credentials', { pluginId: plugin.id, credentialId: credentialId.trim(), origin: origin.trim(), headerName: headerName.trim(), secret });
      setSecret(''); await loadCredentials(); notify('凭据已保存。');
    } catch (error) { notify(errorText(error)); }
    finally { setBusy(false); }
  };
  const loadCredentials = async () => {
    const saved = await request<typeof savedCredentials>('list_plugin_credentials', { pluginId: plugin.id });
    setSavedCredentials(Array.isArray(saved) ? saved : []);
  };
  const toggleCredentials = async () => {
    if (credentials) { setCredentials(false); setSecret(''); return; }
    try { await loadCredentials(); setCredentials(true); } catch (error) { notify(errorText(error)); }
  };
  const deleteCredential = async (id: string) => {
    if (!window.confirm(`删除凭据“${id}”？该插件将无法继续使用此凭据发送新的请求。`)) return;
    setBusy(true);
    try { await request('delete_plugin_credential', { pluginId: plugin.id, credentialId: id }); await loadCredentials(); notify('服务凭据已删除。'); }
    catch (error) { notify(errorText(error)); }
    finally { setBusy(false); }
  };
  const exportDiagnostic = () => {
    const blob = new Blob([JSON.stringify(diagnostic, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a'); anchor.href = url; anchor.download = `${plugin.id}-diagnostics.json`;
    document.body.append(anchor); anchor.click(); anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const cancelTask = async (taskId: string) => {
    setBusy(true);
    try { await request('cancel_plugin_task', { pluginId: plugin.id, taskId }); await inspect(); notify('已请求取消此任务，已完成的操作不会回滚。'); }
    catch (error) { notify(errorText(error)); }
    finally { setBusy(false); }
  };
  const declared = declaredCapabilities(plugin);
  const observed = diagnostic?.capabilities ?? [];
  return <>
    {section === 'permissions' && <>
      <section className="plugin-permission-summary" aria-label={`${plugin.name}能力声明`}>
        <h3>声明能力</h3><p>以下信息由插件作者提供，用于说明插件用途。Qtools 不按声明或授权范围拦截调用。</p>
        {plugin.backend && <p className="plugin-runtime-disclosure">此插件具有完整的本机 Node 执行能力，可使用文件、网络、子进程和原生模块。下方记录仅包含经 Qtools 宿主 API 发起的调用。</p>}
        {declared.length ? declared.map(item => <div className="plugin-installed-permissions-row" key={item.id}>
          <span><b>{capabilityNames[item.id] || item.id}</b><small>{item.reason}</small><code>{item.id}</code></span>
          <span className="plugin-capability-badge">已声明</span>
        </div>) : <p className="plugin-grant-empty">此插件没有声明额外能力。</p>}
      </section>
      <section className="plugin-capability-usage" aria-label={`${plugin.name}宿主能力使用记录`}>
        <div className="plugin-detail-section-heading"><div><h3>宿主能力使用记录</h3><p>记录方法、时间、次数和执行结果，不收集文件内容、剪贴板正文或密钥。直接 Node、原生模块和子进程行为无法完整观察。</p></div><button className="button small" onClick={() => void loadUsage().catch(error => notify(errorText(error)))}>刷新记录</button></div>
        {observed.length ? observed.map(item => <div className="plugin-installed-permissions-row" key={item.permission}>
          <span><b>{capabilityNames[item.permission] || item.permission}</b><code>{item.permission}</code><small>{item.count} 次 · 最近 {new Date(item.lastUsedAt).toLocaleString()} · {item.lastResult}</small></span>
          <span className={`plugin-capability-badge${item.declared ? '' : ' undeclared'}`}>{item.declared ? '已声明' : '未声明'}</span>
        </div>) : <p className="plugin-grant-empty">尚未观察到宿主能力调用。</p>}
        {diagnostic?.audit?.length ? <details><summary>最近调用</summary><div className="plugin-capability-events">{diagnostic.audit.slice(-50).reverse().map((item, index) => <div key={index}><code>{item.method || item.permission}</code><span>{item.source === 'node' ? 'Node' : 'UI'} · {item.code || 'OK'}{typeof item.durationMs === 'number' ? ` · ${item.durationMs} ms` : ''}</span><small>{item.time || item.timestamp ? new Date(item.time ?? item.timestamp!).toLocaleString() : ''}</small></div>)}</div></details> : null}
      </section>
      <div className="plugin-platform-actions"><button className="button small" onClick={() => void toggleCredentials()}>{credentials ? '收起服务凭据' : '管理服务凭据'}</button></div>
      {credentials && <form className="plugin-diagnostics plugin-credential-form" onSubmit={event => { event.preventDefault(); void saveCredential(); }}>
        <h3>由 Qtools 保存的服务凭据</h3><p>密钥只注入到指定来源的网络请求，插件无法读取密钥原文。</p>
        {savedCredentials.length ? savedCredentials.map(saved => <div className="plugin-credential-row" key={saved.credentialId}><div><strong>{saved.credentialId}</strong><code>{saved.origin} · {saved.headerName}</code>{saved.packageHash !== plugin.packageHash && <small>插件内容已更新，请检查凭据配置</small>}</div><button type="button" className="button small" disabled={busy} onClick={() => void deleteCredential(saved.credentialId)}>删除凭据</button></div>) : <p>尚未保存服务凭据。</p>}
        <label>凭据 ID<input value={credentialId} onChange={event => setCredentialId(event.target.value)} autoComplete="off" /></label>
        <label>来源<input value={origin} onChange={event => setOrigin(event.target.value)} placeholder="https://api.example.com" autoComplete="off" /></label>
        <label>请求头<input value={headerName} onChange={event => setHeaderName(event.target.value)} autoComplete="off" /></label>
        <label>密钥<input type="password" value={secret} onChange={event => setSecret(event.target.value)} autoComplete="new-password" /></label>
        <button className="button primary small" type="submit" disabled={busy}>保存凭据</button>
      </form>}
    </>}
    {section === 'diagnostics' && <>
      <div className="plugin-platform-actions"><button className="button small" disabled={busy} onClick={() => void inspect()}><Activity size={13} />{busy ? '正在读取…' : '运行诊断与备份'}</button></div>
      {diagnostic && <section className="plugin-diagnostics" aria-label={`${plugin.name}运行诊断`}>
        <header><h3>运行诊断</h3><button className="button small" onClick={exportDiagnostic}>导出诊断</button><button className="button small" onClick={() => { void navigator.clipboard.writeText(JSON.stringify(diagnostic, null, 2)).then(() => notify('诊断信息已复制。')).catch(error => notify(errorText(error))); }}>复制诊断</button><button className="button small" onClick={() => setDiagnostic(null)}>清除结果</button></header>
        <p>包含任务、错误码、时间和耗时等元数据；不包含请求正文、文件内容或密钥。</p><pre>{JSON.stringify(diagnostic, null, 2)}</pre>
        <h3>运行事件</h3>{diagnostic.runtime?.length ? diagnostic.runtime.slice().reverse().map((report, index) => <div className="plugin-running-task" key={`${report.sessionId}-${report.time}-${index}`}><code>{report.kind} · {new Date(report.time).toLocaleString()}</code><small>{JSON.stringify(report.metadata)}</small></div>) : <p>没有记录到运行时错误或 console 元数据。</p>}
        <h3>正在运行的任务</h3>{diagnostic.tasks?.length ? diagnostic.tasks.map(task => {
          const taskId = task.taskId || task.id;
          return <div className="plugin-running-task" key={taskId}><code>{task.method || '插件任务'}{taskId ? ` · ${taskId}` : ''}</code>{taskId && <button className="button small" disabled={busy} onClick={() => void cancelTask(taskId)}>取消任务</button>}</div>;
        }) : <p>当前没有正在运行的任务。</p>}
      </section>}
      <section className="plugin-diagnostics plugin-backups">
        <h3>插件数据备份</h3>
        {backups.length ? backups.map(backup => <div key={backup.id}><span>v{backup.version} · {new Date(backup.createdAt).toLocaleString()}</span><button className="button small" disabled={busy} onClick={() => void restore(backup.id)}>恢复数据备份</button></div>) : <p>运行诊断后会检查可恢复的升级备份。</p>}
      </section>
    </>}
  </>;
}

export function PluginManager({ notify, onBack, onDetailChange, onModalChange, installDrop, onDropConsumed }: {
  notify: (message: string) => void; onBack?: () => void; onDetailChange?: (open: boolean) => void; onModalChange?: (open: boolean) => void;
  installDrop?: { path: string } | null; onDropConsumed?: (value: null) => void;
}) {
  const [plugins, setPlugins] = useState<PluginDescriptor[]>([]);
  const [inspected, setInspected] = useState<InspectedPlugin | null>(null);
  const [packageBase64, setPackageBase64] = useState('');
  const [packagePath, setPackagePath] = useState('');
  const [localBusy, setBusy] = useState(false);
  const [repositoryBusy, setRepositoryBusy] = useState(false);
  const busy = localBusy || repositoryBusy;
  const [selectedPluginId, setSelectedPluginId] = useState<string | null>(null);
  const selectedPluginRef = useRef<string | null>(null);
  const [detailTab, setDetailTab] = useState<PluginDetailTab>('overview');
  const [statusFilter, setStatusFilter] = useState<'all' | 'enabled' | 'disabled'>('all');
  const [query, setQuery] = useState('');
  const [sortBy, setSortBy] = useState<'recent' | 'name'>('recent');
  const [pluginsLoaded, setPluginsLoaded] = useState(false);
  const workspaceRef = useRef<HTMLDivElement>(null);
  const packageInputRef = useRef<HTMLInputElement>(null);
  const detailBackRef = useRef<HTMLButtonElement>(null);
  const listScrollTop = useRef(0);
  const returnFocusId = useRef<string | null>(null);
  const cardRefs = useRef(new Map<string, HTMLButtonElement>());
  const [allowDowngrade, setAllowDowngrade] = useState(false);
  const [devReinstall, setDevReinstall] = useState(false);
  const [resetData, setResetData] = useState(false);
  const [page, setPage] = useState<'installed' | 'repositories'>('installed');
  const [sources, setSources] = useState<Record<string, string>>({});
  const [repositoryInspection, setRepositoryInspection] = useState<RepositoryInspection | null>(null);
  const [confirmSourceChange, setConfirmSourceChange] = useState(false);
  const inspectionReturnFocus = useRef<HTMLElement | null>(null);
  const installing = useRef(false);
  const inspectionActive = useRef(false);
  const inspectionGeneration = useRef(0);
  const dragState = useRef({ busy: false, previewOpen: false });
  const inspectDroppedPackage = useRef<(path: string) => void>(() => {});
  const [pluginDragging, setPluginDragging] = useState(false);
  const [pluginDragCount, setPluginDragCount] = useState(0);
  const previewOpen = Boolean(inspected);
  dragState.current = { busy, previewOpen };
  useEffect(() => { onModalChange?.(previewOpen); }, [previewOpen, onModalChange]);
  useEffect(() => () => { onModalChange?.(false); }, [onModalChange]);
  useEffect(() => () => { inspectionGeneration.current += 1; }, []);
  const loadSources = () => request<Record<string, string>>('list_plugin_sources').then(next => {
    setSources(next && typeof next === 'object' && !Array.isArray(next) ? next : {});
  }).catch(error => notify(errorText(error)));
  const setActivePlugin = (id: string | null, tab: PluginDetailTab = 'overview') => {
    selectedPluginRef.current = id;
    setSelectedPluginId(id);
    setDetailTab(tab);
    onDetailChange?.(Boolean(id));
  };
  const load = () => request<PluginDescriptor[]>('list_plugins').then(next => {
    const safePlugins = Array.isArray(next) ? next : [];
    setPlugins(safePlugins);
    setPluginsLoaded(true);
    if (selectedPluginRef.current && !safePlugins.some(item => item.id === selectedPluginRef.current)) {
      clearDetailRoute(); setActivePlugin(null); requestAnimationFrame(() => { if (workspaceRef.current) workspaceRef.current.scrollTop = listScrollTop.current; });
    }
    return safePlugins;
  }).catch(error => { setPluginsLoaded(true); notify(errorText(error)); return []; });
  useEffect(() => { void load(); void loadSources(); }, []);
  useEvent('plugins-changed', () => { void load(); void loadSources(); });

  useEffect(() => {
    if (!desktop) return;
    let disposed = false;
    let stop: (() => void) | undefined;
    let dragCount = 0;
    const isPluginPackage = (path: string) => path.toLowerCase().endsWith('.qplugin');
    const inside = (event: Exclude<DragDropEvent, { type: 'leave' }>) => {
      const bounds = workspaceRef.current?.getBoundingClientRect();
      if (!bounds) return false;
      const scale = window.devicePixelRatio || 1;
      const x = event.position.x / scale;
      const y = event.position.y / scale;
      return x >= bounds.left && x <= bounds.right && y >= bounds.top && y <= bounds.bottom;
    };
    // `desktop` is mocked independently in browser based component tests and
    // older embedded hosts may not expose the webview metadata yet. Treat an
    // unavailable native event bridge as a no-op; file-picker installation
    // remains available in that case.
    let webview: ReturnType<typeof getCurrentWebview>;
    try { webview = getCurrentWebview(); } catch { return () => { disposed = true; }; }
    void webview.onDragDropEvent(({ payload }) => {
      if (disposed) return;
      if (payload.type === 'leave') {
        dragCount = 0; setPluginDragging(false); setPluginDragCount(0); return;
      }
      if (payload.type === 'enter') dragCount = payload.paths.filter(isPluginPackage).length;
      const within = inside(payload);
      const available = !inspectionActive.current && !dragState.current.busy && !dragState.current.previewOpen;
      if (payload.type === 'drop') {
        setPluginDragging(false); setPluginDragCount(0); dragCount = 0;
        if (!within) return;
        if (!available) { notify('请先完成当前插件操作，再拖入新的插件包。'); return; }
        if (payload.paths.length !== 1 || !isPluginPackage(payload.paths[0])) {
          notify('请一次拖入一个 .qplugin 插件包。'); return;
        }
        inspectDroppedPackage.current(payload.paths[0]);
      } else {
        setPluginDragging(within && available && dragCount > 0);
        setPluginDragCount(dragCount);
      }
    }).then(unlisten => { if (disposed) unlisten(); else stop = unlisten; })
      .catch(reason => { if (!disposed) notify(`插件拖放监听未能启动：${errorText(reason)}`); });
    return () => { disposed = true; stop?.(); };
  }, [notify]);

  useEffect(() => {
    const workspace = workspaceRef.current;
    workspace?.classList.toggle('plugin-drop-active', pluginDragging);
    return () => { workspace?.classList.remove('plugin-drop-active'); };
  }, [pluginDragging]);

  useEffect(() => {
    if (!pluginsLoaded) return;
    const syncRoute = () => {
      const route = readDetailRoute();
      if (route && plugins.some(item => item.id === route.id)) {
        if (!selectedPluginRef.current && workspaceRef.current) listScrollTop.current = workspaceRef.current.scrollTop;
        setActivePlugin(route.id, route.tab);
        return;
      }
      if (route) clearDetailRoute();
      if (selectedPluginRef.current) {
        setActivePlugin(null);
        requestAnimationFrame(() => {
          if (workspaceRef.current) workspaceRef.current.scrollTop = listScrollTop.current;
          const previous = returnFocusId.current ? cardRefs.current.get(returnFocusId.current) : null;
          previous?.focus();
        });
      }
    };
    window.addEventListener('popstate', syncRoute);
    window.addEventListener('hashchange', syncRoute);
    syncRoute();
    return () => { window.removeEventListener('popstate', syncRoute); window.removeEventListener('hashchange', syncRoute); };
  }, [plugins, pluginsLoaded]);

  useEffect(() => {
    if (!selectedPluginId) return;
    const frame = requestAnimationFrame(() => detailBackRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [selectedPluginId]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !selectedPluginRef.current || document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      if (event.target instanceof Element && event.target.closest('[data-shortcut-recording="true"]')) return;
      event.preventDefault(); event.stopImmediatePropagation();
      returnToList();
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  });

  useEffect(() => () => { onDetailChange?.(false); if (selectedPluginRef.current) clearDetailRoute(); }, [onDetailChange]);

  const openDetail = (id: string, tab: PluginDetailTab = 'overview', focusTarget?: HTMLButtonElement | null) => {
    if (!plugins.some(plugin => plugin.id === id)) return;
    if (!selectedPluginRef.current) {
      listScrollTop.current = workspaceRef.current?.scrollTop ?? 0;
      returnFocusId.current = id;
    }
    if (focusTarget) cardRefs.current.set(id, focusTarget);
    window.history.pushState({ ...(window.history.state || {}), qtoolsPluginDetail: true }, '', `${window.location.pathname}${window.location.search}${detailRoute(id, tab)}`);
    setActivePlugin(id, tab);
    requestAnimationFrame(() => { if (workspaceRef.current) workspaceRef.current.scrollTop = 0; detailBackRef.current?.focus(); });
  };

  const returnToList = () => {
    if (!selectedPluginRef.current) return;
    if (window.history.state?.qtoolsPluginDetail) window.history.back();
    else clearDetailRoute();
    setActivePlugin(null);
    requestAnimationFrame(() => {
      if (workspaceRef.current) workspaceRef.current.scrollTop = listScrollTop.current;
      const previous = returnFocusId.current ? cardRefs.current.get(returnFocusId.current) : null;
      previous?.focus();
    });
  };

  const changeTab = (tab: PluginDetailTab) => {
    if (!selectedPluginRef.current) return;
    window.history.replaceState(window.history.state, '', `${window.location.pathname}${window.location.search}${detailRoute(selectedPluginRef.current, tab)}`);
    setDetailTab(tab);
  };

  const inspect = async (file?: File, returnFocus?: HTMLElement, droppedPath?: string) => {
    if ((!file && !droppedPath) || inspectionActive.current || busy || inspected) return;
    const fileName = file?.name ?? droppedPath ?? '';
    if (!fileName.toLowerCase().endsWith('.qplugin')) { notify('请选择 .qplugin 插件包。'); return; }
    if (file && file.size > 256 * 1024 * 1024) { notify('插件包不能超过 256 MiB。'); return; }
    // Native drops can arrive before React commits the busy state. Keep this
    // guard through the preview so a later drop cannot replace its package.
    inspectionActive.current = true;
    const generation = inspectionGeneration.current;
    inspectionReturnFocus.current = returnFocus ?? packageInputRef.current ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    setBusy(true);
    try {
      const encoded = file ? encodeBase64(await file.arrayBuffer()) : '';
      if (inspectionGeneration.current !== generation) return;
      const result = await request<InspectedPlugin>('inspect_plugin', droppedPath ? { packagePath: droppedPath } : { packageBase64: encoded });
      if (inspectionGeneration.current !== generation) return;
      setRepositoryInspection(null); setConfirmSourceChange(false);
      setPackageBase64(encoded); setPackagePath(droppedPath ?? ''); setInspected(result); setAllowDowngrade(false); setDevReinstall(false); setResetData(false);
      notify(`已检查 ${result.manifest.name}，请查看来源、能力说明和更新内容。`);
    } catch (error) {
      if (inspectionGeneration.current !== generation) return;
      inspectionActive.current = false; setInspected(null); setPackageBase64(''); setPackagePath(''); notify(errorText(error));
    } finally { if (inspectionGeneration.current === generation) setBusy(false); }
  };
  inspectDroppedPackage.current = path => { void inspect(undefined, packageInputRef.current ?? undefined, path); };
  useEffect(() => {
    if (!installDrop) return;
    let disposed = false;
    queueMicrotask(() => {
      if (disposed) return;
      onDropConsumed?.(null);
      if (inspectionActive.current || dragState.current.busy || dragState.current.previewOpen) {
        notify('请先完成当前插件操作，再拖入新的插件包。');
        return;
      }
      inspectDroppedPackage.current(installDrop.path);
    });
    return () => { disposed = true; };
  }, [installDrop, onDropConsumed, notify]);

  const inspectRepository = (result: RepositoryInspection, returnFocus?: HTMLElement) => {
    if (inspectionActive.current) return;
    inspectionActive.current = true;
    inspectionReturnFocus.current = returnFocus ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    setPackageBase64(''); setPackagePath(''); setInspected(result.inspected); setRepositoryInspection(result); setConfirmSourceChange(false);
    setAllowDowngrade(false); setDevReinstall(false); setResetData(false);
    notify(`已检查 ${result.inspected.manifest.name}，请确认来源、能力说明和更新内容。`);
  };

  const clearInspection = () => {
    inspectionActive.current = false;
    setInspected(null); setPackageBase64(''); setPackagePath(''); setRepositoryInspection(null); setConfirmSourceChange(false);
    setAllowDowngrade(false); setDevReinstall(false); setResetData(false);
  };
  const cancelInspection = () => {
    if (!busy && !installing.current) clearInspection();
  };

  const install = async () => {
    if (!inspected || !packageBase64 && !packagePath && !repositoryInspection || busy || installing.current || installBlocked) return;
    installing.current = true;
    setBusy(true);
    try {
      const options = { expectedHash: inspected.packageHash, grantedPermissions: [], allowDowngrade, devReinstall, resetData };
      if (repositoryInspection) await request('install_repository_plugin', { ...options, repositoryUrl: repositoryInspection.repositoryUrl, pluginId: inspected.manifest.id, confirmSourceChange });
      else await request('install_plugin', packagePath ? { ...options, packagePath } : { ...options, packageBase64 });
      const wasRepository = Boolean(repositoryInspection);
      await load(); await loadSources(); clearInspection(); notify(wasRepository ? '插件已安装并关联仓库，可以在搜索框中查找它的命令。' : '插件已安装，可以在搜索框中查找它的命令。');
    } catch (error) { notify(errorText(error)); }
    finally { installing.current = false; setBusy(false); }
  };

  const updateEnabled = async (plugin: PluginDescriptor) => {
    setBusy(true);
    try { await request('set_plugin_enabled', { pluginId: plugin.id, enabled: !plugin.enabled }); await load(); }
    catch (error) { notify(errorText(error)); }
    finally { setBusy(false); }
  };

  const uninstall = async (plugin: PluginDescriptor) => {
    if (!window.confirm(`确定卸载“${plugin.name}”吗？这也会删除它保存的本地数据。`)) return;
    setBusy(true);
    try { await request('uninstall_plugin', { pluginId: plugin.id }); await load(); notify(`${plugin.name} 已卸载。`); }
    catch (error) { notify(errorText(error)); }
    finally { setBusy(false); }
  };

  const normalizedQuery = query.trim().toLocaleLowerCase();
  const filteredPlugins = plugins.filter(plugin => {
    if (statusFilter === 'enabled' && !plugin.enabled || statusFilter === 'disabled' && plugin.enabled) return false;
    if (!normalizedQuery) return true;
    const searchText = [plugin.name, plugin.id, plugin.description, plugin.publisher, ...plugin.commands.flatMap(command => [command.title, ...command.keywords])].join(' ').toLocaleLowerCase();
    return searchText.includes(normalizedQuery);
  });
  const visiblePlugins = sortBy === 'name' ? [...filteredPlugins].sort((left, right) => left.name.localeCompare(right.name, 'zh-CN')) : filteredPlugins;
  const selectedPlugin = plugins.find(plugin => plugin.id === selectedPluginId);
  const enabledCount = plugins.filter(plugin => plugin.enabled).length;
  const disabledCount = plugins.length - enabledCount;
  const selectFile = (event: React.ChangeEvent<HTMLInputElement>) => {
    void inspect(event.target.files?.[0], event.currentTarget); event.currentTarget.value = '';
  };

  const existing = inspected ? plugins.find(item => item.id === inspected.manifest.id) : undefined;
  const versionOrder = inspected && existing ? pluginVersionOrder(inspected.manifest.version, existing.version) : null;
  const samePackage = existing?.packageHash === inspected?.packageHash;
  const sameVersionChanged = versionOrder === 0 && !samePackage;
  const previousDataVersion = existing?.data?.version ?? 1;
  const targetDataVersion = inspected?.manifest.data?.version ?? 1;
  const incompatibleData = Boolean(existing && previousDataVersion !== targetDataVersion && !inspected?.manifest.data?.compatibleVersions?.includes(previousDataVersion));
  const sourceAssociation = Boolean(repositoryInspection?.requiresSourceConfirmation);
  const installBlocked = Boolean(samePackage && !sourceAssociation || versionOrder !== null && versionOrder < 0 && !allowDowngrade || sameVersionChanged && !devReinstall || incompatibleData && !resetData || sourceAssociation && !confirmSourceChange);

  return <div className="plugin-manager">
    {!desktop && <div className="notice">插件包安装和运行需要 Qtools 桌面版。浏览器预览不会执行插件代码。</div>}
    <header className="plugin-manager-heading">
      <div><h1>插件管理</h1><p>把顺手的能力留在这里，让每一个小工具各尽其用。</p></div>
      <div className="plugin-manager-actions">{onBack && <button className="button small" onClick={onBack}><ArrowLeft size={14} />返回搜索</button>}
        <button type="button" className="button" disabled={busy} onClick={() => { if (selectedPluginRef.current) { clearDetailRoute(); setActivePlugin(null); } setPage('repositories'); }}><GitBranch size={14} />从仓库安装</button>
        <label className={`button primary plugin-install-button${busy ? ' disabled' : ''}`}><Upload size={14} />{busy ? '正在检查…' : '安装本地插件'}<input ref={packageInputRef} type="file" accept=".qplugin" disabled={busy || !desktop} onChange={selectFile} /></label>
      </div>
    </header>
    <div className={`plugin-manager-workspace-frame${pluginDragging ? ' is-plugin-dragging' : ''}`}>
    <div className="plugin-manager-workspace" ref={workspaceRef} tabIndex={-1}>
    {!selectedPlugin && <nav className="plugin-library-tabs" aria-label="插件管理栏目"><button type="button" aria-pressed={page === 'installed'} onClick={() => setPage('installed')}>已安装<span>{plugins.length}</span></button><button type="button" aria-pressed={page === 'repositories'} onClick={() => setPage('repositories')}>仓库订阅</button></nav>}
    <PluginRepositories active={!selectedPlugin && page === 'repositories'} plugins={plugins} sources={sources} disabled={localBusy} autoCheckPaused={previewOpen} notify={notify} onInspect={inspectRepository} onBusyChange={setRepositoryBusy} />
    {!selectedPlugin && page === 'installed' && <>
      <div className="plugin-filterbar">
        <div className="plugin-status-filters" role="group" aria-label="插件状态筛选">
          {([['all', '全部', plugins.length], ['enabled', '已启用', enabledCount], ['disabled', '已停用', disabledCount]] as const).map(([id, label, count]) => <button key={id} className={statusFilter === id ? 'active' : ''} aria-pressed={statusFilter === id} onClick={() => setStatusFilter(id)}>{label}<span>{count}</span></button>)}
        </div>
        <label className="plugin-search"><Search size={14} /><input type="search" placeholder="搜索插件或命令" aria-label="搜索插件或命令" value={query} onChange={event => setQuery(event.target.value)} /></label>
        <select className="plugin-sort" aria-label="排列顺序" value={sortBy} onChange={event => setSortBy(event.target.value as typeof sortBy)}><option value="recent">最近安装</option><option value="name">名称排序</option></select>
      </div>
      <div className="plugin-list-summary"><strong>{normalizedQuery ? '搜索结果' : '你的插件'} · {visiblePlugins.length} 个</strong><span>停用插件会结束它的界面会话和后台任务。</span></div>
      {visiblePlugins.length ? <div className="plugin-card-grid" aria-label="已安装插件">{visiblePlugins.map(plugin => <article className="plugin-card" key={plugin.id}>
        <div className="plugin-card-top">
          <button className="plugin-card-open" data-plugin-card={plugin.id} ref={element => { if (element) cardRefs.current.set(plugin.id, element); else cardRefs.current.delete(plugin.id); }} onClick={event => openDetail(plugin.id, 'overview', event.currentTarget)} aria-label={`查看${plugin.name}详情`}>
            <PluginIcon icon={plugin.icon} className="plugin-card-icon" /><span className="plugin-card-copy"><strong>{plugin.name}<small>v{plugin.version}</small></strong><span>{plugin.description || '暂无插件说明'}</span></span>
          </button>
          <button className="icon-button plugin-card-more" aria-label={`管理${plugin.name}`} title="查看详情" onClick={event => openDetail(plugin.id, 'overview', event.currentTarget)}><MoreHorizontal size={17} /></button>
        </div>
        <div className="plugin-card-footer">
          <span className="plugin-card-pill"><Command size={12} />{plugin.commands.length} 个命令</span>
          {declaredCapabilities(plugin).length > 0 && <span className="plugin-card-pill"><ShieldCheck size={12} />{declaredCapabilities(plugin).length} 项声明能力</span>}
          <span className={`plugin-status${plugin.enabled ? '' : ' off'}`}><i />{plugin.enabled ? '已启用' : '已停用'}</span>
          <Toggle checked={plugin.enabled} onChange={() => void updateEnabled(plugin)} label={`${plugin.enabled ? '停用' : '启用'}${plugin.name}`} disabled={busy} />
        </div>
      </article>)}</div> : <div className="empty-state plugin-empty"><PackageOpen size={28} /><strong>{plugins.length ? '没有找到匹配的插件' : '从第一个小工具开始'}</strong><span>{plugins.length ? '试试其他关键词，或切换上方筛选。' : '点击右上角安装本地 .qplugin 文件。'}</span></div>}
      {plugins.length > 0 && <p className="plugin-list-hint"><Command size={13} />启用的插件可以直接在 Qtools 搜索框中唤起。</p>}
    </>}
    {selectedPlugin && <section className="plugin-detail-page" aria-labelledby="plugin-detail-title">
      <div className="plugin-detail-topline"><button ref={detailBackRef} className="plugin-detail-back" onClick={returnToList}><ArrowLeft size={14} />返回插件列表</button><span>插件管理 <span aria-hidden="true">/</span> 插件详情</span></div>
      <header className="plugin-detail-hero">
        <PluginIcon icon={selectedPlugin.icon} className="plugin-detail-icon" size={27} />
        <div className="plugin-detail-identity"><h2 id="plugin-detail-title">{selectedPlugin.name}</h2><p>v{selectedPlugin.version} · {sources[selectedPlugin.id] ? '已关联仓库' : '本地安装'} · {`清单 v${selectedPlugin.manifestVersion ?? 1}${selectedPlugin.backend ? ' · Node 后台' : ''}`}</p></div>
        <div className="plugin-detail-actions"><span className={`plugin-status${selectedPlugin.enabled ? '' : ' off'}`}><i />{selectedPlugin.enabled ? '已启用' : '已停用'}</span><Toggle checked={selectedPlugin.enabled} onChange={() => void updateEnabled(selectedPlugin)} label={`${selectedPlugin.enabled ? '停用' : '启用'}${selectedPlugin.name}`} disabled={busy} /></div>
      </header>
      <nav className="plugin-detail-tabs" role="tablist" aria-label="插件详情栏目">
        {([['overview', '概览'], ['permissions', '能力披露'], ['diagnostics', '诊断与数据']] as const).map(([id, label]) => <button key={id} type="button" role="tab" aria-selected={detailTab === id} onClick={() => changeTab(id)}>{label}</button>)}
      </nav>
      <div className="plugin-detail-content" role="tabpanel">
        {detailTab === 'overview' && <div className="plugin-overview">
          <p className="plugin-detail-intro">{selectedPlugin.description || '暂无插件说明'}<br />从搜索框中唤起命令，或将所选内容交给插件处理。</p>
          {sources[selectedPlugin.id] && <div className="plugin-update-detail"><strong>更新来源</strong><code>{sources[selectedPlugin.id]}</code><span>在「仓库订阅」中检查更新。停止订阅会保留此来源记录和已安装插件。</span></div>}
          <section><h3>插件信息</h3><div className="plugin-detail-info-row"><span>插件 ID</span><code>{selectedPlugin.id}</code></div><div className="plugin-detail-info-row"><span>版本</span><span>{selectedPlugin.version}</span></div><div className="plugin-detail-info-row"><span>发布者</span><span>{selectedPlugin.publisher || '未提供'}</span></div><div className="plugin-detail-info-row"><span>运行环境</span><span>{selectedPlugin.backend ? `Node 后台 · ${selectedPlugin.lifecycle === 'persistent' ? '常驻运行' : '按需启动'}` : '浏览器页面'}</span></div><div className="plugin-detail-info-row"><span>包 SHA-256</span><code>{selectedPlugin.packageHash}</code></div></section>
          {selectedPlugin.backend && <PluginRuntimePanel pluginId={selectedPlugin.id} enabled={selectedPlugin.enabled} onError={notify} />}
          {desktop && <DesktopPanel key={selectedPlugin.id} plugin={selectedPlugin} notify={notify} />}
          <PluginCommandPanel key={selectedPlugin.id} plugin={selectedPlugin} disabled={busy} notify={notify} />
        </div>}
        {detailTab !== 'overview' && <PluginAccessPanel plugin={selectedPlugin} notify={notify} section={detailTab} />}
      </div>
      <footer className="plugin-detail-footer"><button className="text-button danger" disabled={busy} onClick={() => void uninstall(selectedPlugin)}><Trash2 size={14} />卸载插件</button><span>卸载将删除插件本地数据，并结束正在运行的会话。</span></footer>
    </section>}
    </div>
    {pluginDragging && <div className="plugin-drop-overlay" aria-live="polite"><PackageOpen size={25} /><strong>松开即可检查插件包</strong><span>{pluginDragCount > 1 ? `检测到 ${pluginDragCount} 个插件包，请一次拖入一个。` : '安装前会显示插件信息与能力说明。'}</span></div>}
    </div>
    {inspected && <PluginInstallDialog busy={busy} onClose={cancelInspection} returnFocus={inspectionReturnFocus.current}>
      <header className="plugin-install-dialog-header">
        <div><span className="badge">安装预览</span><h2 id="plugin-review-title">{inspected.manifest.name}</h2><p>{inspected.manifest.description || '没有说明'} · {inspected.manifest.publisher || '未知发布者'} · v{inspected.manifest.version}</p></div>
        <button type="button" className="icon-button" aria-label="关闭安装预览" disabled={busy} onClick={cancelInspection}><X size={18} /></button>
      </header>
      <div className="plugin-install-dialog-body">
        {repositoryInspection && <div className="plugin-update-detail plugin-repository-review"><strong>本次安装来源</strong><code>{repositoryInspection.repositoryUrl}</code><span>{repositoryInspection.checksumVerified ? '已与作者发布的 SHA-256 校验值核对。校验值不代表发布者身份认证。' : '作者未提供发布校验值；已记录本次下载的 SHA-256，请确认仓库可信。'}</span>{repositoryInspection.requiresSourceConfirmation && <><p className="plugin-sensitive">{repositoryInspection.previousSource ? `当前更新来源为 ${repositoryInspection.previousSource}。确认后将改为跟踪上方仓库。` : '此插件尚未关联更新来源。确认后，Qtools 将从上方仓库检查此插件的后续版本。'}已有插件配置会按本次选择保留。</p><label className="plugin-choice"><input type="checkbox" disabled={busy} checked={confirmSourceChange} onChange={event => setConfirmSourceChange(event.target.checked)} />我确认使用此仓库作为插件更新来源</label></>}{repositoryInspection.releaseNotes && <details><summary>本次发行说明</summary><pre>{repositoryInspection.releaseNotes}</pre></details>}</div>}
        <div className="plugin-update-detail"><span>清单 v{inspected.manifest.manifestVersion} · SHA-256 <code>{inspected.packageHash}</code></span><span>发布者名称未经身份验证，请自行确认插件来源。</span>{existing && <><span>已安装 v{existing.version} → 本次 v{inspected.manifest.version}</span>{samePackage && <strong>相同版本和内容已经安装。</strong>}{sameVersionChanged && <label className="plugin-choice"><input type="checkbox" disabled={busy} checked={devReinstall} onChange={event => setDevReinstall(event.target.checked)} />开发重装：允许相同版本替换不同内容</label>}{versionOrder !== null && versionOrder < 0 && <><p className="plugin-sensitive">这是版本降级。安装前会保存当前插件数据备份；不同版本的数据可能不兼容，可在运行诊断中恢复备份。</p><label className="plugin-choice"><input type="checkbox" disabled={busy} checked={allowDowngrade} onChange={event => setAllowDowngrade(event.target.checked)} />确认降级，数据处理以下方选择为准</label></>}</>}</div>
        <div className="plugin-command-list"><strong>将添加的命令</strong>{inspected.manifest.contributes.commands.map(command => <div key={command.id}><span>{command.title}</span><code>{command.keywords.join(' · ')}</code></div>)}</div>
        {existing && <div className="plugin-update-detail"><span>数据格式 v{previousDataVersion} → v{targetDataVersion} · {incompatibleData ? '目标版本未声明兼容现有格式' : '目标版本声明可读取现有格式'}</span>{incompatibleData && <><p className="plugin-sensitive">此版本不能直接保留现有插件存储。安装前会保存备份，重置后可在运行诊断中恢复。外部文件不会随插件存储重置。</p><label className="plugin-choice"><input type="checkbox" disabled={busy} checked={resetData} onChange={event => setResetData(event.target.checked)} />确认先备份，再重置此插件的存储数据</label></>}</div>}
        <div className="plugin-permissions" aria-label="插件能力说明"><strong>声明能力</strong><p className="helper">能力声明用于说明用途，安装后不需要逐项授权。未声明的调用也可执行，并会记录到能力披露中。</p>{inspected.manifest.backend && <p className="plugin-runtime-disclosure">包含 Node 后台，可直接使用本机文件、网络、子进程和原生模块。</p>}{declaredCapabilities(inspected.manifest).length ? declaredCapabilities(inspected.manifest).map(item => <div className="plugin-permission" key={item.id}><span><b>{capabilityNames[item.id] || item.id} · {item.id}</b><small>{item.reason}</small></span></div>) : <p className="helper">此插件未声明额外能力。</p>}</div>
      </div>
      <footer className="plugin-review-actions"><button type="button" className="button" disabled={busy} onClick={cancelInspection}>取消</button><button type="button" className="button primary" onClick={() => void install()} disabled={busy || installBlocked}><Check size={14} />{busy ? '正在安装…' : samePackage && sourceAssociation ? '确认关联来源' : existing ? '确认更新' : '安装插件'}</button></footer>
    </PluginInstallDialog>}
  </div>;
}
