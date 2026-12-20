// 侧栏：仿照 Codex——顶部新建、搜索、插件；中间按项目分组的任务；底部本机 agent 和设置。
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { AgentId, AgentInfo, AgentUsage, AppState, RingSize, Settings, SshHostInfo, TaskSummary, WslDistroInfo } from '../../shared/types.ts';
import { HISTORY_CAP } from '../../shared/types.ts';
import { reportsLimits } from '../../shared/agents.ts';
import { foldersOf } from '../../shared/projectFolders.ts';
import { posixHost } from './hostPlatform.ts';
import { api, ApiError } from './api.ts';
import { errorText, useT } from './i18n.ts';
import { Logo } from './Logo.tsx';
import { AgentIcon, Icon, Modal, Popover, SubMenu, copyText, desktop, plural, sshHostOf, useMenuNav } from './ui.tsx';
import { deleteConfirmText, setupMark } from './worktree.ts';
import { watchHistoryJob } from './history.ts';
import { SshDialog } from './SshDialog.tsx';
import { ImportProjects } from './ImportProjects.tsx';
import { ShortcutKbd, useShortcut } from './hotkeys.tsx';
import { NavArrows } from './NavArrows.tsx';
import { ProjectFoldersDialog, RemoteDirs } from './ProjectFolders.tsx';

export type Nav = 'task' | 'plugins' | 'settings' | 'flows' | 'usage';

