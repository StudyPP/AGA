// 输入框的选择（单个代理 / 同时问所有代理 / 已保存的流程）跟着任务走：
// 打开一个任务时按这个任务最后一次运行（cycle）推出来；最后一次运行之后在输入框里又改过（这次打开 AGA 以来）时用改过的。
// 新任务（还没有消息）照旧用设置里的执行者和当前选中的流程；导入的历史会话用导入它的那个 agent。
import type { AgentId, Flow, FlowMessage, Task } from '../../shared/types.ts';
import { flowRuns } from './flowRuns.ts';

export interface ComposerChoice {
  mode: 'single' | 'all' | 'flow';
  /** 单个代理时的执行者；流程 / 同时问所有代理时是切回单个代理用的（没有时用设置里的） */
  agent?: AgentId;
  /** 审查者：null = 不审查；没有这一项 = 不改（用设置里记住的） */
  reviewer?: AgentId | null;
  /** 已保存流程的 id（mode 为 flow 时） */
  flowId?: string;
}

/** 流程库里能选的流程（有节点的） */
const usable = (flows: Flow[], id: string | undefined) => (id ? flows.find((f) => f.id === id && f.nodes.length > 0) : undefined);

/** 这次运行用的是哪个已保存的流程：新数据看 ref；旧数据没有 ref，按名字找（只有已保存的流程运行时带名字） */
function savedFlowOf(f: FlowMessage, flows: Flow[]): Flow | undefined {
  if (f.source !== 'manual') return undefined;
  if (f.ref) return usable(flows, f.ref);
  return f.name ? flows.find((x) => x.name === f.name && x.nodes.length > 0) : undefined;
}

/**
 * 任务最后一次运行（cycle）是怎么发的：
 * 单个代理（带不带审查）→ 单个代理、那个执行者（审查过或已交给审查者时也带上审查者，否则审查不改）；
 * 同时问所有代理 → 同时问所有代理；已保存的流程 → 选中它（删了就退回单个代理、第一步的 agent）；
 * 识别出来的、画了没保存的流程 → 单个代理、第一步的 agent。没有运行过时为 null。
 * mark：这次运行从哪条消息开始（同时问所有代理是它的 compare 消息），用来判断记住的选择是不是在它之后改的
 */
function lastCycle(task: Task, flows: Flow[]): { choice: ComposerChoice; mark: string } | null {
  const all = task.messages;
  let compareAt = -1;
  for (let i = all.length - 1; i >= 0; i--) if (all[i].kind === 'compare') { compareAt = i; break; }
  const asked = () => ({ choice: { mode: 'all' as const }, mark: all[compareAt].id });
  const runs = flowRuns(task);
  for (let k = runs.length - 1; k >= 0; k--) {
    const r = runs[k];
    const at = r.startId ? all.findIndex((m) => m.id === r.startId) : -1;
    if (compareAt > at) return asked();
    const first = r.flow.steps[0];
    if (!first) continue;
    const mark = r.startId ?? r.flow.id;
    if (r.solo) {
      // 只有审查（流程之后“再审一次”）：不是在输入框里选的，往前找
      if (first.role === 'review') continue;
      const rev = r.flow.steps.find((s, i) => i > 0 && s.role === 'review');
      return { choice: { mode: 'single', agent: first.agent, ...(rev ? { reviewer: rev.agent } : {}) }, mark };
    }
    const saved = savedFlowOf(r.flow, flows);
    return { choice: saved ? { mode: 'flow', flowId: saved.id, agent: first.agent } : { mode: 'single', agent: first.agent }, mark };
  }
  if (compareAt >= 0) return asked();
  // 导入的历史会话、记录还没转换（还没有消息）：用导入它的那个 agent（发消息时接着那个会话）
  return task.imported ? { choice: { mode: 'single', agent: task.imported.agent }, mark: '' } : null;
}

export function lastChoice(task: Task, flows: Flow[]): ComposerChoice | null { return lastCycle(task, flows)?.choice ?? null; }
/** 任务最后一次运行从哪条消息开始；还没有运行时为空字符串 */
export function cycleMark(task: Task): string { return lastCycle(task, [])?.mark ?? ''; }

/**
 * 能不能照着用：流程删了退回单个代理；执行者不可用（没装、停用了）时用 fallback（设置里的执行者）；
 * 审查者不可用时不改审查
 */
export function settleChoice(c: ComposerChoice, flows: Flow[], available: ReadonlySet<AgentId>, fallback: AgentId): ComposerChoice {
  const out: ComposerChoice = c.mode === 'flow' && !usable(flows, c.flowId) ? { mode: 'single', ...(c.agent ? { agent: c.agent } : {}) } : { ...c };
  if (out.agent && !available.has(out.agent)) out.agent = fallback;
  if (out.reviewer && (!available.has(out.reviewer) || out.reviewer === out.agent)) delete out.reviewer;
  return out;
}

// 这次打开 AGA 以来每个任务在最后一次运行之后、输入框里改过的选择（切换任务、第一次发送后新建任务重新挂载输入框时还在）。
// mark 是改的时候最后一次运行的 mark：之后又运行过（换了 agent、识别出流程、采用了某个回答……）就不再用它，按最后一次运行；
// 没有 mark（从流程页选了流程回到任务）时下次打开先用它，再记上当时的 mark
export interface KeptChoice { choice: ComposerChoice; mark?: string }
const memory = new Map<string, KeptChoice>();

export function rememberChoice(taskId: string, c: ComposerChoice, mark: string) { memory.set(taskId, { choice: c, mark }); }
/** 从流程页选了流程回到任务：只记这几项，没写的几项按最后一次运行 */
export function patchChoice(taskId: string, patch: ComposerChoice) { memory.set(taskId, { choice: patch }); }

/**
 * 打开任务时输入框从哪个选择开始：最后一次运行之后改过的选择优先（缺的几项按最后一次运行补上），其次按最后一次运行；
 * 都没有时为 null（用默认）。memo 给测试用
 */
export function startChoice(task: Task, flows: Flow[], available: ReadonlySet<AgentId>, fallback: AgentId, memo: Map<string, KeptChoice> = memory): ComposerChoice | null {
  const last = lastCycle(task, flows);
  const mark = last?.mark ?? '';
  const k = memo.get(task.id);
  const m = k && (k.mark === undefined || k.mark === mark) ? k.choice : undefined;
  // 没有 mark 的用过一次就记上现在的 mark：之后再运行就按运行
  if (k && k.mark === undefined) memo.set(task.id, { choice: k.choice, mark });
  const c = m ? { ...last?.choice, ...m } : last?.choice;
  return c ? settleChoice(c, flows, available, fallback) : null;
}
