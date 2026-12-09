// 回复里提到的相对路径：POST /api/tasks/:id/paths 只认任务文件夹里的文件（解开链接后），有上限，独立副本任务查副本
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { makeRepo, tempDir } from './helpers.ts';

const home = tempDir('aga-fl-home-');
process.env.HOME = home;
process.env.XDG_CONFIG_HOME = join(home, '.config');
process.env.GIT_CONFIG_NOSYSTEM = '1';
// 数据目录在 store 模块加载时确定：先设好环境变量再导入
process.env.AGA_HOME = tempDir('aga-fl-data-');
const { startServer } = await import('../server/app.ts');
const { existingFiles, lookupRel, MAX_PATH_LOOKUP } = await import('../server/files.ts');
const { existingFilesScript, parseExistingFiles } = await import('../server/ssh.ts');
const { projectExistingFiles, wslExistingFiles } = await import('../server/projfs.ts');

let handle: Awaited<ReturnType<typeof startServer>>;
let port = 0;
let origin = '';
let token = '';

before(async () => {
  handle = await startServer({ port: 0, webDir: tempDir('aga-fl-web-') });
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
        ...(method !== 'GET' && !o.noAga ? { 'x-aga': '1' } : {}),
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
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.id as string;
};
const lookup = (id: string, paths: unknown[], o: { origin?: string; noAga?: boolean } = { origin }) => call('POST', `/api/tasks/${id}/paths`, { ...o, body: { paths } });

/** 一个大项目：400 个文件排在前面，要找的文件排在后面（不在前 300 个的列表里） */
function bigProject(): string {
  const dir = tempDir('aga-fl-proj-');
  for (let i = 0; i < 400; i++) {
    const d = join(dir, 'a', `d${String(i % 20).padStart(2, '0')}`);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, `f${i}.txt`), 'x');
  }
  for (const p of ['output/slides/speech_draft.md', 'zz/output/slides/speech_draft.md', 'my docs/notes v2.md']) {
    mkdirSync(join(dir, p, '..'), { recursive: true });
    writeFileSync(join(dir, p), '# draft\n');
  }
  return dir;
}

describe('path lookup route', () => {
  it('finds files the 300-file list misses, in any spelling the agent used', async () => {
    const dir = bigProject();
    const id = await newTask(dir);
    const list = await call('GET', `/api/tasks/${id}/files?q=`);
    assert.equal(list.body.length, 300);
    assert.ok(!list.body.some((f: any) => f.path === 'output/slides/speech_draft.md'), 'not in the short list');
    const r = await lookup(id, ['output/slides/speech_draft.md', './zz/output/slides/speech_draft.md', 'output\\slides\\speech_draft.md', 'output//slides/./speech_draft.md', 'my docs/notes v2.md']);
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.paths, ['output/slides/speech_draft.md', 'zz/output/slides/speech_draft.md', 'output/slides/speech_draft.md', 'output/slides/speech_draft.md', 'my docs/notes v2.md']);
  });

  it('answers null for folders, missing files, escapes, absolute paths and junk', async () => {
    const dir = bigProject();
    const outside = tempDir('aga-fl-out-');
    writeFileSync(join(outside, 'secret.md'), 'secret');
    const id = await newTask(dir);
    const r = await lookup(id, [
      'output/slides', 'output', 'nope.md', '../secret.md', 'output/../../secret.md', join(outside, 'secret.md'), join(dir, 'output/slides/speech_draft.md'),
      '/etc/passwd', 'C:/Windows/win.ini', 'a\0b.md', 'a\nb.md', 'x'.repeat(401), '', '.', 42, null, { p: 1 },
    ]);
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.paths, Array(17).fill(null));
  });

  it('does not follow links out of the folder, but does follow links inside it', { skip: process.platform === 'win32' }, async () => {
    const dir = bigProject();
    const outside = tempDir('aga-fl-out-');
    writeFileSync(join(outside, 'secret.md'), 'secret');
    symlinkSync(join(outside, 'secret.md'), join(dir, 'leak.md'));
    symlinkSync(outside, join(dir, 'leakdir'));
    symlinkSync(join(dir, 'output/slides/speech_draft.md'), join(dir, 'draft-link.md'));
    const id = await newTask(dir);
    const r = await lookup(id, ['leak.md', 'leakdir/secret.md', 'draft-link.md']);
    assert.deepEqual(r.body.paths, [null, null, 'draft-link.md']);
  });

  it('caps the request and keeps the write guards', async () => {
    const id = await newTask(bigProject());
    assert.equal((await lookup(id, Array(MAX_PATH_LOOKUP).fill('nope.md'))).status, 200);
    assert.deepEqual([(await lookup(id, Array(MAX_PATH_LOOKUP + 1).fill('nope.md'))).status], [400]);
    assert.equal((await call('POST', `/api/tasks/${id}/paths`, { origin, body: { paths: 'output/slides/speech_draft.md' } })).status, 400);
    assert.equal((await call('POST', `/api/tasks/${id}/paths`, { origin, body: {} })).status, 400);
    assert.equal((await lookup('no-such-task', ['a.md'])).status, 404);
    assert.equal((await lookup(id, ['a.md'], { origin, noAga: true })).status, 403, 'no x-aga');
    assert.equal((await lookup(id, ['a.md'], { origin: 'http://evil.test' })).status, 403, 'another site');
    assert.equal((await lookup(id, ['a.md'], { origin: `http://localhost:${port + 1}` })).status, 403, 'another local port');
    assert.equal((await call('GET', `/api/tasks/${id}/paths?p=a.md`)).status, 404, 'no GET form');
  });

  it('worktree tasks look in their worktree', async () => {
    const repo = makeRepo({ 'committed.md': 'c\n' });
    writeFileSync(join(repo, 'only-in-project.md'), 'p\n');
    const r = await call('POST', '/api/tasks', { origin, token, body: { path: repo, worktree: { carry: false }, hint: 'links' } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const wt = r.body.worktree.dir as string;
    mkdirSync(join(wt, 'output/slides'), { recursive: true });
    writeFileSync(join(wt, 'output/slides/speech_draft.md'), 'w\n');
    const res = await lookup(r.body.id, ['output/slides/speech_draft.md', 'committed.md', 'only-in-project.md']);
    assert.deepEqual(res.body.paths, ['output/slides/speech_draft.md', 'committed.md', null]);
  });

  it('a project folder that went away answers null, not an error', async () => {
    const dir = tempDir('aga-fl-gone-');
    const id = await newTask(dir);
    execFileSync('rm', ['-rf', dir]);
    const r = await lookup(id, ['a.md']);
    assert.deepEqual([r.status, r.body.paths], [200, [null]]);
  });
});

