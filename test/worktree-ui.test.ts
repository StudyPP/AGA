// 独立副本在界面里的纯函数（web/src/worktree.ts）、文案齐全、设置搜索能找到
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import type { Task, TaskWorktree, WorktreeStatus } from '../shared/types.ts';
import { DICTS, errorText, makeT } from '../web/src/i18n.ts';
import { sameRepo } from '../web/src/git/model.ts';
import { SETTINGS_ROWS } from '../web/src/settingsIndex.ts';
import {
  applyBlock, baseChoices, baseLine, deleteConfirmText, includeLine, joinSub, pathRoots, pendingRows, pl, scriptListing, setupFailText, setupMark, setupSecs,
  setupView, shortBranch, workLocal, workRoot, worktreeChoice, worktreeOffReason, worktreeParams,
  panelSummary,
} from '../web/src/worktree.ts';

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const wt = (x: Partial<TaskWorktree> = {}): TaskWorktree => ({
  dir: '/home/u/.aga/worktrees/app-3f9a01/fix-refund-a1b2c3', agentDir: '/home/u/.aga/worktrees/app-3f9a01/fix-refund-a1b2c3', root: '/home/u/.aga/worktrees',
  sub: '', branch: 'aga/fix-refund-a1b2c3', baseBranch: 'main', forkCommit: 'f'.repeat(40), baseCommit: 'f'.repeat(40), baseTree: 'e'.repeat(40),
  carried: false, createdAt: 1, ...x,
});
type T3 = Pick<Task, 'agentCwd' | 'cwd' | 'env' | 'worktree'>;
const task = (x: Partial<T3> = {}): T3 => ({ agentCwd: '/home/u/app', cwd: '/home/u/app', ...x });

describe('worktree paths', () => {
  it('a direct task works in the project; a worktree task in its worktree', () => {
    assert.equal(workRoot(task()), '/home/u/app');
    assert.equal(workLocal(task()), '/home/u/app');
    const t = task({ worktree: wt() });
    assert.equal(workRoot(t), wt().agentDir);
    assert.equal(workLocal(t), wt().dir);
    // 任务的身份还是项目
    assert.equal(t.agentCwd, '/home/u/app');
  });

  it('adds the subdirectory prefix in the form of the root', () => {
    assert.equal(joinSub('/w/x', 'pkg/'), '/w/x/pkg');
    assert.equal(joinSub('/w/x/', 'pkg/a/'), '/w/x/pkg/a');
    assert.equal(joinSub('C:\\Users\\u\\.aga-worktrees\\app-1\\fix', 'pkg/a/'), 'C:\\Users\\u\\.aga-worktrees\\app-1\\fix\\pkg\\a');
    assert.equal(joinSub('/w/x', ''), '/w/x');
    const t = task({ agentCwd: 'C:\\src\\app\\pkg', cwd: '/mnt/c/src/app/pkg',
      worktree: wt({ dir: '/mnt/c/Users/u/.aga-worktrees/app-1/fix', agentDir: 'C:\\Users\\u\\.aga-worktrees\\app-1\\fix', sub: 'pkg/' }) });
    assert.equal(workRoot(t), 'C:\\Users\\u\\.aga-worktrees\\app-1\\fix\\pkg');
    assert.equal(workLocal(t), '/mnt/c/Users/u/.aga-worktrees/app-1/fix/pkg');
  });

  it('path roots list the worktree first, then the project, without blanks or repeats', () => {
    assert.deepEqual(pathRoots(task()), ['/home/u/app']);
    assert.deepEqual(pathRoots(task({ env: { kind: 'wsl', distro: 'Ubuntu', path: '/home/u/app' } as any, agentCwd: '\\\\wsl.localhost\\Ubuntu\\home\\u\\app' })),
      ['\\\\wsl.localhost\\Ubuntu\\home\\u\\app', '/home/u/app']);
    const t = task({ worktree: wt({ sub: 'pkg/', envPath: '/home/u/.aga/worktrees/app-3f9a01/fix-refund-a1b2c3' }) });
    assert.deepEqual(pathRoots(t), [`${wt().dir}/pkg`, '/home/u/app']);
    // 副本放在项目所在的盘上（/mnt/c/.aga-worktrees）：副本的根在前，不会被项目的根先吃掉
    const m = task({ agentCwd: '/mnt/c', cwd: '/mnt/c', worktree: wt({ dir: '/mnt/c/.aga-worktrees/r-1/x', agentDir: 'C:\\.aga-worktrees\\r-1\\x' }) });
    assert.deepEqual(pathRoots(m).slice(0, 2), ['C:\\.aga-worktrees\\r-1\\x', '/mnt/c/.aga-worktrees/r-1/x']);
  });

  it('a worktree under the data folder is not the same repo as the project (git events)', () => {
    assert.equal(sameRepo('/home/u/.aga/worktrees/app-3f9a01/fix-refund-a1b2c3', '/home/u/app'), false);
    assert.equal(sameRepo(workLocal(task({ worktree: wt() })), '/home/u/app'), false);
  });
});

