// Git 视图的纯函数（web/src/git/model.ts）、文案齐全、快捷键不冲突
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import type { GitEntry, GitErrorCode, GitStatus } from '../shared/types.ts';
import { DICTS, makeT } from '../web/src/i18n.ts';
import { commandOf, findConflict, reservedReason } from '../web/src/shortcuts.ts';
import {
  POLL_LOCAL, POLL_SLOW, POLL_SSH, canCreateBranch, canDiscard, commitBlock, commitMode, discardPlan, errorAction, filterBranches, gitErrorText,
  groupRows, isDefaultBranch, loadErrorKind, navIndex, nextSlowRuns, normBranch, pollDelay, projectRel, refLabels, sameRepo, splitPath, syncState, visibleRows,
} from '../web/src/git/model.ts';

const e = (path: string, code: GitEntry['code'] = 'M', x: Partial<GitEntry> = {}): GitEntry => ({ path, code, ...x });
const st = (x: Partial<GitStatus> = {}, b: Partial<GitStatus['branch']> = {}): GitStatus => ({
  isGit: true, top: '/r', prefix: '', branch: { head: 'main', oid: 'a'.repeat(40), ahead: 0, behind: 0, ...b },
  staged: [], unstaged: [], untracked: [], conflicts: [], truncated: false, total: 0, hasRemote: true, headPushed: false, canUndo: false, busy: false, ...x,
});

describe('git view rows', () => {
  it('groups untracked files after tracked changes and keys rows by group', () => {
    const s = st({ staged: [e('a.ts')], unstaged: [e('a.ts'), e('b.ts', 'D')], untracked: [e('n.txt', '?')], conflicts: [e('c.ts', 'U')] });
    const g = groupRows(s);
    assert.deepEqual(g.changes.map((r) => [r.key, r.untracked]), [['changes:a.ts', false], ['changes:b.ts', false], ['changes:n.txt', true]]);
    assert.equal(g.staged[0].key, 'staged:a.ts');
    assert.deepEqual(visibleRows(s, {}).map((r) => r.key), ['conflicts:c.ts', 'staged:a.ts', 'changes:a.ts', 'changes:b.ts', 'changes:n.txt']);
    assert.deepEqual(visibleRows(s, { staged: true, conflicts: true }).map((r) => r.key), ['changes:a.ts', 'changes:b.ts', 'changes:n.txt']);
  });

  it('splits names and maps repo paths into the project', () => {
    assert.deepEqual(splitPath('src/ui/a.ts'), { name: 'a.ts', dir: 'src/ui' });
    assert.deepEqual(splitPath('a.ts'), { name: 'a.ts', dir: '' });
    assert.equal(projectRel('app/src/a.ts', 'app/'), 'src/a.ts');
    assert.equal(projectRel('other/a.ts', 'app/'), null);
    assert.equal(projectRel('a.ts', ''), 'a.ts');
    // 前缀只按整段目录比，不把 application/ 当成 app/ 里面
    assert.equal(projectRel('application/a.ts', 'app'), null);
  });

  it('moves keyboard focus within bounds', () => {
    assert.equal(navIndex('ArrowDown', 0, 3), 1);
    assert.equal(navIndex('ArrowDown', 2, 3), 2);
    assert.equal(navIndex('ArrowUp', 0, 3), 0);
    assert.equal(navIndex('Home', 2, 3), 0);
    assert.equal(navIndex('End', 0, 3), 2);
    assert.equal(navIndex('Enter', 0, 3), null);
    assert.equal(navIndex('ArrowDown', 0, 0), null);
  });
});

