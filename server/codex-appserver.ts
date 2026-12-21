// 通过 `codex app-server`（Codex 桌面应用用的同一套协议）驱动 Codex。
// 好处：会话会出现在 Codex 桌面应用里；执行命令、改文件前的授权请求会交给 AGA，由用户在聊天里批准。
import { spawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { ApprovalDecision, LimitWindow, PermissionMode, RunUsage } from '../shared/types.ts';
import type { EngineEvent, RunHandle, RunOptions } from './engines.ts';
import { CodexNodes, codexTool } from './codexNodes.ts';
import { childEnv } from './platform.ts';
import { spawnInEnv } from './ssh.ts';
import { engineTee } from './tee.ts';
import pkg from '../package.json' with { type: 'json' };
import { planFromCodexPlan } from '../shared/plan.ts';

// 告诉 agent 自己是哪个版本的 AGA（跟着 package.json，发版时不用另外改）
const VERSION = pkg.version;
const LOGGED_OUT = /not logged in|login required|unauthorized|authentication required|sign in/i;

/** 不同权限档位对应的沙箱和授权策略（与 Codex 桌面应用的三档一致） */
export function codexPolicy(write: boolean, permission: PermissionMode = 'auto') {
  if (!write) return { sandbox: 'read-only', approvalPolicy: 'never', approvalsReviewer: undefined };
  if (permission === 'full') return { sandbox: 'danger-full-access', approvalPolicy: 'never', approvalsReviewer: undefined };
  if (permission === 'ask') return { sandbox: 'workspace-write', approvalPolicy: 'on-request', approvalsReviewer: 'user' };
  // “帮我判断”：只有被判定为可能不安全的操作才问
  return { sandbox: 'workspace-write', approvalPolicy: 'on-request', approvalsReviewer: 'auto_review' };
}

/**
 * 项目的额外文件夹：沙箱是 workspace-write 时加成可写目录（-c sandbox_workspace_write.writable_roots=[…]，
 * 值按 TOML 解析，JSON 的字符串数组就是合法的 TOML）。只读、完全访问时不用加
 */
export function codexWritableRoots(write: boolean, permission: PermissionMode | undefined, dirs: string[] | undefined): string[] {
  if (!dirs?.length || codexPolicy(write, permission).sandbox !== 'workspace-write') return [];
  return ['-c', `sandbox_workspace_write.writable_roots=${JSON.stringify(dirs)}`];
}

const clip = (s: unknown, n = 160) => {
  const str = typeof s === 'string' ? s : JSON.stringify(s ?? '');
  return str.length > n ? `${str.slice(0, n)}…` : str;
};

/** Codex 的额度快照 → 统一格式。resetsAt 是秒 */
export function codexWindows(rl: any): LimitWindow[] {
  if (!rl) return [];
  const out: LimitWindow[] = [];
  for (const w of [rl.primary, rl.secondary]) {
    if (!w) continue;
    const mins = Number(w.windowDurationMins) || undefined;
    out.push({
      id: mins === 300 ? '5h' : mins === 10080 ? 'weekly' : mins ? (mins % 1440 === 0 ? `${mins / 1440}d` : `${Math.round(mins / 60)}h`) : 'limit',
      usedPercent: typeof w.usedPercent === 'number' ? Math.round(w.usedPercent) : null,
      resetsAt: w.resetsAt ? Number(w.resetsAt) * 1000 : undefined,
      windowMins: mins,
    });
  }
  return out;
}

/** 一次模型调用的用量（tokenUsage.last）加进 u；有内容时返回 true */
function addLast(u: RunUsage, l: any): boolean {
  if (!l) return false;
  u.inputTokens! += (l.inputTokens ?? 0) - (l.cachedInputTokens ?? 0);
  u.cachedTokens! += l.cachedInputTokens ?? 0;
  u.outputTokens! += l.outputTokens ?? 0;
  return true;
}

/**
 * pre：启动 exe 时放在最前面的参数（.cmd 包装改用 node 运行时是入口脚本）。
 * env：另外给子进程的环境变量（开发用的回放给假的 app-server 指定录下的文件，见 devReplay.ts）
 */
export function runCodexAppServer(exe: string, prompt: string, o: RunOptions, pre: string[] = [], env?: Record<string, string>): RunHandle {
  let child: ChildProcess | null = null;
  let stopped = false;
  let threadId: string | undefined;
  let turnId: string | undefined;
  let nextId = 1;
  const pending = new Map<number, { resolve: (v: any) => void; reject: (e: any) => void }>();
  const send = (msg: object) => { try { child?.stdin?.write(`${JSON.stringify(msg)}\n`); } catch { /* 进程已退出 */ } };
  const request = (method: string, params: object) => new Promise<any>((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    send({ id, method, params });
  });

  const done = new Promise<Awaited<RunHandle['done']>>((resolve) => {
    let text = '';
    let finished = false;
    const usage: RunUsage = { inputTokens: 0, outputTokens: 0, cachedTokens: 0 };
    let sawUsage = false;
    // 子 agent（Codex 的子线程）的用量：单独记，不算进这一步自己的
    const subUsage: RunUsage = { inputTokens: 0, outputTokens: 0, cachedTokens: 0 };
    let sawSubUsage = false;
    let stderr = '';
    // agent 地图：子线程 → 节点（没宣布的线程先存着，见 codexNodes.ts）
    const nodes = new CodexNodes(() => threadId);
    const finish = (r: Omit<Awaited<RunHandle['done']>, 'text' | 'session'>) => {
      if (finished) return;
      finished = true;
      nodes.drop();
      resolve({ ...r, session: threadId, text, ...(sawUsage ? { usage } : {}), ...(sawSubUsage ? { subUsage } : {}) });
      setTimeout(() => child?.kill(), 200);
    };
    const emit = (e: EngineEvent) => {
      if (finished) return;
      if (e.kind === 'text') text += e.delta ? e.text : (text ? '\n\n' : '') + e.text;
      o.onEvent(e);
    };

    try {
      const serverArgs = ['app-server', ...codexWritableRoots(o.write, o.permission, o.addDirs)];
      child = o.env
        ? spawnInEnv(o.env, exe, serverArgs, { stdio: ['pipe', 'pipe', 'pipe'] })
        : spawn(exe, [...pre, ...serverArgs], { cwd: o.cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: env ? { ...(childEnv() ?? process.env), ...env } : childEnv() });
    } catch (err) {
      return finish({ ok: false, error: String(err) });
    }
    child.stdin!.on('error', () => {});
    child.stderr!.on('data', (d) => { stderr = (stderr + d).slice(-4000); });
    child.on('error', (err) => finish({ ok: false, error: String(err) }));
    child.on('close', (code) => {
      if (stopped) return finish({ ok: false, error: 'stopped' });
      const tail = stderr.trim().split('\n').slice(-3).join('\n');
      finish({ ok: false, error: tail || `exit ${code}`, loggedOut: LOGGED_OUT.test(stderr) });
    });

    // 当前这条 agent 消息是否已经有内容（多条消息之间空一行）
    const startedMessages = new Set<string>();

    const tee = engineTee('cx');
    createInterface({ input: child.stdout! }).on('line', (line) => {
      tee?.(line);
      let m: any;
      try { m = JSON.parse(line); } catch { return; }

      // 对我们请求的回复
      if (m.id != null && !m.method) {
        const p = pending.get(m.id);
        pending.delete(m.id);
        if (p) (m.error ? p.reject(m.error) : p.resolve(m.result));
        return;
      }

      // Codex 发来的请求（授权等）：必须回复，否则它会一直等
      if (m.id != null && m.method) {
        void answerServerRequest(m);
        return;
      }

      const p = m.params ?? {};
      // 子 agent 的线程（主线程开的子线程，或 Codex 自己的审查线程）：不改主线程、回合，不算这一步的文字、工具、警告，
      // 也不能让它的 turn/completed 结束这一步，只进 agent 地图。没带 threadId 的通知（旧版本）算主线程的
      const th = m.method === 'thread/started' ? p.thread : undefined;
      const isSub = !!th && (!!th.parentThreadId || (!!th.source && typeof th.source === 'object' && 'subAgent' in th.source));
      const tid: string | undefined = th?.id ?? p.threadId;
      if (isSub || (tid && threadId && tid !== threadId)) {
        // 用量不管宣布没宣布都记（审查线程也花额度）
        if (m.method === 'thread/tokenUsage/updated') sawSubUsage = addLast(subUsage, p.tokenUsage?.last) || sawSubUsage;
        if (tid) for (const e of nodes.child(m.method, p, tid)) emit(e);
        return;
      }
      switch (m.method) {
        case 'thread/started':
          if (p.thread?.id) { threadId = p.thread.id; o.onEvent({ kind: 'session', id: threadId!, map: true }); }
          break;
        case 'turn/started':
          turnId = p.turn?.id ?? turnId;
          break;
        case 'item/started': {
          const it = p.item ?? {};
          if (it.type === 'agentMessage') {
            if (text && !startedMessages.has(it.id)) emit({ kind: 'text', text: '\n\n', delta: true });
            startedMessages.add(it.id);
          } else {
            const tool = codexTool(it);
            if (tool) emit({ kind: 'tool', ...tool });
            // 主线程开了子 agent（或者它的状态变了）
            else for (const e of nodes.mainItem(it)) emit(e);
          }
          break;
        }
        case 'item/agentMessage/delta':
          if (p.delta) emit({ kind: 'text', text: p.delta, delta: true });
          break;
        case 'item/completed': {
          // 没收到增量（例如很短的回复）时，用完整文本补上
          const it = p.item ?? {};
          if (it.type === 'agentMessage' && it.text && !text.includes(it.text)) {
            emit({ kind: 'text', text: it.text });
          } else {
            for (const e of nodes.mainItem(it)) emit(e);
          }
          break;
        }
        // 待办列表（每次是完整的一份）
        case 'turn/plan/updated': {
          const items = planFromCodexPlan(p);
          if (items) emit({ kind: 'plan', items });
          break;
        }
        case 'thread/tokenUsage/updated': {
          // last = 最近一次模型调用的用量；一个回合里可能有多次，累加
          sawUsage = addLast(usage, p.tokenUsage?.last) || sawUsage;
          break;
        }
        case 'account/rateLimits/updated':
          if (p.rateLimits) o.onEvent({ kind: 'limits', windows: codexWindows(p.rateLimits), plan: p.rateLimits.planType ?? undefined });
          break;
        case 'error':
        case 'warning':
          if (p.message || p.error?.message) o.onEvent({ kind: 'warn', text: clip(p.message ?? p.error?.message, 300) });
          break;
        case 'configWarning':
          // 配置文件的问题：{ summary, details }
          if (p.summary || p.message) o.onEvent({ kind: 'warn', text: clip(`${p.summary ?? p.message}${p.details ? `: ${p.details}` : ''}`, 300) });
          break;
        case 'turn/completed': {
          const turn = p.turn ?? {};
          // 只认这一步自己的回合
          if (turnId && turn.id && turn.id !== turnId) break;
          if (turn.status === 'completed') finish({ ok: true });
          else if (turn.status === 'interrupted') finish({ ok: false, error: 'stopped' });
          else {
            const msg = turn.error?.message ?? turn.error ?? 'failed';
            finish({ ok: false, error: clip(msg, 400), loggedOut: LOGGED_OUT.test(String(msg)) });
          }
          break;
        }
        default:
          break;
      }
    });

    async function answerServerRequest(m: any) {
      const p = m.params ?? {};
      const ask = async (kind: 'command' | 'edit', detail: string): Promise<ApprovalDecision> =>
        (o.onApproval ? o.onApproval({ kind, detail, reason: p.reason ?? undefined }) : 'decline');
      try {
        switch (m.method) {
          case 'item/commandExecution/requestApproval': {
            const d = await ask('command', String(p.command ?? ''));
            send({ id: m.id, result: { decision: d } });
            break;
          }
          case 'item/fileChange/requestApproval': {
            const d = await ask('edit', String(p.grantRoot ?? p.reason ?? ''));
            send({ id: m.id, result: { decision: d } });
            break;
          }
          case 'execCommandApproval': {
            const d = await ask('command', Array.isArray(p.command) ? p.command.join(' ') : String(p.command ?? ''));
            send({ id: m.id, result: { decision: d === 'accept' ? 'approved' : d === 'acceptForSession' ? 'approved_for_session' : 'denied' } });
            break;
          }
          case 'applyPatchApproval': {
            const d = await ask('edit', Object.keys(p.fileChanges ?? {}).join(', '));
            send({ id: m.id, result: { decision: d === 'accept' ? 'approved' : d === 'acceptForSession' ? 'approved_for_session' : 'denied' } });
            break;
          }
          default:
            // AGA 不支持的请求（例如向用户提问、MCP 登录）：明确拒绝，让 Codex 继续
            send({ id: m.id, error: { code: -32601, message: `AGA does not support ${m.method}` } });
        }
      } catch (e) {
        send({ id: m.id, error: { code: -32603, message: String(e) } });
      }
    }

    // 握手 → 开始或续接会话 → 发起一个回合
    (async () => {
      try {
        // 实验接口：开会话时可以指定项目（projectId）
        await request('initialize', { clientInfo: { name: 'aga', title: 'AGA', version: VERSION }, ...(o.projectId ? { capabilities: { experimentalApi: true } } : {}) });
        send({ method: 'initialized' });
        // 顺便读一次额度（失败不影响任务）
        request('account/rateLimits/read', {}).then((r) => {
          const rl = r?.rateLimits;
          if (rl) o.onEvent({ kind: 'limits', windows: codexWindows(rl), plan: rl.planType ?? undefined, resetCredits: r?.rateLimitResetCredits?.availableCount });
        }, () => {});
        const pol = codexPolicy(o.write, o.permission);
        const common = {
          cwd: o.env?.path ?? o.agentCwd ?? o.cwd,
          sandbox: pol.sandbox,
          approvalPolicy: pol.approvalPolicy,
          ...(pol.approvalsReviewer ? { approvalsReviewer: pol.approvalsReviewer } : {}),
          ...(o.model ? { model: o.model } : {}),
          // 加速 = priority；明确关掉时传 default（用户的 config.toml 里可能默认开着）
          ...(o.fast !== undefined ? { serviceTier: o.fast ? 'priority' : 'default' } : {}),
          ...(o.instructions ? { developerInstructions: o.instructions } : {}),
        };
        const t = o.resume
          ? await request(o.fork ? 'thread/fork' : 'thread/resume', { threadId: o.resume, ...common })
          : await request('thread/start', { ...common, ...(o.projectId ? { projectId: o.projectId } : {}) });
        threadId = t?.thread?.id ?? (o.fork ? undefined : o.resume);
        // 以前开的会话也归到项目下（失败不影响任务）
        if (o.resume && o.projectId && threadId) request('thread/metadata/update', { threadId, projectId: o.projectId }).catch(() => {});
        if (threadId) o.onEvent({ kind: 'session', id: threadId, map: true });
        if (stopped) return finish({ ok: false, error: 'stopped' });
        const r = await request('turn/start', {
          threadId,
          input: [{ type: 'text', text: prompt }, ...(o.images ?? []).map((i) => ({ type: 'localImage', path: i.agent }))],
          ...(o.model ? { model: o.model } : {}),
          ...(o.effort ? { effort: o.effort } : {}),
          ...(o.fast !== undefined ? { serviceTier: o.fast ? 'priority' : 'default' } : {}),
        });
        turnId = r?.turn?.id ?? turnId;
      } catch (e: any) {
        const msg = e?.message ?? JSON.stringify(e);
        finish({ ok: false, error: clip(msg, 400), loggedOut: LOGGED_OUT.test(String(msg)) });
      }
    })();
  });

  return {
    done,
    stop: () => {
      stopped = true;
      if (threadId && turnId) send({ id: nextId++, method: 'turn/interrupt', params: { threadId, turnId } });
      // 给它一点时间正常收尾，然后结束进程
      setTimeout(() => child?.kill(), 3000);
    },
  };
}