describe('worktree labels and choices', () => {
  it('short branch names drop the AGA prefix and stay short', () => {
    assert.equal(shortBranch('aga/fix-refund-a1b2c3'), 'fix-refund-a1b2c3');
    assert.equal(shortBranch('aga-wt/task-a1b2c3'), 'task-a1b2c3');
    assert.equal(shortBranch('feature/x'), 'feature/x');
    const long = shortBranch('aga/fix-refund-rounding-for-all-currencies-a1b2c3');
    assert.equal(long.length, 24);
    assert.ok(long.endsWith('…'));
  });

  it('the per-project choice wins over the default, which is off', () => {
    assert.equal(worktreeChoice({}, '/p'), false);
    assert.equal(worktreeChoice({ worktreeDefault: true }, '/p'), true);
    assert.equal(worktreeChoice({ worktreeDefault: true, worktreeByProject: { '/p': false } }, '/p'), false);
    assert.equal(worktreeChoice({ worktreeByProject: { '/p': true } }, '/p'), true);
    assert.equal(worktreeChoice({ worktreeByProject: { '/q': true } }, '/p'), false);
  });

  it('says why the home toggle is off', () => {
    assert.equal(worktreeOffReason('ok'), null);
    assert.equal(worktreeOffReason('no-commit'), 'wt.off.no-commit');
    assert.equal(worktreeOffReason('ssh'), 'wt.off.ssh');
    assert.equal(worktreeOffReason('unc'), 'wt.off.unc');
    assert.equal(worktreeOffReason(undefined), 'wt.off.not-git');
  });

  it('apply and undo are blocked while something runs, during a merge, or with nothing to apply', () => {
    const s = { busy: false, projectBusy: false, pendingTotal: 2 };
    assert.equal(applyBlock(s, 'apply'), null);
    assert.deepEqual(applyBlock({ ...s, busy: true }, 'apply'), { key: 'wt.why.busy' });
    assert.deepEqual(applyBlock({ ...s, projectBusy: true }, 'undo'), { key: 'wt.why.projectBusy' });
    assert.deepEqual(applyBlock({ ...s, projectOp: 'merge' }, 'apply'), { key: 'wt.why.op', op: 'merge' });
    assert.deepEqual(applyBlock({ ...s, pendingTotal: 0 }, 'apply'), { key: 'wt.why.nothing' });
    // 撤销不看有没有未应用的改动
    assert.equal(applyBlock({ ...s, pendingTotal: 0 }, 'undo'), null);
  });

  it('lists the first pending files and counts the rest (the server caps the list)', () => {
    const f = (i: number) => ({ path: `f${i}`, added: 1, removed: 0 });
    assert.deepEqual(pendingRows({ pending: [f(1), f(2)], pendingTotal: 2 }), { rows: [f(1), f(2)], more: 0 });
    const many = Array.from({ length: 200 }, (_, i) => f(i));
    const r = pendingRows({ pending: many, pendingTotal: 450 });
    assert.equal(r.rows.length, 8);
    assert.equal(r.more, 442);
  });

  it('the delete confirm explains the worktree, the snapshot and ignored files', () => {
    for (const lang of ['zh', 'en'] as const) {
      const t = makeT(lang);
      assert.equal(deleteConfirmText(t, undefined), t('task.deleteConfirm'));
      const s = deleteConfirmText(t, { branch: 'aga/x-a1b2c3', pending: 3, ahead: 1 });
      assert.ok(s.includes('aga/x-a1b2c3'));
      assert.ok(s.includes('refs/aga/snapshots/'));
      assert.ok(s.includes('node_modules'));
      assert.ok(s.includes('3'));
      assert.ok(!s.includes('{'), s);
      // 没有未应用的改动、没有提交时不提
      assert.equal(deleteConfirmText(t, { branch: 'b' }), [t('wt.deleteConfirm', { branch: 'b' }), t('wt.deleteIgnored')].join('\n\n'));
    }
    assert.ok(deleteConfirmText(makeT('en'), { branch: 'b', pending: 1 }).includes('1 file.'));
    assert.ok(deleteConfirmText(makeT('en'), { branch: 'b', ahead: 2 }).includes('2 commits'));
    // 子目录外面的改动、嵌套仓库（快照存不了）也要说
    for (const lang of ['zh', 'en'] as const) {
      const t = makeT(lang);
      const s = deleteConfirmText(t, { branch: 'b', outside: 2, embedded: 1 });
      assert.ok(s.includes(pl(t('wt.deleteOutside', { n: 2 }), 2)), s);
      assert.ok(s.includes(t('wt.deleteEmbedded', { n: 1 })), s);
      assert.equal(deleteConfirmText(t, { branch: 'b', embedded: ['app', 'lib'] }).includes(t('wt.deleteEmbedded', { n: 2 })), true);
    }
    // 撤销按钮上的原因不说“再应用”
    assert.doesNotMatch(makeT('en')('wt.why.busy'), /apply/i);
    assert.doesNotMatch(makeT('zh')('wt.why.projectBusy'), /应用/);
    assert.equal(pl('{n} file(s)', 1), '{n} file');
    assert.equal(pl('{n} file(s)', 2), '{n} files');
  });
});

