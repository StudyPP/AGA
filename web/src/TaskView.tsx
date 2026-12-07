// 任务页：顶栏、对话、输入框，以及右侧面板。
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject, type PointerEvent as PtrEvent, type ReactNode, type RefObject } from 'react';
import type { AgentId, AgentMessage, AppState, EdgeStyle, Flow, FlowDock, FlowMessage, RoleKind, Task, TerminalDock as TermDock } from '../../shared/types.ts';
import { AGENT_ID_RE } from '../../shared/types.ts';
import { api } from './api.ts';
import { Composer, type ComposerRun, type SendPlan } from './Composer.tsx';
import { useT } from './i18n.ts';
import { FileTile } from './Files.tsx';
import { AgentBlock, CompareBlock, FlowBlock, useErr, type Notify } from './Messages.tsx';
import { changesTab, fileTab, newTab, SidePanel, terminalTab, TERMINAL_TAB_ID, urlTab, type PanelTab } from './SidePanel.tsx';
import { canonUrl, MAX_URL_TABS, sameUrl } from './browserUrl.ts';
import { AgentIcon, Icon, PreviewContext, ResizeHandle, agentName, copyText, desktop, useHeight, useMenuNav, useWidth } from './ui.tsx';
import { LogoMark } from './Logo.tsx';
import { RelayRail, railProgress, roundsOf, type RailRound, type RailStatus } from './RelayRail.tsx';
import { effortLabel } from './ModelMenu.tsx';
import { edgeStyleOf, flowDockOf, flowName, flowSentence, loopLimit, prettyModel, stagesOf } from '../../shared/flow.ts';
import { CHAT_W, FlowColumn, columnFits, columnGutter, columnWidth, useChatBox, type ChatBox } from './FlowColumn.tsx';
import { motionReduced } from './motion.ts';
import { useShortcut, useShortcutLabel } from './hotkeys.tsx';
import { TerminalDock } from './TerminalDock.tsx';
import * as terminals from './terminals.ts';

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

