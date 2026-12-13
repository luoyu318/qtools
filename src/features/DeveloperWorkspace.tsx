import { useEffect, useState } from 'react';
import { Check, ChevronDown, Code2, FolderOpen, Import, LoaderCircle, Package, Play, Plus, RefreshCw, Terminal, Trash2, X } from 'lucide-react';
import { desktop, errorText, request } from '../services/api';
import { useEvent } from '../hooks';
import type { DevLog, DevProject, DevProjectTemplate } from '../types';

type LogsResult = { items?: DevLog[]; nextCursor?: number };
const projectMode = (project: DevProject) => project.mode === 'server' ? '本地开发服务' : project.mode === 'node' ? 'Node 后台' : '源码实时刷新';
const templates: { id: DevProjectTemplate; name: string; description: string }[] = [
  { id: 'ui', name: '静态页面', description: '无需安装依赖，创建后即可在宿主中运行。' },
  { id: 'react', name: 'React', description: '使用 Vite 开发服务，支持前端热更新。' },
  { id: 'vue', name: 'Vue', description: '使用 Vite 开发服务，支持前端热更新。' },
  { id: 'hybrid', name: '页面 + Node', description: '插件页面调用本地 Node 后台。' },
  { id: 'node', name: 'Node 后台', description: '没有页面的本地后台插件。' },
];

