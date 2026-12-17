// 流程：画布上的节点、框、连线 ⇄ 按顺序执行的步骤（可以有并行的组）。服务端和界面共用。
import type { AgentId, EdgeStyle, PillShape, Flow, FlowDock, FlowEdge, FlowFrame, FlowNode, FlowStep, RoleKind, Settings, StepRole } from './types.ts';
import { AGENT_ID_RE, AGENT_NAMES, MODEL_ID_OR_EMPTY_RE } from './types.ts';
import { findKind, isSummaryStep, sanitizeGoal } from './roles.ts';
import { entryOf } from './agents.ts';

export const NODE_W = 196;
export const NODE_H = 76;

export const uid = () => Math.random().toString(36).slice(2, 10);

/** 循环次数的上限：流程的默认值和每条循环自己的次数都在 0..MAX_LOOPS 之间 */
export const MAX_LOOPS = 5;

/** 循环次数收进 0..MAX_LOOPS；不是数时返回 undefined */
export function clampLoops(v: unknown): number | undefined {
  if (v == null || v === '' || typeof v === 'boolean') return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(MAX_LOOPS, Math.max(0, Math.round(n))) : undefined;
}

/** 这一步（带回边的审查）最多回去几次：回边上单独设了用它，否则用流程的默认值 */
export function loopLimit(s: Pick<FlowStep, 'loopMax'>, maxLoops: number): number {
  return s.loopMax ?? maxLoops;
}

/** 流程里各条循环中最大的次数（一句话摘要用）；没有循环 = 0 */
export function maxLoopOf(steps: Pick<FlowStep, 'loopTo' | 'loopMax'>[], maxLoops: number): number {
  return Math.max(0, ...steps.filter((s) => s.loopTo != null).map((s) => loopLimit(s, maxLoops)));
}

/** 节点中心落在哪个框里（重叠时取面积最小的框） */
export function frameOf(n: FlowNode, frames: FlowFrame[]): FlowFrame | undefined {
  const cx = n.x + NODE_W / 2;
  const cy = n.y + NODE_H / 2;
  return frames
    .filter((f) => cx >= f.x && cx <= f.x + f.w && cy >= f.y && cy <= f.y + f.h)
    .sort((a, b) => a.w * a.h - b.w * b.h)[0];
}

/** 节点的大分工（计划 / 执行 / 审查）：框优先；不在框里时用节点自己的，默认“执行” */
export function roleOf(n: FlowNode, frames: FlowFrame[]): StepRole {
  return frameOf(n, frames)?.role ?? n.role ?? 'work';
}

/**
 * 分工属于哪个大分工：内置的查表；自定义的查传进来的列表；都查不到时，
 * 用节点设分工时一起记下的 role（界面设分工时会把 role 设成分工的基本角色）。
 */
function kindBase(n: FlowNode, custom: RoleKind[]): StepRole | undefined {
  return findKind(n.kind, 'en', custom)?.base ?? n.role;
}

/**
 * 节点的小分工：节点自己设了、而且属于现在的大分工时用节点的（比框优先）；
 * 否则用框的。节点被拖进角色不同的框时，它自己的分工只是不用，不删掉。
 */
export function kindOf(n: FlowNode, frames: FlowFrame[], custom: RoleKind[] = []): string | undefined {
  const f = frameOf(n, frames);
  const role = f?.role ?? n.role ?? 'work';
  if (n.kind) {
    const base = kindBase(n, custom);
    if (!base || base === role) return n.kind;
  }
  return f?.kind || undefined;
}

/**
 * 节点的分工和所在框的一样时去掉（框里已经有了）。结果不变，
 * 之后改框的分工能带到这些节点上；不然这份抄来的分工会被当成节点自己设的。
 */
export function dropFrameKinds(nodes: FlowNode[], frames: FlowFrame[]): FlowNode[] {
  return nodes.map((n) => {
    if (!n.kind || frameOf(n, frames)?.kind !== n.kind) return n;
    const { kind: _k, ...rest } = n;
    return rest;
  });
}

/**
 * 把画布编译成按顺序执行的步骤。
 * - 连线决定先后；没有连线的节点按从左到右、从上到下排。
 * - 指回前面节点的连线是“循环”：审查不通过时回到那一步重做。
 * - 从同一个节点分出去的几个节点（前驱相同），或汇到同一个节点的几个起点，是并行的一组：同时运行。
 */
export function compileFlow(flow: Pick<Flow, 'nodes' | 'frames' | 'edges'>, custom: RoleKind[] = []): FlowStep[] {
  const nodes = flow.nodes;
  if (!nodes.length) return [];
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const edges = flow.edges.filter((e) => byId.has(e.from) && byId.has(e.to) && e.from !== e.to);
  const pos = (n: FlowNode) => n.x * 10000 + n.y;
  const out = new Map<string, string[]>();
  for (const e of edges) out.set(e.from, [...(out.get(e.from) ?? []), e.to]);
  for (const [k, v] of out) out.set(k, v.sort((a, b) => pos(byId.get(a)!) - pos(byId.get(b)!)));

  // 深度优先找出回边（指向还在栈上的节点 = 形成环）
  const back = new Set<FlowEdge>();
  const state = new Map<string, 1 | 2>();
  const visit = (id: string) => {
    state.set(id, 1);
    for (const to of out.get(id) ?? []) {
      const s = state.get(to);
      if (s === 1) { const e = edges.find((x) => x.from === id && x.to === to); if (e) back.add(e); }
      else if (!s) visit(to);
    }
    state.set(id, 2);
  };
  const sorted = [...nodes].sort((a, b) => pos(a) - pos(b));
  for (const n of sorted) if (!state.has(n.id)) visit(n.id);

  // 去掉回边后做拓扑排序；同一层里按位置排
  const fwd = edges.filter((e) => !back.has(e));
  const indeg = new Map(nodes.map((n) => [n.id, 0]));
  for (const e of fwd) indeg.set(e.to, (indeg.get(e.to) ?? 0) + 1);
  const ready = sorted.filter((n) => !indeg.get(n.id));
  const topo: FlowNode[] = [];
  while (ready.length) {
    ready.sort((a, b) => pos(a) - pos(b));
    const n = ready.shift()!;
    topo.push(n);
    for (const e of fwd.filter((x) => x.from === n.id)) {
      const d = (indeg.get(e.to) ?? 0) - 1;
      indeg.set(e.to, d);
      if (d === 0) ready.push(byId.get(e.to)!);
    }
  }

  // 并行：前驱相同（且有前驱），或都没有前驱但后继相同的节点是一组；把同组的节点挪到一起
  const preds = new Map(nodes.map((n) => [n.id, fwd.filter((e) => e.to === n.id).map((e) => e.from).sort().join(',')]));
  const succs = new Map(nodes.map((n) => [n.id, fwd.filter((e) => e.from === n.id).map((e) => e.to).sort().join(',')]));
  const sameGroup = (a: FlowNode, b: FlowNode) => preds.get(a.id) === preds.get(b.id)
    && (preds.get(a.id) !== '' || (succs.get(a.id) !== '' && succs.get(a.id) === succs.get(b.id)));
  const order: FlowNode[] = [];
  const groupOf = new Map<string, number>();
  const placed = new Set<string>();
  for (const n of topo) {
    if (placed.has(n.id)) continue;
    const start = order.length;
    const members = [n, ...topo.filter((m) => !placed.has(m.id) && m !== n && sameGroup(n, m))];
    for (const m of members) { order.push(m); placed.add(m.id); if (members.length > 1) groupOf.set(m.id, start); }
  }

  const index = new Map(order.map((n, i) => [n.id, i]));
  return order.map((n) => {
    const loop = [...back].find((e) => e.from === n.id);
    const role = roleOf(n, flow.frames);
    const step: FlowStep = { nodeId: n.id, agent: n.agent, role, model: n.model, effort: n.effort, fast: n.fast, ...(n.ultracode ? { ultracode: true } : {}) };
    const kind = kindOf(n, flow.frames, custom);
    if (kind) step.kind = kind;
    if (groupOf.has(n.id)) step.group = groupOf.get(n.id);
    // 总结一步不打分、不回去重做：目标和回边都不用
    const summary = isSummaryStep(step);
    if (role === 'review' && n.goal && !summary) step.goal = n.goal;
    if (loop && index.has(loop.to) && !summary) {
      step.loopTo = index.get(loop.to);
      if (loop.max != null) step.loopMax = loop.max;
    }
    return step;
  });
}

