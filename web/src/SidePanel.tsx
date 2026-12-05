// 右侧面板：标签页形式，仿照 Codex——变更、文件预览、网页预览，新标签页可以搜文件或输入网址。
import { createElement, useEffect, useMemo, useState } from 'react';
import type { AgentId, FileEntry, FilePreview, ReviewItem, Task } from '../../shared/types.ts';
import { api } from './api.ts';
import { errorText, useT } from './i18n.ts';
import { AgentIcon, Icon, Markdown, agentName, copyText, desktop, sshHostOf } from './ui.tsx';
import { AnnotationList, Annotatable, OfficeView, PdfView, SheetView } from './Preview.tsx';
import { FileTree, FileTile } from './Files.tsx';
import { TextEditor, dropDraft, hasUnsaved } from './Editor.tsx';

export type PanelTab =
  | { id: string; kind: 'new' }
  | { id: string; kind: 'changes' }
  | { id: string; kind: 'file'; path: string }
  | { id: string; kind: 'url'; url: string };

const uid = () => Math.random().toString(36).slice(2, 9);
export const newTab = (): PanelTab => ({ id: uid(), kind: 'new' });
export const changesTab = (): PanelTab => ({ id: 'changes', kind: 'changes' });
export const fileTab = (path: string): PanelTab => ({ id: uid(), kind: 'file', path });

