import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AgentMessage, AgentNode, FlowMessage, FlowStep, Message, Task } from '../shared/types.ts';
import { describeSteps } from '../shared/steps.ts';
import { flowRuns } from '../web/src/flowRuns.ts';
import { CARD_H, CARD_W, PAD, columnsFor, levelLayout } from '../web/src/agentmap/layout.ts';
import {
  backgroundGroups, hasTranscript, indexNodes, keepPath, lanes, mapCount, mapState, mapTarget, nodeElapsed, nodesSig, openAt, pathTo, shortcutTarget, stepRounds, stepTarget, stickyRef, transcriptText,
} from '../web/src/agentmap/model.ts';

let seq = 0;
const node = (o: Partial<AgentNode> = {}): AgentNode => ({ id: `n${++seq}`, parentId: null, kind: 'agent', title: 't', status: 'done', startedAt: seq, rev: 0, ...o });
const msg = (o: Partial<AgentMessage> = {}): AgentMessage =>
  ({ kind: 'agent', id: `m${++seq}`, at: 0, agent: 'cc', role: 'exec', status: 'done', text: '', tools: [], warnings: [], ...o });

describe('agent map model', () => {
  it('builds the tree, sorted by start time, with rollups', () => {
    const wf = node({ id: 'n1', kind: 'workflow', startedAt: 10, tokens: 5 });
    const a = node({ id: 'n2', parentId: 'n1', startedAt: 30, tokens: 100, status: 'running' });
    const b = node({ id: 'n3', parentId: 'n1', startedAt: 20, tokens: 50 });
    const c = node({ id: 'n4', parentId: 'n2', startedAt: 40, tokens: 1 });
    const sh = node({ id: 'n5', kind: 'shell', startedAt: 5, status: 'pending' });
    const orphan = node({ id: 'n6', parentId: 'gone', startedAt: 50 });
    const ix = indexNodes([wf, a, b, c, sh, orphan]);
    assert.deepEqual(ix.kids.get(null)!.map((n) => n.id), ['n5', 'n1', 'n6'], 'an unknown parent hangs at the top');
    assert.deepEqual(ix.kids.get('n1')!.map((n) => n.id), ['n3', 'n2'], 'by start time');
    assert.deepEqual(ix.roll.get('n1'), { descendants: 3, running: 1, tokens: 156 });
    assert.deepEqual(ix.total, { descendants: 6, running: 2, tokens: 156 });
    assert.deepEqual(pathTo(ix, 'n4'), ['n1', 'n2', 'n4']);
    assert.deepEqual(keepPath(ix, ['n1', 'gone', 'n4']), ['n1']);
    const { main, background } = lanes(ix.kids.get(null));
    assert.deepEqual([main.map((n) => n.id), background.map((n) => n.id)], [['n1', 'n6'], ['n5']]);
  });

  it('survives a cycle in bad data', () => {
    const ix = indexNodes([node({ id: 'n1', parentId: 'n2' }), node({ id: 'n2', parentId: 'n1' })]);
    assert.equal(ix.total.descendants, 2);
    assert.ok(ix.kids.get(null)!.length >= 1, 'still reachable from the top');
    assert.deepEqual(pathTo(ix, 'n1').sort(), ['n1', 'n2']);
  });

  it('changes its signature only when something shown changes', () => {
    const n = node({ id: 'n1' });
    assert.equal(nodesSig([n]), nodesSig([{ ...n }]));
    assert.notEqual(nodesSig([n]), nodesSig([{ ...n, rev: 1 }]));
    assert.notEqual(nodesSig([n]), nodesSig([{ ...n, status: 'error' }]));
    assert.equal(nodesSig(undefined), '');
  });

  it('counts a step\'s subagents and picks the message to open', () => {
    const m1 = msg({ agents: [node(), node({ status: 'running' })] });
    const m2 = msg({ agents: [] });
    assert.deepEqual(mapCount(mapTarget([m1, m2])), { total: 2, running: 1 }, 'counts what opens');
    assert.equal(mapTarget([m1, m2])?.id, m1.id, 'the latest message that has subagents');
    assert.equal(mapTarget([m2])?.id, m2.id);
    assert.equal(mapTarget([]), undefined);
  });

  it('says why a map is empty', () => {
    assert.equal(mapState(msg({ agents: [node()] })), 'ok');
    assert.equal(mapState(msg({ agent: 'gm' })), 'unsupported');
    // Antigravity 报告子 agent（M7）：有节点就画；之前跑的（没有标记）还是“之前跑的”
    assert.equal(mapState(msg({ agent: 'ag', agents: [node()] })), 'ok');
    assert.equal(mapState(msg({ agent: 'ag', trace: { session: 's', cwd: '/', map: 1 } })), 'empty-done');
    assert.equal(mapState(msg({ agent: 'ag', trace: { session: 's', cwd: '/', map: 1 }, status: 'running' })), 'empty-running');
    assert.equal(mapState(msg({ agent: 'ag', trace: { session: 's', cwd: '/', map: 0 } })), 'unsupported');
    assert.equal(mapState(msg({ agent: 'ag', trace: { session: 's', cwd: '/' } })), 'legacy');
    assert.equal(mapState(msg({ agent: 'ag' })), 'legacy');
    assert.equal(mapState(msg({ agent: 'cx' })), 'legacy', 'Codex reports its subagents');
    assert.equal(mapState(msg()), 'legacy');
    assert.equal(mapState(msg({ trace: { session: 's', cwd: '/' } })), 'empty-done');
    assert.equal(mapState(msg({ trace: { session: 's', cwd: '/' }, status: 'running' })), 'empty-running');
    // Codex 后来才报告子 agent：之前跑的（有会话、没标记）还是“之前跑的”，不能说它什么都没开
    assert.equal(mapState(msg({ agent: 'cx', trace: { session: 's', cwd: '/' } })), 'legacy');
    assert.equal(mapState(msg({ agent: 'cx', trace: { session: 's', cwd: '/', map: 1 } })), 'empty-done');
    assert.equal(mapState(msg({ agent: 'cx', trace: { session: 's', cwd: '/', map: 1 }, status: 'running' })), 'empty-running');
    assert.equal(mapState(msg({ agent: 'cx', trace: { session: 's', cwd: '/', map: 0 } })), 'unsupported', 'run in a way that does not report subagents (codex exec)');
    assert.equal(mapState(msg({ trace: { cwd: '/', map: 1 }, status: 'running' })), 'empty-running', 'a dev replay has no session');
  });

  it('times a node: recorded duration when finished, live while open', () => {
    assert.equal(nodeElapsed(node({ startedAt: 100, durationMs: 50, endedAt: 900 }), 1000), 50);
    assert.equal(nodeElapsed(node({ startedAt: 100, endedAt: 400 }), 1000), 300);
    assert.equal(nodeElapsed(node({ startedAt: 100, status: 'running', durationMs: 20 }), 1000), 900);
  });
});

