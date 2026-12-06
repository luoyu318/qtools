// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PluginManager } from './PluginManager';
import type { InspectedPlugin, PluginDescriptor } from '../types';

const api = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('../services/api', () => ({
  desktop: true, request: api.request, errorText: String,
  subscribe: async () => () => {},
}));

const installed: PluginDescriptor = {
  id: 'dev.test.update', name: 'Update test', version: '1.0.0', description: '', publisher: '',
  manifestVersion: 2, packageHash: 'old', enabled: false, commands: [],
  permissions: [{ id: 'storage', reason: 'settings' }, { id: 'fs.read', reason: 'files' }, { id: 'ui.notify', reason: 'removed' }],
  grantedPermissions: ['storage', 'fs.read', 'ui.notify'],
};
const inspected: InspectedPlugin = {
  packageHash: 'new', compressedBytes: 1, unpackedBytes: 1,
  existing: { version: '1.0.0', packageHash: 'old', grantedPermissions: installed.grantedPermissions },
  manifest: {
    id: installed.id, name: installed.name, version: '1.1.0', manifestVersion: 2,
    engines: { qtools: '*' }, entry: 'index.html', contributes: { commands: [] },
    permissions: [{ id: 'storage', reason: 'settings' }, { id: 'fs.read', reason: 'files' }, { id: 'network.request', reason: 'new' }],
  },
};

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  api.request.mockReset();
  window.history.replaceState({}, '', '/');
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

async function inspectPackage(existing: boolean) {
  api.request.mockImplementation(async (method: string) => {
    if (method === 'list_plugins') return existing ? [installed] : [];
    if (method === 'inspect_plugin') return existing ? inspected : { ...inspected, existing: undefined };
    return {};
  });
  await act(async () => root.render(<PluginManager notify={vi.fn()} />));
  const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
  const file = new File(['package'], 'update.qplugin');
  Object.defineProperty(file, 'arrayBuffer', { value: async () => new ArrayBuffer(1) });
  Object.defineProperty(input, 'files', { configurable: true, value: [file] });
  await act(async () => { input.dispatchEvent(new Event('change', { bubbles: true })); });
}

it('retains existing grants, leaves new grants off, and installs the user-adjusted selection', async () => {
  await inspectPackage(true);
  const boxes = [...container.querySelectorAll<HTMLInputElement>('.plugin-permissions input')];
  expect(boxes.map(box => box.checked)).toEqual([true, true, false]);
  expect(container.textContent).toContain('持久资源范围');
  await act(async () => boxes[1].click());
  const confirm = [...container.querySelectorAll('button')].find(button => button.textContent === '确认更新')!;
  await act(async () => confirm.click());
  expect(api.request).toHaveBeenCalledWith('install_plugin', expect.objectContaining({
    grantedPermissions: ['storage'], resetData: false, expectedHash: 'new',
  }));
});

it('leaves every permission off on the first installation', async () => {
  await inspectPackage(false);
  const boxes = [...container.querySelectorAll<HTMLInputElement>('.plugin-permissions input')];
  expect(boxes).toHaveLength(3);
  expect(boxes.every(box => !box.checked)).toBe(true);
});
