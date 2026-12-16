// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PluginRepositories, repositoryCandidateState } from './PluginRepositories';
import { PluginManager, pluginVersionOrder } from './PluginManager';
import type { PluginDescriptor, RepositoryCandidate, RepositoryInspection, RepositorySnapshot } from '../types';

const api = vi.hoisted(() => ({ request: vi.fn(), listeners: new Map<string, (payload: unknown) => void>() }));
vi.mock('../services/api', () => ({
  desktop: true, request: api.request, errorText: String,
  subscribe: async (event: string, callback: (payload: unknown) => void) => {
    api.listeners.set(event, callback); return () => { api.listeners.delete(event); };
  },
}));

const candidate: RepositoryCandidate = {
  manifest: { manifestVersion: 2, id: 'dev.example.repository', name: 'Repo JSON', description: '本机整理数据', version: '1.1.0', engines: { qtools: '>=0.2.0' }, entry: 'index.html', contributes: { commands: [{ id: 'main', title: 'JSON', keywords: ['json'] }] }, permissions: [{ id: 'storage', reason: '保存偏好' }, { id: 'network.request', reason: '新增网络能力' }] },
  packageHash: 'new-package', compressedBytes: 2048, downloadUrl: 'https://gitee.com/example/plugins/releases/download/v1.1.0/json.qplugin', releaseUrl: 'https://gitee.com/example/plugins/releases/tag/v1.1.0', releaseTag: 'v1.1.0', releaseNotes: '增加格式化选项。', fingerprint: 'asset-v1', checksumVerified: true, compatible: true,
};
const snapshot: RepositorySnapshot = { repository: { url: 'https://gitee.com/example/plugins', platform: 'gitee', owner: 'example', name: 'plugins' }, plugins: [candidate], checkedAt: 1796544000000, warnings: [], lastError: null };
const installed: PluginDescriptor = { id: candidate.manifest.id, version: '1.0.0', name: 'Repo JSON', description: '', publisher: '', commands: [], permissions: [{ id: 'storage', reason: '保存偏好' }], grantedPermissions: ['storage'], enabled: false, packageHash: 'old-package', manifestVersion: 2 };
const inspection: RepositoryInspection = { inspected: { manifest: candidate.manifest, packageHash: candidate.packageHash, compressedBytes: 2048, unpackedBytes: 4096, existing: { version: installed.version, packageHash: installed.packageHash, grantedPermissions: installed.grantedPermissions } }, repositoryUrl: snapshot.repository.url, previousSource: null, requiresSourceConfirmation: true, checksumVerified: true, releaseUrl: candidate.releaseUrl, releaseNotes: candidate.releaseNotes };

let root: Root;
let container: HTMLDivElement;
let saved: RepositorySnapshot[];
const notify = vi.fn();
const onInspect = vi.fn();
const onBusyChange = vi.fn();
beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  saved = []; api.request.mockReset(); api.listeners.clear(); notify.mockReset(); onInspect.mockReset(); onBusyChange.mockReset();
  sessionStorage.clear();
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => window.setTimeout(() => callback(performance.now()), 0));
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(handle => window.clearTimeout(handle));
  window.history.replaceState({}, '', '/');
  api.request.mockImplementation(async (command: string) => {
    if (command === 'list_plugin_repositories') return saved;
    if (command === 'list_plugin_sources') return {};
    if (command === 'list_plugins') return [];
    if (command === 'refresh_plugin_repository') return snapshot;
    if (command === 'inspect_repository_plugin') return inspection;
    return null;
  });
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.restoreAllMocks(); });

const button = (label: string) => [...container.querySelectorAll<HTMLButtonElement>('button')].find(element => element.textContent?.trim() === label)!;
const click = async (element: HTMLElement) => { await act(async () => element.click()); };
const settleFocus = async () => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); }); };
const pressEscape = async () => {
  const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
  await act(async () => { (document.activeElement ?? document).dispatchEvent(event); });
  return event;
};
const reviewDialog = () => container.querySelector<HTMLElement>('[role="dialog"][aria-modal="true"]');
const enterAddress = async (value: string) => {
  const input = container.querySelector<HTMLInputElement>('#plugin-repository-address')!;
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value); input.dispatchEvent(new Event('input', { bubbles: true })); });
};
const renderRepositories = async (active = true, plugins: PluginDescriptor[] = [], sources: Record<string, string> = {}, disabled = false, autoCheckPaused = false) => {
  await act(async () => root.render(<PluginRepositories active={active} plugins={plugins} sources={sources} disabled={disabled} autoCheckPaused={autoCheckPaused} notify={notify} onInspect={onInspect} onBusyChange={onBusyChange} />));
};
const mockManager = (install?: () => Promise<void>) => {
  saved = [snapshot];
  api.request.mockImplementation(async (command: string) => {
    if (command === 'list_plugins') return [installed];
    if (command === 'list_plugin_sources') return {};
    if (command === 'list_plugin_repositories') return saved;
    if (command === 'refresh_plugin_repository') return snapshot;
    if (command === 'inspect_repository_plugin') return inspection;
    if (command === 'install_repository_plugin') return install?.();
    return null;
  });
};

