import { useEffect, useId, useRef, useState } from 'react';
import { ShieldCheck, FolderOpen } from 'lucide-react';
import { errorText, request } from '../services/api';
import type { PluginGrantSpec, PluginPermission } from '../types';
import '../plugin-platform.css';

export const permissionNames: Record<string, string> = {
  'context.text': '本次文本内容', 'context.image': '选择的图片', 'context.files.selected': '选择的文件',
  storage: '插件独立存储', 'clipboard.readText': '读取剪贴板文本', 'clipboard.writeText': '写入剪贴板文本',
  'clipboard.readImage': '读取剪贴板图片', 'clipboard.writeImage': '写入剪贴板图片',
  'ui.notify': '显示通知', 'ui.resize': '调整插件窗口', 'shell.openUrl': '打开网页',
  'network.request': '网络请求', 'network.private': '本机与内网连接', 'credentials.use': '使用保存的凭据',
  'fs.read': '读取文件', 'fs.write': '创建及修改文件', 'fs.delete': '删除文件', 'fs.watch': '监视文件变化',
  'fs.network': '访问网络共享', 'process.execute': '执行本机程序',
};

const split = (value: string) => [...new Set(value.split(/[\n,，]/).map(item => item.trim()).filter(Boolean))];
const pathLines = (value: string) => [...new Set(value.split('\n').map(item => item.trim()).filter(Boolean))];
const strings = (value: unknown) => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string').join('\n') : '';
const filePermission = (id: string) => ['fs.read', 'fs.write', 'fs.delete', 'fs.watch'].includes(id);

