import { useEffect, useMemo, useRef, useState } from 'react';
import type { Flow, Lang, ProjectInfo } from '../../shared/types.ts';
import { api, useLive } from './api.ts';
import { Flows } from './Flows.tsx';
import { LangContext, makeT, useT } from './i18n.ts';
import { Plugins } from './Plugins.tsx';
import { Usage } from './Usage.tsx';
import { Settings, type ThemePref } from './Settings.tsx';
import { initZoom, useFontScale } from './zoom.ts';
import { LogoMark } from './Logo.tsx';
import { Sidebar, type Nav } from './Sidebar.tsx';
import { TaskView } from './TaskView.tsx';
import { Icon, Popover, ResizeHandle, desktop, useWidth } from './ui.tsx';

type View = { kind: 'task'; id: string | null } | { kind: 'settings' } | { kind: 'plugins' } | { kind: 'flows' } | { kind: 'usage' };

function readHash(): View {
  const h = location.hash;
  if (h === '#/settings') return { kind: 'settings' };
  if (h === '#/plugins') return { kind: 'plugins' };
  if (h === '#/flows') return { kind: 'flows' };
  if (h === '#/usage') return { kind: 'usage' };
  const m = /^#\/task\/([\w-]+)$/.exec(h);
  return { kind: 'task', id: m ? m[1] : null };
}

// ---------- 主题 ----------
function useTheme() {
  const [pref, setPref] = useState<ThemePref>(() => (localStorage.getItem('aga.theme') as ThemePref) || 'system');
  useEffect(() => {
    localStorage.setItem('aga.theme', pref);
    const mq = matchMedia('(prefers-color-scheme: light)');
    const apply = () => {
      const theme = pref === 'system' ? (mq.matches ? 'light' : 'dark') : pref;
      document.documentElement.dataset.theme = theme;
      desktop?.setTheme(theme);
    };
    apply();
    mq.addEventListener('change', apply);
    return () => mq.removeEventListener('change', apply);
  }, [pref]);
  return [pref, setPref] as const;
}

// ---------- 项目选择（新建任务页顶部） ----------
function ProjectPicker({ path, recent, info, onChoose, notify }: {
  path: string | null; recent: string[]; info: ProjectInfo | null; onChoose: (p: string) => void; notify: (m: string) => void;
}) {
  const { t } = useT();
  const [open, setOpen] = useState(!path && recent.length === 0);
  const [value, setValue] = useState(path ?? '');
  const [picking, setPicking] = useState(false);
  const [check, setCheck] = useState<ProjectInfo | null>(null);
  useEffect(() => { setValue(path ?? ''); }, [path]);

  const use = async (p: string) => {
    if (!p.trim()) return;
    const r = await api.project(p.trim()).catch(() => null);
    setCheck(r);
    if (!r?.exists) return;
    onChoose(r.agentCwd);
    setOpen(false);
  };
  const browse = async () => {
    setPicking(true);
    try {
      // 桌面应用用系统的文件夹对话框；浏览器里由本地服务弹出
      const p = desktop ? await desktop.pickFolder() : (await api.pickFolder()).path;
      if (p) { setValue(p); await use(p); }
    } catch (e) { notify(String(e)); } finally { setPicking(false); }
  };
  const shown = check ?? info;
  return (
    <span className="pop-anchor">
      <button type="button" className="project-btn" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon name="folder" size={15} />
        <span className="mono ellipsis">{path ?? t('app.noProject')}</span>
        {info?.branch && <span className="mono muted">{info.branch}</span>}
        <Icon name="chevronDown" size={12} />
      </button>
      <Popover open={open} onClose={() => setOpen(false)} anchor="bottom-left" className="project-pop">
        <div className="pop-title">{t('project.title')}</div>
        <form className="row" onSubmit={(e) => { e.preventDefault(); use(value); }}>
          <label htmlFor="aga-project" className="sr-only">{t('project.title')}</label>
          <input id="aga-project" className="input mono grow" value={value} placeholder={t('project.placeholder')}
            onChange={(e) => { setValue(e.target.value); setCheck(null); }} autoFocus />
          <button type="button" className="btn" onClick={browse} disabled={picking}>{t('project.browse')}</button>
          <button type="submit" className="btn primary">{t('project.use')}</button>
        </form>
        {picking && !desktop && <span className="muted small">{t('project.picking')}</span>}
        {shown && !shown.exists && <span className="hint">{t('project.notFound')}</span>}
        {shown?.exists && !shown.isGit && <span className="hint">{t('project.notGit')}</span>}
        {shown?.warnNotWindowsDrive && <span className="hint">{t('project.notWindows')}</span>}
        {recent.length > 0 && (
          <div className="recent">
            <span className="muted small">{t('project.recent')}</span>
            {recent.map((r) => <button key={r} type="button" className="menu-item mono" onClick={() => use(r)} title={r}><Icon name="folder" size={14} /><span className="ellipsis grow">{r}</span></button>)}
          </div>
        )}
      </Popover>
    </span>
  );
}

