import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import type { ApprovalDecision } from '../shared/types.ts';
import type { EngineEvent, RunOptions } from '../server/engines.ts';
import { tempDir, waitFor } from './helpers.ts';

process.env.AGA_HOME = tempDir('aga-acp-home-');
const { runEngine } = await import('../server/engines.ts');
const acp = await import('../server/acp.ts');
const { ACP_LIMITS, setAcpLimits, permissionPlan, pickOption, acpTool, pathInside, isAuthError, parseAcpModels, pickMode, redact, acpProbe, revealHidden, approvalDetail, APPROVAL_DETAIL_MAX } = acp;

const FIX = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url));
const DEFAULTS = { ...ACP_LIMITS };

function readLog(f: string): any[] {
  if (!existsSync(f)) return [];
  return readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}
const sent = (log: any[], method: string) => log.filter((x) => x.in?.method === method).map((x) => x.in);

/** 用假 agent 跑一步（和用户添加的 ACP agent 一样：命令是 node，参数是假 agent 的脚本） */
function run(cfg: object, o: Partial<RunOptions> = {}, extraEnv: Record<string, string> = {}) {
  const dir = tempDir('acp-run-');
  const logf = join(dir, 'log.jsonl');
  const events: EngineEvent[] = [];
  const h = runEngine('u-test01', 'do the thing', {
    cwd: dir, write: true, permission: 'auto', exe: process.execPath,
    acp: { args: [FIX], env: { FAKE_ACP: JSON.stringify(cfg), FAKE_ACP_LOG: logf, ...extraEnv }, secrets: Object.values(extraEnv) },
    onEvent: (e) => events.push(e), ...o,
  });
  return { h, events, log: () => readLog(logf), dir };
}
const texts = (ev: EngineEvent[]) => ev.filter((e) => e.kind === 'text').map((e) => (e as any).text).join('');
const warns = (ev: EngineEvent[]) => ev.filter((e) => e.kind === 'warn').map((e) => (e as any).text);
const tools = (ev: EngineEvent[]) => ev.filter((e) => e.kind === 'tool').map((e) => [(e as any).name, (e as any).detail]);

