// 导入历史会话：做完后给用户的一条提示（纯函数），和“这个窗口发起的导入”的跟踪。
// 导入在服务端后台做：发起时拿到 job 编号（watchHistoryJob），做完时服务端推 history 事件（historyJobEvent），
// 只有这个窗口发起的那次才提示；事件比接口的返回先到、或者推送断了没收到时也不会漏（先到的先存着；另外隔一会儿问一次）。
import type { AgentId, HistoryAgent, HistoryJob, Task } from '../../shared/types.ts';
import { AGENT_NAMES, HISTORY_AGENTS } from '../../shared/types.ts';

type T = (key: string, vars?: Record<string, string | number>) => string;

/** 英文的 (s) 按数量换成单复数（和 ui.tsx 的 plural 一样，这里不引 ui.tsx，测试能直接跑） */
const pl = (s: string, n: number) => s.replace(/(\w+)\(s\)/g, (_, w: string) => (n === 1 ? w : `${w}s`));
const nameOf = (a: AgentId) => AGENT_NAMES[a] ?? a;

interface Sum { found: number; more: boolean; window: number; imported: number; already: number; removed: number; elsewhere: number; reasons: Set<string> }

/**
 * 一次导入（可能有好几个项目）做完后的提示：先一句总数，再每个 agent 一行“导入 n 个（共找到 m 个）”，
 * 有超过上限的说一句只导入最近几个；接不上的、读不了的、还不支持的 agent 各一句。没有可说的 agent 不列
 */
export function historyText(t: T, job: HistoryJob, join = '、'): string {
  const sums = new Map<HistoryAgent, Sum>();
  const unsupported = new Set<AgentId>();
  let env = false;
  let failed = 0;
  for (const r of job.results) {
    // 导入时用户把项目移除了：不提示
    if (r.error === 'removed') continue;
    if (r.error) { failed++; continue; }
    for (const a of r.unsupported) unsupported.add(a);
    for (const x of r.agents) {
      // 远程 / 别的 WSL 发行版：每个 agent 都会报一次，只说一句
      if (x.reason === 'env') { env = true; continue; }
      const s = sums.get(x.agent) ?? { found: 0, more: false, window: 0, imported: 0, already: 0, removed: 0, elsewhere: 0, reasons: new Set() };
      s.found += x.found; s.window += x.window; s.imported += x.imported; s.already += x.already; s.removed += x.removed ?? 0; s.elsewhere += x.elsewhere ?? 0;
      if (x.more) s.more = true;
      if (x.reason) s.reasons.add(x.reason);
      sums.set(x.agent, s);
    }
  }
  const order = HISTORY_AGENTS.filter((a) => sums.has(a));
  const total = order.reduce((n, a) => n + sums.get(a)!.imported, 0);
  const already = order.reduce((n, a) => n + sums.get(a)!.already, 0);
  const removed = order.reduce((n, a) => n + sums.get(a)!.removed, 0);
  const lines: string[] = [];
  lines.push(total ? pl(t('hist.done', { n: total }), total) : already ? t('hist.upToDate', { n: already }) : removed ? t('hist.noNew') : t('hist.none'));
  for (const a of order) {
    const s = sums.get(a)!;
    if (s.found > 0) {
      // 读的时候超了预算：找到的数只是下限（“30+”）
      const vars = { agent: nameOf(a), n: s.imported, found: s.more ? `${s.found}+` : s.found, already: s.already };
      lines.push(t(s.already ? 'hist.lineAlready' : 'hist.line', vars));
    }
  }
  if (order.some((a) => sums.get(a)!.found > sums.get(a)!.window || (sums.get(a)!.more && sums.get(a)!.window >= job.cap))) lines.push(t('hist.cap', { cap: job.cap }));
  for (const a of order) {
    const s = sums.get(a)!;
    if (s.removed > 0) lines.push(t('hist.removed', { agent: nameOf(a), n: s.removed }));
    if (s.elsewhere > 0) lines.push(t('hist.elsewhere', { agent: nameOf(a), n: s.elsewhere }));
    for (const r of s.reasons) lines.push(t(`hist.reason.${r}`, { agent: nameOf(a) }));
  }
  if (env) lines.push(t('hist.reason.env'));
  if (unsupported.size) lines.push(t('hist.unsupported', { agents: [...unsupported].map(nameOf).join(join) }));
  if (failed) lines.push(pl(t('hist.failed', { n: failed }), failed));
  return lines.join('\n');
}

// ---------- 这个窗口发起的导入 ----------

/** 等着做完的（这个窗口发起的）→ 结果前面要带上的话（没有是 undefined） */
const mine = new Map<string, string | undefined>();
/** 已经做完、但还不知道是不是这个窗口发起的（事件比接口的返回先到） */
const early = new Map<string, HistoryJob>();
/** lead：发起时提示过、结果要带上的话（比如“已添加 3 个项目”），不然结果一盖就看不到了 */
let sink: ((job: HistoryJob, lead?: string) => void) | null = null;
let lostSink: (() => void) | null = null;

/** App 挂上：做完的导入交给它提示；lost = 服务端不知道这次导入了（中途重启过），提示用户再导入一次。返回取消的函数 */
export function setHistorySink(fn: (job: HistoryJob, lead?: string) => void, lost?: () => void): () => void {
  sink = fn;
  lostSink = lost ?? null;
  return () => { if (sink === fn) { sink = null; lostSink = null; } };
}

/** 收到服务端的 history 事件（或问到了进度） */
export function historyJobEvent(job: HistoryJob) {
  if (!job.finished) return;
  if (mine.has(job.id)) { const lead = mine.get(job.id); mine.delete(job.id); sink?.(job, lead); return; }
  early.set(job.id, job);
  // 别的窗口发起的不会有人来取：只留最近几个
  while (early.size > 20) early.delete(early.keys().next().value!);
}

/**
 * 这个窗口发起了导入：做完时提示。poll 给了时隔一会儿问一次进度（推送断了也能拿到结果），最多问 maxPolls 次；
 * 问够了只是不再问，推送的 history 事件照样提示（导入很久的也不会漏）。
 * 服务端说没有这次导入（not-found：中途重启了）：不再等，提示一句。
 * lead：发起时已经提示过的、结果出来时要放在前面一起说的话（结果的提示会盖掉它）。
 * 调用的一方先提示“正在导入”再调这个：已经做完的会马上提示结果，顺序反了结果会被盖掉
 */
export function watchHistoryJob(id: string, poll?: (id: string) => Promise<HistoryJob>, every = 5000, maxPolls = 60, lead?: string) {
  const done = early.get(id);
  if (done) { early.delete(id); sink?.(done, lead); return; }
  mine.set(id, lead);
  if (!poll) return;
  let n = 0;
  const tick = () => {
    if (!mine.has(id) || ++n > maxPolls) return;
    poll(id).then((j) => { if (j.finished) historyJobEvent(j); }, (e: unknown) => {
      if ((e as Error)?.message === 'not-found' && mine.delete(id)) lostSink?.();
    }).finally(() => { if (mine.has(id)) setTimeout(tick, every); });
  };
  setTimeout(tick, every);
}

/**
 * 同一个任务的两份，a 比 b 新：消息更多，或者 a 的历史消息已经准备好而 b 还没有（消息只会增加，不会删）。
 * 打开任务时读回来的可能比推送的 task 事件旧（导入的会话转换好了就推），旧的不盖掉新的
 */
export function newerTask(a: Task, b: Task): boolean {
  return a.messages.length > b.messages.length || (!a.imported?.pending && !!b.imported?.pending);
}
