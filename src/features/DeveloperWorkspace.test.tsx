// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeveloperWorkspace } from './DeveloperWorkspace';
import type { DevProject, PluginManifest } from '../types';

const api = vi.hoisted(() => ({
  request: vi.fn(),
  listeners: new Map<string, (payload: unknown) => void>(),
}));

vi.mock('../services/api', () => ({
  desktop: true,
  request: api.request,
  errorText: (error: unknown) => error instanceof Error ? error.message : String(error),
  subscribe: async (name: string, callback: (payload: unknown) => void) => {
    api.listeners.set(name, callback);
    return () => { api.listeners.delete(name); };
  },
}));

const manifest: PluginManifest = {
  manifestVersion: 3, id: 'dev.example.workspace-test', name: '开发插件', version: '0.1.0',
  entry: 'dist/index.html', engines: { qtools: '*' },
  contributes: { commands: [{ id: 'main', title: '插件主界面', keywords: [] }, { id: 'inspect', title: '检查信息', keywords: [] }] }, capabilities: [],
};
const project: DevProject = {
  id: 'project-workspace-test', projectRoot: 'C:\\Plugins\\workspace-test', pluginId: manifest.id,
  name: manifest.name, version: manifest.version, mode: 'static', developmentEntry: 'src/index.html',
  manifest, running: false, lastError: null, updatedAt: 1,
};
const secondProject: DevProject = {
  ...project, id: 'project-second', projectRoot: 'C:\\Plugins\\second', pluginId: 'dev.example.second', name: '第二个插件',
  developmentEntry: 'src/second.html', manifest: { ...manifest, id: 'dev.example.second', name: '第二个插件' },
};

