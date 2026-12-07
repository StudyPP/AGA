// 任务页左边空白处的竖向流程图：一段一行从上往下，并行的几步在一行里左右并排（×N），连线都是竖向的，循环画成右侧的虚线回线。
// 运行时标出每一步的状态和当前看到的那一步，点一步跳到它的消息。窗口不够宽时不显示。
import { useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as PtrEvent, type RefObject } from 'react';
import { loopLimit, maxLoopOf, prettyModel, roundedPolyline, stagesOf } from '../../shared/flow.ts';
import { findKind, kindColor } from '../../shared/roles.ts';
import { kindStyle } from './rolePalettes.ts';
import type { EdgeStyle, FlowStep } from '../../shared/types.ts';
import { useT } from './i18n.ts';
import { CustomRolesContext, roundAt, type RailRound, type RailStatus } from './RelayRail.tsx';
import { AgentIcon, Icon, agentName } from './ui.tsx';
import { effortLabel } from './ModelMenu.tsx';
import { motionReduced } from './motion.ts';
import './flowmini.css';
import './flowcol.css';

/** 对话内容的最大宽度（和 styles.css 里 .chat-inner 一致） */
export const CHAT_W = 780;
/** 左栏最小留白（和 flowcol.css 的对话内边距一致） */
const MIN_GUTTER = 244;
const MIN_CHAT = 504;
export const columnFits = (chatW: number) => chatW >= MIN_GUTTER + MIN_CHAT;
export const columnGutter = (chatW: number) => Math.max(MIN_GUTTER, (chatW - CHAT_W) / 2);
/** 流程图的宽度（左边空白减去两边留白） */
export const columnWidth = (chatW: number) => Math.min(MAX_COL, Math.floor(columnGutter(chatW) - 28));
/** 拖到对话内容最上面这么高的范围里、或者往上拉过顶这么多，就是要停靠到顶部 */
const DOCK_ZONE_H = 56;
const DOCK_PULL = 36;
/** 画布比这窄时收紧节点内边距、不显示推理强度 */
const TIGHT_W = 200;
const MAX_COL = 236;
/** 节点高、并行组里左右间距、组的内边距、段与段之间的间距（挨着并行组的间距大一点，好让连线分开、汇合） */
const NODE_H = 36;
const COL_GAP = 10;
const GPAD = 6;
const GAP = 12;
const PAR_GAP = 22;
/** 并排的卡片比这窄：logo、角色、模型上下排，卡片高一点 */
const STACK_W = 88;
const STACK_H = 54;
/** 并排的卡片比这窄：收紧内边距，状态位挪到右上角 */
const NARROW_W = 150;
/** 第一条回线占的宽度、之后每条再加 */
const LANE = 20;
const LANE_STEP = 8;
/** 放循环标签的那段间距多留的高度 */
const LABEL_ROOM = 16;
/** 滚动区与流程内容的左右内边距之和（运行中的描边不被裁掉） */
const PADX = 32;

type Pt = [number, number];
const r1 = (v: number) => Math.round(v * 10) / 10;

interface ColNode { i: number; stage: number; col: number; x: number; y: number; w: number; h: number; mode: 'wide' | 'narrow' | 'stack' }
interface ColLink { key: string; d: string; head?: string; from: number[]; to: number | null }
interface ColLoop { from: number; to: number; d: string; head: string }
interface ColLabel { from: number; to: number; top: number }
interface ColGroup { stage: number; x: number; y: number; w: number; h: number; n: number; /** ×N 的中心（相对组的左边）：放在第一、二张卡片之间，不压连线 */ parX: number }
interface ColLayout { nodes: ColNode[]; links: ColLink[]; loops: ColLoop[]; labels: ColLabel[]; groups: ColGroup[]; height: number }

type Cubic = [Pt, Pt, Pt, Pt];
/** 竖向的 S 形曲线：两端都是竖直方向 */
function sCurve(a: Pt, b: Pt): Cubic {
  const h = (b[1] - a[1]) / 2;
  return [a, [a[0], a[1] + h], [b[0], b[1] - h], b];
}
const pt = (p: Pt) => `${r1(p[0])} ${r1(p[1])}`;
const cub = (c: Cubic) => `C ${pt(c[1])}, ${pt(c[2])}, ${pt(c[3])}`;

