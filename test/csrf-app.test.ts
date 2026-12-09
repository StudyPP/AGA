import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { tempDir } from './helpers.ts';

// 数据目录在 store 模块加载时确定：先设好环境变量再导入
process.env.AGA_HOME = tempDir('aga-home-');
const { startServer, writeAllowed, MAX_JSON_BODY } = await import('../server/app.ts');
const { MAX_ATTACHMENT } = await import('../server/files.ts');

let handle: Awaited<ReturnType<typeof startServer>>;
let port = 0;
/** 浏览器里打开的 AGA 页面 */
let origin = '';
/** 桌面版的窗口加载的就是 handle.url（electron/main.ts: win.loadURL(server.url)） */
let desktopOrigin = '';
let project = '';
let taskId = '';

interface Opts { origin?: string; aga?: boolean; type?: string; body?: string | Buffer; chunked?: boolean }

/** 发原始请求：Origin、x-aga、content-type 都自己定（fetch 不让改 Origin） */
function send(method: string, path: string, o: Opts = {}): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const data = o.body === undefined ? undefined : Buffer.isBuffer(o.body) ? o.body : Buffer.from(o.body);
    const req = request({
      host: '127.0.0.1', port, method, path,
      headers: {
        host: `localhost:${port}`,
        ...(o.origin !== undefined ? { origin: o.origin } : {}),
        ...(o.aga ? { 'x-aga': '1' } : {}),
        ...(o.type ? { 'content-type': o.type } : {}),
        ...(data && !o.chunked ? { 'content-length': data.length } : {}),
      },
    }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => { let b: any = text; try { b = JSON.parse(text); } catch { /* 不是 JSON */ } resolve({ status: res.statusCode ?? 0, body: b }); });
    });
    req.on('error', reject);
    if (data && o.chunked) {
      // 分块发，不带 content-length
      for (let i = 0; i < data.length; i += 1 << 20) req.write(data.subarray(i, i + (1 << 20)));
      req.end();
    } else req.end(data);
  });
}

/** AGA 自己的界面发的 JSON 写请求 */
const ui = (method: string, path: string, b: unknown) => send(method, path, { origin, aga: true, type: 'application/json', body: JSON.stringify(b) });

before(async () => {
  handle = await startServer({ port: 0, webDir: tempDir('aga-web-') });
  port = Number(new URL(handle.url).port);
  origin = `http://localhost:${port}`;
  desktopOrigin = new URL(handle.url).origin;
  project = tempDir('aga-csrf-proj-');
  writeFileSync(join(project, 'CLAUDE.md'), 'original\n');
  const t = await ui('POST', '/api/tasks', { path: project });
  assert.equal(t.status, 200, JSON.stringify(t.body));
  taskId = t.body.id;
});

after(() => handle.close());

/** 每种来源：Origin 头、是否带 x-aga、content-type（模拟跨源"简单请求"用 text/plain） */
const cases = (): { name: string; o: Omit<Opts, 'body'>; ok: boolean }[] => [
  { name: 'foreign localhost port, simple text/plain', o: { origin: `http://localhost:${port + 1}`, type: 'text/plain' }, ok: false },
  { name: 'foreign localhost port, with x-aga', o: { origin: `http://localhost:${port + 1}`, aga: true, type: 'application/json' }, ok: false },
  { name: 'foreign 127.0.0.1 port, with x-aga', o: { origin: `http://127.0.0.1:${port + 1}`, aga: true, type: 'application/json' }, ok: false },
  { name: 'origin without port', o: { origin: 'http://localhost', aga: true, type: 'application/json' }, ok: false },
  { name: 'other site', o: { origin: 'http://evil.test', aga: true, type: 'application/json' }, ok: false },
  { name: 'opaque origin (null)', o: { origin: 'null', aga: true, type: 'application/json' }, ok: false },
  { name: 'no origin, no x-aga', o: { type: 'text/plain' }, ok: false },
  { name: 'correct origin, no x-aga', o: { origin: 'SELF', type: 'application/json' }, ok: false },
  { name: 'correct origin + x-aga', o: { origin: 'SELF', aga: true, type: 'application/json' }, ok: true },
  { name: 'correct 127.0.0.1 origin + x-aga', o: { origin: 'SELF127', aga: true, type: 'application/json' }, ok: true },
  { name: 'desktop window origin + x-aga', o: { origin: 'DESKTOP', aga: true, type: 'application/json' }, ok: true },
  { name: 'no origin + x-aga (non-browser local client)', o: { aga: true, type: 'application/json' }, ok: true },
];

/** 占位的 Origin 换成真的（cases() 在 before 之后才调用，端口已经知道） */
function resolveOpts(o: Omit<Opts, 'body'>): Omit<Opts, 'body'> {
  const map: Record<string, string> = { SELF: origin, SELF127: `http://127.0.0.1:${port}`, DESKTOP: desktopOrigin };
  return { ...o, origin: o.origin !== undefined && map[o.origin] ? map[o.origin] : o.origin };
}