/** 添加项目：打开已有文件夹，或新建一个 */
function AddProject({ recent, onAdded, notify, defaultDir, defaultGit = true }: {
  recent: string[]; onAdded: (agentCwd: string) => void; notify: (m: string) => void;
  /** 设置 → 项目里的默认位置和“初始化 git”默认值 */
  defaultDir?: string; defaultGit?: boolean;
}) {
  const { t } = useT();
  const [open, setOpen] = useState(false);
  // 设置里定了默认位置就用它，否则猜最近项目的上一级
  const parentGuess = defaultDir?.trim() || (recent[0] ?? '').replace(/[\\/][^\\/]+$/, '');
  const [parent, setParent] = useState(parentGuess);
  const [distros, setDistros] = useState<WslDistroInfo[]>([]);
  const [hosts, setHosts] = useState<SshHostInfo[]>([]);
  const [connecting, setConnecting] = useState<string | null>(null);
  const [browse, setBrowse] = useState<{ path: string; dirs: string[] } | null>(null);
  const [addSsh, setAddSsh] = useState(false);
  const [importing, setImporting] = useState(false);
  useEffect(() => {
    if (!open) return;
    api.wsl().then(setDistros).catch(() => setDistros([]));
    api.ssh().then(setHosts).catch(() => setHosts([]));
    setBrowse(null);
  }, [open]);
  const [name, setName] = useState('');
  const [git, setGit] = useState(defaultGit);
  const [busy, setBusy] = useState(false);
  const fail = (e: unknown) => notify(errorText(t, e instanceof ApiError ? e.message : String(e)));
  const pick = async (start?: string) => (desktop ? desktop.pickFolder(start) : (await api.pickFolder()).path);
  const remoteHost = sshHostOf(parent.trim());
  /** 远程主机：先测试连接，位置填成它的主目录 */
  const useHost = async (host: string) => {
    setConnecting(host); setBrowse(null);
    try {
      const [h] = (await api.ssh(host)).filter((x) => x.host === host);
      if (!h?.ok) { notify(`${errorText(t, h?.error ?? 'ssh-connect')}${h?.detail ? `\n${h.detail.split('\n').slice(-2).join(' ')}` : ''}`); return; }
      setParent(`ssh://${host}${h.home ?? '/'}`);
    } catch (e) { fail(e); } finally { setConnecting(null); }
  };
  /** 浏览远程文件夹 */
  const browseRemote = async (path: string) => {
    if (!remoteHost) return;
    try {
      const r = await api.sshDirs(remoteHost, path);
      setBrowse(r);
      setParent(`ssh://${remoteHost}${r.path}`);
    } catch (e) { fail(e); }
  };
  const remotePath = (p: string) => p.replace(/^ssh:\/\/[^/]+/i, '') || '/';

  const openExisting = async () => {
    setOpen(false);
    try {
      const p = await pick(parent);
      if (!p) return;
      const r = await api.addProject(p);
      onAdded(r.agentCwd);
    } catch (e) { fail(e); }
  };
  const create = async () => {
    setBusy(true);
    try {
      const r = await api.createProject(parent, name, git);
      setOpen(false); setName('');
      onAdded(r.agentCwd);
    } catch (e) { fail(e); } finally { setBusy(false); }
  };

  return (
    <>
      <button type="button" className="icon-btn sm" aria-label={t('side.addProject')} title={t('side.addProject')}
        onClick={() => { setOpen(true); setParent(parentGuess); setGit(defaultGit); }}>
        <Icon name="folderPlus" size={15} />
      </button>
      <Modal open={open} onClose={() => setOpen(false)} title={t('side.addProject')}>
        <form className="new-project" onSubmit={(e) => { e.preventDefault(); create(); }}>
          <button type="button" className="import-entry" onClick={() => { setOpen(false); setImporting(true); }}>
            <Icon name="list" size={16} />
            <span className="col grow"><span className="strong">{t('import.entry')}</span><span className="small muted">{t('import.entryHint')}</span></span>
            <Icon name="chevronRight" size={14} />
          </button>
          <div className="small strong">{t('newProject.title')}</div>
          <label className="field">
            <span className="small muted">{t('newProject.name')}</span>
            <input className="input" autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="my-app" />
          </label>
          <label className="field">
            <span className="small muted">{t('newProject.location')}</span>
            <span className="row nowrap">
              <input className="input mono grow" value={parent} onChange={(e) => setParent(e.target.value)} placeholder={"C:\\Users\\me\\code   ·   ssh://me@server/home/me"} />
              <button type="button" className="btn" onClick={async () => {
                if (remoteHost) { if (browse) setBrowse(null); else browseRemote(remotePath(parent.trim())); return; }
                const p = await pick(parent).catch(() => null); if (p) setParent(p);
              }}>{t('project.browse')}</button>
            </span>
          </label>
          {remoteHost && browse && <RemoteDirs host={remoteHost} browse={browse} onGo={browseRemote} label={t('project.browse')} />}
          {distros.length > 0 && (
            <span className="wsl-pick">
              <span className="small muted">{t('newProject.wsl')}</span>
              {distros.map((d) => (
                <button key={d.name} type="button" className="chip sm" onClick={() => { setBrowse(null); setParent(`\\\\wsl.localhost\\${d.name}${(d.home ?? '/').replace(/\//g, '\\')}`); }}>{d.name}</button>
              ))}
            </span>
          )}
          <span className="wsl-pick">
            <span className="small muted" title={t('newProject.sshHint')}>SSH</span>
            {hosts.map((h) => (
              <button key={h.host} type="button" className={`chip sm${remoteHost === h.host ? ' on' : ''}`} disabled={!!connecting} onClick={() => useHost(h.host)}>
                {connecting === h.host ? '…' : ''}{h.name ?? h.host}
              </button>
            ))}
            <button type="button" className="chip sm" title={t('ssh.title')} onClick={() => setAddSsh(true)}><Icon name="plus" size={12} />{t('ssh.addShort')}</button>
          </span>
          {(distros.length > 0 || remoteHost) && (
            <span className="wsl-pick">
              <span className="spacer" />
              <button type="button" className="btn sm ghost" disabled={!parent.trim()} onClick={async () => {
                try { const r = await api.addProject(parent.trim()); setOpen(false); onAdded(r.agentCwd); } catch (e) { fail(e); }
              }}>{t('newProject.addExisting')}</button>
            </span>
          )}
          {name.trim() && parent.trim() && <span className="mono small muted ellipsis">{`${parent.replace(/[\\/]+$/, '')}${parent.includes('/') && !parent.includes('\\') ? '/' : '\\'}${name.trim()}`}</span>}
          <label className="check-row"><input type="checkbox" checked={git} onChange={(e) => setGit(e.target.checked)} />{t('newProject.git')}</label>
          {!remoteHost && <span className="small muted">{t('newProject.syncNote')}</span>}
          <div className="row-btns modal-foot">
            <button type="button" className="btn" onClick={openExisting}><Icon name="folder" size={14} />{t('side.openFolder')}</button>
            <span className="spacer" />
            <button type="button" className="btn" onClick={() => setOpen(false)}>{t('newProject.cancel')}</button>
            <button type="submit" className="btn primary" disabled={busy || !name.trim() || !parent.trim()}>{t('newProject.create')}</button>
          </div>
        </form>
      </Modal>
      <ImportProjects open={importing} onClose={() => setImporting(false)} notify={notify} />
      <SshDialog open={addSsh} onClose={() => setAddSsh(false)} onSaved={(c) => {
        const target = c.port ? `${c.host}:${c.port}` : c.host;
        api.ssh().then(setHosts).catch(() => {});
        useHost(target);
      }} />
    </>
  );
}

/** 侧栏里任务的顺序：按项目分组（最近活动的项目在前），组里置顶的在前 */
export function groupTasks(list: TaskSummary[]): [string, TaskSummary[]][] {
  const m = new Map<string, TaskSummary[]>();
  for (const x of list) m.set(x.cwd, [...(m.get(x.cwd) ?? []), x]);
  return [...m.entries()].sort((a, b) => b[1][0].updatedAt - a[1][0].updatedAt)
    .map(([cwd, l]): [string, TaskSummary[]] => [cwd, [...l].sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned))]);
}

/** 上一个 / 下一个任务（到头了绕回来）；当前不在列表里时，下一个是第一个、上一个是最后一个 */
export function stepTask(ids: string[], current: string | null, dir: 1 | -1): string | null {
  if (!ids.length) return null;
  const i = current ? ids.indexOf(current) : -1;
  if (i < 0) return dir > 0 ? ids[0] : ids[ids.length - 1];
  return ids[(i + dir + ids.length) % ids.length];
}

