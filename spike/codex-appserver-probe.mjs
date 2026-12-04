#!/usr/bin/env node
// 探测：用 codex app-server（与 Codex 桌面应用相同的协议）跑一个只读回合，打印收发的消息。
//   node codex-appserver-probe.mjs <codex.exe> <Windows 工作目录> "<任务>"
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

const [exe, cwd, prompt] = process.argv.slice(2);
const child = spawn(exe, ['app-server'], { stdio: ['pipe', 'pipe', 'pipe'] });
child.stderr.on('data', (d) => process.stderr.write(`[stderr] ${String(d).slice(0, 300)}`));

let nextId = 1;
const pending = new Map();
const send = (msg) => child.stdin.write(`${JSON.stringify(msg)}\n`);
const request = (method, params) => new Promise((resolve, reject) => {
  const id = nextId++;
  pending.set(id, { resolve, reject });
  send({ id, method, params });
});
let turnDone;
const finished = new Promise((r) => { turnDone = r; });

createInterface({ input: child.stdout }).on('line', (line) => {
  let m; try { m = JSON.parse(line); } catch { return; }
  if (m.id != null && !m.method) {
    const p = pending.get(m.id); pending.delete(m.id);
    if (p) (m.error ? p.reject(m.error) : p.resolve(m.result));
    return;
  }
  if (m.method?.endsWith('/delta')) return;
  console.log(`<<< ${m.method} ${JSON.stringify(m.params ?? {}).slice(0, 260)}`);
  if (m.id != null && m.method) {
    console.log('*** approval request received; declining');
    send({ id: m.id, result: { decision: 'decline' } });
  }
  if (m.method === 'turn/completed') turnDone();
});

const timer = setTimeout(() => { console.log('*** timeout'); child.kill(); process.exit(1); }, 180000);
try {
  const init = await request('initialize', { clientInfo: { name: 'aga', title: 'AGA', version: '0.1.0' } });
  console.log('*** initialize', JSON.stringify(init).slice(0, 200));
  send({ method: 'initialized' });
  const models = await request('model/list', {});
  console.log('*** models', JSON.stringify(models).slice(0, 300));
  const t = await request('thread/start', { cwd, sandbox: 'read-only', approvalPolicy: 'on-request' });
  console.log('*** thread', JSON.stringify(t).slice(0, 400));
  const threadId = t.thread?.id ?? t.threadId;
  await request('turn/start', { threadId, input: [{ type: 'text', text: prompt }] });
  await finished;
  console.log('*** THREAD_ID', threadId);
} catch (e) {
  console.log('*** error', JSON.stringify(e));
}
clearTimeout(timer);
child.stdin.end();
child.kill();
