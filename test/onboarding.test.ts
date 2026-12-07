import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import type { AgentInfo, AppState, Onboarding, Settings, TaskSummary } from '../shared/types.ts';
import { CATALOG } from '../shared/agents.ts';
import {
  WIZARD_STEPS, agentsPatch, checklist, checklistVisible, closePatch, doneCount, hideChecklistPatch, langFromNavigator, needsFinish,
  pickRoles, reopenPatch, restartPatch, resumeStep, shouldShowWizard, stepPatch, wizardPending,
} from '../web/src/onboardingFlow.ts';
import * as OB from '../web/src/strings/onboarding.ts';

const CAT = CATALOG.map((e) => e.id);
const ob = (o: Partial<Onboarding> = {}): Onboarding => ({ v: 1, closedAt: null, step: 0, ...o });

describe('onboarding: when the wizard shows', () => {
  it('shows for never-run and reopened, not for closed', () => {
    assert.equal(wizardPending(undefined), true);
    assert.equal(wizardPending(ob({ step: 2 })), true);
    assert.equal(wizardPending(ob({ closedAt: 5, outcome: 'later' })), false);
    assert.equal(wizardPending(ob({ closedAt: 9, outcome: 'upgraded', step: 4 })), false);
  });
  it('only on the home view after the intro', () => {
    assert.equal(shouldShowWizard(undefined, { home: true, introDone: true }), true);
    assert.equal(shouldShowWizard(undefined, { home: false, introDone: true }), false);
    assert.equal(shouldShowWizard(undefined, { home: true, introDone: false }), false);
    assert.equal(shouldShowWizard(ob({ closedAt: 1 }), { home: true, introDone: true }), false);
  });
});

describe('onboarding: step persistence and resume', () => {
  it('resumes at the saved step, from the start when finished or bad', () => {
    assert.equal(resumeStep(undefined), 0);
    assert.equal(resumeStep(ob({ step: 2 })), 2);
    assert.equal(resumeStep(ob({ step: WIZARD_STEPS - 1 })), 3);
    assert.equal(resumeStep(ob({ step: 4 })), 0);
    assert.equal(resumeStep(ob({ step: 1.5 })), 0);
    assert.equal(resumeStep(ob({ step: -1 })), 0);
  });
  it('step patch keeps outcome and hidden checklist, stays open', () => {
    assert.deepEqual(stepPatch(undefined, 1), { v: 1, closedAt: null, step: 1 });
    assert.deepEqual(stepPatch(ob({ closedAt: null, outcome: 'later', checklistHidden: true, step: 1 }), 2),
      { v: 1, closedAt: null, step: 2, outcome: 'later', checklistHidden: true });
    assert.equal(stepPatch(undefined, 99).step, 10);
  });
  it('close patch records outcome, time and step', () => {
    assert.deepEqual(closePatch(ob({ step: 2 }), 'later', 2, 1000), { v: 1, closedAt: 1000, outcome: 'later', step: 2 });
    assert.deepEqual(closePatch(ob({ outcome: 'later', checklistHidden: true }), 'done', 4, 7), { v: 1, checklistHidden: true, closedAt: 7, outcome: 'done', step: 4 });
  });
  it('reopen resumes later/skipped, restarts done/upgraded', () => {
    assert.deepEqual(reopenPatch(ob({ closedAt: 5, outcome: 'later', step: 2 })), { v: 1, closedAt: null, step: 2, outcome: 'later' });
    assert.equal(reopenPatch(ob({ closedAt: 5, outcome: 'skipped', step: 1 })).step, 1);
    assert.equal(reopenPatch(ob({ closedAt: 5, outcome: 'done', step: 4 })).step, 0);
    assert.equal(reopenPatch(ob({ closedAt: 5, outcome: 'upgraded', step: 4 })).step, 0);
    assert.deepEqual(reopenPatch(undefined), { v: 1, closedAt: null, step: 0 });
  });
  it('running setup again starts at step 0 but keeps the hidden checklist and outcome', () => {
    assert.deepEqual(restartPatch(ob({ closedAt: 5, outcome: 'upgraded', checklistHidden: true, step: 4 })),
      { v: 1, closedAt: null, step: 0, outcome: 'upgraded', checklistHidden: true });
    assert.deepEqual(restartPatch(ob({ closedAt: 5, outcome: 'later', step: 2 })), { v: 1, closedAt: null, step: 0, outcome: 'later' });
    assert.deepEqual(restartPatch(undefined), { v: 1, closedAt: null, step: 0 });
  });
  it('hiding the checklist keeps the rest', () => {
    assert.deepEqual(hideChecklistPatch(ob({ closedAt: 3, outcome: 'done', step: 4 })), { v: 1, closedAt: 3, step: 4, outcome: 'done', checklistHidden: true });
    assert.equal(hideChecklistPatch(undefined, 42).closedAt, 42);
  });
  it('language from navigator', () => {
    assert.equal(langFromNavigator('zh-CN'), 'zh');
    assert.equal(langFromNavigator('ZH-tw'), 'zh');
    assert.equal(langFromNavigator('en-GB'), 'en');
    assert.equal(langFromNavigator(undefined), 'en');
  });
});

