import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { AgentNode } from '../shared/types.ts';
import { tempDir, waitFor } from './helpers.ts';

// 数据目录在 store 模块加载时确定，所以要先设好环境变量再导入
process.env.AGA_HOME = tempDir('aga-home-');
const { AgentMapFold, MAP_LIMITS, markLost } = await import('../server/agentmap.ts');
const { ADAPTERS, claudeResultUsage } = await import('../server/engines.ts');
const { flushAgentMaps, pruneAgentMaps, readAgentMap, removeAgentMaps, saveAgentMap } = await import('../server/agentmap-store.ts');
const { dataDir } = await import('../server/store.ts');

const brief = (n: AgentNode) => [n.id, n.parentId, n.kind, n.status];

describe('agent map fold', () => {
  it('joins the ids one node goes by and only fills fields that are still unset', () => {
    const f = new AgentMapFold('m');
    assert.equal(f.apply({ kind: 'node', ref: 'tu1', create: { kind: 'agent', title: 'first', model: 'opus' } }, 5), true);
    // 后来的帧用别的编号报同一个节点，带着另一个标题和模型：不覆盖
    f.apply({ kind: 'node', ref: 'task1', alias: ['tu1'], create: { kind: 'agent', title: 'other', model: 'haiku', agentType: 'Explore' } });
    assert.equal(f.nodes.length, 1);
    assert.deepEqual([f.nodes[0].title, f.nodes[0].model, f.nodes[0].agentType, f.nodes[0].startedAt], ['first', 'opus', 'Explore', 5]);
    assert.equal(f.resolve('task1'), 'n1');
    assert.equal(f.resolve('nope'), undefined);
    // 没有变化时返回 false（不推给界面）
    assert.equal(f.apply({ kind: 'node', ref: 'tu1', patch: { model: 'opus' } }), false);
  });

  it('hangs a node under its parent once the parent is known, never under itself', () => {
    const f = new AgentMapFold('m');
    f.apply({ kind: 'node', ref: 'child', create: { kind: 'agent', title: 'c', parent: 'p' } });
    f.apply({ kind: 'node', ref: 'p', create: { kind: 'workflow', title: 'p' } });
    assert.equal(f.nodes[0].parentId, null, 'the parent was not known yet');
    f.apply({ kind: 'node', ref: 'child', create: { kind: 'agent', title: 'c', parent: 'p' } });
    assert.equal(f.nodes[0].parentId, 'n2');
    // p 挂到 child 下面会成环：不挂
    f.apply({ kind: 'node', ref: 'p', create: { kind: 'workflow', title: 'p', parent: 'child' } });
    assert.equal(f.nodes[1].parentId, null);
  });

  it('does not bring a finished node back to running; a lost one can be updated', () => {
    const f = new AgentMapFold('m');
    f.apply({ kind: 'node', ref: 'a', create: { kind: 'agent', title: 'a' }, patch: { status: 'done', endedAt: 9 } });
    f.apply({ kind: 'node', ref: 'a', patch: { status: 'running' } });
    assert.equal(f.nodes[0].status, 'done');
    assert.equal(f.nodes[0].endedAt, 9);
    f.apply({ kind: 'node', ref: 'a', patch: { status: 'error', error: 'boom' } });
    assert.equal(f.nodes[0].status, 'error', 'one finished state can still be corrected to another');
    const lost = new AgentMapFold('m', undefined, [{ ...f.nodes[0], status: 'lost' }]);
    lost.apply({ kind: 'node', ref: 'x', create: { kind: 'agent', title: 'x' } });
    assert.equal(lost.nodes[1].id, 'n2', 'numbering continues after the restored nodes');
  });

  it('takes a later start time as a retry: a failed attempt goes back to running', () => {
    const f = new AgentMapFold('m');
    f.apply({ kind: 'node', ref: 'w#1', create: { kind: 'agent', title: 'a', startedAt: 100 }, patch: { status: 'error', startedAt: 100, endedAt: 150 } });
    assert.deepEqual([f.nodes[0].status, f.nodes[0].endedAt], ['error', 150]);
    f.apply({ kind: 'node', ref: 'w#1', patch: { status: 'running', startedAt: 100 } });
    assert.equal(f.nodes[0].status, 'error', 'a late frame of the same attempt does not reopen it');
    f.apply({ kind: 'node', ref: 'w#1', alias: ['agent-2'], patch: { status: 'running', startedAt: 200 } });
    assert.deepEqual([f.nodes[0].status, f.nodes[0].startedAt, f.nodes[0].endedAt], ['running', 200, undefined]);
  });

  it('bumps rev when the details change so the page can refetch them', () => {
    const f = new AgentMapFold('m');
    f.apply({ kind: 'node', ref: 'a', create: { kind: 'agent', title: 'a' } });
    assert.equal(f.nodes[0].rev, 0);
    f.apply({ kind: 'node', ref: 'a', patch: { prompt: 'p' } });
    f.apply({ kind: 'node-text', ref: 'a', text: 'hi' });
    assert.equal(f.nodes[0].rev, 2);
    assert.equal(f.apply({ kind: 'node', ref: 'a', patch: { prompt: 'p' } }), false);
  });

  it('records tools and text of a subagent, creating a node for refs it never saw start', () => {
    const f = new AgentMapFold('m');
    f.apply({ kind: 'node-tool', ref: 'unknown', tool: { name: 'Bash', detail: 'ls' } });
    assert.deepEqual(brief(f.nodes[0]), ['n1', null, 'other', 'running']);
    for (let i = 0; i < MAP_LIMITS.tools + 5; i++) f.apply({ kind: 'node-tool', ref: 'unknown', tool: { name: 'Read', detail: `f${i}` } });
    const d = f.detail('n1')!;
    assert.equal(d.tools.length, MAP_LIMITS.tools);
    assert.equal(d.toolsDropped, 6);
    assert.equal(d.tools.at(-1)!.detail, `f${MAP_LIMITS.tools + 4}`, 'keeps the newest tools');
    assert.equal(f.nodes[0].toolCount, MAP_LIMITS.tools + 6);
    f.apply({ kind: 'node-text', ref: 'unknown', text: 'a'.repeat(MAP_LIMITS.text) });
    f.apply({ kind: 'node-text', ref: 'unknown', text: 'END' });
    assert.equal(d.text!.length, MAP_LIMITS.text);
    assert.ok(d.text!.endsWith('END'), 'keeps the end of the text');
  });

  it('caps prompts and results', () => {
    const f = new AgentMapFold('m');
    f.apply({ kind: 'node', ref: 'a', create: { kind: 'agent', title: 't'.repeat(500) }, patch: { prompt: 'p'.repeat(MAP_LIMITS.prompt + 10), result: 'r'.repeat(MAP_LIMITS.result + 10) } });
    assert.equal(f.nodes[0].title.length, MAP_LIMITS.title);
    assert.equal(f.detail('n1')!.prompt!.length, MAP_LIMITS.prompt);
    assert.equal(f.detail('n1')!.result!.length, MAP_LIMITS.result);
  });

  it('drops nodes past the limit, their children and their later events', () => {
    const f = new AgentMapFold('m');
    for (let i = 0; i < MAP_LIMITS.nodes; i++) f.apply({ kind: 'node', ref: `r${i}`, create: { kind: 'agent', title: `${i}` } });
    assert.equal(f.apply({ kind: 'node', ref: 'over', create: { kind: 'workflow', title: 'over' } }), false);
    assert.equal(f.apply({ kind: 'node', ref: 'kid', create: { kind: 'agent', title: 'kid', parent: 'over' } }), false);
    assert.equal(f.apply({ kind: 'node-tool', ref: 'over', tool: { name: 'Read', detail: '' } }), false);
    assert.equal(f.apply({ kind: 'node', ref: 'other-id', alias: ['over'], patch: { status: 'done' } }), false);
    assert.equal(f.nodes.length, MAP_LIMITS.nodes);
    assert.equal(f.dropped, 2);
  });

  it('stops what is still open when the run ends; marks it lost after a restart', () => {
    const f = new AgentMapFold('m');
    f.apply({ kind: 'node', ref: 'a', create: { kind: 'shell', title: 'a', background: true } });
    f.apply({ kind: 'node', ref: 'b', create: { kind: 'agent', title: 'b' }, patch: { status: 'done' } });
    assert.equal(f.finish(100), true);
    assert.deepEqual(f.nodes.map((n) => [n.status, n.endedAt]), [['stopped', 100], ['done', f.nodes[1].endedAt]]);
    assert.equal(f.finish(), false);
    const nodes = [{ ...f.nodes[0], status: 'running' as const }, f.nodes[1]];
    assert.equal(markLost(nodes), true);
    assert.deepEqual(nodes.map((n) => n.status), ['lost', 'done']);
    assert.equal(markLost(undefined), false);
  });
});

