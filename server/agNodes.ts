// Antigravity（agy 命令行的 stream-json）里的子 agent → agent 地图的 node 事件；子 agent 自己的记录 → 节点的用量、工具、结果。
// 字段名按真实录下的输出（test/fixtures/antigravity-subagents.jsonl，打过码）和磁盘上的记录（test/fixtures/antigravity-home，结构对过真实的）：
// - step_type 是 subagent（tool_name 是 invoke_subagent）的一步：先来 ACTIVE，subagent_info.subagents 里每个子 agent 有 type_name / role / initial_prompt；
//   同一个 step_index 的 DONE 再带上 duration_seconds，每个子 agent 多了自己的 conversation_id 和 log_uri（它的 transcript.jsonl）。
//   这一步的 DONE 只是“启动好了”：子 agent 在这之后才开始干活（真实运行里子 agent 的第一条记录比 DONE 晚 3 秒，又跑了 6～26 秒），
//   duration_seconds 只是启动用的时间。所以节点在这里保持运行中，结束和用时看子 agent 自己的记录（agChildSummary，由 agEnrich.ts 去读）。
// - 所有 step_update 都带主会话的 conversation_id（子 agent 自己的步骤不混进这个输出）：子 agent 的会话编号只当节点的别名，不当任务的会话。
// - 一步的状态（agy 程序里的 antigravity.localharness.StepUpdate.State）：ACTIVE、DONE、WAITING_FOR_USER、ERROR（输出时没有 STATE_ 前缀）。
// 子 agent 的状态、用时、用量、工具、结果不在输出里：由 orchestrator 读它的 transcript.jsonl（见 agEnrich.ts、transcript.ts 的 readAgChild），按这里的 agChildSummary 算。
// 纯计算，不碰文件和进程。
import type { AgentNodeStatus, ToolStep } from '../shared/types.ts';
import type { NodeEvent, NodePatch } from './agentmap.ts';

const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);
const clip = (s: unknown, n = 160) => {
  const t = typeof s === 'string' ? s : JSON.stringify(s ?? '');
  return t.length > n ? `${t.slice(0, n)}…` : t;
};

/** Antigravity 会话编号的格式（UUID，小写）：拼进路径之前都要先对一下 */
export const AG_CONVERSATION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * 一步的状态 → 节点状态。没有或 UNSPECIFIED 时不改；ACTIVE、WAITING_FOR_USER 是还在跑；
 * 不认识的：像取消的算停下，像排队、进行中的算还在跑，别的（看起来已经结束了）算出错
 */
export function agStepStatus(state: unknown): AgentNodeStatus | undefined {
  const s = typeof state === 'string' ? state.trim().toUpperCase().replace(/^STATE_/, '') : '';
  if (!s || s === 'UNSPECIFIED') return undefined;
  if (s === 'DONE') return 'done';
  if (s === 'ACTIVE' || /WAITING|PENDING|QUEUED|RUNNING|GENERATING/.test(s)) return 'running';
  if (/CANCEL|INTERRUPT|KILL|HALT|STOP/.test(s)) return 'stopped';
  return 'error';
}

/** 一步里第 i 个子 agent 的编号（一步可以同时启动好几个） */
export const agStepRef = (stepIndex: number, i: number) => `ag-step:${stepIndex}:${i}`;

/** 启动子 agent 的那一步（invoke_subagent）：它的 DONE 是启动好了，不是子 agent 结束了 */
export const agSpawnStep = (su: any) => su?.step_type === 'subagent' || su?.tool_name === 'invoke_subagent';

/**
 * 主 agent 的 step_update → 子 agent 节点（这一步没有子 agent 时为空）；ACTIVE 时还给一条工具记录，点它打开地图里的那个节点。
 * 启动子 agent 的一步 DONE 时不改状态、不记用时（子 agent 才刚开始）；出错、取消照样记（没启动起来）
 */
