// 流程：画布上的节点、框、连线 ⇄ 按顺序执行的步骤（可以有并行的组）。服务端和界面共用。
import type { AgentId, Flow, FlowEdge, FlowFrame, FlowNode, FlowStep, StepRole } from './types.ts';
import { AGENT_ID_RE, AGENT_NAMES } from './types.ts';
import { sanitizeGoal } from './roles.ts';
import { entryOf } from './agents.ts';

export const NODE_W = 196;
export const NODE_H = 76;

export const uid = () => Math.random().toString(36).slice(2, 10);

/** 节点中心落在哪个框里（重叠时取面积最小的框） */
export function frameOf(n: FlowNode, frames: FlowFrame[]): FlowFrame | undefined {
  const cx = n.x + NODE_W / 2;
  const cy = n.y + NODE_H / 2;
  return frames
    .filter((f) => cx >= f.x && cx <= f.x + f.w && cy >= f.y && cy <= f.y + f.h)
    .sort((a, b) => a.w * a.h - b.w * b.h)[0];
}

/** 节点的角色：所在的框决定；不在框里时用节点自己的角色，默认“执行” */
export function roleOf(n: FlowNode, frames: FlowFrame[]): StepRole {
  return frameOf(n, frames)?.role ?? n.role ?? 'work';
}

/** 节点的分工：所在的框决定；不在框里时用节点自己的 */
export function kindOf(n: FlowNode, frames: FlowFrame[]): string | undefined {
  const f = frameOf(n, frames);
  return f ? f.kind || undefined : n.kind || undefined;
}

/**
 * 把画布编译成按顺序执行的步骤。
 * - 连线决定先后；没有连线的节点按从左到右、从上到下排。
 * - 指回前面节点的连线是“循环”：审查不通过时回到那一步重做。
 * - 从同一个节点分出去的几个节点（前驱相同），或汇到同一个节点的几个起点，是并行的一组：同时运行。
 */
