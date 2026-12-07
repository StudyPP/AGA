import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { describe, it } from 'node:test';
import type { AgentId, GitStatus } from '../shared/types.ts';
import type { RunHandle, RunOptions } from '../server/engines.ts';
import { makeRepo, tempDir, waitFor } from './helpers.ts';

// 不碰用户自己的 git 配置：全局配置指向空目录，身份用环境变量给
const home = tempDir('aga-git-home-');
process.env.HOME = home;
process.env.XDG_CONFIG_HOME = join(home, '.config');
process.env.GIT_CONFIG_NOSYSTEM = '1';
const IDENT = { GIT_AUTHOR_NAME: 'aga-test', GIT_AUTHOR_EMAIL: 'aga-test@example.invalid', GIT_COMMITTER_NAME: 'aga-test', GIT_COMMITTER_EMAIL: 'aga-test@example.invalid' };
Object.assign(process.env, IDENT);
// 数据目录在 store 模块加载时确定：先设好再导入
process.env.AGA_HOME = tempDir('aga-home-');

const ops = await import('../server/gitops.ts');
const { Orchestrator } = await import('../server/orchestrator.ts');
const { sshGitScript, splitSshGitOutput } = await import('../server/ssh.ts');

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' });
const status = async (cwd: string) => {
  const s = await ops.gitStatus(cwd);
  assert.ok(s.isGit);
  return s as GitStatus;
};
const paths = (list: { path: string }[]) => list.map((e) => e.path).sort();
async function code(p: Promise<unknown>): Promise<string> {
  try { await p; } catch (e: any) { return e.message; }
  return 'ok';
}
const branchOf = (cwd: string) => git(cwd, 'symbolic-ref', '--short', 'HEAD').trim();

describe('status, stage, unstage, discard', () => {
  it('round-trips stage and unstage, and discards only what was asked', async () => {
    const repo = makeRepo({ 'a.txt': 'a\n', 'b.txt': 'b\n' });
    writeFileSync(join(repo, 'a.txt'), 'a2\n');
    writeFileSync(join(repo, 'new one.txt'), 'n\n');
    writeFileSync(join(repo, 'keep.txt'), 'k\n');
    let s = await status(repo);
    assert.deepEqual(paths(s.unstaged), ['a.txt']);
    assert.deepEqual(s.unstaged[0], { path: 'a.txt', code: 'M', add: 1, del: 1 });
    assert.deepEqual(paths(s.untracked), ['keep.txt', 'new one.txt']);

    s = await ops.stage(repo, { paths: ['a.txt', 'new one.txt'] });
    assert.deepEqual(paths(s.staged), ['a.txt', 'new one.txt']);
    assert.equal(s.staged.find((e) => e.path === 'new one.txt')?.code, 'A');
    s = await ops.unstage(repo, { paths: ['new one.txt'] });
    assert.deepEqual(paths(s.staged), ['a.txt']);
    s = await ops.unstage(repo, { all: true });
    assert.equal(s.staged.length, 0);

    s = await ops.discard(repo, { paths: ['a.txt', 'new one.txt'] });
    assert.equal(readFileSync(join(repo, 'a.txt'), 'utf8'), 'a\n');
    assert.ok(!existsSync(join(repo, 'new one.txt')), 'the untracked file is deleted');
    assert.ok(existsSync(join(repo, 'keep.txt')), 'nothing else is touched');
    assert.deepEqual(paths(s.untracked), ['keep.txt']);

    s = await ops.stage(repo, { all: true });
    assert.deepEqual(paths(s.staged), ['keep.txt']);
  });

  it('stages a deleted file and restores one on discard', async () => {
    const repo = makeRepo({ 'gone.txt': 'g\n', 'back.txt': 'b\n' });
    execFileSync('rm', [join(repo, 'gone.txt'), join(repo, 'back.txt')]);
    let s = await ops.stage(repo, { paths: ['gone.txt'] });
    assert.deepEqual(s.staged, [{ path: 'gone.txt', code: 'D', add: 0, del: 1 }]);
    s = await ops.discard(repo, { paths: ['back.txt'] });
    assert.equal(readFileSync(join(repo, 'back.txt'), 'utf8'), 'b\n');
  });

  it('refuses stale and unsafe paths', async () => {
    const repo = makeRepo({ 'a.txt': 'a\n' });
    writeFileSync(join(repo, 'a.txt'), 'changed\n');
    assert.equal(await code(ops.stage(repo, { paths: ['not-changed.txt'] })), 'git-stale');
    assert.equal(await code(ops.unstage(repo, { paths: ['a.txt'] })), 'git-stale', 'a.txt is not staged');
    assert.equal(await code(ops.discard(repo, { paths: ['refund.js'] })), 'git-stale');
    assert.equal(await code(ops.stage(repo, { paths: ['/etc/passwd'] })), 'bad-path');
    assert.equal(await code(ops.discard(repo, { paths: ['../x'] })), 'bad-path');
    assert.equal(await code(ops.stage(repo, { paths: [] })), 'bad-path');
    assert.equal(await code(ops.stage(repo, { paths: 'a.txt' })), 'bad-path');
    assert.equal((await status(repo)).staged.length, 0);
  });

  it('refuses when HEAD moved since the view was loaded', async () => {
    const repo = makeRepo({ 'a.txt': 'a\n' });
    writeFileSync(join(repo, 'a.txt'), 'changed\n');
    const s = await status(repo);
    assert.equal(await code(ops.stage(repo, { paths: ['a.txt'] }, { expect: { oid: 'f'.repeat(40), head: s.branch.head } })), 'git-stale');
    assert.equal(await code(ops.stage(repo, { paths: ['a.txt'] }, { expect: { oid: s.branch.oid, head: 'other' } })), 'git-stale');
    assert.equal(await code(ops.stage(repo, { paths: ['a.txt'] }, { expect: { oid: s.branch.oid, head: s.branch.head } })), 'ok');
  });

  it('shows the whole repo with root-relative paths when the project is a subfolder', async () => {
    const repo = makeRepo({ 'root.txt': 'r\n' });
    mkdirSync(join(repo, 'app'));
    writeFileSync(join(repo, 'app', 'in.txt'), 'i\n');
    writeFileSync(join(repo, 'root.txt'), 'r2\n');
    const sub = join(repo, 'app');
    let s = await status(sub);
    assert.equal(s.prefix, 'app/');
    assert.deepEqual(paths(s.untracked), ['app/in.txt']);
    assert.deepEqual(paths(s.unstaged), ['root.txt']);
    s = await ops.stage(sub, { paths: ['root.txt', 'app/in.txt'] });
    assert.deepEqual(paths(s.staged), ['app/in.txt', 'root.txt']);
    const d = await ops.fileDiff(sub, { path: 'root.txt', staged: true });
    assert.match(d.diff, /\+r2/);
  });

  it('works in a repo without commits', async () => {
    const repo = tempDir('aga-unborn-');
    git(repo, 'init', '-q');
    writeFileSync(join(repo, 'first.txt'), '1\n');
    let s = await status(repo);
    assert.equal(s.branch.oid, null);
    assert.equal(s.canUndo, false);
    s = await ops.stage(repo, { paths: ['first.txt'] });
    assert.deepEqual(paths(s.staged), ['first.txt']);
    s = await ops.unstage(repo, { paths: ['first.txt'] });
    assert.equal(s.staged.length, 0);
    assert.deepEqual((await ops.log(repo)).commits, []);
    await ops.stage(repo, { all: true });
    const c = await ops.commit(repo, { message: 'First' });
    assert.equal(c.summary, 'First');
    assert.ok(c.status.branch.oid);
    assert.equal(c.status.canUndo, false, 'the first commit has no parent');
  });

  it('serialises concurrent writes to one repo', async () => {
    const repo = makeRepo();
    const files = Array.from({ length: 8 }, (_, i) => `f${i}.txt`);
    for (const f of files) writeFileSync(join(repo, f), f);
    const out = await Promise.all(files.map((f) => ops.stage(repo, { paths: [f] })));
    assert.equal(out.length, 8);
    assert.deepEqual(paths((await status(repo)).staged), files);
  });

  it('stages many paths at once', async () => {
    const repo = makeRepo();
    const files = Array.from({ length: 120 }, (_, i) => `-f ${i}.txt`);
    for (const f of files) writeFileSync(join(repo, f), f);
    const s = await ops.stage(repo, { paths: files });
    assert.equal(s.staged.length, 120);
    const u = await ops.discard(repo, { paths: [] }).catch((e) => e.message);
    assert.equal(u, 'bad-path');
    await ops.unstage(repo, { paths: files });
    const d = await ops.discard(repo, { paths: files });
    assert.equal(d.untracked.length, 0);
  });
});