/**
 * 竖向布局：一段一行，并行的几步在组里左右并排。连线都从上一步的底边出来、进下一步的顶边，
 * 在段间的交汇点 J 分开或汇合：一步分给并行组时从 J 横着分到每一步上方再往下；并行组汇到一步时反过来。
 * 方弧线（elbow）横平竖直、拐角圆滑；曲线（curve）用两端竖直的三次贝塞尔。
 */
function colLayout(steps: FlowStep[], W: number, edge: EdgeStyle, showLoops: boolean): ColLayout {
  const stages = stagesOf(steps);
  const stageOf = (i: number) => stages.findIndex((g) => i >= g.start && i < g.start + g.steps.length);
  const loopSrc = showLoops
    ? steps.map((s, i) => ({ from: i, to: s.loopTo })).filter((l): l is { from: number; to: number } =>
      l.to != null && l.to >= 0 && l.to < steps.length && stageOf(l.to) < stageOf(l.from))
    : [];
  const laneW = loopSrc.length ? LANE + (loopSrc.length - 1) * LANE_STEP : 0;
  const x0 = 0;
  const x1 = Math.max(x0 + 80, W - laneW);
  const cx = r1((x0 + x1) / 2);
  // 循环标签放在源段上面那段间距里
  const labelGap = new Set(loopSrc.map((l) => stageOf(l.from)));

  const nodes: ColNode[] = [];
  const groups: ColGroup[] = [];
  const jy: number[] = [];
  /** 每段上面那段间距里循环标签的位置 */
  const labelTop: number[] = [];
  // 第一段是并行组时，上面给 ×N 留位置
  let y = (stages[0]?.steps.length ?? 0) > 1 ? 10 : 2;
  stages.forEach((g, k) => {
    const n = g.steps.length;
    if (k > 0) {
      const room = labelGap.has(k) ? LABEL_ROOM : 0;
      const gap = n > 1 || stages[k - 1].steps.length > 1 ? PAR_GAP : GAP;
      if (room && n > 1) {
        // 循环从并行组出发：竖线落在组里每张卡片的正上方，标签放在交汇点 J 上面（上一段只有一步时那里只有中间一条竖线）
        labelTop[k] = r1(y + 3);
        jy.push(r1(y + room + gap / 2));
      } else {
        jy.push(r1(y + (gap + room) / 2));
        if (room) labelTop[k] = y + gap / 2;
      }
      y += gap + room;
    }
    if (n > 1) {
      const w = (x1 - x0 - GPAD * 2 - (n - 1) * COL_GAP) / n;
      const mode = w < STACK_W ? 'stack' : w < NARROW_W ? 'narrow' : 'wide';
      const nh = mode === 'stack' ? STACK_H : NODE_H;
      const h = nh + GPAD * 2;
      groups.push({ stage: k, x: x0, y, w: x1 - x0, h, n, parX: r1(GPAD + w + COL_GAP / 2) });
      g.steps.forEach((_, c) => nodes.push({ i: g.start + c, stage: k, col: c, x: r1(x0 + GPAD + c * (w + COL_GAP)), y: y + GPAD, w: r1(w), h: nh, mode }));
      y += h;
    } else {
      nodes.push({ i: g.start, stage: k, col: 0, x: x0, y, w: x1 - x0, h: NODE_H, mode: 'wide' });
      y += NODE_H;
    }
  });
  const at = (i: number) => nodes.find((nd) => nd.i === i)!;
  const ncx = (i: number) => { const nd = at(i); return r1(nd.x + nd.w / 2); };
  const top = (i: number) => at(i).y;
  const bot = (i: number) => at(i).y + at(i).h;
  const mid = (i: number) => r1(at(i).y + at(i).h / 2);
  const elbow = edge === 'elbow';
  const R = 6;
  const headDown = (x: number, yy: number) => `M ${r1(x - 3.6)} ${r1(yy - 5.5)} L ${r1(x)} ${r1(yy - 1)} L ${r1(x + 3.6)} ${r1(yy - 5.5)}`;
  const headLeft = (x: number, yy: number) => `M ${r1(x + 4.5)} ${r1(yy - 3)} L ${r1(x + 0.5)} ${r1(yy)} L ${r1(x + 4.5)} ${r1(yy + 3)}`;
  /** 从 a 竖着到 b：方弧线在 J 那一层横过去，曲线是两端竖直的 S 形 */
  const vlink = (a: Pt, b: Pt, j: number) => (Math.abs(a[0] - b[0]) < 0.5
    ? `M ${pt(a)} L ${pt(b)}`
    : elbow ? roundedPolyline([a, [a[0], j], [b[0], j], b], R) : `M ${pt(a)} ${cub(sCurve(a, b))}`);

  const links: ColLink[] = [];
  for (let k = 0; k < stages.length - 1; k++) {
    const A = stages[k];
    const B = stages[k + 1];
    const src = A.steps.map((_, j) => A.start + j);
    const dst = B.steps.map((_, j) => B.start + j);
    const J = jy[k];
    const into = (t: number): Pt => [ncx(t), r1(top(t) - 0.5)];
    if (src.length === 1) {
      // 一步出发：每条线从它底边中间一直画到目标顶边中间
      const s = src[0];
      for (const t of dst) links.push({ key: `i${k}-${t}`, d: vlink([ncx(s), bot(s)], into(t), J), head: headDown(ncx(t), top(t)), from: src, to: t });
      continue;
    }
    // 并行组出发：每一步从底边往下汇到 J 正中（只进一步时汇到 J 下面一点，留出圆角），再从那里进下一段
    const P = dst.length === 1 ? r1(J + 7) : J;
    for (const s of src) {
      const a: Pt = [ncx(s), bot(s)];
      const d = Math.abs(a[0] - cx) < 0.5 ? `M ${pt(a)} L ${pt([cx, P])}`
        : elbow ? roundedPolyline([a, [a[0], J], [cx, J], [cx, P]], R) : `M ${pt(a)} ${cub(sCurve(a, [cx, P]))}`;
      links.push({ key: `o${k}-${s}`, d, from: [s], to: null });
    }
    for (const t of dst) links.push({ key: `i${k}-${t}`, d: vlink([cx, P], into(t), J), head: headDown(ncx(t), top(t)), from: src, to: t });
  }

  // 循环：从源那一段的右边出去，沿右侧的回线往上，回到目标那一段的右边（箭头朝左）
  const loops: ColLoop[] = loopSrc.map((l, lane) => {
    const lx = x1 + 10 + lane * LANE_STEP;
    const sy = mid(l.from) + 6;
    const ty = mid(l.to) - 6;
    const d = elbow
      ? roundedPolyline([[x1, sy], [lx, sy], [lx, ty], [x1, ty]], R)
      : `M ${r1(x1)} ${r1(sy)} C ${r1(x1 + (lx - x1) / 0.75)} ${r1(sy)}, ${r1(x1 + (lx - x1) / 0.75)} ${r1(ty)}, ${r1(x1)} ${r1(ty)}`;
    return { from: l.from, to: l.to, d, head: headLeft(x1, ty) };
  });
  const seen = new Set<number>();
  const labels: ColLabel[] = [];
  for (const l of loopSrc) {
    const k = stageOf(l.from);
    if (seen.has(k)) continue;
    seen.add(k);
    labels.push({ from: l.from, to: l.to, top: labelTop[k] });
  }
  return { nodes, links, loops, labels, groups, height: y + 2 };
}

