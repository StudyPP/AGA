import assert from 'node:assert/strict';
import { request } from 'node:http';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';
import { tempDir } from './helpers.ts';

process.env.AGA_HOME = tempDir('aga-custom-app-');
const { startServer } = await import('../server/app.ts');

const FIX = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url));
const SECRET = 'sk-route-secret-987654';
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

function call(method: string, path: string, o: { origin?: string; token?: string; body?: unknown } = {}): Promise<{ status: number; body: any; raw: string }> {
  return new Promise((resolve, reject) => {
    const data = o.body === undefined ? undefined : JSON.stringify(o.body);
    const req = request({
      host: '127.0.0.1', port, method, path,
      headers: {
        host: `localhost:${port}`,
        ...(o.origin ? { origin: o.origin } : {}),
        ...(o.token ? { 'x-aga-term': o.token } : {}),
        // AGA 自己的界面发写请求时都带 x-aga
        ...(method !== 'GET' ? { 'x-aga': '1' } : {}),
        ...(data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}),
      },
    }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => { let b: any = text; try { b = JSON.parse(text); } catch { /* 不是 JSON */ } resolve({ status: res.statusCode ?? 0, body: b, raw: text }); });
    });
    req.on('error', reject);
    req.end(data);
  });
}

const form = { name: 'Route Agent', command: process.execPath, args: [FIX], env: [{ name: 'FAKE_SECRET', value: SECRET }, { name: 'FAKE_ACP', value: '{}' }] };

describe('custom agent routes', () => {
  let id = '';

  it('need the terminal token and the exact origin', async () => {
    assert.equal((await call('POST', '/api/custom-agents', { origin, body: form })).status, 403);
    assert.equal((await call('POST', '/api/custom-agents', { origin: 'http://evil.test', token, body: form })).status, 403);
    assert.equal((await call('POST', '/api/custom-agents/test', { origin, body: form })).status, 403);
    const bad = await call('POST', '/api/custom-agents', { origin, token, body: { ...form, name: '' } });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error, 'bad-name');
    const r = await call('POST', '/api/custom-agents', { origin, token, body: form });
    assert.equal(r.status, 200);
    id = r.body.id;
    assert.match(id, /^u-[a-z0-9]{6}$/);
  });

  it('never return env values (state, events, diagnostics, settings)', async () => {
    const st = await call('GET', '/api/state');
    assert.ok(!st.raw.includes(SECRET));
    const def = st.body.settings.customAgents.find((a: any) => a.id === id);
    assert.deepEqual(def.env, [{ name: 'FAKE_SECRET', set: true }, { name: 'FAKE_ACP', set: true }]);
    assert.ok(st.body.agents.some((a: any) => a.id === id && a.user === true));
    assert.ok(!(await call('GET', '/api/diagnostics')).raw.includes(SECRET));
    const put = await call('PUT', '/api/settings', { origin, body: { customAgents: [] } });
    assert.equal(put.status, 200);
    assert.ok(!put.raw.includes(SECRET));
    assert.equal(put.body.customAgents.length, 1);
  });

  it('agent routes accept user ids and 404 unknown or malformed ones', async () => {
    assert.equal((await call('POST', `/api/agents/${id}/check`, { origin })).status, 202);
    assert.equal((await call('GET', `/api/agents/${id}/models`)).status, 200);
    assert.equal((await call('POST', '/api/agents/u-zzzzzz/check', { origin })).status, 404);
    assert.equal((await call('GET', '/api/agents/u-zzzzzz/models')).status, 404);
    assert.equal((await call('POST', '/api/agents/u-ABC123/check', { origin })).status, 404);
    assert.equal((await call('POST', '/api/agents/zz/check', { origin })).status, 404);
    const login = await call('POST', `/api/agents/${id}/login`, { origin, body: { methodId: 'x' } });
    assert.equal(login.status, 400);
    const auth = await call('POST', `/api/agents/${id}/authenticate`, { origin, token, body: { methodId: 'x' } });
    assert.equal(auth.status, 400);
    assert.equal(auth.body.error, 'no-such-method');
  });

  it('test, edit and delete', async () => {
    const t = await call('POST', '/api/custom-agents/test', { origin, token, body: { id } });
    assert.equal(t.status, 200);
    assert.equal(t.body.ok, true);
    assert.ok(!t.raw.includes(SECRET));
    const e = await call('PUT', `/api/custom-agents/${id}`, { origin, token, body: { name: 'Renamed', env: [{ name: 'FAKE_SECRET' }] } });
    assert.equal(e.status, 200);
    const st = await call('GET', '/api/state');
    assert.equal(st.body.settings.customAgents.find((a: any) => a.id === id).name, 'Renamed');
    assert.equal((await call('PUT', '/api/custom-agents/u-zzzzzz', { origin, token, body: { name: 'x' } })).status, 404);
    assert.equal((await call('DELETE', `/api/custom-agents/${id}`, { origin })).status, 403);
    assert.equal((await call('DELETE', `/api/custom-agents/${id}`, { origin, token })).status, 200);
    const after = await call('GET', '/api/state');
    assert.equal(after.body.agents.some((a: any) => a.id === id), false);
    assert.equal(after.body.settings.customAgents.find((a: any) => a.id === id).removed, true);
    // 删掉的（墓碑）：检查、读模型、安装都回 404，也不写连接状态
    assert.equal((await call('POST', `/api/agents/${id}/check`, { origin })).status, 404);
    assert.equal((await call('GET', `/api/agents/${id}/models`)).status, 404);
    assert.equal((await call('POST', `/api/agents/${id}/setup`, { origin })).status, 404);
  });
});
