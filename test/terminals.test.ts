import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { describe, it } from 'node:test';
import type { ShellKind } from '../shared/types.ts';
import type { ShellSpec } from '../server/shell.ts';
import { TermError, TerminalManager, projectTermKey, type ManagerDeps, type PtyLike, type TermSocket } from '../server/terminals.ts';
import { waitFor } from './helpers.ts';

/** 假的伪终端：记下写入、改大小、暂停、结束 */
class FakePty extends EventEmitter implements PtyLike {
  static seq = 100;
  pid = FakePty.seq++;
  process = 'bash';
  written: (string | Buffer)[] = [];
  sizes: [number, number][] = [];
  pauses = 0;
  resumes = 0;
  kills: (string | undefined)[] = [];
  /** 收到 SIGHUP 就退出 */
  diesOnHup = true;
  constructor(readonly file: string, readonly args: string[], readonly opts: any) { super(); }
  onData(cb: (d: string | Buffer) => void) { this.on('data', cb); return { dispose: () => this.off('data', cb) }; }
  onExit(cb: (e: { exitCode: number; signal?: number }) => void) { this.on('exit', cb); return { dispose: () => this.off('exit', cb) }; }
  write(d: string | Buffer) { this.written.push(d); }
  resize(c: number, r: number) { this.sizes.push([c, r]); }
  pause() { this.pauses++; }
  resume() { this.resumes++; }
  kill(sig?: string) {
    this.kills.push(sig);
    if (sig === 'SIGKILL' || (sig === 'SIGHUP' && this.diesOnHup) || sig === undefined) this.exit(0, sig === 'SIGKILL' ? 9 : 1);
  }
  out(s: string | Buffer) { this.emit('data', s); }
  exit(code: number, signal?: number) { this.emit('exit', { exitCode: code, signal }); }
}

/** 假的界面连接 */
class FakeSock implements TermSocket {
  frames: (Buffer | string)[] = [];
  bufferedAmount = 0;
  closed: [number, string | undefined] | null = null;
  send(d: Buffer | string) { this.frames.push(d); }
  close(code: number, reason?: string) { this.closed = [code, reason]; }
  text() { return this.frames.filter((f): f is string => typeof f === 'string').map((f) => JSON.parse(f)); }
  bytes() { return Buffer.concat(this.frames.filter((f): f is Buffer => typeof f !== 'string')).toString('utf8'); }
}

const spec = (kind: ShellKind = 'default', title = 'bash'): ShellSpec => ({ file: '/bin/bash', args: ['-l'], cwd: '/w', env: { TERM: 'xterm-256color' }, kind, title, canTellBusy: true });