/** 一段连线是否亮起：出发的几步都完成了亮起；目标正在跑时是流动的虚线 */
function linkClass(status: Record<number, RailStatus>, from: number[], to: number | null): string {
  const done = from.every((i) => status[i] === 'done');
  if (to != null && done && (status[to] === 'running' || status[to] === 'waiting')) return ' live';
  return done ? ' on' : '';
}
const rank = (c: string) => (c === ' live' ? 2 : c === ' on' ? 1 : 0);

interface FlowColumnRun {
  id: string;
  name: string;
  steps: FlowStep[];
  maxLoops: number;
  status: Record<number, RailStatus>;
  round?: RailRound;
  /** 运行已结束：不再画循环 */
  ended: boolean;
  /** 对话里当前看到的那一步 */
  current?: number;
  /** 这一步有消息（可以跳过去） */
  canJump: (i: number) => boolean;
  onJump: (i: number) => void;
  elapsed: string;
  waiting: boolean;
  expanded: boolean;
}

export interface FlowColumnProps {
  chatRef: RefObject<HTMLDivElement>;
  runs: FlowColumnRun[];
  onToggle: (id: string, open: boolean) => void;
  edge: EdgeStyle;
  /** 对话区的宽高（useChatBox） */
  box: ChatBox;
  /** 拖动中：null = 没在拖；true / false = 现在松开会不会停靠到顶部 */
  onDockDrag: (hot: boolean | null) => void;
  /** 拖到顶部松开：停靠到顶部 */
  onDock: () => void;
  /** 刚从顶部拖过来：出现时从左边滑进来 */
  dockIn?: boolean;
}