describe('onboarding: agents step', () => {
  it('adds every found agent in catalog order and turns off unticked ones', () => {
    const r = agentsPatch(CAT, ['gm', 'cc', 'cx'], ['cc', 'gm'], [], []);
    assert.deepEqual(r.agents, ['cc', 'cx', 'gm']);
    assert.deepEqual(r.disabledAgents, ['cx']);
  });
  it('keeps previously added agents that were not found', () => {
    const r = agentsPatch(CAT, ['cx'], ['cx'], ['cc', 'cx', 'ag'], []);
    assert.deepEqual(r.agents, ['cc', 'cx', 'ag']);
    assert.deepEqual(r.disabledAgents, []);
  });
  it('ticking re-enables; old disabled not-found stay off', () => {
    const r = agentsPatch(CAT, ['cc'], ['cc'], ['cc', 'ag'], ['cc', 'ag']);
    assert.deepEqual(r.agents, ['cc', 'ag']);
    assert.deepEqual(r.disabledAgents, ['ag']);
  });
  it('ignores ids outside the catalog', () => {
    assert.deepEqual(agentsPatch(CAT, ['zz', 'cc'], ['zz', 'cc'], ['yy'], []).agents, ['cc']);
  });
});

describe('onboarding: default builder and reviewer', () => {
  const cur = { executor: 'cc', reviewer: 'cx' } as Pick<Settings, 'executor' | 'reviewer'>;
  it('first ready agent builds, a different one reviews', () => {
    assert.deepEqual(pickRoles([{ id: 'cc', health: 'untested' }, { id: 'cx', health: 'ready' }, { id: 'gm', health: 'ready' }], { executor: 'ag', reviewer: null }),
      { executor: 'cx', reviewer: 'gm' });
  });
  it('keeps the current choice when it is ready', () => {
    assert.deepEqual(pickRoles([{ id: 'cx', health: 'ready' }, { id: 'cc', health: 'ready' }], cur), { executor: 'cc', reviewer: 'cx' });
  });
  it('falls back to current, then first, when nothing is ready', () => {
    assert.deepEqual(pickRoles([{ id: 'gm', health: 'untested' }, { id: 'cc', health: 'logged-out' }], cur), { executor: 'cc', reviewer: 'gm' });
    assert.deepEqual(pickRoles([{ id: 'gm', health: 'untested' }, { id: 'qw', health: 'untested' }], cur), { executor: 'gm', reviewer: 'qw' });
  });
  it('one agent means no review; none means nothing', () => {
    assert.deepEqual(pickRoles([{ id: 'cx', health: 'ready' }], cur), { executor: 'cx', reviewer: null });
    assert.deepEqual(pickRoles([], cur), { executor: null, reviewer: null });
  });
  it('never reviews with the builder', () => {
    const r = pickRoles([{ id: 'cx', health: 'ready' }, { id: 'cc', health: 'untested' }], { executor: 'cx', reviewer: 'cx' });
    assert.equal(r.executor, 'cx');
    assert.equal(r.reviewer, 'cc');
  });
});

