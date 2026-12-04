import { useEffect, useState } from 'react';
import { Check, PackageOpen, Puzzle, Trash2, Upload, ShieldCheck, Activity } from 'lucide-react';
import { useEvent } from '../hooks';
import { desktop, errorText, request } from '../services/api';
import { permissionNames, PluginPermissionDialog } from './PluginPermissionDialog';
import type { InspectedPlugin, PluginDescriptor, PluginDiagnostic, PluginGrant, PluginPermission } from '../types';
import '../plugin-platform.css';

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

export function pluginVersionOrder(left: string, right: string): number {
  const parts = (value: string) => value.split('+')[0].split('-');
  const [leftCore, ...leftPre] = parts(left), [rightCore, ...rightPre] = parts(right);
  const a = leftCore.split('.'), b = rightCore.split('.');
  if (a.length !== 3 || b.length !== 3 || [...a, ...b].some(value => !/^\d+$/.test(value))) return 0;
  for (let index = 0; index < 3; index++) {
    const x = BigInt(a[index]), y = BigInt(b[index]);
    if (x !== y) return x < y ? -1 : 1;
  }
  if (!leftPre.length || !rightPre.length) return leftPre.length ? -1 : rightPre.length ? 1 : 0;
  const x = leftPre.join('-').split('.'), y = rightPre.join('-').split('.');
  for (let index = 0; index < Math.max(x.length, y.length); index++) {
    if (x[index] === undefined || y[index] === undefined) return x[index] === undefined ? -1 : 1;
    if (x[index] === y[index]) continue;
    const xn = /^\d+$/.test(x[index]), yn = /^\d+$/.test(y[index]);
    if (xn && yn) return BigInt(x[index]) < BigInt(y[index]) ? -1 : 1;
    if (xn !== yn) return xn ? -1 : 1;
    return x[index] < y[index] ? -1 : 1;
  }
  return 0;
}

const resourcePermission = (id: string) => id.startsWith('fs.') || id.startsWith('network.') || id === 'credentials.use' || id === 'process.execute';
const lifetimeName = (value: string) => value === 'once' ? '仅下次操作' : value === 'session' ? '本次会话' : '持续允许';

