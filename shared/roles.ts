// 分工：三种基本角色（计划 / 执行 / 审查）下的细分，以及按分工推荐的模型和按目标审查的默认等级。
// 服务端和界面共用。细分不改变权限，只给 agent 一段说明。
import type { AgentId, Lang, LevelAction, ModelOption, ReviewGoal, ReviewLevel, RoleColors, RoleKind, StepRole } from './types.ts';
import { HEX_COLOR_RE, ROLE_PALETTE_IDS } from './types.ts';

type Text = { name: string; instructions: string };

/** 内置的分工；顺序就是界面里的顺序 */
const BUILTIN: { id: string; base: StepRole; en: Text; zh: Text }[] = [
  {
    id: 'research', base: 'plan',
    en: { name: 'Research', instructions: 'Investigate before deciding: read the relevant code and docs, compare options, and state what you found and what you recommend.' },
    zh: { name: '调研', instructions: '先调查再下结论：读相关的代码和文档，比较几种做法，写清楚发现了什么、建议怎么做。' },
  },
  {
    id: 'architecture', base: 'plan',
    en: { name: 'Architecture', instructions: 'Design the solution: structure, data flow, interfaces and the files to touch. Call out risks and trade-offs.' },
    zh: { name: '方案设计', instructions: '设计解决方案：结构、数据流、接口和要改的文件，指出风险和取舍。' },
  },
  {
    id: 'breakdown', base: 'plan',
    en: { name: 'Task breakdown', instructions: 'Split the work into small, ordered steps that can each be checked on their own.' },
    zh: { name: '拆分任务', instructions: '把工作拆成按顺序排列、每一步都能单独检查的小步骤。' },
  },
  {
    id: 'coding', base: 'work',
    en: { name: 'Coding', instructions: 'Write working, idiomatic code that fits the existing style. Run the relevant checks or tests if you can.' },
    zh: { name: '写代码', instructions: '写出能运行、符合项目现有风格的代码；能跑的检查或测试就跑一下。' },
  },
  {
    id: 'design', base: 'work',
    en: { name: 'UI & visual design', instructions: 'Focus on the look and feel: layout, spacing, typography, color, states and responsiveness. Keep it consistent with the rest of the product.' },
    zh: { name: '美工 / 界面', instructions: '专注外观和手感：布局、间距、字体、配色、各种状态和不同屏幕尺寸，和产品其他部分保持一致。' },
  },
  {
    id: 'writing', base: 'work',
    en: { name: 'Writing', instructions: 'Write clear, well-structured prose for the intended reader. Prefer plain words and concrete examples.' },
    zh: { name: '文字 / 写作', instructions: '面向目标读者，写清楚、有条理的文字；用平实的词和具体的例子。' },
  },
  {
    id: 'data', base: 'work',
    en: { name: 'Data & analysis', instructions: 'Work carefully with data: check inputs, show how numbers were derived, and state assumptions.' },
    zh: { name: '数据分析', instructions: '仔细处理数据：检查输入，说明数字怎么算出来的，写明假设。' },
  },
  {
    id: 'testing', base: 'work',
    en: { name: 'Testing', instructions: 'Write or extend tests that cover the behavior and its edge cases, then run them.' },
    zh: { name: '写测试', instructions: '编写或补充测试，覆盖主要行为和边界情况，然后运行。' },
  },
  {
    id: 'code-review', base: 'review',
    en: { name: 'Code review', instructions: 'Look for correctness bugs, regressions, missed edge cases and code that does not do what was asked.' },
    zh: { name: '代码审查', instructions: '找正确性问题、回归、遗漏的边界情况，以及没做到要求的地方。' },
  },
  {
    id: 'acceptance', base: 'review',
    en: { name: 'Goal check', instructions: 'Judge the result against the goal as a user would: does it actually achieve what was asked?' },
    zh: { name: '验收', instructions: '像用户一样对照目标检查结果：它到底有没有做到要求的事？' },
  },
  {
    id: 'security', base: 'review',
    en: { name: 'Security', instructions: 'Look for security problems: injection, unsafe input handling, secrets, permissions and unsafe defaults.' },
    zh: { name: '安全', instructions: '找安全问题：注入、不安全的输入处理、密钥泄露、权限和不安全的默认值。' },
  },
  {
    id: 'design-review', base: 'review',
    en: { name: 'Design review', instructions: 'Review the UI and UX: hierarchy, consistency, accessibility, empty and error states.' },
    zh: { name: '设计审查', instructions: '审查界面和体验：层次、一致性、无障碍、空状态和出错状态。' },
  },
  {
    id: 'proofread', base: 'review',
    en: { name: 'Editing', instructions: 'Edit the writing: clarity, structure, tone, accuracy and typos.' },
    zh: { name: '校对润色', instructions: '审阅文字：清晰度、结构、语气、准确性和错别字。' },
  },
  {
    // 不打分、不回去重做：只读地写一段这一轮的总结（见 server/orchestrator.ts 的 summaryStep）
    id: 'summary', base: 'review',
    en: { name: 'Summary', instructions: 'Write a short summary of this round for the user: what was done, what the review found, and what is still open.' },
    zh: { name: '总结', instructions: '给用户写一段这一轮的简短总结：做了什么、审查发现了什么、还有什么没解决。' },
  },
];