export interface ChatBox { w: number; h: number }

/** 量对话区的宽高：左边空白够宽才显示；侧边面板打开、窗口变窄时重新算 */
export function useChatBox(probe: RefObject<HTMLElement>) {
  const [box, setBox] = useState<ChatBox | null>(null);
  // 画之前就量好，第一帧就知道该停在顶部还是左边。量的是 probe 的父元素（对话区）：
  // 和对话区同一次挂上时，子元素的 ref 在这里已经有了，对话区自己的 ref 还没有
  useLayoutEffect(() => {
    const chat = probe.current?.parentElement;
    if (!chat) return;
    const on = () => setBox((b) => (b && b.w === chat.clientWidth && b.h === chat.clientHeight ? b : { w: chat.clientWidth, h: chat.clientHeight }));
    on();
    const ro = new ResizeObserver(on);
    ro.observe(chat);
    return () => ro.disconnect();
  }, [probe]);
  return box;
}

/** 拖动后的位置：横向是在左边空白里可移动范围的比例（窗口变宽变窄时跟着走），纵向是往下移的像素 */
interface ColPos { fx: number; y: number }
const POS_KEY = 'aga.flowcol.pos';
const DEF_POS: ColPos = { fx: 0.5, y: 0 };
/** 离左边、离对话内容至少留这么宽；顶部默认留 12px（和 flowcol.css 一致） */
const EDGE = 12;
const TOP = 12;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
function loadPos(): ColPos {
  try {
    const v = JSON.parse(localStorage.getItem(POS_KEY) ?? 'null');
    if (v && Number.isFinite(v.fx) && Number.isFinite(v.y)) return { fx: clamp(v.fx, 0, 1), y: Math.max(0, v.y) };
  } catch { /* 读不到就用默认位置 */ }
  return DEF_POS;
}
function savePos(p: ColPos) {
  try { localStorage.setItem(POS_KEY, JSON.stringify({ fx: Math.round(p.fx * 1000) / 1000, y: Math.round(p.y) })); } catch { /* 存不了就只在这次有效 */ }
}