/** 按并行组切开：每段是同时运行的几步（单独的一步自成一段） */
export function stagesOf<T extends Pick<FlowStep, 'group'>>(steps: T[]): { start: number; steps: T[] }[] {
  const out: { start: number; steps: T[] }[] = [];
  steps.forEach((s, i) => {
    const last = out[out.length - 1];
    if (last && s.group != null && last.steps[0].group === s.group) last.steps.push(s);
    else out.push({ start: i, steps: [s] });
  });
  return out;
}

/** 流程图停在哪：设置过就用设置；旧版关掉了左边的竖向流程图 = 顶部；其余 = 左边 */
export function flowDockOf(s: Pick<Settings, 'flowDock' | 'flowColumn'> | undefined): FlowDock {
  if (s?.flowDock === 'top' || s?.flowDock === 'left') return s.flowDock;
  return s?.flowColumn === false ? 'top' : 'left';
}

// ---------- 连线形状 ----------

/** 设置里步骤小标签的形状；没设置 = 药丸 */
export function pillShapeOf(s: Pick<Settings, 'canvas'> | undefined): PillShape {
  return s?.canvas?.pillShape === 'rounded' ? 'rounded' : 'pill';
}

/** 设置里的连线样式；没设置 = 方弧线 */
export function edgeStyleOf(s: Pick<Settings, 'canvas'> | undefined): EdgeStyle {
  return s?.canvas?.edgeStyle === 'curve' ? 'curve' : 'elbow';
}

type Pt = [number, number];
const r1 = (v: number) => Math.round(v * 10) / 10;

/**
 * 折线的每个拐角变成半径 r 的圆角（Q 曲线），半径不超过相邻两段各自的一半。
 * 共线、重合的点先去掉。返回 SVG path 的 d。
 */
export function roundedPolyline(pts: Pt[], r = 10): string {
  const p: Pt[] = [];
  for (const q of pts) {
    const last = p[p.length - 1];
    if (last && Math.abs(last[0] - q[0]) < 0.01 && Math.abs(last[1] - q[1]) < 0.01) continue;
    // 和前两个点在一条直线上（同方向）：替换掉中间那个
    if (p.length >= 2) {
      const a = p[p.length - 2]; const b = last!;
      const cross = (b[0] - a[0]) * (q[1] - b[1]) - (b[1] - a[1]) * (q[0] - b[0]);
      const dot = (b[0] - a[0]) * (q[0] - b[0]) + (b[1] - a[1]) * (q[1] - b[1]);
      if (Math.abs(cross) < 0.01 && dot >= 0) { p[p.length - 1] = q; continue; }
    }
    p.push(q);
  }
  if (!p.length) return '';
  let d = `M ${r1(p[0][0])} ${r1(p[0][1])}`;
  for (let i = 1; i < p.length; i++) {
    const [x, y] = p[i];
    if (i === p.length - 1) { d += ` L ${r1(x)} ${r1(y)}`; break; }
    const [ax, ay] = p[i - 1]; const [bx, by] = p[i + 1];
    const la = Math.hypot(x - ax, y - ay); const lb = Math.hypot(bx - x, by - y);
    const rr = Math.max(0, Math.min(r, la / 2, lb / 2));
    const ux = (x - ax) / la; const uy = (y - ay) / la; const vx = (bx - x) / lb; const vy = (by - y) / lb;
    d += ` L ${r1(x - ux * rr)} ${r1(y - uy * rr)} Q ${r1(x)} ${r1(y)} ${r1(x + vx * rr)} ${r1(y + vy * rr)}`;
  }
  return d;
}

/**
 * 方弧线：从 (x1, y1) 向右出发、在 (x2, y2) 向右进入，横平竖直，拐角圆滑。
 * 终点在起点右边时走 ─┐└─（在 mx 处竖着走，默认中点）；在左边或太近时绕一圈：先向右 gap，竖到两者中间，横回去，再进入。
 */
export function elbowPath(x1: number, y1: number, x2: number, y2: number, opts: { r?: number; mx?: number; gap?: number } = {}): string {
  const r = opts.r ?? 10;
  const gap = opts.gap ?? 20;
  if (x2 - x1 >= 2 * Math.min(r, Math.abs(y2 - y1) / 2) + 4) {
    const mx = opts.mx ?? (x1 + x2) / 2;
    return roundedPolyline([[x1, y1], [mx, y1], [mx, y2], [x2, y2]], r);
  }
  const my = (y1 + y2) / 2;
  return roundedPolyline([[x1, y1], [x1 + gap, y1], [x1 + gap, my], [x2 - gap, my], [x2 - gap, y2], [x2, y2]], r);
}

// ---------- 模型厂家（缩略流程里模型名按厂家上色） ----------

