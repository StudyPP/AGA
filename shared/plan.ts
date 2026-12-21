// agent 的待办列表 → 统一的 PlanItem[]。几种来源：
// Claude Code 的 TodoWrite（{todos: [{content, status, activeForm}]}）、Codex app-server 的 turn/plan/updated（{plan: [{step, status}]}）、
// codex exec --json 的 todo_list（{items: [{text, completed}]}）、ACP 的 plan（{entries: [{content, status}]}）。
import type { PlanItem } from './types.ts';

/** 最多记这么多项、每项这么多字（列表跟着消息存进 state.json） */
export const MAX_PLAN_ITEMS = 30;
const MAX_PLAN_TEXT = 200;

const statusOf = (s: unknown): PlanItem['status'] => {
  const v = String(s ?? '').toLowerCase().replace(/[^a-z]/g, '');
  if (v === 'completed' || v === 'done' || v === 'complete') return 'done';
  if (v === 'inprogress' || v === 'active' || v === 'running') return 'active';
  return 'pending';
};

const clean = (items: PlanItem[]): PlanItem[] => items
  .map((i) => ({ text: i.text.replace(/\s+/g, ' ').trim().slice(0, MAX_PLAN_TEXT), status: i.status }))
  .filter((i) => i.text)
  .slice(0, MAX_PLAN_ITEMS);

/** Claude Code 的 TodoWrite；不是待办列表时返回 null */
export function planFromTodoWrite(input: any): PlanItem[] | null {
  if (!Array.isArray(input?.todos)) return null;
  return clean(input.todos.map((t: any) => ({ text: String(t?.content ?? t?.activeForm ?? ''), status: statusOf(t?.status) })));
}

/** Codex app-server 的 turn/plan/updated */
export function planFromCodexPlan(params: any): PlanItem[] | null {
  if (!Array.isArray(params?.plan)) return null;
  return clean(params.plan.map((s: any) => ({ text: String(s?.step ?? ''), status: statusOf(s?.status) })));
}

/** codex exec --json 的 todo_list：只有做完没做完；第一个没做完的算正在做（运行中时） */
export function planFromCodexTodo(item: any, running: boolean): PlanItem[] | null {
  if (!Array.isArray(item?.items)) return null;
  let first = running;
  return clean(item.items.map((t: any) => {
    if (t?.completed) return { text: String(t?.text ?? ''), status: 'done' as const };
    const status = first ? 'active' as const : 'pending' as const;
    first = false;
    return { text: String(t?.text ?? ''), status };
  }));
}

/** ACP 的 plan（session/update 的 sessionUpdate: 'plan'） */
export function planFromAcp(update: any): PlanItem[] | null {
  if (!Array.isArray(update?.entries)) return null;
  return clean(update.entries.map((e: any) => ({ text: String(e?.content ?? ''), status: statusOf(e?.status) })));
}
