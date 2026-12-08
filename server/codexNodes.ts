// Codex app-server 里的子 agent（子线程）→ agent 地图的 node 事件。
// 字段名按真实录下的输出（test/fixtures/codex-subagent.jsonl，codex app-server 的 subAgentActivity）；
// collabAgentToolCall 和 thread_spawn 来源没在线上见过，按协议定义宽松地认（缺字段就跳过）。
//
// 节点只从“宣布”里建：主线程（或已经宣布过的子线程）的 subAgentActivity（kind 是 started 的）、collabAgentToolCall(spawnAgent)、
// 来源是 thread_spawn 的 thread/started；别的 kind 只更新已经有的节点。没宣布过的线程（Codex 自己的审查线程等）的事件先存着，
// 宣布了再补上；一直没宣布的在结束时丢掉，不会变成假的子 agent。
import type { AgentNodeStatus, ToolStep } from '../shared/types.ts';
import type { NodeEvent, NodePatch } from './agentmap.ts';

const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const clip = (s: unknown, n = 160) => {
  const t = typeof s === 'string' ? s : JSON.stringify(s ?? '');
  return t.length > n ? `${t.slice(0, n)}…` : t;
};

/** 没宣布的线程：每个最多存几条、最多存几个线程 */
export const CODEX_BUFFER = { events: 50, threads: 20 } as const;

/** 要存下来的子线程事件（其余的，例如命令输出的增量，地图用不上） */
const KEEP = new Set(['item/started', 'item/completed', 'item/agentMessage/delta', 'thread/tokenUsage/updated', 'turn/started', 'turn/completed', 'error']);

/** 一个条目开始时，算作哪种工具调用（主线程和子线程用同样的名字）；不是工具调用时为 null */
export function codexTool(it: any): ToolStep | null {
  switch (it?.type) {
    case 'commandExecution': return { name: 'shell', detail: clip(it.command) };
    case 'fileChange': return { name: 'edit', detail: clip((Array.isArray(it.changes) ? it.changes : []).map((c: any) => c?.path).join(', ')) };
    case 'mcpToolCall': case 'webSearch': return { name: it.type, detail: clip(it.tool ?? it.query ?? '') };
    default: return null;
  }
}

/** agentPath（/root/agent-1）的最后一段 */
const lastSeg = (p: unknown) => str(p)?.split('/').filter(Boolean).pop();

/** subAgentActivity 的 kind → 节点状态（interacted 之类的不改状态） */
function activityStatus(kind: unknown): AgentNodeStatus | undefined {
  switch (kind) {
    case 'started': return 'running';
    case 'completed': return 'done';
    case 'interrupted': case 'shutdown': return 'stopped';
    case 'failed': case 'errored': return 'error';
    default: return undefined;
  }
}

/** collabAgentToolCall 里 agentsStates 的一项 → 状态、结果、错误 */
function collabState(s: any): NodePatch {
  const msg = str(s?.message);
  switch (s?.status) {
    case 'pendingInit': return { status: 'pending' };
    case 'running': return { status: 'running' };
    case 'completed': return { status: 'done', result: msg };
    case 'errored': return { status: 'error', error: msg };
    case 'shutdown': case 'interrupted': return { status: 'stopped' };
    default: return {};
  }
}

/** 子线程回合结束的状态 */
function turnStatus(s: unknown): AgentNodeStatus | undefined {
  switch (s) {
    case 'completed': return 'done';
    case 'interrupted': return 'stopped';
    case 'failed': return 'error';
    default: return undefined;
  }
}

/** thread/started 的来源是“主 agent 开的子 agent”时：{上级线程, 名字}；别的来源（审查等）为 null */
function spawnSource(th: any): { parent?: string; title?: string; role?: string } | null {
  const sub = th?.source && typeof th.source === 'object' ? th.source.subAgent ?? th.source.sub_agent : undefined;
  const sp = sub && typeof sub === 'object' ? sub.thread_spawn ?? sub.threadSpawn : undefined;
  if (!sp || typeof sp !== 'object') return null;
  return {
    parent: str(sp.parent_thread_id) ?? str(sp.parentThreadId) ?? str(th.parentThreadId),
    title: lastSeg(sp.agent_path ?? sp.agentPath) ?? str(sp.agent_nickname) ?? str(sp.agentNickname),
    role: str(sp.agent_role) ?? str(sp.agentRole),
  };
}

/**
 * 一次运行里 Codex 子线程的状态：哪些线程宣布过（和它的上级线程）、没宣布的线程存下的事件、子线程回合的结果。
 * main() 是主线程的 id（会话开好后才知道）
 */
