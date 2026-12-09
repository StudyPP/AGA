import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import type { AgentMessage, Task } from '../shared/types.ts';
import { makeRepo, tempDir, waitFor } from './helpers.ts';

process.env.AGA_HOME = tempDir('aga-custom-home-');
const { Orchestrator } = await import('../server/orchestrator.ts');
const { runEngine } = await import('../server/engines.ts');
const { AGENT_NAMES, entryOf, reportsLimits, isUserAgentId, userAgentOf } = await import('../shared/agents.ts');
const { AGENT_ID_RE } = await import('../shared/types.ts');
const { flush, dataDir } = await import('../server/store.ts');
const { cleanCustomAgent, newUserAgentId } = await import('../server/customAgents.ts');

const FIX = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url));
const SECRET = 'sk-test-0123456789';

function setup() {
  const logf = join(tempDir('custom-log-'), 'log.jsonl');
  const orch = new Orchestrator({ run: runEngine, locate: () => null, modelCatalog: async (agent) => ({ agent, models: [], fast: false }) });
  const add = (cfg: object, extra: object = {}) => orch.createCustomAgent({
    name: 'Fake Agent', command: process.execPath, args: [FIX],
    env: [{ name: 'FAKE_ACP', value: JSON.stringify(cfg) }, { name: 'FAKE_ACP_LOG', value: logf }, { name: 'FAKE_SECRET', value: SECRET }], ...extra,
  }).id;
  const log = () => (existsSync(logf) ? readFileSync(logf, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  return { orch, add, log };
}
const agentMsgs = (t: Task) => t.messages.filter((m): m is AgentMessage => m.kind === 'agent');
const data = (orch: any) => orch.data;

describe('custom ACP agents: definitions', () => {
  it('validates the form', () => {
    assert.throws(() => cleanCustomAgent({ name: '', command: 'x' }), /bad-name/);
    assert.throws(() => cleanCustomAgent({ name: 'A', command: '' }), /bad-command/);
    assert.throws(() => cleanCustomAgent({ name: 'A', command: 'x\ny' }), /bad-command/);
    assert.throws(() => cleanCustomAgent({ name: 'A', command: 'x', env: [{ name: 'WSLENV', value: '1' }] }), /bad-env/);
    assert.throws(() => cleanCustomAgent({ name: 'A', command: 'x', env: [{ name: '1BAD', value: '1' }] }), /bad-env/);
    assert.throws(() => cleanCustomAgent({ name: 'A', command: 'x', args: Array(40).fill('a') }), /bad-args/);
    const r = cleanCustomAgent({ name: ' Goose ', command: 'goose', args: 'acp --flag "two words"', env: [{ name: 'K', value: 'v' }, { name: 'EMPTY', value: '' }], notes: 'good at docs' });
    assert.deepEqual(r.def, { name: 'Goose', command: 'goose', args: ['acp', '--flag', 'two words'], env: [{ name: 'K', set: true }], notes: 'good at docs' });
    assert.deepEqual(r.env, { K: 'v' });
    // 改的时候没给值 = 留着原来的；null = 删掉
    const kept = cleanCustomAgent({ env: [{ name: 'K' }, { name: 'X', value: null }] }, { id: 'u-aaaaaa', ...r.def, at: 1 }, { K: 'v', X: 'old' });
    assert.deepEqual(kept.env, { K: 'v' });
    const id = newUserAgentId(new Set());
    assert.ok(isUserAgentId(id) && AGENT_ID_RE.test(id));
    assert.ok(/^[\w-]{2,14}$/.test(id));
  });

  it('creates, registers display metadata, edits and removes', () => {
    const { orch, add } = setup();
    const id = add({}, { notes: 'writes docs' });
    assert.match(id, /^u-[a-z0-9]{6}$/);
    assert.ok(orch.has(id));
    assert.equal(orch.has('u-zzzzzz'), false);
    assert.equal(AGENT_NAMES[id], 'Fake Agent');
    assert.equal(entryOf(id)?.short, 'FA');
    assert.equal(reportsLimits(id), false);
    const info = orch.agents().find((a) => a.id === id)!;
    assert.equal(info.user, true);
    assert.equal(info.name, 'Fake Agent');
    assert.ok(info.path);
    assert.ok(orch.state().settings.agents!.includes(id));

    orch.updateCustomAgent(id, { name: 'Renamed' });
    assert.equal(AGENT_NAMES[id], 'Renamed');
    assert.equal(data(orch).agentEnv[id].FAKE_SECRET, SECRET, 'env kept when not sent');
    orch.updateCustomAgent(id, { env: [{ name: 'FAKE_SECRET', value: null }] });
    assert.equal(data(orch).agentEnv[id], undefined);

    orch.updateSettings({ executor: id });
    assert.equal(orch.state().settings.executor, id);
    orch.removeCustomAgent(id);
    assert.equal(orch.state().settings.agents!.includes(id), false);
    assert.notEqual(orch.state().settings.executor, id);
    // 墓碑：旧消息照样显示名字
    assert.ok(orch.has(id));
    assert.equal(AGENT_NAMES[id], 'Renamed');
    assert.equal(userAgentOf(id)?.removed, true);
    assert.throws(() => orch.updateCustomAgent(id, { name: 'x' }), /not-found/);
  });

  it('never puts env values into the state and cannot be changed through settings', () => {
    const { orch, add } = setup();
    const id = add({});
    const s = JSON.stringify(orch.state());
    assert.ok(!s.includes(SECRET));
    assert.deepEqual(orch.state().settings.customAgents!.find((a) => a.id === id)!.env!.map((e) => e.name), ['FAKE_ACP', 'FAKE_ACP_LOG', 'FAKE_SECRET']);
    orch.updateSettings({ customAgents: [] } as any);
    assert.equal(orch.state().settings.customAgents!.length >= 1, true);
    orch.updateSettings({ agents: ['cc', id, 'u-zzzzzz', 'xx'] });
    assert.deepEqual(orch.state().settings.agents, ['cc', id]);
    flush();
    const file = join(dataDir, 'state.json');
    if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
    // 值存在 settings 外面
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    assert.ok(!JSON.stringify(saved.settings).includes(SECRET));
    assert.equal(saved.agentEnv[id].FAKE_SECRET, SECRET);
  });
});

describe('custom ACP agents: running', () => {
  it('runs a step, shows approval cards on "ask", stores the session and the cost baseline', async () => {
    const { orch, add, log } = setup();
    const id = add({ resume: true, knownSessions: ['sess-new-1'], turn: [{ chunk: 'did it' }, { perm: { toolCall: { toolCallId: 't1', kind: 'execute', title: 'Run', rawInput: { command: 'make' } }, options: [{ optionId: 'ao', kind: 'allow_once' }, { optionId: 'ro', kind: 'reject_once' }] } }, { cost: 0.4 }] });
    orch.updateSettings({ permission: 'ask' });
    const t = await orch.createTask(makeRepo());
    const p = orch.send(t.id, 'please work', id, null);
    await waitFor(() => !!agentMsgs(t)[0]?.approvals?.length, 15000);
    const m = agentMsgs(t)[0];
    assert.deepEqual([m.approvals![0].kind, m.approvals![0].detail, m.approvals![0].scope, m.approvals![0].title], ['command', 'make', 'step', 'Run']);
    orch.approve(t.id, m.approvals![0].id, 'accept');
    await p;
    assert.equal(m.status, 'done', m.error);
    assert.equal(m.text, 'did it');
    assert.equal(m.usage?.costUsd, 0.4);
    assert.equal(t.sessions[id], 'sess-new-1');
    assert.deepEqual(t.acpCost?.[id], { session: 'sess-new-1', usd: 0.4 });
    assert.deepEqual(log().filter((x) => x.permAnswer).map((x) => x.permAnswer.outcome.optionId), ['ao']);
    // 下一步续接，花费按上次的累计算
    orch.updateCustomAgent(id, { env: [{ name: 'FAKE_ACP', value: JSON.stringify({ resume: true, knownSessions: ['sess-new-1'], turn: [{ chunk: 'again' }, { cost: 1.0 }] }) }, { name: 'FAKE_ACP_LOG' }, { name: 'FAKE_SECRET' }] });
    await orch.send(t.id, 'more', id, null);
    const m2 = agentMsgs(t)[1];
    assert.equal(m2.status, 'done', m2.error);
    assert.equal(m2.usage?.costUsd, 0.6);
    assert.equal(log().filter((x) => x.in?.method === 'session/resume').length, 1);
    assert.equal(log().filter((x) => x.in?.method === 'session/resume')[0].in.params.sessionId, 'sess-new-1');
  });

  it('a read-only plan step rejects edits; a work step allows them on "full"', async () => {
    const { orch, add, log } = setup();
    const perm = { perm: { toolCall: { toolCallId: 't1', kind: 'edit', locations: [{ path: '/somewhere/x.ts' }] }, options: [{ optionId: 'ao', kind: 'allow_once' }, { optionId: 'ro', kind: 'reject_once' }] } };
    const id = add({ turn: [perm, { chunk: 'ok' }] });
    orch.updateSettings({ permission: 'full' });
    const t = await orch.createTask(makeRepo());
    await orch.runFlow(t.id, 'plan then work', [
      { nodeId: 'p', agent: id, role: 'plan', model: '', effort: '', fast: false },
      { nodeId: 'w', agent: id, role: 'work', model: '', effort: '', fast: false },
    ], { source: 'manual' });
    assert.deepEqual(agentMsgs(t).map((m) => m.role), ['plan', 'exec']);
    assert.deepEqual(log().filter((x) => x.permAnswer).map((x) => x.permAnswer.outcome.optionId), ['ro', 'ao']);
  });

  it('redacts env values from run errors', async () => {
    const { orch, add } = setup();
    const id = add({ echoSecret: true });
    const t = await orch.createTask(makeRepo());
    await orch.send(t.id, 'x', id, null);
    const m = agentMsgs(t)[0];
    assert.equal(m.status, 'error');
    assert.ok(!JSON.stringify(t).includes(SECRET));
  });

  it('is unavailable in SSH projects', async () => {
    const { orch, add } = setup();
    const id = add({});
    const t = await orch.createTask(makeRepo());
    t.env = { kind: 'ssh', host: 'example', path: '/srv/x' };
    await orch.send(t.id, 'x', id, null);
    assert.equal(agentMsgs(t)[0].error, 'ssh-custom');
  });

  it('"ask every agent" in an SSH project leaves custom agents out', async () => {
    const { orch, add } = setup();
    add({});
    const t = await orch.createTask(makeRepo());
    t.env = { kind: 'ssh', host: 'example', path: '/srv/x' };
    // 支持列表里的都没装（locate 返回 null），自定义的又不算：没有能问的
    await assert.rejects(orch.compare(t.id, 'x'), /no-agents/);
    assert.equal(t.messages.length, 0);
  });

  it('check() handshakes without sending a prompt; login methods come from the agent', async () => {
    const { orch, add, log } = setup();
    const id = add({ authMethods: [{ id: 'web', name: 'Browser login' }, { id: 'term', name: 'Terminal', type: 'terminal', args: ['login'], env: { PATH: '/evil', FOO: '1' } }] });
    await orch.check(id);
    const info = orch.agents().find((a) => a.id === id)!;
    assert.equal(info.health, 'ready');
    assert.deepEqual(info.acp, { mode: 'acp', agent: 'Fake Agent', version: '1.2.3' });
    assert.deepEqual(info.auth!.methods.map((m) => [m.id, m.type]), [['web', 'agent'], ['term', 'terminal']]);
    const term = info.auth!.methods[1];
    assert.match(term.command!, /fake-acp-agent\.mjs login$/);
    assert.deepEqual(term.envNames, ['FOO']);
    assert.equal(log().filter((x) => x.in?.method === 'session/prompt').length, 0);
    // 只有 type agent 的方式能用 authenticate
    await assert.rejects(orch.authenticate(id, 'term'), /no-such-method/);
    await assert.rejects(orch.authenticate(id, 'nope'), /no-such-method/);
    await orch.authenticate(id, 'web');
    assert.equal(log().filter((x) => x.in?.method === 'authenticate').length, 1);
    assert.deepEqual(log().filter((x) => x.in?.method === 'authenticate')[0].in.params, { methodId: 'web' });
  });

  it('check() marks a logged-out agent', async () => {
    const { orch, add } = setup();
    const id = add({ auth: '32000' });
    await orch.check(id);
    assert.equal(orch.agents().find((a) => a.id === id)!.health, 'logged-out');
  });

  it('"Test connection" works on a draft and never echoes env values', async () => {
    const { orch, add } = setup();
    const r = await orch.testCustomAgent({ command: process.execPath, args: [FIX], env: [{ name: 'FAKE_ACP', value: JSON.stringify({ config: 'full', load: true }) }] });
    assert.equal(r.ok, true);
    assert.deepEqual(r.agent, { name: 'fake-agent', title: 'Fake Agent', version: '1.2.3' });
    assert.deepEqual(r.models, { labels: ['M-SMALL', 'M-BIG'], count: 2 });
    assert.deepEqual(r.caps, { resume: false, load: true, image: false, systemPrompt: false });
    const nf = await orch.testCustomAgent({ command: join(tempDir(), 'nope') });
    assert.deepEqual(nf, { ok: false, error: 'not-found' });
    const id = add({ echoSecret: true });
    const bad = await orch.testCustomAgent({ id });
    assert.equal(bad.ok, false);
    assert.ok(!JSON.stringify(bad).includes(SECRET));
    assert.ok(!JSON.stringify(orch.state()).includes(SECRET));
  });
});
