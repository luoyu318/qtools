import { useCallback, useEffect, useRef, useState } from 'react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { Search, Settings, X, LoaderCircle, AlertCircle, History, ArrowUpRight } from 'lucide-react';
import { AppIcon } from '../components/AppIcon';
import { ToolView } from './Tools';
import { desktop, errorText, request } from '../services/api';
import { useEvent } from '../hooks';
import type { Bootstrap, Entry, IndexStatus, SearchResponse, ToolAttachment, ToolId } from '../types';

export function Launcher({ bootstrap, notify, onPreviewSettings }: { bootstrap: Bootstrap; notify: (message: string) => void; onPreviewSettings: () => void }) {
  const [query, setQuery] = useState('');
  const [items, setItems] = useState<Entry[]>([]);
  const [selected, setSelected] = useState(0);
  const [status, setStatus] = useState<IndexStatus>(bootstrap.status);
  const [tool, setTool] = useState<{ id: ToolId; initialDraft?: string } | null>(null);
  const [executing, setExecuting] = useState(false);
  const [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(true);
  const searchInput = useRef<HTMLInputElement>(null);
  const grid = useRef<HTMLUListElement>(null);
  const panel = useRef<HTMLElement>(null);
  const requestId = useRef(0);
  const composing = useRef(false);
  const compositionEnded = useRef(-Infinity);
  const executeLock = useRef(false);
  const attaching = useRef<ToolId | null>(null);
  const focus = useCallback(() => { setTimeout(() => { if (!tool) searchInput.current?.focus(); else document.getElementById('tool-input')?.focus(); }, 0); }, [tool]);

  useEvent<IndexStatus>('index-state', setStatus);
  useEvent('entries-changed', () => setRevision(value => value + 1));
  useEvent('launcher-shown', focus);
  useEvent<string>('tool-detached', id => { if (tool?.id === id) { setTool(null); setTimeout(() => searchInput.current?.focus(), 0); } });
  useEvent<ToolAttachment>('attach-tool', attachment => {
    attaching.current = attachment.id;
    setTool({ id: attachment.id, initialDraft: attachment.draft });
  });

  useEffect(() => {
    const id = ++requestId.current;
    setLoading(true);
    request<SearchResponse>('search', { query, requestId: id }).then(response => {
      if (id !== requestId.current) return;
      setItems(response.items); setSelected(previous => Math.max(0, Math.min(previous, response.items.length - 1)));
      setStatus(response.status); setLoading(false);
    }).catch(error => { if (id === requestId.current) { notify(errorText(error)); setLoading(false); } });
    return () => { if (requestId.current === id) requestId.current++; };
  }, [query, revision, bootstrap.preferences.pinyin, notify]);
  useEffect(() => { focus(); }, [focus]);
  useEffect(() => { void request('set_tool_active', { active: Boolean(tool) }).catch(error => notify(errorText(error))); }, [tool, notify]);
  useEffect(() => {
    if (!desktop || !panel.current) return;
    const observer = new ResizeObserver(() => {
      const toolContent = panel.current?.querySelector<HTMLElement>('.tool-content');
      const height = toolContent ? toolContent.scrollHeight + 64 + 38 : panel.current?.scrollHeight;
      if (height) void request('resize_main', { height: height + 2 }).catch(console.error);
    });
    observer.observe(panel.current);
    return () => observer.disconnect();
  }, [Boolean(tool)]);
  const open = useCallback(async (entry: Entry) => {
    if (executeLock.current) return;
    executeLock.current = true; setExecuting(true);
    try {
      if (entry.target.type === 'tool') {
        const alreadyOpen = await request<boolean>('record_tool_use', { id: entry.target.id });
        if (!alreadyOpen) setTool({ id: entry.target.id });
      } else await request('execute_entry', { id: entry.id });
    } catch (error) { notify(errorText(error)); }
    finally { executeLock.current = false; setExecuting(false); }
  }, [notify]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing || composing.current || event.keyCode === 229 || (event.key === 'Enter' && performance.now() - compositionEnded.current < 80)) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        if (tool) { setTool(null); return; }
        if (query) { setQuery(''); setSelected(0); } else void request('hide_main').catch(error => notify(errorText(error)));
        return;
      }
      if (tool || document.activeElement !== searchInput.current || event.altKey || event.ctrlKey || event.metaKey) return;
      if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.key)) {
        event.preventDefault(); if (!items.length) return;
        const columns = grid.current ? getComputedStyle(grid.current).gridTemplateColumns.split(/\s+/).length : 6;
        const delta = ({ ArrowUp: -columns, ArrowDown: columns, ArrowLeft: -1, ArrowRight: 1 })[event.key]!;
        setSelected(current => Math.max(0, Math.min(items.length - 1, current + delta)));
      }
      if (event.key === 'Enter' && items[selected]) { event.preventDefault(); void open(items[selected]); }
    };
    document.addEventListener('keydown', onKey); return () => document.removeEventListener('keydown', onKey);
  }, [items, selected, tool, query, open, notify]);
  useEffect(() => { grid.current?.querySelector(`[data-index="${selected}"]`)?.scrollIntoView({ block: 'nearest' }); }, [selected]);

  const settings = async () => { try { if (desktop) await request('open_settings'); else onPreviewSettings(); } catch (error) { notify(errorText(error)); } };
  return <section className="launcher" ref={panel} aria-label="Qtools 搜索">
    {tool ? <ToolView key={`${tool.id}:${tool.initialDraft === undefined ? 'saved' : 'attached'}`} id={tool.id} initialDraft={tool.initialDraft} onBack={() => setTool(null)} onError={notify}
      onReady={() => { if (attaching.current === tool.id) { attaching.current = null; void request('complete_attach', { id: tool.id }).catch(error => notify(errorText(error))); } }} /> : <>
      <header className="search-header" onMouseDown={event => { if (desktop && event.target === event.currentTarget) void getCurrentWindow().startDragging(); }}>
        <Search className="search-glyph" size={22} />
        <input ref={searchInput} className="search-input" placeholder="搜索应用、快捷入口和工具…" value={query} aria-label="搜索应用、快捷入口和工具" aria-controls="search-results" autoComplete="off" spellCheck={false} maxLength={240}
          onChange={event => { setQuery(event.target.value); setSelected(0); }}
          onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { composing.current = false; compositionEnded.current = performance.now(); }} />
        {query ? <button className="icon-button" aria-label="清空搜索" onClick={() => { setQuery(''); setSelected(0); focus(); }}><X size={16} /></button> : <kbd className="shortcut-label">{bootstrap.preferences.hotkey.replaceAll('+', ' ')}</kbd>}
      </header>
      <div className="section-label"><span>{query.trim() ? '搜索结果' : '历史记录'}</span><span>{loading ? '搜索中…' : `${items.length} 项`}</span></div>
      {items.length ? <ul className="app-grid" id="search-results" ref={grid} aria-label={query.trim() ? '搜索结果' : '历史记录'}>
        {items.map((entry, index) => <li key={entry.id} data-index={index} aria-current={selected === index}>
          <button className={`app-card ${selected === index ? 'selected' : ''}`} title={`${entry.title} · ${entry.kind === 'tool' ? '内置工具' : entry.subtitle}`} onPointerMove={() => setSelected(index)} onClick={() => void open(entry)} disabled={executing} aria-label={`${entry.title}，${entry.subtitle}`}>
            <AppIcon entry={entry} /><span className="app-name">{entry.title}</span>
          </button>
        </li>)}
      </ul> : <div className="empty-state" id="search-results" role="status">
        {status.scanning && !status.count ? <LoaderCircle className="spin" size={25} /> : query.trim() ? <Search size={25} /> : <History size={25} />}
        <strong>{status.scanning && !status.count ? '正在建立应用列表' : query.trim() ? '没有找到匹配项' : '还没有使用记录'}</strong>
        <span>{query.trim() ? '试试名称、拼音或首字母，也可以添加快捷入口。' : '搜索并打开应用或工具后，会显示在这里。'}</span>
      </div>}
      {(status.error || status.shortcutError) && <button className="index-warning" onClick={() => void settings()}><AlertCircle size={14} /><span>{status.error || status.shortcutError}</span><ArrowUpRight size={13} /></button>}
    </>}
    <footer className="launcher-footer">
      <div className="keyboard-hints"><span><kbd>← ↑ ↓ →</kbd> 选择</span><span><kbd>↵</kbd> 打开</span><span><kbd>esc</kbd> {tool ? '返回' : '收起'}</span></div>
      <button className="status-settings" onClick={() => void settings()} title="设置"><span className={`status-dot ${status.scanning ? 'indexing' : ''}`} />{!desktop ? '浏览器预览' : status.scanning ? '索引更新中' : `${status.count} 个应用`}<Settings size={14} /></button>
    </footer>
  </section>;
}
