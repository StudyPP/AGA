import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { AgentId, Settings } from '../shared/types.ts';
import { tempDir } from './helpers.ts';

// 数据目录在 store 模块加载时确定：先放一份“老用户”的 state.json 再导入
const home = tempDir('aga-home-');
mkdirSync(home, { recursive: true });
writeFileSync(join(home, 'state.json'), JSON.stringify({ version: 1, settings: { recentProjects: ['/work/a'], projects: ['/work/a'] }, tasks: [] }));
process.env.AGA_HOME = home;
const { load, migrateOnboarding } = await import('../server/store.ts');
const { Orchestrator, applyMoreSettings } = await import('../server/orchestrator.ts');
const S2 = await import('../web/src/strings/settings2.ts');
const SS = await import('../web/src/strings/search2.ts');
const OB = await import('../web/src/strings/onboarding.ts');

const base = (): Settings => ({
  executor: 'cc', reviewer: 'cx', autoReview: true, lang: 'zh', recentProjects: [], projects: [], models: {},
  visibleModels: {}, visibleEfforts: {}, permission: 'auto', routing: true, maxLoops: 2, codexLinkedProjects: true,
});
const known = new Set<AgentId>(['cc', 'cx', 'ag']);
// 用函数读，避免 deepEqual 的类型收窄
const stepOf = (s: Settings) => s.onboarding?.step;
const apply = (s: Settings, patch: unknown) => { applyMoreSettings(s, patch, known); return s; };

describe('onboarding migration', () => {
  it('marks existing users as upgraded when loading saved state', () => {
    const ob = load().settings.onboarding;
    assert.equal(ob?.outcome, 'upgraded');
    assert.equal(ob?.step, 4);
    assert.equal(ob?.v, 1);
    assert.equal(typeof ob?.closedAt, 'number');
  });

  it('leaves new installs and already-set progress alone', () => {
    const fresh = { settings: base(), tasks: [] };
    migrateOnboarding(fresh);
    assert.equal(fresh.settings.onboarding, undefined);
    const withTask = { settings: base(), tasks: [{} as never] };
    migrateOnboarding(withTask, 123);
    assert.deepEqual(withTask.settings.onboarding, { v: 1, closedAt: 123, outcome: 'upgraded', step: 4 });
    const recent = { settings: { ...base(), recentProjects: ['/x'] }, tasks: [] };
    migrateOnboarding(recent, 5);
    assert.equal(recent.settings.onboarding?.closedAt, 5);
    const running = { settings: { ...base(), projects: ['/x'], onboarding: { v: 1 as const, closedAt: null, step: 2 } }, tasks: [] };
    migrateOnboarding(running);
    assert.deepEqual(running.settings.onboarding, { v: 1, closedAt: null, step: 2 });
  });
});

