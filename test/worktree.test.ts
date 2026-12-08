import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { makeRepo, tempDir } from './helpers.ts';

// 不碰用户自己的 git 配置，也没有 git 身份：空的 HOME、不读系统配置、只认配置里的身份（没有 = 提交失败）。
// AGA 自己做的提交（带过去的改动、快照）用固定身份，这样也能成功
const home = tempDir('aga-wt-home-');
process.env.HOME = home;
process.env.XDG_CONFIG_HOME = join(home, '.config');
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_CONFIG_COUNT = '1';
process.env.GIT_CONFIG_KEY_0 = 'user.useConfigOnly';
process.env.GIT_CONFIG_VALUE_0 = 'true';
delete process.env.GIT_AUTHOR_NAME; delete process.env.GIT_AUTHOR_EMAIL; delete process.env.GIT_COMMITTER_NAME; delete process.env.GIT_COMMITTER_EMAIL;
delete process.env.EMAIL;

const wtm = await import('../server/worktree.ts');
const { applyToProject, createTaskWorktree, parseLockReason, removeTaskWorktree, snapshotRef, snapshotWorktree, treeOf, undoApply, worktreeBranchName, worktreeCounts, worktreeRootFor, worktreeSlug } = wtm;
const { parseWorktreeList, switchBranch, validBranchName, workingPatch } = await import('../server/git.ts');
type TaskWorktree = import('../shared/types.ts').TaskWorktree;

/** 测试里自己跑 git（带测试身份） */
const g = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=aga-test', '-c', 'user.email=aga-test@example.invalid', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

const INST = 'abcdef12';

async function make(repo: string, o: { carry?: boolean; hint?: string; rel?: boolean; cwd?: string } = {}) {
  const taskId = randomUUID().slice(0, 8);
  const root = { local: join(tempDir('aga-wtroot-'), 'worktrees'), relativeGitdir: !!o.rel };
  const wt = await createTaskWorktree({ cwd: o.cwd ?? repo }, { taskId, hint: o.hint ?? 'Fix refund', carry: o.carry ?? true, root, inst: INST, toAgent: (p) => p });
  return { wt, taskId };
}

const read = (p: string) => readFileSync(p, 'utf8');

/** 带子目录的仓库 */
function repoWith(files: Record<string, string>): string {
  const repo = makeRepo({ 'README.md': 'r\n' });
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(join(repo, name, '..'), { recursive: true });
    writeFileSync(join(repo, name), body);
  }
  g(repo, 'add', '-A');
  g(repo, 'commit', '-qm', 'files');
  return repo;
}
const cached = (cwd: string) => g(cwd, 'diff', '--cached', '--name-status');

