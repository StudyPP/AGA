#!/usr/bin/env node
// 假的 `codex app-server`：按 JSON-RPC 行协议应答，用来测试 AGA 的 Codex 驱动。
// FAKE_SCENARIO：ok（默认）| approval（先发一个授权请求，按回复决定结果）| fail | hang（回合永不结束，等 turn/interrupt）| config-warning
//   | argv（回复里带上启动参数：argv=[…]）
//   | subagent（主线程开了一个子线程 child-1：它的工具、文字、用量、错误、回合结束都带 threadId=child-1，然后主线程才结束）
//   | subagent-started（同上，另外先发子线程的 thread/started）| subagent-hang（子线程跑完了，主线程一直不结束）
//   | guardian（Codex 自己的审查线程：thread/started 的 source 是 subAgent，接着它的回合失败）
//   | unannounced（子线程的事件都有，但主线程没宣布过它：不该成为 agent 地图里的节点）
//   | late-announce（子线程的事件先到，主线程的 subAgentActivity 后到）
//   | nested（子线程又开了一个子线程；孙线程和主线程、上级打交道的 activity 不算新节点）
//   | thread-spawn（不发 subAgentActivity，子线程的 thread/started 来源是 thread_spawn）
//   | collab（collabAgentToolCall：spawnAgent 带提示词，wait 带结果）
//   | siblings（主线程开了两个子线程 a、b；a 和 b 打交道、替一个没宣布过的线程报 completed；a 后来又跑了一个回合）
//   | child-errors（子线程 a 出了会重试的错，后来完成了；b 出了不重试的错，回合失败）
// subagent / subagent-started / subagent-hang 里主线程先发 subAgentActivity（kind:started）宣布子线程，
// 子线程结束后再发 kind:completed（和真实的 codex app-server 一样，见 codex-subagent.jsonl）。
// FAKE_REPLAY=<录下的 jsonl>：turn/start 后按文件回放录下的通知（录下的主线程、主回合 id 换成这里的，子线程的不变），
//   最后没有主回合的 turn/completed 时补一个。FAKE_REPLAY_DELAY_MS：每行之间等多久（默认 0）；FAKE_REPLAY_SHIFT_TIME=1：时间平移到现在。
//   录的时候脱敏把 method 换成了 x 的，按 params 的样子推回来
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

