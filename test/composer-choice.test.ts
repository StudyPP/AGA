// 输入框的选择跟着任务走：按任务最后一次运行（cycle）推出单个代理 / 同时问所有代理 / 已保存的流程
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AgentId, AgentMessage, CompareMessage, Flow, FlowMessage, FlowStep, Message, NoteMessage, Task, UserMessage } from '../shared/types.ts';
import { flowFromSteps } from '../shared/flow.ts';
import { cycleMark, lastChoice, settleChoice, startChoice, type KeptChoice } from '../web/src/composerChoice.ts';

let n = 0;
const step = (agent: AgentId, role: FlowStep['role']): FlowStep => ({ nodeId: `n${n++}`, agent, role, model: '', effort: '', fast: false });
const flowMsg = (id: string, steps: FlowStep[], o: Partial<FlowMessage> = {}): FlowMessage => ({ kind: 'flow', id, at: n++, steps, maxLoops: 2, source: 'manual', live: false, ...o });
const agent = (id: string, who: AgentId, o: Partial<AgentMessage> = {}): AgentMessage =>
  ({ kind: 'agent', id, at: n++, agent: who, role: 'exec', status: 'done', text: '', tools: [], warnings: [], ...o });
const user = (text: string): UserMessage => ({ kind: 'user', id: `u${n++}`, at: n, text });
const compare = (id: string, agents: AgentId[]): CompareMessage => ({ kind: 'compare', id, at: n++, agents });
const note = (key: string, vars?: Record<string, string>): NoteMessage => ({ kind: 'note', id: `no${n++}`, at: n, key, vars });
const task = (messages: Message[], id = 't'): Task =>
  ({ id, title: '', cwd: '/p', agentCwd: '/p', createdAt: 0, updatedAt: 0, sessions: {}, messages });
const saved = (id: string, name: string, agents: AgentId[]): Flow =>
  ({ ...flowFromSteps(agents.map((a) => ({ agent: a, role: 'work' as const, model: '', effort: '', fast: false })), name, 2, 'en'), id, name });

/** 单个代理发一次：执行，有审查者时再审查（同一个运行 id） */
const single = (run: string, exec: AgentId, reviewer?: AgentId): Message[] => [
  user(`do ${run}`), agent(`${run}-w`, exec, { flowId: run, step: 0 }),
  ...(reviewer ? [note('note.handedToReview', { reviewer, executor: exec }), agent(`${run}-r`, reviewer, { flowId: run, step: 1, role: 'review' })] : []),
];

