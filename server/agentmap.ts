// agent 地图：把引擎报告的子 agent、工作流、后台命令（node 事件）合成一份扁平的节点表。
// 节点摘要很小，跟着消息走；提示词、结果、工具调用这些详细内容另外存（见 agentmap-store.ts）。
// 纯计算，不碰文件和进程，方便测试。
import type { AgentNode, AgentNodeDetail, AgentNodeKind, AgentNodeStatus, ToolStep } from '../shared/types.ts';

/** 引擎事件里新建一个节点时给的内容（parent 是引擎的编号，没有 = 这一步的 agent 自己） */
export interface NodeInit {
  kind: AgentNodeKind;
  title: string;
  parent?: string;
  agentType?: string;
  model?: string;
  effort?: string;
  phase?: string;
  background?: boolean;
  startedAt?: number;
}

/** 更新一个节点：摘要的字段直接改，prompt / result / error / ref 进详细内容 */
export interface NodePatch {
  title?: string;
  status?: AgentNodeStatus;
  model?: string;
  phase?: string;
  /** 真正开始的时间（排队时建的节点先用排队时间） */
  startedAt?: number;
  endedAt?: number;
  durationMs?: number;
  tokens?: number;
  toolCount?: number;
  lastTool?: string;
  prompt?: string;
  result?: string;
  error?: string;
  ref?: AgentNodeDetail['ref'];
  /** 整个换掉工具列表（从子 agent 自己的记录里重新算出来的，再算一次也不会重复）；超过上限时留最后的 */
  tools?: ToolStep[];
}

/** 引擎事件：ref 是引擎里的编号（tool_use id、task id、agentId、线程 id），alias 是同一个节点的别的编号 */
export type NodeEvent =
  | { kind: 'node'; ref: string; alias?: string[]; create?: NodeInit; patch?: NodePatch }
  | { kind: 'node-tool'; ref: string; tool: ToolStep }
  /** delta：接着上一段写（同一条消息的增量）；否则是新的一段，和前面空一行 */
  | { kind: 'node-text'; ref: string; text: string; delta?: boolean };

export const MAP_LIMITS = {
  nodes: 200, title: 80, agentType: 32, model: 40, phase: 40, lastTool: 60,
  prompt: 4000, result: 8000, text: 4000, error: 500, tools: 50, toolDetail: 160,
} as const;

/** 存在单独文件里的内容：别名表（引擎编号 → 本地编号）和每个节点的详细内容 */
export interface AgentMapFile {
  v: 1;
  messageId: string;
  aliases: Record<string, string>;
  detail: Record<string, AgentNodeDetail>;
}

/** 超过上限的节点：编号指到这里，它和它下面的事件都不要了 */
const DROPPED = '-';
const TERMINAL: AgentNodeStatus[] = ['done', 'error', 'stopped'];

const head = (s: string | undefined, n: number) => (s == null ? undefined : s.length > n ? `${s.slice(0, n - 1)}…` : s);
const tail = (s: string, n: number) => (s.length > n ? `…${s.slice(s.length - n + 1)}` : s);
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);

export class AgentMapFold {
  nodes: AgentNode[] = [];
  dropped = 0;
  private aliases = new Map<string, string>();
  private details = new Map<string, AgentNodeDetail>();
  private seq = 0;

  constructor(readonly messageId: string, file?: AgentMapFile, nodes?: AgentNode[]) {
    if (file) {
      for (const [k, v] of Object.entries(file.aliases)) this.aliases.set(k, v);
      for (const [k, v] of Object.entries(file.detail)) this.details.set(k, v);
    }
    if (nodes) {
      this.nodes = nodes.map((n) => ({ ...n }));
      this.seq = Math.max(0, ...this.nodes.map((n) => Number(n.id.slice(1)) || 0));
    }
  }

  /** 引擎编号 → 本地编号；不认识或超过上限的为 undefined */
  resolve(ref: string | undefined): string | undefined {
    const id = ref == null ? undefined : this.aliases.get(ref);
    return id && id !== DROPPED ? id : undefined;
  }

  detail(id: string): AgentNodeDetail | undefined {
    return this.details.get(id);
  }