export type Vendor = 'anthropic' | 'openai' | 'google' | 'alibaba' | 'deepseek' | 'xai' | 'tencent' | 'other';

const AGENT_VENDOR: Partial<Record<AgentId, Vendor>> = { cc: 'anthropic', cx: 'openai', ag: 'google', gm: 'google', qw: 'alibaba', wb: 'tencent' };

/** 这一步用的是哪家的模型：先看模型名，认不出来再看是哪个 agent（Cursor、Copilot、OpenCode 可以跑别家的模型） */
export function modelVendor(agent: AgentId, model?: string): Vendor {
  const m = (model ?? '').toLowerCase();
  if (m) {
    if (/claude|opus|sonnet|haiku|anthropic/.test(m)) return 'anthropic';
    if (/gpt|codex|^o\d|[/-]o\d|openai|chatgpt/.test(m)) return 'openai';
    if (/gemini|gemma|google/.test(m)) return 'google';
    if (/qwen|alibaba|qwq/.test(m)) return 'alibaba';
    if (/deepseek/.test(m)) return 'deepseek';
    if (/grok|xai/.test(m)) return 'xai';
    if (/hunyuan|^hy\d/.test(m)) return 'tencent';
  }
  return AGENT_VENDOR[agent] ?? 'other';
}

// ---------- 缩略图布局（输入框上方展开的流程图） ----------

export interface MiniOpts {
  /** 节点宽、高 */
  nodeW: number; nodeH: number;
  /** 列间距（连线在这里交汇）、同一列上下间距 */
  colGap: number; rowGap: number;
  /** 每条循环弧占的高度（画在节点上方） */
  lane: number;
  /** 并行组外框的内边距 */
  groupPad: number;
  /** 分叉 / 汇合的连线：curve = 平滑曲线；elbow = 横平竖直、拐角圆滑（方弧线） */
  edge: EdgeStyle;
}
export const MINI_OPTS: MiniOpts = { nodeW: 136, nodeH: 42, colGap: 40, rowGap: 6, lane: 26, groupPad: 4, edge: 'curve' };
/** 缩略图方弧线的拐角半径（太短的段会再收小） */
const MINI_R = 7;

export interface MiniNode { i: number; stage: number; row: number; x: number; y: number; w: number; h: number }
/** 一段连线：out = 从第 step 步出发到列间的交汇点；in = 从交汇点到第 step 步（带箭头） */
export interface MiniLink { gap: number; step: number; side: 'out' | 'in'; d: string; head?: string }
/** 循环弧（虚线）：from 步回到 to 步；label 是标签中心 */
export interface MiniLoop { from: number; to: number; d: string; head: string; lx: number; ly: number }
/** 并行组的外框 */
export interface MiniGroup { stage: number; x: number; y: number; w: number; h: number; n: number }
export interface MiniLayout { nodes: MiniNode[]; links: MiniLink[]; loops: MiniLoop[]; groups: MiniGroup[]; width: number; height: number }

/**
 * 缩略图布局：一段一列从左到右，并行的几步在同一列上下排、整体竖直居中；
 * 相邻两列的连线在列间中点交汇（1→1 是一条直线；opts.edge 选曲线或方弧线），循环画成节点上方的虚线弧。坐标都是像素，纯函数。
 */
export function miniLayout(steps: Pick<FlowStep, 'group' | 'loopTo'>[], opts: Partial<MiniOpts> = {}): MiniLayout {
  const o = { ...MINI_OPTS, ...opts };
  const stages = stagesOf(steps);
  const stageOf = (i: number) => stages.findIndex((g) => i >= g.start && i < g.start + g.steps.length);
  // 循环：只画指回更早一段的
  const loopSrc = steps.map((s, i) => ({ from: i, to: s.loopTo })).filter((l): l is { from: number; to: number } =>
    l.to != null && l.to >= 0 && l.to < steps.length && stageOf(l.to) < stageOf(l.from));
  const top = loopSrc.length * o.lane + (loopSrc.length ? 4 : 0);
  const tallest = Math.max(1, ...stages.map((g) => g.steps.length));
  const pitch = o.nodeH + o.rowGap;
  const body = tallest * o.nodeH + (tallest - 1) * o.rowGap + (tallest > 1 ? o.groupPad * 2 : 0);
  const cy = top + body / 2;
  const nodes: MiniNode[] = [];
  const groups: MiniGroup[] = [];
  stages.forEach((g, k) => {
    const x = k * (o.nodeW + o.colGap);
    const h = g.steps.length * o.nodeH + (g.steps.length - 1) * o.rowGap;
    const y0 = cy - h / 2;
    g.steps.forEach((_, r) => nodes.push({ i: g.start + r, stage: k, row: r, x, y: y0 + r * pitch, w: o.nodeW, h: o.nodeH }));
    if (g.steps.length > 1) groups.push({ stage: k, x: x - o.groupPad, y: y0 - o.groupPad, w: o.nodeW + o.groupPad * 2, h: h + o.groupPad * 2, n: g.steps.length });
  });
  const at = (i: number) => nodes.find((n) => n.i === i)!;
  const links: MiniLink[] = [];
  for (let k = 0; k < stages.length - 1; k++) {
    // 并行组的连线从外框边上出发 / 进入，不穿过外框的内边距
    const padA = stages[k].steps.length > 1 ? o.groupPad : 0;
    const padB = stages[k + 1].steps.length > 1 ? o.groupPad : 0;
    const mx = k * (o.nodeW + o.colGap) + o.nodeW + o.colGap / 2;
    const one = stages[k].steps.length === 1 && stages[k + 1].steps.length === 1;
    // 方弧线：出去的先横着走到列间中线再竖着拐进交汇点；进来的从交汇点竖着走再横着拐进目标
    const elbow = o.edge === 'elbow';
    for (const n of nodes.filter((x) => x.stage === k)) {
      const x1 = n.x + n.w + padA; const y1 = n.y + n.h / 2;
      const c = (mx - x1) * 0.6;
      const d = one ? `M ${x1} ${r1(y1)} L ${mx} ${r1(cy)}`
        : elbow ? roundedPolyline([[x1, y1], [mx, y1], [mx, cy]], MINI_R)
          : `M ${x1} ${r1(y1)} C ${r1(x1 + c)} ${r1(y1)}, ${r1(mx - c)} ${r1(cy)}, ${mx} ${r1(cy)}`;
      links.push({ gap: k, step: n.i, side: 'out', d });
    }
    for (const n of nodes.filter((x) => x.stage === k + 1)) {
      const x2 = n.x - padB; const y2 = n.y + n.h / 2;
      const c = (x2 - mx) * 0.6;
      links.push({
        gap: k, step: n.i, side: 'in',
        d: one ? `M ${mx} ${r1(cy)} L ${x2} ${r1(y2)}`
          : elbow ? roundedPolyline([[mx, cy], [mx, y2], [x2, y2]], MINI_R)
            : `M ${mx} ${r1(cy)} C ${r1(mx + c)} ${r1(cy)}, ${r1(x2 - c)} ${r1(y2)}, ${x2} ${r1(y2)}`,
        head: `M ${x2 - 4} ${r1(y2 - 3)} L ${x2 - 0.5} ${r1(y2)} L ${x2 - 4} ${r1(y2 + 3)}`,
      });
    }
  }
  // 循环弧：从源列顶上出发，到更高的一条横线，再落到目标列顶上（圆角），箭头朝下
  const colTop = (k: number) => Math.min(...nodes.filter((n) => n.stage === k).map((n) => n.y)) - (stages[k].steps.length > 1 ? o.groupPad : 0);
  const loops: MiniLoop[] = loopSrc.map((l, lane) => {
    const a = at(l.from); const b = at(l.to);
    // 两端错开一点：出发在源节点中线偏右，落点在目标中线偏右，同一列里多条也不会重合
    const sx = a.x + a.w / 2 + 10; const tx = b.x + b.w / 2 + 10;
    const sy = colTop(a.stage); const ty = colTop(b.stage);
    const ly = top - 4 - o.lane / 2 - lane * o.lane;
    const rad = Math.min(8, Math.max(0, (Math.min(sy, ty) - ly) - 1));
    const d = `M ${sx} ${r1(sy)} L ${sx} ${r1(ly + rad)} Q ${sx} ${r1(ly)} ${sx - rad} ${r1(ly)} L ${tx + rad} ${r1(ly)} Q ${tx} ${r1(ly)} ${tx} ${r1(ly + rad)} L ${tx} ${r1(ty - 0.5)}`;
    const head = `M ${tx - 3} ${r1(ty - 4.5)} L ${tx} ${r1(ty - 0.5)} L ${tx + 3} ${r1(ty - 4.5)}`;
    return { from: l.from, to: l.to, d, head, lx: r1((sx + tx) / 2), ly: r1(ly) };
  });
  const width = stages.length ? stages.length * o.nodeW + (stages.length - 1) * o.colGap : 0;
  return { nodes, links, loops, groups, width, height: stages.length ? top + body : 0 };
}