it('adds a pasted repository, identifies a package and only opens the inspection', async () => {
  await renderRepositories();
  await enterAddress('https://gitee.com/example/plugins');
  await click(button('添加并检查'));
  expect(api.request).toHaveBeenCalledWith('refresh_plugin_repository', expect.objectContaining({ repositoryUrl: snapshot.repository.url, jobId: expect.any(String) }));
  expect(container.textContent).toContain('Repo JSON');
  await click(button('查看并安装'));
  expect(api.request).toHaveBeenCalledWith('inspect_repository_plugin', expect.objectContaining({ repositoryUrl: snapshot.repository.url, pluginId: candidate.manifest.id, expectedHash: candidate.packageHash }));
  expect(onInspect).toHaveBeenCalledWith(inspection, expect.any(HTMLButtonElement));
  expect(api.request.mock.calls.some(([command]) => command === 'install_repository_plugin')).toBe(false);
});

it.each([false, true])('shows the remote package icon with installed=%s', async isInstalled => {
  const icon = 'data:image/svg+xml;base64,PHN2Zy8+';
  saved = [{ ...snapshot, checkedAt: Date.now(), plugins: [{ ...candidate, icon }] }];
  await renderRepositories(true, isInstalled ? [{ ...installed, icon: 'data:image/png;base64,b2xk' }] : []);
  expect(container.querySelector('.plugin-repository-candidate .plugin-card-icon img')?.getAttribute('src')).toBe(icon);
  expect(api.request.mock.calls.some(([command]) => command === 'install_repository_plugin')).toBe(false);
});

it.each([undefined, null])('uses the default icon when a cached candidate icon is %s', async icon => {
  saved = [{ ...snapshot, checkedAt: Date.now(), plugins: [{ ...candidate, icon }] }];
  await renderRepositories();
  expect(container.querySelector('.plugin-repository-candidate .plugin-card-icon img')).toBeNull();
  expect(container.querySelector('.plugin-repository-candidate .plugin-card-icon svg')).not.toBeNull();
});

it('falls back after an icon fails and displays the refreshed package icon', async () => {
  const icon = 'data:image/png;base64,YnJva2Vu';
  const replacement = 'data:image/svg+xml;base64,PHN2Zy8+';
  saved = [{ ...snapshot, checkedAt: Date.now(), plugins: [{ ...candidate, icon }] }];
  await renderRepositories();
  await act(async () => { container.querySelector('.plugin-repository-candidate .plugin-card-icon img')!.dispatchEvent(new Event('error')); });
  expect(container.querySelector('.plugin-repository-candidate .plugin-card-icon img')).toBeNull();
  expect(container.querySelector('.plugin-repository-candidate .plugin-card-icon svg')).not.toBeNull();
  api.request.mockResolvedValueOnce({ ...snapshot, plugins: [{ ...candidate, icon: replacement, packageHash: 'refreshed-package' }] });
  await click(button('检查更新'));
  expect(container.querySelector('.plugin-repository-candidate .plugin-card-icon img')?.getAttribute('src')).toBe(replacement);
});

it('retains the cached list and throttles repeated automatic checks after failure', async () => {
  saved = [snapshot];
  api.request.mockImplementation(async (command: string) => {
    if (command === 'list_plugin_repositories') return saved;
    if (command === 'refresh_plugin_repository') throw new Error('网络暂时不可用');
    return null;
  });
  await renderRepositories(false);
  expect(api.request).not.toHaveBeenCalled();
  await renderRepositories(true);
  expect(container.textContent).toContain('Repo JSON');
  expect(container.querySelector('[role="alert"]')?.textContent).toContain('网络暂时不可用');
  await renderRepositories(false); await renderRepositories(true);
  expect(api.request.mock.calls.filter(([command]) => command === 'refresh_plugin_repository')).toHaveLength(1);
});

it.each([
  ['a successful check less than ten minutes ago', 599_999, 0],
  ['a successful check exactly ten minutes ago', 600_000, 1],
  ['a repository with no successful check', null, 1],
  ['a timestamp beyond the current clock', -60_000, 1],
] as const)('uses the automatic cooldown for %s', async (_description, age, checks) => {
  const now = 1_800_000_000_000;
  vi.spyOn(Date, 'now').mockReturnValue(now);
  saved = [{ ...snapshot, checkedAt: age === null ? null : now - age }];
  await renderRepositories();
  expect(api.request.mock.calls.filter(([command]) => command === 'refresh_plugin_repository')).toHaveLength(checks);
});

it('checks only stale subscriptions and rechecks them when the ten minute interval expires', async () => {
  let now = 1_800_000_000_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const recent = { ...snapshot, checkedAt: now - 30_000 };
  const stale: RepositorySnapshot = { ...snapshot, repository: { ...snapshot.repository, url: 'https://gitee.com/stale/tools', owner: 'stale', name: 'tools' }, checkedAt: now - 600_000 };
  const unchecked: RepositorySnapshot = { ...snapshot, repository: { ...snapshot.repository, url: 'https://gitee.com/new/tools', owner: 'new', name: 'tools' }, checkedAt: null };
  saved = [recent, stale, unchecked];
  api.request.mockImplementation(async (command: string, args?: { repositoryUrl: string }) => {
    if (command === 'list_plugin_repositories') return saved;
    if (command === 'refresh_plugin_repository') return saved.find(item => item.repository.url === args?.repositoryUrl);
    return null;
  });
  await renderRepositories();
  const checkedUrls = () => api.request.mock.calls.filter(([command]) => command === 'refresh_plugin_repository').map(([, args]) => args.repositoryUrl);
  expect(checkedUrls()).toEqual([stale.repository.url, unchecked.repository.url]);
  now += 60_000;
  await renderRepositories(false); await renderRepositories(true);
  expect(checkedUrls()).toHaveLength(2);
  now += 540_000;
  await renderRepositories(false); await renderRepositories(true);
  expect(checkedUrls()).toEqual([stale.repository.url, unchecked.repository.url, recent.repository.url, stale.repository.url, unchecked.repository.url]);
});

