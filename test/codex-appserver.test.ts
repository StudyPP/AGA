import assert from 'node:assert/strict';
import { chmodSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, it } from 'node:test';
import { AgentMapFold, type NodeEvent } from '../server/agentmap.ts';
import { codexPolicy } from '../server/codex-appserver.ts';
import { runEngine, type EngineEvent } from '../server/engines.ts';
import { tempDir } from './helpers.ts';

const FAKE = fileURLToPath(new URL('./fixtures/fake-codex-appserver.mjs', import.meta.url));
const RECORDING = fileURLToPath(new URL('./fixtures/codex-subagent.jsonl', import.meta.url));
chmodSync(FAKE, 0o755);

const isNode = (e: EngineEvent): e is NodeEvent => e.kind === 'node' || e.kind === 'node-tool' || e.kind === 'node-text';
/** 把一次运行的 node 事件合成地图（和 Orchestrator 一样），结束时还开着的算停下了 */
function mapOf(events: EngineEvent[]) {
  const fold = new AgentMapFold('m1');
  for (const e of events) if (isNode(e)) fold.apply(e, 5000);
  fold.finish(9000);
  return fold;
}

describe('Codex permission levels', () => {
  it('maps read-only and the three permission levels onto sandbox and approval policy', () => {
    assert.deepEqual(codexPolicy(false, 'full'), { sandbox: 'read-only', approvalPolicy: 'never', approvalsReviewer: undefined });
    assert.deepEqual(codexPolicy(true, 'ask'), { sandbox: 'workspace-write', approvalPolicy: 'on-request', approvalsReviewer: 'user' });
    assert.deepEqual(codexPolicy(true, 'auto'), { sandbox: 'workspace-write', approvalPolicy: 'on-request', approvalsReviewer: 'auto_review' });
    assert.deepEqual(codexPolicy(true, 'full'), { sandbox: 'danger-full-access', approvalPolicy: 'never', approvalsReviewer: undefined });
  });
});