const FRAME_PAD = 28;
/** 相邻两列的框之间留的空：框不共用一条边，中间的连线也看得见 */
export const FRAME_GAP = 32;
const COL = NODE_W + FRAME_PAD * 2 + FRAME_GAP;
const ROW = NODE_H + 34;

/**
 * 把步骤排成画布：一段一列（并行的几步上下排在同一列），
 * 连续相同角色（和分工）的列放进同一个框，循环画成回边。name 为空时按步骤自动起名。
 */
export function flowFromSteps(steps: Omit<FlowStep, 'nodeId'>[], name: string, maxLoops: number, lang: 'zh' | 'en' = 'zh', custom: RoleKind[] = []): Flow {
  const stages = stagesOf(steps);
  const nodes: FlowNode[] = [];
  const nodeOf: FlowNode[] = [];
  const tallest = Math.max(1, ...stages.map((g) => g.steps.length));
  stages.forEach((g, col) => {
    g.steps.forEach((s, row) => {
      const n: FlowNode = {
        id: uid(), agent: s.agent, model: s.model, effort: s.effort, fast: s.fast, ...(s.ultracode ? { ultracode: true } : {}), role: s.role,
        ...(s.kind ? { kind: s.kind } : {}), ...(s.goal ? { goal: s.goal } : {}),
        x: 80 + col * COL, y: 150 + (row - (g.steps.length - 1) / 2) * ROW + ((tallest - 1) * ROW) / 2,
      };
      nodes.push(n);
      nodeOf[g.start + row] = n;
    });
  });
  const edges: FlowEdge[] = [];
  for (let c = 1; c < stages.length; c++) {
    for (let a = 0; a < stages[c - 1].steps.length; a++) {
      for (let b = 0; b < stages[c].steps.length; b++) {
        edges.push({ id: uid(), from: nodeOf[stages[c - 1].start + a].id, to: nodeOf[stages[c].start + b].id });
      }
    }
  }
  steps.forEach((s, i) => {
    if (s.loopTo != null && nodeOf[s.loopTo]) edges.push({ id: uid(), from: nodeOf[i].id, to: nodeOf[s.loopTo].id, ...(s.loopMax != null ? { max: s.loopMax } : {}) });
  });
  // 框：一列里所有步骤角色和分工都一样时，这一列可以进框；相邻且相同的列合成一个框
  const frames: FlowFrame[] = [];
  const colKey = (g: { steps: Omit<FlowStep, 'nodeId'>[] }) => {
    const k = `${g.steps[0].role}|${g.steps[0].kind ?? ''}`;
    return g.steps.every((s) => `${s.role}|${s.kind ?? ''}` === k) ? k : null;
  };
  let c0 = 0;
  for (let c = 1; c <= stages.length; c++) {
    const k0 = colKey(stages[c0]);
    if (c === stages.length || colKey(stages[c]) !== k0 || !k0) {
      if (k0) {
        const span = stages.slice(c0, c);
        const ns = span.flatMap((g) => g.steps.map((_, r) => nodeOf[g.start + r]));
        const top = Math.min(...ns.map((n) => n.y));
        const bottom = Math.max(...ns.map((n) => n.y + NODE_H));
        const first = stages[c0].steps[0];
        frames.push({
          id: uid(), role: first.role, ...(first.kind ? { kind: first.kind } : {}),
          x: 80 + c0 * COL - FRAME_PAD, y: top - FRAME_PAD - 18,
          w: (c - c0 - 1) * COL + NODE_W + FRAME_PAD * 2, h: bottom - top + FRAME_PAD * 2 + 18,
        });
      }
      c0 = c;
    }
  }
  const auto = !name;
  return { id: uid(), name: auto ? flowName(steps, maxLoops, lang, custom) : name, nodes: dropFrameKinds(nodes, frames), frames, edges, maxLoops, updatedAt: Date.now(), ...(auto ? { autoName: true } : {}) };
}

// ---------- 自动起名 ----------

const SHORT: Record<string, string> = { cc: 'Claude', cx: 'Codex', ag: 'Antigravity' };