describe('worktree names and places', () => {
  it('makes branch names from the task text', () => {
    assert.equal(worktreeBranchName('Fix refund rounding', 'a1b2c3d4', []), 'aga/fix-refund-rounding-a1b2c3');
    assert.equal(worktreeBranchName('修复退款金额取整', 'a1b2c3d4', []), 'aga/task-a1b2c3');
    assert.equal(worktreeBranchName('', 'a1b2c3d4', []), 'aga/task-a1b2c3');
    assert.equal(worktreeBranchName('Fix refund', 'a1b2c3d4', ['aga/fix-refund-a1b2c3']), 'aga/fix-refund-a1b2c3-2');
    assert.equal(worktreeBranchName('Fix refund', 'a1b2c3d4', ['aga/fix-refund-a1b2c3', 'aga/fix-refund-a1b2c3-2']), 'aga/fix-refund-a1b2c3-3');
    assert.equal(worktreeBranchName('Fix refund', 'a1b2c3d4', [], 'aga-wt/'), 'aga-wt/fix-refund-a1b2c3');
    const long = worktreeSlug('please refactor the whole refund calculation module and its many many tests');
    assert.ok(long.length <= 32 && !long.endsWith('-'), long);
    for (const h of ['Fix refund', '..lock', 'a.b c/d e~f^g:h', 'x'.repeat(200), '修']) assert.ok(validBranchName(worktreeBranchName(h, 'a1b2c3d4', [])), h);
  });

  it('parses lock reasons and the porcelain list', () => {
    assert.deepEqual(parseLockReason('aga:abcdef12:t1234567'), { inst: 'abcdef12', taskId: 't1234567' });
    assert.equal(parseLockReason('mine'), null);
    assert.equal(parseLockReason(undefined), null);
    const list = parseWorktreeList('worktree /r\nHEAD 1111\nbranch refs/heads/main\n\nworktree /w\nHEAD 2222\nbranch refs/heads/aga/x-1\nlocked aga:abcdef12:t1\n\nworktree /d\nHEAD 3333\ndetached\nprunable gitdir file points to non-existent location\n');
    assert.deepEqual(list, [
      { path: '/r', head: '1111', branch: 'refs/heads/main' },
      { path: '/w', head: '2222', branch: 'refs/heads/aga/x-1', locked: 'aga:abcdef12:t1' },
      { path: '/d', head: '3333', detached: true, prunable: true },
    ]);
  });

  it('puts worktrees in a durable place for every supported setup', () => {
    const base = { winHome: '/mnt/c/Users/u', dataDir: '/home/u/.aga', self: (d: string) => d === 'Ubuntu' };
    assert.deepEqual(worktreeRootFor({ cwd: '/home/u/app' }, { ...base, platform: 'linux', winHome: null }), { local: '/home/u/.aga/worktrees', relativeGitdir: false });
    assert.deepEqual(worktreeRootFor({ cwd: '/Users/u/app' }, { ...base, platform: 'mac', winHome: null }), { local: '/home/u/.aga/worktrees', relativeGitdir: false });
    // WSL 里运行，项目在发行版里（agent 也在发行版里）
    assert.deepEqual(worktreeRootFor({ cwd: '/home/u/app', env: { kind: 'wsl', distro: 'Ubuntu', path: '/home/u/app' } }, { ...base, platform: 'wsl' }),
      { local: '/home/u/.aga/worktrees', envSide: '/home/u/.aga/worktrees', relativeGitdir: false });
    // 另一个发行版：还不支持
    assert.equal(worktreeRootFor({ cwd: '/home/u/app', env: { kind: 'wsl', distro: 'Debian', path: '/home/u/app' } }, { ...base, platform: 'wsl' }), null);
    // /mnt/c 上的项目、Windows 版 agent：同一个盘上的 Windows 用户目录
    assert.deepEqual(worktreeRootFor({ cwd: '/mnt/c/src/app' }, { ...base, platform: 'wsl' }), { local: '/mnt/c/Users/u/.aga-worktrees', relativeGitdir: true });
    // 不在同一个盘上：那个盘的根目录
    assert.deepEqual(worktreeRootFor({ cwd: '/mnt/d/src/app' }, { ...base, platform: 'wsl' }), { local: '/mnt/d/.aga-worktrees', relativeGitdir: true });
    // 原生 Windows 的本机项目
    assert.equal(worktreeRootFor({ cwd: 'C:\\src\\app' }, { ...base, platform: 'windows', winHome: 'C:\\Users\\u', dataDir: 'C:\\Users\\u\\.aga' })?.relativeGitdir, false);
    // Windows 上的 \\wsl.localhost 项目、远程项目：不支持
    assert.equal(worktreeRootFor({ cwd: '\\\\wsl.localhost\\Ubuntu\\home\\u\\app', env: { kind: 'wsl', distro: 'Ubuntu', path: '/home/u/app' } }, { ...base, platform: 'windows', self: () => false }), null);
    assert.equal(worktreeRootFor({ cwd: 'ssh://h/app', env: { kind: 'ssh', host: 'h', path: '/app' } }, { ...base, platform: 'linux' }), null);
  });
});