export class CodexNodes {
  /** 宣布过的子线程 → 上级线程（undefined = 主线程） */
  private known = new Map<string, string | undefined>();
  private buffer = new Map<string, { method: string; params: any }[]>();
  /** 子线程最近一个回合的结果（subAgentActivity 的 completed 按它报状态） */
  private final = new Map<string, AgentNodeStatus>();
  /** 已经从回合结束知道了结束时间的子线程 */
  private ended = new Set<string>();
  /** 子线程到现在所有回合的用时 */
  private spent = new Map<string, number>();
  /** 已经收到过增量的消息（第一段另起一段，后面的接着写） */
  private textItems = new Set<string>();

  constructor(private main: () => string | undefined) {}

  /** 主线程的一个条目（item/started、item/completed） */
  mainItem(it: any): NodeEvent[] {
    return this.announce(it, undefined);
  }

  /** 子线程的一条通知（tid 是它的线程 id） */
  child(method: string, p: any, tid: string): NodeEvent[] {
    if (method === 'thread/started') {
      const sp = spawnSource(p.thread);
      if (!sp) return [];
      const parent = sp.parent && sp.parent !== this.main() && this.known.has(sp.parent) ? sp.parent : undefined;
      return this.open(tid, parent, { title: sp.title ?? sp.role ?? 'subagent', agentType: sp.role });
    }
    if (!this.known.has(tid)) {
      if (!KEEP.has(method)) return [];
      let list = this.buffer.get(tid);
      if (!list) {
        if (this.buffer.size >= CODEX_BUFFER.threads) return [];
        list = [];
        this.buffer.set(tid, list);
      }
      list.push({ method, params: p });
      // 存最近的：回合的结果在最后
      if (list.length > CODEX_BUFFER.events) list.shift();
      return [];
    }
    return this.mapChild(method, p, tid);
  }

  /** 运行结束：没宣布的线程存下的事件不要了 */
  drop() {
    this.buffer.clear();
  }

  /** target 是不是 from 自己或它的上级（子 agent 和主线程、上级打交道的 activity 不算新的子 agent） */
  private isAncestor(target: string, from: string | undefined): boolean {
    let cur = from;
    for (let i = 0; cur && i < 64; i++) {
      if (cur === target) return true;
      cur = this.known.get(cur);
    }
    return false;
  }

  /**
   * 宣布一个子线程：建节点，补上它之前存下的事件。已经宣布过的不改上级（create 不带 parent），
   * 免得别的线程发来的 activity 把它挂到发送者下面
   */
  private open(tid: string, parent: string | undefined, init: { title: string; agentType?: string; model?: string; effort?: string; startedAt?: number }, patch: NodePatch = {}): NodeEvent[] {
    const fresh = !this.known.has(tid);
    if (fresh) this.known.set(tid, parent);
    const out: NodeEvent[] = [{
      kind: 'node', ref: tid,
      create: { kind: 'agent', title: init.title, ...(fresh ? { parent } : {}), agentType: init.agentType, model: init.model, effort: init.effort, startedAt: init.startedAt },
      patch: { ...patch, ref: { threadId: tid } },
    }];
    if (fresh) {
      const saved = this.buffer.get(tid) ?? [];
      this.buffer.delete(tid);
      for (const e of saved) out.push(...this.mapChild(e.method, e.params, tid));
    }
    return out;
  }

  /** 条目里的宣布：subAgentActivity、collabAgentToolCall；from = 发出它的线程（undefined = 主线程） */
  private announce(it: any, from: string | undefined): NodeEvent[] {
    if (it?.type === 'subAgentActivity') {
      const target = str(it.agentThreadId);
      if (!target || target === this.main() || this.isAncestor(target, from)) return [];
      const title = lastSeg(it.agentPath) ?? 'subagent';
      if (it.kind === 'started') {
        const patch: NodePatch = { title, status: 'running' };
        if (str(it.model)) patch.model = it.model;
        return this.open(target, from, { title, model: str(it.model), effort: str(it.reasoningEffort), startedAt: num(it.startedAtMs) }, patch);
      }
      // 别的 kind（interacted、completed 等，可能是兄弟线程之间发的）：只更新宣布过的节点，不建节点、不改上级
      if (!this.known.has(target)) return [];
      let status = activityStatus(it.kind);
      const patch: NodePatch = {};
      if (status === 'done') {
        // 子线程的回合失败、被打断时，completed 也按回合的结果算
        status = this.final.get(target) ?? 'done';
        if (!this.ended.has(target)) patch.endedAt = num(it.completedAtMs) ?? num(it.startedAtMs);
      }
      if (status) patch.status = status;
      return Object.keys(patch).length ? [{ kind: 'node', ref: target, patch }] : [];
    }
    if (it?.type === 'collabAgentToolCall') {
      const ids: string[] = (Array.isArray(it.receiverThreadIds) ? it.receiverThreadIds : []).filter((x: unknown) => typeof x === 'string' && x);
      const states = it.agentsStates && typeof it.agentsStates === 'object' ? it.agentsStates : {};
      const out: NodeEvent[] = [];
      if (it.tool === 'spawnAgent') {
        for (const id of ids) {
          if (id === this.main() || this.isAncestor(id, from)) continue;
          const title = lastSeg(it.agentPath) ?? str(it.agentNickname) ?? 'subagent';
          out.push(...this.open(id, from, { title, model: str(it.model), effort: str(it.reasoningEffort) }, { prompt: str(it.prompt), ...collabState(states[id]) }));
        }
        return out;
      }
      // 别的协作工具（等待、关闭等）：只更新已经有的节点
      for (const id of new Set([...ids, ...Object.keys(states)])) {
        if (!this.known.has(id)) continue;
        const patch = collabState(states[id]);
        if (Object.keys(patch).length) out.push({ kind: 'node', ref: id, patch });
      }
      return out;
    }
    return [];
  }

