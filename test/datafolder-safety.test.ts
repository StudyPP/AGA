import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, renameSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { tempDir } from './helpers.ts';
import {
  cleanupOld, defaultDataDir, makePrivate, posixUnsafe, readPointer, resolveDataHome, runChange, takeLock, useDefaultFolder, writePointer,
  type PendingChange, type PrivacyFs,
} from '../server/datahome.ts';
import { checkTarget, dismissError, type CheckCtx, type CheckFs } from '../server/datafolder.ts';
import { win32 } from 'node:path';

// 数据位置的安全问题（审查发现的）：每条一个复现。都在临时目录里，假的用户目录，不碰真的 ~/.aga
const env = {};
const STATE = JSON.stringify({ version: 1, settings: { lang: 'zh' }, tasks: [{ id: 't1' }] });
const posix = process.platform !== 'win32';
const notRoot = posix && process.getuid?.() !== 0;

function world() {
  const home = tempDir('aga-dsf-home-');
  const from = defaultDataDir(home);
  mkdirSync(join(from, 'history'), { recursive: true });
  writeFileSync(join(from, 'state.json'), STATE);
  writeFileSync(join(from, 'history', 't1.json'), '[1]');
  return { home, from, to: join(tempDir('aga-dsf-to-'), 'AGA') };
}
const request = (home: string, c: Partial<PendingChange> & { from: string; to: string }) =>
  writePointer(home, { ...(readPointer(home) ?? { v: 1 }), change: { id: 'abc123', mode: 'move', step: 'requested', at: 1, ...c } });
const code = (r: Awaited<ReturnType<typeof runChange>>) => (r.status === 'failed' ? r.code : r.status);

describe('DS2: the old copy is only removed once the new data was really read', () => {
  it('keeps everything while the new state.json is unreadable, and keeps state.json.moved for one more good start', async () => {
    const { home, from, to } = world();
    request(home, { from, to });
    assert.equal(code(await runChange({ env, home })), 'done');
    // 第一次启动时新位置的数据没读到：一样都不删
    await cleanupOld({ env, home, dir: to, stateOk: false });
    assert.deepEqual(readdirSync(from).sort(), ['README.txt', 'history', 'location.json', 'state.json.moved']);
    // 读到了，但盘上的文件坏了（比如断电后没写完）：也不删
    writeFileSync(join(to, 'state.json'), STATE.slice(0, 20));
    await cleanupOld({ env, home, dir: to, stateOk: true });
    assert.ok(existsSync(join(from, 'history')) && existsSync(join(from, 'state.json.moved')));
    writeFileSync(join(to, 'state.json'), STATE);
    await cleanupOld({ env, home, dir: to, stateOk: true });
    assert.deepEqual(readdirSync(from).sort(), ['README.txt', 'location.json', 'state.json.moved'], 'the last good copy stays one more start');
    await cleanupOld({ env, home, dir: to, stateOk: true });
    assert.deepEqual(readdirSync(from).sort(), ['README.txt', 'location.json']);
  });
});

describe('DS3: a fresh start in the default folder can’t take over the moved data’s worktrees', () => {
  it('“use default folder” forgets movedFrom but remembers where the data is', async () => {
    const { home, from, to } = world();
    request(home, { from, to });
    await runChange({ env, home });
    assert.equal(readPointer(home)!.movedFrom, from);
    useDefaultFolder(home);
    const p = readPointer(home)!;
    assert.deepEqual([p.dir, p.movedFrom, p.lastError?.code, p.lastError?.to], [undefined, undefined, 'missing', to]);
    // 用户点“知道了”：不删这条记录（盘连回来后还能换回去），只记看过了
    dismissError(home);
    assert.deepEqual([readPointer(home)!.lastError?.seen, readPointer(home)!.lastError?.to], [true, to]);
  });

  it('a damaged location.json with only move leftovers in the default folder asks instead of starting empty', () => {
    const { home, from, to } = world();
    mkdirSync(to, { recursive: true });
    writePointer(home, { v: 1, dir: to });
    // 搬家后旧位置只剩说明、指向和 state.json.moved；然后 location.json 坏了
    renameSync(join(from, 'state.json'), join(from, 'state.json.moved'));
    writeFileSync(join(from, 'location.json'), '{ not json');
    const h = resolveDataHome({ env, home });
    assert.deepEqual([h.missing, h.why, h.lost], [true, 'broken', to]);
    // 用默认位置：坏掉的 location.json 先另存一份
    useDefaultFolder(home, 'broken');
    assert.ok(readdirSync(from).some((n) => n.startsWith('location.json.broken-')));
    assert.equal(readPointer(home)!.lastError?.to, to);
  });
});