export function agStepNodes(su: any): { nodes: NodeEvent[]; tools: { name: string; detail: string; node: string }[] } {
  const list = su?.subagent_info?.subagents;
  const out: { nodes: NodeEvent[]; tools: { name: string; detail: string; node: string }[] } = { nodes: [], tools: [] };
  if (!Array.isArray(list) || !list.length) return out;
  const idx = Number.isInteger(su.step_index) && su.step_index >= 0 ? su.step_index as number : undefined;
  const reported = agStepStatus(su.state);
  const status = reported === 'done' && agSpawnStep(su) ? undefined : reported;
  const ended = status === 'done' || status === 'error' || status === 'stopped';
  const secs = num(su.duration_seconds);
  list.forEach((s: any, i: number) => {
    if (!s || typeof s !== 'object') return;
    const conv = str(s.conversation_id) && AG_CONVERSATION.test(s.conversation_id) ? s.conversation_id as string : undefined;
    // 没有步骤序号时按子 agent 的会话认；都没有的认不出是哪个，跳过
    const ref = idx != null ? agStepRef(idx, i) : conv;
    if (!ref) return;
    const role = str(s.role);
    const type = str(s.type_name);
    const file = str(s.log_uri);
    const patch: NodePatch = {
      ...(status ? { status } : {}),
      ...(str(s.initial_prompt) ? { prompt: s.initial_prompt } : {}),
      ...(ended && secs != null ? { durationMs: Math.round(secs * 1000) } : {}),
      ...(status === 'error' && str(su.error_message) ? { error: su.error_message } : {}),
      ...(conv || file ? { ref: { ...(conv ? { conversationId: conv } : {}), ...(file ? { file } : {}) } } : {}),
    };
    out.nodes.push({
      kind: 'node', ref, ...(conv && conv !== ref ? { alias: [conv] } : {}),
      create: { kind: 'agent', title: role ?? type ?? 'subagent', ...(type ? { agentType: type } : {}) },
      patch,
    });
    if (status === 'running' && str(su.state)?.toUpperCase() === 'ACTIVE') out.tools.push({ name: str(su.tool_name) ?? 'invoke_subagent', detail: clip(role ?? type ?? ''), node: ref });
  });
  return out;
}

// ---------- 子 agent 自己的记录（brain/<会话>/.system_generated/logs/transcript.jsonl） ----------
// 每行一条：{step_index, source: SYSTEM | USER_EXPLICIT | MODEL, type, status, created_at, content?, model?, input_tokens?, cache_read_tokens?, output_tokens?, tool_calls?: [{name, args}], error?}
// MODEL 的 PLANNER_RESPONSE 是模型的回复（content 是文字，tool_calls 是这次要调的工具，带用量）；紧接着的 MODEL 的 GENERIC 按顺序是那几个工具的结果
// （status 是 DONE / ERROR / CANCELED / RUNNING，出错时有 error）。thinking 是思考，不用。

/** 工具调用参数里能当摘要的（命令、路径、网址、查询、收件人、子 agent 的角色）；别的参数（文件内容、消息正文）不拿 */
export function agToolDetail(args: any): string {
  const a = args && typeof args === 'object' ? args : {};
  const v = a.CommandLine ?? a.Path ?? a.AbsolutePath ?? a.Url ?? a.Query ?? a.query ?? a.Recipient ?? a.Role ?? a.TypeName ?? a.TaskId;
  return typeof v === 'string' ? clip(v) : '';
}

/** 记录里一行 → 对象（坏行、半行为 null） */
export function agRecords(lines: string[]): any[] {
  const out: any[] = [];
  for (const l of lines) {
    try { const j = JSON.parse(l); if (j && typeof j === 'object') out.push(j); } catch { /* 跳过 */ }
  }
  return out;
}

export interface AgChildSummary {
  /** 第一条和最后一条记录的时间（毫秒，created_at；记录是 agy 所在机器的时钟） */
  firstAt?: number;
  lastAt?: number;
  /**
   * 记录看出来已经结束了：最后一条是模型的回复（PLANNER_RESPONSE），DONE 且不再调工具 → done；ERROR → error；CANCELED → stopped。
   * 别的（还在调工具、等工具结果）是还在跑，没有这项
   */
  end?: 'done' | 'error' | 'stopped';
  /** end 是 error 时记录里的出错信息 */
  error?: string;
  /** 只读了文件结尾一段（前面的回复、工具、第一条记录的时间都不在里面） */
  partial?: boolean;
  /** 用量：每次模型回复（PLANNER_RESPONSE）的 input_tokens + cache_read_tokens + output_tokens 加起来；一次都没有时没有 */
  tokens?: number;
  toolCount: number;
  /** 最后 50 个（和地图的上限一样由 fold 截） */
  tools: ToolStep[];
  /** 最后一次有文字的模型回复 */
  result?: string;
  model?: string;
}