export function DeveloperWorkspace({ notify }: { notify: (message: string) => void }) {
  const [projects, setProjects] = useState<DevProject[]>([]);
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());
  const [loading, setLoading] = useState(desktop);
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [form, setForm] = useState<'create' | 'import' | null>(null);
  const [projectRoot, setProjectRoot] = useState('');
  const [projectName, setProjectName] = useState('');
  const [pluginId, setPluginId] = useState('');
  const [template, setTemplate] = useState<DevProjectTemplate>('ui');

  const refresh = async () => {
    if (!desktop) return;
    try {
      setProjects(await request<DevProject[]>('dev_list_projects'));
      setLoadError('');
    } catch (error) { setLoadError(errorText(error)); }
    finally { setLoading(false); }
  };
  useEffect(() => { void refresh(); }, []);
  useEvent('dev-projects-changed', () => { void refresh(); });

  const perform = async (operation: () => Promise<void>) => {
    setBusy(true);
    try { await operation(); }
    catch (error) { notify(errorText(error)); }
    finally { setBusy(false); }
  };
  const toggleProject = (projectId: string) => setExpandedIds(previous => {
    const next = new Set(previous);
    if (next.has(projectId)) next.delete(projectId); else next.add(projectId);
    return next;
  });
  const showForm = (kind: 'create' | 'import') => {
    setForm(kind); setProjectRoot(''); setPluginId(''); setProjectName(''); setTemplate('ui');
  };
  const chooseDirectory = () => perform(async () => {
    const directory = await request<string | null>('dev_choose_project_directory');
    if (directory) setProjectRoot(directory);
  });
  const saveProject = () => perform(async () => {
    if (!projectRoot.trim()) throw new Error('请填写插件项目目录。');
    if (form === 'create' && (!projectName.trim() || !pluginId.trim())) throw new Error('请填写插件名称和插件 ID。');
    const project = await request<DevProject>(form === 'create' ? 'dev_create_project' : 'dev_import_project', {
      projectRoot: projectRoot.trim(),
      ...(form === 'create' ? { template, id: pluginId.trim(), name: projectName.trim() } : {}),
    });
    setProjects(previous => [project, ...previous.filter(item => item.id !== project.id)]);
    setExpandedIds(previous => new Set(previous).add(project.id));
    setForm(null);
    notify(form === 'create' ? '项目已创建并加入开发者中心。' : '项目已导入，可以直接运行插件。');
  });

  return <section className="developer-workspace developer-center" aria-label="开发者中心">
    <div className="developer-center-heading"><div className="developer-heading-copy"><span className="developer-hero-icon"><Code2 size={22} /></span><div><h2>开发者中心</h2><p>把本地源码接入 Qtools，运行插件，边写边看实际效果。</p></div></div>
      <div className="developer-inline-actions"><button className="button small" disabled={!desktop || busy} onClick={() => showForm('import')}><Import size={14} />导入项目</button><button className="button primary small" disabled={!desktop || busy} onClick={() => showForm('create')}><Plus size={14} />新建插件</button></div>
    </div>
    {!desktop && <div className="notice">请在 Qtools 桌面版中新建、导入和运行本地插件。</div>}
    {form && <form className="developer-project-editor" onSubmit={event => { event.preventDefault(); void saveProject(); }} aria-label={form === 'create' ? '新建插件项目' : '导入本地项目'}>
      <div className="developer-output-title"><h3>{form === 'create' ? '新建插件项目' : '导入本地项目'}</h3><button type="button" className="icon-button" aria-label="关闭项目表单" disabled={busy} onClick={() => setForm(null)}><X size={15} /></button></div>
      <label className="field-label" htmlFor="developer-project-root">项目目录</label>
      <div className="developer-project-input"><input id="developer-project-root" className="text-input" value={projectRoot} onChange={event => setProjectRoot(event.target.value)} placeholder={form === 'create' ? '新建或空目录，例如 D:\\Plugins\\my-plugin' : '包含 manifest.json 的源码目录'} autoFocus /><button type="button" className="button small" disabled={busy} onClick={() => void chooseDirectory()}><FolderOpen size={14} />选择目录</button></div>
      {form === 'create' && <><div className="developer-form-grid"><div><label className="field-label" htmlFor="developer-project-name">插件名称</label><input id="developer-project-name" className="text-input" value={projectName} onChange={event => setProjectName(event.target.value)} placeholder="我的插件" /></div><div><label className="field-label" htmlFor="developer-plugin-id">插件 ID</label><input id="developer-plugin-id" className="text-input" value={pluginId} onChange={event => setPluginId(event.target.value)} placeholder="dev.example.my-plugin" /></div></div>
        <label className="field-label" htmlFor="developer-template">项目模板</label><select id="developer-template" className="text-input" value={template} onChange={event => setTemplate(event.target.value as DevProjectTemplate)}>{templates.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select><p className="helper">{templates.find(item => item.id === template)?.description}</p></>}
      {form === 'import' && <p className="helper">导入后，插件命令会加入宿主搜索。项目关联会保留，重启后可以继续开发。</p>}
      <div className="developer-editor-actions"><button type="button" className="button small" disabled={busy} onClick={() => setForm(null)}>取消</button><button className="button primary small" type="submit" disabled={busy || !projectRoot.trim()}>{busy && <LoaderCircle className="spin" size={13} />}{form === 'create' ? '创建项目' : '导入项目'}</button></div>
    </form>}
    {loadError && <div className="notice error" role="alert">{loadError}<button className="button small" onClick={() => { setLoading(true); void refresh(); }}>重试</button></div>}
    {loading ? <div className="developer-busy" role="status"><LoaderCircle className="spin" size={15} />正在加载项目…</div> : projects.length ? <div className="developer-project-list" aria-label="本地开发项目">{projects.map(project => <DeveloperProjectCard key={project.id}
      project={project} expanded={expandedIds.has(project.id)} disabled={busy} notify={notify}
      onToggle={() => toggleProject(project.id)} onRefresh={refresh}
      onUpdate={next => setProjects(previous => previous.map(item => item.id === next.id ? next : item))}
      onRemove={() => { setProjects(previous => previous.filter(item => item.id !== project.id)); setExpandedIds(previous => { const next = new Set(previous); next.delete(project.id); return next; }); }} />)}</div>
      : !loadError && <div className="developer-empty"><Code2 size={30} /><h3>开始开发第一个插件</h3><p>新建一个模板项目，或导入已有源码。运行后直接在 Qtools 中查看插件界面。</p><ol><li>新建或导入项目</li><li>在宿主中运行插件</li><li>修改源码，查看效果并调试</li></ol></div>}
    {busy && !form && <div className="developer-busy" role="status"><LoaderCircle className="spin" size={15} />正在处理项目…</div>}
  </section>;
}

