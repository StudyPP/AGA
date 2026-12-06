import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { FRAME_GAP, MINI_OPTS, NODE_W, compileFlow, flowFromSteps, flowSentence, kindOf, miniLayout, roleOf, sanitizeFlow } from '../shared/flow.ts';
import { routePrompt, type RouteContext } from '../shared/router.ts';
import type { FlowNode, FlowStep } from '../shared/types.ts';
import { claudeWindows } from '../server/engines.ts';
import { codexWindows } from '../server/codex-appserver.ts';
import { parseFlowJson, parseQuestion } from '../server/prompts.ts';
import { parseAgyUsage, parseClaudeUsage } from '../server/usage.ts';

const E = ['low', 'medium', 'high', 'xhigh', 'max'];
const ctx: RouteContext = {
  executor: 'cc', reviewer: 'cx',
  catalogs: {
    cc: ['fable', 'opus', 'sonnet', 'haiku'].map((id) => ({ id, label: id, efforts: E })),
    cx: [{ id: 'gpt-6.2-astra', label: 'GPT-6.2-Astra', efforts: ['low', 'medium', 'high'] }],
  },
};
const brief = (steps: FlowStep[]) => steps.map((s) => `${s.agent}/${s.role}${s.model ? `/${s.model}` : ''}${s.effort ? `/${s.effort}` : ''}${s.loopTo != null ? `↺${s.loopTo}` : ''}`).join(' → ');

describe('task description routing', () => {
  it('gives the review to the agent named after the work, not to the executor', () => {
    const r = routePrompt('把静夜思写到一个md文件里然后仿写两首，之后codex评价一下', ctx);
    assert.equal(r.matched, true);
    assert.equal(brief(r.steps), 'cc/work → cx/review');
  });

  it('reads models, roles and a loop', () => {
    const r = routePrompt('先用fable plan然后opus做，做完fable再审核，循环直到通过', ctx);
    assert.equal(brief(r.steps), 'cc/plan/fable → cc/work/opus → cc/review/fable↺1');
  });

  it('reads model names and effort from an arrow chain', () => {
    assert.equal(brief(routePrompt('codex gpt-6.2-astra medium -> claude opus high', ctx).steps), 'cx/work/gpt-6.2-astra/medium → cc/review/opus/high');
  });

  it('does nothing when no agent is named', () => {
    assert.equal(routePrompt('帮我看看这个 bug 怎么修', ctx).matched, false);
  });

  it('works in English', () => {
    assert.equal(brief(routePrompt('Have Codex implement it, then Claude reviews', ctx).steps), 'cx/work → cc/review');
  });
});

