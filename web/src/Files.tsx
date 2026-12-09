// 文件卡片（agent 新建的文件，仿 Codex）和项目文件树（仿 Claude Code 的文件面板）。
import { useEffect, useMemo, useState } from 'react';
import type { FileEntry, Task, TouchedFile } from '../../shared/types.ts';
import { api } from './api.ts';
import { useT } from './i18n.ts';
import { Icon, Popover, copyText, desktop, sshHostOf } from './ui.tsx';
import { workRoot } from './worktree.ts';

const ext = (p: string) => (/\.([^./]+)$/.exec(p)?.[1] ?? '').toLowerCase();
const baseName = (p: string) => p.split('/').pop() ?? p;

/** 文件类型：卡片上的标签和说明（不分颜色，图标统一灰色） */
export function fileKind(path: string): { tag: string; key: string } {
  const e = ext(path);
  if (e === 'pdf') return { tag: 'PDF', key: 'pdf' };
  if (['docx', 'doc', 'rtf', 'odt'].includes(e)) return { tag: 'DOC', key: 'word' };
  if (['pptx', 'ppt', 'odp'].includes(e)) return { tag: 'PPT', key: 'slides' };
  if (['xlsx', 'xls', 'xlsm', 'ods', 'csv', 'tsv'].includes(e)) return { tag: e === 'csv' || e === 'tsv' ? 'CSV' : 'XLS', key: 'sheet' };
  if (['md', 'markdown'].includes(e)) return { tag: 'MD', key: 'markdown' };
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico'].includes(e)) return { tag: 'IMG', key: 'image' };
  if (['html', 'htm'].includes(e)) return { tag: 'HTML', key: 'web' };
  if (['txt', 'log'].includes(e)) return { tag: 'TXT', key: 'text' };
  if (['json', 'yaml', 'yml', 'toml', 'xml', 'ini'].includes(e)) return { tag: e.toUpperCase().slice(0, 4), key: 'data' };
  if (e) return { tag: e.toUpperCase().slice(0, 4), key: 'code' };
  return { tag: 'FILE', key: 'file' };
}

/** 项目里的相对路径 → 本机的完整路径（给桌面外壳打开用） */
export function fullPath(task: Task, rel: string) {
  // 独立副本任务：文件在副本里
  const root = workRoot(task);
  const sep = root.includes('\\') ? '\\' : '/';
  return `${root}${sep}${rel.replace(/\//g, sep)}`;
}

export function FileTile({ path, size = 40 }: { path: string; size?: number }) {
  const k = fileKind(path);
  return (
    <span className="file-tile" style={{ width: size, height: size }} aria-hidden="true">
      <svg width={size * 0.5} height={size * 0.5} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round">
        <path d="M6 3h8l5 5v12a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z" fill="currentColor" fillOpacity="0.18" />
        <path d="M14 3v5h5" />
      </svg>
      <span className="file-tile-tag">{k.tag}</span>
    </span>
  );
}

/** agent 新建的文件：卡片 + “打开”按钮（主按钮在 AGA 里预览，箭头里有其他打开方式） */
export function FileCard({ task, file, onPreview }: { task: Task; file: TouchedFile; onPreview?: (path: string) => void }) {
  const { t } = useT();
  const [menu, setMenu] = useState(false);
  const k = fileKind(file.path);
  const full = fullPath(task, file.path);
  // 远程项目的文件本机打不开
  const remote = !!sshHostOf(task.agentCwd);
  return (
    <div className="file-card">
      <FileTile path={file.path} />
      <button type="button" className="file-card-text" onClick={() => onPreview?.(file.path)} title={file.path}>
        <span className="file-card-name ellipsis">{baseName(file.path)}</span>
        <span className="file-card-kind">{t(`kind.${k.key}`)}{file.path.includes('/') ? ` · ${file.path.slice(0, file.path.lastIndexOf('/'))}` : ''}</span>
      </button>
      <span className="pop-anchor">
        <span className="open-split">
          <button type="button" className="open-main" onClick={() => onPreview?.(file.path)}>{t('files.open')}</button>
          <button type="button" className="open-more" aria-label={t('files.openWith')} aria-haspopup="menu" aria-expanded={menu} onClick={() => setMenu(!menu)}>
            <Icon name="chevronDown" size={13} />
          </button>
        </span>
        <Popover menu label={t('files.openWith')} open={menu} onClose={() => setMenu(false)} anchor="bottom-right" className="menu-pop">
          <button type="button" role="menuitem" tabIndex={-1} className="menu-row" onClick={() => { setMenu(false); onPreview?.(file.path); }}>
            <Icon name="eye" size={16} /><span className="label">{t('files.previewInAga')}</span>
          </button>
          {desktop && !remote && (
            <button type="button" role="menuitem" tabIndex={-1} className="menu-row" onClick={() => { setMenu(false); desktop?.openPath(full); }}>
              <Icon name="external" size={16} /><span className="label">{t('files.openDefault')}</span>
            </button>
          )}
          {desktop?.showInFolder && !remote && (
            <button type="button" role="menuitem" tabIndex={-1} className="menu-row" onClick={() => { setMenu(false); desktop?.showInFolder?.(full); }}>
              <Icon name="folder" size={16} /><span className="label">{t('files.showInFolder')}</span>
            </button>
          )}
          <button type="button" role="menuitem" tabIndex={-1} className="menu-row" onClick={() => { setMenu(false); copyText(full); }}>
            <Icon name="copy" size={16} /><span className="label">{t('files.copyPath')}</span>
          </button>
        </Popover>
      </span>
    </div>
  );
}

// ---------- 文件树 ----------