describe('DS4: a target reached through a link into the current folder', () => {
  it('is refused by the check and by the move (no copy into itself)', { skip: !posix }, async () => {
    const { home, from } = world();
    const other = tempDir('aga-dsf-other-');
    symlinkSync(from, join(other, 'link'));
    const target = join(other, 'link', 'Moved');
    const c: CheckCtx = { platform: 'linux', current: from, defaultDir: from, home, projects: [], worktreeRoots: [], tmpdirs: [] };
    const r = await checkTarget(target, c);
    assert.equal(r.ok ? 'ok' : r.error, 'inside-current');
    request(home, { from, to: target, kind: 'new' });
    assert.equal(code(await runChange({ env, home })), 'inside-current');
    assert.ok(!existsSync(join(from, 'Moved')), 'nothing was created inside the current folder');
  });
});

describe('DS5: one move at a time', () => {
  it('a second runner (another AGA) waits; a stale lock from a dead process is taken over', async () => {
    const { home, from, to } = world();
    request(home, { from, to });
    const unlock = takeLock(home)!;
    assert.ok(unlock);
    assert.equal(takeLock(home), null, 'not re-entrant');
    assert.equal(code(await runChange({ env, home })), 'locked');
    assert.ok(!existsSync(to));
    unlock();
    // 另一个进程拿着、还活着：等；死了：接手
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
    const lock = join(defaultDataDir(home), 'location.lock');
    const { hostname } = await import('node:os');
    writeFileSync(lock, JSON.stringify({ pid: child.pid, host: hostname(), platform: process.platform, at: Date.now() }));
    assert.equal(code(await runChange({ env, home })), 'locked');
    child.kill();
    await new Promise((r) => child.once('exit', r));
    assert.equal(code(await runChange({ env, home })), 'done');
    assert.ok(!existsSync(lock));
  });

  it('a failed copy never leaves a state.json behind in the target', async () => {
    const { home, from, to } = world();
    request(home, { from, to });
    // state.json 复制完之后核对失败（来源被改了）
    const r = await runChange({ env, home, hooks: { after: (p) => { if (p === 'copied') writeFileSync(join(from, 'history', 't1.json'), '[1,2]'); } } });
    assert.equal(code(r), 'verify');
    assert.ok(!existsSync(join(to, 'state.json')));
  });
});

describe('DS6: the old state.json could not be renamed after the commit', () => {
  it('cleanup waits for the rename instead of giving up, and the UI can tell', { skip: !notRoot }, async () => {
    const { home, from, to } = world();
    request(home, { from, to });
    const r = await runChange({ env, home, hooks: { after: (p) => { if (p === 'committed') chmodSync(from, 0o555); } } });
    chmodSync(from, 0o755);
    assert.equal(code(r), 'done');
    assert.equal(readPointer(home)!.change?.step, 'committed', 'the finish step is retried next start');
    await cleanupOld({ env, home, dir: to, stateOk: true });
    assert.ok(readPointer(home)!.cleanup, 'not dropped');
    assert.ok(existsSync(join(from, 'history')));
    // 下次启动：收尾做完，清理照常
    assert.equal(code(await runChange({ env, home })), 'done');
    assert.ok(existsSync(join(from, 'state.json.moved')));
    await cleanupOld({ env, home, dir: to, stateOk: true });
    await cleanupOld({ env, home, dir: to, stateOk: true });
    assert.deepEqual(readdirSync(from).sort(), ['README.txt', 'location.json']);
  });

  it('an old state.json that someone wrote to again is left alone', async () => {
    const { home, from, to } = world();
    request(home, { from, to });
    await runChange({ env, home });
    writeFileSync(join(from, 'state.json'), JSON.stringify({ version: 1, settings: {}, tasks: [{ id: 'new' }] }));
    await cleanupOld({ env, home, dir: to, stateOk: true });
    assert.equal(readPointer(home)!.cleanup, undefined);
    assert.ok(existsSync(join(from, 'history')) && existsSync(join(from, 'state.json')));
  });
});