describe('git view sync button', () => {
  it('picks push, publish, pull or a disabled reason', () => {
    assert.deepEqual(syncState(st({}, { upstream: 'origin/main', ahead: 2 })), { kind: 'push', n: 2 });
    assert.deepEqual(syncState(st({}, { upstream: 'origin/main', behind: 3 })), { kind: 'pull', n: 3 });
    assert.deepEqual(syncState(st({ busy: true }, { upstream: 'origin/main', behind: 3 })), { kind: 'pull', n: 3, blocked: 'busy' });
    assert.deepEqual(syncState(st({}, { upstream: 'origin/main', ahead: 1, behind: 1 })), { kind: 'diverged', ahead: 1, behind: 1 });
    assert.deepEqual(syncState(st({}, { upstream: 'origin/main' })), { kind: 'upToDate' });
    assert.deepEqual(syncState(st()), { kind: 'publish' });
    assert.deepEqual(syncState(st({ hasRemote: false })), { kind: 'noRemote' });
    assert.deepEqual(syncState(st({}, { head: null })), { kind: 'detached' });
    assert.deepEqual(syncState(st({ op: 'merge' }, { upstream: 'origin/main', ahead: 1 })), { kind: 'op', op: 'merge' });
    assert.deepEqual(syncState(st({}, { oid: null })), { kind: 'unborn' });
  });
});

describe('git view commit button', () => {
  it('commits staged changes, or tracked changes when nothing is staged (never untracked)', () => {
    assert.deepEqual(commitMode(st({ staged: [e('a')], unstaged: [e('b')] })), { kind: 'staged', n: 1 });
    assert.deepEqual(commitMode(st({ unstaged: [e('a'), e('b')], untracked: [e('n', '?')] })), { kind: 'tracked', n: 2 });
    assert.deepEqual(commitMode(st({ untracked: [e('n', '?')] })), { kind: 'none' });
  });

  it('explains why it is disabled', () => {
    assert.equal(commitBlock(st({ staged: [e('a')] }), { message: 'Fix', amend: false }), null);
    assert.equal(commitBlock(st({ staged: [e('a')] }), { message: '  ', amend: false }), 'git.commit.needMessage');
    assert.equal(commitBlock(st(), { message: 'x', amend: false }), 'git.commit.nothing');
    assert.equal(commitBlock(st({ untracked: [e('n', '?')] }), { message: 'x', amend: false }), 'git.commit.nothing');
    // 修改上一次提交：可以什么都不暂存、也可以不写说明（保留原来的）
    assert.equal(commitBlock(st(), { message: '', amend: true }), null);
    // 合并解决完：没写说明也行（用默认的合并说明）；还有冲突时不行
    assert.equal(commitBlock(st({ op: 'merge' }), { message: '', amend: false }), null);
    assert.equal(commitBlock(st({ op: 'merge', conflicts: [e('c', 'U')] }), { message: 'x', amend: false }), 'git.commit.conflicts');
  });

  it('flags the default branch', () => {
    assert.ok(isDefaultBranch('main'));
    assert.ok(isDefaultBranch('master'));
    assert.ok(!isDefaultBranch('feature/main'));
    assert.ok(!isDefaultBranch(null));
  });
});