export interface Node { name: string; path: string; dir: boolean; children: Node[]; size?: number }

/** 文件夹里一共有几个文件（含子文件夹） */
export function countFiles(n: Node): number {
  return n.dir ? n.children.reduce((s, c) => s + countFiles(c), 0) : 1;
}

export function buildTree(files: FileEntry[]): Node[] {
  const root: Node = { name: '', path: '', dir: true, children: [] };
  for (const f of files) {
    const parts = f.path.split('/');
    let cur = root;
    parts.forEach((name, i) => {
      const path = parts.slice(0, i + 1).join('/');
      const isDir = i < parts.length - 1;
      let next = cur.children.find((c) => c.name === name && c.dir === isDir);
      if (!next) { next = { name, path, dir: isDir, children: [], ...(isDir ? {} : { size: f.size }) }; cur.children.push(next); }
      cur = next;
    });
  }
  // 文件夹在前，按名字排
  const sort = (n: Node) => {
    n.children.sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1));
    n.children.forEach(sort);
  };
  sort(root);
  return root.children;
}

export function FileTree({ task, refreshKey, activePath, onOpen, touched }: {
  task: Task;
  refreshKey: string;
  activePath: string | null;
  onOpen: (path: string) => void;
  /** 这个任务里新建 / 改过的文件，树里标出来 */
  touched: Map<string, 'new' | 'modified'>;
}) {
  const { t } = useT();
  const [files, setFiles] = useState<FileEntry[] | null>(null);
  const [q, setQ] = useState('');
  const [open, setOpen] = useState<Record<string, boolean>>(() => {
    try { return JSON.parse(localStorage.getItem(`aga.tree.${workRoot(task)}`) ?? '{}'); } catch { return {}; }
  });
  useEffect(() => {
    api.files(task.id, '', true).then(setFiles).catch(() => setFiles([]));
  }, [task.id, refreshKey]);
  const treeKey = `aga.tree.${workRoot(task)}`;
  useEffect(() => { localStorage.setItem(treeKey, JSON.stringify(open)); }, [open, treeKey]);
  // 打开的文件所在的文件夹自动展开
  useEffect(() => {
    if (!activePath?.includes('/')) return;
    const parts = activePath.split('/').slice(0, -1);
    const add: Record<string, boolean> = {};
    parts.forEach((_, i) => { add[parts.slice(0, i + 1).join('/')] = true; });
    setOpen((o) => ({ ...o, ...add }));
  }, [activePath]);

  const query = q.trim().toLowerCase();
  const shown = useMemo(() => (files ?? []).filter((f) => !query || f.path.toLowerCase().includes(query)), [files, query]);
  const tree = useMemo(() => buildTree(shown), [shown]);
  const allDirs = useMemo(() => {
    const d = new Set<string>();
    for (const f of files ?? []) { const p = f.path.split('/'); for (let i = 1; i < p.length; i++) d.add(p.slice(0, i).join('/')); }
    return [...d];
  }, [files]);
  // 文件夹里有新文件时，文件夹也带个点
  const dirMark = useMemo(() => {
    const m = new Set<string>();
    for (const p of touched.keys()) { const parts = p.split('/'); for (let i = 1; i < parts.length; i++) m.add(parts.slice(0, i).join('/')); }
    return m;
  }, [touched]);

  const row = (n: Node, depth: number): React.ReactNode => {
    const expanded = !!query || !!open[n.path];
    const mark = n.dir ? (dirMark.has(n.path) ? 'dir' : null) : touched.get(n.path) ?? null;
    return (
      <div key={`${n.dir ? 'd' : 'f'}:${n.path}`}>
        <button type="button" className={`tree-row${!n.dir && n.path === activePath ? ' active' : ''}`} style={{ paddingLeft: 8 + depth * 14 }}
          title={n.path} aria-expanded={n.dir ? expanded : undefined}
          onClick={() => (n.dir ? setOpen({ ...open, [n.path]: !open[n.path] }) : onOpen(n.path))}>
          {n.dir
            ? <Icon name={expanded ? 'chevronDown' : 'chevronRight'} size={12} className="tree-chev" />
            : <span className="tree-dot" />}
          <span className="ellipsis grow">{n.name}</span>
          {mark && <span className={`tree-mark ${mark}`} title={mark === 'new' ? t('files.new') : mark === 'modified' ? t('files.modified') : undefined}>{mark === 'new' ? 'N' : mark === 'modified' ? 'M' : '•'}</span>}
        </button>
        {n.dir && expanded && n.children.map((c) => row(c, depth + 1))}
      </div>
    );
  };

  return (
    <div className="file-tree" aria-label={t('files.title')}>
      <div className="tree-top">
        <div className="tree-search">
          <Icon name="search" size={13} />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('files.filter')} aria-label={t('files.filter')} />
        </div>
        <button type="button" className="icon-btn sm" title={t('files.expandAll')} aria-label={t('files.expandAll')} onClick={() => setOpen(Object.fromEntries(allDirs.map((d) => [d, true])))}>
          <Icon name="expandAll" size={14} />
        </button>
        <button type="button" className="icon-btn sm" title={t('files.collapseAll')} aria-label={t('files.collapseAll')} onClick={() => setOpen({})}>
          <Icon name="collapseAll" size={14} />
        </button>
      </div>
      <div className="tree-list">
        {files === null && <div className="pop-note">…</div>}
        {files !== null && tree.length === 0 && <div className="pop-note">{t('panel.noResults')}</div>}
        {tree.map((n) => row(n, 0))}
        {files && files.length >= 5000 && <div className="pop-note">{t('files.truncated')}</div>}
      </div>
    </div>
  );
}