describe('SEC-1: the data folder is private', () => {
  it('a new target is created 0700; an existing empty one is tightened to 0700', { skip: !notRoot }, async () => {
    const { home, from, to } = world();
    request(home, { from, to, kind: 'new' });
    assert.equal(code(await runChange({ env, home })), 'done');
    assert.equal(statSync(to).mode & 0o777, 0o700);
    const w2 = world();
    mkdirSync(w2.to, { recursive: true });
    chmodSync(w2.to, 0o775);
    request(w2.home, { from: w2.from, to: w2.to, kind: 'empty' });
    assert.equal(code(await runChange({ env, home: w2.home })), 'done');
    assert.equal(statSync(w2.to).mode & 0o777, 0o700);
  });

  it('refuses folders other users can change (POSIX rules)', () => {
    const me = 1000;
    const st = (uid: number, mode: number, link = false) => ({ uid, mode, isDirectory: () => !link, isSymbolicLink: () => link });
    const fsOf = (m: Record<string, ReturnType<typeof st>>): PrivacyFs => ({
      stat: (p) => { const s = m[p]; if (!s) throw Object.assign(new Error('x'), { code: 'ENOENT' }); return s; },
      lstat: (p) => { const s = m[p]; if (!s) throw Object.assign(new Error('x'), { code: 'ENOENT' }); return s; },
    });
    const base = { '/': st(0, 0o755), '/home': st(0, 0o755), '/home/me': st(me, 0o750) };
    const check = (m: Record<string, ReturnType<typeof st>>, dir: string, o: { exists: boolean; kind?: 'new' | 'empty' | 'aga' }) => posixUnsafe(dir, { ...o, fs: fsOf(m), uid: me });
    assert.equal(check(base, '/home/me/AGA', { exists: false }), null);
    // 上一级别人能写、又没有粘滞位
    assert.equal(check({ ...base, '/srv': st(0, 0o777) }, '/srv/AGA', { exists: false }), 'shared');
    // 有粘滞位（像 /tmp）：别人换不掉我们自己建的文件夹
    assert.equal(check({ ...base, '/scratch': st(0, 0o1777) }, '/scratch/AGA', { exists: false }), null);
    // 上一级是别的用户的
    assert.equal(check({ ...base, '/home/eve': st(1001, 0o755) }, '/home/eve/AGA', { exists: false }), 'shared');
    // 已经有的文件夹是别人的
    assert.equal(check({ ...base, '/home/me/AGA': st(1001, 0o700) }, '/home/me/AGA', { exists: true, kind: 'empty' }), 'shared');
    // 改用：别人能写的、state.json 组里能写的
    assert.equal(check({ ...base, '/home/me/AGA': st(me, 0o757) }, '/home/me/AGA', { exists: true, kind: 'aga' }), 'shared');
    assert.equal(check({ ...base, '/home/me/AGA': st(me, 0o700), '/home/me/AGA/state.json': st(me, 0o660) }, '/home/me/AGA', { exists: true, kind: 'aga' }), 'shared');
    assert.equal(check({ ...base, '/home/me/AGA': st(me, 0o700), '/home/me/AGA/state.json': st(me, 0o600) }, '/home/me/AGA', { exists: true, kind: 'aga' }), null);
    // 链接
    assert.equal(check({ ...base, '/home/me/AGA': st(me, 0o777, true) }, '/home/me/AGA', { exists: true, kind: 'empty' }), 'changed');
    // 没有权限的盘（exFAT U 盘挂在自己名下，什么都是 777）：设不了，照常用
    assert.equal(check({ ...base, '/media': st(0, 0o755), '/media/usb': st(me, 0o777), '/media/usb/AGA': st(me, 0o777) }, '/media/usb/AGA', { exists: true, kind: 'aga' }), null);
  });

  it('Windows: strips inherited access with icacls; takes over an existing folder first; refuses on NTFS when it can’t', () => {
    const calls: string[][] = [];
    const run = (fmt: string, fail = false) => (exe: string, args: string[]) => {
      calls.push([exe.replace(/^.*[\\/]/, ''), ...args]);
      if (/whoami/i.test(exe)) return '"pc\\me","S-1-5-21-1-2-3-1001"\r\n';
      if (/powershell/i.test(exe)) return `${fmt}\r\n`;
      if (fail) throw new Error('Access is denied.');
      return 'processed';
    };
    makePrivate('D:\\AGA', { existing: false, host: 'win', run: run('NTFS') });
    assert.deepEqual(calls.map((c) => c.join(' ')), [
      'whoami.exe /user /fo csv /nh',
      'icacls.exe D:\\AGA /inheritance:r /grant:r *S-1-5-18:(OI)(CI)F *S-1-5-32-544:(OI)(CI)F *S-1-5-21-1-2-3-1001:(OI)(CI)F',
    ]);
    calls.length = 0;
    makePrivate('C:\\AGA', { existing: true, host: 'win', run: run('NTFS') });
    assert.deepEqual(calls.map((c) => c.slice(0, 3).join(' ')), [
      'whoami.exe /user /fo', 'icacls.exe C:\\AGA /grant', 'icacls.exe C:\\AGA /setowner', 'icacls.exe C:\\AGA /reset', 'icacls.exe C:\\AGA /inheritance:r',
    ]);
    // 拿不到所有权：所有者已经是自己就照常，是别人就不搬
    const owner = (who: string) => (exe: string, args: string[]) => {
      if (args.includes('/setowner')) throw new Error('Access is denied.');
      if (/powershell/i.test(exe)) return args.join(' ').includes('GetOwner') ? `${who}\r\n` : 'NTFS\r\n';
      return run('NTFS')(exe, args);
    };
    assert.doesNotThrow(() => makePrivate('D:\\Mine', { existing: true, host: 'win', run: owner('S-1-5-21-1-2-3-1001') }));
    assert.throws(() => makePrivate('C:\\AGA', { existing: true, host: 'win', run: owner('S-1-5-21-9-9-9-1002') }), (e: any) => e.code === 'shared');
    // 设不了：NTFS 上不搬；U 盘（exFAT）本来就没有权限，照常
    assert.throws(() => makePrivate('C:\\AGA', { existing: true, host: 'win', run: run('NTFS', true) }), (e: any) => e.code === 'shared');
    assert.doesNotThrow(() => makePrivate('E:\\AGA', { existing: false, host: 'win', run: run('exFAT', true) }));
    // WSL 里的 Windows 盘：换成 Windows 路径；失败只是警告
    calls.length = 0;
    makePrivate('/mnt/d/AGA', { existing: false, host: 'wsl', run: run('NTFS') });
    assert.equal(calls[1][1], 'D:\\AGA');
    assert.doesNotThrow(() => makePrivate('/mnt/d/AGA', { existing: false, host: 'wsl', run: run('NTFS', true) }));
  });
});