function PluginAccessPanel({ plugin, notify, reload }: { plugin: PluginDescriptor; notify: (message: string) => void; reload: () => Promise<void> }) {
  const [grants, setGrants] = useState<PluginGrant[]>([]);
  const [diagnostic, setDiagnostic] = useState<PluginDiagnostic | null>(null);
  const [backups, setBackups] = useState<{ id: string; createdAt: number; version: string }[]>([]);
  const [permission, setPermission] = useState<PluginPermission | null>(null);
  const [busy, setBusy] = useState(false);
  const [credentials, setCredentials] = useState(false);
  const [credentialId, setCredentialId] = useState('');
  const [origin, setOrigin] = useState('');
  const [headerName, setHeaderName] = useState('Authorization');
  const [secret, setSecret] = useState('');
  const [savedCredentials, setSavedCredentials] = useState<{ credentialId: string; origin: string; headerName: string; packageHash: string }[]>([]);
  const load = async () => {
    const current = await request<PluginGrant[]>('list_plugin_grants', { pluginId: plugin.id });
    setGrants(Array.isArray(current) ? current : []);
  };
  useEffect(() => { void load().catch(error => notify(errorText(error))); }, [plugin.id, plugin.packageHash]);
  useEvent<{ pluginId: string } | string>('plugin-permissions-changed', payload => {
    if ((typeof payload === 'string' ? payload : payload.pluginId) === plugin.id) void load().catch(error => notify(errorText(error)));
  });
  const revoke = async (grantId: string) => {
    setBusy(true);
    try { await request('revoke_plugin_grant', { grantId }); await load(); notify('授权已撤销，后续调用和数据传输已停止。'); }
    catch (error) { notify(errorText(error)); }
    finally { setBusy(false); }
  };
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
      setSecret(''); await loadCredentials(); notify('凭据已保存。请单独授权插件使用该凭据 ID。');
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

  return <>
    <div className="plugin-resource-grants" aria-label={`${plugin.name}资源授权`}>
      <p className="plugin-grant-empty">资源授权与当前插件包内容绑定。网络与文件组合授权可能允许插件将读取的数据发送出去。</p>
      {grants.length ? grants.map(grant => {
        const expired = Boolean(grant.expiresAt && grant.expiresAt <= Date.now());
        const stale = grant.packageHash !== plugin.packageHash;
        return <div className={`plugin-resource-grant${expired || stale ? ' stale' : ''}`} key={grant.grantId}>
          <div><strong>{permissionNames[grant.permission] || grant.permission}</strong><code>{JSON.stringify(grant.scope, null, 2)}</code><small>{lifetimeName(grant.lifetime)}{grant.expiresAt ? ` · 到期：${new Date(grant.expiresAt).toLocaleString()}` : ''}{expired ? ' · 已到期' : ''}{stale ? ' · 插件已更新，需要重新授权' : ''}{grant.sessionId ? ` · 会话 ${grant.sessionId}` : ''}</small></div>
          <button className="button small" disabled={busy} onClick={() => void revoke(grant.grantId)}>撤销</button>
        </div>;
      }) : <p className="plugin-grant-empty">尚无资源授权。插件只能调用已批准的能力与范围。</p>}
      <label>添加授权<select aria-label={`为${plugin.name}选择权限`} value="" disabled={busy} onChange={event => setPermission(plugin.permissions.find(item => item.id === event.target.value) ?? null)}><option value="">选择插件声明的权限…</option>{plugin.permissions.map(item => <option key={item.id} value={item.id}>{permissionNames[item.id] || item.id}</option>)}</select></label>
    </div>
    <div className="plugin-platform-actions"><button className="button small" disabled={busy} onClick={() => void inspect()}><Activity size={13} />{busy ? '正在读取…' : '运行诊断与备份'}</button>{plugin.permissions.some(item => item.id === 'credentials.use') && <button className="button small" onClick={() => void toggleCredentials()}>管理服务凭据</button>}</div>
    {credentials && <form className="plugin-diagnostics plugin-credential-form" onSubmit={event => { event.preventDefault(); void saveCredential(); }}>
      <h3>由 Qtools 保存的服务凭据</h3><p>密钥只注入到指定来源的网络请求，插件无法读取密钥原文。</p>
      {savedCredentials.length ? savedCredentials.map(saved => <div className="plugin-credential-row" key={saved.credentialId}><div><strong>{saved.credentialId}</strong><code>{saved.origin} · {saved.headerName}</code>{saved.packageHash !== plugin.packageHash && <small>插件内容已更新，需要重新保存并授权</small>}</div><button type="button" className="button small" disabled={busy} onClick={() => void deleteCredential(saved.credentialId)}>删除凭据</button></div>) : <p>尚未保存服务凭据。</p>}
      <label>凭据 ID<input value={credentialId} onChange={event => setCredentialId(event.target.value)} autoComplete="off" /></label>
      <label>来源<input value={origin} onChange={event => setOrigin(event.target.value)} placeholder="https://api.example.com" autoComplete="off" /></label>
      <label>请求头<input value={headerName} onChange={event => setHeaderName(event.target.value)} autoComplete="off" /></label>
      <label>密钥<input type="password" value={secret} onChange={event => setSecret(event.target.value)} autoComplete="new-password" /></label>
      <button className="button primary small" type="submit" disabled={busy}>保存凭据</button>
    </form>}
    {diagnostic && <section className="plugin-diagnostics" aria-label={`${plugin.name}运行诊断`}>
      <header><h3>运行诊断</h3><button className="button small" onClick={exportDiagnostic}>导出诊断</button><button className="button small" onClick={() => { void navigator.clipboard.writeText(JSON.stringify(diagnostic, null, 2)).then(() => notify('诊断信息已复制。')).catch(error => notify(errorText(error))); }}>复制诊断</button><button className="button small" onClick={() => setDiagnostic(null)}>收起</button></header>
      <p>包含任务、错误码、时间和耗时等元数据；不包含请求正文、文件内容或密钥。</p><pre>{JSON.stringify(diagnostic, null, 2)}</pre>
      <h3>运行事件</h3>{diagnostic.runtime?.length ? diagnostic.runtime.slice().reverse().map((report, index) => <div className="plugin-running-task" key={`${report.sessionId}-${report.time}-${index}`}><code>{report.kind} · {new Date(report.time).toLocaleString()}</code><small>{JSON.stringify(report.metadata)}</small></div>) : <p>没有记录到运行时错误或 console 元数据。</p>}
      <h3>正在运行的任务</h3>{diagnostic.tasks?.length ? diagnostic.tasks.map(task => {
        const taskId = task.taskId || task.id;
        return <div className="plugin-running-task" key={taskId}><code>{task.method || '插件任务'}{taskId ? ` · ${taskId}` : ''}</code>{taskId && <button className="button small" disabled={busy} onClick={() => void cancelTask(taskId)}>取消任务</button>}</div>;
      }) : <p>当前没有正在运行的任务。</p>}
      <h3>插件数据备份</h3>{backups.length ? backups.map(backup => <div key={backup.id}><span>v{backup.version} · {new Date(backup.createdAt).toLocaleString()}</span><button className="button small" disabled={busy} onClick={() => void restore(backup.id)}>恢复数据备份</button></div>) : <p>尚无升级数据备份。</p>}
    </section>}
    {permission && <PluginPermissionDialog name={plugin.name} version={plugin.version} packageHash={plugin.packageHash} pluginId={plugin.id} permission={permission}
      hasNetworkAndFiles={plugin.permissions.some(item => item.id === 'network.request') && plugin.permissions.some(item => item.id === 'fs.read' || item.id === 'context.files.selected')}
      onApprove={async spec => { await request('grant_plugin_permission', { pluginId: plugin.id, spec }); setPermission(null); await load(); await reload(); notify('资源授权已保存。'); }} onCancel={() => setPermission(null)} />}
  </>;
}

