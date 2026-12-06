// 任务页左边空白处的竖向流程图：一段一行从上往下，并行的几步框在一起（×N），循环画成右侧的虚线回线。
// 运行时标出每一步的状态和当前看到的那一步，点一步跳到它的消息。窗口不够宽时不显示。
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as PtrEvent, type RefObject } from 'react';
import { loopLimit, maxLoopOf, modelVendor, prettyModel, roundedPolyline, stagesOf } from '../../shared/flow.ts';
import { findKind } from '../../shared/roles.ts';
import type { EdgeStyle, FlowStep } from '../../shared/types.ts';
import { useT } from './i18n.ts';
import { CustomRolesContext, roundAt, type RailRound, type RailStatus } from './RelayRail.tsx';
import { AgentIcon, Icon, agentName } from './ui.tsx';
import { effortLabel } from './ModelMenu.tsx';
import './flowmini.css';
import './flowcol.css';

/** 对话内容的最大宽度（和 styles.css 里 .chat-inner 一致） */
const CHAT_W = 780;
/** 左边空白至少这么宽才显示（再窄并行组里的角色、模型名就只剩几个字） */
const MIN_GUTTER = 216;
/** 画布比这窄时收紧节点内边距、不显示推理强度 */
const TIGHT_W = 200;
const MAX_COL = 232;
/** 节点高、并行组里上下间距、组的内边距、段与段之间的间距 */
const NODE_H = 44;
const ROW_GAP = 4;
const GPAD = 4;
const GAP = 26;
/** 有并行段时左右各留出的汇线位置 */
const BUS = 10;
/** 第一条回线占的宽度、之后每条再加 */
const LANE = 20;
const LANE_STEP = 8;
/** 放循环标签的那段间距多留的高度 */
const LABEL_ROOM = 22;
/** 滚动区左右内边距之和（运行中的描边不被裁掉） */
const PADX = 8;

type Pt = [number, number];
const r1 = (v: number) => Math.round(v * 10) / 10;

interface ColNode { i: number; stage: number; row: number; x: number; y: number; w: number; h: number }
interface ColLink { key: string; d: string; head?: string; from: number[]; to: number | null }
interface ColLoop { from: number; to: number; d: string; head: string }
interface ColLabel { from: number; to: number; top: number }
interface ColGroup { stage: number; x: number; y: number; w: number; h: number; n: number }
interface ColLayout { nodes: ColNode[]; links: ColLink[]; loops: ColLoop[]; labels: ColLabel[]; groups: ColGroup[]; height: number }

type Cubic = [Pt, Pt, Pt, Pt];
const lerp = (a: Pt, b: Pt): Pt => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
/** 竖向的 S 形曲线：两端都是竖直方向 */
function sCurve(a: Pt, b: Pt): Cubic {
  const h = (b[1] - a[1]) / 2;
  return [a, [a[0], a[1] + h], [b[0], b[1] - h], b];
}
/** 从中点切成两半（前一半给“出”，后一半给“进”，交汇点在段间正中） */
function halves([p0, p1, p2, p3]: Cubic): [Cubic, Cubic] {
  const a = lerp(p0, p1); const b = lerp(p1, p2); const c = lerp(p2, p3);
  const d = lerp(a, b); const e = lerp(b, c); const f = lerp(d, e);
  return [[p0, a, d, f], [f, e, c, p3]];
}
const pt = (p: Pt) => `${r1(p[0])} ${r1(p[1])}`;
const cub = (c: Cubic) => `C ${pt(c[1])}, ${pt(c[2])}, ${pt(c[3])}`;

/**
 * 竖向布局：一段一行，并行的几步在组里上下排。连线在段间的交汇点 J 汇合：
 * 进入并行组走左侧汇线、从左边进入每一步；离开并行组从右边出来走右侧汇线。
 * 方弧线（elbow）横平竖直、拐角圆滑；曲线（curve）用三次贝塞尔。
 */
