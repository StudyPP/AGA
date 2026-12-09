import assert from 'node:assert/strict';
import * as nodeFs from 'node:fs';
import { chmodSync, existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { tempDir } from './helpers.ts';
import { checkTarget, cleanInput, requestChange, cancelChange, dismissError, type CheckCtx, type CheckFs, type CheckResult } from '../server/datafolder.ts';
import { readPointer, writePointer } from '../server/datahome.ts';

// 都在临时目录里。临时目录本身在 os.tmpdir() 下面，所以 tmpdirs 传空的（另外单独测“临时文件夹”）
const base = tempDir('aga-df-');
const current = join(base, 'home', '.aga');
mkdirSync(current, { recursive: true });
writeFileSync(join(current, 'state.json'), JSON.stringify({ version: 1, settings: {}, tasks: [] }));

const ctx = (o: Partial<CheckCtx> = {}): CheckCtx => ({
  platform: 'linux', current, defaultDir: current, home: join(base, 'home'), projects: [], worktreeRoots: [join(current, 'worktrees')], tmpdirs: [], ...o,
});
const err = (r: CheckResult) => (r.ok ? `ok:${r.kind}` : r.error);
const dir = (name: string, files: Record<string, string> = {}) => {
  const d = join(base, name);
  mkdirSync(d, { recursive: true });
  for (const [f, body] of Object.entries(files)) writeFileSync(join(d, f), body);
  return d;
};
/** 什么都不存在的假文件系统（Windows 路径、/mnt/c 不碰真的磁盘） */
const nothing: CheckFs = {
  ...(nodeFs as unknown as CheckFs),
  existsSync: () => false,
  statSync: () => { throw Object.assign(new Error('nope'), { code: 'ENOENT' }); },
  realpathSync: (p) => p,
  mkdirSync: () => { throw new Error('must not write'); },
  writeFileSync: () => { throw new Error('must not write'); },
};

describe('checking a new data folder', () => {
  it('rejects bad input', async () => {
    assert.equal(err(await checkTarget('   ', ctx())), 'bad-request');
    assert.equal(err(await checkTarget(`/${'a'.repeat(500)}`, ctx())), 'too-long');
    assert.equal(err(await checkTarget('relative/dir', ctx())), 'not-absolute');
    assert.equal(err(await checkTarget('D:relative', ctx({ platform: 'windows', fs: nothing }))), 'not-absolute');
    assert.equal(err(await checkTarget('/abs/on/posix', ctx({ platform: 'windows', fs: nothing }))), 'not-absolute');
  });

  it('expands ~ and strips quotes; WSL maps C:\\ paths', async () => {
    assert.equal(cleanInput('"~/data"', { home: '/h', platform: 'linux' }), '/h/data');
    const toLocal = (p: string) => p.replace(/^([A-Za-z]):\\/, (_, d: string) => `/mnt/${d.toLowerCase()}/`).replace(/\\/g, '/');
    const r = await checkTarget('C:\\Users\\Me\\AGA', ctx({ platform: 'wsl', toLocal, fs: nothing }));
    assert.equal(err(r), 'no-parent');
    assert.equal(r.ok ? '' : r.path, '/mnt/c/Users/Me/AGA');
  });

  it('refuses WSL and network folders on Windows', async () => {
    const w = ctx({ platform: 'windows', fs: nothing, current: 'C:\\Users\\Me\\.aga', defaultDir: 'C:\\Users\\Me\\.aga', worktreeRoots: [] });
    assert.equal(err(await checkTarget('\\\\wsl.localhost\\Ubuntu\\home\\me\\aga', w)), 'wsl-path');
    assert.equal(err(await checkTarget('\\\\wsl$\\Ubuntu\\x', w)), 'wsl-path');
    assert.equal(err(await checkTarget('\\\\server\\share\\aga', w)), 'network');
    assert.equal(err(await checkTarget('C:\\Users\\Me\\.AGA\\', w)), 'same', 'case-insensitive on Windows');
    assert.equal(err(await checkTarget('c:\\users\\me\\.aga\\sub', w)), 'inside-current');
    assert.equal(err(await checkTarget('C:\\Users', w)), 'contains-current');
    assert.equal(err(await checkTarget('C:\\Program Files\\AGA\\data', { ...w, appDir: 'C:\\Program Files\\AGA' })), 'in-app');
    assert.equal(err(await checkTarget('D:\\AGA', w)), 'no-parent');
  });

  it('refuses WSL-only and temporary folders inside WSL', async () => {
    assert.equal(err(await checkTarget('/mnt/wsl/x', ctx({ platform: 'wsl', fs: nothing }))), 'temp');
    assert.equal(err(await checkTarget('/run/user/1000/aga', ctx({ platform: 'wsl', fs: nothing }))), 'temp');
  });

  it('knows where the data must not go', async () => {
    assert.equal(err(await checkTarget(current, ctx())), 'same');
    assert.equal(err(await checkTarget(join(current, 'sub'), ctx())), 'inside-current');
    assert.equal(err(await checkTarget(join(base, 'home'), ctx())), 'contains-current');
    const proj = dir('proj');
    assert.equal(err(await checkTarget(join(proj, 'aga-data'), ctx({ projects: [proj] }))), 'in-project');
    assert.equal(err(await checkTarget(proj, ctx({ projects: [proj] }))), 'in-project');
    const tmp = dir('fake-tmp');
    assert.equal(err(await checkTarget(join(tmp, 'aga'), ctx({ tmpdirs: [tmp] }))), 'temp');
    const app = dir('app');
    assert.equal(err(await checkTarget(join(app, 'data'), ctx({ appDir: app }))), 'in-app');
    assert.equal(err(await checkTarget(join(base, 'x', '.aga-worktrees'), ctx())), 'worktree-root');
    assert.equal(err(await checkTarget(join(base, 'missing-parent', 'aga'), ctx())), 'no-parent');
    writeFileSync(join(base, 'a-file'), 'x');
    assert.equal(err(await checkTarget(join(base, 'a-file'), ctx())), 'not-folder');
  });

  it('accepts a new folder without leaving it behind', async () => {
    const target = join(base, 'brand-new');
    const r = await checkTarget(target, ctx());
    assert.deepEqual([r.ok, r.ok && r.kind, r.ok && r.path], [true, 'new', target]);
    assert.ok(!existsSync(target), 'the write test cleans up');
  });

  it('treats system files as empty, and the default folder’s leftovers as empty', async () => {
    const d = dir('empty-ish', { 'desktop.ini': 'x', '.DS_Store': 'y' });
    assert.equal(err(await checkTarget(d, ctx())), 'ok:empty');
    assert.deepEqual(readdirSync(d).sort(), ['.DS_Store', 'desktop.ini']);
    const def = dir('def', { 'location.json': '{}', 'README.txt': 'r', 'state.json.moved': '{}' });
    mkdirSync(join(def, 'worktrees', 'r'), { recursive: true });
    assert.equal(err(await checkTarget(def, ctx({ defaultDir: def }))), 'ok:empty');
    assert.equal(err(await checkTarget(def, ctx())), 'not-empty', 'only the default folder may have those');
  });

  it('recognises an AGA folder (switch) and broken data', async () => {
    const aga = dir('other-aga', { 'state.json': JSON.stringify({ version: 1, settings: { projects: ['/a'] }, tasks: [{}, {}] }) });
    const r = await checkTarget(aga, ctx());
    assert.equal(err(r), 'ok:aga');
    assert.deepEqual(r.ok && r.info && [r.info.tasks, r.info.projects], [2, 1]);
    assert.equal(err(await checkTarget(aga, ctx({ inUse: () => true }))), 'in-use');
    assert.equal(err(await checkTarget(dir('bad-aga', { 'state.json': '{oops' }), ctx())), 'bad-data');
    assert.equal(err(await checkTarget(dir('other-app', { 'state.json': '{"version":2}' }), ctx())), 'bad-data');
  });

  it('suggests an AGA subfolder for a folder that has other files', async () => {
    const docs = dir('docs', { 'notes.txt': 'n' });
    const r = await checkTarget(docs, ctx());
    assert.equal(err(r), 'not-empty');
    assert.equal(!r.ok && r.suggest, join(docs, 'AGA'));
    // 搬走后留下的旧文件夹（只有 state.json.moved）也不能直接用
    assert.equal(err(await checkTarget(dir('old-home', { 'state.json.moved': '{}' }), ctx())), 'not-empty');
  });

  it('checks free space for a move', async () => {
    const target = dir('space-target');
    const tight: CheckFs = { ...(nodeFs as unknown as CheckFs), statfsSync: () => ({ bavail: 10, bsize: 1024 }) };
    const r = await checkTarget(target, ctx({ fs: tight, dataBytes: async () => 50 * 1024 * 1024 }));
    assert.equal(err(r), 'no-space');
    assert.ok(!r.ok && r.needBytes! > 50 * 1024 * 1024 && r.freeBytes === 10 * 1024);
    const ok = await checkTarget(target, ctx({ dataBytes: async () => 1000 }));
    assert.equal(err(ok), 'ok:empty');
    assert.ok(ok.ok && ok.needBytes! >= 20 * 1024 * 1024);
  });

  it('notices a folder it can’t write to', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
    const ro = dir('read-only');
    chmodSync(ro, 0o555);
    try { assert.equal(err(await checkTarget(ro, ctx())), 'not-writable'); } finally { chmodSync(ro, 0o755); }
  });
});

