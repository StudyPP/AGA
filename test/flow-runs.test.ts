import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AgentMessage, FlowMessage, FlowStep, Message, Task, UserMessage } from '../shared/types.ts';
import { flowRuns } from '../web/src/flowRuns.ts';

let n = 0;
const step = (role: FlowStep['role'], o: Partial<FlowStep> = {}): FlowStep => ({ nodeId: `n${n++}`, agent: 'cc', role, model: '', effort: '', fast: false, ...o });
const flow = (id: string, steps: FlowStep[], o: Partial<FlowMessage> = {}): FlowMessage => ({ kind: 'flow', id, at: n++, steps, maxLoops: 2, source: 'manual', ...o });
const agent = (id: string, o: Partial<AgentMessage> = {}): AgentMessage =>
  ({ kind: 'agent', id, at: n++, agent: 'cc', role: 'exec', status: 'done', text: '', tools: [], warnings: [], ...o });
const user = (text: string): UserMessage => ({ kind: 'user', id: `u${n++}`, at: n, text });
const task = (messages: Message[], o: Partial<Task> = {}): Task =>
  ({ id: 't', title: '', cwd: '/p', agentCwd: '/p', createdAt: 0, updatedAt: 0, sessions: {}, messages, ...o });
const ids = (ms: AgentMessage[] | undefined) => (ms ?? []).map((m) => m.id);

