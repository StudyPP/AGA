// Claude Code 的 stream-json 里关于子 agent、工作流、后台命令的部分 → agent 地图的 node 事件。
// 字段名按 Claude Code 2.1.33x 的真实输出（AGA_ENGINE_TEE 录下的样本）和它的 SDK 定义。
import type { AgentNodeKind, AgentNodeStatus } from '../shared/types.ts';
import type { NodeEvent, NodePatch } from './agentmap.ts';

const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

/** 会启动子 agent 的工具（Task 是 2.1.63 以前的名字） */
const AGENT_TOOLS = new Set(['Agent', 'Task']);

/** task_type → 节点种类 */
function kindOf(taskType: unknown): AgentNodeKind {
  switch (taskType) {
    case 'local_agent': return 'agent';
    case 'local_workflow': return 'workflow';
    case 'local_bash': return 'shell';
    case 'remote_agent': return 'remote';
    default: return 'other';
  }
}

/** task_updated / task_notification 的状态 → 节点状态 */
function statusOf(s: unknown): AgentNodeStatus | undefined {
  switch (s) {
    case 'completed': return 'done';
    case 'failed': return 'error';
    case 'killed': case 'stopped': return 'stopped';
    case 'running': return 'running';
    case 'pending': case 'paused': return 'pending';
    default: return undefined;
  }
}

/** 工作流里一个 agent 的状态（workflow_progress 的 state） */
function rowStatus(state: unknown, started: boolean): AgentNodeStatus {
  switch (state) {
    case 'done': case 'completed': return 'done';
    case 'error': case 'failed': return 'error';
    case 'killed': case 'stopped': case 'cancelled': case 'skipped': return 'stopped';
    default: return started ? 'running' : 'pending';
  }
}

/** 主线程里启动子 agent / 工作流 / 后台命令的工具调用 → 新建节点（ref = tool_use id）；别的工具为 null */
export function spawnFromToolUse(c: any, parent?: string): NodeEvent | null {
  const i = c?.input ?? {};
  const id = str(c?.id);
  if (!id) return null;
  if (AGENT_TOOLS.has(c.name)) {
    return {
      kind: 'node', ref: id,
      create: { kind: 'agent', title: str(i.description) ?? str(i.name) ?? 'subagent', parent, agentType: str(i.subagent_type), model: str(i.model), background: i.run_in_background === true },
      patch: { prompt: str(i.prompt), ref: { toolUseId: id } },
    };
  }
  if (c.name === 'Workflow') {
    return { kind: 'node', ref: id, create: { kind: 'workflow', title: str(i.description) ?? 'Workflow', parent }, patch: { ref: { toolUseId: id } } };
  }
  if ((c.name === 'Bash' || c.name === 'PowerShell') && i.run_in_background === true) {
    return { kind: 'node', ref: id, create: { kind: 'shell', title: str(i.description) ?? str(i.command) ?? c.name, parent, background: true }, patch: { ref: { toolUseId: id } } };
  }
  return null;
}

/** 工具结果里的文字（content 可能是字符串，也可能是一组块） */
function resultText(content: unknown): string | undefined {
  if (typeof content === 'string') return content || undefined;
  if (Array.isArray(content)) {
    const t = content.map((b: any) => (b?.type === 'text' ? String(b.text ?? '') : '')).filter(Boolean).join('\n\n');
    return t || undefined;
  }
  return undefined;
}

/**
 * user 帧（工具结果）：子 agent、工作流、后台命令启动或结束时 tool_use_result 里有它们的编号、用量和结果。
 * 只更新已经有的节点（不认识的编号 fold 会忽略）
 */
export function nodesFromUser(ev: any): NodeEvent[] {
  const blocks: any[] = Array.isArray(ev?.message?.content) ? ev.message.content : [];
  const tr = blocks.find((b) => b?.type === 'tool_result' && str(b.tool_use_id));
  if (!tr) return [];
  const ref: string = tr.tool_use_id;
  const r = ev.tool_use_result ?? ev.toolUseResult;
  const patch: NodePatch = {};
  const alias: string[] = [];
  if (r && typeof r === 'object' && !Array.isArray(r)) {
    if (str(r.agentId)) { alias.push(r.agentId); patch.ref = { ...patch.ref, agentId: r.agentId }; }
    if (str(r.taskId)) { alias.push(r.taskId); patch.ref = { ...patch.ref, taskId: r.taskId }; }
    if (str(r.runId)) patch.ref = { ...patch.ref, runId: r.runId };
    if (str(r.backgroundTaskId)) { alias.push(r.backgroundTaskId); patch.ref = { ...patch.ref, taskId: r.backgroundTaskId }; }
    const file = str(r.outputFile) ?? str(r.backgroundOutputPath);
    if (file) patch.ref = { ...patch.ref, file };
    if (str(r.workflowName)) patch.title = r.workflowName;
    if (str(r.resolvedModel)) patch.model = r.resolvedModel;
    if (r.status === 'completed') {
      patch.status = 'done';
      patch.tokens = num(r.totalTokens);
      patch.toolCount = num(r.totalToolUseCount);
      patch.durationMs = num(r.totalDurationMs);
      patch.result = resultText(r.content) ?? resultText(tr.content);
    } else if (r.status === 'async_launched' || r.isAsync === true || str(r.backgroundTaskId)) {
      patch.status = 'running';
    }
  }
  if (tr.is_error === true) {
    patch.status = 'error';
    patch.error = resultText(tr.content);
  }
  if (!alias.length && !Object.keys(patch).length) return [];
  return [{ kind: 'node', ref, ...(alias.length ? { alias } : {}), patch }];
}