/** 模型名变好读：sonnet → Sonnet，gpt-6-luna → GPT-6 Luna，gemini-4-neon → Gemini 4 Neon */
export function prettyModel(id: string): string {
  const parts = id.replace(/^(claude|models?)[-/]/i, '').split(/[-_\s]+/).filter(Boolean);
  let out = '';
  parts.forEach((p, i) => {
    const w = /^gpt$/i.test(p) ? 'GPT' : /^\d/.test(p) ? p : p[0].toUpperCase() + p.slice(1);
    const prev = parts[i - 1] ?? '';
    out += i === 0 ? w : /^\d/.test(p) && /^gpt$/i.test(prev) ? `-${w}` : /^\d+$/.test(p) && /^\d+$/.test(prev) ? `.${w}` : ` ${w}`;
  });
  return out;
}

/** 自动起的名字最宽多少（中日韩文字算 2，其余算 1） */
export const NAME_MAX = 28;
const WIDE_RE = /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦]/;

/** 名字的显示宽度：中日韩文字、全角符号算 2，其余算 1 */
export function nameWidth(s: string): number {
  let n = 0;
  for (const c of s) n += WIDE_RE.test(c) ? 2 : 1;
  return n;
}

type NameLang = 'zh' | 'en';
type NameStep = Pick<FlowStep, 'agent' | 'model' | 'role' | 'kind' | 'loopTo' | 'loopMax' | 'group'>;
/** 重名时加在名字后面的区分词：full 用模型名，short 只用软件名 */
export interface FlowNameHint { full: string; short: string }

/** 执行分工的词：tok = 几种拼在一起时（“写作+代码”），solo = 一个人做，then = “先规划再……” */
const WORK_WORD: Record<string, Record<NameLang, { tok: string; solo: string; then: string }>> = {
  coding: { en: { tok: 'code', solo: 'Solo build', then: 'build' }, zh: { tok: '代码', solo: '单人实现', then: '实现' } },
  design: { en: { tok: 'UI', solo: 'Solo UI', then: 'do the UI' }, zh: { tok: '界面', solo: '单人做界面', then: '做界面' } },
  writing: { en: { tok: 'write', solo: 'Solo writing', then: 'write' }, zh: { tok: '写作', solo: '单人写作', then: '写作' } },
  data: { en: { tok: 'analyze', solo: 'Solo analysis', then: 'analyze' }, zh: { tok: '分析', solo: '单人分析', then: '分析' } },
  testing: { en: { tok: 'test', solo: 'Solo tests', then: 'test' }, zh: { tok: '测试', solo: '单人写测试', then: '写测试' } },
};
/** 有专门目标的审查（代码审查是默认的，不算） */
const REVIEW_WORD: Record<string, Record<NameLang, string>> = {
  security: { en: 'Security check', zh: '安全审查' },
  acceptance: { en: 'Goal check', zh: '验收' },
  'design-review': { en: 'Design review', zh: '设计审查' },
  proofread: { en: 'Proofread', zh: '校对' },
  summary: { en: 'Summary', zh: '总结' },
};
/** 流程最后的总结步骤：名字后面加这个 */
const SUMMARY_TAIL: Record<NameLang, string> = { en: ' + summary', zh: '再总结' };
/** 计划分工的词：first = 计划 + 一个人做，only = 只有计划，pre = 放在名字前面 */
const PLAN_WORD: Record<string, Record<NameLang, { first: string; only: string; pre: string }>> = {
  '': { en: { first: 'Plan first', only: 'Plan only', pre: 'Planned ' }, zh: { first: '先规划', only: '只做规划', pre: '规划后' } },
  research: { en: { first: 'Research first', only: 'Research only', pre: 'Researched ' }, zh: { first: '先调研', only: '只做调研', pre: '调研后' } },
  architecture: { en: { first: 'Spec first', only: 'Spec only', pre: 'Planned ' }, zh: { first: '先出方案', only: '只出方案', pre: '规划后' } },
  breakdown: { en: { first: 'Break down first', only: 'Breakdown only', pre: 'Planned ' }, zh: { first: '先拆分', only: '只拆分任务', pre: '规划后' } },
};
const ZH_NUM = ['零', '一', '两', '三', '四', '五', '六', '七', '八', '九'];
const zhNum = (n: number) => (n < 10 ? ZH_NUM[n] : String(n));
const cap1 = (s: string) => (s ? s[0].toUpperCase() + s.slice(1) : s);
/** 首字母小写；“UI”这种全大写的词不动 */
const low1 = (s: string) => (/^[A-Z][a-z]/.test(s) ? s[0].toLowerCase() + s.slice(1) : s);

