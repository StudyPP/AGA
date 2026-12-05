// 任务页：顶栏、对话、输入框，以及右侧面板。
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { AgentId, AgentMessage, AppState, Flow, Task } from '../../shared/types.ts';
import { api } from './api.ts';
import { Composer, type SendPlan } from './Composer.tsx';
import { useT } from './i18n.ts';
import { FileTile } from './Files.tsx';
import { AgentBlock, CompareBlock, FlowBlock, useErr, type Notify } from './Messages.tsx';
import { changesTab, fileTab, newTab, SidePanel, type PanelTab } from './SidePanel.tsx';
import { AgentIcon, Icon, Popover, PreviewContext, ResizeHandle, agentName, copyText, useWidth } from './ui.tsx';
import { LogoMark } from './Logo.tsx';

/**
 * 回复里提到的路径 → 项目里的相对路径。
 * 绝对路径要在项目文件夹里；相对路径要能在项目文件列表里找到（也接受只写文件名、且只有一个同名文件的情况）。
 */
export function makeResolver(agentCwd: string, files: string[]) {
  const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '');
  const root = norm(agentCwd).toLowerCase();
  const set = new Set(files);
  return (raw: string): string | null => {
    const p = norm(raw.trim().replace(/^["'`]|["'`]$/g, '').replace(/:(\d+)(:\d+)?$/, ''));
    if (!p || p.length > 260 || /[<>|*?\n]/.test(p) || /^[a-z]+:\/\//i.test(p)) return null;
    if (/^([a-z]:\/|\/)/i.test(p)) return p.toLowerCase().startsWith(`${root}/`) ? p.slice(root.length + 1) : null;
    const rel = p.replace(/^\.\//, '');
    if (set.has(rel)) return rel;
    const tail = files.filter((f) => f.endsWith(`/${rel}`));
    return tail.length === 1 ? tail[0] : null;
  };
}

function usePanel() {
  const [open, setOpenState] = useState(() => localStorage.getItem('aga.panel') !== '0');
  const [tabs, setTabs] = useState<PanelTab[]>(() => [changesTab()]);
  const [active, setActive] = useState('changes');
  const setOpen = (v: boolean) => { setOpenState(v); localStorage.setItem('aga.panel', v ? '1' : '0'); };
  // 右边的文件树（仿 Claude Code 的文件面板）
  const [tree, setTreeState] = useState(() => localStorage.getItem('aga.tree') === '1');
  const setTree = (v: boolean) => { setTreeState(v); localStorage.setItem('aga.tree', v ? '1' : '0'); };
  return { open, setOpen, tabs, setTabs, active, setActive, tree, setTree };
}

/** 自己发的消息：鼠标移上去时显示 编辑（放回输入框改了再发）和 复制 */
function UserActions({ text, onEdit }: { text: string; onEdit: () => void }) {
  const { t } = useT();
  const [copied, setCopied] = useState(false);
  return (
    <div className="msg-actions user-actions">
      <button type="button" className="icon-btn" title={t('msg.edit')} aria-label={t('msg.edit')} onClick={onEdit}>
        <Icon name="edit" size={14} />
      </button>
      <button type="button" className="icon-btn" title={copied ? t('msg.copied') : t('msg.copy')} aria-label={t('msg.copy')}
        onClick={() => { copyText(text); setCopied(true); window.setTimeout(() => setCopied(false), 1500); }}>
        <Icon name={copied ? 'check' : 'copy'} size={14} />
      </button>
    </div>
  );
}

export function TaskView({ state, task, projectPath, isGit, onCreated, notify, newHeader, activeFlow, setActiveFlow, onOpenCanvas }: {
  activeFlow: Flow | null;
  setActiveFlow: (id: string | null) => void;
  onOpenCanvas: (flow: Flow) => void;
  /** 还没有任务时，顶栏里显示的内容（项目选择） */
  newHeader?: ReactNode;
  state: AppState;
  task: Task | null;
  projectPath: string | null;
  isGit: boolean | null;
  onCreated: (id: string) => void;
  notify: Notify;
}) {
  const { t } = useT();
  const onErr = useErr(notify);
  const chatRef = useRef<HTMLDivElement>(null);
  const [menu, setMenu] = useState(false);
  const [draft, setDraft] = useState<{ text: string; n: number } | null>(null);
  const panel = usePanel();
  const [panelW, setPanelW] = useWidth('aga.panelWidth', Math.min(560, Math.round(window.innerWidth * 0.4)), 300, Math.max(400, Math.round(window.innerWidth * 0.7)));
  const stick = useRef(true);

  const agentMsgs = (task?.messages ?? []).filter((m): m is AgentMessage => m.kind === 'agent');
  const busyAgents = agentMsgs.filter((m) => m.status === 'running').map((m) => m.agent);
  const running = busyAgents.length > 0;
  const refreshKey = agentMsgs.map((m) => `${m.id}:${m.status}`).join(',');
  const involved = [...new Set(agentMsgs.map((m) => m.agent))];

  useEffect(() => {
    const el = chatRef.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [task?.messages, task?.updatedAt]);

  const ensureTask = async (): Promise<string | null> => {
    if (task) return task.id;
    if (!projectPath) return null;
    const created = await api.createTask(projectPath);
    onCreated(created.id);
    return created.id;
  };
  const onSend = async (text: string, plan: SendPlan) => {
    try {
      const id = await ensureTask();
      if (!id) return false;
      if (plan.kind === 'flow') await api.sendFlow(id, text, plan.flow, plan.source);
      else await api.send(id, text, plan.agent, plan.reviewer);
      stick.current = true;
      return true;
    } catch (e) { onErr(e); return false; }
  };
  const onCompare = async (text: string) => {
    try {
      const id = await ensureTask();
      if (!id) return false;
      await api.compare(id, text);
      stick.current = true;
      return true;
    } catch (e) { onErr(e); return false; }
  };

  const reviewer = state.settings.autoReview ? state.settings.reviewer : null;
  // 在右侧打开项目里的文件
  const openFile = (path: string) => {
    const existing = panel.tabs.find((x) => x.kind === 'file' && x.path === path);
    if (existing) panel.setActive(existing.id);
    else { const tab = fileTab(path); panel.setTabs([...panel.tabs.filter((x) => x.kind !== 'new'), tab]); panel.setActive(tab.id); }
    panel.setOpen(true);
  };
  const [files, setFiles] = useState<string[]>([]);
  useEffect(() => {
    if (!task) return;
    api.files(task.id, '').then((f) => setFiles(f.map((x) => x.path))).catch(() => {});
  }, [task?.id, refreshKey]);
  const preview = useMemo(() => (task ? {
    openFile, resolve: makeResolver(task.agentCwd, files), rawUrl: (p: string) => api.rawUrl(task.id, p),
  } : {}), [task?.id, task?.agentCwd, panel.tabs, files]);
  const showChanges = () => {
    if (!panel.tabs.some((x) => x.kind === 'changes')) panel.setTabs([changesTab(), ...panel.tabs]);
    panel.setActive('changes');
    panel.setOpen(true);
  };

  let body: ReactNode;
  if (!task || task.messages.length === 0) {
    const name = projectPath ? projectPath.split(/[\\/]/).filter(Boolean).pop() : '';
    const exec = state.settings.executor;
    body = (
      <div className="empty">
        <div className="empty-mark"><LogoMark size={60} flat /></div>
        <h2>{projectPath ? t('task.start', { project: name ?? '' }) : t('task.startNoProject')}</h2>
        <p className="empty-sub">
          <span><AgentIcon agent={exec} size={16} />{t('task.emptyDoes', { agent: agentName(exec) })}</span>
          {reviewer && reviewer !== exec && <><span className="sep">·</span><span><AgentIcon agent={reviewer} size={16} />{t('task.emptyReviews', { agent: agentName(reviewer) })}</span></>}
        </p>
      </div>
    );
  } else {
    body = task.messages.map((m) => {
      if (m.kind === 'user') {
        return (
          <div key={m.id} className="bubble-wrap">
            {m.attachments?.length ? (
              <div className="bubble-attach">
                {m.attachments.map((a) => (
                  <button key={a.id} type="button" className={`attach-chip${a.image ? ' img' : ''}`} title={a.name} onClick={() => openFile(a.path)}>
                    {a.image
                      ? <img src={api.rawUrl(task.id, a.path)} alt={a.name} />
                      : <><FileTile path={a.name} size={30} /><span className="attach-name ellipsis">{a.name}</span></>}
                  </button>
                ))}
              </div>
            ) : null}
            {m.text && <div className="bubble">{m.text}</div>}
            {m.text && <UserActions text={m.text} onEdit={() => setDraft({ text: m.text, n: Date.now() })} />}
            {m.annotations?.length ? (
              <div className="bubble-notes">
                {m.annotations.map((a) => (
                  <button key={a.id} type="button" className="note-chip" onClick={() => openFile(a.path)} title={a.quote}>
                    <Icon name="edit" size={12} /><span className="mono">{a.path.split('/').pop()}{a.page ? ` p${a.page}` : a.line ? `:${a.line}` : ''}</span>
                    <span className="ellipsis note-text">{a.comment}</span>
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        );
      }
      if (m.kind === 'note') {
        const vars = Object.fromEntries(Object.entries(m.vars ?? {}).map(([k, v]) => [k, ['cc', 'cx', 'ag'].includes(v) ? agentName(v as AgentId) : v]));
        return <div key={m.id} className="note">{t(m.key, vars)}</div>;
      }
      if (m.kind === 'compare') return <CompareBlock key={m.id} task={task} c={m} reviewer={reviewer} notify={notify} />;
      if (m.kind === 'flow') return <FlowBlock key={m.id} f={m} />;
      if (m.compareId) return null;
      return <AgentBlock key={m.id} task={task} m={m} notify={notify} />;
    });
  }

  const panelShown = !!task && panel.open && (panel.tabs.length > 0 || panel.tree);
  return (
    <PreviewContext.Provider value={preview}>
    <div className={`main${panelShown ? ' panel-open' : ''}`} style={{ ['--panel-w' as any]: `${panel.tree ? Math.min(panelW + 240, Math.max(panelW, window.innerWidth - 720)) : panelW}px` }}>
      <div className="chat-col">
        <div className="task-head drag">
          {task || !newHeader ? (
            <>
              <Icon name="folder" size={15} className="muted" />
              <h1>{task ? (task.title || t('task.untitled')) : t('nav.newTask')}</h1>
            </>
          ) : <span className="no-drag">{newHeader}</span>}
          <div className="head-agents no-drag">{involved.map((a) => <span key={a} title={agentName(a)}><AgentIcon agent={a} size={18} /></span>)}</div>
          <span className="spacer" />
          {task && running && (
            <button type="button" className="btn no-drag" onClick={() => api.stop(task.id).catch(onErr)}><Icon name="stop" size={13} />{t('task.stop')}</button>
          )}
          {task && (
            <span className="pop-anchor no-drag">
              <button type="button" className="icon-btn" aria-label={t('task.more')} title={t('task.more')} aria-expanded={menu} onClick={() => setMenu(!menu)}>
                <Icon name="more" size={18} />
              </button>
              <Popover open={menu} onClose={() => setMenu(false)} anchor="bottom-right" className="menu-pop">
                <div className="pop-title">{t('task.openIn')}</div>
                {state.agents.filter((a) => a.health !== 'missing').map((a) => (
                  <button key={a.id} type="button" className="menu-item" disabled={!a.canOpenDesktop}
                    onClick={() => { setMenu(false); api.openDesktop(task.id, a.id).catch(onErr); }}>
                    <AgentIcon agent={a.id} size={16} /><span className="grow">{a.name}</span>
                    {!a.canOpenDesktop && <span className="mi-hint">{t('task.openUnsupported')}</span>}
                    {a.id === 'cc' && task.sessions.cc && <span className="mi-hint">{t('task.openInHint.cc')}</span>}
                  </button>
                ))}
                <div className="menu-sep" />
                <button type="button" className="menu-item danger"
                  onClick={() => { setMenu(false); if (confirm(t('task.deleteConfirm'))) api.deleteTask(task.id).then(() => onCreated('')).catch(onErr); }}>
                  <Icon name="trash" size={15} /><span className="grow">{t('task.delete')}</span>
                </button>
              </Popover>
            </span>
          )}
          {task && (
            <button type="button" className="icon-btn no-drag" aria-label={t('files.title')} title={t('files.title')} aria-pressed={panel.open && panel.tree}
              onClick={() => {
                // 面板关着：打开并显示文件树；开着：切换文件树
                if (!panel.open) { panel.setTree(true); panel.setOpen(true); } else panel.setTree(!panel.tree);
              }}>
              <Icon name={panel.open && panel.tree ? 'folderOpen' : 'folder'} size={17} />
            </button>
          )}
          {task && (
            <button type="button" className="icon-btn no-drag" aria-label={t('task.changes')} title={t('task.changes')} onClick={showChanges}>
              <Icon name="diff" size={17} />
            </button>
          )}
          {task && (
            <button type="button" className="icon-btn no-drag" aria-label={t('task.togglePanel')} title={t('task.togglePanel')} aria-pressed={panel.open}
              onClick={() => { if (!panel.tabs.length) { const n = newTab(); panel.setTabs([n]); panel.setActive(n.id); } panel.setOpen(!panel.open); }}>
              <Icon name="panel" size={17} />
            </button>
          )}
          <span className="titlebar-space" />
        </div>
        <div className="chat" ref={chatRef}
          onScroll={(e) => { const el = e.currentTarget; stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80; }}>
          <div className="chat-inner">{body}</div>
        </div>
        <Composer state={state} task={task} busyAgents={busyAgents} onSend={onSend} onCompare={onCompare}
          activeFlow={activeFlow} setActiveFlow={setActiveFlow} onOpenCanvas={onOpenCanvas}
          ensureTask={ensureTask} canAttach={!!task || !!projectPath} onErr={onErr} onOpenFile={task ? openFile : undefined} draft={draft} />
      </div>
      {panelShown && task && <ResizeHandle width={panelW} setWidth={setPanelW} side="right" label={t('panel.resize')} />}
      {panelShown && task && (
        <SidePanel task={task} tabs={panel.tabs} active={panel.active} setTabs={panel.setTabs} setActive={panel.setActive}
          refreshKey={refreshKey} isGit={isGit} onClose={() => panel.setOpen(false)} tree={panel.tree} setTree={panel.setTree} />
      )}
    </div>
    </PreviewContext.Provider>
  );
}
