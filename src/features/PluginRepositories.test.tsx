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
const renderRepositories = async (active = true, plugins: PluginDescriptor[] = [], sources: Record<string, string> = {}) => {
  await act(async () => root.render(<PluginRepositories active={active} plugins={plugins} sources={sources} disabled={false} notify={notify} onInspect={onInspect} onBusyChange={onBusyChange} />));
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

it('refreshes saved subscriptions only once on first entry and retains a cached list after failure', async () => {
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

it('shows matching progress, cancels the actual job and ignores its late result', async () => {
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
  expect(container.querySelector('progress')?.value).toBe(1024);
  expect(container.textContent).toContain('正在下载 JSON 工具');
  await click(button('取消任务'));
  expect(api.request).toHaveBeenCalledWith('cancel_plugin_repository_task', { jobId });
  await act(async () => finish(snapshot));
  expect(container.querySelector('.plugin-repository')).toBeNull();
  expect(onBusyChange).toHaveBeenLastCalledWith(false);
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
  const permissions = [...review.querySelectorAll<HTMLInputElement>('.plugin-permissions input')];
  expect(permissions.map(input => input.checked)).toEqual([true, false]);
  expect(button('确认更新').disabled).toBe(true);
  await click(review.querySelector<HTMLInputElement>('.plugin-repository-review input[type="checkbox"]')!);
  expect(button('确认更新').disabled).toBe(false);
  await click(button('确认更新'));
  expect(api.request).toHaveBeenCalledWith('install_repository_plugin', expect.objectContaining({ repositoryUrl: snapshot.repository.url, pluginId: installed.id, expectedHash: candidate.packageHash, grantedPermissions: ['storage'], confirmSourceChange: true }));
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

it('locks repository confirmation while installing and preserves source and grants for retry after failure', async () => {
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
  const permissions = [...dialog.querySelectorAll<HTMLInputElement>('.plugin-permissions input')];
  await click(source);
  await click(permissions[1]);
  const confirm = button('确认更新');
  await click(confirm);
  expect(source.disabled).toBe(true);
  expect(permissions.every(input => input.disabled)).toBe(true);
  const close = dialog.querySelector<HTMLButtonElement>('[aria-label="关闭安装预览"]')!;
  expect(close.disabled).toBe(true);
  expect(button('取消').disabled).toBe(true);
  expect(confirm.disabled).toBe(true);
  await click(source);
  await click(permissions[0]);
  await click(close);
  await click(button('取消'));
  await click(confirm);
  await pressEscape();
  expect(reviewDialog()).toBe(dialog);
  expect(source.checked).toBe(true);
  expect(permissions.map(input => input.checked)).toEqual([true, true]);
  expect(attempts).toBe(1);

  await act(async () => reject(new Error('网络连接已中断')));
  expect(reviewDialog()).toBe(dialog);
  expect(source.checked).toBe(true);
  expect(permissions.map(input => input.checked)).toEqual([true, true]);
  expect(button('确认更新').disabled).toBe(false);
  expect(notify).toHaveBeenCalledWith(expect.stringContaining('网络连接已中断'));
  await click(button('确认更新'));
  const calls = api.request.mock.calls.filter(([command]) => command === 'install_repository_plugin');
  expect(calls).toHaveLength(2);
  expect(calls[0][1]).toEqual(calls[1][1]);
  expect(calls[1][1]).toMatchObject({ repositoryUrl: snapshot.repository.url, pluginId: installed.id, expectedHash: candidate.packageHash, grantedPermissions: ['storage', 'network.request'], confirmSourceChange: true });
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