describe('creating a task worktree', () => {
  it('locks it, carries uncommitted work as an AGA commit, and leaves the project index alone', async () => {
    const repo = makeRepo({ 'refund.js': 'const refunds = [];\n', 'staged.txt': 'a\n' });
    writeFileSync(join(repo, 'refund.js'), 'const refunds = [];\n// wip\n');
    writeFileSync(join(repo, 'new.txt'), 'untracked\n');
    writeFileSync(join(repo, 'staged.txt'), 'b\n');
    g(repo, 'add', 'staged.txt');
    const before = cached(repo);
    const fork = g(repo, 'rev-parse', 'HEAD').trim();
    const { wt, taskId } = await make(repo, { hint: 'Fix refund rounding' });
    assert.ok(existsSync(wt.dir));
    assert.match(wt.branch, /^aga\/fix-refund-rounding-[0-9a-f]{6}$/);
    assert.equal(wt.sub, '');
    assert.equal(wt.forkCommit, fork);
    assert.equal(wt.carried, true);
    assert.notEqual(wt.baseCommit, fork);
    assert.equal(g(repo, 'rev-parse', `refs/heads/${wt.branch}`).trim(), wt.baseCommit);
    assert.equal(g(repo, 'log', '-1', '--format=%an <%ae>|%P', wt.baseCommit).trim(), `AGA <aga@localhost>|${fork}`);
    const entry = parseWorktreeList(g(repo, 'worktree', 'list', '--porcelain')).find((e) => e.branch === `refs/heads/${wt.branch}`);
    assert.equal(entry?.locked, `aga:${INST}:${taskId}`);
    assert.equal(read(join(wt.dir, 'refund.js')), 'const refunds = [];\n// wip\n');
    assert.equal(read(join(wt.dir, 'new.txt')), 'untracked\n');
    assert.equal(read(join(wt.dir, 'staged.txt')), 'b\n');
    assert.equal(g(wt.dir, 'status', '--porcelain'), '', 'the worktree starts clean on its carried commit');
    assert.equal(cached(repo), before, 'the project index is untouched');
    assert.equal(await treeOf(wt.dir), wt.baseTree);
    assert.equal(wt.baseTree, g(repo, 'rev-parse', `${wt.baseCommit}^{tree}`).trim());
  });

  it('starts clean from HEAD without carry', async () => {
    const repo = makeRepo();
    writeFileSync(join(repo, 'refund.js'), '// wip\n');
    const { wt } = await make(repo, { carry: false });
    assert.equal(wt.carried, false);
    assert.equal(wt.baseCommit, wt.forkCommit);
    assert.equal(read(join(wt.dir, 'refund.js')), 'const refunds = [];\n');
    assert.equal(await treeOf(wt.dir), wt.baseTree);
  });

  it('uses aga-wt/ when the repo has a branch called aga', async () => {
    const repo = makeRepo();
    g(repo, 'branch', 'aga');
    const { wt } = await make(repo);
    assert.match(wt.branch, /^aga-wt\/fix-refund-/);
  });

  it('fails instead of carrying part of the changes, and cleans up', async () => {
    const repo = makeRepo();
    for (let i = 0; i < 501; i++) writeFileSync(join(repo, `u${i}.txt`), `${i}\n`);
    await assert.rejects(make(repo), (e: any) => e.message === 'worktree-carry-failed');
    assert.equal(parseWorktreeList(g(repo, 'worktree', 'list', '--porcelain')).length, 1);
    assert.equal(g(repo, 'for-each-ref', 'refs/heads/aga').trim(), '');
  });

  it('writes a relative .git file when asked (Windows git can open a worktree WSL git made)', async () => {
    const repo = makeRepo();
    const { wt } = await make(repo, { rel: true });
    const dotgit = read(join(wt.dir, '.git'));
    assert.match(dotgit, /^gitdir: \.\.\//);
    assert.equal(g(wt.dir, 'rev-parse', '--abbrev-ref', 'HEAD').trim(), wt.branch);
    assert.equal(g(wt.dir, 'status', '--porcelain'), '');
  });

  it('keeps the project from switching to a branch a worktree has checked out', async () => {
    const repo = makeRepo();
    const { wt } = await make(repo, { carry: false });
    await assert.rejects(switchBranch(repo, wt.branch), (e: any) => e.message === 'branch-in-worktree');
  });
});

describe('snapshot trees', () => {
  it('never touches the real index of the project or the worktree', async () => {
    const repo = makeRepo({ 'a.txt': 'a\n', 'b.txt': 'b\n' });
    writeFileSync(join(repo, 'a.txt'), 'A\n');
    g(repo, 'add', 'a.txt');
    writeFileSync(join(repo, 'b.txt'), 'B\n');
    writeFileSync(join(repo, 'c.txt'), 'c\n');
    const before = cached(repo);
    const tree = await treeOf(repo);
    assert.equal(cached(repo), before);
    assert.equal(g(repo, 'show', `${tree}:b.txt`), 'B\n');
    assert.equal(g(repo, 'show', `${tree}:c.txt`), 'c\n');
    assert.deepEqual(readdirSync(join(repo, '.git')).filter((n) => n.startsWith('aga-snap')), [], 'the temp index is removed');
    const { wt } = await make(repo, { carry: false });
    writeFileSync(join(wt.dir, 'x.txt'), 'x\n');
    g(wt.dir, 'add', 'x.txt');
    const wb = cached(wt.dir);
    await treeOf(wt.dir);
    assert.equal(cached(wt.dir), wb);
  });
});

describe('applying to the project folder', () => {
  it('applies only new changes each time and never touches staged entries', async () => {
    const lines = (edit: Record<number, string> = {}) => Array.from({ length: 20 }, (_, i) => edit[i + 1] ?? String(i + 1)).join('\n') + '\n';
    const repo = makeRepo({ 'f.txt': lines(), 's.txt': 's\n' });
    writeFileSync(join(repo, 's.txt'), 'staged\n');
    g(repo, 'add', 's.txt');
    const { wt } = await make(repo, { carry: false });
    writeFileSync(join(wt.dir, 'f.txt'), lines({ 1: 'ONE' }));
    writeFileSync(join(wt.dir, 'n.txt'), 'new\n');
    const before = cached(repo);
    const a = await applyToProject(repo, wt);
    assert.equal(a.result.status, 'applied');
    assert.deepEqual(a.result.files.sort(), ['f.txt', 'n.txt']);
    assert.equal(read(join(repo, 'f.txt')), lines({ 1: 'ONE' }));
    assert.equal(read(join(repo, 'n.txt')), 'new\n');
    assert.equal(cached(repo), before, 'staged entries stay as they were');
    assert.match(g(repo, 'status', '--porcelain'), /^ M f\.txt$/m, 'applied changes are unstaged');
    wt.applied = a.applied;
    // 用户在项目里接着改，副本里又改了一处：第二次只带来新的那一处
    writeFileSync(join(repo, 'f.txt'), lines({ 1: 'ONE', 20: 'TWENTY' }));
    writeFileSync(join(wt.dir, 'f.txt'), lines({ 1: 'ONE', 10: 'TEN' }));
    const b = await applyToProject(repo, wt);
    assert.equal(b.result.status, 'applied', b.result.detail);
    assert.deepEqual(b.result.files, ['f.txt']);
    assert.equal(read(join(repo, 'f.txt')), lines({ 1: 'ONE', 10: 'TEN', 20: 'TWENTY' }), 'the first hunk is not applied twice');
    wt.applied = b.applied;
    assert.equal((await applyToProject(repo, wt)).result.status, 'nothing');
    assert.equal((await worktreeCounts(wt)).pending.length, 0);
  });

  it('writes conflict markers for clashing hunks and still applies the rest', async () => {
    const repo = makeRepo({ 'f.txt': 'a\nb\nc\n' });
    const { wt } = await make(repo, { carry: false });
    writeFileSync(join(wt.dir, 'f.txt'), 'a\nWT\nc\n');
    writeFileSync(join(wt.dir, 'add.txt'), 'added\n');
    writeFileSync(join(repo, 'f.txt'), 'a\nPROJECT\nc\n');
    const before = cached(repo);
    const r = await applyToProject(repo, wt);
    assert.equal(r.result.status, 'conflicts');
    assert.deepEqual(r.result.conflicts, ['f.txt']);
    assert.match(read(join(repo, 'f.txt')), /<<<<<<<[\s\S]*PROJECT[\s\S]*=======[\s\S]*WT[\s\S]*>>>>>>>/);
    assert.equal(read(join(repo, 'add.txt')), 'added\n');
    assert.equal(cached(repo), before, 'the real index has no conflict stages');
    assert.deepEqual(r.applied?.conflicts, ['f.txt']);
  });

  it('writes nothing when the patch cannot apply', async () => {
    const repo = makeRepo({ 'f.txt': 'a\nb\nc\n', 'g.txt': 'g\n' });
    const { wt } = await make(repo, { carry: false });
    writeFileSync(join(wt.dir, 'f.txt'), 'a\nWT\nc\n');
    writeFileSync(join(wt.dir, 'g.txt'), 'G\n');
    rmSync(join(repo, 'f.txt'));
    const tree = await treeOf(repo);
    const r = await applyToProject(repo, wt);
    assert.equal(r.result.status, 'failed');
    assert.ok(r.result.detail);
    assert.equal(r.applied, undefined);
    assert.equal(await treeOf(repo), tree, 'the project is unchanged');
    assert.equal(read(join(repo, 'g.txt')), 'g\n');
  });

  it('keeps non-UTF-8 bytes intact through carry and apply (GBK)', async () => {
    const gbk = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0x0a]); // “中文” in GBK
    const repo = makeRepo({ 'readme.txt': 'x\n' });
    writeFileSync(join(repo, 'gbk.txt'), gbk);
    writeFileSync(join(repo, 'readme.txt'), Buffer.concat([Buffer.from('x\n'), gbk]));
    const { wt } = await make(repo);
    assert.deepEqual(readFileSync(join(wt.dir, 'gbk.txt')), gbk, 'carried untracked GBK file');
    assert.deepEqual(readFileSync(join(wt.dir, 'readme.txt')), Buffer.concat([Buffer.from('x\n'), gbk]), 'carried GBK edit');
    const more = Buffer.concat([gbk, Buffer.from([0xb2, 0xe2, 0xca, 0xd4, 0x0a])]); // + “测试”
    writeFileSync(join(wt.dir, 'gbk.txt'), more);
    writeFileSync(join(wt.dir, 'gbk2.txt'), more);
    const r = await applyToProject(repo, wt);
    assert.equal(r.result.status, 'applied');
    assert.deepEqual(readFileSync(join(repo, 'gbk.txt')), more);
    assert.deepEqual(readFileSync(join(repo, 'gbk2.txt')), more);
  });

  it('ignores diff settings in the repo config that would break the patch', async () => {
    const repo = repoWith({ 'f.txt': 'a\n\nb\n', 'sub/k.txt': 'k\n' });
    for (const [k, v] of [['diff.noprefix', 'true'], ['diff.mnemonicPrefix', 'true'], ['diff.relative', 'true'], ['color.diff', 'always'], ['color.ui', 'always'], ['diff.suppressBlankEmpty', 'true'], ['diff.external', 'false']]) g(repo, 'config', k, v);
    writeFileSync(join(repo, 'f.txt'), 'a\n\nB\n');
    writeFileSync(join(repo, 'sub', 'k.txt'), 'K\n');
    writeFileSync(join(repo, 'u.txt'), 'u\n');
    const { wt } = await make(repo);
    assert.equal(read(join(wt.dir, 'f.txt')), 'a\n\nB\n');
    assert.equal(read(join(wt.dir, 'sub', 'k.txt')), 'K\n');
    assert.equal(read(join(wt.dir, 'u.txt')), 'u\n');
    writeFileSync(join(wt.dir, 'f.txt'), 'A\n\nB\n');
    writeFileSync(join(wt.dir, 'sub', 'k.txt'), 'KK\n');
    const r = await applyToProject(repo, wt);
    assert.equal(r.result.status, 'applied', r.result.detail);
    assert.equal(read(join(repo, 'f.txt')), 'A\n\nB\n');
    assert.equal(read(join(repo, 'sub', 'k.txt')), 'KK\n');
    const p = await workingPatch(repo);
    assert.match(p!.toString('utf8'), /^diff --git a\/f\.txt b\/f\.txt$/m);
  });

  it('never reverts the user’s own carried edits: discard or reset in the worktree, then apply, leaves the project unchanged', async () => {
    const repo = makeRepo({ 'f.txt': 'b\n', 'g.txt': 'g\n' });
    writeFileSync(join(repo, 'f.txt'), 'USER EDIT\n');
    const { wt } = await make(repo);
    assert.equal(read(join(wt.dir, 'f.txt')), 'USER EDIT\n');
    // Git 视图里的丢弃、agent 自己的 checkout / reset：都回到带过来的状态
    writeFileSync(join(wt.dir, 'f.txt'), 'agent\n');
    g(wt.dir, 'checkout', '--', 'f.txt');
    assert.equal(read(join(wt.dir, 'f.txt')), 'USER EDIT\n');
    g(wt.dir, 'reset', '--hard', '-q');
    assert.equal(read(join(wt.dir, 'f.txt')), 'USER EDIT\n');
    const tree = await treeOf(repo);
    assert.equal((await applyToProject(repo, wt)).result.status, 'nothing');
    assert.equal(await treeOf(repo), tree);
    assert.equal(read(join(repo, 'f.txt')), 'USER EDIT\n');
    // agent 改了别的文件：只带回那一个
    writeFileSync(join(wt.dir, 'g.txt'), 'G\n');
    const r = await applyToProject(repo, wt);
    assert.deepEqual(r.result.files, ['g.txt']);
    assert.equal(read(join(repo, 'f.txt')), 'USER EDIT\n');
    assert.equal(read(join(repo, 'g.txt')), 'G\n');
  });

  it('applies only the project’s subdirectory', async () => {
    const repo = repoWith({ 'pkg/a.txt': 'a\n', 'other.txt': 'o\n' });
    const pkg = join(repo, 'pkg');
    const { wt } = await make(repo, { carry: false, cwd: pkg });
    assert.equal(wt.sub, 'pkg/');
    writeFileSync(join(wt.dir, 'pkg', 'a.txt'), 'A\n');
    writeFileSync(join(wt.dir, 'other.txt'), 'O\n');
    const c = await worktreeCounts(wt);
    assert.deepEqual(c.pending.map((p) => p.path), ['pkg/a.txt']);
    const r = await applyToProject(pkg, wt);
    assert.deepEqual(r.result.files, ['pkg/a.txt']);
    assert.equal(read(join(pkg, 'a.txt')), 'A\n');
    assert.equal(read(join(repo, 'other.txt')), 'o\n');
  });
});