function setup(o: Partial<ManagerDeps> = {}) {
  const ptys: FakePty[] = [];
  const execs: string[][] = [];
  const m = new TerminalManager({
    pty: () => (file, args, opts) => { const p = new FakePty(file, args, opts); ptys.push(p); return p; },
    resolve: (taskId, pick) => (taskId.startsWith('missing') ? null : spec(pick ?? 'default')),
    plat: 'other',
    execFile: (f, a, _o, cb) => { execs.push([f, ...a]); cb(null); },
    ...o,
  });
  return { m, ptys, execs };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('terminal output', () => {
  it('coalesces output for a few ms and sends it as one frame', async () => {
    const { m, ptys } = setup();
    const { id } = m.create('t1', { cols: 100, rows: 30 });
    const s = new FakeSock();
    m.attach(id, s, 0);
    ptys[0].out('a');
    ptys[0].out(Buffer.from('b'));
    ptys[0].out('c');
    assert.equal(s.frames.filter((f) => typeof f !== 'string').length, 0);
    await sleep(20);
    const bin = s.frames.filter((f) => typeof f !== 'string');
    assert.equal(bin.length, 1);
    assert.equal(bin[0].toString(), 'abc');
    assert.equal(m.list('t1')[0].end, 3);
    assert.deepEqual(ptys[0].opts.cols, 100);
    assert.equal(ptys[0].opts.encoding, null);
  });

  it('flushes at once when 64 KB are waiting', () => {
    const { m, ptys } = setup();
    const { id } = m.create('t1');
    const s = new FakeSock();
    m.attach(id, s, 0);
    ptys[0].out(Buffer.alloc(64 * 1024, 120));
    assert.equal(s.frames.filter((f) => typeof f !== 'string').length, 1);
  });

  it('keeps 1 MiB, replays the exact suffix, and reports a gap for dropped bytes', async () => {
    const { m, ptys } = setup({ limits: { ringBytes: 10 } });
    const { id } = m.create('t1');
    for (const part of ['0123', '4567', '89ab', 'cdef']) { ptys[0].out(part); await sleep(10); }
    const info = m.list('t1')[0];
    assert.equal(info.end, 16);
    // 只留最后 10 字节以内的整块：89ab cdef
    const s1 = new FakeSock();
    m.attach(id, s1, 10);
    const hello = s1.text()[0];
    assert.deepEqual([hello.t, hello.start, hello.end, hello.alive], ['hello', 8, 16, true]);
    assert.equal(s1.bytes(), 'abcdef');
    const s2 = new FakeSock();
    m.attach(id, s2, 2);
    assert.deepEqual(s2.text().map((f) => f.t), ['hello', 'gap']);
    assert.equal(s2.bytes(), '89abcdef');
    // 第二个连上后第一个让出来
    assert.deepEqual(s1.text().at(-1), { t: 'replaced' });
    assert.deepEqual(s1.closed, [4001, 'replaced']);
    // 从结尾连：不补发
    const s3 = new FakeSock();
    m.attach(id, s3, 16);
    assert.equal(s3.bytes(), '');
  });
});

describe('terminal limits and input', () => {
  it('caps terminals per task and in total', () => {
    const { m } = setup({ limits: { perTask: 2, total: 3 } });
    m.create('a');
    m.create('a');
    assert.throws(() => m.create('a'), (e: any) => e instanceof TermError && e.status === 429);
    m.create('b');
    assert.throws(() => m.create('c'), (e: any) => e.status === 429);
  });

  it('numbers tabs with the same shell and reuses free numbers', () => {
    const { m } = setup();
    const a = m.create('t');
    const b = m.create('t');
    assert.deepEqual([a.title, b.title], ['bash 1', 'bash 2']);
    m.kill(a.id);
    assert.equal(m.create('t').title, 'bash 1');
  });

  it('returns 404 for unknown tasks and 503 without node-pty', () => {
    assert.throws(() => setup().m.create('missing'), (e: any) => e.status === 404);
    const { m } = setup({ pty: () => null, ptyError: () => 'no binary' });
    assert.throws(() => m.create('t'), (e: any) => e.status === 503 && e.message === 'pty-unavailable' && e.detail === 'no binary');
  });

  it('writes input and clamps and dedupes resizes', () => {
    const { m, ptys } = setup();
    const { id } = m.create('t', { cols: 9999, rows: 0 });
    assert.deepEqual([ptys[0].opts.cols, ptys[0].opts.rows], [500, 24]);
    const conn = m.attach(id, new FakeSock(), 0)!;
    conn.message(Buffer.from('ls\r'), true);
    assert.equal(String(ptys[0].written[0]), 'ls\r');
    conn.message(Buffer.from(JSON.stringify({ t: 'resize', cols: 1, rows: 1000 })), false);
    conn.message(Buffer.from(JSON.stringify({ t: 'resize', cols: 1, rows: 1000 })), false);
    conn.message(Buffer.from('not json'), false);
    conn.message(Buffer.from(JSON.stringify({ t: 'unknown' })), false);
    assert.deepEqual(ptys[0].sizes, [[2, 300]]);
    assert.deepEqual([m.list('t')[0].cols, m.list('t')[0].rows], [2, 300]);
  });

  it('writes strings to ConPTY on Windows', () => {
    const { m, ptys } = setup({ plat: 'windows' });
    const { id } = m.create('t');
    m.attach(id, new FakeSock(), 0)!.message(Buffer.from('dir\r'), true);
    assert.equal(ptys[0].written[0], 'dir\r');
  });
});

describe('terminal exit and restart', () => {
  it('keeps the output and exit code after the shell exits, and restart keeps the scrollback', async () => {
    const { m, ptys } = setup();
    const { id } = m.create('t');
    const s = new FakeSock();
    m.attach(id, s, 0);
    ptys[0].out('before');
    ptys[0].exit(3);
    assert.deepEqual(s.text().at(-1), { t: 'exit', code: 3 });
    const info = m.list('t')[0];
    assert.deepEqual([info.alive, info.exit, info.busy], [false, { code: 3 }, false]);
    assert.equal(s.bytes(), 'before');
    m.restart(id);
    assert.equal(ptys.length, 2);
    ptys[1].out('after');
    await sleep(10);
    assert.equal(s.bytes(), 'before\r\nafter');
    const hello = s.text().at(-1);
    assert.equal(hello.t, 'hello');
    assert.equal(hello.alive, true);
    assert.equal(m.list('t')[0].alive, true);
    // 旧进程的退出不算到新进程头上
    ptys[0].exit(0);
    assert.equal(m.list('t')[0].alive, true);
  });

  it('shows spawn failures as an exited terminal with the reason', () => {
    const { m } = setup({ pty: () => () => { throw new Error('posix_spawnp failed.'); } });
    const { id } = m.create('t');
    const s = new FakeSock();
    m.attach(id, s, 0);
    assert.equal(m.list('t')[0].exit?.code, -1);
    assert.match(s.bytes(), /posix_spawnp failed/);
  });

  it('kills with SIGHUP, then SIGKILL when the shell ignores it', async () => {
    const { m, ptys } = setup({ limits: { killGraceMs: 20 } });
    const a = m.create('t');
    const b = m.create('t');
    ptys[1].diesOnHup = false;
    const s = new FakeSock();
    m.attach(a.id, s, 0);
    assert.equal(m.kill(a.id), true);
    assert.deepEqual(ptys[0].kills, ['SIGHUP']);
    assert.deepEqual(s.closed, [1000, 'closed']);
    assert.equal(m.has(a.id), false);
    m.kill(b.id);
    await waitFor(() => ptys[1].kills.length === 2);
    assert.deepEqual(ptys[1].kills, ['SIGHUP', 'SIGKILL']);
    assert.equal(m.kill('nope'), false);
  });

  it('kills the whole process tree with taskkill on Windows', async () => {
    const { m, ptys, execs } = setup({ plat: 'windows' });
    const { id } = m.create('t');
    m.kill(id);
    assert.deepEqual(execs, [['taskkill', '/PID', String(ptys[0].pid), '/T', '/F']]);
    assert.deepEqual(ptys[0].kills, [undefined]);
  });

  it('closes the terminals of a deleted task, and all of them on quit', () => {
    const { m } = setup();
    m.create('a');
    m.create('a');
    const keep = m.create('b');
    m.killTask('a');
    assert.equal(m.list('a').length, 0);
    assert.equal(m.list('b').length, 1);
    assert.equal(m.has(keep.id), true);
    m.killAll();
    assert.equal(m.list('b').length, 0);
  });

  it('counts busy terminals from the foreground process', () => {
    const { m, ptys } = setup({ resolve: (_t, pick) => (pick === 'wsl' ? { ...spec('wsl'), canTellBusy: false } : spec()) });
    m.create('t');
    assert.equal(m.busyCount(), 0);
    ptys[0].process = 'vim';
    assert.equal(m.busyCount(), 1);
    assert.equal(m.list('t')[0].busy, true);
    // 判断不了的（WSL、SSH、Windows）：活着就算
    m.create('t', { shell: 'wsl' });
    assert.equal(m.busyCount(), 2);
    ptys[1].exit(0);
    assert.equal(m.busyCount(), 1);
    assert.equal(m.aliveCount(), 1);
  });

  it('treats the shell as idle when Linux reports its full path or login dash', () => {
    const { m, ptys } = setup();
    m.create('t');
    ptys[0].process = '/bin/bash';
    assert.equal(m.busyCount(), 0);
    ptys[0].process = '-bash';
    assert.equal(m.busyCount(), 0);
    ptys[0].process = 'sleep';
    assert.equal(m.busyCount(), 1);
  });
});

describe('terminal flow control', () => {
  it('pauses the pty while the socket is backed up and resumes when it drains', async () => {
    const { m, ptys } = setup({ limits: { netHigh: 100, netLow: 10, pollMs: 5 } });
    const { id } = m.create('t');
    const s = new FakeSock();
    m.attach(id, s, 0);
    s.bufferedAmount = 500;
    ptys[0].out(Buffer.alloc(64 * 1024));
    assert.equal(ptys[0].pauses, 1);
    await sleep(20);
    assert.equal(ptys[0].resumes, 0);
    s.bufferedAmount = 0;
    await waitFor(() => ptys[0].resumes === 1);
  });

  it('does not keep a restarted shell paused when the old one exited while backed up', async () => {
    const { m, ptys } = setup({ limits: { netHigh: 100, netLow: 10, pollMs: 5 } });
    const { id } = m.create('t');
    const s = new FakeSock();
    m.attach(id, s, 0);
    s.bufferedAmount = 500;
    ptys[0].out(Buffer.alloc(64 * 1024));
    assert.equal(ptys[0].pauses, 1);
    ptys[0].exit(0);
    s.bufferedAmount = 0;
    m.restart(id);
    await sleep(20);
    assert.equal(ptys[1].pauses, 0);
  });

  it('pauses on client request, and never while nobody is watching', () => {
    const { m, ptys } = setup();
    const { id } = m.create('t');
    const s = new FakeSock();
    const conn = m.attach(id, s, 0)!;
    conn.message(Buffer.from('{"t":"pause"}'), false);
    assert.equal(ptys[0].pauses, 1);
    conn.message(Buffer.from('{"t":"resume"}'), false);
    assert.equal(ptys[0].resumes, 1);
    conn.message(Buffer.from('{"t":"pause"}'), false);
    assert.equal(ptys[0].pauses, 2);
    // 断开：恢复，之后输出照常进缓存
    conn.close();
    assert.equal(ptys[0].resumes, 2);
    s.bufferedAmount = 1 << 30;
    ptys[0].out(Buffer.alloc(64 * 1024));
    assert.equal(ptys[0].pauses, 2);
    assert.equal(m.list('t')[0].end, 64 * 1024);
  });

  it('ignores a replaced connection closing late', () => {
    const { m, ptys } = setup();
    const { id } = m.create('t');
    const old = m.attach(id, new FakeSock(), 0)!;
    const now = new FakeSock();
    const cur = m.attach(id, now, 0)!;
    cur.message(Buffer.from('{"t":"pause"}'), false);
    old.close();
    old.message(Buffer.from('x'), true);
    assert.equal(ptys[0].written.length, 0);
    assert.equal(ptys[0].resumes, 0);
  });
});

describe('project terminals handed to a new task', () => {
  it('derives a stable p- key from the project folder', () => {
    assert.match(projectTermKey('/home/me/proj'), /^p-[0-9a-f]{16}$/);
    assert.equal(projectTermKey('/home/me/proj'), projectTermKey('/home/me/proj'));
    assert.notEqual(projectTermKey('/home/me/proj'), projectTermKey('/home/me/other'));
  });

  it('adopt moves only the matching terminals and keeps sockets, output and busy counts', async () => {
    const resolved: string[] = [];
    const { m, ptys } = setup({ resolve: (taskId, pick) => { resolved.push(taskId); return spec(pick ?? 'default'); } });
    const from = projectTermKey('/p');
    const a = m.create(from);
    const b = m.create(from);
    const other = m.create('task-x');
    const s = new FakeSock();
    m.attach(a.id, s, 0);
    ptys[0].out('hello');
    ptys[0].process = 'vim';
    await sleep(10);
    const busy = m.busyCount();
    assert.equal(m.adopt(from, 'task-new'), 2);
    assert.deepEqual(m.list(from), []);
    assert.deepEqual(m.list('task-new').map((x) => x.id), [a.id, b.id]);
    assert.deepEqual(m.list('task-x').map((x) => x.id), [other.id]);
    assert.equal(m.taskOf(a.id), 'task-new');
    assert.equal(m.busyCount(), busy);
    // 连接还在：新的输出照样推过去
    ptys[0].out(' again');
    await sleep(10);
    assert.equal(s.bytes(), 'hello again');
    assert.equal(s.closed, null);
    // 重启按新的归属找 shell
    resolved.length = 0;
    m.restart(a.id);
    assert.deepEqual(resolved, ['task-new']);
    assert.equal(m.adopt(from, 'task-new'), 0, 'nothing left to move');
  });
});

describe('closing a deleted task’s terminals', () => {
  it('waits for the shells to let go of the folder whichever caller comes first', async () => {
    const { taskTermKiller } = await import('../server/terminals.ts');
    let open = 2;
    const terms = { list: () => Array.from({ length: open }, () => ({} as any)), killTask: () => { open = 0; } };
    const kill = taskTermKiller(terms, 120);
    const start = Date.now();
    // 删副本之前先调用（任务没在跑时比删任务的事件早）
    const first = kill('t1');
    // 删任务的事件：终端已经关了，等的是同一段时间
    const second = kill('t1');
    await Promise.all([first, second]);
    assert.ok(Date.now() - start >= 100, `waited ${Date.now() - start} ms`);
    // 没有终端：不等
    const s2 = Date.now();
    await kill('t2');
    assert.ok(Date.now() - s2 < 50);
  });
});
