// 右侧面板：标签页形式，仿照 Codex——源代码管理（Git）、文件预览、网页预览，新标签页可以搜文件或输入网址。
import { Fragment, Suspense, useEffect, useMemo, useState, type ReactNode } from 'react';
import type { FileEntry, FilePreview, Task } from '../../shared/types.ts';
import { api } from './api.ts';
import { errorText, useT } from './i18n.ts';
import { Icon, Markdown, copyText, desktop, sshHostOf } from './ui.tsx';
import { AnnotationList, Annotatable, OfficeView, PdfView, SheetView } from './Preview.tsx';
import { FileTree, FileTile, buildTree, countFiles, type Node as TreeNode } from './Files.tsx';
import { TextEditor, dropDraft, hasUnsaved } from './Editor.tsx';
import { BrowserView } from './BrowserView.tsx';
import { canonUrl, looksLikeUrl, normalizeUrl, sameUrl, urlTabLabel } from './browserUrl.ts';
import { GitView } from './git/GitView.tsx';
import { workRoot } from './worktree.ts';
import { useEditorFor } from './agaPlugins.ts';

export type PanelTab =
  | { id: string; kind: 'new' }
  | { id: string; kind: 'changes' }
  | { id: string; kind: 'file'; path: string }
  /** 网址和标题跟着网页里的跳转更新 */
  | { id: string; kind: 'url'; url: string; title?: string }
  /** 终端停在右侧面板时：整个终端区（里面还有自己的终端标签）作为一个标签，只有一个 */
  | { id: string; kind: 'terminal' };

const uid = () => Math.random().toString(36).slice(2, 9);
export const newTab = (): PanelTab => ({ id: uid(), kind: 'new' });
export const changesTab = (): PanelTab => ({ id: 'changes', kind: 'changes' });
export const TERMINAL_TAB_ID = 'terminal';
export const terminalTab = (): PanelTab => ({ id: TERMINAL_TAB_ID, kind: 'terminal' });
export const fileTab = (path: string): PanelTab => ({ id: uid(), kind: 'file', path });
export const urlTab = (url: string): PanelTab => ({ id: uid(), kind: 'url', url });

