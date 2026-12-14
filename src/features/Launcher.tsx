import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent } from 'react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { Search, X, LoaderCircle, AlertCircle, ArrowUpRight, Pencil, RefreshCw, Download } from 'lucide-react';
import { AppIcon } from '../components/AppIcon';
import { BrandLogo } from '../components/BrandLogo';
import { SearchHighlight } from '../components/SearchHighlight';
import { PluginView } from './PluginView';
import { desktop, errorText, request, searchFilesChannel } from '../services/api';
import { useEvent } from '../hooks';
import type { Bootstrap, Entry, FileSearchResponse, FileSearchStatus, IndexStatus, PluginLaunch, PluginTextContext, Preferences, SearchResponse } from '../types';

const SEARCH_DEBOUNCE_MS = 110;
const FILE_ROW_HEIGHT = 52;
const FILE_RESULT_LIMIT = 40;
const FILE_LIST_MAX_HEIGHT = 416;
const HISTORY_ROWS = 2;

function availableScreenHeight() {
  const height = window.screen.availHeight;
  return Number.isFinite(height) && height > 0 ? height : 1000;
}

function launcherHeight(surface: HTMLElement, content: HTMLElement, embedded: boolean) {
  const height = embedded ? 620 : content.scrollHeight;
  if (!height) return null;
  const style = getComputedStyle(surface);
  const borderHeight = (Number.parseFloat(style.borderTopWidth) || 0) + (Number.parseFloat(style.borderBottomWidth) || 0);
  return height + borderHeight + (surface.classList.contains('is-custom-shadow-frame') ? 32 : 0);
}

type ContextMatch =
  | { kind: 'text'; value: string; items: Entry[]; source: PluginTextContext['source']; mimeType: string }
  | { kind: 'image'; value: string; name: string; size: number };
type SearchToken = { sessionId: number; requestId: number };

function readImage(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => typeof reader.result === 'string' ? resolve(reader.result) : reject(new Error('图片读取失败'));
    reader.onerror = () => reject(reader.error ?? new Error('图片读取失败'));
    reader.readAsDataURL(file);
  });
}

