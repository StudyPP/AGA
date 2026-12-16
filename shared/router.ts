// 任务描述理解层：从一句话里识别“让谁做什么、按什么顺序、是否循环”，把任务拆给对应的 agent。
// 例如“把静夜思写进 md 然后仿写两首，之后 codex 评价一下” → Claude Code 执行 → Codex 审查，
// 而不是让 Claude Code 自己去找 Codex。纯规则、即时；更复杂的描述可以在流程页让 AI 来画。
import type { AgentId, FlowStep, ModelOption, StepRole } from './types.ts';

export interface RouteContext {
  executor: AgentId;
  reviewer: AgentId | null;
  /** 各 agent 的模型列表，用来识别“opus”“gpt-5.5”这类模型名 */
  catalogs: Partial<Record<AgentId, ModelOption[]>>;
}

export interface RouteResult {
  /** 是否在描述里找到了明确的分工（提到了 agent 或模型） */
  matched: boolean;
  steps: FlowStep[];
  /** 描述里要求“循环 / 直到通过” */
  loop: boolean;
}

const AGENT_WORDS: Record<AgentId, RegExp> = {
  cc: /claude(?:\s*code)?|克劳德|\bcc\b/gi,
  cx: /codex|\bcx\b/gi,
  ag: /antigravity|反重力|\bagy\b|gemini/gi,
};

// 顺序分隔：标点和“然后 / 之后 / 再 / 最后 / 做完 …”
const SPLIT = /[。；;！!？?\n]+|[，,](?!\s*\d)|然后|之后|接着|随后|最后|再由|再让|再交给|完成后|做完(?:后|之后)?|写完(?:后|之后)?|改完(?:后|之后)?|\bthen\b|\bafter(?:wards| that)?\b|\bfinally\b|\bnext\b|->|→|=>/gi;

const ROLE_WORDS: [StepRole, RegExp][] = [
  ['review', /评价|评审|审查|审核|审阅|复审|检查|核查|核对|点评|评估|把关|挑(?:错|毛病)|看(?:一)?看|看一下|过目|review|check|critique|audit|verify|evaluate|assess|look over/i],
  ['plan', /计划|规划|出(?:个)?方案|定方案|拆解|思路|\bplan(?:s|ned|ning)?\b|outline|design doc/i],
  ['work', /执行|实现|完成|编写|仿写|写|做|改|修复|开发|生成|创建|翻译|整理|implement|write|build|make|create|\bfix\b|\bdo\b|code|develop|generate|refactor/i],
];

const LOOP = /循环|直到.{0,8}(?:通过|没问题|满意)|反复|有问题(?:就|再)?(?:修|改)|loop|until (?:it )?pass|iterate/i;
const FAST = /加速|快速模式|极速|fast(?:\s*mode)?/i;
const EFFORTS: [string, RegExp][] = [
  ['minimal', /\bminimal\b/i], ['low', /\blow\b|低强度/i], ['medium', /\bmedium\b|\bmed\b|中强度/i],
  ['xhigh', /\bx-?high\b|\bextra[\s-]?high\b|很高强度|超高强度/i], ['high', /\bhigh\b|高强度/i],
  ['max', /\bmax\b|最高强度/i], ['ultra', /\bultra\b/i],
];

const norm = (s: string) => s.toLowerCase().replace(/[\s_-]+/g, '');

interface Mention { agent: AgentId; model: string; at: number }

function findMentions(clause: string, ctx: RouteContext): Mention[] {
  const found: Mention[] = [];
  const compact = norm(clause);
  // 先找模型名（越长越优先，“gpt-5.5-codex” 比 “codex” 更具体）
  const models: { agent: AgentId; m: ModelOption; key: string }[] = [];
  for (const [agent, list] of Object.entries(ctx.catalogs) as [AgentId, ModelOption[]][]) {
    for (const m of list ?? []) {
      for (const key of new Set([norm(m.id), norm(m.label)])) if (key.length >= 3) models.push({ agent, m, key });
    }
  }
  models.sort((a, b) => b.key.length - a.key.length);
  for (const { agent, m, key } of models) {
    const at = compact.indexOf(key);
    if (at < 0 || found.some((f) => f.agent === agent)) continue;
    found.push({ agent, model: m.id, at });
  }
  for (const agent of Object.keys(AGENT_WORDS) as AgentId[]) {
    if (found.some((f) => f.agent === agent)) continue;
    const hit = [...clause.matchAll(AGENT_WORDS[agent])][0];
    if (hit) found.push({ agent, model: '', at: norm(clause.slice(0, hit.index ?? 0)).length });
  }
  return found.sort((a, b) => a.at - b.at);
}