describe('phase 2 settings sanitizer', () => {
  it('accepts valid onboarding and rejects bad shapes', () => {
    const s = apply(base(), { onboarding: { v: 1, closedAt: null, step: 3, extra: 'x' } });
    assert.deepEqual(s.onboarding, { v: 1, closedAt: null, step: 3 });
    apply(s, { onboarding: { v: 1, closedAt: 10, step: 10, outcome: 'done', checklistHidden: true } });
    assert.deepEqual(s.onboarding, { v: 1, closedAt: 10, step: 10, outcome: 'done', checklistHidden: true });
    for (const bad of [
      null, 'x', [], { v: 2, closedAt: null, step: 0 }, { v: 1, closedAt: null, step: 11 }, { v: 1, closedAt: null, step: -1 },
      { v: 1, closedAt: null, step: 1.5 }, { v: 1, closedAt: 'now', step: 0 }, { v: 1, step: 0 }, { v: 1, closedAt: NaN, step: 0 },
      { v: 1, closedAt: null, step: 0, outcome: 'nope' }, { v: 1, closedAt: null, step: 0, checklistHidden: 'yes' },
    ]) {
      apply(s, { onboarding: bad });
      assert.equal(stepOf(s), 10, JSON.stringify(bad));
    }
  });

  it('merges partial notifyOn and checks enums', () => {
    const s = apply(base(), { notifyOn: { done: false } });
    assert.deepEqual(s.notifyOn, { done: false, question: true, failed: true });
    apply(s, { notifyOn: { failed: false, question: 'no', extra: true } });
    assert.deepEqual(s.notifyOn, { done: false, question: true, failed: false });
    apply(s, { notifyOn: 'off' });
    assert.deepEqual(s.notifyOn, { done: false, question: true, failed: false });
    apply(s, { notifyWhen: 'always', notifySound: 'chime', reduceMotion: 'on', linkTarget: 'system' });
    assert.equal(s.notifyWhen, 'always');
    assert.equal(s.notifySound, 'chime');
    assert.equal(s.reduceMotion, 'on');
    assert.equal(s.linkTarget, 'system');
    apply(s, { notifyWhen: 'never', notifySound: 'loud', reduceMotion: true, linkTarget: 'tab' });
    assert.equal(s.notifyWhen, 'always');
    assert.equal(s.notifySound, 'chime');
    assert.equal(s.reduceMotion, 'on');
    assert.equal(s.linkTarget, 'system');
  });

  it('accepts booleans and side task counts only', () => {
    const s = apply(base(), { dockBadge: false, confirmQuitRunning: false, keepAwake: false, newProjectGit: false, sideTasksPerProject: 0 });
    assert.equal(s.dockBadge, false);
    assert.equal(s.confirmQuitRunning, false);
    assert.equal(s.keepAwake, false);
    assert.equal(s.newProjectGit, false);
    assert.equal(s.sideTasksPerProject, 0);
    apply(s, { dockBadge: 'yes', keepAwake: 1, sideTasksPerProject: 7 });
    assert.equal(s.dockBadge, false);
    assert.equal(s.keepAwake, false);
    assert.equal(s.sideTasksPerProject, 0);
    apply(s, { sideTasksPerProject: '10' });
    assert.equal(s.sideTasksPerProject, 0);
    apply(s, { sideTasksPerProject: 20 });
    assert.equal(s.sideTasksPerProject, 20);
  });

  it('keeps only absolute agent paths for known agents', () => {
    const s = apply(base(), { agentPaths: { cc: ' /usr/local/bin/claude ', cx: 'C:\\Tools\\codex.exe', ag: 'relative/agy', zz: '/bin/x', __proto__: '/bin/y' } });
    assert.deepEqual(s.agentPaths, { cc: '/usr/local/bin/claude', cx: 'C:\\Tools\\codex.exe' });
    assert.equal(Object.getPrototypeOf(s.agentPaths), Object.prototype);
    apply(s, { agentPaths: { cc: '/bin/a\nrm -rf', cx: '/' + 'x'.repeat(1024), ag: '\\\\server\\share\\agy.exe' } });
    assert.deepEqual(s.agentPaths, { cc: '/usr/local/bin/claude', cx: 'C:\\Tools\\codex.exe', ag: '\\\\server\\share\\agy.exe' });
    // 空字符串 = 恢复自动查找；全清空后去掉整个字段
    apply(s, { agentPaths: { cc: '', cx: '  ', ag: '' } });
    assert.equal(s.agentPaths, undefined);
    apply(s, { agentPaths: 'x' });
    assert.equal(s.agentPaths, undefined);
  });

  it('clips review instructions and checks the new project folder', () => {
    const s = apply(base(), { reviewInstructions: 'a'.repeat(5000), newProjectDir: ' /home/me/code ' });
    assert.equal(s.reviewInstructions?.length, 4000);
    assert.equal(s.newProjectDir, '/home/me/code');
    apply(s, { reviewInstructions: 5, newProjectDir: 'x'.repeat(1025) });
    assert.equal(s.reviewInstructions?.length, 4000);
    assert.equal(s.newProjectDir, '/home/me/code');
    apply(s, { newProjectDir: '/a\u0000b' });
    assert.equal(s.newProjectDir, '/home/me/code');
    apply(s, { reviewInstructions: '   ', newProjectDir: '' });
    assert.equal(s.reviewInstructions, undefined);
    assert.equal(s.newProjectDir, undefined);
  });

  it('ignores non-object patches', () => {
    for (const p of [null, 'x', 5, []]) assert.doesNotThrow(() => apply(base(), p));
  });

  it('is wired into Orchestrator.updateSettings', () => {
    const run = () => ({ done: Promise.resolve({ ok: true, text: '' }), stop: () => {} });
    const orch = new Orchestrator({ run: run as never, locate: (a) => `/fake/${a}` });
    orch.updateSettings({ keepAwake: false, agentPaths: { cc: '/opt/claude', nope: '/x' } as never, sideTasksPerProject: 10 });
    const s = orch.state().settings;
    assert.equal(s.keepAwake, false);
    assert.deepEqual(s.agentPaths, { cc: '/opt/claude' });
    assert.equal(s.sideTasksPerProject, 10);
  });
});

