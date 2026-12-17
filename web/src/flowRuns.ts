// 任务里每次流程运行（一次运行 = 一个 cycle）的状态：每一步在跑 / 完成 / 失败 / 等回答、每一步的消息、循环了几次。
// 单个 agent 的对话也是 cycle：连着发给同一个 agent 的算一次，换了 agent、改用流程或“同时问所有代理”算下一次。
// 纯计算，不碰界面；对话顶部的接力条、左边的竖向流程图、输入框上方的流程条都用它。
import type { AgentId, AgentMessage, FlowMessage, FlowStep, Task } from '../../shared/types.ts';
import { isRoundSummary } from '../../shared/types.ts';
import { stagesOf } from '../../shared/flow.ts';
import type { RailStatus } from './RelayRail.tsx';

export interface FlowRun {
  flow: FlowMessage;
  /** 第几次运行（从 0 开始，只数有步骤的流程） */
  cycle: number;
  /** 每一步的状态 */
  status: Record<number, RailStatus>;
  /** 每一步这一轮的消息（按时间） */
  msgs: Record<number, AgentMessage[]>;
  /** 每一步这一轮实际用的模型（按下标；还没跑的没有）：选“默认”的步骤跑过以后写它，不随后来改的设置变 */
  ran: Record<number, string>;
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
  /** 单个 agent 的对话（不是流程）：flow 是按它拼出来的，没有对应的概览消息 */
  solo?: boolean;
  /** 对话里这次运行从哪条消息开始（流程是概览消息；单个 agent 是第一条用户消息，没有用户消息时是它的第一条消息） */
  startId?: string;
  /** 这次运行结束后自动写的总结（不是其中的一步；对话里排在这次运行后面） */
  summary?: AgentMessage;
}

/**
 * 任务里所有的运行，按时间先后：流程每次只看它的概览消息到下一条概览消息之间的消息；
 * 不属于任何流程的消息按单个 agent 分段（见 soloRuns）
 */
export function flowRuns(task: Task, now = Date.now()): FlowRun[] {
  const all = task.messages;
  const at: number[] = [];
  all.forEach((m, i) => { if (m.kind === 'flow') at.push(i); });
  const found: { pos: number; run: FlowRun }[] = [];
  at.forEach((fi, k) => {
    const flow = all[fi] as FlowMessage;
    if (!flow.steps.length) return;
    found.push({ pos: fi, run: oneRun(task, flow, all.slice(fi + 1, at[k + 1] ?? all.length), 0) });
  });
  const claimed = new Set(found.flatMap((f) => [...f.run.mine.keys()]));
  found.push(...soloRuns(task, claimed, now));
  found.sort((a, b) => a.pos - b.pos);
  return found.map((f, i) => { f.run.cycle = i; return f.run; });
}

/** 执行结束后多久还等着审查开始（准备 diff 很慢时也够） */
const REVIEW_GAP_MS = 10 * 60_000;

/** 单个 agent 的一段对话 */
interface Seg {
  /** 执行的 agent（只有审查时为 null） */
  exec: AgentId | null;
  work: AgentMessage[];
  review: AgentMessage[];
  pos: number;
  /** 从哪条消息开始：前面有用户消息时是它，否则是这一段的第一条 */
  startId: string;
  at: number;
  /** 执行完了、审查还没出来（服务端在准备 diff）：审查者知道时是它 */
  pendingReview?: AgentId | '';
  summary?: AgentMessage;
}

/**
 * 单个 agent 的对话：不属于流程（没有概览消息）的消息，连着发给同一个 agent 的算一次运行。
 * 换了 agent、中间有流程或“同时问所有代理”就开始下一次。审查（自动审查、“再审一次”）算在它审的那次里，
 * 是它的第二步；前面没有单个 agent 的对话时（流程之后再审一次）自己算一次。
 * claimed：已经算进流程的消息（旧数据没标 flowId，按位置算进去的）
 */
