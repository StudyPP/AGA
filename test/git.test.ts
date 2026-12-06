import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createBranch, diffStat, dirtyFromStatus, fullDiff, gitInfo, initRepo, isDirty, listBranches, parseBranches, switchBranch, untrackedConflicts, validBranchName } from '../server/git.ts';
import { makeRepo, tempDir } from './helpers.ts';

const sh = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=aga-test', '-c', 'user.email=aga-test@example.invalid', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });

describe('diffStat', () => {
  it('counts added and removed lines per file, ignoring the file headers', () => {
    const diff = [
      'diff --git a/a.js b/a.js',
      'index 1..2 100644',
      '--- a/a.js',
      '+++ b/a.js',
      '@@ -1,2 +1,3 @@',
      '-old',
      '+new',
      '+more',
      ' same',
      'diff --git a/dir/b.txt b/dir/b.txt',
      '--- a/dir/b.txt',
      '+++ b/dir/b.txt',
      '-gone',
    ].join('\n');
    assert.deepEqual(diffStat(diff), [
      { path: 'a.js', added: 2, removed: 1 },
      { path: 'dir/b.txt', added: 0, removed: 1 },
    ]);
  });

  it('returns nothing for an empty diff', () => {
    assert.deepEqual(diffStat(''), []);
  });
});

describe('git', () => {
  it('reports a repository and its branch', async () => {
    const repo = makeRepo();
    const info = await gitInfo(repo);
    assert.equal(info.isGit, true);
    assert.ok(info.branch, 'branch name is known');
  });

  it('reports a plain folder as not a repository', async () => {
    assert.deepEqual(await gitInfo(tempDir()), { isGit: false });
  });

  it('includes both modified tracked files and new untracked files', async () => {
    const repo = makeRepo({ 'refund.js': 'const refunds = [];\n' });
    writeFileSync(join(repo, 'refund.js'), 'const refunds = [];\nconst results = new Map();\n');
    writeFileSync(join(repo, 'new.js'), 'export {};\n');
    const diff = await fullDiff(repo);
    assert.match(diff, /\+const results = new Map\(\);/);
    assert.match(diff, /new\.js/);
    assert.deepEqual(diffStat(diff).map((f) => f.path).sort(), ['new.js', 'refund.js']);
  });

  it('returns an empty diff for a clean working tree', async () => {
    assert.equal((await fullDiff(makeRepo())).trim(), '');
  });
});

describe('branch helpers', () => {
  it('accepts normal branch names and rejects ones git would refuse', () => {
    for (const ok of ['main', 'feature/login', 'fix-12', 'v1.2', 'user/ada/x']) assert.equal(validBranchName(ok), true, ok);
    for (const bad of ['', 'has space', '-x', '/x', 'x/', 'a..b', 'x.lock', 'x.', '@', 'a@{b', 'a//b', '.hidden', 'a/.b', 'a~1', 'a^', 'a:b', 'a?', 'a*', 'a[b', 'a\\b']) {
      assert.equal(validBranchName(bad), false, JSON.stringify(bad));
    }
  });

  it('parses for-each-ref output into a sorted, de-duplicated list', () => {
    assert.deepEqual(parseBranches('refs/heads/main\nrefs/heads/feature/b\n\nrefs/heads/feature/a\nrefs/heads/main\n'), ['feature/a', 'feature/b', 'main']);
    // 和标签同名的分支：完整 refname 去掉前缀后还是 foo，不是 heads/foo
    assert.deepEqual(parseBranches('refs/heads/foo\nrefs/heads/heads/x\n'), ['foo', 'heads/x']);
    assert.deepEqual(parseBranches(''), []);
  });

  it('treats tracked changes as dirty but not untracked or ignored files', () => {
    assert.equal(dirtyFromStatus(''), false);
    assert.equal(dirtyFromStatus('?? new.js\n!! dist/\n'), false);
    assert.equal(dirtyFromStatus(' M refund.js\n'), true);
    assert.equal(dirtyFromStatus('A  added.js\n?? new.js\n'), true);
  });
});

