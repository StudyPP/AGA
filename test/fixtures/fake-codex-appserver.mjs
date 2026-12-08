#!/usr/bin/env node
// 假的 `codex app-server`：按 JSON-RPC 行协议应答，用来测试 AGA 的 Codex 驱动。
// FAKE_SCENARIO：ok（默认）| approval（先发一个授权请求，按回复决定结果）| fail | hang（回合永不结束，等 turn/interrupt）| config-warning
//   | subagent（主线程开了一个子线程 child-1：它的工具、文字、用量、错误、回合结束都带 threadId=child-1，然后主线程才结束）
//   | subagent-started（同上，另外先发子线程的 thread/started）| subagent-hang（子线程跑完了，主线程一直不结束）
//   | guardian（Codex 自己的审查线程：thread/started 的 source 是 subAgent，接着它的回合失败）
import { createInterface } from 'node:readline';

if (process.argv[2] !== 'app-server') { console.error('expected app-server'); process.exit(2); }
const scenario = process.env.FAKE_SCENARIO || 'ok';
const out = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
const log = (m) => process.stderr.write(`${JSON.stringify(m)}\n`);
const threadId = 'thread-1';
const turnId = 'turn-1';
let approvalId = 900;
const child = 'child-1';
// 子线程的一串通知（announce：先发 thread/started）
const childEvents = (announce) => [
  ...(announce ? [{ method: 'thread/started', params: { thread: { id: child, parentThreadId: threadId } } }] : []),
  { method: 'turn/started', params: { threadId: child, turn: { id: 'turn-c' } } },
  { method: 'item/started', params: { threadId: child, item: { type: 'commandExecution', id: 'cc1', command: 'pytest' } } },
  { method: 'item/started', params: { threadId: child, item: { type: 'agentMessage', id: 'ca1', text: '' } } },
  { method: 'item/agentMessage/delta', params: { threadId: child, itemId: 'ca1', delta: 'child says hi' } },
  { method: 'item/completed', params: { threadId: child, item: { type: 'agentMessage', id: 'ca1', text: 'child says hi' } } },
  { method: 'thread/tokenUsage/updated', params: { threadId: child, tokenUsage: { last: { inputTokens: 10, cachedInputTokens: 4, outputTokens: 999 } } } },
  { method: 'error', params: { threadId: child, error: { message: 'child oops' }, willRetry: false } },
  { method: 'turn/completed', params: { threadId: child, turn: { id: 'turn-c', status: 'completed' } } },
];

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
    out({ method: 'turn/started', params: { threadId, turn: { id: turnId } } });
    out({ method: 'item/started', params: { item: { type: 'agentMessage', id: 'a1', text: '' } } });
    out({ method: 'item/agentMessage/delta', params: { itemId: 'a1', delta: `echo: ${m.params.input[0].text}` } });
    if (scenario === 'ok') {
      out({ method: 'item/started', params: { item: { type: 'commandExecution', id: 'c1', command: 'ls' } } });
      out({ method: 'item/started', params: { item: { type: 'agentMessage', id: 'a2', text: '' } } });
      out({ method: 'item/agentMessage/delta', params: { itemId: 'a2', delta: 'done' } });
      out({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
    } else if (scenario === 'approval') {
      out({ id: approvalId, method: 'item/commandExecution/requestApproval', params: { threadId, turnId, itemId: 'c1', command: 'rm -rf build', reason: 'outside workspace' } });
    } else if (scenario === 'subagent' || scenario === 'subagent-started') {
      for (const e of childEvents(scenario === 'subagent-started')) out(e);
      out({ method: 'thread/tokenUsage/updated', params: { threadId, tokenUsage: { last: { inputTokens: 7, cachedInputTokens: 2, outputTokens: 5 } } } });
      out({ method: 'item/agentMessage/delta', params: { threadId, itemId: 'a1', delta: ' | main done' } });
      out({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
    } else if (scenario === 'subagent-hang') {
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