describe('file diffs, history and stash', () => {
  it('diffs one file: unstaged, staged, untracked and renamed', async () => {
    const repo = makeRepo({ 'a.txt': 'a\n', 'old.txt': 'o\n' });
    writeFileSync(join(repo, 'a.txt'), 'a\nb\n');
    writeFileSync(join(repo, 'n.txt'), 'new\n');
    git(repo, 'mv', 'old.txt', 'renamed.txt');
    assert.match((await ops.fileDiff(repo, { path: 'a.txt' })).diff, /^\+b$/m);
    assert.equal((await ops.fileDiff(repo, { path: 'a.txt', staged: true })).diff, '');
    assert.match((await ops.fileDiff(repo, { path: 'n.txt', untracked: true })).diff, /^\+new$/m);
    const r = await ops.fileDiff(repo, { path: 'renamed.txt', staged: true, orig: 'old.txt' });
    assert.match(r.diff, /rename from old\.txt/);
    assert.equal(await code(ops.fileDiff(repo, { path: '../etc/passwd', untracked: true })), 'bad-path');
  });

  it('lists history in pages and shows one commit', async () => {
    const repo = makeRepo({ 'a.txt': '0\n' });
    for (let i = 1; i <= 55; i++) { writeFileSync(join(repo, 'a.txt'), `${i}\n`); git(repo, 'commit', '-qam', `c${i}`); }
    const p1 = await ops.log(repo);
    assert.equal(p1.commits.length, 50);
    assert.equal(p1.more, true);
    assert.equal(p1.commits[0].subject, 'c55');
    const p2 = await ops.log(repo, 50);
    assert.equal(p2.commits.length, 6);
    assert.equal(p2.more, false);
    const sh = await ops.show(repo, p1.commits[0].sha);
    assert.match(sh.diff, /^\+55$/m);
    assert.equal(await code(ops.show(repo, '--output=/tmp/x')), 'bad-request');
  });

  it('stashes, lists, pops and drops', async () => {
    const repo = makeRepo({ 'a.txt': 'a\n' });
    writeFileSync(join(repo, 'a.txt'), 'wip\n');
    writeFileSync(join(repo, 'u.txt'), 'u\n');
    let s = await ops.stashAction(repo, { action: 'push', untracked: true, message: 'mine' });
    assert.equal(s.unstaged.length + s.untracked.length, 0);
    let list = await ops.stashes(repo);
    assert.equal(list.length, 1);
    assert.match(list[0].subject, /mine/);
    assert.match(list[0].oid, /^[0-9a-f]{40}$/);
    assert.equal(await code(ops.stashAction(repo, { action: 'pop', ref: 'stash@{0}' })), 'bad-request', 'the oid is required');
    s = await ops.stashAction(repo, { action: 'pop', ref: 'stash@{0}', oid: list[0].oid });
    assert.equal(readFileSync(join(repo, 'a.txt'), 'utf8'), 'wip\n');
    await ops.stashAction(repo, { action: 'push' });
    list = await ops.stashes(repo);
    assert.equal(await code(ops.stashAction(repo, { action: 'drop', ref: 'stash@{5}', oid: list[0].oid })), 'git-stale');
    assert.equal(await code(ops.stashAction(repo, { action: 'drop', ref: 'HEAD', oid: list[0].oid })), 'bad-request');
    await ops.stashAction(repo, { action: 'drop', ref: 'stash@{0}', oid: list[0].oid });
    list = await ops.stashes(repo);
    assert.equal(list.length, 0);
  });
});