describe('branch operations', () => {
  it('lists local branches with the current one', async () => {
    const repo = makeRepo();
    const cur = (await gitInfo(repo)).branch!;
    const l = await listBranches(repo);
    assert.equal(l.isGit, true);
    assert.equal(l.current, cur);
    assert.deepEqual(l.branches, [cur]);
  });

  it('creates a branch, switches back and refuses to switch with uncommitted changes', async () => {
    const repo = makeRepo();
    const base = (await gitInfo(repo)).branch!;
    const made = await createBranch(repo, 'feature/x');
    assert.equal(made.current, 'feature/x');
    assert.deepEqual(made.branches, [base, 'feature/x'].sort());
    await assert.rejects(createBranch(repo, 'feature/x'), /branch-exists/);
    await assert.rejects(createBranch(repo, 'bad name'), /bad-branch/);
    assert.equal((await switchBranch(repo, base)).current, base);
    // 未跟踪的文件不挡切换
    writeFileSync(join(repo, 'new.js'), 'export {};\n');
    assert.equal((await switchBranch(repo, 'feature/x')).current, 'feature/x');
    writeFileSync(join(repo, 'refund.js'), 'changed\n');
    await assert.rejects(switchBranch(repo, base), /git-dirty/);
    assert.equal((await gitInfo(repo)).branch, 'feature/x');
    await assert.rejects(switchBranch(repo, 'nope'), /branch-not-found/);
  });

  it('lists and switches to a branch that shares its name with a tag', async () => {
    const repo = makeRepo();
    const base = (await gitInfo(repo)).branch!;
    sh(repo, 'tag', 'foo');
    sh(repo, 'branch', 'foo');
    const l = await listBranches(repo);
    assert.deepEqual(l.branches, [base, 'foo'].sort());
    const on = await switchBranch(repo, 'foo');
    assert.equal(on.current, 'foo', 'still on a branch, not a detached HEAD');
    assert.deepEqual(on.branches, [base, 'foo'].sort(), 'no duplicate heads/foo entry');
  });

  it('reports untracked files the target branch would overwrite', async () => {
    const repo = makeRepo();
    const base = (await gitInfo(repo)).branch!;
    await createBranch(repo, 'feat');
    writeFileSync(join(repo, 'x.txt'), 'theirs\n');
    sh(repo, 'add', 'x.txt');
    sh(repo, 'commit', '-qm', 'x');
    await switchBranch(repo, base);
    writeFileSync(join(repo, 'x.txt'), 'mine\n');
    assert.deepEqual(await untrackedConflicts(repo, 'feat'), ['x.txt']);
    await assert.rejects(switchBranch(repo, 'feat'), /git-untracked-conflict/);
    assert.equal((await gitInfo(repo)).branch, base);
  });

  it('does not count a moved submodule pointer as uncommitted changes', async () => {
    const repo = makeRepo();
    const base = (await gitInfo(repo)).branch!;
    const sub = join(repo, 'sub');
    mkdirSync(sub);
    sh(sub, 'init', '-q');
    writeFileSync(join(sub, 'a.txt'), '1\n');
    sh(sub, 'add', '-A');
    sh(sub, 'commit', '-qm', 'one');
    sh(repo, 'add', 'sub');
    sh(repo, 'commit', '-qm', 'add sub');
    await createBranch(repo, 'other');
    // 子模块里换了提交：普通 status 显示 M sub
    writeFileSync(join(sub, 'a.txt'), '2\n');
    sh(sub, 'commit', '-qam', 'two');
    assert.match(sh(repo, 'status', '--porcelain'), /sub/);
    assert.equal(await isDirty(repo), false);
    assert.equal((await switchBranch(repo, base)).current, base);
  });

  it('initialises a plain folder and lists its unborn branch', async () => {
    const dir = tempDir();
    await assert.rejects(switchBranch(dir, 'main'), /not-git/);
    const l = await initRepo(dir);
    assert.equal(l.isGit, true);
    assert.ok(l.current, 'unborn branch is reported');
    assert.deepEqual(l.branches, [l.current]);
    assert.equal((await gitInfo(dir)).isGit, true);
  });
});