describe('flow canvas', () => {
  it('compiles edges into an order, finds loops, and takes roles from frames', () => {
    const f = flowFromSteps([
      { agent: 'cc', role: 'plan', model: 'fable', effort: '', fast: false },
      { agent: 'cc', role: 'work', model: 'opus', effort: 'high', fast: true },
      { agent: 'cx', role: 'review', model: '', effort: '', fast: false, loopTo: 1 },
    ], 'x', 2);
    assert.equal(f.frames.length, 3);
    // 去掉节点自己的角色，只靠框决定
    for (const n of f.nodes) delete n.role;
    const steps = compileFlow(f);
    assert.equal(brief(steps), 'cc/plan/fable → cc/work/opus/high → cx/review↺1');
    assert.equal(steps[1].fast, true);
  });

  it('carries ultracode from steps to nodes and back, and keeps it through sanitizing', () => {
    const f = flowFromSteps([
      { agent: 'cc', role: 'work', model: '', effort: '', fast: false, ultracode: true },
      { agent: 'cx', role: 'review', model: '', effort: '', fast: false },
    ], 'x', 2);
    assert.equal(f.nodes[0].ultracode, true);
    assert.equal('ultracode' in f.nodes[1], false);
    const clean = sanitizeFlow(JSON.parse(JSON.stringify(f)))!;
    const steps = compileFlow(clean);
    assert.equal(steps[0].ultracode, true);
    assert.equal(steps[1].ultracode, undefined);
    assert.equal(sanitizeFlow({ ...f, nodes: [{ ...f.nodes[0], ultracode: 'yes' }] })!.nodes[0].ultracode, undefined, 'only a real true counts');
  });

  it('leaves a gutter between adjacent frames so they do not share a border', () => {
    const f = flowFromSteps([
      { agent: 'cc', role: 'plan', model: '', effort: '', fast: false },
      { agent: 'cx', role: 'work', model: '', effort: '', fast: false },
      { agent: 'cc', role: 'review', model: '', effort: '', fast: false },
    ], 'x', 2);
    const fr = [...f.frames].sort((a, b) => a.x - b.x);
    assert.equal(fr.length, 3);
    for (let i = 1; i < fr.length; i++) assert.equal(fr[i].x - (fr[i - 1].x + fr[i - 1].w), FRAME_GAP);
    // 每个节点都在自己的框里
    f.nodes.forEach((n, i) => assert.ok(n.x > fr[i].x && n.x + NODE_W < fr[i].x + fr[i].w));
  });

  it('orders unconnected nodes left to right and defaults to work outside frames', () => {
    const steps = compileFlow({
      nodes: [
        { id: 'b', agent: 'cx', model: '', effort: '', fast: false, x: 400, y: 0 },
        { id: 'a', agent: 'cc', model: '', effort: '', fast: false, x: 0, y: 0 },
      ], frames: [], edges: [],
    });
    assert.deepEqual(steps.map((s) => [s.nodeId, s.role]), [['a', 'work'], ['b', 'work']]);
  });

  it('picks the smallest frame a node sits in', () => {
    const n = { id: 'a', agent: 'cc' as const, model: '', effort: '', fast: false, x: 100, y: 100 };
    assert.equal(roleOf(n, [{ id: 'big', role: 'work', x: 0, y: 0, w: 1000, h: 1000 }, { id: 'small', role: 'review', x: 80, y: 80, w: 300, h: 200 }]), 'review');
  });

  it('lets the frame set the broad role but the card set its own sub-role', () => {
    const fr = { id: 'f', role: 'work' as const, kind: 'coding', x: 0, y: 0, w: 600, h: 300 };
    const card = (p: Partial<FlowNode>): FlowNode => ({ id: 'a', agent: 'cc', model: '', effort: '', fast: false, x: 40, y: 40, ...p });
    // 大分工：框优先，卡片自己的 role 不算
    assert.equal(roleOf(card({ role: 'review' }), [fr]), 'work');
    // 小分工：卡片自己的、属于框的大分工 → 卡片优先
    assert.equal(kindOf(card({ role: 'work', kind: 'testing' }), [fr]), 'testing');
    // 没设 → 用框的
    assert.equal(kindOf(card({}), [fr]), 'coding');
    // 卡片的分工属于别的大分工（拖进了不同角色的框）→ 不用，回到框的；节点上的值不删
    const moved = card({ role: 'review', kind: 'code-review' });
    assert.equal(kindOf(moved, [fr]), 'coding');
    assert.equal(moved.kind, 'code-review');
    // 拖出框：又用回自己的
    assert.equal(kindOf({ ...moved, x: 900 }, [fr]), 'code-review');
    // 自定义分工：按列表里的基本角色；列表里没有时按节点记下的 role
    const custom = [{ id: 'c-abcd', base: 'review' as const, name: 'X', instructions: '' }];
    assert.equal(kindOf(card({ kind: 'c-abcd' }), [fr], custom), 'coding');
    assert.equal(kindOf(card({ kind: 'c-abcd', role: 'work' }), [fr]), 'c-abcd');
    assert.equal(kindOf(card({ kind: 'c-abcd' }), [fr]), 'c-abcd');
    // 编译出来的步骤也一样
    const steps = compileFlow({ nodes: [card({ role: 'work', kind: 'testing' }), card({ id: 'b', x: 300 })], frames: [fr], edges: [] });
    assert.deepEqual(steps.map((s) => [s.nodeId, s.role, s.kind]), [['a', 'work', 'testing'], ['b', 'work', 'coding']]);
  });

  it('keeps frame sub-roles editable after building a flow from steps', () => {
    const s = (agent: 'cc' | 'cx', kind?: string): Omit<FlowStep, 'nodeId'> => ({ agent, role: 'work', model: '', effort: '', fast: false, ...(kind ? { kind } : {}) });
    // 两步执行（写代码）进同一个框：分工记在框上，节点上不再抄一份
    const f = flowFromSteps([s('cc', 'coding'), s('cx', 'coding')], 'x', 2);
    assert.equal(f.frames.length, 1);
    assert.equal(f.frames[0].kind, 'coding');
    assert.ok(f.nodes.every((n) => n.kind === undefined));
    assert.deepEqual(compileFlow(f).map((x) => x.kind), ['coding', 'coding']);
    // 改框的分工 → 框里的节点都跟着变
    const g = { ...f, frames: [{ ...f.frames[0], kind: 'testing' }] };
    assert.deepEqual(compileFlow(g).map((x) => x.kind), ['testing', 'testing']);
    // 旧流程（节点抄了框的分工）读进来时也去掉；和框不一样的（自己设的）留着
    const old = sanitizeFlow({ ...f, nodes: f.nodes.map((n, i) => ({ ...n, kind: i ? 'testing' : 'coding' })) })!;
    assert.deepEqual(old.nodes.map((n) => n.kind), [undefined, 'testing']);
    assert.deepEqual(compileFlow(old).map((x) => x.kind), ['coding', 'testing']);
  });

  it('drops bad data from the interface', () => {
    const f = sanitizeFlow({ name: 'n', nodes: [{ id: 'a', agent: 'zz' }, { id: 'b', agent: 'cc', model: 'x; rm -rf' }], edges: [{ from: 'a', to: 'b' }], maxLoops: 99 })!;
    assert.equal(f.nodes.length, 1);
    assert.equal(f.nodes[0].model, '');
    assert.equal(f.edges.length, 0);
    assert.equal(f.maxLoops, 5);
  });

  it('reads a flow drawn by an agent', () => {
    const r = parseFlowJson('```json\n{"name":"p","steps":[{"agent":"cc","role":"work"},{"agent":"cx","role":"review"}],"loop":{"from":1,"to":0}}\n```')!;
    assert.equal(r.steps[1].loopTo, 0);
  });
});

