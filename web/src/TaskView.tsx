// 任务页：顶栏、对话、输入框，以及右侧面板。
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject, type PointerEvent as PtrEvent, type ReactNode, type RefObject } from 'react';
import type { AgentId, AgentMessage, AppState, EdgeStyle, Flow, FlowDock, RoleKind, Task, TerminalDock as TermDock } from '../../shared/types.ts';
import { AGENT_ID_RE, PANEL_PINS_MAX, isRoundSummary, type PanelPin } from '../../shared/types.ts';
import { cleanPin, pinId, pinsOf } from '../../shared/panelPins.ts';
import { noteTabs, readRecent, reopenTarget, type SeenTabs } from './panelHistory.ts';
import { ApiError, api, termApi } from './api.ts';
import { Composer, type ComposerRun, type SendPlan } from './Composer.tsx';
import { rememberChoice, type ComposerChoice } from './composerChoice.ts';
import { errorText, useT } from './i18n.ts';
import { FileTile } from './Files.tsx';
import { AgentBlock, CompareBlock, FlowBlock, useErr, type Notify } from './Messages.tsx';
import { SidePanel } from './SidePanel.tsx';
import { HomePanel } from './HomePanel.tsx';
import { carryHomePanel, changesTab, dropPanel, fileTab, homeKey, loadPanel, newTab, savePanel, terminalTab, TERMINAL_TAB_ID, urlTab, visiblePanel, type PanelState, type PanelTab } from './homePanel.ts';
import { useChangeTotals } from './git/useChangeTotals.ts';
import { fmtCount } from './git/changeTotals.ts';
import { canonUrl, MAX_URL_TABS, sameUrl } from './browserUrl.ts';
import { AgentIcon, Icon, PreviewContext, ResizeHandle, agentName, copyText, desktop, plural, sshHostOf, useHeight, useMenuNav, useWidth } from './ui.tsx';
import { useModelName } from './modelNames.tsx';
import { LogoMark } from './Logo.tsx';
import { RelayRail, railProgress, roundsOf, type RailRound } from './RelayRail.tsx';
import { flowRuns, runElapsed, type FlowRun } from './flowRuns.ts';
import { CycleSwitch, useWheelCycle } from './CycleSwitch.tsx';
import { AgentMapDialog } from './agentmap/AgentMap.tsx';
import { AgentMapContext, type OpenAgentMap } from './agentmap/context.ts';
import { mapCount, mapTarget, shortcutTarget, stepTarget } from './agentmap/model.ts';
import { motionReduced } from './motion.ts';
import { effortLabel } from './ModelMenu.tsx';
import { edgeStyleOf, flowDockOf, flowName, flowSentence, loopLimit } from '../../shared/flow.ts';
import { CHAT_W, FlowColumn, columnFits, columnWidth, useChatBox, type ChatBox } from './FlowColumn.tsx';
import { useShortcut, useShortcutLabel } from './hotkeys.tsx';
import { TerminalDock } from './TerminalDock.tsx';
import { useModelSwitchGuard } from './ModelSwitchConfirm.tsx';
import * as terminals from './terminals.ts';
import { WorktreeChip } from './WorktreePanel.tsx';
import { deleteConfirmText, joinSub, pathRoots, setupSecs, workLocal, workRoot, workRoots } from './worktree.ts';
import { ask, embed, hostCan, openChangesInHost, openInHost } from './embed.ts';

/** 嵌在 VS Code 的侧边栏里：只有对话、输入框和流程进度；文件、终端、改动、网页都交给 VS Code */
const side = embed === 'sidebar';
import { createPathLookup, makeResolver, taskLinks } from './fileLinks.ts';

// 右侧面板的状态（每个会话一份，新任务页按项目一份）在 homePanel.ts
/** GET /api/tasks/:id/files 最多给这么多个（不到这么多就是完整的列表） */
const FILE_LIST_LIMIT = 300;
// 旧版：整个应用共用一个开关，换会话时总是带着“变更”打开
try { localStorage.removeItem('aga.panel'); localStorage.removeItem('aga.tree'); } catch { /* 无所谓 */ }

/** key：任务 id，或新任务页的 home:<项目>；空 = 不记（正在打开任务） */
function usePanel(key: string) {
  const [st, setSt] = useState<PanelState>(() => loadPanel(key));
  // 会话是后来才加载出来的（同一个页面）、新任务页换了项目：换成它记下的状态
  const [forKey, setForKey] = useState(key);
  if (forKey !== key) { setForKey(key); setSt(loadPanel(key)); }
  const save = (next: PanelState) => { if (key) savePanel(key, next); };
  const update = (patch: Partial<PanelState>) => setSt((s) => {
    const next = { ...s, ...patch };
    save(next);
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
      save(next);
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
      save(next);
      return next;
    }),
    // 收起右侧面板里的终端标签（终端本身还在跑）；面板里什么都不剩时关掉面板
    dropTermTab: () => setSt((s) => {
      const idx = s.tabs.findIndex((x) => x.kind === 'terminal');
      if (idx < 0) return s;
      const tabs = s.tabs.filter((x) => x.kind !== 'terminal');
      const active = s.active === TERMINAL_TAB_ID ? (tabs[Math.max(0, idx - 1)]?.id ?? '') : s.active;
      const next = { ...s, tabs, active, open: s.open && (tabs.length > 0 || s.tree) };
      save(next);
      return next;
    }),
  };
}

/** 自己发的消息：鼠标移上去时显示 编辑（放回输入框改了再发）和 复制 */
/** 发送时间：今天只写时间，今年写月日，更早的带上年份；悬停看完整日期 */
function sentAt(at: number, lang: string): { short: string; full: string } {
  const loc = lang === 'zh' ? 'zh-CN' : 'en-US';
  const d = new Date(at);
  const now = new Date();
  const time = d.toLocaleTimeString(loc, { hour: 'numeric', minute: '2-digit' });
  const day = d.toDateString() === now.toDateString() ? ''
    : d.toLocaleDateString(loc, d.getFullYear() === now.getFullYear() ? { month: 'short', day: 'numeric' } : { year: 'numeric', month: 'short', day: 'numeric' });
  const full = d.toLocaleString(loc, { year: 'numeric', month: 'long', day: 'numeric', weekday: 'short', hour: 'numeric', minute: '2-digit' });
  return { short: day ? `${day}${lang === 'zh' ? ' ' : ', '}${time}` : time, full };
}