export const BUILTIN_KIND_IDS = BUILTIN.map((k) => k.id);

/** 审查下的“总结”：不打分、不回去重做，只读地写一段总结 */
export const SUMMARY_KIND = 'summary';
export const isSummaryStep = (s: { role?: StepRole; kind?: string }): boolean => s.role === 'review' && s.kind === SUMMARY_KIND;

/** 某个基本角色下所有的分工（内置在前，自定义在后） */
export function kindsFor(base: StepRole | null, lang: Lang, custom: RoleKind[] = []): RoleKind[] {
  const builtins = BUILTIN.filter((k) => !base || k.base === base).map((k) => ({ id: k.id, base: k.base, ...k[lang] }));
  return [...builtins, ...custom.filter((k) => !base || k.base === base)];
}

export function findKind(id: string | undefined, lang: Lang, custom: RoleKind[] = []): RoleKind | null {
  if (!id) return null;
  const b = BUILTIN.find((k) => k.id === id);
  if (b) return { id: b.id, base: b.base, ...b[lang] };
  return custom.find((k) => k.id === id) ?? null;
}

// ---------- 推荐模型 ----------

export interface ModelPick { agent: AgentId; model: string; effort?: string }

/** 偏好：哪个 agent、模型名里含什么（top = 列表里第一个，通常是最新的）、建议的强度 */
type Pref = [agent: AgentId, match: RegExp | 'top', effort?: string];

const PREFS: Record<string, Pref[]> = {
  research: [['cc', /opus/i, 'high'], ['ag', 'top'], ['cx', 'top', 'high']],
  architecture: [['cc', /opus/i, 'high'], ['cx', 'top', 'high'], ['ag', 'top']],
  breakdown: [['cc', /sonnet/i], ['cx', 'top'], ['cc', /opus/i]],
  coding: [['cx', 'top'], ['cc', /sonnet/i], ['cc', /opus/i]],
  design: [['ag', 'top'], ['cc', /opus/i], ['cx', 'top']],
  writing: [['cc', /opus/i], ['cc', /sonnet/i], ['ag', 'top']],
  data: [['cx', 'top', 'high'], ['cc', /opus/i], ['ag', 'top']],
  testing: [['cx', 'top'], ['cc', /sonnet/i], ['ag', 'top']],
  'code-review': [['cc', /opus/i], ['cx', 'top', 'high'], ['ag', 'top']],
  acceptance: [['cc', /opus/i], ['cx', 'top'], ['ag', 'top']],
  security: [['cc', /opus/i, 'high'], ['cx', 'top', 'high']],
  'design-review': [['ag', 'top'], ['cc', /opus/i]],
  proofread: [['cc', /sonnet/i], ['cc', /opus/i], ['ag', 'top']],
  summary: [['cc', /sonnet/i], ['cc', /haiku/i], ['cx', /mini/i, 'low'], ['ag', 'top']],
};
const BASE_DEFAULT: Record<StepRole, string> = { plan: 'architecture', work: 'coding', review: 'code-review' };

/**
 * 按分工推荐 2–3 个模型；只推荐装了的 agent 和列表里真有的模型。
 * kind 是自定义分工时按它的基本角色推荐。
 */
export function recommend(base: StepRole, kind: string | undefined, catalogs: Partial<Record<AgentId, ModelOption[]>>): ModelPick[] {
  const prefs = PREFS[kind && PREFS[kind] ? kind : BASE_DEFAULT[base]];
  const out: ModelPick[] = [];
  for (const [agent, match, effort] of prefs) {
    const list = (catalogs[agent] ?? []).filter((m) => !m.more);
    if (!catalogs[agent]) continue;
    const m = match === 'top' ? list[0] : list.find((x) => match.test(x.id) || match.test(x.label));
    if (match !== 'top' && !m) continue;
    const pick: ModelPick = { agent, model: m?.id ?? '' };
    if (effort && m?.efforts.includes(effort)) pick.effort = effort;
    if (!out.some((p) => p.agent === pick.agent && p.model === pick.model)) out.push(pick);
    if (out.length >= 3) break;
  }
  return out;
}

