// 嵌在 VS Code 侧边栏里时顶栏最前面的那一块：现在的任务（点开是这个项目最近的任务）和“新建任务”。
// AGA 自己的侧栏在这个模式下不显示，换任务就靠它。
import { useState } from 'react';
import { HISTORY_CAP, type TaskSummary } from '../../shared/types.ts';
import { useT } from './i18n.ts';
import { AgentIcon, Icon, MenuCheck, Popover, plural } from './ui.tsx';

/** 菜单里最多列多少个任务（新的在前；更早的在完整界面里找） */
const MAX_TASKS = 40;

export function EmbedHead({ tasks, current, title, onNew, onOpen, folders, history, agentIcons = true }: {
  /** 每个任务下面显示参与过的 agent（导入的历史会话：它来自哪个软件）；设置里可以关 */
  agentIcons?: boolean;
  /** 这个项目的任务，新的在前 */
  tasks: TaskSummary[];
  current: string | null;
  /** 现在这个任务的标题（任务读到之后才有） */
  title?: string;
  onNew: () => void;
  onOpen: (id: string) => void;
  /** 项目的工作文件夹（n = 主文件夹以外有几个）：项目找到了才有 */
  folders?: { n: number; onOpen: () => void };
  /** 导入这个项目的历史会话（busy = 正在导入；off = 不能导入的原因）：项目找到了才有 */
  history?: { busy: boolean; off?: string; onImport: () => void };
}) {
  const { t } = useT();
  const [open, setOpen] = useState(false);
  const here = current ? tasks.find((x) => x.id === current) : undefined;
  const label = current ? title || here?.title || t('task.untitled') : t('home.newTask');
  return (
    <div className="embed-head no-drag">
      <span className="pop-anchor embed-switch">
        <button type="button" className={`embed-title${current ? '' : ' fresh'}`} aria-haspopup="menu" aria-expanded={open} title={t('embed.tasks')}
          onClick={() => setOpen(!open)}>
          <span className="ellipsis">{label}</span>
          <Icon name="chevronDown" size={12} className="caret" />
        </button>
        <Popover open={open} onClose={() => setOpen(false)} menu label={t('embed.tasks')} className="embed-tasks">
          <button type="button" role="menuitem" tabIndex={-1} className="menu-row" onClick={() => { setOpen(false); onNew(); }}>
            <Icon name="plus" size={16} /><span className="label">{t('nav.newTask')}</span>
          </button>
          {/* 工作文件夹：主文件夹以外 agent 也能读写的（和桌面版侧栏项目的 ⋯ 菜单里那一项一样） */}
          {folders && (
            <button type="button" role="menuitem" tabIndex={-1} className={`menu-row${folders.n ? ' two' : ''}`} aria-haspopup="dialog"
              onClick={() => { setOpen(false); folders.onOpen(); }}>
              <Icon name="folderPlus" size={16} />
              {folders.n
                ? <span className="label col"><span>{t('pf.menu')}</span><span className="mi-hint">{plural(t('pf.count', { n: folders.n }), folders.n)}</span></span>
                : <span className="label">{t('pf.menu')}</span>}
            </button>
          )}
          {/* 历史会话：从 Claude Code、Codex、Antigravity 导入这个项目以前的会话（和桌面版侧栏项目的 ⋯ 菜单里那一项一样） */}
          {history && (
            <button type="button" role="menuitem" tabIndex={-1} className="menu-row" aria-disabled={history.busy || !!history.off || undefined}
              title={history.off ?? (history.busy ? t('side.importingHistory') : t('side.importHistoryHint', { cap: HISTORY_CAP }))}
              onClick={() => { if (history.busy || history.off) return; setOpen(false); history.onImport(); }}>
              <Icon name="clock" size={16} /><span className="label">{history.busy ? t('side.importingHistory') : t('side.importHistory')}</span>
            </button>
          )}
          <div className="menu-sep" />
          <div className="section-label">{t('embed.tasks')}</div>
          {tasks.length ? (
            <div className="embed-task-list">
              {tasks.slice(0, MAX_TASKS).map((x) => (
                <button key={x.id} type="button" role="menuitem" tabIndex={-1} className="menu-row two" data-label={x.title}
                  aria-current={x.id === current ? 'true' : undefined} onClick={() => { setOpen(false); onOpen(x.id); }}>
                  <span className={`embed-dot${x.running ? ' run' : ''}`} aria-hidden="true" />
                  <span className="label col">
                    <span className="ellipsis">{x.title || t('task.untitled')}</span>
                    <span className="mi-hint embed-task-sub">
                      {agentIcons && x.agents.length > 0 && <span className="embed-task-agents">{x.agents.map((a) => <AgentIcon key={a} agent={a} size={12} />)}</span>}
                      <span className="ellipsis">{plural(t(x.statusKey, x.statusVars), x.statusVars?.n)}</span>
                    </span>
                  </span>
                  {x.id === current && <MenuCheck />}
                </button>
              ))}
            </div>
          ) : <div className="embed-empty">{t('embed.noTasks')}</div>}
        </Popover>
      </span>
      <button type="button" className="icon-btn" aria-label={t('nav.newTask')} title={t('nav.newTask')} onClick={onNew}>
        <Icon name="plus" size={16} />
      </button>
    </div>
  );
}
