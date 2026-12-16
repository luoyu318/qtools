import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent } from 'react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { Search, Terminal, X, LoaderCircle, AlertCircle, ArrowUpRight, Pencil, RefreshCw, Download } from 'lucide-react';
import { AppIcon } from '../components/AppIcon';
import { BrandLogo } from '../components/BrandLogo';
import { SearchHighlight } from '../components/SearchHighlight';
import { PluginView } from './PluginView';
import { desktop, errorText, request, searchFilesChannel } from '../services/api';
import { useEvent } from '../hooks';
import type { Bootstrap, Entry, FileSearchResponse, FileSearchStatus, IndexStatus, PluginFilesContextInput, PluginImageContextInput, PluginLaunch, PluginSearchResponse, PluginTextContext, Preferences, SearchResponse } from '../types';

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
  | { kind: 'text'; value: string; items: Entry[]; input: PluginTextContext; source: PluginTextContext['source']; mimeType: string }
  | { kind: 'image'; value: string; name: string; size: number; items: Entry[]; input: PluginImageContextInput }
  | { kind: 'files'; dropId: string; names: string[]; items: Entry[]; input: PluginFilesContextInput };
type SearchToken = { sessionId: number; requestId: number };

const IMAGE_CONTEXT_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/bmp', 'image/webp']);

function hasCommandPrefix(value: string) {
  return value.startsWith(':') || value.startsWith('：');
}

