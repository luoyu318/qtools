import { useState } from 'react';
import { Puzzle } from 'lucide-react';
import { imageDataUrl } from '../services/icon-source';

function PluginIconContent({ source, size }: { source: string | null; size: number }) {
  const [failed, setFailed] = useState(false);
  if (source && !failed) return <img className="plugin-icon-image" src={source} alt="" draggable={false} onError={() => setFailed(true)} />;
  return <Puzzle size={size} />;
}

export function PluginIcon({ icon, className = '', size = 22 }: { icon?: string | null; className?: string; size?: number }) {
  const source = imageDataUrl(icon);
  return <span className={`plugin-icon ${className}`} aria-hidden="true">
    <PluginIconContent key={source} source={source} size={size} />
  </span>;
}
