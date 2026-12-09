import assert from 'node:assert/strict';
import { request } from 'node:http';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { makeRepo, tempDir } from './helpers.ts';

// 不碰用户自己的 git 配置
const home = tempDir('aga-git-home-');
process.env.HOME = home;
process.env.XDG_CONFIG_HOME = join(home, '.config');
process.env.GIT_CONFIG_NOSYSTEM = '1';
// 数据目录在 store 模块加载时确定：先设好环境变量再导入
process.env.AGA_HOME = tempDir('aga-home-');
const { startServer } = await import('../server/app.ts');

let handle: Awaited<ReturnType<typeof startServer>>;
let port = 0;
let origin = '';
let token = '';

before(async () => {
  handle = await startServer({ port: 0, webDir: tempDir('aga-web-') });
  port = Number(new URL(handle.url).port);
  origin = `http://localhost:${port}`;
  token = handle.terminalToken;
});

after(() => handle.close());

function call(method: string, path: string, o: { origin?: string; token?: string; body?: unknown } = {}): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const data = o.body === undefined ? undefined : JSON.stringify(o.body);
    const req = request({
      host: '127.0.0.1', port, method, path,
      headers: {
        host: `localhost:${port}`,
        // AGA 自己的界面发写请求时都带 x-aga
        ...(method !== 'GET' ? { 'x-aga': '1' } : {}),
        ...(o.origin ? { origin: o.origin } : {}),
        ...(o.token ? { 'x-aga-term': o.token } : {}),
        ...(data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}),
      },
    }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => { let b: any = text; try { b = JSON.parse(text); } catch { /* 不是 JSON */ } resolve({ status: res.statusCode ?? 0, body: b }); });
    });
    req.on('error', reject);
    req.end(data);
  });
}

const newTask = async (path: string) => {
  const r = await call('POST', '/api/tasks', { origin, body: { path } });
  assert.equal(r.status, 200);
  return r.body.id as string;
};

describe('git routes', () => {
  it('need the token, the exact origin and a known task', async () => {
    const id = await newTask(makeRepo());
    for (const a of ['stage', 'unstage', 'discard', 'commit', 'push', 'pull', 'fetch', 'commit-message', 'op', 'stash', 'undo-commit', 'branch']) {
      assert.equal((await call('POST', `/api/tasks/${id}/git/${a}`, { origin, body: { all: true } })).status, 403, `${a} without token`);
      assert.equal((await call('POST', `/api/tasks/${id}/git/${a}`, { origin, token: 'nope', body: {} })).status, 403, `${a} with a wrong token`);
      assert.equal((await call('POST', `/api/tasks/${id}/git/${a}`, { origin: 'http://evil.test', token, body: {} })).status, 403, `${a} from another site`);
      assert.equal((await call('POST', `/api/tasks/${id}/git/${a}`, { origin: `http://localhost:${port + 1}`, token, body: {} })).status, 403, `${a} from another local port`);
      assert.equal((await call('POST', `/api/tasks/no-such-task/git/${a}`, { origin, token, body: {} })).status, 404, `${a} unknown task`);
    }
    for (const a of ['status', 'diff', 'log', 'show', 'stashes', 'branches']) {
      assert.equal((await call('GET', `/api/tasks/${id}/git/${a}`)).status, 403, `${a} without token`);
      assert.equal((await call('GET', `/api/tasks/no-such-task/git/${a}`, { token })).status, 404, `${a} unknown task`);
    }
    assert.equal((await call('POST', `/api/tasks/${id}/git/rm-rf`, { origin, token, body: {} })).status, 404);
  });

  it('reports a plain folder as not a repository', async () => {
    const id = await newTask(tempDir('aga-plain-'));
    const r = await call('GET', `/api/tasks/${id}/git/status`, { token });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { isGit: false });
  });

  it('stages through the API and refuses when HEAD moved', async () => {
    const repo = makeRepo({ 'a.txt': 'a\n' });
    writeFileSync(join(repo, 'a.txt'), 'b\n');
    const id = await newTask(repo);
    const st = (await call('GET', `/api/tasks/${id}/git/status`, { token })).body;
    assert.equal(st.isGit, true);
    assert.deepEqual(st.unstaged.map((e: any) => e.path), ['a.txt']);
    const stale = await call('POST', `/api/tasks/${id}/git/stage`, { origin, token, body: { head: 'f'.repeat(40), branch: st.branch.head, paths: ['a.txt'] } });
    assert.deepEqual([stale.status, stale.body.error], [400, 'git-stale']);
    const ok = await call('POST', `/api/tasks/${id}/git/stage`, { origin, token, body: { head: st.branch.oid, branch: st.branch.head, paths: ['a.txt'] } });
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.body.staged.map((e: any) => e.path), ['a.txt']);
    const bad = await call('POST', `/api/tasks/${id}/git/stage`, { origin, token, body: { paths: ['../../etc/passwd'] } });
    assert.deepEqual([bad.status, bad.body.error], [400, 'bad-path']);
    const diff = await call('GET', `/api/tasks/${id}/git/diff?path=a.txt&staged=1`, { token });
    assert.match(diff.body.diff, /^\+b$/m);
  });

  it('refuses to draft a commit message while the setting is off', async () => {
    const repo = makeRepo({ 'a.txt': 'a\n' });
    const id = await newTask(repo);
    const r = await call('POST', `/api/tasks/${id}/git/commit-message`, { origin, token, body: {} });
    assert.deepEqual([r.status, r.body.error], [400, 'ai-off']);
  });
});