function imageContextInput(value: string, file: File, source: PluginImageContextInput['source']): PluginImageContextInput {
  const separator = value.indexOf(',');
  if (separator < 0) throw new Error('图片读取失败');
  return { kind: 'image', source, name: file.name || '剪贴板图片', mimeType: file.type.toLowerCase(), data: value.slice(separator + 1) };
}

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
  const [completionPreview, setCompletionPreview] = useState<string | null>(null);
  const updateQuery = useCallback((value: string) => { setCompletionPreview(null); setQuery(value); }, []);
  const [resultQuery, setResultQuery] = useState('');
  const [items, setItems] = useState<Entry[]>([]);
  const [pluginItems, setPluginItems] = useState<Entry[]>([]);
  const pluginItemsRef = useRef<Entry[]>([]);
  const [pluginsPending, setPluginsPending] = useState(false);
  const [matchedContext, setMatchedContext] = useState<ContextMatch | null>(null);
  const commandMode = !matchedContext && hasCommandPrefix(query);
  const searchQuery = commandMode ? query.slice(1).trimStart() : query;
  const commandModeRef = useRef(commandMode);
  commandModeRef.current = commandMode;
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
  const placeCaretAtEnd = useRef(false);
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
    const shownItems = matchedContext ? matchedContext.items.filter(entry =>
      entry.target.type !== 'plugin' || entry.target.mode === undefined || entry.target.mode === 'view' || matchedContext.kind === 'text') : commandMode ? [] : items;
    return {
      allAppItems: shownItems.filter(entry => entry.source !== 'everything'),
      fileItems: shownItems.filter(entry => entry.source === 'everything' && (entry.kind === 'file' || entry.kind === 'directory')).slice(0, FILE_RESULT_LIMIT),
    };
  }, [items, matchedContext, commandMode]);
  const commandItems = useMemo(() => commandMode ? items.filter(entry => entry.target.type === 'plugin') : [], [items, commandMode]);
  // Keep the last rendered file batch available while the next async provider
  // request is pending. Those rows stay fenced by their old request token and
  // are therefore visible but cannot be activated as results for the new query.
  const fileItemsRef = useRef<Entry[]>([]);
  useLayoutEffect(() => { fileItemsRef.current = fileItems; }, [fileItems]);
  const showHistory = !matchedContext && !query.trim();
  const appItems = useMemo(() => showHistory ? allAppItems.slice(0, historyColumns * HISTORY_ROWS) : allAppItems,
    [allAppItems, showHistory, historyColumns]);
  const searchPending = !matchedContext && (loading || resultQuery !== query);
  const showFileSection = !matchedContext && !commandMode && fileSearchEnabled && Boolean(query.trim())
    && (fileItems.length > 0 || filesPending || fileSearchEmpty || searchPending);
  const showFileStatus = !matchedContext && !commandMode && fileSearchEnabled && Boolean(query.trim()) && Boolean(fileSearchStatus.message);
  const visibleFiles = useMemo(() => showFileSection ? fileItems : [], [showFileSection, fileItems]);
  const visiblePluginItems = !matchedContext && searchQuery.trim() ? pluginItems : [];
  const commandResults = useMemo(() => commandMode && searchPending ? [] : [...commandItems, ...visiblePluginItems],
    [commandItems, visiblePluginItems, commandMode, searchPending]);
  const navigableItems = useMemo(() => [...appItems, ...commandItems, ...visiblePluginItems, ...visibleFiles], [appItems, commandItems, visiblePluginItems, visibleFiles]);
  const fileSearchPending = !matchedContext && !commandMode && fileSearchEnabled && Boolean(query.trim())
    && (filesPending || searchPending);
  const fileResultsCurrent = fileResultToken?.sessionId === searchSessionId && fileResultToken?.requestId === requestId.current;
  selectedEntryId.current = navigableItems[selected]?.id;
  // Match the backend's 70% work-area cap without depending on the current
  // window height; doing so would prevent the launcher growing with its results.
  const fileListMaxHeight = Math.max(FILE_ROW_HEIGHT, Math.min(FILE_LIST_MAX_HEIGHT,
    Math.floor(screenHeight * 0.7) - 77 - (appItems.length ? 108 : 0) - 12 - 2
      - (showFileStatus ? 39 : 0) - (status.error || status.shortcutError ? 38 : 0)));
  const focus = useCallback(() => { setTimeout(() => { if (!pluginLaunch) searchInput.current?.focus(); }, 0); }, [pluginLaunch]);
  useLayoutEffect(() => {
    if (!completionPreview && !placeCaretAtEnd.current) return;
    const input = searchInput.current;
    if (!input) return;
    const position = input.value.length;
    input.setSelectionRange(position, position);
    placeCaretAtEnd.current = false;
  }, [completionPreview, query]);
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
    pluginItemsRef.current = [];
    setPluginItems([]); setPluginsPending(false);
    const withFiles = !commandMode && fileSearchEnabled && Boolean(query.trim());
    const activeFileQuery = !pluginLaunch && !matchedContext && !searchSessionFailed && withFiles;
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
      const navigableResults = [...results.filter(entry => entry.source !== 'everything'), ...pluginItemsRef.current,
        ...results.filter(entry => entry.source === 'everything')];
      setItems(results);
      setFileResultToken(hasFiles ? token : null);
      setSelected(previous => {
        const preserved = selectedId ? navigableResults.findIndex(entry => entry.id === selectedId) : -1;
        return preserved >= 0 ? preserved : Math.max(0, Math.min(previous, navigableResults.length - 1));
      });
    };
    const receiveFiles = (response: FileSearchResponse) => {
      if (!isCurrent() || appsFailed || !withFiles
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
      request<SearchResponse>('search', { query: searchQuery, ...(commandMode ? { commandsOnly: true } : {}), ...token, onFiles }).then(response => {
        if (!isCurrent() || response.requestId !== id) return;
        appsReceived = true;
        appResults = commandMode ? response.items.filter(entry => entry.target.type === 'plugin') : response.items;
        const batch = earlyFiles;
        earlyFiles = null;
        const files = withFiles ? (batch?.files ?? response.files ?? []).slice(0, FILE_RESULT_LIMIT) : [];
        const keepPreviousFiles = withFiles && response.filesPending && !batch;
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
        if (withFiles) setFileSearchStatus(nextFileSearchStatus);
        setFilesPending(Boolean(withFiles && response.filesPending && !batch));
        const fileBatchComplete = Boolean(batch) || !response.filesPending;
        if (withFiles && !files.length && fileBatchComplete && !nextFileSearchStatus.message) {
          showEmptyFileState();
        } else if (files.length || nextFileSearchStatus.message || !fileBatchComplete) {
          setFileSearchEmpty(false);
        }
        setStatus(response.status); setLoading(false);
        if (desktop && searchQuery.trim()) {
          setPluginsPending(true);
          void request<PluginSearchResponse>('query_plugin_search', { query: searchQuery, ...token }).then(batch => {
            if (!isCurrent() || batch.sessionId !== token.sessionId || batch.requestId !== token.requestId) return;
            const entries: Entry[] = [];
            batch.results.forEach((result, index) => {
              if (result.completion !== undefined) {
                if (!commandMode) return;
                entries.push({
                  id: `plugin-completion:${token.sessionId}:${token.requestId}:${index}`, title: result.title, subtitle: result.subtitle,
                  kind: 'plugin', source: 'plugin-search', icon: null, aliases: [], hidden: false,
                  target: { type: 'pluginSearchCompletion' as const, completion: result.completion },
                });
                return;
              }
              if (!result.entryId) return;
              entries.push({
                id: `plugin-search:${result.entryId}`, title: result.title, subtitle: result.subtitle,
                kind: 'plugin', source: 'plugin-search', icon: null, aliases: [], hidden: false,
                target: { type: 'pluginSearch' as const, entryId: result.entryId, ...token },
              });
            });
            pluginItemsRef.current = entries;
            setPluginItems(entries);
            const selectedId = selectedEntryId.current;
            setSelected(previous => selectedId && previous >= appResults.length ? previous + entries.length : previous);
          }).catch(error => { if (isCurrent()) notify(errorText(error)); })
            .finally(() => { if (isCurrent()) setPluginsPending(false); });
        }
      }).catch(error => {
        if (!isCurrent()) return;
        appsFailed = true; earlyFiles = null; cancel();
        notify(errorText(error)); setItems([]); setFileResultToken(null); setResultQuery(query); setLoading(false); setFilesPending(false);
      });
    }, searchQuery.trim() ? SEARCH_DEBOUNCE_MS : 0);
    return () => {
      current = false;
      window.clearTimeout(timer);
      if (requestId.current === id) requestId.current++;
      cancel();
    };
  }, [query, searchQuery, commandMode, revision, bootstrap.preferences.pinyin, fileSearchEnabled, notify, searchSessionId, searchSessionFailed, Boolean(pluginLaunch), Boolean(matchedContext)]);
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
    if (commandMode && entry.target.type !== 'plugin' && entry.target.type !== 'pluginSearch' && entry.target.type !== 'pluginSearchCompletion') return;
    if (entry.source === 'everything' && (!fileResultsCurrent || !visibleFiles.some(file => file.id === entry.id))) return;
    if (entry.target.type === 'pluginSearch' && (entry.target.sessionId !== searchSessionId
      || entry.target.requestId !== requestId.current || !pluginItems.some(result => result.id === entry.id))) return;
    if (entry.target.type === 'pluginSearchCompletion') {
      if (!commandMode || !pluginItems.some(result => result.id === entry.id)) return;
      placeCaretAtEnd.current = true;
      setCompletionPreview(null);
      updateQuery(`:${entry.target.completion}`);
      setSelected(0);
      focus();
      return;
    }
    autoResizeEnabled.current = true;
    executeLock.current = true; setExecuting(true);
    try {
      if (entry.target.type === 'pluginSearch') {
        await request('execute_plugin_search_result', {
          entryId: entry.target.entryId, sessionId: entry.target.sessionId, requestId: entry.target.requestId,
        });
        setPluginItems([]);
        updateQuery(''); setSelected(0);
      } else if (entry.target.type === 'plugin') {
        invalidateClipboardRead();
        const input = {
          pluginId: entry.target.pluginId,
          commandId: entry.target.commandId,
          invocation: matchedContext ? 'superPanel' as const : 'search' as const,
          query: searchQuery,
          context: matchedContext?.input ?? null,
        };
        if (entry.target.mode === 'action' || entry.target.mode === 'background') {
          await request('execute_plugin_command', { input });
          updateQuery(''); setMatchedContext(null); setSelected(0);
          return;
        }
        if (await request<boolean>('focus_plugin_window', {
          pluginId: input.pluginId, commandId: input.commandId, input,
        })) {
          updateQuery(''); setMatchedContext(null); setSelected(0);
          return;
        }
        const launch = await request<PluginLaunch>('start_plugin_session', { input });
        showPlugin(launch);
        updateQuery(''); setMatchedContext(null); setSelected(0);
      } else {
        await request('execute_entry', entry.source === 'everything' && fileResultToken
          ? { id: entry.id, searchSessionId: fileResultToken.sessionId, searchRequestId: fileResultToken.requestId }
          : entry.source === 'query' ? { id: entry.id, query: matchedContext?.kind === 'text' ? matchedContext.value : query }
          : { id: entry.id });
        updateQuery(''); setMatchedContext(null); setSelected(0);
      }
    } catch (error) { notify(errorText(error)); }
    finally { executeLock.current = false; setExecuting(false); }
  }, [matchedContext, query, notify, searchQuery, commandMode, searchPending, fileResultsCurrent, visibleFiles, fileResultToken, showPlugin, searchSessionId, pluginItems, focus, updateQuery]);
  const matchPastedText = useCallback(async (text: string, preventDefault: () => void, isCurrent: () => boolean = () => true, source: PluginTextContext['source'] = 'paste', mimeType = 'text/plain') => {
    if (!text.trim()) return false;
    preventDefault();
    try {
      let candidates: Entry[] = [];
      const context: PluginTextContext = { kind: 'text', source, mimeType, text };
      if (desktop && new TextEncoder().encode(text).byteLength <= 256 * 1024) {
        candidates = await request<Entry[]>('match_plugin_context', { context });
        if (!isCurrent()) return true;
      }
      if (candidates.length) {
        autoResizeEnabled.current = true;
        setMatchedContext({ kind: 'text', value: text, items: candidates, input: context, source, mimeType });
        updateQuery('');
        setSelected(0);
        return true;
      }
    } catch (error) {
      if (!isCurrent()) return true;
      notify(errorText(error));
    }
    if (source !== 'clipboard') {
      autoResizeEnabled.current = true;
      updateQuery(text.slice(0, 240));
      setMatchedContext(null);
    }
    return false;
  }, [desktop, notify, updateQuery]);
  const applyClipboard = useCallback(() => {
    if (!desktop || pluginLaunch || commandModeRef.current || clipboardReadPending.current) return;
    const id = ++clipboardRequest.current;
    const contextId = contextRequest.current;
    clipboardReadPending.current = true;
    void request<string | null>('read_clipboard').then(async text => {
      if (id !== clipboardRequest.current || commandModeRef.current || !text?.trim() || clipboardHandled.current === text) return;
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
    updateQuery(''); setMatchedContext(null); setSelected(0);
    showPlugin(launch);
  });
  useEvent<{ launch: PluginLaunch }>('plugin-command-shortcut', ({ launch }) => {
    invalidateClipboardRead();
    autoResizeEnabled.current = true;
    updateQuery(''); setMatchedContext(null); setSelected(0);
    showPlugin(launch);
  });
  useEvent<string>('plugin-detached', sessionId => {
    leavePlugin(sessionId);
  });
  const matchFileContext = useCallback(async (dropId: string, isCurrent: () => boolean = () => true) => {
    const input: PluginFilesContextInput = { kind: 'files', source: 'file', dropId };
    try {
      const [description, candidates] = await Promise.all([
      request<{ items: { name: string; kind: 'file' | 'directory'; size: number | null }[] }>('describe_launcher_context', { dropId }),
      request<Entry[]>('match_plugin_context', { context: input }),
      ]);
      if (!isCurrent() || pluginLaunchRef.current) return;
      updateQuery('');
      setMatchedContext({ kind: 'files', dropId, names: description.items.map(item => item.name), items: candidates, input });
      setSelected(0);
    } catch (error) {
      if (!isCurrent() || pluginLaunchRef.current) return;
      setMatchedContext(null);
      notify(errorText(error));
    }
  }, [notify]);
  const matchClipboardFiles = useCallback(async (isCurrent: () => boolean = () => true) => {
    if (!desktop) return false;
    autoResizeEnabled.current = true;
    updateQuery('');
    setMatchedContext(null);
    setSelected(0);
    try {
      const dropId = await request<string | null>('read_launcher_clipboard_files');
      if (!isCurrent()) return true;
      if (!dropId) {
        notify('无法读取剪贴板中的文件，请重新复制后粘贴，或直接拖入搜索框。');
        return true;
      }
      autoResizeEnabled.current = true;
      await matchFileContext(dropId, isCurrent);
      return true;
    } catch (error) {
      if (!isCurrent()) return true;
      notify(errorText(error));
      return true;
    }
  }, [desktop, matchFileContext, notify]);
  useEvent<{ dropId: string }>('launcher-context-drop', ({ dropId }) => {
    if (pluginLaunchRef.current) return;
    invalidateClipboardRead();
    const id = contextRequest.current;
    autoResizeEnabled.current = true;
    void matchFileContext(dropId, () => id === contextRequest.current);
  });
  useEffect(() => { applyClipboard(); }, [applyClipboard]);
  const matchImageContext = useCallback(async (file: File, source: PluginImageContextInput['source'] = 'paste', isCurrent: () => boolean = () => true) => {
    autoResizeEnabled.current = true;
    updateQuery('');
    setMatchedContext(null);
    setSelected(0);
    if (!file.type.startsWith('image/')) return false;
    if (!IMAGE_CONTEXT_TYPES.has(file.type.toLowerCase()) || !file.size || file.size > 5 * 1024 * 1024) {
      setMatchedContext(null);
      notify('请选择 5 MiB 以内的 PNG、JPEG、GIF、BMP 或 WebP 图片。');
      return true;
    }
    try {
      const value = await readImage(file);
      const input = imageContextInput(value, file, source);
      const candidates = desktop ? await request<Entry[]>('match_plugin_context', { context: input }) : [];
      if (!isCurrent()) return true;
      setMatchedContext({ kind: 'image', value, name: input.name, size: file.size, items: candidates, input });
      setSelected(0);
    } catch (error) {
      if (!isCurrent()) return true;
      setMatchedContext(null);
      notify(errorText(error));
    }
    return true;
  }, [notify]);
  const handleDrop = useCallback(async (event: DragEvent<HTMLElement>) => {
    event.preventDefault();
    autoResizeEnabled.current = true;
    invalidateClipboardRead();
    const id = contextRequest.current;
    const file = event.dataTransfer.files[0];
    if (file) {
      if (desktop) return;
      setMatchedContext(null);
      if (file.type.startsWith('image/')) {
        await matchImageContext(file, 'file', () => id === contextRequest.current);
        return;
      }
      const textFile = /\.(json|txt|csv|log)$/i.test(file.name) || file.type.startsWith('text/');
      if (!textFile) {
        updateQuery(file.name);
        setMatchedContext(null);
        return;
      }
      if (file.size > 1_000_000) {
        notify('暂时只支持拖入 1 MB 以内的文本文件。');
        return;
      }
      try {
        const value = await file.text();
        if (id !== contextRequest.current) return;
        if (!await matchPastedText(value, () => {}, () => id === contextRequest.current, 'file')
          && id === contextRequest.current) { updateQuery(file.name); setMatchedContext(null); }
      } catch (error) {
        if (id !== contextRequest.current) return;
        updateQuery(file.name);
        notify(`无法读取文件：${errorText(error)}`);
      }
      return;
    }
    const text = event.dataTransfer.getData('text/plain');
    if (!await matchPastedText(text, () => {}, () => id === contextRequest.current) && id === contextRequest.current) {
      updateQuery(text);
      setMatchedContext(null);
    }
  }, [matchImageContext, matchPastedText, notify, updateQuery]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing || composing.current || event.keyCode === 229 || (event.key === 'Enter' && performance.now() - compositionEnded.current < 80)) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        invalidateClipboardRead();
        if (pluginLaunch) { leavePlugin(pluginLaunch.activation.sessionId); return; }
        if (matchedContext) { setMatchedContext(null); setSelected(0); return; }
        if (query) { updateQuery(''); setSelected(0); } else void request('hide_main').catch(error => notify(errorText(error)));
        return;
      }
      if (pluginLaunch || document.activeElement !== searchInput.current || event.altKey || event.ctrlKey || event.metaKey) return;
      if (event.key === 'Backspace' && !query && matchedContext) {
        event.preventDefault();
        invalidateClipboardRead();
        setMatchedContext(null); setSelected(0);
        return;
      }
      if (commandMode && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
        event.preventDefault();
        const next = Math.max(0, Math.min(navigableItems.length - 1, selected + (event.key === 'ArrowUp' ? -1 : 1)));
        setSelected(next);
        const candidate = navigableItems[next];
        setCompletionPreview(candidate?.target.type === 'pluginSearchCompletion' ? `:${candidate.target.completion}` : null);
        return;
      }
      if (commandMode && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) return;
      if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.key)) {
        event.preventDefault(); if (!navigableItems.length) return;
        const appCount = appItems.length;
        const fileStart = appCount;
        const hasListItems = visibleFiles.length + visiblePluginItems.length > 0;
        const total = navigableItems.length;
        const columns = showHistory ? historyColumns : grid.current ? getComputedStyle(grid.current).gridTemplateColumns.split(/\s+/).length : 6;
        setSelected(current => {
          if (current >= fileStart && hasListItems) {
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
          return hasListItems ? fileStart : Math.max(0, appCount - 1);
        });
      }
      if ((event.key === 'Enter' || (!commandMode && event.key === ' ')) && navigableItems[selected]) { event.preventDefault(); void open(navigableItems[selected]); }
    };
    document.addEventListener('keydown', onKey); return () => document.removeEventListener('keydown', onKey);
  }, [navigableItems, appItems.length, visibleFiles.length, visiblePluginItems.length, selected, pluginLaunch, query, commandMode, matchedContext, open, notify, showHistory, historyColumns, leavePlugin, updateQuery]);
  useEffect(() => {
    if (commandMode) {
      panel.current?.querySelector<HTMLElement>(`[data-index="${selected}"]`)?.scrollIntoView({ block: 'nearest' });
      return;
    }
    if (selected >= appItems.length + visiblePluginItems.length && visibleFiles.length) {
      const fileIndex = selected - appItems.length - visiblePluginItems.length;
      const list = fileList.current;
      const top = fileIndex * FILE_ROW_HEIGHT;
      if (list && (top < list.scrollTop || top + FILE_ROW_HEIGHT > list.scrollTop + list.clientHeight)) {
        list.scrollTop = top;
      }
      return;
    }
    panel.current?.querySelector<HTMLElement>(`[data-index="${selected}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [selected, appItems.length, visibleFiles.length, visiblePluginItems.length, commandMode]);

  const settings = async () => { try { if (desktop) await request('open_settings'); else onPreviewSettings(); } catch (error) { notify(errorText(error)); } };
  const contextLabel = matchedContext?.kind === 'text' ? matchedContext.value.replace(/\s+/g, ' ')
    : matchedContext?.kind === 'image' ? `图片 · ${matchedContext.name}`
      : matchedContext?.kind === 'files' ? `文件 · ${matchedContext.names.slice(0, 3).join('、')}${matchedContext.names.length > 3 ? ` 等 ${matchedContext.names.length} 项` : ''}` : '';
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
        {commandMode ? <Terminal className="search-glyph command-glyph" size={22} aria-label="命令模式" /> : <Search className="search-glyph" size={22} />}
        {matchedContext && <button className="super-panel-chip" type="button" title={matchedContext.kind === 'text' ? matchedContext.value : matchedContext.kind === 'image' ? matchedContext.name : contextLabel} aria-label={matchedContext.kind === 'text' ? '编辑识别内容' : '清除超级面板上下文'} onClick={() => {
          autoResizeEnabled.current = true;
          invalidateClipboardRead();
          if (matchedContext.kind === 'text') updateQuery(matchedContext.value.slice(0, 240));
          setMatchedContext(null); setSelected(0); focus();
        }}><code>{contextLabel}</code>{matchedContext.kind === 'text' && <Pencil size={13} />}</button>}
        <input ref={searchInput} className="search-input" placeholder={matchedContext ? '搜索处理插件…' : '搜索应用、文件和插件，输入 : 查找命令…'} title="拖动搜索框区域可移动窗口" value={completionPreview ?? query} aria-label={commandMode ? '搜索插件命令和操作' : '搜索应用、文件、快捷入口和插件'} aria-controls="search-results" aria-describedby={commandMode ? 'command-mode-hint' : undefined} autoComplete="off" spellCheck={false} maxLength={240}
          onPaste={event => {
            const text = event.clipboardData.getData('text/plain');
            const id = ++contextRequest.current;
            clipboardRequest.current++;
            clipboardReadPending.current = false;
            if (text.trim()) clipboardHandled.current = text;
            const items = [...event.clipboardData.items];
            const image = items.find(item => item.type.startsWith('image/'))?.getAsFile()
              ?? [...event.clipboardData.files].find(file => file.type.startsWith('image/'));
            if (image) { event.preventDefault(); void matchImageContext(image, 'paste', () => id === contextRequest.current); return; }
            if (event.clipboardData.files.length || items.some(item => item.kind === 'file')
              || Array.from(event.clipboardData.types).some(type => type.toLowerCase() === 'files')) {
              event.preventDefault();
              void matchClipboardFiles(() => id === contextRequest.current);
              return;
            }
            if (commandMode || hasCommandPrefix(text)) return;
            void matchPastedText(text, () => event.preventDefault(), () => id === contextRequest.current);
          }}
          onChange={event => { autoResizeEnabled.current = true; clipboardRequest.current++; clipboardReadPending.current = false; contextRequest.current++; updateQuery(event.target.value); setSelected(0); }}
          onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { composing.current = false; compositionEnded.current = performance.now(); }} />
        {query && <button className="icon-button" aria-label="清空搜索" onClick={() => { invalidateClipboardRead(); updateQuery(''); setSelected(0); focus(); }}><X size={16} /></button>}
        <button className="icon-button header-settings" aria-label="打开设置" title="设置" onClick={() => void settings()}><BrandLogo /></button>
      </header>
      {matchedContext?.kind === 'image' && <div className="image-context"><img src={matchedContext.value} alt="待处理图片" /><div><strong>{matchedContext.name}</strong><span>{(matchedContext.size / 1024).toFixed(0)} KB · 图片已载入超级面板</span><a className="button small" href={matchedContext.value} download={matchedContext.name || 'qtools-image.png'}>保存图片副本</a></div></div>}
      <div id="search-results" className="search-results" aria-busy={searchPending || (!matchedContext && (filesPending || pluginsPending))}>
      {commandMode && <section className="file-search-section command-search-section" aria-label="命令搜索结果" aria-busy={searchPending || pluginsPending}>
        <div className="command-mode-hint" id="command-mode-hint"><strong>命令模式</strong><span>空格输入 · ↑↓ 预览补全 · Enter 填入或执行 · Esc 退出</span></div>
        {searchPending && <div className="file-search-inline-state" role="status"><LoaderCircle className="spin" size={14} /><span>正在匹配命令…</span></div>}
        {commandResults.length > 0 && <ul className="file-result-list command-result-list" aria-label="插件命令与动态操作">
          {commandResults.map((entry, index) => <li key={entry.id} data-index={index} aria-current={selected === index}>
            <button type="button" className={`file-result-row ${selected === index ? 'selected' : ''}`} title={`${entry.title} · ${entry.subtitle}`} onClick={() => void open(entry)} disabled={executing || searchPending} aria-label={`${entry.target.type === 'pluginSearchCompletion' ? '命令补全' : '命令'}：${entry.title}，${entry.subtitle}`}>
              <AppIcon entry={entry} />
              <span className="file-result-copy"><span className="file-result-name"><SearchHighlight text={entry.title} query={searchQuery} /></span><span className="file-result-path"><SearchHighlight text={entry.subtitle} query={searchQuery} /></span></span>
              <span className="file-result-type">{entry.target.type === 'pluginSearchCompletion' ? '补全' : entry.target.type === 'pluginSearch' ? '执行' : entry.target.type === 'plugin' && (entry.target.mode === 'action' || entry.target.mode === 'background') ? '后台执行' : '打开'}</span>
            </button>
          </li>)}
        </ul>}
        {pluginsPending && <div className="file-search-inline-state" role="status"><LoaderCircle className="spin" size={14} /><span>正在查询插件…</span></div>}
        {!searchPending && !pluginsPending && !commandResults.length && <div className="empty-state" role="status"><Terminal size={26} /><strong>{searchQuery.trim() ? '没有匹配的命令' : '暂无可用命令'}</strong><span>{searchQuery.trim() ? '试试命令名称、插件名称或关键词。' : '启用插件后，在这里查找和执行命令。'}</span></div>}
      </section>}
      {appItems.length > 0 && <section className="result-group" aria-label="应用结果">
        <ul className={`app-grid${showHistory ? ' is-history' : ''}`} ref={grid} style={showHistory ? { gridTemplateColumns: `repeat(${historyColumns}, 90px)` } : undefined} aria-label={matchedContext ? '匹配到的操作' : query.trim() ? '应用搜索结果' : '历史记录'}>
          {appItems.map((entry, index) => <li key={entry.id} data-index={index} aria-current={selected === index}>
            <button className={`app-card ${selected === index ? 'selected' : ''}`}
              title={entry.source === 'query' ? entry.subtitle : `${entry.title} · ${entry.subtitle}`}
              onClick={() => void open(entry)} disabled={executing || searchPending}
              aria-label={entry.source === 'query'
                ? `${entry.kind === 'directory' ? '在资源管理器中打开' : '在浏览器中打开'}：${entry.title}`
                : `${entry.title}，${entry.subtitle}`}>
              <AppIcon entry={entry} /><span className="app-name">{entry.title}</span>
            </button>
          </li>)}
        </ul>
      </section>}
      {!matchedContext && !commandMode && (visiblePluginItems.length > 0 || pluginsPending) && <section className="file-search-section plugin-search-section" aria-label="插件动态搜索结果" aria-busy={pluginsPending}>
        {pluginsPending && <div className="file-search-inline-state" role="status"><LoaderCircle className="spin" size={14} /><span>正在查询插件…</span></div>}
        <ul className="file-result-list" aria-label="插件搜索操作">
          {visiblePluginItems.map((entry, index) => {
            const itemIndex = appItems.length + index;
            return <li key={entry.id} data-index={itemIndex} aria-current={selected === itemIndex}>
              <button type="button" className={`file-result-row ${selected === itemIndex ? 'selected' : ''}`} onClick={() => void open(entry)} disabled={executing || searchPending} aria-label={`插件结果：${entry.title}，${entry.subtitle}`}>
                <AppIcon entry={entry} />
                <span className="file-result-copy"><span className="file-result-name">{entry.title}</span><span className="file-result-path">{entry.subtitle}</span></span>
                <span className="file-result-type">执行</span>
              </button>
            </li>;
          })}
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
            const itemIndex = appItems.length + visiblePluginItems.length + index;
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