it('always permits explicit checks even while the automatic cooldown is active', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
  saved = [{ ...snapshot, checkedAt: Date.now() }];
  await renderRepositories();
  expect(api.request.mock.calls.some(([command]) => command === 'refresh_plugin_repository')).toBe(false);
  await click(button('检查更新')); await click(button('检查更新'));
  expect(api.request.mock.calls.filter(([command]) => command === 'refresh_plugin_repository')).toHaveLength(2);
});

it('retains failed attempt cooldown across manager remounts and retries after expiry', async () => {
  let now = 1_800_000_000_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  saved = [{ ...snapshot, checkedAt: null }];
  api.request.mockImplementation(async (command: string) => {
    if (command === 'list_plugin_repositories') return saved;
    if (command === 'refresh_plugin_repository') throw new Error('网络暂时不可用');
    return null;
  });
  await renderRepositories();
  await act(async () => root.unmount()); root = createRoot(container);
  await renderRepositories();
  expect(api.request.mock.calls.filter(([command]) => command === 'refresh_plugin_repository')).toHaveLength(1);
  now += 600_000;
  await renderRepositories(false); await renderRepositories(true);
  expect(api.request.mock.calls.filter(([command]) => command === 'refresh_plugin_repository')).toHaveLength(2);
});

it('retains cancelled attempt cooldown across manager remounts', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
  saved = [{ ...snapshot, checkedAt: null }];
  let finish!: (result: RepositorySnapshot) => void;
  api.request.mockImplementation(async (command: string) => {
    if (command === 'list_plugin_repositories') return saved;
    if (command === 'refresh_plugin_repository') return new Promise<RepositorySnapshot>(resolve => { finish = resolve; });
    return null;
  });
  await renderRepositories();
  await click(button('停止检查'));
  await act(async () => finish(snapshot));
  await act(async () => root.unmount()); root = createRoot(container);
  await renderRepositories();
  expect(api.request.mock.calls.filter(([command]) => command === 'refresh_plugin_repository')).toHaveLength(1);
});

it('retains attempt cooldown when session storage writes are unavailable', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('Storage full', 'QuotaExceededError'); });
  saved = [{ ...snapshot, repository: { ...snapshot.repository, url: 'https://gitee.com/storage-unavailable/tools', owner: 'storage-unavailable', name: 'tools' }, checkedAt: null }];
  api.request.mockImplementation(async (command: string) => {
    if (command === 'list_plugin_repositories') return saved;
    if (command === 'refresh_plugin_repository') throw new Error('网络暂时不可用');
    return null;
  });
  await renderRepositories();
  await act(async () => root.unmount()); root = createRoot(container);
  await renderRepositories();
  expect(api.request.mock.calls.filter(([command]) => command === 'refresh_plugin_repository')).toHaveLength(1);
});

it.each(['inactive', 'disabled', 'preview open'] as const)('does not start automatic checks when a delayed subscription list returns %s', async state => {
  let finish!: (result: RepositorySnapshot[]) => void;
  api.request.mockImplementation(async (command: string) => {
    if (command === 'list_plugin_repositories') return new Promise<RepositorySnapshot[]>(resolve => { finish = resolve; });
    return snapshot;
  });
  await renderRepositories();
  await renderRepositories(state !== 'inactive', [], {}, state === 'disabled', state === 'preview open');
  await act(async () => finish([snapshot]));
  expect(api.request.mock.calls.some(([command]) => command === 'refresh_plugin_repository')).toBe(false);
});

it.each(['inactive', 'disabled', 'preview open'] as const)('finishes the current check but stops the automatic batch when the view becomes %s', async state => {
  saved = [snapshot, { ...snapshot, repository: { ...snapshot.repository, url: 'https://gitee.com/another/tools', owner: 'another', name: 'tools' } }];
  let finish!: (result: RepositorySnapshot) => void;
  api.request.mockImplementation(async (command: string) => {
    if (command === 'list_plugin_repositories') return saved;
    if (command === 'refresh_plugin_repository') return new Promise<RepositorySnapshot>(resolve => { finish = resolve; });
    return null;
  });
  await renderRepositories();
  await renderRepositories(state !== 'inactive', [], {}, state === 'disabled', state === 'preview open');
  await act(async () => finish(snapshot));
  expect(api.request.mock.calls.filter(([command]) => command === 'refresh_plugin_repository')).toHaveLength(1);
  expect(api.request.mock.calls.some(([command]) => command === 'cancel_plugin_repository_task')).toBe(false);
});

