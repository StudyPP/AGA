// 接力条（Relay rail）：把流程画成一排步骤小标签；只有工作真的从一个 agent 交给下一个时，才有一个小点（接力棒）沿连线跑过去。
// 三处共用：输入框上方的流程条（strip，紧凑）、对话顶部（transcript，运行中实时更新）、画布左上角（canvas，带角色圆点）。
// 纯展示：状态由调用方从消息里算出来传进来，这里不改编排逻辑。
import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { loopLimit, stagesOf } from '../../shared/flow.ts';
import { findKind, kindColor } from '../../shared/roles.ts';
import { kindStyle } from './rolePalettes.ts';
import type { FlowStep, RoleKind } from '../../shared/types.ts';
import { useT } from './i18n.ts';
import { AgentIcon, Icon, agentName } from './ui.tsx';
import { useModelName } from './modelNames.tsx';
import './relay.css';
import { motionReduced } from './motion.ts';

/** 每一步的运行状态 */
export type RailStatus = 'pending' | 'running' | 'done' | 'failed' | 'stopped' | 'waiting';
export type RailMode = 'strip' | 'transcript' | 'canvas';
export interface RailRound {
  current: number; max: number;
  /** 每条循环自己的轮数（键 = 带回边的那一步的下标）；没有的用上面的 */
  by?: Record<number, { current: number; max: number }>;
}

/** 第 i 步那条循环的轮数：有单独的用单独的，否则用总的 */
export function roundAt(round: RailRound | undefined, i: number): { current: number; max: number } | undefined {
  return round?.by?.[i] ?? round;
}

/** 自定义角色（设置里加的）：小标签显示自定义角色名，由 App 提供 */
export const CustomRolesContext = createContext<RoleKind[]>([]);

/** 最多回到前面几次 → 一共最多跑几轮（预演和真实运行用同一个算法） */
export function roundsOf(maxLoops?: number): number {
  return Math.max(0, maxLoops ?? 2) + 1;
}

// 跟设置里的“减少动画”走（开 / 关能覆盖系统）
const reducedMotion = motionReduced;

/** 已完成的步骤占多少（0–1），给对话顶部的进度细线用 */
export function railProgress(steps: FlowStep[], status?: Record<number, RailStatus>): number {
  if (!steps.length || !status) return 0;
  return steps.filter((_, i) => status[i] === 'done').length / steps.length;
}

/** 一段（单步或并行组）的状态：有在跑的算在跑；全部完成才算完成 */
function stageStatus(start: number, n: number, status?: Record<number, RailStatus>): RailStatus | undefined {
  if (!status) return undefined;
  const all = Array.from({ length: n }, (_, j) => status[start + j] ?? 'pending');
  if (all.includes('running')) return 'running';
  if (all.includes('waiting')) return 'waiting';
  if (all.includes('failed')) return 'failed';
  if (all.includes('stopped')) return 'stopped';
  if (all.every((s) => s === 'done')) return 'done';
  return 'pending';
}

// ---------- 原子：一个步骤小标签 ----------

