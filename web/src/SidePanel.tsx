// 右侧面板：标签页形式，仿照 Codex——源代码管理（Git）、文件预览、网页预览，新标签页可以搜文件或输入网址。
import { Fragment, Suspense, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import type { FileEntry, FilePreview, PanelPin, Task } from '../../shared/types.ts';
import { cleanPin, pinId, samePin } from '../../shared/panelPins.ts';
import { api } from './api.ts';
import { errorText, useT } from './i18n.ts';
import { Icon, Markdown, copyText, desktop, sshHostOf } from './ui.tsx';
import { AnnotationList, Annotatable, OfficeView, PdfView, SheetView } from './Preview.tsx';
import { FileTree, FileTile, buildTree, countFiles, type Node as TreeNode } from './Files.tsx';
import { TextEditor, dropDraft, hasUnsaved } from './Editor.tsx';
import { BrowserView } from './BrowserView.tsx';
import { canonUrl, normalizeUrl, sameUrl, urlTabLabel } from './browserUrl.ts';
import { dirName, rankFiles, searchItems, touchedOrder, type SearchItem } from './fileSearch.ts';
import { PINS_SHOWN, RECENT_SHOWN, fileMissing, readRecent, recentPinId, visibleRecent, type RecentItem, type RecentLink } from './panelHistory.ts';
import { GitView } from './git/GitView.tsx';
import type { StatusFeed } from './git/useChangeTotals.ts';
import { workRoot } from './worktree.ts';
import { useEditorFor } from './agaPlugins.ts';
import { useShortcutLabel } from './hotkeys.tsx';

// 标签的类型和新建标签：在 homePanel.ts（不含 React，测试也用），这里接着导出
import { TERMINAL_TAB_ID, changesTab, fileTab, newTab, terminalTab, urlTab, type PanelTab } from './homePanel.ts';
export { TERMINAL_TAB_ID, changesTab, fileTab, newTab, terminalTab, urlTab, type PanelTab };

const uid = () => Math.random().toString(36).slice(2, 9);
/** 在 open() 里在后台打开（鼠标中键）：不切过去，也不替换新标签页 */
type OpenOpts = { background?: boolean };
/** 中键按下时不要进入自动滚动 */
const noAutoscroll = (e: React.MouseEvent) => { if (e.button === 1) e.preventDefault(); };

const fmtSize = (n: number) => (n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.ceil(n / 1024)} KB`);

/**
 * 面板顶部的标签条（会话的面板和新任务页的面板共用）：标签、中键关闭、+ 新标签页、右边的 trailing（文件树开关、隐藏面板）
 */
export function PanelTabStrip({ tabs, cur, title, icon, onPick, onClose, onNew, trailing, extra }: {
  tabs: PanelTab[];
  cur: PanelTab | undefined;
  title: (x: PanelTab) => ReactNode;
  icon: (x: PanelTab) => string;
  onPick: (id: string) => void;
  onClose: (id: string) => void;
  onNew: () => void;
  trailing?: ReactNode;
  /** 标签名后面的小标记（没保存的圆点） */
  extra?: (x: PanelTab) => ReactNode;
}) {
  const { t } = useT();
  return (
    <div className="tabs" role="tablist">
      {tabs.map((x) => (
        <div key={x.id} className={`tab${x.id === cur?.id ? ' active' : ''}`} role="tab" aria-selected={x.id === cur?.id}
          onMouseDown={noAutoscroll} onAuxClick={(e) => { if (e.button === 1) { e.preventDefault(); onClose(x.id); } }}>
          <button type="button" className="tab-main" onClick={() => onPick(x.id)} title={x.kind === 'file' ? x.path : x.kind === 'url' ? x.url : undefined}>
            <Icon name={icon(x)} size={13} /><span className="ellipsis">{title(x)}</span>
            {extra?.(x)}
          </button>
          <button type="button" className="tab-x" aria-label={t('panel.close')} onClick={() => onClose(x.id)}><Icon name="x" size={12} /></button>
        </div>
      ))}
      <button type="button" className="icon-btn" aria-label={t('panel.newTab')} title={t('panel.newTab')} onClick={onNew}>
        <Icon name="plus" size={14} />
      </button>
      <span className="spacer" />
      {trailing}
    </div>
  );
}

export function SidePanel({ task, tabs, active, setTabs, updateTab, setActive, refreshKey, onClose, tree, setTree, gitAi, projectPath, openTerminal, terminal, pins, togglePin, feed }: {
  task: Task;
  /** Git 视图读到的状态交给顶栏的改动数 */
  feed?: StatusFeed;
  /** 这个项目在新标签页里固定的文件和网页 */
  pins: PanelPin[];
  /** 固定 / 取消固定 */
  togglePin: (p: PanelPin) => void;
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
  // 同一批文件，最近一次运行的在前（新标签页里列出来）
  const touchedList = useMemo(() => touchedOrder(task.messages), [task.messages]);

  const open = (tab: PanelTab, opts?: OpenOpts) => {
    // 同一个文件或网址只开一个标签
    const same = tabs.find((x) => (x.kind === 'file' && tab.kind === 'file' && x.path === tab.path)
      || (x.kind === 'url' && tab.kind === 'url' && sameUrl(x.url, tab.url)) || (x.kind === 'changes' && tab.kind === 'changes')
      || (x.kind === 'terminal' && tab.kind === 'terminal'));
    if (same) { if (!opts?.background) setActive(same.id); return; }
    // 后台打开：加在最后，留在当前标签
    if (opts?.background) { setTabs([...tabs, tab]); return; }
    // 新标签页被内容替换
    const next = cur?.kind === 'new' ? tabs.map((x) => (x.id === cur.id ? tab : x)) : [...tabs, tab];
    setTabs(next);
    setActive(tab.id);
  };
  // 新标签页里的“终端”：终端停在面板里、还没有终端标签时，终端标签在原位顶替这个新标签页（和 open() 一样）
  const openTerm = () => {
    if (terminal && cur?.kind === 'new' && !tabs.some((x) => x.kind === 'terminal')) setTabs(tabs.map((x) => (x.id === cur.id ? terminalTab() : x)));
    openTerminal();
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
  // 固定按钮：能固定的才有（检查不过的路径、网址没有按钮）
  const pinOf = (p: PanelPin) => {
    const c = cleanPin(p);
    return c ? { pinned: pins.some((x) => samePin(x, c)), onPin: () => togglePin(c) } : {};
  };
  const icon = (x: PanelTab) => (x.kind === 'changes' ? 'branch' : x.kind === 'terminal' ? 'terminal' : x.kind === 'file' ? 'file' : x.kind === 'url' ? 'globe' : 'plus');
  // 文件树开关的悬停提示带上快捷键
  const treeKey = useShortcutLabel('panel.tree');
  const keyTip = (label: string, key: string) => (key ? `${label} (${key})` : label);

  return (
    <aside className="side-panel" aria-label={t('task.togglePanel')}>
      <PanelTabStrip tabs={tabs} cur={cur} title={title} icon={icon} onPick={setActive} onClose={close}
        onNew={() => { const n = newTab(); setTabs([...tabs, n]); setActive(n.id); }}
        extra={(x) => x.kind === 'file' && hasUnsaved(task.id, x.path) && <span className="unsaved-dot" aria-label={t('edit.unsaved')} />}
        trailing={<>
          <button type="button" className="icon-btn" aria-label={t('files.title')} title={keyTip(t('files.title'), treeKey)} aria-pressed={tree} onClick={() => setTree(!tree)}>
            <Icon name={tree ? 'folderOpen' : 'folder'} size={15} />
          </button>
          <button type="button" className="icon-btn" aria-label={t('panel.hide')} title={t('panel.hide')} onClick={onClose}>
            <Icon name="x" size={15} />
          </button>
        </>} />
      <div className="panel-row">
        <div className="tab-body">
          {!cur && <div className="pane-msg muted">{t('files.pick')}</div>}
          {cur?.kind === 'new' && <NewTabPage task={task} open={open} openTerminal={openTerm} openTree={() => setTree(true)} touched={touched} touchedList={touchedList} refreshKey={refreshKey}
            tabs={tabs} pins={pins} togglePin={togglePin} />}
          {cur?.kind === 'changes' && (
            <GitView key={task.id} task={task} refreshKey={refreshKey} aiOn={gitAi} projectPath={projectPath}
              openFile={(p) => open(fileTab(p))} openTerminal={openTerminal} feed={feed} />
          )}
          {cur?.kind === 'terminal' && terminal}
          {cur?.kind === 'file' && <FileView key={cur.path} task={task} path={cur.path} refreshKey={refreshKey} tree={tree} setTree={setTree} {...pinOf({ kind: 'file', path: cur.path })} />}
          {/* 网页标签一直挂着（不是当前的就藏起来），切换标签时不会重新加载 */}
          {tabs.map((x) => x.kind === 'url' && (
            <BrowserView key={x.id} url={x.url} active={x.id === cur?.id} {...pinOf({ kind: 'url', url: x.url, title: x.title })}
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

/** 某个项目的最近打开：别处记下新的（关掉标签之类）时跟着刷新 */
function useRecent(project: string): RecentItem[] {
  const [items, setItems] = useState(() => readRecent(project));
  useEffect(() => {
    const on = () => setItems(readRecent(project));
    on();
    window.addEventListener('aga-recent', on);
    return () => window.removeEventListener('aga-recent', on);
  }, [project]);
  return items;
}

function NewTabPage({ task, open, openTerminal, openTree, touched, touchedList, refreshKey, tabs, pins, togglePin }: {
  task: Task;
  /** 打开右边的文件树 */
  openTree: () => void;
  open: (t: PanelTab, opts?: OpenOpts) => void;
  /** 面板里开着的标签（开着的不列进最近打开） */
  tabs: PanelTab[];
  pins: PanelPin[];
  togglePin: (p: PanelPin) => void;
  openTerminal: () => void;
  touched: Map<string, 'new' | 'modified'>;
  /** 本任务改动的文件，最近一次运行的在前 */
  touchedList: string[];
  refreshKey: string;
}) {
  const { t } = useT();
  const [q, setQ] = useState('');
  // 整个项目的文件列表只读一次（运行结束后 refreshKey 变了再读）；搜索在本地过滤。
  // 记下是哪个任务、哪次运行之后读的；读失败时留着上一次的列表，不当成“空文件夹”
  const [listed, setListed] = useState<{ task: string; key: string; files: FileEntry[]; err?: string } | null>(null);
  useEffect(() => {
    let live = true;
    api.files(task.id, '', true)
      .then((f) => { if (live) setListed({ task: task.id, key: refreshKey, files: f }); })
      .catch((x) => {
        if (live) setListed((old) => ({ task: task.id, key: refreshKey, files: old?.task === task.id ? old.files : [], err: String(x?.message ?? x) }));
      });
    return () => { live = false; };
  }, [task.id, refreshKey]);
  const files = listed?.task === task.id ? listed.files : null;
  const listErr = listed?.task === task.id ? listed.err : undefined;
  const truncated = !!files && files.length >= 5000;
  const qt = q.trim();
  const searching = !!qt;
  // 文件太多（列表被截断）时再去服务器搜一遍，结果和已有的列表合在一起在本地排序。
  // 记下是哪次搜索的结果：q 变了、还没回来时不拿旧结果当这次的
  const [found, setFound] = useState<{ task: string; q: string; files: FileEntry[] } | null>(null);
  useEffect(() => {
    if (!truncated || !qt) return;
    let live = true;
    const done = (f: FileEntry[]) => { if (live) setFound({ task: task.id, q: qt, files: f }); };
    const id = window.setTimeout(() => api.files(task.id, qt).then(done).catch(() => done([])), 120);
    return () => { live = false; window.clearTimeout(id); };
  }, [qt, task.id, truncated, refreshKey]);
  const foundNow = found && found.task === task.id && found.q === qt ? found.files : null;
  const pool = useMemo(() => {
    if (!files || !truncated || !foundNow) return files;
    const have = new Set(files.map((f) => f.path));
    return [...files, ...foundNow.filter((f) => !have.has(f.path))];
  }, [files, truncated, foundNow]);
  // 还在等文件结果：列表没读完，或者大项目里这次的服务器搜索还没回来
  const pending = files === null || (truncated && searching && !foundNow);
  const matches = useMemo(() => (searching && pool ? rankFiles(pool, q) : []), [pool, q, searching]);

  // 搜索结果：文件，加上一行网址（顺序见 searchItems）
  const items = searchItems(q, matches, pending);
  // 上下键移动的高亮：记住选中的是哪一行（结果刷新后还在同一个文件上）；q 变了回到第一行
  const itemKey = (it: SearchItem) => (it.kind === 'url' ? 'url' : `f:${it.path}`);
  const [hiKey, setHiKey] = useState<string | null>(null);
  const cursor = items.length ? Math.max(0, items.findIndex((it) => itemKey(it) === hiKey)) : -1;
  const baseId = useId();
  const rowId = (i: number) => `${baseId}-r${i}`;
  useEffect(() => {
    if (cursor >= 0) document.getElementById(rowId(cursor))?.scrollIntoView({ block: 'nearest' });
  }, [cursor, q]);
  const openItem = (it: SearchItem) => {
    if (it.kind === 'url') open({ id: uid(), kind: 'url', url: canonUrl(normalizeUrl(q.trim())) });
    else open(fileTab(it.path));
  };
  const submit = () => { if (cursor >= 0) openItem(items[cursor]); };
  const onKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (!items.length) return;
      e.preventDefault();
      setHiKey(itemKey(items[e.key === 'ArrowDown' ? Math.min(cursor + 1, items.length - 1) : Math.max(cursor - 1, 0)]));
    } else if (e.key === 'Escape' && q) {
      e.preventDefault(); e.stopPropagation();
      setQ(''); setHiKey(null);
    }
  };

  // 文件行：文件名、所在文件夹、本任务改过的标 N / M。go 给了时中键在后台打开；missing = 找不到这个文件（已固定的）
  const fileRow = (path: string, extra: { id?: string; active?: boolean; go?: (background: boolean) => void; missing?: boolean } = {}) => {
    const mark = touched.get(path);
    const go = extra.go;
    return (
      <button key={path} id={extra.id} type="button" className={`menu-item${extra.active ? ' active' : ''}${extra.missing ? ' muted' : ''}`} title={path}
        role={extra.id ? 'option' : undefined} aria-selected={extra.id ? !!extra.active : undefined}
        onClick={() => (go ? go(false) : open(fileTab(path)))}
        {...(go ? { onMouseDown: noAutoscroll, onAuxClick: (e: React.MouseEvent) => { if (e.button === 1) { e.preventDefault(); go(true); } } } : {})}>
        <FileIcon path={path} />
        <span className="mono ellipsis newtab-name">{path.split('/').pop()}</span>
        <span className="muted small ellipsis newtab-dirname">{extra.missing ? t('panel.missing') : <bdi>{dirName(path)}</bdi>}</span>
        {mark && <span className={`tree-mark ${mark}`} title={mark === 'new' ? t('files.new') : t('files.modified')}>{mark === 'new' ? 'N' : 'M'}</span>}
      </button>
    );
  };

  // 本任务改动的文件：已经不在的不列。只用这次运行之后读成功、没被截断的列表判断，
  // 否则（还在读、读失败、刚跑完还没重读）原样列出，免得刚新建的文件被藏掉
  const [showAllTouched, setShowAllTouched] = useState(false);
  const complete = !!files && !truncated && !listErr && listed?.key === refreshKey;
  const changed = useMemo(() => {
    if (!complete || !files) return touchedList;
    const have = new Set(files.map((f) => f.path));
    return touchedList.filter((p) => have.has(p));
  }, [complete, files, touchedList]);

  // 已固定、最近打开：和上面的文件行一样，末尾一个固定按钮（悬停、聚焦时才显示）
  const recent = useRecent(task.agentCwd);
  const have = useMemo(() => (complete && files ? new Set(files.map((f) => f.path)) : null), [complete, files]);
  const recentShown = useMemo(() => visibleRecent(recent, tabs, pins, have), [recent, tabs, pins, have]);
  const [showAllPins, setShowAllPins] = useState(false);
  const [showAllRecent, setShowAllRecent] = useState(false);
  // 用键盘固定 / 取消固定后，这一行换到了另一个列表（按钮重建了）：焦点跟到它新的固定按钮上，找不到时回到搜索框
  const pageRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const pinsKey = pins.map(pinId).join('\n');
  const refocus = useRef<{ id: string; pins: string } | null>(null);
  useEffect(() => {
    const r = refocus.current;
    if (!r || r.pins === pinsKey) return;
    refocus.current = null;
    const btn = [...(pageRef.current?.querySelectorAll<HTMLButtonElement>('.row-pin') ?? [])].find((b) => b.dataset.pin === r.id);
    (btn ?? searchRef.current)?.focus();
  }, [pinsKey]);
  const linkRow = (link: RecentLink, o: { pinned: boolean; missing?: boolean }) => {
    const pin: PanelPin = link.kind === 'file' ? { kind: 'file', path: link.path } : { kind: 'url', url: link.url, ...(link.title ? { title: link.title } : {}) };
    const id = recentPinId(link);
    const go = (background: boolean) => open(link.kind === 'file' ? fileTab(link.path) : urlTab(link.url, link.title), background ? { background } : undefined);
    const label = o.pinned ? t('panel.unpin') : t('panel.pin');
    // 没有标题时名字就是网址本身（已经以主机名开头），不再重复主机名
    let host = '';
    if (link.kind === 'url' && link.title?.trim()) { try { host = new URL(link.url).host; } catch { /* 留空 */ } }
    return (
      <div key={link.kind === 'file' ? `f:${link.path}` : `u:${link.url}`} className="newtab-row">
        {link.kind === 'file' ? fileRow(link.path, { go, missing: o.missing }) : (
          <button type="button" className="menu-item" title={link.url} onClick={() => go(false)} onMouseDown={noAutoscroll}
            onAuxClick={(e) => { if (e.button === 1) { e.preventDefault(); go(true); } }}>
            <Icon name="globe" size={14} />
            <span className="ellipsis newtab-name">{urlTabLabel(link.url, link.title)}</span>
            <span className="muted small ellipsis newtab-dirname"><bdi>{host}</bdi></span>
          </button>
        )}
        {id && (
          // 双击的第二下不算（第一下之后行已经换了位置，第二下会点到别的行上）
          <button type="button" className={`icon-btn row-pin${o.pinned ? ' on' : ''}`} aria-pressed={o.pinned} title={label} aria-label={label} data-pin={id}
            onClick={(e) => {
              if (e.detail > 1) return;
              if (e.detail === 0) refocus.current = { id, pins: pinsKey };
              togglePin(pin);
            }}>
            <Icon name="pin" size={13} />
          </button>
        )}
      </div>
    );
  };
  const listMore = (n: number, shown: number, all: boolean, setAll: (v: boolean) => void) => (!all && n > shown && (
    <button type="button" className="menu-item muted" onClick={() => setAll(true)}>{t('panel.showAll', { n })}</button>
  ));

  // 没在搜索时列整个项目（按文件夹分组，默认都折叠）
  const [openDirs, setOpenDirs] = useState<Record<string, boolean>>({});
  const tree = useMemo(() => buildTree(files ?? []), [files]);
  const row = (n: TreeNode, depth: number): ReactNode => {
    const pad = { paddingLeft: 10 + depth * 16 };
    if (!n.dir) {
      return (
        <button key={`f:${n.path}`} type="button" className="menu-item" style={pad} title={n.path} onClick={() => open(fileTab(n.path))}>
          <FileIcon path={n.path} /><span className="grow mono ellipsis">{n.name}</span><span className="muted small">{fmtSize(n.size ?? 0)}</span>
        </button>
      );
    }
    const expanded = !!openDirs[n.path];
    const count = countFiles(n);
    return (
      <Fragment key={`d:${n.path}`}>
        <button type="button" className="menu-item newtab-dir" style={pad} title={n.path} aria-expanded={expanded}
          onClick={() => setOpenDirs((o) => ({ ...o, [n.path]: !o[n.path] }))}>
          <Icon name={expanded ? 'chevronDown' : 'chevronRight'} size={12} className="newtab-chev" />
          <Icon name="folder" size={14} />
          <span className="grow mono ellipsis">{n.name}</span>
          <span className="muted small">{count === 1 ? t('panel.dirCountOne') : t('panel.dirCount', { n: count })}</span>
        </button>
        {expanded && n.children.map((c) => row(c, depth + 1))}
      </Fragment>
    );
  };
  const listId = `${baseId}-list`;
  return (
    <div className="newtab" ref={pageRef}>
      <form className="newtab-search" onSubmit={(e) => { e.preventDefault(); submit(); }}>
        <Icon name="search" size={15} />
        <input ref={searchRef} autoFocus value={q} onChange={(e) => { setQ(e.target.value); setHiKey(null); }} onKeyDown={onKey}
          placeholder={t('panel.search')} aria-label={t('panel.search')}
          role="combobox" aria-expanded={searching} aria-controls={listId} aria-autocomplete="list"
          aria-activedescendant={searching && cursor >= 0 ? rowId(cursor) : undefined} />
      </form>
      {searching ? (
        <div className="newtab-results" id={listId} role="listbox" aria-label={t('panel.search')}>
          {items.map((it, i) => (it.kind === 'url'
            ? (
              <button key="url" id={rowId(i)} type="button" role="option" aria-selected={i === cursor}
                className={`menu-item${i === cursor ? ' active' : ''}`} onClick={() => openItem(it)}>
                <Icon name="globe" size={14} /><span className="grow ellipsis">{normalizeUrl(q.trim())}</span>
              </button>
            )
            : fileRow(it.path, { id: rowId(i), active: i === cursor })))}
          {!items.length && <div className="pop-note">{pending ? '…' : t('panel.noResults')}</div>}
        </div>
      ) : (
        <>
          <div className="newtab-label">{t('panel.open')}</div>
          <div className="newtab-cards">
            <button type="button" className="newtab-card" onClick={() => open(changesTab())}><Icon name="branch" size={18} />{t('git.tab')}</button>
            <button type="button" className="newtab-card" onClick={openTree}><Icon name="folder" size={18} />{t('files.title')}</button>
            <button type="button" className="newtab-card" onClick={openTerminal}><Icon name="terminal" size={18} />{t('term.title')}</button>
          </div>
          {pins.length > 0 && (
            <>
              <div className="newtab-label">{t('panel.pinned')}</div>
              <div className="newtab-results">
                {(showAllPins ? pins : pins.slice(0, PINS_SHOWN)).map((p) => linkRow(p, { pinned: true, missing: p.kind === 'file' && fileMissing(p.path, have) }))}
                {listMore(pins.length, PINS_SHOWN, showAllPins, setShowAllPins)}
              </div>
            </>
          )}
          {recentShown.length > 0 && (
            <>
              <div className="newtab-label">{t('panel.recent')}</div>
              <div className="newtab-results">
                {(showAllRecent ? recentShown : recentShown.slice(0, RECENT_SHOWN)).map((x) => linkRow(x, { pinned: false }))}
                {listMore(recentShown.length, RECENT_SHOWN, showAllRecent, setShowAllRecent)}
              </div>
            </>
          )}
          {changed.length > 0 && (
            <>
              <div className="newtab-label">{t('panel.touched')}</div>
              <div className="newtab-results">
                {(showAllTouched ? changed : changed.slice(0, 6)).map((p) => fileRow(p))}
                {!showAllTouched && changed.length > 6 && (
                  <button type="button" className="menu-item muted" onClick={() => setShowAllTouched(true)}>{t('panel.showAll', { n: changed.length })}</button>
                )}
              </div>
            </>
          )}
          <div className="newtab-label">{t('panel.allFiles')}</div>
          <div className="newtab-results">
            {files === null && <div className="pop-note">…</div>}
            {files?.length === 0 && <div className="pop-note">{listErr ? errorText(t, listErr) : t('panel.noFiles')}</div>}
            {tree.map((n) => row(n, 0))}
            {truncated && <div className="pop-note">{t('files.truncated')}</div>}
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

function FileView({ task, path, refreshKey, tree, setTree, pinned, onPin }: {
  task: Task; path: string; refreshKey: string; tree: boolean; setTree: (v: boolean) => void;
  /** 固定到新标签页（没有 onPin 时不显示按钮） */
  pinned?: boolean; onPin?: () => void;
}) {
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
        {onPin && (
          <button type="button" className={`icon-btn${pinned ? ' on' : ''}`} title={pinned ? t('panel.unpin') : t('panel.pin')} aria-label={pinned ? t('panel.unpin') : t('panel.pin')}
            aria-pressed={!!pinned} onClick={onPin}>
            <Icon name="pin" size={14} />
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
