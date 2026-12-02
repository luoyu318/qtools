import { useEffect, useRef } from 'react';
import { subscribe } from './services/api';
import type { Theme } from './types';

export function useEvent<T>(name: string, callback: (payload: T) => void) {
  const current = useRef(callback);
  current.current = callback;
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    subscribe<T>(name, payload => current.current(payload)).then(stop => {
      if (disposed) stop(); else unlisten = stop;
    }).catch(console.error);
    return () => { disposed = true; unlisten?.(); };
  }, [name]);
}

export function useTheme(theme: Theme) {
  useEffect(() => {
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const apply = () => document.documentElement.dataset.theme = theme === 'system' ? (media.matches ? 'dark' : 'light') : theme;
    apply(); media.addEventListener('change', apply);
    return () => media.removeEventListener('change', apply);
  }, [theme]);
}