export function PluginPermissionDialog({ name, version, packageHash, permission, proposed = {}, session = false, pluginId, sessionId, hasNetworkAndFiles = false, onApprove, onCancel }: {
  version?: string; packageHash?: string;
  name: string; permission: PluginPermission; proposed?: Record<string, unknown>; session?: boolean; pluginId?: string; sessionId?: string;
  hasNetworkAndFiles?: boolean; onApprove: (spec: PluginGrantSpec) => Promise<void>; onCancel: () => void;
}) {
  const titleId = useId();
  const dialog = useRef<HTMLDivElement>(null);
  const [kind, setKind] = useState('limited');
  const [paths, setPaths] = useState(strings(proposed.paths));
  const [origins, setOrigins] = useState(strings(proposed.origins));
  const [methods, setMethods] = useState(strings(proposed.methods) || 'GET');
  const [hosts, setHosts] = useState(strings(proposed.hosts));
  const [ports, setPorts] = useState(Array.isArray(proposed.ports) ? proposed.ports.join(', ') : '443');
  const [recursive, setRecursive] = useState(false);
  const [allowHttp, setAllowHttp] = useState(false);
  const [removable, setRemovable] = useState(false);
  const [executable, setExecutable] = useState(typeof proposed.executable === 'string' ? proposed.executable : '');
  const [args, setArgs] = useState(JSON.stringify(Array.isArray(proposed.args) ? proposed.args : [], null, 2));
  const [cwd, setCwd] = useState(typeof proposed.cwd === 'string' ? proposed.cwd : '');
  const [credentialIds, setCredentialIds] = useState(strings(proposed.credentialIds));
  const [trusted, setTrusted] = useState(false);
  const [lifetime, setLifetime] = useState<PluginGrantSpec['lifetime']>(session ? 'once' : 'persistent');
  const [expiryMinutes, setExpiryMinutes] = useState('');
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');
  const id = permission.id;
  useEffect(() => {
    const previous = document.activeElement;
    dialog.current?.focus();
    return () => { if (previous instanceof HTMLElement && previous.isConnected) previous.focus(); };
  }, []);

  const pick = async (directory: boolean, target: 'paths' | 'executable' = 'paths') => {
    setBusy(true); setFailure('');
    try {
      const selected = await request<string[]>('pick_plugin_paths', { directory, multiple: target === 'paths' });
      if (selected?.length) {
        if (target === 'executable') setExecutable(selected[0]);
        else setPaths(current => [...new Set([...pathLines(current), ...selected])].join('\n'));
      }
    } catch (error) { setFailure(errorText(error)); }
    finally { setBusy(false); }
  };

  const approve = async () => {
    setFailure('');
    let scope: Record<string, unknown> = {};
    if (filePermission(id)) {
      if (kind === 'all-user-accessible') scope = { kind, includeRemovable: removable };
      else {
        if (!pathLines(paths).length) { setFailure('请选择至少一个文件或目录。'); return; }
        scope = { kind: 'paths', paths: pathLines(paths), recursive };
      }
    } else if (id === 'network.request') {
      const verbs = split(methods).map(method => method.toUpperCase());
      if (!verbs.length || verbs.some(method => !/^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/.test(method))) { setFailure('请输入支持的 HTTP 方法，如 GET、POST。'); return; }
      if (kind === 'all-public') scope = { kind, methods: verbs, allowHttp };
      else {
        if (!split(origins).length) { setFailure('请填写完整的允许来源，例如 https://api.example.com。'); return; }
        scope = { kind: 'origins', origins: split(origins), methods: verbs, allowHttp };
      }
    } else if (id === 'network.private') {
      const numbers = split(ports).map(Number);
      if (!split(hosts).length || !numbers.length || numbers.some(port => !Number.isInteger(port) || port < 1 || port > 65535)) { setFailure('请填写主机或网段，以及 1–65535 的端口。'); return; }
      scope = { hosts: split(hosts), ports: numbers };
    } else if (id === 'fs.network') {
      if (!split(hosts).length) { setFailure('请填写允许访问的共享服务器。'); return; }
      scope = { hosts: split(hosts) };
    } else if (id === 'credentials.use') {
      if (!split(credentialIds).length) { setFailure('请填写已在设置中保存的凭据 ID。'); return; }
      scope = { credentialIds: split(credentialIds) };
    } else if (id === 'process.execute') {
      if (!executable.trim() || !trusted) { setFailure('请选择程序，并明确确认完全信任。'); return; }
      let parsedArgs: unknown;
      try { parsedArgs = JSON.parse(args); } catch { setFailure('参数必须是 JSON 字符串数组，例如 ["--version"]。'); return; }
      if (!Array.isArray(parsedArgs) || parsedArgs.some(value => typeof value !== 'string')) { setFailure('参数必须是 JSON 字符串数组。'); return; }
      scope = { executable: executable.trim(), args: parsedArgs, ...(cwd.trim() ? { cwd: cwd.trim() } : {}), trusted: true };
    }
    const minutes = Number(expiryMinutes);
    if (expiryMinutes && (!Number.isFinite(minutes) || minutes < 1 || minutes > 525600)) { setFailure('到期时间须为 1–525600 分钟。'); return; }
    setBusy(true);
    try {
      if (id === 'process.execute') {
        const details = await request<{ executable: string; sha256: string; args: string[]; cwd: string | null }>('get_plugin_execution_details', {
          ...(sessionId ? { sessionId } : { pluginId }), executable: scope.executable, args: scope.args, cwd: scope.cwd ?? null,
        });
        if (!details || typeof details.sha256 !== 'string') throw new Error('无法确认本机程序内容。');
        if (!window.confirm(`授权 ${name} 执行以下程序？\n程序：${details.executable}\nSHA-256：${details.sha256}\n参数：${JSON.stringify(details.args)}\n工作目录：${details.cwd ?? '(默认)'}\n\n该程序将拥有当前用户的文件和网络权限。`)) return;
        scope = { ...scope, executable: details.executable, sha256: details.sha256, args: details.args, ...(details.cwd ? { cwd: details.cwd } : {}) };
      }
      await onApprove({ permission: id, scope, lifetime, ...(expiryMinutes ? { expiresAt: Date.now() + minutes * 60_000 } : {}) });
    }
    catch (error) { setFailure(errorText(error)); }
    finally { setBusy(false); }
  };

  return <div className="plugin-consent-backdrop" onMouseDown={event => { event.stopPropagation(); }}>
    <div ref={dialog} className="plugin-consent" role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} onKeyDown={event => {
      if (event.key === 'Escape' && !busy) { event.stopPropagation(); onCancel(); }
      if (event.key === 'Tab') {
        const controls = [...(dialog.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), textarea, select') ?? [])].filter(element => element.tabIndex >= 0);
        const first = controls[0], last = controls.at(-1);
        if (event.shiftKey && (document.activeElement === first || document.activeElement === dialog.current)) { event.preventDefault(); last?.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
      }
    }}>
      <header><ShieldCheck size={23} /><div><span>Qtools 权限授权</span><h2 id={titleId}>{name} · {permissionNames[id] || id}</h2></div></header>
      <div className="plugin-consent-identity" aria-label="插件身份">{pluginId && <code>{pluginId}</code>}{version && <span>版本 {version}</span>}{packageHash && <code>包 SHA-256：{packageHash}</code>}</div>
      <p className="plugin-permission-purpose">{permission.reason}</p><code className="plugin-permission-id">{id}</code>
      <form onSubmit={event => { event.preventDefault(); void approve(); }}>
        {filePermission(id) && <fieldset><legend>允许的文件范围</legend>
          <label className="plugin-choice"><input type="radio" name={`${titleId}-scope`} checked={kind !== 'all-user-accessible'} onChange={() => setKind('limited')} />仅指定文件或目录</label>
          {kind !== 'all-user-accessible' && <><label>文件或目录路径（每行一项）<textarea value={paths} onChange={event => setPaths(event.target.value)} rows={3} /></label><div className="plugin-field-actions"><button type="button" className="button small" onClick={() => void pick(false)} disabled={busy}><FolderOpen size={14} />选择文件</button><button type="button" className="button small" onClick={() => void pick(true)} disabled={busy}>选择文件夹</button></div><label className="plugin-choice"><input type="checkbox" checked={recursive} onChange={event => setRecursive(event.target.checked)} />包括所选目录的子目录</label></>}
          <label className="plugin-choice"><input type="radio" name={`${titleId}-scope`} checked={kind === 'all-user-accessible'} onChange={() => setKind('all-user-accessible')} />高级：当前用户可访问的所有本机文件</label>
          {kind === 'all-user-accessible' && <><p className="plugin-sensitive">包括各个本地磁盘的个人文件；系统访问权限仍有效。Qtools 权限、凭据和运行控制目录受保护。</p><label className="plugin-choice"><input type="checkbox" checked={removable} onChange={event => setRemovable(event.target.checked)} />同时允许移动存储设备</label></>}
          {id === 'fs.write' && <p className="helper">允许创建和覆盖内容。删除文件需另外授权。</p>}
          {id === 'fs.delete' && <p className="plugin-sensitive">允许删除范围内的文件。永久删除及递归删除还需要逐次确认。</p>}
        </fieldset>}
        {id === 'network.request' && <fieldset><legend>允许的网络范围</legend><label className="plugin-choice"><input type="radio" name={`${titleId}-scope`} checked={kind !== 'all-public'} onChange={() => setKind('limited')} />仅指定来源</label>{kind !== 'all-public' && <label>来源（协议、域名和可选端口，每行一项）<textarea value={origins} onChange={event => setOrigins(event.target.value)} rows={3} placeholder="https://api.example.com" /></label>}<label className="plugin-choice"><input type="radio" name={`${titleId}-scope`} checked={kind === 'all-public'} onChange={() => setKind('all-public')} />高级：所有公共网络来源</label><label>HTTP 方法（逗号或换行分隔）<input value={methods} onChange={event => setMethods(event.target.value)} /></label><label className="plugin-choice"><input type="checkbox" checked={allowHttp} onChange={event => setAllowHttp(event.target.checked)} />允许明文 HTTP</label><p className="helper">本机和内网地址需要另外授权；请求不继承浏览器 Cookie。</p></fieldset>}
        {id === 'network.private' && <fieldset><legend>本机与内网范围</legend><label>主机、IP 或 CIDR 网段<textarea rows={3} value={hosts} onChange={event => setHosts(event.target.value)} placeholder="localhost 或 192.168.1.0/24" /></label><label>端口（逗号分隔）<input value={ports} onChange={event => setPorts(event.target.value)} /></label><p className="plugin-sensitive">允许访问本机服务或内网设备，同时还需要网络请求授权。</p></fieldset>}
        {id === 'fs.network' && <fieldset><legend>网络共享范围</legend><label>允许的服务器（每行一项）<textarea rows={3} value={hosts} onChange={event => setHosts(event.target.value)} placeholder="fileserver" /></label><p className="helper">还需授予对应的文件读、写或删除权限。</p></fieldset>}
        {id === 'credentials.use' && <fieldset><legend>允许的凭据</legend><label>凭据 ID（每行一项）<textarea rows={2} value={credentialIds} onChange={event => setCredentialIds(event.target.value)} /></label><p className="helper">Qtools 只向凭据绑定的来源注入密钥；插件不能读取密钥原文。</p></fieldset>}
        {id === 'process.execute' && <fieldset><legend>完全信任的本机扩展</legend><p className="plugin-sensitive">该程序将以当前 Windows 用户身份执行，可以访问此用户的文件和网络。参数、工作目录和超时限制无法将原生程序隔离。安装插件不会自动执行程序。</p><label>程序绝对路径<input value={executable} onChange={event => setExecutable(event.target.value)} /></label><button type="button" className="button small" disabled={busy} onClick={() => void pick(false, 'executable')}>选择程序</button><label>允许的参数（JSON 字符串数组，按原样传递）<textarea rows={3} value={args} onChange={event => setArgs(event.target.value)} /></label><label>工作目录（可选）<input value={cwd} onChange={event => setCwd(event.target.value)} /></label><p className="helper">授权与程序的实际 SHA-256 绑定；程序内容变化后需要重新授权。Shell 和脚本解释器可以执行任意命令。</p><label className="plugin-choice"><input type="checkbox" checked={trusted} onChange={event => setTrusted(event.target.checked)} />我完全信任此插件及其启动的程序</label></fieldset>}
        {hasNetworkAndFiles && <p className="plugin-sensitive">此插件同时申请文件和网络能力。组合授权可能允许它把读取的数据发送到网络。</p>}
        <fieldset><legend>授权有效期</legend><label>有效期<select value={lifetime} onChange={event => setLifetime(event.target.value as PluginGrantSpec['lifetime'])}>{session && <><option value="once">仅下次操作</option><option value="session">本次插件会话</option></>}<option value="persistent">持续允许，可随时撤销</option></select></label><label>在多少分钟后到期（可选）<input type="number" min="1" max="525600" value={expiryMinutes} onChange={event => setExpiryMinutes(event.target.value)} placeholder="不设置额外到期时间" /></label><p className="helper">授权只对当前插件包内容有效；插件更新后重新确认。</p></fieldset>
        {failure && <p className="plugin-consent-error" role="alert">{failure}</p>}
        <footer><button type="button" className="button" onClick={onCancel} disabled={busy}>拒绝</button><button type="submit" className="button primary" disabled={busy}>{busy ? '正在处理…' : '允许所选范围'}</button></footer>
      </form>
    </div>
  </div>;
}