describe('SEC-2: nothing is trusted between the request and the restart', () => {
  it('a target swapped for a link is refused, and nothing is copied there', { skip: !posix }, async () => {
    const { home, from, to } = world();
    const elsewhere = tempDir('aga-dsf-evil-');
    request(home, { from, to, kind: 'new' });
    symlinkSync(elsewhere, to);
    assert.equal(code(await runChange({ env, home })), 'changed');
    assert.deepEqual(readdirSync(elsewhere), []);
    assert.equal(resolveDataHome({ env, home }).dir, from);
  });

  it('a target someone else created after a “new” request is refused', async () => {
    const { home, from, to } = world();
    request(home, { from, to, kind: 'new' });
    mkdirSync(to);
    assert.equal(code(await runChange({ env, home })), 'changed');
    assert.deepEqual(readdirSync(to), []);
  });

  it('a committed folder that became a link is not opened at startup', { skip: !posix }, () => {
    const { home } = world();
    const real = tempDir('aga-dsf-real-');
    writeFileSync(join(real, 'state.json'), STATE);
    const link = join(tempDir('aga-dsf-l-'), 'AGA');
    symlinkSync(real, link);
    writePointer(home, { v: 1, dir: link });
    const h = resolveDataHome({ env, home });
    assert.deepEqual([h.missing, h.why], [true, 'unsafe']);
  });

  it('a target that is not an absolute path is never committed', async () => {
    const { home, from } = world();
    request(home, { from, to: 'D:' });
    assert.equal(code(await runChange({ env, home })), 'not-absolute');
    assert.equal(readPointer(home)!.dir, undefined);
  });

  it('records the failed mode so the UI can say “couldn’t switch”', async () => {
    const { home, from } = world();
    const other = tempDir('aga-dsf-sw-');
    writeFileSync(join(other, 'state.json'), '{"hello":1}');
    request(home, { from, to: other, mode: 'switch', kind: 'aga' });
    await runChange({ env, home });
    assert.deepEqual([readPointer(home)!.lastError?.code, readPointer(home)!.lastError?.mode], ['bad-data', 'switch']);
  });
});