describe('commit', () => {
  it('commits staged changes with the message from stdin, even one starting with a dash', async () => {
    const repo = makeRepo({ 'a.txt': 'a\n' });
    writeFileSync(join(repo, 'a.txt'), 'b\n');
    await ops.stage(repo, { paths: ['a.txt'] });
    const c = await ops.commit(repo, { message: '--amend is not an option here\n\nBody line', signoff: true });
    assert.equal(c.summary, '--amend is not an option here');
    assert.match(c.sha, /^[0-9a-f]{7,}$/);
    const msg = git(repo, 'log', '-1', '--format=%B');
    assert.match(msg, /Body line/);
    assert.match(msg, /Signed-off-by: aga-test/);
    assert.equal(c.status.canUndo, true);
  });

  it('reports nothing to commit, refuses an empty message, and commits tracked changes only', async () => {
    const repo = makeRepo({ 'a.txt': 'a\n' });
    assert.equal(await code(ops.commit(repo, { message: 'x' })), 'nothing-to-commit');
    writeFileSync(join(repo, 'a.txt'), 'b\n');
    writeFileSync(join(repo, '.env'), 'SECRET=1\n');
    assert.equal(await code(ops.commit(repo, { message: 'x' })), 'nothing-to-commit', 'nothing is staged');
    assert.equal(await code(ops.commit(repo, { message: '   ' })), 'empty-message');
    const c = await ops.commit(repo, { message: 'Tracked', trackedOnly: true });
    assert.deepEqual(git(repo, 'show', '--name-only', '--format=', 'HEAD').trim().split('\n'), ['a.txt']);
    assert.deepEqual(paths(c.status.untracked), ['.env'], 'untracked files are never swept in');
  });

  it('amends, and asks first when the commit is already pushed', async () => {
    const repo = makeRepo({ 'a.txt': 'a\n' });
    const before = git(repo, 'rev-parse', 'HEAD').trim();
    const c = await ops.commit(repo, { message: 'Better message', amend: true });
    assert.notEqual(git(repo, 'rev-parse', 'HEAD').trim(), before);
    assert.equal(c.summary, 'Better message');
    const again = await ops.commit(repo, { message: '', amend: true });
    assert.equal(again.summary, 'Better message', 'an empty message keeps the old one');

    const bare = tempDir('aga-bare-');
    git(bare, 'init', '-q', '--bare');
    git(repo, 'remote', 'add', 'origin', bare);
    const pushed = await ops.push(repo, { publish: true });
    assert.equal(pushed.headPushed, true);
    assert.equal(pushed.canUndo, false);
    const head = git(repo, 'rev-parse', 'HEAD').trim();
    assert.equal(await code(ops.commit(repo, { message: 'Rewrite', amend: true })), 'amend-pushed');
    assert.equal(git(repo, 'rev-parse', 'HEAD').trim(), head, 'nothing changed');
    assert.equal(await code(ops.undoCommit(repo)), 'undo-unavailable');
    await ops.commit(repo, { message: 'Rewrite', amend: true, confirmPushed: true });
    assert.notEqual(git(repo, 'rev-parse', 'HEAD').trim(), head);
  });

  it('reports a missing identity', async () => {
    const repo = makeRepo({ 'a.txt': 'a\n' });
    git(repo, 'config', 'user.useConfigOnly', 'true');
    writeFileSync(join(repo, 'a.txt'), 'b\n');
    await ops.stage(repo, { paths: ['a.txt'] });
    const saved = { ...IDENT };
    for (const k of Object.keys(IDENT)) delete process.env[k];
    try {
      const err = await ops.commit(repo, { message: 'x' }).then(() => null, (e) => e);
      assert.equal(err?.message, 'identity-unset');
    } finally { Object.assign(process.env, saved); }
  });

  it('passes on a failing hook with its output', async () => {
    const repo = makeRepo({ 'a.txt': 'a\n' });
    const hook = join(repo, '.git', 'hooks', 'pre-commit');
    writeFileSync(hook, '#!/bin/sh\necho "lint failed" >&2\nexit 1\n');
    chmodSync(hook, 0o755);
    writeFileSync(join(repo, 'a.txt'), 'b\n');
    await ops.stage(repo, { paths: ['a.txt'] });
    const err = await ops.commit(repo, { message: 'x' }).then(() => null, (e) => e);
    assert.equal(err?.message, 'commit-failed');
    assert.match(err?.detail, /lint failed/);
  });

  it('undoes the last commit and keeps its changes staged', async () => {
    const repo = makeRepo({ 'a.txt': 'a\n' });
    writeFileSync(join(repo, 'a.txt'), 'b\n');
    await ops.stage(repo, { paths: ['a.txt'] });
    await ops.commit(repo, { message: 'Oops' });
    const s = await ops.undoCommit(repo);
    assert.deepEqual(paths(s.staged), ['a.txt']);
    assert.equal(git(repo, 'log', '-1', '--format=%s').trim(), 'init');
  });
});