export function FlowColumn(props: FlowColumnProps) {
  const { box } = props;
  const [pos, setPos] = useState<ColPos>(loadPos);
  // 整张图的自然高度（不滚动时），用来限制往下拖的范围
  const [natH, setNatH] = useState(0);
  const [dragging, setDragging] = useState<false | 'move' | 'dock'>(false);
  const drag = useRef<{ id: number; sx: number; sy: number; l0: number; y0: number; moved: boolean; hot: boolean; p0: ColPos; last: ColPos } | null>(null);
  const gutter = columnGutter(box.w);
  if (!columnFits(box.w)) return null;
  const colW = columnWidth(box.w);
  // 横向只在左边空白里移动；纵向不超出对话区底部（图比可用高度高时只能待在顶部、自己滚动）
  const minL = EDGE;
  const maxL = Math.max(minL, Math.floor(gutter - colW - EDGE));
  const avail = box.h;
  const yMax = Math.max(0, Math.floor(avail - TOP - 16 - natH));
  const left = Math.round(minL + pos.fx * (maxL - minL));
  const y = clamp(pos.y, 0, yMax);
  const toPos = (l: number, yy: number): ColPos => ({ fx: maxL > minL ? (clamp(l, minL, maxL) - minL) / (maxL - minL) : pos.fx, y: clamp(yy, 0, yMax) });

  // 在整张图的空白处或标题上按住拖动；点卡片（按钮）还是跳到那一步，滚动条照常滚动
  const onPointerDown = (e: PtrEvent<HTMLElement>) => {
    const target = e.target as Element;
    if (e.button !== 0 || target.closest('button, a, input, textarea')) return;
    if (e.pointerType !== 'mouse' && !target.closest('.fc-grip')) return;
    const sc = e.currentTarget.querySelector<HTMLElement>('.fc-scroll');
    if (sc && e.target === sc && e.clientX - sc.getBoundingClientRect().left >= sc.clientWidth) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { id: e.pointerId, sx: e.clientX, sy: e.clientY, l0: left, y0: y, moved: false, hot: false, p0: pos, last: { fx: pos.fx, y } };
  };
  const onPointerMove = (e: PtrEvent<HTMLElement>) => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    const dx = e.clientX - d.sx;
    const dy = e.clientY - d.sy;
    if (!d.moved) {
      if (Math.hypot(dx, dy) < 3) return;
      d.moved = true;
      setDragging('move');
      props.onDockDrag(false);
    }
    d.last = toPos(d.l0 + dx, d.y0 + dy);
    setPos(d.last);
    // 指针拖到对话内容的最上面，或者整张图往上拉过了顶：松开就停靠到顶部
    const r = props.chatRef.current?.getBoundingClientRect();
    const railInset = Math.max(0, (box.w - CHAT_W) / 2);
    const hot = !!r && ((e.clientY < r.top + DOCK_ZONE_H && e.clientX > r.left + railInset && e.clientX < r.right - railInset)
      || d.y0 + dy < -DOCK_PULL);
    if (hot !== d.hot) {
      d.hot = hot;
      setDragging(hot ? 'dock' : 'move');
      props.onDockDrag(hot);
    }
  };
  const onPointerEnd = (e: PtrEvent<HTMLElement>) => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    drag.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    if (!d.moved) return;
    setDragging(false);
    props.onDockDrag(null);
    // 停靠到顶部：位置还原成拖之前的，下次回到左边还在原来的地方
    if (d.hot && e.type === 'pointerup') { setPos(d.p0); props.onDock(); return; }
    if (d.hot) { setPos(d.p0); return; }
    savePos(d.last);
  };
  const reset = () => { setPos(DEF_POS); savePos(DEF_POS); };

  return (
    <div className="flowcol-anchor">
      <FlowColumnBody {...props} width={colW} left={left} top={TOP + y} maxH={Math.max(120, avail - TOP - 16 - y)}
        dragging={dragging} onNatH={setNatH} onReset={reset}
        drag={{ onPointerDown, onPointerMove, onPointerUp: onPointerEnd, onPointerCancel: onPointerEnd }} />
    </div>
  );
}

interface DragHandlers {
  onPointerDown: (e: PtrEvent<HTMLElement>) => void;
  onPointerMove: (e: PtrEvent<HTMLElement>) => void;
  onPointerUp: (e: PtrEvent<HTMLElement>) => void;
  onPointerCancel: (e: PtrEvent<HTMLElement>) => void;
}

function FlowColumnBody({ runs, onToggle, edge, dockIn, width, left, top, maxH, dragging, onNatH, onReset, drag }:
  Pick<FlowColumnProps, 'runs' | 'onToggle' | 'edge' | 'dockIn'> & {
    width: number; left: number; top: number; maxH: number; dragging: false | 'move' | 'dock';
    onNatH: (h: number) => void; onReset: () => void; drag: DragHandlers;
  }) {
  const { t } = useT();
  const [inner, setInner] = useState(0);
  const scroller = useRef<HTMLDivElement | null>(null);
  const content = useRef<HTMLDivElement | null>(null);
  const measure = useCallback(() => {
    setInner(scroller.current?.clientWidth ?? 0);
    onNatH(content.current?.offsetHeight ?? 0);
  }, [onNatH]);
  useLayoutEffect(() => {
    if (!scroller.current || !content.current) return;
    const observer = new ResizeObserver(measure);
    observer.observe(scroller.current);
    observer.observe(content.current);
    measure();
    return () => observer.disconnect();
  }, [measure]);

  const graphWidth = Math.max(120, (inner || width) - PADX);
  return (
    <aside className={`flowcol is-live${graphWidth < TIGHT_W ? ' is-tight' : ''}${dragging ? ' is-dragging' : ''}${dragging === 'dock' ? ' is-docking' : ''}${dockIn ? ' dock-in' : ''}`}
      style={{ left, top, width }} aria-label={t('flowcol.label')} {...drag}>
      <div ref={scroller} className="fc-scroll" style={{ maxHeight: maxH }}>
        <div ref={content} className="fc-runs">
          {runs.map((run) => <FlowRunCard key={run.id} run={run} onToggle={onToggle} onReset={onReset} width={graphWidth} edge={edge} scroller={scroller} />)}
        </div>
      </div>
    </aside>
  );
}

