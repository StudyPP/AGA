// 运行前检查：续接的会话要换模型时提醒（换模型后服务商的提示缓存用不上）
import { stagesOf } from './flow.ts';
import { isSummaryStep } from './roles.ts';
import type { AgentId, AgentMessage, FlowMessage, FlowStep, Task } from './types.ts';

/** 计划中的一步：fresh = 开新会话（不续接、不记会话），不算换模型 */
export interface PlannedStep {
  agent: AgentId;
  /** 空 = 该 agent 的默认模型 */
  model?: string;
  fresh?: boolean;
  /** 流程里第几步（从 0 开始）；普通发送没有 */
  step?: number;
}

export interface ModelSwitch {
  agent: AgentId;
  from: string;
  to: string;
  step?: number;
}

/**
 * 流程的步骤按执行顺序排成计划，套用服务端的会话规则：
 * 并行的一组里同一个 agent 第二次出现开新会话；两个以上执行者能隔开时各自在工作副本里跑（也是新会话）；
 * 两个以上执行者隔不开时整组一个接一个在原来的会话里跑（都不是新会话）。
 * model 是界面上每个 agent 当前选的模型（步骤没指定模型时用它，和服务端一样）
 */
export function planFlow(steps: (Pick<FlowStep, 'agent' | 'model' | 'role' | 'group'> & { kind?: string })[], o: { isolate: boolean; model?: (a: AgentId) => string | undefined }): PlannedStep[] {
  const out: PlannedStep[] = [];
  for (const g of stagesOf(steps)) {
    const works = g.steps.filter((s) => s.role === 'work').length;
    const seq = works >= 2 && !o.isolate;
    const seen = new Set<AgentId>();
    g.steps.forEach((s, k) => {
      const multi = g.steps.length > 1;
      // 总结一步总是开新会话
      const fresh = isSummaryStep(s) || (multi && !seq && (seen.has(s.agent) || (works >= 2 && s.role === 'work')));
      seen.add(s.agent);
      out.push({ agent: s.agent, model: s.model || o.model?.(s.agent) || undefined, step: g.start + k, ...(fresh ? { fresh: true } : {}) });
    });
  }
  return out;
}

/** 这条消息是不是在任务的共享会话里跑的（并行分支、组里重复的 agent、总结是新会话；没真正跑起来的不算；
 * 两个以上执行者隔不开、一个接一个跑的组都在共享会话里） */
function inSession(t: Pick<Task, 'messages'>, m: AgentMessage): boolean {
  // 总结（每轮结束后的、流程里的“总结”一步）都开新会话，常用别的模型
  if (m.branch || m.role === 'summary') return false;
  if (m.status === 'error' && !m.text && !m.tools.length) return false;
  if (m.step == null || !m.flowId) return true;
  const f = t.messages.find((x): x is FlowMessage => x.kind === 'flow' && x.id === m.flowId);
  if (!f?.steps?.length) return true;
  const g = stagesOf(f.steps).find((x) => m.step! >= x.start && m.step! < x.start + x.steps.length);
  if (!g || g.steps.length < 2) return true;
  // 两个以上执行者却没有分支消息：这一组是一个接一个跑的
  const inStage = (x: AgentMessage) => x.flowId === m.flowId && x.step != null && x.step >= g.start && x.step < g.start + g.steps.length;
  if (g.steps.filter((s) => s.role === 'work').length >= 2 && !t.messages.some((x) => x.kind === 'agent' && inStage(x) && x.branch)) return true;
  return !g.steps.slice(0, m.step - g.start).some((s) => s.agent === m.agent);
}

/**
 * 按计划运行时哪些 agent 的会话会换模型。
 * 从任务里每个已有会话的 agent 最后一次（在会话里）用的模型开始，按顺序走计划：续接的一步模型不同就记一次，然后更新。
 * 模型为空时用 defaults 里该 agent 的默认模型；哪一边认不出模型就不提醒。同一 agent 的同一对模型只记一次
 */
export function modelSwitches(task: Pick<Task, 'sessions' | 'messages'> | null | undefined, planned: PlannedStep[],
  defaults: Partial<Record<AgentId, string | undefined>>): ModelSwitch[] {
  const eff = (a: AgentId, model?: string) => model || defaults[a] || undefined;
  // 每个 agent 会话当前的模型：null = 有会话但认不出模型；没有键 = 还没有会话
  const cur = new Map<AgentId, string | null>();
  if (task) {
    for (const a of Object.keys(task.sessions ?? {}) as AgentId[]) {
      if (!task.sessions[a]) continue;
      let last: AgentMessage | undefined;
      for (const m of task.messages) if (m.kind === 'agent' && m.agent === a && inSession(task, m)) last = m;
      cur.set(a, last ? eff(a, last.model) ?? null : null);
    }
  }
  const out: ModelSwitch[] = [];
  const seen = new Set<string>();
  for (const p of planned) {
    if (p.fresh) continue;
    const to = eff(p.agent, p.model);
    const from = cur.get(p.agent);
    if (from && to && from !== to) {
      const key = `${p.agent}\n${from}\n${to}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.push({ agent: p.agent, from, to, ...(p.step != null ? { step: p.step } : {}) });
      }
    }
    // 认不出这一步的模型：之后也没法比较
    cur.set(p.agent, to ?? null);
  }
  return out;
}
