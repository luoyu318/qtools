import { useEffect, useState } from 'react';
import { Check, PackageOpen, Puzzle, Trash2, Upload } from 'lucide-react';
import { useEvent } from '../hooks';
import { desktop, errorText, request } from '../services/api';
import type { InspectedPlugin, PluginDescriptor } from '../types';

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

export function PluginManager({ notify }: { notify: (message: string) => void }) {
  const [plugins, setPlugins] = useState<PluginDescriptor[]>([]);
  const [inspected, setInspected] = useState<InspectedPlugin | null>(null);
  const [packageBase64, setPackageBase64] = useState('');
  const [grants, setGrants] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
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
      setPackageBase64(encoded); setInspected(result); setGrants([]);
      notify(`已检查 ${result.manifest.name}，请逐项确认权限。`);
    } catch (error) { setInspected(null); setPackageBase64(''); notify(errorText(error)); }
    finally { setBusy(false); }
  };

  const install = async () => {
    if (!inspected || !packageBase64) return;
    setBusy(true);
    try {
      await request('install_plugin', { packageBase64, expectedHash: inspected.packageHash, grantedPermissions: grants });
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

  return <div className="plugin-manager">
    {!desktop && <div className="notice">插件包安装、授权和运行需要 Qtools 桌面版。浏览器预览不会执行插件代码。</div>}
    <section className="plugin-install-card">
      <div className="plugin-install-copy"><div className="plugin-catalog-icon"><PackageOpen size={20} /></div><div><strong>安装本地插件</strong><p>检查插件清单和文件后，再选择要授予的权限。</p></div></div>
      <label className={`button${busy ? ' disabled' : ''}`}><Upload size={14} />{busy ? '正在检查…' : '选择 .qplugin 文件'}<input type="file" accept=".qplugin" disabled={busy || !desktop} onChange={event => { void inspect(event.target.files?.[0]); event.currentTarget.value = ''; }} /></label>
    </section>
    {inspected && <section className="plugin-review" aria-labelledby="plugin-review-title">
      <header><div><span className="badge">安装前检查</span><h2 id="plugin-review-title">{inspected.manifest.name}</h2><p>{inspected.manifest.description || '没有说明'} · {inspected.manifest.publisher || '未知发布者'} · v{inspected.manifest.version}</p></div></header>
      <div className="plugin-command-list"><strong>将添加的命令</strong>{inspected.manifest.contributes.commands.map(command => <div key={command.id}><span>{command.title}</span><code>{command.keywords.join(' · ')}</code></div>)}</div>
      <div className="plugin-permissions"><strong>权限（默认关闭）</strong>{(inspected.manifest.permissions ?? []).length ? inspected.manifest.permissions!.map(permission => <label className="plugin-permission" key={permission.id}><input type="checkbox" checked={grants.includes(permission.id)} onChange={() => setGrants(current => current.includes(permission.id) ? current.filter(id => id !== permission.id) : [...current, permission.id])} /><span><b>{permission.id}</b><small>{permission.reason}</small></span></label>) : <p className="helper">此插件未申请额外权限。</p>}</div>
      <div className="plugin-review-actions"><button className="button" onClick={() => { setInspected(null); setPackageBase64(''); }}>取消</button><button className="button primary" onClick={() => void install()} disabled={busy}><Check size={14} />安装插件</button></div>
    </section>}
    <div className="plugin-manager-heading"><div><h2>已安装插件</h2><p>停用或撤销权限会立即结束正在运行的插件会话。</p></div><span className="badge">{plugins.length} 个</span></div>
    {plugins.length ? <div className="plugin-installed-list">{plugins.map(plugin => <article className="plugin-installed-card" key={plugin.id}>
      <div className="plugin-installed-top"><div className="plugin-catalog-icon"><Puzzle size={20} /></div><div className="plugin-installed-copy"><strong>{plugin.name}</strong><span>{plugin.id} · v{plugin.version}</span><small>{plugin.description}</small></div><Toggle checked={plugin.enabled} onChange={() => void updateEnabled(plugin)} label={`${plugin.enabled ? '停用' : '启用'}${plugin.name}`} disabled={busy} /><button className="icon-button" aria-label={`卸载${plugin.name}`} title="卸载" onClick={() => void uninstall(plugin)} disabled={busy}><Trash2 size={15} /></button></div>
      <div className="plugin-installed-commands">{plugin.commands.map(command => <span className="badge" key={command.id}>{command.title}</span>)}</div>
      {plugin.permissions.length > 0 && <div className="plugin-installed-permissions">{plugin.permissions.map(permission => <div key={permission.id}><span><b>{permission.id}</b><small>{permission.reason}</small></span><Toggle checked={plugin.grantedPermissions.includes(permission.id)} onChange={() => void updateGrant(plugin, permission.id)} label={`授权${plugin.name}：${permission.id}`} disabled={busy} /></div>)}</div>}
    </article>)}</div> : <div className="empty-state plugin-empty"><PackageOpen size={28} /><strong>还没有安装插件</strong><span>可先安装仓库中的 Base64 文本转换示例包。</span></div>}
  </div>;
}
