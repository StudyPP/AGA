import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { tempDir } from './helpers.ts';
import { makeDocx, makeXlsx } from './officeFixtures.ts';

// Office 编辑插件的接口：开关、护栏（和文本文件的保存一样）、冲突、锁文件、备份、撤销、批注
// 注意：server/ 下的模块（office.ts → store.ts）一加载就定下数据目录，只能在设好 AGA_HOME 之后动态导入
const home = tempDir('aga-oe-app-');
process.env.AGA_HOME = home;
const { startServer } = await import('../server/app.ts');
const { cacheKey } = await import('../server/office.ts');
const { dataDir } = await import('../server/store.ts');
assert.equal(dataDir, home, 'tests must never use the real data folder');

let handle: Awaited<ReturnType<typeof startServer>>;
let port = 0;
let origin = '';
let proj = '';
let outside = '';
let taskId = '';
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

before(async () => {
  handle = await startServer({ port: 0, webDir: tempDir('aga-web-') });
  port = Number(new URL(handle.url).port);
  origin = `http://localhost:${port}`;
  proj = tempDir('aga-oe-proj-');
  outside = tempDir('aga-oe-out-');
  writeFileSync(join(proj, 'a.docx'), await makeDocx());
  writeFileSync(join(proj, 'c.xlsx'), await makeXlsx());
  writeFileSync(join(proj, 'notes.txt'), 'hi');
  mkdirSync(join(proj, 'dir.docx'));
  writeFileSync(join(outside, 'x.docx'), await makeDocx());
  symlinkSync(join(outside, 'x.docx'), join(proj, 'link.docx'));
  const r = await call('POST', '/api/tasks', { origin, body: { path: proj } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  taskId = r.body.id;
});
after(() => {
  handle.close();
  for (const d of [home, proj, outside]) rmSync(d, { recursive: true, force: true });
});

function call(method: string, path: string, o: { origin?: string; body?: unknown; noAga?: boolean } = {}): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const data = o.body === undefined ? undefined : JSON.stringify(o.body);
    const req = request({
      host: '127.0.0.1', port, method, path,
      headers: {
        host: `localhost:${port}`,
        ...(o.origin ? { origin: o.origin } : {}),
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
const model = (path: string) => call('GET', `/api/tasks/${taskId}/office-model?path=${encodeURIComponent(path)}`);
const save = (body: unknown, o: { origin?: string; noAga?: boolean } = { origin }) => call('POST', `/api/tasks/${taskId}/office-edit`, { ...o, body });
const setPlugin = (v: boolean) => call('PUT', '/api/settings', { origin, body: { plugins: { officeEdit: v } } });
const P1 = { id: 'p1', old: 'Hello world and link & co', texts: ['Hello there'] };

describe('office edit routes', () => {
  it('are off by default: 403 plugin-off for the model, save and undo', async () => {
    assert.equal((await model('a.docx')).body.error, 'plugin-off');
    assert.equal((await save({ path: 'a.docx', base: 'x', edits: [P1] })).body.error, 'plugin-off');
    assert.equal((await call('POST', `/api/tasks/${taskId}/office-edit/undo`, { origin, body: {} })).body.error, 'plugin-off');
  });

  it('the setting only takes known plugin ids and booleans', async () => {
    await call('PUT', '/api/settings', { origin, body: { plugins: { officeEdit: 'yes', bogus: true } } });
    assert.deepEqual(handle.settings().plugins ?? {}, {});
    assert.equal((await setPlugin(true)).status, 200);
    assert.deepEqual(handle.settings().plugins, { officeEdit: true });
  });

  it('writes need x-aga and the exact origin', async () => {
    const m = await model('a.docx');
    assert.equal(m.status, 200);
    const body = { path: 'a.docx', base: m.body.base.sha256, edits: [P1] };
    assert.equal((await save(body, { origin, noAga: true })).status, 403);
    assert.equal((await save(body, { origin: 'http://localhost:1' })).status, 403);
    assert.equal((await save(body, { origin: 'http://evil.test' })).status, 403);
  });

  it('refuses paths outside the project, symlinks out, directories, other extensions', async () => {
    assert.equal((await model('../x.docx')).body.error, 'not-found');
    assert.equal((await model(join(outside, 'x.docx'))).body.error, 'outside-project');
    assert.equal((await model('link.docx')).body.error, 'outside-project');
    assert.equal((await model('dir.docx')).body.error, 'is-directory');
    assert.equal((await model('notes.txt')).body.error, 'not-editable');
    assert.equal((await save({ path: 'link.docx', base: 'x', edits: [P1] })).body.error, 'outside-project');
  });

  it('reports encrypted and damaged files', async () => {
    const cfb = Buffer.alloc(600); cfb.writeUInt32BE(0xd0cf11e0, 0); cfb.writeUInt32BE(0xa1b11ae1, 4);
    writeFileSync(join(proj, 'enc.docx'), cfb);
    writeFileSync(join(proj, 'bad.docx'), 'PK not really');
    assert.equal((await model('enc.docx')).body.error, 'encrypted');
    assert.equal((await model('bad.docx')).body.error, 'damaged');
  });

  it('saves: conflict on a stale base, mismatch on a stale old text; atomic write keeps the mode; backup and annotations', async () => {
    const full = join(proj, 'a.docx');
    chmodSync(full, 0o640);
    const orig = readFileSync(full);
    // 一条带 PDF 位置的批注
    const an = await call('POST', `/api/tasks/${taskId}/annotations`, { origin, body: { path: 'a.docx', page: 1, quote: 'Hello', comment: 'c', rects: [{ x: 0.1, y: 0.1, w: 0.2, h: 0.05 }] } });
    assert.equal(an.status, 200);
    const m = (await model('a.docx')).body;
    const stale = await save({ path: 'a.docx', base: 'f'.repeat(64), edits: [P1] });
    assert.equal(stale.status, 409, JSON.stringify(stale.body));
    const mm = await save({ path: 'a.docx', base: m.base.sha256, edits: [{ ...P1, old: 'nope' }] });
    assert.equal(mm.status, 409);
    assert.equal(mm.body.error, 'edit-mismatch');
    const locked = await save({ path: 'a.docx', base: m.base.sha256, edits: [{ id: 'p4', old: 'Tracked insert', texts: ['x'] }] });
    assert.equal(locked.status, 400);
    assert.equal(locked.body.reason, 'tracked');
    const r = await save({ path: 'a.docx', base: m.base.sha256, edits: [P1] });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const now = readFileSync(full);
    assert.equal(r.body.sha256, sha(now));
    assert.equal(statSync(full).mode & 0o777, 0o640);
    assert.ok(!readdirSync(proj).some((n) => n.endsWith('.tmp')));
    const bdir = join(home, 'backups', 'office');
    assert.deepEqual(readFileSync(join(bdir, r.body.backup)), orig);
    // 批注：PDF 上的位置去掉，引用和意见留着
    const task = await call('GET', `/api/tasks/${taskId}`);
    const a = task.body.annotations.find((x: any) => x.path === 'a.docx');
    assert.equal(a.rects, undefined);
    assert.equal(a.quote, 'Hello');
    assert.equal(a.page, 1);
    // 撤销：文件又被改过时不行；没改过时恢复原字节
    const undo = (b: unknown) => call('POST', `/api/tasks/${taskId}/office-edit/undo`, { origin, body: b });
    assert.equal((await undo({ path: 'a.docx', backup: r.body.backup, sha256: 'x' })).status, 404);
    const u = await undo({ path: 'a.docx', backup: r.body.backup, sha256: r.body.sha256 });
    assert.equal(u.status, 200, JSON.stringify(u.body));
    assert.deepEqual(readFileSync(full), orig);
    assert.equal((await undo({ path: 'a.docx', backup: r.body.backup, sha256: r.body.sha256 })).status, 409);
  });

  it('refuses to save while Office or LibreOffice has the file open, unless told to', async () => {
    const m = (await model('a.docx')).body;
    for (const lock of ['~$a.docx', '.~lock.a.docx#']) {
      writeFileSync(join(proj, lock), 'x');
      const mm = (await model('a.docx')).body;
      assert.equal(mm.openIn, lock.startsWith('~') ? 'word' : 'libreoffice');
      const r = await save({ path: 'a.docx', base: m.base.sha256, edits: [P1] });
      assert.equal(r.status, 423);
      assert.equal(r.body.error, 'open-in-office');
      rmSync(join(proj, lock));
    }
    writeFileSync(join(proj, '~$a.docx'), 'x');
    const r = await save({ path: 'a.docx', base: m.base.sha256, edits: [P1], ignoreLock: true });
    assert.equal(r.status, 200);
    rmSync(join(proj, '~$a.docx'));
  });

  it('serialises two saves of the same file (the second sees the new content)', async () => {
    const m = (await model('c.xlsx')).body;
    const e = [{ sheet: 0, ref: 'B2', old: '3', input: '5' }];
    const [a, b] = await Promise.all([save({ path: 'c.xlsx', base: m.base.sha256, edits: e }), save({ path: 'c.xlsx', base: m.base.sha256, edits: e })]);
    assert.deepEqual([a.status, b.status].sort(), [200, 409]);
    assert.deepEqual(a.status === 200 ? a.body.warnings : b.body.warnings, ['recalc']);
  });

  it('keeps at most 20 backups per file', async () => {
    for (let i = 0; i < 22; i++) {
      const m = (await model('c.xlsx')).body;
      const r = await save({ path: 'c.xlsx', base: m.base.sha256, edits: [{ sheet: 0, ref: 'A2', old: m.model.sheet.cells.A2.edit, input: `v${i}` }] });
      assert.equal(r.status, 200, JSON.stringify(r.body));
    }
    const idx = JSON.parse(readFileSync(join(home, 'backups', 'office', 'index.json'), 'utf8'));
    assert.equal(idx.filter((e: any) => e.rel === 'c.xlsx').length, 20);
    const files = readdirSync(join(home, 'backups', 'office')).filter((n) => n.endsWith('c.xlsx'));
    assert.equal(files.length, 20);
  });

  it('caps the file size', async () => {
    const big = join(proj, 'big.xlsx');
    writeFileSync(big, Buffer.alloc(31 * 1024 * 1024, 1));
    assert.equal((await model('big.xlsx')).status, 413);
    rmSync(big);
  });

  it('is off again when the plugin is turned off', async () => {
    await setPlugin(false);
    assert.equal((await model('a.docx')).body.error, 'plugin-off');
    assert.ok(existsSync(join(proj, 'a.docx')));
  });
});

describe('office preview cache key', () => {
  it('changes when the inode changes even with the same size and mtime', () => {
    const st = { size: 10, mtimeMs: 1000 };
    assert.notEqual(cacheKey('/a', { ...st, ino: 1, ctimeMs: 5 }), cacheKey('/a', { ...st, ino: 2, ctimeMs: 5 }));
    assert.equal(cacheKey('/a', { ...st, ino: 1, ctimeMs: 5 }), cacheKey('/a', { ...st, ino: 1, ctimeMs: 5 }));
  });
});
