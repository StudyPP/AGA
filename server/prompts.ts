// AGA 在 agent 之间传话时用的提示词，按界面语言生成。
import type { AgentId, AgentQuestion, Annotation, FlowStep, Lang, ModelOption, ReviewGoal, ReviewItem, RoleKind, StepRole } from '../shared/types.ts';
import { AGENT_ID_RE, AGENT_NAMES, MODEL_ID_OR_EMPTY_RE, REVIEW_INSTRUCTIONS_MAX } from '../shared/types.ts';
import { userAgentOf } from '../shared/agents.ts';

/** 用户 ACP agent 的备注（给 AGA 自己分配任务、画流程时参考；不发给 agent 本身） */
const userNotes = (a: AgentId) => { const n = userAgentOf(a)?.notes?.replace(/\s+/g, ' ').trim(); return n ? ` (${n.slice(0, 200)})` : ''; };

const MAX_DIFF = 60000;
const MAX_CONTEXT = 30000;
export const REVIEW_SCHEMA = '{"verdict":"pass"|"changes","summary":"…","items":[{"severity":"must"|"suggest","file":"path","line":12,"title":"…","detail":"…"}]}';
/** 检查 agent 能不能用时发的那句话 */
export const PROBE_PROMPT = 'Reply with exactly one word: OK. Do not use any tools.';
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}\n[...]` : s);
const ROLE_ZH: Record<StepRole, string> = { plan: '计划', work: '执行', review: '审查' };
const ROLE_EN: Record<StepRole, string> = { plan: 'plan', work: 'do the work', review: 'review' };

export function reviewPrompt(lang: Lang, task: string, executor: AgentId | null, diff: string, goal?: ReviewGoal, checklist?: string): string {
  const who = executor ? AGENT_NAMES[executor] : null;
  const clipped = diff.length > MAX_DIFF ? `${diff.slice(0, MAX_DIFF)}\n[...]` : diff;
  const schema = REVIEW_SCHEMA;
  if (lang === 'en') {
    return [
      'You are a reviewer. Do not modify any files and do not run commands; review the diff below (read files if you need more context).',
      `Original task: ${task}`,
      `${who ? `${who} made the changes below.` : 'Below are the current uncommitted changes in the working tree.'} Point out real problems only (correctness, missed edge cases, regressions, not doing what was asked). Use "must" for problems that must be fixed and "suggest" for optional improvements. In "summary" give your overall assessment in 2-5 sentences (if the user asked for an evaluation, this is where it goes).`,
      `Reply with a single JSON object in a \`\`\`json code block, shaped like ${schema}. Write summary, title and detail in English. If there are no problems, use "verdict":"pass" and an empty items list.`,
      goalSection(lang, goal),
      reviewChecklist(lang, checklist),
      '```diff', clipped.trim(), '```',
    ].filter(Boolean).join('\n\n');
  }
  return [
    '你是审查者。不要修改任何文件，不要运行命令；根据下面的 diff 提意见（需要更多上下文时可以读文件）。',
    `原始任务：${task}`,
    `${who ? `${who} 做出了下面的改动。` : '下面是工作区里尚未提交的改动。'}只指出真正的问题（正确性、遗漏的边界情况、破坏现有行为、没做到要求）。必须修复的标 "must"，可选的改进标 "suggest"。"summary" 写 2–5 句整体评价（用户要求“评价”时，评价写在这里）。`,
    `只回复一个放在 \`\`\`json 代码块里的 JSON 对象，格式为 ${schema}。summary、title 和 detail 用中文写。没有问题时 "verdict" 为 "pass"，items 为空。`,
    goalSection(lang, goal),
    reviewChecklist(lang, checklist),
    '```diff', clipped.trim(), '```',
  ].filter(Boolean).join('\n\n');
}

/** 用户在设置里写的审查清单：每次审查都附上（放在 diff 之前，命令行长度有限时不会先被截掉） */
export function reviewChecklist(lang: Lang, text?: string): string {
  const t = (text ?? '').trim();
  if (!t) return '';
  return lang === 'en'
    ? `Review checklist from the user (also check each point; report misses as items):\n${clip(t, REVIEW_INSTRUCTIONS_MAX)}`
    : `用户的审查清单（也逐条检查，没做到的写进 items）：\n${clip(t, REVIEW_INSTRUCTIONS_MAX)}`;
}

/** 按目标分级审查：目标和每个等级的标准；回复里加 "level" */
export function goalSection(lang: Lang, goal?: ReviewGoal): string {
  if (!goal) return '';
  const levels = goal.levels.map((l, i) => `${i}. ${l.name}${l.desc ? ` — ${l.desc}` : ''}`).join('\n');
  const target = goal.goal.trim();
  return lang === 'en'
    ? `Judge the result against ${target ? `this goal:\n${target}` : 'the original request as the goal.'}\nRate it on these levels (0 = lowest):\n${levels}\nAdd "level": <number> to the JSON object.`
    : `对照${target ? `这个目标评估结果：\n${target}` : '原始请求（作为目标）评估结果。'}\n按下面的等级打分（0 最低）：\n${levels}\n在 JSON 对象里加上 "level": <数字>。`;
}