it('does not duplicate an in-flight check when returning to repository subscriptions', async () => {
  saved = [snapshot];
  let finish!: (result: RepositorySnapshot) => void;
  api.request.mockImplementation(async (command: string) => {
    if (command === 'list_plugin_repositories') return saved;
    if (command === 'refresh_plugin_repository') return new Promise<RepositorySnapshot>(resolve => { finish = resolve; });
    return null;
  });
  await renderRepositories();
  await renderRepositories(false); await renderRepositories(true);
  expect(api.request.mock.calls.filter(([command]) => command === 'refresh_plugin_repository')).toHaveLength(1);
  await act(async () => finish(snapshot));
});

it('keeps a newly checked snapshot when an older subscription list returns after tab reentry', async () => {
  const now = 1_800_000_000_000;
  vi.spyOn(Date, 'now').mockReturnValue(now);
  const other: RepositorySnapshot = { ...snapshot, repository: { ...snapshot.repository, url: 'https://gitee.com/another/tools', owner: 'another', name: 'tools' }, plugins: [] };
  saved = [snapshot, other];
  const updated: RepositorySnapshot = { ...snapshot, checkedAt: now, plugins: [{ ...candidate, packageHash: 'latest-package', manifest: { ...candidate.manifest, name: 'Repo JSON updated', version: '1.2.0' } }] };
  let listCalls = 0;
  let finishList!: (result: RepositorySnapshot[]) => void;
  let finishCheck!: (result: RepositorySnapshot) => void;
  api.request.mockImplementation(async (command: string) => {
    if (command === 'list_plugin_repositories') return ++listCalls === 1 ? saved : new Promise<RepositorySnapshot[]>(resolve => { finishList = resolve; });
    if (command === 'refresh_plugin_repository') return new Promise<RepositorySnapshot>(resolve => { finishCheck = resolve; });
    return null;
  });
  await renderRepositories();
  await renderRepositories(false); await renderRepositories(true);
  await act(async () => finishCheck(updated));
  expect(container.querySelector('.plugin-repository-candidate-copy strong')?.textContent).toBe('Repo JSON updatedv1.2.0');
  await act(async () => finishList(saved));
  expect(container.querySelector('.plugin-repository-candidate-copy strong')?.textContent).toBe('Repo JSON updatedv1.2.0');
  expect(container.querySelector('.plugin-repository-status')?.textContent).toContain(new Date(now).toLocaleString());
  expect(api.request.mock.calls.filter(([command]) => command === 'refresh_plugin_repository')).toHaveLength(1);
});

it('does not restore a removed subscription when an earlier list returns after tab reentry', async () => {
  const now = 1_800_000_000_000;
  vi.spyOn(Date, 'now').mockReturnValue(now);
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  saved = [{ ...snapshot, checkedAt: now }];
  let listCalls = 0;
  let finishList!: (result: RepositorySnapshot[]) => void;
  api.request.mockImplementation(async (command: string) => {
    if (command === 'list_plugin_repositories') return ++listCalls === 1 ? saved : new Promise<RepositorySnapshot[]>(resolve => { finishList = resolve; });
    return null;
  });
  await renderRepositories();
  await renderRepositories(false); await renderRepositories(true);
  await click(container.querySelector<HTMLButtonElement>('[aria-label="停止订阅example/plugins"]')!);
  expect(container.querySelector('.plugin-repository')).toBeNull();
  await act(async () => finishList(saved));
  expect(container.querySelector('.plugin-repository')).toBeNull();
  expect(container.textContent).toContain('已订阅仓库 · 0');
  expect(api.request.mock.calls.some(([command]) => command === 'refresh_plugin_repository')).toBe(false);
});

it('keeps both installation entries and the actual local install flow usable during a background check', async () => {
  saved = [snapshot];
  let finishCheck!: (result: RepositorySnapshot) => void;
  let finishInstall!: () => void;
  api.request.mockImplementation(async (command: string) => {
    if (command === 'list_plugins') return [installed];
    if (command === 'list_plugin_sources') return {};
    if (command === 'list_plugin_repositories') return saved;
    if (command === 'refresh_plugin_repository') return new Promise<RepositorySnapshot>(resolve => { finishCheck = resolve; });
    if (command === 'inspect_plugin') return inspection.inspected;
    if (command === 'install_plugin') return new Promise<void>(resolve => { finishInstall = resolve; });
    return null;
  });
  await act(async () => root.render(<PluginManager notify={notify} />));
  await click(button('从仓库安装'));
  const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
  expect(button('从仓库安装').disabled).toBe(false);
  expect(input.disabled).toBe(false);
  expect(input.closest('label')?.textContent).toBe('安装本地插件');
  await click([...container.querySelectorAll<HTMLButtonElement>('.plugin-library-tabs button')].find(element => element.textContent?.startsWith('已安装'))!);
  await click(button('从仓库安装'));
  expect(button('仓库订阅').getAttribute('aria-pressed')).toBe('true');
  expect(api.request.mock.calls.filter(([command]) => command === 'refresh_plugin_repository')).toHaveLength(1);
  const selectPackage = async () => {
    const file = new File(['package'], 'local.qplugin');
    Object.defineProperty(file, 'arrayBuffer', { value: async () => new ArrayBuffer(1) });
    Object.defineProperty(input, 'files', { configurable: true, value: [file] });
    await act(async () => { input.dispatchEvent(new Event('change', { bubbles: true })); });
  };
  await selectPackage();
  expect(api.request).toHaveBeenCalledWith('inspect_plugin', expect.objectContaining({ packageBase64: expect.any(String) }));
  const firstPreview = reviewDialog()!;
  expect(firstPreview).not.toBeNull();
  expect(button('确认更新').disabled).toBe(false);
  expect(firstPreview.querySelector('.plugin-permissions')!.textContent).toContain('network.request');
  expect(firstPreview.querySelector('.plugin-permissions input')).toBeNull();
  await click(button('取消'));
  expect(reviewDialog()).toBeNull();
  await selectPackage();
  const secondPreview = reviewDialog()!;
  await click(button('确认更新'));
  expect(api.request).toHaveBeenCalledWith('install_plugin', expect.objectContaining({ grantedPermissions: [] }));
  expect(button('取消').disabled).toBe(true);
  await act(async () => finishCheck(snapshot));
  expect(reviewDialog()).toBe(secondPreview);
  expect(button('取消').disabled).toBe(true);
  await act(async () => finishInstall());
  expect(reviewDialog()).toBeNull();
  expect(input.disabled).toBe(false);
});