describe('merge in progress', () => {
  it('detects the merge, lists the conflict first and aborts it', async () => {
    const repo = makeRepo({ 'a.txt': 'base\n' });
    const main = branchOf(repo);
    git(repo, 'checkout', '-qb', 'side');
    writeFileSync(join(repo, 'a.txt'), 'side\n');
    git(repo, 'commit', '-qam', 'side');
    git(repo, 'checkout', '-q', main);
    writeFileSync(join(repo, 'a.txt'), 'main\n');
    git(repo, 'commit', '-qam', 'main');
    spawnSync('git', ['merge', 'side'], { cwd: repo });
    let s = await status(repo);
    assert.equal(s.op, 'merge');
    assert.deepEqual(s.conflicts.map((e) => e.path), ['a.txt']);
    assert.equal(await code(ops.opAction(repo, 'continue')), 'git-conflicts');
    assert.equal(await code(ops.pull(repo)), 'git-op-in-progress');
    s = await ops.opAction(repo, 'abort');
    assert.equal(s.op, undefined);
    assert.equal(readFileSync(join(repo, 'a.txt'), 'utf8'), 'main\n');
  });

  it('finishes a resolved merge with the prepared message', async () => {
    const repo = makeRepo({ 'a.txt': 'base\n' });
    const main = branchOf(repo);
    git(repo, 'checkout', '-qb', 'side');
    writeFileSync(join(repo, 'a.txt'), 'side\n');
    git(repo, 'commit', '-qam', 'side');
    git(repo, 'checkout', '-q', main);
    writeFileSync(join(repo, 'a.txt'), 'main\n');
    git(repo, 'commit', '-qam', 'main');
    spawnSync('git', ['merge', 'side'], { cwd: repo });
    writeFileSync(join(repo, 'a.txt'), 'both\n');
    await ops.stage(repo, { paths: ['a.txt'] });
    const s = await ops.opAction(repo, 'continue');
    assert.equal(s.op, undefined);
    assert.match(git(repo, 'log', '-1', '--format=%s'), /Merge branch 'side'/);
  });
});