describe('Codex through app-server', () => {
  afterEach(() => { delete process.env.FAKE_SCENARIO; delete process.env.FAKE_REPLAY; });

  const run = (extra: Partial<Parameters<typeof runEngine>[2]> = {}) => {
    const events: EngineEvent[] = [];
    const h = runEngine('cx', 'hello', { cwd: tempDir(), write: true, exe: FAKE, onEvent: (e) => events.push(e), ...extra });
    return { h, events };
  };

  it('streams the answer, reports tools and returns the thread id', async () => {
    const { h, events } = run();
    const r = await h.done;
    assert.equal(r.ok, true);
    assert.equal(r.session, 'thread-1');
    assert.equal(r.text, 'echo: hello\n\ndone');
    assert.ok(events.some((e) => e.kind === 'tool' && e.detail === 'ls'));
  });

  it('asks AGA for approval and passes the decision back', async () => {
    process.env.FAKE_SCENARIO = 'approval';
    const asked: unknown[] = [];
    const { h } = run({ onApproval: async (req) => { asked.push(req); return 'acceptForSession'; } });
    const r = await h.done;
    assert.deepEqual(asked, [{ kind: 'command', detail: 'rm -rf build', reason: 'outside workspace' }]);
    assert.match(r.text, /decision=acceptForSession/);
  });

  it('declines when nobody can answer the approval', async () => {
    process.env.FAKE_SCENARIO = 'approval';
    const r = await run().h.done;
    assert.match(r.text, /decision=decline/);
  });

  it('reports a failed turn', async () => {
    process.env.FAKE_SCENARIO = 'fail';
    const r = await run().h.done;
    assert.equal(r.ok, false);
    assert.match(r.error!, /model overloaded/);
  });

  it('interrupts the turn when stopped', async () => {
    process.env.FAKE_SCENARIO = 'hang';
    const { h, events } = run();
    const start = Date.now();
    while (!events.some((e) => e.kind === 'text') && Date.now() - start < 5000) await new Promise((r) => setTimeout(r, 10));
    h.stop();
    const r = await h.done;
    assert.equal(r.error, 'stopped');
  });

  it('keeps a subagent thread out of the step: text, tools, warnings, session and usage stay the main thread\'s', async () => {
    for (const scenario of ['subagent', 'subagent-started']) {
      process.env.FAKE_SCENARIO = scenario;
      const { h, events } = run();
      const r = await h.done;
      assert.equal(r.ok, true, scenario);
      assert.equal(r.session, 'thread-1', scenario);
      assert.equal(r.text, 'echo: hello | main done', scenario);
      assert.ok(!events.some((e) => e.kind === 'tool' && e.detail === 'pytest'), `${scenario}: no child tool`);
      assert.ok(!events.some((e) => e.kind === 'warn'), `${scenario}: no child warning`);
      const sessions = events.flatMap((e) => (e.kind === 'session' ? [e.id] : []));
      assert.ok(sessions.length > 0 && sessions.every((id) => id === 'thread-1'), `${scenario}: session never flips`);
      assert.deepEqual(r.usage, { inputTokens: 5, cachedTokens: 2, outputTokens: 5 }, scenario);
      assert.deepEqual(r.subUsage, { inputTokens: 6, cachedTokens: 4, outputTokens: 999 }, scenario);
      // agent 地图：主线程的 subAgentActivity 宣布了它，它的工具、文字、用量、结果进它的节点
      const map = mapOf(events);
      assert.deepEqual(map.nodes.map((n) => [n.parentId, n.kind, n.title, n.model, n.effort, n.status, n.startedAt, n.endedAt, n.durationMs, n.tokens, n.toolCount, n.lastTool]),
        [[null, 'agent', 'worker', 'gpt-fake', 'high', 'done', 1000, 2000, 4200, 1013, 1, 'shell']], scenario);
      const d = map.detail('n1')!;
      assert.deepEqual(d.tools, [{ name: 'shell', detail: 'pytest' }], scenario);
      assert.equal(d.text, 'child says hi', `${scenario}: deltas of one message join up`);
      assert.equal(d.result, 'child says hi', scenario);
      assert.equal(d.error, 'child oops', scenario);
      assert.equal(d.ref?.threadId, 'child-1', scenario);
    }
  });

  it('a thread nobody announced never becomes a node (Codex\'s own review threads)', async () => {
    process.env.FAKE_SCENARIO = 'unannounced';
    const { h, events } = run();
    const r = await h.done;
    assert.equal(r.ok, true);
    assert.equal(r.text, 'echo: hello | main done');
    assert.ok(!events.some(isNode), 'no node events');
    assert.deepEqual(r.subUsage, { inputTokens: 6, cachedTokens: 4, outputTokens: 999 }, 'its usage still counts');
  });

  it('keeps the events of a thread that is announced late and replays them', async () => {
    process.env.FAKE_SCENARIO = 'late-announce';
    const { h, events } = run();
    await h.done;
    const map = mapOf(events);
    assert.deepEqual(map.nodes.map((n) => [n.title, n.status, n.durationMs, n.tokens]), [['worker', 'done', 4200, 1013]]);
    assert.deepEqual(map.detail('n1')!.tools, [{ name: 'shell', detail: 'pytest' }]);
  });

  it('nests a subagent\'s own subagents and ignores its activity toward the main thread or its parent', async () => {
    process.env.FAKE_SCENARIO = 'nested';
    const { h, events } = run();
    const r = await h.done;
    assert.equal(r.ok, true);
    const map = mapOf(events);
    assert.deepEqual(map.nodes.map((n) => [n.id, n.parentId, n.title, n.status]), [['n1', null, 'worker', 'stopped'], ['n2', 'n1', 'helper', 'error']],
      'a failed turn stays failed after the completed activity; what is open when the step ends is stopped');
    assert.deepEqual(map.detail('n2')!.tools, [{ name: 'shell', detail: 'make' }]);
    assert.equal(map.detail('n2')!.error, 'helper broke');
  });

  it('also takes a thread_spawn thread/started and collabAgentToolCall as announcements', async () => {
    process.env.FAKE_SCENARIO = 'thread-spawn';
    let { h, events } = run();
    await h.done;
    let map = mapOf(events);
    assert.deepEqual(map.nodes.map((n) => [n.parentId, n.title, n.agentType, n.status, n.toolCount]), [[null, 'scout', 'explorer', 'done', 1]]);

    process.env.FAKE_SCENARIO = 'collab';
    ({ h, events } = run());
    await h.done;
    map = mapOf(events);
    assert.deepEqual(map.nodes.map((n) => [n.parentId, n.title, n.status, n.toolCount]), [[null, 'subagent', 'done', 1]]);
    assert.equal(map.detail('n1')!.prompt, 'look around');
    assert.equal(map.detail('n1')!.result, 'all good');
  });

  it('activity between siblings or about an unknown thread neither moves nor makes a node; a later turn adds to the duration', async () => {
    process.env.FAKE_SCENARIO = 'siblings';
    const { h, events } = run();
    const r = await h.done;
    assert.equal(r.ok, true);
    const map = mapOf(events);
    assert.deepEqual(map.nodes.map((n) => [n.id, n.parentId, n.title, n.status, n.durationMs]),
      [['n1', null, 'a', 'done', 10500], ['n2', null, 'b', 'done', 2000]]);
    assert.equal(map.nodes[0].endedAt, 60500, 'ends with its last turn');
    assert.equal(map.nodes[0].startedAt, 60000, 'its second turn moved the start');
    // 第二个回合开始时卡片回到运行中
    const fold = new AgentMapFold('m1');
    let back = false;
    for (const e of events) if (isNode(e)) { fold.apply(e, 0); if (e.kind === 'node' && e.patch?.startedAt === 60000) back = fold.nodes[0].status === 'running'; }
    assert.ok(back, 'running again during the second turn');
    assert.ok(!events.some((e) => isNode(e) && e.kind === 'node' && e.create?.parent != null), 'nothing is created under a sibling');
  });

  it('a retried error is not the subagent\'s error; one that is not retried fails it', async () => {
    process.env.FAKE_SCENARIO = 'child-errors';
    const { h, events } = run();
    await h.done;
    const map = mapOf(events);
    assert.deepEqual(map.nodes.map((n) => [n.title, n.status]), [['a', 'done'], ['b', 'error']]);
    assert.equal(map.detail('n1')!.error, undefined, 'Reconnecting... is not kept');
    assert.equal(map.detail('n2')!.error, 'stream disconnected');
  });

  it('replays a real recording: one subagent with its own tools, tokens and duration; the step keeps the main thread\'s', async () => {
    process.env.FAKE_REPLAY = RECORDING;
    const { h, events } = run();
    const r = await h.done;
    assert.equal(r.ok, true);
    assert.equal(r.session, 'thread-1');
    assert.equal(r.text, 'xxx\n\nxxx', 'only the main thread\'s two messages');
    assert.deepEqual(events.flatMap((e) => (e.kind === 'tool' ? [e.detail] : [])), ['cmd-2', 'cmd-6', 'cmd-8'], 'only the main thread\'s commands');
    // 子线程两次 tokenUsage 的 last 加起来
    assert.deepEqual(r.subUsage, { inputTokens: 35070 - 8704 + 35441 - 34944, cachedTokens: 8704 + 34944, outputTokens: 61 + 150 });
    const map = mapOf(events);
    assert.equal(map.nodes.length, 1);
    const [n] = map.nodes;
    assert.deepEqual([n.parentId, n.kind, n.title, n.model, n.effort, n.status, n.startedAt, n.durationMs, n.tokens, n.toolCount],
      [null, 'agent', 'agent-1', 'gpt-6.2-astra', 'medium', 'done', 1796716239508, 15185, 70722, 1]);
    assert.equal(n.endedAt, 1796716254000);
    const d = map.detail(n.id)!;
    assert.deepEqual(d.tools, [{ name: 'shell', detail: 'cmd-4' }]);
    assert.equal(d.result, 'x');
    assert.equal(d.text, 'xxx\n\nxxx');
    assert.equal(d.ref?.threadId, '01a254a2-1a58-7001-8516-c16eb5807982');
  });

  it('a finished subagent does not end the step; stopping interrupts the main turn', async () => {
    process.env.FAKE_SCENARIO = 'subagent-hang';
    const { h, events } = run();
    let settled = false;
    void h.done.then(() => { settled = true; });
    const start = Date.now();
    while (!events.some((e) => e.kind === 'text') && Date.now() - start < 5000) await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(settled, false, 'still running after the child turn completed');
    h.stop();
    const r = await h.done;
    assert.equal(r.error, 'stopped');
    assert.match(r.text, /interrupt=thread-1\/turn-1/);
  });

  it('shows Codex config warnings (summary and details)', async () => {
    process.env.FAKE_SCENARIO = 'config-warning';
    const { h, events } = run();
    await h.done;
    assert.ok(events.some((e) => e.kind === 'warn' && e.text === 'Unknown key `foo`: in config.toml'));
  });

  it('ignores Codex\'s own review thread', async () => {
    process.env.FAKE_SCENARIO = 'guardian';
    const { h, events } = run();
    const r = await h.done;
    assert.equal(r.ok, true);
    assert.equal(r.session, 'thread-1');
    assert.equal(r.text, 'echo: hello | main done');
    assert.ok(!events.some((e) => e.kind === 'warn'));
    assert.ok(!events.some(isNode), 'not a subagent on the map');
    assert.equal(r.subUsage, undefined);
  });
});