it('shows an initial subscription check inline with a stop button and ignores a cancelled late result', async () => {
  let finish!: (result: RepositorySnapshot) => void;
  api.request.mockImplementation(async (command: string) => {
    if (command === 'list_plugin_repositories') return [];
    if (command === 'refresh_plugin_repository') return new Promise<RepositorySnapshot>(resolve => { finish = resolve; });
    return null;
  });
  await renderRepositories(); await enterAddress(snapshot.repository.url); await click(button('添加并检查'));
  const refreshCall = api.request.mock.calls.find(([command]) => command === 'refresh_plugin_repository')!;
  const jobId = refreshCall[1].jobId;
  await act(async () => api.listeners.get('plugin-repository-progress')?.({ jobId: 'another-task', message: '不可显示', received: 100, total: 200 }));
  expect(container.textContent).not.toContain('不可显示');
  await act(async () => api.listeners.get('plugin-repository-progress')?.({ jobId, message: '正在下载 JSON 工具', received: 1024, total: 2048 }));
  expect(container.querySelector('.plugin-repository-progress')).toBeNull();
  expect(container.querySelector('progress')).toBeNull();
  expect(container.querySelector('.plugin-repository-form [role="status"]')?.textContent).toBe('正在下载 JSON 工具 · 1 KB / 2 KB');
  await click(button('停止检查'));
  expect(api.request).toHaveBeenCalledWith('cancel_plugin_repository_task', { jobId });
  await act(async () => finish(snapshot));
  expect(container.querySelector('.plugin-repository')).toBeNull();
  expect(onBusyChange).toHaveBeenLastCalledWith(false);
  expect(button('添加并检查').disabled).toBe(false);
});

it('puts check progress and the stop action only in the matching subscribed repository header', async () => {
  const other: RepositorySnapshot = { ...snapshot, repository: { ...snapshot.repository, url: 'https://github.com/another/tools', platform: 'github', owner: 'another', name: 'tools' }, plugins: [] };
  saved = [snapshot, other];
  let checking = false;
  let finish!: (result: RepositorySnapshot) => void;
  api.request.mockImplementation(async (command: string, args?: { repositoryUrl: string }) => {
    if (command === 'list_plugin_repositories') return saved;
    if (command === 'refresh_plugin_repository') {
      if (checking) return new Promise<RepositorySnapshot>(resolve => { finish = resolve; });
      return saved.find(item => item.repository.url === args?.repositoryUrl);
    }
    return null;
  });
  await renderRepositories();
  checking = true;
  const repository = container.querySelector<HTMLElement>('[aria-label="example/plugins"]')!;
  const otherRepository = container.querySelector<HTMLElement>('[aria-label="another/tools"]')!;
  const otherStatus = otherRepository.querySelector('.plugin-repository-status')!.textContent;
  await click(repository.querySelector<HTMLButtonElement>('.plugin-repository-actions button')!);
  const jobId = api.request.mock.calls.filter(([command]) => command === 'refresh_plugin_repository').at(-1)![1].jobId;
  const stop = repository.querySelector<HTMLButtonElement>('.plugin-repository-actions button')!;
  expect(stop.textContent).toBe('停止检查');
  expect(stop.disabled).toBe(false);
  expect(otherRepository.querySelector<HTMLButtonElement>('.plugin-repository-actions button')!.disabled).toBe(true);
  expect(otherRepository.querySelector('.plugin-repository-status')!.textContent).toBe(otherStatus);
  expect(container.querySelector('.plugin-repository-progress')).toBeNull();
  expect(button('取消任务')).toBeUndefined();
  await act(async () => api.listeners.get('plugin-repository-progress')?.({ jobId: 'another-job', message: '错误仓库消息', received: 0, total: null }));
  expect(container.textContent).not.toContain('错误仓库消息');
  await act(async () => api.listeners.get('plugin-repository-progress')?.({ jobId, message: '正在检查 url-tool-0.1.3.qplugin…', received: 4096, total: null }));
  expect(repository.querySelector('[role="status"]')!.textContent).toBe('正在检查 url-tool-0.1.3.qplugin… · 4 KB');
  expect(otherRepository.querySelector('.plugin-repository-status')!.textContent).toBe(otherStatus);
  await click(stop);
  expect(api.request).toHaveBeenCalledWith('cancel_plugin_repository_task', { jobId });
  expect(stop.disabled).toBe(true);
  expect(repository.querySelector('[role="status"]')!.textContent).toContain('正在停止检查');
  await act(async () => finish({ ...snapshot, plugins: [] }));
  expect(repository.querySelector('.plugin-repository-status')!.textContent).toContain('上次检查：');
  expect(repository.textContent).toContain('Repo JSON');
  expect(stop.textContent).toBe('检查更新');
  expect(stop.disabled).toBe(false);
});

