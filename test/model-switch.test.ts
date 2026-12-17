import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { modelSwitches, planFlow } from '../shared/modelSwitch.ts';
import type { AgentMessage, FlowMessage, FlowStep, Message, Settings, Task } from '../shared/types.ts';
import { tempDir } from './helpers.ts';

let n = 0;
const msg = (agent: AgentMessage['agent'], model?: string, extra: Partial<AgentMessage> = {}): AgentMessage => ({
  kind: 'agent', id: `m${n++}`, at: n, agent, role: 'exec', status: 'done', text: 'ok', tools: [], warnings: [],
  ...(model ? { model } : {}), ...extra,
});
const task = (sessions: Task['sessions'], messages: Message[]) => ({ sessions, messages });
const step = (agent: FlowStep['agent'], role: FlowStep['role'], model = '', group?: number): FlowStep =>
  ({ nodeId: `${agent}${n++}`, agent, role, model, effort: '', fast: false, ...(group != null ? { group } : {}) });

describe('modelSwitches', () => {
  it('warns when a resumed session gets another model', () => {
    const t = task({ cc: 's1' }, [msg('cc', 'opus')]);
    assert.deepEqual(modelSwitches(t, [{ agent: 'cc', model: 'sonnet' }], {}), [{ agent: 'cc', from: 'opus', to: 'sonnet' }]);
    assert.deepEqual(modelSwitches(t, [{ agent: 'cc', model: 'opus' }], {}), []);
  });

  it('resolves Default through the agent default and stays quiet when it cannot', () => {
    const t = task({ cc: 's1' }, [msg('cc')]);
    assert.deepEqual(modelSwitches(t, [{ agent: 'cc', model: 'opus' }], { cc: 'opus' }), []);
    assert.deepEqual(modelSwitches(t, [{ agent: 'cc', model: 'sonnet' }], { cc: 'opus' }), [{ agent: 'cc', from: 'opus', to: 'sonnet' }]);
    assert.deepEqual(modelSwitches(t, [{ agent: 'cc', model: 'sonnet' }], {}), [], 'default unknown');
    const t2 = task({ cc: 's1' }, [msg('cc', 'sonnet')]);
    assert.deepEqual(modelSwitches(t2, [{ agent: 'cc' }], {}), [], 'planned default unknown');
    assert.deepEqual(modelSwitches(t2, [{ agent: 'cc' }], { cc: 'opus' }), [{ agent: 'cc', from: 'sonnet', to: 'opus' }]);
  });

  it('ignores summaries: they run in a fresh session, often with another model', () => {
    const t = task({ cc: 's1' }, [msg('cc', 'opus'), msg('cc', 'haiku', { role: 'summary' }), msg('cc', 'haiku', { role: 'summary', step: 2, flowId: 'f' })]);
    assert.deepEqual(modelSwitches(t, [{ agent: 'cc', model: 'opus' }], {}), []);
    // 流程里的总结一步开新会话：换模型也不提醒
    const planned = planFlow([{ ...step('cc', 'work', 'opus') }, { ...step('cc', 'review', 'haiku'), kind: 'summary' }], { isolate: true });
    assert.equal(planned[1].fresh, true);
    assert.deepEqual(modelSwitches(t, planned, {}), []);
  });

  it('only agents with a session start with a model', () => {
    const t = task({}, [msg('cc', 'opus')]);
    assert.deepEqual(modelSwitches(t, [{ agent: 'cc', model: 'sonnet' }], {}), []);
    assert.deepEqual(modelSwitches(null, [{ agent: 'cc', model: 'sonnet' }], {}), []);
  });

  it('uses the last message that ran in the shared session', () => {
    const t = task({ cc: 's1' }, [
      msg('cc', 'opus'), msg('cx', 'gpt-5'),
      msg('cc', 'haiku', { branch: { index: 1, of: 2 } }),
      msg('cc', 'sonnet', { status: 'error', text: '', error: 'missing' }),
    ]);
    assert.deepEqual(modelSwitches(t, [{ agent: 'cc', model: 'opus' }], {}), []);
    assert.deepEqual(modelSwitches(t, [{ agent: 'cc', model: 'haiku' }], {}), [{ agent: 'cc', from: 'opus', to: 'haiku' }]);
  });

  it('skips a parallel stage duplicate (it ran fresh)', () => {
    const steps = [step('cc', 'plan', 'opus', 0), step('cc', 'plan', 'haiku', 0)];
    const f: FlowMessage = { kind: 'flow', id: 'f1', at: 1, steps, maxLoops: 1, source: 'manual' };
    const t = task({ cc: 's1' }, [f, msg('cc', 'opus', { flowId: 'f1', step: 0 }), msg('cc', 'haiku', { flowId: 'f1', step: 1 })]);
    assert.deepEqual(modelSwitches(t, [{ agent: 'cc', model: 'opus' }], {}), []);
  });

  it('a sequential builder stage (no branch messages) all ran in the shared session', () => {
    const steps = [step('cc', 'work', 'opus', 0), step('cc', 'work', 'sonnet', 0)];
    const f: FlowMessage = { kind: 'flow', id: 'f2', at: 1, steps, maxLoops: 1, source: 'manual' };
    const t = task({ cc: 's1' }, [f, msg('cc', 'opus', { flowId: 'f2', step: 0 }), msg('cc', 'sonnet', { flowId: 'f2', step: 1 })]);
    assert.deepEqual(modelSwitches(t, [{ agent: 'cc', model: 'sonnet' }], {}), []);
    assert.deepEqual(modelSwitches(t, [{ agent: 'cc', model: 'opus' }], {}), [{ agent: 'cc', from: 'sonnet', to: 'opus' }]);
  });

  it('walks the plan: a flow that alternates models warns even on a new task', () => {
    const plan = [{ agent: 'cc', model: 'opus', step: 0 }, { agent: 'cc', model: 'sonnet', step: 1 }, { agent: 'cc', model: 'opus', step: 2 },
      { agent: 'cc', model: 'sonnet', step: 3 }] as const;
    assert.deepEqual(modelSwitches(task({}, []), [...plan], {}), [
      { agent: 'cc', from: 'opus', to: 'sonnet', step: 1 },
      { agent: 'cc', from: 'sonnet', to: 'opus', step: 2 },
    ]);
  });

  it('fresh steps neither warn nor change the session model', () => {
    const t = task({ cc: 's1' }, [msg('cc', 'opus')]);
    assert.deepEqual(modelSwitches(t, [{ agent: 'cc', model: 'haiku', fresh: true }, { agent: 'cc', model: 'opus' }], {}), []);
  });
});