export function Launcher({ bootstrap, notify, onPreviewSettings, nativeShadow = false, customShadow = false }: { bootstrap: Bootstrap; notify: (message: string) => void; onPreviewSettings: () => void; nativeShadow?: boolean; customShadow?: boolean }) {
  const [query, setQuery] = useState('');
  const [resultQuery, setResultQuery] = useState('');
  const [items, setItems] = useState<Entry[]>([]);
  const [matchedContext, setMatchedContext] = useState<ContextMatch | null>(null);
  const [selected, setSelected] = useState(0);
  const [status, setStatus] = useState<IndexStatus>(bootstrap.status);
  const [fileSearchStatus, setFileSearchStatus] = useState<FileSearchStatus>({ state: 'idle', message: null });
  const [fileSearchEnabled, setFileSearchEnabled] = useState(bootstrap.preferences.fileSearchEnabled ?? false);
  const [pluginLaunch, setPluginLaunch] = useState<PluginLaunch | null>(null);
  const pluginLaunchRef = useRef<PluginLaunch | null>(null);
  const showPlugin = useCallback((launch: PluginLaunch | null) => {
    pluginLaunchRef.current = launch;
    setPluginLaunch(launch);
  }, []);
  const leavePlugin = useCallback((sessionId: string) => {
    if (pluginLaunchRef.current?.activation.sessionId === sessionId) showPlugin(null);
  }, [showPlugin]);
  const [executing, setExecuting] = useState(false);
  const [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(true);
  const [filesPending, setFilesPending] = useState(false);
  const [searchSessionId, setSearchSessionId] = useState<number | null>(null);
  const [searchSessionFailed, setSearchSessionFailed] = useState(false);
  const [fileResultToken, setFileResultToken] = useState<SearchToken | null>(null);
  const [fileSearchEmpty, setFileSearchEmpty] = useState(false);
  const [screenHeight, setScreenHeight] = useState(availableScreenHeight);
  const [historyColumns, setHistoryColumns] = useState(1);
  const autoResizeEnabled = useRef(!desktop || !bootstrap.mainWindowSizeSaved);
  const lastResizeHeight = useRef<number | null>(null);
  const resizeFrame = useRef<number | null>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const grid = useRef<HTMLUListElement>(null);
  const panel = useRef<HTMLElement>(null);
  const panelContent = useRef<HTMLDivElement>(null);
  const fileList = useRef<HTMLUListElement>(null);
  const requestId = useRef(0);
  const searchSession = useRef<Promise<number> | null>(null);
  const selectedEntryId = useRef<string | undefined>(undefined);
  const fileCheckStarted = useRef(false);
  const composing = useRef(false);
  const compositionEnded = useRef(-Infinity);
  const executeLock = useRef(false);
  const clipboardRequest = useRef(0);
  const clipboardReadPending = useRef(false);
  const clipboardHandled = useRef<string | null>(null);
  const contextRequest = useRef(0);
  const dragStart = useRef<{ x: number; y: number } | null>(null);
  const dragStarted = useRef(false);
  const { allAppItems, fileItems } = useMemo(() => {
    const shownItems = matchedContext?.kind === 'text' ? matchedContext.items : matchedContext ? [] : items;
    return {
      allAppItems: shownItems.filter(entry => entry.source !== 'everything'),
      fileItems: shownItems.filter(entry => entry.source === 'everything' && (entry.kind === 'file' || entry.kind === 'directory')).slice(0, FILE_RESULT_LIMIT),
    };
  }, [items, matchedContext]);
  // Keep the last rendered file batch available while the next async provider
  // request is pending. Those rows stay fenced by their old request token and
  // are therefore visible but cannot be activated as results for the new query.
  const fileItemsRef = useRef<Entry[]>([]);
  useLayoutEffect(() => { fileItemsRef.current = fileItems; }, [fileItems]);
  const showHistory = !matchedContext && !query.trim();
  const appItems = useMemo(() => showHistory ? allAppItems.slice(0, historyColumns * HISTORY_ROWS) : allAppItems,
    [allAppItems, showHistory, historyColumns]);
  const searchPending = !matchedContext && (loading || resultQuery !== query);
  const showFileSection = !matchedContext && fileSearchEnabled && Boolean(query.trim())
    && (fileItems.length > 0 || filesPending || fileSearchEmpty || searchPending);
  const showFileStatus = !matchedContext && fileSearchEnabled && Boolean(query.trim()) && Boolean(fileSearchStatus.message);
  const visibleFiles = useMemo(() => showFileSection ? fileItems : [], [showFileSection, fileItems]);
  const navigableItems = useMemo(() => [...appItems, ...visibleFiles], [appItems, visibleFiles]);
  const fileSearchPending = !matchedContext && fileSearchEnabled && Boolean(query.trim())
    && (filesPending || searchPending);
  const fileResultsCurrent = fileResultToken?.sessionId === searchSessionId && fileResultToken?.requestId === requestId.current;
  selectedEntryId.current = navigableItems[selected]?.id;
  // Match the backend's 70% work-area cap without depending on the current
  // window height; doing so would prevent the launcher growing with its results.
  const fileListMaxHeight = Math.max(FILE_ROW_HEIGHT, Math.min(FILE_LIST_MAX_HEIGHT,
    Math.floor(screenHeight * 0.7) - 77 - (appItems.length ? 108 : 0) - 12 - 2
      - (showFileStatus ? 39 : 0) - (status.error || status.shortcutError ? 38 : 0)));
  const focus = useCallback(() => { setTimeout(() => { if (!pluginLaunch) searchInput.current?.focus(); }, 0); }, [pluginLaunch]);
  const invalidateClipboardRead = () => {
    clipboardRequest.current++;
    clipboardReadPending.current = false;
    contextRequest.current++;
  };
  useLayoutEffect(() => {
    const list = grid.current;
    if (!showHistory || pluginLaunch || !list) return;
    const updateColumns = () => {
      if (!list.clientWidth) return;
      const style = getComputedStyle(list);
      const tile = list.querySelector<HTMLElement>('li');
      const tileWidth = tile?.getBoundingClientRect().width || Number.parseFloat(style.gridAutoColumns) || 90;
      const gap = Number.parseFloat(style.columnGap || style.gap) || 0;
      const padding = (Number.parseFloat(style.paddingLeft) || 0) + (Number.parseFloat(style.paddingRight) || 0);
      setHistoryColumns(Math.max(1, Math.floor((list.clientWidth - padding + gap) / (tileWidth + gap))));
    };
    updateColumns();
    const observer = new ResizeObserver(updateColumns);
    observer.observe(list);
    return () => observer.disconnect();
  }, [showHistory, Boolean(pluginLaunch), Boolean(allAppItems.length)]);
  useEffect(() => {
    setSelected(current => Math.max(0, Math.min(current, navigableItems.length - 1)));
  }, [navigableItems.length]);
  useEffect(() => {
    let current = true;
    // Reuse the same initialization when StrictMode replays mount effects.
    searchSession.current ??= request<number>('start_search_session');
    void searchSession.current.then(id => {
      if (current) setSearchSessionId(id);
    }).catch(error => {
      if (current) { notify(errorText(error)); setSearchSessionFailed(true); }
    });
    return () => { current = false; };
  }, [notify]);
  useEffect(() => {
    const id = ++requestId.current;
    const activeFileQuery = !pluginLaunch && !matchedContext && !searchSessionFailed
      && fileSearchEnabled && Boolean(query.trim());
    setFileSearchEmpty(false);
    setFilesPending(activeFileQuery);
    if (pluginLaunch || matchedContext) {
      setLoading(false); setFilesPending(false);
      return;
    }
    if (searchSessionFailed) {
      setItems([]); setFileResultToken(null); setResultQuery(query); setLoading(false); setFilesPending(false);
      return;
    }
    setLoading(true);
    if (searchSessionId === null) return;
    const token: SearchToken = { sessionId: searchSessionId, requestId: id };
    let current = true;
    let submitted = false;
    let cancelled = false;
    let appsReceived = false;
    let appsFailed = false;
    let appResults: Entry[] = [];
    let earlyFiles: FileSearchResponse | null = null;
    const isCurrent = () => current && id === requestId.current;
    const showEmptyFileState = () => {
      setFileSearchEmpty(true);
    };
    const cancel = () => {
      if (!submitted || cancelled) return;
      cancelled = true;
      void request('cancel_search', token).catch(console.error);
    };
    const replaceResults = (results: Entry[], hasFiles: boolean, preserveSelection = true) => {
      const selectedId = preserveSelection ? selectedEntryId.current : undefined;
      setItems(results);
      setFileResultToken(hasFiles ? token : null);
      setSelected(previous => {
        const preserved = selectedId ? results.findIndex(entry => entry.id === selectedId) : -1;
        return preserved >= 0 ? preserved : Math.max(0, Math.min(previous, results.length - 1));
      });
    };
    const receiveFiles = (response: FileSearchResponse) => {
      if (!isCurrent() || appsFailed || !fileSearchEnabled || !query.trim()
        || response.sessionId !== token.sessionId || response.requestId !== id) return;
      if (!appsReceived) { earlyFiles = response; return; }
      const files = response.files.slice(0, FILE_RESULT_LIMIT);
      replaceResults([...appResults, ...files], files.length > 0);
      setFileSearchStatus(response.fileSearchStatus);
      setFilesPending(false);
      if (files.length > 0 || response.fileSearchStatus.message) setFileSearchEmpty(false);
      else showEmptyFileState();
    };
    if (fileList.current) fileList.current.scrollTop = 0;
    const timer = window.setTimeout(() => {
      submitted = true;
      const onFiles = searchFilesChannel(receiveFiles);
      request<SearchResponse>('search', { query, ...token, onFiles }).then(response => {
        if (!isCurrent() || response.requestId !== id) return;
        appsReceived = true;
        appResults = response.items;
        const batch = earlyFiles;
        earlyFiles = null;
        const files = fileSearchEnabled && query.trim() ? (batch?.files ?? response.files ?? []).slice(0, FILE_RESULT_LIMIT) : [];
        const keepPreviousFiles = fileSearchEnabled && Boolean(query.trim()) && response.filesPending && !batch;
        if (keepPreviousFiles && fileItemsRef.current.length > 0) {
          // The app response arrives before the file Channel. Keeping the old
          // rows mounted avoids a visible collapse/rebuild of the file section.
          // Do not update fileResultToken: the old rows remain non-actionable.
          setItems([...appResults, ...fileItemsRef.current]);
        } else {
          replaceResults([...appResults, ...files], files.length > 0, false);
        }
        setResultQuery(query);
        // An empty-query response reports `idle`; keep the independent startup
        // check result instead of letting that response overwrite `ready` or an
        // actionable connection error.
        const nextFileSearchStatus = batch?.fileSearchStatus ?? response.fileSearchStatus;
        if (query.trim()) setFileSearchStatus(nextFileSearchStatus);
        setFilesPending(Boolean(fileSearchEnabled && query.trim() && response.filesPending && !batch));
        const fileBatchComplete = Boolean(batch) || !response.filesPending;
        if (fileSearchEnabled && query.trim() && !files.length && fileBatchComplete && !nextFileSearchStatus.message) {
          showEmptyFileState();
        } else if (files.length || nextFileSearchStatus.message || !fileBatchComplete) {
          setFileSearchEmpty(false);
        }
        setStatus(response.status); setLoading(false);
      }).catch(error => {
        if (!isCurrent()) return;
        appsFailed = true; earlyFiles = null; cancel();
        notify(errorText(error)); setItems([]); setFileResultToken(null); setResultQuery(query); setLoading(false); setFilesPending(false);
      });
    }, query.trim() ? SEARCH_DEBOUNCE_MS : 0);
    return () => {
      current = false;
      window.clearTimeout(timer);
      if (requestId.current === id) requestId.current++;
      cancel();
    };
  }, [query, revision, bootstrap.preferences.pinyin, fileSearchEnabled, notify, searchSessionId, searchSessionFailed, Boolean(pluginLaunch), Boolean(matchedContext)]);
  useEffect(() => {
    const update = () => setScreenHeight(availableScreenHeight());
    update();
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, [query]);
  useEffect(() => {
    if (!fileSearchEnabled || query.trim() || fileSearchStatus.state !== 'idle' || fileCheckStarted.current) return;
    fileCheckStarted.current = true;
    let current = true;
    request<FileSearchStatus>('check_everything').then(result => {
      if (current) setFileSearchStatus(result);
    }).catch(error => {
      if (current) setFileSearchStatus({ state: 'error', message: errorText(error) });
    });
    return () => { current = false; };
  }, [fileSearchEnabled, fileSearchStatus.state, query]);
  useEffect(() => { focus(); }, [focus]);
  useEffect(() => {
    if (!desktop) return;
    const height = autoResizeEnabled.current && panel.current && panelContent.current
      ? launcherHeight(panel.current, panelContent.current, false) : null;
    void request('frontend_ready', { height }).catch(error => notify(errorText(error)));
  }, [notify]);
  const scheduleResize = useCallback(() => {
    if (!desktop || !autoResizeEnabled.current || resizeFrame.current !== null) return;
    resizeFrame.current = window.requestAnimationFrame(() => {
      resizeFrame.current = null;
      if (!autoResizeEnabled.current || !panel.current || !panelContent.current) return;
      const height = launcherHeight(panel.current, panelContent.current, Boolean(pluginLaunchRef.current));
      if (!height || (lastResizeHeight.current !== null && Math.abs(lastResizeHeight.current - height) < 2)) return;
      lastResizeHeight.current = height;
      void request('resize_main', { height }).catch(console.error);
    });
  }, []);
  useEffect(() => {
    const surface = panel.current;
    const content = panelContent.current;
    if (!desktop || !surface || !content) return;
    const observer = new ResizeObserver(scheduleResize);
    observer.observe(content);
    observer.observe(surface);
    return () => {
      observer.disconnect();
      if (resizeFrame.current !== null) window.cancelAnimationFrame(resizeFrame.current);
      resizeFrame.current = null;
    };
  }, [Boolean(pluginLaunch), scheduleResize]);
  const open = useCallback(async (entry: Entry) => {
    if (executeLock.current || searchPending) return;
    if (entry.source === 'everything' && (!fileResultsCurrent || !visibleFiles.some(file => file.id === entry.id))) return;
    autoResizeEnabled.current = true;
    executeLock.current = true; setExecuting(true);
    try {
      if (entry.target.type === 'plugin') {
        invalidateClipboardRead();
        const input = {
          pluginId: entry.target.pluginId,
          commandId: entry.target.commandId,
          invocation: matchedContext?.kind === 'text' ? 'superPanel' as const : 'search' as const,
          query,
          context: matchedContext?.kind === 'text' ? {
            kind: 'text' as const, source: matchedContext.source, mimeType: matchedContext.mimeType, text: matchedContext.value,
          } : null,
        };
        if (await request<boolean>('focus_plugin_window', {
          pluginId: input.pluginId, commandId: input.commandId,
        })) {
          setQuery(''); setMatchedContext(null); setSelected(0);
          return;
        }
        const launch = await request<PluginLaunch>('start_plugin_session', { input });
        showPlugin(launch);
        setQuery(''); setMatchedContext(null); setSelected(0);
      } else {
        await request('execute_entry', entry.source === 'everything' && fileResultToken
          ? { id: entry.id, searchSessionId: fileResultToken.sessionId, searchRequestId: fileResultToken.requestId }
          : { id: entry.id });
        setQuery(''); setMatchedContext(null); setSelected(0);
      }
    } catch (error) { notify(errorText(error)); }
    finally { executeLock.current = false; setExecuting(false); }
  }, [matchedContext, notify, query, searchPending, fileResultsCurrent, visibleFiles, fileResultToken, showPlugin]);
  const matchPastedText = useCallback(async (text: string, preventDefault: () => void, isCurrent: () => boolean = () => true, source: PluginTextContext['source'] = 'paste', mimeType = 'text/plain') => {
    if (!text.trim()) return false;
    preventDefault();
    try {
      let candidates: Entry[] = [];
      if (desktop && text.length <= 256 * 1024) {
        const context: PluginTextContext = { kind: 'text', source, mimeType, text };
        candidates = await request<Entry[]>('match_plugin_context', { context });
        if (!isCurrent()) return true;
      }
      if (candidates.length) {
        autoResizeEnabled.current = true;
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
      autoResizeEnabled.current = true;
      setQuery(text.slice(0, 240));
      setMatchedContext(null);
    }
    return false;
  }, [desktop, notify]);
  const applyClipboard = useCallback(() => {
    if (!desktop || pluginLaunch || clipboardReadPending.current) return;
    const id = ++clipboardRequest.current;
    const contextId = contextRequest.current;
    clipboardReadPending.current = true;
    void request<string | null>('read_clipboard').then(async text => {
      if (id !== clipboardRequest.current || !text?.trim() || clipboardHandled.current === text) return;
      clipboardHandled.current = text;
      await matchPastedText(text, () => {}, () => id === clipboardRequest.current && contextId === contextRequest.current, 'clipboard');
    }).catch(error => { if (id === clipboardRequest.current) notify(errorText(error)); })
      .finally(() => { if (id === clipboardRequest.current) clipboardReadPending.current = false; });
  }, [desktop, matchPastedText, notify, pluginLaunch]);
  useEvent<IndexStatus>('index-state', setStatus);
  useEvent<Preferences>('preferences-changed', preferences => {
    const enabled = preferences.fileSearchEnabled ?? false;
    if (enabled === fileSearchEnabled) return;
    setFileSearchEnabled(enabled);
    setFileSearchStatus({ state: enabled ? 'idle' : 'disabled', message: null });
    fileCheckStarted.current = false;
  });
  useEvent('entries-changed', () => setRevision(value => value + 1));
  useEvent('launcher-manually-resized', () => {
    autoResizeEnabled.current = false;
    lastResizeHeight.current = null;
  });
  useEvent('launcher-shown', () => {
    lastResizeHeight.current = null;
    scheduleResize();
    setRevision(value => value + 1);
    focus(); applyClipboard(); setScreenHeight(availableScreenHeight());
  });
  useEvent<{ launch: PluginLaunch }>('dev-command-launch', ({ launch }) => {
    if (!launch.development) return;
    const ownerLabel = launch.development.activeView?.windowLabel;
    if (desktop && ownerLabel && ownerLabel !== getCurrentWindow().label) return;
    invalidateClipboardRead();
    autoResizeEnabled.current = true;
    setQuery(''); setMatchedContext(null); setSelected(0);
    showPlugin(launch);
  });
  useEvent<string>('plugin-detached', sessionId => {
    leavePlugin(sessionId);
  });
  useEffect(() => { applyClipboard(); }, [applyClipboard]);
  const matchImageContext = useCallback(async (file: File) => {
    autoResizeEnabled.current = true;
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
    autoResizeEnabled.current = true;
    invalidateClipboardRead();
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
        invalidateClipboardRead();
        if (pluginLaunch) { leavePlugin(pluginLaunch.activation.sessionId); return; }
        if (matchedContext) { setMatchedContext(null); setSelected(0); return; }
        if (query) { setQuery(''); setSelected(0); } else void request('hide_main').catch(error => notify(errorText(error)));
        return;
      }
      if (pluginLaunch || document.activeElement !== searchInput.current || event.altKey || event.ctrlKey || event.metaKey) return;
      if (event.key === 'Backspace' && !query && matchedContext) {
        event.preventDefault();
        invalidateClipboardRead();
        setMatchedContext(null); setSelected(0);
        return;
      }
      if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.key)) {
        event.preventDefault(); if (!navigableItems.length) return;
        const appCount = appItems.length;
        const fileStart = appCount;
        const total = navigableItems.length;
        const columns = showHistory ? historyColumns : grid.current ? getComputedStyle(grid.current).gridTemplateColumns.split(/\s+/).length : 6;
        setSelected(current => {
          if (current >= fileStart && visibleFiles.length) {
            if (event.key === 'ArrowUp') return current === fileStart ? Math.max(0, appCount - 1) : current - 1;
            if (event.key === 'ArrowDown') return Math.min(total - 1, current + 1);
            if (event.key === 'ArrowLeft') return Math.max(fileStart, current - 1);
            return Math.min(total - 1, current + 1);
          }
          if (event.key === 'ArrowLeft') return Math.max(0, current - 1);
          if (event.key === 'ArrowRight') return Math.min(Math.max(0, appCount - 1), current + 1);
          if (event.key === 'ArrowUp') return Math.max(0, current - columns);
          const nextRow = current + columns;
          if (nextRow < appCount) return nextRow;
          return visibleFiles.length ? fileStart : Math.max(0, appCount - 1);
        });
      }
      if ((event.key === 'Enter' || event.key === ' ') && navigableItems[selected]) { event.preventDefault(); void open(navigableItems[selected]); }
    };
    document.addEventListener('keydown', onKey); return () => document.removeEventListener('keydown', onKey);
  }, [navigableItems, appItems.length, visibleFiles.length, selected, pluginLaunch, query, matchedContext, open, notify, showHistory, historyColumns, leavePlugin]);
  useEffect(() => {
    if (selected >= appItems.length && visibleFiles.length) {
      const fileIndex = selected - appItems.length;
      const list = fileList.current;
      const top = fileIndex * FILE_ROW_HEIGHT;
      if (list && (top < list.scrollTop || top + FILE_ROW_HEIGHT > list.scrollTop + list.clientHeight)) {
        list.scrollTop = top;
      }
      return;
    }
    panel.current?.querySelector<HTMLElement>(`[data-index="${selected}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [selected, appItems.length, visibleFiles.length]);

  const settings = async () => { try { if (desktop) await request('open_settings'); else onPreviewSettings(); } catch (error) { notify(errorText(error)); } };
  return <section className={`launcher${nativeShadow ? ' is-native-shadow-frame' : ''}${customShadow ? ' is-custom-shadow-frame' : ''}`} ref={panel} aria-label="Qtools 搜索">
    <div className={`launcher-content${pluginLaunch ? ' has-plugin' : ''}`} ref={panelContent}>
    {pluginLaunch ? <PluginView launch={pluginLaunch} onBack={leavePlugin} onError={notify} />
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
          autoResizeEnabled.current = true;
          invalidateClipboardRead();
          if (matchedContext.kind === 'text') setQuery(matchedContext.value.slice(0, 240));
          setMatchedContext(null); setSelected(0); focus();
        }}><code>{matchedContext.kind === 'text' ? matchedContext.value.replace(/\s+/g, ' ') : `图片 · ${matchedContext.name}`}</code>{matchedContext.kind === 'text' && <Pencil size={13} />}</button>}
        <input ref={searchInput} className="search-input" placeholder={matchedContext ? '搜索处理插件…' : '搜索应用、文件和插件…'} title="拖动搜索框区域可移动窗口" value={query} aria-label="搜索应用、文件、快捷入口和插件" aria-controls="search-results" autoComplete="off" spellCheck={false} maxLength={240}
          onPaste={event => {
            const text = event.clipboardData.getData('text/plain');
            const id = ++contextRequest.current;
            clipboardRequest.current++;
            clipboardReadPending.current = false;
            if (text.trim()) clipboardHandled.current = text;
            const image = [...event.clipboardData.items].find(item => item.type.startsWith('image/'))?.getAsFile();
            if (image) { event.preventDefault(); void matchImageContext(image); return; }
            void matchPastedText(text, () => event.preventDefault(), () => id === contextRequest.current);
          }}
          onChange={event => { autoResizeEnabled.current = true; clipboardRequest.current++; clipboardReadPending.current = false; contextRequest.current++; setQuery(event.target.value); setSelected(0); }}
          onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { composing.current = false; compositionEnded.current = performance.now(); }} />
        {query && <button className="icon-button" aria-label="清空搜索" onClick={() => { invalidateClipboardRead(); setQuery(''); setSelected(0); focus(); }}><X size={16} /></button>}
        <button className="icon-button header-settings" aria-label="打开设置" title="设置" onClick={() => void settings()}><BrandLogo /></button>
      </header>
      {matchedContext?.kind === 'image' && <div className="image-context"><img src={matchedContext.value} alt="待处理图片" /><div><strong>{matchedContext.name}</strong><span>{(matchedContext.size / 1024).toFixed(0)} KB · 图片已载入超级面板</span><a className="button small" href={matchedContext.value} download={matchedContext.name || 'qtools-image.png'}>保存图片副本</a></div></div>}
      <div id="search-results" className="search-results" aria-busy={searchPending || (!matchedContext && filesPending)}>
      {appItems.length > 0 && <section className="result-group" aria-label="应用结果">
        <ul className={`app-grid${showHistory ? ' is-history' : ''}`} ref={grid} style={showHistory ? { gridTemplateColumns: `repeat(${historyColumns}, 90px)` } : undefined} aria-label={matchedContext ? '匹配到的插件' : query.trim() ? '应用搜索结果' : '历史记录'}>
          {appItems.map((entry, index) => <li key={entry.id} data-index={index} aria-current={selected === index}>
            <button className={`app-card ${selected === index ? 'selected' : ''}`} title={`${entry.title} · ${entry.subtitle}`} onClick={() => void open(entry)} disabled={executing || searchPending} aria-label={`${entry.title}，${entry.subtitle}`}>
              <AppIcon entry={entry} /><span className="app-name">{entry.title}</span>
            </button>
          </li>)}
        </ul>
      </section>}
      {showFileStatus && <div className={`file-search-status ${fileSearchStatus.state}`} role="status" title={fileSearchStatus.message ?? undefined}>
          {fileSearchStatus.state === 'indexing' ? <LoaderCircle className="spin" size={14} /> : <AlertCircle size={14} />}
          <span>{fileSearchStatus.message}</span>
          {(fileSearchStatus.state === 'ipc-unavailable' || fileSearchStatus.state === 'error') && <>
            <button type="button" className="file-search-action" onClick={() => setRevision(value => value + 1)} aria-label="重新检测 Everything"><RefreshCw size={12} />重新检测</button>
            <button type="button" className="file-search-action" onClick={() => void request('open_everything_download').catch(error => notify(errorText(error)))}><Download size={12} />下载 Everything</button>
          </>}
        </div>}
      {showFileSection && <section className={`file-search-section${fileSearchPending ? ' is-pending' : ''}${fileSearchEmpty ? ' is-empty' : ''}`} aria-label="文件搜索结果" aria-busy={fileSearchPending}>
        {fileSearchPending && <div className={`file-search-inline-state${fileItems.length ? ' overlay' : ''}`} role="status"><LoaderCircle className="spin" size={14} /><span>正在搜索文件…</span></div>}
        {fileSearchEmpty && !fileSearchPending && <div className="file-search-inline-state empty" role="status"><span>没有找到匹配文件</span></div>}
        {fileItems.length > 0 && <ul className="file-result-list" ref={fileList} style={{ maxHeight: fileListMaxHeight }} aria-label="文件和目录">
          {fileItems.map((entry, index) => {
            const itemIndex = appItems.length + index;
            const extension = entry.kind === 'directory' ? '目录' : entry.title.lastIndexOf('.') > 0 ? entry.title.slice(entry.title.lastIndexOf('.') + 1).toUpperCase() : '文件';
            return <li key={entry.id} data-index={itemIndex} aria-current={selected === itemIndex}>
              <button type="button" className={`file-result-row ${selected === itemIndex ? 'selected' : ''}`} title={`${entry.title} · ${entry.subtitle}`} onClick={() => void open(entry)} disabled={executing || searchPending || !fileResultsCurrent} aria-label={`${entry.kind === 'directory' ? '目录' : '文件'}：${entry.title}，${entry.subtitle}`}>
                <AppIcon entry={entry} />
                <span className="file-result-copy"><span className="file-result-name"><SearchHighlight text={entry.title} query={resultQuery} /></span><span className="file-result-path"><SearchHighlight text={entry.subtitle} query={resultQuery} /></span></span>
                <span className="file-result-type">{extension}</span>
              </button>
            </li>;
          })}
        </ul>}
      </section>}
      </div>
      {(status.error || status.shortcutError) && <button className="index-warning" onClick={() => void settings()}><AlertCircle size={14} /><span>{status.error || status.shortcutError}</span><ArrowUpRight size={13} /></button>}
    </>}
    </div>
  </section>;
}