it('allows retrying a failed stop and keeps accepting progress and successful check results', async () => {
  saved = [snapshot];
  let checking = false;
  let finish!: (result: RepositorySnapshot) => void;
  api.request.mockImplementation(async (command: string) => {
    if (command === 'list_plugin_repositories') return saved;
    if (command === 'refresh_plugin_repository') return checking ? new Promise<RepositorySnapshot>(resolve => { finish = resolve; }) : snapshot;
    if (command === 'cancel_plugin_repository_task') throw new Error('停止请求失败');
    return null;
  });
  await renderRepositories();
  checking = true;
  await click(button('检查更新'));
  const jobId = api.request.mock.calls.filter(([command]) => command === 'refresh_plugin_repository').at(-1)![1].jobId;
  await click(button('停止检查'));
  expect(button('停止检查').disabled).toBe(false);
  expect(container.querySelector('[role="alert"]')?.textContent).toContain('停止请求失败');
  await act(async () => api.listeners.get('plugin-repository-progress')?.({ jobId, message: '仍在检查新的安装包…', received: 0, total: null }));
  expect(container.querySelector('.plugin-repository [role="status"]')?.textContent).toBe('仍在检查新的安装包…');
  await click(button('停止检查'));
  expect(api.request.mock.calls.filter(([command]) => command === 'cancel_plugin_repository_task')).toHaveLength(2);
  await act(async () => finish({ ...snapshot, plugins: [] }));
  expect(button('检查更新').disabled).toBe(false);
  expect(container.textContent).not.toContain('Repo JSON');
  expect(container.textContent).toContain('没有找到可识别的正式版');
});

it('waits for a stop request before deciding whether to apply an already completed check', async () => {
  saved = [snapshot];
  let checking = false;
  let finish!: (result: RepositorySnapshot) => void;
  let rejectStop!: (error: Error) => void;
  api.request.mockImplementation(async (command: string) => {
    if (command === 'list_plugin_repositories') return saved;
    if (command === 'refresh_plugin_repository') return checking ? new Promise<RepositorySnapshot>(resolve => { finish = resolve; }) : snapshot;
    if (command === 'cancel_plugin_repository_task') return new Promise<void>((_resolve, reject) => { rejectStop = reject; });
    return null;
  });
  await renderRepositories();
  checking = true;
  await click(button('检查更新'));
  await click(button('停止检查'));
  await act(async () => finish({ ...snapshot, plugins: [] }));
  expect(button('停止检查').disabled).toBe(true);
  expect(container.textContent).toContain('Repo JSON');
  await act(async () => rejectStop(new Error('停止请求失败')));
  expect(button('检查更新').disabled).toBe(false);
  expect(container.textContent).not.toContain('Repo JSON');
});

it('retains separate download progress and cancellation when preparing an installation preview', async () => {
  saved = [snapshot];
  let finish!: (result: RepositoryInspection) => void;
  api.request.mockImplementation(async (command: string) => {
    if (command === 'list_plugin_repositories') return saved;
    if (command === 'refresh_plugin_repository') return snapshot;
    if (command === 'inspect_repository_plugin') return new Promise<RepositoryInspection>(resolve => { finish = resolve; });
    return null;
  });
  await renderRepositories();
  await click(button('查看并安装'));
  expect(onBusyChange).toHaveBeenLastCalledWith(true);
  expect(container.querySelector('.plugin-repository-progress [role="status"]')).toBeNull();
  expect(container.querySelector('.plugin-repository-progress')?.getAttribute('role')).toBe('status');
  expect(container.querySelector('progress')).not.toBeNull();
  expect(button('取消任务').disabled).toBe(false);
  expect(button('停止检查')).toBeUndefined();
  await act(async () => finish(inspection));
  expect(onInspect).toHaveBeenCalledWith(inspection, expect.any(HTMLButtonElement));
});

it('stopping a subscription requires confirmation and never uninstalls plugins', async () => {
  saved = [snapshot];
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  await renderRepositories();
  const stop = container.querySelector<HTMLButtonElement>('[aria-label="停止订阅example/plugins"]')!;
  await click(stop);
  expect(api.request.mock.calls.some(([command]) => command === 'remove_plugin_repository')).toBe(false);
  confirm.mockReturnValue(true); await click(stop);
  expect(api.request).toHaveBeenCalledWith('remove_plugin_repository', { repositoryUrl: snapshot.repository.url });
  expect(container.querySelector('.plugin-repository')).toBeNull();
  expect(api.request.mock.calls.some(([command]) => command === 'uninstall_plugin')).toBe(false);
});