describe('worktree tasks over HTTP', () => {
  const newWorktreeTask = async (path: string) => {
    const r = await call('POST', '/api/tasks', { origin, token, body: { path, worktree: { carry: true }, hint: 'Fix refund' } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.match(r.body.worktree.branch, /^aga\/fix-refund-/);
    return r.body as { id: string; worktree: { dir: string; branch: string } };
  };

  it('creates the task with its worktree, or says why it can’t', async () => {
    const plain = await call('POST', '/api/tasks', { origin, token, body: { path: tempDir('aga-plain-'), worktree: true } });
    assert.deepEqual([plain.status, plain.body.error], [400, 'worktree-unsupported']);
    const p = await call('POST', '/api/project', { origin, body: { path: makeRepo() } });
    assert.equal(p.body.worktree, 'ok');
  });

  it('points the Git view, the file list and the diff at the worktree', async () => {
    const repo = makeRepo({ 'a.txt': 'a\n' });
    const t = await newWorktreeTask(repo);
    writeFileSync(join(t.worktree.dir, 'only-in-worktree.txt'), 'x\n');
    const st = await call('GET', `/api/tasks/${t.id}/git/status`, { token });
    assert.equal(st.body.branch.head, t.worktree.branch);
    assert.deepEqual(st.body.untracked.map((e: any) => e.path), ['only-in-worktree.txt']);
    const sw = await call('POST', `/api/tasks/${t.id}/git/branch`, { origin, token, body: { action: 'switch', name: 'master' } });
    assert.deepEqual([sw.status, sw.body.error], [400, 'worktree-branch-locked']);
    const stash = await call('POST', `/api/tasks/${t.id}/git/stash`, { origin, token, body: { action: 'push' } });
    assert.deepEqual([stash.status, stash.body.error], [400, 'worktree-branch-locked']);
    assert.deepEqual((await call('GET', `/api/tasks/${t.id}/git/stashes`, { token })).body, { stashes: [] });
    const files = await call('GET', `/api/tasks/${t.id}/files?all=1`);
    assert.ok(files.body.some((f: any) => f.path === 'only-in-worktree.txt'), JSON.stringify(files.body));
    const diff = await call('GET', `/api/tasks/${t.id}/diff`);
    assert.match(diff.body.diff, /only-in-worktree\.txt/);
    // 项目这边：分支在副本里检出着，不能切过去
    const pb = await call('POST', '/api/projects/switch-branch', { origin, body: { path: repo, name: t.worktree.branch } });
    assert.deepEqual([pb.status, pb.body.error], [400, 'branch-in-worktree']);
  });

  it('guards the worktree routes like the git routes, and applies with the token', async () => {
    const repo = makeRepo({ 'a.txt': 'a\n' });
    const t = await newWorktreeTask(repo);
    const direct = await newTask(repo);
    assert.equal((await call('GET', `/api/tasks/${t.id}/worktree`)).status, 403);
    assert.equal((await call('POST', `/api/tasks/${t.id}/worktree/apply`, { origin, body: {} })).status, 403, 'no token');
    assert.equal((await call('POST', `/api/tasks/${t.id}/worktree/apply`, { origin: 'http://evil.test', token, body: {} })).status, 403, 'another site');
    assert.equal((await call('POST', `/api/tasks/${t.id}/worktree/apply`, { origin: `http://localhost:${port + 1}`, token, body: {} })).status, 403, 'another local port');
    assert.equal((await call('POST', `/api/tasks/no-such/worktree/apply`, { origin, token, body: {} })).status, 404);
    assert.equal((await call('POST', `/api/tasks/${t.id}/worktree/rm`, { origin, token, body: {} })).status, 404);
    assert.deepEqual((await call('GET', `/api/tasks/${direct}/worktree`, { token })).body.error, 'bad-request');
    writeFileSync(join(t.worktree.dir, 'a.txt'), 'A\n');
    const st = await call('GET', `/api/tasks/${t.id}/worktree`, { token });
    assert.equal(st.status, 200);
    assert.deepEqual(st.body.pending, [{ path: 'a.txt', added: 1, removed: 1 }]);
    assert.equal(st.body.canUndo, false);
    const ap = await call('POST', `/api/tasks/${t.id}/worktree/apply`, { origin, token, body: {} });
    assert.equal(ap.status, 200);
    assert.equal(ap.body.result.status, 'applied');
    const { readFileSync } = await import('node:fs');
    assert.equal(readFileSync(join(repo, 'a.txt'), 'utf8'), 'A\n');
    assert.equal(ap.body.status.canUndo, true);
    writeFileSync(join(repo, 'a.txt'), 'edited later\n');
    const un = await call('POST', `/api/tasks/${t.id}/worktree/undo`, { origin, token, body: {} });
    assert.deepEqual([un.status, un.body.error, un.body.detail], [400, 'undo-changed', 'a.txt']);
    const forced = await call('POST', `/api/tasks/${t.id}/worktree/undo`, { origin, token, body: { force: true } });
    assert.equal(forced.status, 200);
    assert.equal(readFileSync(join(repo, 'a.txt'), 'utf8'), 'a\n');
    const dup = await call('POST', `/api/tasks/${t.id}/duplicate`, { origin });
    assert.deepEqual([dup.status, dup.body.error], [400, 'worktree-duplicate']);
  });

  it('creates a worktree only with the token and this server’s origin (it writes to the repo)', async () => {
    const repo = makeRepo();
    const branches = () => execFileSync('git', ['for-each-ref', '--format=%(refname)', 'refs/heads/aga'], { cwd: repo, encoding: 'utf8' }).trim();
    assert.equal((await call('POST', '/api/tasks', { origin, body: { path: repo, worktree: true, hint: 'pwned branch' } })).status, 403, 'no token');
    assert.equal((await call('POST', '/api/tasks', { origin: `http://localhost:${port + 1}`, token, body: { path: repo, worktree: true } })).status, 403, 'another local port');
    assert.equal(branches(), '', 'no branch was made');
    // 不建副本的照旧
    assert.equal((await call('POST', '/api/tasks', { origin, body: { path: repo } })).status, 200);
  });

  it('won’t undo the commit the worktree started from (it holds the carried changes)', async () => {
    const repo = makeRepo({ 'a.txt': 'a\n' });
    writeFileSync(join(repo, 'a.txt'), 'USER EDIT\n');
    const t = await newWorktreeTask(repo);
    const undo = await call('POST', `/api/tasks/${t.id}/git/undo-commit`, { origin, token, body: {} });
    assert.deepEqual([undo.status, undo.body.error], [400, 'worktree-base-commit']);
    writeFileSync(join(t.worktree.dir, 'b.txt'), 'b\n');
    const g = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { cwd: t.worktree.dir, encoding: 'utf8' });
    g('add', '-A');
    g('commit', '-qm', 'agent work');
    const ok = await call('POST', `/api/tasks/${t.id}/git/undo-commit`, { origin, token, body: {} });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    const again = await call('POST', `/api/tasks/${t.id}/git/undo-commit`, { origin, token, body: {} });
    assert.deepEqual([again.status, again.body.error], [400, 'worktree-base-commit']);
  });
});