function FlowRunCard({ run, onToggle, onReset, width, edge, scroller }: {
  run: FlowColumnRun; onToggle: FlowColumnProps['onToggle']; onReset: () => void;
  width: number; edge: EdgeStyle; scroller: RefObject<HTMLDivElement>;
}) {
  const { t } = useT();
  const graphId = useId();
  const { id, name, expanded, elapsed, waiting, round } = run;
  return (
    <section className="fc-run" data-flow-run={id}>
      <div className="fc-head">
        <span className="fc-grip" title={t('flowcol.drag')} aria-hidden="true" onDoubleClick={onReset}><Icon name="grip" size={12} stroke={2.6} /></span>
        <button type="button" className="fc-toggle" aria-expanded={expanded} aria-controls={graphId} onClick={() => onToggle(id, !expanded)}>
          <span className="fc-title">
            <span className="fc-name ellipsis" title={name}>{name}</span>
            <span className="fc-meta">
              {waiting ? <span className="fc-wait"><span className="dot warn" aria-hidden="true" />{t('rail.waiting')}</span> : <span className="num">{elapsed}</span>}
              {round && <span>{t('rail.round', { n: round.current, max: round.max })}</span>}
            </span>
          </span>
          <Icon name={expanded ? 'chevronDown' : 'chevronRight'} size={14} />
        </button>
      </div>
      <div id={graphId} className="fc-body" hidden={!expanded}>
        {expanded && <FlowGraph run={run} width={width} edge={edge} scroller={scroller} />}
      </div>
    </section>
  );
}