  /** 处理一个事件；节点表或详细内容变了时返回 true */
  apply(e: NodeEvent, now = Date.now()): boolean {
    if (this.aliases.get(e.ref) === DROPPED) return false;
    let id = this.resolve(e.ref);
    if (e.kind === 'node') {
      // 别名里有已经认识的：同一个节点（不同事件先到的编号不一样）
      if (!id) for (const a of e.alias ?? []) { const x = this.resolve(a); if (x) { id = x; break; } }
      if (!id && e.alias?.some((a) => this.aliases.get(a) === DROPPED)) return false;
      let changed = false;
      if (!id) {
        if (!e.create) return false;
        id = this.add(e.ref, e.create, now);
        if (!id) return false;
        changed = true;
      } else if (e.create) changed = this.fill(id, e.create) || changed;
      for (const a of [e.ref, ...(e.alias ?? [])]) if (a && !this.aliases.has(a)) { this.aliases.set(a, id); changed = true; }
      if (e.patch) changed = this.patch(id, e.patch, now) || changed;
      return changed;
    }
    // 子 agent 的工具调用、文字：不认识的编号（没看到它是怎么启动的）先建一个
    if (!id) {
      id = this.add(e.ref, { kind: 'other', title: 'subagent' }, now);
      if (!id) return false;
    }
    const n = this.node(id)!;
    const d = this.det(id);
    if (e.kind === 'node-tool') {
      // 这次调用启动的节点（引擎编号 → 本地编号；地图里点这一行选中它）
      const started = e.tool.node ? this.resolve(e.tool.node) : undefined;
      d.tools.push({ name: head(e.tool.name, MAP_LIMITS.lastTool)!, detail: head(e.tool.detail, MAP_LIMITS.toolDetail)!, ...(started ? { node: started } : {}) });
      if (d.tools.length > MAP_LIMITS.tools) { d.toolsDropped = (d.toolsDropped ?? 0) + d.tools.length - MAP_LIMITS.tools; d.tools.splice(0, d.tools.length - MAP_LIMITS.tools); }
      n.lastTool = head(e.tool.name, MAP_LIMITS.lastTool);
      n.toolCount = Math.max(n.toolCount ?? 0, (d.toolsDropped ?? 0) + d.tools.length);
    } else {
      d.text = tail((d.text ? (e.delta ? d.text : `${d.text}\n\n`) : '') + e.text, MAP_LIMITS.text);
    }
    n.rev++;
    return true;
  }

  /** 运行结束：还开着的节点算停下了（AGA 结束了引擎进程，后台的也一起结束） */
  finish(now = Date.now()): boolean {
    let changed = false;
    for (const n of this.nodes) {
      if (n.status !== 'running' && n.status !== 'pending') continue;
      n.status = 'stopped';
      n.endedAt ??= now;
      changed = true;
    }
    return changed;
  }

  file(): AgentMapFile {
    return { v: 1, messageId: this.messageId, aliases: Object.fromEntries(this.aliases), detail: Object.fromEntries(this.details) };
  }

  private node(id: string) { return this.nodes.find((n) => n.id === id); }

  private det(id: string): AgentNodeDetail {
    let d = this.details.get(id);
    if (!d) { d = { id, tools: [] }; this.details.set(id, d); }
    return d;
  }

  private add(ref: string, c: NodeInit, now: number): string | undefined {
    if (this.nodes.length >= MAP_LIMITS.nodes) {
      this.dropped++;
      this.aliases.set(ref, DROPPED);
      return undefined;
    }
    // 上级不认识（还没看到、超过了上限）时挂在最上面；上级超过了上限时它也不要
    if (c.parent != null && this.aliases.get(c.parent) === DROPPED) {
      this.dropped++;
      this.aliases.set(ref, DROPPED);
      return undefined;
    }
    const id = `n${++this.seq}`;
    this.aliases.set(ref, id);
    this.nodes.push({
      id, parentId: this.resolve(c.parent) ?? null, kind: c.kind, title: head(c.title, MAP_LIMITS.title) || c.kind,
      ...(c.agentType ? { agentType: head(c.agentType, MAP_LIMITS.agentType) } : {}),
      ...(c.model ? { model: head(c.model, MAP_LIMITS.model) } : {}),
      ...(c.effort ? { effort: head(c.effort, 16) } : {}),
      ...(c.phase ? { phase: head(c.phase, MAP_LIMITS.phase) } : {}),
      ...(c.background ? { background: true } : {}),
      status: 'running', startedAt: num(c.startedAt) ?? now, rev: 0,
    });
    return id;
  }