/** 并行分支：几个 agent 各自独立做了同一个任务，审查者比较后选一个 */
export function pickPrompt(lang: Lang, task: string, branches: { agent: AgentId; diff: string; text: string }[], goal?: ReviewGoal, checklist?: string): string {
  const letter = (i: number) => String.fromCharCode(65 + i);
  const per = Math.floor(MAX_DIFF / Math.max(1, branches.length));
  const body = branches.map((b, i) => [
    `### ${lang === 'en' ? 'Version' : '版本'} ${letter(i)} (${AGENT_NAMES[b.agent] ?? b.agent})`,
    b.text.trim() ? clip(b.text.trim(), 2000) : '',
    b.diff.trim() ? `\`\`\`diff\n${clip(b.diff.trim(), per)}\n\`\`\`` : (lang === 'en' ? '(no file changes)' : '（没有改动文件）'),
  ].filter(Boolean).join('\n\n')).join('\n\n');
  const letters = branches.map((_, i) => letter(i)).join(' / ');
  return lang === 'en'
    ? [
      'You are a reviewer. Do not modify any files and do not run commands; you may read files.',
      `Original task: ${task}`,
      `${branches.length} agents worked on this task independently, each in its own copy of the project. Compare the versions below and choose the best one; AGA will keep only that one. Then review the chosen version: list its real problems ("must" or "suggest"), and in "summary" say why you chose it and how it compares to the others.`,
      `Reply with a single JSON object in a \`\`\`json code block, shaped like ${REVIEW_SCHEMA.replace('{', '{"pick":"A",')}. "pick" is one of ${letters}. Write summary, title and detail in English.`,
      goalSection(lang, goal),
      reviewChecklist(lang, checklist),
      body,
    ].filter(Boolean).join('\n\n')
    : [
      '你是审查者。不要修改任何文件，不要运行命令；可以读文件。',
      `原始任务：${task}`,
      `${branches.length} 个 agent 各自在一份独立的项目副本里做了这个任务。比较下面的几个版本，选出最好的一个，AGA 只保留它。然后审查选中的版本：列出它真正的问题（"must" 或 "suggest"），"summary" 写为什么选它、和其他版本比怎么样。`,
      `只回复一个放在 \`\`\`json 代码块里的 JSON 对象，格式为 ${REVIEW_SCHEMA.replace('{', '{"pick":"A",')}。"pick" 是 ${letters} 之一。summary、title 和 detail 用中文写。`,
      goalSection(lang, goal),
      reviewChecklist(lang, checklist),
      body,
    ].filter(Boolean).join('\n\n');
}

export function fixPrompt(lang: Lang, reviewer: AgentId, items: ReviewItem[]): string {
  const lines = items.map((it) => {
    const loc = it.file ? ` ${it.file}${it.line ? `:${it.line}` : ''}` : '';
    const sev = lang === 'en' ? (it.severity === 'must' ? 'must fix' : 'suggestion') : (it.severity === 'must' ? '必须修' : '建议');
    return `- [${sev}]${loc} ${it.title}${it.detail ? `: ${it.detail}` : ''}`;
  }).join('\n');
  return lang === 'en'
    ? `${AGENT_NAMES[reviewer] ?? reviewer} reviewed your changes and raised the following. Please fix them, then briefly say what you changed.\n\n${lines}`
    : `${AGENT_NAMES[reviewer] ?? reviewer} 审查了你的改动，提出了以下意见。请修复，然后简要说明改了什么。\n\n${lines}`;
}

export function answerPrompt(lang: Lang, question: string): string {
  // 只读模式下运行命令会被拒绝（Antigravity 被拒后会直接放弃），所以让它只用读文件的工具
  return lang === 'en'
    ? `${question}\n\n(Answer only. Do not modify any files and do not run shell commands; use your file reading and search tools to look at the code.)`
    : `${question}\n\n（只回答。不要修改任何文件，也不要运行命令；需要看代码时用读取文件、搜索文件的工具。）`;
}

export function crossReviewPrompt(lang: Lang, question: string, others: { agent: AgentId; text: string }[]): string {
  const body = others.map((o) => `### ${AGENT_NAMES[o.agent] ?? o.agent}\n${o.text.trim()}`).join('\n\n');
  return lang === 'en'
    ? `Other agents answered the same question: "${question}"\n\n${body}\n\nCompare their answers with yours. Say where you agree, where you disagree and why, and give your final recommendation. Do not modify any files and do not run shell commands.`
    : `其他 agent 回答了同一个问题：“${question}”\n\n${body}\n\n把它们的回答和你的对比：哪里同意、哪里不同意、为什么，最后给出你的结论。不要修改任何文件，也不要运行命令。`;
}

export function adoptPrompt(lang: Lang): string {
  return lang === 'en'
    ? 'Go ahead and implement the plan you proposed above. Edit the files directly, then briefly say what you changed.'
    : '按你上面提出的方案执行。直接修改文件，然后简要说明改了什么。';
}