describe('agent map: rounds, background groups, opening at a node, shortcut', () => {
  const step = (role: FlowStep['role'], o: Partial<FlowStep> = {}): FlowStep => ({ nodeId: `s${++seq}`, agent: 'cc', role, model: '', effort: '', fast: false, ...o });
  const flow = (id: string, steps: FlowStep[], o: Partial<FlowMessage> = {}): FlowMessage => ({ kind: 'flow', id, at: ++seq, steps, maxLoops: 2, source: 'manual', ...o });
  const task = (messages: Message[]): Task => ({ id: 't', title: '', cwd: '/p', agentCwd: '/p', createdAt: 0, updatedAt: 0, sessions: {}, messages });
  const ids = (l: { id: string }[]) => l.map((x) => x.id);

  it('lists every round of a step: loops back and repeated sends, only that step', () => {
    const f = flow('f', [step('work'), step('review', { loopTo: 0 })], { live: true });
    const w1 = msg({ id: 'w1', flowId: 'f', step: 0, at: 1 });
    const r1 = msg({ id: 'r1', flowId: 'f', step: 1, role: 'review', at: 2 });
    const w2 = msg({ id: 'w2', flowId: 'f', step: 0, at: 3, status: 'running' });
    const t = task([f, w1, r1, w2]);
    const runs = flowRuns(t);
    assert.deepEqual(ids(stepRounds(runs, t.messages, 'w2')), ['w1', 'w2'], 'the loop round is still a round of step 1');
    assert.deepEqual(ids(stepRounds(runs, t.messages, 'w1')), ['w1', 'w2']);
    assert.deepEqual(ids(stepRounds(runs, t.messages, 'r1')), ['r1'], 'other steps are not rounds');
    // 单个 agent 连着发了几次：一步里几轮
    const u = (id: string): Message => ({ kind: 'user', id, at: ++seq, text: id });
    const solo = task([u('u1'), msg({ id: 'a1' }), u('u2'), msg({ id: 'a2' }), u('u3'), msg({ id: 'b1', agent: 'cx' })]);
    const sr = flowRuns(solo);
    assert.deepEqual(ids(stepRounds(sr, solo.messages, 'a2')), ['a1', 'a2']);
    assert.deepEqual(ids(stepRounds(sr, solo.messages, 'b1')), ['b1'], 'another agent is another cycle');
    // 不在任何运行里（并行对比）：只有它自己
    const cmp = task([msg({ id: 'c1', compareId: 'x' })]);
    assert.deepEqual(ids(stepRounds(flowRuns(cmp), cmp.messages, 'c1')), ['c1']);
    assert.deepEqual(stepRounds([], [], 'nope'), []);
  });

  it('groups background chips by phase, running first, otherwise in order', () => {
    const a = node({ id: 'n1', kind: 'shell', startedAt: 1 });
    const b = node({ id: 'n2', kind: 'shell', startedAt: 2, phase: 'Build' });
    const c = node({ id: 'n3', kind: 'shell', startedAt: 3, status: 'running' });
    const d = node({ id: 'n4', kind: 'shell', startedAt: 4, phase: 'Test', status: 'pending' });
    const e = node({ id: 'n5', kind: 'shell', startedAt: 5, phase: 'Build', status: 'running' });
    const f = node({ id: 'n6', kind: 'shell', startedAt: 6 });
    const g = backgroundGroups([a, b, c, d, e, f]);
    assert.deepEqual(g.map((x) => [x.phase, ids(x.nodes)]), [
      [null, ['n3', 'n1', 'n6']],
      ['Build', ['n5', 'n2']],
      ['Test', ['n4']],
    ]);
    assert.deepEqual(backgroundGroups([b, e]).map((x) => x.phase), ['Build'], 'no empty group without a phase');
    assert.deepEqual(backgroundGroups([]), []);
    // 阶段变了要重新整理
    const n = node({ id: 'n1' });
    assert.notEqual(nodesSig([n]), nodesSig([{ ...n, phase: 'Review' }]));
  });

  it('opens at a node: its parent level, with it selected', () => {
    const ix = indexNodes([node({ id: 'n1', kind: 'workflow' }), node({ id: 'n2', parentId: 'n1' }), node({ id: 'n3', parentId: 'n2', kind: 'shell' })]);
    assert.deepEqual(openAt(ix, 'n3'), { path: ['n1', 'n2'], sel: 'n3' });
    assert.deepEqual(openAt(ix, 'n1'), { path: [], sel: 'n1' });
    assert.equal(openAt(ix, 'n9'), null);
    assert.equal(openAt(ix, undefined), null);
  });

  it('keeps tool rows that started a node apart and remembers the node', () => {
    const v = describeSteps([
      { name: 'Agent', detail: 'look', node: 'n1' }, { name: 'Agent', detail: 'look', node: 'n2' },
      { name: 'Read', detail: '/p/a.js' }, { name: 'Read', detail: '/p/a.js' },
    ], ['/p']);
    assert.deepEqual(v.map((x) => [x.kind, x.n, x.node]), [['agent', 1, 'n1'], ['agent', 1, 'n2'], ['read', 2, undefined]]);
  });

  it('opens a step looped back over with its earlier rounds (rail pill, shortcut)', () => {
    // 三步：执行、补充、审查（审查回到第一步）；第二轮在跑第一步，第二步这一轮还没跑
    const f = flow('f', [step('work'), step('work'), step('review', { loopTo: 0 })], { live: true });
    const w1 = msg({ id: 'w1', flowId: 'f', step: 0, at: 1 });
    const x1 = msg({ id: 'x1', flowId: 'f', step: 1, at: 2, agents: [node()] });
    const x1b = msg({ id: 'x1b', flowId: 'f', step: 1, at: 3 });
    const r1 = msg({ id: 'r1', flowId: 'f', step: 2, role: 'review', at: 4 });
    const w2 = msg({ id: 'w2', flowId: 'f', step: 0, at: 5, status: 'running' });
    const t = task([f, w1, x1, x1b, r1, w2]);
    const [run] = flowRuns(t);
    assert.equal(run.msgs[1]?.length ?? 0, 0, 'step 2 has nothing this round');
    assert.equal(mapTarget(run.msgs[1]), undefined);
    assert.equal(stepTarget(run, t.messages, 1)?.id, 'x1', 'falls back to the latest earlier-round message with subagents');
    assert.equal(stepTarget(run, t.messages, 0)?.id, 'w2', 'this round first');
    assert.equal(stepTarget(run, undefined, 1), undefined, 'without the messages only this round');
    assert.equal(stepTarget(run, t.messages, 5), undefined);
    assert.equal(shortcutTarget({ runs: [run], messages: t.messages, cycle: 0, focused: 1 }), 'x1', 'the focused pill is not skipped for the live step');
    assert.equal(shortcutTarget({ runs: [run], cycle: 0, focused: 1 }), 'w2');
  });

  it('picks the message for the shortcut: focused step, then live, then the step in view', () => {
    const done1 = msg({ id: 'd1', at: 1, agents: [node()] });
    const done2 = msg({ id: 'd2', at: 2 });
    const live = msg({ id: 'L', at: 3, status: 'running' });
    const runs: { msgs: Record<number, AgentMessage[]> }[] = [{ msgs: { 0: [done1], 1: [done2] } }, { msgs: { 0: [live] } }];
    assert.equal(shortcutTarget({ runs, cycle: 0, focused: 1 }), 'd2', 'the focused card wins');
    assert.equal(shortcutTarget({ runs, cycle: 0, current: 1 }), 'L', 'then whatever is running');
    const idle = [{ msgs: { 0: [done1], 1: [done2] } }];
    assert.equal(shortcutTarget({ runs: idle, cycle: 0, current: 1 }), 'd2', 'then the step in view');
    assert.equal(shortcutTarget({ runs: idle, cycle: 0 }), 'd1', 'else the latest message with subagents in the cycle');
    assert.equal(shortcutTarget({ runs: [], cycle: 0 }), undefined);
  });
});