/** 自定义分工的名字：截到“ / ”“&”“(”之前，最多 12 个字；没名字时用 id */
function kindWord(id: string, lang: NameLang, custom: RoleKind[]): string {
  const name = (findKind(id, lang, custom)?.name ?? '').split(/\s+\/\s+|\s*[&(（]/)[0].trim();
  return [...name].slice(0, 12).join('') || id;
}

/** 一段名字；keep = 以自定义分工名开头，不改大小写 */
type Txt = { t: string; keep?: boolean };

/**
 * 按流程的形状起名（不提 agent 和模型）：“Review loop”“Planned best of 2, refined”“写作+代码再审查”。
 * 太宽时依次去掉结尾（“+ wrap-up”）、开头（“Planned”），再不行截断。
 */
function shapeName(steps: NameStep[], maxLoops: number, lang: NameLang, custom: RoleKind[]): string {
  if (!steps.length) return '';
  // 最后几段只有总结：按前面的形状起名，再加“再总结”（放不下就不加）
  const stages = stagesOf(steps);
  let keep = stages.length;
  while (keep > 0 && stages[keep - 1].steps.every(isSummaryStep)) keep--;
  if (keep > 0 && keep < stages.length) {
    const head = shapeName(stages.slice(0, keep).flatMap((g) => g.steps), maxLoops, lang, custom);
    const withTail = head + SUMMARY_TAIL[lang];
    return !head.endsWith('…') && nameWidth(withTail) <= NAME_MAX ? withTail : head;
  }
  const zh = lang === 'zh';
  type Phase = { role: StepRole; stages: { steps: NameStep[] }[] };
  // 一段（并行组）的角色：有人执行算执行，否则有人审查算审查，否则是计划；连续相同角色的段合成一个阶段
  const phases: Phase[] = [];
  for (const g of stagesOf(steps)) {
    const role: StepRole = g.steps.some((s) => s.role === 'work') ? 'work' : g.steps.some((s) => s.role === 'review') ? 'review' : 'plan';
    const last = phases[phases.length - 1];
    if (last && last.role === role) last.stages.push(g);
    else phases.push({ role, stages: [g] });
  }
  const seq = phases.map((p) => p.role[0].toUpperCase()).join('');
  const loop = maxLoopOf(steps, maxLoops) > 0;
  // 一个阶段里只算这个角色的步骤
  const members = (p: Phase) => p.stages.flatMap((g) => g.steps.filter((s) => s.role === p.role));
  const normK = (k?: string) => (k && k !== 'coding' ? k : '');
  /** 几步共同的分工（ignore 的不算）；不一样时为空 */
  const common = (ss: NameStep[], ignore: string) => {
    const ks = new Set(ss.map((s) => (s.kind && s.kind !== ignore ? s.kind : '')));
    return ks.size === 1 ? [...ks][0] : '';
  };
  const same = (a: NameStep, b: NameStep) => a.agent === b.agent && (!a.model || !b.model || a.model === b.model);
  const workWord = (k: string) => {
    const b = WORK_WORD[k || 'coding'];
    if (b) return { ...b[lang], keep: false };
    const w = kindWord(k, lang, custom);
    return { tok: w, solo: zh ? `单人${w}` : `Solo ${w}`, then: w, keep: true };
  };

  // 执行阶段：一个人 / 分头做不同的事 / 几个人做同一件事（择优） / 接力
  type Work = { type: 'solo' | 'split' | 'race' | 'relay'; kinds: string[]; n: number; ss: NameStep[] };
  const work = (p: Phase): Work => {
    const ss = members(p);
    if (ss.length === 1) return { type: 'solo', kinds: [normK(ss[0].kind)], n: 1, ss };
    if (p.stages.length === 1) {
      const kinds = [...new Set(ss.map((s) => normK(s.kind)))];
      return { type: kinds.length >= 2 ? 'split' : 'race', kinds, n: ss.length, ss };
    }
    const kinds = [...new Set(p.stages.map((g) => normK(g.steps.find((s) => s.role === 'work')!.kind)))];
    return { type: 'relay', kinds, n: p.stages.length, ss };
  };
  /** 分头做、接力的说法 */
  const workTok = (w: Work): Txt => {
    if (w.type === 'split') {
      const ws = w.kinds.map(workWord);
      const t = ws.map((x) => x.tok).join(zh ? '+' : ' + ');
      return { t: zh || ws[0].keep ? t : cap1(t), keep: ws[0].keep };
    }
    if (w.kinds.length === 2 && w.n === 2) {
      const [a, b] = w.kinds.map(workWord);
      return zh ? { t: `先${a.tok}后${b.tok}` } : { t: `${a.keep ? a.tok : cap1(a.tok)}, then ${b.tok}`, keep: a.keep };
    }
    return { t: zh ? (w.n <= 3 ? '接力实现' : `${zhNum(w.n)}棒接力`) : w.n <= 3 ? 'Relay build' : `${w.n}-step relay` };
  };

  // 审查阶段：几轮接着审 / 几个人一起审 / 有专门目标 / 自查 / 交叉审查
  type Review = { t: string; loopT: string; keep?: boolean; generic?: boolean };
  const review = (p: Phase, w: Work | null): Review => {
    const ss = members(p);
    const withLoop = (t: string, keep?: boolean): Review => ({ t, loopT: zh ? `${t}返工` : `${t} loop`, keep });
    if (p.stages.length > 1) {
      const n = p.stages.length;
      return withLoop(zh ? (n === 2 ? '双重审查' : `${zhNum(n)}重审查`) : n === 2 ? 'Double check' : n === 3 ? 'Triple check' : `${n}-pass review`);
    }
    if (ss.length > 1) return zh ? { t: '多方会审', loopT: '会审返工' } : { t: 'Panel review', loopT: 'Panel review loop' };
    const k = common(ss, 'code-review');
    if (k) {
      const b = REVIEW_WORD[k];
      if (b) return withLoop(b[lang]);
      // 自定义类型的名字本身已经说了是审查（“法务审核”“复核”“Legal check”）就原样用，不再加“审查”
      const kw = kindWord(k, lang, custom);
      return withLoop(zh ? (/(审|查|核|验收|把关|校对|review|check)$/i.test(kw) ? kw : `${kw}审查`) : /(review|check)$/i.test(kw) ? kw : `${kw} review`, true);
    }
    if (w?.type === 'solo' && same(ss[0], w.ss[0])) return zh ? { t: '自查', loopT: '自查返工' } : { t: 'Self-check', loopT: 'Self-review loop' };
    return zh ? { t: '交叉审查', loopT: '审查返工', generic: true } : { t: 'Second opinion', loopT: 'Review loop', generic: true };
  };
  const rc = (r: Review) => (loop ? r.loopT : r.t);

  const P = phases.find((p) => p.role === 'plan');
  const Wp = phases.find((p) => p.role === 'work');
  const R = phases.find((p) => p.role === 'review');
  const pk = P ? common(members(P), '') : '';
  const pw = PLAN_WORD[pk]?.[lang] ?? (() => {
    const w = kindWord(pk, lang, custom);
    return zh ? { first: `先${w}`, only: `只做${w}`, pre: '规划后' } : { first: `${w} first`, only: `${w} only`, pre: 'Planned ' };
  })();
  const pkCustom = !!pk && !PLAN_WORD[pk];

  let core: Txt = { t: '' };
  let pre = '';
  let tail = '';
  const m = /^(P?)(W?)(R?)(W?)$/.exec(seq);
  if (seq === 'RW') core = { t: zh ? '先审查再修改' : 'Review, then fix' };
  else if (seq === 'RWR') core = { t: zh ? '审查后修改再复查' : 'Review, fix, recheck' };
  else if (seq === 'R') {
    const r = review(R!, null);
    core = r.generic ? { t: zh ? '只做审查' : 'Review only' } : { t: rc(r), keep: r.keep };
  } else if (m && (!m[4] || m[2])) {
    const w = Wp ? work(Wp) : null;
    if (!w && !R) {
      const multi = P!.stages.length > 1 ? (zh ? '两轮规划' : 'Two-round plan') : members(P!).length > 1 ? (zh ? '多方规划' : 'Joint plan') : '';
      core = multi ? { t: multi } : { t: pw.only, keep: pkCustom && !zh };
    } else if (!w) core = { t: loop ? (zh ? '方案打磨' : 'Plan polish') : zh ? '方案把关' : 'Plan check' };
    else if (P && !R && w.type === 'solo') {
      const k = w.kinds[0];
      core = !k ? { t: pw.first, keep: pkCustom && !zh } : { t: zh ? `先规划再${workWord(k).then}` : `Plan, then ${workWord(k).then}` };
    } else {
      if (w.type === 'solo') core = R ? { t: rc(review(R, w)), keep: review(R, w).keep } : { t: workWord(w.kinds[0]).solo };
      else if (w.type === 'race') {
        core = { t: R ? (zh ? `${w.n === 2 ? '二' : zhNum(w.n)}选一${loop ? '再打磨' : ''}` : `Best of ${w.n}${loop ? ', refined' : ''}`)
          : zh ? `${zhNum(w.n)}路并行` : `${w.n} in parallel` };
      } else {
        const tok = workTok(w);
        const r = R ? review(R, w) : null;
        const rt = !r ? '' : r.generic ? (zh ? (loop ? '审查返工' : '审查') : loop ? 'review loop' : 'reviewed') : rc(r);
        core = { t: !r ? tok.t : zh ? `${tok.t}再${rt}` : `${tok.t}, ${r.generic || r.keep ? rt : low1(rt)}`, keep: tok.keep };
      }
      if (P) pre = pw.pre;
      if (m[4]) tail = zh ? '再收尾' : ' + wrap-up';
    }
  } else if (/^P?(WR){2,}$/.test(seq)) {
    core = { t: zh ? '逐段审查' : 'Staged review' };
    if (P) pre = pw.pre;
  } else {
    // 不规则的形状：每个阶段一个动词
    const verb: Record<StepRole, string> = zh ? { plan: '规划', work: '实现', review: '审查' } : { plan: 'plan', work: 'build', review: 'review' };
    const vs = phases.map((p) => verb[p.role]);
    const cut = vs.length > 4 ? [...vs.slice(0, 3), '…'] : vs;
    core = { t: zh ? cut.join('、') : cap1(cut.join(', ')) };
  }

  const preCore = pre && !zh && !core.keep ? low1(core.t) : core.t;
  for (const c of [pre + preCore + tail, pre + preCore, core.t + tail, core.t]) if (nameWidth(c) <= NAME_MAX) return c;
  let out = '';
  for (const ch of core.t) {
    if (nameWidth(out + ch) > NAME_MAX - 1) break;
    out += ch;
  }
  return `${out}…`;
}

/** 区分词：先是执行的人，再是审查的人，最后是计划的人；“A”“A + B”“A +2” */
function nameHints(steps: NameStep[]): FlowNameHint[] {
  const short = (s: NameStep) => SHORT[s.agent] ?? AGENT_NAMES[s.agent] ?? s.agent;
  const full = (s: NameStep) => (s.model ? prettyModel(s.model) : short(s));
  const actors = (ss: NameStep[], label: (s: NameStep) => string) => {
    const u = [...new Set(ss.map(label))];
    return u.length <= 2 ? u.join(' + ') : `${u[0]} +${u.length - 1}`;
  };
  const by = (r: StepRole) => steps.filter((s) => s.role === r);
  const order: StepRole[] = by('work').length ? ['work', 'review', 'plan'] : by('review').length ? ['review', 'plan'] : ['plan'];
  return order.map(by).filter((ss) => ss.length).map((ss) => ({ full: actors(ss, full), short: actors(ss, short) }));
}

/** 按形状起的名字，和重名时用的区分词（最能区分的在前） */
export function flowNameInfo(steps: NameStep[], maxLoops: number, lang: NameLang, custom: RoleKind[] = []): { name: string; hints: FlowNameHint[] } {
  return { name: shapeName(steps, maxLoops, lang, custom), hints: steps.length ? nameHints(steps) : [] };
}

/**
 * 按步骤给流程起一个有意义又不长的名字，说的是流程怎么做（“Review loop”“规划后审查返工”），
 * 不是谁来做。最宽 NAME_MAX。
 */
export function flowName(steps: NameStep[], maxLoops: number, lang: NameLang, custom: RoleKind[] = []): string {
  return shapeName(steps, maxLoops, lang, custom);
}

type NamedFlow = Pick<Flow, 'id' | 'name' | 'nodes' | 'frames' | 'edges' | 'maxLoops'>;

/** 加编号的名字（“Review loop 2”）：太宽时先把基础名字截短，编号总能放下 */
function numberedName(base: string, n: number): string {
  const num = ` ${n}`;
  if (nameWidth(base) + nameWidth(num) <= NAME_MAX) return `${base}${num}`;
  let out = '';
  for (const ch of base.replace(/…$/, '')) {
    if (nameWidth(out + ch) > NAME_MAX - nameWidth(num) - 1) break;
    out += ch;
  }
  return `${out}…${num}`;
}

/**
 * 自动命名的流程在流程库里的名字：按形状起名；和别的流程重名时，
 * 加上区分两者的人（“Review loop · Gemini 4 Neon”），还不行就加编号（“Review loop 2”）。
 * 只改这一个流程的名字，别的流程用它们现在的名字。没有节点时保留原名。
 * 现在的名字还能用时（别的流程加进来不算）保留它：拖动节点、重新保存不会把区分词换成编号。
 */
export function uniqueFlowName(flow: NamedFlow, all: (NamedFlow & Pick<Flow, 'autoName'>)[], lang: NameLang, custom: RoleKind[] = []): string {
  const steps = compileFlow(flow, custom);
  if (!steps.length) return flow.name;
  const { name: base, hints } = flowNameInfo(steps, flow.maxLoops, lang, custom);
  const others = all.filter((o) => o.id !== flow.id);
  const taken = new Set(others.map((o) => o.name));
  if (!taken.has(base)) return base;
  // 只和占着基础名字的自动命名流程比：区分词和它一样就没有用。用户自己起的同名流程只占名字。
  // 别的流程已经用了同一个区分词（“· Claude”）时也跳过，不换成意思一样的短写法，直接加编号
  const holders = others.filter((o) => o.autoName && o.name === base).map((o) => flowNameInfo(compileFlow(o, custom), o.maxLoops, lang, custom).hints);
  const cands: string[] = [];
  for (let k = 0; k < hints.length; k++) {
    if (holders.some((h) => h[k]?.full === hints[k].full)) continue;
    if (taken.has(`${base} · ${hints[k].full}`)) continue;
    for (const form of new Set([hints[k].full, hints[k].short])) {
      const cand = `${base} · ${form}`;
      if (nameWidth(cand) <= NAME_MAX && !taken.has(cand)) cands.push(cand);
    }
  }
  if (cands.includes(flow.name)) return flow.name;
  if (cands.length) return cands[0];
  const m = / (\d+)$/.exec(flow.name);
  if (m && Number(m[1]) >= 2 && numberedName(base, Number(m[1])) === flow.name && !taken.has(flow.name)) return flow.name;
  for (let n = 2; ; n++) {
    const cand = numberedName(base, n);
    if (!taken.has(cand)) return cand;
  }
}

// ---------- 一句话说明（不调用模型，结果固定） ----------

const VERB: Record<'zh' | 'en', Record<StepRole, [one: string, many: string]>> = {
  zh: { plan: ['规划', '规划'], work: ['实现', '实现'], review: ['审查', '审查'] },
  en: { plan: ['plans', 'plan'], work: ['builds', 'build'], review: ['reviews', 'review'] },
};
const TIMES_ZH = ['', '一次', '两次', '三次', '四次', '五次'];

/**
 * 用一句话说清流程：“Opus plans, Codex and Claude Code build in parallel, Claude Code reviews and sends it back up to twice.”
 * 中文：“Opus 规划，Codex 和 Claude Code 并行实现，Claude Code 审查，不通过最多返工两次。” 最多 140 个字符。
 */
export function flowSentence(steps: Pick<FlowStep, 'agent' | 'model' | 'role' | 'kind' | 'loopTo' | 'loopMax' | 'group'>[], maxLoops: number, lang: 'zh' | 'en'): string {
  if (!steps.length) return '';
  const zh = lang === 'zh';
  const who = (s: Pick<FlowStep, 'agent' | 'model'>) => (s.model ? prettyModel(s.model) : entryOf(s.agent)?.name ?? AGENT_NAMES[s.agent] ?? s.agent);
  const list = (names: string[]) => {
    if (names.length < 2) return names[0] ?? '';
    const head = names.slice(0, -1).join(zh ? '、' : ', ');
    return `${head}${zh ? ' 和 ' : ' and '}${names[names.length - 1]}`;
  };
  const times = (n: number) => (zh ? TIMES_ZH[n] ?? `${n} 次` : n === 1 ? 'once' : n === 2 ? 'twice' : `${n} times`);
  const build = (squash: boolean) => {
    const clauses = stagesOf(steps).map((g) => {
      const same = g.steps.every((s) => s.role === g.steps[0].role);
      const par = g.steps.length > 1;
      // 太长时并行组只说人数
      const names = par && squash ? (zh ? `${g.steps.length} 个 agent` : `${g.steps.length} agents`) : list(g.steps.map(who));
      const verb = same ? VERB[lang][g.steps[0].role][par ? 1 : 0] : zh ? '' : 'run';
      let c = zh ? `${names} ${par ? '并行' : ''}${verb || (par ? '' : '执行')}` : `${names} ${verb}${par ? ' in parallel' : ''}`;
      // 这一段的循环各用自己的次数（一段里有几条时取最大的）
      const n = maxLoopOf(g.steps, maxLoops);
      if (n > 0) {
        c += zh ? `，不通过最多返工${times(n)}` : ` and sends it back up to ${times(n)}`;
      }
      return c;
    });
    return clauses.join(zh ? '，' : ', ') + (zh ? '。' : '.');
  };
  let out = build(false);
  if (out.length > 140) out = build(true);
  if (out.length > 140) out = `${out.slice(0, 139)}…`;
  return zh ? out : out[0].toUpperCase() + out.slice(1);
}

/** 最常用的流程：一个 agent 执行，另一个审查 */
export function simpleSteps(executor: AgentId, reviewer: AgentId | null): FlowStep[] {
  const steps: FlowStep[] = [{ nodeId: 'exec', agent: executor, role: 'work', model: '', effort: '', fast: false }];
  if (reviewer && reviewer !== executor) steps.push({ nodeId: 'review', agent: reviewer, role: 'review', model: '', effort: '', fast: false });
  return steps;
}

/** 检查从界面或文件来的流程数据，去掉不合法的部分 */
export function sanitizeFlow(f: any): Flow | null {
  if (!f || typeof f !== 'object') return null;
  const str = (v: unknown, n = 80) => (typeof v === 'string' ? v.slice(0, n) : '');
  const num = (v: unknown) => (Number.isFinite(Number(v)) ? Math.round(Number(v)) : 0);
  const clean = (v: unknown) => (typeof v === 'string' && MODEL_ID_OR_EMPTY_RE.test(v) ? v : '');
  const isAgent = (a: unknown): a is AgentId => typeof a === 'string' && AGENT_ID_RE.test(a);
  const isRole = (r: unknown): r is StepRole => r === 'plan' || r === 'work' || r === 'review';
  const kindId = (k: unknown) => (typeof k === 'string' && /^[\w-]{1,40}$/.test(k) ? k : '');
  const nodes: FlowNode[] = (Array.isArray(f.nodes) ? f.nodes : []).filter((n: any) => n && isAgent(n.agent)).slice(0, 40).map((n: any) => {
    const goal = sanitizeGoal(n.goal);
    return {
      id: str(n.id, 40) || uid(), agent: n.agent, model: clean(n.model), effort: clean(n.effort), fast: !!n.fast,
      ...(n.ultracode === true && n.agent === 'cc' ? { ultracode: true } : {}),
      x: num(n.x), y: num(n.y), ...(isRole(n.role) ? { role: n.role } : {}), ...(kindId(n.kind) ? { kind: kindId(n.kind) } : {}),
      ...(goal ? { goal } : {}),
    };
  });
  const ids = new Set(nodes.map((n) => n.id));
  const frames: FlowFrame[] = (Array.isArray(f.frames) ? f.frames : []).filter((x: any) => x && isRole(x.role)).slice(0, 20).map((x: any) => ({
    id: str(x.id, 40) || uid(), role: x.role, ...(kindId(x.kind) ? { kind: kindId(x.kind) } : {}),
    x: num(x.x), y: num(x.y), w: Math.max(120, num(x.w)), h: Math.max(80, num(x.h)),
  }));
  const edges: FlowEdge[] = (Array.isArray(f.edges) ? f.edges : []).filter((e: any) => e && ids.has(e.from) && ids.has(e.to) && e.from !== e.to)
    .slice(0, 80).map((e: any) => {
      const max = clampLoops(e.max);
      return { id: str(e.id, 40) || uid(), from: e.from, to: e.to, ...(max != null ? { max } : {}) };
    });
  return {
    id: str(f.id, 40) || uid(), name: str(f.name, 60) || 'Flow', nodes: dropFrameKinds(nodes, frames), frames, edges,
    maxLoops: clampLoops(f.maxLoops) ?? 2, updatedAt: Date.now(),
    ...(typeof f.autoName === 'boolean' ? { autoName: f.autoName } : {}),
  };
}