/** 从审查回复里取出 JSON；取不到时返回 null，界面就显示原文 */
export function parseReview(text: string): { verdict: 'pass' | 'changes'; items: Omit<ReviewItem, 'id' | 'state'>[]; summary?: string; level?: number; pick?: number } | null {
  const candidates: string[] = [];
  for (const m of text.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)) candidates.push(m[1]);
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first >= 0 && last > first) candidates.push(text.slice(first, last + 1));
  for (const c of candidates) {
    try {
      const j = JSON.parse(c);
      if (!j || !Array.isArray(j.items)) continue;
      const items = j.items.filter((i: any) => i && (i.title || i.detail)).map((i: any) => ({
        severity: i.severity === 'must' ? 'must' : 'suggest',
        title: String(i.title ?? '').trim() || String(i.detail ?? '').slice(0, 80),
        detail: String(i.detail ?? '').trim(),
        file: i.file ? String(i.file) : undefined,
        line: Number.isFinite(Number(i.line)) && Number(i.line) > 0 ? Number(i.line) : undefined,
      }));
      const verdict = j.verdict === 'pass' && !items.some((i: any) => i.severity === 'must') ? 'pass' : (items.length ? 'changes' : 'pass');
      const summary = typeof j.summary === 'string' && j.summary.trim() ? j.summary.trim() : undefined;
      const level = Number.isInteger(Number(j.level)) && j.level !== null && j.level !== '' ? Number(j.level) : undefined;
      const pick = typeof j.pick === 'string' && /^[A-Za-z]$/.test(j.pick.trim()) ? j.pick.trim().toUpperCase().charCodeAt(0) - 65
        : Number.isInteger(j.pick) ? Number(j.pick) : undefined;
      return { verdict, items, ...(summary ? { summary } : {}), ...(level != null ? { level } : {}), ...(pick != null && pick >= 0 ? { pick } : {}) };
    } catch { /* 试下一个 */ }
  }
  return null;
}

// ---------- 多 agent 流程 ----------

const stepName = (lang: Lang, s: Pick<FlowStep, 'agent' | 'role' | 'model'>) =>
  `${AGENT_NAMES[s.agent] ?? s.agent}${s.model ? ` (${s.model})` : ''} ${lang === 'en' ? `→ ${ROLE_EN[s.role]}` : `· ${ROLE_ZH[s.role]}`}`;

/**
 * 协作说明：告诉当前这一步的 agent，任务被拆给了谁、它只负责哪一步。
 * 防止它把“之后让 Codex 评价”理解成要自己去调用 Codex。
 */
export function collabNote(lang: Lang, steps: FlowStep[], index: number, kind?: RoleKind | null): string {
  const role = kind
    ? (lang === 'en' ? `Your part: ${kind.name}.${kind.instructions ? ` ${kind.instructions}` : ''}` : `你的分工：${kind.name}。${kind.instructions}`)
    : '';
  if (steps.length < 2) return role;
  const par = (s: FlowStep) => (s.group != null ? (lang === 'en' ? ' [in parallel]' : '［并行］') : '');
  const list = steps.map((s, i) => `${i + 1}. ${stepName(lang, s)}${par(s)}`).join('\n');
  const me = steps[index];
  const alone = me.group != null && me.role === 'work'
    ? (lang === 'en' ? ' Other agents are doing the same step independently in separate copies of the project; a reviewer will compare the results.' : ' 其他 agent 正在各自的项目副本里独立做同一步，之后由审查者比较结果。')
    : '';
  const note = lang === 'en'
    ? `[AGA coordination] AGA splits this request across agents, in order:\n${list}\nYou are step ${index + 1}: ${stepName(lang, me)}. Do only your step.${alone} AGA hands the other steps to those agents automatically — do not try to call, install or imitate other agents.`
    : `[AGA 协作说明] AGA 把这个请求按顺序分给了几个 agent：\n${list}\n你是第 ${index + 1} 步：${stepName(lang, me)}。只做你这一步。${alone}其他步骤由 AGA 自动交给对应的 agent，你不需要、也不要尝试调用、安装或模仿其他 agent。`;
  return [note, role].filter(Boolean).join('\n\n');
}

/** 让 agent 需要用户做决定时，用固定格式提问，AGA 显示成可点的选项 */
export function questionNote(lang: Lang): string {
  return lang === 'en'
    ? 'If you genuinely need the user to make a decision before you can continue, stop and end your reply with exactly one block:\n```aga-question\n{"question":"…","options":[{"label":"…","description":"…"}],"multi":false}\n```\n(2–4 short options). AGA shows it as buttons and sends the answer back to you. Do not ask for anything you can decide yourself.'
    : '如果确实需要用户做决定才能继续，请停下，并在回复末尾附上且只附上一个这样的代码块：\n```aga-question\n{"question":"……","options":[{"label":"……","description":"……"}],"multi":false}\n```\n（2–4 个简短选项）。AGA 会把它显示成按钮，并把用户的选择发回给你。能自己决定的事不要问。';
}

/** 让 agent 把要做的几步写进自己的待办列表（Claude Code 的 TodoWrite、Codex 的计划）：AGA 在回复里显示成勾选列表 */
export function planNote(lang: Lang, agent: 'cc' | 'cx'): string {
  // Claude Code 的 TodoWrite 是延后加载的工具：要先用 ToolSearch 取出来（不说的话它多半不用）
  const load = agent === 'cc'
    ? (lang === 'en' ? ' (if it is not loaded yet, load it first with ToolSearch "select:TodoWrite")' : '（还没加载时先用 ToolSearch "select:TodoWrite" 加载）')
    : '';
  const tool = agent === 'cc' ? 'TodoWrite' : 'update_plan';
  return lang === 'en'
    ? `Always begin work that takes three or more steps by calling ${tool}${load} with the steps. Keep exactly one step in progress, call ${tool} again each time a step is finished, and before your final reply mark every finished step completed. AGA shows this list to the user as your live progress.`
    : `三步或更多的工作，开始前一定先调用 ${tool}${load} 列出各步。同一时间只有一步“进行中”，每做完一步就再调用一次 ${tool} 更新，最后回复之前把做完的都标成完成。AGA 会把这份列表作为实时进度显示给用户。`;
}

