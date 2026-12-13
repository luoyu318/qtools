import { useEffect, useRef } from 'react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { desktop, subscribe } from './services/api';
import type { Theme } from './types';

export function useEvent<T>(name: string, callback: (payload: T) => void) {
  const current = useRef(callback);
  current.current = callback;
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    subscribe<T>(name, payload => { if (!disposed) current.current(payload); }).then(stop => {
      if (disposed) stop(); else unlisten = stop;
    }).catch(console.error);
    return () => { disposed = true; unlisten?.(); };
  }, [name]);
}

export function useTheme(theme: Theme, skin: string, accentColor: string) {
  useEffect(() => {
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const apply = () => {
      document.documentElement.dataset.theme = theme === 'system' ? (media.matches ? 'dark' : 'light') : theme;
      if (desktop) {
        void getCurrentWindow().setTheme(theme === 'system' ? null : theme).catch(error => console.error('Could not update native window theme', error));
      }
    };
    document.documentElement.dataset.skin = skin;
    document.documentElement.style.setProperty('--qtools-accent', accentColor);
    const rgb = accentColor.match(/^#([\da-f]{2})([\da-f]{2})([\da-f]{2})$/i);
    if (rgb) {
      const [, red, green, blue] = rgb;
      const channels = [red, green, blue].map(channel => Number.parseInt(channel, 16) / 255).map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
      const luminance = channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
      document.documentElement.style.setProperty('--accent-contrast', luminance > 0.42 ? '#20232b' : '#ffffff');
    }
    apply(); media.addEventListener('change', apply);
    return () => media.removeEventListener('change', apply);
  }, [theme, skin, accentColor]);
}