describe('lastChoice', () => {
  const flows = [saved('F', 'Build twice', ['cx', 'cc'])];

  it('a round summary by another agent does not change the choice', () => {
    const t = task([...single('a', 'cx', 'cc'), agent('a-s', 'ag', { flowId: 'a', role: 'summary' })]);
    assert.deepEqual(lastChoice(t, flows), { mode: 'single', agent: 'cx', reviewer: 'cc' });
  });

  it('nothing ran yet: no choice (new tasks keep the defaults)', () => {
    assert.equal(lastChoice(task([]), flows), null);
    assert.equal(lastChoice(task([user('hi')]), flows), null);
  });

  it('a single agent: that agent; a review in the same send brings its reviewer', () => {
    assert.deepEqual(lastChoice(task(single('a', 'cx')), flows), { mode: 'single', agent: 'cx' });
    assert.deepEqual(lastChoice(task(single('a', 'cx', 'cc')), flows), { mode: 'single', agent: 'cx', reviewer: 'cc' });
    // 换了 agent 的下一次运行才算数
    assert.deepEqual(lastChoice(task([...single('a', 'cc', 'cx'), ...single('b', 'cx')]), flows), { mode: 'single', agent: 'cx' });
  });

  it('a single agent waiting for its review (handed over, review not started) already counts the reviewer', () => {
    const m = [user('go'), agent('w', 'cx', { flowId: 'r', step: 0, endedAt: Date.now() }), note('note.handedToReview', { reviewer: 'cc', executor: 'cx' })];
    assert.deepEqual(lastChoice(task(m), flows), { mode: 'single', agent: 'cx', reviewer: 'cc' });
  });

  it('ask all: the last cycle was a side-by-side compare', () => {
    const m = [...single('a', 'cx'), user('which?'), compare('c', ['cc', 'cx']), agent('c1', 'cc', { compareId: 'c', role: 'answer' }), agent('c2', 'cx', { compareId: 'c', role: 'answer' })];
    assert.deepEqual(lastChoice(task(m), flows), { mode: 'all' });
    assert.deepEqual(lastChoice(task([user('q'), compare('c', ['cc'])]), flows), { mode: 'all' }, 'answers not in yet');
    // 之后又单独发给一个 agent（或采用了其中一个）：回到单个代理
    assert.deepEqual(lastChoice(task([...m, ...single('b', 'cc')]), flows), { mode: 'single', agent: 'cc' });
    assert.deepEqual(lastChoice(task([...m, note('note.adopted', { agent: 'cx' }), agent('ad', 'cx')]), flows), { mode: 'single', agent: 'cx' });
  });

  it('a saved flow picked in the composer stays selected; deleted since → single with its first agent', () => {
    const m = [user('go'), flowMsg('f1', [step('cx', 'work'), step('cc', 'work')], { ref: 'F', name: 'Build twice' }), agent('s0', 'cx', { flowId: 'f1', step: 0 })];
    assert.deepEqual(lastChoice(task(m), flows), { mode: 'flow', flowId: 'F', agent: 'cx' });
    assert.deepEqual(lastChoice(task(m), []), { mode: 'single', agent: 'cx' });
    // 一个 compare 在流程之前，不影响
    assert.deepEqual(lastChoice(task([user('q'), compare('c', ['cc']), ...m]), flows), { mode: 'flow', flowId: 'F', agent: 'cx' });
  });

  it('old runs without ref find the saved flow by name', () => {
    const m = [user('go'), flowMsg('f1', [step('cx', 'work'), step('cc', 'work')], { name: 'Build twice' })];
    assert.deepEqual(lastChoice(task(m), flows), { mode: 'flow', flowId: 'F', agent: 'cx' });
    assert.deepEqual(lastChoice(task(m), [saved('G', 'Other', ['cc'])]), { mode: 'single', agent: 'cx' });
  });

  it('an auto-routed flow or a drawn, unsaved flow: single with the first step\'s agent', () => {
    const auto = [user('用 codex 做，claude 审'), flowMsg('f1', [step('cx', 'work'), step('cc', 'review')], { source: 'auto', name: 'Build twice' })];
    assert.deepEqual(lastChoice(task(auto), flows), { mode: 'single', agent: 'cx' });
    const drawn = [user('go'), flowMsg('f2', [step('ag', 'plan'), step('cx', 'work')])];
    assert.deepEqual(lastChoice(task(drawn), flows), { mode: 'single', agent: 'ag' });
  });

  it('a review on its own after a flow (review again) does not count: the flow before it does', () => {
    const m = [user('go'), flowMsg('f1', [step('cx', 'work'), step('cc', 'work')], { ref: 'F' }), agent('s0', 'cx', { flowId: 'f1', step: 0 }), agent('s1', 'cc', { flowId: 'f1', step: 1 }),
      agent('rr', 'cc', { flowId: 'again', role: 'review' })];
    assert.deepEqual(lastChoice(task(m), flows), { mode: 'flow', flowId: 'F', agent: 'cx' });
  });

  it('an imported past session starts on the agent it came from, before and after its history is converted', () => {
    const imported = (messages: Message[], agent: 'cc' | 'cx' | 'ag'): Task =>
      ({ ...task(messages), imported: { agent, session: 'S1', at: 1, home: '/h', ...(messages.length ? {} : { pending: true as const }) } });
    // 记录还没转换（没有消息）
    assert.deepEqual(lastChoice(imported([], 'cx'), flows), { mode: 'single', agent: 'cx' });
    assert.deepEqual(lastChoice(imported([], 'ag'), flows), { mode: 'single', agent: 'ag' });
    // 转换后：历史消息就是一次单个 agent 的运行
    const hist = [note('hist.from', { agent: 'cc' }), user('SYNTH q'), agent('h1', 'cc', { hist: true }), user('SYNTH q2'), agent('h2', 'cc', { hist: true })];
    assert.deepEqual(lastChoice(imported(hist, 'cc'), flows), { mode: 'single', agent: 'cc' });
    // 之后在 AGA 里换了 agent：按最后一次运行
    assert.deepEqual(lastChoice(imported([...hist, ...single('b', 'cx')], 'cc'), flows), { mode: 'single', agent: 'cx' });
    // 没装那个 agent：退回设置里的执行者
    assert.deepEqual(startChoice(imported([], 'ag'), flows, new Set<AgentId>(['cc', 'cx']), 'cc', new Map()), { mode: 'single', agent: 'cc' });
  });
});