it('filters updates to plugins tracking that repository and handles prerelease SemVer numerically', async () => {
  saved = [snapshot];
  await renderRepositories(true, [installed], { [installed.id]: snapshot.repository.url });
  expect(button('查看更新')).toBeTruthy();
  await click([...container.querySelectorAll<HTMLButtonElement>('button')].find(element => element.textContent?.startsWith('只看更新'))!);
  expect(container.querySelector('.plugin-repository-candidate')).not.toBeNull();
  await renderRepositories(true, [installed], { [installed.id]: 'https://github.com/another/plugins' });
  expect(container.querySelector('.plugin-repository-candidate')).toBeNull();
  expect(pluginVersionOrder('1.10.0', '1.9.0')).toBeGreaterThan(0);
  expect(pluginVersionOrder('1.0.0-beta.10', '1.0.0-beta.2')).toBeGreaterThan(0);
  expect(pluginVersionOrder('1.0.0', '1.0.0-beta.10')).toBeGreaterThan(0);
});

it('limits the empty update message to the scanned list after a partial check', async () => {
  const warning = '部分附件未检查。';
  saved = [{ ...snapshot, checkedAt: Date.now(), warnings: [warning] }];
  const current = { ...installed, version: candidate.manifest.version, packageHash: candidate.packageHash };
  await renderRepositories(true, [current], { [current.id]: snapshot.repository.url });
  expect(container.querySelector('.plugin-repository-status')?.textContent).toContain('仅检查最近 20 条发行记录中的正式版');
  await click(button('只看更新0'));
  expect(container.querySelector('.plugin-repository-warnings')?.textContent).toContain(warning);
  expect(container.querySelector('.plugin-repository-no-results')?.textContent).toBe('当前列表中没有可更新的已关联插件。');
});

it('does not offer silent downgrades or same-version replacement and requires association for local installs', () => {
  expect(repositoryCandidateState({ ...candidate, compatible: false }, undefined, undefined, snapshot.repository.url).disabled).toBe(true);
  expect(repositoryCandidateState(candidate, { ...installed, version: '2.0.0' }, snapshot.repository.url, snapshot.repository.url).label).toBe('已安装较新版本');
  expect(repositoryCandidateState(candidate, { ...installed, version: '1.1.0' }, snapshot.repository.url, snapshot.repository.url).disabled).toBe(true);
  expect(repositoryCandidateState(candidate, { ...installed, packageHash: candidate.packageHash }, undefined, snapshot.repository.url).label).toBe('关联更新来源');
  expect(repositoryCandidateState(candidate, installed, 'https://github.com/another/plugins', snapshot.repository.url).label).toBe('查看并切换来源');
});

it('online installation preserves old grant selection and requires explicit source association', async () => {
  saved = [snapshot];
  api.request.mockImplementation(async (command: string) => {
    if (command === 'list_plugins') return [installed];
    if (command === 'list_plugin_sources') return {};
    if (command === 'list_plugin_repositories') return saved;
    if (command === 'refresh_plugin_repository') return snapshot;
    if (command === 'inspect_repository_plugin') return inspection;
    return null;
  });
  await act(async () => root.render(<PluginManager notify={notify} />));
  await click(button('从仓库安装'));
  const repositories = container.querySelector<HTMLElement>('.plugin-repositories')!;
  const workspace = container.querySelector<HTMLElement>('.plugin-manager-workspace')!;
  workspace.scrollTop = 193;
  const address = window.location.href;
  await click(button('查看更新并关联'));
  const review = container.querySelector('.plugin-review')!;
  expect(review).toBe(reviewDialog());
  expect(review.getAttribute('aria-labelledby')).toBe('plugin-review-title');
  expect(review.querySelector('#plugin-review-title')?.textContent).toBe(candidate.manifest.name);
  expect(button('仓库订阅').getAttribute('aria-pressed')).toBe('true');
  expect(container.querySelector('.plugin-repositories')).toBe(repositories);
  expect(repositories.hidden).toBe(false);
  expect(container.querySelector('.plugin-filterbar')).toBeNull();
  expect(window.location.href).toBe(address);
  expect(workspace.scrollTop).toBe(193);
  expect(review.textContent).toContain(snapshot.repository.url);
  expect(review.textContent).toContain(candidate.releaseNotes);
  expect(review.querySelectorAll('.plugin-permissions .plugin-permission')).toHaveLength(2);
  expect(review.querySelector('.plugin-permissions input')).toBeNull();
  expect(button('确认更新').disabled).toBe(true);
  await click(review.querySelector<HTMLInputElement>('.plugin-repository-review input[type="checkbox"]')!);
  expect(button('确认更新').disabled).toBe(false);
  await click(button('确认更新'));
  expect(api.request).toHaveBeenCalledWith('install_repository_plugin', expect.objectContaining({ repositoryUrl: snapshot.repository.url, pluginId: installed.id, expectedHash: candidate.packageHash, grantedPermissions: [], confirmSourceChange: true }));
  expect(api.request.mock.calls.some(([command]) => command === 'install_plugin')).toBe(false);
  expect(reviewDialog()).toBeNull();
  expect(button('仓库订阅').getAttribute('aria-pressed')).toBe('true');
  expect(container.querySelector('.plugin-repositories')).toBe(repositories);
  expect(repositories.hidden).toBe(false);
  expect(window.location.href).toBe(address);
  expect(workspace.scrollTop).toBe(193);
});