/** 快捷键要侧栏做的事：重命名当前任务（n 每次不同）；'search' 只为兼容保留，会打开搜索对话框 */
export interface SideCommand { kind: 'search' | 'rename'; n: number }

/**
 * 侧栏底部的 agent：logo 外面一圈。圈的颜色是连接状态（绿：能用，红：不能用，黄：没登录，灰：还没测），
 * 亮的那段是用量（最紧的那个限额用了多少）；没有用量数据时只有一圈淡色。
 */
function AgentRing({ agent, used, state }: { agent: AgentId; used: number; state: string }) {
  const r = 14.5;
  const c = 2 * Math.PI * r;
  const p = Math.max(0, Math.min(100, used));
  const level = p >= 95 ? ' hot' : p >= 80 ? ' warm' : '';
  return (
    <span className={`agent-ring ${state}${level}`}>
      <svg viewBox="0 0 34 34" aria-hidden="true">
        <circle className="track" cx="17" cy="17" r={r} />
        {used >= 0 && <circle className="arc" cx="17" cy="17" r={r} strokeDasharray={`${(p / 100) * c} ${c}`} transform="rotate(-90 17 17)" />}
      </svg>
      <AgentIcon agent={agent} size={21} />
    </span>
  );
}

/** 点左下的圆环：弹出这个 agent 的额度（5 小时、每周……），“查看全部”才进用量页 */
function LimitsPop({ agent, usage, onClose, onAll }: { agent: AgentInfo; usage?: AgentUsage; onClose: () => void; onAll: () => void }) {
  const { t, lang } = useT();
  const [loading, setLoading] = useState(false);
  const l = usage?.limits;
  // 命令行 agent（WorkBuddy 等）不报告额度：不去读，直接说明
  const reports = reportsLimits(agent.id);
  // 超过 10 分钟没读过：打开时读一次
  useEffect(() => {
    if (!reports || agent.health === 'missing' || Date.now() - (l?.at ?? 0) < 600_000) return;
    setLoading(true);
    api.refreshUsage(agent.id).catch(() => {}).finally(() => setLoading(false));
  }, [agent.id]);
  const loc = lang === 'zh' ? 'zh-CN' : 'en-US';
  const resetText = (at: number) => {
    const d = new Date(at);
    const time = d.toLocaleTimeString(loc, { hour: 'numeric', minute: '2-digit' });
    const sameDay = d.toDateString() === new Date().toDateString();
    return t('limits.resets', { t: sameDay ? time : `${d.toLocaleDateString(loc, { weekday: 'short' })} ${time}` });
  };
  const name = (id: string) => (t(`usage.window.${id}`) === `usage.window.${id}` ? id : t(`usage.window.${id}`));
  const status = agent.busy ? t('health.busy') : t(`health.${agent.health}`);
  return (
    <Popover open onClose={onClose} anchor="top-left" className="limits-pop">
      <div className="limits-head">
        <AgentIcon agent={agent.id} size={16} />
        <span className="grow ellipsis">{agent.name}{l?.plan ? <span className="muted"> · {l.plan}</span> : null}</span>
        <button type="button" className="btn sm ghost" onClick={onAll}>{t('limits.all')}<Icon name="chevronRight" size={14} /></button>
      </div>
      <div className={`limits-status ${agent.busy ? 'busy' : agent.health}`}><span className="dot" />{status}</div>
      {l?.windows.map((w, i) => {
        const p = Math.min(100, Math.max(0, w.usedPercent ?? 0));
        return (
          <div key={i} className="limits-row">
            {/* 名字可能很长（Antigravity 的 “Gemini models” 之类）：可以换行；重置时间放在进度条下面，不和名字抢位置 */}
            <div className="limits-line">
              <span className="limits-name">{name(w.id)}{w.label ? <span className="muted"> · {w.label}</span> : null}</span>
              <span className="pct">{w.usedPercent == null ? '—' : `${Math.round(w.usedPercent)}%`}</span>
            </div>
            <div className={`limits-bar${p >= 95 ? ' hot' : p >= 80 ? ' warm' : ''}`}><span style={{ width: `${Math.max(p, w.usedPercent ? 2 : 0)}%` }} /></div>
            {w.resetsAt && w.resetsAt > Date.now() && <span className="limits-reset">{resetText(w.resetsAt)}</span>}
          </div>
        );
      })}
      {loading && !l?.windows.length && <div className="small muted"><span className="spinner" /> {t('usage.refreshing')}</div>}
      {!loading && l && !l.windows.length && !l.error && <div className="small muted">{t('limits.none')}</div>}
      {!reports && <div className="small muted">{t('limits.unsupported', { agent: agent.name })}</div>}
      {reports && !loading && !l && <div className="small muted">{t('usage.notRead')}</div>}
      {l?.error && <div className="small warn-line">{errorText(t, l.error)}</div>}
    </Popover>
  );
}