describe('agent map layout', () => {
  const overlap = (a: { x: number; y: number; w: number; h: number }, b: typeof a) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

  it('wraps 200 cards into rows without overlap, inside the width, under the root', () => {
    const ids = Array.from({ length: 200 }, (_, i) => `n${i}`);
    for (const W of [300, 720, 1000]) {
      const l = levelLayout(ids, W);
      assert.equal(l.cards.length, 200);
      assert.equal(l.links.length, 200);
      for (let i = 0; i < l.cards.length; i++) {
        const c = l.cards[i];
        assert.ok(c.x >= 0 && c.x + c.w <= l.width, `inside the width at ${W}`);
        assert.ok(c.y >= l.root.y + l.root.h, 'below the root');
        assert.ok(!overlap(c, l.root));
        for (let j = i + 1; j < Math.min(l.cards.length, i + 8); j++) assert.ok(!overlap(c, l.cards[j]), `cards ${i} and ${j} overlap at ${W}`);
      }
      assert.ok(l.height >= l.cards.at(-1)!.y + CARD_H + PAD - 1);
    }
  });

  it('centres a short row and keeps one column when the space is narrow', () => {
    const l = levelLayout(['a', 'b'], 1000);
    const mid = (l.cards[0].x + l.cards[1].x + CARD_W) / 2;
    assert.ok(Math.abs(mid - l.width / 2) <= 1);
    assert.equal(columnsFor(200), 1);
    const empty = levelLayout([], 600);
    assert.deepEqual([empty.cards.length, empty.links.length], [0, 0]);
    assert.ok(empty.height > empty.root.y + empty.root.h);
  });
});