describe('undoing an apply', () => {
  async function applied() {
    const repo = makeRepo({ 'f.txt': 'a\n' });
    writeFileSync(join(repo, 'f.txt'), 'project\n');
    const { wt } = await make(repo, { carry: false });
    writeFileSync(join(wt.dir, 'f.txt'), 'a\nwt\n');
    writeFileSync(join(wt.dir, 'n.txt'), 'n\n');
    const r = await applyToProject(repo, wt);
    wt.applied = r.applied;
    return { repo, wt, status: r.result.status };
  }

  it('restores the files and removes the ones the apply created', async () => {
    const { repo, wt } = await applied();
    assert.ok(existsSync(join(repo, 'n.txt')));
    const u = await undoApply(repo, wt, false);
    assert.deepEqual(u.undone.sort(), ['f.txt', 'n.txt']);
    assert.equal(read(join(repo, 'f.txt')), 'project\n');
    assert.ok(!existsSync(join(repo, 'n.txt')));
    assert.equal(u.applied, undefined, 'back to nothing applied');
    wt.applied = u.applied;
    assert.equal((await worktreeCounts(wt)).pending.length, 2, 'the changes count as not applied again');
    await assert.rejects(undoApply(repo, wt, false), (e: any) => e.message === 'nothing-to-undo');
  });

  it('refuses when the files changed after the apply, unless forced', async () => {
    const { repo, wt } = await applied();
    writeFileSync(join(repo, 'n.txt'), 'edited later\n');
    await assert.rejects(undoApply(repo, wt, false), (e: any) => e.message === 'undo-changed' && e.detail === 'n.txt');
    assert.equal(read(join(repo, 'n.txt')), 'edited later\n');
    await undoApply(repo, wt, true);
    assert.ok(!existsSync(join(repo, 'n.txt')));
  });
});

