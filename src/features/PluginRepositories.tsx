import { useEffect, useRef, useState } from 'react';
import { Download, GitBranch, PackageOpen, RefreshCw, ShieldCheck, Unplug, X } from 'lucide-react';
import { PluginIcon } from '../components/PluginIcon';
import { useEvent } from '../hooks';
import { desktop, errorText, request } from '../services/api';
import { pluginVersionOrder } from '../services/plugin-version';
import type { PluginDescriptor, RepositoryCandidate, RepositoryInspection, RepositoryProgress, RepositorySnapshot } from '../types';

export function repositoryCandidateState(candidate: RepositoryCandidate, installed: PluginDescriptor | undefined, source: string | undefined, repositoryUrl: string) {
  if (!candidate.compatible) return { label: '宿主版本不兼容', disabled: true, update: false };
  if (!installed) return { label: '查看并安装', disabled: false, update: false };
  if (installed.packageHash === candidate.packageHash) return source === repositoryUrl
    ? { label: '已是此版本', disabled: true, update: false }
    : { label: '关联更新来源', disabled: false, update: false };
  const order = pluginVersionOrder(candidate.manifest.version, installed.version);
  if (order < 0) return { label: '已安装较新版本', disabled: true, update: false };
  if (order === 0) return { label: '同版本内容变化', disabled: true, update: false };
  if (source && source !== repositoryUrl) return { label: '查看并切换来源', disabled: false, update: true };
  return { label: source ? '查看更新' : '查看更新并关联', disabled: false, update: true };
}

