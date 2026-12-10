// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PluginManager, pluginVersionOrder } from './PluginManager';
import type { PluginDescriptor } from '../types';

const api = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('../services/api', () => ({
  desktop: true, request: api.request, errorText: (error: unknown) => error instanceof Error ? error.message : String(error),
  subscribe: async () => () => {},
}));

describe('host plugin capability disclosure and management', () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    api.request.mockReset().mockResolvedValue(undefined);
    container = document.createElement('div'); document.body.append(container); root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => { root.unmount(); });
    container.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals();
  });
  const click = async (element: Element) => { await act(async () => { (element as HTMLElement).click(); }); };
  const button = (text: string) => [...container.querySelectorAll('button')].find(element => element.textContent?.trim() === text)!;
  const openPlugin = async (id: string, tab?: string) => {
    await click(container.querySelector(`[data-plugin-card="${id}"]`)!);
    if (tab) await click(button(tab));
  };

  it('opens details in the plugin workspace and preserves list filters on return', async () => {
    const plugins: PluginDescriptor[] = [
      { id: 'dev.example.alpha', manifestVersion: 2, version: '1.0.0', name: 'Alpha', description: 'first plugin', publisher: 'Test', enabled: true, packageHash: 'alpha', commands: [], grantedPermissions: [], permissions: [] },
      { id: 'dev.example.beta', manifestVersion: 2, version: '1.1.0', name: 'Beta', description: 'second plugin', publisher: 'Test', enabled: false, packageHash: 'beta', commands: [], grantedPermissions: [], permissions: [] },
    ];
    api.request.mockImplementation(async (method: string) => method === 'list_plugins' ? plugins : []);
    await act(async () => { root.render(<PluginManager notify={vi.fn()} />); });
    const search = container.querySelector<HTMLInputElement>('[aria-label="搜索插件或命令"]')!;
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, 'Beta'); search.dispatchEvent(new Event('input', { bubbles: true })); });
    const disabledFilter = container.querySelectorAll('.plugin-status-filters button')[2];
    await click(disabledFilter);
    await openPlugin('dev.example.beta');
    expect(container.querySelector('.plugin-detail-page')?.textContent).toContain('Beta');
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    await click(button('返回插件列表'));
    expect(container.querySelector('.plugin-detail-page')).toBeNull();
    expect(container.querySelector<HTMLInputElement>('[aria-label="搜索插件或命令"]')?.value).toBe('Beta');
    expect(container.querySelectorAll('.plugin-status-filters button')[2].getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelector('[data-plugin-card="dev.example.beta"]')).not.toBeNull();
  });

  it('uses Escape to return from details to the list before it can close Settings', async () => {
    const plugin: PluginDescriptor = { id: 'dev.example.escape', manifestVersion: 2, version: '1.0.0', name: 'Escape Example', description: '', publisher: '', enabled: true, packageHash: 'package', commands: [], grantedPermissions: [], permissions: [] };
    const detailChange = vi.fn();
    api.request.mockImplementation(async (method: string) => method === 'list_plugins' ? [plugin] : []);
    await act(async () => { root.render(<PluginManager notify={vi.fn()} onDetailChange={detailChange} />); });
    await openPlugin(plugin.id);
    expect(detailChange).toHaveBeenLastCalledWith(true);
    await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); });
    expect(container.querySelector('.plugin-detail-page')).toBeNull();
    expect(detailChange).toHaveBeenLastCalledWith(false);
    expect(container.querySelector('.plugin-card-grid')).not.toBeNull();
  });

  it('returns to the list if the plugin currently open is uninstalled', async () => {
    const plugin: PluginDescriptor = { id: 'dev.example.remove', manifestVersion: 2, version: '1.0.0', name: 'Remove Example', description: '', publisher: '', enabled: true, packageHash: 'package', commands: [], grantedPermissions: [], permissions: [] };
    let installed = true;
    api.request.mockImplementation(async (method: string) => {
      if (method === 'list_plugins') return installed ? [plugin] : [];
      if (method === 'uninstall_plugin') { installed = false; return undefined; }
      return [];
    });
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    await act(async () => { root.render(<PluginManager notify={vi.fn()} />); });
    await openPlugin(plugin.id);
    await click(button('卸载插件'));
    expect(container.querySelector('.plugin-detail-page')).toBeNull();
    expect(container.textContent).toContain('从第一个小工具开始');
  });

  it('displays declared and undeclared usage without offering authorization controls', async () => {
    const plugin: PluginDescriptor = {
      id: 'dev.example.plugin', manifestVersion: 3, version: '1.0.0', name: 'Example', description: '', publisher: '',
      enabled: true, packageHash: 'new-package', commands: [], grantedPermissions: [], backend: 'backend.mjs',
      permissions: [{ id: 'fs.read', reason: '读取本地文件' }],
      capabilities: [{ id: 'network.request', reason: '联网查询' }, { id: 'fs.read', reason: '整理输入文件' }],
    };
    api.request.mockImplementation(async (method: string) => {
      if (method === 'list_plugins') return [plugin];
      if (method === 'plugin_diagnostics') return {
        capabilityMode: 'unrestricted',
        capabilities: [
          { permission: 'fs.read', declared: true, count: 2, lastUsedAt: 1796820000000, lastResult: 'OK' },
          { permission: 'clipboard.readText', declared: false, count: 1, lastUsedAt: 1796820000001, lastResult: 'OK' },
        ],
        audit: [{ method: 'clipboard.readText', permission: 'clipboard.readText', declared: false, code: 'OK', source: 'node', time: 1796820000001 }],
      };
      return [];
    });
    await act(async () => { root.render(<PluginManager notify={vi.fn()} />); });
    await openPlugin(plugin.id, '能力披露');
    const declared = container.querySelector(`[aria-label="${plugin.name}能力声明"]`)!;
    const observed = container.querySelector(`[aria-label="${plugin.name}宿主能力使用记录"]`)!;
    expect(declared.querySelectorAll('.plugin-installed-permissions-row')).toHaveLength(2);
    expect(declared.textContent).toContain('整理输入文件');
    expect(declared.textContent).toContain('完整的本机 Node 执行能力');
    expect(observed.textContent).toContain('2 次');
    expect(observed.textContent).toContain('clipboard.readText');
    expect(observed.textContent).toContain('未声明');
    expect(observed.textContent).toContain('Node · OK');
    expect(container.querySelector('[role="switch"]')).not.toBeNull();
    expect(declared.querySelector('input, button, select')).toBeNull();
    expect(api.request.mock.calls.some(([method]) => ['list_plugin_grants', 'grant_plugin_permission', 'set_plugin_permissions', 'revoke_plugin_grant'].includes(method))).toBe(false);
    await click(button('刷新记录'));
    expect(api.request.mock.calls.filter(([method]) => method === 'plugin_diagnostics')).toHaveLength(2);
  });

  it('cancels a real task by host identity and deletes saved credential metadata', async () => {
    const plugin: PluginDescriptor = { id: 'dev.example.plugin', manifestVersion: 2, version: '1.0.0', name: 'Example', description: '', publisher: '', enabled: true, packageHash: 'package', commands: [], grantedPermissions: [], permissions: [{ id: 'credentials.use', reason: '使用用户保存的服务访问凭据' }] };
    api.request.mockImplementation(async (method: string) => {
      if (method === 'list_plugins') return [plugin];
      if (method === 'plugin_diagnostics') return { tasks: [{ taskId: 'task-one', method: 'network.download' }], audit: [] };
      if (method === 'list_plugin_credentials') return [{ credentialId: 'service-key', origin: 'https://example.com', headerName: 'Authorization', packageHash: 'package' }];
      return [];
    });
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    await act(async () => { root.render(<PluginManager notify={vi.fn()} />); });
    await openPlugin(plugin.id, '诊断与数据'); await click(button('运行诊断与备份'));
    expect(container.textContent).toContain('network.download');
    await click(button('取消任务'));
    expect(api.request).toHaveBeenCalledWith('cancel_plugin_task', { pluginId: plugin.id, taskId: 'task-one' });
    await click(button('能力披露'));
    await click(button('管理服务凭据'));
    expect(container.textContent).toContain('service-key');
    expect(container.textContent).toContain('https://example.com');
    await click(button('删除凭据'));
    expect(api.request).toHaveBeenCalledWith('delete_plugin_credential', { pluginId: plugin.id, credentialId: 'service-key' });
  });

  const inspectUpgrade = async (oldVersion: string, newVersion: string, oldHash = 'old-package', newHash = 'new-package', data?: { previous: number; next: number; compatibleVersions?: number[] }) => {
    const installed: PluginDescriptor = { id: 'dev.example.upgrade', manifestVersion: 2, version: oldVersion, name: 'Upgrade Example', description: '', publisher: '', enabled: true, packageHash: oldHash, commands: [], grantedPermissions: [], permissions: [], ...(data ? { data: { version: data.previous } } : {}) };
    api.request.mockImplementation(async (method: string) => {
      if (method === 'list_plugins') return [installed];
      if (method === 'inspect_plugin') return {
        manifest: { manifestVersion: 2, id: installed.id, version: newVersion, name: installed.name, engines: { qtools: '>=0.2.0' }, entry: 'dist/index.html', contributes: { commands: [{ id: 'convert', title: '转换', keywords: ['convert'] }] }, permissions: [], ...(data ? { data: { version: data.next, compatibleVersions: data.compatibleVersions } } : {}) },
        packageHash: newHash, compressedBytes: 10, unpackedBytes: 10,
      };
      return undefined;
    });
    await act(async () => { root.render(<PluginManager notify={vi.fn()} />); });
    const input = container.querySelector<HTMLInputElement>('input[type=file]')!;
    Object.defineProperty(input, 'files', { configurable: true, value: [new File(['fixture package'], 'example.qplugin')] });
    await act(async () => { input.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(api.request.mock.calls.some(([method]) => method === 'inspect_plugin')).toBe(true);
    return installed;
  };

  it('disables installing a package with identical version and bytes', async () => {
    await inspectUpgrade('1.0.0', '1.0.0', 'identical', 'identical');
    expect(container.textContent).toContain('相同版本和内容已经安装');
    expect(button('确认更新').disabled).toBe(true);
    await click(button('确认更新'));
    expect(api.request.mock.calls.some(([method]) => method === 'install_plugin')).toBe(false);
  });

  it('requires explicit developer reinstall for changed content at the same version', async () => {
    await inspectUpgrade('1.0.0', '1.0.0');
    expect(button('确认更新').disabled).toBe(true);
    const developerLabel = [...container.querySelectorAll('label')].find(label => label.textContent?.includes('开发重装'))!;
    await click(developerLabel.querySelector('input')!);
    expect(button('确认更新').disabled).toBe(false);
    await click(button('确认更新'));
    expect(api.request).toHaveBeenCalledWith('install_plugin', expect.objectContaining({ devReinstall: true, allowDowngrade: false, expectedHash: 'new-package', grantedPermissions: [] }));
  });

  it('requires explicit downgrade approval and explains versioned data backups', async () => {
    await inspectUpgrade('2.0.0', '1.0.0');
    expect(container.textContent).toContain('不同版本的数据可能不兼容');
    expect(button('确认更新').disabled).toBe(true);
    const downgrade = [...container.querySelectorAll('label')].find(label => label.textContent?.includes('确认降级'))!;
    await click(downgrade.querySelector('input')!);
    await click(button('确认更新'));
    expect(api.request).toHaveBeenCalledWith('install_plugin', expect.objectContaining({ allowDowngrade: true, devReinstall: false }));
  });

  it('blocks incompatible stored data until backup and reset is explicitly chosen', async () => {
    await inspectUpgrade('1.0.0', '2.0.0', undefined, undefined, { previous: 1, next: 2 });
    expect(button('确认更新').disabled).toBe(true);
    expect(container.textContent).toContain('目标版本未声明兼容现有格式');
    const reset = [...container.querySelectorAll('label')].find(label => label.textContent?.includes('确认先备份'))!;
    await click(reset.querySelector('input')!); await click(button('确认更新'));
    expect(api.request).toHaveBeenCalledWith('install_plugin', expect.objectContaining({ resetData: true }));
  });

  it('allows declared compatible data versions without resetting plugin storage', async () => {
    await inspectUpgrade('1.0.0', '2.0.0', undefined, undefined, { previous: 1, next: 2, compatibleVersions: [1] });
    expect(button('确认更新').disabled).toBe(false);
    await click(button('确认更新'));
    expect(api.request).toHaveBeenCalledWith('install_plugin', expect.objectContaining({ resetData: false }));
  });

  it('confirms active-session termination before restoring an installed plugin data backup', async () => {
    const installed: PluginDescriptor = { id: 'dev.example.backup', manifestVersion: 2, version: '1.0.0', name: 'Backup Example', description: '', publisher: '', enabled: true, packageHash: 'package', commands: [], grantedPermissions: [], permissions: [] };
    api.request.mockImplementation(async (method: string) => method === 'list_plugins' ? [installed] : method === 'list_plugin_data_backups' ? [{ id: 'backup-one', createdAt: Date.now(), version: '0.9.0' }] : method === 'plugin_diagnostics' ? {} : []);
    const confirmation = vi.spyOn(window, 'confirm').mockReturnValue(false);
    await act(async () => { root.render(<PluginManager notify={vi.fn()} />); });
    await openPlugin(installed.id, '诊断与数据'); await click(button('运行诊断与备份')); await click(button('恢复数据备份'));
    expect(confirmation).toHaveBeenCalledWith(expect.stringContaining('当前运行中的插件会话将结束'));
    expect(api.request.mock.calls.some(([method]) => method === 'restore_plugin_data_backup')).toBe(false);
    confirmation.mockReturnValue(true); await click(button('恢复数据备份'));
    expect(api.request).toHaveBeenCalledWith('restore_plugin_data_backup', { pluginId: installed.id, backupId: 'backup-one' });
  });
});

describe('plugin semantic version comparisons for update consent', () => {
  it('orders releases and prereleases without losing integer precision', () => {
    expect(pluginVersionOrder('2.0.0', '1.9.9')).toBe(1);
    expect(pluginVersionOrder('1.0.0-alpha.2', '1.0.0-alpha.10')).toBe(-1);
    expect(pluginVersionOrder('1.0.0-alpha', '1.0.0')).toBe(-1);
    expect(pluginVersionOrder('1.0.0+one', '1.0.0+two')).toBe(0);
    expect(pluginVersionOrder('9007199254740993.0.0', '9007199254740992.0.0')).toBe(1);
  });
});