/** 右侧面板的状态：每个会话各记各的（开没开、有哪些标签、看的是哪个、文件树、底部终端开没开），没打开过面板的会话默认关着 */
interface PanelState { open: boolean; tabs: PanelTab[]; active: string; tree: boolean; term?: boolean; at?: number }
const PANELS_KEY = 'aga.panels';
/** 最多记这么多个会话（按最近用过的留） */
const PANELS_MAX = 100;
const panelDefault = (): PanelState => ({ open: false, tabs: [changesTab()], active: 'changes', tree: false, term: false });
const isTab = (x: any): x is PanelTab => !!x && typeof x.id === 'string' && (x.kind === 'new' || x.kind === 'changes' || (x.kind === 'terminal' && x.id === TERMINAL_TAB_ID)
  || (x.kind === 'file' && typeof x.path === 'string')
  || (x.kind === 'url' && typeof x.url === 'string' && /^https?:\/\//i.test(x.url) && (x.title === undefined || typeof x.title === 'string')));
function readPanels(): Record<string, PanelState> {
  try {
    const v = JSON.parse(localStorage.getItem(PANELS_KEY) ?? '{}');
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch { return {}; }
}
function loadPanel(id: string | undefined): PanelState {
  const v = id ? readPanels()[id] : undefined;
  if (!v || typeof v !== 'object') return panelDefault();
  const tabs = Array.isArray(v.tabs) ? v.tabs.filter(isTab) : [];
  const active = tabs.some((x) => x.id === v.active) ? v.active : tabs[0]?.id ?? '';
  return { open: v.open === true, tabs, active, tree: v.tree === true, term: v.term === true };
}
function savePanel(id: string, st: PanelState) {
  try {
    const all = readPanels();
    all[id] = { open: st.open, tabs: st.tabs, active: st.active, tree: st.tree, term: st.term === true, at: Date.now() };
    const ids = Object.keys(all);
    if (ids.length > PANELS_MAX) ids.sort((x, y) => (all[y].at ?? 0) - (all[x].at ?? 0)).slice(PANELS_MAX).forEach((k) => delete all[k]);
    localStorage.setItem(PANELS_KEY, JSON.stringify(all));
  } catch { /* 存不了就只在这次有效 */ }
}
// 旧版：整个应用共用一个开关，换会话时总是带着“变更”打开
try { localStorage.removeItem('aga.panel'); localStorage.removeItem('aga.tree'); } catch { /* 无所谓 */ }

function usePanel(taskId: string | undefined) {
  const [st, setSt] = useState<PanelState>(() => loadPanel(taskId));
  // 会话是后来才加载出来的（同一个页面）：换成它记下的状态
  const [forId, setForId] = useState(taskId);
  if (forId !== taskId) { setForId(taskId); setSt(loadPanel(taskId)); }
  const update = (patch: Partial<PanelState>) => setSt((s) => {
    const next = { ...s, ...patch };
    if (taskId) savePanel(taskId, next);
    return next;
  });
  return {
    open: st.open, tabs: st.tabs, active: st.active, tree: st.tree, term: st.term === true,
    setOpen: (open: boolean) => update({ open }),
    setTabs: (tabs: PanelTab[]) => update({ tabs }),
    // 网页标签里跳转、标题变了：按最新的列表改，连着来的几次不会互相覆盖
    updateTab: (id: string, patch: { url?: string; title?: string }) => setSt((s) => {
      const old = s.tabs.find((x) => x.id === id);
      if (old?.kind !== 'url' || ((patch.url ?? old.url) === old.url && (patch.title ?? old.title) === old.title)) return s;
      const next = { ...s, tabs: s.tabs.map((x) => (x === old ? { ...old, ...patch } : x)) };
      if (taskId) savePanel(taskId, next);
      return next;
    }),
    setActive: (active: string) => update({ active }),
    // 右边的文件树（仿 Claude Code 的文件面板）
    setTree: (tree: boolean) => update({ tree }),
    // 底部的终端区（终端本身在 terminals.ts，换任务不重建）
    setTerm: (term: boolean) => update({ term }),
    // 终端停在右侧面板：加上（或切到）终端标签并打开面板
    showTermTab: () => setSt((s) => {
      const tabs = s.tabs.some((x) => x.kind === 'terminal') ? s.tabs : [...s.tabs, terminalTab()];
      const next = { ...s, tabs, active: TERMINAL_TAB_ID, open: true, term: false };
      if (taskId) savePanel(taskId, next);
      return next;
    }),
    // 收起右侧面板里的终端标签（终端本身还在跑）；面板里什么都不剩时关掉面板
    dropTermTab: () => setSt((s) => {
      const idx = s.tabs.findIndex((x) => x.kind === 'terminal');
      if (idx < 0) return s;
      const tabs = s.tabs.filter((x) => x.kind !== 'terminal');
      const active = s.active === TERMINAL_TAB_ID ? (tabs[Math.max(0, idx - 1)]?.id ?? '') : s.active;
      const next = { ...s, tabs, active, open: s.open && (tabs.length > 0 || s.tree) };
      if (taskId) savePanel(taskId, next);
      return next;
    }),
  };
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

// ---------- 首页：logo、标题、项目卡片 ----------

/** 这次打开应用后首页 logo 是否已经画过一次（之后静止） */
let markDrawn = false;

function Hero({ card }: { card: ReactNode }) {
  const { t } = useT();
  const draw = useRef(!markDrawn).current;
  useEffect(() => { markDrawn = true; }, []);
  return (
    <div className="hero">
      {/* 标题右边跟着 logo：慢慢转、换颜色 */}
      <div className="hero-head">
        <h2 className="hero-title">{t('home.headline')}</h2>
        <div className={`hero-mark${draw ? ' hero-draw' : ''}`} aria-hidden="true"><LogoMark size={22} flat /></div>
      </div>
      {card}
    </div>
  );
}

// ---------- 对话里的流程导航 ----------

interface FlowRun {
  flow: FlowMessage;
  /** 每一步的状态 */
  status: Record<number, RailStatus>;
  /** 每一步这一轮的消息（按时间） */
  msgs: Record<number, AgentMessage[]>;
  /** 这次流程里的消息 id → 第几步（对话里包一层，带上第几步） */
  mine: Map<string, number>;
  /** 已经回到前面重做了几次（所有循环加起来） */
  loops: number;
  /** 每条循环回去了几次（键 = 带回边的那一步）和最近一次回头的是哪条 */
  loopsBy: Record<number, number>;
  lastLoop: number | null;
  start: number;
  /** 还在跑时为 null */
  end: number | null;
  waiting: number | null;
}

/** 每条流程概览开启一次运行。旧消息没有 flowId 时，按这次运行在对话中的范围归属。 */
function flowRuns(task: Task): FlowRun[] {
  const runs: FlowRun[] = [];
  let start = task.messages.length;
  for (let i = start - 1; i >= 0; i--) {
    const flow = task.messages[i];
    if (flow.kind !== 'flow') continue;
    if (flow.steps.length) runs.push(flowRun(flow, task.messages.slice(i + 1, start), task.paused?.messageId));
    start = i;
  }
  return runs;
}

function flowRun(flow: FlowMessage, after: Task['messages'], pausedId?: string): FlowRun {
  const stamped = flow.live != null;
  const stages = stagesOf(flow.steps);
  const stageOf = (i: number) => stages.findIndex((g) => i >= g.start && i < g.start + g.steps.length);
  // 只有一步的流程：服务端不给消息标第几步，按第 0 步算
  const single = flow.steps.length === 1;
  // 回答提问也会加一条用户消息，不算新的一次运行
  const answers = new Set(after.flatMap((m) => (m.kind === 'agent' && m.question?.answer != null ? [m.question.answer] : [])));
  const msgs: Record<number, AgentMessage[]> = {};
  // 上一轮的消息：回到并行段时只重跑选中的那个，其它成员沿用上一轮的结果
  const prior: Record<number, AgentMessage[]> = {};
  const mine = new Map<string, number>();
  let last = -1;
  let loops = 0;
  const loopsBy: Record<number, number> = {};
  let lastLoop: number | null = null;
  let end = flow.at;
  let running = false;
  let stray = false;
  for (const m of after) {
    if (m.kind === 'user') { if (!answers.has(m.text)) stray = true; continue; }
    if (m.kind !== 'agent' || m.compareId) continue;
    const fid = m.flowId;
    if (fid ? fid !== flow.id : stamped || stray) continue;
    const step = m.step ?? (single ? 0 : undefined);
    if (step == null || step < 0 || step >= flow.steps.length) continue;
    mine.set(m.id, step);
    const k = stageOf(step);
    if (k < last) {
      // 审查不通过回到前面：这一段及以后的步骤重新开始
      loops++;
      // 算在哪条循环上：上一段里指回这一段的那一步；没有（按目标审查、没画回边）时算在上一段最后一步上
      const g = stages[last];
      const src = g ? g.steps.map((s, j) => ({ s, i: g.start + j })) : [];
      const from = src.find((x) => x.s.loopTo != null && stageOf(x.s.loopTo) === k) ?? src.find((x) => x.s.loopTo != null) ?? src[src.length - 1];
      if (from) { loopsBy[from.i] = (loopsBy[from.i] ?? 0) + 1; lastLoop = from.i; }
      flow.steps.forEach((_, i) => { if (stageOf(i) >= k) { if (msgs[i]) prior[i] = msgs[i]; delete msgs[i]; } });
    }
    last = k;
    (msgs[step] ??= []).push(m);
    if (m.status === 'running') running = true;
    end = Math.max(end, m.endedAt ?? m.at);
  }
  const status: Record<number, RailStatus> = {};
  flow.steps.forEach((_, i) => {
    let list = msgs[i];
    if (!list?.length) {
      // 回到并行段时只重跑了选中的分支：同组里已经有这一轮的消息，就沿用其它成员上一轮的结果
      const g = stages[stageOf(i)];
      const reentered = g.steps.some((_, j) => msgs[g.start + j]?.length);
      if (reentered && prior[i]?.length) list = msgs[i] = prior[i];
    }
    if (!list?.length) { status[i] = 'pending'; return; }
    const tail = list[list.length - 1];
    status[i] = list.some((m) => m.status === 'running') ? 'running'
      : tail.status === 'error' ? 'failed'
        : tail.status === 'stopped' ? 'stopped'
          : tail.status === 'done' ? 'done' : 'pending';
  });
  // 在等用户回答的那一步
  let waiting: number | null = null;
  const ps = pausedId == null ? undefined : mine.get(pausedId);
  if (ps != null) { waiting = ps; status[ps] = 'waiting'; }
  // 两步之间（服务端在算改动、开工作区）也算在跑：服务端标了 live 就继续计时
  return { flow, status, msgs, mine, loops, loopsBy, lastLoop, start: flow.at, end: running || flow.live ? null : end, waiting };
}

/** 4m 12s */
function fmtElapsed(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

/** 每秒刷新一次（有东西在跑时） */
function useTick(on: boolean) {
  const [, set] = useState(0);
  useEffect(() => {
    if (!on) return;
    const id = window.setInterval(() => set((n) => n + 1), 1000);
    return () => window.clearInterval(id);
  }, [on]);
}

/** 悬停一步 300ms 弹出的小卡片：模型和强度、用时、改动、审查结论 */
function StopCard({ run, i, onJump, onEnter, onLeave, left }: {
  run: FlowRun; i: number; onJump: () => void; onEnter: () => void; onLeave: () => void; left: number;
}) {
  const { t } = useT();
  const s = run.flow.steps[i];
  const list = run.msgs[i] ?? [];
  const from = list[0]?.at;
  const to = list.some((m) => m.status === 'running') ? Date.now() : Math.max(0, ...list.map((m) => m.endedAt ?? m.at));
  const add = list.reduce((n, m) => n + (m.diffStat ?? []).reduce((a, f) => a + f.added, 0), 0);
  const del = list.reduce((n, m) => n + (m.diffStat ?? []).reduce((a, f) => a + f.removed, 0), 0);
  const review = [...list].reverse().find((m) => m.review && m.review.verdict !== 'unparsed')?.review;
  const model = [s.model ? prettyModel(s.model) : t('model.default'), s.effort ? effortLabel(t, s.effort) : ''].filter(Boolean).join(' ');
  return (
    <div className="pop rail-card" style={{ left }} onMouseEnter={onEnter} onMouseLeave={onLeave}>
      <div className="rc-row rc-head"><AgentIcon agent={s.agent} size={16} /><span className="ellipsis">{agentName(s.agent) ?? s.agent}</span><span className="rc-model ellipsis">{model}</span></div>
      {from != null && <div className="rc-row"><Icon name="clock" size={14} /><span className="num">{fmtElapsed(to - from)}</span></div>}
      {(add > 0 || del > 0) && (
        <div className="rc-row"><Icon name="diff" size={14} /><span className="num"><span className="rc-add">+{add}</span> <span className="rc-del">−{del}</span></span></div>
      )}
      {review && (
        <div className="rc-row">
          <span className={`dot ${review.verdict === 'pass' ? 'ok' : 'warn'}`} aria-hidden="true" />
          <span className="ellipsis">{review.levelName ?? (review.verdict === 'pass' ? t('review.pass') : t('review.items', { n: review.items.length }))}</span>
        </div>
      )}
      {list.length > 0 && <div className="rc-foot"><button type="button" className="btn ghost" onClick={onJump}>{t('rail.jump')}</button></div>}
    </div>
  );
}

/** 对话列最窄宽度、右侧面板最窄宽度 */
const CHAT_MIN = 400;
const PANEL_MIN = 260;
// 和 styles.css 里藏起侧栏、右侧面板的宽度一致
const NARROW_QUERY = '(max-width: 760px)';

/** 悬停小卡片的宽度（和 home.css 里 .rail-card 一致）、.rail-inner 左右内边距 */
const CARD_W = 240;
const RAIL_PAD = 24;

/** 流程导航：滚动跟随当前那一步、点击跳到某一步（闪一下）、[ / ] 上一步 / 下一步。接力条和竖向流程图共用一份 */
interface StepLocation { flowId: string; index: number }
interface StepNav { current: number | undefined; jump: (i: number) => void; scrolled: boolean }

function useStepNav(runs: FlowRun[], task: Task, chatRef: RefObject<HTMLDivElement>, stick: MutableRefObject<boolean>, railShown: boolean) {
  const [current, setCurrent] = useState<StepLocation>();
  const [scrolled, setScrolled] = useState(false);
  const flash = useRef<{ elements: HTMLElement[]; timer: number }>();
  useEffect(() => () => window.clearTimeout(flash.current?.timer), []);

  const jump = (run: FlowRun, index: number) => {
    const chat = chatRef.current;
    const list = run.msgs[index];
    if (!chat || !list?.length) return;
    const id = run.waiting === index ? task.paused?.messageId ?? list[0].id : list[0].id;
    const message = (mid: string) => chat.querySelector<HTMLElement>(`.step-msg[data-mid="${CSS.escape(mid)}"]`);
    const el = message(id);
    if (!el) return;

    stick.current = false;
    el.scrollIntoView({ behavior: motionReduced() ? 'auto' : 'smooth', block: 'start' });
    window.clearTimeout(flash.current?.timer);
    flash.current?.elements.forEach((x) => x.classList.remove('flash'));
    const elements = list.map((m) => message(m.id)).filter((x): x is HTMLElement => x !== null);
    void el.offsetWidth;
    elements.forEach((x) => x.classList.add('flash'));
    flash.current = { elements, timer: window.setTimeout(() => elements.forEach((x) => x.classList.remove('flash')), 1300) };
    setCurrent({ flowId: run.flow.id, index });
  };

  // 判定线略低于 .step-msg 的 scroll-margin-top（52 / 12）。
  useEffect(() => {
    const chat = chatRef.current;
    if (!chat) return;
    let frame = 0;
    const spy = () => {
      frame = 0;
      setScrolled(chat.scrollTop > 4);
      const top = chat.getBoundingClientRect().top + (railShown ? 56 : 16);
      let next: StepLocation | undefined;
      const messages = chat.querySelectorAll<HTMLElement>('.step-msg[data-flow]');
      for (let i = messages.length - 1; i >= 0; i--) {
        const x = messages[i];
        if (x.getBoundingClientRect().top > top) continue;
        next = { flowId: x.dataset.flow!, index: Number(x.dataset.step) };
        break;
      }
      setCurrent((prev) => prev?.flowId === next?.flowId && prev?.index === next?.index ? prev : next);
    };
    const on = () => { if (!frame) frame = requestAnimationFrame(spy); };
    spy();
    chat.addEventListener('scroll', on, { passive: true });
    return () => { chat.removeEventListener('scroll', on); cancelAnimationFrame(frame); };
  }, [runs[0]?.flow.id, railShown]);

  const stepKey = (dir: 1 | -1) => {
    const chat = chatRef.current;
    const active = document.activeElement;
    if (!chat || (active && active !== document.body && !chat.contains(active))) return false;
    const run = railShown ? runs[0] : runs.find((x) => x.flow.id === current?.flowId) ?? runs[0];
    const have = run.flow.steps.map((_, i) => i).filter((i) => run.msgs[i]?.length);
    const cur = current?.flowId === run.flow.id ? current.index : -1;
    const next = dir > 0 ? have.find((i) => i > cur) : [...have].reverse().find((i) => i < cur);
    if (next == null) return false;
    jump(run, next);
  };
  useShortcut('flow.prev-step', () => stepKey(-1));
  useShortcut('flow.next-step', () => stepKey(1));

  return { current, jump, scrolled };
}

/** 跑完了（不是在等回答）：不再画循环；一次都没回头就不显示“第 1 轮”，免得看着像还在跑 */
function runRound(run: FlowRun): { ended: boolean; round: RailRound | undefined } {
  const ended = run.end != null && run.waiting == null;
  const round = ended && run.loops === 0 ? undefined : loopRound(run);
  return { ended, round };
}

/**
 * 循环轮数：每条循环按自己的次数算（by）；总的那个是最近一次回头的那条，还没回过头时是第一条。
 * 没有循环时为 undefined。
 */
function loopRound(run: FlowRun): RailRound | undefined {
  const f = run.flow;
  const by: Record<number, { current: number; max: number }> = {};
  f.steps.forEach((s, i) => {
    if (s.loopTo == null) return;
    const max = roundsOf(loopLimit(s, f.maxLoops));
    by[i] = { current: Math.min((run.loopsBy[i] ?? 0) + 1, max), max };
  });
  // 不许回头（次数 0）的循环只算一轮，不拿来做总的；全是这种时不显示轮数
  const keys = Object.keys(by).map(Number).filter((k) => by[k].max > 1);
  if (!keys.length) return undefined;
  const key = run.lastLoop != null && by[run.lastLoop] ? run.lastLoop : keys[0];
  return { ...by[key], by };
}

/**
 * 流程运行时对话旁边的导航：流程图停在顶部（接力条）或左边（竖向流程图，窗口够宽才行，不够时退回顶部），
 * 两者只显示一个，共用滚动跟随和跳转。拖动流程图换位置：左边的拖到对话顶部、顶部的拖到左边空白，松开就停过去。
 */
function FlowNav({ runs, task, chatRef, stick, dock: dockSetting, edge, customRoles }: {
  runs: FlowRun[]; task: Task; chatRef: RefObject<HTMLDivElement>; stick: MutableRefObject<boolean>; dock: FlowDock; edge: EdgeStyle; customRoles?: RoleKind[];
}) {
  const { lang } = useT();
  // 量对话区：量这个空元素的父元素（和对话区一起挂上时 chatRef 在 layout 阶段还是空的）
  const probe = useRef<HTMLSpanElement>(null);
  const box = useChatBox(probe);
  const run = runs[0];
  const fits = !!box && columnFits(box.w);
  // 拖过去马上换，不等设置存好再推回来
  const [dock, setDock] = useState(dockSetting);
  useEffect(() => setDock(dockSetting), [dockSetting]);
  const [dockDrag, setDockDrag] = useState<DockDrag | null>(null);
  // 刚拖过去：新出现的那个滑进来（平时打开任务不动）
  const [dockIn, setDockIn] = useState(false);
  const dockInTimer = useRef<number>();
  useEffect(() => () => window.clearTimeout(dockInTimer.current), []);
  const moveDock = (d: FlowDock) => {
    setDockDrag(null);
    setDock(d);
    setDockIn(true);
    window.clearTimeout(dockInTimer.current);
    dockInTimer.current = window.setTimeout(() => setDockIn(false), 600);
    void api.settings({ flowDock: d }).catch(() => setDock(dockSetting));
  };
  const left = dock === 'left' && fits;
  // 拖着的那个没了（窗口变窄、设置从别处改了）：收起要停靠的地方
  useEffect(() => setDockDrag(null), [left]);
  const nav = useStepNav(runs, task, chatRef, stick, !left);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  useTick(run.end == null && run.waiting == null);
  const { ended, round } = runRound(run);
  const elapsed = fmtElapsed((run.end ?? Date.now()) - run.start);
  const nameOf = (f: FlowMessage) => f.name || flowName(f.steps, f.maxLoops, lang, customRoles);
  const current = (f: FlowMessage) => nav.current?.flowId === f.id ? nav.current.index : undefined;
  const f = run.flow;
  return (
    <>
      <span ref={probe} hidden />
      {!left && <TranscriptRail run={run} nav={{ current: current(f), jump: (i) => nav.jump(run, i), scrolled: nav.scrolled }}
        ended={ended} round={round} elapsed={elapsed} chatRef={chatRef} dockIn={dockIn}
        canDock={fits && !!box ? box : null} onDockDrag={setDockDrag} onDock={() => moveDock('left')} />}
      {left && box && (
        <FlowColumn chatRef={chatRef} box={box} dockIn={dockIn} edge={edge}
          runs={runs.map((r, i) => ({
            ...runRound(r), id: r.flow.id, name: nameOf(r.flow), steps: r.flow.steps, maxLoops: r.flow.maxLoops, status: r.status,
            current: current(r.flow), canJump: (step) => !!r.msgs[step]?.length, onJump: (step) => nav.jump(r, step),
            elapsed: fmtElapsed((r.end ?? Date.now()) - r.start), waiting: r.waiting != null,
            expanded: expanded[r.flow.id] ?? i === 0,
          }))}
          onToggle={(id, open) => setExpanded((old) => ({ ...old, [id]: open }))}
          onDockDrag={(hot) => setDockDrag(hot == null ? null : { to: 'top', hot })} onDock={() => moveDock('top')} />
      )}
      {dockDrag && box && <DockZone drag={dockDrag} box={box} name={nameOf(f)} />}
    </>
  );
}

/** 拖动流程图换位置时：要停到哪（to）、现在松开会不会停过去（hot）；拖顶部接力条时还有指针位置（画跟着走的小卡片） */
interface DockDrag { to: FlowDock; hot: boolean; x?: number; y?: number }

/** 拖动时显示要停靠的地方：顶部是对话内容上面的一条，左边是竖向流程图会出现的那块；指针进去时亮起 */
function DockZone({ drag, box, name }: { drag: DockDrag; box: ChatBox; name: string }) {
  const { t } = useT();
  const gutter = Math.max(0, (box.w - CHAT_W) / 2);
  const style = drag.to === 'top'
    ? { left: gutter + 12, width: Math.min(CHAT_W, box.w) - 24, top: 4, height: RAIL_H - 8 }
    : { left: 12, width: columnWidth(box.w), top: 12, height: Math.max(120, Math.min(320, box.h - RAIL_H - 40)) };
  return (
    <>
      {/* 高度为 0 的粘性锚点；拖顶部接力条时它排在接力条下面，所以贴在接力条下面 */}
      <div className="dock-anchor" aria-hidden="true" style={{ top: drag.to === 'left' ? RAIL_H : 0 }}>
        <div className={`dock-zone ${drag.to}${drag.hot ? ' hot' : ''}`} style={style}>
          <Icon name={drag.to === 'top' ? 'arrowUp' : 'arrowLeft'} size={13} stroke={1.8} />
          <span>{t(`dock.${drag.to}`)}</span>
        </div>
      </div>
      {drag.x != null && drag.y != null && (
        <div className={`dock-ghost${drag.hot ? ' hot' : ''}`} aria-hidden="true" style={{ left: drag.x + 14, top: drag.y + 12 }}>
          <Icon name="grip" size={12} stroke={2.6} />
          <span className="ellipsis">{name}</span>
        </div>
      )}
    </>
  );
}

/** 接力条高度（和 home.css 里 .rail-bar 一致） */
const RAIL_H = 40;

function TranscriptRail({ run, nav, ended, round, elapsed, chatRef, canDock, onDockDrag, onDock, dockIn }: {
  run: FlowRun; nav: StepNav; ended: boolean; round: RailRound | undefined; elapsed: string;
  /** 刚从左边拖上来：出现时往下落一点 */
  dockIn: boolean;
  chatRef: RefObject<HTMLDivElement>;
  /** 左边放得下竖向流程图时是对话区的宽高（可以拖过去），否则 null */
  canDock: ChatBox | null;
  onDockDrag: (d: DockDrag | null) => void;
  onDock: () => void;
}) {
  const { t, lang } = useT();
  const steps = run.flow.steps;
  const { current, jump, scrolled } = nav;
  const [hover, setHover] = useState<{ i: number; left: number } | null>(null);
  const hoverTimer = useRef<number>();
  const inner = useRef<HTMLDivElement>(null);
  const track = useRef<HTMLDivElement>(null);
  const meta = useRef<HTMLSpanElement>(null);

  // 放不下时逐级退让：① 紧凑小标签（不显示模型名）② 去掉“第几轮”（循环那一步的小标签上已经有 n/max）
  // ③ 还放不下就横向滑动，让在跑的那一步留在视野里，边缘淡出。记下宽版要多宽，够了再换回来
  const [compact, setCompact] = useState(false);
  const [tight, setTight] = useState(false);
  const [over, setOver] = useState(false);
  const [shift, setShift] = useState(0);
  const need = useRef(0);
  const metaFull = useRef(0);
  const liveKey = steps.map((_, i) => run.status[i] ?? '').join(',');
  useLayoutEffect(() => {
    const el = inner.current;
    const tr = track.current;
    if (!el || !tr) return;
    const fit = () => {
      const relay = tr.querySelector<HTMLElement>('.relay');
      if (!relay) return;
      if (!tight) metaFull.current = meta.current?.offsetWidth ?? 0;
      // 轨道能用的宽度（按完整的右侧文字算，两个 12px 间距）
      const room = el.clientWidth - RAIL_PAD * 2 - metaFull.current - 24;
      const w = relay.offsetWidth;
      if (!compact) {
        need.current = w;
        if (w > room) { setCompact(true); return; }
        setTight(false);
      } else if (need.current && need.current <= room) { setCompact(false); setTight(false); return; }
      else setTight(w > room);
      // 第三级：横向滑动
      const tw = tr.clientWidth;
      const isOver = w > tw + 1;
      setOver(isOver);
      if (!isOver) { setShift(0); return; }
      const box = relay.getBoundingClientRect();
      const pills = [...relay.querySelectorAll<HTMLElement>('.step-pill')];
      const liveEl = pills.find((x) => x.classList.contains('is-running') || x.classList.contains('is-waiting'))
        ?? pills.filter((x) => x.classList.contains('is-done')).pop();
      const right = liveEl ? liveEl.getBoundingClientRect().right - box.left + 28 : 0;
      setShift(Math.round(Math.min(Math.max(0, right - tw), w - tw)));
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    ro.observe(tr);
    const relay = tr.querySelector<HTMLElement>('.relay');
    if (relay) ro.observe(relay);
    return () => ro.disconnect();
  }, [compact, tight, steps, liveKey]);

  // 悬停 300ms 弹出这一步的小卡片
  const stopIndex = (el: HTMLElement): number => {
    const stop = el.closest('.relay-stop');
    if (!stop || !inner.current) return -1;
    return [...inner.current.querySelectorAll('.relay-stop')].indexOf(stop);
  };
  const leave = () => { window.clearTimeout(hoverTimer.current); hoverTimer.current = window.setTimeout(() => setHover(null), 150); };
  useEffect(() => () => window.clearTimeout(hoverTimer.current), []);

  // 按住接力条的空白处（或左边的六个点）拖到左边空白：松开换成竖向流程图。点步骤小标签还是跳过去
  const [lifted, setLifted] = useState<false | 'move' | 'dock'>(false);
  const drag = useRef<{ id: number; sx: number; sy: number; moved: boolean; hot: boolean } | null>(null);
  const onPointerDown = (e: PtrEvent<HTMLDivElement>) => {
    if (!canDock || e.button !== 0 || (e.target as Element).closest('button, a, input, textarea, .pop')) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { id: e.pointerId, sx: e.clientX, sy: e.clientY, moved: false, hot: false };
  };
  const onPointerMove = (e: PtrEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId || !canDock) return;
    if (!d.moved) {
      if (Math.hypot(e.clientX - d.sx, e.clientY - d.sy) < 4) return;
      d.moved = true;
      setHover(null);
    }
    // 指针进了左边空白（接力条下面）：松开就停靠到左边
    const r = chatRef.current?.getBoundingClientRect();
    const gutter = columnGutter(canDock.w);
    d.hot = !!r && e.clientX < r.left + gutter - 4 && e.clientY > r.top + RAIL_H;
    setLifted(d.hot ? 'dock' : 'move');
    onDockDrag({ to: 'left', hot: d.hot, x: e.clientX, y: e.clientY });
  };
  const onPointerEnd = (e: PtrEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    drag.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    if (!d.moved) return;
    setLifted(false);
    onDockDrag(null);
    if (d.hot && e.type === 'pointerup') onDock();
  };
  // 不能再拖时（窗口变窄）收起拖动状态
  useEffect(() => { if (!canDock && drag.current) { drag.current = null; setLifted(false); onDockDrag(null); } }, [!!canDock]);

  return (
    <div className={`rail-bar${scrolled ? ' scrolled' : ''}${dockIn ? ' dock-in' : ''}${canDock ? ' can-dock' : ''}${lifted ? ' is-lifted' : ''}${lifted === 'dock' ? ' is-docking' : ''}`}
      onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerEnd} onPointerCancel={onPointerEnd}>
      <div ref={inner} className="rail-inner" title={flowSentence(steps, run.flow.maxLoops, lang)}
        onMouseOver={(e) => {
          const i = stopIndex(e.target as HTMLElement);
          if (i < 0) return;
          if (hover?.i === i) { window.clearTimeout(hoverTimer.current); return; }
          const stop = (e.target as HTMLElement).closest('.relay-stop')!.getBoundingClientRect();
          const box = inner.current!;
          // 卡片不超出接力条右边（和底下的进度线右端对齐）
          const raw = stop.left - box.getBoundingClientRect().left;
          const left = Math.max(0, Math.min(raw, box.clientWidth - CARD_W - RAIL_PAD));
          window.clearTimeout(hoverTimer.current);
          hoverTimer.current = window.setTimeout(() => setHover({ i, left }), hover ? 0 : 300);
        }}
        onMouseOut={(e) => { if (stopIndex(e.target as HTMLElement) >= 0) leave(); }}>
        {canDock && <span className="rail-grip" aria-hidden="true" title={t('dock.dragRail')}><Icon name="grip" size={12} stroke={2.6} /></span>}
        <div ref={track} className={`rail-track${over ? ' over' : ''}${shift > 0 ? ' shifted' : ''}`} style={{ ['--shift' as any]: `${shift}px` }}>
          {/* 换了一次运行就重新挂载，上一次的交接状态不会带过来 */}
          <RelayRail key={run.flow.id} steps={steps} mode={compact ? 'strip' : 'transcript'} className="relay-transcript" status={run.status} round={round} current={current} maxLoops={run.flow.maxLoops}
            ended={ended} onStep={jump} canStep={(i) => !!run.msgs[i]?.length} />
        </div>
        <span className="spacer" />
        <span ref={meta} className={`rail-meta${tight ? ' tight' : ''}`}>
          {run.waiting != null
            ? <span className="rail-waiting">{t('rail.waiting')}</span>
            : <span className="num">{elapsed}</span>}
          {round && <span className="rail-round">{t('rail.round', { n: round.current, max: round.max })}</span>}
        </span>
        <span className="rail-progress" aria-hidden="true"><span style={{ width: `${railProgress(steps, run.status) * 100}%` }} /></span>
        {hover && (
          <StopCard run={run} i={hover.i} left={hover.left} onEnter={() => window.clearTimeout(hoverTimer.current)} onLeave={leave}
            onJump={() => { setHover(null); jump(hover.i); }} />
        )}
      </div>
    </div>
  );
}

/** 顶栏 ⋯ 菜单：方向键 / Home / End 移动，Esc 关闭并回到按钮，点外面关闭 */
function TaskMenu({ btn, onClose, children }: { btn: RefObject<HTMLButtonElement>; onClose: () => void; children: ReactNode }) {
  const { t } = useT();
  const ref = useMenuNav<HTMLDivElement>(true);
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const x = e.target as Node;
      if (!ref.current?.contains(x) && !btn.current?.contains(x)) onClose();
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, []);
  return (
    <div ref={ref} role="menu" aria-label={t('task.more')} className="pop bottom-right task-menu"
      onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onClose(); btn.current?.focus(); } }}>
      {children}
    </div>
  );
}