function FlowGraph({ run, width: W, edge, scroller }: {
  run: FlowColumnRun; width: number; edge: EdgeStyle; scroller: RefObject<HTMLDivElement>;
}) {
  const { steps, maxLoops, status, round, ended, current, canJump, onJump } = run;
  const { t, lang } = useT();
  const custom = useContext(CustomRolesContext);
  const showLoops = maxLoopOf(steps, maxLoops) > 0 && !ended;
  // 不许回头的循环（它自己的次数是 0）不画
  const loopSteps = useMemo(() => steps.map((s) => (s.loopTo == null || loopLimit(s, maxLoops) > 0 ? s : (({ loopTo: _, ...x }) => x)(s))), [steps, maxLoops]);
  const m = useMemo(() => colLayout(loopSteps, W, edge, showLoops), [loopSteps, W, edge, showLoops]);

  // 当前那一步（没有时是在跑的那一步）不在视野里时，滚动这一栏（不动对话）
  const running = steps.findIndex((_, i) => status[i] === 'running' || status[i] === 'waiting');
  const focus = current ?? (running >= 0 ? running : undefined);
  const canvasRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const sc = scroller.current;
    const cv = canvasRef.current;
    const nd = focus != null ? m.nodes.find((x) => x.i === focus) : undefined;
    if (!sc || !cv || !nd || sc.scrollHeight <= sc.clientHeight + 1) return;
    const y = cv.getBoundingClientRect().top - sc.getBoundingClientRect().top + sc.scrollTop + nd.y;
    const pad = 12;
    const smooth = !motionReduced();
    if (y - pad < sc.scrollTop) sc.scrollTo({ top: y - pad, behavior: smooth ? 'smooth' : 'auto' });
    else if (y + nd.h + pad > sc.scrollTop + sc.clientHeight) sc.scrollTo({ top: y + nd.h + pad - sc.clientHeight, behavior: smooth ? 'smooth' : 'auto' });
  }, [focus, m]);

  const links = [...m.links].map((l) => ({ ...l, cls: linkClass(status, l.from, l.to) })).sort((a, b) => rank(a.cls) - rank(b.cls));

  return (
    <div ref={canvasRef} className="fc-canvas" role="list" style={{ width: W, height: m.height }}>
      {m.groups.map((g) => (
        <div key={g.stage} className="fc-group" aria-hidden="true" style={{ left: g.x, top: g.y, width: g.w, height: g.h }} title={t('flows.parallelN', { n: g.n })}>
          <span className="fm-par" style={{ left: g.parX }}>×{g.n}</span>
        </div>
      ))}
      <svg className="fc-svg" width={W} height={m.height} aria-hidden="true">
        {links.map((l) => (
          <g key={l.key} className={`fc-link${l.cls}`}>
            <path className="fc-edge-rim" d={l.d} />
            <path className="fc-edge-core" d={l.d} />
            {l.head && <path className="fc-arrowhead" d={l.head} />}
          </g>
        ))}
        {m.loops.map((l) => (
          <g key={`loop${l.from}`} className="fc-loop">
            <path className="fc-edge-rim" d={l.d} />
            <path className="fc-edge-core" d={l.d} />
            <path className="fc-arrowhead" d={l.head} />
          </g>
        ))}
      </svg>
      {m.labels.map((l) => (
        <span key={`ll${l.from}`} className="fc-loop-label" aria-hidden="true" style={{ top: l.top }} title={t('loop.tip', { n: l.to + 1, max: loopLimit(steps[l.from], maxLoops) })}>
          <Icon name="loop" size={11} stroke={1.6} />
          {roundAt(round, l.from) ? <span className="num">{roundAt(round, l.from)!.current}/{roundAt(round, l.from)!.max}</span> : <span className="num">{loopLimit(steps[l.from], maxLoops)}</span>}
        </span>
      ))}
      {m.nodes.map((nd) => {
        const s = steps[nd.i];
        const st = status[nd.i] ?? 'pending';
        const role = findKind(s.kind, lang, custom)?.name ?? t(`step.${s.role}`);
        const who = agentName(s.agent) ?? s.agent;
        const model = s.model ? prettyModel(s.model) : who;
        const label = t('rail.stop', { n: nd.i + 1, agent: who, role, state: t(`rail.state.${st}`) });
        const jump = canJump(nd.i);
        const kc = kindStyle(kindColor(s.kind, s.role, custom));
        const cls = `fc-node r-${s.role} is-${st}${nd.mode !== 'wide' ? ` is-${nd.mode}` : ''}${current === nd.i ? ' is-current' : ''}${jump ? ' can-jump' : ''}`;
        const body = (
          <>
            <span className="fm-logo" aria-hidden="true"><AgentIcon agent={s.agent} size={16} /></span>
            <span className="fm-text" aria-hidden="true">
              <span className="fm-role"><span className={`dot ${s.role}`} aria-hidden="true" /><span className="ellipsis">{role}</span></span>
              <span className="fc-model ellipsis">
                {model}{s.effort ? <span className="fm-effort"> · {effortLabel(t, s.effort)}</span> : null}
              </span>
            </span>
            {(st === 'running' || st === 'done') && (
              <span className="fm-stat" aria-hidden="true">
                {st === 'running' ? <span className="relay-ring" /> : <Icon name="check" size={11} stroke={2.2} className="fm-done" />}
              </span>
            )}
            {(st === 'failed' || st === 'waiting' || st === 'stopped') && (
              <span className="fm-stat" aria-hidden="true"><span className={`dot ${st === 'failed' ? 'err' : st === 'waiting' ? 'warn' : 'stopped'}`} /></span>
            )}
          </>
        );
        const title = `${who}${s.model ? ` · ${s.model}` : ''}`;
        return (
          <div key={nd.i} role="listitem" className="fc-item" style={{ left: nd.x, top: nd.y, width: nd.w, height: nd.h, ['--i' as any]: nd.col }}
            aria-current={current === nd.i ? 'step' : undefined}>
            {jump
              ? <button type="button" className={cls} style={kc} aria-label={label} title={title} onClick={() => onJump(nd.i)}>{body}</button>
              : <div className={cls} style={kc} title={title}><span className="sr-only">{label}</span>{body}</div>}
          </div>
        );
      })}
    </div>
  );
}