const looksLikeUrl = (s: string) => /^(https?:\/\/|localhost(:\d+)?|127\.0\.0\.1|[\w-]+(\.[\w-]+)+(\/|$|:\d))/i.test(s.trim()) && !/\s/.test(s.trim());
const normalizeUrl = (s: string) => (/^https?:\/\//i.test(s) ? s : `http://${s}`);
const fmtSize = (n: number) => (n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.ceil(n / 1024)} KB`);

export function SidePanel({ task, tabs, active, setTabs, setActive, refreshKey, isGit, onClose, tree, setTree }: {
  task: Task;
  /** 是否显示右边的文件树 */
  tree: boolean;
  setTree: (v: boolean) => void;
  tabs: PanelTab[];
  active: string;
  setTabs: (t: PanelTab[]) => void;
  setActive: (id: string) => void;
  refreshKey: string;
  isGit: boolean | null;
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
      || (x.kind === 'url' && tab.kind === 'url' && x.url === tab.url) || (x.kind === 'changes' && tab.kind === 'changes'));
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

  const title = (x: PanelTab) => (x.kind === 'new' ? t('panel.newTab') : x.kind === 'changes' ? t('panel.changes')
    : x.kind === 'file' ? x.path.split('/').pop() : x.url.replace(/^https?:\/\//, ''));
  const icon = (x: PanelTab) => (x.kind === 'changes' ? 'diff' : x.kind === 'file' ? 'file' : x.kind === 'url' ? 'globe' : 'plus');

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
          {cur?.kind === 'changes' && <DiffView task={task} refreshKey={refreshKey} isGit={isGit} openFile={(p) => open(fileTab(p))} />}
          {cur?.kind === 'file' && <FileView key={cur.path} task={task} path={cur.path} refreshKey={refreshKey} tree={tree} setTree={setTree} />}
          {cur?.kind === 'url' && <UrlView key={cur.url} url={cur.url} />}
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
  useEffect(() => {
    const id = window.setTimeout(() => api.files(task.id, q).then(setFiles).catch(() => setFiles([])), 120);
    return () => window.clearTimeout(id);
  }, [q, task.id]);
  const submit = () => {
    if (looksLikeUrl(q)) open({ id: uid(), kind: 'url', url: normalizeUrl(q.trim()) });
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
            <button type="button" className="newtab-card" onClick={() => open(changesTab())}><Icon name="diff" size={18} />{t('panel.changes')}</button>
          </div>
          <div className="newtab-label">{t('panel.allFiles')}</div>
          <div className="newtab-results">
            {files.slice(0, 200).map((f) => (
              <button key={f.path} type="button" className="menu-item" onClick={() => open({ id: uid(), kind: 'file', path: f.path })}>
                <FileIcon path={f.path} /><span className="grow mono ellipsis">{f.path}</span><span className="muted small">{fmtSize(f.size)}</span>
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

// ---------- 文件预览 ----------

const ext = (p: string) => (/\.([^./]+)$/.exec(p)?.[1] ?? '').toLowerCase();
const RENDERABLE = new Set(['md', 'markdown', 'html', 'htm', 'csv', 'tsv', 'svg']);
const OFFICE_ICON = new Set(['docx', 'doc', 'rtf', 'odt', 'pptx', 'ppt', 'odp', 'xlsx', 'xls', 'xlsm', 'ods']);

function FileIcon({ path }: { path: string }) {
  const e = ext(path);
  const color = e === 'pdf' ? 'var(--err)' : OFFICE_ICON.has(e) ? (e.startsWith('x') || e === 'ods' ? 'var(--ok)' : e.startsWith('p') || e === 'odp' ? 'var(--warn)' : 'var(--ag)') : ['md', 'markdown'].includes(e) ? 'var(--ag)' : ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg'].includes(e) ? 'var(--ok)' : undefined;
  return <span style={{ color, display: 'inline-flex' }}><Icon name="file" size={14} /></span>;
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
  const sep = task.agentCwd.includes('\\') ? '\\' : '/';
  // 远程项目的文件本机打不开
  const local = !!desktop && !sshHostOf(task.agentCwd);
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
        {file.kind === 'office' && local && (
          <button type="button" className="btn sm" title={t('edit.inOfficeHint')}
            onClick={() => desktop?.openPath(`${task.agentCwd}${sep}${path.replace(/\//g, sep)}`)}>
            <Icon name="edit" size={13} />{t(/\.(pptx?|odp)$/i.test(path) ? 'edit.inPowerPoint' : 'edit.inWord')}
          </button>
        )}
        <button type="button" className={`icon-btn${tree ? ' on' : ''}`} title={t('files.title')} aria-label={t('files.title')} aria-pressed={tree} onClick={() => setTree(!tree)}>
          <Icon name="list" size={15} />
        </button>
        {local && (
          <button type="button" className="icon-btn" title={t('panel.openExternal')} aria-label={t('panel.openExternal')}
            onClick={() => desktop?.openPath(`${task.agentCwd}${sep}${path.replace(/\//g, sep)}`)}>
            <Icon name="external" size={14} />
          </button>
        )}
      </div>
      {file.kind === 'pdf' && <PdfView key={`${refreshKey}|${rev}`} task={task} path={path} url={`${api.rawUrl(task.id, path)}&v=${encodeURIComponent(`${refreshKey.slice(-40)}.${file.mtime ?? ''}`)}`} />}
      {file.kind === 'office' && <OfficeView key={`${refreshKey}|${rev}`} task={task} path={path} />}
      {file.kind === 'sheet' && <SheetView key={`${refreshKey}|${rev}`} task={task} path={path} />}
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

// ---------- 网页预览 ----------

function UrlView({ url }: { url: string }) {
  const { t } = useT();
  return (
    <div className="url-view">
      <div className="file-bar">
        <Icon name="globe" size={13} /><span className="mono ellipsis grow">{url}</span>
        <a className="icon-btn" href={url} target="_blank" rel="noreferrer" title={t('panel.openExternal')} aria-label={t('panel.openExternal')}><Icon name="external" size={14} /></a>
      </div>
      {desktop
        // 桌面应用里用 <webview>（与界面隔离，不带任何本地权限）
        ? createElement('webview', { src: url, className: 'webview', partition: 'persist:aga-preview' })
        : <iframe src={url} className="webview" title={url} sandbox="allow-scripts allow-same-origin allow-forms" />}
    </div>
  );
}

// ---------- 变更 ----------

interface DiffFile { path: string; lines: { kind: 'add' | 'del' | 'ctx' | 'hunk'; text: string; newNo?: number; oldNo?: number }[] }

export function parseDiff(diff: string): DiffFile[] {
  const files: DiffFile[] = [];
  let cur: DiffFile | null = null;
  let oldNo = 0;
  let newNo = 0;
  for (const line of diff.split('\n')) {
    const f = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (f) { cur = { path: f[2], lines: [] }; files.push(cur); continue; }
    if (!cur) continue;
    const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(line);
    if (h) { oldNo = +h[1]; newNo = +h[2]; cur.lines.push({ kind: 'hunk', text: line }); continue; }
    if (/^(index |--- |\+\+\+ |new file|deleted file|similarity|rename |old mode|new mode|\\ No newline)/.test(line)) continue;
    if (line.startsWith('+')) cur.lines.push({ kind: 'add', text: line.slice(1), newNo: newNo++ });
    else if (line.startsWith('-')) cur.lines.push({ kind: 'del', text: line.slice(1), oldNo: oldNo++ });
    else if (line.startsWith(' ')) cur.lines.push({ kind: 'ctx', text: line.slice(1), newNo: newNo++, oldNo: oldNo++ });
  }
  return files;
}

function DiffView({ task, refreshKey, isGit, openFile }: { task: Task; refreshKey: string; isGit: boolean | null; openFile: (p: string) => void }) {
  const { t } = useT();
  const [diff, setDiff] = useState<string | null>(null);
  const load = () => api.diff(task.id).then((d) => setDiff(d.diff)).catch(() => setDiff(''));
  useEffect(() => { load(); }, [task.id, refreshKey]);
  const files = useMemo(() => parseDiff(diff ?? ''), [diff]);

  // 最近一次审查里带文件和行号、还没处理的意见，插到对应的行后面
  const comments = useMemo(() => {
    const out: { agent: AgentId; it: ReviewItem }[] = [];
    for (const m of [...task.messages].reverse()) {
      if (m.kind === 'agent' && m.role === 'review' && m.review) {
        for (const it of m.review.items) if (it.file && it.line && it.state === 'open') out.push({ agent: m.agent, it });
        break;
      }
    }
    return out;
  }, [task.messages]);
  const commentsFor = (path: string, newNo?: number) => (newNo == null ? [] : comments.filter((c) =>
    c.it.line === newNo && (path === c.it.file || path.endsWith(`/${c.it.file}`) || c.it.file!.endsWith(`/${path}`))));

  return (
    <div className="diff-view">
      <div className="file-bar">
        <span className="grow">{files.length ? t('diff.files', { n: files.length }) : t('diff.title')}</span>
        <button type="button" className="icon-btn" aria-label={t('diff.refresh')} title={t('diff.refresh')} onClick={load}><Icon name="refresh" size={14} /></button>
      </div>
      <div className="diff-scroll">
        {diff !== null && !files.length && <div className="pane-msg">{isGit === false ? t('diff.notGit') : t('diff.empty')}</div>}
        {files.map((f) => (
          <details key={f.path} className="diff-file" open>
            <summary>
              <span className="mono ellipsis grow">{f.path}</span>
              <span className="add">+{f.lines.filter((l) => l.kind === 'add').length}</span>
              <span className="del">−{f.lines.filter((l) => l.kind === 'del').length}</span>
              <button type="button" className="icon-btn sm" title={t('diff.preview')} aria-label={`${t('diff.preview')} ${f.path}`}
                onClick={(e) => { e.preventDefault(); openFile(f.path); }}>
                <Icon name="external" size={13} />
              </button>
            </summary>
            <div className="diff-lines">
              {f.lines.map((l, i) => (
                <div key={i}>
                  <div className={`diff-line ${l.kind}`}>
                    <span className="ln">{l.kind === 'del' ? l.oldNo : l.kind === 'hunk' ? '' : l.newNo}</span>
                    <span className="sg">{l.kind === 'add' ? '+' : l.kind === 'del' ? '−' : ''}</span>
                    <span>{l.text}</span>
                  </div>
                  {l.kind !== 'del' && commentsFor(f.path, l.newNo).map(({ agent, it }) => (
                    <div key={it.id} className="diff-comment">
                      <div className="row"><AgentIcon agent={agent} size={14} /><b className="small">{agentName(agent)}</b><span className={`pill ${it.severity}`}>{t(`review.${it.severity}`)}</span></div>
                      {it.title}
                    </div>
                  ))}
                </div>
              ))}
            </div>
          </details>
        ))}
      </div>
      <div className="pane-foot">{t('diff.footer')}</div>
    </div>
  );
}
