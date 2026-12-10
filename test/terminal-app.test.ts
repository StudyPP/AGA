import assert from 'node:assert/strict';
import { request } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { WebSocket } from 'ws';
import { makeRepo, tempDir, waitFor } from './helpers.ts';

// 数据目录在 store 模块加载时确定：先设好环境变量再导入
process.env.AGA_HOME = tempDir('aga-home-');
const { startServer } = await import('../server/app.ts');
const { loadPty } = await import('../server/pty.ts');

let handle: Awaited<ReturnType<typeof startServer>>;
let port = 0;
let origin = '';

before(async () => {
  handle = await startServer({ port: 0, webDir: tempDir('aga-web-') });
  port = Number(new URL(handle.url).port);
  origin = `http://localhost:${port}`;
});

after(() => handle.close());

/** 发请求，可以自己定 Host（fetch 不让改） */
function call(method: string, path: string, o: { host?: string; origin?: string; token?: string; body?: unknown } = {}): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const data = o.body === undefined ? undefined : JSON.stringify(o.body);
    const req = request({
      host: '127.0.0.1', port, method, path,
      headers: {
        host: o.host ?? `localhost:${port}`,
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

describe('API host allowlist', () => {
  it('serves the API only to localhost / 127.0.0.1 on its own port', async () => {
    assert.equal((await call('GET', '/api/state')).status, 200);
    assert.equal((await call('GET', '/api/state', { host: `127.0.0.1:${port}` })).status, 200);
    assert.equal((await call('GET', '/api/state', { host: `evil.test:${port}` })).status, 403);
    assert.equal((await call('GET', '/api/state', { host: `localhost:${port + 1}` })).status, 403);
  });

  it('refuses ssh hosts that look like options', async () => {
    assert.equal((await call('GET', '/api/ssh/dirs?host=-oProxyCommand%3Dx')).status, 400);
    const r = await call('GET', '/api/ssh?check=-oProxyCommand%3Dx');
    assert.equal(r.status, 400);
    assert.equal(r.body.error, 'ssh-bad-host');
  });
});

describe('terminal token and routes', () => {
  it('gives the token only to its own page origin', async () => {
    assert.equal((await call('POST', '/api/terminal-token')).status, 403);
    assert.equal((await call('POST', '/api/terminal-token', { origin: `http://localhost:${port + 1}` })).status, 403);
    const r = await call('POST', '/api/terminal-token', { origin });
    assert.equal(r.status, 200);
    assert.equal(r.body.token, handle.terminalToken);
    assert.match(handle.terminalToken, /^[0-9a-f]{64}$/);
  });

  it('needs the token on every terminal route', async () => {
    assert.equal((await call('GET', '/api/tasks/x/terminals')).status, 403);
    assert.equal((await call('GET', '/api/terminal/shells', { token: 'nope' })).status, 403);
    assert.equal((await call('DELETE', '/api/terminals/abc', { origin })).status, 403);
    const shells = await call('GET', '/api/terminal/shells', { token: handle.terminalToken });
    assert.equal(shells.status, 200);
    assert.ok(Array.isArray(shells.body.shells) && shells.body.shells[0].kind === 'default');
    assert.deepEqual((await call('GET', '/api/tasks/x/terminals', { token: handle.terminalToken })).body, []);
  });

  it('accepts shell kinds only, never paths', async () => {
    const t = handle.terminalToken;
    assert.equal((await call('POST', '/api/tasks/x/terminals', { origin, token: t, body: { shell: '/bin/evil', cols: 80, rows: 24 } })).status, 400);
    assert.equal((await call('POST', '/api/tasks/x/terminals', { origin, token: t, body: { shell: 'wsl', distro: '-x y', cols: 80, rows: 24 } })).status, 400);
  });
});

describe('project terminals on the new task screen', () => {
  const tok = () => handle.terminalToken;
  const key = (path: string) => call('POST', '/api/project-terminals', { origin, token: tok(), body: { path } });

  it('needs the token and an existing folder', async () => {
    const dir = tempDir('aga-proj-');
    assert.equal((await call('POST', '/api/project-terminals', { origin, body: { path: dir } })).status, 403);
    assert.equal((await call('POST', '/api/project-terminals', { origin, token: tok(), body: {} })).status, 400);
    assert.equal((await call('POST', '/api/project-terminals', { origin, token: tok(), body: { path: dir, shell: 'bash' } })).status, 400, 'only {path}');
    assert.equal((await call('POST', '/api/project-terminals', { origin, token: tok(), body: { path: 7 } })).status, 400);
    assert.equal((await key('/no/such/folder/aga')).status, 404);
    // 刚打开、还没建过任务的文件夹也有终端
    const r = await key(dir);
    assert.equal(r.status, 200);
    assert.match(r.body.key, /^p-[0-9a-f]{16}$/);
    assert.equal((await key(dir)).body.key, r.body.key, 'same project, same key');
    assert.deepEqual((await call('GET', `/api/tasks/${r.body.key}/terminals`, { token: tok() })).body, []);
  });

  it('adopt checks the key, the task and that the task works in the project folder', async () => {
    const dir = tempDir('aga-proj-');
    const task = await call('POST', '/api/tasks', { origin, body: { path: dir } });
    const k = (await key(dir)).body.key as string;
    const adopt = (id: string, from: unknown) => call('POST', `/api/tasks/${id}/terminals/adopt`, { origin, token: tok(), body: { from } });
    assert.equal((await call('POST', `/api/tasks/${task.body.id}/terminals/adopt`, { origin, body: { from: k } })).status, 403);
    assert.equal((await adopt(task.body.id, 'p-0000000000000000')).status, 400, 'unknown key');
    assert.equal((await adopt(task.body.id, 'task-id')).status, 400, 'not a project key');
    assert.equal((await adopt(task.body.id, 7)).status, 400);
    assert.equal((await adopt('no-such-task', k)).status, 404);
    // 别的文件夹里的任务
    const other = await call('POST', '/api/tasks', { origin, body: { path: tempDir('aga-proj-') } });
    const mismatch = await adopt(other.body.id, k);
    assert.deepEqual([mismatch.status, mismatch.body.error], [409, 'cwd-mismatch']);
    // 同一个项目的普通任务：没有终端时交过去 0 个
    assert.deepEqual((await adopt(task.body.id, k)).body, { n: 0 });
  });

  it('a worktree task of the same project cannot take the project terminals', async () => {
    const repo = makeRepo();
    assert.equal((await call('POST', '/api/tasks', { origin, body: { path: repo } })).status, 200);
    const k = (await key(repo)).body.key as string;
    const wt = await call('POST', '/api/tasks', { origin, token: tok(), body: { path: repo, worktree: { carry: false } } });
    assert.equal(wt.status, 200, JSON.stringify(wt.body));
    const r = await call('POST', `/api/tasks/${wt.body.id}/terminals/adopt`, { origin, token: tok(), body: { from: k } });
    assert.deepEqual([r.status, r.body.error], [409, 'cwd-mismatch']);
  });
});

describe('terminal end to end', { skip: process.platform === 'win32' || !loadPty() ? 'node-pty unavailable' : false }, () => {
  it('runs a shell in the task folder over the websocket and closes it with the task', async () => {
    const dir = tempDir('aga-term-');
    const task = await call('POST', '/api/tasks', { origin, body: { path: dir } });
    assert.equal(task.status, 200);
    const tok = handle.terminalToken;
    const made = await call('POST', `/api/tasks/${task.body.id}/terminals`, { origin, token: tok, body: { cols: 80, rows: 24 } });
    assert.equal(made.status, 200);
    assert.match(made.body.title, / 1$/);
    const list = await call('GET', `/api/tasks/${task.body.id}/terminals`, { token: tok });
    assert.equal(list.body.length, 1);
    assert.equal(list.body[0].alive, true);

    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/terminals/${made.body.id}/ws?from=0`, ['aga-term', `tok.${tok}`], { headers: { origin } });
    let out = '';
    const texts: any[] = [];
    ws.on('message', (d, binary) => { if (binary) out += Buffer.from(d as Buffer).toString('utf8'); else texts.push(JSON.parse(d.toString())); });
    await new Promise((r) => ws.on('open', r));
    await waitFor(() => texts.some((f) => f.t === 'hello'));
    ws.send(Buffer.from('printf "aga:%s:%s\\n" "$TERM_PROGRAM" "$(pwd)"\r'));
    await waitFor(() => out.includes(`aga:AGA:${dir}`), 10000);

    const closed = new Promise<number>((r) => ws.on('close', (c) => r(c)));
    assert.equal((await call('DELETE', `/api/tasks/${task.body.id}`, { origin })).status, 200);
    assert.equal(await closed, 1000);
    assert.deepEqual((await call('GET', `/api/tasks/${task.body.id}/terminals`, { token: tok })).body, []);
  });
  it('runs a project terminal before there is a task and hands it to the first task', async () => {
    const dir = tempDir('aga-term-');
    const tok = handle.terminalToken;
    assert.equal((await call('POST', '/api/tasks', { origin, body: { path: dir } })).status, 200);
    const k = (await call('POST', '/api/project-terminals', { origin, token: tok, body: { path: dir } })).body.key as string;
    const made = await call('POST', `/api/tasks/${k}/terminals`, { origin, token: tok, body: { cols: 80, rows: 24 } });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/terminals/${made.body.id}/ws?from=0`, ['aga-term', `tok.${tok}`], { headers: { origin } });
    let out = '';
    ws.on('message', (d, binary) => { if (binary) out += Buffer.from(d as Buffer).toString('utf8'); });
    await new Promise((r) => ws.on('open', r));
    ws.send(Buffer.from('printf "aga:%s\\n" "$(pwd)"\r'));
    await waitFor(() => out.includes(`aga:${dir}`), 10000);

    const task = await call('POST', '/api/tasks', { origin, body: { path: dir } });
    const r = await call('POST', `/api/tasks/${task.body.id}/terminals/adopt`, { origin, token: tok, body: { from: k } });
    assert.equal(r.status, 200);
    assert.ok(r.body.n >= 1);
    assert.deepEqual((await call('GET', `/api/tasks/${k}/terminals`, { token: tok })).body, []);
    assert.equal((await call('GET', `/api/tasks/${task.body.id}/terminals`, { token: tok })).body[0].id, made.body.id);
    // 连接没断，重启按任务找 shell
    assert.equal((await call('POST', `/api/terminals/${made.body.id}/restart`, { origin, token: tok })).status, 200);
    const closed = new Promise<number>((res) => ws.on('close', (c) => res(c)));
    assert.equal((await call('DELETE', `/api/tasks/${task.body.id}`, { origin })).status, 200);
    assert.equal(await closed, 1000);
  });
  // 放在最后：关掉整个服务
  it('ends every terminal when the server closes, and closing twice is harmless', async () => {
    const task = await call('POST', '/api/tasks', { origin, body: { path: tempDir('aga-term-') } });
    const tok = handle.terminalToken;
    const made = await call('POST', `/api/tasks/${task.body.id}/terminals`, { origin, token: tok, body: { cols: 80, rows: 24 } });
    assert.equal(made.status, 200);
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/terminals/${made.body.id}/ws?from=0`, ['aga-term', `tok.${tok}`], { headers: { origin } });
    await new Promise((r) => ws.on('open', r));
    const closed = new Promise<number>((r) => ws.on('close', (c) => r(c)));
    handle.close();
    handle.close();
    assert.equal(await closed, 1000);
    assert.equal(handle.liveTerminals(), 0);
  });
});