/** 让 agent 在回复末尾建议用户的下一条消息（输入框里显示成灰字，按 Tab 填入） */
export function nextNote(lang: Lang): string {
  return lang === 'en'
    ? 'Unless you ended with an aga-question block, finish your reply with one block suggesting the message the user is most likely to send next (short, imperative, in the user\'s language, no more than 60 characters):\n```aga-next\n…\n```\nAGA hides this block and offers it as a suggestion.'
    : '除非你已经用 aga-question 提问，请在回复最后附上一个代码块，写出用户最可能发的下一条消息（简短的祈使句，用用户的语言，不超过 60 字）：\n```aga-next\n……\n```\nAGA 会隐藏这个代码块，把它作为输入建议。';
}

/**
 * 独立副本任务：告诉 agent 只在副本里改、别提交别切分支（AGA 负责把改动带回项目）。
 * extra：项目还有额外文件夹（下面的 foldersNote 列出），它们不算“原来的项目文件夹”，可以照常读写
 */
export function worktreeNote(lang: Lang, o: { branch: string; dir: string; extra?: boolean }): string {
  return lang === 'en'
    ? `You are working in an isolated copy of the project (a git worktree) at \`${o.dir}\`, on branch \`${o.branch}\`. Only read and edit files inside this folder${o.extra ? ' (and the extra folders listed below)' : ''}; never cd into or edit the original project folder${o.extra ? ' (the extra folders listed below are fine)' : ''}. Don't commit, switch branches, reset or stash unless the user asks: AGA brings your changes back to the project.`
    : `你在项目的一份独立副本（git worktree）里工作：\`${o.dir}\`，分支 \`${o.branch}\`。只读写这个文件夹${o.extra ? '（和下面列出的额外文件夹）' : ''}里的文件，不要 cd 到原来的项目文件夹，也不要改那里的文件${o.extra ? '（下面列出的额外文件夹可以）' : ''}。除非用户要求，不要提交、切换分支、reset 或 stash：AGA 会把你的改动带回项目。`;
}

/** 项目的额外文件夹：告诉 agent 这些也属于项目（write = 这一步能改文件） */
export function foldersNote(lang: Lang, dirs: string[], write: boolean): string {
  if (!dirs.length) return '';
  const lines = dirs.map((d) => `- \`${d}\``).join('\n');
  return lang === 'en'
    ? `This project also uses these folders (absolute paths) besides the working folder:\n${lines}\n${write ? 'You may read and edit files in them directly when the task needs it' : 'You may read files in them when the task needs it, but do not edit them'}; don't copy them into the working folder.`
    : `除了工作文件夹，这个项目还用到这些文件夹（绝对路径）：\n${lines}\n${write ? '任务需要时可以直接读、改里面的文件' : '任务需要时可以读里面的文件，但不要改'}；不要把它们复制到工作文件夹里。`;
}

/** 附件清单：文件都在项目的 .aga/attachments 里 */
export function attachmentsPrompt(lang: Lang, list: { path: string; name: string; image: boolean }[]): string {
  const lines = list.map((a) => `- \`${a.path}\`${a.image ? (lang === 'en' ? ' (image)' : '（图片）') : ''}`).join('\n');
  return lang === 'en'
    ? `The user attached these files (saved in the project folder; open them as needed):\n${lines}`
    : `用户附上了这些文件（已存到项目文件夹里，需要时打开查看）：\n${lines}`;
}

/** 让 agent 给这个对话起个标题（只在任务还没有像样的标题时要求） */
export function titleNote(lang: Lang): string {
  return lang === 'en'
    ? 'Also add one block naming this conversation for a sidebar list: a specific title of 2–6 words in the user\'s language that says what is being done (e.g. "Dark mode toggle", "Fix refund rounding"), not a copy of the request:\n```aga-title\n…\n```\nAGA hides this block.'
    : '另外附上一个代码块，给这个对话起一个显示在侧栏的标题：用用户的语言，具体说明在做什么，中文 4–12 个字（例如“深色模式切换”“修复退款金额取整”），不要照抄请求：\n```aga-title\n……\n```\nAGA 会隐藏这个代码块。';
}