function DeveloperProjectCard({ project, expanded, disabled, notify, onToggle, onRefresh, onUpdate, onRemove }: {
  project: DevProject;
  expanded: boolean;
  disabled: boolean;
  notify: (message: string) => void;
  onToggle: () => void;
  onRefresh: () => Promise<void>;
  onUpdate: (project: DevProject) => void;
  onRemove: () => void;
}) {
  const commands = project.manifest.contributes.commands;
  const [commandId, setCommandId] = useState(commands[0]?.id || '');
  const [query, setQuery] = useState('');
  const [entry, setEntry] = useState(project.developmentEntry || '');
  const [busy, setBusy] = useState(false);
  const [logs, setLogs] = useState<DevLog[]>([]);
  const [logCursor, setLogCursor] = useState(0);
  const [showLogs, setShowLogs] = useState(false);
  const [packagePath, setPackagePath] = useState('');
  const [removing, setRemoving] = useState(false);
  const unavailable = disabled || busy;
  const detailsId = `developer-details-${project.id}`;
  const sourcePluginId = project.sourcePluginId || project.pluginId;

  useEffect(() => { setEntry(project.developmentEntry || ''); }, [project.developmentEntry]);
  useEffect(() => {
    if (!commands.some(command => command.id === commandId)) setCommandId(commands[0]?.id || '');
  }, [commands, commandId]);

  const perform = async (operation: () => Promise<void>) => {
    setBusy(true);
    try { await operation(); }
    catch (error) { notify(errorText(error)); }
    finally { setBusy(false); }
  };
  const runProject = () => perform(async () => {
    await request('dev_open_project', { projectId: project.id, ...(commandId ? { commandId } : {}), text: query });
    void onRefresh();
  });
  const packProject = () => perform(async () => {
    const result = await request<{ path: string; bytes: number }>('dev_pack_project', { projectId: project.id });
    setPackagePath(result.path);
    notify('插件包已生成。');
  });
  const readLogs = () => perform(async () => {
    const result = await request<LogsResult>('dev_project_logs', { projectId: project.id, cursor: logCursor, limit: 200 });
    setLogs(previous => [...previous, ...(result.items || [])].slice(-500));
    setLogCursor(result.nextCursor ?? logCursor);
    setShowLogs(true);
  });
  const saveEntry = () => perform(async () => {
    onUpdate(await request<DevProject>('dev_update_project', { projectId: project.id, developmentEntry: entry.trim() }));
    notify('开发入口已保存。');
  });

  return <article className={`developer-project-card${expanded ? ' is-expanded' : ''}`} data-project-id={project.id}>
    <div className="developer-project-summary">
      <button className="developer-project-select" aria-label={`${expanded ? '收起' : '展开'} ${project.name} 的项目设置`} aria-expanded={expanded} aria-controls={detailsId} onClick={onToggle}>
        <span className="developer-project-copy"><span className="developer-project-title"><strong>{project.name}</strong><span className="developer-badge">开发中</span><span className="developer-version">v{project.version}</span></span><span className="developer-project-path" title={project.projectRoot}>{project.projectRoot}</span><span className="developer-project-meta"><span className={`status-dot${project.lastError ? ' indexing' : ''}`} />{project.lastError ? '需要处理' : projectMode(project)}{project.running && <b>运行中</b>}</span></span>
        <ChevronDown className="developer-project-chevron" size={16} aria-hidden="true" />
      </button>
      <div className="developer-project-card-actions"><button className="icon-button" title="打开项目目录" aria-label={`打开 ${project.name} 的目录`} disabled={unavailable} onClick={() => void perform(async () => { await request('dev_open_project_directory', { projectId: project.id }); })}><FolderOpen size={16} /></button><button className="button primary small" aria-label={`运行 ${project.name}`} disabled={unavailable} onClick={() => void runProject()}><Play size={13} />运行插件</button></div>
    </div>
    <section id={detailsId} className="developer-project-details" aria-label={`${project.name}项目设置`} hidden={!expanded}>
      <div className="developer-output-title"><div><h3>{project.name}</h3><code className="developer-plugin-id" aria-label="源码插件 ID">{sourcePluginId}</code></div><button className="button small" disabled={unavailable} onClick={() => void packProject()}><Package size={13} />打包插件</button></div>
      {sourcePluginId !== project.pluginId && <p className="helper developer-runtime-identity">开发运行 ID：<code>{project.pluginId}</code>。开发数据与正式插件分别保存，打包时保留源码插件 ID。</p>}
      {project.lastError && <div className="notice error" role="alert">{project.lastError}</div>}
      <div className="developer-run-form">{commands.length > 0 && <><label className="field-label" htmlFor={`developer-command-${project.id}`}>运行命令</label><select id={`developer-command-${project.id}`} className="text-input" value={commandId || commands[0].id} onChange={event => setCommandId(event.target.value)}>{commands.map(command => <option key={command.id} value={command.id}>{command.title} · {command.id}</option>)}</select><input className="text-input" aria-label={`${project.name}的命令输入文本`} value={query} onChange={event => setQuery(event.target.value)} placeholder="可选：传入命令文本" /></>}
        <button className="button small" disabled={unavailable} onClick={() => void readLogs()}><Terminal size={13} />查看日志</button>
      </div>
      {project.mode !== 'node' && <form className="developer-entry-form" onSubmit={event => { event.preventDefault(); void saveEntry(); }}>
        <label className="field-label" htmlFor={`developer-entry-${project.id}`}>开发入口</label><div className="developer-project-input"><input id={`developer-entry-${project.id}`} className="text-input" value={entry} onChange={event => setEntry(event.target.value)} placeholder="自动读取源码，或 http://127.0.0.1:5173/" /><button className="button small" type="submit" disabled={unavailable || entry.trim() === (project.developmentEntry || '')}>保存入口</button></div>
        <p className="helper">静态项目可填写 src/index.html。框架项目先在终端启动开发服务，再填写实际的本机地址；保存后在宿主中运行，前端热更新由开发服务处理。</p>
      </form>}
      {project.mode === 'server' && <p className="developer-service-hint">首次使用框架模板，请在项目目录执行 <code>npm install</code>，再运行 <code>npm run dev</code>。</p>}
      {packagePath && <p className="developer-package-result" role="status"><Check size={13} />插件包：<code>{packagePath}</code></p>}
      {showLogs && <section className="developer-output" aria-label={`${project.name}开发日志`}>
        <div className="developer-output-title"><strong>开发日志</strong><div className="developer-inline-actions">
          <button className="button small" disabled={unavailable} onClick={() => void readLogs()}><RefreshCw size={12} />刷新日志</button>
          <button className="icon-button" aria-label={`关闭 ${project.name} 的日志`} onClick={() => setShowLogs(false)}><X size={14} /></button>
        </div></div>
        {logs.length ? <pre>{logs.map(log => `${new Date(log.time).toLocaleTimeString()} [${log.level}] ${log.source}: ${log.message}`).join('\n')}</pre> : <p className="helper">暂时没有日志。</p>}
      </section>}
      <div className="developer-project-footer"><button className="button small danger" disabled={unavailable} onClick={() => setRemoving(true)}><Trash2 size={13} />移除开发项目</button></div>
      {removing && <div className="developer-remove-confirm"><p>移除“{project.name}”的开发登记？源码文件和插件数据会保留。</p><div className="developer-inline-actions"><button className="button small" disabled={unavailable} onClick={() => setRemoving(false)}>取消移除</button><button className="button small danger" disabled={unavailable} onClick={() => void perform(async () => { await request('dev_remove_project', { projectId: project.id }); onRemove(); notify('开发项目已移除，源码和插件数据已保留。'); })}>确认移除</button></div></div>}
      {busy && <div className="developer-busy" role="status"><LoaderCircle className="spin" size={15} />正在处理项目…</div>}
    </section>
  </article>;
}