export function TaskView({ state, task, projectPath, onCreated, notify, hero, crumb, activeFlow, setActiveFlow, onOpenCanvas, onDesign, autoSend, onAutoSent }: {
  onDesign?: (text: string) => void;
  autoSend?: { text: string; n: number; flow: Flow } | null;
  onAutoSent?: () => void;
  activeFlow: Flow | null;
  setActiveFlow: (id: string | null) => void;
  onOpenCanvas: (flow: Flow) => void;
  /** 首页中间的项目卡片（还没有任务时显示） */
  hero?: ReactNode;
  /** 顶栏面包屑里的项目名（有任务时） */
  crumb?: ReactNode;
  state: AppState;
  task: Task | null;
  projectPath: string | null;
  /** 项目是不是 git 仓库（Git 视图现在自己读状态，这里留着兼容调用方） */
  isGit: boolean | null;
  onCreated: (id: string) => void;
  notify: Notify;
}) {
  const { t } = useT();
  const onErr = useErr(notify);
  const chatRef = useRef<HTMLDivElement>(null);
  const [menu, setMenu] = useState(false);
  const menuBtn = useRef<HTMLButtonElement>(null);
  const [draft, setDraft] = useState<{ text: string; n: number } | null>(null);
  const panel = usePanel(task?.id);
  const [panelW, setPanelW] = useWidth('aga.panelWidth', Math.min(560, Math.round(window.innerWidth * 0.4)), 300, Math.max(400, Math.round(window.innerWidth * 0.7)));
  const stick = useRef(true);
  // 右侧面板最多占到对话列只剩 CHAT_MIN 宽（窗口变窄时面板让位，对话列不被挤扁）；保存的宽度按当前窗口截一下
  const mainRef = useRef<HTMLDivElement>(null);
  const [mainW, setMainW] = useState<number | null>(null);
  useLayoutEffect(() => {
    const el = mainRef.current;
    if (!el) return;
    const on = () => setMainW(el.clientWidth);
    on();
    const ro = new ResizeObserver(on);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const panelMax = mainW == null ? Infinity : Math.max(PANEL_MIN, mainW - CHAT_MIN);
  const panelPx = Math.min(panel.tree ? Math.min(panelW + 240, Math.max(panelW, window.innerWidth - 720)) : panelW, panelMax);
  // 拖动把手：拖到上限就停（文件树开着时多出的 240 也算进去）
  const panelCap = panel.tree ? Math.max(300, panelMax - 240) : panelMax;
  const setPanelClamped = (w: number) => setPanelW(Math.min(w, panelCap));
  const panelShown = !!task && panel.open && (panel.tabs.length > 0 || panel.tree);

  const agentMsgs = (task?.messages ?? []).filter((m): m is AgentMessage => m.kind === 'agent');
  const busyAgents = agentMsgs.filter((m) => m.status === 'running').map((m) => m.agent);
  const running = busyAgents.length > 0;
  const refreshKey = agentMsgs.map((m) => `${m.id}:${m.status}`).join(',');
  const involved = [...new Set(agentMsgs.map((m) => m.agent))];

  useEffect(() => {
    const el = chatRef.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [task?.messages, task?.updatedAt]);
  // 对话区变高变矮（输入框上方的流程图展开 / 收起、窗口缩放）时，原本在底部的就跟着贴底，不会被盖住再跳回去
  useEffect(() => {
    const el = chatRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => { if (stick.current) el.scrollTop = el.scrollHeight; });
    ro.observe(el);
    return () => ro.disconnect();
  }, [task?.id]);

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
  // 在右侧打开网页（本机开发服务器的链接、面板网页里要开的新窗口）
  const openUrl = (url: string) => {
    const existing = panel.tabs.find((x) => x.kind === 'url' && sameUrl(x.url, url));
    if (existing) panel.setActive(existing.id);
    else {
      const tab = urlTab(canonUrl(url));
      let rest = panel.tabs.filter((x) => x.kind !== 'new');
      // 网页标签太多：关掉最早开的那个（防止网页不停地开新窗口）
      const urls = rest.filter((x) => x.kind === 'url');
      if (urls.length >= MAX_URL_TABS) rest = rest.filter((x) => x.id !== urls[0].id);
      panel.setTabs([...rest, tab]);
      panel.setActive(tab.id);
    }
    panel.setOpen(true);
  };
  const openUrlRef = useRef(openUrl);
  openUrlRef.current = openUrl;
  useEffect(() => (task ? desktop?.onOpenUrl?.((u) => openUrlRef.current(u)) : undefined), [task?.id]);
  const [files, setFiles] = useState<string[]>([]);
  useEffect(() => {
    if (!task) return;
    api.files(task.id, '').then((f) => setFiles(f.map((x) => x.path))).catch(() => {});
  }, [task?.id, refreshKey]);
  const preview = useMemo(() => (task ? {
    openFile, resolve: makeResolver(task.agentCwd, files), rawUrl: (p: string) => api.rawUrl(task.id, p),
    ...(desktop ? { openUrl: (u: string) => openUrlRef.current(u) } : {}),
  } : {}), [task?.id, task?.agentCwd, panel.tabs, files]);
  const showChanges = () => {
    if (!panel.tabs.some((x) => x.kind === 'changes')) panel.setTabs([changesTab(), ...panel.tabs]);
    panel.setActive('changes');
    panel.setOpen(true);
  };
  // 面板开着：切换文件树；关着：打开并显示文件树
  const toggleTree = () => { if (!panel.open) { panel.setTree(true); panel.setOpen(true); } else panel.setTree(!panel.tree); };
  const togglePanel = () => { if (!panel.tabs.length) { const n = newTab(); panel.setTabs([n]); panel.setActive(n.id); } panel.setOpen(!panel.open); };
  useShortcut('panel.toggle', togglePanel, !!task);
  useShortcut('panel.tree', toggleTree, !!task);
  useShortcut('panel.changes', showChanges, !!task);
  // 流程在两步之间也算在跑：停止会在下一步开始前生效
  const flowLive = !!task?.messages.some((m) => m.kind === 'flow' && m.live);
  useShortcut('task.stop', () => { api.stop(task!.id).catch(onErr); }, !!task && (running || flowLive));
  // 按钮的悬停提示带上快捷键
  const keyTip = (label: string, key: string) => (key ? `${label} (${key})` : label);
  const treeKey = useShortcutLabel('panel.tree');
  const changesKey = useShortcutLabel('panel.changes');
  const panelKey = useShortcutLabel('panel.toggle');
  const termKey = useShortcutLabel('panel.terminal');

  // ---------- 终端（对话下面，或右侧面板里的一个标签） ----------
  const [termH, setTermH] = useHeight('aga.termHeight', 280, 120, () => Math.max(120, Math.round(window.innerHeight * 0.7)));
  // 拖过去马上换，不等设置存好再推回来
  const termDockSetting: TermDock = state.settings.terminalDock === 'panel' ? 'panel' : 'bottom';
  const [termDockPref, setTermDock] = useState<TermDock>(termDockSetting);
  useEffect(() => setTermDock(termDockSetting), [termDockSetting]);
  // 窗口窄到右侧面板被样式藏起来（styles.css 的 max-width: 760px）：终端先放到下面，变宽了再回面板
  const [narrow, setNarrow] = useState(() => window.matchMedia(NARROW_QUERY).matches);
  useEffect(() => {
    const mq = window.matchMedia(NARROW_QUERY);
    const on = () => setNarrow(mq.matches);
    on();
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, []);
  const termDock: TermDock = termDockPref === 'panel' && !narrow ? 'panel' : 'bottom';
  const termTabOpen = panel.tabs.some((x) => x.kind === 'terminal');
  const termShown = !!task && termDock === 'bottom' && panel.term;
  // 终端现在看得见吗（顶栏按钮的按下状态、快捷键）
  const termVisible = !!task && (termDock === 'bottom' ? panel.term : panelShown && panel.active === TERMINAL_TAB_ID);
  // 换了位置（拖过去、点按钮、设置页里改）或换了任务：开着的终端跟过去
  useEffect(() => {
    if (!task) return;
    if (termDock === 'panel' && panel.term) panel.showTermTab();
    else if (termDock === 'bottom' && termTabOpen) {
      // 只有终端标签正显示着才在下面打开（切到别的标签、面板关着时只收掉标签）
      const wasShown = panel.open && panel.active === TERMINAL_TAB_ID;
      panel.dropTermTab();
      if (wasShown) panel.setTerm(true);
    }
  }, [termDock, task?.id]);
  const moveTerm = (d: TermDock) => {
    setTermDock(d);
    void api.settings({ terminalDock: d }).catch(() => setTermDock(termDockSetting));
    if (task) requestAnimationFrame(() => terminals.focusActive(task.id));
  };
  // 终端的字体、光标、回滚行数、关闭确认、语言跟着设置走（设置页预览时也会直接调 applyOptions）
  const s = state.settings;
  const termOptsKey = JSON.stringify([s.lang, s.terminalFontFamily, s.terminalFontSize, s.terminalCursorStyle, s.terminalCursorBlink, s.terminalScrollback, s.terminalConfirmClose]);
  useEffect(() => { terminals.applyOptions(state.settings); }, [termOptsKey]);
  // 任务删掉了（侧栏、任务菜单、别的窗口）：丢掉它在界面里的终端实例
  const taskIds = state.tasks.map((x) => x.id).join(',');
  useEffect(() => { terminals.syncTasks(state.tasks.map((x) => x.id)); }, [taskIds]);
  // 终端里 Ctrl/⌘ 点本机地址：在右侧面板打开
  useEffect(() => (task ? terminals.setLinkOpener((u) => openUrlRef.current(u)) : undefined), [task?.id]);
  const focusComposer = () => requestAnimationFrame(() => document.getElementById('aga-prompt')?.focus());
  const termFocused = () => !!document.activeElement?.closest('.term-dock');
  const openTerminal = () => {
    if (!task) return;
    if (termDock === 'panel') panel.showTermTab(); else panel.setTerm(true);
    // 已经有终端就聚焦当前的，没有就开一个默认 shell
    void terminals.create(task.id, {}, true);
  };
  const hideTerminal = (focus: boolean) => {
    // 焦点在终端里时收起：回到输入框
    const back = focus || termFocused();
    if (termDock === 'panel') panel.dropTermTab(); else panel.setTerm(false);
    if (back) focusComposer();
  };
  // 快捷键：关着就打开；开着、焦点在终端里就收起；开着但焦点在别处就聚焦终端
  const toggleTerminal = () => {
    if (!task) return;
    if (!termVisible) openTerminal();
    else if (termFocused()) hideTerminal(true);
    else terminals.focusActive(task.id);
  };
  const newTerminal = () => {
    if (!task) return;
    if (termDock === 'panel') panel.showTermTab(); else panel.setTerm(true);
    void terminals.create(task.id);
  };
  useShortcut('panel.terminal', toggleTerminal, !!task);
  useShortcut('terminal.new', newTerminal, !!task);

  const runs = useMemo(() => task ? flowRuns(task) : [], [task?.messages, task?.paused]);
  const run = runs[0];
  const flowMessages = useMemo(() => {
    const messages = new Map<string, StepLocation>();
    for (const { flow, mine } of runs) {
      for (const [id, index] of mine) messages.set(id, { flowId: flow.id, index });
    }
    return messages;
  }, [runs]);
  // 还在跑或等回答的流程继续给输入框提供实时状态。
  const lang = state.settings.lang;
  const liveRun = useMemo((): ComposerRun | null => {
    if (!run || (run.end != null && run.waiting == null)) return null;
    const f = run.flow;
    const round = loopRound(run);
    return {
      id: f.id, name: f.name || flowName(f.steps, f.maxLoops, lang, state.settings.customRoles), steps: f.steps, maxLoops: f.maxLoops, status: run.status,
      ...(round ? { round } : {}),
    };
  }, [run, lang, state.settings.customRoles]);

  let body: ReactNode;
  if (!task || task.messages.length === 0) {
    body = <Hero card={task ? null : hero} />;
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
        const vars = Object.fromEntries(Object.entries(m.vars ?? {}).map(([k, v]) => [k, AGENT_ID_RE.test(v) ? agentName(v as AgentId) : v]));
        return <div key={m.id} className="note">{t(m.key, vars)}</div>;
      }
      if (m.kind === 'compare') return <CompareBlock key={m.id} task={task} c={m} reviewer={reviewer} notify={notify} />;
      if (m.kind === 'flow') return <FlowBlock key={m.id} f={m} />;
      if (m.compareId) return null;
      const step = flowMessages.get(m.id);
      if (step) {
        return (
          <div key={m.id} className="step-msg" data-flow={step.flowId} data-step={step.index} data-mid={m.id}>
            <AgentBlock task={task} m={m} notify={notify} />
          </div>
        );
      }
      return <AgentBlock key={m.id} task={task} m={m} notify={notify} />;
    });
  }

  return (
    <PreviewContext.Provider value={preview}>
    <div className={`main${panelShown ? ' panel-open' : ''}`} ref={mainRef} style={{ ['--panel-w' as any]: `${panelPx}px` }}>
      <div className="chat-col">
        <div className="task-head drag">
          {task ? (
            <div className="crumb">
              {crumb}
              {crumb && <span className="crumb-sep" aria-hidden="true">/</span>}
              <h1 className="crumb-title">{task.title || t('task.untitled')}</h1>
            </div>
          ) : <span className="head-home">{t('home.newTask')}</span>}
          <div className="head-agents no-drag">{involved.map((a) => <span key={a} title={agentName(a)}><AgentIcon agent={a} size={18} /></span>)}</div>
          <span className="spacer" />
          {/* 停止在输入框的发送键上（运行中发送键变成停止），右上角不再放 */}
          {task && (
            <span className="pop-anchor no-drag">
              <button ref={menuBtn} type="button" className="icon-btn" aria-label={t('task.more')} title={t('task.more')} aria-haspopup="menu" aria-expanded={menu} onClick={() => setMenu(!menu)}>
                <Icon name="more" size={18} />
              </button>
              {menu && (
                <TaskMenu btn={menuBtn} onClose={() => setMenu(false)}>
                  <div className="section-label">{t('task.openIn')}</div>
                  {state.agents.filter((a) => a.health !== 'missing').map((a) => {
                    const hint = !a.canOpenDesktop ? t('task.openUnsupported') : a.id === 'cc' && task.sessions.cc ? t('task.openInHint.cc') : '';
                    return (
                      <button key={a.id} type="button" role="menuitem" tabIndex={-1} className={`menu-row${hint ? ' two' : ''}`} disabled={!a.canOpenDesktop}
                        data-label={a.name} onClick={() => { setMenu(false); api.openDesktop(task.id, a.id).catch(onErr); }}>
                        <AgentIcon agent={a.id} size={16} />
                        {hint
                          ? <span className="label col"><span className="ellipsis">{a.name}</span><span className="mi-hint ellipsis">{hint}</span></span>
                          : <span className="label">{a.name}</span>}
                      </button>
                    );
                  })}
                  <div className="menu-sep" />
                  <button type="button" role="menuitem" tabIndex={-1} className="menu-row danger"
                    onClick={() => { setMenu(false); if (confirm(t('task.deleteConfirm'))) api.deleteTask(task.id).then(() => { terminals.dropTask(task.id); onCreated(''); }).catch(onErr); }}>
                    <Icon name="trash" size={16} /><span className="label">{t('task.delete')}</span>
                  </button>
                </TaskMenu>
              )}
            </span>
          )}
          {task && (
            <button type="button" className="icon-btn no-drag" aria-label={t('files.title')} title={keyTip(t('files.title'), treeKey)} aria-pressed={panel.open && panel.tree}
              onClick={toggleTree}>
              <Icon name={panel.open && panel.tree ? 'folderOpen' : 'folder'} size={17} />
            </button>
          )}
          {task && (
            <button type="button" className="icon-btn no-drag" aria-label={t('git.tab')} title={keyTip(t('git.tab'), changesKey)} onClick={showChanges}>
              <Icon name="branch" size={17} />
            </button>
          )}
          {task && (
            <button type="button" className="icon-btn no-drag" aria-label={t('term.toggle')} title={keyTip(t('term.toggle'), termKey)} aria-pressed={termVisible}
              onClick={() => (termVisible ? hideTerminal(false) : openTerminal())}>
              <Icon name="terminal" size={17} />
            </button>
          )}
          {task && (
            <button type="button" className="icon-btn no-drag" aria-label={t('task.togglePanel')} title={keyTip(t('task.togglePanel'), panelKey)} aria-pressed={panel.open}
              onClick={togglePanel}>
              <Icon name="panel" size={17} />
            </button>
          )}
          <span className="titlebar-space" />
        </div>
        {/* 对话和终端：终端停在对话下面或右边，只占中间这一列（不压到右侧面板下面），标题栏横跨两者 */}
        <div className="task-body">
        <div className="task-convo">
        <div className="chat" ref={chatRef} tabIndex={-1}
          onScroll={(e) => { const el = e.currentTarget; stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80; }}>
          {run && task && task.messages.length > 0 && (
            <FlowNav key={task.id} runs={runs} task={task} chatRef={chatRef} stick={stick} dock={flowDockOf(state.settings)} edge={edgeStyleOf(state.settings)} customRoles={state.settings.customRoles} />
          )}
          <div className="chat-inner">{body}</div>
        </div>
        <Composer state={state} task={task} busyAgents={busyAgents} onSend={onSend} onCompare={onCompare}
          activeFlow={activeFlow} setActiveFlow={setActiveFlow} onOpenCanvas={onOpenCanvas}
          ensureTask={ensureTask} canAttach={!!task || !!projectPath} onErr={onErr} onOpenFile={task ? openFile : undefined} draft={draft}
          onDesign={onDesign} autoSend={autoSend} onAutoSent={onAutoSent} run={liveRun} />
        </div>
        {termShown && task && <ResizeHandle axis="y" side="bottom" width={termH} setWidth={setTermH} label={t('term.resize')} onEnd={() => terminals.refit(task.id)} />}
        {termShown && task && <TerminalDock taskId={task.id} dock="bottom" size={termH} canMove={!narrow} onHide={hideTerminal} onDock={moveTerm} />}
        </div>
      </div>
      {panelShown && task && <ResizeHandle width={Math.min(panelW, panelCap)} setWidth={setPanelClamped} side="right" label={t('panel.resize')} />}
      {panelShown && task && (
        <SidePanel task={task} tabs={panel.tabs} active={panel.active} setTabs={panel.setTabs} updateTab={panel.updateTab} setActive={panel.setActive}
          refreshKey={refreshKey} onClose={() => panel.setOpen(false)} tree={panel.tree} setTree={panel.setTree}
          gitAi={state.settings.gitAiCommit === true} projectPath={projectPath} openTerminal={openTerminal}
          terminal={termDock === 'panel' && <TerminalDock taskId={task.id} dock="panel" size={0} canMove onHide={hideTerminal} onDock={moveTerm} />} />
      )}
    </div>
    </PreviewContext.Provider>
  );
}