/** 取出 aga-title 标题 */
export function parseTitle(text: string): { title: string; text: string } | null {
  const all = [...text.matchAll(blockRe('title'))];
  if (!all.length) return null;
  const title = all[0][1].trim().split('\n')[0].replace(/^["“'`#*\s]+|["”'`*\s。.]+$/g, '').trim().slice(0, 40);
  // 一次运行里回复了几轮（比如后台的活干完又接着说）时会有好几个：都去掉，用第一个
  return { title, text: dropBlocks(text, all) };
}

/** AGA 自己的代码块（aga-next / aga-title / aga-question）：只认单独成行的 ``` 开头和结尾（正文里顺口提到 ```aga-next 不算） */
export const blockRe = (kind: string) => new RegExp('^ {0,3}```aga-' + kind + '[^\\n]*\\n([\\s\\S]*?)^ {0,3}```[ \\t]*$', 'gm');

/** 去掉这些代码块，连同它们前后的空行（别处的空行不动，代码块里的也不动） */
function dropBlocks(text: string, blocks: RegExpMatchArray[]): string {
  let s = text;
  for (const m of blocks) {
    const i = s.indexOf(m[0]);
    if (i < 0) continue;
    let a = i;
    let b = i + m[0].length;
    while (a > 0 && s[a - 1] === '\n') a--;
    while (b < s.length && s[b] === '\n') b++;
    s = s.slice(0, a) + (a > 0 && b < s.length ? '\n\n' : '') + s.slice(b);
  }
  return s.trim();
}

/** 取出回复末尾的 aga-next 建议 */
export function parseNext(text: string): { suggestion: string; text: string } | null {
  const all = [...text.matchAll(blockRe('next'))];
  if (!all.length) return null;
  // 一次运行里回复了几轮时每轮末尾都有一个：都去掉，建议用最后一个（最新的）
  const suggestion = all[all.length - 1][1].trim().split('\n')[0].replace(/^["“'`]|["”'`]$/g, '').trim().slice(0, 200);
  return { suggestion, text: dropBlocks(text, all) };
}

export function planPrompt(lang: Lang, task: string): string {
  return lang === 'en'
    ? `${task}\n\n(Your step is to make a plan. Do not modify files or run commands; read files as needed. Reply with a concise, numbered implementation plan.)`
    : `${task}\n\n（你这一步是做计划。不要修改文件、不要运行命令，需要时可以读文件。回复一份简洁、编号的实施计划。）`;
}

/** 执行者拿到别人（或自己之前）做的计划 */
export function workFromPlanPrompt(lang: Lang, task: string, plan: { agent: AgentId; text: string } | null, notes: string): string {
  const parts = [task];
  if (plan) {
    parts.push(lang === 'en'
      ? `Plan from ${AGENT_NAMES[plan.agent] ?? plan.agent}:\n${clip(plan.text.trim(), MAX_CONTEXT)}`
      : `${AGENT_NAMES[plan.agent] ?? plan.agent} 制定的计划：\n${clip(plan.text.trim(), MAX_CONTEXT)}`);
  }
  if (notes) parts.push(notes);
  parts.push(lang === 'en' ? '(Your step is to do the work: edit the files directly, then briefly say what you changed.)' : '（你这一步是执行：直接修改文件，然后简要说明改了什么。）');
  return parts.join('\n\n');
}

/** 前一步的审查意见（没有循环、但下一步要参考时） */
export function reviewNotes(lang: Lang, reviewer: AgentId, items: Omit<ReviewItem, 'id' | 'state'>[], summary?: string): string {
  if (!items.length && !summary) return '';
  const lines = items.map((it) => `- ${it.title}${it.detail ? `: ${it.detail}` : ''}`).join('\n');
  return lang === 'en'
    ? `${AGENT_NAMES[reviewer] ?? reviewer}'s review${summary ? `: ${summary}` : ''}${lines ? `\n${lines}` : ''}`
    : `${AGENT_NAMES[reviewer] ?? reviewer} 的审查意见${summary ? `：${summary}` : ''}${lines ? `\n${lines}` : ''}`;
}

/** 审查没有 diff 可看的结果（计划，或不是 git 仓库时的执行结果） */
export function reviewTextPrompt(lang: Lang, task: string, author: AgentId, role: StepRole, text: string, goal?: ReviewGoal, checklist?: string): string {
  const what = role === 'plan' ? (lang === 'en' ? 'plan' : '计划') : (lang === 'en' ? 'result' : '结果');
  return lang === 'en'
    ? [
      'You are a reviewer. Do not modify any files and do not run commands; you may read files.',
      `Original request: ${task}`,
      `${AGENT_NAMES[author] ?? author} produced the ${what} below. Point out real problems only. Use "must" for problems that must be fixed and "suggest" for optional improvements. In "summary" give your overall assessment in 2-5 sentences.`,
      `Reply with a single JSON object in a \`\`\`json code block, shaped like ${REVIEW_SCHEMA}. If there are no problems, use "verdict":"pass" and an empty items list.`,
      goalSection(lang, goal),
      reviewChecklist(lang, checklist),
      `--- ${what} ---\n${clip(text.trim(), MAX_CONTEXT)}`,
    ].filter(Boolean).join('\n\n')
    : [
      '你是审查者。不要修改任何文件，不要运行命令；可以读文件。',
      `原始请求：${task}`,
      `${AGENT_NAMES[author] ?? author} 给出了下面的${what}。只指出真正的问题。必须修复的标 "must"，可选的改进标 "suggest"。"summary" 写 2–5 句整体评价。`,
      `只回复一个放在 \`\`\`json 代码块里的 JSON 对象，格式为 ${REVIEW_SCHEMA}。summary、title 和 detail 用中文写。没有问题时 "verdict" 为 "pass"，items 为空。`,
      goalSection(lang, goal),
      reviewChecklist(lang, checklist),
      `--- ${what} ---\n${clip(text.trim(), MAX_CONTEXT)}`,
    ].filter(Boolean).join('\n\n');
}

/** 审查者直接审查现有代码（流程第一步就是审查时） */
export function reviewRequestPrompt(lang: Lang, task: string, goal?: ReviewGoal, checklist?: string): string {
  const g = [goal ? goalSection(lang, goal) : '', reviewChecklist(lang, checklist)].filter(Boolean).map((x) => `\n\n${x}`).join('');
  return lang === 'en'
    ? `${task}\n\n(Your step is to review. Do not modify files or run commands; read the files you need. Reply with a single JSON object in a \`\`\`json code block, shaped like ${REVIEW_SCHEMA}.)${g}`
    : `${task}\n\n（你这一步是审查。不要修改文件、不要运行命令，需要时读文件。只回复一个放在 \`\`\`json 代码块里的 JSON 对象，格式为 ${REVIEW_SCHEMA}。）${g}`;
}

export function revisePlanPrompt(lang: Lang, reviewer: AgentId, items: ReviewItem[], summary?: string): string {
  const notes = reviewNotes(lang, reviewer, items, summary);
  return lang === 'en'
    ? `${notes}\n\nRevise your plan to address these points. Do not modify files. Reply with the full updated plan.`
    : `${notes}\n\n请根据这些意见修改你的计划。不要修改文件。回复完整的新计划。`;
}

// ---------- 向用户提问 ----------

/** 从回复里取出 aga-question 代码块；返回问题和去掉代码块后的正文 */
export function parseQuestion(text: string): { question: AgentQuestion; text: string } | null {
  // 回复了几轮时可能有好几个：能读出来的都去掉，选项卡片用最后一个
  const good: { m: RegExpMatchArray; q: AgentQuestion }[] = [];
  for (const m of text.matchAll(blockRe('question'))) {
    try {
      const j = JSON.parse(m[1]);
      const q = String(j.question ?? '').trim();
      const options = (Array.isArray(j.options) ? j.options : [])
        .map((o: any) => (typeof o === 'string' ? { label: o } : { label: String(o?.label ?? ''), description: o?.description ? String(o.description) : undefined }))
        .filter((o: { label: string }) => o.label.trim())
        .slice(0, 6);
      if (q) good.push({ m, q: { question: q.slice(0, 500), options, multi: !!j.multi } });
    } catch { /* 读不出来的留在正文里 */ }
  }
  if (!good.length) return null;
  return { question: good[good.length - 1].q, text: dropBlocks(text, good.map((g) => g.m)) };
}

/** Claude 的 AskUserQuestion 工具调用（万一它还是用了）转成同样的格式 */
export function questionFromTool(input: any): AgentQuestion | null {
  const q = Array.isArray(input?.questions) ? input.questions[0] : input;
  if (!q?.question) return null;
  return {
    question: String(q.question),
    options: (q.options ?? []).map((o: any) => ({ label: String(o.label ?? o), description: o.description ? String(o.description) : undefined })).slice(0, 6),
    multi: !!q.multiSelect,
  };
}

// ---------- 每轮结束后的总结 ----------

/** 总结提示词的第一句（按语言；导入历史会话时用来认出这种辅助运行） */
export const SUMMARY_INTRO: Record<Lang, string> = {
  en: '[AGA round summary] Summarise the round of work below for the user.',
  zh: '[AGA 本轮总结] 给用户总结下面这一轮的工作。',
};

/** 这一轮里的一步（按时间） */
export interface SummaryStep {
  /** 第几步、做什么（“代码审查”“执行”） */
  name: string;
  agent: AgentId;
  status: string;
  text: string;
  /** 审查：结论、整体评价、各状态的条目数、达到的等级 */
  review?: {
    verdict: string; summary?: string; open: number; sent: number; ignored: number; level?: string;
    /** 具体的问题（写“审查发现”“还没解决”用）：严重程度、标题、状态 */
    items?: { severity: string; title: string; state: string }[];
  };
  /** 改动过的文件 */
  files?: string[];
}

export interface SummaryContext {
  task: string;
  steps: SummaryStep[];
  /** 回去重做了几次 */
  loops: number;
  /** 现在工作区相对 HEAD 的改动（不是 git 仓库、没有改动时为空） */
  diff?: string;
}

/** 每一步最多放多少字、整段步骤最多多少字、diff 最多多少字 */
const SUMMARY_STEP_MAX = 3000;
const SUMMARY_DIFF_MAX = 20000;
/** 每次审查列出几条问题、每条标题最多多少字 */
const SUMMARY_ITEMS_MAX = 10;
const SUMMARY_ITEM_TITLE_MAX = 200;

/** 让 agent 只读地总结这一轮：做了什么、审查发现了什么、还有什么没解决、建议的下一步 */
export function summaryPrompt(lang: Lang, ctx: SummaryContext): string {
  const en = lang === 'en';
  const name = (a: AgentId) => AGENT_NAMES[a] ?? a;
  let budget = MAX_CONTEXT;
  const blocks: string[] = [];
  for (const s of ctx.steps) {
    const rv = s.review;
    const head = `### ${s.name} · ${name(s.agent)} · ${s.status}`;
    const reviewLine = rv
      ? (en
        ? `Review: ${rv.verdict}${rv.level ? ` (level: ${rv.level})` : ''}; ${rv.open} open, ${rv.sent} sent back to fix, ${rv.ignored} ignored.${rv.summary ? ` ${rv.summary}` : ''}`
        : `审查结论：${rv.verdict}${rv.level ? `（等级：${rv.level}）` : ''}；未解决 ${rv.open} 条，已交回修复 ${rv.sent} 条，已忽略 ${rv.ignored} 条。${rv.summary ? ` ${rv.summary}` : ''}`)
      : '';
    const words: Record<string, string> = en ? { open: 'open', sent: 'sent back to fix', ignored: 'ignored' } : { open: '未解决', sent: '已交回修复', ignored: '已忽略' };
    const stateWord = (x: string) => words[x] ?? x;
    const list = rv?.items ?? [];
    const items = list.length
      ? [
        ...list.slice(0, SUMMARY_ITEMS_MAX).map((x) => `- [${x.severity}] ${clip(x.title.trim().replace(/\s+/g, ' '), SUMMARY_ITEM_TITLE_MAX)} (${stateWord(x.state)})`),
        ...(list.length > SUMMARY_ITEMS_MAX ? [en ? `- … and ${list.length - SUMMARY_ITEMS_MAX} more` : `- ……还有 ${list.length - SUMMARY_ITEMS_MAX} 条`] : []),
      ].join('\n')
      : '';
    const files = s.files?.length ? `${en ? 'Files changed' : '改动的文件'}: ${s.files.slice(0, 40).join(', ')}` : '';
    // 审查的原文是 JSON：有结论时不再贴（结论、问题列表在上面）
    const text = rv && rv.verdict !== 'unparsed' ? '' : clip(s.text.trim(), Math.min(SUMMARY_STEP_MAX, Math.max(0, budget)));
    const block = [head, reviewLine, items, files, text].filter(Boolean).join('\n');
    budget -= block.length;
    blocks.push(block);
    if (budget <= 0) break;
  }
  const loops = ctx.loops > 0 ? (en ? `The flow went back to redo work ${ctx.loops} time(s).` : `流程回去重做了 ${ctx.loops} 次。`) : '';
  const diff = ctx.diff?.trim() ? ['```diff', clip(ctx.diff.trim(), SUMMARY_DIFF_MAX), '```'].join('\n') : '';
  // 只读模式下运行命令会被拒绝（Antigravity 被拒后会直接放弃），所以说清楚不要运行命令
  return en
    ? [
      SUMMARY_INTRO.en,
      'Do not modify any files and do not run commands; everything you need is below (read a file only if you really must).',
      `Original request: ${clip(ctx.task.trim(), SUMMARY_STEP_MAX)}`,
      `--- Steps of this round ---\n${blocks.join('\n\n')}`,
      loops,
      diff ? `Current changes in the working tree:\n${diff}` : '',
      'Write a short summary in Markdown (about 150–250 words) in English. Use these sections, and leave out any that would be empty: **Done** (what was done), **Review** (what the review found), **Open** (what is still open), **Next** (one suggested next step). No preamble, no closing remarks.',
    ].filter(Boolean).join('\n\n')
    : [
      SUMMARY_INTRO.zh,
      '不要修改任何文件，也不要运行命令；需要的内容都在下面（确实需要时才读文件）。',
      `原始请求：${clip(ctx.task.trim(), SUMMARY_STEP_MAX)}`,
      `--- 这一轮的步骤 ---\n${blocks.join('\n\n')}`,
      loops,
      diff ? `现在工作区里的改动：\n${diff}` : '',
      '用中文写一段简短的 Markdown 总结（大约 300–500 字）。按这几节写，没有内容的一节不写：**做了什么**、**审查发现**、**还没解决**、**建议的下一步**（一条）。不要开场白，也不要结束语。',
    ].filter(Boolean).join('\n\n');
}

// ---------- 让 AI 画流程 ----------

/** 让 AI 画流程的提示词的第一句（导入历史会话时用来认出这种辅助运行） */
export const FLOW_PARSE_INTRO = 'Turn the workflow description below into JSON. Do not use any tools, do not read or modify files, do not run commands. Reply with only one ```json code block.';

export function flowParsePrompt(lang: Lang, description: string, catalogs: Partial<Record<AgentId, ModelOption[]>>, kinds: RoleKind[] = []): string {
  const models = (Object.entries(catalogs) as [AgentId, ModelOption[]][])
    .map(([a, list]) => `${a} (${AGENT_NAMES[a] ?? a}): ${list.slice(0, 20).map((m) => `${m.id}${m.efforts.length ? ` [${m.efforts.join('/')}]` : ''}`).join(', ') || '(default only)'}`)
    .join('\n');
  return [
    FLOW_PARSE_INTRO,
    `Agents: ${Object.keys(catalogs).map((a) => `${a} = ${AGENT_NAMES[a] ?? a}${userNotes(a)}`).join(', ')}. Roles: plan (read-only planning), work (edits files), review (read-only review).`,
    `Available models (use exact ids; "" = the app's default):\n${models}`,
    `Optional "kind" narrows the role: ${kinds.map((k) => `${k.id} (${k.base}: ${k.name})`).join(', ')}.`,
    'Shape: {"name":"short name","steps":[{"agent":"cc","role":"plan","kind":"","model":"","effort":"","fast":false,"parallel":false}],"loop":{"from":2,"to":1},"maxLoops":2}',
    '"parallel": true means this step runs at the same time as the step before it (e.g. "Codex and Gemini both build it, then Claude picks the better one").',
    '"loop" is optional: when a review fails, go back from step index "from" (a review step) to step index "to" (an earlier step). Use null when no loop is described. effort must be one of that model\'s efforts or "". fast = speed-up mode. Optional "ultracode": true (cc only) makes Claude Code orchestrate many subagents; set it only when the description asks for ultracode.',
    `The user writes in ${lang === 'en' ? 'English' : 'Chinese'}; write "name" in that language.`,
    `Description:\n${description}`,
  ].join('\n\n');
}

export function parseFlowJson(text: string): { name: string; steps: Omit<FlowStep, 'nodeId'>[]; maxLoops: number } | null {
  const blocks = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)].map((m) => m[1]);
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first >= 0 && last > first) blocks.push(text.slice(first, last + 1));
  const isAgent = (a: unknown): a is AgentId => typeof a === 'string' && AGENT_ID_RE.test(a);
  const clean = (v: unknown) => (typeof v === 'string' && MODEL_ID_OR_EMPTY_RE.test(v) ? v : '');
  for (const b of blocks) {
    try {
      const j = JSON.parse(b);
      const steps: Omit<FlowStep, 'nodeId'>[] = (Array.isArray(j.steps) ? j.steps : []).filter((s: any) => s && isAgent(s.agent)).slice(0, 12).map((s: any) => ({
        agent: s.agent,
        role: s.role === 'plan' || s.role === 'review' ? s.role : 'work',
        model: clean(s.model), effort: clean(s.effort), fast: !!s.fast,
        ...(s.ultracode === true && s.agent === 'cc' ? { ultracode: true } : {}),
        ...(typeof s.kind === 'string' && /^[\w-]{1,40}$/.test(s.kind) ? { kind: s.kind } : {}),
        ...(s.parallel ? { parallel: true } : {}),
      }));
      if (!steps.length) continue;
      // parallel：和前一步同时运行 → 同一组
      steps.forEach((st: any, i: number) => {
        if (st.parallel && i > 0) { const g = steps[i - 1].group ?? i - 1; steps[i - 1].group = g; st.group = g; }
        delete st.parallel;
      });
      const from = Number(j.loop?.from);
      const to = Number(j.loop?.to);
      // 总结一步不回去重做
      if (Number.isInteger(from) && Number.isInteger(to) && to < from && steps[from] && steps[to] && steps[from].kind !== 'summary') steps[from].loopTo = to;
      return { name: String(j.name ?? '').slice(0, 60), steps, maxLoops: Math.min(5, Math.max(0, Number(j.maxLoops ?? 2) || 2)) };
    } catch { /* 试下一个 */ }
  }
  return null;
}

// ---------- 文件批注 ----------

/** 把批注整理成交给 agent 的一段话 */
export function annotationsPrompt(lang: Lang, list: Annotation[]): string {
  if (!list.length) return '';
  const lines = list.map((a, i) => {
    const where = a.page ? (lang === 'en' ? `page ${a.page}` : `第 ${a.page} 页`) : a.line ? (lang === 'en' ? `line ${a.line}` : `第 ${a.line} 行`) : '';
    const quote = a.quote ? (lang === 'en' ? `, on “${a.quote.slice(0, 300)}”` : `，针对「${a.quote.slice(0, 300)}」`) : '';
    return `${i + 1}. \`${a.path}\`${where ? (lang === 'en' ? ` ${where}` : ` ${where}`) : ''}${quote}${lang === 'en' ? ': ' : '：'}${a.comment}`;
  }).join('\n');
  return lang === 'en'
    ? `The user annotated these files. Please make the changes they ask for:\n${lines}\n(If a PDF or Office file is generated from other files in the project — e.g. .tex, .md or a script — edit the source and regenerate it; otherwise edit the file itself.)`
    : `用户在文件上做了这些批注，请按批注修改：\n${lines}\n（如果 PDF 或 Office 文件是由项目里的其他文件生成的，例如 .tex、.md 或脚本，请修改源文件并重新生成；否则直接修改这个文件。）`;
}

/** 接手时交给 agent 的之前的对话里的一条：用户说的，或者某个 agent 的回复 */
export interface EarlierItem { who: 'user' | AgentId; text: string }

/**
 * agent 第一次在这个任务里运行（没有自己的会话）：把任务里之前的对话放在这次的请求前面，请求放最后。
 * omitted：更早的没放进来（超了篇幅、导入时就没导入更早的）；transcript：导入的会话的完整记录在哪（agent 能自己去读）
 */
export function earlierConversationPrompt(lang: Lang, items: EarlierItem[], o: { omitted?: boolean; since?: boolean; transcript?: string; from?: AgentId }, request: string): string {
  const en = lang === 'en';
  const name = (w: EarlierItem['who']) => (w === 'user' ? (en ? 'User' : '用户') : AGENT_NAMES[w] ?? w);
  const from = o.from ? AGENT_NAMES[o.from] ?? o.from : null;
  // since：这个 agent 已经在这个任务里，中间换别的 agent 做过一些：只放它上次回复之后的
  const head = o.since
    ? (en ? '[Since your last reply] Other agents worked on this task in between. Here is what was said since your last reply; files on disk may have changed.'
      : '【你上次回复之后】中间换了别的 agent 做这个任务。下面是你上次回复之后的对话；磁盘上的文件可能改过。')
    : en
    ? `[Earlier in this task] Below is the conversation in this task before you joined${from ? ` (including a session imported from ${from})` : ' (with other agents)'}. You did not take part in it; use it as background. Files on disk may have changed since.`
    : `【这个任务里之前的对话】下面是你加入之前这个任务里的对话${from ? `（包括从 ${from} 导入的会话）` : '（和其他 agent 的）'}。你没有参与这些对话，当作背景来看；磁盘上的文件之后可能改过。`;
  return [
    head,
    ...(o.omitted ? [en ? '(Earlier messages are not included.)' : '（更早的消息没有放进来。）'] : []),
    ...(o.transcript ? [en ? `Full transcript of the imported session: ${o.transcript}` : `导入的会话的完整记录：${o.transcript}`] : []),
    ...items.map((x) => `### ${name(x.who)}\n${x.text}`),
    en ? '--- Current request ---' : '--- 这次的请求 ---',
    request,
  ].join('\n\n');
}