describe('terminal settings sanitizer', () => {
  it('clamps font size and scrollback', () => {
    const s = apply(base(), { terminalFontSize: 99, terminalScrollback: 10 });
    assert.equal(s.terminalFontSize, 32);
    assert.equal(s.terminalScrollback, 1000);
    apply(s, { terminalFontSize: 3, terminalScrollback: 1e9 });
    assert.equal(s.terminalFontSize, 8);
    assert.equal(s.terminalScrollback, 50000);
    apply(s, { terminalFontSize: 13.6, terminalScrollback: 5000 });
    assert.equal(s.terminalFontSize, 14);
    assert.equal(s.terminalScrollback, 5000);
    apply(s, { terminalFontSize: '20', terminalScrollback: NaN });
    assert.equal(s.terminalFontSize, 14);
    assert.equal(s.terminalScrollback, 5000);
  });

  it('accepts known shells, cursor styles and booleans only', () => {
    const s = apply(base(), { terminalShell: 'gitbash', terminalCursorStyle: 'bar', terminalCursorBlink: false, terminalConfirmClose: false });
    assert.equal(s.terminalShell, 'gitbash');
    assert.equal(s.terminalCursorStyle, 'bar');
    assert.equal(s.terminalCursorBlink, false);
    assert.equal(s.terminalConfirmClose, false);
    apply(s, { terminalShell: 'fish', terminalCursorStyle: 'beam', terminalCursorBlink: 'yes', terminalConfirmClose: 1 });
    assert.equal(s.terminalShell, 'gitbash');
    assert.equal(s.terminalCursorStyle, 'bar');
    assert.equal(s.terminalCursorBlink, false);
    assert.equal(s.terminalConfirmClose, false);
    apply(s, { terminalShell: 'custom' });
    assert.equal(s.terminalShell, 'custom');
  });

  it('accepts bottom or panel for the terminal position only', () => {
    const s = apply(base(), { terminalDock: 'panel' });
    assert.equal(s.terminalDock, 'panel');
    apply(s, { terminalDock: 'right' });
    assert.equal(s.terminalDock, 'panel');
    apply(s, { terminalDock: 'bottom' });
    assert.equal(s.terminalDock, 'bottom');
  });

  it('keeps only absolute shell paths without control characters', () => {
    const s = apply(base(), { terminalShellPath: ' /usr/bin/fish ' });
    assert.equal(s.terminalShellPath, '/usr/bin/fish');
    for (const bad of ['fish', 'bin/fish', '/bin/fish\nrm -rf /', '/bin/a\u0000', '/' + 'x'.repeat(500), 5]) {
      apply(s, { terminalShellPath: bad });
      assert.equal(s.terminalShellPath, '/usr/bin/fish', String(bad));
    }
    apply(s, { terminalShellPath: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe' });
    assert.equal(s.terminalShellPath, 'C:\\Program Files\\PowerShell\\7\\pwsh.exe');
    apply(s, { terminalShellPath: '' });
    assert.equal(s.terminalShellPath, undefined);
  });

  it('checks the WSL distro and the font family', () => {
    const s = apply(base(), { terminalWslDistro: 'Ubuntu-24.04', terminalFontFamily: 'JetBrains Mono, monospace' });
    assert.equal(s.terminalWslDistro, 'Ubuntu-24.04');
    assert.equal(s.terminalFontFamily, 'JetBrains Mono, monospace');
    apply(s, { terminalWslDistro: '-d evil', terminalFontFamily: 'x; } body { display:none' });
    assert.equal(s.terminalWslDistro, 'Ubuntu-24.04');
    apply(s, { terminalWslDistro: 'a b', terminalFontFamily: '<script>' });
    assert.equal(s.terminalWslDistro, 'Ubuntu-24.04');
    assert.equal(s.terminalFontFamily, 'JetBrains Mono, monospace');
    apply(s, { terminalFontFamily: 'x'.repeat(201) });
    assert.equal(s.terminalFontFamily, 'JetBrains Mono, monospace');
    apply(s, { terminalWslDistro: '', terminalFontFamily: ' ' });
    assert.equal(s.terminalWslDistro, undefined);
    assert.equal(s.terminalFontFamily, undefined);
  });
});

describe('split string files', () => {
  it('use their own key namespace and have matching en keys', () => {
    for (const [mod, ns] of [[S2, 'set2.'], [SS, 'ssearch.'], [OB, 'onb.']] as const) {
      const zk = Object.keys(mod.zh);
      assert.deepEqual(zk.filter((k) => !k.startsWith(ns)), [], ns);
      assert.deepEqual(Object.keys(mod.en).sort(), [...zk].sort(), ns);
    }
  });
});
