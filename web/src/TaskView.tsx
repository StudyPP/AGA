// 任务页：顶栏、对话、输入框，以及右侧面板。
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject, type ReactNode, type RefObject } from 'react';
import type { AgentId, AgentMessage, AppState, EdgeStyle, Flow, FlowMessage, Task } from '../../shared/types.ts';
import { AGENT_ID_RE } from '../../shared/types.ts';
import { api } from './api.ts';
import { Composer, type ComposerRun, type SendPlan } from './Composer.tsx';
import { useT } from './i18n.ts';
import { FileTile } from './Files.tsx';
import { AgentBlock, CompareBlock, FlowBlock, useErr, type Notify } from './Messages.tsx';
import { changesTab, fileTab, newTab, SidePanel, type PanelTab } from './SidePanel.tsx';
import { AgentIcon, Icon, PreviewContext, ResizeHandle, agentName, copyText, useMenuNav, useWidth } from './ui.tsx';
import { LogoMark } from './Logo.tsx';
import { RelayRail, railProgress, roundsOf, type RailRound, type RailStatus } from './RelayRail.tsx';
import { effortLabel } from './ModelMenu.tsx';
import { edgeStyleOf, flowName, flowSentence, loopLimit, prettyModel, stagesOf } from '../../shared/flow.ts';
import { FlowColumn } from './FlowColumn.tsx';
import { useShortcut, useShortcutLabel } from './hotkeys.tsx';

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