describe('Claude Code subagent frames → agent map', () => {
  // 真实录下的一次运行（一个工作流跑两个 agent + 一个后台命令），文字都去掉了，只留结构
  const frames = readFileSync(new URL('./fixtures/claude-subagents.jsonl', import.meta.url), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

  it('builds the workflow with its agents and the background shell, without duplicates', () => {
    const f = new AgentMapFold('m');
    const tools: { name: string; node?: string }[] = [];
    let text = 0;
    for (const ev of frames) {
      for (const e of ADAPTERS.cc.parse(ev)) {
        if (e.kind === 'node' || e.kind === 'node-tool' || e.kind === 'node-text') f.apply(e, 1);
        else if (e.kind === 'tool') tools.push({ name: e.name, node: f.resolve(e.node) });
        else if (e.kind === 'text') text++;
      }
    }
    assert.deepEqual(f.nodes.map(brief), [
      ['n1', null, 'workflow', 'done'],
      ['n2', null, 'shell', 'done'],
      ['n3', 'n1', 'agent', 'done'],
      ['n4', 'n1', 'agent', 'done'],
    ]);
    assert.deepEqual(tools, [{ name: 'Workflow', node: 'n1' }, { name: 'PowerShell', node: 'n2' }, { name: 'Read', node: undefined }]);
    assert.equal(text, 3, 'the main thread keeps its own text');
    const [wf, sh, a1, a2] = f.nodes;
    assert.equal(wf.title, 'name-1', 'the workflow is named after the workflow it runs');
    assert.ok(wf.tokens! > 0 && wf.durationMs! > 0);
    assert.equal(sh.background, true);
    for (const a of [a1, a2]) {
      assert.equal(a.model, 'claude-opus-5-5');
      assert.ok(a.tokens! > 0);
      assert.equal(a.endedAt, a.startedAt + a.durationMs!, 'ends at start + duration');
      assert.ok(f.detail(a.id)?.prompt && f.detail(a.id)?.result);
      assert.ok(f.detail(a.id)?.ref?.agentId);
    }
    assert.deepEqual(Object.keys(f.detail('n1')!.ref!).sort(), ['file', 'runId', 'taskId', 'toolUseId']);
    assert.ok(f.detail('n2')!.ref!.file);
  });

  it('sends the output of a subagent to its node, not to the step', () => {
    const out = ADAPTERS.cc.parse({
      type: 'assistant', parent_tool_use_id: 'tu1',
      message: { content: [{ type: 'text', text: 'inner' }, { type: 'tool_use', id: 'tu2', name: 'Agent', input: { description: 'deeper', prompt: 'p' } }] },
    });
    assert.deepEqual(out.map((e) => [e.kind, (e as any).ref]), [['node-text', 'tu1'], ['node', 'tu2'], ['node-tool', 'tu1']]);
    assert.equal((out[1] as any).create.parent, 'tu1', 'a nested spawn hangs under the subagent that started it');
  });

  it('takes each result\'s usage since the previous one, falling back to its own turn', () => {
    const results = frames.filter((e) => e.type === 'result');
    const first = claudeResultUsage(results[0]);
    const since = Object.values<any>(results[0].model_usage_since_last_result)[0];
    assert.equal(first.add, true);
    assert.equal(first.usage.outputTokens, since.outputTokens, 'not modelUsage, which includes earlier runs of the session');
    assert.ok(first.usage.outputTokens! < Object.values<any>(results[0].modelUsage)[0].outputTokens);
    assert.deepEqual(claudeResultUsage(results[1]), { usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0, costUsd: 0 }, add: true }, 'an empty one adds nothing');
    assert.deepEqual(claudeResultUsage({ usage: { input_tokens: 3, cache_creation_input_tokens: 2, output_tokens: 4, cache_read_input_tokens: 5 }, total_cost_usd: 0.1 }),
      { usage: { inputTokens: 5, outputTokens: 4, cachedTokens: 5, costUsd: 0.1 }, add: false });
  });
});

