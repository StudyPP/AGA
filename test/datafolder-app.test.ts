import assert from 'node:assert/strict';
import { request } from 'node:http';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { tempDir } from './helpers.ts';

// 测试里设了 AGA_HOME：数据位置由环境变量决定，改不了（change 回 409 env）；检查照常能用
process.env.AGA_HOME = tempDir('aga-df-app-');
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

function call(method: string, path: string, o: { origin?: string; token?: string; body?: unknown; noAga?: boolean } = {}): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const data = o.body === undefined ? undefined : JSON.stringify(o.body);
    const req = request({
      host: '127.0.0.1', port, method, path,
      headers: {
        host: `localhost:${port}`,
        ...(o.origin ? { origin: o.origin } : {}),
        ...(o.token ? { 'x-aga-term': o.token } : {}),
        ...(method !== 'GET' && !o.noAga ? { 'x-aga': '1' } : {}),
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

describe('data folder routes', () => {
  it('need the terminal token, x-aga and the exact origin (the GET too)', async () => {
    assert.equal((await call('GET', '/api/data-folder')).status, 403);
    assert.equal((await call('GET', '/api/data-folder', { token, origin: 'http://evil.test' })).status, 403);
    for (const a of ['check', 'change', 'cancel', 'dismiss']) {
      const p = `/api/data-folder/${a}`;
      const body = { path: '/x' };
      assert.equal((await call('POST', p, { origin, body })).status, 403, `${a}: no token`);
      assert.equal((await call('POST', p, { origin, token, body, noAga: true })).status, 403, `${a}: no x-aga`);
      assert.equal((await call('POST', p, { origin: 'http://localhost:1', token, body })).status, 403, `${a}: foreign origin`);
    }
  });

  it('report AGA_HOME as the source and refuse to change it', async () => {
    const r = await call('GET', '/api/data-folder', { token });
    assert.equal(r.status, 200);
    assert.deepEqual([r.body.dir, r.body.source, r.body.restart, r.body.busy, r.body.hasWorktrees], [process.env.AGA_HOME, 'env', 'manual', false, false]);
    assert.equal(r.body.pending, undefined);
    const c = await call('POST', '/api/data-folder/change', { origin, token, body: { path: join(tempDir('aga-df-t-'), 'AGA') } });
    assert.deepEqual([c.status, c.body.error], [409, 'env']);
    assert.equal((await call('POST', '/api/data-folder/cancel', { origin, token, body: {} })).status, 409);
  });

  it('check returns validation results', async () => {
    assert.equal((await call('POST', '/api/data-folder/check', { origin, token, body: {} })).status, 400);
    assert.equal((await call('POST', '/api/data-folder/check', { origin, token, body: { path: 7 } })).status, 400);
    const rel = await call('POST', '/api/data-folder/check', { origin, token, body: { path: 'relative/dir' } });
    assert.deepEqual([rel.status, rel.body.ok, rel.body.error], [200, false, 'not-absolute']);
    const same = await call('POST', '/api/data-folder/check', { origin, token, body: { path: process.env.AGA_HOME } });
    assert.equal(same.body.error, 'same');
    // 测试的临时目录在系统临时文件夹里
    const tmp = await call('POST', '/api/data-folder/check', { origin, token, body: { path: join(tempDir('aga-df-t-'), 'AGA') } });
    assert.equal(tmp.body.error, 'temp');
    // 别的会被清理、别人也能写的临时文件夹（不只是 os.tmpdir()）
    if (process.platform === 'linux') {
      for (const p of ['/var/tmp/aga-x', '/dev/shm/aga-x', '/tmp/aga-x']) {
        const r = await call('POST', '/api/data-folder/check', { origin, token, body: { path: p } });
        assert.equal(r.body.error, 'temp', p);
      }
    }
  });

  it('diagnostics say where the location comes from, without the path', async () => {
    const d = await call('GET', '/api/diagnostics');
    assert.match(d.body.text, /^Data location: env$/m);
  });
});

// 不设 AGA_HOME 的真实路径：在子进程里跑（假的用户目录、假的临时目录），点“搬过去”后记下更改、调一次重启
describe('changing the data folder (default location, child process)', () => {
  it('writes the pending change and relaunches once', async () => {
    const { spawnSync } = await import('node:child_process');
    const { mkdirSync, readFileSync, writeFileSync } = await import('node:fs');
    const { pathToFileURL } = await import('node:url');
    const home = tempDir('aga-df-child-home-');
    const fakeTmp = tempDir('aga-df-child-tmp-');
    const target = join(tempDir('aga-df-child-to-'), 'AGA');
    mkdirSync(join(home, '.aga'), { recursive: true });
    writeFileSync(join(home, '.aga', 'state.json'), JSON.stringify({ version: 1, settings: {}, tasks: [] }));
    const script = join(tempDir('aga-df-child-js-'), 'run.mjs');
    writeFileSync(script, `
      import { request } from 'node:http';
      const { startServer } = await import(${JSON.stringify(pathToFileURL(join(process.cwd(), 'server/app.ts')).href)});
      let relaunched = 0;
      const h = await startServer({ port: 0, webDir: ${JSON.stringify(fakeTmp)}, relaunch: () => { relaunched++; } });
      const port = Number(new URL(h.url).port);
      const call = (method, path, body) => new Promise((resolve, reject) => {
        const data = body === undefined ? undefined : JSON.stringify(body);
        const req = request({ host: '127.0.0.1', port, method, path, headers: { host: 'localhost:' + port, origin: 'http://localhost:' + port, 'x-aga-term': h.terminalToken,
          ...(method !== 'GET' ? { 'x-aga': '1' } : {}), ...(data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}) } }, (res) => {
          let t = ''; res.on('data', (c) => { t += c; }); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(t) }));
        });
        req.on('error', reject); req.end(data);
      });
      const before = await call('GET', '/api/data-folder');
      const change = await call('POST', '/api/data-folder/change', { path: ${JSON.stringify(target)} });
      const again = await call('POST', '/api/data-folder/change', { path: ${JSON.stringify(target)} });
      await new Promise((r) => setTimeout(r, 700));
      const after = await call('GET', '/api/data-folder');
      console.log('RESULT ' + JSON.stringify({ before: before.body, change, again: again.body, after: after.body, relaunched }));
      h.close();
      process.exit(0);
    `);
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, TMPDIR: fakeTmp, TEMP: fakeTmp, TMP: fakeTmp, AGA_PLATFORM: 'linux', AGA_TEST_TMP_OK: '1' };
    delete env.AGA_HOME;
    // 子进程不是测试：照常读（假的）用户目录里的 location.json
    delete env.NODE_TEST_CONTEXT;
    const r = spawnSync(process.execPath, ['--import', 'tsx', script], { cwd: process.cwd(), env, encoding: 'utf8', timeout: 60_000 });
    const line = r.stdout.split('\n').find((l) => l.startsWith('RESULT '));
    assert.ok(line, `child output: ${r.stdout}\n${r.stderr}`);
    const out = JSON.parse(line!.slice(7));
    assert.deepEqual([out.before.source, out.before.restart, out.before.dir], ['default', 'auto', join(home, '.aga')]);
    assert.deepEqual([out.change.status, out.change.body.mode, out.change.body.restart], [200, 'move', 'auto']);
    assert.equal(out.again.error, 'pending');
    assert.equal(out.relaunched, 1);
    assert.deepEqual([out.after.pending?.mode, out.after.pending?.to], ['move', target]);
    const p = JSON.parse(readFileSync(join(home, '.aga', 'location.json'), 'utf8'));
    assert.deepEqual([p.change.step, p.change.from, p.change.to], ['requested', join(home, '.aga'), target]);
  });
});