describe('git view discard confirmation', () => {
  const rows = (s: GitStatus) => groupRows(s);
  it('words a single discard by what will happen', () => {
    const g = rows(st({ unstaged: [e('m.ts'), e('gone.ts', 'D'), e('sub', 'M', { sub: true })], untracked: [e('new.txt', '?')], staged: [e('s.ts')] }));
    assert.equal(discardPlan([g.changes.find((r) => r.entry.path === 'new.txt')!])!.kind, 'delete');
    assert.equal(discardPlan([g.changes.find((r) => r.entry.path === 'gone.ts')!])!.kind, 'restore');
    assert.equal(discardPlan([g.changes[0]])!.kind, 'discard');
    // 已暂存的、子模块：不提供丢弃
    assert.equal(discardPlan(g.staged), null);
    assert.equal(canDiscard(g.changes.find((r) => r.entry.path === 'sub')!), false);
  });

  it('says an intent-to-add file will be deleted, and offers nothing for an untracked folder', () => {
    const g = rows(st({ unstaged: [e('ita.txt', 'A')], untracked: [e('nest/', '?', { dir: true })] }));
    const ita = g.changes.find((r) => r.entry.path === 'ita.txt')!;
    assert.equal(discardPlan([ita])!.kind, 'delete');
    assert.equal(canDiscard(g.changes.find((r) => r.entry.path === 'nest/')!), false);
    assert.equal(discardPlan(g.changes)!.kind, 'delete', 'only the i-t-a file is discardable');
    const bulk = discardPlan(rows(st({ unstaged: [e('ita.txt', 'A'), e('m.ts')] })).changes)!;
    assert.equal(bulk.untracked, 1, 'the i-t-a file counts as one to delete');
  });

  it('counts untracked files in a bulk discard', () => {
    const g = rows(st({ unstaged: [e('a'), e('b')], untracked: [e('x', '?'), e('y', '?'), e('z', '?')] }));
    const p = discardPlan(g.changes)!;
    assert.equal(p.kind, 'bulk');
    assert.equal(p.paths.length, 5);
    assert.equal(p.untracked, 3);
  });
});

describe('git view polling and events', () => {
  it('polls slower over SSH and backs off after three slow reads in a row', () => {
    assert.equal(pollDelay(false, 0), POLL_LOCAL);
    assert.equal(pollDelay(true, 0), POLL_SSH);
    let n = 0;
    n = nextSlowRuns(n, 2500); n = nextSlowRuns(n, 3000);
    assert.equal(pollDelay(false, n), POLL_LOCAL);
    n = nextSlowRuns(n, 2100);
    assert.equal(pollDelay(false, n), POLL_SLOW);
    // 一次快的就恢复
    n = nextSlowRuns(n, 100);
    assert.equal(pollDelay(true, n), POLL_SSH);
  });

  it('matches git events to the same repository', () => {
    assert.ok(sameRepo('/home/u/p', '/home/u/p/'));
    assert.ok(sameRepo('C:\\work\\p', 'c:/work/p'));
    assert.ok(sameRepo('/home/u/p', '/home/u/p/sub'));
    assert.ok(!sameRepo('/home/u/p', '/home/u/p2'));
    assert.ok(!sameRepo('', '/x'));
  });
});

describe('git view branches', () => {
  it('filters and offers to create only valid new names', () => {
    const list = ['main', 'feature/login', 'fix-Login'];
    assert.deepEqual(filterBranches(list, 'login'), ['feature/login', 'fix-Login']);
    assert.deepEqual(filterBranches(list, ''), list);
    assert.equal(canCreateBranch(list, 'main'), null);
    assert.equal(canCreateBranch(list, 'my branch'), 'my-branch');
    assert.equal(canCreateBranch(list, 'bad..name'), null);
    assert.equal(canCreateBranch(list, '-x'), null);
    assert.equal(canCreateBranch(list, ''), null);
    assert.equal(normBranch('  a  b '), 'a-b');
  });

  it('cleans up ref decorations', () => {
    assert.deepEqual(refLabels(['HEAD -> main', 'origin/main', 'tag: v1.0', 'HEAD']), ['main', 'origin/main', 'v1.0']);
  });
});

