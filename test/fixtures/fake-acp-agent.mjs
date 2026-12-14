#!/usr/bin/env node
// 假的 ACP agent（测试用，不联网、不调用模型）。行为由环境变量 FAKE_ACP（JSON）决定；
// 收到的每条消息记进 FAKE_ACP_LOG（一行一个 JSON），测试据此确认 AGA 发了什么。
// 也能当“支持列表里的命令行”用：--help 打印 FAKE_HELP；带 -p 或不带 ACP 参数时按纯文本回复
import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';

const cfg = JSON.parse(process.env.FAKE_ACP || '{}');
const LOG = process.env.FAKE_ACP_LOG;
const log = (o) => { if (LOG) appendFileSync(LOG, `${JSON.stringify(o)}\n`); };
const argv = process.argv.slice(2);
log({ argv, secret: process.env.FAKE_SECRET ?? null, extra: process.env.FAKE_EXTRA ?? null });

if (argv.includes('--help')) {
  if (cfg.helpSleep) await new Promise((r) => setTimeout(r, cfg.helpSleep));
  process.stdout.write(process.env.FAKE_HELP ?? 'Usage: fake [options]\n');
  process.exit(0);
}
const acpMode = cfg.acpArgs ? cfg.acpArgs.every((a) => argv.includes(a)) : true;
if (!acpMode) {
  // 纯文本方式：回复就是标准输出
  process.stdout.write(`TEXT MODE ${argv.join(' ')}`);
  process.exit(0);
}

