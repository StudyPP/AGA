import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { FRAME_GAP, MINI_OPTS, NAME_MAX, NODE_W, compileFlow, flowFromSteps, flowName, flowSentence, kindOf, miniLayout, nameWidth, prettyModel, roleOf, sanitizeFlow, uniqueFlowName } from '../shared/flow.ts';
import { routePrompt, type RouteContext } from '../shared/router.ts';
import type { Flow, FlowNode, FlowStep, RoleKind } from '../shared/types.ts';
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

  it('keeps unnamed work with the agent named to do it, not the selected executor', () => {
    const other: RouteContext = { ...ctx, executor: 'cx', reviewer: null };
    // 选中的是 Codex，但描述里说了用 Claude：后面没点名的“做”“写”还是 Claude 的
    assert.equal(brief(routePrompt('用claude做这是一次测试，请严格按下面做，不要修改任何文件：\n1. 同时启动 2 个子 agent（不要自己做）\n2. 写一个总结', other).steps), 'cc/work');
    // 审查之后再改：回到做事的那个，不是审查者
    assert.equal(brief(routePrompt('claude 写一个脚本，然后 codex 审查，再修改', other).steps), 'cc/work → cx/review → cc/work');
    // 没人点名做事时照旧交给选中的执行者
    assert.equal(brief(routePrompt('写一个脚本，然后 claude 审查', other).steps), 'cx/work → cc/review');
  });

  it('does nothing when no agent is named', () => {
    assert.equal(routePrompt('帮我看看这个 bug 怎么修', ctx).matched, false);
  });

  it('works in English', () => {
    assert.equal(brief(routePrompt('Have Codex implement it, then Claude reviews', ctx).steps), 'cx/work → cc/review');
    // 动词带 s、ed：“Claude Code plans”不能因为名字里的 code 当成“做”
    assert.equal(brief(routePrompt('Claude Code plans, Codex builds, then Claude Code reviews: add a break timer', ctx).steps), 'cc/plan → cx/work → cc/review');
    assert.equal(brief(routePrompt('Claude planned it; now Codex writes it', ctx).steps), 'cc/plan → cx/work');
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

  it('never loops or grades a summary step', () => {
    const node = (id: string, x: number, p: Partial<FlowNode> = {}): FlowNode => ({ id, agent: 'cc', model: '', effort: '', fast: false, x, y: 0, ...p });
    const goal = { goal: '', levels: [{ name: 'ok', desc: '', action: 'continue' as const }, { name: 'bad', desc: '', action: 'loop' as const }] };
    const steps = compileFlow({
      nodes: [node('w', 0, { role: 'work' }), node('r', 300, { role: 'review', goal }), node('s', 600, { role: 'review', kind: 'summary', goal })],
      frames: [], edges: [{ id: 'e1', from: 'w', to: 'r' }, { id: 'e2', from: 'r', to: 's' }, { id: 'e3', from: 's', to: 'w' }, { id: 'e4', from: 'r', to: 'w' }],
    });
    assert.deepEqual(steps.map((s) => [s.nodeId, s.role, s.kind ?? '', s.loopTo ?? null, !!s.goal]), [['w', 'work', '', null, false], ['r', 'review', '', 0, true], ['s', 'review', 'summary', null, false]]);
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
    assert.equal(folderUri('C:\\Users\\me\\Desktop\\写点啥'), 'file:///c%3A/Users/me/Desktop/%E5%86%99%E7%82%B9%E5%95%A5');
    const dir = mkdtempSync(join(tmpdir(), 'agy-projects-'));
    const id = ensureAgyProject('C:\\code\\demo', dir);
    assert.equal(ensureAgyProject('c:/code/demo', dir), id, 'finds the existing project');
    const p = JSON.parse(readFileSync(join(dir, readdirSync(dir)[0]), 'utf8'));
    assert.deepEqual(p.projectResources.resources, [{ folderUri: 'file:///c%3A/code/demo' }]);
    assert.equal(p.name, 'demo');
  });
});

