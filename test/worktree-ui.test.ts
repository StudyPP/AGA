// 独立副本在界面里的纯函数（web/src/worktree.ts）、文案齐全、设置搜索能找到
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import type { Task, TaskWorktree } from '../shared/types.ts';
import { DICTS, errorText, makeT } from '../web/src/i18n.ts';
import { sameRepo } from '../web/src/git/model.ts';
import { SETTINGS_ROWS } from '../web/src/settingsIndex.ts';
import {
  applyBlock, deleteConfirmText, joinSub, pathRoots, pendingRows, pl, shortBranch, workLocal, workRoot, worktreeChoice, worktreeOffReason,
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

describe('worktree strings and settings', () => {
  it('every wt.* key used in the components exists in both languages', () => {
    const src = ['web/src/WorktreePanel.tsx', 'web/src/WorktreeMini.tsx', 'web/src/worktree.ts', 'web/src/Sidebar.tsx', 'web/src/TaskView.tsx',
      'web/src/git/GitView.tsx', 'web/src/SettingsGit.tsx'].map((f) => readFileSync(join(root, f), 'utf8')).join('\n');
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
        'undo-failed', 'undo-bad-name', 'worktree-base-commit', 'worktree-reverts-carried', 'project-loading']) {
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

  it('settings search finds the worktree rows', () => {
    const ids = SETTINGS_ROWS.filter((e) => e.tab === 'git').map((e) => e.id);
    for (const id of ['git.wt-default', 'git.wt-carry', 'git.wt-where']) assert.ok(ids.includes(id), id);
  });
});
