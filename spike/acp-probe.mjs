#!/usr/bin/env node
// 探测 agy 的 ACP 模式：打印双方收发的原始消息，看授权请求长什么样。
//   node acp-probe.mjs <agy.exe 路径> <工作目录（Windows 路径）> "<任务>"
// 收到授权请求时自动选第一个“允许一次”的选项，并把请求内容打印出来。
//
// 实测结果（agy 1.5.23）：session/new 返回 "Authentication required"；
// 调用 authenticate(oauth-personal) 不会复用 agy -p 已缓存的登录，而是卡住等待浏览器登录。
// 所以目前 AGA 不走 ACP，改用 agy -p 的默认自动模式。
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

const [exe, cwd, prompt] = process.argv.slice(2);
const child = spawn(exe, ['acp'], { stdio: ['pipe', 'pipe', 'pipe'] });
child.stderr.on('data', (d) => process.stderr.write(`[stderr] ${d}`));

let nextId = 1;
const pending = new Map();
const send = (msg) => {
  const line = JSON.stringify({ jsonrpc: '2.0', ...msg });
  console.log(`>>> ${line.slice(0, 400)}`);
  child.stdin.write(line + '\n');
};
const request = (method, params) => new Promise((resolve, reject) => {
  const id = nextId++;
  pending.set(id, { resolve, reject });
  send({ id, method, params });
});

createInterface({ input: child.stdout }).on('line', (line) => {
  let m; try { m = JSON.parse(line); } catch { console.log(`<<< (非 JSON) ${line.slice(0, 200)}`); return; }
  console.log(`<<< ${line.slice(0, 600)}`);
  if (m.id != null && !m.method && pending.has(m.id)) {
    const p = pending.get(m.id); pending.delete(m.id);
    m.error ? p.reject(m.error) : p.resolve(m.result);
    return;
  }
  if (m.method === 'session/request_permission') {
    const opts = m.params?.options ?? [];
    const pick = opts.find((o) => o.kind === 'allow_once') ?? opts.find((o) => /allow/.test(o.kind)) ?? opts[0];
    console.log(`*** 授权请求：${JSON.stringify(m.params?.toolCall).slice(0, 300)}`);
    console.log(`*** 选项：${opts.map((o) => `${o.optionId}(${o.kind})`).join(', ')} → 选 ${pick?.optionId}`);
    send({ id: m.id, result: { outcome: { outcome: 'selected', optionId: pick.optionId } } });
    return;
  }
  if (m.id != null && m.method) {
    // 其他来自 agent 的请求（例如 fs/*）：我们没有声明这些能力，回一个错误
    send({ id: m.id, error: { code: -32601, message: 'not supported' } });
  }
});

const timer = setTimeout(() => { console.log('*** 超时'); child.kill(); process.exit(1); }, 240000);
try {
  const init = await request('initialize', {
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
  });
  console.log(`*** initialize ok: ${JSON.stringify(init).slice(0, 300)}`);
  // 复用 agy 已缓存的 Google 登录（与桌面端 / agy -p 相同），AGA 不接触凭据
  if (init.authMethods?.some((m) => m.id === 'oauth-personal')) {
    const auth = await request('authenticate', { methodId: 'oauth-personal' });
    console.log(`*** authenticate ok: ${JSON.stringify(auth)}`);
  }
  const sess = await request('session/new', { cwd, mcpServers: [] });
  console.log(`*** session: ${JSON.stringify(sess).slice(0, 400)}`);
  const res = await request('session/prompt', { sessionId: sess.sessionId, prompt: [{ type: 'text', text: prompt }] });
  console.log(`*** prompt 结束：${JSON.stringify(res)}`);
} catch (e) {
  console.log(`*** 出错：${JSON.stringify(e)}`);
}
clearTimeout(timer);
child.stdin.end();
child.kill();