function UserActions({ text, at, onEdit }: { text: string; at: number; onEdit: () => void }) {
  const { t, lang } = useT();
  const [copied, setCopied] = useState(false);
  const when = sentAt(at, lang);
  return (
    <div className="msg-actions user-actions">
      <time className="ua-time"dateTime={new Date(at).toISOString()} title={when.full}>{when.short}</time>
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

// ---------- 对话顶部的接力条 ----------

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
function StopCard({ run, i, onJump, onMap, onEnter, onLeave, left }: {
  run: FlowRun; i: number; onJump: () => void; onEnter: () => void; onLeave: () => void; left: number;
  /** 打开这一步的 agent 地图（没有地图时不传） */
  onMap?: () => void;
}) {
  const { t } = useT();
  // 跟点开时看的是同一条消息（一步发了好几次时，地图只画其中一条）
  const sub = mapCount(mapTarget(run.msgs[i]));
  const s = run.flow.steps[i];
  const list = run.msgs[i] ?? [];
  const spent = list.length ? runElapsed(run, Date.now(), list) : null;
  const add = list.reduce((n, m) => n + (m.diffStat ?? []).reduce((a, f) => a + f.added, 0), 0);
  const del = list.reduce((n, m) => n + (m.diffStat ?? []).reduce((a, f) => a + f.removed, 0), 0);
  const review = [...list].reverse().find((m) => m.review && m.review.verdict !== 'unparsed')?.review;
  // 选“默认”时也写实际用的模型：“默认 · Opus 5.5”
  const mn = useModelName()(s.agent, s.model, run.ran[i]);
  const name = mn.isDefault ? [t('model.default'), mn.name].filter(Boolean).join(' · ') : mn.name;
  const model = [name, s.effort ? effortLabel(t, s.effort) : ''].filter(Boolean).join(' ');
  return (
    <div className="pop rail-card" style={{ left }} onMouseEnter={onEnter} onMouseLeave={onLeave}>
      <div className="rc-row rc-head"><AgentIcon agent={s.agent} size={16} /><span className="ellipsis">{agentName(s.agent) ?? s.agent}</span><span className="rc-model ellipsis">{model}</span></div>
      {spent != null && <div className="rc-row"><Icon name="clock" size={14} /><span className="num">{fmtElapsed(spent)}</span></div>}
      {(add > 0 || del > 0) && (
        <div className="rc-row"><Icon name="diff" size={14} /><span className="num"><span className="rc-add">+{add}</span> <span className="rc-del">−{del}</span></span></div>
      )}
      {review && (
        <div className="rc-row">
          <span className={`dot ${review.verdict === 'pass' ? 'ok' : 'warn'}`} aria-hidden="true" />
          <span className="ellipsis">{review.levelName ?? (review.verdict === 'pass' ? t('review.pass') : t('review.items', { n: review.items.length }))}</span>
        </div>
      )}
      {sub.total > 0 && (
        <div className="rc-row"><Icon name="users" size={14} /><span className="num">{plural(sub.running ? t('amap.countRunning', { n: sub.total, r: sub.running }) : t('amap.count', { n: sub.total }), sub.total)}</span></div>
      )}
      {list.length > 0 && (
        <div className="rc-foot">
          {onMap && sub.total > 0 && <button type="button" className="btn ghost" onClick={onMap}>{t('amap.button')}</button>}
          <button type="button" className="btn ghost" onClick={onJump}>{t('rail.jump')}</button>
        </div>
      )}
    </div>
  );
}

/** 对话列最窄宽度、右侧面板最窄宽度 */
const CHAT_MIN = 400;
const PANEL_MIN = 260;
/** 对话列不比这宽时，顶栏的改动数只显示图标 */
const CHAT_SLIM = 520;
// 和 styles.css 里藏起侧栏、右侧面板的宽度一致
const NARROW_QUERY = '(max-width: 760px)';

/** 悬停小卡片的宽度（和 home.css 里 .rail-card 一致）、.rail-inner 左右内边距 */
const CARD_W = 240;
// 侧边栏里边距收窄了（embed.css）
const RAIL_PAD = embed === 'sidebar' ? 12 : 24;

/**
 * 流程导航：滚动跟随当前那一步和第几次运行、点击跳到某一步（闪一下）、[ / ] 上一步 / 下一步、‹ n › 换着看第几次运行。
 * 接力条和竖向流程图共用一份
 */
interface StepNav {
  /** 显示的是第几次运行：手动选的，没选时是对话里正看到的那次 */
  cycle: number;
  /** 对话里看到的那一步（看的就是显示的这次运行时才有） */
  current: number | undefined;
  jump: (i: number) => void;
  pick: (c: number) => void;
  scrolled: boolean;
}

/** 判定线上面最后一个标记：第几次运行、第几步（是流程概览时没有步） */
interface Spot { cycle: number; step: number | undefined }

function useStepNav(runs: FlowRun[], task: Task, chatRef: RefObject<HTMLDivElement>, stick: MutableRefObject<boolean>, railShown: boolean): StepNav {
  const last = runs.length - 1;
  const [spot, setSpot] = useState<Spot | null>(null);
  const [manual, setManual] = useState<number | null>(null);
  const [scrolled, setScrolled] = useState(false);
  // 换了任务：重新跟着滚动
  const [forTask, setForTask] = useState(task.id);
  if (forTask !== task.id) { setForTask(task.id); setSpot(null); setManual(null); }
  // 还没量过时是对话里最新那条消息所在的那次（对话打开时在底部）
  const newest = useMemo(() => {
    for (let k = task.messages.length - 1; k >= 0; k--) {
      const id = task.messages[k].id;
      const r = runs.find((x) => x.mine.has(id) || x.startId === id || x.summary?.id === id);
      if (r) return r.cycle;
    }
    return last;
  }, [runs, task.messages, last]);
  const spied = Math.min(spot?.cycle ?? newest, last);
  const cycle = manual != null && manual <= last ? manual : spied;
  const current = spot && spot.cycle === cycle ? spot.step : undefined;
  const spiedRef = useRef(spied);
  // 正在跳过去：平滑滚动经过别的运行时不跟着变，到了（或超时、用户自己滚）再跟
  const lock = useRef<(Spot & { until: number }) | null>(null);

  // 对话里看的那次运行变了（滚到了别的运行、贴底时来了新的一次）：手动选的作废
  const apply = (next: Spot) => {
    setSpot((p) => (p && p.cycle === next.cycle && p.step === next.step ? p : next));
    if (spiedRef.current !== next.cycle) { spiedRef.current = next.cycle; setManual(null); }
  };

  // 第 c 次运行第 i 步这一轮的第一条消息（在等回答时是提问的那条）
  const target = (c: number, i: number): HTMLElement | null => {
    const chat = chatRef.current;
    const r = runs[c];
    if (!chat || !r) return null;
    // 单个 agent 的对话一步里有好几轮（每发一次一轮）：到最近的那条
    const list = r.msgs[i] ?? [];
    const id = r.waiting === i && task.paused ? task.paused.messageId : (r.solo ? list[list.length - 1] : list[0])?.id;
    return id ? chat.querySelector<HTMLElement>(`.step-msg[data-cycle="${c}"][data-mid="${id}"]`) : null;
  };
  const go = (c: number, i: number) => {
    const el = target(c, i);
    if (!el) return;
    stick.current = false;
    el.scrollIntoView({ behavior: motionReduced() ? 'auto' : 'smooth', block: 'start' });
    // 这一步的消息左边短暂出现一条竖线
    const ids = new Set(runs[c].solo ? [el.dataset.mid ?? ''] : (runs[c].msgs[i] ?? []).map((m) => m.id));
    chatRef.current?.querySelectorAll<HTMLElement>(`.step-msg[data-cycle="${c}"]`).forEach((x) => {
      if (!ids.has(x.dataset.mid ?? '')) return;
      x.classList.remove('flash');
      void x.offsetWidth;
      x.classList.add('flash');
      window.setTimeout(() => x.classList.remove('flash'), 1300);
    });
    lock.current = { cycle: c, step: i, until: Date.now() + 1200 };
    setManual(null);
    apply({ cycle: c, step: i });
  };
  const jump = (i: number) => go(cycle, i);
  const pick = (c: number) => setManual(c === spied ? null : Math.max(0, Math.min(c, last)));

  // 滚动跟随：视口顶部（有接力条时在它下面）所在的那一步和那次运行。
  // 判定线要比 home.css 里 .step-msg 的 scroll-margin-top（52 / 12）低一点，跳过去后才算到这一步
  const offset = useRef(56);
  offset.current = railShown ? 56 : 16;
  useEffect(() => {
    const chat = chatRef.current;
    if (!chat) return;
    let raf = 0;
    const spy = () => {
      raf = 0;
      setScrolled(chat.scrollTop > 4);
      const box = chat.getBoundingClientRect();
      const top = box.top + offset.current;
      // 判定线上面什么都没有时算第一次
      let next: Spot = { cycle: 0, step: undefined };
      let lastMark: HTMLElement | null = null;
      chat.querySelectorAll<HTMLElement>('.cycle-start, .step-msg').forEach((x) => {
        lastMark = x;
        if (x.getBoundingClientRect().top > top) return;
        next = { cycle: Number(x.dataset.cycle), step: x.classList.contains('step-msg') ? Number(x.dataset.step) : undefined };
      });
      // 在底部：算对话里最下面那条消息所在的那次（刚开始新的一次运行时马上换过去，打开对话时也是它；
      // 不按开头最晚的那次：流程等回答时又单独“再审一次”，回答后流程接着跑，最新的是流程）
      const end = lastMark as HTMLElement | null;
      if (end && chat.scrollHeight - chat.scrollTop - chat.clientHeight < 24 && end.getBoundingClientRect().top < box.bottom) {
        const c = Number(end.dataset.cycle);
        if (next.cycle !== c) next = { cycle: c, step: undefined };
      }
      const l = lock.current;
      if (l) {
        if (Date.now() < l.until && (next.cycle !== l.cycle || next.step !== l.step)) return;
        lock.current = null;
      }
      apply(next);
    };
    const on = () => { if (!raf) raf = requestAnimationFrame(spy); };
    // 用户自己滚动：不再等跳过去的那一步
    const unlock = () => { lock.current = null; };
    spy();
    chat.addEventListener('scroll', on, { passive: true });
    chat.addEventListener('wheel', unlock, { passive: true });
    chat.addEventListener('touchstart', unlock, { passive: true });
    return () => {
      chat.removeEventListener('scroll', on);
      chat.removeEventListener('wheel', unlock);
      chat.removeEventListener('touchstart', unlock);
      cancelAnimationFrame(raf);
    };
  }, [task.id, runs.length, railShown]);

  // 上一步 / 下一步（默认 [ 和 ]，设置里可以改）：焦点在对话里，或者哪里都不在时。
  // 在显示的这次运行里走；过了最后一步到下一次的第一步，第一步再往前到上一次的最后一步
  const stepKey = (dir: 1 | -1) => {
    const chat = chatRef.current;
    const a = document.activeElement;
    if (!chat || (a && a !== document.body && !chat.contains(a))) return false;
    const have = (c: number) => runs[c].flow.steps.map((_, i) => i).filter((i) => runs[c].msgs[i]?.length);
    const h = have(cycle);
    // 手动换到了没在看的那次：] 从它的第一步、[ 从它的最后一步开始
    const cur = current ?? (spied === cycle || dir > 0 ? -1 : Infinity);
    const next = dir > 0 ? h.find((i) => i > cur) : [...h].reverse().find((i) => i < cur);
    if (next != null) return go(cycle, next);
    for (let c = cycle + dir; c >= 0 && c <= last; c += dir) {
      const hc = have(c);
      if (hc.length) return go(c, dir > 0 ? hc[0] : hc[hc.length - 1]);
    }
    return false;
  };
  useShortcut('flow.prev-step', () => stepKey(-1));
  useShortcut('flow.next-step', () => stepKey(1));

  return { cycle, current, jump, pick, scrolled };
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
  /** 这个任务里每次流程运行（至少一次） */
  runs: FlowRun[]; task: Task; chatRef: RefObject<HTMLDivElement>; stick: MutableRefObject<boolean>; dock: FlowDock; edge: EdgeStyle; customRoles?: RoleKind[];
}) {
  const { lang } = useT();
  // 量对话区：量这个空元素的父元素（和对话区一起挂上时 chatRef 在 layout 阶段还是空的）
  const probe = useRef<HTMLSpanElement>(null);
  const box = useChatBox(probe);
  // 侧边栏里流程进度只在顶上（不能拖到左边去，也就不会从这里改掉桌面版的设置）
  const fits = !side && !!box && columnFits(box.w);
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
  // 显示的那次运行（‹ n › 换着看）：名字、用时、状态、轮数都是它的
  const run = runs[nav.cycle];
  useTick(run.end == null && run.waiting == null);
  const { ended, round } = runRound(run);
  const elapsed = fmtElapsed(runElapsed(run, Date.now()));
  const f = run.flow;
  // 单个 agent 的对话：写是谁（有审查时“执行 → 审查”）
  const name = run.solo ? f.steps.map((s) => agentName(s.agent) ?? s.agent).join(' → ') : f.name || flowName(f.steps, f.maxLoops, lang, customRoles);
  const switcher = <CycleSwitch cycle={nav.cycle} total={runs.length} name={name} onPick={nav.pick} />;
  // 在流程图上滚动滚轮：换前一次 / 后一次运行
  // agent 地图：从一步打开时看这一步最近有子 agent 的那条消息（这一轮还没跑到时看前几轮的）
  const openMap = useContext(AgentMapContext);
  const stepMap = openMap ? (i: number) => { const m = stepTarget(run, task.messages, i); if (m) openMap(m.id); } : undefined;
  // 有东西可看的步骤才提示双击 / Shift+Enter
  const canMap = (i: number) => !!stepTarget(run, task.messages, i);
  // 快捷键（默认 Mod+Shift+A）：焦点在某一步的卡片上时开它的，否则开正在跑的、正在看的那一步的
  useShortcut('agentmap.open', () => {
    if (!openMap) return false;
    const el = (document.activeElement as HTMLElement | null)?.closest<HTMLElement>('[data-map-step]');
    const focused = el ? Number(el.dataset.mapStep) : undefined;
    const id = shortcutTarget({ runs, messages: task.messages, cycle: nav.cycle, current: nav.current, focused: Number.isInteger(focused) ? focused : undefined });
    if (!id) return false;
    openMap(id);
  }, !!openMap);
  const wheelCycle = runs.length > 1 ? (d: 1 | -1) => { const c = nav.cycle + d; if (c >= 0 && c < runs.length) nav.pick(c); } : null;
  return (
    <>
      <span ref={probe} hidden />
      {!left && <TranscriptRail run={run} nav={nav} ended={ended} round={round} elapsed={elapsed} switcher={switcher} wheelCycle={wheelCycle} onStepMap={stepMap} canMap={canMap} chatRef={chatRef} dockIn={dockIn}
        canDock={fits && !!box ? box : null} onDockDrag={setDockDrag} onDock={() => moveDock('left')} />}
      {left && box && (
        <FlowColumn chatRef={chatRef} box={box} dockIn={dockIn} name={name} steps={f.steps} maxLoops={f.maxLoops}
          status={run.status} ran={run.ran} round={round} ended={ended} current={nav.current} canJump={(i) => !!run.msgs[i]?.length} onJump={nav.jump}
          elapsed={elapsed} waiting={run.waiting != null} edge={edge} switcher={switcher} wheelCycle={wheelCycle}
          onStepMap={stepMap} mapCount={(i) => mapCount(mapTarget(run.msgs[i]))}
          onDockDrag={(hot) => setDockDrag(hot == null ? null : { to: 'top', hot })} onDock={() => moveDock('top')} />
      )}
      {dockDrag && box && <DockZone drag={dockDrag} box={box} name={name} />}
    </>
  );
}

/** 拖动流程图换位置时：要停到哪（to）、现在松开会不会停过去（hot）；拖顶部接力条时还有指针位置（画跟着走的小卡片） */
interface DockDrag { to: FlowDock; hot: boolean; x?: number; y?: number }

/** 拖动时显示要停靠的地方：顶部是对话内容上面的一条，左边是竖向流程图会出现的那块；指针进去时亮起 */
function DockZone({ drag, box, name }: { drag: DockDrag; box: ChatBox; name: string }) {
  const { t } = useT();
  const gutter = (box.w - CHAT_W) / 2;
  const style = drag.to === 'top'
    ? { left: gutter + 12, width: CHAT_W - 24, top: 4, height: RAIL_H - 8 }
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

function TranscriptRail({ run, nav, ended, round, elapsed, switcher, wheelCycle, onStepMap, canMap, chatRef, canDock, onDockDrag, onDock, dockIn }: {
  run: FlowRun; nav: StepNav; ended: boolean; round: RailRound | undefined; elapsed: string;
  /** ‹ n ›：换着看第几次运行（只有一次时什么都不画） */
  switcher: ReactNode;
  /** 在接力条上滚动滚轮换第几次运行（只有一次时为 null） */
  wheelCycle: ((d: 1 | -1) => void) | null;
  /** 双击一步、小卡片上的按钮：打开它的 agent 地图 */
  onStepMap?: (i: number) => void;
  /** 这一步有没有地图可开（没有时不提示双击 / Shift+Enter） */
  canMap?: (i: number) => boolean;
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
  const bar = useRef<HTMLDivElement>(null);
  useWheelCycle(bar, wheelCycle);

  // 放不下时逐级退让：① 紧凑小标签（不显示模型名）② 去掉“第几轮”（循环那一步的小标签上已经有 n/max）
  // ③ 还放不下就横向滑动，让在跑的那一步留在视野里，边缘淡出。记下宽版要多宽，够了再换回来
  const [compact, setCompact] = useState(false);
  const [tight, setTight] = useState(false);
  const [over, setOver] = useState(false);
  const [shift, setShift] = useState(0);
  const need = useRef(0);
  const metaFull = useRef(0);
  // 换着看另一次运行：步骤不一样，放不放得下重新量；悬停的小卡片收起来
  const [forFlow, setForFlow] = useState(run.flow.id);
  if (forFlow !== run.flow.id) {
    setForFlow(run.flow.id);
    setCompact(false);
    setTight(false);
    setHover(null);
    // 旧流程上还没到点的悬停计时也取消，免得拿旧下标去读新流程的步骤
    window.clearTimeout(hoverTimer.current);
    need.current = 0;
  }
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
    const gutter = (canDock.w - CHAT_W) / 2;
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
    <div ref={bar} className={`rail-bar${scrolled ? ' scrolled' : ''}${dockIn ? ' dock-in' : ''}${canDock ? ' can-dock' : ''}${lifted ? ' is-lifted' : ''}${lifted === 'dock' ? ' is-docking' : ''}`}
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
          <RelayRail key={run.flow.id} steps={steps} mode={compact ? 'strip' : 'transcript'} className="relay-transcript" status={run.status} ran={run.ran} round={round} current={current} maxLoops={run.flow.maxLoops}
            ended={ended} onStep={jump} onStepMap={onStepMap} canMap={canMap} />
        </div>
        <span className="spacer" />
        <span ref={meta} className={`rail-meta${tight ? ' tight' : ''}`}>
          {run.waiting != null
            ? <span className="rail-waiting">{t('rail.waiting')}</span>
            : <span className="num">{elapsed}</span>}
          {round && <span className="rail-round">{t('rail.round', { n: round.current, max: round.max })}</span>}
          {/* 放在最右边：用时、轮数变宽变窄时按钮不挪地方，可以一直连点 */}
          {switcher}
        </span>
        <span className="rail-progress" aria-hidden="true"><span style={{ width: `${railProgress(steps, run.status) * 100}%` }} /></span>
        {hover && hover.i < steps.length && (
          <StopCard run={run} i={hover.i} left={hover.left} onEnter={() => window.clearTimeout(hoverTimer.current)} onLeave={leave}
            onJump={() => { setHover(null); jump(hover.i); }}
            onMap={onStepMap ? () => { const i = hover.i; setHover(null); onStepMap(i); } : undefined} />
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

export function TaskView({ state, task, opening, projectPath, isGit, newWorktree, onCreated, notify, hero, crumb, headStart, activeFlow, setActiveFlow, followFlow, onOpenCanvas, onDesign, autoSend, onAutoSent }: {
  /** 顶栏最前面的内容（侧边栏里的“新任务 / 最近的任务”）：有它时不显示面包屑和标题 */
  headStart?: ReactNode;
  /** 选中了任务但还没读到（GET /api/tasks/:id 还没返回）：显示“正在打开”，不显示新任务首页，发送也不新建任务 */
  opening?: boolean;
  /** 新任务在独立副本里做（首页卡片上选的；base = 从哪个分支开始；项目不能用时为 null；'loading' = 项目信息还没读到，发送时等它） */
  newWorktree?: { carry: boolean; base?: string } | null | 'loading';
  onDesign?: (text: string) => void;
  autoSend?: { text: string; n: number; flow: Flow } | null;
  onAutoSent?: () => void;
  activeFlow: Flow | null;
  setActiveFlow: (id: string | null) => void;
  /** 按任务上一次的选择换选中的流程（不算用户自己选的）；undefined = 回到用户自己选的流程 */
  followFlow?: (id: string | null | undefined) => void;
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
  // 新任务页（没有任务，也不是正在打开）：右上角只有终端和浏览器，面板里只有网页和终端
  const homeOn = !task && !opening;
  const homePanelKey = homeKey(projectPath);
  const panel = usePanel(task ? task.id : homeOn ? homePanelKey : '');
  // 面板标签的增减记进“最近打开”（换任务时只换基准，不记）
  const seenTabs = useRef<SeenTabs | null>(null);
  // 网页标签太多时被 openUrl 挤掉的标签：记成关掉了，但 Mod+Shift+T 不去开它
  const evictedTabs = useRef(new Set<string>());
  useEffect(() => {
    if (!task) return;
    const prev = seenTabs.current;
    seenTabs.current = { task: task.id, tabs: panel.tabs };
    noteTabs(task.agentCwd, prev, seenTabs.current, evictedTabs.current);
    evictedTabs.current.clear();
  }, [task?.id, panel.tabs]);
  // 新标签页里固定的文件和网页：存在服务器的设置里，按项目（agentCwd）分
  const pinKey = task?.agentCwd ?? '';
  const pins = task ? pinsOf(state.settings, pinKey) : [];
  const togglePin = (raw: PanelPin) => {
    const p = cleanPin(raw);
    if (!p || !task) return;
    const id = pinId(p);
    const on = pins.some((x) => pinId(x) === id);
    if (!on && pins.length >= PANEL_PINS_MAX) { notify(t('panel.pinFull', { n: PANEL_PINS_MAX })); return; }
    api.settings({ panelPins: { [pinKey]: { [id]: on ? null : p } } }).catch(onErr);
  };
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
  // 窗口窄到右侧面板被样式藏起来（styles.css 的 max-width: 760px）：面板算没显示，终端先放到下面，变宽了再回面板
  const [narrow, setNarrow] = useState(() => window.matchMedia(NARROW_QUERY).matches);
  useEffect(() => {
    const mq = window.matchMedia(NARROW_QUERY);
    const on = () => setNarrow(mq.matches);
    on();
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, []);
  // 窄窗口里面板藏着时不算开着：不然顶栏右边的按钮会滑到系统的最小化 / 关闭按钮下面
  const panelVis = side ? { shown: false, visible: false } : visiblePanel(panel, !!task, narrow);
  // 挂着面板用 shown（窄窗口里样式把它藏起来，不卸载：网页、编辑器不会重新加载）；占位、按下状态用 visible
  const panelShown = (!!task || homeOn) && panelVis.shown;
  const panelVisible = (!!task || homeOn) && panelVis.visible;
  // 新任务页的项目终端：按项目登记一个 key（登记好之前不显示终端按钮）；有任务时终端跟着任务
  const [homeTerm, setHomeTerm] = useState<string | null>(null);
  useEffect(() => {
    setHomeTerm(null);
    if (side || !homeOn || !projectPath) return;
    let live = true;
    terminals.projectKey(projectPath).then((k) => { if (live) setHomeTerm(k); }, () => { if (live) setHomeTerm(null); });
    return () => { live = false; };
  }, [homeOn, projectPath]);
  const termOwner = side ? null : task ? task.id : homeOn ? homeTerm : null;

  const agentMsgs = (task?.messages ?? []).filter((m): m is AgentMessage => m.kind === 'agent');
  const busyAgents = agentMsgs.filter((m) => m.status === 'running').map((m) => m.agent);
  const running = busyAgents.length > 0;
  const refreshKey = agentMsgs.map((m) => `${m.id}:${m.status}`).join(',');
  // 顶栏的 agent 头像：每轮结束后写总结的 agent 不算（和侧栏一样）
  const involved = [...new Set(agentMsgs.filter((m) => !isRoundSummary(m)).map((m) => m.agent))];
  // 顶栏的改动数（Git 视图开着时用它读到的状态）
  const changes = useChangeTotals(side ? null : task, refreshKey);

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

  // 输入框当前的选择：新建任务后输入框会重新挂载，先把选择交给新任务
  const choice = useRef<ComposerChoice | null>(null);
  // 正在建独立副本（大的仓库要一会儿）：输入框上方显示“正在准备独立副本…”
  const [preparing, setPreparing] = useState(false);
  // 最新的选择（等项目信息时读）；还挂着没有（建副本要一会儿，期间用户可能去了别的任务、设置）
  const wtRef = useRef(newWorktree);
  wtRef.current = newWorktree;
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  // 正在建的任务：建好之前再调用（建副本时粘贴、拖进附件）拿到的是同一个，不会再建一个
  const creating = useRef<Promise<string | null> | null>(null);
  /**
   * 新任务页的终端交给刚建好的任务（服务端确认任务就在项目文件夹里干活才交；独立副本任务、失败时终端留在项目里，
   * 下次回到这个项目的新任务页还在），面板里的网页标签、终端标签跟着过去
   */
  const carryHome = async (created: Task, hk: string, from: string | null) => {
    let adopted = false;
    if (from && terminals.count(from) > 0 && !created.worktree) {
      adopted = await termApi.adopt(created.id, from).then((r) => r.n > 0, () => false);
      if (adopted) terminals.adopt(from, created.id);
    }
    // 面板按发送时那个项目的 key 读（每次改动都存了）：建副本期间用户换了项目，也不会带上别的项目的标签
    savePanel(created.id, carryHomePanel(loadPanel(hk), { term: adopted }));
    dropPanel(hk);
  };
  /** hint：输入框里的话（独立副本的分支名从它起） */
  const ensureTask = (hint?: string): Promise<string | null> => {
    if (task) return Promise.resolve(task.id);
    if (opening) return Promise.resolve(null);
    if (creating.current) return creating.current;
    if (!projectPath) return Promise.resolve(null);
    // 发送时是哪个项目：建好之前用户可能换了项目（新任务页不重新挂载）
    const hk = homePanelKey;
    const fromTerm = homeTerm;
    const job = (async () => {
      // 项目信息还没读到：等一会儿（不然记住的“独立副本”会被悄悄当成项目文件夹）
      const start = Date.now();
      while (wtRef.current === 'loading' && Date.now() - start < 15000) await new Promise((r) => setTimeout(r, 100));
      const wt = wtRef.current;
      if (wt === 'loading') throw new ApiError('project-loading');
      if (wt && mounted.current) setPreparing(true);
      let created: Task;
      try { created = await api.createTask(projectPath, wt ? { worktree: wt, hint: hint?.trim() || undefined } : undefined); }
      finally { if (mounted.current) setPreparing(false); }
      // 还没有运行（mark 为空）：第一次运行之后就按运行
      if (choice.current) rememberChoice(created.id, choice.current, '');
      // 新任务页开着的终端、网页带进这个任务（TaskView 换任务时重新挂载，新的面板状态从 localStorage 读）
      await carryHome(created, hk, fromTerm);
      // 用户已经去了别处：不跳过去，提示一下
      if (mounted.current) onCreated(created.id);
      else notify(t('wt.createdAway', { title: hint?.trim().slice(0, 40) || created.id }));
      return created.id;
    })();
    creating.current = job;
    const clear = () => { if (creating.current === job) creating.current = null; };
    job.then(clear, clear);
    return job;
  };
  // 发送失败（输入框里的文字留着）：建独立副本失败时带上 git 说的最后一句
  const onSendErr = (e: unknown) => {
    if (e instanceof ApiError && e.detail && (e.message === 'worktree-failed' || e.message === 'worktree-carry-failed')) {
      const last = e.detail.split('\n').map((x) => x.trim()).filter(Boolean).pop() ?? '';
      notify(`${errorText(t, e.message)}${last ? ` (${last.slice(0, 160)})` : ''}`);
    } else onErr(e);
  };
  // 发送前：会话要换模型时先确认（取消时输入框里的文字留着）
  const switchGuard = useModelSwitchGuard(state, isGit);
  const onSend = async (text: string, plan: SendPlan) => {
    try {
      if (!(await switchGuard.confirm(task, plan))) return false;
      const id = await ensureTask(text);
      if (!id) return false;
      if (plan.kind === 'flow') await api.sendFlow(id, text, plan.flow, plan.source);
      else await api.send(id, text, plan.agent, plan.reviewer);
      stick.current = true;
      return true;
    } catch (e) { onSendErr(e); return false; }
  };
  const onCompare = async (text: string) => {
    try {
      if (!(await switchGuard.confirm(task, 'compare'))) return false;
      const id = await ensureTask(text);
      if (!id) return false;
      await api.compare(id, text);
      stick.current = true;
      return true;
    } catch (e) { onSendErr(e); return false; }
  };

  const reviewer = state.settings.autoReview ? state.settings.reviewer : null;
  // 在右侧打开项目里的文件
  const openFile = (path: string, line?: number) => {
    // 侧边栏：在 VS Code 的编辑器里打开（路径是相对项目的，拼成服务所在电脑上的完整路径）
    if (side) {
      if (task) openInHost(/^([\\/]|[A-Za-z]:[\\/])/.test(path) ? path : joinSub(workLocal(task), path), line);
      return;
    }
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
      if (urls.length >= MAX_URL_TABS) { rest = rest.filter((x) => x.id !== urls[0].id); evictedTabs.current.add(urls[0].id); }
      panel.setTabs([...rest, tab]);
      panel.setActive(tab.id);
    }
    panel.setOpen(true);
  };
  const openUrlRef = useRef(openUrl);
  // 回复里“查看改动”用（preview 的依赖里没有面板的每个状态，经 ref 取最新的）
  const showChangesRef = useRef<() => void>(() => {});
  openUrlRef.current = openUrl;
  useEffect(() => (task || homeOn ? desktop?.onOpenUrl?.((u) => openUrlRef.current(u)) : undefined), [task?.id, homeOn]);
  // 文件列表只有前 300 个：不在里面的相对路径去服务端查（消息在屏幕上时才查）。
  // 查过的结果和文件列表按任务和工作文件夹记在模块里：切到别的任务再回来，链接马上就有
  const root = task ? workRoot(task) : '';
  const linkKey = task ? `${task.id}|${root}` : '';
  const links = useMemo(() => (task ? taskLinks(linkKey, () => createPathLookup((keys) => api.paths(task.id, keys).then((r) => r.paths))) : null), [linkKey]);
  const [files, setFiles] = useState<{ of: string; list: string[] } | null>(null);
  useEffect(() => {
    if (!task || !links) return;
    // 运行开始、结束时文件可能变了：查过的结果算旧的，屏幕上的消息重新查（链接先留着，没了再去掉）
    links.lookup.refresh();
    const key = linkKey;
    const done = (list: string[]) => {
      links.files = list;
      // 内容没变就不换新数组：不然所有消息都要重新处理一遍
      setFiles((old) => (old && old.of === key && old.list.length === list.length && old.list.every((x, i) => x === list[i]) ? old : { of: key, list }));
    };
    api.files(task.id, '').then((f) => done(f.map((x) => x.path))).catch(() => done(links.files ?? []));
  }, [linkKey, refreshKey]);
  // 这个任务的文件列表回来之前（也没有记着的）不去服务端查：不然列表里就有的路径也会被查一遍
  const known = files && files.of === linkKey ? files.list : links?.files ?? null;
  const rootsKey = task ? JSON.stringify([workRoots(task), pathRoots(task)]) : '';
  const resolver = useMemo(() => {
    if (!task || !links) return null;
    const [work, all] = JSON.parse(rootsKey) as [string[], string[]];
    // 绝对路径：工作文件夹的各种写法直接认；独立副本任务里提到原项目的绝对路径，副本里也有才认
    return makeResolver(work, known ?? [], known ? links.lookup : undefined, { complete: !!known && known.length < FILE_LIST_LIMIT, project: all });
  }, [links, known, rootsKey]);
  const preview = useMemo(() => (task && links && resolver ? {
    openFile, resolve: resolver, rawUrl: (p: string) => api.rawUrl(task.id, p),
    track: (el: Element, raws: string[], fn: () => void) => links.lookup.track(el, raws.map((r) => resolver.need(r)).filter((k): k is string => !!k), fn),
    ...(desktop ? { openUrl: (u: string) => openUrlRef.current(u) } : {}),
    // 回复里改动文件卡片的“查看改动”：侧边栏里没有面板，交给 VS Code 打开源代码管理（旧版插件不认时不显示）
    // 窄窗口里面板藏起来了、独立副本的改动 VS Code 的源代码管理里看不到：这两种不显示
    ...(side ? (hostCan('scm') && !task.worktree ? { showChanges: () => { openChangesInHost(); } } : {}) : narrow ? {} : { showChanges: () => showChangesRef.current() }),
  } : {}), [task?.id, task?.worktree, links, resolver, panel.tabs, narrow]);
  const showChanges = () => {
    if (!panel.tabs.some((x) => x.kind === 'changes')) panel.setTabs([changesTab(), ...panel.tabs]);
    panel.setActive('changes');
    panel.setOpen(true);
  };
  showChangesRef.current = showChanges;
  // 面板开着：切换文件树；关着：打开并显示文件树
  const toggleTree = () => { if (!panel.open) { panel.setTree(true); panel.setOpen(true); } else panel.setTree(!panel.tree); };
  const togglePanel = () => { if (!panel.tabs.length) { const n = newTab(); panel.setTabs([n]); panel.setActive(n.id); } panel.setOpen(!panel.open); };
  // 顶栏的改动数：和源代码管理里的一样，再点一次收起
  const changesOpen = panelVisible && panel.active === 'changes';
  // 新任务页的“浏览器”：只管网页（终端停在面板里时由终端按钮管）。看着网页时收起；
  // 否则打开面板并切到网页标签（没有就加一个新标签页，输入网址）
  const browserOpen = panelVisible && panel.active !== TERMINAL_TAB_ID;
  const toggleBrowser = () => {
    if (browserOpen) { panel.setOpen(false); return; }
    const web = panel.tabs.find((x) => x.id === panel.active && x.kind !== 'terminal') ?? panel.tabs.find((x) => x.kind !== 'terminal');
    if (web) panel.setActive(web.id);
    else { const n = newTab(); panel.setTabs([...panel.tabs, n]); panel.setActive(n.id); }
    panel.setOpen(true);
  };
  const toggleChanges = () => { if (changesOpen) panel.setOpen(false); else showChanges(); };
  // 新任务页：和“浏览器”按钮一样
  useShortcut('panel.toggle', task ? togglePanel : toggleBrowser, (!!task || homeOn) && !side);
  useShortcut('panel.tree', toggleTree, !!task && !side);
  useShortcut('panel.changes', showChanges, !!task && !side);
  // 重新打开在这个任务里刚关掉的标签（再按一次接着往前）
  useShortcut('panel.reopen', () => {
    const it = reopenTarget(readRecent(task!.agentCwd), task!.id, panel.tabs);
    if (it?.kind === 'file') openFile(it.path); else if (it) openUrl(it.url);
  }, !!task && !side);
  // 流程在两步之间也算在跑：停止会在下一步开始前生效
  const flowLive = !!task?.messages.some((m) => m.kind === 'flow' && m.live);
  useShortcut('task.stop', () => { api.stop(task!.id).catch(onErr); }, !!task && (running || flowLive));
  // 按钮的悬停提示带上快捷键
  const keyTip = (label: string, key: string) => (key ? `${label} (${key})` : label);
  const changesKey = useShortcutLabel('panel.changes');
  const panelKey = useShortcutLabel('panel.toggle');
  const termKey = useShortcutLabel('panel.terminal');

  // ---------- 终端（对话下面，或右侧面板里的一个标签） ----------
  const [termH, setTermH] = useHeight('aga.termHeight', 280, 120, () => Math.max(120, Math.round(window.innerHeight * 0.7)));
  // 拖过去马上换，不等设置存好再推回来
  const termDockSetting: TermDock = state.settings.terminalDock === 'panel' ? 'panel' : 'bottom';
  const [termDockPref, setTermDock] = useState<TermDock>(termDockSetting);
  useEffect(() => setTermDock(termDockSetting), [termDockSetting]);
  const termDock: TermDock = termDockPref === 'panel' && !narrow ? 'panel' : 'bottom';
  const termTabOpen = panel.tabs.some((x) => x.kind === 'terminal');
  const termShown = !!termOwner && termDock === 'bottom' && panel.term;
  // 终端现在看得见吗（顶栏按钮的按下状态、快捷键）
  const termVisible = !!termOwner && (termDock === 'bottom' ? panel.term : panelVisible && panel.active === TERMINAL_TAB_ID);
  // 换了位置（拖过去、点按钮、设置页里改）或换了任务：开着的终端跟过去
  useEffect(() => {
    if (!termOwner) return;
    if (termDock === 'panel' && panel.term) panel.showTermTab();
    else if (termDock === 'bottom' && termTabOpen) {
      // 只有终端标签正显示着才在下面打开（切到别的标签、面板关着时只收掉标签）
      const wasShown = panel.open && panel.active === TERMINAL_TAB_ID;
      panel.dropTermTab();
      if (wasShown) panel.setTerm(true);
    }
  }, [termDock, termOwner]);
  const moveTerm = (d: TermDock) => {
    setTermDock(d);
    void api.settings({ terminalDock: d }).catch(() => setTermDock(termDockSetting));
    if (termOwner) requestAnimationFrame(() => terminals.focusActive(termOwner));
  };
  // 终端的字体、光标、回滚行数、关闭确认、语言跟着设置走（设置页预览时也会直接调 applyOptions）
  const s = state.settings;
  const termOptsKey = JSON.stringify([s.lang, s.terminalFontFamily, s.terminalFontSize, s.terminalCursorStyle, s.terminalCursorBlink, s.terminalScrollback, s.terminalConfirmClose]);
  useEffect(() => { terminals.applyOptions(state.settings); }, [termOptsKey]);
  // 任务删掉了（侧栏、任务菜单、别的窗口）：丢掉它在界面里的终端实例
  const taskIds = state.tasks.map((x) => x.id).join(',');
  useEffect(() => { terminals.syncTasks(state.tasks.map((x) => x.id)); }, [taskIds]);
  // 终端里 Ctrl/⌘ 点本机地址：在右侧面板打开
  useEffect(() => (task || homeOn ? terminals.setLinkOpener((u) => openUrlRef.current(u)) : undefined), [task?.id, homeOn]);
  const focusComposer = () => requestAnimationFrame(() => document.getElementById('aga-prompt')?.focus());
  const termFocused = () => !!document.activeElement?.closest('.term-dock');
  const openTerminal = () => {
    if (!termOwner) return;
    if (termDock === 'panel') panel.showTermTab(); else panel.setTerm(true);
    // 已经有终端就聚焦当前的，没有就开一个默认 shell
    void terminals.create(termOwner, {}, true);
  };
  const hideTerminal = (focus: boolean) => {
    // 焦点在终端里时收起：回到输入框
    const back = focus || termFocused();
    if (termDock === 'panel') panel.dropTermTab(); else panel.setTerm(false);
    if (back) focusComposer();
  };
  // 快捷键：关着就打开；开着、焦点在终端里就收起；开着但焦点在别处就聚焦终端
  const toggleTerminal = () => {
    if (!termOwner) return;
    if (!termVisible) openTerminal();
    else if (termFocused()) hideTerminal(true);
    else terminals.focusActive(termOwner);
  };
  const newTerminal = () => {
    if (!termOwner) return;
    if (termDock === 'panel') panel.showTermTab(); else panel.setTerm(true);
    void terminals.create(termOwner);
  };
  useShortcut('panel.terminal', toggleTerminal, !!termOwner);
  useShortcut('terminal.new', newTerminal, !!termOwner);

  // 流程运行：每次一个 cycle，对话顶部的接力条（或左边的竖向流程图）可以换着看
  const runs = useMemo(() => (task ? flowRuns(task) : []), [task?.messages, task?.paused]);
  // agent 地图：打开的是哪条消息的（换了任务就关掉）
  const [mapFor, setMapFor] = useState<{ task: string; message: string; node?: string } | null>(null);
  const openMap = useCallback<OpenAgentMap>((message, node) => { if (task) setMapFor({ task: task.id, message, ...(node ? { node } : {}) }); }, [task?.id]);
  const jumpToMessage = (id: string) => {
    // 流程里的消息外面包着 .step-msg（它有 scroll-margin-top，不会被上面的接力条挡住）
    const q = CSS.escape(id);
    const el = chatRef.current?.querySelector<HTMLElement>(`.step-msg[data-mid="${q}"]`) ?? chatRef.current?.querySelector<HTMLElement>(`[data-msg="${q}"]`);
    if (!el) return;
    stick.current = false;
    el.scrollIntoView({ behavior: motionReduced() ? 'auto' : 'smooth', block: 'start' });
  };
  // 对话里每条流程消息属于第几次运行、第几步；每次运行的概览消息 → 第几次
  const where = useMemo(() => {
    const steps = new Map<string, { c: number; s: number }>();
    const starts = new Map<string, number>();
    runs.forEach((r) => {
      if (r.startId) starts.set(r.startId, r.cycle);
      r.mine.forEach((s, id) => steps.set(id, { c: r.cycle, s }));
    });
    return { steps, starts };
  }, [runs]);
  // 最后一次还在跑（或在等回答）：输入框上方的流程条和流程图跟着它走，状态和对话顶部的接力条同一来源
  // 单个 agent 的对话不算（输入框上方和以前一样，不显示流程条）：流程在等回答时又“再审一次”，流程条照样在
  const run = useMemo(() => {
    for (let k = runs.length - 1; k >= 0; k--) if (!runs[k].solo) return runs[k];
    return undefined;
  }, [runs]);
  const lang = state.settings.lang;
  const liveRun = useMemo((): ComposerRun | null => {
    if (!run || (run.end != null && run.waiting == null)) return null;
    const f = run.flow;
    const round = loopRound(run);
    return {
      id: f.id, name: f.name || flowName(f.steps, f.maxLoops, lang, state.settings.customRoles), steps: f.steps, maxLoops: f.maxLoops, status: run.status, ran: run.ran,
      ...(round ? { round } : {}),
    };
  }, [run, lang, state.settings.customRoles]);

  // 删除任务：独立副本任务的确认文字说清楚副本、分支、快照和被忽略的文件
  const deleteTask = async () => {
    if (!task) return;
    if (!(await ask(deleteConfirmText(t, task.worktree)))) return;
    api.deleteTask(task.id).then(() => { terminals.dropTask(task.id); onCreated(''); }).catch(onErr);
  };

  // 终端停在右侧面板时的内容（会话的面板、新任务页的面板都用）
  const panelTerm = termDock === 'panel' && termOwner
    ? <TerminalDock key={termOwner} taskId={termOwner} dock="panel" size={0} canMove onHide={hideTerminal} onDock={moveTerm} />
    : null;

  // 顶栏的改动数：有改动时 +N −M（只有新文件、二进制文件没有行数时是文件数），有冲突时前面一个小点；否则分支图标
  let changesBtn: ReactNode = null;
  const tot = changes.totals;
  if (task && tot && tot.files > 0) {
    const n = tot.more ? `${tot.files}+` : String(tot.files);
    const tip = tot.files === 1 && !tot.more ? t('task.changesTipOne') : t('task.changesTip', { n });
    const lines = tot.add > 0 || tot.del > 0;
    // 对话列很窄（面板开着）时只留分支图标和一个小点。按宽度算，不用容器查询：
    // 给对话列加 container 会让里面 position: fixed 的弹出层（⋯ 菜单、副本面板、终端菜单）按对话列定位
    const slim = mainW != null && mainW - (panelVisible ? panelPx : 0) <= CHAT_SLIM;
    changesBtn = (
      <button type="button" className={`head-changes no-drag head-panel-only${slim ? ' is-slim' : ''}`} title={keyTip(tip, changesKey)}
        aria-label={`${tip} +${tot.add} −${tot.del}`} aria-pressed={changesOpen} onClick={toggleChanges}>
        <span className="nums">
          {tot.conflicts > 0 && <span className="dot warn" aria-hidden="true" />}
          {lines
            ? <><span className="rc-add">+{fmtCount(tot.add)}</span> <span className="rc-del">−{fmtCount(tot.del)}</span></>
            : <><Icon name="diff" size={14} />{fmtCount(tot.files)}</>}
        </span>
        {/* 窄的时候只有一个点：有冲突是警告色，否则和 +N 一样的绿色 */}
        <span className="slim" aria-hidden="true"><Icon name="branch" size={17} /><span className={`dot ${tot.conflicts > 0 ? 'warn' : 'add'}`} /></span>
      </button>
    );
  } else if (task) {
    changesBtn = (
      <button type="button" className="icon-btn no-drag head-panel-only" aria-label={t('git.tab')} title={keyTip(t('git.tab'), changesKey)} aria-pressed={changesOpen} onClick={toggleChanges}>
        <Icon name="branch" size={17} />
      </button>
    );
  }

  let body: ReactNode;
  if (!task && opening) {
    body = <div className="hist-loading" role="status"><span className="spinner" aria-hidden="true" />{t('hist.opening')}</div>;
  } else if (task?.imported?.pending && task.messages.length === 0) {
    // 导入的会话第一次打开：服务端正在把记录转换成消息（转换完会推过来）
    body = <div className="hist-loading" role="status"><span className="spinner" aria-hidden="true" />{t('hist.loading')}</div>;
  } else if (!task || task.messages.length === 0) {
    body = <Hero card={task ? null : hero} />;
  } else {
    body = task.messages.map((m) => {
      if (m.kind === 'user') {
        // 单个 agent 的一次运行从这条消息开始：滚动跟随靠它判断看到的是第几次
        const c = where.starts.get(m.id);
        return (
          <div key={m.id} className={`bubble-wrap${c != null ? ' cycle-start' : ''}`} data-cycle={c}>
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
            {m.text && <UserActions text={m.text} at={m.at} onEdit={() => setDraft({ text: m.text, n: Date.now() })} />}
            {m.annotations?.length ? (
              <div className="bubble-notes">
                {m.annotations.map((a) => (
                  <button key={a.id} type="button" className="note-chip" onClick={() => openFile(a.path, a.line)} title={a.quote}>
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
        const vars: Record<string, string> = Object.fromEntries(Object.entries(m.vars ?? {}).map(([k, v]) => [k, AGENT_ID_RE.test(v) ? agentName(v as AgentId) : v]));
        // 副本 setup 用了多久：服务端给毫秒，这里换成秒
        if (m.key === 'note.wtSetupOk' && vars.ms) vars.s = setupSecs(Number(vars.ms) || 0);
        return <div key={m.id} className="note">{t(m.key, vars)}</div>;
      }
      if (m.kind === 'compare') return <CompareBlock key={m.id} task={task} c={m} reviewer={reviewer} notify={notify} />;
      if (m.kind === 'flow') {
        // 每次运行的开头：滚动跟随靠它判断看到的是第几次
        const c = where.starts.get(m.id);
        return c != null
          ? <div key={m.id} className="cycle-start" data-cycle={c}><FlowBlock f={m} ran={runs[c]?.ran} /></div>
          : <FlowBlock key={m.id} f={m} />;
      }
      if (m.compareId) return null;
      // 流程里的消息：包一层，带上第几次运行、第几步，点接力条、流程图时滚动到这里
      const at = where.steps.get(m.id);
      if (at) {
        return (
          // 没有用户消息开头的单个 agent 对话：从它的第一条消息开始（滚动跟随靠它判断看到的是第几次）
          <div key={m.id} className={`step-msg${where.starts.get(m.id) === at.c ? ' cycle-start' : ''}`} data-cycle={at.c} data-step={at.s} data-mid={m.id}>
            <AgentBlock task={task} m={m} notify={notify} />
          </div>
        );
      }
      return <AgentBlock key={m.id} task={task} m={m} notify={notify} />;
    });
  }

  return (
    <PreviewContext.Provider value={preview}>
    {/* 侧边栏里没有 agent 图：那个对话框是按宽窗口做的 */}
    <AgentMapContext.Provider value={task && !side ? openMap : null}>
    <div className={`main${panelVisible ? ' panel-open' : ''}`} ref={mainRef} style={{ ['--panel-w' as any]: `${panelPx}px` }}>
      <div className="chat-col">
        <div className="task-head drag">
          {headStart}
          {headStart ? (
            task?.worktree ? <WorktreeChip task={task} notify={notify} onDelete={deleteTask} /> : null
          ) : task ? (
            <div className="crumb">
              {crumb}
              {crumb && <span className="crumb-sep" aria-hidden="true">/</span>}
              <h1 className="crumb-title">{task.title || t('task.untitled')}</h1>
              {task.worktree && <WorktreeChip task={task} notify={notify} onDelete={deleteTask} />}
            </div>
          ) : <span className="head-home">{t('home.newTask')}</span>}
          {!headStart && <div className="head-agents no-drag">{involved.map((a) => <span key={a} title={agentName(a)}><AgentIcon agent={a} size={18} /></span>)}</div>}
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
                  {desktop && !sshHostOf(task.agentCwd) && (
                    <button type="button" role="menuitem" tabIndex={-1} className="menu-row" data-label={t('task.openFolder')}
                      onClick={() => { setMenu(false); void desktop?.openPath(workLocal(task)); }}>
                      <Icon name="folder" size={16} /><span className="label">{t('task.openFolder')}</span>
                    </button>
                  )}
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
                    onClick={() => { setMenu(false); deleteTask(); }}>
                    <Icon name="trash" size={16} /><span className="label">{t('task.delete')}</span>
                  </button>
                </TaskMenu>
              )}
            </span>
          )}
          {/* 改动数（+N −M）：点开源代码管理，再点收起；没有改动、不是仓库、还没读到时是分支图标 */}
          {task && !side && changesBtn}
          {termOwner && (
            <button type="button" className="icon-btn no-drag" aria-label={t('term.toggle')} title={keyTip(t('term.toggle'), termKey)} aria-pressed={termVisible}
              onClick={() => (termVisible ? hideTerminal(false) : openTerminal())}>
              <Icon name="terminal" size={17} />
            </button>
          )}
          {task && !side && (
            <button type="button" className="icon-btn no-drag head-panel-only" aria-label={t('task.togglePanel')} title={keyTip(t('task.togglePanel'), panelKey)} aria-pressed={panelVisible}
              onClick={togglePanel}>
              <Icon name="panel" size={17} />
            </button>
          )}
          {/* 新任务页：右侧面板里只有网页和终端，按钮就叫“浏览器” */}
          {homeOn && !side && (
            <button type="button" className="icon-btn no-drag head-panel-only" aria-label={t('home.browser')} title={keyTip(t('home.browser'), panelKey)} aria-pressed={browserOpen}
              onClick={toggleBrowser}>
              <Icon name="globe" size={17} />
            </button>
          )}
          <span className="titlebar-space" />
        </div>
        {/* 对话和终端：终端停在对话下面或右边，只占中间这一列（不压到右侧面板下面），标题栏横跨两者 */}
        <div className="task-body">
        <div className="task-convo">
        <div className="chat" ref={chatRef} tabIndex={-1}
          onScroll={(e) => { const el = e.currentTarget; stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80; }}>
          {runs.length > 0 && task && task.messages.length > 0 && (
            <FlowNav runs={runs} task={task} chatRef={chatRef} stick={stick} dock={flowDockOf(state.settings)} edge={edgeStyleOf(state.settings)} customRoles={state.settings.customRoles} />
          )}
          <div className="chat-inner">{body}</div>
        </div>
        {preparing && (
          <div className="wt-preparing" role="status" aria-live="polite">
            <span className="pc-spin" aria-hidden="true" /><span>{t('wt.preparing')}</span><span className="muted">{t('wt.preparingHint')}</span>
          </div>
        )}
        <Composer state={state} task={task} projectPath={projectPath} busyAgents={busyAgents} onSend={onSend} onCompare={onCompare}
          activeFlow={activeFlow} setActiveFlow={setActiveFlow} followFlow={followFlow} onOpenCanvas={onOpenCanvas}
          ensureTask={ensureTask} canAttach={!!task || (!!projectPath && !opening)} onErr={onErr} onOpenFile={task ? openFile : undefined} draft={draft}
          onDesign={onDesign} autoSend={autoSend} onAutoSent={onAutoSent} run={liveRun} onChoice={(c) => { choice.current = c; }} />
        {switchGuard.dialog}
        </div>
        {termShown && termOwner && <ResizeHandle axis="y" side="bottom" width={termH} setWidth={setTermH} label={t('term.resize')} onEnd={() => terminals.refit(termOwner)} />}
        {termShown && termOwner && <TerminalDock key={termOwner} taskId={termOwner} dock="bottom" size={termH} canMove={!narrow} onHide={hideTerminal} onDock={moveTerm} />}
        </div>
      </div>
      {panelVisible && <ResizeHandle width={Math.min(panelW, panelCap)} setWidth={setPanelClamped} side="right" label={t('panel.resize')} />}
      {panelShown && task && (
        <SidePanel task={task} tabs={panel.tabs} active={panel.active} setTabs={panel.setTabs} updateTab={panel.updateTab} setActive={panel.setActive}
          refreshKey={refreshKey} onClose={() => panel.setOpen(false)} tree={panel.tree} setTree={panel.setTree}
          gitAi={state.settings.gitAiCommit === true} projectPath={projectPath} openTerminal={openTerminal} pins={pins} togglePin={togglePin}
          terminal={panelTerm} feed={changes.feed} />
      )}
      {panelShown && !task && homeOn && (
        <HomePanel tabs={panel.tabs} active={panel.active} setTabs={panel.setTabs} updateTab={panel.updateTab} setActive={panel.setActive}
          onClose={() => panel.setOpen(false)} terminal={panelTerm} openTerminal={homeTerm ? openTerminal : undefined} />
      )}
    </div>
    {task && mapFor && mapFor.task === task.id && (
      <AgentMapDialog key={`${mapFor.message}:${mapFor.node ?? ''}`} task={task} messageId={mapFor.message} initialNode={mapFor.node} onClose={() => setMapFor(null)} onJumpMessage={jumpToMessage} />
    )}
    </AgentMapContext.Provider>
    </PreviewContext.Provider>
  );
}
