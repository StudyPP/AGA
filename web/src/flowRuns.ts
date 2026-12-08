// 任务里每次流程运行（一次运行 = 一个 cycle）的状态：每一步在跑 / 完成 / 失败 / 等回答、每一步的消息、循环了几次。
// 纯计算，不碰界面；对话顶部的接力条、左边的竖向流程图、输入框上方的流程条都用它。
import type { AgentMessage, FlowMessage, Task } from '../../shared/types.ts';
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
}

/** 任务里所有的流程运行，按时间先后；每次只看它的概览消息到下一条概览消息之间的消息 */
export function flowRuns(task: Task): FlowRun[] {
  const all = task.messages;
  const at: number[] = [];
  all.forEach((m, i) => { if (m.kind === 'flow') at.push(i); });
  const out: FlowRun[] = [];
  at.forEach((fi, k) => {
    const flow = all[fi] as FlowMessage;
    if (!flow.steps.length) return;
    const run = oneRun(task, flow, all.slice(fi + 1, at[k + 1] ?? all.length), out.length);
    out.push(run);
  });
  return out;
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
  for (const m of after) {
    if (m.kind === 'user') { if (!answers.has(m.text)) stray = true; continue; }
    if (m.kind !== 'agent' || m.compareId) continue;
    const fid = m.flowId;
    // 流程之后又发了别的（比如普通的“做 + 审”、再审一次）：这些消息不属于这个流程，这次运行就算结束了
    if (stamped ? fid !== flow.id : fid ? fid !== flow.id : stray) continue;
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
    const tail = list[list.length - 1];
    status[i] = list.some((m) => m.status === 'running') ? 'running'
      : tail.status === 'error' ? 'failed'
        : tail.status === 'stopped' ? 'stopped'
          : tail.status === 'done' ? 'done' : 'pending';
  });
  // 在等用户回答的那一步（只有提问的那条消息属于这次运行时才算）
  let waiting: number | null = null;
  const ps = task.paused ? mine.get(task.paused.messageId) : undefined;
  if (ps != null) { waiting = ps; status[ps] = 'waiting'; }
  // 两步之间（服务端在算改动、开工作区）也算在跑：服务端标了 live 就继续计时
  return { flow, cycle, status, msgs, ran: ranModels(msgs), mine, loops, loopsBy, lastLoop, start: flow.at, end: running || flow.live ? null : end, waiting };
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
