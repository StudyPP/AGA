// PUT /api/project-folders：要终端令牌和正好的 Origin；检查、保存、读回；PUT /api/settings 不收；数据文件夹的检查也认额外文件夹
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { tempDir } from './helpers.ts';

process.env.AGA_HOME = tempDir('aga-pf-app-');
const { toAgentPath, toLocalPath } = await import('../server/platform.ts');
const base = tempDir('aga-pf-proj-');
const main = join(base, 'app');
const lib = join(base, 'lib');
mkdirSync(main);
mkdirSync(lib);
const key = toAgentPath(toLocalPath(main));
writeFileSync(join(process.env.AGA_HOME, 'state.json'), JSON.stringify({ version: 1, settings: { projects: [key] }, tasks: [] }));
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
        ...(method !== 'GET' ? { 'x-aga': '1' } : {}),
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

const put = (body: unknown, o: { origin?: string; token?: string } = {}) =>
  call('PUT', '/api/project-folders', { origin: o.origin ?? origin, token: o.token ?? token, body });

describe('PUT /api/project-folders', () => {
  it('needs the terminal token and the exact origin', async () => {
    assert.equal((await call('PUT', '/api/project-folders', { origin, body: { project: key, folders: [lib] } })).status, 403);
    assert.equal((await call('PUT', '/api/project-folders', { origin: 'http://evil.test', token, body: { project: key, folders: [lib] } })).status, 403);
    assert.equal((await call('PUT', '/api/project-folders', { origin: 'http://localhost:1', token, body: { project: key, folders: [lib] } })).status, 403);
  });

  it('reports the first bad folder with its code', async () => {
    const o = { origin, token };
    assert.deepEqual(await put({ project: key, folders: ['nope/rel'] }, o), { status: 400, body: { error: 'bad-path', folder: 'nope/rel' } });
    assert.deepEqual(await put({ project: key, folders: [lib, main] }, o), { status: 400, body: { error: 'same-as-project', folder: main } });
    assert.deepEqual(await put({ project: key, folders: [join(base, 'gone')] }, o), { status: 400, body: { error: 'missing', folder: join(base, 'gone') } });
    assert.deepEqual(await put({ project: key, folders: [base] }, o), { status: 400, body: { error: 'contains-project', folder: base } });
    assert.equal((await put({ project: join(base, 'other'), folders: [] }, o)).status, 404);
    assert.equal((await put({ project: key, folders: 'x' }, o)).body.error, 'bad-request');
    assert.equal((await put([1], o)).status, 400);
    const st = await call('GET', '/api/state');
    assert.equal(st.body.settings.projectFolders, undefined);
  });

  it('stores, reads back through state, ignores PUT /api/settings, and the data-folder check sees the extras', async () => {
    const o = { origin, token };
    const target = join(lib, 'AGA');
    // 临时文件夹里：没有额外文件夹时报 temp，加上以后先报 in-project
    assert.equal((await call('POST', '/api/data-folder/check', { origin, token, body: { path: target } })).body.error, 'temp');
    const r = await put({ project: key, folders: [lib] }, o);
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.folders.map(toLocalPath), [lib]);
    const st = await call('GET', '/api/state');
    assert.deepEqual(st.body.settings.projectFolders, { [key]: r.body.folders });
    const s = await call('PUT', '/api/settings', { origin, body: { projectFolders: { [key]: ['/etc'] } } });
    assert.equal(s.status, 200);
    assert.deepEqual(s.body.projectFolders, { [key]: r.body.folders });
    assert.equal((await call('POST', '/api/data-folder/check', { origin, token, body: { path: target } })).body.error, 'in-project');
    assert.deepEqual(await put({ project: key, folders: [] }, o), { status: 200, body: { folders: [] } });
    assert.equal((await call('GET', '/api/state')).body.settings.projectFolders, undefined);
  });
});