describe('questions and usage', () => {
  it('turns an aga-question block into options and removes it from the text', () => {
    const r = parseQuestion('I can do it two ways.\n\n```aga-question\n{"question":"Which?","options":["A",{"label":"B","description":"slower"}]}\n```')!;
    assert.equal(r.text, 'I can do it two ways.');
    assert.deepEqual(r.question.options, [{ label: 'A' }, { label: 'B', description: 'slower' }]);
  });

  it('reads the limits each engine reports', () => {
    assert.deepEqual(claudeWindows({ unifiedWindows: { five_hour: { utilization: 0.07, resetsAt: 100, status: 'allowed' } } }),
      [{ id: '5h', usedPercent: 7, resetsAt: 100000, status: 'allowed' }]);
    assert.deepEqual(codexWindows({ primary: { usedPercent: 1, windowDurationMins: 10080, resetsAt: 5 }, secondary: null }),
      [{ id: 'weekly', usedPercent: 1, resetsAt: 5000, windowMins: 10080 }]);
    const ag = parseAgyUsage(JSON.stringify({ command: { data: { groups: [{ name: 'Gemini', buckets: [
      { window: 'weekly', remaining_fraction: 0.43, reset_time: '2026-12-08T07:11:33Z' }, { window: '5h', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' }] }] } } }));
    assert.deepEqual(ag.map((w) => [w.id, w.usedPercent, !!w.resetsAt]), [['weekly', 57, true], ['5h', 0, false]]);
    const cc = parseClaudeUsage(JSON.stringify({ type: 'assistant', message: { usage_report: { rate_limits: { limits: [
      { kind: 'session', percent: 8, resets_at: '2026-12-04T09:10:00Z' }, { kind: 'weekly_scoped', percent: 2, scope: { model: { display_name: 'Fable' } } }] } } } }));
    assert.deepEqual(cc.map((w) => [w.id, w.label, w.usedPercent]), [['5h', undefined, 8], ['weekly', 'Fable', 2]]);
  });
});

describe('office preview', () => {
  it('only quits Word or PowerPoint if it opened them', async () => {
    const { officeScript } = await import('../server/office.ts');
    const w = officeScript("C:\\a\\it's.docx", 'C:\\t\\x.pdf', '.docx');
    assert.match(w, /Word\.Application/);
    assert.match(w, /'C:\\a\\it''s\.docx'/, 'paths are quoted for PowerShell');
    assert.match(w, /if \(\$before -eq 0/);
    assert.match(officeScript('a.pptx', 'b.pdf', '.pptx'), /SaveAs\('b\.pdf', 32\)/);
    assert.throws(() => officeScript('a.txt', 'b.pdf', '.txt'), /unsupported/);
  });
});

describe('syncing projects into the apps', () => {
  it('matches Windows paths and writes Antigravity project files in its format', async () => {
    const { samePath, folderUri, ensureAgyProject } = await import('../server/app-projects.ts');
    const { mkdtempSync, readdirSync, readFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    assert.ok(samePath('\\\\?\\C:\\Users\\Me\\App\\', 'c:/users/me/app'));
    assert.equal(folderUri('C:\\Users\\YANG\\Desktop\\写点啥'), 'file:///c%3A/Users/YANG/Desktop/%E5%86%99%E7%82%B9%E5%95%A5');
    const dir = mkdtempSync(join(tmpdir(), 'agy-projects-'));
    const id = ensureAgyProject('C:\\code\\demo', dir);
    assert.equal(ensureAgyProject('c:/code/demo', dir), id, 'finds the existing project');
    const p = JSON.parse(readFileSync(join(dir, readdirSync(dir)[0]), 'utf8'));
    assert.deepEqual(p.projectResources.resources, [{ folderUri: 'file:///c%3A/code/demo' }]);
    assert.equal(p.name, 'demo');
  });
});

describe('flow names', () => {
  it('names a flow by its steps, short enough to read at a glance', async () => {
    const { flowName, prettyModel, flowFromSteps } = await import('../shared/flow.ts');
    const s = (agent: 'cc' | 'cx' | 'ag', role: 'plan' | 'work' | 'review', model = '', loopTo?: number) => ({ agent, role, model, effort: '', fast: false, loopTo });
    assert.equal(prettyModel('gpt-6-luna'), 'GPT-6 Luna');
    assert.equal(prettyModel('claude-opus-5-5'), 'Opus 5.5');
    assert.equal(flowName([s('cc', 'plan', 'sonnet'), s('cx', 'work'), s('cc', 'review', '', 1)], 2, 'zh'), 'Sonnet 计划 → Codex 执行 → Claude 审查 ↻2');
    assert.equal(flowName([s('cx', 'work')], 2, 'en'), 'Codex builds');
    const long = flowName([s('ag', 'plan', 'gemini-4-neon'), s('cc', 'work', 'opus'), s('cx', 'review', 'gpt-6-luna')], 2, 'zh');
    assert.ok(long.length <= 40 && !long.includes('计划'), long);
    const f = flowFromSteps([s('cc', 'plan', 'haiku'), s('cx', 'work')], '', 2, 'zh');
    assert.equal(f.autoName, true);
    assert.equal(f.name, 'Haiku 计划 → Codex 执行');
    assert.equal(flowFromSteps([s('cx', 'work')], '我的流程', 2).autoName, undefined);
  });
});

describe('parallel groups, roles and goals', () => {
  const N = (id: string, x: number, y: number, extra: object = {}) => ({ id, agent: 'cc', model: '', effort: '', fast: false, x, y, ...extra });
  it('groups nodes that fan out from the same node and fan back in', async () => {
    const { stagesOf } = await import('../shared/flow.ts');
    const steps = compileFlow({
      nodes: [N('p', 0, 0, { role: 'plan' }), N('a', 300, 0), N('b', 300, 120), N('r', 600, 0, { role: 'review' })],
      frames: [],
      edges: [{ id: '1', from: 'p', to: 'a' }, { id: '2', from: 'p', to: 'b' }, { id: '3', from: 'a', to: 'r' }, { id: '4', from: 'b', to: 'r' }],
    });
    assert.deepEqual(steps.map((s) => [s.nodeId, s.group]), [['p', undefined], ['a', 1], ['b', 1], ['r', undefined]]);
    assert.deepEqual(stagesOf(steps).map((g) => g.steps.map((s) => s.nodeId)), [['p'], ['a', 'b'], ['r']]);
  });
  it('takes the role kind from the frame, and keeps a goal only on review steps', () => {
    const goal = { goal: 'g', levels: [{ name: 'no', desc: '', action: 'loop' as const }, { name: 'yes', desc: '', action: 'continue' as const }] };
    const steps = compileFlow({
      nodes: [N('w', 20, 20, { goal }), N('r', 400, 20, { role: 'review', kind: 'security', goal })],
      frames: [{ id: 'f', role: 'work', kind: 'design', x: 0, y: 0, w: 300, h: 200 }],
      edges: [{ id: '1', from: 'w', to: 'r' }],
    });
    assert.deepEqual(steps.map((s) => [s.role, s.kind, !!s.goal]), [['work', 'design', false], ['review', 'security', true]]);
  });
  it('round-trips kinds, goals and parallel groups through sanitizeFlow and flowFromSteps', () => {
    const f = flowFromSteps([
      { agent: 'cc', role: 'work', model: '', effort: '', fast: false, group: 0, kind: 'coding' },
      { agent: 'cx', role: 'work', model: '', effort: '', fast: false, group: 0, kind: 'coding' },
      { agent: 'cc', role: 'review', model: '', effort: '', fast: false, goal: { goal: 'g', levels: [{ name: 'a', desc: '', action: 'stop' }, { name: 'b', desc: '', action: 'continue' }] } },
    ], '', 2, 'en');
    const back = compileFlow(sanitizeFlow(JSON.parse(JSON.stringify(f)))!);
    assert.deepEqual(back.map((s) => [s.agent, s.role, s.kind, s.group]), [['cc', 'work', 'coding', 0], ['cx', 'work', 'coding', 0], ['cc', 'review', undefined, undefined]]);
    assert.equal(back[2].goal?.levels[0].action, 'stop');
  });
});

describe('recommended models', () => {
  it('only suggests installed agents and models that exist', async () => {
    const { recommend } = await import('../shared/roles.ts');
    const m = (id: string) => ({ id, label: id, efforts: ['low', 'high'] });
    const picks = recommend('work', 'coding', { cc: [m('opus'), m('sonnet')] } as any);
    assert.deepEqual(picks.map((p) => `${p.agent}:${p.model}`), ['cc:sonnet', 'cc:opus']);
    const sec = recommend('review', 'security', { cc: [m('opus')], cx: [m('gpt-5')] } as any);
    assert.deepEqual(sec.map((p) => [p.agent, p.model, p.effort]), [['cc', 'opus', 'high'], ['cx', 'gpt-5', 'high']]);
  });
});

describe('flow sentence', () => {
  const st = (agent: string, role: FlowStep['role'], extra: Partial<FlowStep> = {}): FlowStep => ({ nodeId: agent + role, agent, role, model: '', effort: '', fast: false, ...extra });
  const steps = [
    st('cc', 'plan', { model: 'opus' }),
    st('cx', 'work', { group: 1 }), st('cc', 'work', { group: 1 }),
    st('cc', 'review', { loopTo: 1 }),
  ];
  it('reads plan, parallel build and a loop in English', () => {
    assert.equal(flowSentence(steps, 2, 'en'), 'Opus plans, Codex and Claude Code build in parallel, Claude Code reviews and sends it back up to twice.');
  });
  it('reads the same flow in Chinese', () => {
    assert.equal(flowSentence(steps, 2, 'zh'), 'Opus 规划，Codex 和 Claude Code 并行实现，Claude Code 审查，不通过最多返工两次。');
  });
  it('drops the loop when no rounds are allowed and stays short', () => {
    assert.equal(flowSentence([st('cx', 'work'), st('cc', 'review', { loopTo: 0 })], 0, 'en'), 'Codex builds, Claude Code reviews.');
    assert.equal(flowSentence([], 2, 'en'), '');
    const many = Array.from({ length: 12 }, (_, i) => st(i % 2 ? 'cx' : 'cc', 'work', { group: 0, model: `gpt-6.${i}-astra` }));
    const s = flowSentence(many, 2, 'en');
    assert.ok(s.length <= 140);
    assert.equal(s, '12 agents build in parallel.');
  });
});

describe('mini flow layout', () => {
  const o = MINI_OPTS;
  // 计划 → 两个并行执行 → 审查（不通过回到执行）
  const steps = [{}, { group: 1 }, { group: 1 }, { loopTo: 1 }];

  it('puts each stage in a column and stacks a parallel pair, centred on one axis', () => {
    const m = miniLayout(steps);
    assert.deepEqual(m.nodes.map((n) => [n.i, n.stage, n.row]), [[0, 0, 0], [1, 1, 0], [2, 1, 1], [3, 2, 0]]);
    const [plan, a, b, review] = m.nodes;
    assert.equal(a.x, b.x);
    assert.equal(b.y - a.y, o.nodeH + o.rowGap);
    assert.equal(a.x, o.nodeW + o.colGap);
    // 单独的一步和并行这一对的中心在同一条横线上
    const mid = (n: typeof a) => n.y + n.h / 2;
    assert.equal(mid(plan), (mid(a) + mid(b)) / 2);
    assert.equal(mid(review), mid(plan));
    assert.equal(m.width, 3 * o.nodeW + 2 * o.colGap);
    assert.deepEqual(m.groups.map((g) => [g.stage, g.n]), [[1, 2]]);
    assert.ok(m.groups[0].y < a.y && m.groups[0].y + m.groups[0].h > b.y + b.h);
  });

  it('fans out to both parallel members and back in, with an arrow into each target', () => {
    const m = miniLayout(steps);
    const into = m.links.filter((l) => l.side === 'in');
    assert.deepEqual(into.map((l) => `${l.gap}>${l.step}`), ['0>1', '0>2', '1>3']);
    assert.ok(into.every((l) => l.head));
    assert.deepEqual(m.links.filter((l) => l.side === 'out').map((l) => `${l.step}>${l.gap}`), ['0>0', '1>1', '2>1']);
  });

  it('draws the loop as an arc above the nodes, from review back to the parallel stage', () => {
    const m = miniLayout(steps);
    assert.equal(m.loops.length, 1);
    const l = m.loops[0];
    assert.deepEqual([l.from, l.to], [3, 1]);
    // 弧和标签在所有节点上方，整体高度留出了这条弧
    assert.ok(l.ly < Math.min(...m.groups.map((g) => g.y), ...m.nodes.map((n) => n.y)));
    assert.ok(l.ly >= 0);
    assert.ok(l.lx > m.nodes[1].x && l.lx < m.nodes[3].x + o.nodeW);
    const top = Math.min(...m.nodes.map((n) => n.y));
    assert.equal(m.height, top + 2 * o.nodeH + o.rowGap + o.groupPad);
  });

  it('keeps a straight line between single steps and no loop space when there is no loop', () => {
    const m = miniLayout([{}, {}]);
    assert.equal(m.loops.length, 0);
    assert.equal(m.height, o.nodeH);
    assert.equal(m.nodes[0].y, 0);
    assert.match(m.links[0].d, / L /);
    assert.deepEqual(miniLayout([]), { nodes: [], links: [], loops: [], groups: [], width: 0, height: 0 });
    // 指回同一段或更后面的循环不画
    assert.equal(miniLayout([{ group: 0 }, { group: 0, loopTo: 0 }]).loops.length, 0);
  });

  it('draws elbow links as square arcs with rounded corners, between the same end points as curves', () => {
    const ends = (d: string) => {
      const n = d.match(/-?\d+(?:\.\d+)?/g)!.map(Number);
      return [n[0], n[1], n[n.length - 2], n[n.length - 1]];
    };
    const curve = miniLayout(steps);
    const elbow = miniLayout(steps, { edge: 'elbow' });
    assert.equal(curve.links.length, elbow.links.length);
    elbow.links.forEach((l, j) => {
      const c = curve.links[j];
      assert.deepEqual([l.side, l.gap, l.step], [c.side, c.gap, c.step]);
      assert.deepEqual(ends(l.d), ends(c.d));
      assert.equal(l.head, c.head);
      assert.doesNotMatch(l.d, / C /);
    });
    // 分叉 / 汇合：每条都有一个圆角（Q），横平竖直
    const fan = elbow.links.filter((l) => l.d.includes('Q'));
    assert.equal(fan.length, 4);
    // 出去的先横着走：第一段终点和起点同一高度；进来的最后一段是横的（箭头水平进入）
    const out = elbow.links.find((l) => l.side === 'out' && l.step === 1)!;
    const p = out.d.match(/-?\d+(?:\.\d+)?/g)!.map(Number);
    assert.equal(p[1], p[3]);
    const into = elbow.links.find((l) => l.side === 'in' && l.step === 2)!;
    const q = into.d.match(/-?\d+(?:\.\d+)?/g)!.map(Number);
    assert.equal(q[q.length - 1], q[q.length - 3]);
    // 1→1 仍是一条直线
    assert.deepEqual(miniLayout([{}, {}], { edge: 'elbow' }).links.map((l) => l.d), miniLayout([{}, {}]).links.map((l) => l.d));
    // 拐角半径不超过短的那一段的一半
    const tight = miniLayout([{}, { group: 1 }, { group: 1 }], { edge: 'elbow', colGap: 8 });
    tight.links.forEach((l) => assert.ok(!/NaN/.test(l.d)));
  });
});

describe('per-loop retry counts', () => {
  const node = (id: string, x: number, role: FlowNode['role']): FlowNode => ({ id, agent: 'cc', model: '', effort: '', fast: false, x, y: 0, role });
  const nodes = [node('w1', 0, 'work'), node('r1', 300, 'review'), node('w2', 600, 'work'), node('r2', 900, 'review')];
  const fwd = [{ id: 'a', from: 'w1', to: 'r1' }, { id: 'b', from: 'r1', to: 'w2' }, { id: 'c', from: 'w2', to: 'r2' }];

  it('compileFlow carries each back edge\'s own count; a missing one leaves the flow default', () => {
    const steps = compileFlow({ nodes, frames: [], edges: [...fwd, { id: 'l1', from: 'r1', to: 'w1', max: 1 }, { id: 'l2', from: 'r2', to: 'w2' }] });
    assert.deepEqual(steps.map((s) => [s.loopTo, s.loopMax]), [[undefined, undefined], [0, 1], [undefined, undefined], [2, undefined]]);
  });

  it('sanitizeFlow clamps per-loop counts and drops junk; flowFromSteps keeps them', async () => {
    const { MAX_LOOPS, flowName, loopLimit, maxLoopOf } = await import('../shared/flow.ts');
    const f = sanitizeFlow({ nodes, edges: [...fwd, { from: 'r1', to: 'w1', max: 99 }, { from: 'r2', to: 'w2', max: 'x' }], maxLoops: -3 })!;
    assert.equal(f.maxLoops, 0);
    assert.equal(f.edges.find((e) => e.from === 'r1' && e.to === 'w1')!.max, MAX_LOOPS);
    assert.ok(!('max' in f.edges.find((e) => e.from === 'r2' && e.to === 'w2')!));
    assert.equal(sanitizeFlow({ nodes, edges: [{ from: 'r1', to: 'w1', max: -1 }] })!.edges[0].max, 0);
    assert.equal(sanitizeFlow({ nodes, edges: [] })!.maxLoops, 2, 'a missing default stays 2');
    const steps = compileFlow(f);
    assert.deepEqual(steps.map((s) => loopLimit(s, f.maxLoops)), [0, 5, 0, 0]);
    assert.equal(maxLoopOf(steps, f.maxLoops), 5);
    const back = compileFlow(flowFromSteps(steps, 'x', f.maxLoops));
    assert.deepEqual(back.map((s) => s.loopMax), [undefined, 5, undefined, undefined]);
    // 名字和一句话说明用各自的次数（名字取最大的）
    assert.match(flowName(steps, 0, 'en'), /↻5$/);
    assert.equal(flowSentence([{ agent: 'cx', model: '', role: 'work' }, { agent: 'cc', model: '', role: 'review', loopTo: 0, loopMax: 1 }], 3, 'en'),
      'Codex builds, Claude Code reviews and sends it back up to once.');
    assert.equal(flowSentence([{ agent: 'cx', model: '', role: 'work' }, { agent: 'cc', model: '', role: 'review', loopTo: 0, loopMax: 0 }], 3, 'en'),
      'Codex builds, Claude Code reviews.');
  });
});
