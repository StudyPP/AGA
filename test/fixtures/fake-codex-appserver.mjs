#!/usr/bin/env node
// 假的 `codex app-server`：按 JSON-RPC 行协议应答，用来测试 AGA 的 Codex 驱动。
// FAKE_SCENARIO：ok（默认）| approval（先发一个授权请求，按回复决定结果）| fail | hang（回合永不结束，等 turn/interrupt）
import { createInterface } from 'node:readline';

if (process.argv[2] !== 'app-server') { console.error('expected app-server'); process.exit(2); }
const scenario = process.env.FAKE_SCENARIO || 'ok';
const out = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
const log = (m) => process.stderr.write(`${JSON.stringify(m)}\n`);
const threadId = 'thread-1';
const turnId = 'turn-1';
let approvalId = 900;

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
    } else if (scenario === 'fail') {
      out({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'failed', error: { message: 'model overloaded' } } } });
    }
    return;
  }
  if (m.method === 'turn/interrupt') {
    out({ id: m.id, result: {} });
    return out({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'interrupted' } } });
  }
  // 我们发出的授权请求得到了回复
  if (m.id === approvalId && m.result) {
    out({ method: 'item/agentMessage/delta', params: { itemId: 'a1', delta: ` | decision=${m.result.decision}` } });
    return out({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
  }
});