const fmtSize = (n: number) => (n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.ceil(n / 1024)} KB`);

export function SidePanel({ task, tabs, active, setTabs, updateTab, setActive, refreshKey, onClose, tree, setTree, gitAi, projectPath, openTerminal, terminal }: {
  task: Task;
  /** 终端标签的内容（终端停在右侧面板时） */
  terminal?: ReactNode;
  /** 设置里打开了“用 AI 起草提交说明”（Git 视图里才有 ✦ 按钮） */
  gitAi: boolean;
  /** 项目路径（Git 视图初始化仓库用） */
  projectPath: string | null;
  /** 在任务的项目里打开底部终端（Git 视图“在这里打开终端”） */
  openTerminal: () => void;
  /** 是否显示右边的文件树 */
  tree: boolean;
  setTree: (v: boolean) => void;
  tabs: PanelTab[];
  active: string;
  setTabs: (t: PanelTab[]) => void;
  /** 改一个网页标签的网址 / 标题（按最新的标签列表改，不会互相覆盖） */
  updateTab: (id: string, patch: { url?: string; title?: string }) => void;
  setActive: (id: string) => void;
  refreshKey: string;
  onClose: () => void;
}) {
  const { t } = useT();
  const cur = tabs.find((x) => x.id === active) ?? tabs[0];
  const [, redraw] = useState(0);
  useEffect(() => {
    const on = () => redraw((n) => n + 1);
    window.addEventListener('aga-draft', on);
    return () => window.removeEventListener('aga-draft', on);
  }, []);
  // 这个任务里 agent 新建 / 改过的文件（后面的运行覆盖前面的；新建过的一直算新建）
  const touched = useMemo(() => {
    const m = new Map<string, 'new' | 'modified'>();
    for (const msg of task.messages) {
      if (msg.kind !== 'agent') continue;
      for (const f of msg.files ?? []) if (m.get(f.path) !== 'new') m.set(f.path, f.status);
    }
    return m;
  }, [task.messages]);

  const open = (tab: PanelTab) => {
    // 同一个文件或网址只开一个标签
    const same = tabs.find((x) => (x.kind === 'file' && tab.kind === 'file' && x.path === tab.path)
      || (x.kind === 'url' && tab.kind === 'url' && sameUrl(x.url, tab.url)) || (x.kind === 'changes' && tab.kind === 'changes')
      || (x.kind === 'terminal' && tab.kind === 'terminal'));
    if (same) { setActive(same.id); return; }
    // 新标签页被内容替换
    const next = cur?.kind === 'new' ? tabs.map((x) => (x.id === cur.id ? tab : x)) : [...tabs, tab];
    setTabs(next);
    setActive(tab.id);
  };
  const close = (id: string) => {
    const tab = tabs.find((x) => x.id === id);
    if (tab?.kind === 'file' && hasUnsaved(task.id, tab.path)) {
      if (!confirm(t('edit.closeConfirm', { file: tab.path.split('/').pop() ?? '' }))) return;
      dropDraft(task.id, tab.path);
    }
    const idx = tabs.findIndex((x) => x.id === id);
    const next = tabs.filter((x) => x.id !== id);
    if (!next.length && !tree) { onClose(); return; }
    setTabs(next);
    if (active === id) setActive(next[Math.max(0, idx - 1)].id);
  };

  const title = (x: PanelTab) => (x.kind === 'new' ? t('panel.newTab') : x.kind === 'changes' ? t('git.tab') : x.kind === 'terminal' ? t('term.title')
    : x.kind === 'file' ? x.path.split('/').pop() : urlTabLabel(x.url, x.title));
  const icon = (x: PanelTab) => (x.kind === 'changes' ? 'branch' : x.kind === 'terminal' ? 'terminal' : x.kind === 'file' ? 'file' : x.kind === 'url' ? 'globe' : 'plus');

  return (
    <aside className="side-panel" aria-label={t('task.togglePanel')}>
      <div className="tabs" role="tablist">
        {tabs.map((x) => (
          <div key={x.id} className={`tab${x.id === cur?.id ? ' active' : ''}`} role="tab" aria-selected={x.id === cur?.id}>
            <button type="button" className="tab-main" onClick={() => setActive(x.id)} title={x.kind === 'file' ? x.path : x.kind === 'url' ? x.url : undefined}>
              <Icon name={icon(x)} size={13} /><span className="ellipsis">{title(x)}</span>
              {x.kind === 'file' && hasUnsaved(task.id, x.path) && <span className="unsaved-dot" aria-label={t('edit.unsaved')} />}
            </button>
            <button type="button" className="tab-x" aria-label={t('panel.close')} onClick={() => close(x.id)}><Icon name="x" size={12} /></button>
          </div>
        ))}
        <button type="button" className="icon-btn" aria-label={t('panel.newTab')} title={t('panel.newTab')}
          onClick={() => { const n = newTab(); setTabs([...tabs, n]); setActive(n.id); }}>
          <Icon name="plus" size={14} />
        </button>
        <span className="spacer" />
        <button type="button" className="icon-btn" aria-label={t('files.title')} title={t('files.title')} aria-pressed={tree} onClick={() => setTree(!tree)}>
          <Icon name="sidebar" size={15} />
        </button>
        <button type="button" className="icon-btn" aria-label={t('panel.close')} title={t('panel.close')} onClick={onClose}>
          <Icon name="x" size={15} />
        </button>
      </div>
      <div className="panel-row">
        <div className="tab-body">
          {!cur && <div className="pane-msg muted">{t('files.pick')}</div>}
          {cur?.kind === 'new' && <NewTabPage task={task} open={open} />}
          {cur?.kind === 'changes' && (
            <GitView key={task.id} task={task} refreshKey={refreshKey} aiOn={gitAi} projectPath={projectPath}
              openFile={(p) => open(fileTab(p))} openTerminal={openTerminal} />
          )}
          {cur?.kind === 'terminal' && terminal}
          {cur?.kind === 'file' && <FileView key={cur.path} task={task} path={cur.path} refreshKey={refreshKey} tree={tree} setTree={setTree} />}
          {/* 网页标签一直挂着（不是当前的就藏起来），切换标签时不会重新加载 */}
          {tabs.map((x) => x.kind === 'url' && (
            <BrowserView key={x.id} url={x.url} active={x.id === cur?.id}
              onUrl={(url) => updateTab(x.id, { url })} onTitle={(title) => updateTab(x.id, { title })} />
          ))}
        </div>
        {tree && (
          <FileTree task={task} refreshKey={refreshKey} activePath={cur?.kind === 'file' ? cur.path : null}
            onOpen={(p) => open(fileTab(p))} touched={touched} />
        )}
      </div>
    </aside>
  );
}

// ---------- 新标签页 ----------

function NewTabPage({ task, open }: { task: Task; open: (t: PanelTab) => void }) {
  const { t } = useT();
  const [q, setQ] = useState('');
  const [files, setFiles] = useState<FileEntry[]>([]);
  // 没在搜索时列整个项目（按文件夹分组，默认都折叠）；搜索时平铺匹配到的文件
  const searching = !!q.trim();
  useEffect(() => {
    const id = window.setTimeout(() => api.files(task.id, q, !searching).then(setFiles).catch(() => setFiles([])), 120);
    return () => window.clearTimeout(id);
  }, [q, task.id]);
  const [openDirs, setOpenDirs] = useState<Record<string, boolean>>({});
  const tree = useMemo(() => (searching ? [] : buildTree(files)), [files, searching]);
  const row = (n: TreeNode, depth: number): ReactNode => {
    const pad = { paddingLeft: 10 + depth * 16 };
    if (!n.dir) {
      return (
        <button key={`f:${n.path}`} type="button" className="menu-item" style={pad} title={n.path} onClick={() => open({ id: uid(), kind: 'file', path: n.path })}>
          <FileIcon path={n.path} /><span className="grow mono ellipsis">{n.name}</span><span className="muted small">{fmtSize(n.size ?? 0)}</span>
        </button>
      );
    }
    const expanded = !!openDirs[n.path];
    return (
      <Fragment key={`d:${n.path}`}>
        <button type="button" className="menu-item newtab-dir" style={pad} title={n.path} aria-expanded={expanded}
          onClick={() => setOpenDirs((o) => ({ ...o, [n.path]: !o[n.path] }))}>
          <Icon name={expanded ? 'chevronDown' : 'chevronRight'} size={12} className="newtab-chev" />
          <Icon name="folder" size={14} />
          <span className="grow mono ellipsis">{n.name}</span>
          <span className="muted small">{t('panel.dirCount', { n: countFiles(n) })}</span>
        </button>
        {expanded && n.children.map((c) => row(c, depth + 1))}
      </Fragment>
    );
  };
  const submit = () => {
    if (looksLikeUrl(q)) open({ id: uid(), kind: 'url', url: canonUrl(normalizeUrl(q.trim())) });
    else if (files[0]) open({ id: uid(), kind: 'file', path: files[0].path });
  };
  return (
    <div className="newtab">
      <form className="newtab-search" onSubmit={(e) => { e.preventDefault(); submit(); }}>
        <Icon name="search" size={15} />
        <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('panel.search')} aria-label={t('panel.search')} />
      </form>
      {q.trim() ? (
        <div className="newtab-results">
          {looksLikeUrl(q) && (
            <button type="button" className="menu-item" onClick={submit}><Icon name="globe" size={14} /><span className="grow ellipsis">{normalizeUrl(q.trim())}</span></button>
          )}
          {files.slice(0, 40).map((f) => (
            <button key={f.path} type="button" className="menu-item" onClick={() => open({ id: uid(), kind: 'file', path: f.path })}>
              <FileIcon path={f.path} /><span className="grow mono ellipsis">{f.path}</span>
            </button>
          ))}
          {!files.length && !looksLikeUrl(q) && <div className="pop-note">{t('panel.noResults')}</div>}
        </div>
      ) : (
        <>
          <div className="newtab-label">{t('panel.open')}</div>
          <div className="newtab-cards">
            <button type="button" className="newtab-card" onClick={() => open(changesTab())}><Icon name="branch" size={18} />{t('git.tab')}</button>
          </div>
          <div className="newtab-label">{t('panel.allFiles')}</div>
          <div className="newtab-results">
            {tree.map((n) => row(n, 0))}
            {files.length >= 5000 && <div className="pop-note">{t('files.truncated')}</div>}
          </div>
        </>
      )}
    </div>
  );
}

// ---------- 文件预览 ----------

const ext = (p: string) => (/\.([^./]+)$/.exec(p)?.[1] ?? '').toLowerCase();
const RENDERABLE = new Set(['md', 'markdown', 'html', 'htm', 'csv', 'tsv', 'svg']);
/** 文件图标统一灰色：颜色只留给 agent 图标和状态 */
function FileIcon(_: { path: string }) {
  return <span className="file-icon"><Icon name="file" size={14} /></span>;
}

function FileView({ task, path, refreshKey, tree, setTree }: { task: Task; path: string; refreshKey: string; tree: boolean; setTree: (v: boolean) => void }) {
  const { t } = useT();
  const [file, setFile] = useState<FilePreview | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const e = ext(path);
  const canRender = RENDERABLE.has(e);
  const [rendered, setRendered] = useState(canRender);
  // 编辑：文本文件可以直接改；有没保存的草稿时重新打开也直接进编辑
  const [editing, setEditing] = useState(() => hasUnsaved(task.id, path));
  const [, setDirtyTick] = useState(0);
  const [live, setLive] = useState<string | null>(null);
  // 编辑器插件（Office 编辑，插件页里打开后才有）：接管 Word / PowerPoint / Excel 的编辑
  const plug = useEditorFor(path);
  // 灰掉的 ✎ 被点了：在文件栏下面说一句为什么
  const [whyNot, setWhyNot] = useState<string | null>(null);
  // 编辑时插件被关掉了（插件页、设置页或别的窗口）：草稿已经丢掉，回到预览
  useEffect(() => {
    if (!plug && editing && file && (file.kind === 'office' || file.kind === 'sheet')) { dropDraft(task.id, path); setEditing(false); }
  }, [plug]);
  // 文件在外部改了（例如在 Word 里编辑后切回来）：重新读一下，变了就刷新预览
  const [rev, setRev] = useState(0);
  const load = () => api.file(task.id, path).then((f) => {
    setFile((old) => {
      if (old && old.kind !== 'text' && (old.mtime !== f.mtime || old.size !== f.size)) setRev((r) => r + 1);
      return f;
    });
    setErr(null);
  }).catch((x) => setErr(String(x?.message ?? x)));
  useEffect(() => { load(); }, [task.id, path, refreshKey]);
  useEffect(() => {
    const onFocus = () => { if (!editing) load(); };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [task.id, path, editing]);

  if (err) return <div className="pane-msg">{errorText(t, err)}</div>;
  if (!file) return <div className="pane-msg muted">…</div>;
  const dir = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
  // 独立副本任务：文件在副本里
  const root = workRoot(task);
  const sep = root.includes('\\') ? '\\' : '/';
  // 远程项目的文件本机打不开
  const local = !!desktop && !sshHostOf(task.agentCwd);
  // 编辑器插件能不能接管：旧格式 / 远程项目只能预览（按钮灰掉，悬停说原因）
  const plugWhyNot = plug?.readOnly ?? (plug && sshHostOf(task.agentCwd) ? 'oe.remote' : undefined);
  const plugEdit = !!plug && !plugWhyNot && (file.kind === 'office' || file.kind === 'sheet');
  // 插件打开时 “在 Word 中编辑” 按钮收起来，↗ 的提示改成在哪个软件里打开
  const openTitle = plug && (file.kind === 'office' || file.kind === 'sheet')
    ? t(/\.(pptx?|odp)$/i.test(path) ? 'oe.inPowerPoint' : file.kind === 'sheet' ? 'oe.inExcel' : 'oe.inWord') : t('panel.openExternal');
  return (
    <div className="file-view">
      <div className="file-bar">
        <FileTile path={path} size={22} />
        <span className="ellipsis grow file-bar-name" title={path}>{path}</span>
        {canRender && file.kind === 'text' && (
          <div className="view-toggle" role="group">
            <button type="button" aria-pressed={rendered} title={t('panel.rendered')} aria-label={t('panel.rendered')} onClick={() => setRendered(true)}><Icon name="eye" size={15} /></button>
            <button type="button" aria-pressed={!rendered} title={t('panel.source')} aria-label={t('panel.source')} onClick={() => setRendered(false)}><Icon name="code" size={15} /></button>
          </div>
        )}
        {file.kind === 'text' && (
          <button type="button" className={`icon-btn${editing ? ' on' : ''}`} title={editing ? t('edit.stop') : t('edit.start')} aria-label={editing ? t('edit.stop') : t('edit.start')}
            aria-pressed={editing}
            onClick={() => {
              if (editing && hasUnsaved(task.id, path) && !confirm(t('edit.leaveConfirm'))) return;
              if (editing) dropDraft(task.id, path);
              setEditing(!editing);
            }}>
            <Icon name="edit" size={14} />
          </button>
        )}
        {file.kind === 'text' && !editing && (
          <button type="button" className="icon-btn" title={t('msg.copy')} aria-label={t('msg.copy')} onClick={() => copyText(file.content ?? '')}>
            <Icon name="copy" size={14} />
          </button>
        )}
        {file.kind === 'office' && local && !plug && (
          <button type="button" className="btn sm" title={t('edit.inOfficeHint')}
            onClick={() => desktop?.openPath(`${root}${sep}${path.replace(/\//g, sep)}`)}>
            <Icon name="edit" size={13} />{t(/\.(pptx?|odp)$/i.test(path) ? 'edit.inPowerPoint' : 'edit.inWord')}
          </button>
        )}
        {plug && plugEdit && (
          // 插件打开时：带文字的“编辑”按钮（在 Word 里打开改用右边的 ↗）
          <button type="button" className={`btn sm${editing ? ' on' : ''}`} data-oe-edit="" aria-pressed={editing}
            onClick={() => {
              if (editing && hasUnsaved(task.id, path) && !confirm(t('edit.leaveConfirm'))) return;
              if (editing) dropDraft(task.id, path);
              setEditing(!editing);
            }}>
            <Icon name="edit" size={13} />{editing ? t('oe.stop') : t('oe.edit')}
          </button>
        )}
        {plug && plugWhyNot && (file.kind === 'office' || file.kind === 'sheet') && (
          // 旧格式、远程项目：灰掉；悬停或点一下说明为什么（用 aria-disabled，禁用的按钮不显示提示）
          <button type="button" className="icon-btn" data-oe-edit="" title={t(plugWhyNot)} aria-label={t('oe.edit')} aria-disabled
            onClick={() => setWhyNot(whyNot ? null : t(plugWhyNot))}>
            <Icon name="edit" size={14} />
          </button>
        )}
        <button type="button" className={`icon-btn${tree ? ' on' : ''}`} title={t('files.title')} aria-label={t('files.title')} aria-pressed={tree} onClick={() => setTree(!tree)}>
          <Icon name="list" size={15} />
        </button>
        {local && (
          <button type="button" className="icon-btn" title={openTitle} aria-label={openTitle}
            onClick={() => desktop?.openPath(`${root}${sep}${path.replace(/\//g, sep)}`)}>
            <Icon name="external" size={14} />
          </button>
        )}
      </div>
      {whyNot && plugWhyNot && <div className="file-note" role="status">{whyNot}</div>}
      {editing && plugEdit && plug && (
        <Suspense fallback={<div className="pane-msg muted"><span className="spinner" /> {t('oe.loading')}</div>}>
          <plug.plugin.Editor task={task} path={path} file={file}
            onSaved={(r) => { setFile({ ...file, mtime: r.mtime, size: r.size }); setRev((n) => n + 1); }}
            onExit={() => { dropDraft(task.id, path); setEditing(false); }} />
        </Suspense>
      )}
      {file.kind === 'pdf' && <PdfView key={`${refreshKey}|${rev}`} task={task} path={path} url={`${api.rawUrl(task.id, path)}&v=${encodeURIComponent(`${refreshKey.slice(-40)}.${file.mtime ?? ''}`)}`} />}
      {file.kind === 'office' && !(editing && plugEdit) && <OfficeView key={`${refreshKey}|${rev}`} task={task} path={path} />}
      {file.kind === 'sheet' && !(editing && plugEdit) && <SheetView key={`${refreshKey}|${rev}`} task={task} path={path} />}
      {file.kind === 'image' && <div className="img-wrap"><img src={file.content} alt={path} /></div>}
      {file.kind === 'binary' && <div className="pane-msg">{t('panel.binary')}</div>}
      {file.kind === 'too-large' && <div className="pane-msg">{t('panel.tooLarge', { size: fmtSize(file.size) })}</div>}
      {file.kind === 'text' && editing && (
        <div className={`edit-split${rendered && canRender && e !== 'html' && e !== 'htm' ? ' with-preview' : ''}`}>
          <TextEditor taskId={task.id} path={path} content={file.content ?? ''} mtime={file.mtime}
            onDirty={() => setDirtyTick((n) => n + 1)} onText={setLive}
            onSaved={(text, mtime) => setFile({ ...file, content: text, mtime })} />
          {rendered && canRender && e !== 'html' && e !== 'htm' && <div className="edit-preview"><Rendered ext={e} text={live ?? file.content ?? ''} base={dir} /></div>}
        </div>
      )}
      {file.kind === 'text' && !editing && (
        <>
          {rendered && canRender && e !== 'html' && e !== 'htm' && e !== 'svg'
            ? <Annotatable task={task} path={path} className="annot-scroll"><Rendered ext={e} text={file.content ?? ''} base={dir} /></Annotatable>
            : rendered && canRender ? <Rendered ext={e} text={file.content ?? ''} base={dir} />
              : <Annotatable task={task} path={path} className="annot-scroll" lineOf={lineOf}><CodeView text={file.content ?? ''} /></Annotatable>}
          <AnnotationList task={task} path={path} />
        </>
      )}
    </div>
  );
}

