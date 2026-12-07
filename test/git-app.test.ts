import assert from 'node:assert/strict';
import { request } from 'node:http';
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