function byteSize(value: number) {
  return value < 1024 * 1024 ? `${Math.ceil(value / 1024)} KB` : `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

const automaticCheckInterval = 10 * 60 * 1000;
const fallbackCheckAttempts = new Map<string, number>();
const checkAttemptKey = (url: string) => `qtools.repository-last-check:${url}`;
function lastCheckAttempt(url: string) {
  try { return Math.max(Number(sessionStorage.getItem(checkAttemptKey(url))) || 0, fallbackCheckAttempts.get(url) ?? 0); }
  catch { return fallbackCheckAttempts.get(url) ?? 0; }
}
function rememberCheckAttempt(url: string) {
  const now = Date.now();
  try { sessionStorage.setItem(checkAttemptKey(url), String(now)); }
  catch { fallbackCheckAttempts.set(url, now); }
}
function needsAutomaticCheck(snapshot: RepositorySnapshot) {
  const now = Date.now();
  return ![snapshot.checkedAt, lastCheckAttempt(snapshot.repository.url)].some(time => {
    if (time === null || !Number.isFinite(time) || time <= 0) return false;
    const elapsed = now - time;
    return elapsed >= 0 && elapsed < automaticCheckInterval;
  });
}

interface Props {
  active: boolean;
  plugins: PluginDescriptor[];
  sources: Record<string, string>;
  disabled: boolean;
  autoCheckPaused?: boolean;
  notify: (message: string) => void;
  onInspect: (inspection: RepositoryInspection, returnFocus?: HTMLElement) => void;
  onBusyChange: (busy: boolean) => void;
}

type RepositoryTaskKind = 'check' | 'inspect' | 'remove';
interface RepositoryTask {
  id: string;
  kind: RepositoryTaskKind;
  repositoryUrl: string;
  cancelled: boolean;
  cancellation: Promise<void> | null;
}
type TaskProgress = RepositoryProgress & Pick<RepositoryTask, 'kind' | 'repositoryUrl'>;

/** Repository discovery never installs code; the parent's existing review does. */
export function PluginRepositories({ active, plugins, sources, disabled, autoCheckPaused = false, notify, onInspect, onBusyChange }: Props) {
  const [repositories, setRepositories] = useState<RepositorySnapshot[]>([]);
  const [address, setAddress] = useState('');
  const [loaded, setLoaded] = useState(false);
  const [failure, setFailure] = useState('');
  const [progress, setProgress] = useState<TaskProgress | null>(null);
  const [cancelPending, setCancelPending] = useState(false);
  const [updatesOnly, setUpdatesOnly] = useState(false);
  const activation = useRef(0);
  const repositoryRevision = useRef(0);
  const mounted = useRef(true);
  const taskRef = useRef<RepositoryTask | null>(null);
  const latest = useRef({ notify, onInspect, onBusyChange, disabled, autoCheckPaused, active });
  latest.current = { notify, onInspect, onBusyChange, disabled, autoCheckPaused, active };
  const blocked = disabled || Boolean(progress);
  const adding = progress?.kind === 'check' && !repositories.some(snapshot => snapshot.repository.url === progress.repositoryUrl);
  const progressMessage = progress ? cancelPending ? progress.kind === 'check' ? '正在停止检查…' : '正在取消…' : progress.message : '';
  const progressDetails = progress && progress.received > 0 ? ` · ${byteSize(progress.received)}${progress.total ? ` / ${byteSize(progress.total)}` : ''}` : '';

  useEvent<RepositoryProgress>('plugin-repository-progress', event => {
    const task = taskRef.current;
    if (event.jobId === task?.id && !task.cancelled) setProgress({ ...event, kind: task.kind, repositoryUrl: task.repositoryUrl });
  });

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (taskRef.current) {
        taskRef.current.cancelled = true;
        void request('cancel_plugin_repository_task', { jobId: taskRef.current.id }).catch(() => {});
      }
    };
  }, []);

  const replaceRepository = (snapshot: RepositorySnapshot) => {
    if (!mounted.current) return;
    repositoryRevision.current++;
    setRepositories(current => current.some(item => item.repository.url === snapshot.repository.url)
      ? current.map(item => item.repository.url === snapshot.repository.url ? snapshot : item)
      : [...current, snapshot]);
  };

  const perform = async <T,>(kind: RepositoryTaskKind, repositoryUrl: string, message: string, action: (jobId: string) => Promise<T>): Promise<{ value: T } | null> => {
    if (taskRef.current || latest.current.disabled) return null;
    const task: RepositoryTask = { id: crypto.randomUUID(), kind, repositoryUrl, cancelled: false, cancellation: null };
    taskRef.current = task;
    // Version discovery can run alongside a local install/preview. Package
    // inspection and subscription mutations still lock the foreground flow.
    latest.current.onBusyChange(kind !== 'check');
    if (kind === 'check') rememberCheckAttempt(repositoryUrl);
    setFailure(''); setCancelPending(false);
    setProgress({ jobId: task.id, kind, repositoryUrl, message, received: 0, total: null });
    try {
      const value = await action(task.id);
      if (task.cancellation) await task.cancellation;
      return mounted.current && !task.cancelled ? { value } : null;
    } catch (error) {
      if (task.cancellation) await task.cancellation;
      if (mounted.current && !task.cancelled) {
        setFailure(errorText(error)); latest.current.notify(errorText(error));
      }
      return null;
    } finally {
      if (kind === 'check') rememberCheckAttempt(repositoryUrl);
      if (taskRef.current === task) {
        taskRef.current = null;
        if (mounted.current) { setProgress(null); setCancelPending(false); latest.current.onBusyChange(false); }
      }
    }
  };

  const refresh = async (repositoryUrl: string) => {
    const result = await perform('check', repositoryUrl, '正在读取仓库发行版…', jobId => request<RepositorySnapshot>('refresh_plugin_repository', { repositoryUrl, jobId }));
    if (result) { rememberCheckAttempt(result.value.repository.url); replaceRepository(result.value); return true; }
    return false;
  };

  useEffect(() => {
    if (!active) return;
    const currentActivation = ++activation.current;
    const listRevision = repositoryRevision.current;
    void (async () => {
      try {
        const result = await request<RepositorySnapshot[]>('list_plugin_repositories');
        const saved = Array.isArray(result) ? result : [];
        if (!mounted.current || activation.current !== currentActivation) return;
        setLoaded(true);
        // A completed check or subscription change is newer than this list.
        if (repositoryRevision.current !== listRevision) return;
        setRepositories(saved);
        if (desktop) {
          // Re-entering the tab only checks stale repositories. Attempts include
          // failures/cancellations, so switching pages never creates a retry loop.
          for (const snapshot of saved) {
            if (!mounted.current || activation.current !== currentActivation || !latest.current.active || latest.current.disabled || latest.current.autoCheckPaused || taskRef.current) break;
            if (needsAutomaticCheck(snapshot) && !await refresh(snapshot.repository.url)) break;
          }
        }
      } catch (error) {
        if (mounted.current && activation.current === currentActivation) {
          setLoaded(true);
          if (repositoryRevision.current === listRevision) setFailure(errorText(error));
        }
      }
    })();
    return () => { if (activation.current === currentActivation) activation.current++; };
  }, [active]);

  const cancel = async () => {
    const task = taskRef.current;
    if (!task || task.cancelled || task.cancellation) return;
    setCancelPending(true);
    task.cancellation = request('cancel_plugin_repository_task', { jobId: task.id }).then(() => {
      task.cancelled = true;
    }).catch(error => {
      if (mounted.current && taskRef.current === task) { setFailure(errorText(error)); setCancelPending(false); }
    }).finally(() => { task.cancellation = null; });
    await task.cancellation;
  };

  const add = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!address.trim() || disabled || taskRef.current || !desktop) return;
    if (await refresh(address.trim())) { setAddress(''); latest.current.notify('仓库已订阅，安装前请确认插件来源和能力说明。'); }
  };

  const remove = async (snapshot: RepositorySnapshot) => {
    if (!window.confirm(`停止订阅“${snapshot.repository.owner}/${snapshot.repository.name}”？已安装插件及其配置会保留，只停止此仓库的更新检查。`)) return;
    const result = await perform('remove', snapshot.repository.url, '正在停止订阅…', () => request('remove_plugin_repository', { repositoryUrl: snapshot.repository.url }));
    if (result && mounted.current) {
      repositoryRevision.current++;
      setRepositories(current => current.filter(item => item.repository.url !== snapshot.repository.url));
      latest.current.notify('已停止订阅，已安装插件及配置保持不变。');
    }
  };

  const inspect = async (snapshot: RepositorySnapshot, candidate: RepositoryCandidate, returnFocus: HTMLButtonElement) => {
    const result = await perform('inspect', snapshot.repository.url, '正在准备安装包…', jobId => request<RepositoryInspection>('inspect_repository_plugin', {
      repositoryUrl: snapshot.repository.url, pluginId: candidate.manifest.id, expectedHash: candidate.packageHash, jobId,
    }));
    if (result) latest.current.onInspect(result.value, returnFocus);
  };

  const updateCount = repositories.reduce((count, snapshot) => count + snapshot.plugins.filter(candidate => {
    const installed = plugins.find(plugin => plugin.id === candidate.manifest.id);
    return sources[candidate.manifest.id] === snapshot.repository.url
      && repositoryCandidateState(candidate, installed, sources[candidate.manifest.id], snapshot.repository.url).update;
  }).length, 0);

  return <section className="plugin-repositories" aria-label="仓库订阅" hidden={!active}>
    <form className="plugin-repository-form" onSubmit={event => void add(event)}>
      <div><GitBranch size={20} /><span><strong>从仓库获取插件</strong><small>粘贴公开的 Gitee 或 GitHub 仓库地址，读取 Release 中的 .qplugin，并跟踪后续版本。</small></span></div>
      <label htmlFor="plugin-repository-address">仓库地址</label>
      <div className="plugin-repository-address"><input id="plugin-repository-address" className="text-input" value={address} onChange={event => setAddress(event.target.value)} placeholder="https://gitee.com/作者/插件仓库" type="text" autoComplete="off" spellCheck={false} disabled={blocked || !desktop} /><button type={adding ? 'button' : 'submit'} className="button primary" disabled={!desktop || (adding ? cancelPending : blocked || !address.trim())} onClick={adding ? () => void cancel() : undefined}>{adding ? <X size={14} /> : <GitBranch size={14} />}{adding ? '停止检查' : '添加并检查'}</button></div>
      <p role={adding ? 'status' : undefined} aria-live="polite">{adding ? `${progressMessage}${progressDetails}` : '订阅只检查版本，不会自动安装或更新。读取发行版时可能下载插件包以识别信息，不会执行插件代码。'}</p>
    </form>
    {progress && progress.kind !== 'check' && <div className="plugin-repository-progress" role="status" aria-live="polite"><div><strong>{progressMessage}</strong>{progress.received > 0 && <span>{byteSize(progress.received)}{progress.total ? ` / ${byteSize(progress.total)}` : ''}</span>}{progress.total && progress.total > 0 ? <progress value={progress.received} max={progress.total} /> : <progress />}</div><button type="button" className="button small" onClick={() => void cancel()} disabled={cancelPending}><X size={13} />取消任务</button></div>}
    {failure && <p className="plugin-repository-error" role="alert">{failure} 已有插件和上次成功读取的列表不受影响，可稍后重试。</p>}
    <div className="plugin-repository-summary"><strong>已订阅仓库 · {repositories.length}</strong><button type="button" className={updatesOnly ? 'active' : ''} aria-pressed={updatesOnly} onClick={() => setUpdatesOnly(current => !current)}>只看更新<span>{updateCount}</span></button></div>
    {repositories.map(snapshot => {
      const checking = progress?.kind === 'check' && progress.repositoryUrl === snapshot.repository.url;
      const status = checking ? `${progressMessage}${progressDetails}` : `${snapshot.checkedAt ? `上次检查：${new Date(snapshot.checkedAt).toLocaleString()}` : '尚未成功检查'} · 仅检查最近 20 条发行记录中的正式版`;
      const candidates = snapshot.plugins.filter(candidate => !updatesOnly || sources[candidate.manifest.id] === snapshot.repository.url
        && repositoryCandidateState(candidate, plugins.find(plugin => plugin.id === candidate.manifest.id), sources[candidate.manifest.id], snapshot.repository.url).update);
      return <article className="plugin-repository" key={snapshot.repository.url} aria-label={`${snapshot.repository.owner}/${snapshot.repository.name}`}>
        <header><div><strong><GitBranch size={15} />{snapshot.repository.owner}/{snapshot.repository.name}<small>{snapshot.repository.platform === 'gitee' ? 'Gitee' : 'GitHub'}</small></strong><code>{snapshot.repository.url}</code><p className={`plugin-repository-status${checking ? ' is-checking' : ''}`} role={checking ? 'status' : undefined} aria-live="polite" title={status}>{status}</p></div><div className="plugin-repository-actions"><button className="button small" type="button" disabled={!desktop || (checking ? cancelPending : blocked)} onClick={() => void (checking ? cancel() : refresh(snapshot.repository.url))}>{checking ? <X size={13} /> : <RefreshCw size={13} />}{checking ? '停止检查' : '检查更新'}</button><button className="icon-button" type="button" disabled={blocked || !desktop} aria-label={`停止订阅${snapshot.repository.owner}/${snapshot.repository.name}`} title="停止订阅" onClick={() => void remove(snapshot)}><Unplug size={15} /></button></div></header>
        {snapshot.lastError && <p className="plugin-repository-error" role="alert">{snapshot.lastError} · 以下为上次成功读取的缓存。</p>}
        {snapshot.warnings.length > 0 && <details className="plugin-repository-warnings"><summary>读取提示 · {snapshot.warnings.length}</summary>{snapshot.warnings.map((warning, index) => <p key={index}>{warning}</p>)}</details>}
        <div className="plugin-repository-candidates">{candidates.map(candidate => {
          const installed = plugins.find(plugin => plugin.id === candidate.manifest.id);
          const source = sources[candidate.manifest.id];
          const state = repositoryCandidateState(candidate, installed, source, snapshot.repository.url);
          return <div className="plugin-repository-candidate" key={candidate.manifest.id}>
            <PluginIcon icon={candidate.icon} className="plugin-card-icon" size={21} />
            <div className="plugin-repository-candidate-copy"><strong>{candidate.manifest.name}<small>v{candidate.manifest.version}</small></strong><p>{candidate.manifest.description || '暂无插件说明'}</p><div><span>{candidate.manifest.contributes.commands.length} 个命令</span><span>{byteSize(candidate.compressedBytes)}</span><span>{candidate.checksumVerified ? <><ShieldCheck size={11} />已核对发布校验值</> : '未提供发布校验值'}</span></div>{installed && <small className={state.update ? 'plugin-update-available' : ''}>已安装 v{installed.version}{source && source !== snapshot.repository.url ? ' · 当前跟踪其他仓库，切换前需确认' : !source ? ' · 尚未关联更新来源' : state.update ? ` → v${candidate.manifest.version}` : ''}</small>}{!candidate.compatible && <small>需要 Qtools {candidate.manifest.engines.qtools}</small>}{state.label === '同版本内容变化' && <small>此版本内容与已安装包不同，请等待作者发布递增版本。</small>}</div>
            <button type="button" className={`button small${state.update ? ' primary' : ''}`} disabled={blocked || !desktop || state.disabled} onClick={event => void inspect(snapshot, candidate, event.currentTarget)}><Download size={13} />{state.label}</button>
          </div>;
        })}</div>
        {candidates.length === 0 && <p className="plugin-repository-no-results">{updatesOnly ? '当前列表中没有可更新的已关联插件。' : '没有找到可识别的正式版 .qplugin。请确认作者已在 Release 上传安装包，源码 ZIP 不能直接安装。'}</p>}
      </article>;
    })}
    {loaded && repositories.length === 0 && <div className="empty-state plugin-repository-empty"><PackageOpen size={29} /><strong>添加第一个插件仓库</strong><span>每位作者可以独立发布插件。添加仓库后，在这里选择需要的工具并查看能力说明。</span><code>https://gitee.com/luoyu318/qtools-plugins</code></div>}
    {!loaded && <p className="plugin-repository-no-results">正在读取已订阅仓库…</p>}
  </section>;
}