function Rendered({ ext: e, text, base }: { ext: string; text: string; base: string }) {
  if (e === 'md' || e === 'markdown') return <div className="md-preview"><Markdown text={text} doc base={base} /></div>;
  if (e === 'csv' || e === 'tsv') return <CsvView text={text} sep={e === 'tsv' ? '\t' : ','} />;
  if (e === 'svg') return <div className="img-wrap"><img src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(text)}`} alt="" /></div>;
  // 网页：放进完全隔离的沙箱（不运行脚本、不能访问 AGA）
  return <iframe className="webview html-preview" sandbox="" srcDoc={text} title="preview" />;
}

function parseCsv(text: string, sep: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let q = false;
  for (let i = 0; i < text.length && rows.length < 2000; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') q = false; else cell += c;
    } else if (c === '"') q = true;
    else if (c === sep) { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

function CsvView({ text, sep }: { text: string; sep: string }) {
  const rows = useMemo(() => parseCsv(text, sep), [text, sep]);
  const [head, ...body] = rows;
  return (
    <div className="csv-view">
      <table>
        {head && <thead><tr><th className="ln" />{head.map((h, i) => <th key={i}>{h}</th>)}</tr></thead>}
        <tbody>{body.map((r, i) => <tr key={i}><td className="ln">{i + 1}</td>{r.map((c, j) => <td key={j}>{c}</td>)}</tr>)}</tbody>
      </table>
    </div>
  );
}

/** 代码视图里选中的文字从第几行开始 */
const lineOf = (range: Range) => {
  const el = (range.startContainer.nodeType === 1 ? range.startContainer as HTMLElement : range.startContainer.parentElement)?.closest('[data-ln]') as HTMLElement | null;
  return el ? Number(el.dataset.ln) : undefined;
};

function CodeView({ text }: { text: string }) {
  const lines = text.split('\n');
  return (
    <div className="code-view">
      {lines.map((l, i) => (
        <div key={i} className="code-line" data-ln={i + 1}><span className="ln">{i + 1}</span><span className="code-text">{l || ' '}</span></div>
      ))}
    </div>
  );
}

// ---------- 源代码管理 ----------
// 原来的“变更”标签现在是 Git 视图（web/src/git/）；整个工作区的差异在里面的“全部改动”。parseDiff 在 shared/diff.ts，行渲染是 git/DiffPane.tsx 的 DiffLines。
