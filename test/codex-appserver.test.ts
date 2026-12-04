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
});
