import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AgentMessage, FlowMessage, FlowStep, Message, Task, UserMessage } from '../shared/types.ts';
import { flowRuns, runElapsed } from '../web/src/flowRuns.ts';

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
    // 回答提问不算新的运行；之后的普通消息不算进流程，自己是一次单个 agent 的运行
    assert.equal(runs.length, 2);
    assert.deepEqual([...runs[0].mine.entries()], [['a0', 0], ['a1', 1]]);
    assert.equal(runs[1].solo, true);
    assert.deepEqual([...runs[1].mine.keys()], ['later']);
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
    // 之后的“做 + 审”不算进流程，自己是下一次（单个 agent）
    assert.equal(runs.length, 2);
    assert.deepEqual([...runs[0].mine.keys()], ['a0', 'a1']);
    assert.notEqual(runs[0].end, null);
    assert.equal(runs[1].solo, true);
    assert.deepEqual([...runs[1].mine.entries()], [['x', 0], ['y', 1]]);
    // 旧数据也一样
    const legacy = flowRuns(task([flow('g', [step('work'), step('review')]), agent('a0', { step: 0 }), user('more'), agent('z', { step: 0 })]));
    assert.equal(legacy.length, 2);
    assert.deepEqual([...legacy[0].mine.keys()], ['a0']);
    assert.deepEqual([...legacy[1].mine.keys()], ['z']);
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

describe('flowRuns: round summaries', () => {
  it('a summary after a flow is no step and no cycle, but belongs to that run and keeps it live', () => {
    const f1 = flow('f1', [step('work'), step('review')], { live: false });
    const f2 = flow('f2', [step('work'), step('review')], { live: false });
    const sum = agent('s1', { flowId: 'f1', role: 'summary', agent: 'cx', status: 'running' });
    const runs = flowRuns(task([user('go'), f1, agent('a0', { flowId: 'f1', step: 0 }), agent('a1', { flowId: 'f1', step: 1, role: 'review' }), sum]));
    assert.equal(runs.length, 1);
    assert.deepEqual([...runs[0].mine.keys()], ['a0', 'a1']);
    assert.equal(runs[0].summary?.id, 's1');
    assert.equal(runs[0].end, null, 'still running while the summary is written');
    sum.status = 'done';
    const after = flowRuns(task([user('go'), f1, agent('a0', { flowId: 'f1', step: 0 }), agent('a1', { flowId: 'f1', step: 1, role: 'review' }), sum,
      user('next'), f2, agent('b0', { flowId: 'f2', step: 0 })]));
    assert.equal(after.length, 2);
    assert.notEqual(after[0].end, null);
    assert.equal(after[1].summary, undefined);
    // 流程里的“总结”一步是普通的一步
    const f3 = flow('f3', [step('work'), step('review', { kind: 'summary' })], { live: false });
    const own = flowRuns(task([f3, agent('c0', { flowId: 'f3', step: 0 }), agent('c1', { flowId: 'f3', step: 1, role: 'summary' })]));
    assert.deepEqual(ids(own[0].msgs[1]), ['c1']);
    assert.equal(own[0].summary, undefined);
  });

  it('a summary after a single-agent run by another agent opens no new cycle and becomes no step', () => {
    const sum = agent('s1', { flowId: 'p1', role: 'summary', agent: 'ag' });
    const runs = flowRuns(task([
      user('go'), agent('w1', { flowId: 'p1', step: 0 }), agent('r1', { flowId: 'p1', step: 1, role: 'review', agent: 'cx' }), sum,
      user('more'), agent('w2', { flowId: 'p2' }),
    ]));
    assert.equal(runs.length, 1, 'the later send to the same agent is still the same cycle');
    assert.deepEqual(runs[0].flow.steps.map((s) => [s.agent, s.role]), [['cc', 'work'], ['cx', 'review']]);
    assert.deepEqual(ids(runs[0].msgs[0]), ['w1', 'w2']);
    assert.ok(![...runs[0].mine.keys()].includes('s1'));
    assert.equal(runs[0].summary?.id, 's1');
    sum.status = 'running';
    assert.equal(flowRuns(task([user('go'), agent('w1', { flowId: 'p1', step: 0 }), agent('r1', { flowId: 'p1', step: 1, role: 'review', agent: 'cx' }), sum]))[0].end, null);
  });
});

