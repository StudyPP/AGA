// 侧栏：仿照 Codex——顶部新建、搜索、插件；中间按项目分组的任务；底部本机 agent 和设置。
import { useEffect, useMemo, useRef, useState } from 'react';
import type { AgentId, AgentInfo, AgentUsage, SshHostInfo, TaskSummary, WslDistroInfo } from '../../shared/types.ts';
import { api, ApiError } from './api.ts';
import { errorText, useT } from './i18n.ts';
import { Logo } from './Logo.tsx';
import { AgentIcon, Icon, Modal, Popover, copyText, desktop, sshHostOf } from './ui.tsx';
import { SshDialog } from './SshDialog.tsx';

export type Nav = 'task' | 'plugins' | 'settings' | 'flows' | 'usage';

/** 添加项目：打开已有文件夹，或新建一个 */
function AddProject({ recent, onAdded, notify }: { recent: string[]; onAdded: (agentCwd: string) => void; notify: (m: string) => void }) {
  const { t } = useT();
  const [open, setOpen] = useState(false);
  const parentGuess = (recent[0] ?? '').replace(/[\\/][^\\/]+$/, '');
  const [parent, setParent] = useState(parentGuess);
  const [distros, setDistros] = useState<WslDistroInfo[]>([]);
  const [hosts, setHosts] = useState<SshHostInfo[]>([]);
  const [connecting, setConnecting] = useState<string | null>(null);
  const [browse, setBrowse] = useState<{ path: string; dirs: string[] } | null>(null);
  const [addSsh, setAddSsh] = useState(false);
  useEffect(() => {
    if (!open) return;
    api.wsl().then(setDistros).catch(() => setDistros([]));
    api.ssh().then(setHosts).catch(() => setHosts([]));
    setBrowse(null);
  }, [open]);
  const [name, setName] = useState('');
  const [git, setGit] = useState(true);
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
        onClick={() => { setOpen(true); setParent(parentGuess); }}>
        <Icon name="folderPlus" size={15} />
      </button>
      <Modal open={open} onClose={() => setOpen(false)} title={t('side.addProject')}>
        <form className="new-project" onSubmit={(e) => { e.preventDefault(); create(); }}>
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
          {remoteHost && browse && (
            <div className="remote-dirs" role="listbox" aria-label={t('project.browse')}>
              <div className="mono small muted ellipsis">{remoteHost}:{browse.path}</div>
              {browse.path !== '/' && (
                <button type="button" className="remote-dir" onClick={() => browseRemote(browse.path.replace(/\/[^/]+\/?$/, '') || '/')}><Icon name="folder" size={13} />..</button>
              )}
              {browse.dirs.map((d) => (
                <button key={d} type="button" className="remote-dir" onClick={() => browseRemote(`${browse.path.replace(/\/$/, '')}/${d}`)}><Icon name="folder" size={13} />{d}</button>
              ))}
              {browse.dirs.length === 0 && <span className="small muted">{t('newProject.sshEmpty')}</span>}
            </div>
          )}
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
              <button type="button" className="link-btn small" disabled={!parent.trim()} onClick={async () => {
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
      <SshDialog open={addSsh} onClose={() => setAddSsh(false)} onSaved={(c) => {
        const target = c.port ? `${c.host}:${c.port}` : c.host;
        api.ssh().then(setHosts).catch(() => {});
        useHost(target);
      }} />
    </>
  );
}

const PER_PROJECT = 5;

/** \\wsl.localhost\Ubuntu\... → Ubuntu */
const wslDistro = (p: string) => /^[\\/]{2}wsl(?:\.localhost|\$)[\\/]([^\\/]+)/i.exec(p)?.[1] ?? null;

export function Sidebar({ tasks, agents, current, nav, onNew, onOpen, onNav, onCollapse, projects, recent, usage, currentProject, onNewInProject, notify, codexLinked, codexLinkedMode }: {
  tasks: TaskSummary[];
  codexLinked: string[];
  codexLinkedMode: boolean;
  agents: AgentInfo[];
  projects: string[];
  recent: string[];
  usage: Record<AgentId, AgentUsage>;
  currentProject: string | null;
  onNewInProject: (agentCwd: string) => void;
  notify: (m: string) => void;
  current: string | null;
  nav: Nav;
  onNew: () => void;
  onOpen: (id: string) => void;
  onNav: (n: Nav) => void;
  onCollapse: () => void;
}) {
  const { t } = useT();
  const [searching, setSearching] = useState(false);
  const [q, setQ] = useState('');
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [folded, setFolded] = useState<Record<string, boolean>>({});

  // Codex 的关联项目只能在 Codex 应用里建：打开 Codex 后，回到 AGA 时自动找一下有没有建好
  const codexReady = codexLinkedMode && !!agents.find((a) => a.id === 'cx')?.path;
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
  const createInCodex = (cwd: string) => {
    copyText(cwd);
    waitingLink.current = cwd;
    api.openCodexProject().catch(() => {});
    notify(t('side.codexGuide'));
  };

  const filtered = q.trim() ? tasks.filter((x) => (x.title || '').toLowerCase().includes(q.trim().toLowerCase())) : tasks;
  // 按项目分组，项目按最近活动排序
  const groups = useMemo(() => {
    const m = new Map<string, TaskSummary[]>();
    for (const x of filtered) m.set(x.cwd, [...(m.get(x.cwd) ?? []), x]);
    const withTasks = [...m.entries()].sort((a, b) => b[1][0].updatedAt - a[1][0].updatedAt);
    // 还没有任务的项目也列出来（搜索时不列）
    const empty = q.trim() ? [] : projects.filter((p) => !m.has(p)).map((p): [string, TaskSummary[]] => [p, []]);
    return [...withTasks, ...empty];
  }, [filtered, projects, q]);
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const maxUsed = (a: AgentId) => Math.max(-1, ...(usage[a]?.limits?.windows ?? []).map((w) => w.usedPercent ?? -1));

  return (
    <nav className="sidebar" aria-label={t('side.projects')}>
      <div className="side-top drag">
        <span className="brand"><Logo size={22} /></span>
        <span className="spacer" />
        <button type="button" className="icon-btn no-drag" aria-label={t('nav.collapse')} title={t('nav.collapse')} onClick={onCollapse}>
          <Icon name="sidebar" size={16} />
        </button>
      </div>
      <div className="side-nav">
        <button type="button" className="nav-item" onClick={onNew} aria-current={nav === 'task' && !current}>
          <Icon name="plus" size={16} />{t('nav.newTask')}
        </button>
        <button type="button" className="nav-item" aria-expanded={searching} onClick={() => { setSearching(!searching); setQ(''); }}>
          <Icon name="search" size={16} />{t('nav.search')}
        </button>
        {searching && (
          <div className="side-search">
            <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('side.searchPlaceholder')} aria-label={t('side.searchPlaceholder')}
              onKeyDown={(e) => { if (e.key === 'Escape') { setSearching(false); setQ(''); } }} />
          </div>
        )}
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
          <AddProject recent={recent} notify={notify} onAdded={onNewInProject} />
        </div>
        {tasks.length === 0 && projects.length === 0 && <div className="side-empty">{t('side.noTasks')}</div>}
        {tasks.length > 0 && filtered.length === 0 && <div className="side-empty">{t('side.noMatch')}</div>}
        {groups.map(([cwd, list]) => {
          const name = cwd.split(/[\\/]/).filter(Boolean).pop() ?? cwd;
          const shown = expanded[cwd] ? list : list.slice(0, PER_PROJECT);
          return (
            <div key={cwd} className={`project${currentProject === cwd && nav === 'task' && !current ? ' current' : ''}`}>
              <div className="project-row">
                <button type="button" className="project-head" title={cwd} aria-expanded={!folded[cwd]}
                  onClick={() => (list.length ? setFolded({ ...folded, [cwd]: !folded[cwd] }) : onNewInProject(cwd))}>
                  <Icon name={folded[cwd] ? 'folder' : 'folder'} size={15} /><span className="ellipsis">{name}</span>
                  {codexReady && linked.has(cwd) && <span className="cx-linked" title={t('side.codexIsLinked')}><AgentIcon agent="cx" size={11} /></span>}
                  {wslDistro(cwd) && <span className="env-tag" title={t('side.wslTag', { distro: wslDistro(cwd)! })}>WSL</span>}
                  {sshHostOf(cwd) && <span className="env-tag ssh" title={t('side.sshTag', { host: sshHostOf(cwd)! })}>SSH</span>}
                </button>
                <span className="project-acts">
                  <button type="button" className="icon-btn sm" title={t('side.newTaskIn')} aria-label={`${t('side.newTaskIn')}: ${name}`} onClick={() => onNewInProject(cwd)}>
                    <Icon name="edit" size={13} />
                  </button>
                  <span className="pop-anchor">
                    <button type="button" className="icon-btn sm" aria-label={t('task.more')} onClick={() => setMenuFor(menuFor === cwd ? null : cwd)}><Icon name="more" size={14} /></button>
                    <Popover open={menuFor === cwd} onClose={() => setMenuFor(null)} anchor="bottom-right" className="menu-pop">
                      <button type="button" className="menu-item" onClick={() => { setMenuFor(null); onNewInProject(cwd); }}><Icon name="edit" size={14} /><span className="grow">{t('side.newTaskIn')}</span></button>
                      {desktop && !sshHostOf(cwd) && <button type="button" className="menu-item" onClick={() => { setMenuFor(null); desktop?.openPath(cwd); }}><Icon name="external" size={14} /><span className="grow">{t('panel.openExternal')}</span></button>}
                      {codexReady && !wslDistro(cwd) && !sshHostOf(cwd) && (linked.has(cwd) ? (
                        <button type="button" className="menu-item" onClick={() => { setMenuFor(null); checkLink(cwd, false); }}>
                          <AgentIcon agent="cx" size={14} /><span className="grow">{t('side.codexIsLinked')}</span><Icon name="check" size={13} />
                        </button>
                      ) : (
                        <button type="button" className="menu-item" onClick={() => { setMenuFor(null); createInCodex(cwd); }}>
                          <AgentIcon agent="cx" size={14} /><span className="grow col"><span>{t('side.codexCreate')}</span><span className="mi-hint">{t('side.codexCreateHint')}</span></span>
                        </button>
                      ))}
                      {!wslDistro(cwd) && !sshHostOf(cwd) && <button type="button" className="menu-item" onClick={() => {
                        setMenuFor(null);
                        api.syncProject(cwd).then((r) => {
                          const apps = [r.cx ? 'Codex' : '', r.ag ? 'Antigravity' : ''].filter(Boolean);
                          if (codexReady && !r.codex?.linked) { notify(apps.length ? `${t('side.synced', { apps: apps.join('、') })} ${t('side.codexNotYet')}` : t('side.codexNotYet')); return; }
                          notify(apps.length ? t('side.synced', { apps: apps.join('、') }) : t('side.syncFailed'));
                        }).catch(() => notify(t('side.syncFailed')));
                      }}>
                        <Icon name="refresh" size={14} /><span className="grow">{t('side.syncProject')}</span>
                      </button>}
                      <button type="button" className="menu-item" onClick={() => { setMenuFor(null); api.removeProject(cwd); }}><Icon name="x" size={14} /><span className="grow">{t('side.removeProject')}</span></button>
                    </Popover>
                  </span>
                </span>
              </div>
              {!folded[cwd] && shown.map((x) => (
                <button key={x.id} type="button" className="task-item" aria-current={current === x.id} onClick={() => onOpen(x.id)}>
                  <span className="t ellipsis">{x.title || t('task.untitled')}</span>
                  <span className="s">
                    {x.running ? <span className="dot busy" /> : null}
                    {x.agents.map((a) => <AgentIcon key={a} agent={a} size={13} />)}
                    <span className="ellipsis">{t(x.statusKey, x.statusVars)}</span>
                  </span>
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

      <div className="side-bottom">
        <div className="side-agents" aria-label={t('side.agents')}>
          {agents.map((a) => {
            const used = maxUsed(a.id);
            const status = a.busy ? t('health.busy') : t(`health.${a.health}`);
            return (
              <button key={a.id} type="button" className="agent-dot" title={`${a.name} · ${status}${used >= 0 ? ` · ${t('usage.used', { p: used })}` : ''}`}
                aria-label={`${a.name}: ${status}`} onClick={() => onNav('usage')}>
                <AgentIcon agent={a.id} size={20} />
                <span className={`dot ${a.busy ? 'busy' : a.health}`} />
                {used >= 0 && <span className={`mini-bar${used >= 90 ? ' hot' : used >= 70 ? ' warm' : ''}`}><span style={{ width: `${used}%` }} /></span>}
              </button>
            );
          })}
        </div>
        <button type="button" className="nav-item" onClick={() => onNav('settings')} aria-current={nav === 'settings'}>
          <Icon name="gear" size={16} />{t('nav.settings')}
        </button>
      </div>
    </nav>
  );
}
