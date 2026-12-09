// 首次使用向导和“开始使用”清单的纯逻辑：哪一步、存什么、默认选谁、清单勾了哪些。
// 不碰 DOM 和网络，测试里直接用（见 test/onboarding.test.ts）。
import type { AgentHealth, AgentId, AppState, Lang, Onboarding, Settings, TaskSummary } from '../../shared/types.ts';
import { ONBOARDING_MAX_STEP } from '../../shared/types.ts';
import { isUserAgentId } from '../../shared/agents.ts';

/** 向导一共几步：agent、分工、项目、外观 */
export const WIZARD_STEPS = 4;
export type Outcome = NonNullable<Onboarding['outcome']>;

const clampStep = (n: number) => (Number.isInteger(n) ? Math.min(ONBOARDING_MAX_STEP, Math.max(0, n)) : 0);

/** 向导还开着：从没运行过，或关掉的时间是空的 */
export const wizardPending = (ob: Onboarding | undefined): boolean => !ob?.closedAt;

/** 现在要不要显示向导：只在首页、开场动画放完以后 */
export function shouldShowWizard(ob: Onboarding | undefined, ctx: { home: boolean; introDone: boolean }): boolean {
  return wizardPending(ob) && ctx.home && ctx.introDone;
}

/** 打开时停在哪一步（0..3）：存下来的那步；做完了的（>= 4）从头开始 */
export function resumeStep(ob: Onboarding | undefined): number {
  const s = ob?.step ?? 0;
  return Number.isInteger(s) && s >= 0 && s < WIZARD_STEPS ? s : 0;
}

/** 整个对象会被服务端替换：带上要留着的“隐藏清单”和结局 */
const keep = (ob: Onboarding | undefined): Partial<Onboarding> => ({
  ...(ob?.outcome ? { outcome: ob.outcome } : {}),
  ...(ob?.checklistHidden ? { checklistHidden: true } : {}),
});

/** 点“继续”后存的进度（向导还开着） */
export function stepPatch(ob: Onboarding | undefined, step: number): Onboarding {
  return { v: 1, closedAt: null, step: clampStep(step), ...keep(ob) };
}

/** 关掉向导：做完 / 稍后 / 跳过；步数留着，稍后再打开时接着来 */
export function closePatch(ob: Onboarding | undefined, outcome: Outcome, step: number, now = Date.now()): Onboarding {
  return { v: 1, ...keep(ob), closedAt: now, outcome, step: clampStep(step) };
}

/** 重新打开（清单里的“完成设置”、搜索里的“设置向导”）：稍后 / 跳过的接着上次那步，其余从头 */
export function reopenPatch(ob: Onboarding | undefined): Onboarding {
  const resume = ob?.outcome === 'later' || ob?.outcome === 'skipped';
  return { v: 1, closedAt: null, step: resume ? resumeStep(ob) : 0, ...keep(ob) };
}

/** 设置里的“重新运行设置向导”：从第一步开始，隐藏清单和结局照留 */
export function restartPatch(ob: Onboarding | undefined): Onboarding {
  return { v: 1, closedAt: null, step: 0, ...keep(ob) };
}

/** 隐藏“开始使用”清单 */
export function hideChecklistPatch(ob: Onboarding | undefined, now = Date.now()): Onboarding {
  return { v: 1, closedAt: ob?.closedAt ?? now, step: clampStep(ob?.step ?? 0), ...(ob?.outcome ? { outcome: ob.outcome } : {}), checklistHidden: true };
}

/** 第一次运行时按系统语言预选界面语言 */
export const langFromNavigator = (nav: string | undefined): Lang => ((nav ?? '').toLowerCase().startsWith('zh') ? 'zh' : 'en');

// ---------- 第 1 步：agent ----------

/**
 * 第 1 步“继续”时写的 agent 列表：本机找到的全部添加（按支持列表的顺序），没勾的放进“关掉”，
 * 以前添加了但这次没找到的留着（设置里仍显示“未找到”和安装方法）。
 */