/** 画布左侧的常用模型：每个 agent 列表里靠前的一两个（Claude 取 Opus 和 Sonnet） */
export function defaultCommonModels(catalogs: Partial<Record<AgentId, ModelOption[]>>): ModelPick[] {
  const out: ModelPick[] = [];
  for (const [agent, list] of Object.entries(catalogs)) {
    const shown = (list ?? []).filter((m) => !m.more);
    if (!shown.length) continue;
    const picks = agent === 'cc' ? shown.filter((m) => /opus|sonnet/i.test(m.id)).slice(0, 2) : shown.slice(0, 1);
    for (const m of picks.length ? picks : shown.slice(0, 1)) out.push({ agent, model: m.id });
  }
  return out;
}

// ---------- 按目标审查 ----------

const LEVELS: Record<Lang, [string, string, LevelAction][]> = {
  en: [
    ['Not met', 'Misses key requirements of the goal, or does not work.', 'loop'],
    ['Partly met', 'The core works, but there are clear gaps against the goal.', 'loop'],
    ['Met', 'Does what the goal asks; minor issues at most.', 'continue'],
    ['Exceeds', 'Meets the goal and is polished beyond it.', 'continue'],
  ],
  zh: [
    ['未达到', '缺少目标里的关键要求，或者不能用。', 'loop'],
    ['部分达到', '主体能用，但和目标相比还有明显差距。', 'loop'],
    ['达到', '做到了目标要求的事，最多有些小问题。', 'continue'],
    ['超出预期', '达到目标，而且比要求的更完善。', 'continue'],
  ],
};

export function defaultGoal(lang: Lang): ReviewGoal {
  return { goal: '', levels: LEVELS[lang].map(([name, desc, action]): ReviewLevel => ({ name, desc, action })) };
}

export const LEVEL_ACTIONS: LevelAction[] = ['continue', 'loop', 'ask', 'stop'];

/** 检查从界面或文件来的目标设置 */
export function sanitizeGoal(g: any): ReviewGoal | undefined {
  if (!g || typeof g !== 'object' || !Array.isArray(g.levels)) return undefined;
  const levels = g.levels.slice(0, 6).map((l: any) => ({
    name: String(l?.name ?? '').slice(0, 40).trim(),
    desc: String(l?.desc ?? '').slice(0, 300),
    action: LEVEL_ACTIONS.includes(l?.action) ? l.action : 'continue',
  })).filter((l: ReviewLevel) => l.name);
  if (levels.length < 2) return undefined;
  return { goal: String(g.goal ?? '').slice(0, 1000), levels };
}

export function sanitizeKind(k: any): RoleKind | null {
  if (!k || typeof k !== 'object') return null;
  const base = k.base === 'plan' || k.base === 'review' ? k.base : 'work';
  const name = String(k.name ?? '').trim().slice(0, 40);
  const id = typeof k.id === 'string' && /^c-[a-z0-9]{4,12}$/.test(k.id) ? k.id : '';
  if (!name || !id) return null;
  const color = typeof k.color === 'string' && HEX_COLOR_RE.test(k.color) ? k.color.toLowerCase() : undefined;
  return { id, base, name, instructions: String(k.instructions ?? '').slice(0, 1500), ...(color ? { color } : {}) };
}

/** 自定义分工的颜色：只在分工属于这个基本角色时用 */
export function kindColor(id: string | undefined, role: StepRole, custom: RoleKind[] = []): string | undefined {
  if (!id) return undefined;
  const k = custom.find((x) => x.id === id);
  return k && k.base === role ? k.color : undefined;
}

/** 检查角色颜色设置；什么都没改（默认配色、没单独改）时返回 undefined */
export function sanitizeRoleColors(v: any): RoleColors | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const out: RoleColors = {};
  if (typeof v.preset === 'string' && v.preset !== 'default' && (ROLE_PALETTE_IDS as readonly string[]).includes(v.preset)) out.preset = v.preset;
  for (const r of ['plan', 'work', 'review'] as const) {
    if (typeof v[r] === 'string' && HEX_COLOR_RE.test(v[r])) out[r] = v[r].toLowerCase();
  }
  return Object.keys(out).length ? out : undefined;
}