describe('settleChoice / startChoice', () => {
  const flows = [saved('F', 'Build twice', ['cx', 'cc'])];
  const all = new Set<AgentId>(['cc', 'cx', 'ag']);

  it('falls back to the default executor when the remembered one is missing; drops a missing reviewer', () => {
    const avail = new Set<AgentId>(['cc']);
    assert.deepEqual(settleChoice({ mode: 'single', agent: 'cx', reviewer: 'ag' }, flows, avail, 'cc'), { mode: 'single', agent: 'cc' });
    assert.deepEqual(settleChoice({ mode: 'single', agent: 'cx', reviewer: null }, flows, all, 'cc'), { mode: 'single', agent: 'cx', reviewer: null });
    assert.deepEqual(settleChoice({ mode: 'single', agent: 'cx', reviewer: 'cx' }, flows, all, 'cc'), { mode: 'single', agent: 'cx' }, 'not its own reviewer');
  });

  it('a remembered flow that was deleted (or has no nodes) goes back to single', () => {
    assert.deepEqual(settleChoice({ mode: 'flow', flowId: 'gone', agent: 'cx' }, flows, all, 'cc'), { mode: 'single', agent: 'cx' });
    const empty: Flow = { ...flows[0], id: 'E', nodes: [] };
    assert.deepEqual(settleChoice({ mode: 'flow', flowId: 'E' }, [empty], all, 'cc'), { mode: 'single' });
    assert.deepEqual(settleChoice({ mode: 'flow', flowId: 'F', agent: 'cx' }, flows, all, 'cc'), { mode: 'flow', flowId: 'F', agent: 'cx' });
  });

  it('a choice changed after the last cycle wins over it; missing parts come from the last cycle', () => {
    const t = task(single('a', 'cx', 'cc'), 'm');
    const mark = cycleMark(t);
    assert.ok(mark);
    assert.deepEqual(startChoice(t, flows, all, 'cc', new Map()), { mode: 'single', agent: 'cx', reviewer: 'cc' });
    const memo = new Map<string, KeptChoice>([['m', { choice: { mode: 'all', agent: 'ag', reviewer: null }, mark }]]);
    assert.deepEqual(startChoice(t, flows, all, 'cc', memo), { mode: 'all', agent: 'ag', reviewer: null });
    // 没记审查者（只是设置里的）：按最后一次运行
    const noRev = new Map<string, KeptChoice>([['m', { choice: { mode: 'single', agent: 'ag' }, mark }]]);
    assert.deepEqual(startChoice(t, flows, all, 'cc', noRev), { mode: 'single', agent: 'ag', reviewer: 'cc' });
    // 新任务、空任务：没有选择
    assert.equal(startChoice(task([], 'new'), flows, all, 'cc', new Map()), null);
    // 刚新建的任务（第一次发送时交过来的选择，mark 为空）：消息还没到也用它
    const handed = () => new Map<string, KeptChoice>([['new', { choice: { mode: 'single', agent: 'cx', reviewer: null }, mark: '' }]]);
    assert.deepEqual(startChoice(task([], 'new'), flows, all, 'cc', handed()), { mode: 'single', agent: 'cx', reviewer: null });
    // 第一次运行已经到了：按运行
    assert.deepEqual(startChoice(task(single('a', 'ag'), 'new'), flows, all, 'cc', handed()), { mode: 'single', agent: 'ag' });
  });

  it('a choice kept from before a newer cycle is ignored: the same task opens the same with or without a restart', () => {
    // 输入框选着 claude，发了“用 codex 做”（识别出的流程）：打开时是 codex，不是 claude
    const before = task([...single('a', 'cc')], 'r');
    const memo = new Map<string, KeptChoice>([['r', { choice: { mode: 'single', agent: 'cc' }, mark: cycleMark(before) }]]);
    const routed = task([...before.messages, user('用 codex 做'), flowMsg('f1', [step('cx', 'work')], { source: 'auto' })], 'r');
    assert.notEqual(cycleMark(routed), cycleMark(before));
    assert.deepEqual(startChoice(routed, flows, all, 'cc', memo), startChoice(routed, flows, all, 'cc', new Map()));
    assert.deepEqual(startChoice(routed, flows, all, 'cc', memo), { mode: 'single', agent: 'cx' });
    // 同时问所有代理，然后采用了 codex 的回答：打开时是单个代理 codex，不再同时问所有代理
    const asked = task([user('q'), compare('c', ['cc', 'cx']), agent('c1', 'cc', { compareId: 'c', role: 'answer' }), agent('c2', 'cx', { compareId: 'c', role: 'answer' })], 'a');
    const allMemo = new Map<string, KeptChoice>([['a', { choice: { mode: 'all' }, mark: cycleMark(asked) }]]);
    assert.deepEqual(startChoice(asked, flows, all, 'cc', allMemo), { mode: 'all' });
    const adopted = task([...asked.messages, note('note.adopted', { agent: 'cx' }), agent('ad', 'cx')], 'a');
    assert.deepEqual(startChoice(adopted, flows, all, 'cc', allMemo), { mode: 'single', agent: 'cx' });
  });

  it('a flow picked on the flow page (no mark yet) is used once, then pinned to the cycle it was picked after', () => {
    const t = task(single('a', 'cx', 'cc'), 'm');
    const picked = new Map<string, KeptChoice>([['m', { choice: { mode: 'flow', flowId: 'F' } }]]);
    assert.deepEqual(startChoice(t, flows, all, 'cc', picked), { mode: 'flow', flowId: 'F', agent: 'cx', reviewer: 'cc' });
    assert.equal(picked.get('m')?.mark, cycleMark(t));
    // 之后又单独发给 claude：按运行
    const later = task([...t.messages, ...single('b', 'cc')], 'm');
    assert.deepEqual(startChoice(later, flows, all, 'cc', picked), { mode: 'single', agent: 'cc' });
  });

  it('a review on its own (review again) does not start a new cycle mark', () => {
    const m = [user('go'), flowMsg('f1', [step('cx', 'work')], { ref: 'F' }), agent('s0', 'cx', { flowId: 'f1', step: 0 })];
    const again = [...m, agent('rr', 'cc', { flowId: 'again', role: 'review' })];
    assert.equal(cycleMark(task(again)), cycleMark(task(m)));
    assert.equal(cycleMark(task([])), '');
  });
});
