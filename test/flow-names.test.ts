// 流程库里的自动命名：旧版箭头串名字的一次性迁移、换语言时重新起名、保存时和别的流程错开
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { Flow, FlowStep } from '../shared/types.ts';
import { flowFromSteps } from '../shared/flow.ts';
import { tempDir } from './helpers.ts';

// 数据目录在 store 模块加载时确定，所以要先设好环境变量再导入
const home = tempDir('aga-home-');
process.env.AGA_HOME = home;
const { Orchestrator } = await import('../server/orchestrator.ts');
const { flush } = await import('../server/store.ts');

const FILE = join(home, 'state.json');
type NS = Omit<FlowStep, 'nodeId'>;
const S = (agent: string, role: FlowStep['role'], x: Partial<NS> = {}): NS => ({ agent, role, model: '', effort: '', fast: false, ...x });
const flow = (id: string, name: string, autoName: boolean | undefined, steps: NS[]): Flow => {
  const f = flowFromSteps(steps, name, 2, 'en');
  const out: Flow = { ...f, id, name };
  if (autoName === undefined) delete out.autoName; else out.autoName = autoName;
  return out;
};

/** 写一份 state.json 再新建 Orchestrator（不跑任何 agent） */
function boot(data: Record<string, unknown>) {
  flush();
  writeFileSync(FILE, JSON.stringify({ version: 1, tasks: [], health: {}, usage: {}, appProjects: {}, ...data }));
  return new Orchestrator({ run: () => { throw new Error('no runs in this test'); }, locate: () => null });
}
const saved = () => { flush(); return JSON.parse(readFileSync(FILE, 'utf8')); };
const names = (o: InstanceType<typeof Orchestrator>) => Object.fromEntries(o.state().flows.map((f) => [f.id, f.name]));

describe('flow library names', () => {
  // 流程库里新的在前：c 最新，a 最旧
  const library = () => [
    flow('c', 'Codex → Claude ↻2', true, [S('cx', 'work'), S('cc', 'review', { loopTo: 0 })]),
    flow('b', 'Codex builds', true, [S('cx', 'work')]),
    flow('u', 'My review loop', false, [S('cx', 'work'), S('cc', 'review', { loopTo: 0 })]),
    flow('a', 'Codex → Claude ↻2', true, [S('cx', 'work'), S('ag', 'review', { loopTo: 0, model: 'gemini-4-neon' })]),
  ];

  it('renames generated names once, oldest first, and leaves user names alone', () => {
    const o = boot({ settings: { lang: 'en' }, flows: library() });
    assert.deepEqual(names(o), { a: 'Review loop', b: 'Solo build', c: 'Review loop · Claude', u: 'My review loop' });
    const disk = saved();
    assert.equal(disk.flowNames, 2);
    assert.equal(disk.flows.find((f: Flow) => f.id === 'c').name, 'Review loop · Claude');

    // 已经迁移过：用户之后的改名（哪怕和自动名一样）不再被动
    disk.flows.find((f: Flow) => f.id === 'b').name = 'Kept as is';
    const again = boot(disk);
    assert.equal(names(again).b, 'Kept as is');
  });

  it('still migrates very old flows without autoName', () => {
    const old = [
      flow('x', 'Fix the refund cache bug in checkout', undefined, [S('cc', 'plan'), S('cx', 'work')]),
      flow('y', 'Mine', undefined, [S('cx', 'work')]),
    ];
    const o = boot({ settings: { lang: 'zh' }, flows: old });
    const fs = o.state().flows;
    assert.deepEqual(fs.map((f) => [f.id, f.name, f.autoName]), [['x', '先规划', true], ['y', 'Mine', false]]);
    assert.equal(saved().flowNames, 2);
  });

  it('re-localises generated names when the language changes', () => {
    const o = boot({ settings: { lang: 'en' }, flows: library(), flowNames: 2 });
    // 已迁移：名字原样
    assert.equal(names(o).c, 'Codex → Claude ↻2');
    o.updateSettings({ lang: 'zh' });
    assert.deepEqual(names(o), { a: '审查返工', b: '单人实现', c: '审查返工 · Claude', u: 'My review loop' });
    o.updateSettings({ lang: 'en' });
    assert.deepEqual(names(o), { a: 'Review loop', b: 'Solo build', c: 'Review loop · Claude', u: 'My review loop' });
  });

  it('gives a saved generated flow a name that does not clash', () => {
    const o = boot({ settings: { lang: 'en' }, flows: library() });
    const next = flow('d', 'whatever the client sent', true, [S('cx', 'work'), S('cc', 'review', { loopTo: 0 })]);
    assert.equal(o.saveFlow(next).name, 'Review loop 2', 'same builder and reviewer as c: only a number tells them apart');
    const other = flow('e', '', true, [S('cc', 'work')]);
    assert.equal(o.saveFlow(other).name, 'Solo build · Claude');
    // 再存一次（id 相同）：和自己不算重名，名字不变
    assert.equal(o.saveFlow({ ...other, name: 'x' }).name, 'Solo build · Claude');
    // 用户起的名字原样保存，哪怕和别的重名
    assert.equal(o.saveFlow(flow('f', 'Solo build', false, [S('cc', 'work')])).name, 'Solo build');
  });

  it('renames generated names when custom kinds change', () => {
    const seo = { id: 'c-seo1', base: 'work' as const, name: 'SEO', instructions: '' };
    // 分工记在节点上（不在框上）：分工的基础角色和节点的角色不一样时，分工不算
    const k = flow('k', 'Hand-set', true, [S('cx', 'work')]);
    k.nodes[0].kind = 'c-seo1';
    const lib = [
      k,
      flow('m', 'Solo SEO', false, [S('cc', 'work', { kind: 'c-seo1' })]),
    ];
    const o = boot({ settings: { lang: 'en', customRoles: [seo] }, flows: lib, flowNames: 2 });
    // 同样的内容再发一次：没变，不重新起名
    o.updateSettings({ customRoles: [{ ...seo }] });
    assert.equal(names(o).k, 'Hand-set');
    // 改了类型的名字：自动起的名字跟着改，用户起的不动
    o.updateSettings({ customRoles: [{ ...seo, name: 'Search' }] });
    assert.deepEqual(names(o), { k: 'Solo Search', m: 'Solo SEO' });
    assert.equal(saved().flows.find((f: Flow) => f.id === 'k').name, 'Solo Search');
    // 换了基础角色：流程的形状也变了
    o.updateSettings({ customRoles: [{ ...seo, name: 'Search', base: 'plan' }] });
    assert.equal(names(o).k, 'Solo build');
    o.updateSettings({ customRoles: [{ ...seo, name: 'Search' }] });
    assert.equal(names(o).k, 'Solo Search');
    // 删掉类型：名字里不再是旧的类型名字
    o.updateSettings({ customRoles: [] });
    assert.ok(!names(o).k.includes('Search'), names(o).k);
  });
});