describe('agent map side files', () => {
  const dir = join(dataDir, 'agentmaps');
  const file = (id: string) => ({ v: 1 as const, messageId: id, aliases: { a: 'n1' }, detail: { n1: { id: 'n1', tools: [], prompt: id } } });

  it('writes at most once a second while running, and right away when asked', async () => {
    saveAgentMap('w1', () => file('w1'));
    assert.equal(readAgentMap('w1')?.detail.n1.prompt, 'w1');
    let latest = 'second';
    saveAgentMap('w1', () => ({ ...file('w1'), detail: { n1: { id: 'n1', tools: [], prompt: latest } } }));
    latest = 'third';
    assert.equal(readAgentMap('w1')?.detail.n1.prompt, 'w1', 'held back');
    flushAgentMaps();
    assert.equal(readAgentMap('w1')?.detail.n1.prompt, 'third', 'flush writes the latest content');
    saveAgentMap('w1', () => ({ ...file('w1'), detail: { n1: { id: 'n1', tools: [], prompt: 'now' } } }), true);
    assert.equal(readAgentMap('w1')?.detail.n1.prompt, 'now');
  });

  it('does not write a removed message back (the step was still running when its task was deleted)', () => {
    saveAgentMap('gone', () => file('gone'), true);
    removeAgentMaps(['gone']);
    saveAgentMap('gone', () => file('gone'));
    saveAgentMap('gone', () => file('gone'), true);
    flushAgentMaps();
    assert.equal(readAgentMap('gone'), null);
  });

  it('rejects ids that are not plain names and files for another message', () => {
    assert.equal(readAgentMap('../state'), null);
    saveAgentMap('../x', () => file('../x'), true);
    assert.ok(!existsSync(join(dataDir, 'x.json')));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'm2.json'), JSON.stringify(file('other')));
    assert.equal(readAgentMap('m2'), null);
  });

  it('removes files, and on start prunes unused ones and the oldest past the size limit', () => {
    for (const id of ['p1', 'p2', 'p3', 'p4']) saveAgentMap(id, () => file(id), true);
    removeAgentMaps(['p4']);
    assert.equal(readAgentMap('p4'), null);
    pruneAgentMaps(new Set(['p1', 'p2']), 1);
    assert.equal(readAgentMap('p3'), null, 'not used by any task');
    assert.equal(readAgentMap('p1'), null, 'oldest goes first past the limit');
    assert.equal(readAgentMap('p2'), null, 'still over a 1-byte limit');
    for (const id of ['q1', 'q2']) saveAgentMap(id, () => file(id), true);
    pruneAgentMaps(new Set(['q1', 'q2']));
    assert.ok(readAgentMap('q1') && readAgentMap('q2'), 'kept under the default limit');
  });
});

