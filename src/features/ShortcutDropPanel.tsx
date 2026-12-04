import { useCallback, useEffect, useRef, useState } from 'react';
import { getCurrentWebview, type DragDropEvent } from '@tauri-apps/api/webview';
import { AlertCircle, Check, FolderInput, LoaderCircle, X } from 'lucide-react';
import { desktop, errorText, request } from '../services/api';
import type { Entry, ShortcutDropItem, ShortcutDropResult, ShortcutInput } from '../types';
import './ShortcutDropPanel.css';

type ResultStatus = 'saving' | 'added' | 'duplicate' | 'pending' | 'failed' | 'cancelled';
type ResultRow = { item: ShortcutDropItem; status: ResultStatus; entry: Entry | null; reason: string | null };
type ReviewDraft = { key: string; input: ShortcutInput; aliases: string; reason: string | null; selected: boolean; error: string };
type Props = {
  entries: Entry[];
  onEntriesChanged: () => Promise<unknown> | void;
  notify: (message: string) => void;
  onEdit: (input: ShortcutInput) => void;
  onModalChange?: (open: boolean) => void;
  blocked?: boolean;
};

const statusText: Record<ResultStatus, string> = {
  saving: '正在添加', added: '已添加', duplicate: '已存在', pending: '待确认', failed: '失败', cancelled: '未添加',
};
const splitAliases = (text: string) => text.split(/[,，\n]/).map(value => value.trim()).filter(Boolean);
const inputFromEntry = (entry: Entry): ShortcutInput => ({
  id: entry.id,
  title: entry.title,
  kind: entry.kind === 'directory' ? 'directory' : entry.target.type === 'url' ? 'url' : 'file',
  target: entry.target.type === 'url' ? entry.target.url : entry.target.type === 'shell' ? entry.target.path : '',
  aliases: entry.aliases,
});
const toDraft = (item: ShortcutDropItem): ReviewDraft => ({
  key: item.key, input: { ...item.input, aliases: [...item.input.aliases] }, aliases: item.input.aliases.join(', '),
  reason: item.reason, selected: true, error: '',
});
const summary = (rows: ResultRow[]) => (['added', 'duplicate', 'pending', 'failed', 'cancelled'] as const)
  .map(status => ({ status, count: rows.filter(row => row.status === status).length }))
  .filter(value => value.count)
  .map(value => `${value.status === 'duplicate' ? '已存在' : statusText[value.status]} ${value.count} 项`).join('，');

