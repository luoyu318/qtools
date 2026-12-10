import { useEffect, useId, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import '../plugin-platform.css';

export type PluginDialogSpec =
  | { kind: 'confirm'; title: string; message: string; confirmLabel: string; cancelLabel: string }
  | { kind: 'select'; title: string; message: string; options: { id: string; label: string }[] }
  | { kind: 'prompt'; title: string; message: string; placeholder: string; defaultValue: string; maxLength: number };

function invalid(message: string): never {
  throw { code: 'E_INVALID_PARAMS', message };
}

function boundedText(params: Record<string, unknown>, key: string, maximum: number, fallback = ''): string {
  const value = params[key] === undefined ? fallback : params[key];
  if (typeof value !== 'string' || value.length > maximum) invalid(`对话框字段 ${key} 必须是 ${maximum} 个字符以内的文本。`);
  return value;
}

function allowOnly(params: Record<string, unknown>, keys: string[]) {
  if (Object.keys(params).some(key => !keys.includes(key))) invalid('对话框包含不支持的字段。');
}

export function normalizePluginDialog(method: string, params: Record<string, unknown>): PluginDialogSpec {
  if (!['dialog.confirm', 'dialog.select', 'dialog.prompt'].includes(method)) invalid('插件对话框类型无效。');
  allowOnly(params, method === 'dialog.confirm'
    ? ['title', 'message', 'confirmLabel', 'cancelLabel']
    : method === 'dialog.select'
      ? ['title', 'message', 'options']
      : ['title', 'message', 'placeholder', 'defaultValue', 'maxLength']);
  const title = boundedText(params, 'title', 64);
  if (!title.trim()) invalid('对话框标题不能为空。');

  if (method === 'dialog.confirm') {
    const message = boundedText(params, 'message', 2000);
    if (!message.trim()) invalid('确认对话框内容不能为空。');
    return {
      kind: 'confirm', title, message,
      confirmLabel: boundedText(params, 'confirmLabel', 32, '确认') || '确认',
      cancelLabel: boundedText(params, 'cancelLabel', 32, '取消') || '取消',
    };
  }

  const message = boundedText(params, 'message', 2000);
  if (method === 'dialog.select') {
    if (!Array.isArray(params.options) || params.options.length < 1 || params.options.length > 20) {
      invalid('选项数量必须在 1–20 项之间。');
    }
    const seen = new Set<string>();
    const options = params.options.map((option, index) => {
      if (!option || typeof option !== 'object' || Array.isArray(option)) invalid(`第 ${index + 1} 个选项格式无效。`);
      const item = option as Record<string, unknown>;
      const id = boundedText(item, 'id', 64);
      const label = boundedText(item, 'label', 80);
      if (!id || !label.trim() || seen.has(id)) invalid('选项 ID 必须唯一，且每个选项都要有 ID 和显示名称。');
      seen.add(id);
      return { id, label };
    });
    return { kind: 'select', title, message, options };
  }

  const maxLength = params.maxLength === undefined ? 256 : params.maxLength;
  if (!Number.isInteger(maxLength) || (maxLength as number) < 1 || (maxLength as number) > 1024) {
    invalid('输入长度上限必须在 1–1024 个字符之间。');
  }
  const defaultValue = boundedText(params, 'defaultValue', maxLength as number);
  return {
    kind: 'prompt', title, message,
    placeholder: boundedText(params, 'placeholder', 120),
    defaultValue,
    maxLength: maxLength as number,
  };
}

export function PluginRequestDialog({ pluginName, spec, onResolve }: {
  pluginName: string;
  spec: PluginDialogSpec;
  onResolve: (result: boolean | string | null) => void;
}) {
  const titleId = useId();
  const dialog = useRef<HTMLElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [selected, setSelected] = useState('');
  const [value, setValue] = useState(spec.kind === 'prompt' ? spec.defaultValue : '');

  useEffect(() => {
    const previous = document.activeElement;
    if (spec.kind === 'prompt') input.current?.focus();
    else dialog.current?.focus();
    return () => { if (previous instanceof HTMLElement && previous.isConnected) previous.focus(); };
  }, [spec.kind]);

  const trapFocus = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault(); event.stopPropagation();
      onResolve(spec.kind === 'confirm' ? false : null);
      return;
    }
    if (event.key !== 'Tab') return;
    const controls = [...(dialog.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled)') ?? [])];
    const first = controls[0], last = controls.at(-1);
    if (event.shiftKey && (document.activeElement === first || document.activeElement === dialog.current)) { event.preventDefault(); last?.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
  };

  return <div className="plugin-request-dialog-backdrop" onMouseDown={event => event.stopPropagation()}>
    <section ref={dialog} className="plugin-request-dialog" role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} onKeyDown={trapFocus}>
      <header><span>{pluginName}</span><h2 id={titleId}>{spec.title}</h2></header>
      {spec.message && <p className="plugin-request-dialog-message">{spec.message}</p>}
      {spec.kind === 'select' && <label className="plugin-request-dialog-field">选择一项
        <select value={selected} onChange={event => setSelected(event.target.value)}>
          <option value="" disabled>请选择…</option>
          {spec.options.map(option => <option key={option.id} value={option.id}>{option.label}</option>)}
        </select>
      </label>}
      {spec.kind === 'prompt' && <label className="plugin-request-dialog-field">输入内容
        <input ref={input} value={value} maxLength={spec.maxLength} placeholder={spec.placeholder} onChange={event => setValue(event.target.value)} />
      </label>}
      <footer>
        {spec.kind === 'confirm' ? <>
          <button type="button" className="button" onClick={() => onResolve(false)}>{spec.cancelLabel}</button>
          <button type="button" className="button primary" onClick={() => onResolve(true)}>{spec.confirmLabel}</button>
        </> : <>
          <button type="button" className="button" onClick={() => onResolve(null)}>取消</button>
          <button type="button" className="button primary" disabled={spec.kind === 'select' ? !selected : false}
            onClick={() => onResolve(spec.kind === 'select' ? selected : value)}>{spec.kind === 'select' ? '选择' : '确定'}</button>
        </>}
      </footer>
    </section>
  </div>;
}