/** 从任务消息里算出最近一次流程运行的状态：每一步在跑 / 完成 / 失败 / 等回答；回到前面时后面的步骤重新算 */
function flowRun(task: Task): FlowRun | null {
  const all = task.messages;
  let fi = -1;
  for (let i = all.length - 1; i >= 0; i--) if (all[i].kind === 'flow') { fi = i; break; }
  if (fi < 0) return null;
  const flow = all[fi] as FlowMessage;
  if (!flow.steps.length) return null;
  // 新版服务端给流程标了 live、给每条消息标了 flowId：只认这次运行的消息；旧数据按位置猜
  const stamped = flow.live != null;
  const stages = stagesOf(flow.steps);
  const stageOf = (i: number) => stages.findIndex((g) => i >= g.start && i < g.start + g.steps.length);
  // 只有一步的流程：服务端不给消息标第几步，按第 0 步算
  const single = flow.steps.length === 1;
  const after = all.slice(fi + 1);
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
  let newer = false;
  for (const m of after) {
    if (m.kind === 'user') { if (!answers.has(m.text)) stray = true; continue; }
    if (m.kind !== 'agent' || m.compareId) continue;
    const fid = m.flowId;
    if (stamped ? fid !== flow.id : fid ? fid !== flow.id : stray) {
      // 流程之后又发了别的（比如普通的“做 + 审”）：这些消息不属于这个流程；没标运行的（再审一次等）只是不算进来
      if (fid || (!stamped && m.step != null)) newer = true;
      continue;
    }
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
  // 最新的一次运行不是这个流程：不再显示它的接力条
  if (newer) return null;
  const status: Record<number, RailStatus> = {};
  flow.steps.forEach((_, i) => {
    let list = msgs[i];
    if (!list?.length) {
      // 回到并行段时只重跑了选中的分支：同组里已经有这一轮的消息，就沿用其它成员上一轮的结果
      const g = stages[stageOf(i)];
      const reentered = g.steps.some((_, j) => msgs[g.start + j]?.length);
      if (reentered && prior[i]?.length) list = prior[i];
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
  const paused = task.paused ? all.find((m) => m.id === task.paused!.messageId) : undefined;
  const ps = paused ? mine.get(paused.id) : undefined;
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

/** 悬停小卡片的宽度（和 home.css 里 .rail-card 一致）、.rail-inner 左右内边距 */
const CARD_W = 240;
const RAIL_PAD = 24;

/** 流程导航：滚动跟随当前那一步、点击跳到某一步（闪一下）、[ / ] 上一步 / 下一步。接力条和竖向流程图共用一份 */
interface StepNav { current: number | undefined; jump: (i: number) => void; scrolled: boolean }

function useStepNav(run: FlowRun, task: Task, chatRef: RefObject<HTMLDivElement>, stick: MutableRefObject<boolean>, railShown: boolean): StepNav {
  const steps = run.flow.steps;
  const [current, setCurrent] = useState<number | undefined>(undefined);
  const [scrolled, setScrolled] = useState(false);

  // 这一步这一轮的第一条消息（在等回答时是提问的那条）
  const target = (i: number): HTMLElement | null => {
    const chat = chatRef.current;
    if (!chat) return null;
    const id = run.waiting === i && task.paused ? task.paused.messageId : run.msgs[i]?.[0]?.id;
    return id ? chat.querySelector<HTMLElement>(`.step-msg[data-mid="${id}"]`) : null;
  };
  const jump = (i: number) => {
    const el = target(i);
    if (!el) return;
    stick.current = false;
    el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    // 这一步的消息左边短暂出现一条竖线
    const ids = new Set((run.msgs[i] ?? []).map((m) => m.id));
    chatRef.current?.querySelectorAll<HTMLElement>('.step-msg').forEach((x) => {
      if (!ids.has(x.dataset.mid ?? '')) return;
      x.classList.remove('flash');
      void x.offsetWidth;
      x.classList.add('flash');
      window.setTimeout(() => x.classList.remove('flash'), 1300);
    });
    setCurrent(i);
  };

  // 滚动跟随：视口顶部（有接力条时在它下面）所在的那一步。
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
      const top = chat.getBoundingClientRect().top + offset.current;
      let cur: number | undefined;
      chat.querySelectorAll<HTMLElement>('.step-msg').forEach((x) => {
        if (x.getBoundingClientRect().top <= top) cur = Number(x.dataset.step);
      });
      setCurrent(cur);
    };
    const on = () => { if (!raf) raf = requestAnimationFrame(spy); };
    spy();
    chat.addEventListener('scroll', on, { passive: true });
    return () => { chat.removeEventListener('scroll', on); cancelAnimationFrame(raf); };
  }, [run.flow.id, railShown]);

  // 上一步 / 下一步（默认 [ 和 ]，设置里可以改）：焦点在对话里，或者哪里都不在时
  const stepKey = (dir: 1 | -1) => {
    const chat = chatRef.current;
    const a = document.activeElement;
    if (!chat || (a && a !== document.body && !chat.contains(a))) return false;
    const have = steps.map((_, i) => i).filter((i) => run.msgs[i]?.length);
    const cur = current ?? -1;
    const next = dir > 0 ? have.find((i) => i > cur) : [...have].reverse().find((i) => i < cur);
    if (next == null) return false;
    jump(next);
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

/** 流程运行时对话旁边的导航：顶部接力条（可关）和左边的竖向流程图（可关、窗口够宽才显示），共用滚动跟随和跳转 */
function FlowNav({ run, task, chatRef, stick, rail, column, edge }: {
  run: FlowRun; task: Task; chatRef: RefObject<HTMLDivElement>; stick: MutableRefObject<boolean>; rail: boolean; column: boolean; edge: EdgeStyle;
}) {
  const { lang } = useT();
  const nav = useStepNav(run, task, chatRef, stick, rail);
  useTick(run.end == null && run.waiting == null);
  const { ended, round } = runRound(run);
  const elapsed = fmtElapsed((run.end ?? Date.now()) - run.start);
  const f = run.flow;
  return (
    <>
      {rail && <TranscriptRail run={run} nav={nav} ended={ended} round={round} elapsed={elapsed} />}
      {column && (
        <FlowColumn chatRef={chatRef} below={rail ? RAIL_H : 0} name={f.name || flowName(f.steps, f.maxLoops, lang)} steps={f.steps} maxLoops={f.maxLoops}
          status={run.status} round={round} ended={ended} current={nav.current} canJump={(i) => !!run.msgs[i]?.length} onJump={nav.jump}
          elapsed={elapsed} waiting={run.waiting != null} edge={edge} />
      )}
    </>
  );
}

/** 接力条高度（和 home.css 里 .rail-bar 一致） */
const RAIL_H = 40;

function TranscriptRail({ run, nav, ended, round, elapsed }: {
  run: FlowRun; nav: StepNav; ended: boolean; round: RailRound | undefined; elapsed: string;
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

  return (
    <div className={`rail-bar${scrolled ? ' scrolled' : ''}`}>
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
        <div ref={track} className={`rail-track${over ? ' over' : ''}${shift > 0 ? ' shifted' : ''}`} style={{ ['--shift' as any]: `${shift}px` }}>
          {/* 换了一次运行就重新挂载，上一次的交接状态不会带过来 */}
          <RelayRail key={run.flow.id} steps={steps} mode={compact ? 'strip' : 'transcript'} className="relay-transcript" status={run.status} round={round} current={current} maxLoops={run.flow.maxLoops}
            ended={ended} onStep={jump} />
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

export function TaskView({ state, task, projectPath, isGit, onCreated, notify, hero, crumb, activeFlow, setActiveFlow, onOpenCanvas, onDesign, autoSend, onAutoSent }: {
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
  const panel = usePanel();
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

  // 流程运行：对话顶部的接力条
  const run = useMemo(() => (task ? flowRun(task) : null), [task?.messages, task?.paused]);
  // 还在跑（或在等回答）的流程：输入框上方的流程条和流程图跟着它走，状态和对话顶部的接力条同一来源
  const lang = state.settings.lang;
  const liveRun = useMemo((): ComposerRun | null => {
    if (!run || (run.end != null && run.waiting == null)) return null;
    const f = run.flow;
    const round = loopRound(run);
    return {
      id: f.id, name: f.name || flowName(f.steps, f.maxLoops, lang), steps: f.steps, maxLoops: f.maxLoops, status: run.status,
      ...(round ? { round } : {}),
    };
  }, [run, lang]);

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
      // 这次流程里的消息：包一层，带上第几步，接力条点击时滚动到这里
      const si = run?.mine.get(m.id);
      if (si != null) {
        return (
          <div key={m.id} className="step-msg" data-step={si} data-mid={m.id}>
            <AgentBlock task={task} m={m} notify={notify} />
          </div>
        );
      }
      return <AgentBlock key={m.id} task={task} m={m} notify={notify} />;
    });
  }

  const panelShown = !!task && panel.open && (panel.tabs.length > 0 || panel.tree);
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
                    onClick={() => { setMenu(false); if (confirm(t('task.deleteConfirm'))) api.deleteTask(task.id).then(() => onCreated('')).catch(onErr); }}>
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
            <button type="button" className="icon-btn no-drag" aria-label={t('task.changes')} title={keyTip(t('task.changes'), changesKey)} onClick={showChanges}>
              <Icon name="diff" size={17} />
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
        <div className="chat" ref={chatRef} tabIndex={-1}
          onScroll={(e) => { const el = e.currentTarget; stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80; }}>
          {run && task && task.messages.length > 0 && (state.settings.railTop !== false || state.settings.flowColumn !== false) && (
            <FlowNav run={run} task={task} chatRef={chatRef} stick={stick} rail={state.settings.railTop !== false}
              column={state.settings.flowColumn !== false} edge={edgeStyleOf(state.settings)} />
          )}
          <div className="chat-inner">{body}</div>
        </div>
        <Composer state={state} task={task} busyAgents={busyAgents} onSend={onSend} onCompare={onCompare}
          activeFlow={activeFlow} setActiveFlow={setActiveFlow} onOpenCanvas={onOpenCanvas}
          ensureTask={ensureTask} canAttach={!!task || !!projectPath} onErr={onErr} onOpenFile={task ? openFile : undefined} draft={draft}
          onDesign={onDesign} autoSend={autoSend} onAutoSent={onAutoSent} run={liveRun} />
      </div>
      {panelShown && task && <ResizeHandle width={Math.min(panelW, panelCap)} setWidth={setPanelClamped} side="right" label={t('panel.resize')} />}
      {panelShown && task && (
        <SidePanel task={task} tabs={panel.tabs} active={panel.active} setTabs={panel.setTabs} setActive={panel.setActive}
          refreshKey={refreshKey} isGit={isGit} onClose={() => panel.setOpen(false)} tree={panel.tree} setTree={panel.setTree} />
      )}
    </div>
    </PreviewContext.Provider>
  );
}