// ---------- 开场动画 ----------
/**
 * 打开应用时：三条依次画出来组成 logo，名字淡入，然后整层淡出。每次启动只放一次（刷新页面不再放），
 * 系统设了“减少动态效果”时不放。数据还没加载完时一直显示，加载完再淡出。
 */
function Intro({ ready }: { ready: boolean }) {
  const [phase, setPhase] = useState<'show' | 'out' | 'gone'>(() =>
    sessionStorage.getItem('aga.intro') || matchMedia('(prefers-reduced-motion: reduce)').matches ? 'gone' : 'show');
  const [minDone, setMinDone] = useState(false);
  useEffect(() => {
    if (phase === 'gone') return;
    const timer = window.setTimeout(() => setMinDone(true), 1500);
    return () => window.clearTimeout(timer);
  }, []);
  useEffect(() => {
    if (phase !== 'show' || !minDone || !ready) return;
    sessionStorage.setItem('aga.intro', '1');
    setPhase('out');
    const timer = window.setTimeout(() => setPhase('gone'), 450);
    return () => window.clearTimeout(timer);
  }, [minDone, ready, phase]);
  if (phase === 'gone') return null;
  return (
    <div className={`intro${phase === 'out' ? ' out' : ''}`} aria-hidden="true">
      <LogoMark size={104} draw />
    </div>
  );
}

