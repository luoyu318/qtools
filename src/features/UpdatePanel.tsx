import { CheckCircle2, CircleAlert, Download, LoaderCircle, RefreshCw, X } from 'lucide-react';
import { desktop } from '../services/api';
import type { UpdateStatus } from '../types';

function formatSize(bytes: number) {
  return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB`
    : bytes >= 1024 ? `${Math.round(bytes / 1024)} KB` : `${bytes} B`;
}

function DownloadProgress({ status }: { status: UpdateStatus }) {
  const total = status.bytes && status.bytes > 0 ? status.bytes : null;
  const received = Math.max(0, status.downloadedBytes ?? 0);
  const percent = total ? Math.min(100, Math.floor(received / total * 100)) : null;
  return <>
    <div className="update-download">
      <span role="status">正在下载{status.availableVersion ? ` Qtools ${status.availableVersion}` : '更新'}</span>
      <span className="update-amount">
        {formatSize(received)}{total && ` / ${formatSize(total)}`}
        {percent !== null && <strong>{percent}%</strong>}
      </span>
    </div>
    <progress aria-label="更新下载进度" max={total ?? 1} value={total ? received : undefined} />
  </>;
}

function statusText(status: UpdateStatus, installRequested: boolean) {
  if (!desktop) return '请在桌面版中检查更新。';
  if (installRequested) return '更新已启动，Qtools 将退出并完成更新。';
  switch (status.state) {
    case 'checking': return '正在检查稳定版更新…';
    case 'available': return `发现新版本 Qtools ${status.availableVersion ?? ''}${status.bytes ? ` · ${formatSize(status.bytes)}` : ''}`;
    case 'verifying': return '正在验证更新包…';
    case 'ready': return `Qtools ${status.availableVersion ?? ''} 更新包已验证，重启后完成更新。`;
    case 'preparing': return '正在准备更新并安全关闭插件…';
    case 'applying': return '正在应用更新并重启 Qtools…';
    case 'completed': return '更新已完成。';
    case 'cancelled': return '已取消更新。';
    case 'failed': return '更新失败';
    case 'recovery-required': return '更新需要恢复';
    default:
      if (status.error) return status.error;
      if (status.ignoredVersion) return `已忽略 Qtools ${status.ignoredVersion}。`;
      return status.checkedAt ? '当前已是最新稳定版。' : '从 Gitee 检查稳定版更新，安装前会向你确认。';
  }
}

export function UpdatePanel({ status, busy, installRequested, onUpdate }: {
  status: UpdateStatus;
  busy: boolean;
  installRequested: boolean;
  onUpdate: (command: string, args?: Record<string, unknown>) => void;
}) {
  const { state, distribution, availableVersion } = status;
  const edition = distribution === 'portable' ? '便携版' : distribution === 'nsis' ? '安装版' : '';
  const failed = state === 'failed' || state === 'recovery-required';
  const running = ['checking', 'verifying', 'preparing', 'applying'].includes(state) || installRequested;
  const hasAction = state === 'available' || state === 'ready';
  return <section className="setting-row update-panel" aria-labelledby="update-heading">
    <div className="update-info">
      <div className="update-title">
        <h2 className="setting-name" id="update-heading">版本与更新</h2>
        <span className="update-version">{status.currentVersion}{edition && ` · ${edition}`}</span>
      </div>
      <div className="setting-description update-description">
        {state === 'downloading' ? <DownloadProgress status={status} /> : <>
          <div className="update-message" role={failed ? 'alert' : 'status'}>
            {running ? <LoaderCircle size={14} className="spin" /> : failed ? <CircleAlert size={14} />
              : state === 'ready' || state === 'completed' ? <CheckCircle2 size={14} /> : null}
            <span>{statusText(status, installRequested)}{failed && status.error && `，${status.error}`}</span>
          </div>
          {state === 'available' && status.notes && <p className="update-notes">{status.notes}</p>}
        </>}
      </div>
    </div>
    {state === 'downloading' ? <button className="button small" onClick={() => onUpdate('cancel_update')}>
      <X size={14} />取消下载
    </button> : !running && <div className="update-panel-actions">
      <button className="button small" title="检查更新" aria-label="检查更新" disabled={!desktop || busy} onClick={() => onUpdate('check_for_updates')}>
        <RefreshCw size={14} />{!hasAction && '检查更新'}
      </button>
      {state === 'available' && <>
        <button className="button small" disabled={busy} onClick={() => onUpdate('ignore_update', { version: availableVersion })}>忽略</button>
        <button className="button primary small" disabled={busy} onClick={() => onUpdate('download_update')}><Download size={14} />下载更新</button>
      </>}
      {state === 'ready' && <button className="button primary small" disabled={busy} onClick={() => onUpdate('install_update')}>
        {busy ? '正在启动…' : '重启并更新'}
      </button>}
    </div>}
  </section>;
}
