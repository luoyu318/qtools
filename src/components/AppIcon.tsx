import { useState } from 'react';
import { File, Folder, Globe, AppWindow } from 'lucide-react';
import type { Entry } from '../types';
import { iconUrl } from '../services/api';
import { PluginIcon } from './PluginIcon';

export function AppIcon({ entry }: { entry: Entry }) {
  if (entry.kind === 'plugin') return <PluginIcon icon={entry.icon} className="app-icon icon-plugin" />;
  return <NativeAppIcon key={`${entry.id}:${entry.icon || ''}`} entry={entry} />;
}

function NativeAppIcon({ entry }: { entry: Entry }) {
  const [failed, setFailed] = useState(false);
  if (entry.icon && !failed) return <img className="app-icon native-icon" src={iconUrl(entry.icon)} onError={() => setFailed(true)} alt="" />;
  const glyph = entry.kind === 'directory' ? <Folder /> : entry.kind === 'url' ? <Globe /> : entry.kind === 'file' ? <File /> : <AppWindow />;
  return <span className={`app-icon icon-${entry.kind}`} aria-hidden="true">{glyph}</span>;
}