export function compileFlow(flow: Pick<Flow, 'nodes' | 'frames' | 'edges'>): FlowStep[] {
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
    const step: FlowStep = { nodeId: n.id, agent: n.agent, role, model: n.model, effort: n.effort, fast: n.fast };
    const kind = kindOf(n, flow.frames);
    if (kind) step.kind = kind;
    if (groupOf.has(n.id)) step.group = groupOf.get(n.id);
    if (role === 'review' && n.goal) step.goal = n.goal;
    if (loop && index.has(loop.to)) step.loopTo = index.get(loop.to);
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
}
export const MINI_OPTS: MiniOpts = { nodeW: 136, nodeH: 42, colGap: 40, rowGap: 6, lane: 26, groupPad: 4 };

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
 * 相邻两列的连线在列间中点交汇（1→1 是一条直线），循环画成节点上方的虚线弧。坐标都是像素，纯函数。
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
  const r1 = (v: number) => Math.round(v * 10) / 10;
  const links: MiniLink[] = [];
  for (let k = 0; k < stages.length - 1; k++) {
    // 并行组的连线从外框边上出发 / 进入，不穿过外框的内边距
    const padA = stages[k].steps.length > 1 ? o.groupPad : 0;
    const padB = stages[k + 1].steps.length > 1 ? o.groupPad : 0;
    const mx = k * (o.nodeW + o.colGap) + o.nodeW + o.colGap / 2;
    const one = stages[k].steps.length === 1 && stages[k + 1].steps.length === 1;
    for (const n of nodes.filter((x) => x.stage === k)) {
      const x1 = n.x + n.w + padA; const y1 = n.y + n.h / 2;
      const c = (mx - x1) * 0.6;
      links.push({ gap: k, step: n.i, side: 'out', d: one ? `M ${x1} ${r1(y1)} L ${mx} ${r1(cy)}` : `M ${x1} ${r1(y1)} C ${r1(x1 + c)} ${r1(y1)}, ${r1(mx - c)} ${r1(cy)}, ${mx} ${r1(cy)}` });
    }
    for (const n of nodes.filter((x) => x.stage === k + 1)) {
      const x2 = n.x - padB; const y2 = n.y + n.h / 2;
      const c = (x2 - mx) * 0.6;
      links.push({
        gap: k, step: n.i, side: 'in',
        d: one ? `M ${mx} ${r1(cy)} L ${x2} ${r1(y2)}` : `M ${mx} ${r1(cy)} C ${r1(mx + c)} ${r1(cy)}, ${r1(x2 - c)} ${r1(y2)}, ${x2} ${r1(y2)}`,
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
export function flowFromSteps(steps: Omit<FlowStep, 'nodeId'>[], name: string, maxLoops: number, lang: 'zh' | 'en' = 'zh'): Flow {
  const stages = stagesOf(steps);
  const nodes: FlowNode[] = [];
  const nodeOf: FlowNode[] = [];
  const tallest = Math.max(1, ...stages.map((g) => g.steps.length));
  stages.forEach((g, col) => {
    g.steps.forEach((s, row) => {
      const n: FlowNode = {
        id: uid(), agent: s.agent, model: s.model, effort: s.effort, fast: s.fast, role: s.role,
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
  steps.forEach((s, i) => { if (s.loopTo != null && nodeOf[s.loopTo]) edges.push({ id: uid(), from: nodeOf[i].id, to: nodeOf[s.loopTo].id }); });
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
  return { id: uid(), name: auto ? flowName(steps, maxLoops, lang) : name, nodes, frames, edges, maxLoops, updatedAt: Date.now(), ...(auto ? { autoName: true } : {}) };
}

// ---------- 自动起名 ----------

const SHORT: Record<string, string> = { cc: 'Claude', cx: 'Codex', ag: 'Antigravity' };
const ROLE_WORD: Record<'zh' | 'en', Record<StepRole, string>> = {
  zh: { plan: '计划', work: '执行', review: '审查' },
  en: { plan: 'plans', work: 'builds', review: 'reviews' },
};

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

/**
 * 按步骤给流程起一个有意义又不长的名字：“Sonnet 计划 → Codex 执行 → Claude 审查 ↻2”。
 * 太长时去掉角色词，只留模型 / 软件。
 */
export function flowName(steps: Pick<FlowStep, 'agent' | 'model' | 'role' | 'loopTo' | 'group'>[], maxLoops: number, lang: 'zh' | 'en'): string {
  if (!steps.length) return '';
  const label = (s: Pick<FlowStep, 'agent' | 'model'>) => (s.model ? prettyModel(s.model) : SHORT[s.agent] ?? AGENT_NAMES[s.agent] ?? s.agent);
  const loop = steps.some((s) => s.loopTo != null) && maxLoops > 0 ? ` ↻${maxLoops}` : '';
  const stages = stagesOf(steps);
  // 并行的一组：“Codex + Gemini 4 Neon 执行”
  const full = stages.map((g) => {
    const role = g.steps.every((s) => s.role === g.steps[0].role) ? ` ${ROLE_WORD[lang][g.steps[0].role]}` : '';
    return `${g.steps.map(label).join(' + ')}${role}`;
  }).join(' → ') + loop;
  if (full.length <= (lang === 'zh' ? 38 : 50)) return full;
  const short = stages.map((g) => g.steps.map(label).join(' + ')).join(' → ') + loop;
  return short.length <= 40 ? short : `${short.slice(0, 39)}…`;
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
export function flowSentence(steps: Pick<FlowStep, 'agent' | 'model' | 'role' | 'loopTo' | 'group'>[], maxLoops: number, lang: 'zh' | 'en'): string {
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
      if (maxLoops > 0 && g.steps.some((s) => s.loopTo != null)) {
        c += zh ? `，不通过最多返工${times(maxLoops)}` : ` and sends it back up to ${times(maxLoops)}`;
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
  const clean = (v: unknown) => (typeof v === 'string' && /^[\w.:-]{0,80}$/.test(v) ? v : '');
  const isAgent = (a: unknown): a is AgentId => typeof a === 'string' && AGENT_ID_RE.test(a);
  const isRole = (r: unknown): r is StepRole => r === 'plan' || r === 'work' || r === 'review';
  const kindId = (k: unknown) => (typeof k === 'string' && /^[\w-]{1,40}$/.test(k) ? k : '');
  const nodes: FlowNode[] = (Array.isArray(f.nodes) ? f.nodes : []).filter((n: any) => n && isAgent(n.agent)).slice(0, 40).map((n: any) => {
    const goal = sanitizeGoal(n.goal);
    return {
      id: str(n.id, 40) || uid(), agent: n.agent, model: clean(n.model), effort: clean(n.effort), fast: !!n.fast,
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
    .slice(0, 80).map((e: any) => ({ id: str(e.id, 40) || uid(), from: e.from, to: e.to }));
  return {
    id: str(f.id, 40) || uid(), name: str(f.name, 60) || 'Flow', nodes, frames, edges,
    maxLoops: Math.min(5, Math.max(0, num(f.maxLoops ?? 2))), updatedAt: Date.now(),
    ...(typeof f.autoName === 'boolean' ? { autoName: f.autoName } : {}),
  };
}
