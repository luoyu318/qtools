import { useState } from 'react';
import { File, Folder, Globe, AppWindow } from 'lucide-react';
import type { Entry } from '../types';
import { iconUrl } from '../services/api';
import { PluginIcon } from './PluginIcon';

export function AppIcon({ entry }: { entry: Entry }) {
  if (entry.source === 'query' && (entry.kind === 'directory' || entry.kind === 'url')) {
    const src = entry.kind === 'directory' ? '/open-folder.svg' : '/open-web.svg';
    return <img className="app-icon native-icon" src={src} alt="" />;
  }
  if (entry.kind === 'plugin') return <PluginIcon icon={entry.icon} className="app-icon icon-plugin" />;
  return <NativeAppIcon key={`${entry.id}:${entry.icon || ''}`} entry={entry} />;
}

function NativeAppIcon({ entry }: { entry: Entry }) {
  // A refreshed entry may point at the same cache path after its file has
  // been repaired. Retry on fresh host data instead of retaining that error
  // until the component is unmounted or the filename changes.
  const [failedEntry, setFailedEntry] = useState<Entry | null>(null);
  if (entry.icon && failedEntry !== entry) return <img className="app-icon native-icon" src={iconUrl(entry.icon)} onError={() => setFailedEntry(entry)} alt="" />;
  const glyph = entry.kind === 'directory' ? <Folder /> : entry.kind === 'url' ? <Globe /> : entry.kind === 'file' ? <File /> : <AppWindow />;
  return <span className={`app-icon icon-${entry.kind}`} aria-hidden="true">{glyph}</span>;
}