if (process.argv[2] !== 'app-server') { console.error('expected app-server'); process.exit(2); }
const scenario = process.env.FAKE_SCENARIO || 'ok';
const out = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
const log = (m) => process.stderr.write(`${JSON.stringify(m)}\n`);
const threadId = 'thread-1';
const turnId = 'turn-1';
let approvalId = 900;
const child = 'child-1';
// 主线程（或 from 线程）宣布子线程：item/started + item/completed，和真的一样成对
const activity = (kind, opts = {}) => {
  const item = {
    type: 'subAgentActivity', id: kind === 'completed' ? 'subagent-completed-turn-c' : 'call-1', kind,
    agentThreadId: opts.target ?? child, agentPath: opts.path ?? '/root/worker',
    model: kind === 'started' ? 'gpt-fake' : null, reasoningEffort: kind === 'started' ? 'high' : null, startedAtMs: opts.at ?? 1000, completedAtMs: null,
  };
  const from = opts.from ?? threadId;
  return [
    { method: 'item/started', params: { threadId: from, item } },
    { method: 'item/completed', params: { threadId: from, item: { ...item, completedAtMs: (opts.at ?? 1000) + 5 } } },
  ];
};
// 子线程的一串通知（announce：先发 thread/started）
const childEvents = (announce, id = child) => [
  ...(announce ? [{ method: 'thread/started', params: { thread: { id, parentThreadId: threadId } } }] : []),
  { method: 'turn/started', params: { threadId: id, turn: { id: 'turn-c' } } },
  { method: 'item/started', params: { threadId: id, item: { type: 'commandExecution', id: 'cc1', command: 'pytest' } } },
  { method: 'item/started', params: { threadId: id, item: { type: 'agentMessage', id: 'ca1', text: '' } } },
  { method: 'item/agentMessage/delta', params: { threadId: id, itemId: 'ca1', delta: 'child says' } },
  { method: 'item/agentMessage/delta', params: { threadId: id, itemId: 'ca1', delta: ' hi' } },
  { method: 'item/completed', params: { threadId: id, item: { type: 'agentMessage', id: 'ca1', text: 'child says hi' } } },
  { method: 'thread/tokenUsage/updated', params: { threadId: id, tokenUsage: { total: { totalTokens: 1013 }, last: { inputTokens: 10, cachedInputTokens: 4, outputTokens: 999 } } } },
  { method: 'error', params: { threadId: id, error: { message: 'child oops' }, willRetry: false } },
  { method: 'turn/completed', params: { threadId: id, turn: { id: 'turn-c', status: 'completed', durationMs: 4200, completedAt: 2 } } },
];
const mainDone = () => {
  out({ method: 'item/agentMessage/delta', params: { threadId, itemId: 'a1', delta: ' | main done' } });
  out({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
};

let replayStopped = false;
/** FAKE_REPLAY：回放录下的通知 */
async function replay(file) {
  const delay = Number(process.env.FAKE_REPLAY_DELAY_MS) || 0;
  const notes = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let m;
    try { m = JSON.parse(line); } catch { continue; }
    // 回复、Codex 发来的请求（授权等）不回放
    if (m.id != null || !m.params) continue;
    if (m.method) notes.push({ method: m.method, params: m.params });
  }
  // 录下的主线程：第一条带 threadId 的通知；主回合：主线程上第一个开始的回合
  const recThread = notes.find((n) => n.params.threadId)?.params.threadId;
  const recTurn = notes.find((n) => n.method === 'turn/started' && n.params.threadId === recThread)?.params.turn?.id;
  // FAKE_REPLAY_SHIFT_TIME=1：录下的时间平移到现在（看实时界面时用时才对）
  const first = notes.map((n) => n.params.item?.startedAtMs ?? (n.params.turn?.startedAt != null ? n.params.turn.startedAt * 1000 : null)).find((x) => typeof x === 'number');
  const shift = process.env.FAKE_REPLAY_SHIFT_TIME === '1' && first != null ? Date.now() - first : 0;
  const moved = (p) => {
    if (!shift) return p;
    const it = p.item && { ...p.item };
    for (const k of ['startedAtMs', 'completedAtMs']) { if (it && typeof it[k] === 'number') it[k] += shift; }
    const turn = p.turn && { ...p.turn };
    for (const k of ['startedAt', 'completedAt']) { if (turn && typeof turn[k] === 'number') turn[k] = Math.round(turn[k] + shift / 1000); }
    const q = { ...p, ...(it ? { item: it } : {}), ...(turn ? { turn } : {}) };
    for (const k of ['startedAtMs', 'completedAtMs']) { if (typeof q[k] === 'number') q[k] += shift; }
    return q;
  };
  let mainCompleted = false;
  for (const n of notes) {
    if (replayStopped) return;
    if (delay) await new Promise((r) => setTimeout(r, delay));
    if (replayStopped) return;
    let text = JSON.stringify({ method: n.method, params: moved(n.params) });
    if (recThread) text = text.split(recThread).join(threadId);
    if (recTurn) text = text.split(recTurn).join(turnId);
    const msg = JSON.parse(text);
    // 主线程的 thread/started 已经在 thread/start 时发过了
    if (msg.method === 'thread/started' && msg.params.thread?.id === threadId) continue;
    if (msg.method === 'turn/completed' && msg.params.threadId === threadId) mainCompleted = true;
    out(msg);
  }
  if (!mainCompleted && !replayStopped) out({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
}

createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  log({ got: m.method ?? 'response', params: m.params, result: m.result });
  if (m.method === 'initialize') return out({ id: m.id, result: { userAgent: 'fake' } });
  if (m.method === 'initialized') return;
  if (m.method === 'thread/start' || m.method === 'thread/resume') {
    const id = m.params.threadId ?? threadId;
    out({ method: 'thread/started', params: { thread: { id } } });
    return out({ id: m.id, result: { thread: { id } } });
  }
  if (m.method === 'turn/start') {
    out({ id: m.id, result: { turn: { id: turnId, status: 'inProgress' } } });
    if (process.env.FAKE_REPLAY) {
      out({ method: 'turn/started', params: { threadId, turn: { id: turnId } } });
      void replay(process.env.FAKE_REPLAY);
      return;
    }
    out({ method: 'turn/started', params: { threadId, turn: { id: turnId } } });
    out({ method: 'item/started', params: { item: { type: 'agentMessage', id: 'a1', text: '' } } });
    out({ method: 'item/agentMessage/delta', params: { itemId: 'a1', delta: `echo: ${m.params.input[0].text}` } });
    if (scenario === 'argv') {
      out({ method: 'item/agentMessage/delta', params: { itemId: 'a1', delta: ` argv=${JSON.stringify(process.argv.slice(2))}` } });
      return out({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
    }
    if (scenario === 'ok') {
      out({ method: 'item/started', params: { item: { type: 'commandExecution', id: 'c1', command: 'ls' } } });
      out({ method: 'item/started', params: { item: { type: 'agentMessage', id: 'a2', text: '' } } });
      out({ method: 'item/agentMessage/delta', params: { itemId: 'a2', delta: 'done' } });
      out({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
    } else if (scenario === 'approval') {
      out({ id: approvalId, method: 'item/commandExecution/requestApproval', params: { threadId, turnId, itemId: 'c1', command: 'rm -rf build', reason: 'outside workspace' } });
    } else if (scenario === 'subagent' || scenario === 'subagent-started' || scenario === 'unannounced') {
      if (scenario !== 'unannounced') for (const e of activity('started')) out(e);
      for (const e of childEvents(scenario === 'subagent-started')) out(e);
      if (scenario !== 'unannounced') for (const e of activity('completed', { at: 3000 })) out(e);
      out({ method: 'thread/tokenUsage/updated', params: { threadId, tokenUsage: { last: { inputTokens: 7, cachedInputTokens: 2, outputTokens: 5 } } } });
      mainDone();
    } else if (scenario === 'late-announce') {
      for (const e of childEvents(false)) out(e);
      for (const e of activity('started')) out(e);
      mainDone();
    } else if (scenario === 'nested') {
      for (const e of activity('started')) out(e);
      for (const e of activity('started', { from: child, target: 'child-2', path: '/root/worker/helper', at: 1500 })) out(e);
      out({ method: 'item/started', params: { threadId: 'child-2', item: { type: 'commandExecution', id: 'g1', command: 'make' } } });
      // 孙线程和主线程、上级打交道：不是新的子 agent
      for (const e of activity('interacted', { from: 'child-2', target: threadId, path: '/root' })) out(e);
      for (const e of activity('interacted', { from: 'child-2', target: child, path: '/root/worker' })) out(e);
      out({ method: 'turn/completed', params: { threadId: 'child-2', turn: { id: 'turn-g2', status: 'failed', error: { message: 'helper broke' } } } });
      // 回合失败了，completed 的 activity 也不能把它改成完成
      for (const e of activity('completed', { from: child, target: 'child-2', path: '/root/worker/helper', at: 2500 })) out(e);
      mainDone();
    } else if (scenario === 'thread-spawn') {
      out({ method: 'thread/started', params: { thread: { id: child, source: { subAgent: { thread_spawn: { parent_thread_id: threadId, depth: 1, agent_nickname: 'scout', agent_role: 'explorer' } } } } } });
      for (const e of childEvents(false)) out(e);
      mainDone();
    } else if (scenario === 'collab') {
      const call = { type: 'collabAgentToolCall', id: 'cb1', tool: 'spawnAgent', senderThreadId: threadId, receiverThreadIds: [], prompt: 'look around', agentsStates: {} };
      out({ method: 'item/started', params: { threadId, item: call } });
      out({ method: 'item/completed', params: { threadId, item: { ...call, receiverThreadIds: [child], agentsStates: { [child]: { status: 'running', message: null } } } } });
      out({ method: 'item/started', params: { threadId: child, item: { type: 'commandExecution', id: 'cc1', command: 'pytest' } } });
      out({ method: 'item/completed', params: { threadId, item: { type: 'collabAgentToolCall', id: 'cb2', tool: 'wait', senderThreadId: threadId, receiverThreadIds: [child], prompt: null, agentsStates: { [child]: { status: 'completed', message: 'all good' } } } } });
      mainDone();
    } else if (scenario === 'siblings') {
      const a = 'child-a';
      const b = 'child-b';
      for (const e of activity('started', { target: a, path: '/root/a', at: 1000 })) out(e);
      for (const e of activity('started', { target: b, path: '/root/b', at: 1100 })) out(e);
      out({ method: 'turn/started', params: { threadId: a, turn: { id: 'turn-a1' } } });
      out({ method: 'turn/completed', params: { threadId: a, turn: { id: 'turn-a1', status: 'completed', durationMs: 10000, completedAt: 11 } } });
      // 兄弟之间打交道、替别的线程报结束：不能把 b 挂到 a 下面，也不能凭空建出 x
      for (const e of activity('interacted', { from: a, target: b, path: '/root/b' })) out(e);
      out({ method: 'item/started', params: { threadId: 'child-x', item: { type: 'commandExecution', id: 'x1', command: 'ls' } } });
      for (const e of activity('completed', { from: a, target: 'child-x', path: '/root/x' })) out(e);
      // 主线程又给 a 发了消息：a 的第二个回合
      for (const e of activity('interacted', { target: a, path: '/root/a' })) out(e);
      out({ method: 'turn/started', params: { threadId: a, turn: { id: 'turn-a2', startedAt: 60 } } });
      out({ method: 'turn/completed', params: { threadId: a, turn: { id: 'turn-a2', status: 'completed', durationMs: 500, completedAt: 60.5 } } });
      out({ method: 'turn/completed', params: { threadId: b, turn: { id: 'turn-b1', status: 'completed', durationMs: 2000, completedAt: 3.1 } } });
      for (const e of activity('completed', { target: a, path: '/root/a', at: 61000 })) out(e);
      for (const e of activity('completed', { target: b, path: '/root/b', at: 61000 })) out(e);
      mainDone();
    } else if (scenario === 'child-errors') {
      const a = 'child-a';
      const b = 'child-b';
      for (const e of activity('started', { target: a, path: '/root/a' })) out(e);
      for (const e of activity('started', { target: b, path: '/root/b' })) out(e);
      out({ method: 'error', params: { threadId: a, error: { message: 'Reconnecting... 1/5' }, willRetry: true } });
      out({ method: 'turn/completed', params: { threadId: a, turn: { id: 'turn-a', status: 'completed', durationMs: 100, completedAt: 2 } } });
      out({ method: 'error', params: { threadId: b, error: { message: 'stream disconnected' }, willRetry: false } });
      out({ method: 'turn/completed', params: { threadId: b, turn: { id: 'turn-b', status: 'failed', durationMs: 50, completedAt: 2 } } });
      for (const e of activity('completed', { target: a, path: '/root/a', at: 3000 })) out(e);
      for (const e of activity('completed', { target: b, path: '/root/b', at: 3000 })) out(e);
      mainDone();
    } else if (scenario === 'subagent-hang') {
      for (const e of activity('started')) out(e);
      for (const e of childEvents(true)) out(e);
    } else if (scenario === 'config-warning') {
      out({ method: 'configWarning', params: { summary: 'Unknown key `foo`', details: 'in config.toml', path: '/x/config.toml' } });
      out({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
    } else if (scenario === 'guardian') {
      out({ method: 'thread/started', params: { thread: { id: 'g-1', source: { subAgent: { other: 'guardian' } } } } });
      out({ method: 'turn/completed', params: { threadId: 'g-1', turn: { id: 'turn-g', status: 'failed', error: { message: 'guardian failed' } } } });
      out({ method: 'item/agentMessage/delta', params: { threadId, itemId: 'a1', delta: ' | main done' } });
      out({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
    } else if (scenario === 'fail') {
      out({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'failed', error: { message: 'model overloaded' } } } });
    }
    return;
  }
  if (m.method === 'turn/interrupt') {
    out({ id: m.id, result: {} });
    if (process.env.FAKE_REPLAY) {
      replayStopped = true;
      return out({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'interrupted' } } });
    }
    // 告诉测试中断的是哪个回合
    out({ method: 'item/agentMessage/delta', params: { threadId, itemId: 'a1', delta: ` | interrupt=${m.params.threadId}/${m.params.turnId}` } });
    return out({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'interrupted' } } });
  }
  // 我们发出的授权请求得到了回复
  if (m.id === approvalId && m.result) {
    out({ method: 'item/agentMessage/delta', params: { itemId: 'a1', delta: ` | decision=${m.result.decision}` } });
    return out({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
  }
});
