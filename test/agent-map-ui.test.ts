import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AgentMessage, AgentNode } from '../shared/types.ts';
import { CARD_H, CARD_W, PAD, columnsFor, levelLayout } from '../web/src/agentmap/layout.ts';
import { indexNodes, keepPath, lanes, mapCount, mapState, mapTarget, nodeElapsed, nodesSig, pathTo } from '../web/src/agentmap/model.ts';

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
    assert.equal(mapState(msg({ agent: 'ag' })), 'unsupported');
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