describe('flowRuns: single-agent cycles', () => {
  const u = (id: string): UserMessage => ({ kind: 'user', id, at: n++, text: id });

  it('consecutive sends to the same agent are one cycle; another agent or a flow starts the next', () => {
    const f = flow('f', [step('plan'), step('work')], { live: false });
    const runs = flowRuns(task([
      u('u1'), agent('c1', { flowId: 'p1', step: 0 }),
      u('u2'), agent('c2', { flowId: 'p2', step: 0, model: 'opus', effort: 'high' }),
      u('u3'), agent('x1', { flowId: 'p3', step: 0, agent: 'cx', model: 'gpt-6.2-astra' }),
      u('u4'), f, agent('f0', { flowId: 'f', step: 0, role: 'plan' }), agent('f1', { flowId: 'f', step: 1 }),
      u('u5'), agent('c3', { flowId: 'p4', step: 0 }),
    ]));
    assert.deepEqual(runs.map((r) => r.solo ? `solo:${r.flow.steps.map((s) => s.agent).join('+')}` : `flow:${r.flow.id}`),
      ['solo:cc', 'solo:cx', 'flow:f', 'solo:cc']);
    assert.deepEqual(runs.map((r) => r.cycle), [0, 1, 2, 3]);
    assert.deepEqual(ids(runs[0].msgs[0]), ['c1', 'c2']);
    assert.deepEqual(runs.map((r) => r.startId), ['u1', 'u3', 'f', 'u5'], 'a single-agent cycle starts at its first user message');
    // 步骤写最近一次实际用的模型和强度
    assert.equal(runs[0].flow.steps[0].model, 'opus');
    assert.equal(runs[0].flow.steps[0].effort, 'high');
    assert.equal(runs[1].flow.steps[0].model, 'gpt-6.2-astra');
    assert.deepEqual(runs[0].status, { 0: 'done' });
    assert.notEqual(runs[0].end, null);
  });

  it('review (auto review, review again) is the second step of the same cycle; a review after a flow is its own', () => {
    const f = flow('f', [step('work')], { live: false });
    const runs = flowRuns(task([
      u('u1'), agent('w1', { flowId: 'p1', step: 0 }), agent('r1', { flowId: 'p1', step: 1, role: 'review', agent: 'cx' }),
      agent('r2', { role: 'review', agent: 'ag' }),
      u('u2'), agent('w2', { flowId: 'p2', step: 0 }),
      u('u3'), f, agent('f0', { flowId: 'f', step: 0 }),
      agent('r3', { role: 'review', agent: 'cx' }),
    ]));
    assert.equal(runs.length, 3);
    assert.deepEqual(runs[0].flow.steps.map((s) => [s.agent, s.role]), [['cc', 'work'], ['ag', 'review']], 'the reviewer step is the latest reviewer');
    assert.deepEqual(ids(runs[0].msgs[0]), ['w1', 'w2']);
    assert.deepEqual(ids(runs[0].msgs[1]), ['r1', 'r2']);
    assert.equal(runs[2].solo, true);
    assert.deepEqual(runs[2].flow.steps.map((s) => [s.agent, s.role]), [['cx', 'review']]);
    assert.deepEqual(ids(runs[2].msgs[0]), ['r3']);
    assert.equal(runs[2].startId, 'r3', 'no user message of its own: starts at its first message');
  });

  it('"ask all" ends a single-agent cycle; its answers are not part of any cycle', () => {
    const runs = flowRuns(task([
      u('u1'), agent('c1', { flowId: 'p1', step: 0 }),
      u('u2'), { kind: 'compare', id: 'cmp', at: n++, agents: ['cc', 'cx'] } as unknown as Message,
      agent('a1', { compareId: 'cmp', role: 'answer' }), agent('a2', { compareId: 'cmp', role: 'answer', agent: 'cx' }),
      u('u3'), agent('c2', { flowId: 'p2', step: 0 }),
    ]));
    assert.equal(runs.length, 2);
    assert.deepEqual(runs.map((r) => ids(r.msgs[0])), [['c1'], ['c2']]);
    assert.deepEqual(runs.map((r) => r.startId), ['u1', 'u3']);
  });

  it('a running or waiting single-agent cycle is live', () => {
    const runs = flowRuns(task([u('u1'), agent('c1', { flowId: 'p1', step: 0, status: 'running' })]));
    assert.equal(runs[0].end, null);
    assert.equal(runs[0].flow.live, true);
    assert.deepEqual(runs[0].status, { 0: 'running' });
    const waiting = flowRuns(task([u('u1'), agent('c1', { flowId: 'p1', step: 0 })], { paused: { messageId: 'c1' } as Task['paused'] }));
    assert.equal(waiting[0].waiting, 0);
    assert.deepEqual(waiting[0].status, { 0: 'waiting' });
  });

  it('a plain answer to a question stays in the cycle of the agent that asked', () => {
    const runs = flowRuns(task([
      u('u1'), agent('c1', { flowId: 'p1', step: 0, question: { question: '?', options: [], multi: false, answer: 'yes' } }),
      u('yes'), agent('c2', {}),
    ]));
    assert.equal(runs.length, 1);
    assert.deepEqual(ids(runs[0].msgs[0]), ['c1', 'c2']);
  });

  it('a review lands in the cycle of the work it reviews, even after a send to another agent', () => {
    const runs = flowRuns(task([
      u('u1'), agent('w1', { flowId: 'p1', step: 0 }),
      u('u2'), agent('a1', { flowId: 'p2', agent: 'ag' }),
      agent('r1', { flowId: 'p1', step: 1, role: 'review', agent: 'cx' }),
      u('u3'), agent('a2', { flowId: 'p3', agent: 'ag' }),
    ]));
    assert.deepEqual(runs.map((r) => r.flow.steps.map((s) => s.agent).join('+')), ['cc+cx', 'ag']);
    assert.deepEqual(ids(runs[0].msgs[1]), ['r1']);
    assert.deepEqual(ids(runs[1].msgs[0]), ['a1', 'a2'], 'the review does not split the other agent\'s cycle');
  });

  it('between the work and its review the cycle stays live; a skipped review ends it', () => {
    const w = () => agent('w1', { flowId: 'p1', step: 0, status: 'done', endedAt: n });
    const gap = flowRuns(task([u('u1'), w()]), n);
    assert.equal(gap[0].end, null);
    assert.equal(gap[0].flow.steps.length, 1, 'the reviewer is not known yet');
    const handed = flowRuns(task([u('u1'), w(), { kind: 'note', id: 'nt', at: n++, key: 'note.handedToReview', vars: { reviewer: 'cx', executor: 'cc' } }]), n);
    assert.equal(handed[0].end, null);
    assert.deepEqual(handed[0].flow.steps.map((s) => [s.agent, s.role]), [['cc', 'work'], ['cx', 'review']]);
    assert.equal(handed[0].status[1], 'pending');
    const skipped = flowRuns(task([u('u1'), w(), { kind: 'note', id: 'nt', at: n++, key: 'note.noChanges', vars: { executor: 'cc' } }]), n);
    assert.notEqual(skipped[0].end, null);
    const single = flowRuns(task([u('u1'), agent('c1', { flowId: 'p1', status: 'done', endedAt: n })]), n);
    assert.notEqual(single[0].end, null, 'a send without a reviewer has no step number and no review to wait for');
    const stale = flowRuns(task([u('u1'), w()]), n + 11 * 60_000);
    assert.notEqual(stale[0].end, null, 'long after the work ended (AGA quit before the review): not waiting forever');
  });

  it('a single-agent cycle\'s elapsed time adds up its replies, not the idle time between sends', () => {
    const runs = flowRuns(task([
      { kind: 'user', id: 'u1', at: 0, text: 'a' }, agent('c1', { at: 1000, endedAt: 4000 }),
      { kind: 'user', id: 'u2', at: 86_400_000, text: 'b' }, agent('c2', { at: 86_401_000, endedAt: 86_403_000 }),
    ]));
    assert.equal(runs.length, 1);
    assert.equal(runElapsed(runs[0], 9e9), 5000);
    assert.equal(runElapsed(runs[0], 9e9, runs[0].msgs[0]), 5000);
    const f = flowRuns(task([flow('f', [step('work')], { live: false, at: 10 }), agent('f0', { flowId: 'f', at: 20, endedAt: 50 })]));
    assert.equal(runElapsed(f[0], 9e9), 40);
  });
});