describe('git view errors and strings', () => {
  const codes: GitErrorCode[] = [
    'git-missing', 'not-git', 'git-locked', 'git-timeout', 'identity-unset', 'nothing-to-commit', 'sign-failed', 'commit-failed',
    'git-conflicts', 'push-rejected', 'push-declined', 'pull-diverged', 'local-changes', 'no-upstream', 'auth-failed', 'network',
    'task-running', 'git-stale', 'bad-path', 'bad-branch', 'git-op-in-progress', 'git-detached', 'git-failed',
    'amend-pushed', 'no-remote', 'empty-message', 'undo-unavailable', 'nothing-staged', 'ai-off', 'ai-empty', 'too-large', 'bad-request',
    'push-mismatch', 'folder-missing',
    'worktree-branch-locked', 'branch-in-worktree', 'worktree-missing', 'worktree-unsupported', 'worktree-carry-failed', 'worktree-failed',
    'worktree-running', 'worktree-duplicate', 'undo-changed', 'nothing-to-undo',
  ];
  const passed = ['ssh-connect', 'ssh-timeout', 'ssh-auth', 'ssh-hostkey', 'ssh-closed', 'ssh-missing', 'branch-not-found', 'branch-exists',
    'git-dirty', 'git-untracked-conflict', 'no-agents', 'task-not-found', 'forbidden'];

  it('has a message for every error code in both languages', () => {
    for (const lang of ['zh', 'en'] as const) {
      const t = makeT(lang);
      for (const c of [...codes, ...passed]) {
        const msg = gitErrorText(t, c);
        assert.notEqual(msg, t('err.generic', { msg: c }), `${lang}: ${c}`);
      }
      // 不认识的码：通用文案带上原码
      assert.equal(gitErrorText(t, 'weird-code'), t('err.generic', { msg: 'weird-code' }));
    }
  });

  it('suggests a follow-up action for some errors', () => {
    assert.equal(errorAction('identity-unset'), 'terminal');
    assert.equal(errorAction('auth-failed'), 'terminal');
    assert.equal(errorAction('push-rejected'), 'pull');
    assert.equal(errorAction('push-mismatch'), 'terminal');
    assert.equal(loadErrorKind('folder-missing'), 'other', 'a missing folder is not reported as missing git');
    assert.equal(errorAction('git-failed'), null);
    assert.equal(loadErrorKind('git-missing'), 'missing');
    assert.equal(loadErrorKind('ssh-connect'), 'ssh');
    assert.equal(loadErrorKind('git-timeout'), 'other');
  });

  it('has status-letter and operation names', () => {
    for (const lang of ['zh', 'en'] as const) {
      const d = DICTS[lang] as Record<string, string>;
      for (const c of ['M', 'A', 'D', 'R', 'C', 'T', 'U', 'untracked']) assert.ok(`git.code.${c}` in d, `${lang}: git.code.${c}`);
      for (const op of ['merge', 'rebase', 'cherry-pick', 'revert']) assert.ok(`git.op.${op}` in d, `${lang}: git.op.${op}`);
      for (const g of ['conflicts', 'staged', 'changes']) assert.ok(`git.section.${g}` in d, `${lang}: git.section.${g}`);
    }
  });

  it('every literal t() key under web/src/git exists', () => {
    const dir = fileURLToPath(new URL('../web/src/git/', import.meta.url));
    const zh = DICTS.zh as Record<string, string>;
    const missing: string[] = [];
    for (const f of readdirSync(dir)) {
      if (!/\.tsx?$/.test(f)) continue;
      const src = readFileSync(join(dir, f), 'utf8');
      for (const m of src.matchAll(/\bt\(\s*'([^'$]+)'/g)) if (!(m[1] in zh)) missing.push(`${f}: ${m[1]}`);
    }
    assert.deepEqual(missing, []);
  });
});

describe('git shortcuts', () => {
  it('lists commit as a fixed Mod+Enter that clashes with nothing', () => {
    const c = commandOf('git.commit')!;
    assert.deepEqual(c.defaults, ['Mod+Enter']);
    assert.equal(c.fixed, true);
    assert.equal(c.contextNote, 'git');
    for (const mac of [true, false]) {
      assert.equal(findConflict('Mod+Enter', 'git.commit', undefined, mac), null);
      assert.equal(reservedReason('Mod+Enter', mac), null);
    }
    assert.deepEqual(commandOf('git.refresh')!.defaults, []);
    assert.deepEqual(commandOf('panel.changes')!.defaults, ['Ctrl+Shift+G']);
  });
});