describe('dev replay (AGA_DEV_REPLAY)', async () => {
  const { devReplay } = await import('../server/devReplay.ts');
  const file = new URL('./fixtures/claude-subagents.jsonl', import.meta.url).pathname;

  it('is off unless the variable is set and AGA runs from source', () => {
    assert.equal(devReplay({}, true), null);
    assert.equal(devReplay({ AGA_DEV_REPLAY: file }, false), null, 'a packaged app ignores it');
  });

  it('replays a recording through the real parser, without the recorded session or usage', async () => {
    const r = devReplay({ AGA_DEV_REPLAY: file, AGA_DEV_REPLAY_DELAY_MS: '0' }, true)!;
    assert.equal(r.agent, 'cc', 'stream-json frames have a type');
    const kinds: string[] = [];
    const done = await r.run({ cwd: '/', write: false, onEvent: (e) => kinds.push(e.kind) }).done;
    assert.equal(done.ok, true);
    assert.equal(done.session, undefined, 'a recorded session must not be resumed later');
    assert.equal(done.usage, undefined, 'recorded usage is not real usage');
    assert.ok(kinds.includes('node') && !kinds.includes('session') && !kinds.includes('usage') && !kinds.includes('done'));
  });

  it('stops between lines, and a recording without a result is a failed step', async () => {
    const r = devReplay({ AGA_DEV_REPLAY: file, AGA_DEV_REPLAY_DELAY_MS: 'not a number' }, true)!;
    const h = r.run({ cwd: '/', write: false, onEvent: () => {} });
    h.stop();
    assert.deepEqual(await h.done, { ok: false, error: 'stopped', text: '' });
    const dir = tempDir();
    const cut = join(dir, 'cut.jsonl');
    writeFileSync(cut, readFileSync(file, 'utf8').split('\n').filter((l) => !l.includes('"type":"result"')).join('\n'));
    const done = await devReplay({ AGA_DEV_REPLAY: cut, AGA_DEV_REPLAY_DELAY_MS: '0' }, true)!.run({ cwd: '/', write: false, onEvent: () => {} }).done;
    assert.equal(done.ok, false);
  });

  it('replays a Codex recording through the real Codex driver and the fake app-server', async () => {
    const rec = new URL('./fixtures/codex-subagent.jsonl', import.meta.url).pathname;
    const r = devReplay({ AGA_DEV_REPLAY: rec, AGA_DEV_REPLAY_DELAY_MS: '0' }, true)!;
    assert.equal(r.agent, 'cx', 'JSON-RPC lines have method / id');
    const fold = new AgentMapFold('m1');
    const kinds = new Set<string>();
    const done = await r.run({ cwd: tempDir(), write: true, onEvent: (e) => { kinds.add(e.kind); if (e.kind === 'node' || e.kind === 'node-tool' || e.kind === 'node-text') fold.apply(e); } }).done;
    assert.equal(done.ok, true);
    assert.equal(done.text, 'xxx\n\nxxx');
    assert.equal(done.session, undefined, 'a recorded session must not be resumed later');
    assert.equal(done.usage, undefined, 'recorded usage is not real usage');
    assert.equal(done.subUsage, undefined);
    assert.ok(!kinds.has('session') && !kinds.has('usage') && !kinds.has('limits'));
    assert.deepEqual(fold.nodes.map((n) => [n.title, n.status, n.tokens]), [['agent-1', 'done', 70722]]);
  });

  it('a stopped Codex replay is a stopped step: the turn is interrupted and the running subagent ends stopped', async () => {
    const rec = new URL('./fixtures/codex-subagent.jsonl', import.meta.url).pathname;
    const fold = new AgentMapFold('m1');
    const h = devReplay({ AGA_DEV_REPLAY: rec, AGA_DEV_REPLAY_DELAY_MS: '20' }, true)!.run({
      cwd: tempDir(), write: false,
      onEvent: (e) => { if (e.kind === 'node' || e.kind === 'node-tool' || e.kind === 'node-text') fold.apply(e); },
    });
    // 等子 agent 开始了再停
    await waitFor(() => fold.nodes.length > 0);
    assert.equal(fold.nodes[0].status, 'running');
    const at = Date.now();
    h.stop();
    const done = await h.done;
    assert.equal(done.ok, false);
    assert.equal(done.error, 'stopped');
    // 3 秒后强制结束进程也是 stopped：要快于它，才说明是中断了回合
    assert.ok(Date.now() - at < 2000, `settled in ${Date.now() - at} ms`);
    assert.ok(!done.text.includes('interrupt='), 'the replay\'s own interrupt handling answered');
    fold.finish();
    assert.deepEqual(fold.nodes.map((n) => [n.title, n.status]), [['agent-1', 'stopped']]);
  });
});