/** task_* 帧的节点编号：有 tool_use_id 用它（和启动它的工具调用是同一个节点），否则 task:<task_id> */
const taskRef = (ev: any) => str(ev.tool_use_id) ?? `task:${ev.task_id}`;

/** 工作流里的 agent：编号 = 工作流的 task_id # 第几个（agentId 一开始可能还没有） */
function workflowRows(ev: any): NodeEvent[] {
  const out: NodeEvent[] = [];
  const parent = str(ev.task_id);
  if (!parent) return out;
  for (const row of Array.isArray(ev.workflow_progress) ? ev.workflow_progress : []) {
    if (row?.type !== 'workflow_agent' || num(row.index) == null) continue;
    const started = num(row.startedAt) != null;
    const status = rowStatus(row.state, started);
    // 结束了的：开始时间 + 用时就是结束时间（不然按收到这一帧的时间算）
    const end = status === 'done' || status === 'error' || status === 'stopped' ? (num(row.startedAt) ?? NaN) + (num(row.durationMs) ?? NaN) : undefined;
    out.push({
      kind: 'node', ref: `${parent}#${row.index}`, ...(str(row.agentId) ? { alias: [row.agentId] } : {}),
      create: { kind: 'agent', title: str(row.label) ?? `agent ${row.index}`, parent, model: str(row.model), phase: str(row.phaseTitle), startedAt: num(row.startedAt) ?? num(row.queuedAt) },
      patch: {
        status, startedAt: num(row.startedAt), endedAt: num(end), model: str(row.model), tokens: num(row.tokens), toolCount: num(row.toolCalls), durationMs: num(row.durationMs),
        lastTool: str(row.lastToolName), prompt: str(row.promptPreview), result: str(row.resultPreview), error: str(row.error),
        ...(str(row.agentId) ? { ref: { agentId: row.agentId } } : {}),
      },
    });
  }
  for (const c of Array.isArray(ev.workflow_agent_tool_calls) ? ev.workflow_agent_tool_calls : []) {
    if (num(c?.index) == null || num(c.toolCalls) == null) continue;
    out.push({ kind: 'node', ref: `${parent}#${c.index}`, patch: { toolCount: c.toolCalls } });
  }
  return out;
}

/** system 帧：task_started / task_progress / task_updated / task_notification */
export function nodesFromSystem(ev: any): NodeEvent[] {
  switch (ev?.subtype) {
    case 'task_started': {
      if (!str(ev.task_id)) return [];
      const kind = kindOf(ev.task_type);
      return [{
        kind: 'node', ref: taskRef(ev), alias: [ev.task_id],
        create: { kind, title: str(ev.workflow_name) ?? str(ev.description) ?? kind, parent: str(ev.parent_task_id), agentType: str(ev.subagent_type), background: ev.is_backgrounded === true },
        patch: { title: str(ev.workflow_name), prompt: str(ev.prompt), ref: { taskId: ev.task_id, ...(str(ev.tool_use_id) ? { toolUseId: ev.tool_use_id } : {}) } },
      }];
    }
    case 'task_progress': {
      if (!str(ev.task_id)) return [];
      const u = ev.usage ?? {};
      return [
        { kind: 'node', ref: taskRef(ev), alias: [ev.task_id], patch: { tokens: num(u.total_tokens), toolCount: num(u.tool_uses), durationMs: num(u.duration_ms), lastTool: str(ev.last_tool_name) } },
        ...workflowRows(ev),
      ];
    }
    case 'task_updated': {
      if (!str(ev.task_id)) return [];
      const p = ev.patch ?? {};
      return [{ kind: 'node', ref: `task:${ev.task_id}`, alias: [ev.task_id], patch: { status: statusOf(p.status), endedAt: num(p.end_time), error: str(p.error) } }];
    }
    case 'task_notification': {
      if (!str(ev.task_id)) return [];
      const u = ev.usage ?? {};
      return [
        {
          kind: 'node', ref: taskRef(ev), alias: [ev.task_id],
          patch: {
            status: statusOf(ev.status), tokens: num(u.total_tokens), toolCount: num(u.tool_uses), durationMs: num(u.duration_ms) ?? num(ev.duration_ms),
            result: str(ev.result) ?? str(ev.summary), ...(str(ev.output_file) ? { ref: { file: ev.output_file } } : {}),
          },
        },
        ...workflowRows(ev),
      ];
    }
    // background_tasks_changed 不用：它比 task_started 先到、又不带 tool_use_id，会把同一个任务建成两个节点；
    // task_started 总会带着 tool_use_id 报同一个任务
    default:
      return [];
  }
}