describe('write requests need the exact origin and x-aga', () => {
  it('desktop origin is the same as the page origin', () => {
    assert.equal(desktopOrigin, origin);
  });

  it('save-instructions (CLAUDE.md overwrite)', async () => {
    for (const c of cases()) {
      const want = c.ok ? `written by ${c.name}\n` : 'untouched\n';
      writeFileSync(join(project, 'CLAUDE.md'), 'untouched\n');
      const r = await send('POST', '/api/projects/save-instructions', { ...resolveOpts(c.o), body: JSON.stringify({ path: project, name: 'CLAUDE.md', content: `written by ${c.name}\n` }) });
      assert.equal(r.status, c.ok ? 200 : 403, `${c.name}: ${JSON.stringify(r.body)}`);
      assert.equal(readFileSync(join(project, 'CLAUDE.md'), 'utf8'), want, c.name);
    }
  });

  it('tasks (create)', async () => {
    for (const c of cases()) {
      const before = (await send('GET', '/api/state')).body.tasks.length;
      const r = await send('POST', '/api/tasks', { ...resolveOpts(c.o), body: JSON.stringify({ path: project }) });
      assert.equal(r.status, c.ok ? 200 : 403, `${c.name}: ${JSON.stringify(r.body)}`);
      assert.equal((await send('GET', '/api/state')).body.tasks.length, before + (c.ok ? 1 : 0), c.name);
    }
  });

  it('settings', async () => {
    for (const c of cases()) {
      const before = (await send('GET', '/api/state')).body.settings.maxLoops;
      const next = before === 1 ? 2 : 1;
      const r = await send('PUT', '/api/settings', { ...resolveOpts(c.o), body: JSON.stringify({ maxLoops: next }) });
      assert.equal(r.status, c.ok ? 200 : 403, `${c.name}: ${JSON.stringify(r.body)}`);
      assert.equal((await send('GET', '/api/state')).body.settings.maxLoops, c.ok ? next : before, c.name);
    }
  });

  it('attachment upload (raw body, any content-type)', async () => {
    for (const c of cases()) {
      const count = () => send('GET', `/api/tasks/${taskId}`).then((r) => (r.body.attachments ?? []).length as number);
      const before = await count();
      // 界面传的是 Blob：content-type 是文件自己的类型，不是 JSON
      const r = await send('POST', `/api/tasks/${taskId}/attachments?name=a.txt`, { ...resolveOpts(c.o), type: 'text/plain', body: 'hello' });
      assert.equal(r.status, c.ok ? 200 : 403, `${c.name}: ${JSON.stringify(r.body)}`);
      assert.equal(await count(), before + (c.ok ? 1 : 0), c.name);
      if (c.ok) assert.equal((await send('DELETE', `/api/tasks/${taskId}/attachments/${r.body.id}`, { origin, aga: true })).status, 200);
    }
  });

  it('refuses CORS preflight and other write methods without the header', async () => {
    const pre = await send('OPTIONS', '/api/settings', { origin: `http://localhost:${port + 1}` });
    assert.equal(pre.status, 403);
    assert.equal((await send('DELETE', `/api/tasks/${taskId}`, { origin: `http://localhost:${port + 1}` })).status, 403);
    assert.equal((await send('DELETE', `/api/tasks/${taskId}`, { origin })).status, 403);
    assert.equal((await send('GET', `/api/tasks/${taskId}`)).status, 200, 'task still there');
  });

  it('GET stays open (reads are guarded by Host and the missing CORS headers)', async () => {
    assert.equal((await send('GET', '/api/state', { origin: `http://localhost:${port + 1}` })).status, 200);
  });

  it('writeAllowed matches only the exact origin', () => {
    assert.equal(writeAllowed({ origin: `http://localhost:${port}`, 'x-aga': '1' }, port), true);
    assert.equal(writeAllowed({ origin: `http://localhost:${port}/`, 'x-aga': '1' }, port), false);
    assert.equal(writeAllowed({ origin: `http://localhost:${port}0`, 'x-aga': '1' }, port), false);
    assert.equal(writeAllowed({ origin: `https://localhost:${port}`, 'x-aga': '1' }, port), false);
    assert.equal(writeAllowed({ origin: `http://localhost:${port}`, 'x-aga': 'yes' }, port), false);
    assert.equal(writeAllowed({ 'x-aga': '1' }, port), true);
    assert.equal(writeAllowed({}, port), false);
  });
});

describe('request body caps', () => {
  it('rejects JSON bodies over the cap, with or without content-length', async () => {
    const big = JSON.stringify({ maxLoops: 3, pad: 'x'.repeat(MAX_JSON_BODY) });
    const r = await send('PUT', '/api/settings', { origin, aga: true, type: 'application/json', body: big });
    assert.equal(r.status, 413);
    assert.equal(r.body.error, 'too-large');
    const c = await send('PUT', '/api/settings', { origin, aga: true, type: 'application/json', body: big, chunked: true });
    assert.equal(c.status, 413);
    assert.notEqual((await send('GET', '/api/state')).body.settings.maxLoops, 3);
  });

  it('bad JSON is a 400, not a 500', async () => {
    assert.equal((await send('PUT', '/api/settings', { origin, aga: true, type: 'application/json', body: '{nope' })).status, 400);
  });

  it('lets attachments go past the JSON cap up to their own cap', async () => {
    const ok = await send('POST', `/api/tasks/${taskId}/attachments?name=big.bin`, { origin, aga: true, type: 'application/octet-stream', body: Buffer.alloc(MAX_JSON_BODY + 1024, 1) });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.size, MAX_JSON_BODY + 1024);
    const tooBig = await send('POST', `/api/tasks/${taskId}/attachments?name=huge.bin`, { origin, aga: true, type: 'application/octet-stream', body: Buffer.alloc(MAX_ATTACHMENT + 1) });
    assert.equal(tooBig.status, 413);
    assert.equal(tooBig.body.error, 'too-large');
  });
});