describe('path lookup helpers', () => {
  it('normalises relative paths and refuses the rest', () => {
    assert.equal(lookupRel('./a//b/./c.md'), 'a/b/c.md');
    assert.equal(lookupRel('a\\b.md'), 'a/b.md');
    for (const bad of ['/a', '\\\\host\\share\\a', 'C:a', 'c:/a', '..', 'a/../b', '', 'x'.repeat(401), 'a\0', 'a\rb', 1, undefined]) assert.equal(lookupRel(bad), null, String(bad));
  });

  it('the remote script gives the same answers as the local check (run here with bash)', { skip: process.platform === 'win32' }, async () => {
    const dir = bigProject();
    const outside = tempDir('aga-fl-out-');
    writeFileSync(join(outside, 'secret.md'), 'secret');
    symlinkSync(join(outside, 'secret.md'), join(dir, 'leak.md'));
    symlinkSync(join(dir, 'output/slides/speech_draft.md'), join(dir, 'draft-link.md'));
    const rels = ['output/slides/speech_draft.md', 'output/slides', 'nope.md', 'leak.md', 'draft-link.md', "it's here.md", 'my docs/notes v2.md'];
    writeFileSync(join(dir, "it's here.md"), 'q');
    const out = execFileSync('bash', ['-c', existingFilesScript(dir, rels)], { encoding: 'utf8' });
    const remote = parseExistingFiles(out, rels.length);
    assert.deepEqual(remote, [true, false, false, false, true, true, true]);
    assert.deepEqual((await existingFiles(dir, rels)).map(Boolean), remote);
    assert.deepEqual(parseExistingFiles('0\nnoise\n9\n', 2), [true, false]);
  });

  it('local checks run asynchronously (a slow 9P folder doesn’t stall the server) and a missing root is all null', async () => {
    const dir = bigProject();
    let ticked = false;
    setImmediate(() => { ticked = true; });
    const p = existingFiles(dir, ['output/slides/speech_draft.md']);
    assert.equal(ticked, false);
    assert.deepEqual(await p, ['output/slides/speech_draft.md']);
    assert.equal(ticked, true, 'the event loop ran while checking');
    assert.deepEqual(await existingFiles(join(dir, 'gone'), ['a.md', 'b.md']), [null, null]);
  });

  it('a WSL project seen from outside its distro is checked inside the distro in one call, not over \\\\wsl.localhost', { skip: process.platform === 'win32' }, async () => {
    const dir = bigProject();
    const calls: { cmd: string; args: string[] }[] = [];
    // 假的 wsl.exe：把脚本交给本机的 sh 跑（脚本里自己 cd 到项目）
    const run = async (cmd: string, args: string[]) => {
      calls.push({ cmd, args });
      return execFileSync('sh', ['-c', args[args.length - 1]], { encoding: 'utf8' });
    };
    const env = { kind: 'wsl' as const, distro: 'NotThisDistro', path: dir };
    const r = await projectExistingFiles(`\\\\wsl.localhost\\NotThisDistro${dir.replace(/\//g, '\\')}`, ['./output/slides/speech_draft.md', '../x.md', 'nope.md', 'output'], env, run);
    assert.deepEqual(r, ['output/slides/speech_draft.md', null, null, null]);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].cmd, 'wsl.exe');
    assert.deepEqual(calls[0].args.slice(0, 2), ['-d', 'NotThisDistro']);
    // 出错（wsl.exe 没了、超时）：全部当作没有
    assert.deepEqual(await wslExistingFiles(env, ['output/slides/speech_draft.md'], async () => { throw new Error('x'); }), [false]);
    assert.deepEqual(await wslExistingFiles(env, []), []);
  });
});
