import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowUpRight, ArrowDownLeft, Check, Copy, Minimize2, RotateCcw } from 'lucide-react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { WindowControls } from '../components/WindowControls';
import { desktop, errorText, request } from '../services/api';
import { evaluateExpression } from '../services/calculator';
import { useEvent } from '../hooks';
import { toolInfo, type ToolId } from '../types';

const defaults: Record<ToolId, () => string> = {
  json: () => '{\n  "name": "Qtools",\n  "message": "想到，即可到达。"\n}',
  time: () => String(Math.floor(Date.now() / 1000)),
  calc: () => '(128 + 36) * 2',
};

export function ToolView({ id, detached = false, initialDraft, onBack, onError, onReady }: {
  id: ToolId; detached?: boolean; initialDraft?: string; onBack: () => void; onError: (message: string) => void; onReady?: () => void;
}) {
  const [value, setValue] = useState('');
  const [loaded, setLoaded] = useState(false);
  const [message, setMessage] = useState('');
  const [problem, setProblem] = useState(false);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [answer, setAnswer] = useState('');
  const [timeRows, setTimeRows] = useState<[string, string][]>([]);
  const latest = useRef(value);
  const loadedRef = useRef(false);
  const saveQueue = useRef(Promise.resolve());
  const input = useRef<HTMLInputElement | HTMLTextAreaElement | null>(null);
  const readyCallback = useRef(onReady);
  readyCallback.current = onReady;
  const updateDraft = useCallback((draft: string) => { latest.current = draft; setValue(draft); }, []);
  const save = useCallback((draft: string) => {
    const operation = saveQueue.current.catch(() => {}).then(() => request<void>('save_draft', { id, draft }));
    saveQueue.current = operation;
    return operation;
  }, [id]);
  useEvent<number>('prepare-quit', nonce => {
    const flush = loadedRef.current ? save(latest.current) : Promise.resolve();
    void flush.then(() => request('quit_flushed', { nonce, failure: null }))
      .catch(error => request('quit_flushed', { nonce, failure: errorText(error) }).catch(console.error));
  });

  useEffect(() => {
    let cancelled = false;
    const prepare = async () => {
      try {
        const draft = initialDraft ?? await request<string | null>('get_draft', { id }) ?? defaults[id]();
        if (cancelled) return;
        updateDraft(draft); loadedRef.current = true; setLoaded(true);
      } catch (error) { if (!cancelled) onError(errorText(error)); }
    };
    void prepare();
    return () => { cancelled = true; if (loadedRef.current) void save(latest.current).catch(error => onError(errorText(error))); };
  }, [id, detached, initialDraft, onError, save, updateDraft]);

  useEffect(() => {
    if (!loaded) return;
    input.current?.focus();
    if (detached) void request('tool_ready', { id }).catch(error => onError(errorText(error)));
    readyCallback.current?.();
  }, [loaded, detached, id, onError]);

  useEffect(() => {
    if (!loaded) return;
    const timer = setTimeout(() => { void save(value).catch(error => onError(errorText(error))); }, 250);
    return () => clearTimeout(timer);
  }, [value, loaded, save, onError]);

  useEffect(() => {
    if (!detached || !desktop) return;
    let disposed = false;
    let stop: (() => void) | undefined;
    getCurrentWindow().onCloseRequested(async event => {
      event.preventDefault();
      try { await save(latest.current); await request('close_tool', { id, draft: latest.current }); }
      catch (error) { onError(`内容未能保存，窗口已保留：${errorText(error)}`); }
    }).then(unlisten => { if (disposed) unlisten(); else stop = unlisten; }).catch(error => onError(errorText(error)));
    return () => { disposed = true; stop?.(); };
  }, [detached, id, onError, save]);

  const report = (text: string, isError = false) => { setMessage(text); setProblem(isError); };
  const format = (spacing: number, source = value) => {
    try { updateDraft(JSON.stringify(JSON.parse(source), null, spacing)); report(spacing ? '格式化完成' : '压缩完成'); }
    catch (error) { report(`JSON 无效：${errorText(error)}`, true); }
  };
  const calculate = (source = value) => {
    try { setAnswer(String(evaluateExpression(source))); report('普通浮点计算，结果保留至多 12 位有效数字。'); }
    catch (error) { setAnswer(''); report(errorText(error), true); }
  };
  const convertTime = (source = value) => {
    const text = source.trim(); let date: Date | undefined;
    if (/^-?\d{10}$/.test(text)) date = new Date(Number(text) * 1000);
    else if (/^-?\d{13}$/.test(text)) date = new Date(Number(text));
    else if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/i.test(text)) date = new Date(text);
    if (!date || !Number.isFinite(date.getTime())) { setTimeRows([]); report('请输入 10 位秒、13 位毫秒时间戳，或含时区的 ISO 日期时间。', true); return; }
    setTimeRows([
      ['秒时间戳', String(Math.floor(date.getTime() / 1000))], ['毫秒时间戳', String(date.getTime())],
      ['UTC', date.toISOString()], ['当地时间', date.toLocaleString('zh-CN', { hour12: false })],
      ['当地时区', Intl.DateTimeFormat().resolvedOptions().timeZone],
    ]);
    report('转换完成。日期显示已明确区分 UTC 和当地时区。');
  };
  useEffect(() => {
    if (!loaded || initialDraft === undefined) return;
    if (id === 'json') format(2, initialDraft);
    else if (id === 'calc') calculate(initialDraft);
    else convertTime(initialDraft);
  }, [loaded, initialDraft, id]);
  const copy = async () => {
    try { await navigator.clipboard.writeText(id === 'calc' ? answer : value); setCopied(true); setTimeout(() => setCopied(false), 1600); }
    catch (error) { report(`复制失败：${errorText(error)}`, true); }
  };
  const leave = async () => {
    if (!loaded || busy) return;
    setBusy(true);
    try { await save(value); onBack(); }
    catch (error) { onError(errorText(error)); setBusy(false); }
  };
  const move = async () => {
    if (!loaded || busy) return;
    setBusy(true);
    try {
      await save(value);
      await request(detached ? 'attach_tool' : 'detach_tool', { id, draft: value });
      if (!detached) {
        // Wait for the target WebView's ready event; preserve this editor on failure.
        setTimeout(() => setBusy(false), 8000);
      }
    } catch (error) { onError(errorText(error)); setBusy(false); }
  };
  return <section className={`tool-view ${detached ? 'is-detached' : ''}`} aria-label={toolInfo[id].title}>
    <header className="tool-header" onMouseDown={event => {
      const target = event.target;
      if (desktop && (target === event.currentTarget || target instanceof HTMLElement && target.closest('.tool-title, .tool-header .badge'))) void getCurrentWindow().startDragging();
    }}>
      {!detached && <button className="icon-button" aria-label="返回搜索" onClick={() => void leave()} disabled={busy}><ArrowLeft size={18} /></button>}
      <span className="tool-title">{toolInfo[id].title}</span><span className="badge">{detached ? '独立窗口' : '内置工具'}</span>
      <button className="button small detach-button" onClick={() => void move()} disabled={busy || !loaded}>
        {detached ? <ArrowDownLeft size={15} /> : <ArrowUpRight size={15} />}{busy ? '正在迁移…' : detached ? '返回主窗口' : '独立窗口'}
      </button>
      {detached && <WindowControls />}
    </header>
    <div className="tool-content">
      {!loaded ? <div className="empty-state">正在恢复工具内容…</div> : <>
        <label className="field-label" htmlFor="tool-input">{id === 'json' ? 'JSON 内容' : id === 'time' ? '时间戳或含时区的日期时间' : '输入算式'}</label>
        {id === 'json' ? <textarea id="tool-input" ref={element => { input.current = element; }} className="editor" spellCheck={false} value={value} onChange={event => updateDraft(event.target.value)} />
          : <input id="tool-input" ref={element => { input.current = element; }} className="text-input mono" spellCheck={false} value={value} onChange={event => updateDraft(event.target.value)}
            onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) { id === 'calc' ? calculate() : convertTime(); } }} />}
        {id === 'calc' && <output className="calc-answer">{answer || '—'}</output>}
        <div className="tool-actions">
          {id === 'json' && <><button className="button primary" onClick={() => format(2)}>格式化</button><button className="button" onClick={() => format(0)}><Minimize2 size={14} />压缩</button></>}
          {id === 'calc' && <button className="button primary" onClick={() => calculate()}>计算</button>}
          {id === 'time' && <><button className="button primary" onClick={() => convertTime()}>转换</button><button className="button" onClick={() => { const now = String(Math.floor(Date.now() / 1000)); updateDraft(now); convertTime(now); }}><RotateCcw size={14} />当前时间</button></>}
          {id !== 'time' && <button className="button" onClick={() => void copy()} disabled={id === 'calc' && !answer}>{copied ? <Check size={14} /> : <Copy size={14} />}{copied ? '已复制' : '复制'}</button>}
        </div>
        {id === 'time' && (timeRows.length ? <dl className="time-results">{timeRows.map(([label, text]) => <div key={label}><dt>{label}</dt><dd>{text}</dd></div>)}</dl> : <p className="helper">日期示例：2026-12-02T10:00:00+08:00</p>)}
        <p className={`tool-message ${problem ? 'error' : ''}`} role="status">{message || (id === 'json' ? '草稿自动保存在本机，支持分离窗口继续编辑。' : id === 'calc' ? '支持 + − × ÷、小数、科学计数法与括号。' : '10 位按秒解析，13 位按毫秒解析。')}</p>
      </>}
    </div>
  </section>;
}
