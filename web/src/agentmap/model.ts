// agent 地图：把一条消息的节点表（AgentMessage.agents，扁平的）整理成树，给对话框用。纯计算，不碰界面，方便测试。
import { CATALOG } from '../../../shared/agents.ts';
import type { AgentId, AgentMessage, AgentNode } from '../../../shared/types.ts';

/** 会报告子 agent 的 agent（其他的地图里写“还不支持”）：shared/agents.ts 里 mapSupport 是 live 的 */
export const MAP_AGENTS: ReadonlySet<AgentId> = new Set<AgentId>(CATALOG.filter((a) => a.mapSupport === 'live').map((a) => a.id));

export const isOpen = (n: Pick<AgentNode, 'status'>) => n.status === 'running' || n.status === 'pending';

/** 每个节点和它下面所有节点加起来 */
export interface Rollup {
  /** 下面一共几个（不含自己） */
  descendants: number;
  /** 自己和下面还在跑的 */
  running: number;
  /** 自己和下面的 token */
  tokens: number;
}

export interface NodeIndex {
  byId: Map<string, AgentNode>;
  /** 上级 → 直接的下级（按开始时间）；null = 这一步的 agent 自己启动的 */
  kids: Map<string | null, AgentNode[]>;
  roll: Map<string, Rollup>;
  /** 整张图：一共几个、几个还在跑、token 加起来 */
  total: Rollup;
}

/** 排序：先开始的在前，同时开始的按编号（n2 在 n10 前面） */
const order = (a: AgentNode, b: AgentNode) => a.startedAt - b.startedAt || (Number(a.id.slice(1)) || 0) - (Number(b.id.slice(1)) || 0);

export function indexNodes(nodes: AgentNode[]): NodeIndex {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const kids = new Map<string | null, AgentNode[]>();
  // 上级不在表里（数据坏了、超过上限没记下）：挂在最上面
  const parentOf = (n: AgentNode) => (n.parentId != null && byId.has(n.parentId) && n.parentId !== n.id ? n.parentId : null);
  for (const n of nodes) {
    const p = parentOf(n);
    const l = kids.get(p);
    if (l) l.push(n); else kids.set(p, [n]);
  }
  // 从最上面走不到的（上级成了环，数据坏了）：也挂在最上面，免得看不到
  const reach = new Set<string>();
  const walk = (p: string | null) => { for (const k of kids.get(p) ?? []) if (!reach.has(k.id)) { reach.add(k.id); walk(k.id); } };
  walk(null);
  for (const n of nodes) {
    if (reach.has(n.id)) continue;
    const top = kids.get(null) ?? [];
    top.push(n);
    kids.set(null, top);
    const old = kids.get(parentOf(n));
    if (old) kids.set(parentOf(n), old.filter((x) => x.id !== n.id));
    walk(n.id);
    reach.add(n.id);
  }
  for (const l of kids.values()) l.sort(order);
  const roll = new Map<string, Rollup>();
  // 从下往上加；有环时（不该有）每个节点只算一次
  const visit = (n: AgentNode, seen: Set<string>): Rollup => {
    const have = roll.get(n.id);
    if (have) return have;
    const r: Rollup = { descendants: 0, running: isOpen(n) ? 1 : 0, tokens: n.tokens ?? 0 };
    seen.add(n.id);
    for (const k of kids.get(n.id) ?? []) {
      if (seen.has(k.id)) continue;
      const kr = visit(k, seen);
      r.descendants += 1 + kr.descendants;
      r.running += kr.running;
      r.tokens += kr.tokens;
    }
    roll.set(n.id, r);
    return r;
  };
  const total: Rollup = { descendants: 0, running: 0, tokens: 0 };
  for (const n of nodes) visit(n, new Set());
  for (const n of nodes) {
    total.descendants++;
    if (isOpen(n)) total.running++;
    total.tokens += n.tokens ?? 0;
  }
  return { byId, kids, roll, total };
}

/** 节点表的签名：没变时不重新整理 */
export const nodesSig = (nodes: AgentNode[] | undefined) =>
  (nodes ?? []).map((n) => `${n.id}:${n.parentId ?? ''}:${n.status}:${n.rev}:${n.tokens ?? ''}:${n.toolCount ?? ''}:${n.startedAt}:${n.endedAt ?? ''}:${n.title}`).join('|');

/** 地图的主区放 agent 和工作流；后台命令放在下面一条 */
export const inBackground = (n: AgentNode) => n.kind === 'shell';

export function lanes(kids: AgentNode[] | undefined): { main: AgentNode[]; background: AgentNode[] } {
  const main: AgentNode[] = [];
  const background: AgentNode[] = [];
  for (const n of kids ?? []) (inBackground(n) ? background : main).push(n);
  return { main, background };
}

/** 一条消息的子 agent 有几个、几个还在跑 */
export function mapCount(m: Pick<AgentMessage, 'agents'> | undefined): { total: number; running: number } {
  const nodes = m?.agents ?? [];
  return { total: nodes.length, running: nodes.filter(isOpen).length };
}

/** 从一步打开地图时看哪条消息：最近有子 agent 的那条，都没有时最近的那条 */
export function mapTarget(msgs: AgentMessage[] | undefined): AgentMessage | undefined {
  const l = msgs ?? [];
  for (let i = l.length - 1; i >= 0; i--) if (l[i].agents?.length) return l[i];
  return l[l.length - 1];
}

export type MapState = 'ok' | 'unsupported' | 'legacy' | 'empty-running' | 'empty-done';

/** 地图里什么都没有时说为什么 */
export function mapState(m: Pick<AgentMessage, 'agent' | 'agents' | 'trace' | 'status'>): MapState {
  if (m.agents?.length) return 'ok';
  if (!MAP_AGENTS.has(m.agent)) return 'unsupported';
  // 这个功能之前跑的：没记会话、也没有节点
  if (!m.trace) return 'legacy';
  // 这样运行的不报告子 agent（例如 AGA_CODEX_EXEC 时 Codex 走 codex exec）
  if (m.trace.map === 0) return 'unsupported';
  // 加标记之前跑的：Claude Code 那时已经会报告子 agent，别的 agent（Codex）是后来才支持的
  if (m.trace.map == null && m.agent !== 'cc') return 'legacy';
  return m.status === 'running' ? 'empty-running' : 'empty-done';
}

/** 从最上面到这个节点的一串（不含这一步的 agent 自己）；不认识时为空 */
export function pathTo(index: NodeIndex, id: string | null): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (let cur = id == null ? undefined : index.byId.get(id); cur && !seen.has(cur.id); ) {
    seen.add(cur.id);
    out.unshift(cur.id);
    cur = cur.parentId == null ? undefined : index.byId.get(cur.parentId);
  }
  return out;
}

/** 钻进去的那一串里有节点没了：退到还在的那一层 */
export function keepPath(index: NodeIndex, path: string[]): string[] {
  const k = path.findIndex((id) => !index.byId.has(id));
  return k < 0 ? path : path.slice(0, k);
}

/** 用时：结束了的用记下的（或结束减开始），还在跑的到现在 */
export function nodeElapsed(n: AgentNode, now: number): number | undefined {
  if (n.durationMs != null && !isOpen(n)) return n.durationMs;
  if (n.endedAt != null) return Math.max(0, n.endedAt - n.startedAt);
  if (isOpen(n)) return Math.max(0, now - n.startedAt);
  return n.durationMs;
}
