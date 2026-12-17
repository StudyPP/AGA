// 后台小活（每轮结束后的总结、画流程）用哪个 agent、哪个模型：服务端和界面共用同一套判断。
// 空 = 自动。选的 agent 用不了时退回备选的 agent，这时选的模型、强度不用（那是另一个 agent 的）。
import type { AgentId, AgentModelPick } from './types.ts';
import { MODEL_ID_OR_EMPTY_RE } from './types.ts';

/** 强度：短的 id（low、high、xhigh……） */
export const EFFORT_ID_RE = /^[\w.-]{0,24}$/;

/** 实际用的 agent：选的能用就用它，否则按 fallback 的顺序第一个能用的；都不能用时 null */
export function pickAgent(pick: AgentModelPick | undefined, usable: readonly AgentId[], fallback: readonly AgentId[]): AgentId | null {
  if (pick?.agent && usable.includes(pick.agent)) return pick.agent;
  return fallback.find((a) => usable.includes(a)) ?? null;
}

/** 实际用的 agent，以及（用的是选的那个时）选的模型和强度；configured = 用的是设置里选的 agent */
export function resolvePick(pick: AgentModelPick | undefined, usable: readonly AgentId[], fallback: readonly AgentId[]):
  { agent: AgentId; model?: string; effort?: string; configured: boolean } | null {
  const agent = pickAgent(pick, usable, fallback);
  if (!agent) return null;
  if (agent !== pick?.agent) return { agent, configured: false };
  return { agent, configured: true, ...(pick.model ? { model: pick.model } : {}), ...(pick.model && pick.effort ? { effort: pick.effort } : {}) };
}

/** 画流程默认用 Claude Code 的这个模型（自动时） */
export const DRAFT_DEFAULT = { agent: 'cc', model: 'haiku' } as const;

/**
 * 画流程用的 agent 和模型：设置里选了、能用就用它；否则 Claude Code（能用时，用 haiku），再否则 order 里第一个能用的（用它的默认模型）
 */
export function draftPick(pick: AgentModelPick | undefined, usable: readonly AgentId[], order: readonly AgentId[]):
  { agent: AgentId; model?: string; effort?: string; configured: boolean } | null {
  const r = resolvePick(pick, usable, [DRAFT_DEFAULT.agent, ...order]);
  if (r && !r.configured && r.agent === DRAFT_DEFAULT.agent) return { ...r, model: DRAFT_DEFAULT.model };
  return r;
}

/**
 * 收到的选择洗干净：agent 要是认识的（known），模型、强度要是普通的 id；空的、不认识的键都去掉。
 * 没有 agent（自动）时模型、强度没有意义，也去掉
 */
export function cleanPick(v: unknown, known: (a: string) => boolean): AgentModelPick {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
  const p = v as Record<string, unknown>;
  if (typeof p.agent !== 'string' || !p.agent || !known(p.agent)) return {};
  const out: AgentModelPick = { agent: p.agent };
  if (typeof p.model === 'string' && p.model && MODEL_ID_OR_EMPTY_RE.test(p.model)) out.model = p.model;
  if (out.model && typeof p.effort === 'string' && p.effort && EFFORT_ID_RE.test(p.effort)) out.effort = p.effort;
  return out;
}

/**
 * 设置接口收到一部分时合进现有的：只改给了的几项。
 * agent 为 '' / null = 自动（模型、强度一起清掉）；换了 agent 时旧的模型、强度不要；模型、强度为 '' / null = 默认。
 * 不认识的 agent、不合法的模型名：这次的改动整个不收
 */
export function mergePick(cur: AgentModelPick | undefined, patch: unknown, known: (a: string) => boolean): AgentModelPick {
  const base: AgentModelPick = cleanPick(cur, () => true);
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return base;
  const p = patch as Record<string, unknown>;
  const has = (k: string) => Object.prototype.hasOwnProperty.call(p, k);
  const blank = (v: unknown) => v === '' || v === null;
  const okModel = (v: unknown) => blank(v) || (typeof v === 'string' && MODEL_ID_OR_EMPTY_RE.test(v));
  const okEffort = (v: unknown) => blank(v) || (typeof v === 'string' && EFFORT_ID_RE.test(v));
  if (has('agent') && !blank(p.agent) && !(typeof p.agent === 'string' && known(p.agent))) return base;
  if ((has('model') && !okModel(p.model)) || (has('effort') && !okEffort(p.effort))) return base;
  let next: AgentModelPick = { ...base };
  if (has('agent')) {
    if (blank(p.agent)) return {};
    if (p.agent !== next.agent) next = { agent: p.agent as AgentId };
  }
  if (has('model')) { if (blank(p.model)) delete next.model; else next.model = p.model as string; }
  if (has('effort')) { if (blank(p.effort)) delete next.effort; else next.effort = p.effort as string; }
  return cleanPick(next, () => true);
}