/**
 * 子 agent 的记录 → 节点的用量、工具和结果。
 * 用量的算法：input_tokens 不含读缓存的部分（agy 的 total_tokens = input + output），所以三项相加才是这个子 agent 实际处理的 token 数，
 * 和 Claude Code / Codex 节点上的 total 口径一致（都含缓存）；思考的 token 记录里没有，不算。
 * 只读了文件结尾一段时，前面的回复和工具不在里面（数字偏小）
 */
export function agChildSummary(lines: string[], partial = false): AgChildSummary {
  let tokens: number | undefined;
  const tools: ToolStep[] = [];
  let result: string | undefined;
  let model: string | undefined;
  let firstAt: number | undefined;
  let lastAt: number | undefined;
  let last: any;
  for (const r of agRecords(lines)) {
    if (!str(r.source)) continue;
    last = r;
    const at = typeof r.created_at === 'string' ? Date.parse(r.created_at) : NaN;
    if (Number.isFinite(at)) { firstAt ??= at; lastAt = Math.max(lastAt ?? at, at); }
    if (r.source !== 'MODEL' || r.type !== 'PLANNER_RESPONSE') continue;
    const t = [r.input_tokens, r.cache_read_tokens, r.output_tokens].map(num);
    if (t.some((x) => x != null)) tokens = (tokens ?? 0) + t.reduce<number>((s, x) => s + (x ?? 0), 0);
    if (str(r.model)) model = r.model;
    for (const c of Array.isArray(r.tool_calls) ? r.tool_calls : []) {
      if (str(c?.name)) tools.push({ name: c.name, detail: agToolDetail(c.args) });
    }
    if (str(r.content)?.trim()) result = r.content;
  }
  // 结束了没有：只看最后一条（子 agent 收到主 agent 的新消息还会接着干，那时最后一条又是别的）
  let end: AgChildSummary['end'];
  let error: string | undefined;
  if (last?.source === 'MODEL' && last.type === 'PLANNER_RESPONSE') {
    const st = str(last.status)?.toUpperCase();
    const calls = Array.isArray(last.tool_calls) ? last.tool_calls.filter((c: any) => str(c?.name)) : [];
    if (st === 'ERROR') { end = 'error'; error = str(last.error); }
    else if (st === 'CANCELED' || st === 'CANCELLED') end = 'stopped';
    else if (st === 'DONE' && !calls.length) end = 'done';
  }
  return {
    ...(tokens != null ? { tokens } : {}), toolCount: tools.length, tools, ...(result ? { result } : {}), ...(model ? { model } : {}),
    ...(firstAt != null ? { firstAt } : {}), ...(lastAt != null ? { lastAt } : {}),
    ...(end ? { end } : {}), ...(error ? { error } : {}), ...(partial ? { partial } : {}),
  };
}

/**
 * 记录算出来的 → 节点的更新（工具整个换掉：同一个节点再读一次也不会重复）。
 * 结束了才给状态和用时：用时 = 最后一条记录的时间 - 第一条的（只读了结尾一段时第一条不是真的第一条，不给）
 */
export function agChildPatch(s: AgChildSummary): NodePatch {
  const dur = s.end && !s.partial && s.firstAt != null && s.lastAt != null ? s.lastAt - s.firstAt : undefined;
  return {
    ...(s.end ? { status: s.end } : {}),
    ...(dur != null && dur >= 0 ? { durationMs: dur } : {}),
    ...(s.end === 'error' && s.error ? { error: s.error } : {}),
    ...(s.tokens != null ? { tokens: s.tokens } : {}),
    toolCount: s.toolCount,
    tools: s.tools,
    ...(s.tools.length ? { lastTool: s.tools[s.tools.length - 1].name } : {}),
    ...(s.result ? { result: s.result } : {}),
    ...(s.model ? { model: s.model } : {}),
  };
}