describe('agent map: full transcript', () => {
  it('a failed detail refresh keeps the last ref of the same node (the loaded transcript stays)', () => {
    const r1 = { agentId: 'a1' };
    let held = stickyRef(null, 'm1:n1', r1);
    assert.deepEqual(held, { key: 'm1:n1', ref: r1 });
    // 重新读失败 / 还在读：同一个节点沿用
    held = stickyRef(held, 'm1:n1', undefined);
    assert.equal(held?.ref, r1);
    const cc = msg({ agent: 'cc', trace: { session: 's1', cwd: '/p' } });
    assert.equal(hasTranscript(cc, node(), held?.ref), true, 'the section stays mounted');
    // 读到了新的：用新的
    const r2 = { agentId: 'a1', runId: 'wf_1' };
    assert.equal(stickyRef(held, 'm1:n1', r2)?.ref, r2);
    // 换了节点：不沿用
    assert.equal(stickyRef(held, 'm1:n2', undefined), null);
    assert.equal(stickyRef(held, 'm2:n1', undefined), null);
  });

  it('shows the section only when a ref can map to a transcript file', () => {
    const cc = msg({ agent: 'cc', trace: { session: 's1', cwd: '/p' } });
    const agent = node();
    assert.equal(hasTranscript(cc, agent, { agentId: 'a1' }), true);
    assert.equal(hasTranscript(cc, agent, { toolUseId: 'tu1' }), false, 'no agentId yet');
    assert.equal(hasTranscript(cc, agent, undefined), false);
    assert.equal(hasTranscript(cc, node({ kind: 'workflow' }), { agentId: 'a1', runId: 'wf_1' }), false);
    assert.equal(hasTranscript(cc, node({ kind: 'shell' }), { agentId: 'a1' }), false);
    assert.equal(hasTranscript(msg({ agent: 'cc', trace: { cwd: '/p' } }), agent, { agentId: 'a1' }), false, 'no session (dev replay)');
    assert.equal(hasTranscript(msg({ agent: 'cc' }), agent, { agentId: 'a1' }), false, 'no trace');
    const cx = msg({ agent: 'cx', trace: { session: 't0', cwd: '/p' } });
    assert.equal(hasTranscript(cx, agent, { threadId: '01a0' }), true);
    assert.equal(hasTranscript(cx, agent, { agentId: 'a1' }), false);
    const ag = msg({ agent: 'ag', trace: { session: 's', cwd: '/p', map: 1 } });
    assert.equal(hasTranscript(ag, agent, { agentId: 'a1', threadId: 't' }), false, 'Antigravity goes by the child conversation');
    assert.equal(hasTranscript(ag, agent, { conversationId: 'c078e453-89b0-4c72-8c71-798e938ac7ed', file: 'file:///x' }), true);
    assert.equal(hasTranscript(msg({ agent: 'ag', trace: { cwd: '/p', map: 1 } }), agent, { conversationId: 'c078e453-89b0-4c72-8c71-798e938ac7ed' }), true, 'no session needed (dev replay)');
    assert.equal(hasTranscript(msg({ agent: 'cc', trace: { session: 's', cwd: '/p' } }), agent, { conversationId: 'c078e453-89b0-4c72-8c71-798e938ac7ed' }), false);
    assert.equal(hasTranscript(msg({ agent: 'gm', trace: { session: 's', cwd: '/p' } }), agent, { conversationId: 'c', agentId: 'a1', threadId: 't' }), false);
  });

  it('copies as plain text, one paragraph per entry', () => {
    const labels = { user: 'U', assistant: 'A', tool: 'T', result: 'R', system: 'S' };
    assert.equal(transcriptText([
      { role: 'user', text: 'do it' },
      { role: 'tool', tool: { name: 'Bash', detail: 'ls' } },
      { role: 'result', tool: { name: 'Bash', detail: '' }, text: 'a\nb', error: true },
      { role: 'assistant', text: 'done' },
    ], labels), '[U] do it\n\n[T] Bash ls\n\n[R !] Bash\na\nb\n\n[A] done');
  });
});