describe('requesting a change', () => {
  const setup = () => {
    const home = tempDir('aga-df-home-');
    const cur = join(home, '.aga');
    mkdirSync(cur, { recursive: true });
    writeFileSync(join(cur, 'state.json'), JSON.stringify({ version: 1, settings: {}, tasks: [] }));
    let saved = 0;
    let running = 0;
    const rctx = {
      home, env: {}, current: cur, running: () => running, saveNow: () => { saved++; }, inUse: () => false,
      check: (p: string) => checkTarget(p, ctx({ current: cur, defaultDir: cur, home })),
    };
    return { home, cur, rctx, saved: () => saved, setRunning: (n: number) => { running = n; } };
  };

  it('refuses under AGA_HOME, while tasks run, and while another change waits', async () => {
    const s = setup();
    const target = join(tempDir('aga-df-t-'), 'AGA');
    assert.deepEqual(await requestChange({ ...s.rctx, env: { AGA_HOME: s.cur } }, target), { status: 409, body: { error: 'env' } });
    s.setRunning(1);
    assert.deepEqual(await requestChange(s.rctx, target), { status: 409, body: { error: 'busy' } });
    s.setRunning(0);
    assert.equal((await requestChange(s.rctx, '')).status, 400);
    const bad = await requestChange(s.rctx, 'relative');
    assert.deepEqual([bad.status, bad.body.error], [400, 'not-absolute']);
    const ok = await requestChange(s.rctx, target);
    assert.deepEqual(ok, { status: 200, body: { mode: 'move', to: target } });
    assert.equal(s.saved(), 1, 'the state is written first');
    const c = readPointer(s.home)!.change!;
    assert.deepEqual([c.mode, c.from, c.to, c.step], ['move', s.cur, target, 'requested']);
    assert.deepEqual(await requestChange(s.rctx, target), { status: 409, body: { error: 'pending' } });
    // 还没开始：可以取消
    assert.equal(cancelChange(s.home).status, 200);
    assert.equal(readPointer(s.home)!.change, undefined);
  });

  it('switches when the folder already has AGA data; refuses when another AGA uses the current folder', async () => {
    const s = setup();
    const other = tempDir('aga-df-other-');
    writeFileSync(join(other, 'state.json'), JSON.stringify({ version: 1, settings: {}, tasks: [] }));
    const r = await requestChange(s.rctx, other);
    assert.deepEqual(r, { status: 200, body: { mode: 'switch', to: other } });
    cancelChange(s.home);
    const busy = await requestChange({ ...s.rctx, inUse: (d: string) => d === s.cur }, join(tempDir('aga-df-t-'), 'AGA'));
    assert.deepEqual(busy, { status: 409, body: { error: 'source-in-use' } });
  });

  it('can’t cancel a change that has started; dismisses the last error', () => {
    const s = setup();
    writePointer(s.home, { v: 1, change: { id: 'x1', mode: 'move', from: s.cur, to: '/x', step: 'copying', at: 1 }, lastError: { code: 'no-space', to: '/y', at: 1 } });
    assert.deepEqual(cancelChange(s.home), { status: 409, body: { error: 'started' } });
    dismissError(s.home);
    assert.equal(readPointer(s.home)!.lastError, undefined);
    assert.equal(readPointer(s.home)!.change?.step, 'copying');
  });
});