describe('removing a task worktree', () => {
  const job = (repo: string, wt: TaskWorktree, taskId: string) => ({ taskId, repo, dir: wt.dir, root: wt.root, branch: wt.branch, baseCommit: wt.baseCommit, from: wt.applied?.tree ?? wt.baseTree, at: Date.now() });

  it('snapshots unapplied work without any git identity, then removes the folder and the branch', async () => {
    const repo = makeRepo();
    // 这个环境里没有身份：git 自己的提交会失败
    const fail = spawnSync('git', ['commit-tree', '-m', 'x', g(repo, 'rev-parse', 'HEAD^{tree}').trim()], { cwd: repo, encoding: 'utf8' });
    assert.notEqual(fail.status, 0);
    assert.match(fail.stderr, /ident|tell me who you are|user\.useConfigOnly|name/i);
    const { wt, taskId } = await make(repo, { carry: false });
    writeFileSync(join(wt.dir, 'refund.js'), '// unapplied\n');
    const j = job(repo, wt, taskId);
    const snap = await snapshotWorktree(j);
    assert.ok(snap);
    assert.equal(g(repo, 'rev-parse', snapshotRef(taskId)).trim(), snap);
    assert.equal(g(repo, 'show', `${snapshotRef(taskId)}:refund.js`), '// unapplied\n');
    assert.equal(g(repo, 'log', '-1', '--format=%an', snap!).trim(), 'AGA');
    assert.equal(await removeTaskWorktree(j, snap), true);
    assert.ok(!existsSync(wt.dir));
    assert.equal(g(repo, 'for-each-ref', `refs/heads/${wt.branch}`).trim(), '', 'the branch is gone (its content is in the snapshot)');
    assert.equal(parseWorktreeList(g(repo, 'worktree', 'list', '--porcelain')).length, 1);
  });

  it('needs no snapshot when everything was applied, and still deletes the carried branch', async () => {
    const repo = makeRepo();
    writeFileSync(join(repo, 'refund.js'), '// wip\n');
    const { wt, taskId } = await make(repo);
    const j = job(repo, wt, taskId);
    assert.equal(await snapshotWorktree(j), null);
    assert.equal(await removeTaskWorktree(j, null), true);
    assert.equal(g(repo, 'for-each-ref', 'refs/heads/aga', 'refs/aga').trim(), '');
    assert.equal(read(join(repo, 'refund.js')), '// wip\n', 'the project keeps its own edits');
  });

  it('reports failure when the folder can’t be removed, and succeeds on a later retry', { skip: process.getuid?.() === 0 }, async () => {
    const repo = makeRepo();
    const { wt, taskId } = await make(repo, { carry: false });
    const stuck = join(wt.dir, 'stuck');
    mkdirSync(stuck);
    writeFileSync(join(stuck, 'f.txt'), 'f\n');
    chmodSync(stuck, 0o555);
    try {
      const j = job(repo, wt, taskId);
      assert.equal(await removeTaskWorktree(j, await snapshotWorktree(j)), false);
      assert.ok(existsSync(stuck), 'the folder is still there');
      chmodSync(stuck, 0o755);
      // 下次再试（启动时）：git 已经不认它了，按 AGA 自己的记录删
      assert.equal(await removeTaskWorktree(j, null), true);
      assert.ok(!existsSync(wt.dir));
      assert.equal(parseWorktreeList(g(repo, 'worktree', 'list', '--porcelain')).length, 1);
    } finally {
      if (existsSync(stuck)) chmodSync(stuck, 0o755);
    }
  });
});