  /** 宣布过的子线程的通知 → 它的节点 */
  private mapChild(method: string, p: any, tid: string): NodeEvent[] {
    switch (method) {
      case 'item/started': {
        const it = p.item ?? {};
        if (it.type === 'subAgentActivity' || it.type === 'collabAgentToolCall') return this.announce(it, tid);
        const tool = codexTool(it);
        return tool ? [{ kind: 'node-tool', ref: tid, tool }] : [];
      }
      case 'item/completed': {
        const it = p.item ?? {};
        if (it.type === 'subAgentActivity' || it.type === 'collabAgentToolCall') return this.announce(it, tid);
        if (it.type !== 'agentMessage' || !str(it.text)) return [];
        // 最后一条消息就是它的回答；没收到过增量时也记进它说的话
        const out: NodeEvent[] = [];
        if (!this.textItems.has(`${tid}\n${it.id}`)) out.push({ kind: 'node-text', ref: tid, text: it.text });
        out.push({ kind: 'node', ref: tid, patch: { result: it.text } });
        return out;
      }
      case 'item/agentMessage/delta': {
        if (!str(p.delta)) return [];
        const key = `${tid}\n${p.itemId}`;
        const first = !this.textItems.has(key);
        this.textItems.add(key);
        return [{ kind: 'node-text', ref: tid, text: p.delta, ...(first ? {} : { delta: true }) }];
      }
      case 'thread/tokenUsage/updated': {
        // total 是这个线程到现在一共用的：替换，不累加
        const tokens = num(p.tokenUsage?.total?.totalTokens);
        return tokens == null ? [] : [{ kind: 'node', ref: tid, patch: { tokens } }];
      }
      case 'turn/started': {
        // 跑完后又给它发了消息（interacted）：新的回合，开始时间往后挪，卡片回到运行中（见 fold 的重试规则）
        const again = this.final.has(tid);
        this.final.delete(tid);
        this.ended.delete(tid);
        const at = num(p.turn?.startedAt);
        return [{ kind: 'node', ref: tid, patch: { status: 'running', ...(again ? { startedAt: at != null ? at * 1000 : Date.now() } : {}) } }];
      }
      case 'turn/completed': {
        const turn = p.turn ?? {};
        const status = turnStatus(turn.status);
        if (!status) return [];
        this.final.set(tid, status);
        const end = num(turn.completedAt);
        if (end != null) this.ended.add(tid);
        // 用时是这个线程所有回合加起来的（后来又给它发了消息时会有好几个回合）
        const ms = num(turn.durationMs);
        const spent = ms == null ? this.spent.get(tid) : (this.spent.get(tid) ?? 0) + ms;
        if (spent != null) this.spent.set(tid, spent);
        const err = status === 'error' ? str(turn.error?.message) ?? str(turn.error) : undefined;
        return [{ kind: 'node', ref: tid, patch: { status, durationMs: spent, ...(end != null ? { endedAt: end * 1000 } : {}), ...(err ? { error: clip(err, 500) } : {}) } }];
      }
      case 'error': {
        // 会重试的不算；状态等回合结束再定
        if (p.willRetry === true) return [];
        const msg = str(p.error?.message) ?? str(p.message);
        return msg ? [{ kind: 'node', ref: tid, patch: { error: clip(msg, 500) } }] : [];
      }
      default:
        return [];
    }
  }
}