const out = (o) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...o })}\n`);
const upd = (sessionId, update) => out({ method: 'session/update', params: { sessionId, update } });
if (cfg.echoSecret) { process.stderr.write(`boom key=${process.env.FAKE_SECRET}\n`); process.exit(3); }
if (cfg.banner) { process.stdout.write('Welcome to Fake Agent v1\n\u001b[32mnpm WARN something\u001b[0m\n{not json\n'); process.stderr.write('debug: starting\n'); }
if (cfg.bigLine) process.stdout.write(`{"x":"${'a'.repeat(cfg.bigLine)}"}\n`);
if (cfg.exitAtStart) { process.stderr.write('fatal: cannot start\n'); process.exit(cfg.exitAtStart); }
if (cfg.notAcp) { process.stdout.write('Hello! I am an interactive program.\n'); setInterval(() => {}, 1000); }

let nextId = 100;
const waiting = new Map();
const ask = (method, params) => new Promise((resolve) => { const id = `c${nextId++}`; waiting.set(id, resolve); out({ id, method, params }); });
let cancelled = null;
const sessions = new Set(cfg.knownSessions ?? []);
let cost = cfg.startCost ?? 0;

function configOptions() {
  const c = cfg.config ?? 'none';
  const model = (values, cur) => ({ id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: cur, options: values.map((v) => ({ value: v, name: v.toUpperCase() })) });
  if (c === 'full') {
    return [
      model(['m-small', 'm-big'], cfg.modelNow ?? 'm-small'),
      { id: 'effort', name: 'Thinking', category: 'thought_level', type: 'select', currentValue: 'medium', options: [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }] },
      { id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: cfg.modeNow ?? 'default', options: [{ value: 'default', name: 'Default' }, { value: 'plan', name: 'Plan' }] },
    ];
  }
  if (c === 'grouped') return [{ id: 'model', category: 'model', type: 'select', currentValue: 'anthropic/claude-sonnet-4', options: [{ group: 'a', name: 'Anthropic', options: [{ value: 'anthropic/claude-sonnet-4', name: 'Sonnet 4' }] }, { group: 'o', name: 'OpenAI', options: [{ value: 'openai/gpt-5', name: 'GPT-5' }] }] }];
  if (c === 'codebuddy') return [{ id: 'model', type: 'select', currentValue: 'hy', options: [{ value: 'hy', name: 'Hy', _meta: { effortOptions: [{ value: 'low' }, { value: 'high' }] } }, { value: 'glm', name: 'GLM', _meta: { effortOptions: [{ value: 'medium' }] } }] }];
  return [];
}
function sessionResult(sessionId) {
  const r = sessionId ? { sessionId } : {};
  const opts = configOptions();
  if (opts.length) r.configOptions = opts;
  if (cfg.config === 'legacy') {
    r.models = { currentModelId: 'old-a', availableModels: [{ modelId: 'old-a', name: 'Old A' }, { modelId: 'old-b', name: 'Old B' }] };
    r.modes = { currentModeId: cfg.modeNow ?? 'code', availableModes: [{ id: 'code', name: 'Code' }, { id: 'read-only', name: 'Read only' }] };
  }
  return r;
}
function authFail(id) {
  const a = cfg.auth;
  if (a === '32000') return out({ id, error: { code: -32000, message: 'Authentication required' } }), true;
  if (a === 'category') return out({ id, error: { code: -32603, message: 'nope', data: { category: 'auth' } } }), true;
  if (a === 'message') return out({ id, error: { code: -32603, message: 'Please log in first' } }), true;
  return false;
}

async function runTurn(m) {
  const sid = m.params.sessionId;
  cancelled = null;
  for (const step of cfg.turn ?? [{ chunk: 'hello' }]) {
    if (cancelled) break;
    if (step.chunk !== undefined) upd(sid, { sessionUpdate: 'agent_message_chunk', ...(step.messageId ? { messageId: step.messageId } : {}), content: { type: 'text', text: step.chunk } });
    if (step.update) upd(sid, step.update);
    if (step.cost !== undefined) { cost = step.cost; upd(sid, { sessionUpdate: 'usage_update', used: 10, size: 100, cost: { amount: cost, currency: step.currency ?? 'USD' } }); }
    if (step.perm) {
      const r = await ask('session/request_permission', { sessionId: sid, ...step.perm });
      log({ permAnswer: r, tool: step.perm.toolCall?.toolCallId });
    }
    if (step.clientCall) {
      const r = await ask(step.clientCall, { sessionId: sid, path: '/etc/passwd' });
      log({ clientCallAnswer: r, method: step.clientCall });
    }
    // 退出前留下一个占着标准输出的子进程（包装脚本、后台进程那样）：AGA 收不到 close
    if (step.orphan) spawn(process.execPath, ['-e', `setTimeout(() => {}, ${step.orphan})`], { stdio: 'inherit', detached: true }).unref();
    if (step.exit !== undefined) { if (step.stderr) process.stderr.write(step.stderr); process.exit(step.exit); }
    if (step.hang) {
      await new Promise((resolve) => { cancelled ? resolve() : (cancelled = null, waiting.set('__cancel', resolve)); });
      return out({ id: m.id, result: { stopReason: 'cancelled' } });
    }
    if (step.sleep) await new Promise((r) => setTimeout(r, step.sleep));
  }
  if (cancelled) return out({ id: m.id, result: { stopReason: 'cancelled' } });
  out({ id: m.id, result: { stopReason: cfg.stopReason ?? 'end_turn' } });
}

async function handle(m) {
  log({ in: m });
  if (cfg.notAcp) return;
  if (m.id !== undefined && m.method === undefined) {
    const w = waiting.get(m.id);
    if (w) { waiting.delete(m.id); w(m.result ?? { error: m.error }); }
    return;
  }
  switch (m.method) {
    case 'initialize': {
      if (cfg.noInit) return;
      const result = {
        protocolVersion: cfg.protocolVersion ?? 1,
        agentCapabilities: {
          loadSession: !!cfg.load,
          promptCapabilities: { image: !!cfg.image },
          sessionCapabilities: { ...(cfg.resume ? { resume: {} } : {}), ...(cfg.close ? { close: {} } : {}), ...(cfg.systemPrompt && cfg.systemPrompt !== 'off' ? { systemPrompt: {} } : {}), ...(cfg.addDirs ? { additionalDirectories: {} } : {}) },
          ...(cfg.authStatus ? { auth: { status: {} } } : {}),
        },
        agentInfo: { name: 'fake-agent', title: 'Fake Agent', version: '1.2.3' },
        authMethods: cfg.authMethods ?? [],
      };
      if (cfg.batch) process.stdout.write(`${JSON.stringify([{ jsonrpc: '2.0', id: m.id, result }])}\n`);
      else out({ id: m.id, result });
      return;
    }
    case 'auth/status': return out({ id: m.id, result: { state: cfg.authStatus } });
    case 'authenticate': return out({ id: m.id, result: {} });
    case 'session/new': {
      if (authFail(m.id)) return;
      if (m.params.systemPrompt && cfg.systemPrompt === 'reject') return out({ id: m.id, error: { code: -32602, message: 'systemPrompt not supported' } });
      const sid = cfg.sessionId ?? 'sess-new-1';
      sessions.add(sid);
      return out({ id: m.id, result: sessionResult(sid) });
    }
    case 'session/load': {
      if (!sessions.has(m.params.sessionId)) return out({ id: m.id, error: { code: -32602, message: 'unknown session' } });
      for (const u of cfg.replay ?? []) upd(m.params.sessionId, u);
      return out({ id: m.id, result: sessionResult() });
    }
    case 'session/resume': {
      if (authFail(m.id)) return;
      if (!sessions.has(m.params.sessionId)) return out({ id: m.id, error: { code: -32602, message: 'unknown session' } });
      return out({ id: m.id, result: sessionResult() });
    }
    case 'session/set_config_option': {
      if (cfg.failConfig) return out({ id: m.id, error: { code: -32603, message: 'nope' } });
      const opts = configOptions().map((o) => (o.id === m.params.configId ? { ...o, currentValue: m.params.value } : o));
      return out({ id: m.id, result: { configOptions: opts } });
    }
    case 'session/set_mode': case 'session/set_model': return out({ id: m.id, result: {} });
    case 'session/prompt': return void runTurn(m);
    case 'session/cancel': {
      cancelled = true;
      const w = waiting.get('__cancel');
      if (w) { waiting.delete('__cancel'); w(); }
      return;
    }
    case 'session/close': return out({ id: m.id, result: {} });
    default:
      if (m.id !== undefined) out({ id: m.id, error: { code: -32601, message: 'method not found' } });
  }
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    let m;
    try { m = JSON.parse(line); } catch { continue; }
    void handle(m);
  }
});
process.stdin.on('end', () => { log({ eof: true }); if (!cfg.ignoreEof) process.exit(0); });
if (cfg.ignoreEof) setInterval(() => {}, 1000);