describe('onboarding: getting started checklist', () => {
  const agent = (health: AgentInfo['health']): AgentInfo => ({ id: 'cc', name: 'Claude Code', path: '/x', health, busy: false, canOpenDesktop: false });
  const task = (o: Partial<TaskSummary>): TaskSummary => ({ id: 't', title: '', cwd: '/p', updatedAt: 1, agents: [], running: false, statusKey: 'side.empty', flow: 'single', ...o });
  const st = (o: { agents?: AgentInfo[]; tasks?: TaskSummary[]; projects?: string[]; recent?: string[] } = {}) => ({
    agents: o.agents ?? [], tasks: o.tasks ?? [],
    settings: { projects: o.projects ?? [], recentProjects: o.recent ?? [] } as unknown as Settings,
  }) as Pick<AppState, 'agents' | 'tasks' | 'settings'>;

  it('ticks from state', () => {
    assert.deepEqual(checklist(st()), { agent: false, project: false, task: false, review: false });
    const all = checklist(st({ agents: [agent('ready')], projects: ['/p'], tasks: [task({ statusKey: 'side.done' }), task({ id: 'r', flow: 'review', statusKey: 'side.passed' })] }));
    assert.deepEqual(all, { agent: true, project: true, task: true, review: true });
    assert.equal(doneCount(all), 4);
  });
  it('untested agents, running or failed tasks do not count', () => {
    const c = checklist(st({ agents: [agent('untested')], tasks: [task({ running: true, statusKey: 'side.running' }), task({ statusKey: 'side.error' }), task({ statusKey: 'side.question' })] }));
    assert.equal(c.agent, false);
    assert.equal(c.task, false);
    assert.equal(checklist(st({ recent: ['/p'] })).project, true);
  });
  it('visibility', () => {
    const some = { agent: true, project: false, task: false, review: false };
    const all = { agent: true, project: true, task: true, review: true };
    assert.equal(checklistVisible(undefined, some), false);
    assert.equal(checklistVisible(ob({ step: 1 }), some), false, 'wizard still open');
    assert.equal(checklistVisible(ob({ closedAt: 1, outcome: 'done' }), some), true);
    assert.equal(checklistVisible(ob({ closedAt: 1, outcome: 'done' }), all), false);
    assert.equal(checklistVisible(ob({ closedAt: 1, outcome: 'done', checklistHidden: true }), some), false);
    assert.equal(checklistVisible(ob({ closedAt: 1, outcome: 'upgraded' }), { ...some, task: true }), false);
    assert.equal(checklistVisible(ob({ closedAt: 1, outcome: 'upgraded' }), some), true);
  });
  it('finish setup line only after later/skipped', () => {
    assert.equal(needsFinish(ob({ closedAt: 1, outcome: 'later' })), true);
    assert.equal(needsFinish(ob({ closedAt: 1, outcome: 'skipped' })), true);
    assert.equal(needsFinish(ob({ closedAt: 1, outcome: 'done' })), false);
    assert.equal(needsFinish(ob({ outcome: 'later' })), false);
  });
});

describe('onboarding: strings', () => {
  it('every onb.* key used in the wizard files exists in both languages', () => {
    const files = ['Onboarding.tsx', 'GettingStarted.tsx', 'App.tsx'].map((f) => readFileSync(new URL(`../web/src/${f}`, import.meta.url), 'utf8'));
    const used = new Set(files.flatMap((src) => [...src.matchAll(/'(onb\.[\w.]+)'/g)].map((m) => m[1])));
    // 拼出来的键：每一步的标题 / 说明、清单的四项
    for (const k of ['agent', 'project', 'task', 'review']) { used.add(`onb.gs.${k}`); used.add(`onb.gs.${k}Go`); }
    for (const r of ['plan', 'work', 'review']) used.add(`onb.roles.${r}`);
    for (const p of ['ask', 'auto']) used.add(`onb.perm.${p}`);
    const missing = [...used].filter((k) => !(k in OB.zh) || !(k in OB.en));
    assert.deepEqual(missing, []);
    assert.deepEqual(Object.keys(OB.en).sort(), Object.keys(OB.zh).sort());
  });
});