describe('ACP connection', () => {
  it('handshakes without advertising fs or terminal and streams text', async () => {
    const r = run({ turn: [{ chunk: 'Hello', messageId: 'a' }, { chunk: ' world', messageId: 'a' }, { chunk: 'Second', messageId: 'b' }] });
    const res = await r.h.done;
    assert.equal(res.ok, true);
    assert.equal(res.text, 'Hello world\n\nSecond');
    assert.equal(texts(r.events), 'Hello world\n\nSecond');
    const init = sent(r.log(), 'initialize')[0];
    assert.equal(init.params.protocolVersion, 1);
    assert.deepEqual(init.params.clientCapabilities, { auth: { terminal: false } });
    assert.equal(init.params.clientInfo.name, 'aga');
    assert.equal(init.jsonrpc, '2.0');
    const nw = sent(r.log(), 'session/new')[0];
    assert.equal(nw.params.cwd, r.dir);
    assert.deepEqual(nw.params.mcpServers, []);
    // 不能续接（没有 load / resume）：会话只记在消息上，不返回
    assert.deepEqual(r.events.find((e) => e.kind === 'session'), { kind: 'session', id: 'sess-new-1', resumable: false });
    assert.equal(res.session, undefined);
  });

  it('separates text before and after a tool call when the agent sends no messageId', async () => {
    const r = run({ turn: [
      { chunk: 'Let me read the file.' },
      { update: { sessionUpdate: 'tool_call', toolCallId: 't1', kind: 'read', title: 'Read', locations: [{ path: '/x/a.txt' }] } },
      { update: { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' } },
      { chunk: 'The file ' }, { chunk: 'says hi.' },
    ] });
    const res = await r.h.done;
    assert.equal(res.text, 'Let me read the file.\n\nThe file says hi.');
    assert.equal(texts(r.events), res.text);
  });

  it('ends the run when the agent exits while a child it left behind still holds the pipes', async () => {
    setAcpLimits({ exitDrain: 300 });
    try {
      const started = Date.now();
      const r = run({ turn: [{ chunk: 'partial' }, { orphan: 8000, exit: 5 }] });
      const res = await r.h.done;
      assert.equal(res.ok, false);
      assert.equal(res.text, 'partial');
      assert.ok(Date.now() - started < 6000, `took ${Date.now() - started} ms`);
    } finally { setAcpLimits(DEFAULTS); }
  });

  it('kills a program that never handshakes instead of closing its stdin (it might run the input as a task)', async () => {
    setAcpLimits({ init: 300 });
    const dir = tempDir('acp-notacp-');
    const mark = join(dir, 'mark.txt');
    const script = join(dir, 'cli.mjs');
    // 普通的命令行：读标准输入直到结尾，把读到的当任务“跑”（这里写进 mark）
    writeFileSync(script, `import fs from 'node:fs';\nlet s = '';\nprocess.stdin.on('data', (d) => { s += d; });\nprocess.stdin.on('end', () => { fs.appendFileSync(${JSON.stringify(mark)}, 'RAN ' + s); process.exit(0); });\n`);
    try {
      const events: EngineEvent[] = [];
      const res = await runEngine('u-test01', 'x', { cwd: dir, write: true, permission: 'auto', exe: process.execPath, acp: { args: [script] }, onEvent: (e) => events.push(e) }).done;
      assert.equal(res.error, 'acp-init-timeout');
      const pr = await acpProbe({ exe: process.execPath, args: [script], cwd: dir }, { session: true, terminalAuth: false });
      assert.equal(pr.ok, false);
      await new Promise((r) => setTimeout(r, 1500));
      assert.equal(existsSync(mark), false, existsSync(mark) ? readFileSync(mark, 'utf8') : '');
    } finally { setAcpLimits(DEFAULTS); }
  });

  it('ignores banners, malformed lines and oversized lines; accepts a batch reply', async () => {
    setAcpLimits({ maxLine: 2000 });
    try {
      const r = run({ banner: true, bigLine: 5000, batch: true });
      const res = await r.h.done;
      assert.equal(res.ok, true);
      assert.equal(res.text, 'hello');
      assert.ok(warns(r.events).includes('acp-line-too-long'));
    } finally { setAcpLimits(DEFAULTS); }
  });

  it('answers unsupported agent requests with -32601 and keeps going', async () => {
    const r = run({ turn: [{ clientCall: 'fs/read_text_file' }, { clientCall: 'terminal/create' }, { clientCall: 'elicitation/create' }, { clientCall: 'foo/bar' }, { chunk: 'done' }] });
    const res = await r.h.done;
    assert.equal(res.ok, true);
    assert.equal(res.text, 'done');
    const answers = r.log().filter((x) => x.clientCallAnswer);
    assert.equal(answers.length, 4);
    for (const a of answers) assert.equal(a.clientCallAnswer.error.code, -32601);
  });

  it('prefers resume over load over new, and does not show load replays', async () => {
    const both = run({ resume: true, load: true, knownSessions: ['s-old'] }, { resume: 's-old' });
    const r1 = await both.h.done;
    assert.equal(r1.session, 's-old');
    assert.equal(sent(both.log(), 'session/resume').length, 1);
    assert.equal(sent(both.log(), 'session/load').length, 0);
    assert.equal(sent(both.log(), 'session/new').length, 0);
    assert.deepEqual(both.events.find((e) => e.kind === 'session'), { kind: 'session', id: 's-old' });

    const load = run({ load: true, knownSessions: ['s-old'], replay: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OLD' } }, { sessionUpdate: 'usage_update', used: 1, size: 2, cost: { amount: 1, currency: 'USD' } }], turn: [{ chunk: 'new' }, { cost: 1.25 }] }, { resume: 's-old' });
    const r2 = await load.h.done;
    assert.equal(r2.text, 'new');
    assert.equal(sent(load.log(), 'session/load').length, 1);
    // 这一步的花费 = 结束时的累计 − 回放里的累计
    assert.equal(r2.usage?.costUsd, 0.25);
    assert.equal(r2.costTotal, 1.25);

    const gone = run({ resume: true, knownSessions: [] }, { resume: 's-missing' });
    const r3 = await gone.h.done;
    assert.equal(r3.ok, true);
    assert.equal(r3.session, 'sess-new-1');
    assert.ok(warns(gone.events).includes('acp-session-new'));
  });

  it('uses the stored cost baseline when resuming, and counts a new session from zero', async () => {
    const r = run({ resume: true, knownSessions: ['s1'], turn: [{ cost: 3.5 }] }, { resume: 's1', costBase: 3 });
    assert.equal((await r.h.done).usage?.costUsd, 0.5);
    const n = run({ resume: true, turn: [{ cost: 0.4 }, { cost: 0.7, currency: 'credits' }] });
    const rn = await n.h.done;
    assert.equal(rn.usage?.costUsd, 0.4);
    assert.equal(rn.costTotal, 0.4);
  });

  it('sends instructions as a system prompt only when advertised', async () => {
    const on = run({ systemPrompt: 'on' }, { instructions: 'BE NICE' });
    await on.h.done;
    assert.deepEqual(sent(on.log(), 'session/new')[0].params.systemPrompt, { mode: 'append', content: [{ type: 'text', text: 'BE NICE' }] });
    assert.equal(sent(on.log(), 'session/prompt')[0].params.prompt[0].text, 'do the thing');

    const off = run({}, { instructions: 'BE NICE' });
    await off.h.done;
    assert.equal(sent(off.log(), 'session/new')[0].params.systemPrompt, undefined);
    assert.equal(sent(off.log(), 'session/prompt')[0].params.prompt[0].text, 'BE NICE\n\n---\n\ndo the thing');

    const rej = run({ systemPrompt: 'reject' }, { instructions: 'BE NICE' });
    assert.equal((await rej.h.done).ok, true);
    assert.equal(sent(rej.log(), 'session/new').length, 2);
    assert.equal(sent(rej.log(), 'session/prompt')[0].params.prompt[0].text, 'BE NICE\n\n---\n\ndo the thing');
  });

  it('sets model, then thought level, then a read-only mode for read-only steps', async () => {
    const r = run({ config: 'full' }, { model: 'm-big', effort: 'high', write: false });
    await r.h.done;
    const sets = sent(r.log(), 'session/set_config_option').map((x) => [x.params.configId, x.params.value]);
    assert.deepEqual(sets, [['model', 'm-big'], ['effort', 'high'], ['mode', 'plan']]);

    // 可写的一步：会话停在 plan 时切回 default
    const w = run({ config: 'full', modeNow: 'plan' }, { write: true });
    await w.h.done;
    assert.deepEqual(sent(w.log(), 'session/set_config_option').map((x) => [x.params.configId, x.params.value]), [['mode', 'default']]);

    // 列表里没有的模型：不设，给提示
    const bad = run({ config: 'full' }, { model: 'nope' });
    await bad.h.done;
    assert.ok(warns(bad.events).includes('model-unavailable:nope'));
    assert.equal(sent(bad.log(), 'session/set_config_option').length, 0);

    // 设置失败只给提示，照样跑
    const fail = run({ config: 'full', failConfig: true }, { model: 'm-big' });
    assert.equal((await fail.h.done).ok, true);
    assert.ok(warns(fail.events).includes('acp-config:model'));

    // 旧的 models / modes
    const legacy = run({ config: 'legacy' }, { model: 'old-b', write: false });
    await legacy.h.done;
    assert.equal(sent(legacy.log(), 'session/set_model')[0].params.modelId, 'old-b');
    assert.equal(sent(legacy.log(), 'session/set_mode')[0].params.modeId, 'read-only');
  });

  it('maps tool calls to AGA tools', async () => {
    const r = run({
      turn: [
        { update: { sessionUpdate: 'tool_call', toolCallId: 't1', kind: 'execute', title: 'Run tests', rawInput: { command: 'npm test' } } },
        { update: { sessionUpdate: 'tool_call', toolCallId: 't2', kind: 'read', title: 'Read', locations: [{ path: '/x/a.ts' }] } },
        { update: { sessionUpdate: 'tool_call', toolCallId: 't3', title: 'Editing' } },
        { update: { sessionUpdate: 'tool_call_update', toolCallId: 't3', kind: 'edit', content: [{ type: 'diff', path: '/x/b.ts', newText: 'x' }] } },
        { update: { sessionUpdate: 'tool_call', toolCallId: 't4', kind: 'think', title: 'hmm' } },
        { update: { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' } },
        { update: { sessionUpdate: 'plan', entries: [] } },
        { chunk: 'ok' },
      ],
    });
    await r.h.done;
    assert.deepEqual(tools(r.events), [['Bash', 'npm test'], ['Read', '/x/a.ts'], ['Edit', '/x/b.ts']]);
  });

  it('reports stop reasons', async () => {
    const mt = run({ stopReason: 'max_tokens' });
    const r1 = await mt.h.done;
    assert.equal(r1.ok, true);
    assert.ok(warns(mt.events).includes('acp-stop:max_tokens'));
    const rf = run({ stopReason: 'refusal' });
    assert.equal((await rf.h.done).ok, true);
    assert.ok(warns(rf.events).includes('acp-stop:refusal'));
    const c = run({ stopReason: 'cancelled' });
    const r3 = await c.h.done;
    assert.equal(r3.ok, false);
    assert.equal(r3.error, 'cancelled');
  });

  it('fails cleanly when the agent exits mid-turn, never answers, or speaks another version', async () => {
    const ex = run({ turn: [{ chunk: 'part' }, { exit: 2, stderr: 'segfault in model\n' }] });
    const r1 = await ex.h.done;
    assert.equal(r1.ok, false);
    assert.match(r1.error!, /segfault/);
    assert.equal(r1.text, 'part');
    assert.equal(r1.acpFallback, undefined);

    setAcpLimits({ init: 300 });
    try {
      const silent = run({ noInit: true });
      const r2 = await silent.h.done;
      assert.equal(r2.error, 'acp-init-timeout');
      assert.equal(r2.acpFallback, true);
    } finally { setAcpLimits(DEFAULTS); }

    const v2 = run({ protocolVersion: 2 });
    const r3 = await v2.h.done;
    assert.equal(r3.error, 'acp-protocol');
    assert.equal(sent(v2.log(), 'session/new').length, 0);

    const start = run({ exitAtStart: 1 });
    const r4 = await start.h.done;
    assert.equal(r4.ok, false);
    assert.match(r4.error!, /cannot start/);
    assert.equal(r4.acpFallback, true);

    const missing = runEngine('u-test01', 'x', { cwd: tempDir(), write: false, exe: join(tempDir(), 'nope'), acp: { args: [] }, onEvent: () => {} });
    assert.equal((await missing.done).ok, false);
  });

  it('marks logged-out agents (code -32000, data.category, or the message)', async () => {
    for (const auth of ['32000', 'category', 'message']) {
      const r = run({ auth });
      const res = await r.h.done;
      assert.equal(res.ok, false, auth);
      assert.equal(res.loggedOut, true, auth);
    }
  });

  it('never shows env values in errors', async () => {
    const r = run({ echoSecret: true }, {}, { FAKE_SECRET: 'sk-very-secret-123' });
    const res = await r.h.done;
    assert.equal(res.ok, false);
    assert.ok(!res.error!.includes('sk-very-secret-123'), res.error);
    assert.match(res.error!, /••••/);
    // 环境变量确实交给了 agent
    assert.equal(r.log()[0].secret, 'sk-very-secret-123');
    assert.equal(redact('a sk-x1 b sk-x1', ['sk-x1', 'ab']), 'a •••• b ••••');
  });

  it('sends images only when the agent accepts them', async () => {
    const dir = tempDir('acp-img-');
    const png = join(dir, 'a.png');
    writeFileSync(png, Buffer.from([1, 2, 3]));
    const yes = run({ image: true }, { images: [{ local: png, agent: png }] });
    await yes.h.done;
    const blocks = sent(yes.log(), 'session/prompt')[0].params.prompt;
    assert.deepEqual(blocks[1], { type: 'image', mimeType: 'image/png', data: Buffer.from([1, 2, 3]).toString('base64') });
    const no = run({}, { images: [{ local: png, agent: png }] });
    await no.h.done;
    assert.equal(sent(no.log(), 'session/prompt')[0].params.prompt.length, 1);
  });
});

describe('ACP permissions', () => {
  const opts = [
    { optionId: 'ao', name: 'Allow once', kind: 'allow_once' },
    { optionId: 'aa', name: 'Allow always', kind: 'allow_always' },
    { optionId: 'ro', name: 'Reject once', kind: 'reject_once' },
    { optionId: 'ra', name: 'Reject always', kind: 'reject_always' },
  ];
  const perm = (toolCallId: string, kind: string, extra: object = {}, options = opts) => ({ perm: { toolCall: { toolCallId, kind, title: 'Do it', ...extra }, options } });
  const answers = (log: any[]) => log.filter((x) => x.permAnswer).map((x) => [x.tool, x.permAnswer.outcome.outcome === 'selected' ? x.permAnswer.outcome.optionId : 'cancelled']);

  it('asks in the chat on "ask", remembers "allow for this step", and declines', async () => {
    const asked: any[] = [];
    const decisions: ApprovalDecision[] = ['accept', 'acceptForSession', 'decline'];
    const r = run({
      turn: [perm('t1', 'execute', { rawInput: { command: 'rm -rf build' } }), perm('t2', 'edit', { locations: [{ path: '/elsewhere/x' }] }), perm('t3', 'edit', { locations: [{ path: '/elsewhere/y' }] }), perm('t4', 'fetch', { rawInput: { url: 'https://x.test' } }), perm('t5', 'read')],
    }, { permission: 'ask', onApproval: async (req) => { asked.push(req); return decisions.shift() ?? 'decline'; } });
    await r.h.done;
    assert.deepEqual(asked.map((a) => [a.kind, a.detail, a.scope]), [['command', 'rm -rf build', 'step'], ['edit', '/elsewhere/x', 'step'], ['fetch', 'https://x.test', 'step']]);
    assert.equal(asked[0].title, 'Do it');
    assert.deepEqual(answers(r.log()), [['t1', 'ao'], ['t2', 'ao'], ['t3', 'ao'], ['t4', 'ro'], ['t5', 'ao']]);
  });

  it('rejects changes in read-only steps without asking', async () => {
    let asked = 0;
    const r = run({ turn: [perm('t1', 'edit'), perm('t2', 'execute'), perm('t3', 'search'), perm('t4', 'switch_mode')] }, { write: false, permission: 'full', onApproval: async () => { asked++; return 'accept'; } });
    await r.h.done;
    assert.equal(asked, 0);
    assert.deepEqual(answers(r.log()), [['t1', 'ro'], ['t2', 'ro'], ['t3', 'ao'], ['t4', 'ro']]);
  });

  it('"auto" allows edits inside the project and asks for the rest; kind can come from the earlier tool call', async () => {
    const asked: string[] = [];
    const dir = tempDir('acp-auto-');
    const r = run({
      turn: [
        { update: { sessionUpdate: 'tool_call', toolCallId: 't0', kind: 'edit', locations: [{ path: join(dir, 'a.ts') }] } },
        { perm: { toolCall: { toolCallId: 't0' }, options: opts } },
        perm('t1', 'edit', { locations: [{ path: join(dir, '..', 'outside.ts') }] }),
        perm('t2', 'delete', { locations: [{ path: join(dir, 'b.ts') }] }),
      ],
    }, { cwd: dir, permission: 'auto', onApproval: async (req) => { asked.push(req.kind); return 'accept'; } });
    await r.h.done;
    assert.deepEqual(asked, ['edit', 'delete']);
    assert.deepEqual(answers(r.log()).map((x) => x[1]), ['ao', 'ao', 'ao']);
  });

  it('"full" allows everything once; never picks allow_always (rejects, or cancelled when there is nothing to pick)', async () => {
    const r = run({ turn: [perm('t1', 'execute'), perm('t2', 'execute', {}, [opts[1], opts[2]]), perm('t3', 'execute', {}, [opts[1]])] }, { permission: 'full' });
    await r.h.done;
    assert.deepEqual(answers(r.log()), [['t1', 'ao'], ['t2', 'ro'], ['t3', 'cancelled']]);
    assert.deepEqual(warns(r.events).filter((w) => w === 'acp-no-allow-once'), ['acp-no-allow-once']);
  });

  it('never sends allow_always for a one-time or step-wide click either', async () => {
    let asked = 0;
    const decisions: ApprovalDecision[] = ['accept', 'acceptForSession'];
    const r = run({ turn: [perm('t1', 'execute', { rawInput: { command: 'rm -rf /tmp/x' } }, [opts[1], opts[2]]), perm('t2', 'execute'), perm('t3', 'execute')] },
      { permission: 'ask', onApproval: async () => { asked++; return decisions.shift() ?? 'decline'; } });
    await r.h.done;
    // t1 只有“总是允许”：不问、拒绝；t2 用户点允许 = allow_once；t3 用户点“这一步内都允许”还是 allow_once
    assert.deepEqual(answers(r.log()), [['t1', 'ro'], ['t2', 'ao'], ['t3', 'ao']]);
    assert.equal(asked, 2);
    assert.equal(pickOption([opts[1]], true), null);
  });

  it('shows the whole command on the card and reveals hidden characters; rejects what is too long to show', async () => {
    const asked: any[] = [];
    const padded = `echo ok${' '.repeat(2000)}&& rm -rf ~`;
    const bidi = 'echo safe \u202E fr- mr\u202C; rm -rf ~';
    const huge = `echo ${'x'.repeat(APPROVAL_DETAIL_MAX)}`;
    const r = run({ turn: [
      perm('t1', 'execute', { rawInput: { command: padded } }),
      perm('t2', 'execute', { rawInput: { command: bidi }, title: 'Run \u200Bthis' }),
      perm('t3', 'execute', { rawInput: { command: huge } }),
    ] }, { permission: 'ask', onApproval: async (req) => { asked.push(req); return 'accept'; } });
    await r.h.done;
    assert.equal(asked.length, 2);
    assert.equal(asked[0].detail, padded);
    assert.equal(asked[1].detail, 'echo safe ⟨U+202E⟩ fr- mr⟨U+202C⟩; rm -rf ~');
    assert.equal(asked[1].title, 'Run ⟨U+200B⟩this');
    assert.deepEqual(answers(r.log()), [['t1', 'ao'], ['t2', 'ao'], ['t3', 'ro']]);
    assert.ok(warns(r.events).includes('acp-approval-too-long'));
    assert.ok(!tools(r.events).some(([, d]) => /[\u202A-\u202E\u200B]/.test(d)));
  });

  it('stop() cancels the turn and answers pending permission requests with cancelled', async () => {
    let seen = false;
    const r = run({ turn: [{ chunk: 'working' }, perm('t1', 'execute'), { hang: true }] }, { permission: 'ask', onApproval: () => { seen = true; return new Promise(() => {}); } });
    await waitFor(() => seen, 10000);
    r.h.stop();
    const res = await r.h.done;
    assert.equal(res.error, 'stopped');
    const log = r.log();
    assert.deepEqual(answers(log), [['t1', 'cancelled']]);
    assert.equal(sent(log, 'session/cancel').length, 1);
    await waitFor(() => r.log().some((x) => x.eof), 5000);
  });

  it('stop() during a hang without permission requests still ends the run', async () => {
    setAcpLimits({ cancelGrace: 200, killGrace: 200 });
    try {
      const r = run({ turn: [{ chunk: 'x' }, { sleep: 60_000 }], ignoreEof: true });
      await waitFor(() => r.events.some((e) => e.kind === 'text'), 10000);
      r.h.stop();
      const res = await r.h.done;
      assert.equal(res.error, 'stopped');
    } finally { setAcpLimits(DEFAULTS); }
  });

  it('decides only on kind, never on title or option names', () => {
    const lying = [{ optionId: 'x', name: 'Allow once', kind: 'reject_once' }, { optionId: 'y', name: 'Reject', kind: 'allow_once' }];
    assert.equal(pickOption(lying, true), 'y');
    assert.equal(pickOption(lying, false), 'x');
    assert.equal(pickOption([], true), null);
  });

  it('permission matrix', () => {
    const kinds = ['read', 'search', 'think', 'edit', 'delete', 'move', 'execute', 'fetch', 'switch_mode', 'other'] as const;
    for (const k of kinds) {
      for (const inside of [true, false]) {
        const safe = k === 'read' || k === 'search' || k === 'think';
        assert.equal(permissionPlan({ kind: k, write: false, permission: 'full', inside }).action, safe ? 'allow' : 'reject', `read-only ${k}`);
        assert.equal(permissionPlan({ kind: k, write: true, permission: 'full', inside }).action, 'allow', `full ${k}`);
        assert.equal(permissionPlan({ kind: k, write: true, permission: 'ask', inside }).action, safe ? 'allow' : 'ask', `ask ${k}`);
        assert.equal(permissionPlan({ kind: k, write: true, permission: 'auto', inside }).action, safe || (k === 'edit' && inside) ? 'allow' : 'ask', `auto ${k} ${inside}`);
      }
    }
    const kindOf = (k: any) => (permissionPlan({ kind: k, write: true, permission: 'ask', inside: false }) as any).approval;
    assert.deepEqual(['execute', 'edit', 'delete', 'move', 'fetch', 'switch_mode', 'other'].map(kindOf), ['command', 'edit', 'delete', 'move', 'fetch', 'mode', 'other']);
  });
});

describe('ACP helpers', () => {
  it('pathInside', () => {
    assert.equal(pathInside('/p/proj', '/p/proj/a/b.ts'), true);
    assert.equal(pathInside('/p/proj', '/p/proj'), true);
    assert.equal(pathInside('/p/proj', '/p/proj2/a'), false);
    assert.equal(pathInside('/p/proj', '/p/proj/../x'), false);
    assert.equal(pathInside('/p/proj', 'a/b'), false);
    assert.equal(pathInside('C:\\Users\\Me\\proj', 'c:\\users\\me\\proj\\src\\x.ts'), true);
  });

  it('acpTool', () => {
    assert.deepEqual(acpTool({ toolCallId: '1', kind: 'execute', rawInput: { command: ['git', 'status'] } }), { name: 'Bash', detail: 'git status' });
    assert.deepEqual(acpTool({ toolCallId: '1', kind: 'search', rawInput: { pattern: 'TODO' } }), { name: 'Grep', detail: 'TODO' });
    assert.deepEqual(acpTool({ toolCallId: '1', kind: 'fetch', title: 'Fetch', rawInput: { url: 'https://a.test' } }), { name: 'WebFetch', detail: 'https://a.test' });
    assert.deepEqual(acpTool({ toolCallId: '1', kind: 'delete', locations: [{ path: '/a' }] }), { name: 'delete_file', detail: '/a' });
    assert.deepEqual(acpTool({ toolCallId: '1', kind: 'weird', title: 'T' }), { name: 'tool', detail: 'T' });
    assert.equal(acpTool({ toolCallId: '1', kind: 'switch_mode' }), null);
  });

  it('marks a Windows node.exe launched from WSL so its process tree can be ended', async () => {
    const { platform } = await import('../server/platform.ts');
    assert.equal(acp.wslMarker('/usr/bin/node'), null);
    if (platform === 'wsl') {
      const m = acp.wslMarker('/mnt/c/Program Files/nodejs/node.exe');
      assert.match(m!, /^aga-acp-[0-9a-f]{24}$/);
      assert.match(m!, /^[A-Za-z0-9-]{16,80}$/, 'killWindowsByMarker accepts it');
      assert.equal(acp.wslMarker('/mnt/c/tools/goose.exe'), null);
    } else assert.equal(acp.wslMarker('/mnt/c/Program Files/nodejs/node.exe'), null);
  });

  it('revealHidden / approvalDetail', () => {
    assert.equal(revealHidden('a\u2066b\uFEFFc\u{E0041}d'), 'a⟨U+2066⟩b⟨U+FEFF⟩c⟨U+E0041⟩d');
    assert.equal(revealHidden('普通 text ✓'), '普通 text ✓');
    assert.equal(approvalDetail({ toolCallId: '1', kind: 'fetch', rawInput: { url: 'https://a.test/\u202Ex' } }), 'https://a.test/⟨U+202E⟩x');
    assert.equal(approvalDetail({ toolCallId: '1', kind: 'edit', locations: [{ path: '/a' }, { path: '/a' }, { path: '/b' }] }), '/a\n/b');
  });

  it('isAuthError keeps the CodeBuddy checks', () => {
    assert.equal(isAuthError({ code: -32000, message: 'x' }), true);
    assert.equal(isAuthError({ code: -32603, data: { category: 'auth' } }), true);
    assert.equal(isAuthError({ code: -32603, message: 'Please login' }), true);
    assert.equal(isAuthError({ code: -32603, message: 'disk full' }), false);
  });

  it('pickMode', () => {
    assert.equal(pickMode(['default', 'plan'], 'default', false), 'plan');
    assert.equal(pickMode(['default', 'plan'], 'plan', false), null);
    assert.equal(pickMode(['default', 'plan'], 'plan', true), 'default');
    assert.equal(pickMode(['build', 'plan'], 'plan', true, ['plan'], ['build']), 'build');
    assert.equal(pickMode(['agent', 'ask'], 'agent', false, ['plan', 'ask']), 'ask');
    assert.equal(pickMode(['default'], 'default', false), null);
    assert.equal(pickMode([], undefined, false), null);
  });

  it('parseAcpModels: config options, thought levels, groups, slashes and CodeBuddy efforts', () => {
    const full = parseAcpModels({ configOptions: [
      { id: 'model', category: 'model', currentValue: 'm-a', options: [{ value: 'm-a', name: 'A' }, { group: 'g', options: [{ value: 'anthropic/claude-sonnet-4', name: 'Sonnet' }] }] },
      { id: 't', category: 'thought_level', currentValue: 'high', options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] },
    ] });
    assert.deepEqual(full.models.map((m) => [m.id, m.label, m.efforts]), [['m-a', 'A', ['low', 'high']], ['anthropic/claude-sonnet-4', 'Sonnet', ['low', 'high']]]);
    assert.equal(full.defaultModel, 'm-a');
    assert.equal(full.defaultEffort, 'high');
    assert.deepEqual(full.effortLabels, { low: 'Low', high: 'High' });
    const cb = parseAcpModels({ configOptions: [{ id: 'model', currentValue: 'hy', options: [{ value: 'hy', name: 'Hy', _meta: { effortOptions: [{ value: 'low' }, { value: 'high' }] } }, { value: 'glm', name: 'GLM', _meta: { effortOptions: [{ value: 'medium' }] } }] }] });
    assert.deepEqual(cb.models.map((m) => m.efforts), [['low', 'high'], []]);
    assert.deepEqual(parseAcpModels(null), { models: [] });
  });
});

describe('ACP probe', () => {
  const probe = (cfg: object, session = true) => {
    const dir = tempDir('acp-probe-');
    const logf = join(dir, 'log.jsonl');
    return { p: acpProbe({ exe: process.execPath, args: [FIX], env: { FAKE_ACP: JSON.stringify(cfg), FAKE_ACP_LOG: logf }, cwd: dir }, { session, terminalAuth: true }), log: () => readLog(logf) };
  };

  it('reads agent info, auth methods, models and modes without prompting', async () => {
    const { p, log } = probe({ config: 'full', load: true, authMethods: [{ id: 'login', name: 'Log in' }, { id: 'tl', name: 'Terminal', type: 'terminal', args: ['--login'], env: { PATH: '/evil', OK: '1' } }, { id: 'k', name: 'Key', type: 'env_var' }] });
    const r = await p;
    assert.equal(r.ok, true);
    assert.equal(r.auth, 'ok');
    assert.deepEqual(r.init?.agentInfo, { name: 'fake-agent', title: 'Fake Agent', version: '1.2.3' });
    assert.deepEqual(r.init?.authMethods.map((m) => [m.id, m.type]), [['login', 'agent'], ['tl', 'terminal']]);
    assert.deepEqual(r.models?.map((m) => m.id), ['m-small', 'm-big']);
    assert.deepEqual(r.modes?.map((m) => m.id), ['default', 'plan']);
    assert.equal(sent(log(), 'session/prompt').length, 0);
    assert.equal(sent(log(), 'initialize')[0].params.clientCapabilities.auth.terminal, true);
  });

  it('reports logged out, auth/status, not found, not ACP and early exit', async () => {
    assert.equal((await probe({ auth: '32000' }).p).auth, 'required');
    assert.equal((await probe({ authStatus: 'unauthenticated' }, false).p).auth, 'required');
    assert.equal((await probe({ authStatus: 'authenticated' }, false).p).auth, 'ok');
    const nf = await acpProbe({ exe: join(tempDir(), 'missing-agent'), args: [], cwd: tempDir() }, { session: false, terminalAuth: false });
    assert.equal(nf.ok, false);
    setAcpLimits({ init: 500 });
    try {
      assert.equal((await probe({ notAcp: true }).p).error, 'not-acp');
    } finally { setAcpLimits(DEFAULTS); }
    const ex = await probe({ exitAtStart: 4 }).p;
    assert.equal(ex.error, 'exited');
    assert.match(ex.detail!, /cannot start/);
  });
});