function soloRuns(task: Task, claimed: Set<string>, now: number): { pos: number; run: FlowRun }[] {
  const all = task.messages;
  const flowIds = new Set(all.flatMap((m) => (m.kind === 'flow' ? [m.id] : [])));
  const segs: Seg[] = [];
  // 每次运行（flowId）的执行消息在哪一段：它的审查跟着它，不管中间又发了什么
  const byRun = new Map<string, Seg>();
  let cur: Seg | null = null;
  // 最近一条还没算进哪一段的用户消息（新的一段从它开始）
  let user: { id: string; pos: number; at: number } | null = null;
  const open = (exec: AgentId | null, m: AgentMessage, pos: number): Seg => {
    const seg: Seg = { exec, work: [], review: [], pos: user?.pos ?? pos, startId: user?.id ?? m.id, at: user?.at ?? m.at };
    segs.push(seg);
    user = null;
    return seg;
  };
  all.forEach((m, pos) => {
    if (m.kind === 'user') { user = { id: m.id, pos, at: m.at }; return; }
    // 流程、“同时问所有代理”：这一段结束
    if (m.kind === 'flow' || m.kind === 'compare') { cur = null; user = null; return; }
    if (m.kind !== 'agent' || m.compareId) return;
    if (claimed.has(m.id) || (m.flowId && flowIds.has(m.flowId))) { cur = null; user = null; return; }
    // 每轮结束后的总结：挂在它总结的那一段上，不算一步、不开新的一段
    if (isRoundSummary(m)) {
      const owner = m.flowId ? byRun.get(m.flowId) : undefined;
      if (owner) owner.summary = m;
      return;
    }
    if (m.role === 'review') {
      const owner = m.flowId ? byRun.get(m.flowId) : undefined;
      // 审的是前面那一段（中间又发给了别的 agent）：放回那一段，当前这段和用户消息不动
      if (owner && owner !== cur) { owner.review.push(m); return; }
      cur ??= open(null, m, pos);
      cur.review.push(m);
    } else {
      if (!cur || cur.exec !== m.agent) cur = open(m.agent, m, pos);
      cur.work.push(m);
      if (m.flowId) byRun.set(m.flowId, cur);
    }
    // 这一段里用过的用户消息不再拿来开新的一段
    user = null;
  });
  // 最后一段刚执行完、审查还没开始（服务端在准备 diff）：还算在跑，免得看着像结束了。
  // 只看刚结束的：那时 AGA 退出了的话审查永远不会来
  const lastSeg = segs[segs.length - 1];
  const w = lastSeg?.work[lastSeg.work.length - 1];
  if (w && w.status === 'done' && w.step === 0 && w.flowId && now - (w.endedAt ?? w.at) < REVIEW_GAP_MS && !lastSeg.review.some((r) => r.flowId === w.flowId)) {
    const after = all.slice(all.indexOf(w) + 1);
    if (after.every((x) => x.kind === 'note' && (x.key === 'note.handedToReview' || x.key === 'note.planToReview'))) {
      const note = after.find((x) => x.kind === 'note');
      const r = note?.kind === 'note' ? note.vars?.reviewer : undefined;
      lastSeg.pendingReview = (r as AgentId | undefined) ?? '';
    }
  }
  return segs.map((seg) => ({ pos: seg.pos, run: soloRun(task, seg) }));
}

/** 单个 agent 的一段 → 一次运行：第 0 步是执行的 agent，有审查时第 1 步是（最近的）审查者 */
function soloRun(task: Task, seg: Seg): FlowRun {
  const lists = [seg.work, seg.review].filter((l) => l.length);
  // 步骤的模型、强度写最近一次实际用的（单个 agent 没有“流程里选的模型”）
  const steps: FlowStep[] = lists.map((l, i) => {
    const last = l[l.length - 1];
    const review = l === seg.review;
    return {
      nodeId: `solo-${i}`, agent: last.agent, role: review ? 'review' : last.role === 'plan' ? 'plan' : 'work',
      model: last.model ?? '', effort: last.effort ?? '', fast: !!last.fast, ...(last.ultracode ? { ultracode: true } : {}),
    };
  });
  const msgs: Record<number, AgentMessage[]> = {};
  const mine = new Map<string, number>();
  lists.forEach((l, i) => { msgs[i] = l; for (const m of l) mine.set(m.id, i); });
  const status: Record<number, RailStatus> = {};
  lists.forEach((l, i) => { status[i] = stepStatus(l); });
  // 等着审查的那一步：审查者知道了（交接的提示出来了）、这一段还没有审查时画出来
  if (seg.pendingReview && !seg.review.length) {
    steps.push({ nodeId: `solo-${steps.length}`, agent: seg.pendingReview, role: 'review', model: '', effort: '', fast: false });
    status[steps.length - 1] = 'pending';
  }
  const every = lists.flat();
  // 总结还在写：这次运行还没完
  const running = every.some((m) => m.status === 'running') || seg.pendingReview != null || seg.summary?.status === 'running';
  if (seg.summary) every.push(seg.summary);
  const ps = task.paused ? mine.get(task.paused.messageId) : undefined;
  const waiting = ps ?? null;
  if (ps != null) status[ps] = 'waiting';
  const flow: FlowMessage = { kind: 'flow', id: `solo-${seg.startId}`, at: seg.at, steps, maxLoops: 0, source: 'manual', live: running };
  return {
    flow, cycle: 0, status, msgs, ran: ranModels(msgs), mine, loops: 0, loopsBy: {}, lastLoop: null,
    start: seg.at, end: running ? null : Math.max(...every.map((m) => m.endedAt ?? m.at)), waiting, solo: true, startId: seg.startId,
    ...(seg.summary ? { summary: seg.summary } : {}),
  };
}