function colLayout(steps: FlowStep[], W: number, edge: EdgeStyle, showLoops: boolean): ColLayout {
  const stages = stagesOf(steps);
  const stageOf = (i: number) => stages.findIndex((g) => i >= g.start && i < g.start + g.steps.length);
  const loopSrc = showLoops
    ? steps.map((s, i) => ({ from: i, to: s.loopTo })).filter((l): l is { from: number; to: number } =>
      l.to != null && l.to >= 0 && l.to < steps.length && stageOf(l.to) < stageOf(l.from))
    : [];
  const hasPar = stages.some((g) => g.steps.length > 1);
  const busW = hasPar ? BUS : 0;
  const laneW = loopSrc.length ? LANE + (loopSrc.length - 1) * LANE_STEP : 0;
  const x0 = busW;
  const x1 = Math.max(x0 + 80, W - busW - laneW);
  const cx = r1((x0 + x1) / 2);
  const busL = x0 - busW / 2;
  const busR = x1 + busW / 2;
  // 循环标签放在源段上面那段间距里
  const labelGap = new Set(loopSrc.map((l) => stageOf(l.from)));

  const nodes: ColNode[] = [];
  const groups: ColGroup[] = [];
  const box: { top: number; bottom: number }[] = [];
  const jy: number[] = [];
  // 第一段是并行组时，上面给 ×N 留位置
  let y = (stages[0]?.steps.length ?? 0) > 1 ? 10 : 2;
  stages.forEach((g, k) => {
    if (k > 0) {
      const room = labelGap.has(k) ? LABEL_ROOM : 0;
      jy.push(r1(y + (room ? 12 : GAP / 2)));
      y += GAP + room;
    }
    const n = g.steps.length;
    if (n > 1) {
      const h = n * NODE_H + (n - 1) * ROW_GAP + GPAD * 2;
      groups.push({ stage: k, x: x0, y, w: x1 - x0, h, n });
      g.steps.forEach((_, r) => nodes.push({ i: g.start + r, stage: k, row: r, x: x0 + GPAD, y: y + GPAD + r * (NODE_H + ROW_GAP), w: x1 - x0 - GPAD * 2, h: NODE_H }));
      box.push({ top: y, bottom: y + h });
      y += h;
    } else {
      nodes.push({ i: g.start, stage: k, row: 0, x: x0, y, w: x1 - x0, h: NODE_H });
      box.push({ top: y, bottom: y + NODE_H });
      y += NODE_H;
    }
  });
  const at = (i: number) => nodes.find((nd) => nd.i === i)!;
  const mid = (i: number) => r1(at(i).y + NODE_H / 2);
  const elbow = edge === 'elbow';
  const R = 6;
  const headDown = (x: number, yy: number) => `M ${r1(x - 3)} ${r1(yy - 4.5)} L ${r1(x)} ${r1(yy - 0.5)} L ${r1(x + 3)} ${r1(yy - 4.5)}`;
  const headRight = (x: number, yy: number) => `M ${r1(x - 4.5)} ${r1(yy - 3)} L ${r1(x - 0.5)} ${r1(yy)} L ${r1(x - 4.5)} ${r1(yy + 3)}`;
  const headLeft = (x: number, yy: number) => `M ${r1(x + 4.5)} ${r1(yy - 3)} L ${r1(x + 0.5)} ${r1(yy)} L ${r1(x + 4.5)} ${r1(yy + 3)}`;

  const links: ColLink[] = [];
  for (let k = 0; k < stages.length - 1; k++) {
    const A = stages[k];
    const B = stages[k + 1];
    const src = A.steps.map((_, j) => A.start + j);
    const dst = B.steps.map((_, j) => B.start + j);
    const J = jy[k];
    const bottom = box[k].bottom;
    const top = box[k + 1].top;
    if (!elbow) {
      // 曲线：段间画一条竖向的 S 形；并行组沿两侧的汇线进出，在节点边上用一个小弯接上
      const exit = (s: number) => { const my = mid(s); return `M ${pt([x1, my])} Q ${pt([busR, my])} ${pt([busR, my + 6])} L ${pt([busR, bottom])} `; };
      const enter = (t: number) => { const my = mid(t); return ` L ${pt([busL, my - 6])} Q ${pt([busL, my])} ${pt([x0, my])}`; };
      const from: Pt = src.length > 1 ? [busR, bottom] : [cx, bottom];
      // 留了循环标签的间距：S 形只占上面 GAP 高（让开右下角的标签），再竖直往下
      const sy = Math.min(top, bottom + GAP);
      const to: Pt = dst.length > 1 ? [busL, sy] : [cx, sy < top ? sy : r1(top - 0.5)];
      const tail = dst.length === 1 && sy < top ? ` L ${pt([cx, top - 0.5])}` : '';
      const S = sCurve(from, to);
      if (src.length === 1) {
        for (const t of dst) {
          const d = `M ${pt(from)} ${cub(S)}${dst.length > 1 ? enter(t) : tail}`;
          links.push({ key: `i${k}-${t}`, d, head: dst.length > 1 ? headRight(x0, mid(t)) : headDown(cx, top), from: src, to: t });
        }
        continue;
      }
      const [h1, h2] = halves(S);
      for (const s of src) links.push({ key: `o${k}-${s}`, d: exit(s) + cub(h1), from: [s], to: null });
      for (const t of dst) {
        const d = `M ${pt(h2[0])} ${cub(h2)}${dst.length > 1 ? enter(t) : tail}`;
        links.push({ key: `i${k}-${t}`, d, head: dst.length > 1 ? headRight(x0, mid(t)) : headDown(cx, top), from: src, to: t });
      }
      continue;
    }
    // 方弧线
    if (src.length === 1) {
      // 一步出发：每条线从它底部一直画到目标
      for (const t of dst) {
        if (dst.length === 1) {
          links.push({ key: `i${k}-${t}`, d: `M ${cx} ${r1(bottom)} L ${cx} ${r1(top - 0.5)}`, head: headDown(cx, top), from: src, to: t });
        } else {
          const my = mid(t);
          links.push({ key: `i${k}-${t}`, d: roundedPolyline([[cx, bottom], [cx, J], [busL, J], [busL, my], [x0, my]], R), head: headRight(x0, my), from: src, to: t });
        }
      }
      continue;
    }
    // 并行组出发：每一步从右边出来，汇到 J；只进一步时在 J 下面一点转弯，留出圆角
    const P = dst.length === 1 ? r1(J + 7) : J;
    for (const s of src) {
      const my = mid(s);
      const pts: Pt[] = dst.length === 1 ? [[x1, my], [busR, my], [busR, J], [cx, J], [cx, P]] : [[x1, my], [busR, my], [busR, J], [cx, J]];
      links.push({ key: `o${k}-${s}`, d: roundedPolyline(pts, R), from: [s], to: null });
    }
    for (const t of dst) {
      if (dst.length === 1) {
        links.push({ key: `i${k}-${t}`, d: `M ${cx} ${P} L ${cx} ${r1(top - 0.5)}`, head: headDown(cx, top), from: src, to: t });
      } else {
        const my = mid(t);
        links.push({ key: `i${k}-${t}`, d: roundedPolyline([[cx, J], [busL, J], [busL, my], [x0, my]], R), head: headRight(x0, my), from: src, to: t });
      }
    }
  }

  // 循环：从源步右边出去，沿右侧的回线往上，回到目标步右边（箭头朝左）
  const loops: ColLoop[] = loopSrc.map((l, lane) => {
    const lx = x1 + busW + 10 + lane * LANE_STEP;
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
    labels.push({ from: l.from, to: l.to, top: jy[k - 1] + 5 });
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

export interface FlowColumnProps {
  chatRef: RefObject<HTMLDivElement>;
  /** 顶部接力条的高度（不显示时 0）：贴在它下面 */
  below: number;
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
  edge: EdgeStyle;
}

/** 量对话区的宽高：左边空白够宽才显示；侧边面板打开、窗口变窄时重新算 */
function useChatBox(chatRef: RefObject<HTMLDivElement>) {
  const [box, setBox] = useState<{ w: number; h: number } | null>(null);
  useEffect(() => {
    const chat = chatRef.current;
    if (!chat) return;
    const on = () => setBox((b) => (b && b.w === chat.clientWidth && b.h === chat.clientHeight ? b : { w: chat.clientWidth, h: chat.clientHeight }));
    on();
    const ro = new ResizeObserver(on);
    ro.observe(chat);
    return () => ro.disconnect();
  }, [chatRef]);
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
  const box = useChatBox(props.chatRef);
  const [pos, setPos] = useState<ColPos>(loadPos);
  // 整张图的自然高度（不滚动时），用来限制往下拖的范围
  const [natH, setNatH] = useState(0);
  const [dragging, setDragging] = useState(false);
  const drag = useRef<{ id: number; sx: number; sy: number; l0: number; y0: number; moved: boolean; last: ColPos } | null>(null);
  const gutter = box ? (box.w - CHAT_W) / 2 : 0;
  if (!box || gutter < MIN_GUTTER) return null;
  const colW = Math.min(MAX_COL, Math.floor(gutter - 28));
  // 横向只在左边空白里移动；纵向不超出对话区底部（图比可用高度高时只能待在顶部、自己滚动）
  const minL = EDGE;
  const maxL = Math.max(minL, Math.floor(gutter - colW - EDGE));
  const avail = box.h - props.below;
  const yMax = Math.max(0, Math.floor(avail - TOP - 16 - natH));
  const left = Math.round(minL + pos.fx * (maxL - minL));
  const y = clamp(pos.y, 0, yMax);
  const toPos = (l: number, yy: number): ColPos => ({ fx: maxL > minL ? (clamp(l, minL, maxL) - minL) / (maxL - minL) : pos.fx, y: clamp(yy, 0, yMax) });

  // 在整张图的空白处或标题上按住拖动；点卡片（按钮）还是跳到那一步，滚动条照常滚动
  const onPointerDown = (e: PtrEvent<HTMLElement>) => {
    if (e.button !== 0 || (e.target as Element).closest('button, a, input, textarea')) return;
    const sc = e.currentTarget.querySelector<HTMLElement>('.fc-scroll');
    if (sc && e.target === sc && e.clientX - sc.getBoundingClientRect().left >= sc.clientWidth) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { id: e.pointerId, sx: e.clientX, sy: e.clientY, l0: left, y0: y, moved: false, last: { fx: pos.fx, y } };
  };
  const onPointerMove = (e: PtrEvent<HTMLElement>) => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    const dx = e.clientX - d.sx;
    const dy = e.clientY - d.sy;
    if (!d.moved) {
      if (Math.hypot(dx, dy) < 3) return;
      d.moved = true;
      setDragging(true);
    }
    d.last = toPos(d.l0 + dx, d.y0 + dy);
    setPos(d.last);
  };
  const onPointerEnd = (e: PtrEvent<HTMLElement>) => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    drag.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    if (d.moved) { setDragging(false); savePos(d.last); }
  };
  const reset = () => { setPos(DEF_POS); savePos(DEF_POS); };

  return (
    <div className="flowcol-anchor" style={{ top: props.below }}>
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

function FlowColumnBody({ steps, maxLoops, status, round, ended, current, canJump, onJump, name, elapsed, waiting, edge, width, left, top, maxH, dragging, onNatH, onReset, drag }:
  FlowColumnProps & { width: number; left: number; top: number; maxH: number; dragging: boolean; onNatH: (h: number) => void; onReset: () => void; drag: DragHandlers }) {
  const { t, lang } = useT();
  const custom = useContext(CustomRolesContext);
  // 滚动区的实际宽度（出现滚动条时会变窄）
  const [inner, setInner] = useState(0);
  const ro = useRef<ResizeObserver>();
  const scroller = useRef<HTMLDivElement | null>(null);
  const scRef = useCallback((el: HTMLDivElement | null) => {
    ro.current?.disconnect();
    scroller.current = el;
    if (!el) return;
    const on = () => setInner(el.clientWidth);
    on();
    ro.current = new ResizeObserver(on);
    ro.current.observe(el);
  }, []);
  useEffect(() => () => ro.current?.disconnect(), []);
  const W = Math.max(120, (inner || width) - PADX);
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
    const y = cv.offsetTop + nd.y;
    const pad = 12;
    const smooth = !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (y - pad < sc.scrollTop) sc.scrollTo({ top: y - pad, behavior: smooth ? 'smooth' : 'auto' });
    else if (y + nd.h + pad > sc.scrollTop + sc.clientHeight) sc.scrollTo({ top: y + nd.h + pad - sc.clientHeight, behavior: smooth ? 'smooth' : 'auto' });
  }, [focus, m]);

  // 报告整张图不滚动时的高度（标题 + 画布 + 内边距），外面用它限制往下拖的范围
  useLayoutEffect(() => {
    const sc = scroller.current;
    if (sc) onNatH(sc.scrollHeight);
  }, [m, inner, name, onNatH]);

  const links = [...m.links].map((l) => ({ ...l, cls: linkClass(status, l.from, l.to) })).sort((a, b) => rank(a.cls) - rank(b.cls));

  return (
    <aside className={`flowcol is-live${W < TIGHT_W ? ' is-tight' : ''}${dragging ? ' is-dragging' : ''}`} style={{ left, top, width }} aria-label={t('flowcol.label')} {...drag}>
      <div ref={scRef} className="fc-scroll" style={{ maxHeight: maxH }}>
        <div className="fc-head" title={t('flowcol.drag')} onDoubleClick={onReset}>
          <span className="fc-grip" aria-hidden="true"><Icon name="grip" size={12} stroke={2.6} /></span>
          <span className="fc-name ellipsis" title={name}>{name}</span>
          {waiting
            ? <span className="fc-wait" title={t('rail.waiting')}><span className="dot warn" aria-hidden="true" />{t('rail.waiting')}</span>
            : <span className="fc-time num">{elapsed}</span>}
        </div>
        <div ref={canvasRef} className="fc-canvas" role="list" style={{ width: W, height: m.height }}>
          {m.groups.map((g) => (
            <div key={g.stage} className="fc-group" aria-hidden="true" style={{ left: g.x, top: g.y, width: g.w, height: g.h }} title={t('flows.parallelN', { n: g.n })}>
              <span className="fm-par">×{g.n}</span>
            </div>
          ))}
          <svg className="fc-svg" width={W} height={m.height} aria-hidden="true">
            {links.map((l) => (
              <g key={l.key} className={`fm-link${l.cls}`}>
                <path d={l.d} />
                {l.head && <path className="fm-head" d={l.head} />}
              </g>
            ))}
            {m.loops.map((l) => (
              <g key={`loop${l.from}`} className="fm-loop">
                <path d={l.d} />
                <path className="fm-head" d={l.head} />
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
            const cls = `fc-node r-${s.role} is-${st}${current === nd.i ? ' is-current' : ''}${jump ? ' can-jump' : ''}`;
            const body = (
              <>
                <span className="fm-logo" aria-hidden="true"><AgentIcon agent={s.agent} size={18} /></span>
                <span className="fm-text" aria-hidden="true">
                  <span className="fm-role"><span className={`dot ${s.role}`} aria-hidden="true" /><span className="ellipsis">{role}</span></span>
                  <span className={`fc-model ellipsis vendor-${modelVendor(s.agent, s.model)}`}>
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
              <div key={nd.i} role="listitem" className="fc-item" style={{ left: nd.x, top: nd.y, width: nd.w, height: nd.h, ['--i' as any]: nd.row }}
                aria-current={current === nd.i ? 'step' : undefined}>
                {jump
                  ? <button type="button" className={cls} aria-label={label} title={title} onClick={() => onJump(nd.i)}>{body}</button>
                  : <div className={cls} title={title}><span className="sr-only">{label}</span>{body}</div>}
              </div>
            );
          })}
        </div>
      </div>
    </aside>
  );
}
