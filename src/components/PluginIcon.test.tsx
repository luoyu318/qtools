// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppIcon } from './AppIcon';
import { PluginIcon } from './PluginIcon';
import type { Entry } from '../types';

const native = vi.hoisted(() => ({ convertFileSrc: vi.fn((path: string) => `asset://localhost/${encodeURIComponent(path)}`) }));
vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => true, convertFileSrc: native.convertFileSrc, invoke: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }));

const firstIcon = 'data:image/png;base64,aWNvbjE=';
const secondIcon = 'data:image/png;base64,aWNvbjI=';
const entry: Entry = {
  id: 'plugin:dev.example.icons/main', title: 'Icons', subtitle: '', kind: 'plugin', source: 'plugin',
  target: { type: 'plugin', pluginId: 'dev.example.icons', commandId: 'main' }, icon: firstIcon, aliases: [], hidden: false,
};

describe('plugin and launcher icons', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    native.convertFileSrc.mockClear();
    container = document.createElement('div'); document.body.append(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => { root.unmount(); });
    container.remove(); vi.unstubAllGlobals();
  });
  const render = async (icon?: string | null) => {
    await act(async () => { root.render(<PluginIcon icon={icon} />); });
  };

  it('displays the host image on plugin search and history entries without converting it to a file URL', async () => {
    await act(async () => { root.render(<AppIcon entry={entry} />); });
    expect(container.querySelector('img')?.getAttribute('src')).toBe(firstIcon);
    expect(native.convertFileSrc).not.toHaveBeenCalled();
    expect(container.querySelector('.icon-plugin')).not.toBeNull();
  });

  it.each([undefined, null, '', 'dist/icon.png', 'https://example.com/icon.png', 'data:text/html;base64,YQ=='])('uses the default icon for missing or untrusted metadata: %s', async icon => {
    await render(icon);
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('svg')).not.toBeNull();
  });

  it('falls back after an image error and retries when the installed image changes', async () => {
    await render(firstIcon);
    await act(async () => { container.querySelector('img')!.dispatchEvent(new Event('error')); });
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('svg')).not.toBeNull();
    await render(secondIcon);
    expect(container.querySelector('img')?.getAttribute('src')).toBe(secondIcon);
    await render(firstIcon);
    expect(container.querySelector('img')?.getAttribute('src')).toBe(firstIcon);
  });

  it('keeps native file icons working and retries after an application icon changes', async () => {
    const app: Entry = { ...entry, id: 'app:icons', kind: 'app', source: 'applications', target: { type: 'shell', path: 'C:\\Icons.exe' }, icon: 'C:\\cache\\old.png' };
    await act(async () => { root.render(<AppIcon entry={app} />); });
    expect(native.convertFileSrc).toHaveBeenCalledWith(app.icon);
    expect(container.querySelector('img')?.getAttribute('src')).toBe(`asset://localhost/${encodeURIComponent(app.icon!)}`);
    await act(async () => { container.querySelector('img')!.dispatchEvent(new Event('error')); });
    expect(container.querySelector('img')).toBeNull();
    await act(async () => { root.render(<AppIcon entry={{ ...app, icon: 'C:\\cache\\new.png' }} />); });
    expect(container.querySelector('img')?.getAttribute('src')).toContain('new.png');
  });

  it('passes an embedded image through the shared icon URL loader unchanged', async () => {
    await act(async () => { root.render(<AppIcon entry={{ ...entry, kind: 'app', icon: firstIcon }} />); });
    expect(container.querySelector('img')?.getAttribute('src')).toBe(firstIcon);
    expect(native.convertFileSrc).not.toHaveBeenCalled();
  });

  it('retries a repaired shortcut icon at the same cache path when the host refreshes the entry', async () => {
    const shortcut: Entry = { ...entry, id: 'custom:icons', kind: 'file', source: 'custom', target: { type: 'shell', path: 'C:\\Icons.exe' }, icon: 'C:\\cache\\shortcut.png' };
    await act(async () => { root.render(<AppIcon entry={shortcut} />); });
    await act(async () => { container.querySelector('img')!.dispatchEvent(new Event('error')); });
    expect(container.querySelector('img')).toBeNull();
    await act(async () => { root.render(<AppIcon entry={shortcut} />); });
    expect(container.querySelector('img')).toBeNull();
    await act(async () => { root.render(<AppIcon entry={{ ...shortcut }} />); });
    expect(container.querySelector('img')?.getAttribute('src')).toBe(`asset://localhost/${encodeURIComponent(shortcut.icon!)}`);
  });
});
