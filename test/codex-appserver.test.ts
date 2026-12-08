import assert from 'node:assert/strict';
import { chmodSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, it } from 'node:test';
import { codexPolicy } from '../server/codex-appserver.ts';
import { runEngine, type EngineEvent } from '../server/engines.ts';
import { tempDir } from './helpers.ts';

const FAKE = fileURLToPath(new URL('./fixtures/fake-codex-appserver.mjs', import.meta.url));
chmodSync(FAKE, 0o755);

describe('Codex permission levels', () => {
  it('maps read-only and the three permission levels onto sandbox and approval policy', () => {
    assert.deepEqual(codexPolicy(false, 'full'), { sandbox: 'read-only', approvalPolicy: 'never', approvalsReviewer: undefined });
    assert.deepEqual(codexPolicy(true, 'ask'), { sandbox: 'workspace-write', approvalPolicy: 'on-request', approvalsReviewer: 'user' });
    assert.deepEqual(codexPolicy(true, 'auto'), { sandbox: 'workspace-write', approvalPolicy: 'on-request', approvalsReviewer: 'auto_review' });
    assert.deepEqual(codexPolicy(true, 'full'), { sandbox: 'danger-full-access', approvalPolicy: 'never', approvalsReviewer: undefined });
  });
});

describe('Codex through app-server', () => {
  afterEach(() => { delete process.env.FAKE_SCENARIO; });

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
    }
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
    assert.equal(r.subUsage, undefined);
  });
});
