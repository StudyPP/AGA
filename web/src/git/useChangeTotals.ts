// 顶栏改动数用的 git 状态：跟着和 Git 视图一样的时机读（运行结束、窗口回到前台、仓库变了），
// agent 运行中有新输出时也读（和 Git 视图的轮询一样的间隔）；Git 视图开着时只用它读到的（feed），自己不读
import { useEffect, useMemo, useRef, useState } from 'react';
import type { GitStatusResult, Task } from '../../../shared/types.ts';
import { GIT_EVENT, gitApi } from '../api.ts';
import { sshHostOf } from '../ui.tsx';
import { workLocal } from '../worktree.ts';
import { nextSlowRuns, pollDelay, sameRepo } from './model.ts';
import { changeTotals, lastDiffStat, type ChangeTotals } from './changeTotals.ts';

/** 两次读状态至少隔这么久；连续几次很慢时隔得更久 */
const MIN_GAP = 3000;
const SLOW_GAP = 15000;

/** Git 视图把读到的状态交给顶栏：attach 在 Git 视图挂着时调用（返回的函数在卸载时调用），这期间顶栏自己不读 */
export interface StatusFeed { push: (s: GitStatusResult) => void; attach: () => () => void }

export function useChangeTotals(task: Task | null, refreshKey: string): { totals: ChangeTotals | null; feed: StatusFeed } {
  const id = task?.id ?? null;
  // 记下是哪个任务的：换了任务不拿上一个的数字
  const [got, setGot] = useState<{ id: string; s: GitStatusResult | null } | null>(null);
  const idRef = useRef(id);
  idRef.current = id;
  const inflight = useRef(false);
  const again = useRef(false);
  const last = useRef(0);
  const slow = useRef(0);
  const timer = useRef(0);
  // Git 视图交来新状态后，之前发出去还没回来的那次作废（免得旧的盖住新的）
  const gen = useRef(0);
  const alive = useRef(true);
  // 挂着的 Git 视图有几个：有的话状态由它读，这里不再发同样的请求
  const viewers = useRef(0);
  useEffect(() => { alive.current = true; return () => { alive.current = false; window.clearTimeout(timer.current); }; }, []);

  const run = async () => {
    const tid = idRef.current;
    if (!tid) return;
    inflight.current = true;
    again.current = false;
    last.current = Date.now();
    const t0 = performance.now();
    const g = gen.current;
    const fresh = () => alive.current && idRef.current === tid && gen.current === g;
    try {
      const s = await gitApi.status(tid);
      if (fresh()) setGot({ id: tid, s });
    } catch {
      // 读不了：顶栏退回分支图标
      if (fresh()) setGot({ id: tid, s: null });
    } finally {
      slow.current = nextSlowRuns(slow.current, performance.now() - t0);
      inflight.current = false;
    }
    if (again.current && alive.current) request();
  };

  // 节流：最多 3 秒一次（很慢时 15 秒），期间来的请求合成最后一次；页面看不见时不读；同时只读一个
  const request = () => {
    if (!idRef.current || !alive.current) return;
    if (document.hidden || viewers.current > 0) return;
    if (inflight.current) { again.current = true; return; }
    const gap = slow.current >= 3 ? SLOW_GAP : MIN_GAP;
    const wait = last.current + gap - Date.now();
    if (wait > 0) {
      if (!timer.current) timer.current = window.setTimeout(() => { timer.current = 0; request(); }, wait);
      return;
    }
    window.clearTimeout(timer.current);
    timer.current = 0;
    void run();
  };
  const requestRef = useRef(request);
  requestRef.current = request;

  // 换了任务、任务的运行状态变了：读一次（换任务时不等节流）
  const prevId = useRef<string | null>(null);
  useEffect(() => {
    if (prevId.current !== id) { prevId.current = id; last.current = 0; }
    requestRef.current();
  }, [id, refreshKey]);
  // agent 正在运行、有新输出：隔一会儿读一次（和 Git 视图的轮询一样：本机 10 秒、SSH 30 秒，很慢时 60 秒），数字跟着变
  const live = !!task?.messages.some((m) => m.kind === 'agent' && m.status === 'running');
  const ssh = !!(task && sshHostOf(task.agentCwd));
  useEffect(() => {
    if (live && Date.now() - last.current >= pollDelay(ssh, slow.current)) requestRef.current();
  }, [live ? task?.messages : null]);
  // 窗口回到前台、标签页重新可见
  useEffect(() => {
    const on = () => { if (document.visibilityState === 'visible') requestRef.current(); };
    window.addEventListener('focus', on);
    document.addEventListener('visibilitychange', on);
    return () => { window.removeEventListener('focus', on); document.removeEventListener('visibilitychange', on); };
  }, []);
  // 别的窗口 / 任务改了同一个仓库
  const here = task ? workLocal(task) : '';
  useEffect(() => {
    if (!id) return;
    const on = (e: Event) => {
      const ev = (e as CustomEvent<{ taskId: string; cwd: string }>).detail;
      if (ev && (ev.taskId === id || sameRepo(ev.cwd, here))) requestRef.current();
    };
    window.addEventListener(GIT_EVENT, on);
    return () => window.removeEventListener(GIT_EVENT, on);
  }, [id, here]);

  // Git 视图读到（或写操作返回）的状态：直接用，节流重新计时
  const feed = useMemo<StatusFeed>(() => ({
    push: (s) => {
      const tid = idRef.current;
      if (!tid) return;
      gen.current++;
      last.current = Date.now();
      window.clearTimeout(timer.current);
      timer.current = 0;
      setGot({ id: tid, s });
    },
    attach: () => {
      viewers.current++;
      // Git 视图挂上时自己会马上读：这边排着的那次不用了
      window.clearTimeout(timer.current);
      timer.current = 0;
      let done = false;
      return () => { if (!done) { done = true; viewers.current--; } };
    },
  }), []);

  const s = got && got.id === id ? got.s : null;
  const messages = task?.messages;
  const stat = useMemo(() => (messages ? lastDiffStat(messages) : undefined), [messages]);
  const totals = useMemo(() => changeTotals(s, stat), [s, stat]);
  return { totals, feed };
}