/**
 * 用时：流程是开始到结束；单个 agent 的对话是每条消息跑了多久加起来（中间用户没发消息的时间不算）。
 * list 给了时只算这一步的消息
 */
export function runElapsed(run: FlowRun, now: number, list?: AgentMessage[]): number {
  const own = (l: AgentMessage[]) => l.reduce((n, m) => n + Math.max(0, (m.status === 'running' ? now : m.endedAt ?? m.at) - m.at), 0);
  if (list) {
    if (run.solo) return own(list);
    if (!list.length) return 0;
    const to = list.some((m) => m.status === 'running') ? now : Math.max(0, ...list.map((m) => m.endedAt ?? m.at));
    return to - list[0].at;
  }
  if (run.solo) return own(Object.values(run.msgs).flat());
  return (run.end ?? now) - run.start;
}

/** 一步的状态：在跑的算在跑，否则看最后一条 */
function stepStatus(list: AgentMessage[]): RailStatus {
  const tail = list[list.length - 1];
  return list.some((m) => m.status === 'running') ? 'running'
    : tail.status === 'error' ? 'failed'
      : tail.status === 'stopped' ? 'stopped'
        : tail.status === 'done' ? 'done' : 'pending';
}

/** 一次流程运行：回到前面时后面的步骤重新算 */
function oneRun(task: Task, flow: FlowMessage, after: Task['messages'], cycle: number): FlowRun {
  // 新版服务端给流程标了 live、给每条消息标了 flowId：只认这次运行的消息；旧数据按位置猜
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
  let summary: AgentMessage | undefined;
  for (const m of after) {
    if (m.kind === 'user') { if (!answers.has(m.text)) stray = true; continue; }
    if (m.kind !== 'agent' || m.compareId) continue;
    const fid = m.flowId;
    // 流程之后又发了别的（比如普通的“做 + 审”、再审一次）：这些消息不属于这个流程，这次运行就算结束了
    if (stamped ? fid !== flow.id : fid ? fid !== flow.id : stray) continue;
    // 每轮结束后的总结：不是一步，记在这次运行上
    if (isRoundSummary(m)) {
      summary = m;
      if (m.status === 'running') running = true;
      end = Math.max(end, m.endedAt ?? m.at);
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
    status[i] = stepStatus(list);
  });
  // 在等用户回答的那一步（只有提问的那条消息属于这次运行时才算）
  let waiting: number | null = null;
  const ps = task.paused ? mine.get(task.paused.messageId) : undefined;
  if (ps != null) { waiting = ps; status[ps] = 'waiting'; }
  // 两步之间（服务端在算改动、开工作区）也算在跑：服务端标了 live 就继续计时
  return {
    flow, cycle, startId: flow.id, status, msgs, ran: ranModels(msgs), mine, loops, loopsBy, lastLoop, start: flow.at, end: running || flow.live ? null : end, waiting,
    ...(summary ? { summary } : {}),
  };
}

/** 每一步实际用的模型：这一步最后一条记了模型的消息（运行时按当时的设置记下） */
function ranModels(msgs: Record<number, AgentMessage[]>): Record<number, string> {
  const out: Record<number, string> = {};
  for (const [i, list] of Object.entries(msgs)) {
    const m = [...list].reverse().find((x) => x.model);
    if (m?.model) out[Number(i)] = m.model;
  }
  return out;
}