describe('DeveloperWorkspace local projects', () => {
  let container: HTMLDivElement;
  let root: Root;
  let projects: DevProject[];
  const notify = vi.fn();
  const mount = async () => { await act(async () => { root.render(<DeveloperWorkspace notify={notify} />); }); };
  const card = (item = project) => {
    const element = container.querySelector<HTMLElement>(`.developer-project-card[data-project-id="${item.id}"]`);
    expect(element).not.toBeNull();
    return element!;
  };
  const details = (item = project) => card(item).querySelector<HTMLElement>('.developer-project-details')!;
  const clickElement = async (element: HTMLElement | null) => {
    expect(element).not.toBeNull();
    await act(async () => { element!.click(); });
  };
  const click = async (text: string, scope: ParentNode = container) => {
    const element = [...scope.querySelectorAll('button')].find(button => button.textContent?.trim() === text);
    expect(element).toBeDefined();
    await clickElement(element!);
  };
  const toggle = async (item = project) => clickElement(card(item).querySelector('.developer-project-select'));
  const setInput = async (selector: string, value: string, scope: ParentNode = container) => {
    const element = scope.querySelector<HTMLInputElement | HTMLSelectElement>(selector);
    expect(element).not.toBeNull();
    await act(async () => {
      const prototype = element instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(element, value);
      element!.dispatchEvent(new Event(element instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
    });
  };
  const value = (selector: string, item = project) => card(item).querySelector<HTMLInputElement | HTMLSelectElement>(selector)!.value;
  const calls = (command: string) => api.request.mock.calls.filter(([name]) => name === command);

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    notify.mockReset();
    api.listeners.clear();
    projects = [];
    api.request.mockReset().mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === 'dev_list_projects') return projects;
      if (command === 'dev_import_project' || command === 'dev_create_project') {
        const name = command === 'dev_create_project' ? String(args?.name) : project.name;
        const pluginId = command === 'dev_create_project' ? String(args?.id) : project.pluginId;
        const next = { ...project, projectRoot: String(args?.projectRoot), name, pluginId, manifest: { ...manifest, id: pluginId, name } };
        projects = [next, ...projects.filter(item => item.id !== next.id)];
        return next;
      }
      if (command === 'dev_open_project' || command === 'dev_open_project_directory') return undefined;
      if (command === 'dev_choose_project_directory') return 'C:\\Plugins\\chosen';
      if (command === 'dev_remove_project') { projects = projects.filter(item => item.id !== args?.projectId); return undefined; }
      if (command === 'dev_update_project') {
        const current = projects.find(item => item.id === args?.projectId)!;
        const developmentEntry = String(args?.developmentEntry);
        const next = { ...current, developmentEntry, mode: developmentEntry.startsWith('http:') ? 'server' as const : 'static' as const };
        projects = projects.map(item => item.id === next.id ? next : item);
        return next;
      }
      if (command === 'dev_pack_project') return { path: `C:\\Packages\\${args?.projectId}.qplugin`, bytes: 1024 };
      if (command === 'dev_project_logs') {
        const cursor = Number(args?.cursor) + 1;
        return { items: [{ cursor, time: 1, source: 'runtime', level: 'info', message: `${args?.projectId}-log-${cursor}`, generation: 1 }], nextCursor: cursor };
      }
      throw new Error(`Unexpected command: ${command}`);
    });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => { root.unmount(); });
    container.remove();
    vi.unstubAllGlobals();
  });

  it('shows the project center without loading or starting an isolated session', async () => {
    await mount();

    expect(container.querySelector('[aria-label="开发者中心"]')).not.toBeNull();
    expect(container.textContent).toContain('开始开发第一个插件');
    expect(api.request.mock.calls.map(([command]) => command)).toEqual(['dev_list_projects']);
    expect(api.listeners.has('dev-command-launch')).toBe(false);
    expect(container.textContent).not.toContain('隔离实例');
    expect(container.querySelector('.developer-plugin-host')).toBeNull();
    expect(notify).not.toHaveBeenCalled();
  });

  it('keeps every info panel inside its own card and lets projects expand independently', async () => {
    projects = [project, secondProject];
    await mount();

    for (const item of projects) {
      const button = card(item).querySelector<HTMLButtonElement>('.developer-project-select')!;
      expect(button.getAttribute('aria-expanded')).toBe('false');
      expect(button.getAttribute('aria-controls')).toBe(details(item).id);
      expect(button.getAttribute('aria-label')).toBe(`展开 ${item.name} 的项目设置`);
      expect(details(item).hidden).toBe(true);
      expect(details(item).closest('article')).toBe(card(item));
      expect(card(item).querySelector('.developer-project-summary')?.nextElementSibling).toBe(details(item));
      expect(details(item).querySelector('[aria-label="源码插件 ID"]')?.textContent).toBe(item.pluginId);
      expect(details(item).querySelector('.developer-runtime-identity')).toBeNull();
    }
    expect(container.querySelectorAll('.developer-project-list > .developer-project-details')).toHaveLength(0);

    await toggle();
    expect(details().hidden).toBe(false);
    expect(details(secondProject).hidden).toBe(true);
    await toggle(secondProject);
    expect(details().hidden).toBe(false);
    expect(details(secondProject).hidden).toBe(false);
    await toggle();
    expect(details().hidden).toBe(true);
    expect(details(secondProject).hidden).toBe(false);
    expect(card(secondProject).querySelector('.developer-project-select')?.getAttribute('aria-label')).toBe(`收起 ${secondProject.name} 的项目设置`);
    const ids = [...container.querySelectorAll('[id]')].map(element => element.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('imports source, expands only that project and routes running to the main host', async () => {
    projects = [secondProject];
    await mount();
    await click('导入项目');
    await setInput('#developer-project-root', project.projectRoot);
    await click('导入项目', container.querySelector('form')!);

    expect(api.request).toHaveBeenCalledWith('dev_import_project', { projectRoot: project.projectRoot });
    expect(details().hidden).toBe(false);
    expect(details(secondProject).hidden).toBe(true);
    expect(calls('dev_open_project')).toHaveLength(0);
    await setInput('input[aria-label]', '来自开发者中心的输入', details());
    await click('运行插件', card());

    expect(api.request).toHaveBeenCalledWith('dev_open_project', {
      projectId: project.id, commandId: 'main', text: '来自开发者中心的输入',
    });
    expect(container.querySelectorAll('.developer-project-card')).toHaveLength(2);
    expect(container.querySelector('.developer-plugin-host, iframe')).toBeNull();
    expect(calls('dev_run_project')).toHaveLength(0);
    expect(calls('dev_start_project')).toHaveLength(0);
    expect(notify).toHaveBeenCalledWith('项目已导入，可以直接运行插件。');
  });

  it('creates the selected framework template and expands its own settings', async () => {
    projects = [secondProject];
    await mount();
    await click('新建插件');
    await setInput('#developer-project-root', 'C:\\Plugins\\new-react');
    await setInput('#developer-project-name', '我的界面');
    await setInput('#developer-plugin-id', 'dev.example.new-react');
    await setInput('#developer-template', 'react');
    await click('创建项目');

    expect(api.request).toHaveBeenCalledWith('dev_create_project', {
      projectRoot: 'C:\\Plugins\\new-react', name: '我的界面', id: 'dev.example.new-react', template: 'react',
    });
    expect(container.querySelector('form[aria-label="新建插件项目"]')).toBeNull();
    expect(details().hidden).toBe(false);
    expect(details(secondProject).hidden).toBe(true);
    expect(calls('dev_open_project')).toHaveLength(0);
  });

  it('runs a collapsed card with its own default command and opens only that project directory', async () => {
    projects = [project, secondProject];
    await mount();
    await clickElement(card(secondProject).querySelector(`[aria-label="打开 ${secondProject.name} 的目录"]`));
    await click('运行插件', card(secondProject));

    expect(api.request).toHaveBeenCalledWith('dev_open_project_directory', { projectId: secondProject.id });
    expect(api.request).toHaveBeenCalledWith('dev_open_project', { projectId: secondProject.id, commandId: 'main', text: '' });
    expect(details().hidden).toBe(true);
    expect(details(secondProject).hidden).toBe(true);
    expect(container.querySelector('.developer-center')).not.toBeNull();
  });

  it('routes same-ID checkouts by project while showing their source and independent runtime identities', async () => {
    const firstRuntimeId = 'dev.qtools.local.aaaaaaaaaaaaaaaaaaaaaaaa';
    const secondRuntimeId = 'dev.qtools.local.bbbbbbbbbbbbbbbbbbbbbbbb';
    const firstCheckout: DevProject = {
      ...project, pluginId: firstRuntimeId, sourcePluginId: manifest.id,
      manifest: { ...manifest, id: firstRuntimeId },
    };
    const secondCheckout: DevProject = {
      ...project, id: secondProject.id, projectRoot: secondProject.projectRoot,
      pluginId: secondRuntimeId, sourcePluginId: manifest.id,
      manifest: { ...manifest, id: secondRuntimeId },
    };
    projects = [firstCheckout, secondCheckout];
    await mount();
    await toggle(firstCheckout);
    await toggle(secondCheckout);

    for (const item of projects) {
      expect(details(item).querySelector('[aria-label="源码插件 ID"]')?.textContent).toBe(manifest.id);
      expect(details(item).querySelector('.developer-runtime-identity code')?.textContent).toBe(item.pluginId);
      expect(card(item).querySelector('.developer-badge')).not.toBeNull();
    }
    await setInput('select', 'inspect', details(firstCheckout));
    await setInput('input[aria-label]', '第一个源码目录', details(firstCheckout));
    await setInput('input[aria-label]', '第二个源码目录', details(secondCheckout));
    await click('运行插件', card(firstCheckout));
    await click('运行插件', card(secondCheckout));
    await click('打包插件', details(firstCheckout));
    await click('打包插件', details(secondCheckout));

    expect(calls('dev_open_project').map(([, args]) => args)).toEqual([
      { projectId: firstCheckout.id, commandId: 'inspect', text: '第一个源码目录' },
      { projectId: secondCheckout.id, commandId: 'main', text: '第二个源码目录' },
    ]);
    expect(calls('dev_pack_project').map(([, args]) => args)).toEqual([
      { projectId: firstCheckout.id }, { projectId: secondCheckout.id },
    ]);
    expect(value('select', firstCheckout)).toBe('inspect');
    expect(value('select', secondCheckout)).toBe('main');
  });

  it('preserves each project command, input and entry draft across collapse and list refresh', async () => {
    projects = [project, secondProject];
    await mount();
    await toggle();
    await toggle(secondProject);
    await setInput('select', 'inspect', details());
    await setInput('input[aria-label]', '第一个命令输入', details());
    await setInput('input[id]', 'src/first-draft.html', details());
    await setInput('input[aria-label]', '第二个命令输入', details(secondProject));
    await setInput('input[id]', 'src/second-draft.html', details(secondProject));
    await toggle();

    projects = projects.map(item => ({ ...item, updatedAt: 2, manifest: { ...item.manifest, contributes: { commands: [...item.manifest.contributes.commands] } } }));
    await act(async () => { api.listeners.get('dev-projects-changed')?.({}); });
    await toggle();

    expect(value('select')).toBe('inspect');
    expect(value('input[aria-label]')).toBe('第一个命令输入');
    expect(value('input[id]')).toBe('src/first-draft.html');
    expect(value('select', secondProject)).toBe('main');
    expect(value('input[aria-label]', secondProject)).toBe('第二个命令输入');
    expect(value('input[id]', secondProject)).toBe('src/second-draft.html');
    await click('运行插件', card());
    await click('运行插件', card(secondProject));

    expect(calls('dev_open_project').map(([, args]) => args)).toEqual([
      { projectId: project.id, commandId: 'inspect', text: '第一个命令输入' },
      { projectId: secondProject.id, commandId: 'main', text: '第二个命令输入' },
    ]);
  });

  it('saves one project entry without overwriting another project draft', async () => {
    projects = [project, secondProject];
    await mount();
    await toggle();
    await toggle(secondProject);
    await setInput('input[id]', 'src/second-draft.html', details(secondProject));
    await setInput('input[id]', 'http://127.0.0.1:5179/', details());
    await click('保存入口', details());

    expect(api.request).toHaveBeenCalledWith('dev_update_project', { projectId: project.id, developmentEntry: 'http://127.0.0.1:5179/' });
    expect(value('input[id]')).toBe('http://127.0.0.1:5179/');
    expect(value('input[id]', secondProject)).toBe('src/second-draft.html');
    expect(card().textContent).toContain('npm run dev');
    expect(card(secondProject).querySelector('.developer-service-hint')).toBeNull();
    expect(notify).toHaveBeenCalledWith('开发入口已保存。');
  });

  it('keeps package results and log cursors attached to each project', async () => {
    projects = [project, secondProject];
    await mount();
    await toggle();
    await toggle(secondProject);
    await click('打包插件', details());
    expect(card().querySelector('.developer-package-result')?.textContent).toContain(`${project.id}.qplugin`);
    expect(card(secondProject).querySelector('.developer-package-result')).toBeNull();
    await click('查看日志', details());
    expect(card().querySelector('.developer-output pre')?.textContent).toContain(`${project.id}-log-1`);
    expect(card(secondProject).querySelector('.developer-output')).toBeNull();
    await click('查看日志', details(secondProject));
    await click('刷新日志', details());
    await click('打包插件', details(secondProject));

    expect(calls('dev_project_logs').map(([, args]) => args)).toEqual([
      { projectId: project.id, cursor: 0, limit: 200 },
      { projectId: secondProject.id, cursor: 0, limit: 200 },
      { projectId: project.id, cursor: 1, limit: 200 },
    ]);
    expect(card().querySelector('.developer-output pre')?.textContent).toContain(`${project.id}-log-2`);
    expect(card().querySelector('.developer-output pre')?.textContent).not.toContain(`${secondProject.id}-log`);
    expect(card(secondProject).querySelector('.developer-output pre')?.textContent).toContain(`${secondProject.id}-log-1`);
    expect(card(secondProject).querySelector('.developer-package-result')?.textContent).toContain(`${secondProject.id}.qplugin`);
    await toggle();
    await toggle();
    expect(card().querySelector('.developer-output pre')?.textContent).toContain(`${project.id}-log-2`);
    await clickElement(card().querySelector(`[aria-label="关闭 ${project.name} 的日志"]`));
    expect(card().querySelector('.developer-output')).toBeNull();
    expect(card(secondProject).querySelector('.developer-output')).not.toBeNull();
  });

  it('keeps a failed run in the management view and preserves its editable values', async () => {
    projects = [{ ...project, mode: 'server', developmentEntry: 'http://127.0.0.1:5179/', lastError: '开发服务连接失败' }];
    const implementation = api.request.getMockImplementation()!;
    api.request.mockImplementation(async (...args) => {
      if (args[0] === 'dev_open_project') throw new Error('本地开发服务尚未启动。');
      return implementation(...args);
    });
    await mount();
    await toggle();
    await setInput('input[aria-label]', '保留这段输入', details());
    await click('运行插件', card());

    expect(notify).toHaveBeenCalledWith('本地开发服务尚未启动。');
    expect(container.querySelector('.developer-center')).not.toBeNull();
    expect(container.querySelector('.developer-plugin-host, iframe')).toBeNull();
    expect(details().hidden).toBe(false);
    expect(value('input[aria-label]')).toBe('保留这段输入');
    expect(value('input[id]')).toBe('http://127.0.0.1:5179/');
    expect(details().querySelector('[role="alert"]')?.textContent).toBe('开发服务连接失败');
    expect(card().querySelector<HTMLButtonElement>('[aria-label="运行 开发插件"]')?.disabled).toBe(false);
  });

  it('keeps removal confirmation in its own project and removes only the confirmed registration', async () => {
    projects = [project, secondProject];
    await mount();
    await toggle();
    await toggle(secondProject);
    await click('移除开发项目', details());
    expect(card().textContent).toContain('源码文件和插件数据会保留');
    expect(card(secondProject).querySelector('.developer-remove-confirm')).toBeNull();
    expect(calls('dev_remove_project')).toHaveLength(0);
    await click('取消移除', details());
    expect(card().querySelector('.developer-remove-confirm')).toBeNull();
    await click('移除开发项目', details(secondProject));
    await click('确认移除', details(secondProject));

    expect(api.request).toHaveBeenCalledWith('dev_remove_project', { projectId: secondProject.id });
    expect(container.querySelectorAll('.developer-project-card')).toHaveLength(1);
    expect(details().hidden).toBe(false);
    expect(api.request.mock.calls.some(([command]) => /delete|uninstall/i.test(command))).toBe(false);
    expect(container.textContent).not.toContain('隔离实例');
  });

  it('recovers a failed project list read through the visible retry action', async () => {
    projects = [project];
    api.request.mockRejectedValueOnce(new Error('项目登记暂时不可读'));
    await mount();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('项目登记暂时不可读');
    await click('重试');

    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(details().hidden).toBe(true);
    expect(calls('dev_list_projects')).toHaveLength(2);
  });

  it('adapts command selection when a refreshed project removes the selected command', async () => {
    projects = [project];
    await mount();
    await toggle();
    await setInput('select', 'inspect', details());
    projects = [{ ...project, manifest: { ...manifest, contributes: { commands: [manifest.contributes.commands[0]] } } }];
    await act(async () => { api.listeners.get('dev-projects-changed')?.({}); });
    await click('运行插件', card());

    expect(api.request).toHaveBeenCalledWith('dev_open_project', { projectId: project.id, commandId: 'main', text: '' });
  });
});