export function PluginManager({ notify }: { notify: (message: string) => void }) {
  const [plugins, setPlugins] = useState<PluginDescriptor[]>([]);
  const [inspected, setInspected] = useState<InspectedPlugin | null>(null);
  const [packageBase64, setPackageBase64] = useState('');
  const [grants, setGrants] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [expanded, setExpanded] = useState<string[]>([]);
  const [allowDowngrade, setAllowDowngrade] = useState(false);
  const [devReinstall, setDevReinstall] = useState(false);
  const [resetData, setResetData] = useState(false);
  const load = () => request<PluginDescriptor[]>('list_plugins').then(setPlugins).catch(error => notify(errorText(error)));
  useEffect(() => { void load(); }, []);
  useEvent('plugins-changed', () => { void load(); });

  const inspect = async (file?: File) => {
    if (!file) return;
    if (!file.name.toLowerCase().endsWith('.qplugin')) { notify('请选择 .qplugin 插件包。'); return; }
    if (file.size > 25 * 1024 * 1024) { notify('插件包不能超过 25 MB。'); return; }
    setBusy(true);
    try {
      const encoded = encodeBase64(await file.arrayBuffer());
      const result = await request<InspectedPlugin>('inspect_plugin', { packageBase64: encoded });
      setPackageBase64(encoded); setInspected(result); setGrants([]); setAllowDowngrade(false); setDevReinstall(false); setResetData(false);
      notify(`已检查 ${result.manifest.name}，请逐项确认权限。`);
    } catch (error) { setInspected(null); setPackageBase64(''); notify(errorText(error)); }
    finally { setBusy(false); }
  };

  const install = async () => {
    if (!inspected || !packageBase64) return;
    setBusy(true);
    try {
      await request('install_plugin', { packageBase64, expectedHash: inspected.packageHash, grantedPermissions: grants, allowDowngrade, devReinstall, resetData });
      setInspected(null); setPackageBase64(''); setGrants([]);
      await load(); notify('插件已安装，可以在搜索框中查找它的命令。');
    } catch (error) { notify(errorText(error)); }
    finally { setBusy(false); }
  };

  const updateEnabled = async (plugin: PluginDescriptor) => {
    setBusy(true);
    try { await request('set_plugin_enabled', { pluginId: plugin.id, enabled: !plugin.enabled }); await load(); }
    catch (error) { notify(errorText(error)); }
    finally { setBusy(false); }
  };

  const updateGrant = async (plugin: PluginDescriptor, permissionId: string) => {
    const next = plugin.grantedPermissions.includes(permissionId)
      ? plugin.grantedPermissions.filter(item => item !== permissionId)
      : [...plugin.grantedPermissions, permissionId];
    setBusy(true);
    try { await request('set_plugin_permissions', { pluginId: plugin.id, grantedPermissions: next }); await load(); }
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

  const existing = inspected ? plugins.find(item => item.id === inspected.manifest.id) : undefined;
  const versionOrder = inspected && existing ? pluginVersionOrder(inspected.manifest.version, existing.version) : null;
  const samePackage = existing?.packageHash === inspected?.packageHash;
  const sameVersionChanged = versionOrder === 0 && !samePackage;
  const previousDataVersion = existing?.data?.version ?? 1;
  const targetDataVersion = inspected?.manifest.data?.version ?? 1;
  const incompatibleData = Boolean(existing && previousDataVersion !== targetDataVersion && !inspected?.manifest.data?.compatibleVersions?.includes(previousDataVersion));
  const installBlocked = Boolean(samePackage || versionOrder !== null && versionOrder < 0 && !allowDowngrade || sameVersionChanged && !devReinstall || incompatibleData && !resetData);

  return <div className="plugin-manager">
    {!desktop && <div className="notice">插件包安装、授权和运行需要 Qtools 桌面版。浏览器预览不会执行插件代码。</div>}
    <section className="plugin-install-card">
      <div className="plugin-install-copy"><div className="plugin-catalog-icon"><PackageOpen size={20} /></div><div><strong>安装本地插件</strong><p>检查插件清单和文件后，再选择要授予的权限。</p></div></div>
      <label className={`button${busy ? ' disabled' : ''}`}><Upload size={14} />{busy ? '正在检查…' : '选择 .qplugin 文件'}<input type="file" accept=".qplugin" disabled={busy || !desktop} onChange={event => { void inspect(event.target.files?.[0]); event.currentTarget.value = ''; }} /></label>
    </section>
    {inspected && <section className="plugin-review" aria-labelledby="plugin-review-title">
      <header><div><span className="badge">安装前检查</span><h2 id="plugin-review-title">{inspected.manifest.name}</h2><p>{inspected.manifest.description || '没有说明'} · {inspected.manifest.publisher || '未知发布者'} · v{inspected.manifest.version}</p></div></header>
      <div className="plugin-update-detail"><span>清单 v{inspected.manifest.manifestVersion} · SHA-256 <code>{inspected.packageHash}</code></span><span>发布者名称未经身份验证，请自行确认插件来源。</span>{existing && <><span>已安装 v{existing.version} → 本次 v{inspected.manifest.version}</span>{samePackage && <strong>相同版本和内容已经安装。</strong>}{sameVersionChanged && <label className="plugin-choice"><input type="checkbox" checked={devReinstall} onChange={event => setDevReinstall(event.target.checked)} />开发重装：允许相同版本替换不同内容，并重新确认授权</label>}{versionOrder !== null && versionOrder < 0 && <><p className="plugin-sensitive">这是版本降级。安装前会保存当前插件数据备份；不同版本的数据可能不兼容，可在运行诊断中恢复备份。</p><label className="plugin-choice"><input type="checkbox" checked={allowDowngrade} onChange={event => setAllowDowngrade(event.target.checked)} />确认降级，数据处理以下方选择为准</label></>}</>}</div>
      <div className="plugin-command-list"><strong>将添加的命令</strong>{inspected.manifest.contributes.commands.map(command => <div key={command.id}><span>{command.title}</span><code>{command.keywords.join(' · ')}</code></div>)}</div>
      {existing && <div className="plugin-update-detail"><span>数据格式 v{previousDataVersion} → v{targetDataVersion} · {incompatibleData ? '目标版本未声明兼容现有格式' : '目标版本声明可读取现有格式'}</span>{incompatibleData && <><p className="plugin-sensitive">此版本不能直接保留现有插件存储。安装前会保存备份，重置后可在运行诊断中恢复。外部文件不会随插件存储重置。</p><label className="plugin-choice"><input type="checkbox" checked={resetData} onChange={event => setResetData(event.target.checked)} />确认先备份，再重置此插件的存储数据</label></>}</div>}
      <div className="plugin-permissions"><strong>权限（默认关闭）</strong>{(inspected.manifest.permissions ?? []).length ? inspected.manifest.permissions!.map(permission => <label className="plugin-permission" key={permission.id}><input type="checkbox" checked={grants.includes(permission.id)} onChange={() => setGrants(current => current.includes(permission.id) ? current.filter(id => id !== permission.id) : [...current, permission.id])} /><span><b>{permissionNames[permission.id] || permission.id} · {permission.id}</b><small>{permission.reason}</small>{inspected.manifest.manifestVersion === 2 && resourcePermission(permission.id) && <small>安装后仍需单独批准资源范围，勾选此项不会授予任意访问。</small>}</span></label>) : <p className="helper">此插件未申请额外权限。</p>}</div>
      <div className="plugin-review-actions"><button className="button" onClick={() => { setInspected(null); setPackageBase64(''); }}>取消</button><button className="button primary" onClick={() => void install()} disabled={busy || installBlocked}><Check size={14} />{existing ? '确认更新' : '安装插件'}</button></div>
    </section>}
    <div className="plugin-manager-heading"><div><h2>已安装插件</h2><p>停用或撤销权限会立即结束正在运行的插件会话。</p></div><span className="badge">{plugins.length} 个</span></div>
    {plugins.length ? <div className="plugin-installed-list">{plugins.map(plugin => <article className="plugin-installed-card" key={plugin.id}>
      <div className="plugin-installed-top"><div className="plugin-catalog-icon"><Puzzle size={20} /></div><div className="plugin-installed-copy"><strong>{plugin.name}</strong><span>{plugin.id} · v{plugin.version}</span><small>{plugin.description}</small></div><Toggle checked={plugin.enabled} onChange={() => void updateEnabled(plugin)} label={`${plugin.enabled ? '停用' : '启用'}${plugin.name}`} disabled={busy} /><button className="icon-button" aria-label={`卸载${plugin.name}`} title="卸载" onClick={() => void uninstall(plugin)} disabled={busy}><Trash2 size={15} /></button></div>
      <div className="plugin-installed-commands">{plugin.commands.map(command => <span className="badge" key={command.id}>{command.title}</span>)}</div>
      {plugin.permissions.length > 0 && <div className="plugin-installed-permissions">{plugin.permissions.map(permission => <div key={permission.id}><span><b>{permissionNames[permission.id] || permission.id} · {permission.id}</b><small>{permission.reason}</small></span><Toggle checked={plugin.grantedPermissions.includes(permission.id)} onChange={() => void updateGrant(plugin, permission.id)} label={`授权${plugin.name}：${permission.id}`} disabled={busy} /></div>)}</div>}
      {plugin.manifestVersion === 2 && <><p className="plugin-permission-help">开关控制是否允许调用能力。联网、文件和程序执行还需要下方的资源授权；关闭开关同时撤销该能力的资源授权。</p><div className="plugin-platform-actions"><button className="button small" onClick={() => setExpanded(current => current.includes(plugin.id) ? current.filter(id => id !== plugin.id) : [...current, plugin.id])}><ShieldCheck size={13} />{expanded.includes(plugin.id) ? '收起权限中心' : '权限中心'}</button></div>{expanded.includes(plugin.id) && <PluginAccessPanel plugin={plugin} notify={notify} reload={load} />}</>}
    </article>)}</div> : <div className="empty-state plugin-empty"><PackageOpen size={28} /><strong>还没有安装插件</strong><span>可先安装仓库中的 Base64 文本转换示例包。</span></div>}
  </div>;
}