describe('flowRuns: cycles', () => {
  it('two stamped cycles with different flows get their own messages', () => {
    const f1 = flow('f1', [step('work'), step('review')], { live: false, name: 'A' });
    const f2 = flow('f2', [step('plan'), step('work'), step('review')], { live: true, name: 'B' });
    const runs = flowRuns(task([
      user('go'), f1, agent('a0', { flowId: 'f1', step: 0 }), agent('a1', { flowId: 'f1', step: 1, role: 'review' }),
      user('again'), f2, agent('b0', { flowId: 'f2', step: 0, role: 'plan' }), agent('b1', { flowId: 'f2', step: 1, status: 'running' }),
    ]));
    assert.equal(runs.length, 2);
    assert.deepEqual(runs.map((r) => r.cycle), [0, 1]);
    assert.deepEqual(runs.map((r) => r.flow.name), ['A', 'B']);
    assert.deepEqual(ids(runs[0].msgs[0]), ['a0']);
    assert.deepEqual(ids(runs[0].msgs[1]), ['a1']);
    assert.deepEqual([...runs[0].mine.keys()], ['a0', 'a1']);
    assert.deepEqual(runs[0].status, { 0: 'done', 1: 'done' });
    assert.notEqual(runs[0].end, null);
    assert.deepEqual([...runs[1].mine.entries()], [['b0', 0], ['b1', 1]]);
    assert.deepEqual(runs[1].status, { 0: 'done', 1: 'running', 2: 'pending' });
    assert.equal(runs[1].end, null);
  });

  it('flows without steps are not cycles but still end the cycle before them', () => {
    const f1 = flow('f1', [step('work')], { live: false });
    const runs = flowRuns(task([f1, agent('a0', { flowId: 'f1' }), flow('empty', []), agent('x', { flowId: 'f1' })]));
    assert.equal(runs.length, 1);
    assert.deepEqual([...runs[0].mine.keys()], ['a0']);
  });

  it('legacy unstamped run: messages by position until a stray user message', () => {
    const f = flow('f', [step('work'), step('review')]);
    const q = agent('a0', { step: 0, question: { question: '?', options: [], multi: false, answer: 'yes' } });
    const runs = flowRuns(task([
      user('go'), f, q, user('yes'), agent('a1', { step: 1, role: 'review' }),
      user('something else'), agent('later', { step: 0 }),
    ]));
    assert.equal(runs.length, 1);
    // 回答提问不算新的运行；之后的普通消息不算进来
    assert.deepEqual([...runs[0].mine.entries()], [['a0', 0], ['a1', 1]]);
    assert.deepEqual(runs[0].status, { 0: 'done', 1: 'done' });
    assert.notEqual(runs[0].end, null);
  });

  it('loop re-entry counts loops and resets later steps', () => {
    const f = flow('f', [step('plan'), step('work'), step('review', { loopTo: 1 }), step('work')], { live: true });
    const runs = flowRuns(task([
      f,
      agent('p', { flowId: 'f', step: 0, role: 'plan' }),
      agent('w1', { flowId: 'f', step: 1 }),
      agent('r1', { flowId: 'f', step: 2, role: 'review' }),
      agent('w2', { flowId: 'f', step: 1, status: 'running' }),
    ]));
    const r = runs[0];
    assert.equal(r.loops, 1);
    assert.deepEqual(r.loopsBy, { 2: 1 });
    assert.equal(r.lastLoop, 2);
    assert.deepEqual(ids(r.msgs[1]), ['w2']);
    assert.equal(r.msgs[2], undefined);
    assert.deepEqual(r.status, { 0: 'done', 1: 'running', 2: 'pending', 3: 'pending' });
    // 上一轮的消息还在对话里，也能对上第几步
    assert.equal(r.mine.get('w1'), 1);
    assert.equal(r.mine.get('r1'), 2);
  });

  it('re-entering a parallel stage reuses the other members\' previous results', () => {
    const f = flow('f', [step('work', { group: 0 }), step('work', { group: 0, agent: 'cx' }), step('review', { loopTo: 0 })], { live: true });
    const r = flowRuns(task([
      f,
      agent('a', { flowId: 'f', step: 0 }), agent('b', { flowId: 'f', step: 1, agent: 'cx' }),
      agent('r', { flowId: 'f', step: 2, role: 'review' }),
      agent('a2', { flowId: 'f', step: 0, status: 'running' }),
    ]))[0];
    assert.equal(r.loops, 1);
    assert.deepEqual(r.status, { 0: 'running', 1: 'done', 2: 'pending' });
  });

  it('a non-flow agent run after a flow no longer hides the cycle', () => {
    const f = flow('f', [step('work'), step('review')], { live: false });
    const runs = flowRuns(task([
      f, agent('a0', { flowId: 'f', step: 0 }), agent('a1', { flowId: 'f', step: 1, role: 'review' }),
      user('quick fix'), agent('x', { flowId: 'other' }), agent('y', { flowId: 'other', role: 'review' }),
    ]));
    assert.equal(runs.length, 1);
    assert.deepEqual([...runs[0].mine.keys()], ['a0', 'a1']);
    assert.notEqual(runs[0].end, null);
    // 旧数据也一样
    const legacy = flowRuns(task([flow('g', [step('work'), step('review')]), agent('a0', { step: 0 }), user('more'), agent('z', { step: 0 })]));
    assert.equal(legacy.length, 1);
    assert.deepEqual([...legacy[0].mine.keys()], ['a0']);
  });

  it('compare messages are skipped', () => {
    const f = flow('f', [step('work')], { live: false });
    const r = flowRuns(task([f, agent('c', { flowId: 'f', compareId: 'k' }), agent('a', { flowId: 'f' })]))[0];
    assert.deepEqual([...r.mine.keys()], ['a']);
  });

  it('waiting step via task.paused belongs to its own cycle only', () => {
    const f1 = flow('f1', [step('work')], { live: false });
    const f2 = flow('f2', [step('plan'), step('work')], { live: false });
    const q = agent('q', { flowId: 'f2', step: 0, role: 'plan', question: { question: '?', options: [], multi: false } });
    const runs = flowRuns(task([f1, agent('a', { flowId: 'f1' }), f2, q], {
      paused: { messageId: 'q', steps: f2.steps, index: 0, text: '', maxLoops: 2, loops: 0, flowId: 'f2' },
    }));
    assert.equal(runs[0].waiting, null);
    assert.equal(runs[1].waiting, 0);
    assert.equal(runs[1].status[0], 'waiting');
    assert.equal(runs[1].status[1], 'pending');
  });
});

describe('flowRuns: models a step ran with', () => {
  it('records the last recorded model per step; steps that have not run (or ran without one) have none', () => {
    const f = flow('f', [step('work', { agent: 'cx' }), step('review'), step('work')], { live: true });
    const runs = flowRuns(task([
      user('go'), f,
      agent('a0', { flowId: 'f', step: 0, agent: 'cx', model: 'gpt-6.2-sol' }),
      agent('a0b', { flowId: 'f', step: 0, agent: 'cx', model: 'gpt-6.2-astra' }),
      agent('a1', { flowId: 'f', step: 1, role: 'review', status: 'running' }),
    ]));
    assert.deepEqual(runs[0].ran, { 0: 'gpt-6.2-astra' });
  });

  it('a loop back clears the models of the steps that will run again', () => {
    const f = flow('f', [step('work'), step('review', { loopTo: 0 })], { live: true });
    const runs = flowRuns(task([
      user('go'), f,
      agent('a0', { flowId: 'f', step: 0, model: 'opus' }),
      agent('r0', { flowId: 'f', step: 1, role: 'review', model: 'sonnet' }),
      agent('a1', { flowId: 'f', step: 0, model: 'haiku', status: 'running' }),
    ]));
    assert.deepEqual(runs[0].ran, { 0: 'haiku' });
  });
});