/** 侧栏任务的右键菜单：在桌面软件中打开、置顶、重命名、复制、删除 */
function TaskMenu({ x, y, task, agents, onClose, onRename, onDuplicate, onDelete, notify }: {
  x: number; y: number; task: TaskSummary; agents: AgentInfo[]; onClose: () => void;
  onRename: () => void; onDuplicate: () => void; onDelete: () => void; notify: (m: string) => void;
}) {
  const { t } = useT();
  // 方向键、Home/End、首字母；打开时聚焦第一行
  const ref = useMenuNav(true);
  const [pos, setPos] = useState({ x, y });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    setPos({ x: Math.max(8, Math.min(x, innerWidth - el.offsetWidth - 8)), y: Math.max(8, Math.min(y, innerHeight - el.offsetHeight - 8)) });
  }, [x, y]);
  useEffect(() => {
    const onDown = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) onClose(); };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { onClose(); return; }
      if (e.ctrlKey || e.metaKey || e.altKey || (e.target as HTMLElement)?.tagName === 'INPUT') return;
      const k = e.key.toLowerCase();
      const act = k === 'p' ? pin : k === 'r' ? rename : k === 'd' ? dup : e.key === 'Delete' ? del : null;
      if (act) { e.preventDefault(); act(); }
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    window.addEventListener('blur', onClose);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey); window.removeEventListener('blur', onClose); };
  });
  const run = (f: () => void) => () => { onClose(); f(); };
  const pin = run(() => { api.updateTask(task.id, { pinned: !task.pinned }).catch(() => {}); });
  const rename = run(onRename);
  // 独立副本任务暂不能复制（服务端也会拒绝）
  const noDup = task.worktree ? t('wt.noDuplicate') : null;
  const dup = noDup ? () => {} : run(onDuplicate);
  const del = run(onDelete);
  const openers = agents.filter((a) => a.path && a.canOpenDesktop);
  return (
    <div ref={ref} className="pop task-menu" role="menu" style={{ left: pos.x, top: pos.y }} onContextMenu={(e) => e.preventDefault()}>
      {openers.length > 0 && (
        <SubMenu label={t('task.openIn')} icon={<Icon name="external" size={16} />} width={200}>
          {openers.map((a) => (
            <button key={a.id} type="button" className="menu-row" role="menuitem" tabIndex={-1} data-label={a.name}
              onClick={run(() => api.openDesktop(task.id, a.id).catch((e) => notify(errorText(t, e instanceof ApiError ? e.message : String(e)))))}>
              <AgentIcon agent={a.id} size={16} /><span className="label">{a.name}</span>
            </button>
          ))}
        </SubMenu>
      )}
      {openers.length > 0 && <div className="menu-sep" />}
      <button type="button" className="menu-row" role="menuitem" tabIndex={-1} onClick={pin}><Icon name="pin" size={16} /><span className="label">{t(task.pinned ? 'task.unpin' : 'task.pin')}</span><kbd className="kbd">P</kbd></button>
      <button type="button" className="menu-row" role="menuitem" tabIndex={-1} onClick={rename}><Icon name="edit" size={16} /><span className="label">{t('task.rename')}</span><kbd className="kbd">R</kbd></button>
      <button type="button" className="menu-row" role="menuitem" tabIndex={-1} onClick={dup} aria-disabled={noDup ? true : undefined} title={noDup ?? undefined}>
        <Icon name="duplicate" size={16} /><span className="label">{t('task.duplicate')}</span><kbd className="kbd">D</kbd>
      </button>
      <button type="button" className="menu-row" role="menuitem" tabIndex={-1} onClick={run(() => { copyText(task.title || ''); notify(t('msg.copied')); })}><Icon name="copy" size={16} /><span className="label">{t('task.copyTitle')}</span></button>
      <div className="menu-sep" />
      <button type="button" className="menu-row danger" role="menuitem" tabIndex={-1} onClick={del}><Icon name="trash" size={16} /><span className="label">{t('task.delete')}</span><kbd className="kbd">Del</kbd></button>
    </div>
  );
}

/** \\wsl.localhost\Ubuntu\... → Ubuntu */
const wslDistro = (p: string) => /^[\\/]{2}wsl(?:\.localhost|\$)[\\/]([^\\/]+)/i.exec(p)?.[1] ?? null;