it('dismisses a repository preview with cancel or Escape and restores focus on the same repository candidate', async () => {
  mockManager();
  await act(async () => root.render(<PluginManager notify={notify} />));
  await click(button('从仓库安装'));
  const trigger = button('查看更新并关联');
  const repositories = container.querySelector<HTMLElement>('.plugin-repositories')!;
  const workspace = container.querySelector<HTMLElement>('.plugin-manager-workspace')!;
  workspace.scrollTop = 415;
  const address = window.location.href;
  trigger.focus();
  await click(trigger);
  await settleFocus();
  expect(reviewDialog()?.contains(document.activeElement)).toBe(true);
  await click(button('取消'));
  await settleFocus();
  expect(reviewDialog()).toBeNull();
  expect(document.activeElement).toBe(trigger);
  expect(container.querySelector('.plugin-repositories')).toBe(repositories);
  expect(repositories.hidden).toBe(false);
  expect(window.location.href).toBe(address);
  expect(workspace.scrollTop).toBe(415);

  await click(trigger);
  await settleFocus();
  const source = reviewDialog()!.querySelector<HTMLInputElement>('.plugin-repository-review input')!;
  source.focus();
  expect((await pressEscape()).defaultPrevented).toBe(true);
  await settleFocus();
  expect(reviewDialog()).toBeNull();
  expect(document.activeElement).toBe(trigger);
  expect(button('仓库订阅').getAttribute('aria-pressed')).toBe('true');
  expect(container.querySelector('.plugin-repositories')).toBe(repositories);
  expect(repositories.hidden).toBe(false);
  expect(window.location.href).toBe(address);
  expect(workspace.scrollTop).toBe(415);
  expect(api.request.mock.calls.some(([command]) => command === 'install_repository_plugin')).toBe(false);
});

it('locks repository confirmation while installing and preserves source and disclosure for retry after failure', async () => {
  let reject!: (reason: Error) => void;
  let attempts = 0;
  mockManager(async () => {
    if (++attempts === 1) return new Promise<void>((_resolve, rejectInstall) => { reject = rejectInstall; });
  });
  await act(async () => root.render(<PluginManager notify={notify} />));
  await click(button('从仓库安装'));
  await click(button('查看更新并关联'));
  const dialog = reviewDialog()!;
  const source = dialog.querySelector<HTMLInputElement>('.plugin-repository-review input')!;
  const disclosure = dialog.querySelector('.plugin-permissions')!.textContent;
  await click(source);
  const confirm = button('确认更新');
  await click(confirm);
  expect(source.disabled).toBe(true);
  const close = dialog.querySelector<HTMLButtonElement>('[aria-label="关闭安装预览"]')!;
  expect(close.disabled).toBe(true);
  expect(button('取消').disabled).toBe(true);
  expect(confirm.disabled).toBe(true);
  await click(source);
  await click(close);
  await click(button('取消'));
  await click(confirm);
  await pressEscape();
  expect(reviewDialog()).toBe(dialog);
  expect(source.checked).toBe(true);
  expect(dialog.querySelector('.plugin-permissions')!.textContent).toBe(disclosure);
  expect(attempts).toBe(1);

  await act(async () => reject(new Error('网络连接已中断')));
  expect(reviewDialog()).toBe(dialog);
  expect(source.checked).toBe(true);
  expect(dialog.querySelector('.plugin-permissions')!.textContent).toBe(disclosure);
  expect(button('确认更新').disabled).toBe(false);
  expect(notify).toHaveBeenCalledWith(expect.stringContaining('网络连接已中断'));
  await click(button('确认更新'));
  const calls = api.request.mock.calls.filter(([command]) => command === 'install_repository_plugin');
  expect(calls).toHaveLength(2);
  expect(calls[0][1]).toEqual(calls[1][1]);
  expect(calls[1][1]).toMatchObject({ repositoryUrl: snapshot.repository.url, pluginId: installed.id, expectedHash: candidate.packageHash, grantedPermissions: [], confirmSourceChange: true });
  expect(reviewDialog()).toBeNull();
  expect(button('仓库订阅').getAttribute('aria-pressed')).toBe('true');
});

it('can explicitly associate an identical package without enabling same-version replacement', async () => {
  saved = [snapshot];
  const same = { ...installed, version: candidate.manifest.version, packageHash: candidate.packageHash };
  api.request.mockImplementation(async (command: string) => {
    if (command === 'list_plugins') return [same];
    if (command === 'list_plugin_sources') return {};
    if (command === 'list_plugin_repositories') return saved;
    if (command === 'refresh_plugin_repository') return snapshot;
    if (command === 'inspect_repository_plugin') return { ...inspection, inspected: { ...inspection.inspected, existing: { version: same.version, packageHash: same.packageHash, grantedPermissions: ['storage'] } } };
    return null;
  });
  await act(async () => root.render(<PluginManager notify={notify} />));
  await click(button('从仓库安装')); await click(button('关联更新来源'));
  expect(button('确认关联来源').disabled).toBe(true);
  await click(container.querySelector<HTMLInputElement>('.plugin-repository-review input')!);
  await click(button('确认关联来源'));
  expect(api.request).toHaveBeenCalledWith('install_repository_plugin', expect.objectContaining({ confirmSourceChange: true, devReinstall: false }));
});