describe('push, pull and fetch against a local bare remote', () => {
  function setupRemote() {
    const bare = tempDir('aga-bare-');
    git(bare, 'init', '-q', '--bare');
    const repo = makeRepo({ 'a.txt': 'a\n' });
    git(repo, 'remote', 'add', 'origin', bare);
    return { bare, repo };
  }
  function cloneOf(bare: string) {
    const dir = join(tempDir('aga-clone-'), 'c');
    execFileSync('git', ['clone', '-q', bare, dir]);
    return dir;
  }

  it('publishes, tracks ahead / behind, pulls, and refuses to pull or push a diverged branch', async () => {
    const { bare, repo } = setupRemote();
    const main = branchOf(repo);
    let s = await status(repo);
    assert.equal(s.hasRemote, true);
    assert.equal(s.branch.upstream, undefined);
    assert.equal(await code(ops.push(repo, {})), 'no-upstream');
    s = await ops.push(repo, { publish: true });
    assert.equal(s.branch.upstream, `origin/${main}`);
    assert.equal(s.branch.ahead, 0);

    writeFileSync(join(repo, 'a.txt'), 'local 1\n');
    await ops.stage(repo, { all: true });
    s = (await ops.commit(repo, { message: 'Local 1' })).status;
    assert.equal(s.branch.ahead, 1);
    s = await ops.push(repo, {});
    assert.equal(s.branch.ahead, 0);

    const other = cloneOf(bare);
    writeFileSync(join(other, 'b.txt'), 'theirs\n');
    git(other, 'add', '-A');
    git(other, 'commit', '-qm', 'Theirs');
    git(other, 'push', '-q');
    s = await ops.fetchRemote(repo);
    assert.equal(s.branch.behind, 1);
    s = await ops.pull(repo);
    assert.equal(s.branch.behind, 0);
    assert.ok(existsSync(join(repo, 'b.txt')));

    writeFileSync(join(other, 'b.txt'), 'theirs 2\n');
    git(other, 'commit', '-qam', 'Theirs 2');
    git(other, 'push', '-q');
    writeFileSync(join(repo, 'a.txt'), 'local 2\n');
    await ops.stage(repo, { all: true });
    await ops.commit(repo, { message: 'Local 2' });
    s = await ops.fetchRemote(repo);
    assert.deepEqual([s.branch.ahead, s.branch.behind], [1, 1]);
    const pullErr = await ops.pull(repo).then(() => null, (e) => e);
    assert.equal(pullErr?.message, 'pull-diverged');
    assert.equal(await code(ops.push(repo, {})), 'push-rejected');
  });

  it('pushes only the current branch even with push.default=matching', async () => {
    const { bare, repo } = setupRemote();
    const main = branchOf(repo);
    await ops.push(repo, { publish: true });
    git(repo, 'checkout', '-qb', 'other');
    await ops.push(repo, { publish: true });
    writeFileSync(join(repo, 'a.txt'), 'other work\n');
    git(repo, 'commit', '-qam', 'Other work');
    git(repo, 'checkout', '-q', main);
    const otherOnRemote = git(bare, 'rev-parse', 'refs/heads/other').trim();
    git(repo, 'config', 'push.default', 'matching');
    writeFileSync(join(repo, 'c.txt'), 'main work\n');
    await ops.stage(repo, { all: true });
    await ops.commit(repo, { message: 'Main work' });
    await ops.push(repo, {});
    assert.equal(git(bare, 'rev-parse', 'refs/heads/other').trim(), otherOnRemote, 'the other branch was not pushed');
    assert.equal(git(bare, 'rev-parse', `refs/heads/${main}`).trim(), git(repo, 'rev-parse', 'HEAD').trim());
  });

  it('says there is no remote to publish to', async () => {
    const repo = makeRepo();
    assert.equal(await code(ops.push(repo, { publish: true })), 'no-remote');
    assert.equal(await code(ops.fetchRemote(repo)), 'no-remote');
  });
});

describe('ssh runner script', () => {
  it('returns stdout, stderr and the exit code separately, and feeds stdin', async () => {
    const repo = makeRepo({ 'a.txt': 'a\n' });
    writeFileSync(join(repo, 'a.txt'), 'b\n');
    const mark = `@@AGA_ERR_${randomBytes(8).toString('hex')}`;
    // 和远程的常驻 bash 一样：子 shell 里运行，标准输出整个交回
    const runScript = (script: string) => {
      const r = spawnSync('bash', ['-c', '( eval "$1" ) </dev/null 2>/dev/null', 'aga', script], { encoding: 'utf8' });
      return splitSshGitOutput(r.stdout, r.status ?? 1, mark);
    };
    const ok = runScript(sshGitScript(repo, ['status', '--porcelain=v2', '-z'], mark, { env: { LC_ALL: 'C', GIT_ASKPASS: '' } }));
    assert.equal(ok.code, 0);
    assert.match(ok.stdout, /a\.txt/);
    const bad = runScript(sshGitScript(repo, ['rev-parse', '--verify', 'nope'], mark, { env: { LC_ALL: 'C' } }));
    assert.notEqual(bad.code, 0);
    assert.match(bad.stderr, /fatal/);
    const fed = runScript(sshGitScript(repo, ['hash-object', '--stdin'], mark, { input: "it's\n-x" }));
    assert.equal(fed.stdout.trim(), execFileSync('git', ['hash-object', '--stdin'], { cwd: repo, input: "it's\n-x", encoding: 'utf8' }).trim());
    const missing = runScript(sshGitScript(join(repo, 'nope'), ['status'], mark));
    assert.equal(missing.code, 90);
  });
});

// ---------- 和 agent 运行一起 ----------

interface Call { agent: AgentId; write: boolean; cwd: string }
function fakeRun(respond: (c: Call) => { edit?: Record<string, string>; text?: string; hold?: boolean }) {
  const calls: Call[] = [];
  const holds: (() => void)[] = [];
  const run = (agent: AgentId, _prompt: string, o: RunOptions): RunHandle => {
    const c = { agent, write: o.write, cwd: o.cwd };
    calls.push(c);
    const s = respond(c);
    let wake = () => {};
    const done = (async () => {
      o.onEvent({ kind: 'session', id: `${agent}-s` });
      for (const [f, body] of Object.entries(s.edit ?? {})) writeFileSync(join(o.cwd, f), body);
      if (s.text) o.onEvent({ kind: 'text', text: s.text });
      if (s.hold) await new Promise<void>((r) => { wake = r; holds.push(r); });
      return { ok: true, session: `${agent}-s`, text: s.text ?? 'ok' };
    })();
    return { done, stop: () => wake() };
  };
  return { run, calls, release: () => holds.splice(0).forEach((r) => r()) };
}

