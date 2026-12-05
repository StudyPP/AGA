import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { compileFlow, flowFromSteps, roleOf, sanitizeFlow } from '../shared/flow.ts';
import { routePrompt, type RouteContext } from '../shared/router.ts';
import type { FlowStep } from '../shared/types.ts';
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