describe('checking a folder (drive roots, typing)', () => {
  /** 假的 Windows 文件系统：dirs 里的文件夹存在；记下所有写操作 */
  const winFs = (dirs: Record<string, string[]>, writes: string[]): CheckFs => {
    const norm = (p: string) => win32.resolve(p).toLowerCase().replace(/\\+$/, '');
    const key = (p: string) => Object.keys(dirs).find((k) => norm(k) === norm(p));
    return {
      existsSync: (p) => !!key(p),
      statSync: (p) => { if (!key(p)) throw Object.assign(new Error('x'), { code: 'ENOENT' }); return { isDirectory: () => true, mtimeMs: 0 }; },
      readdirSync: (p) => dirs[key(p)!], readFileSync: () => '', realpathSync: (p) => p,
      mkdirSync: (p) => { writes.push(`mkdir ${p}`); }, writeFileSync: (p) => { writes.push(`write ${p}`); }, renameSync: () => {}, rmSync: () => {},
      rmdirSync: () => {}, openSync: () => 1, closeSync: () => {}, accessSync: () => {},
    };
  };
  const ctx = (fs: CheckFs): CheckCtx => ({ platform: 'windows', current: 'C:\\Users\\Me\\.aga', defaultDir: 'C:\\Users\\Me\\.aga', home: 'C:\\Users\\Me', projects: [], worktreeRoots: [], tmpdirs: [], fs });

  it('a drive root keeps its backslash and is refused with the AGA folder as the suggestion', async () => {
    const writes: string[] = [];
    for (const input of ['D:\\', 'D:/']) {
      const r = await checkTarget(input, ctx(winFs({ 'D:\\': [] }, writes)));
      assert.deepEqual(r, { ok: false, error: 'root', path: 'D:\\', suggest: 'D:\\AGA' });
    }
  });

  it('typing never creates folders or files; only the final check writes', async () => {
    const writes: string[] = [];
    const fs = winFs({ 'D:\\': ['x'], 'D:\\Projects': ['a'], 'E:\\Data': ['a.txt'], 'E:\\': ['Data'] }, writes);
    assert.equal((await checkTarget('D:\\Projects\\AGA-da', ctx(fs))).ok, true);
    assert.equal((await checkTarget('E:\\Data', ctx(fs))).ok, false);
    assert.equal(writes.length, 0);
    await checkTarget('D:\\Projects\\AGA-data', ctx(fs), 0, { final: true });
    assert.ok(writes.some((w) => w.startsWith('mkdir D:\\Projects\\AGA-data')));
  });
});