// ---------- 应用 ----------
export function App() {
  const { state, tasks, connected, loadTask } = useLive();
  const [themePref, setThemePref] = useTheme();
  const [fontScale, setFontScale] = useFontScale();
  const [view, setViewState] = useState<View>(readHash);
  const [project, setProject] = useState<string | null>(() => localStorage.getItem('aga.project'));
  const [projectInfo, setProjectInfo] = useState<ProjectInfo | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem('aga.sidebar') === '0');
  const [sideW, setSideW] = useWidth('aga.sideWidth', 268, 200, 480);
  const langInit = useRef(false);
  const [activeFlowId, setActiveFlowId] = useState<string | null>(null);
  const [flowDraft, setFlowDraft] = useState<Flow | null>(null);

  const setView = (v: View) => {
    setViewState(v);
    const h = v.kind === 'task' ? (v.id ? `#/task/${v.id}` : '#/') : `#/${v.kind}`;
    if (location.hash !== h) history.pushState(null, '', h);
  };
  useEffect(() => {
    const on = () => setViewState(readHash());
    window.addEventListener('popstate', on);
    window.addEventListener('hashchange', on);
    return () => { window.removeEventListener('popstate', on); window.removeEventListener('hashchange', on); };
  }, []);
  useEffect(() => { localStorage.setItem('aga.sidebar', collapsed ? '0' : '1'); }, [collapsed]);
  useEffect(() => {
    if (desktop) document.documentElement.classList.add('desktop');
    if (desktop?.platform === 'darwin') document.documentElement.classList.add('mac');
    desktop?.onFullscreen?.((on) => document.documentElement.classList.toggle('fullscreen', on));
    // 缩放后短暂显示比例
    initZoom((z) => notify(`${Math.round(z * 100)}%`));
  }, []);

  const lang: Lang = state?.settings.lang ?? ((localStorage.getItem('aga.lang') as Lang) || 'zh');
  const ctx = useMemo(() => ({ lang, t: makeT(lang) }), [lang]);
  useEffect(() => {
    localStorage.setItem('aga.lang', lang);
    document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
  }, [lang]);

  // 第一次运行：按系统语言选界面语言
  useEffect(() => {
    if (!state || langInit.current) return;
    langInit.current = true;
    if (!localStorage.getItem('aga.langChosen')) {
      localStorage.setItem('aga.langChosen', '1');
      const want: Lang = navigator.language.toLowerCase().startsWith('zh') ? 'zh' : 'en';
      if (want !== state.settings.lang && state.tasks.length === 0) api.settings({ lang: want });
    }
    if (!project && state.settings.recentProjects[0]) setProject(state.settings.recentProjects[0]);
  }, [state]);

  useEffect(() => {
    if (project) localStorage.setItem('aga.project', project);
    if (!project) { setProjectInfo(null); return; }
    api.project(project).then(setProjectInfo).catch(() => setProjectInfo(null));
  }, [project]);

  const notify = (m: string) => {
    setToast(m);
    window.setTimeout(() => setToast((cur) => (cur === m ? null : cur)), 4000);
  };

  const currentId = view.kind === 'task' ? view.id : null;
  useEffect(() => { if (currentId && !tasks[currentId]) loadTask(currentId).catch(() => setView({ kind: 'task', id: null })); }, [currentId]);
  const task = currentId ? tasks[currentId] ?? null : null;
  useEffect(() => { if (task && task.agentCwd !== project) setProject(task.agentCwd); }, [task?.id]);

  if (!state) return <LangContext.Provider value={ctx}><div className="boot">AGA</div><Intro ready={false} /></LangContext.Provider>;
  const t = ctx.t;
  const nav: Nav = view.kind === 'task' ? 'task' : view.kind;
  const activeFlow = state.flows.find((f) => f.id === activeFlowId) ?? null;
  const newInProject = (p: string) => { setProject(p); setView({ kind: 'task', id: null }); };

  return (
    <LangContext.Provider value={ctx}>
      <div className="app" style={{ ['--side-w' as any]: `${sideW}px` }}>
        {!connected && <div className="banner">{t('conn.lost')}</div>}
        <div className="body">
          {!collapsed && (
            <Sidebar tasks={state.tasks} agents={state.agents} current={currentId} nav={nav}
              projects={state.settings.projects} recent={state.settings.recentProjects} usage={state.usage} currentProject={project}
              onNewInProject={newInProject} notify={notify}
              codexLinked={state.codexLinked ?? []} codexLinkedMode={state.settings.codexLinkedProjects ?? true}
              onNew={() => setView({ kind: 'task', id: null })}
              onOpen={(id) => setView({ kind: 'task', id })}
              onNav={(n) => setView(n === 'task' ? { kind: 'task', id: null } : { kind: n })}
              onCollapse={() => setCollapsed(true)} />
          )}
          {!collapsed && <ResizeHandle width={sideW} setWidth={setSideW} side="left" label={t('nav.resize')} />}
          <div className={`content${collapsed ? ' side-collapsed' : ''}`}>
            {view.kind === 'settings' && <Settings state={state} theme={themePref} setTheme={setThemePref} fontScale={fontScale} setFontScale={setFontScale} setLang={(l) => api.settings({ lang: l })} />}
            {view.kind === 'plugins' && <Plugins notify={notify} />}
            {view.kind === 'usage' && <Usage state={state} notify={notify} />}
            {view.kind === 'flows' && (
              <Flows state={state} draft={flowDraft} onDraftTaken={() => setFlowDraft(null)} notify={notify}
                onUse={(f) => { setActiveFlowId(f.id); setView({ kind: 'task', id: currentId }); }} />
            )}
            {view.kind === 'task' && (
              <TaskView key={currentId ?? 'new'} state={state} task={task} projectPath={project} isGit={projectInfo?.isGit ?? null}
                notify={notify} onCreated={(id) => setView({ kind: 'task', id: id || null })}
                activeFlow={activeFlow} setActiveFlow={setActiveFlowId}
                onOpenCanvas={(f) => { setFlowDraft(f); setView({ kind: 'flows' }); }}
                newHeader={<ProjectPicker path={project} recent={state.settings.recentProjects} info={projectInfo} notify={notify}
                  onChoose={(p) => setProject(p)} />} />
            )}
          </div>
          {/* 放在内容后面：Electron 按页面顺序合并拖动区域，后面的标题栏（可拖动）会盖掉前面按钮的 no-drag */}
          {collapsed && (
            <button type="button" className="icon-btn expand-side" aria-label={t('nav.expand')} title={t('nav.expand')} onClick={() => setCollapsed(false)}>
              <Icon name="sidebar" size={16} />
            </button>
          )}
        </div>
        {toast && <div className="toast" role="status">{toast}</div>}
      </div>
      {/* 和加载中那一屏的位置相同，加载完不会重新开始播放 */}
      <Intro ready />
    </LangContext.Provider>
  );
}