/** 两段之间的小箭头（14×8：10px 细线 + 3px 尖） */
export function StepArrow() {
  return (
    <svg className="step-arrow" width="14" height="8" viewBox="0 0 14 8" aria-hidden="true">
      <path d="M1 4h11M9.5 1.5L12 4 9.5 6.5" fill="none" stroke="currentColor" strokeWidth="1" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/** 循环轮数：数字变化时像里程表一样滚动 */
function Odometer({ value }: { value: number }) {
  const [prev, setPrev] = useState<number | null>(null);
  const last = useRef(value);
  useEffect(() => {
    if (last.current === value) return;
    setPrev(last.current);
    last.current = value;
    const id = window.setTimeout(() => setPrev(null), 160);
    return () => window.clearTimeout(id);
  }, [value]);
  return (
    <span className="odo">
      {prev != null && <span key={`o${prev}`} className="odo-out">{prev}</span>}
      <span key={`i${value}`} className={prev != null ? 'odo-in' : undefined}>{value}</span>
    </span>
  );
}

export interface StepPillProps {
  step: FlowStep;
  /** 步骤下标（从 0 开始） */
  index: number;
  compact?: boolean;
  /** 角色前的 6px 圆点（只在画布的接力条里用） */
  dot?: boolean;
  status?: RailStatus;
  /** 这一步跑过时实际用的模型（选“默认”时写它） */
  ran?: string;
  current?: boolean;
  /** 运行中的循环轮数（有循环的那一步显示 2/3） */
  round?: RailRound;
  maxLoops?: number;
  onClick?: () => void;
  /** 双击：打开这一步的 agent 地图 */
  onDoubleClick?: () => void;
  /** 环在合拢（刚完成） */
  closing?: boolean;
}

/** 一个步骤小标签：26px 胶囊，16px 图标离左端 5px；[图标] 模型 · 角色 | 标记 */
export function StepPill({ step: s, index, compact, dot, status, ran, current, round, maxLoops, onClick, onDoubleClick, closing }: StepPillProps) {
  const { t, lang } = useT();
  const custom = useContext(CustomRolesContext);
  const role = findKind(s.kind, lang, custom)?.name ?? t(`step.${s.role}`);
  const who = agentName(s.agent) ?? s.agent;
  const mn = useModelName()(s.agent, s.model, ran);
  const model = mn.name ?? who;
  const state = status ? t(`rail.state.${status}`) : '';
  const label = t('rail.stop', { n: index + 1, agent: who, role, state }).replace(/[,，]\s*$/, '');
  const title = `${who}${mn.name ? ` · ${mn.name}` : ''}${mn.isDefault ? ` · ${t('model.default')}` : ''}${s.effort ? ` · ${s.effort}` : ''}`;
  const loopTip = s.loopTo != null ? t('loop.tip', { n: s.loopTo + 1, max: round ? round.max - 1 : loopLimit(s, maxLoops ?? 2) }) : '';
  const marks = s.loopTo != null || s.goal || s.fast || s.ultracode;
  const cls = `step-pill ${s.role}${status ? ` is-${status}` : ''}${current ? ' current' : ''}`;
  // 自定义分工有自己的颜色时，小标签和圆点用它
  const kc = kindStyle(kindColor(s.kind, s.role, custom));
  const body: ReactNode = (
    <>
      <span className="logo">
        <AgentIcon agent={s.agent} size={16} />
      </span>
      {!compact && <span className="model">{model}</span>}
      {!compact && !dot && <span className="sep-dot" aria-hidden="true">·</span>}
      {dot && <span className={`dot ${s.role}`} aria-hidden="true" />}
      <span className="role-name">{role}</span>
      {marks && (
        <span className="marks">
          {s.loopTo != null && (
            <span className="mark" title={loopTip}>
              <Icon name="loop" size={12} stroke={1.5} />
              {round ? <span className="num"><Odometer value={round.current} />/{round.max}</span> : <span className="num">{s.loopTo + 1}</span>}
            </span>
          )}
          {s.goal && <Icon name="target" size={12} stroke={1.5} />}
          {s.fast && <Icon name="boltFill" size={11} className="mark-fast" />}
          {s.ultracode && <span className="mark" title={t('flows.ctx.ultracode')}><Icon name="orchestrate" size={12} stroke={1.5} className="mark-fast" /></span>}
        </span>
      )}
      {/* 状态位：运行中的环和完成的勾在同一处交接 */}
      {(status === 'running' || status === 'done' || closing) && (
        <span className="pill-stat" aria-hidden="true">
          {(status === 'running' || closing) && <span className={`relay-ring${closing ? ' closing' : ''}`} />}
          {status === 'done' && <Icon name="check" size={10} stroke={2.2} className="pill-done" />}
        </span>
      )}
      {/* 失败红点、等回答黄点；停下的和失败一样放一个点，但是灰的 */}
      {(status === 'failed' || status === 'waiting' || status === 'stopped') && (
        <span className={`dot ${status === 'failed' ? 'err' : status === 'waiting' ? 'warn' : 'stopped'} pill-flag`} aria-hidden="true" />
      )}
    </>
  );
  // 能点（或在等回答）时是按钮，否则只是标签
  return onClick || status === 'waiting'
    ? (
      <button type="button" className={cls} style={kc} title={onDoubleClick ? `${title}\n${t('amap.dblHint')}` : title} aria-label={label} onClick={onClick} onDoubleClick={onDoubleClick}
        data-map-step={onDoubleClick ? index : undefined} aria-keyshortcuts={onDoubleClick ? 'Shift+Enter' : undefined}
        // Shift+Enter：和双击一样打开 agent 地图（键盘用）
        onKeyDown={onDoubleClick ? (e) => { if (e.key === 'Enter' && e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey) { e.preventDefault(); onDoubleClick(); } } : undefined}>{body}</button>
    )
    : <span className={cls} style={kc} title={title} aria-label={status ? label : undefined}>{body}</span>;
}

// ---------- 接力条 ----------

export interface RelayRailProps {
  steps: FlowStep[];
  mode: RailMode;
  /** 每一步（按下标）的状态；不传 = 静态（还没运行） */
  status?: Record<number, RailStatus>;
  /** 跑过的步骤实际用的模型（按下标）：选“默认”的步骤写当时用的，不随后来改的设置变 */
  ran?: Record<number, string>;
  /** 循环轮数：第几轮 / 最多几轮 */
  round?: RailRound;
  /** 当前高亮的步骤（滚动跟随、画布里选中的节点） */
  current?: number;
  onStep?: (i: number) => void;
  /** 双击一步：打开它的 agent 地图 */
  onStepMap?: (i: number) => void;
  /** 这一步有没有地图可开：没有时不能双击、也不提示 Shift+Enter（不传时都算有） */
  canMap?: (i: number) => boolean;
  /** 流程最多循环几次（提示文字用） */
  maxLoops?: number;
  /** 这次运行已经结束：不再画循环弧 */
  ended?: boolean;
  /** 预演：不真的运行，接力棒按真实的节奏跑一遍（每步停 350ms，循环走一次）；Esc 停止 */
  preview?: boolean;
  /** 预演到哪一步（画布高亮对应节点）；结束时为 null */
  onPreviewStep?: (i: number | null) => void;
  /** 预演中每一步的状态（并行时画布可以同时高亮几个节点） */
  onPreviewStatus?: (s: Record<number, RailStatus> | null) => void;
  onPreviewEnd?: () => void;
  className?: string;
  renderPillWrap?: never;
}

interface Geo { l: number; r: number; top: number; cy: number; cx: number; hidden?: boolean }
interface Baton { id: number; d: string; loop: boolean }

const DWELL = 350;
const HANDOFF = 600; // 120ms 出发 + 480ms 路程
const LOOPBACK = 760; // 120ms + 640ms

/** 循环弧：从 a 的顶上弯回 b 的顶上，最高处比小标签顶高约 7.5px（对话顶部的接力条上方只有 10px） */
function arcPath(a: Geo, b: Geo): string {
  const c = Math.min(a.top, b.top) - 10;
  return `M ${a.cx} ${a.top} C ${a.cx} ${c}, ${b.cx} ${c}, ${b.cx} ${b.top}`;
}

/**
 * 接力条。class：.relay .relay-{mode}，里面是 .step-pills（strip 模式加 .compact），连线画在 .relay-svg 里，接力棒是 .baton。
 * .step-pills 是 role="list"，每一步是 listitem；交接时用 aria-live 播报（排队，最多 2 秒一条）。
 */
export function RelayRail({ steps, mode, status, ran, round, current, onStep, onStepMap, canMap, maxLoops, ended, preview, onPreviewStep, onPreviewStatus, onPreviewEnd, className }: RelayRailProps) {
  const { t } = useT();
  const stages = useMemo(() => stagesOf(steps), [steps]);
  // 预演只在顺序、分组、循环变了时重来（拖动节点、改模型不打断）
  const sig = steps.map((s) => `${s.nodeId}:${s.group ?? ''}:${s.loopTo ?? ''}:${s.loopMax ?? ''}`).join('|');
  const stagesRef = useRef(stages);
  stagesRef.current = stages;
  const root = useRef<HTMLDivElement>(null);
  const stageEls = useRef<(HTMLElement | null)[]>([]);
  const [geo, setGeo] = useState<{ g: Geo[]; w: number; h: number } | null>(null);
  // 第一次渲染后才播放“完成”的勾动画（打开一个已完成的任务时不闪一下）
  const [settled, setSettled] = useState(false);
  useEffect(() => { const id = window.setTimeout(() => setSettled(true), 50); return () => window.clearTimeout(id); }, []);

  // ----- 预演：内部模拟一份状态 -----
  const [pv, setPv] = useState<{ status: Record<number, RailStatus>; round?: RailRound } | null>(null);
  const cbs = useRef({ onPreviewStep, onPreviewStatus, onPreviewEnd });
  cbs.current = { onPreviewStep, onPreviewStatus, onPreviewEnd };
  useEffect(() => {
    const stages = stagesRef.current;
    if (!preview || !stages.length) { setPv(null); return; }
    const reduced = reducedMotion();
    const timers: number[] = [];
    const at = (ms: number, fn: () => void) => timers.push(window.setTimeout(fn, ms));
    // 走的顺序：从头到尾；碰到有循环的一段时回到目标段再走一遍（只走一次）
    const stageOfStep = (i: number) => stages.findIndex((g) => i >= g.start && i < g.start + g.steps.length);
    // 演示第一条能回头的循环（次数 0 的不算）
    const canLoop = (s: FlowStep) => s.loopTo != null && loopLimit(s, maxLoops ?? 2) > 0;
    const loopAt = stages.findIndex((g) => g.steps.some(canLoop));
    const loopStep = loopAt >= 0 ? stages[loopAt].steps.find(canLoop)! : undefined;
    const loopTo = loopStep ? stageOfStep(loopStep.loopTo!) : -1;
    // 轮数和真实运行一致：这条循环最多回到前面 n 次 = 一共 n + 1 轮（n 是它自己的次数，没设用流程的）；不许回头时不演示循环
    const max = roundsOf(loopStep?.loopMax ?? maxLoops);
    const loopIdx = loopStep ? steps.indexOf(loopStep) : -1;
    // 别的循环不演示，各自显示第 1 轮
    const others: Record<number, { current: number; max: number }> = {};
    steps.forEach((s, i) => { if (s.loopTo != null && i !== loopIdx) others[i] = { current: 1, max: roundsOf(s.loopMax ?? maxLoops) }; });
    const seq: number[] = stages.map((_, k) => k);
    if (max > 1 && loopAt >= 0 && loopTo >= 0 && loopTo <= loopAt) seq.splice(loopAt + 1, 0, ...stages.slice(loopTo, loopAt + 1).map((_, j) => loopTo + j));
    const st: RailStatus[] = stages.map(() => 'pending');
    const toSteps = (): Record<number, RailStatus> => {
      const out: Record<number, RailStatus> = {};
      stages.forEach((g, k) => g.steps.forEach((_, j) => { out[g.start + j] = st[k]; }));
      return out;
    };
    let tm = 0;
    let roundNo = 1;
    let prev = -1;
    seq.forEach((k) => {
      const from = prev;
      const back = from >= 0 && k <= from;
      const wait = from < 0 || reduced ? 0 : back ? LOOPBACK : HANDOFF;
      at(tm, () => {
        if (from >= 0) st[from] = 'done';
        if (back) { for (let j = k; j < st.length; j++) st[j] = 'pending'; roundNo += 1; }
        st[k] = 'running';
        const s = toSteps();
        const cur = { current: Math.min(roundNo, max), max };
        setPv({ status: s, ...(loopAt >= 0 ? { round: { ...cur, by: { ...others, [loopIdx]: cur } } } : {}) });
        if (wait) {
          // 接力棒还在路上：目标节点先不亮（它的小标签这时也还是未开始）
          const inFlight = { ...s };
          stages[k].steps.forEach((_, j) => { inFlight[stages[k].start + j] = 'pending'; });
          cbs.current.onPreviewStatus?.(inFlight);
        } else {
          cbs.current.onPreviewStatus?.(s);
        }
      });
      at(tm + wait, () => {
        if (wait) cbs.current.onPreviewStatus?.(toSteps()); // 到 tm+wait+DWELL 之前 st 不会再变
        cbs.current.onPreviewStep?.(stages[k].start);
      });
      tm += wait + DWELL;
      prev = k;
    });
    at(tm, () => {
      st.fill('done');
      const s = toSteps();
      setPv((p) => ({ status: s, round: p?.round }));
      cbs.current.onPreviewStatus?.(s);
      cbs.current.onPreviewStep?.(null);
    });
    const end = () => {
      timers.forEach((x) => window.clearTimeout(x));
      setPv(null);
      cbs.current.onPreviewStatus?.(null);
      cbs.current.onPreviewStep?.(null);
      cbs.current.onPreviewEnd?.();
    };
    at(tm + 700, end);
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') end(); };
    document.addEventListener('keydown', onKey);
    return () => { timers.forEach((x) => window.clearTimeout(x)); document.removeEventListener('keydown', onKey); };
  }, [preview, sig, maxLoops]);

  const live = pv?.status ?? status;
  const liveRound = pv?.round ?? round;
  const stageSt = stages.map((g) => stageStatus(g.start, g.steps.length, live));
  const stKey = stageSt.join(',');

  // ----- 量位置：连线、循环弧、接力棒都按小标签的实际位置画 -----
  const measureNow = () => {
    const el = root.current;
    if (!el) return null;
    const base = el.getBoundingClientRect();
    const g = stages.map((_, k): Geo => {
      const r = stageEls.current[k]?.getBoundingClientRect();
      // 被流程条收起的段（display: none）量不到位置：不画它的连线和循环弧
      if (!r || r.width === 0) return { l: 0, r: 0, top: 0, cy: 0, cx: 0, hidden: true };
      return { l: r.left - base.left, r: r.right - base.left, top: r.top - base.top, cy: r.top - base.top + r.height / 2, cx: r.left - base.left + r.width / 2 };
    });
    return { g, w: base.width, h: base.height };
  };
  useLayoutEffect(() => {
    const el = root.current;
    if (!el) return;
    const measure = () => {
      const m = measureNow();
      if (!m) return;
      setGeo((old) => (old && old.w === m.w && old.h === m.h && JSON.stringify(old.g) === JSON.stringify(m.g) ? old : m));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    stageEls.current.forEach((s) => s && ro.observe(s));
    return () => ro.disconnect();
  }, [stages, mode, stKey]);

  // ----- 交接动画：比较上一次的状态 -----
  const prevSt = useRef<(RailStatus | undefined)[] | null>(null);
  const [arriving, setArriving] = useState<Set<number>>(new Set());
  // 正在收环的步骤（按步骤下标）：并行组里每个成员完成时各收各的
  const [closing, setClosing] = useState<Set<number>>(new Set());
  const liveKey = live ? Object.keys(live).sort((a, b) => +a - +b).map((i) => `${i}:${live[+i]}`).join(',') : '';
  const prevLive = useRef<Record<number, RailStatus> | undefined>();
  useLayoutEffect(() => {
    const prev = prevLive.current;
    prevLive.current = live;
    if (!prev || !live || reducedMotion()) return;
    const done = Object.keys(live).map(Number).filter((i) => prev[i] === 'running' && live[i] === 'done');
    if (!done.length) return;
    setClosing((c) => { const n = new Set(c); done.forEach((i) => n.add(i)); return n; });
    const id = window.setTimeout(() => setClosing((c) => { const n = new Set(c); done.forEach((i) => n.delete(i)); return n; }), 300);
    timers.current.push(id);
  }, [liveKey]);
  const [drawing, setDrawing] = useState<{ k: number; id: number } | null>(null);
  const [batons, setBatons] = useState<Baton[]>([]);
  const seq = useRef(0);
  const timers = useRef<number[]>([]);
  // 上一段完成和下一段开始可能分两次更新到达（中间服务端在算改动、开工作区，可能要好几秒）：
  // 记下最后完成的那一段，下一次有段开始时就算从它交接；中间有别的段开始过就作废
  const lastDone = useRef<number | null>(null);
  useEffect(() => () => timers.current.forEach((x) => window.clearTimeout(x)), []);
  useLayoutEffect(() => {
    const prev = prevSt.current;
    prevSt.current = stageSt;
    if (!prev || prev.length !== stageSt.length || reducedMotion()) return;
    // 交出接力棒的：上次在跑、这次不跑了（取最后一个）
    let from = -1;
    stageSt.forEach((s, k) => { if (prev[k] === 'running' && s !== 'running') from = k; });
    const to = stageSt.findIndex((s, k) => s === 'running' && prev[k] !== 'running');
    if (from >= 0 && to < 0) lastDone.current = from;
    if (from < 0 && to >= 0 && lastDone.current != null) from = lastDone.current;
    if (to >= 0) lastDone.current = null;
    if (from < 0 || to < 0 || from === to) return;
    // 现量（状态变了，小标签宽度可能也变了）
    const geoNow = measureNow();
    if (!geoNow) return;
    const a = geoNow.g[from];
    const b = geoNow.g[to];
    if (!a || !b || a.hidden || b.hidden) return;
    const loop = to < from;
    const d = loop ? arcPath(a, b) : `M ${a.r} ${a.cy} L ${b.l} ${b.cy}`;
    const n = ++seq.current;
    setBatons((bs) => [...bs, { id: n, d, loop }]);
    setArriving((s) => new Set(s).add(to));
    if (!loop && to === from + 1) setDrawing({ k: from, id: n });
    const id = window.setTimeout(() => {
      setArriving((s) => { const x = new Set(s); x.delete(to); return x; });
      setDrawing((dr) => (dr?.id === n ? null : dr));
    }, loop ? LOOPBACK : HANDOFF);
    timers.current.push(id);
  }, [stKey]);

  // ----- 播报：交接、轮数（最多 2 秒一次） -----
  // 每条带序号，换一个节点渲染：同样的话也会再读一遍
  const [say, setSay] = useState<{ text: string; n: number }>({ text: '', n: 0 });
  const lastSay = useRef(0);
  const pending = useRef<number>();
  const queue = useRef<string[]>([]);
  const announce = (msg: string) => {
    queue.current.push(msg);
    if (queue.current.length > 4) queue.current.shift(); // 积太多只留最近的
    if (pending.current != null) return;
    const flush = () => {
      const m = queue.current.shift();
      if (m == null) { pending.current = undefined; return; }
      lastSay.current = Date.now();
      setSay((p) => ({ text: m, n: p.n + 1 }));
      pending.current = window.setTimeout(flush, 2000);
    };
    pending.current = window.setTimeout(flush, Math.max(0, lastSay.current + 2000 - Date.now()));
  };
  useEffect(() => () => window.clearTimeout(pending.current), []);
  const runKey = stageSt.map((s, k) => (s === 'running' ? k : '')).join('');
  useEffect(() => {
    if (!live) return;
    const k = stageSt.indexOf('running');
    if (k < 0) return;
    const g = stages[k].steps;
    const name = (s: FlowStep) => agentName(s.agent) ?? s.agent;
    if (g.every((s) => s.role === g[0].role)) {
      announce(t(`rail.live.${g[0].role}`, { agent: [...new Set(g.map(name))].join(t('rail.and')) }));
    } else {
      announce(g.map((s) => t(`rail.live.${s.role}`, { agent: name(s) })).join('; '));
    }
  }, [runKey]);
  useEffect(() => { if (liveRound && liveRound.current > 1) announce(t('rail.round', { n: liveRound.current, max: liveRound.max })); }, [liveRound?.current]);

  const shown = (k: number): RailStatus | undefined => (arriving.has(k) ? 'pending' : stageSt[k]);
  const stepShown = (i: number, k: number): RailStatus | undefined => (arriving.has(k) ? 'pending' : live?.[i] ?? (live ? 'pending' : undefined));
  const compact = mode === 'strip';
  const runtime = !!live;
  // 循环弧只在还可能回头时画：运行结束（预演时不算）或轮数用完就不画
  // 每条循环按自己的轮数算
  const armedLoop = runtime && (!!pv || !ended);
  const loopArcs = armedLoop && geo
    ? stages.flatMap((g, k) => g.steps.map((s, j) => ({ s, i: g.start + j })).filter((x) => x.s.loopTo != null).slice(0, 1).map(({ s, i }) => {
      const r = roundAt(liveRound, i);
      if (r && r.current >= r.max) return null;
      const to = stages.findIndex((x) => s.loopTo! >= x.start && s.loopTo! < x.start + x.steps.length);
      if (to < 0 || to > k || geo.g[k]?.hidden || geo.g[to]?.hidden) return null;
      return arcPath(geo.g[k], geo.g[to]);
    })).filter((x): x is string => !!x)
    : [];

  const pill = (s: FlowStep, i: number, k: number, j = 0) => {
    // 渲染时 prevLive 还是上一次的状态：这一刻刚从运行变成完成
    const justDone = prevLive.current?.[i] === 'running' && live?.[i] === 'done' && !reducedMotion();
    return (
      <span key={i} role="listitem" className="relay-stop" style={{ ['--i' as any]: j }}>
        <StepPill step={s} index={i} compact={compact} dot={mode === 'canvas'} status={stepShown(i, k)} ran={ran?.[i]} current={current === i}
          round={runtime && s.loopTo != null ? roundAt(liveRound, i) : undefined} maxLoops={maxLoops}
          closing={(closing.has(i) || justDone) && live?.[i] === 'done'} onClick={onStep ? () => onStep(i) : undefined}
          onDoubleClick={onStepMap && (canMap?.(i) ?? true) ? () => onStepMap(i) : undefined} />
      </span>
    );
  };

  return (
    <div ref={root}
      className={`relay relay-${mode}${runtime ? ' is-live' : ''}${pv ? ' is-preview' : ''}${settled ? ' is-settled' : ''}${className ? ` ${className}` : ''}`}>
      {runtime && geo && (
        <svg className="relay-svg" width={geo.w} height={geo.h} aria-hidden="true">
          {stages.slice(0, -1).map((_, k) => {
            const a = geo.g[k]; const b = geo.g[k + 1];
            if (!a || !b || a.hidden || b.hidden) return null;
            const len = Math.max(0, b.l - a.r);
            const on = shown(k) === 'done' && !(drawing && drawing.k === k);
            return (
              <g key={k}>
                <line className="conn" x1={a.r} y1={a.cy} x2={b.l} y2={b.cy} />
                {on && <line className="conn on" x1={a.r} y1={a.cy} x2={b.l} y2={b.cy} />}
                {drawing?.k === k && <line key={drawing.id} className="conn on draw" x1={a.r} y1={a.cy} x2={b.l} y2={b.cy} style={{ ['--len' as any]: len }} strokeDasharray={len} />}
              </g>
            );
          })}
          {loopArcs.map((d, n) => <path key={n} className="loop-arc" d={d} />)}
        </svg>
      )}
      <div role="list" aria-label={t('rail.label')} className={`step-pills${compact ? ' compact' : ''}`}>
        {stages.map((g, k) => (
          <span key={g.start} className="relay-stage">
            {k > 0 && (runtime ? <span className="relay-gap" aria-hidden="true" /> : <StepArrow />)}
            {g.steps.length > 1 ? (
              <span ref={(el) => { stageEls.current[k] = el; }} className={`step-par${shown(k) ? ` is-${shown(k)}` : ''}`} title={t('flows.parallel')}>
                {g.steps.map((s, j) => pill(s, g.start + j, k, j))}
                <span className="par-n"><span aria-hidden="true">×{g.steps.length}</span><span className="sr-only">{t('rail.parallel', { n: g.steps.length })}</span></span>
              </span>
            ) : (
              <span ref={(el) => { stageEls.current[k] = el; }} className="relay-one">{pill(g.steps[0], g.start, k)}</span>
            )}
          </span>
        ))}
      </div>
      {batons.map((b) => (
        <div key={b.id} className={`baton${b.loop ? ' loop' : ''}`} style={{ offsetPath: `path('${b.d}')` } as any}
          onAnimationEnd={(e) => { if (e.animationName === 'baton-absorb') setBatons((bs) => bs.filter((x) => x.id !== b.id)); }} />
      ))}
      <span className="sr-only" aria-live="polite">{say.text && <span key={say.n}>{say.text}</span>}</span>
    </div>
  );
}
