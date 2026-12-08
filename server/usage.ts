// 读取三个软件各自的用量额度（不调用模型，不消耗额度）。
// Claude：`claude -p -- /usage`；Codex：app-server 的 account/rateLimits/read；Antigravity：`agy usage --json`。
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import type { AgentId, AgentLimits, LimitWindow } from '../shared/types.ts';
import { reportsLimits } from '../shared/agents.ts';
import { codexWindows } from './codex-appserver.ts';
import { launchCmd } from './engines.ts';
import { claudeChildEnv } from './claudeAuth.ts';
import { childEnv, windowsSideCwd } from './platform.ts';
import { probe } from './probes.ts';

// 设置里指定的 .cmd / .ps1 不能直接启动：和跑任务一样经 launchCmd 转换
// Claude 的 /usage 跑完会自己退出：不提前结束它（可能正在刷新登录，刷新到一半被结束会丢掉新的 refresh token），只有超时才结束
async function run(exe: string, args: string[], claude = false): Promise<string> {
  const [cmd, pre] = launchCmd(exe);
  const env = claude ? await claudeChildEnv(cmd) : childEnv();
  return new Promise((resolve, reject) => {
    const child = execFile(cmd, [...pre, ...args], { cwd: windowsSideCwd, encoding: 'utf8', timeout: 60000, maxBuffer: 8 * 1024 * 1024, windowsHide: true, env },
      (err, stdout) => (err && !stdout ? reject(err) : resolve(stdout)));
    child.stdin?.end();
  });
}

const findDeep = (v: any, key: string, depth = 0): any => {
  if (!v || typeof v !== 'object' || depth > 6) return undefined;
  if (key in v) return v[key];
  for (const x of Object.values(v)) {
    const r = findDeep(x, key, depth + 1);
    if (r !== undefined) return r;
  }
  return undefined;
};

/** Claude 的 /usage 报告 → 窗口列表 */
export function parseClaudeUsage(jsonl: string): LimitWindow[] {
  for (const line of jsonl.split(/\r?\n/)) {
    let ev: any;
    try { ev = JSON.parse(line); } catch { continue; }
    const report = findDeep(ev, 'usage_report');
    const limits: any[] = report?.rate_limits?.limits;
    if (!Array.isArray(limits)) continue;
    return limits.map((l) => {
      const scope = l.scope?.model?.display_name;
      const id = l.kind === 'session' ? '5h' : l.kind === 'weekly_all' ? 'weekly' : l.kind === 'weekly_scoped' ? 'weekly' : String(l.kind ?? 'limit');
      return {
        id, label: scope ? String(scope) : undefined,
        usedPercent: typeof l.percent === 'number' ? Math.round(l.percent) : null,
        resetsAt: l.resets_at ? Date.parse(l.resets_at) || undefined : undefined,
        status: l.severity,
      };
    });
  }
  return [];
}

/** agy usage --json：报告的是“剩余比例”，换成已用百分比 */
export function parseAgyUsage(json: string): LimitWindow[] {
  const d = JSON.parse(json);
  const groups: any[] = d?.command?.data?.groups ?? [];
  const out: LimitWindow[] = [];
  for (const g of groups) {
    for (const b of g.buckets ?? []) {
      const reset = Date.parse(b.reset_time ?? '');
      out.push({
        id: b.window === '5h' ? '5h' : b.window === 'weekly' ? 'weekly' : String(b.window ?? b.id),
        label: String(g.name ?? ''),
        usedPercent: typeof b.remaining_fraction === 'number' ? Math.round((1 - b.remaining_fraction) * 100) : null,
        // 从没用过的额度返回 1970 年
        resetsAt: reset > 86400000 ? reset : undefined,
      });
    }
  }
  return out;
}

/** 和 Codex app-server 说几句话：握手后依次发请求，返回各自的结果 */
function codexCall(exe: string, calls: { method: string; params: object }[]): Promise<any[]> {
  return new Promise((resolve, reject) => {
    const [cmd, pre] = launchCmd(exe);
    const child = spawn(cmd, [...pre, 'app-server'], { cwd: windowsSideCwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: childEnv() });
    const pending = new Map<number, (m: any) => void>();
    let next = 1;
    const timer = setTimeout(() => { child.kill(); reject(new Error('timeout')); }, 30000);
    const req = (method: string, params: object) => new Promise<any>((res) => {
      const id = next++;
      pending.set(id, res);
      child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
    });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.stdin.on('error', () => {});
    createInterface({ input: child.stdout }).on('line', (line) => {
      let m: any;
      try { m = JSON.parse(line); } catch { return; }
      if (m.id != null && !m.method) { pending.get(m.id)?.(m); pending.delete(m.id); }
      else if (m.id != null && m.method) child.stdin.write(`${JSON.stringify({ id: m.id, error: { code: -32601, message: 'unsupported' } })}\n`);
    });
    (async () => {
      const init = await req('initialize', { clientInfo: { name: 'aga', title: 'AGA', version: '0.3.0' } });
      if (init.error) throw new Error(init.error.message ?? 'initialize failed');
      child.stdin.write(`${JSON.stringify({ method: 'initialized' })}\n`);
      const out: any[] = [];
      for (const c of calls) {
        const r = await req(c.method, c.params);
        if (r.error) throw new Error(r.error.message ?? `${c.method} failed`);
        out.push(r.result);
      }
      return out;
    })().then((r) => { clearTimeout(timer); child.kill(); resolve(r); }, (e) => { clearTimeout(timer); child.kill(); reject(e); });
  });
}

export async function readLimits(agent: AgentId, exe: string | null): Promise<AgentLimits> {
  const at = Date.now();
  // 命令行 agent（WorkBuddy 等）不报告账号额度：不去启动它（下面的 else 是 Codex 的 app-server，对别的命令行不对）
  if (!reportsLimits(agent)) return { at, windows: [], error: 'unsupported' };
  if (!exe) return { at, windows: [], error: 'missing' };
  // 和这个 agent 的其他检查进程（读模型列表等）排队；同时来的几次（例如一秒内点了两次）共用一次
  return probe(agent, `limits:${exe}`, () => readLimitsNow(agent, exe, at));
}

async function readLimitsNow(agent: AgentId, exe: string, at: number): Promise<AgentLimits> {
  try {
    if (agent === 'cc') return { at, windows: parseClaudeUsage(await run(exe, ['-p', '--output-format', 'stream-json', '--verbose', '--', '/usage'], true)) };
    if (agent === 'ag') return { at, windows: parseAgyUsage(await run(exe, ['usage', '--json'])) };
    const [r] = await codexCall(exe, [{ method: 'account/rateLimits/read', params: {} }]);
    return {
      at, windows: codexWindows(r?.rateLimits), plan: r?.rateLimits?.planType ?? undefined,
      resetCredits: r?.rateLimitResetCredits?.availableCount ?? 0,
    };
  } catch (e: any) {
    return { at, windows: [], error: String(e?.message ?? e).slice(0, 300) };
  }
}

/**
 * 用掉一次 Codex 赠送的“额度全部重置”。只在用户在界面上确认后调用。
 * 同一次点击用同一个 idempotencyKey，重试不会重复消耗。
 */
export async function consumeCodexReset(exe: string): Promise<void> {
  await codexCall(exe, [{ method: 'account/rateLimitResetCredit/consume', params: { idempotencyKey: randomUUID() } }]);
}
