// 流程：画布上的节点、框、连线 ⇄ 按顺序执行的步骤。服务端和界面共用。
import type { AgentId, Flow, FlowEdge, FlowFrame, FlowNode, FlowStep, StepRole } from './types.ts';

export const NODE_W = 196;
export const NODE_H = 76;

export const uid = () => Math.random().toString(36).slice(2, 10);

/** 节点的角色：节点中心落在哪个框里（重叠时取面积最小的框）；不在框里时用节点自己的角色，默认“执行” */
export function roleOf(n: FlowNode, frames: FlowFrame[]): StepRole {
  const cx = n.x + NODE_W / 2;
  const cy = n.y + NODE_H / 2;
  const hit = frames
    .filter((f) => cx >= f.x && cx <= f.x + f.w && cy >= f.y && cy <= f.y + f.h)
    .sort((a, b) => a.w * a.h - b.w * b.h)[0];
  return hit?.role ?? n.role ?? 'work';
}

/**
 * 把画布编译成顺序执行的步骤。
 * - 连线决定先后；没有连线的节点按从左到右、从上到下排。
 * - 指回前面节点的连线是“循环”：审查不通过时回到那一步重做。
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
  const order: FlowNode[] = [];
  while (ready.length) {
    ready.sort((a, b) => pos(a) - pos(b));
    const n = ready.shift()!;
    order.push(n);
    for (const e of fwd.filter((x) => x.from === n.id)) {
      const d = (indeg.get(e.to) ?? 0) - 1;
      indeg.set(e.to, d);
      if (d === 0) ready.push(byId.get(e.to)!);
    }
  }
  const index = new Map(order.map((n, i) => [n.id, i]));
  return order.map((n) => {
    const loop = [...back].find((e) => e.from === n.id);
    const step: FlowStep = { nodeId: n.id, agent: n.agent, role: roleOf(n, flow.frames), model: n.model, effort: n.effort, fast: n.fast };
    if (loop && index.has(loop.to)) step.loopTo = index.get(loop.to);
    return step;
  });
}

const FRAME_PAD = 28;
const COL = 250;

/** 把步骤排成画布：从左到右一列一个，连续相同角色的步骤放进同一个框，循环画成回边 */
/** name 为空时按步骤自动起名 */
export function flowFromSteps(steps: Omit<FlowStep, 'nodeId'>[], name: string, maxLoops: number, lang: 'zh' | 'en' = 'zh'): Flow {
  const nodes: FlowNode[] = steps.map((s, i) => ({
    id: uid(), agent: s.agent, model: s.model, effort: s.effort, fast: s.fast, role: s.role,
    x: 80 + i * COL, y: 150,
  }));
  const edges: FlowEdge[] = [];
  for (let i = 1; i < nodes.length; i++) edges.push({ id: uid(), from: nodes[i - 1].id, to: nodes[i].id });
  steps.forEach((s, i) => { if (s.loopTo != null && nodes[s.loopTo]) edges.push({ id: uid(), from: nodes[i].id, to: nodes[s.loopTo].id }); });
  const frames: FlowFrame[] = [];
  let start = 0;
  for (let i = 1; i <= steps.length; i++) {
    if (i === steps.length || steps[i].role !== steps[start].role) {
      frames.push({
        id: uid(), role: steps[start].role,
        x: nodes[start].x - FRAME_PAD, y: nodes[start].y - FRAME_PAD - 18,
        w: (i - start - 1) * COL + NODE_W + FRAME_PAD * 2, h: NODE_H + FRAME_PAD * 2 + 18,
      });
      start = i;
    }
  }
  const auto = !name;
  return { id: uid(), name: auto ? flowName(steps, maxLoops, lang) : name, nodes, frames, edges, maxLoops, updatedAt: Date.now(), ...(auto ? { autoName: true } : {}) };
}

// ---------- 自动起名 ----------

const SHORT: Record<AgentId, string> = { cc: 'Claude', cx: 'Codex', ag: 'Antigravity' };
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
export function flowName(steps: Pick<FlowStep, 'agent' | 'model' | 'role' | 'loopTo'>[], maxLoops: number, lang: 'zh' | 'en'): string {
  if (!steps.length) return '';
  const label = (s: Pick<FlowStep, 'agent' | 'model'>) => (s.model ? prettyModel(s.model) : SHORT[s.agent]);
  const loop = steps.some((s) => s.loopTo != null) && maxLoops > 0 ? ` ↻${maxLoops}` : '';
  const full = steps.map((s) => `${label(s)} ${ROLE_WORD[lang][s.role]}`).join(' → ') + loop;
  if (full.length <= (lang === 'zh' ? 38 : 50)) return full;
  const short = steps.map(label).join(' → ') + loop;
  return short.length <= 40 ? short : `${short.slice(0, 39)}…`;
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
  const isAgent = (a: unknown): a is AgentId => a === 'cc' || a === 'cx' || a === 'ag';
  const isRole = (r: unknown): r is StepRole => r === 'plan' || r === 'work' || r === 'review';
  const nodes: FlowNode[] = (Array.isArray(f.nodes) ? f.nodes : []).filter((n: any) => n && isAgent(n.agent)).slice(0, 40).map((n: any) => ({
    id: str(n.id, 40) || uid(), agent: n.agent, model: clean(n.model), effort: clean(n.effort), fast: !!n.fast,
    x: num(n.x), y: num(n.y), ...(isRole(n.role) ? { role: n.role } : {}),
  }));
  const ids = new Set(nodes.map((n) => n.id));
  const frames: FlowFrame[] = (Array.isArray(f.frames) ? f.frames : []).filter((x: any) => x && isRole(x.role)).slice(0, 20).map((x: any) => ({
    id: str(x.id, 40) || uid(), role: x.role, x: num(x.x), y: num(x.y), w: Math.max(120, num(x.w)), h: Math.max(80, num(x.h)),
  }));
  const edges: FlowEdge[] = (Array.isArray(f.edges) ? f.edges : []).filter((e: any) => e && ids.has(e.from) && ids.has(e.to) && e.from !== e.to)
    .slice(0, 80).map((e: any) => ({ id: str(e.id, 40) || uid(), from: e.from, to: e.to }));
  return {
    id: str(f.id, 40) || uid(), name: str(f.name, 60) || 'Flow', nodes, frames, edges,
    maxLoops: Math.min(5, Math.max(0, num(f.maxLoops ?? 2))), updatedAt: Date.now(),
    ...(typeof f.autoName === 'boolean' ? { autoName: f.autoName } : {}),
  };
}