describe('worktree panel', () => {
  it('shows pending files, "all applied" or "no changes yet"', () => {
    const at = 1;
    assert.equal(panelSummary({ pendingTotal: 2 }), 'pending');
    assert.equal(panelSummary({ pendingTotal: 1, applied: { at, files: 3 } }), 'pending');
    assert.equal(panelSummary({ pendingTotal: 0, applied: { at, files: 3 } }), 'applied');
    assert.equal(panelSummary({ pendingTotal: 0, applied: { at, files: 0, conflicts: ['a.py'] } }), 'applied');
    // 撤销到没有应用过的状态（旧记录里 0 个文件）：当作还没有改动
    assert.equal(panelSummary({ pendingTotal: 0, applied: { at, files: 0 } }), 'clean');
    assert.equal(panelSummary({ pendingTotal: 0 }), 'clean');
  });
  it('the panel keeps the path, branch and tips under Details, and the apply button only when there is something to apply', () => {
    const src = readFileSync(join(root, 'web/src/WorktreePanel.tsx'), 'utf8');
    assert.match(src, /<details className="wt-details"/);
    assert.match(src, /\{sum === 'pending' && \(\s*<ActBtn className="btn sm primary"/);
    assert.doesNotMatch(src, /wt-path|wt-foot/);
  });
});

describe('worktree strings and settings', () => {
  it('every wt.* key used in the components exists in both languages', () => {
    const src = ['web/src/WorktreePanel.tsx', 'web/src/WorktreeMini.tsx', 'web/src/WorktreeBase.tsx', 'web/src/worktree.ts', 'web/src/Sidebar.tsx', 'web/src/TaskView.tsx',
      'web/src/git/GitView.tsx', 'web/src/SettingsGit.tsx', 'web/src/App.tsx'].map((f) => readFileSync(join(root, f), 'utf8')).join('\n');
    const keys = new Set([...src.matchAll(/'((?:wt|set2\.git\.wt)[\w.-]*)'/g)].map((m) => m[1]).filter((k) => k.includes('.')));
    assert.ok(keys.size > 30, `${keys.size}`);
    for (const k of keys) {
      for (const lang of ['zh', 'en'] as const) assert.ok((DICTS[lang] as Record<string, string>)[k], `${lang} ${k}`);
    }
  });

  it('worktree error codes from task creation read as sentences (git.err.* fallback)', () => {
    for (const lang of ['zh', 'en'] as const) {
      const t = makeT(lang);
      for (const code of ['worktree-carry-failed', 'worktree-failed', 'worktree-unsupported', 'worktree-duplicate', 'worktree-missing', 'undo-changed',
        'undo-failed', 'undo-bad-name', 'worktree-base-commit', 'worktree-reverts-carried', 'project-loading',
        'worktree-bad-base', 'worktree-no-scripts', 'worktree-setup-running', 'worktree-scripts-changed']) {
        const s = errorText(t, code);
        assert.ok(!s.includes(code), `${lang} ${code}: ${s}`);
      }
      // 普通的错误码照旧
      assert.equal(errorText(t, 'no-such-code-xyz'), t('err.generic', { msg: 'no-such-code-xyz' }));
    }
  });

  it('greys out buttons that can’t be used and keeps the carry switch out of the tab order', () => {
    const css = readFileSync(join(root, 'web/src/worktree.css'), 'utf8');
    assert.match(css, /\.wt-panel \.btn\[aria-disabled='true'\] \{[^}]*opacity/);
    const mini = readFileSync(join(root, 'web/src/WorktreeMini.tsx'), 'utf8');
    assert.doesNotMatch(mini, /<Switch\b/, 'no focusable switch inside the menu row');
  });

  it('the home menu stays short: two choices with one-line hints, one switch, no footer note', () => {
    const mini = readFileSync(join(root, 'web/src/WorktreeMini.tsx'), 'utf8');
    // 说明不截断、没有底部的长说明；“建好后不能再换”在按钮的悬停提示里
    assert.doesNotMatch(mini, /wt\.menu\.note|wt-menu-note|mi-hint ellipsis/);
    assert.match(mini, /title=\{off \? t\(off\) : t\('wt\.mini\.tip'\)\}/);
    // 开关那一行只有名字，说明放在 title 里
    assert.match(mini, /title=\{carryOff \? t\(carryOff\) : t\('wt\.menu\.carryHint'\)\}/);
    assert.doesNotMatch(mini, /mi-hint[^\n]*carryHint/);
    // 键盘和读屏：两个单选、一个复选
    assert.equal([...mini.matchAll(/role="menuitemradio"/g)].length, 2);
    assert.equal([...mini.matchAll(/role="menuitemcheckbox"/g)].length, 1);
    const css = readFileSync(join(root, 'web/src/worktree.css'), 'utf8');
    // 宽度跟着字号缩放；字体更宽放不下时换行，不截掉（行高跟着长）
    assert.match(css, /\.pc-meta \.pop\.wt-menu \{ width: calc\(300px \* var\(--fs\)\)/);
    assert.match(css, /\.wt-menu \.mi-hint \{ white-space: normal;/);
    assert.match(css, /\.wt-menu \.menu-row\.two \{ height: auto;/);
    assert.doesNotMatch(css, /wt-menu-note/);
    // 300px 宽的菜单里放得下一行（12px 字）
    const zh = DICTS.zh as Record<string, string>;
    const en = DICTS.en as Record<string, string>;
    for (const k of ['wt.menu.directHint', 'wt.menu.worktreeHint']) {
      assert.ok([...zh[k]].length <= 16, `zh ${k}`);
      assert.ok(en[k].length <= 34, `en ${k}`);
    }
    for (const k of ['wt.menu.direct', 'wt.menu.worktree', 'wt.menu.carry']) {
      assert.ok([...zh[k]].length <= 10, `zh ${k}`);
      assert.ok(en[k].length <= 28, `en ${k}`);
    }
    assert.equal(zh['wt.menu.note'], undefined);
    assert.equal(en['wt.menu.note'], undefined);
    assert.match(zh['wt.mini.tip'], /不能再换/);
    assert.match(en['wt.mini.tip'], /Can’t be changed/);
  });

  it('settings search finds the worktree rows', () => {
    const ids = SETTINGS_ROWS.filter((e) => e.tab === 'git').map((e) => e.id);
    for (const id of ['git.wt-default', 'git.wt-carry', 'git.wt-scripts', 'git.wt-where']) assert.ok(ids.includes(id), id);
    const git = readFileSync(join(root, 'web/src/SettingsGit.tsx'), 'utf8');
    assert.match(git, /<Row id="git\.wt-scripts"/);
    // 没设置 = 开
    assert.match(git, /s\.worktreeScripts !== false/);
  });

  it('setup notes exist wherever the other worktree notes do', () => {
    for (const lang of ['zh', 'en'] as const) {
      const d = DICTS[lang] as Record<string, string>;
      assert.ok(d['note.wtApplied'], `${lang} note.wtApplied`);
      for (const k of ['note.wtSetupOk', 'note.wtSetupFailed', 'note.wtSetupTimeout', 'note.wtScriptsBad']) assert.ok(d[k], `${lang} ${k}`);
      const t = makeT(lang);
      assert.ok(t('note.wtSetupOk', { s: '2.5' }).includes('2.5'));
      assert.ok(t('note.wtSetupFailed', { code: '127' }).includes('127'));
      assert.ok(t('note.wtScriptsBad', { reason: 'bad JSON' }).includes('bad JSON'));
    }
    // 服务端给毫秒，界面换成秒
    const view = readFileSync(join(root, 'web/src/TaskView.tsx'), 'utf8');
    assert.match(view, /note\.wtSetupOk' && vars\.ms\) vars\.s = setupSecs/);
  });
});

const status = (x: Partial<WorktreeStatus> = {}): Pick<WorktreeStatus, 'scripts' | 'trusted' | 'setup'> => ({
  scripts: { setup: ['npm ci'], teardown: ['docker compose down'], hash: 'abcd1234abcd1234' }, trusted: true, ...x,
});

describe('worktree setup scripts', () => {
  it('no scripts, no section', () => {
    assert.equal(setupView({ trusted: false }), null);
    assert.equal(setupView({ trusted: true, scripts: { setup: [], teardown: [], hash: 'x' } }), null);
  });

  it('asks before the first run, listing setup and teardown commands', () => {
    const v = setupView(status({ trusted: false, setup: { state: 'approval' } }))!;
    assert.equal(v.kind, 'approval');
    assert.equal(v.line.key, 'wt.setup.ask');
    assert.deepEqual(v.actions, ['allowRun', 'skip']);
    assert.deepEqual(v.commands, { setup: ['npm ci'], teardown: ['docker compose down'] });
    for (const lang of ['zh', 'en'] as const) {
      const t = makeT(lang);
      const text = scriptListing(t, v.commands!);
      assert.ok(text.startsWith('$ npm ci'), text);
      assert.ok(text.includes(t('wt.setup.onDelete')), text);
      assert.ok(text.endsWith('$ docker compose down'), text);
      assert.equal(scriptListing(t, { setup: ['a', 'b'], teardown: [] }), '$ a\n$ b');
    }
  });

  it('only teardown: ask once, then just say it runs on delete', () => {
    const only = { scripts: { setup: [], teardown: ['make clean'], hash: 'h' } };
    const ask = setupView({ ...only, trusted: false })!;
    assert.equal(ask.kind, 'approval');
    assert.deepEqual(ask.actions, ['allow']);
    assert.deepEqual(ask.commands, { setup: [], teardown: ['make clean'] });
    const ok = setupView({ ...only, trusted: true })!;
    assert.equal(ok.kind, 'teardown');
    assert.deepEqual(ok.actions, []);
    assert.deepEqual(ok.line, { key: 'wt.setup.teardownOn', vars: { n: 1 } });
    assert.equal(ok.commands, undefined);
  });

  it('running shows the live log and a stop button', () => {
    const v = setupView(status({ setup: { state: 'running', startedAt: 1, log: 'added 12 packages' } }))!;
    assert.equal(v.kind, 'running');
    assert.equal(v.tone, 'run');
    assert.equal(v.log, 'added 12 packages');
    assert.equal(v.logOpen, true);
    assert.deepEqual(v.actions, ['stop']);
    assert.equal(setupView(status({ setup: { state: 'running' } }))!.log, '');
  });

  it('finished: time taken, log behind a disclosure, run again', () => {
    const v = setupView(status({ setup: { state: 'ok', startedAt: 1000, endedAt: 13600, log: 'done' } }))!;
    assert.equal(v.kind, 'ok');
    assert.deepEqual(v.line, { key: 'wt.setup.ok', vars: { s: '13' } });
    assert.equal(v.logOpen, false);
    assert.equal(v.log, 'done');
    assert.deepEqual(v.actions, ['rerun']);
    assert.equal(v.commands, undefined);
    // 输出是空的：不显示“显示输出”
    assert.equal(setupView(status({ setup: { state: 'ok', startedAt: 1, endedAt: 2, log: '' } }))!.log, undefined);
    assert.equal(setupSecs(2500), '2.5');
    assert.equal(setupSecs(65400), '65');
    assert.equal(setupSecs(-5), '0.0');
  });

  it('failed: says why, shows the log, run again or skip', () => {
    const v = setupView(status({ setup: { state: 'failed', code: 1, failedStep: 0, log: 'npm ERR!' } }))!;
    assert.equal(v.kind, 'failed');
    assert.equal(v.tone, 'err');
    assert.deepEqual(v.line, { key: 'wt.setup.failedCode', vars: { code: 1 } });
    assert.equal(v.logOpen, true);
    assert.deepEqual(v.actions, ['rerun', 'skip']);
    assert.deepEqual(setupFailText({ code: 2, failedStep: 1 }, 3), { key: 'wt.setup.failedStepCode', vars: { code: 2, n: 2, total: 3 } });
    assert.deepEqual(setupFailText({ stopped: true, code: null }, 1), { key: 'wt.setup.stopped' });
    assert.deepEqual(setupFailText({ timedOut: true, code: null }, 1), { key: 'wt.setup.timedOut' });
    assert.deepEqual(setupFailText({ interrupted: true }, 1), { key: 'wt.setup.interrupted' });
    assert.deepEqual(setupFailText({ code: null }, 1), { key: 'wt.setup.failed' });
  });

  it('skipped: muted line and a run button', () => {
    const v = setupView(status({ setup: { state: 'skipped' } }))!;
    assert.equal(v.kind, 'skipped');
    assert.equal(v.tone, 'muted');
    assert.deepEqual(v.actions, ['run']);
  });

  it('runs again only through “Allow and run” (with the commands shown) when the repo no longer trusts them', () => {
    for (const state of ['skipped', 'failed', 'ok'] as const) {
      const v = setupView(status({ trusted: false, setup: { state, code: 1 } }))!;
      assert.equal(v.actions[0], 'allowRun', state);
      assert.deepEqual(v.commands?.setup, ['npm ci'], state);
    }
    // 有 setup 命令却还没有状态：当作等允许
    assert.equal(setupView(status({ trusted: false }))!.kind, 'approval');
  });

  it('every line key and its variables read as text in both languages', () => {
    const views = [
      setupView(status({ trusted: false, setup: { state: 'approval' } })), setupView(status({ setup: { state: 'running' } })),
      setupView(status({ setup: { state: 'ok', startedAt: 1, endedAt: 2001 } })), setupView(status({ setup: { state: 'skipped' } })),
      setupView({ trusted: true, scripts: { setup: [], teardown: ['x', 'y'], hash: 'h' } }),
    ];
    const lines = [...views.map((v) => v!.line), ...[{ code: 3 }, { code: 3, failedStep: 0 }, { stopped: true }, { timedOut: true }, { interrupted: true }, {}].map((f) => setupFailText(f, 2))];
    for (const lang of ['zh', 'en'] as const) {
      const t = makeT(lang);
      for (const l of lines) {
        const s = pl(t(l.key, l.vars), Number(l.vars?.n ?? 0));
        assert.notEqual(s, l.key);
        assert.ok(!/[{}]/.test(s), `${lang} ${s}`);
      }
      assert.ok(t('wt.setup.ok', { s: setupSecs(2000) }).includes('2.0'));
    }
  });

  it('the chip and sidebar mark ask for attention on approval and failure, spin while running', () => {
    assert.equal(setupMark(undefined), null);
    assert.equal(setupMark('approval'), 'attn');
    assert.equal(setupMark('failed'), 'attn');
    assert.equal(setupMark('running'), 'run');
    assert.equal(setupMark('ok'), null);
    assert.equal(setupMark('skipped'), null);
    const css = readFileSync(join(root, 'web/src/worktree.css'), 'utf8');
    assert.match(css, /\.wt-dot \{[^}]*var\(--warn\)/);
    assert.match(css, /\.wt-mark\.setup-attn/);
  });

  it('.worktreeinclude: a line only when the file exists, with the error if copying stopped', () => {
    assert.equal(includeLine(undefined), null);
    assert.deepEqual(includeLine({ entries: 3 }), { key: 'wt.include.copied', vars: { n: 3 } });
    assert.deepEqual(includeLine({ entries: 0 }), { key: 'wt.include.none' });
    assert.deepEqual(includeLine({ entries: 50000, error: 'too many files' }), { key: 'wt.include.copied', vars: { n: 50000 }, error: 'too many files' });
    assert.equal(pl(makeT('en')('wt.include.copied', { n: 1 }), 1), 'Copied 1 ignored item from .worktreeinclude');
  });

  it('the panel shows the chosen base, else the branch the project was on', () => {
    const f = 'a'.repeat(40);
    assert.deepEqual(baseLine({ baseRef: 'release/1.2', baseBranch: 'release/1.2', forkCommit: f }), { key: 'wt.from', vars: { branch: 'release/1.2', sha: 'aaaaaaa' } });
    assert.deepEqual(baseLine({ baseRef: 'v1.0', forkCommit: f }), { key: 'wt.from', vars: { branch: 'v1.0', sha: 'aaaaaaa' } });
    assert.deepEqual(baseLine({ baseBranch: 'main', forkCommit: f }), { key: 'wt.from', vars: { branch: 'main', sha: 'aaaaaaa' } });
    assert.deepEqual(baseLine({ forkCommit: f }), { key: 'wt.fromDetached', vars: { sha: 'aaaaaaa' } });
  });
});

describe('worktree base branch on the home card', () => {
  it('the current branch is listed first', () => {
    assert.deepEqual(baseChoices(['dev', 'main', 'x'], 'main'), ['main', 'dev', 'x']);
    assert.deepEqual(baseChoices(['dev', 'main'], undefined), ['dev', 'main']);
  });

  it('another branch sends base and turns carry off; the current branch is the old behaviour', () => {
    assert.deepEqual(worktreeParams(true, null, 'main'), { carry: true });
    assert.deepEqual(worktreeParams(true, 'main', 'main'), { carry: true });
    assert.deepEqual(worktreeParams(false, undefined, 'main'), { carry: false });
    assert.deepEqual(worktreeParams(true, 'dev', 'main'), { carry: false, base: 'dev' });
    // 分离的 HEAD：选了分支就带上
    assert.deepEqual(worktreeParams(true, 'main', undefined), { carry: false, base: 'main' });
  });

  it('the base picker is only on the card when the worktree option is on and usable; carry greys out for another branch', () => {
    const app = readFileSync(join(root, 'web/src/App.tsx'), 'utf8');
    // 分支那一格：独立副本（能用）时是起点菜单，否则是切换分支
    assert.match(app, /: wt\.on && info!\.worktree === 'ok'\s*\? <WorktreeBase [^\n]*\n\s*: <BranchMini /);
    assert.equal(app.match(/<WorktreeBase /g)?.length, 1);
    assert.match(app, /carryOff=\{wt\.base && wt\.base !== info!\.branch \? 'wt\.base\.carryOff' : null\}/);
    assert.match(app, /worktreeParams\(wtCarry, wtBaseHere, infoHere\.branch\)/);
    // 不存进设置
    assert.doesNotMatch(app, /api\.settings\(\{ worktreeBase/);
    const mini = readFileSync(join(root, 'web/src/WorktreeMini.tsx'), 'utf8');
    assert.match(mini, /aria-disabled=\{carryOff \? true : undefined\}/);
    const base = readFileSync(join(root, 'web/src/WorktreeBase.tsx'), 'utf8');
    assert.match(base, /api\.branches\(path\)/);
    assert.match(base, /className=\{`pc-mini pc-wt-base\$\{chosen \? ' other' : ''\}`\}/);
  });
});