export function ShortcutDropPanel({ entries, onEntriesChanged, notify, onEdit, onModalChange, blocked = false }: Props) {
  const panel = useRef<HTMLElement>(null);
  const dialog = useRef<HTMLElement>(null);
  const titleInput = useRef<HTMLInputElement>(null);
  const current = useRef({ entries, onEntriesChanged, notify, onEdit, onModalChange, blocked });
  current.current = { entries, onEntriesChanged, notify, onEdit, onModalChange, blocked };
  const alive = useRef(false);
  const generation = useRef(0);
  const processing = useRef(false);
  const savingReview = useRef(false);
  const modal = useRef(false);
  const dragCount = useRef(0);
  const highlightTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const highlighted = useRef<HTMLElement | null>(null);
  const focusBeforeModal = useRef<HTMLElement | null>(null);
  const [dragging, setDragging] = useState(false);
  const [dragItems, setDragItems] = useState(0);
  const [loading, setLoading] = useState(false);
  const [rows, setRows] = useState<ResultRow[]>([]);
  const [error, setError] = useState('');
  const [drafts, setDrafts] = useState<ReviewDraft[]>([]);
  const [activeKey, setActiveKey] = useState('');
  const [reviewOpen, setReviewOpen] = useState(false);
  const [reviewBusy, setReviewBusy] = useState(false);
  modal.current = reviewOpen;
  const draftsRef = useRef(drafts);
  draftsRef.current = drafts;
  const active = drafts.find(draft => draft.key === activeKey) ?? drafts[0];

  const showReview = (next: ReviewDraft[]) => {
    modal.current = true;
    focusBeforeModal.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setDrafts(next); setActiveKey(next[0]?.key ?? ''); setReviewOpen(true);
  };

  const refresh = useCallback(async () => {
    try { await current.current.onEntriesChanged(); }
    catch (reason) { current.current.notify(`入口已处理，但列表刷新失败：${errorText(reason)}`); }
  }, []);

  const locate = (id: string | null) => {
    if (!id) return;
    const element = [...document.querySelectorAll<HTMLElement>('[data-entry-id]')].find(row => row.dataset.entryId === id);
    if (!element) { current.current.notify('入口已经存在，请刷新列表后查看。'); return; }
    clearTimeout(highlightTimer.current);
    highlighted.current?.classList.remove('shortcut-entry-highlight');
    highlighted.current = element;
    element.scrollIntoView({ behavior: 'smooth', block: 'center' });
    element.classList.add('shortcut-entry-highlight');
    highlightTimer.current = setTimeout(() => { element.classList.remove('shortcut-entry-highlight'); highlighted.current = null; }, 2200);
  };

  const runDrop = useRef<(paths: string[]) => Promise<void>>(async () => {});
  runDrop.current = async paths => {
    if (processing.current || savingReview.current) { current.current.notify('正在处理上一批入口，请稍后再拖入。'); return; }
    if (current.current.blocked || modal.current) { current.current.notify('请先完成或取消当前编辑，再拖入新的入口。'); return; }
    if (!paths.length) return;
    if (paths.length > 100) { setError('一次最多拖入 100 项，请分批添加。'); current.current.notify('一次最多拖入 100 项，请分批添加。'); return; }
    processing.current = true; setLoading(true); setError(''); setRows([]);
    const operation = ++generation.current;
    const isCurrent = () => alive.current && generation.current === operation;
    try {
      const candidates = await request<ShortcutDropItem[]>('inspect_shortcut_drop', { paths });
      if (!isCurrent()) return;
      let nextRows: ResultRow[] = candidates.map(item => ({
        item, status: item.status === 'ready' ? 'saving' : item.status === 'confirm' ? 'pending' : item.status === 'invalid' ? 'failed' : 'duplicate',
        entry: item.existingId ? current.current.entries.find(entry => entry.id === item.existingId) ?? null : null, reason: item.reason,
      }));
      setRows(nextRows);
      const ready = candidates.filter(item => item.status === 'ready');
      if (ready.length) {
        let results: ShortcutDropResult[];
        try { results = await request<ShortcutDropResult[]>('add_shortcuts', { items: ready.map(item => ({ key: item.key, input: item.input })) }); }
        catch (reason) { results = ready.map(item => ({ key: item.key, status: 'failed', entry: null, reason: errorText(reason) })); }
        if (!isCurrent()) return;
        const byKey = new Map(results.map(result => [result.key, result]));
        nextRows = nextRows.map(row => {
          if (row.status !== 'saving') return row;
          const result = byKey.get(row.item.key);
          return result ? { ...row, status: result.status, entry: result.entry, reason: result.reason }
            : { ...row, status: 'failed', reason: '未收到保存结果，请重试。' };
        });
        setRows(nextRows);
        if (results.some(result => result.status === 'added')) await refresh();
        if (!isCurrent()) return;
      }
      current.current.notify(summary(nextRows) || '没有可添加的入口。');
      const pending = candidates.filter(item => item.status === 'confirm');
      if (pending.length) showReview(pending.map(toDraft));
      else if (nextRows.length === 1 && nextRows[0].status === 'duplicate') locate(nextRows[0].entry?.id ?? nextRows[0].item.existingId);
    } catch (reason) {
      if (isCurrent()) { setError(errorText(reason)); current.current.notify(errorText(reason)); }
    } finally {
      if (isCurrent()) { processing.current = false; setLoading(false); }
    }
  };

  useEffect(() => {
    alive.current = true;
    if (!desktop) return () => { alive.current = false; generation.current++; };
    let disposed = false;
    let stop: (() => void) | undefined;
    const inside = (event: Exclude<DragDropEvent, { type: 'leave' }>) => {
      const zone = panel.current?.closest('[data-shortcut-drop-zone], .settings-main') ?? panel.current;
      if (!zone) return false;
      const bounds = zone.getBoundingClientRect();
      const scale = window.devicePixelRatio || 1;
      const x = event.position.x / scale;
      const y = event.position.y / scale;
      return x >= bounds.left && x <= bounds.right && y >= bounds.top && y <= bounds.bottom;
    };
    void getCurrentWebview().onDragDropEvent(({ payload }) => {
      if (disposed) return;
      if (payload.type === 'leave') { dragCount.current = 0; setDragging(false); setDragItems(0); return; }
      if (payload.type === 'enter') dragCount.current = payload.paths.length;
      const within = inside(payload);
      const available = !processing.current && !savingReview.current && !modal.current && !current.current.blocked;
      if (payload.type === 'drop') {
        setDragging(false); setDragItems(0); dragCount.current = 0;
        if (within) void runDrop.current(payload.paths);
      } else { setDragging(within && available); setDragItems(dragCount.current); }
    }).then(unlisten => { if (disposed) unlisten(); else stop = unlisten; })
      .catch(reason => { if (!disposed) { setError(`拖放监听未能启动：${errorText(reason)}`); current.current.notify(`拖放监听未能启动：${errorText(reason)}`); } });
    return () => { disposed = true; alive.current = false; generation.current++; stop?.(); };
  }, []);

  useEffect(() => {
    const area = panel.current?.closest('.settings-main');
    area?.classList.toggle('shortcut-drop-active', dragging);
    return () => { area?.classList.remove('shortcut-drop-active'); };
  }, [dragging]);

  useEffect(() => {
    current.current.onModalChange?.(reviewOpen);
    if (reviewOpen) titleInput.current?.focus();
    else if (focusBeforeModal.current?.isConnected) focusBeforeModal.current.focus();
  }, [reviewOpen]);
  useEffect(() => { if (reviewOpen) titleInput.current?.focus(); }, [activeKey, reviewOpen]);
  useEffect(() => () => {
    clearTimeout(highlightTimer.current);
    highlighted.current?.classList.remove('shortcut-entry-highlight');
    current.current.onModalChange?.(false);
  }, []);

  const cancelReview = useRef<() => void>(() => {});
  cancelReview.current = () => {
    if (savingReview.current) return;
    const pending = new Map(draftsRef.current.map(draft => [draft.key, draft]));
    setRows(previous => previous.map(row => {
      const draft = pending.get(row.item.key);
      return draft ? { ...row, item: { ...row.item, input: { ...draft.input, aliases: splitAliases(draft.aliases) } },
        status: row.status === 'failed' ? 'failed' : 'cancelled', reason: row.status === 'failed' ? row.reason : '本次未添加，可修改后重新添加。' } : row;
    }));
    modal.current = false;
    setDrafts([]); setReviewOpen(false);
  };

  useEffect(() => {
    if (!reviewOpen) return;
    const keydown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopImmediatePropagation(); cancelReview.current(); return; }
      if (event.key !== 'Tab') return;
      const focusable = [...dialog.current?.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex="0"]') ?? []]
        .filter(element => element.tabIndex >= 0 && !element.hidden && element.getAttribute('aria-hidden') !== 'true');
      const first = focusable[0]; const last = focusable[focusable.length - 1];
      if (!first) { event.preventDefault(); dialog.current?.focus(); return; }
      if (event.shiftKey && (document.activeElement === first || !dialog.current?.contains(document.activeElement))) {
        event.preventDefault(); last.focus();
      } else if (!event.shiftKey && (document.activeElement === last || !dialog.current?.contains(document.activeElement))) {
        event.preventDefault(); first.focus();
      }
    };
    window.addEventListener('keydown', keydown, true);
    return () => window.removeEventListener('keydown', keydown, true);
  }, [reviewOpen]);

  const updateDraft = (changes: Partial<ShortcutInput>) => {
    if (!active || savingReview.current) return;
    setDrafts(previous => previous.map(draft => draft.key === active.key ? { ...draft, input: { ...draft.input, ...changes }, error: '' } : draft));
  };

  const saveSelected = async () => {
    if (savingReview.current) return;
    const selected = draftsRef.current.filter(draft => draft.selected);
    if (!selected.length) return;
    const checked = selected.map(draft => ({ ...draft, error: !draft.input.title.trim() ? '请填写名称。' : !draft.input.target.trim() ? '请填写有效的目标路径或网址。' : '' }));
    const errors = new Map(checked.map(draft => [draft.key, draft.error]));
    setDrafts(previous => previous.map(draft => ({ ...draft, error: errors.get(draft.key) ?? draft.error })));
    const valid = checked.filter(draft => !draft.error);
    if (!valid.length) { setActiveKey(checked[0].key); return; }
    savingReview.current = true; setReviewBusy(true);
    const operation = generation.current;
    const isCurrent = () => alive.current && generation.current === operation;
    try {
      const items = valid.map(draft => ({ key: draft.key, input: {
        title: draft.input.title, kind: draft.input.kind, target: draft.input.target, aliases: splitAliases(draft.aliases),
      } }));
      let results: ShortcutDropResult[];
      try { results = await request<ShortcutDropResult[]>('add_shortcuts', { items }); }
      catch (reason) { results = valid.map(draft => ({ key: draft.key, status: 'failed', entry: null, reason: errorText(reason) })); }
      if (!isCurrent()) return;
      const byKey = new Map(results.map(result => [result.key, result]));
      const attempted = new Map(items.map(item => [item.key, item.input]));
      setRows(previous => previous.map(row => {
        const input = attempted.get(row.item.key);
        if (!input) return row;
        const result = byKey.get(row.item.key);
        return { ...row, item: { ...row.item, input }, status: result?.status ?? 'failed', entry: result?.entry ?? null,
          reason: result?.reason ?? (result ? null : '未收到保存结果，请重试。') };
      }));
      const remaining = draftsRef.current.flatMap(draft => {
        if (!attempted.has(draft.key)) return [{ ...draft, error: errors.get(draft.key) ?? draft.error }];
        const result = byKey.get(draft.key);
        return result && result.status !== 'failed' ? [] : [{ ...draft, error: result?.reason ?? '未收到保存结果，请重试。' }];
      });
      setDrafts(remaining); setActiveKey((remaining.find(draft => draft.error) ?? remaining[0])?.key ?? '');
      if (!remaining.length) { modal.current = false; setReviewOpen(false); }
      if (results.some(result => result.status === 'added')) await refresh();
      if (!isCurrent()) return;
      const added = results.filter(result => result.status === 'added').length;
      const duplicate = results.filter(result => result.status === 'duplicate').length;
      const failed = valid.length - added - duplicate;
      current.current.notify([added && `已添加 ${added} 项`, duplicate && `已存在 ${duplicate} 项`, (failed || checked.some(draft => draft.error)) && '未完成项目已保留，请修改后重试'].filter(Boolean).join('，'));
    } finally {
      if (isCurrent()) { savingReview.current = false; setReviewBusy(false); }
    }
  };

  const reviewRow = (row: ResultRow) => {
    if (processing.current || savingReview.current || current.current.blocked) return;
    const pending = rows.filter(value => value.status === 'pending');
    showReview((row.status === 'pending' ? pending : [row]).map(value => toDraft({ ...value.item, reason: value.reason })));
    setActiveKey(row.item.key);
  };

  return <section className="shortcut-drop-panel" ref={panel} data-testid="shortcut-drop-panel" aria-label="拖放添加快捷入口">
    <div className={`shortcut-drop-zone${dragging ? ' is-dragging' : ''}${loading ? ' is-processing' : ''}`} aria-busy={loading}>
      {loading ? <LoaderCircle className="spin" size={23} /> : <FolderInput size={24} />}
      <div><strong>{loading ? '正在识别并添加入口…' : dragging ? `松开即可添加${dragItems ? `，共 ${dragItems} 项` : ''}` : '拖入文件或文件夹，快速添加入口'}</strong>
        <span>{desktop ? '支持应用、快捷方式、普通文件和文件夹，可一次拖入多项。文件夹仅添加自身。' : '文件拖放需要使用 Qtools 桌面版。'}</span></div>
    </div>
    {error && <p className="shortcut-drop-error" role="alert"><AlertCircle size={14} />{error}</p>}
    {rows.length > 0 && <div className="shortcut-drop-report" data-testid="drop-result" aria-live="polite">
      <div className="shortcut-drop-summary"><span>{loading ? '正在处理拖入的入口…' : summary(rows)}</span>
        {rows.some(row => row.status === 'pending') && !reviewOpen && <button type="button" className="text-button" onClick={() => reviewRow(rows.find(row => row.status === 'pending')!)}>确认待处理项</button>}</div>
      <details open={rows.length === 1 || rows.some(row => row.status === 'pending' || row.status === 'failed') || undefined}>
        <summary>查看 {rows.length} 项处理结果</summary>
        <ul>{rows.map(row => <li key={row.item.key} data-drop-key={row.item.key} data-drop-status={row.status}>
          <span className={`shortcut-drop-status status-${row.status}`}>{row.status === 'added' && <Check size={12} />}{statusText[row.status]}</span>
          <div className="shortcut-drop-result-copy"><strong>{row.entry?.title ?? row.item.input.title ?? row.item.sourcePath}</strong><span title={row.reason ?? row.item.sourcePath}>{row.reason ?? row.item.sourcePath}</span></div>
          {row.status === 'added' && row.entry && <button type="button" className="text-button" onClick={() => current.current.onEdit(inputFromEntry(row.entry!))}>编辑</button>}
          {row.status === 'duplicate' && (row.entry?.id || row.item.existingId) && <button type="button" className="text-button" onClick={() => locate(row.entry?.id ?? row.item.existingId)}>定位</button>}
          {['failed', 'cancelled', 'pending'].includes(row.status) && <button type="button" className="text-button" disabled={loading} onClick={() => reviewRow(row)}>{row.status === 'pending' ? '确认' : '修改后添加'}</button>}
        </li>)}</ul>
      </details>
    </div>}
    {reviewOpen && <div className="dialog-backdrop shortcut-drop-backdrop">
      <section ref={dialog} className="edit-dialog shortcut-drop-dialog" role="dialog" aria-modal="true" aria-labelledby="shortcut-drop-title" tabIndex={-1} data-testid="shortcut-drop-dialog">
        <header><h2 id="shortcut-drop-title">确认快捷入口</h2><button type="button" className="icon-button" aria-label="关闭入口确认" onClick={() => cancelReview.current()} disabled={reviewBusy}><X size={17} /></button></header>
        <p className="helper">检查需要确认的项目。已自动添加的入口会保留，取消只放弃下列未添加项目。</p>
        <div className="shortcut-drop-review-layout">
          <div className="shortcut-drop-review-list" role="group" aria-label="待确认入口">
            {drafts.map(draft => <div key={draft.key} className={active?.key === draft.key ? 'is-current' : ''}>
              <input type="checkbox" aria-label={`添加 ${draft.input.title || '未命名入口'}`} checked={draft.selected} disabled={reviewBusy} onChange={event => setDrafts(previous => previous.map(value => value.key === draft.key ? { ...value, selected: event.target.checked } : value))} />
              <button type="button" aria-current={active?.key === draft.key ? 'true' : undefined} onClick={() => setActiveKey(draft.key)} disabled={reviewBusy}><span>{draft.input.title || '未命名入口'}</span>{draft.error && <AlertCircle size={13} />}</button>
            </div>)}
          </div>
          {active && <form className="shortcut-drop-review-form" onSubmit={event => { event.preventDefault(); void saveSelected(); }}>
            {active.reason && <p className="shortcut-drop-reason"><AlertCircle size={14} />{active.reason}</p>}
            <label className="field-label" htmlFor="drop-shortcut-name">名称</label><input ref={titleInput} id="drop-shortcut-name" data-testid="drop-title" className="text-input" maxLength={80} disabled={reviewBusy} value={active.input.title} onChange={event => updateDraft({ title: event.target.value })} />
            <label className="field-label" htmlFor="drop-shortcut-kind">类型</label><select id="drop-shortcut-kind" data-testid="drop-kind" disabled={reviewBusy} value={active.input.kind} onChange={event => updateDraft({ kind: event.target.value as ShortcutInput['kind'] })}><option value="file">文件 / 应用</option><option value="directory">文件夹</option><option value="url">网址</option></select>
            <label className="field-label" htmlFor="drop-shortcut-target">{active.input.kind === 'url' ? '完整网址（http / https）' : '完整路径'}</label><input id="drop-shortcut-target" data-testid="drop-target" className="text-input" disabled={reviewBusy} value={active.input.target} onChange={event => updateDraft({ target: event.target.value })} />
            <label className="field-label" htmlFor="drop-shortcut-aliases">别名（可选，逗号分隔）</label><input id="drop-shortcut-aliases" data-testid="drop-aliases" className="text-input" disabled={reviewBusy} value={active.aliases} onChange={event => setDrafts(previous => previous.map(draft => draft.key === active.key ? { ...draft, aliases: event.target.value, error: '' } : draft))} />
            {active.error && <p className="shortcut-drop-error" role="alert">{active.error}</p>}
            <button type="submit" className="shortcut-drop-submit" tabIndex={-1} aria-hidden="true" />
          </form>}
        </div>
        <div className="dialog-actions"><button type="button" className="button" data-testid="drop-cancel" disabled={reviewBusy} onClick={() => cancelReview.current()}>取消待确认项</button><button type="button" className="button primary" data-testid="drop-save" disabled={reviewBusy || !drafts.some(draft => draft.selected)} onClick={() => void saveSelected()}>{reviewBusy ? '保存中…' : `添加选中项（${drafts.filter(draft => draft.selected).length}）`}</button></div>
      </section>
    </div>}
  </section>;
}
