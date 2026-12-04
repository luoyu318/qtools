import { useCallback, useEffect, useRef, useState, type DragEvent } from 'react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { Search, X, LoaderCircle, AlertCircle, History, ArrowUpRight, Pencil } from 'lucide-react';
import { AppIcon } from '../components/AppIcon';
import { BrandLogo } from '../components/BrandLogo';
import { ToolView } from './Tools';
import { PluginView } from './PluginView';
import { desktop, errorText, request } from '../services/api';
import { matchTextContext } from '../services/context-matching';
import { useEvent } from '../hooks';
import type { Bootstrap, Entry, IndexStatus, PluginLaunch, PluginTextContext, SearchResponse, ToolAttachment, ToolId } from '../types';

type ContextMatch =
  | { kind: 'text'; value: string; items: Entry[]; source: PluginTextContext['source']; mimeType: string }
  | { kind: 'image'; value: string; name: string; size: number };

function readImage(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => typeof reader.result === 'string' ? resolve(reader.result) : reject(new Error('图片读取失败'));
    reader.onerror = () => reject(reader.error ?? new Error('图片读取失败'));
    reader.readAsDataURL(file);
  });
}

export function Launcher({ bootstrap, notify, onPreviewSettings }: { bootstrap: Bootstrap; notify: (message: string) => void; onPreviewSettings: () => void }) {
  const [query, setQuery] = useState('');
  const [items, setItems] = useState<Entry[]>([]);
  const [matchedContext, setMatchedContext] = useState<ContextMatch | null>(null);
  const [selected, setSelected] = useState(0);
  const [status, setStatus] = useState<IndexStatus>(bootstrap.status);
  const [tool, setTool] = useState<{ id: ToolId; initialDraft?: string } | null>(null);
  const [pluginLaunch, setPluginLaunch] = useState<PluginLaunch | null>(null);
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
  const clipboardRequest = useRef(0);
  const clipboardReadPending = useRef(false);
  const clipboardHandled = useRef<string | null>(null);
  const dragStart = useRef<{ x: number; y: number } | null>(null);
  const dragStarted = useRef(false);
  const attaching = useRef<ToolId | null>(null);
  const shownItems = matchedContext?.kind === 'text' ? matchedContext.items : matchedContext ? [] : items;
  const focus = useCallback(() => { setTimeout(() => { if (pluginLaunch) return; if (!tool) searchInput.current?.focus(); else document.getElementById('tool-input')?.focus(); }, 0); }, [tool, pluginLaunch]);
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
  useEffect(() => { void request('set_tool_active', { active: Boolean(tool || pluginLaunch) }).catch(error => notify(errorText(error))); }, [tool, pluginLaunch, notify]);
  useEffect(() => {
    if (!desktop || !panel.current) return;
    const observer = new ResizeObserver(() => {
      const pluginContent = panel.current?.querySelector('.plugin-view.is-embedded');
      const toolContent = panel.current?.querySelector<HTMLElement>('.tool-content');
      const height = pluginContent ? 622 : toolContent ? toolContent.scrollHeight + 64 + 38 : panel.current?.scrollHeight;
      if (height) void request('resize_main', { height: height + 18 }).catch(console.error);
    });
    observer.observe(panel.current);
    return () => observer.disconnect();
  }, [Boolean(tool), Boolean(pluginLaunch)]);
  const open = useCallback(async (entry: Entry) => {
    if (executeLock.current) return;
    executeLock.current = true; setExecuting(true);
    try {
      if (entry.target.type === 'tool') {
        const alreadyOpen = await request<boolean>('record_tool_use', { id: entry.target.id });
        if (!alreadyOpen) {
          setTool({ id: entry.target.id, ...(matchedContext ? { initialDraft: matchedContext.value } : {}) });
          setMatchedContext(null);
        } else if (matchedContext) {
          notify('此工具已在独立窗口打开，请先关闭它再处理新粘贴内容。');
        } else {
          setQuery('');
          await request('hide_main');
        }
      } else if (entry.target.type === 'plugin') {
        const input = {
          pluginId: entry.target.pluginId,
          commandId: entry.target.commandId,
          invocation: matchedContext?.kind === 'text' ? 'superPanel' as const : 'search' as const,
          query,
          context: matchedContext?.kind === 'text' ? {
            kind: 'text' as const, source: matchedContext.source, mimeType: matchedContext.mimeType, text: matchedContext.value,
          } : null,
        };
        const launch = await request<PluginLaunch>('start_plugin_session', { input });
        setPluginLaunch(launch);
        setQuery(''); setMatchedContext(null); setSelected(0);
      } else {
        setQuery(''); setMatchedContext(null); setSelected(0);
        await request('execute_entry', { id: entry.id });
      }
    } catch (error) { notify(errorText(error)); }
    finally { executeLock.current = false; setExecuting(false); }
  }, [matchedContext, notify, query]);
  const matchPastedText = useCallback(async (text: string, preventDefault: () => void, isCurrent: () => boolean = () => true, source: PluginTextContext['source'] = 'paste', mimeType = 'text/plain') => {
    const matches = matchTextContext(text);
    if (!matches.length && !text.trim()) return false;
    preventDefault();
    try {
      const available = matches.length ? await request<Entry[]>('list_entries') : [];
      if (!isCurrent()) return true;
      const candidates = matches.flatMap(id => {
        const entry = available.find(item => item.id === `tool:${id}` && !item.hidden);
        return entry ? [entry] : [];
      });
      if (desktop && text.length <= 256 * 1024) {
        const context: PluginTextContext = { kind: 'text', source, mimeType, text };
        const plugins = await request<Entry[]>('match_plugin_context', { context });
        if (!isCurrent()) return true;
        candidates.push(...plugins);
      }
      if (candidates.length) {
        setMatchedContext({ kind: 'text', value: text, items: candidates, source, mimeType });
        setQuery('');
        setSelected(0);
        return true;
      }
    } catch (error) {
      if (!isCurrent()) return true;
      notify(errorText(error));
    }
    if (source !== 'clipboard') {
      setQuery(text.slice(0, 240));
      setMatchedContext(null);
    }
    return false;
  }, [desktop, notify]);
  const applyClipboard = useCallback(() => {
    if (!desktop || tool || pluginLaunch || clipboardReadPending.current) return;
    const id = ++clipboardRequest.current;
    clipboardReadPending.current = true;
    void request<string | null>('read_clipboard').then(async text => {
      if (id !== clipboardRequest.current || !text?.trim() || clipboardHandled.current === text) return;
      clipboardHandled.current = text;
      await matchPastedText(text, () => {}, () => id === clipboardRequest.current, 'clipboard');
    }).catch(error => { if (id === clipboardRequest.current) notify(errorText(error)); })
      .finally(() => { if (id === clipboardRequest.current) clipboardReadPending.current = false; });
  }, [matchPastedText, notify, tool, pluginLaunch]);
  useEvent<IndexStatus>('index-state', setStatus);
  useEvent('entries-changed', () => setRevision(value => value + 1));
  useEvent('launcher-shown', () => {
    focus();
    applyClipboard();
  });
  useEvent<string>('tool-detached', id => {
    if (tool?.id === id) {
      setTool(null);
      void request('hide_main').catch(error => notify(errorText(error)));
    }
  });
  useEvent<ToolAttachment>('attach-tool', attachment => {
    if (pluginLaunch) {
      notify('请先返回搜索，再将工具移回主窗口。');
      return;
    }
    attaching.current = attachment.id;
    setTool({ id: attachment.id, initialDraft: attachment.draft });
  });
  useEvent<string>('plugin-detached', sessionId => {
    setPluginLaunch(current => current?.activation.sessionId === sessionId ? null : current);
  });
  useEvent<PluginLaunch>('attach-plugin', launch => {
    if (tool || pluginLaunch) {
      void request('cancel_plugin_transfer', { sessionId: launch.activation.sessionId }).catch(error => notify(errorText(error)));
      notify('请先返回搜索，再将插件移回主窗口。');
      return;
    }
    setMatchedContext(null); setQuery(''); setSelected(0);
    setPluginLaunch(launch);
  });
  useEffect(() => { applyClipboard(); }, [applyClipboard]);
  const matchImageContext = useCallback(async (file: File) => {
    setQuery('');
    if (!file.type.startsWith('image/')) return false;
    if (file.size > 5 * 1024 * 1024) {
      setMatchedContext(null);
      notify('图片暂限 5 MB 以内。');
      return true;
    }
    try {
      const value = await readImage(file);
      setMatchedContext({ kind: 'image', value, name: file.name || '剪贴板图片', size: file.size });
      setSelected(0);
    } catch (error) {
      setMatchedContext(null);
      notify(errorText(error));
    }
    return true;
  }, [notify]);
  const handleDrop = useCallback(async (event: DragEvent<HTMLElement>) => {
    event.preventDefault();
    const file = event.dataTransfer.files[0];
    if (file) {
      setMatchedContext(null);
      if (file.type.startsWith('image/')) {
        await matchImageContext(file);
        return;
      }
      const textFile = /\.(json|txt|csv|log)$/i.test(file.name) || file.type.startsWith('text/');
      if (!textFile) {
        setQuery(file.name);
        setMatchedContext(null);
        return;
      }
      if (file.size > 1_000_000) {
        notify('暂时只支持拖入 1 MB 以内的文本文件。');
        return;
      }
      try {
        const value = await file.text();
        if (!await matchPastedText(value, () => {}, () => true, 'file')) { setQuery(file.name); setMatchedContext(null); }
      } catch (error) {
        setQuery(file.name);
        notify(`无法读取文件：${errorText(error)}`);
      }
      return;
    }
    const text = event.dataTransfer.getData('text/plain');
    if (!await matchPastedText(text, () => {})) {
      setQuery(text);
      setMatchedContext(null);
    }
  }, [matchImageContext, matchPastedText, notify]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing || composing.current || event.keyCode === 229 || (event.key === 'Enter' && performance.now() - compositionEnded.current < 80)) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        if (pluginLaunch) { setPluginLaunch(null); return; }
        if (tool) { setTool(null); return; }
        if (matchedContext) { setMatchedContext(null); setSelected(0); return; }
        if (query) { setQuery(''); setSelected(0); } else void request('hide_main').catch(error => notify(errorText(error)));
        return;
      }
      if (tool || pluginLaunch || document.activeElement !== searchInput.current || event.altKey || event.ctrlKey || event.metaKey) return;
      if (event.key === 'Backspace' && !query && matchedContext) {
        event.preventDefault();
        clipboardRequest.current++;
        clipboardReadPending.current = false;
        setMatchedContext(null); setSelected(0);
        return;
      }
      if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.key)) {
        event.preventDefault(); if (!shownItems.length) return;
        const columns = grid.current ? getComputedStyle(grid.current).gridTemplateColumns.split(/\s+/).length : 6;
        const delta = ({ ArrowUp: -columns, ArrowDown: columns, ArrowLeft: -1, ArrowRight: 1 })[event.key]!;
        setSelected(current => Math.max(0, Math.min(shownItems.length - 1, current + delta)));
      }
      if ((event.key === 'Enter' || event.key === ' ') && shownItems[selected]) { event.preventDefault(); void open(shownItems[selected]); }
    };
    document.addEventListener('keydown', onKey); return () => document.removeEventListener('keydown', onKey);
  }, [shownItems, selected, tool, pluginLaunch, query, matchedContext, open, notify]);
  useEffect(() => { grid.current?.querySelector(`[data-index="${selected}"]`)?.scrollIntoView({ block: 'nearest' }); }, [selected]);

  const settings = async () => { try { if (desktop) await request('open_settings'); else onPreviewSettings(); } catch (error) { notify(errorText(error)); } };
  return <section className="launcher" ref={panel} aria-label="Qtools 搜索">
    {pluginLaunch ? <PluginView key={pluginLaunch.activation.sessionId} launch={pluginLaunch} onBack={() => setPluginLaunch(null)} onError={notify} />
      : tool ? <ToolView key={`${tool.id}:${tool.initialDraft === undefined ? 'saved' : 'attached'}`} id={tool.id} initialDraft={tool.initialDraft} onBack={() => setTool(null)} onError={notify}
      onReady={() => { if (attaching.current === tool.id) { attaching.current = null; void request('complete_attach', { id: tool.id }).catch(error => notify(errorText(error))); } }} />
      : <>
      <header className="search-header" onDragOver={event => event.preventDefault()} onDrop={event => void handleDrop(event)} onMouseDown={event => {
        dragStarted.current = false;
        dragStart.current = desktop && event.button === 0 ? { x: event.clientX, y: event.clientY } : null;
      }} onMouseMove={event => {
        const start = dragStart.current;
        if (!start || dragStarted.current || !(event.buttons & 1)) return;
        if (Math.hypot(event.clientX - start.x, event.clientY - start.y) < 5) return;
        dragStarted.current = true;
        event.preventDefault();
        void getCurrentWindow().startDragging().catch(error => notify(errorText(error)));
      }} onMouseUp={() => { dragStart.current = null; }} onMouseLeave={() => { dragStart.current = null; }}
      onDragStart={event => { if (desktop) event.preventDefault(); }} onClickCapture={event => {
        if (dragStarted.current) { event.preventDefault(); event.stopPropagation(); }
      }}>
        <Search className="search-glyph" size={22} />
        {matchedContext && <button className="super-panel-chip" type="button" title={matchedContext.kind === 'text' ? matchedContext.value : matchedContext.name} aria-label={matchedContext.kind === 'text' ? '编辑识别内容' : '清除图片识别'} onClick={() => {
          if (matchedContext.kind === 'text') setQuery(matchedContext.value.slice(0, 240));
          setMatchedContext(null); setSelected(0); focus();
        }}><code>{matchedContext.kind === 'text' ? matchedContext.value.replace(/\s+/g, ' ') : `图片 · ${matchedContext.name}`}</code>{matchedContext.kind === 'text' && <Pencil size={13} />}</button>}
        <input ref={searchInput} className="search-input" placeholder={matchedContext ? '搜索处理工具…' : '搜索应用、快捷入口和工具…'} title="拖动搜索框区域可移动窗口" value={query} aria-label="搜索应用、快捷入口和工具" aria-controls="search-results" autoComplete="off" spellCheck={false} maxLength={240}
          onPaste={event => {
            const text = event.clipboardData.getData('text/plain');
            const id = ++clipboardRequest.current;
            clipboardReadPending.current = false;
            if (text.trim()) clipboardHandled.current = text;
            const image = [...event.clipboardData.items].find(item => item.type.startsWith('image/'))?.getAsFile();
            if (image) { event.preventDefault(); void matchImageContext(image); return; }
            void matchPastedText(text, () => event.preventDefault(), () => id === clipboardRequest.current);
          }}
          onChange={event => { clipboardRequest.current++; clipboardReadPending.current = false; setQuery(event.target.value); setSelected(0); }}
          onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { composing.current = false; compositionEnded.current = performance.now(); }} />
        {query && <button className="icon-button" aria-label="清空搜索" onClick={() => { setQuery(''); setSelected(0); focus(); }}><X size={16} /></button>}
        <button className="icon-button header-settings" aria-label="打开设置" title="设置" onClick={() => void settings()}><BrandLogo /></button>
      </header>
      <div className="section-label"><span>{matchedContext ? '超级面板' : query.trim() ? '搜索结果' : '历史记录'}</span><span>{loading && !matchedContext ? '搜索中…' : `${shownItems.length} 项`}</span></div>
      {matchedContext?.kind === 'image' && <div className="image-context"><img src={matchedContext.value} alt="待处理图片" /><div><strong>{matchedContext.name}</strong><span>{(matchedContext.size / 1024).toFixed(0)} KB · 图片已载入超级面板</span><a className="button small" href={matchedContext.value} download={matchedContext.name || 'qtools-image.png'}>保存图片副本</a></div></div>}
      {shownItems.length ? <ul className="app-grid" id="search-results" ref={grid} aria-label={matchedContext ? '匹配到的工具' : query.trim() ? '搜索结果' : '历史记录'}>
        {shownItems.map((entry, index) => <li key={entry.id} data-index={index} aria-current={selected === index}>
          <button className={`app-card ${selected === index ? 'selected' : ''}`} title={`${entry.title} · ${entry.kind === 'tool' ? '内置工具' : entry.subtitle}`} onPointerMove={() => setSelected(index)} onClick={() => void open(entry)} disabled={executing} aria-label={`${entry.title}，${entry.subtitle}`}>
            <AppIcon entry={entry} /><span className="app-name">{entry.title}</span>
          </button>
        </li>)}
      </ul> : matchedContext?.kind === 'image' ? null : <div className="empty-state" id="search-results" role="status">
        {status.scanning && !status.count ? <LoaderCircle className="spin" size={25} /> : query.trim() ? <Search size={25} /> : <History size={25} />}
        <strong>{status.scanning && !status.count ? '正在建立应用列表' : query.trim() ? '没有找到匹配项' : '还没有使用记录'}</strong>
        <span>{query.trim() ? '试试名称、拼音或首字母，也可以添加快捷入口。' : '搜索并打开应用或工具后，会显示在这里。'}</span>
      </div>}
      {(status.error || status.shortcutError) && <button className="index-warning" onClick={() => void settings()}><AlertCircle size={14} /><span>{status.error || status.shortcutError}</span><ArrowUpRight size={13} /></button>}
    </>}
  </section>;
}