export function agentsPatch(catalog: AgentId[], found: AgentId[], checked: Iterable<AgentId>, prevAdded: AgentId[], prevDisabled: AgentId[]): { agents: AgentId[]; disabledAgents: AgentId[] } {
  const f = new Set(found);
  const on = new Set(checked);
  const added = new Set([...found, ...prevAdded]);
  // 用户自己添加的 ACP agent 不在支持列表里：原样留在后面（不然向导会把它们从列表里去掉）
  const agents = [...catalog.filter((a) => added.has(a)), ...prevAdded.filter((a) => isUserAgentId(a) && !catalog.includes(a))];
  const off = new Set([...prevDisabled.filter((a) => !f.has(a)), ...found.filter((a) => !on.has(a))]);
  return { agents, disabledAgents: agents.filter((a) => off.has(a)) };
}

// ---------- 第 2 步：谁来做、谁审查 ----------

export interface RoleAgent { id: AgentId; health: AgentHealth }

/**
 * 默认的执行者和审查者：执行者优先用现在的（如果就绪），其次第一个就绪的；
 * 审查者是另一个 agent（同样优先就绪的），只有一个 agent 时不审查。
 */
export function pickRoles(cands: RoleAgent[], cur: Pick<Settings, 'executor' | 'reviewer'>): { executor: AgentId | null; reviewer: AgentId | null } {
  const ready = (a: RoleAgent) => a.health === 'ready';
  const has = (id: AgentId | null) => !!id && cands.some((a) => a.id === id);
  const isReady = (id: AgentId | null) => cands.some((a) => a.id === id && ready(a));
  const executor = (isReady(cur.executor) ? cur.executor : null)
    ?? cands.find(ready)?.id
    ?? (has(cur.executor) ? cur.executor : null)
    ?? cands[0]?.id ?? null;
  const others = cands.filter((a) => a.id !== executor);
  const reviewer = (cur.reviewer && others.some((a) => a.id === cur.reviewer && ready(a)) ? cur.reviewer : null)
    ?? others.find(ready)?.id
    ?? (cur.reviewer && others.some((a) => a.id === cur.reviewer) ? cur.reviewer : null)
    ?? others[0]?.id ?? null;
  return { executor, reviewer };
}

// ---------- “开始使用”清单 ----------

export type CheckId = 'agent' | 'project' | 'task' | 'review';
export const CHECK_IDS: CheckId[] = ['agent', 'project', 'task', 'review'];

/** 算“做完了”的侧栏状态（不含运行中、等回答、出错、空的） */
const FINISHED = new Set(['side.done', 'side.passed', 'side.reviewItems', 'side.compare']);
const finished = (t: TaskSummary) => !t.running && FINISHED.has(t.statusKey);

/** 清单的四项：有就绪的 agent、加过项目、跑完过一个任务、跑过带审查的流程 */
export function checklist(state: Pick<AppState, 'agents' | 'tasks' | 'settings'>): Record<CheckId, boolean> {
  return {
    agent: state.agents.some((a) => a.health === 'ready'),
    project: state.settings.projects.length > 0 || state.settings.recentProjects.length > 0,
    task: state.tasks.some(finished),
    review: state.tasks.some((t) => t.flow === 'review'),
  };
}

export const doneCount = (items: Record<CheckId, boolean>) => CHECK_IDS.filter((k) => items[k]).length;

/**
 * 清单显示不显示：向导关掉以后才有；隐藏了、四项都做完了不显示；
 * 老用户（升级时标记过的）已经跑完过任务的也不显示，免得打扰。
 */
export function checklistVisible(ob: Onboarding | undefined, items: Record<CheckId, boolean>): boolean {
  if (!ob?.closedAt || ob.checklistHidden) return false;
  if (doneCount(items) === CHECK_IDS.length) return false;
  if (ob.outcome === 'upgraded' && items.task) return false;
  return true;
}

/** 清单第一行要不要是“完成设置”（稍后 / 跳过关掉的） */
export const needsFinish = (ob: Onboarding | undefined) => !!ob?.closedAt && (ob.outcome === 'later' || ob.outcome === 'skipped');
