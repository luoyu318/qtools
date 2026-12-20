import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Command } from 'lucide-react';
import { useEvent } from '../hooks';
import { desktop, errorText, request } from '../services/api';
import type { PluginDescriptor } from '../types';
import './PluginCommandPanel.css';

interface ShortcutStatus {
  pluginId: string;
  commandId: string;
  shortcut: string;
  active: boolean;
  error: string | null;
}

const modeNames = { view: '打开界面', action: '快捷操作', background: '后台任务' };

export function PluginCommandPanel({ plugin, disabled = false, notify }: { plugin: PluginDescriptor; disabled?: boolean; notify: (message: string) => void }) {
  const [bindings, setBindings] = useState<ShortcutStatus[]>([]);
  const [recording, setRecording] = useState<string | null>(null);
  const [pendingCommand, setPendingCommand] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [commandError, setCommandError] = useState<{ commandId: string; message: string } | null>(null);
  const mounted = useRef(true);
  const generation = useRef(0);
  const saving = useRef(false);

  const load = async () => {
    if (!desktop || saving.current) return;
    const current = ++generation.current;
    try {
      const next = await request<ShortcutStatus[]>('list_plugin_shortcuts');
      if (!mounted.current || current !== generation.current) return;
      setBindings(Array.isArray(next) ? next : []); setLoadError(''); setLoaded(true);
    } catch (error) {
      if (!mounted.current || current !== generation.current) return;
      setLoadError(errorText(error));
    }
  };

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; generation.current += 1; };
  }, []);
  useEffect(() => { setRecording(null); void load(); }, [plugin.id, plugin.enabled]);
  useEvent('plugin-shortcuts-changed', () => { void load(); });
  useEvent('plugins-changed', () => { void load(); });

  const save = async (commandId: string, shortcut: string | null) => {
    if (saving.current) return;
    saving.current = true; generation.current += 1;
    setPendingCommand(commandId); setRecording(null); setCommandError(null);
    try {
      const next = await request<ShortcutStatus[]>('set_plugin_shortcut', { pluginId: plugin.id, commandId, shortcut });
      if (!mounted.current) return;
      setBindings(Array.isArray(next) ? next : []); setLoaded(true); setLoadError('');
      notify(shortcut ? '插件快捷键已保存。' : '插件快捷键已解除。');
    } catch (error) {
      if (!mounted.current) return;
      const message = errorText(error);
      setCommandError({ commandId, message }); notify(message);
    } finally {
      saving.current = false;
      if (mounted.current) setPendingCommand(null);
    }
  };

  const record = (event: KeyboardEvent<HTMLButtonElement>, commandId: string) => {
    if (recording !== commandId || event.nativeEvent.isComposing || event.repeat) return;
    if (event.key === 'Tab') { setRecording(null); return; }
    event.preventDefault(); event.stopPropagation();
    if (event.key === 'Escape') { setRecording(null); return; }
    if (['Alt', 'Control', 'Shift', 'Meta'].includes(event.key)) return;
    const modifiers = [event.ctrlKey && 'Ctrl', event.altKey && 'Alt', event.shiftKey && 'Shift', event.metaKey && 'Super'].filter(Boolean);
    if (!modifiers.length) {
      setCommandError({ commandId, message: '请至少使用 Ctrl、Alt、Shift 或 Win 中的一个修饰键。' });
      return;
    }
    const key = event.code === 'Space' ? 'Space' : event.code.startsWith('Key') ? event.code.slice(3) : event.code.startsWith('Digit') ? event.code.slice(5) : event.code;
    if (!key) { setCommandError({ commandId, message: '无法识别此按键，请尝试其他组合。' }); return; }
    void save(commandId, [...modifiers, key].join('+'));
  };

  const commands = plugin.commands.filter(command => !command.internal);
  const busy = disabled || pendingCommand !== null;
  return <section className="plugin-detail-commands" aria-label="插件命令与快捷键">
    <div className="plugin-command-heading"><h3>可用命令</h3>{commands.length > 0 && desktop && <button type="button" className="text-button" disabled={busy} onClick={() => void load()}>刷新快捷键</button>}</div>
    {commands.length > 0 && <p className="plugin-command-help">点击录制后按下组合键立即保存，Esc 取消。停用插件会释放快捷键并保留绑定；重新启用时自动注册。</p>}
    {!desktop && commands.length > 0 && <p className="plugin-command-help">全局快捷键需要在 Qtools 桌面版中配置。</p>}
    {loadError && <p className="plugin-command-error" role="alert">快捷键状态读取失败：{loadError}</p>}
    {commands.length ? commands.map(command => {
      const binding = bindings.find(item => item.pluginId === plugin.id && item.commandId === command.id);
      const error = commandError?.commandId === command.id ? commandError.message : binding?.error;
      return <div className="plugin-command-setting" key={command.id}>
        <div className="plugin-command-copy"><Command size={14} /><strong>{command.title}</strong><span className="plugin-command-mode">{modeNames[command.mode ?? 'view']}</span><code>{command.keywords.join(' · ')}</code></div>
        {command.description && <p className="plugin-command-help">{command.description}</p>}
        <div className="plugin-command-shortcut">
          <button type="button" className={`hotkey-recorder${recording === command.id ? ' recording' : ''}`} aria-label={`${command.title}的全局快捷键`} aria-pressed={recording === command.id} data-shortcut-recording={recording === command.id ? 'true' : undefined} disabled={busy || !desktop || !loaded}
            onClick={() => { setRecording(command.id); setCommandError(null); }} onBlur={() => setRecording(null)} onKeyDown={event => record(event, command.id)}>
            {pendingCommand === command.id ? '正在保存…' : recording === command.id ? '请按下组合键…' : binding ? binding.shortcut.replaceAll('+', ' + ') : '录制快捷键'}
          </button>
          <span className="plugin-command-shortcut-status">{binding ? !plugin.enabled ? '插件停用，快捷键已暂停' : binding.active ? '已注册' : '未注册' : loaded || !desktop ? '未绑定' : '读取中…'}</span>
          {binding && <button type="button" className="text-button" aria-label={`解除${command.title}的快捷键`} disabled={busy || !desktop} onClick={() => void save(command.id, null)}>解除绑定</button>}
        </div>
        {error && <p className="plugin-command-error" role="alert">{error}</p>}
      </div>;
    }) : <p className="plugin-grant-empty">此插件没有注册可搜索命令。</p>}
  </section>;
}