describe('planFlow', () => {
  it('fills in the chosen model and marks parallel duplicates fresh', () => {
    const steps = [step('cc', 'plan'), step('cc', 'review', '', 1), step('cc', 'review', 'haiku', 1), step('cx', 'review', '', 1)];
    const p = planFlow(steps, { isolate: true, model: (a) => (a === 'cc' ? 'opus' : undefined) });
    assert.deepEqual(p, [
      { agent: 'cc', model: 'opus', step: 0 },
      { agent: 'cc', model: 'opus', step: 1 },
      { agent: 'cc', model: 'haiku', step: 2, fresh: true },
      { agent: 'cx', model: undefined, step: 3 },
    ]);
  });

  it('two or more builders run fresh only when they can be isolated', () => {
    const steps = [step('cc', 'work', 'opus', 0), step('cx', 'work', '', 0)];
    assert.deepEqual(planFlow(steps, { isolate: true }).map((x) => !!x.fresh), [true, true]);
    assert.deepEqual(planFlow(steps, { isolate: false }).map((x) => !!x.fresh), [false, false]);
  });

  it('builders that cannot be isolated run one after another in the same session (no fresh duplicates)', () => {
    const steps = [step('cc', 'work', 'opus', 0), step('cc', 'work', 'sonnet', 0)];
    assert.deepEqual(planFlow(steps, { isolate: false }).map((x) => !!x.fresh), [false, false]);
    assert.deepEqual(modelSwitches(task({}, []), planFlow(steps, { isolate: false }), {}).map((x) => `${x.from}>${x.to}`), ['opus>sonnet']);
    assert.deepEqual(planFlow(steps, { isolate: true }).map((x) => !!x.fresh), [true, true]);
  });
});

describe('warnModelSwitch setting', () => {
  it('the server accepts only booleans', async () => {
    process.env.AGA_HOME = tempDir('aga-home-');
    const { applyMoreSettings } = await import('../server/orchestrator.ts');
    const s = { warnModelSwitch: undefined } as Partial<Settings> as Settings;
    applyMoreSettings(s, { warnModelSwitch: false }, new Set());
    assert.equal(s.warnModelSwitch, false);
    applyMoreSettings(s, { warnModelSwitch: 'yes' }, new Set());
    assert.equal(s.warnModelSwitch, false);
    applyMoreSettings(s, { warnModelSwitch: true }, new Set());
    assert.equal(s.warnModelSwitch, true);
  });
});