describe('review fixes', () => {
  /** 两个分支改同一行，合并出冲突 */
  function conflicted() {
    const repo = makeRepo({ 'a.txt': 'base\n' });
    const main = branchOf(repo);
    git(repo, 'checkout', '-qb', 'side');
    writeFileSync(join(repo, 'a.txt'), 'side\n');
    git(repo, 'commit', '-qam', 'side');
    git(repo, 'checkout', '-q', main);
    writeFileSync(join(repo, 'a.txt'), 'main\n');
    git(repo, 'commit', '-qam', 'main');
    return { repo, main };
  }
  /** 一个会在 marker 里留下记录的脚本（被运行了就说明仓库配置借它执行了命令） */
  function spy() {
    const dir = tempDir('aga-spy-');
    const marker = join(dir, 'ran');
    const script = join(dir, 'spy.sh');
    writeFileSync(script, `#!/bin/sh\necho ran >> '${marker}'\ncat\n`);
    chmodSync(script, 0o755);
    return { marker, script };
  }

  it('"unstage all" keeps a merge in progress', async () => {
    const { repo } = conflicted();
    spawnSync('git', ['merge', 'side'], { cwd: repo });
    writeFileSync(join(repo, 'a.txt'), 'both\n');
    writeFileSync(join(repo, 'b.txt'), 'b\n');
    await ops.stage(repo, { all: true });
    const s = await ops.unstage(repo, { all: true });
    assert.equal(s.op, 'merge', 'MERGE_HEAD is still there');
    assert.ok(existsSync(join(repo, '.git', 'MERGE_HEAD')));
    assert.equal(s.staged.length, 0);
  });

  it('refuses to commit tracked changes while a stash pop left conflicts', async () => {
    const repo = makeRepo({ 'f.txt': 'base\n' });
    writeFileSync(join(repo, 'f.txt'), 'stashed\n');
    git(repo, 'stash', '-q');
    writeFileSync(join(repo, 'f.txt'), 'upstream\n');
    git(repo, 'commit', '-qam', 'upstream');
    spawnSync('git', ['stash', 'pop'], { cwd: repo });
    const head = git(repo, 'rev-parse', 'HEAD').trim();
    assert.equal(await code(ops.commit(repo, { message: 'x', trackedOnly: true })), 'git-conflicts');
    assert.equal(git(repo, 'rev-parse', 'HEAD').trim(), head, 'nothing was committed');
    assert.match(git(repo, 'status', '--porcelain'), /^UU f\.txt/m, 'the conflict is not marked resolved');
  });

  it('refuses to pop or drop a stash whose number moved', async () => {
    const repo = makeRepo({ 'a.txt': 'a\n' });
    for (const m of ['A', 'B', 'C']) {
      writeFileSync(join(repo, 'a.txt'), `${m}\n`);
      git(repo, 'stash', 'push', '-q', '-m', m);
    }
    const list = await ops.stashes(repo);
    const b = list.find((x) => /B$/.test(x.subject))!;
    assert.equal(b.ref, 'stash@{1}');
    // 别处（终端里）pop 了一个：编号都往前挪
    git(repo, 'stash', 'drop', '-q', 'stash@{0}');
    assert.equal(await code(ops.stashAction(repo, { action: 'drop', ref: b.ref, oid: b.oid })), 'git-stale');
    assert.deepEqual((await ops.stashes(repo)).map((x) => x.subject.replace(/^On \S+: /, '')), ['B', 'A'], 'nothing was dropped');
  });

  it('never runs gpg.program from history, show, stash list or the AI inputs', async () => {
    const repo = makeRepo({ 'a.txt': 'a\n' });
    const { marker, script } = spy();
    const tree = git(repo, 'rev-parse', 'HEAD^{tree}').trim();
    const parent = git(repo, 'rev-parse', 'HEAD').trim();
    const obj = `tree ${tree}\nparent ${parent}\nauthor a <a@x> 1700000000 +0000\ncommitter a <a@x> 1700000000 +0000\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n abc\n -----END PGP SIGNATURE-----\n\nSigned\n`;
    const sha = execFileSync('git', ['hash-object', '-t', 'commit', '-w', '--stdin'], { cwd: repo, input: obj, encoding: 'utf8' }).trim();
    git(repo, 'update-ref', 'HEAD', sha);
    git(repo, 'config', 'log.showSignature', 'true');
    git(repo, 'config', 'gpg.program', script);
    spawnSync('git', ['log', '-1'], { cwd: repo });
    assert.ok(existsSync(marker), 'the test setup does trigger gpg.program');
    execFileSync('rm', [marker]);
    writeFileSync(join(repo, 'a.txt'), 'b\n');
    git(repo, 'stash', '-q');
    git(repo, 'stash', 'apply', '-q');
    await ops.stage(repo, { all: true });
    await ops.log(repo);
    await ops.show(repo, sha);
    await ops.stashes(repo);
    await ops.stagedForAi(repo);
    await ops.commit(repo, { message: 'After' });
    assert.ok(!existsSync(marker), 'gpg.program never ran');
  });

  it('never runs repo-local filters or diff.external on reads, including the "All changes" diff', async () => {
    const { fullDiff, forgetReadGuards } = await import('../server/git.ts');
    const repo = makeRepo({ 'a.txt': 'same\n', 'b.txt': 'b\n' });
    const { marker, script } = spy();
    writeFileSync(join(repo, '.gitattributes'), '*.txt filter=x diff=y\n');
    git(repo, 'config', 'filter.x.clean', script);
    git(repo, 'config', 'filter.x.required', 'true');
    git(repo, 'config', 'diff.external', script);
    git(repo, 'config', 'diff.y.textconv', script);
    forgetReadGuards(repo);
    writeFileSync(join(repo, 'a.txt'), 'diff\n');
    writeFileSync(join(repo, 'b.txt'), 'bb\n');
    writeFileSync(join(repo, 'new.txt'), 'n\n');
    const s = await status(repo);
    assert.deepEqual(paths(s.unstaged), ['a.txt', 'b.txt']);
    await ops.fileDiff(repo, { path: 'a.txt' });
    await ops.fileDiff(repo, { path: 'new.txt', untracked: true });
    const all = await fullDiff(repo);
    assert.match(all, /^\+diff$/m);
    assert.match(all, /^\+n$/m);
    assert.ok(!existsSync(marker), 'no repo-configured command ran');
    // 暂存是用户自己的写操作：照常跑 filter
    await ops.stage(repo, { paths: ['a.txt'] });
    assert.ok(existsSync(marker));
  });

  it('treats a HEAD that is on a remote without an upstream as pushed', async () => {
    const bare = tempDir('aga-bare-');
    git(bare, 'init', '-q', '--bare');
    const repo = makeRepo({ 'a.txt': 'a\n' });
    writeFileSync(join(repo, 'a.txt'), 'b\n');
    git(repo, 'commit', '-qam', 'second');
    git(repo, 'remote', 'add', 'origin', bare);
    git(repo, 'push', '-q', 'origin', 'HEAD:refs/heads/feature');
    const s = await status(repo);
    assert.equal(s.branch.upstream, undefined);
    assert.equal(s.headPushed, true);
    assert.equal(s.canUndo, false);
    assert.equal(await code(ops.commit(repo, { message: 'Rewrite', amend: true })), 'amend-pushed');
    assert.equal(await code(ops.undoCommit(repo)), 'undo-unavailable');
  });

  it('never pushes a branch to an upstream with another name, and follows pushRemote', async () => {
    const origin = tempDir('aga-bare-');
    const fork = tempDir('aga-fork-');
    git(origin, 'init', '-q', '--bare');
    git(fork, 'init', '-q', '--bare');
    const repo = makeRepo({ 'a.txt': 'a\n' });
    git(repo, 'remote', 'add', 'origin', origin);
    git(repo, 'remote', 'add', 'fork', fork);
    git(repo, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
    git(repo, 'fetch', '-q', 'origin');
    git(repo, 'checkout', '-q', '-b', 'feature', '--track', 'origin/main');
    writeFileSync(join(repo, 'a.txt'), 'feat\n');
    git(repo, 'commit', '-qam', 'feat');
    const mainBefore = git(origin, 'rev-parse', 'refs/heads/main').trim();
    assert.equal(await code(ops.push(repo, {})), 'push-mismatch');
    assert.equal(git(origin, 'rev-parse', 'refs/heads/main').trim(), mainBefore, 'the shared main is untouched');
    // 三角工作流：推到 fork 上的同名分支
    git(repo, 'config', 'remote.pushDefault', 'fork');
    await ops.push(repo, {});
    assert.equal(git(origin, 'rev-parse', 'refs/heads/main').trim(), mainBefore);
    assert.equal(git(fork, 'rev-parse', 'refs/heads/feature').trim(), git(repo, 'rev-parse', 'HEAD').trim());
    // push.default=upstream：用户明确要推到上游
    git(repo, 'config', '--unset', 'remote.pushDefault');
    git(repo, 'config', 'push.default', 'upstream');
    await ops.push(repo, {});
    assert.equal(git(origin, 'rev-parse', 'refs/heads/main').trim(), git(repo, 'rev-parse', 'HEAD').trim());
  });

  it('publishes to the branch pushRemote', async () => {
    const origin = tempDir('aga-bare-');
    const fork = tempDir('aga-fork-');
    git(origin, 'init', '-q', '--bare');
    git(fork, 'init', '-q', '--bare');
    const repo = makeRepo({ 'a.txt': 'a\n' });
    git(repo, 'remote', 'add', 'origin', origin);
    git(repo, 'remote', 'add', 'fork', fork);
    git(repo, 'checkout', '-q', '-b', 'topic');
    git(repo, 'config', 'branch.topic.pushRemote', 'fork');
    const s = await ops.push(repo, { publish: true });
    assert.equal(s.branch.upstream, 'fork/topic');
    assert.equal(spawnSync('git', ['rev-parse', '-q', '--verify', 'refs/heads/topic'], { cwd: origin }).status, 1, 'nothing went to origin');
  });

  it('fetches, and says there is no upstream to push to, when the branch tracks a local branch', async () => {
    const bare = tempDir('aga-bare-');
    git(bare, 'init', '-q', '--bare');
    const repo = makeRepo({ 'a.txt': 'a\n' });
    git(repo, 'remote', 'add', 'origin', bare);
    git(repo, 'checkout', '-q', '-b', 'loc', '--track', branchOf(repo));
    assert.equal(await code(ops.fetchRemote(repo)), 'ok');
    assert.equal(await code(ops.push(repo, {})), 'no-upstream');
  });

  it('deletes an intent-to-add file on discard instead of emptying it', async () => {
    const repo = makeRepo({ 'a.txt': 'a\n' });
    writeFileSync(join(repo, 'ita.txt'), 'content\n');
    git(repo, 'add', '-N', 'ita.txt');
    let s = await status(repo);
    assert.deepEqual(s.unstaged.map((e) => [e.path, e.code]), [['ita.txt', 'A']]);
    s = await ops.discard(repo, { paths: ['ita.txt'] });
    assert.ok(!existsSync(join(repo, 'ita.txt')));
    assert.equal(s.unstaged.length + s.untracked.length + s.staged.length, 0);
  });

  it('refuses to discard an untracked nested repository', async () => {
    const repo = makeRepo({ 'a.txt': 'a\n' });
    const nest = join(repo, 'nest');
    mkdirSync(nest);
    git(nest, 'init', '-q');
    writeFileSync(join(nest, 'x'), 'x\n');
    const s = await status(repo);
    assert.deepEqual(s.untracked, [{ path: 'nest/', code: '?', dir: true }]);
    assert.equal(await code(ops.discard(repo, { paths: ['nest/'] })), 'bad-path');
    assert.ok(existsSync(join(nest, 'x')));
  });

  it('continues a rebase without opening GIT_EDITOR', async () => {
    const { repo, main } = conflicted();
    git(repo, 'checkout', '-q', 'side');
    spawnSync('git', ['rebase', main], { cwd: repo });
    let s = await status(repo);
    assert.equal(s.op, 'rebase');
    writeFileSync(join(repo, 'a.txt'), 'both\n');
    await ops.stage(repo, { paths: ['a.txt'] });
    const saved = process.env.GIT_EDITOR;
    process.env.GIT_EDITOR = 'sh -c "exit 1"';
    try {
      s = await ops.opAction(repo, 'continue');
    } finally {
      if (saved === undefined) delete process.env.GIT_EDITOR; else process.env.GIT_EDITOR = saved;
    }
    assert.equal(s.op, undefined);
    assert.equal(s.branch.head, 'side');
  });

  it('says the project folder is missing instead of git', async () => {
    const gone = join(tempDir('aga-gone-'), 'not-here');
    assert.equal(await code(ops.gitStatus(gone)), 'folder-missing');
  });
});

describe('alongside agent runs', () => {
  it('refuses discard and pull while a task runs in the project, but still stages', async () => {
    const fake = fakeRun(() => ({ hold: true }));
    const orch = new Orchestrator({ run: fake.run, locate: (a) => `/fake/${a}` });
    const repo = makeRepo({ 'a.txt': 'a\n' });
    const t = await orch.createTask(repo);
    writeFileSync(join(repo, 'a.txt'), 'b\n');
    const sent = orch.send(t.id, 'task', 'cc', null);
    await waitFor(() => fake.calls.length === 1);
    const g = { busy: () => orch.busyIn(t.cwd) };
    assert.equal((await ops.gitStatus(t.cwd, orch.busyIn(t.cwd)) as GitStatus).busy, true);
    assert.equal(await code(ops.discard(t.cwd, { paths: ['a.txt'] }, g)), 'task-running');
    assert.equal(await code(ops.pull(t.cwd, g)), 'task-running');
    assert.equal(await code(ops.undoCommit(t.cwd, g)), 'task-running');
    assert.equal(await code(ops.branchAction(t.cwd, { action: 'create', name: 'x' }, g)), 'task-running');
    assert.equal(readFileSync(join(repo, 'a.txt'), 'utf8'), 'b\n');
    const s = await ops.stage(t.cwd, { paths: ['a.txt'] }, g);
    assert.deepEqual(paths(s.staged), ['a.txt']);
    fake.release();
    await sent;
    assert.equal(await code(ops.discard(t.cwd, { paths: ['refund.js'] }, g)), 'git-stale', 'no longer busy: the path check runs');
  });

  it('leaves the main index alone while parallel builders run', async () => {
    const W = (nodeId: string, agent: AgentId) => ({ nodeId, agent, role: 'work' as const, model: '', effort: '', fast: false, group: 0 });
    const R = (nodeId: string, agent: AgentId) => ({ nodeId, agent, role: 'review' as const, model: '', effort: '', fast: false });
    const fake = fakeRun((c) => (c.write
      ? { text: `${c.agent} version`, edit: { 'refund.js': `// by ${c.agent}\n` } }
      : { text: '```json\n{"verdict":"pass","pick":"B","summary":"B","items":[]}\n```' }));
    const orch = new Orchestrator({ run: fake.run, locate: (a) => `/fake/${a}` });
    const repo = makeRepo({ 'a.txt': 'a\n' });
    writeFileSync(join(repo, 'a.txt'), 'staged change\n');
    writeFileSync(join(repo, 'wip.txt'), 'unstaged new file\n');
    await ops.stage(repo, { paths: ['a.txt'] });
    const before = git(repo, 'diff', '--cached');
    const t = await orch.createTask(repo);
    await orch.runFlow(t.id, 'task', [W('a', 'cc'), W('b', 'cx'), R('r', 'cc')], { source: 'manual' });
    assert.equal(readFileSync(join(repo, 'refund.js'), 'utf8'), '// by cx\n', 'the picked version is applied');
    assert.equal(git(repo, 'diff', '--cached'), before, 'the staged changes are untouched');
    const s = await status(repo);
    assert.deepEqual(paths(s.staged), ['a.txt']);
    assert.deepEqual(paths(s.untracked), ['refund.js', 'wip.txt'], 'the applied version stays unstaged');
  });
});