export function Sidebar({ tasks, agents, current, nav, onNew, onOpen, onNav, onSearch, onCollapse, projects, recent, usage, currentProject, onNewInProject, notify, codexLinked, codexLinkedMode, platform, agentIcons = true, update, showStatus = true, ringSize = 'medium', command, onCommandDone, perProject = 5, newProjectDir, newProjectGit, historyBusy, projectFolders }: {
  /** 各项目的工作文件夹（settings.projectFolders） */
  projectFolders?: Settings['projectFolders'];
  /** 正在后台导入历史会话的项目（agentCwd） */
  historyBusy?: string[];
  /** 每个项目先显示几个任务（0 = 全部） */
  perProject?: number;
  newProjectDir?: string;
  newProjectGit?: boolean;
  command?: SideCommand | null;
  /** 做完了：App 清掉 command，侧栏收起再展开（重新挂载）时不再做一遍 */
  onCommandDone?: () => void;
  agentIcons?: boolean;
  /** 桌面版有新版本时（没关提示、没点过“不再提示”） */
  update?: { version: string; url: string };
  /** 左下 agent 用量圆环的大小 */
  ringSize?: RingSize;
  /** 标题下面显示任务状态；关掉时每行只占一行 */
  showStatus?: boolean;
  tasks: TaskSummary[];
  codexLinked: string[];
  codexLinkedMode: boolean;
  /** 服务端所在的系统：原生 Linux 上没有 Codex 应用，不提供“在 Codex 里创建” */
  platform?: AppState['platform'];
  agents: AgentInfo[];
  projects: string[];
  recent: string[];
  usage: Partial<Record<AgentId, AgentUsage>>;
  currentProject: string | null;
  onNewInProject: (agentCwd: string) => void;
  notify: (m: string) => void;
  current: string | null;
  nav: Nav;
  onNew: () => void;
  onOpen: (id: string) => void;
  onNav: (n: Nav) => void;
  /** 打开搜索对话框 */
  onSearch: () => void;
  onCollapse: () => void;
}) {
  const { t } = useT();
  const PER_PROJECT = perProject > 0 ? perProject : Infinity;
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [folded, setFolded] = useState<Record<string, boolean>>({});

  // Codex 的关联项目只能在 Codex 应用里建：打开 Codex 后，回到 AGA 时自动找一下有没有建好
  // 关联状态（走 codex 命令行）各系统都看得到；新建关联要打开 Codex 应用，原生 Linux 上没有
  const codexLinkOn = codexLinkedMode && !!agents.find((a) => a.id === 'cx')?.path;
  const codexReady = codexLinkOn && !posixHost(platform);
  const waitingLink = useRef<string | null>(null);
  const linked = new Set(codexLinked);
  const checkLink = (cwd: string, quiet: boolean) => api.syncProject(cwd).then((r) => {
    if (r.codex?.linked) {
      waitingLink.current = null;
      notify(t('side.codexLinked', { name: r.codex.name ?? '', n: String(r.codex.moved ?? 0) }));
    } else if (!quiet) notify(t('side.codexNotYet'));
  }).catch(() => { if (!quiet) notify(t('side.syncFailed')); });
  useEffect(() => {
    const onFocus = () => { if (waitingLink.current) checkLink(waitingLink.current, true); };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  });
  // 导入一个项目的历史会话：后台做，做完时 App 提示导入了多少
  const busyHist = new Set(historyBusy ?? []);
  const importHistory = (cwd: string) => {
    // 先说“正在导入”再等结果：很快做完时结果马上就来，顺序反了会被这句盖掉
    api.importHistory(cwd).then((r) => { notify(t('hist.running')); watchHistoryJob(r.job, api.historyJob); })
      .catch((e) => notify(errorText(t, e instanceof ApiError ? e.message : String(e))));
  };
  const createInCodex = (cwd: string) => {
    copyText(cwd);
    waitingLink.current = cwd;
    api.openCodexProject().catch(() => {});
    notify(t('side.codexGuide'));
  };

  // 按项目分组，项目按最近活动排序
  const groups = useMemo(() => {
    const withTasks = groupTasks(tasks);
    const has = new Set(withTasks.map(([cwd]) => cwd));
    // 还没有任务的项目也列出来
    const empty = projects.filter((p) => !has.has(p)).map((p): [string, TaskSummary[]] => [p, []]);
    return [...withTasks, ...empty];
  }, [tasks, projects]);
  const [menuFor, setMenuFor] = useState<string | null>(null);
  /** 正在编辑哪个项目的工作文件夹 */
  const [foldersFor, setFoldersFor] = useState<string | null>(null);
  const extrasOf = (cwd: string) => foldersOf({ projectFolders }, cwd);
  const [taskMenu, setTaskMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [limitsFor, setLimitsFor] = useState<AgentId | null>(null);
  const menuTask = taskMenu ? tasks.find((x) => x.id === taskMenu.id) : undefined;
  const maxUsed = (a: AgentId) => Math.max(-1, ...(usage[a]?.limits?.windows ?? []).map((w) => w.usedPercent ?? -1));

  // 快捷键：上一个 / 下一个 / 第几个任务，按侧栏里看得见的顺序（折起来的项目、“显示更多”后面的不算）
  const visible = groups.flatMap(([cwd, list]) => (folded[cwd] ? [] : (expanded[cwd] ? list : list.slice(0, PER_PROJECT)).map((x) => x.id)));
  const go = (id: string | null) => { if (!id) return false; onOpen(id); };
  useShortcut('task.prev', () => go(stepTask(visible, current, -1)));
  useShortcut('task.next', () => go(stepTask(visible, current, 1)));
  useShortcut('task.goto', (_e, b) => go(visible[Number(b.slice(-1)) - 1] ?? null));
  useEffect(() => {
    if (!command) return;
    onCommandDone?.();
    if (command.kind === 'search') { onSearch(); return; }
    const x = current ? tasks.find((y) => y.id === current) : undefined;
    if (!x) return;
    // 当前任务在折起来的项目里、或者在“显示更多”后面：先露出来
    setFolded((f) => ({ ...f, [x.cwd]: false }));
    const idx = groupTasks(tasks).find(([cwd]) => cwd === x.cwd)?.[1].findIndex((y) => y.id === x.id) ?? 0;
    if (idx >= PER_PROJECT) setExpanded((e) => ({ ...e, [x.cwd]: true }));
    setRenaming(x.id);
  }, [command?.n]);

  return (
    <nav className="sidebar" aria-label={t('side.projects')}>
      {foldersFor && <ProjectFoldersDialog project={foldersFor} folders={extrasOf(foldersFor)} notify={notify} onClose={() => setFoldersFor(null)} />}
      <div className="side-top drag">
        <span className="brand"><Logo size={22} /></span>
        <NavArrows />
        <span className="spacer" />
        <button type="button" className="icon-btn no-drag" aria-label={t('nav.collapse')} title={t('nav.collapse')} onClick={onCollapse}>
          <Icon name="sidebar" size={16} />
        </button>
      </div>
      <div className="side-nav">
        <button type="button" className="nav-item" onClick={onNew} aria-current={nav === 'task' && !current}>
          <Icon name="plus" size={16} />{t('nav.newTask')}
        </button>
        <button type="button" className="nav-item" aria-haspopup="dialog" onClick={onSearch}>
          <Icon name="search" size={16} />{t('nav.search')}<span className="spacer" /><ShortcutKbd id="task.search" />
        </button>
        <button type="button" className="nav-item" onClick={() => onNav('flows')} aria-current={nav === 'flows'}>
          <Icon name="flow" size={16} />{t('nav.flows')}
        </button>
        <button type="button" className="nav-item" onClick={() => onNav('plugins')} aria-current={nav === 'plugins'}>
          <Icon name="plug" size={16} />{t('nav.plugins')}
        </button>
        <button type="button" className="nav-item" onClick={() => onNav('usage')} aria-current={nav === 'usage'}>
          <Icon name="gauge" size={16} />{t('nav.usage')}
        </button>
      </div>

      <div className="side-scroll">
        <div className="side-label">
          <span className="grow">{t('side.projects')}</span>
          <AddProject recent={recent} notify={notify} onAdded={onNewInProject} defaultDir={newProjectDir} defaultGit={newProjectGit} />
        </div>
        {tasks.length === 0 && projects.length === 0 && <div className="side-empty">{t('side.noTasks')}</div>}
        {groups.map(([cwd, list]) => {
          const name = cwd.split(/[\\/]/).filter(Boolean).pop() ?? cwd;
          // 置顶的排在前面（其余保持最近活动的顺序）
          const ordered = [...list].sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned));
          const shown = expanded[cwd] ? ordered : ordered.slice(0, PER_PROJECT);
          const extras = extrasOf(cwd);
          return (
            <div key={cwd} className={`project${currentProject === cwd && nav === 'task' && !current ? ' current' : ''}`}>
              <div className="project-row">
                <button type="button" className="project-head" title={[cwd, ...extras.map((x) => `+ ${x}`)].join('\n')} aria-expanded={!folded[cwd]}
                  onClick={() => (list.length ? setFolded({ ...folded, [cwd]: !folded[cwd] }) : onNewInProject(cwd))}>
                  <Icon name="folder" size={16} /><span className="ellipsis">{name}</span>
                  {codexLinkOn && linked.has(cwd) && <span className="cx-linked" title={t('side.codexIsLinked')}><AgentIcon agent="cx" size={11} /></span>}
                  {wslDistro(cwd) && <span className="env-tag" title={t('side.wslTag', { distro: wslDistro(cwd)! })}><Icon name="remote" size={10} />WSL</span>}
                  {sshHostOf(cwd) && <span className="env-tag ssh" title={t('side.sshTag', { host: sshHostOf(cwd)! })}><Icon name="remote" size={10} />SSH</span>}
                  {busyHist.has(cwd) && <span className="hist-busy" title={t('side.importingHistory')}><span className="spinner" aria-hidden="true" /><span className="sr-only">{t('side.importingHistory')}</span></span>}
                </button>
                <span className="project-acts">
                  <button type="button" className="icon-btn sm" title={t('side.newTaskIn')} aria-label={`${t('side.newTaskIn')}: ${name}`} onClick={() => onNewInProject(cwd)}>
                    <Icon name="edit" size={13} />
                  </button>
                  <span className="pop-anchor">
                    <button type="button" className="icon-btn sm" aria-label={t('task.more')} aria-haspopup="menu" aria-expanded={menuFor === cwd} onClick={() => setMenuFor(menuFor === cwd ? null : cwd)}><Icon name="more" size={14} /></button>
                    <Popover menu label={name} open={menuFor === cwd} onClose={() => setMenuFor(null)} anchor="bottom-right" className="menu-pop">
                      <button type="button" role="menuitem" tabIndex={-1} className="menu-row" onClick={() => { setMenuFor(null); onNewInProject(cwd); }}><Icon name="edit" size={16} /><span className="label">{t('side.newTaskIn')}</span></button>
                      {desktop && !sshHostOf(cwd) && <button type="button" role="menuitem" tabIndex={-1} className="menu-row" onClick={() => { setMenuFor(null); desktop?.openPath(cwd); }}><Icon name="external" size={16} /><span className="label">{t('panel.openExternal')}</span></button>}
                      {/* 工作文件夹：主文件夹以外 agent 也能读写的；有的话第二行写几个 */}
                      <button type="button" role="menuitem" tabIndex={-1} className={`menu-row${extras.length ? ' two' : ''}`} aria-haspopup="dialog" onClick={() => { setMenuFor(null); setFoldersFor(cwd); }}>
                        <Icon name="folderPlus" size={16} />
                        {extras.length
                          ? <span className="label col"><span>{t('pf.menu')}</span><span className="mi-hint">{plural(t('pf.count', { n: extras.length }), extras.length)}</span></span>
                          : <span className="label">{t('pf.menu')}</span>}
                      </button>
                      {codexLinkOn && !wslDistro(cwd) && !sshHostOf(cwd) && (codexReady || linked.has(cwd)) && (linked.has(cwd) ? (
                        <button type="button" role="menuitem" tabIndex={-1} className="menu-row" onClick={() => { setMenuFor(null); checkLink(cwd, false); }}>
                          <AgentIcon agent="cx" size={16} /><span className="label">{t('side.codexIsLinked')}</span><Icon name="check" size={14} className="menu-check" />
                        </button>
                      ) : (
                        <button type="button" role="menuitem" tabIndex={-1} className="menu-row two" onClick={() => { setMenuFor(null); createInCodex(cwd); }}>
                          <AgentIcon agent="cx" size={16} /><span className="label col"><span>{t('side.codexCreate')}</span><span className="mi-hint">{t('side.codexCreateHint')}</span></span>
                        </button>
                      ))}
                      {!wslDistro(cwd) && !sshHostOf(cwd) && <button type="button" role="menuitem" tabIndex={-1} className="menu-row" onClick={() => {
                        setMenuFor(null);
                        api.syncProject(cwd).then((r) => {
                          const apps = [r.cx ? 'Codex' : '', r.ag ? 'Antigravity' : ''].filter(Boolean);
                          if (codexReady && !r.codex?.linked) { notify(apps.length ? `${t('side.synced', { apps: apps.join('、') })} ${t('side.codexNotYet')}` : t('side.codexNotYet')); return; }
                          notify(apps.length ? t('side.synced', { apps: apps.join('、') }) : t('side.syncFailed'));
                        }).catch(() => notify(t('side.syncFailed')));
                      }}>
                        <Icon name="refresh" size={16} /><span className="label">{t('side.syncProject')}</span>
                      </button>}
                      {/* 从 Claude Code、Codex、Antigravity 导入这个项目以前的会话（再点一次是安全的：导入过的不会重复）；远程项目暂不支持 */}
                      <button type="button" role="menuitem" tabIndex={-1} className="menu-row" aria-disabled={sshHostOf(cwd) || busyHist.has(cwd) ? true : undefined}
                        title={sshHostOf(cwd) ? t('hist.reason.env') : busyHist.has(cwd) ? t('side.importingHistory') : t('side.importHistoryHint', { cap: HISTORY_CAP })}
                        onClick={() => { if (sshHostOf(cwd) || busyHist.has(cwd)) return; setMenuFor(null); importHistory(cwd); }}>
                        <Icon name="clock" size={16} /><span className="label">{t('side.importHistory')}</span>
                      </button>
                      <button type="button" role="menuitem" tabIndex={-1} className="menu-row" onClick={() => { setMenuFor(null); api.removeProject(cwd); }}><Icon name="x" size={16} /><span className="label">{t('side.removeProject')}</span></button>
                    </Popover>
                  </span>
                </span>
              </div>
              {!folded[cwd] && shown.map((x) => (
                renaming === x.id ? (
                  <div key={x.id} className="task-item renaming">
                    <input className="rename-input" autoFocus defaultValue={x.title} aria-label={t('task.rename')} maxLength={120}
                      onFocus={(e) => e.currentTarget.select()}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') { const v = e.currentTarget.value; setRenaming(null); if (v.trim() && v !== x.title) api.updateTask(x.id, { title: v }).catch(() => {}); }
                        if (e.key === 'Escape') setRenaming(null);
                      }}
                      onBlur={(e) => { const v = e.currentTarget.value; setRenaming(null); if (v.trim() && v !== x.title) api.updateTask(x.id, { title: v }).catch(() => {}); }} />
                  </div>
                ) :
                <button key={x.id} type="button" className={`task-item${showStatus ? '' : ' one'}${taskMenu?.id === x.id ? ' menu-open' : ''}`} aria-current={current === x.id} onClick={() => onOpen(x.id)}
                  onContextMenu={(e) => { e.preventDefault(); setTaskMenu({ id: x.id, x: e.clientX, y: e.clientY }); }}>
                  <span className="t ellipsis">
                    {x.pinned && <Icon name="pin" size={11} className="pin-mark" />}
                    {x.worktree && (() => {
                      // setup 等允许 / 失败了：记号换成提醒的颜色，悬停说明
                      const mark = x.worktree.missing ? null : setupMark(x.worktree.setup);
                      const tip = x.worktree.missing ? t('wt.sideMissing')
                        : `${t('wt.chip', { branch: x.worktree.branch })}${mark === 'attn' ? ` · ${t(x.worktree.setup === 'failed' ? 'wt.setup.failed' : 'wt.setup.chipAsk')}` : mark === 'run' ? ` · ${t('wt.setup.chipRunning')}` : ''}`;
                      return (
                        <span className={`wt-mark${x.worktree.missing ? ' missing' : ''}${mark ? ` setup-${mark}` : ''}`} title={tip}>
                          <Icon name="worktree" size={12} />
                          <span className="sr-only">{tip}</span>
                        </span>
                      );
                    })()}
                    {x.title || t('task.untitled')}
                  </span>
                  {(showStatus || x.running || (agentIcons && x.agents.length > 0)) && <span className="s">
                    {x.running ? <span className="dot busy" /> : null}
                    {agentIcons && x.agents.map((a) => <AgentIcon key={a} agent={a} size={13} />)}
                    {showStatus && <span className="ellipsis">{plural(t(x.statusKey, x.statusVars), x.statusVars?.n)}</span>}
                  </span>}
                </button>
              ))}
              {!folded[cwd] && list.length > PER_PROJECT && (
                <button type="button" className="show-more" onClick={() => setExpanded({ ...expanded, [cwd]: !expanded[cwd] })}>
                  {expanded[cwd] ? t('side.showLess') : t('side.showMore')}
                </button>
              )}
            </div>
          );
        })}
      </div>

      {taskMenu && menuTask && (
        <TaskMenu x={taskMenu.x} y={taskMenu.y} task={menuTask} agents={agents} onClose={() => setTaskMenu(null)}
          onRename={() => setRenaming(menuTask.id)}
          onDuplicate={() => api.duplicateTask(menuTask.id).then((c) => onOpen(c.id)).catch((e) => notify(errorText(t, e instanceof ApiError ? e.message : String(e))))}
          onDelete={() => { if (confirm(deleteConfirmText(t, menuTask.worktree))) api.deleteTask(menuTask.id).then(() => { if (current === menuTask.id) onNew(); }).catch(() => {}); }}
          notify={notify} />
      )}

      <div className="side-bottom">
        {/* 桌面版有新版本：像 Codex 那样在左下角提示，点了去下载；× = 这个版本不再提示（设置里可以整个关掉） */}
        {update && (
          <div className="side-update" role="status">
            <Icon name="download" size={15} />
            <span className="grow ellipsis side-update-text">{t('update.available', { v: update.version })}</span>
            <a className="btn sm primary" href={update.url} target="_blank" rel="noreferrer">{t('update.download')}</a>
            <button type="button" className="icon-btn sm" aria-label={t('update.skip')} title={t('update.skip')}
              onClick={() => api.settings({ updateSkip: update.version }).catch(() => {})}>
              <Icon name="x" size={13} />
            </button>
          </div>
        )}
        <div className={`side-agents pop-anchor ring-${ringSize}`} aria-label={t('side.agents')}>
          {/* 只显示这台电脑上找得到的 agent（没装的不占位置）；正在跑的总是显示 */}
          {agents.filter((a) => a.path || a.busy).map((a) => {
            const used = maxUsed(a.id);
            const status = a.busy ? t('health.busy') : t(`health.${a.health}`);
            return (
              <button key={a.id} type="button" className="agent-dot" title={limitsFor === a.id ? undefined : `${a.name} · ${status}${used >= 0 ? ` · ${t('usage.used', { p: used })}` : ''}`}
                aria-label={`${a.name}: ${status}`} aria-expanded={limitsFor === a.id} onClick={() => setLimitsFor(limitsFor === a.id ? null : a.id)}>
                <AgentRing agent={a.id} used={used} state={a.busy ? 'busy' : a.health} />
                {/* 能用时不显示；没登录 / 出错 / 找不到才有一个 6px 的状态点 */}
                {!a.busy && a.health !== 'ready' && a.health !== 'untested' && <span className={`dot ${a.health}`} aria-hidden="true" />}
              </button>
            );
          })}
          {limitsFor && (
            <LimitsPop agent={agents.find((a) => a.id === limitsFor)!} usage={usage[limitsFor]} onClose={() => setLimitsFor(null)}
              onAll={() => { setLimitsFor(null); onNav('usage'); }} />
          )}
        </div>
        <button type="button" className="nav-item" onClick={() => onNav('settings')} aria-current={nav === 'settings'}>
          <Icon name="gear" size={16} />{t('nav.settings')}
        </button>
      </div>
    </nav>
  );
}