describe('flow names', () => {
  type NS = Pick<FlowStep, 'agent' | 'model' | 'role' | 'kind' | 'loopTo' | 'loopMax' | 'group'>;
  const S = (agent: string, role: 'plan' | 'work' | 'review', x: Partial<NS> = {}): NS => ({ agent, model: '', role, ...x });
  const both = (steps: NS[], en: string, zh: string, maxLoops = 2, custom: RoleKind[] = []) => {
    assert.equal(flowName(steps, maxLoops, 'en', custom), en);
    assert.equal(flowName(steps, maxLoops, 'zh', custom), zh);
  };
  /** 流程库里的一个流程（按步骤排好画布） */
  const lib = (steps: NS[], extra: Partial<Flow> = {}): Flow => {
    const f = flowFromSteps(steps.map((s) => ({ effort: '', fast: false, ...s })), '', 2, 'en');
    return { ...f, ...extra };
  };

  it('reads model names nicely and keeps autoName only for generated names', () => {
    assert.equal(prettyModel('gpt-6-luna'), 'GPT-6 Luna');
    assert.equal(prettyModel('claude-opus-5-5'), 'Opus 5.5');
    const f = flowFromSteps([{ ...S('cc', 'plan', { model: 'haiku' }), effort: '', fast: false }, { ...S('cx', 'work'), effort: '', fast: false }], '', 2, 'zh');
    assert.equal(f.autoName, true);
    assert.equal(f.name, '先规划');
    assert.equal(flowFromSteps([{ ...S('cx', 'work'), effort: '', fast: false }], '我的流程', 2).autoName, undefined);
    assert.equal(flowFromSteps([{ ...S('cx', 'work'), effort: '', fast: false }], '我的流程', 2).name, '我的流程');
    assert.equal(flowName([], 2, 'en'), '');
  });

  it('names one builder by what it makes', () => {
    both([S('cx', 'work')], 'Solo build', '单人实现');
    both([S('cx', 'work', { kind: 'coding' })], 'Solo build', '单人实现');
    both([S('cc', 'work', { kind: 'writing' })], 'Solo writing', '单人写作');
    both([S('ag', 'work', { kind: 'design' })], 'Solo UI', '单人做界面');
    both([S('cx', 'work', { kind: 'data' })], 'Solo analysis', '单人分析');
    both([S('cx', 'work', { kind: 'testing' })], 'Solo tests', '单人写测试');
  });

  it('names plan-first flows by the kind of plan and work', () => {
    both([S('cc', 'plan'), S('cx', 'work')], 'Plan first', '先规划');
    both([S('cc', 'plan', { kind: 'research' }), S('cx', 'work')], 'Research first', '先调研');
    both([S('cc', 'plan', { kind: 'architecture' }), S('cx', 'work')], 'Spec first', '先出方案');
    both([S('cc', 'plan', { kind: 'breakdown' }), S('cx', 'work')], 'Break down first', '先拆分');
    both([S('cc', 'plan'), S('cx', 'work', { kind: 'writing' })], 'Plan, then write', '先规划再写作');
    both([S('cc', 'plan'), S('cx', 'work', { kind: 'design' })], 'Plan, then do the UI', '先规划再做界面');
    both([S('cc', 'plan'), S('cx', 'work', { kind: 'data' })], 'Plan, then analyze', '先规划再分析');
    both([S('cc', 'plan'), S('cx', 'work', { kind: 'testing' })], 'Plan, then test', '先规划再写测试');
  });

  it('tells cross review from self review, with and without a loop', () => {
    both([S('cx', 'work'), S('cc', 'review')], 'Second opinion', '交叉审查');
    both([S('cx', 'work'), S('cc', 'review', { loopTo: 0 })], 'Review loop', '审查返工');
    both([S('cx', 'work'), S('cx', 'review')], 'Self-check', '自查');
    both([S('cx', 'work'), S('cx', 'review', { loopTo: 0 })], 'Self-review loop', '自查返工');
    // 同一个软件、两个不同的模型 = 交叉
    both([S('cc', 'work', { model: 'sonnet' }), S('cc', 'review', { model: 'opus', loopTo: 0 })], 'Review loop', '审查返工');
    // 没设模型算同一个
    both([S('cc', 'work', { model: 'sonnet' }), S('cc', 'review', { loopTo: 0 })], 'Self-review loop', '自查返工');
    // 循环次数是 0 = 没有循环
    both([S('cx', 'work'), S('cc', 'review', { loopTo: 0, loopMax: 0 })], 'Second opinion', '交叉审查');
    both([S('cx', 'work'), S('cc', 'review', { loopTo: 0 })], 'Second opinion', '交叉审查', 0);
    // 代码审查是默认的审查，不算专门目标
    both([S('cx', 'work'), S('cc', 'review', { kind: 'code-review' })], 'Second opinion', '交叉审查');
  });

  it('names reviews with a goal, panels and chains', () => {
    both([S('cx', 'work'), S('cc', 'review', { kind: 'security' })], 'Security check', '安全审查');
    both([S('cx', 'work'), S('cc', 'review', { kind: 'security', loopTo: 0 })], 'Security check loop', '安全审查返工');
    both([S('cx', 'work'), S('cc', 'review', { kind: 'acceptance' })], 'Goal check', '验收');
    both([S('cx', 'work'), S('cc', 'review', { kind: 'design-review' })], 'Design review', '设计审查');
    both([S('cx', 'work'), S('cc', 'review', { kind: 'proofread', loopTo: 0 })], 'Proofread loop', '校对返工');
    both([S('cx', 'work'), S('cc', 'review', { group: 1 }), S('ag', 'review', { group: 1 })], 'Panel review', '多方会审');
    both([S('cx', 'work'), S('cc', 'review', { group: 1, loopTo: 0 }), S('ag', 'review', { group: 1 })], 'Panel review loop', '会审返工');
    both([S('cx', 'work'), S('cc', 'review'), S('ag', 'review', { kind: 'security' })], 'Double check', '双重审查');
    both([S('cx', 'work'), S('cc', 'review'), S('ag', 'review'), S('cx', 'review', { loopTo: 0 })], 'Triple check loop', '三重审查返工');
    both([S('cx', 'work'), S('cc', 'review'), S('ag', 'review'), S('cx', 'review'), S('cc', 'review')], '4-pass review', '四重审查');
    // 最后的总结不算一轮审查：按前面的形状起名，再加“再总结”
    both([S('cx', 'work'), S('cc', 'review'), S('cc', 'review', { kind: 'summary' })], 'Second opinion + summary', '交叉审查再总结');
    both([S('cx', 'work'), S('cc', 'review', { kind: 'proofread', loopTo: 0 }), S('ag', 'review', { kind: 'summary' })], 'Proofread loop + summary', '校对返工再总结');
    // 放不下时不加
    both([S('cx', 'work'), S('cc', 'review', { kind: 'security', loopTo: 0 }), S('ag', 'review', { kind: 'summary' })], 'Security check loop', '安全审查返工再总结');
    both([S('cx', 'work'), S('cc', 'review', { kind: 'summary' })], 'Solo build + summary', '单人实现再总结');
    both([S('cc', 'review', { kind: 'summary' })], 'Summary', '总结');
  });

  it('names parallel builders: a race, a split, a relay', () => {
    both([S('cx', 'work', { group: 0 }), S('cc', 'work', { group: 0 })], '2 in parallel', '两路并行');
    both([S('cx', 'work', { group: 0 }), S('cc', 'work', { group: 0 }), S('ag', 'work', { group: 0 }), S('cc', 'review')], 'Best of 3', '三选一');
    both([S('cx', 'work', { group: 0 }), S('cc', 'work', { group: 0 }), S('cc', 'review', { loopTo: 0 })], 'Best of 2, refined', '二选一再打磨');
    both([S('cx', 'work', { group: 0, kind: 'writing' }), S('cc', 'work', { group: 0, kind: 'coding' })], 'Write + code', '写作+代码');
    both([S('ag', 'work', { group: 0, kind: 'design' }), S('cc', 'work', { group: 0 })], 'UI + code', '界面+代码');
    both([S('cx', 'work', { group: 0, kind: 'writing' }), S('cc', 'work', { group: 0 }), S('ag', 'review')], 'Write + code, reviewed', '写作+代码再审查');
    both([S('cx', 'work', { group: 0, kind: 'writing' }), S('cc', 'work', { group: 0 }), S('ag', 'review', { loopTo: 0 })], 'Write + code, review loop', '写作+代码再审查返工');
    both([S('cx', 'work', { group: 0, kind: 'writing' }), S('cc', 'work', { group: 0 }), S('ag', 'review', { kind: 'security' })], 'Write + code, security check', '写作+代码再安全审查');
    both([S('cx', 'work', { kind: 'coding' }), S('cc', 'work', { kind: 'testing' })], 'Code, then test', '先代码后测试');
    both([S('cx', 'work'), S('cc', 'work')], 'Relay build', '接力实现');
    both([S('cx', 'work'), S('cc', 'work'), S('ag', 'work'), S('cx', 'work')], '4-step relay', '四棒接力');
    both([S('cx', 'work'), S('cc', 'work'), S('ag', 'review', { loopTo: 0 })], 'Relay build, review loop', '接力实现再审查返工');
  });

  it('names flows without a builder', () => {
    both([S('cc', 'review')], 'Review only', '只做审查');
    both([S('cc', 'review', { kind: 'security' })], 'Security check', '安全审查');
    both([S('cc', 'review', { group: 0 }), S('ag', 'review', { group: 0 })], 'Panel review', '多方会审');
    both([S('cc', 'plan')], 'Plan only', '只做规划');
    both([S('cc', 'plan', { kind: 'research' })], 'Research only', '只做调研');
    both([S('cc', 'plan', { kind: 'architecture' })], 'Spec only', '只出方案');
    both([S('cc', 'plan', { kind: 'breakdown' })], 'Breakdown only', '只拆分任务');
    both([S('cc', 'plan', { group: 0 }), S('cx', 'plan', { group: 0 })], 'Joint plan', '多方规划');
    both([S('cc', 'plan'), S('cx', 'plan')], 'Two-round plan', '两轮规划');
    both([S('cc', 'plan'), S('cx', 'review')], 'Plan check', '方案把关');
    both([S('cc', 'plan'), S('cx', 'review', { loopTo: 0 })], 'Plan polish', '方案打磨');
  });

  it('names review-first, staged and irregular flows', () => {
    both([S('cc', 'review'), S('cx', 'work')], 'Review, then fix', '先审查再修改');
    both([S('cc', 'review'), S('cx', 'work'), S('cc', 'review')], 'Review, fix, recheck', '审查后修改再复查');
    both([S('cx', 'work'), S('cc', 'review'), S('cx', 'work'), S('cc', 'review')], 'Staged review', '逐段审查');
    both([S('cc', 'plan'), S('cx', 'work'), S('cc', 'review'), S('cx', 'work'), S('cc', 'review')], 'Planned staged review', '规划后逐段审查');
    both([S('cx', 'work'), S('cc', 'plan'), S('cx', 'work')], 'Build, plan, build', '实现、规划、实现');
    both([S('cx', 'work'), S('cc', 'plan'), S('cx', 'work'), S('cc', 'plan'), S('cx', 'work')], 'Build, plan, build, …', '实现、规划、实现、…');
    // 一段里有计划也有执行：按执行算
    both([S('cc', 'plan', { group: 0 }), S('cx', 'work', { group: 0 }), S('cc', 'review')], 'Second opinion', '交叉审查');
    // 结尾再执行一次 = 收尾
    both([S('cx', 'work'), S('cc', 'review', { loopTo: 0 }), S('wb', 'work')], 'Review loop + wrap-up', '审查返工再收尾');
  });

  it('puts the plan in front', () => {
    both([S('cc', 'plan'), S('cx', 'work'), S('cc', 'review', { loopTo: 1 })], 'Planned review loop', '规划后审查返工');
    both([S('cc', 'plan', { kind: 'research' }), S('cx', 'work'), S('cc', 'review')], 'Researched second opinion', '调研后交叉审查');
    both([S('cc', 'plan'), S('cx', 'work', { group: 1 }), S('cc', 'work', { group: 1 })], 'Planned 2 in parallel', '规划后两路并行');
    both([S('cc', 'plan'), S('cx', 'work'), S('cc', 'review', { kind: 'security' })], 'Planned security check', '规划后安全审查');
  });

  it('names the five flows from a real library as agreed', () => {
    const fixtures: [NS[], string, string][] = [
      [[S('cc', 'plan', { model: 'opus' }), S('cx', 'work', { model: 'gpt-6.2-sol', kind: 'coding', group: 1 }), S('cc', 'work', { kind: 'coding', group: 1 }),
        S('cc', 'review', { model: 'opus', kind: 'code-review', loopTo: 1 })], 'Planned best of 2, refined', '规划后二选一再打磨'],
      [[S('cc', 'plan', { model: 'opus' }), S('cc', 'plan', { model: 'opus' }), S('cx', 'work', { model: 'gpt-6.2-sol', kind: 'writing', group: 2 }),
        S('cc', 'work', { model: 'claude-sonnet-5', kind: 'coding', group: 2 }), S('ag', 'review', { model: 'gemini-4-neon', kind: 'code-review', loopTo: 2, loopMax: 2 }),
        S('wb', 'work')], 'Write + code, review loop', '规划后写作+代码再审查返工'],
      [[S('cx', 'work')], 'Solo build', '单人实现'],
      [[S('cc', 'plan', { model: 'sonnet' }), S('cx', 'work'), S('ag', 'review', { model: 'gemini-4-neon' })], 'Planned second opinion', '规划后交叉审查'],
      [[S('cc', 'plan', { model: 'opus' }), S('cx', 'work', { model: 'gpt-6.2-sol' }), S('cc', 'review', { model: 'opus', loopTo: 1 })], 'Planned review loop', '规划后审查返工'],
    ];
    for (const [steps, en, zh] of fixtures) {
      // 经过画布再编译一次，和流程库里存的一样
      const f = lib(steps);
      both(compileFlow(f), en, zh, f.maxLoops);
    }
    // 互不重名：不加区分词
    const all = fixtures.map(([steps]) => ({ ...lib(steps), autoName: true }));
    assert.deepEqual(all.map((f) => uniqueFlowName(f, all, 'en')), fixtures.map(([, en]) => en));
    assert.deepEqual(all.map((f) => uniqueFlowName(f, all, 'zh')), fixtures.map(([, , zh]) => zh));
  });

  it('keeps every name short and free of agents, models and arrows', () => {
    let seed = 7;
    const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
    const agents = ['cc', 'cx', 'ag', 'gm', 'wb'];
    const models = ['', 'opus', 'sonnet', 'gpt-6.2-sol', 'gemini-4-neon'];
    const kinds: Record<string, (string | undefined)[]> = {
      plan: [undefined, 'research', 'architecture', 'breakdown'],
      work: [undefined, 'coding', 'design', 'writing', 'data', 'testing'],
      review: [undefined, 'code-review', 'security', 'acceptance', 'design-review', 'proofread', 'summary'],
    };
    const banned = /→|↻|Claude|Codex|Antigravity|Gemini|WorkBuddy|Opus|Sonnet|GPT/;
    for (let i = 0; i < 200; i++) {
      const steps: NS[] = [];
      const n = 1 + rnd(9);
      while (steps.length < n) {
        const role = (['plan', 'work', 'review'] as const)[rnd(3)];
        const width = rnd(4) === 0 ? 2 + rnd(3) : 1;
        const g = width > 1 ? steps.length : undefined;
        for (let k = 0; k < width; k++) {
          const s = S(agents[rnd(agents.length)], role, { model: models[rnd(models.length)], kind: kinds[role][rnd(kinds[role].length)], group: g });
          if (role === 'review' && rnd(2) && steps.length) { s.loopTo = rnd(steps.length); if (rnd(3) === 0) s.loopMax = rnd(4); }
          steps.push(s);
        }
      }
      for (const lang of ['en', 'zh'] as const) {
        const name = flowName(steps, rnd(4), lang);
        assert.ok(name && nameWidth(name) <= NAME_MAX, `${name} (${nameWidth(name)})`);
        assert.doesNotMatch(name, banned);
      }
    }
  });

  it('measures CJK as two columns', () => {
    assert.equal(nameWidth('Review loop'), 11);
    assert.equal(nameWidth('审查返工'), 8);
    assert.equal(nameWidth('写作+代码'), 9);
    assert.equal(nameWidth('Ａ…·'), 4);
  });

  it('uses custom kind names as they are written, trimmed', () => {
    const custom: RoleKind[] = [
      { id: 'seo', base: 'work', name: 'SEO', instructions: '' },
      { id: 'translate', base: 'work', name: 'Translate', instructions: '' },
      { id: 'a11y', base: 'review', name: 'a11y (WCAG 2.2)', instructions: '' },
      { id: 'legal', base: 'review', name: 'Legal check', instructions: '' },
      { id: 'blank', base: 'work', name: '', instructions: '' },
      { id: 'long', base: 'work', name: 'Localization and more', instructions: '' },
      { id: 'scope', base: 'plan', name: 'Scoping / sizing', instructions: '' },
    ];
    both([S('cx', 'work', { group: 0, kind: 'seo' }), S('cc', 'work', { group: 0, kind: 'translate' })], 'SEO + Translate', 'SEO+Translate', 2, custom);
    both([S('cx', 'work', { kind: 'seo' })], 'Solo SEO', '单人SEO', 2, custom);
    both([S('cx', 'work', { kind: 'blank' })], 'Solo blank', '单人blank', 2, custom);
    both([S('cx', 'work', { kind: 'long' })], 'Solo Localization', '单人Localization', 2, custom);
    both([S('cx', 'work'), S('cc', 'review', { kind: 'a11y' })], 'a11y review', 'a11y审查', 2, custom);
    both([S('cx', 'work'), S('cc', 'review', { kind: 'legal', loopTo: 0 })], 'Legal check loop', 'Legal check返工', 2, custom);
    both([S('cc', 'plan', { kind: 'scope' })], 'Scoping only', '只做Scoping', 2, custom);
    both([S('cc', 'plan'), S('cx', 'work'), S('cc', 'review', { kind: 'a11y' })], 'Planned a11y review', '规划后a11y审查', 2, custom);
    both([S('cx', 'work', { group: 0, kind: 'seo' }), S('cc', 'work', { group: 0 }), S('ag', 'review', { kind: 'legal' })], 'SEO + code, Legal check', 'SEO+代码再Legal check', 2, custom);
  });

  it('adds who does it when two flows would share a name', () => {
    const codex = lib([S('cx', 'work')], { id: 'a', autoName: true });
    const claude = lib([S('cc', 'work')], { id: 'b', autoName: true });
    codex.name = uniqueFlowName(codex, [], 'en');
    assert.equal(codex.name, 'Solo build');
    claude.name = uniqueFlowName(claude, [codex], 'en');
    assert.equal(claude.name, 'Solo build · Claude');
    // 自己不和自己比：重算还是同一个名字
    assert.equal(uniqueFlowName(codex, [codex, claude], 'en'), 'Solo build');
    // 执行的人一样：用审查的人区分
    const a = lib([S('cx', 'work'), S('cc', 'review', { model: 'opus', loopTo: 0 })], { id: 'a', autoName: true });
    a.name = 'Review loop';
    const b = lib([S('cx', 'work'), S('ag', 'review', { model: 'gemini-4-neon', loopTo: 0 })], { id: 'b', autoName: true });
    assert.equal(uniqueFlowName(b, [a], 'en'), 'Review loop · Gemini 4 Neon');
    assert.equal(uniqueFlowName(b, [a], 'zh'), '审查返工', 'a different name in the other language does not clash');
    // 只差强度或循环次数：加编号
    const c = lib([S('cx', 'work'), S('cc', 'review', { model: 'opus', loopTo: 0 })], { id: 'c', autoName: true });
    assert.equal(uniqueFlowName(c, [a], 'en'), 'Review loop 2');
    assert.equal(uniqueFlowName(c, [a, { ...c, id: 'd', name: 'Review loop 2' }], 'en'), 'Review loop 3');
    // 用户自己起的同名流程只占名字，不当对手：第一个区分词就能用
    const mine = lib([S('cx', 'work')], { id: 'm', name: 'Solo build', autoName: false });
    assert.equal(uniqueFlowName(lib([S('cx', 'work')], { id: 'n', autoName: true }), [mine], 'en'), 'Solo build · Codex');
    // 没有节点：名字不动
    assert.equal(uniqueFlowName({ ...codex, id: 'e', nodes: [], name: 'Untitled flow' }, [codex], 'en'), 'Untitled flow');
  });

  it('falls back to the agent name when the model name is too wide', () => {
    const steps = [S('cx', 'work', { model: 'gpt-6.2-sol-extra-long-name' }), S('cc', 'review', { loopTo: 0, kind: 'security' })];
    const a = lib([S('cc', 'work'), S('cc', 'review', { loopTo: 0, kind: 'security' })], { id: 'a', name: 'Security check loop', autoName: true });
    const b = lib(steps, { id: 'b', autoName: true });
    assert.equal(uniqueFlowName(b, [a], 'en'), 'Security check loop · Codex');
  });

  it('keeps a name that still tells the flow apart when other flows are added later', () => {
    // 保存一个流程：和流程库里别的流程错开，再放进流程库（新的在前）
    const library: Flow[] = [];
    const save = (f: Flow) => {
      f.name = uniqueFlowName(f, library, 'en');
      const i = library.findIndex((x) => x.id === f.id);
      if (i >= 0) library[i] = f; else library.unshift(f);
      return f.name;
    };
    const a = lib([S('cx', 'work')], { id: 'a', autoName: true });
    const b = lib([S('cc', 'work')], { id: 'b', autoName: true });
    const c = lib([S('cc', 'work')], { id: 'c', autoName: true });
    assert.deepEqual([save(a), save(b), save(c)], ['Solo build', 'Solo build · Claude', 'Solo build 2']);
    // 拖动 b 的一个节点、重新保存：名字不变（以前会变成 “Solo build 3”）
    assert.equal(save({ ...b, nodes: b.nodes.map((n) => ({ ...n, x: n.x + 10 })) }), 'Solo build · Claude');
    assert.equal(save({ ...c }), 'Solo build 2');
    library.length = 0;
    const r1 = lib([S('cx', 'work'), S('cc', 'review', { model: 'opus', loopTo: 0 })], { id: 'r1', autoName: true });
    const r2 = lib([S('cx', 'work'), S('ag', 'review', { model: 'gemini-4-neon', loopTo: 0 })], { id: 'r2', autoName: true });
    const r3 = lib([S('cx', 'work'), S('ag', 'review', { model: 'gemini-4-neon', loopTo: 0 })], { id: 'r3', autoName: true });
    assert.deepEqual([save(r1), save(r2), save(r3)], ['Review loop', 'Review loop · Gemini 4 Neon', 'Review loop 2']);
    assert.equal(save({ ...r2 }), 'Review loop · Gemini 4 Neon');
    assert.equal(save({ ...r3 }), 'Review loop 2');
    // 编号的流程换了审查的人、能区分了：换成区分词
    assert.equal(save(lib([S('cx', 'work'), S('cc', 'review', { model: 'sonnet', loopTo: 0 })], { id: 'r3', name: 'Review loop 2', autoName: true })), 'Review loop · Sonnet');
    // 占着基础名字的流程删掉了：下次保存拿回基础名字
    library.splice(library.findIndex((x) => x.id === 'r1'), 1);
    assert.equal(save({ ...r2, name: 'Review loop · Gemini 4 Neon' }), 'Review loop');
  });

  it('keeps numbered names within the width cap', () => {
    const steps = [S('cc', 'plan'), S('cx', 'work', { kind: 'coding' }), S('cc', 'work', { kind: 'testing' }), S('cc', 'review', { loopTo: 0, kind: 'security' })];
    const a = lib(steps, { id: 'a', autoName: true });
    const b = lib(steps, { id: 'b', autoName: true });
    a.name = uniqueFlowName(a, [], 'en');
    assert.equal(a.name, 'Code, then test, security c…');
    const n2 = uniqueFlowName(b, [a], 'en');
    assert.equal(n2, 'Code, then test, security… 2');
    assert.ok(nameWidth(n2) <= NAME_MAX);
    // 重算：编号的名字原样保留
    assert.equal(uniqueFlowName({ ...b, name: n2 }, [a], 'en'), n2);
    // 一模一样的流程很多时：两位数的编号也不超
    const many: Flow[] = [a];
    for (let i = 0; i < 12; i++) {
      const f = lib(steps, { id: `m${i}`, autoName: true });
      f.name = uniqueFlowName(f, many, 'en');
      assert.ok(nameWidth(f.name) <= NAME_MAX, f.name);
      many.push(f);
    }
    assert.equal(new Set(many.map((f) => f.name)).size, many.length);
    assert.ok(many.some((f) => f.name.endsWith(' 13')));
    // 中文：宽 28 的基础名字加编号
    const zhSteps = [S('cx', 'work', { group: 0, kind: 'writing' }), S('cc', 'work', { group: 0 }), S('ag', 'work', { group: 0, kind: 'testing' }), S('cc', 'review', { loopTo: 0, kind: 'security' })];
    const za = lib(zhSteps, { id: 'za', autoName: true });
    za.name = uniqueFlowName(za, [], 'zh');
    const zb = uniqueFlowName(lib(zhSteps, { id: 'zb', autoName: true }), [za], 'zh');
    assert.ok(nameWidth(zb) <= NAME_MAX, zb);
    assert.ok(zb.endsWith(' 2'), zb);
  });

  it('does not double the review word for zh custom review kinds', () => {
    const custom: RoleKind[] = [
      { id: 'legal', base: 'review', name: '法务审核', instructions: '' },
      { id: 'again', base: 'review', name: '复核', instructions: '' },
      { id: 'gate', base: 'review', name: '上线把关', instructions: '' },
      { id: 'brand', base: 'review', name: '品牌', instructions: '' },
    ];
    both([S('cx', 'work'), S('cc', 'review', { kind: 'legal' })], '法务审核 review', '法务审核', 2, custom);
    both([S('cx', 'work'), S('cc', 'review', { kind: 'legal', loopTo: 0 })], '法务审核 review loop', '法务审核返工', 2, custom);
    both([S('cx', 'work'), S('cc', 'review', { kind: 'again' })], '复核 review', '复核', 2, custom);
    both([S('cx', 'work'), S('cc', 'review', { kind: 'gate', loopTo: 0 })], '上线把关 review loop', '上线把关返工', 2, custom);
    both([S('cx', 'work'), S('cc', 'review', { kind: 'brand' })], '品牌 review', '品牌审查', 2, custom);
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
    // 总结：便宜、快的模型
    const sum = recommend('review', 'summary', { cc: [m('opus'), m('sonnet'), m('haiku')], cx: [m('gpt-5'), m('gpt-5-mini')] } as any);
    assert.deepEqual(sum.map((p) => [p.agent, p.model, p.effort]).slice(0, 3), [['cc', 'sonnet', undefined], ['cc', 'haiku', undefined], ['cx', 'gpt-5-mini', 'low']]);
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
    const { MAX_LOOPS, loopLimit, maxLoopOf } = await import('../shared/flow.ts');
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
    assert.equal(flowName(steps, 0, 'en'), 'Staged review');
    // 名字里的循环看各条自己的次数：默认 0 次但这条设了 5 次 = 有循环
    assert.equal(flowName(steps.slice(0, 2), 0, 'en'), 'Self-review loop');
    assert.equal(flowName([steps[0], { ...steps[1], loopMax: 0 }], 3, 'en'), 'Self-check');
    assert.equal(flowSentence([{ agent: 'cx', model: '', role: 'work' }, { agent: 'cc', model: '', role: 'review', loopTo: 0, loopMax: 1 }], 3, 'en'),
      'Codex builds, Claude Code reviews and sends it back up to once.');
    assert.equal(flowSentence([{ agent: 'cx', model: '', role: 'work' }, { agent: 'cc', model: '', role: 'review', loopTo: 0, loopMax: 0 }], 3, 'en'),
      'Codex builds, Claude Code reviews.');
  });
});
