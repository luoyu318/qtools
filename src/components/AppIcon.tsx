import { useState } from 'react';
import { Braces, Calculator, Clock3, File, Folder, Globe, AppWindow } from 'lucide-react';
import type { Entry } from '../types';
import { iconUrl } from '../services/api';

export function AppIcon({ entry }: { entry: Entry }) {
  const [failed, setFailed] = useState(false);
  if (entry.icon && !failed) return <img className="app-icon native-icon" src={iconUrl(entry.icon)} onError={() => setFailed(true)} alt="" />;
  const glyph = entry.id === 'tool:json' ? <Braces /> : entry.id === 'tool:time' ? <Clock3 /> : entry.id === 'tool:calc' ? <Calculator />
    : entry.kind === 'directory' ? <Folder /> : entry.kind === 'url' ? <Globe /> : entry.kind === 'file' ? <File /> : <AppWindow />;
  return <span className={`app-icon icon-${entry.kind}`} aria-hidden="true">{glyph}</span>;
}