function roleIn(clause: string): StepRole | null {
  for (const [role, re] of ROLE_WORDS) if (re.test(clause)) return role;
  return null;
}

function effortIn(clause: string, agent: AgentId, model: string, ctx: RouteContext): string {
  const list = ctx.catalogs[agent] ?? [];
  const allowed = (model ? list.find((m) => m.id === model)?.efforts : list[0]?.efforts) ?? [];
  for (const [e, re] of EFFORTS) if (re.test(clause) && allowed.includes(e)) return e;
  return '';
}

export function routePrompt(text: string, ctx: RouteContext): RouteResult {
  const clauses = text.split(SPLIT).map((c) => (c ?? '').trim()).filter(Boolean);
  const steps: FlowStep[] = [];
  let matched = false;
  let loop = LOOP.test(text);
  // 只提到 agent、没说做什么的一句，留给下一句
  let pending: { mentions: Mention[]; clause: string }[] = [];

  const add = (agent: AgentId, role: StepRole, model: string, clause: string) => {
    const last = steps[steps.length - 1];
    const effort = effortIn(clause, agent, model, ctx);
    const fast = FAST.test(clause);
    if (last && last.agent === agent && last.role === role && (last.model === model || !model)) {
      if (effort) last.effort = effort;
      if (fast) last.fast = true;
      return;
    }
    steps.push({ nodeId: `s${steps.length}`, agent, role, model, effort, fast });
  };

  // 只提到了 agent、没说做什么：按顺序算，第一个执行，后面的审查
  const flush = () => {
    for (const p of pending) for (const m of p.mentions) add(m.agent, steps.some((s) => s.role === 'work' || s.role === 'plan') ? 'review' : 'work', m.model, p.clause);
    pending = [];
  };

  for (const clause of clauses) {
    if (LOOP.test(clause) && !roleIn(clause.replace(LOOP, ''))) { loop = true; continue; }
    const mentions = findMentions(clause, ctx);
    const role = roleIn(clause);
    // 单独一句“加速”：给上一步
    if (!mentions.length && !role && FAST.test(clause)) {
      const last = steps[steps.length - 1];
      if (last) last.fast = true;
      continue;
    }
    if (mentions.length) matched = true;
    if (mentions.length && !role) {
      // “让 codex 来，……” —— 先看下一句说做什么
      flush();
      pending = [{ mentions, clause }];
      continue;
    }
    if (!role) continue;
    const who = mentions.length ? mentions.map((m) => ({ m, clause })) : pending.flatMap((p) => p.mentions.map((m) => ({ m, clause: `${p.clause} ${clause}` })));
    pending = [];
    if (who.length) {
      for (const { m, clause: c } of who) add(m.agent, role, m.model, c);
    } else if (role !== 'review') {
      // 没说谁：接着交给前面点名做事（执行 / 计划）的那个 agent（“用 claude 做……，不要自己做”还是 Claude）；
      // 前面没人做事时才交给输入框里选中的执行者
      const worker = [...steps].reverse().find((s) => s.role === 'work' || s.role === 'plan')?.agent;
      add(worker ?? ctx.executor, role, '', clause);
    } else if (matched) {
      // 没说谁审查：交给选中的审查者，没有时交给另一个 agent
      add(ctx.reviewer && ctx.reviewer !== ctx.executor ? ctx.reviewer : otherAgent(ctx.executor), role, '', clause);
    }
  }
  flush();

  if (!matched || !steps.length) return { matched: false, steps: [], loop: false };
  // 第一步是审查、而描述里还有要做的事时，执行者先做
  if (steps[0].role === 'review' && roleIn(clauses[0] ?? '') === 'work') {
    steps.unshift({ nodeId: 's-pre', agent: ctx.executor, role: 'work', model: '', effort: '', fast: false });
  }
  steps.forEach((s, i) => { s.nodeId = `s${i}`; });
  if (loop) {
    const r = steps.map((s) => s.role).lastIndexOf('review');
    const w = r > 0 ? steps.slice(0, r).map((s) => s.role).lastIndexOf('work') : -1;
    const target = w >= 0 ? w : r > 0 ? steps.slice(0, r).map((s) => s.role).lastIndexOf('plan') : -1;
    if (r > 0 && target >= 0) steps[r].loopTo = target;
    else loop = false;
  }
  return { matched: true, steps, loop };
}

function otherAgent(a: AgentId): AgentId {
  return a === 'cx' ? 'cc' : 'cx';
}