  /** 已经有的节点：只补还没有的字段，不改上级 */
  private fill(id: string, c: NodeInit): boolean {
    const n = this.node(id)!;
    let changed = false;
    const set = <K extends keyof AgentNode>(k: K, v: AgentNode[K] | undefined) => { if (v != null && v !== '' && n[k] == null) { n[k] = v; changed = true; } };
    set('agentType', head(c.agentType, MAP_LIMITS.agentType));
    set('model', head(c.model, MAP_LIMITS.model));
    set('effort', head(c.effort, 16));
    set('phase', head(c.phase, MAP_LIMITS.phase));
    if (c.background && !n.background) { n.background = true; changed = true; }
    // 先由别的事件建出来、上级还不知道的：现在知道了就挂上（不能挂到自己下面）
    if (n.parentId == null && c.parent != null) {
      const p = this.resolve(c.parent);
      if (p && p !== id && !this.isUnder(p, id)) { n.parentId = p; changed = true; }
    }
    return changed;
  }

  private isUnder(id: string, root: string): boolean {
    for (let cur: string | null | undefined = id, i = 0; cur && i < MAP_LIMITS.nodes; i++) {
      if (cur === root) return true;
      cur = this.node(cur)?.parentId;
    }
    return false;
  }

  private patch(id: string, p: NodePatch, now: number): boolean {
    const n = this.node(id)!;
    let changed = false;
    let detailChanged = false;
    const set = <K extends keyof AgentNode>(k: K, v: AgentNode[K] | undefined) => { if (v != null && n[k] !== v) { n[k] = v; changed = true; } };
    set('title', head(p.title, MAP_LIMITS.title) || undefined);
    set('model', head(p.model, MAP_LIMITS.model) || undefined);
    set('phase', head(p.phase, MAP_LIMITS.phase) || undefined);
    const startedBefore = num(p.startedAt) != null && n.startedAt !== p.startedAt ? n.startedAt : undefined;
    set('startedAt', num(p.startedAt));
    set('tokens', num(p.tokens));
    set('toolCount', num(p.toolCount));
    set('durationMs', num(p.durationMs));
    set('lastTool', head(p.lastTool, MAP_LIMITS.lastTool) || undefined);
    // 结束了的不再回到运行中（晚到的进度帧）；重启后不知道的（lost）可以更新。
    // 开始时间往后变了是重试（工作流里的 agent 失败后再来一次）：回到运行中
    const retry = startedBefore != null && n.startedAt > startedBefore;
    if (p.status && p.status !== n.status && (retry || !(TERMINAL.includes(n.status) && !TERMINAL.includes(p.status)))) {
      n.status = p.status;
      changed = true;
      if (TERMINAL.includes(p.status)) n.endedAt ??= num(p.endedAt) ?? now;
      else delete n.endedAt;
    }
    if (p.endedAt != null && TERMINAL.includes(n.status)) set('endedAt', num(p.endedAt));
    const d = this.det(id);
    const dset = (k: 'prompt' | 'result' | 'error', v: string | undefined, max: number) => {
      const x = head(v, max);
      if (x && d[k] !== x) { d[k] = x; detailChanged = true; }
    };
    dset('prompt', p.prompt, MAP_LIMITS.prompt);
    dset('result', p.result, MAP_LIMITS.result);
    dset('error', p.error, MAP_LIMITS.error);
    if (p.tools) {
      const kept = p.tools.slice(-MAP_LIMITS.tools).map((t) => ({ name: head(t.name, MAP_LIMITS.lastTool)!, detail: head(t.detail, MAP_LIMITS.toolDetail)! }));
      const dropped = p.tools.length - kept.length;
      if (JSON.stringify(kept) !== JSON.stringify(d.tools) || (d.toolsDropped ?? 0) !== dropped) {
        d.tools = kept;
        if (dropped) d.toolsDropped = dropped; else delete d.toolsDropped;
        detailChanged = true;
      }
    }
    if (p.ref) {
      const next = { ...d.ref };
      for (const [k, v] of Object.entries(p.ref)) if (typeof v === 'string' && v && (next as any)[k] !== v) { (next as any)[k] = v.slice(0, 600); detailChanged = true; }
      d.ref = next;
    }
    if (detailChanged) { n.rev++; changed = true; }
    return changed;
  }
}

/** AGA 重启（或复制任务）时还在跑的节点：之后收不到消息了 */
export function markLost(nodes: AgentNode[] | undefined): boolean {
  let changed = false;
  for (const n of nodes ?? []) if (n.status === 'running' || n.status === 'pending') { n.status = 'lost'; changed = true; }
  return changed;
}
