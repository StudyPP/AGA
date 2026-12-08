// AGA 自己启动的短暂检查进程（读额度、读模型列表）：同一个 agent 一次只跑一个，同时来的同一项检查共用一次。
// 原因：Claude Code 的登录文件里的 refresh token 每刷新一次就换一个新的。几个进程同时刷新，或者刷新到一半被结束，
// 新令牌没写进文件，服务器又不再认旧的 —— 登录就失效了（“OAuth session expired and could not be refreshed”）。
import type { AgentId } from '../shared/types.ts';

/** 运行刚启动的这段时间里它可能正在刷新登录：这期间先不启动检查 */
export const RUN_WARMUP_MS = 15_000;
/** 为了避开刚启动的运行最多等多久（一直有新运行启动时也不会无限等） */
export const PROBE_WAIT_MAX_MS = 30_000;
/** 检查进程答完后让它自己退出；过了这么久还没退才结束它 */
export const PROBE_EXIT_GRACE_MS = 10_000;
/** 等一个检查进程退出最多等多久（比各项检查自己的超时都长：读额度 60 秒、Claude Code 的检查运行更久时也只是不再挡着队列） */
export const HOLD_MAX_MS = 90_000;

const chains = new Map<AgentId, Promise<void>>();
const inflight = new Map<string, Promise<unknown>>();
const runStarts = new Map<AgentId, number>();

/** 记下一次运行开始（只管最近的一次） */
export function noteRunStart(agent: AgentId, now = Date.now()) {
  runStarts.set(agent, now);
}

/** 离最近一次运行过了开头还有多久（毫秒，0 = 不用等） */
export function warmupLeft(agent: AgentId, now = Date.now()): number {
  const at = runStarts.get(agent);
  return at === undefined ? 0 : Math.max(0, at + RUN_WARMUP_MS - now);
}

export interface ProbeDeps { now?: () => number; sleep?: (ms: number) => Promise<void> }
const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** 等最近启动的运行过了开头（只有 Claude Code 需要），最多等 PROBE_WAIT_MAX_MS */
async function waitWarmup(agent: AgentId, d: ProbeDeps) {
  if (agent !== 'cc') return;
  const now = d.now ?? Date.now;
  const sleep = d.sleep ?? realSleep;
  const start = now();
  for (;;) {
    const left = warmupLeft(agent, now());
    const budget = PROBE_WAIT_MAX_MS - (now() - start);
    if (left <= 0 || budget <= 0) return;
    await sleep(Math.min(left, budget));
  }
}

/**
 * 排队跑一项检查。key 相同、正在跑的直接共用它的结果。
 * fn 拿到 hold：把进程退出的 Promise 交给它，下一项检查要等这个进程真正退出后才开始（答完到退出之间也不重叠）
 */
export function probe<T>(agent: AgentId, key: string, fn: (hold: (exited: Promise<unknown>) => void) => Promise<T>, d: ProbeDeps = {}): Promise<T> {
  const k = `${agent}\u0000${key}`;
  const running = inflight.get(k);
  if (running) return running as Promise<T>;
  const held: Promise<unknown>[] = [];
  // 每个进程最多等 HOLD_MAX_MS（没收到退出事件时队列也不会一直卡住）
  const hold = (p: Promise<unknown>) => {
    let t: NodeJS.Timeout | undefined;
    const cap = new Promise<void>((r) => { t = setTimeout(r, HOLD_MAX_MS); t.unref?.(); });
    held.push(Promise.race([p.catch(() => {}), cap]).finally(() => clearTimeout(t)));
  };
  const prev = chains.get(agent) ?? Promise.resolve();
  const p = prev.then(async () => {
    await waitWarmup(agent, d);
    return fn(hold);
  });
  const tail: Promise<void> = p.then(() => {}, () => {}).then(() => Promise.all(held)).then(() => {});
  chains.set(agent, tail);
  tail.then(() => { if (chains.get(agent) === tail) chains.delete(agent); });
  inflight.set(k, p);
  const clear = () => { if (inflight.get(k) === p) inflight.delete(k); };
  p.then(clear, clear);
  return p;
}

/** 测试用：清空队列和记录 */
export function resetProbes() {
  chains.clear();
  inflight.clear();
  runStarts.clear();
}