// ---------- 审查后补的情况 ----------

describe('worktree edge cases', () => {
  const job = (repo: string, wt: TaskWorktree, taskId: string) => ({ taskId, repo, dir: wt.dir, root: wt.root, branch: wt.branch, baseCommit: wt.baseCommit, from: wt.applied?.tree ?? wt.baseTree, at: Date.now() });
  const has = (repo: string, sha: string, ref: string) => spawnSync('git', ['merge-base', '--is-ancestor', sha, ref], { cwd: repo }).status === 0;

  it('never replaces a snapshot when a half-done removal is retried', async () => {
    const repo = makeRepo({ 'f.txt': 'a\n' });
    const { wt, taskId } = await make(repo, { carry: false });
    writeFileSync(join(wt.dir, 'c1.txt'), 'c1\n');
    g(wt.dir, 'add', '-A');
    g(wt.dir, 'commit', '-qm', 'C1');
    writeFileSync(join(wt.dir, 'f.txt'), 'uncommitted\n');
    const j = job(repo, wt, taskId);
    const s1 = await snapshotWorktree(j);
    assert.ok(s1);
    // git 删到一半：.git 先没了，文件还在
    rmSync(join(wt.dir, '.git'));
    assert.equal(await snapshotWorktree(j), s1, 'the retry reuses the first snapshot');
    assert.equal(g(repo, 'rev-parse', snapshotRef(taskId)).trim(), s1);
    assert.equal(g(repo, 'show', `${snapshotRef(taskId)}:f.txt`), 'uncommitted\n');
  });

  it('keeps the branch’s commits when the worktree HEAD moved off the branch', async () => {
    const repo = makeRepo({ 'f.txt': 'a\n' });
    const { wt, taskId } = await make(repo, { carry: false, hint: 'fix thing' });
    writeFileSync(join(wt.dir, 'c1.txt'), 'c1\n');
    g(wt.dir, 'add', '-A');
    g(wt.dir, 'commit', '-qm', 'C1');
    const c1 = g(wt.dir, 'rev-parse', 'HEAD').trim();
    g(wt.dir, 'checkout', '-q', '--detach', 'HEAD~1');
    writeFileSync(join(wt.dir, 'u.txt'), 'u\n');
    const j = job(repo, wt, taskId);
    const snap = await snapshotWorktree(j);
    assert.ok(snap && has(repo, c1, snap), 'C1 is in the snapshot');
    assert.equal(await removeTaskWorktree(j, snap), true);
    assert.ok(has(repo, c1, snapshotRef(taskId)), 'C1 is still reachable');
  });

  it('keeps the branch (branch -d) when its commits aren’t in the snapshot', async () => {
    const repo = makeRepo({ 'f.txt': 'a\n' });
    const { wt, taskId } = await make(repo, { carry: false });
    writeFileSync(join(wt.dir, 'c1.txt'), 'c1\n');
    g(wt.dir, 'add', '-A');
    g(wt.dir, 'commit', '-qm', 'C1');
    // 别处存过一个不含 C1 的快照（比如上次删到一半）
    g(repo, 'update-ref', snapshotRef(taskId), wt.baseCommit);
    const j = job(repo, wt, taskId);
    const snap = await snapshotWorktree(j);
    assert.equal(snap, wt.baseCommit, 'the old snapshot is not replaced');
    assert.equal(await removeTaskWorktree(j, snap), true);
    assert.notEqual(g(repo, 'for-each-ref', `refs/heads/${wt.branch}`).trim(), '', 'the unmerged branch stays');
  });

  it('recognises only the branches AGA made for a task', async () => {
    const { isAgaBranchFor, agaBranchOf } = wtm;
    assert.ok(isAgaBranchFor('aga/fix-thing-abcd12', 'abcd1234'));
    assert.ok(isAgaBranchFor('aga-wt/fix-thing-abcd12-2', 'abcd1234'));
    assert.ok(!isAgaBranchFor('develop', 'abcd1234'));
    assert.ok(!isAgaBranchFor('aga/fix-thing-ffff12', 'abcd1234'));
    const repo = makeRepo();
    const { wt, taskId } = await make(repo, { carry: false, hint: 'fix thing' });
    assert.equal(await agaBranchOf(repo, taskId), wt.branch);
    assert.equal(await agaBranchOf(repo, 'zzzzzzzz'), null);
  });

  it('skips nested git repositories when applying and reports them', async () => {
    const repo = makeRepo({ 'f.txt': 'a\n' });
    const { wt } = await make(repo, { carry: false });
    const app = join(wt.dir, 'app');
    mkdirSync(app);
    g(app, 'init', '-q');
    writeFileSync(join(app, 'main.js'), 'm\n');
    g(app, 'add', '-A');
    g(app, 'commit', '-qm', 'm');
    writeFileSync(join(wt.dir, 'f.txt'), 'b\n');
    const c = await worktreeCounts(wt);
    assert.deepEqual(c.embedded, ['app']);
    const r = await applyToProject(repo, wt);
    assert.equal(r.result.status, 'applied');
    assert.deepEqual(r.result.files, ['f.txt']);
    assert.deepEqual(r.result.skipped, ['app']);
    assert.ok(!existsSync(join(repo, 'app')), 'nothing half-applied for the nested repo');
    wt.applied = r.applied;
    const after = await worktreeCounts(wt);
    assert.deepEqual(after.pending.map((p) => p.path), ['app'], 'the nested repo still counts as not applied');
    assert.deepEqual(after.embedded, ['app']);
  });

  it('pins the trees it keeps, so git gc can’t break status, apply and undo', async () => {
    const { keepTrees, keepRef } = wtm;
    const repo = makeRepo({ 'f.txt': 'a\n' });
    writeFileSync(join(repo, 'mine.txt'), 'untracked of the user\n');
    const { wt, taskId } = await make(repo, { carry: false });
    writeFileSync(join(wt.dir, 'f.txt'), 'b\n');
    const r = await applyToProject(repo, wt);
    wt.applied = r.applied;
    await keepTrees(repo, taskId, wt);
    assert.ok(g(repo, 'rev-parse', keepRef(taskId)).trim());
    g(repo, 'gc', '-q', '--prune=now');
    writeFileSync(join(wt.dir, 'g.txt'), 'g\n');
    assert.deepEqual((await worktreeCounts(wt)).pending.map((p) => p.path), ['g.txt']);
    const u = await undoApply(repo, wt, false);
    assert.deepEqual(u.undone, ['f.txt']);
    assert.equal(read(join(repo, 'f.txt')), 'a\n');
    assert.equal(read(join(repo, 'mine.txt')), 'untracked of the user\n');
    // 删副本时一起删掉
    assert.equal(await removeTaskWorktree(job(repo, wt, taskId), await snapshotWorktree(job(repo, wt, taskId))), true);
    assert.equal(g(repo, 'for-each-ref', 'refs/aga/wt').trim(), '');
  });

  it('won’t let the carried changes be undone in the worktree, and asks before an apply would revert them', async () => {
    const { headAtOrBelowBase } = wtm;
    const repo = makeRepo({ 'f.txt': 'a\nb\n' });
    writeFileSync(join(repo, 'f.txt'), 'USER EDIT\n');
    const { wt } = await make(repo);
    assert.equal(await headAtOrBelowBase(wt.dir, wt.baseCommit), true, 'the carry commit itself');
    writeFileSync(join(wt.dir, 'x.txt'), 'x\n');
    g(wt.dir, 'add', '-A');
    g(wt.dir, 'commit', '-qm', 'agent');
    assert.equal(await headAtOrBelowBase(wt.dir, wt.baseCommit), false, 'the agent’s own commit can be undone');
    // agent reset 到了起点之前
    g(wt.dir, 'reset', '-q', '--hard', wt.forkCommit);
    writeFileSync(join(wt.dir, 'g.txt'), 'g\n');
    await assert.rejects(applyToProject(repo, wt), (e: any) => e.message === 'worktree-reverts-carried' && e.detail === 'f.txt');
    assert.equal(read(join(repo, 'f.txt')), 'USER EDIT\n');
    const r = await applyToProject(repo, wt, { force: true });
    assert.equal(r.result.status, 'applied');
    assert.equal(read(join(repo, 'f.txt')), 'a\nb\n');
  });

  it('undoes file ↔ folder changes without losing files added later', async () => {
    // 文件变成文件夹
    const repo = makeRepo({ a: 'file a\n', 'keep.txt': 'k\n' });
    const { wt } = await make(repo, { carry: false });
    rmSync(join(wt.dir, 'a'));
    mkdirSync(join(wt.dir, 'a'));
    writeFileSync(join(wt.dir, 'a', 'b'), 'b\n');
    let r = await applyToProject(repo, wt);
    assert.equal(r.result.status, 'applied');
    wt.applied = r.applied;
    writeFileSync(join(repo, 'a', 'my-notes.txt'), 'mine\n');
    await assert.rejects(undoApply(repo, wt, false), (e: any) => e.message === 'undo-changed' && /a\/my-notes\.txt/.test(e.detail));
    assert.equal(read(join(repo, 'a', 'my-notes.txt')), 'mine\n', 'the user’s file is still there');
    rmSync(join(repo, 'a', 'my-notes.txt'));
    const u = await undoApply(repo, wt, false);
    assert.deepEqual(u.undone.sort(), ['a', 'a/b']);
    assert.equal(read(join(repo, 'a')), 'file a\n');

    // 文件夹变成文件
    const repo2 = repoWith({ 'd/x.txt': 'x\n', 'd/y.txt': 'y\n' });
    const w2 = (await make(repo2, { carry: false })).wt;
    rmSync(join(w2.dir, 'd'), { recursive: true });
    writeFileSync(join(w2.dir, 'd'), 'now a file\n');
    r = await applyToProject(repo2, w2);
    w2.applied = r.applied;
    assert.equal(read(join(repo2, 'd')), 'now a file\n');
    await undoApply(repo2, w2, false);
    assert.equal(read(join(repo2, 'd', 'x.txt')), 'x\n');
    assert.equal(read(join(repo2, 'd', 'y.txt')), 'y\n');
  });

  it('carries and applies when the user set diff.context=0', async () => {
    const lines = Array.from({ length: 12 }, (_, i) => `line ${i}\n`).join('');
    const repo = makeRepo({ 'f.txt': lines });
    g(repo, 'config', 'diff.context', '0');
    writeFileSync(join(repo, 'f.txt'), lines.replace('line 3\n', 'line 3 changed\n'));
    const { wt } = await make(repo);
    assert.match(read(join(wt.dir, 'f.txt')), /line 3 changed/);
    writeFileSync(join(wt.dir, 'f.txt'), read(join(wt.dir, 'f.txt')).replace('line 9\n', 'line 9 by agent\n'));
    const r = await applyToProject(repo, wt);
    assert.equal(r.result.status, 'applied');
    assert.match(read(join(repo, 'f.txt')), /line 3 changed\n[\s\S]*line 9 by agent/);
  });

  it('refuses to undo when a file name isn’t UTF-8', { skip: process.platform !== 'linux' }, async () => {
    const repo = makeRepo({ 'f.txt': 'a\n' });
    const { wt } = await make(repo, { carry: false });
    const name = Buffer.concat([Buffer.from(join(wt.dir, '/')), Buffer.from([0x66, 0xd6, 0xd0, 0x2e, 0x74])]);
    writeFileSync(name, 'gbk\n');
    const r = await applyToProject(repo, wt);
    wt.applied = r.applied;
    await assert.rejects(undoApply(repo, wt, false), (e: any) => e.message === 'undo-bad-name');
  });

  it('counts changes outside the project subfolder separately', async () => {
    const repo = repoWith({ 'pkg/a.txt': 'a\n', 'top.txt': 't\n' });
    const pkg = join(repo, 'pkg');
    const { wt } = await make(repo, { carry: false, cwd: pkg });
    writeFileSync(join(wt.dir, 'pkg', 'a.txt'), 'A\n');
    writeFileSync(join(wt.dir, 'top.txt'), 'T\n');
    const c = await worktreeCounts(wt);
    assert.deepEqual(c.pending.map((p) => p.path), ['pkg/a.txt']);
    assert.equal(c.outside, 1);
  });
});
