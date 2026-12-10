// 任务里的终端：每个终端一个伪终端进程，输出先存进环形缓存（1 MiB），界面连着时再实时推过去。
// 界面断开（换任务、刷新页面）不结束进程，重连时从缓存补发；只有关掉标签、删任务、退出应用才结束。
import { execFile as execFileReal } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import type { ShellKind, TerminalInfo } from '../shared/types.ts';
import type { Platform } from './platform.ts';
import type { ShellSpec } from './shell.ts';

/** 伪终端里用到的部分（测试里换成假的） */
export interface PtyLike {
  readonly pid: number;
  readonly process?: string;
  onData(cb: (d: string | Buffer) => void): { dispose(): void };
  onExit(cb: (e: { exitCode: number; signal?: number }) => void): { dispose(): void };
  write(d: string | Buffer): void;
  resize(cols: number, rows: number): void;
  pause(): void;
  resume(): void;
  kill(signal?: string): void;
}

export type PtyFactory = (file: string, args: string[], opts: { name: string; cols: number; rows: number; cwd: string; env: Record<string, string>; encoding: null }) => PtyLike;

/** 连着的界面（terminal-ws.ts 里包装 WebSocket） */
export interface TermSocket {
  send(data: Buffer | string): void;
  readonly bufferedAmount: number;
  close(code: number, reason?: string): void;
}

/** 一个连接：收到的帧交给它，断开时告诉它 */
export interface TermConn {
  message(data: Buffer, binary: boolean): void;
  close(): void;
}

/** terminal-ws.ts 需要的部分 */
export interface TermHub {
  has(tid: string): boolean;
  attach(tid: string, sock: TermSocket, from: number): TermConn | null;
}

export class TermError extends Error {
  constructor(readonly status: number, code: string, readonly detail?: string) { super(code); }
}

export const LIMITS = {
  perTask: 8,
  total: 32,
  ringBytes: 1 << 20,
  flushMs: 4,
  flushBytes: 64 * 1024,
  // 网络发不出去时暂停伪终端（超过 1 MiB 暂停，降到 128 KiB 以下继续）
  netHigh: 1 << 20,
  netLow: 128 * 1024,
  pollMs: 50,
  killGraceMs: 2000,
};

/** 新任务页（还没有任务时）的项目终端：按项目的 agentCwd 算出的 key，和任务 id 一样用 */
export const projectTermKey = (agentCwd: string) => 'p-' + createHash('sha1').update(agentCwd).digest('hex').slice(0, 16);

export const clampCols = (n: unknown) => Math.min(500, Math.max(2, Math.floor(Number(n)) || 80));
export const clampRows = (n: unknown) => Math.min(300, Math.max(1, Math.floor(Number(n)) || 24));

interface Term {
  id: string;
  taskId: string;
  title: string;
  kind: ShellKind;
  /** 新建时选的（重启时照样再选一次） */
  pick?: ShellKind;
  distro?: string;
  pty: PtyLike | null;
  subs: { dispose(): void }[];
  shellName: string;
  canTellBusy: boolean;
  cols: number;
  rows: number;
  /** 环形缓存：字节偏移 [start, end) */
  chunks: Buffer[];
  start: number;
  end: number;
  pending: Buffer[];
  pendingLen: number;
  flushTimer: NodeJS.Timeout | null;
  exit?: { code: number; signal?: number };
  sock: TermSocket | null;
  paused: { net: boolean; client: boolean };
  ptyPaused: boolean;
  netTimer: NodeJS.Timeout | null;
  createdAt: number;
}

export interface ManagerDeps {
  /** 伪终端；null = node-pty 加载不了 */
  pty: () => PtyFactory | null;
  /** 为任务决定 shell；null = 没有这个任务 */
  resolve: (taskId: string, pick?: ShellKind, distro?: string) => ShellSpec | null;
  /** 加载失败的原因（503 时带给界面） */
  ptyError?: () => string | null;
  plat?: Platform;
  /** Windows 上结束整个进程树用（测试里换掉） */
  execFile?: (file: string, args: string[], opts: { timeout: number; windowsHide: boolean }, cb: (err: Error | null) => void) => void;
  limits?: Partial<typeof LIMITS>;
}

const shellBase = (file: string) => file.split(/[\\/]/).pop()!.replace(/\.exe$/i, '');

export class TerminalManager {
  private terms = new Map<string, Term>();
  private lim: typeof LIMITS;
  private plat: Platform;
  private exec: NonNullable<ManagerDeps['execFile']>;

  constructor(private deps: ManagerDeps) {
    this.lim = { ...LIMITS, ...deps.limits };
    this.plat = deps.plat ?? (process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'mac' : 'other');
    this.exec = deps.execFile ?? ((f, a, o, cb) => { execFileReal(f, a, o, (err) => cb(err)); });
  }

  has(tid: string) { return this.terms.has(tid); }

  list(taskId: string): TerminalInfo[] {
    return [...this.terms.values()].filter((t) => t.taskId === taskId).sort((a, b) => a.createdAt - b.createdAt).map((t) => this.info(t));
  }

  info(t: Term): TerminalInfo {
    return {
      id: t.id, title: t.title, shellKind: t.kind, alive: !!t.pty, ...(t.exit ? { exit: t.exit } : {}),
      cols: t.cols, rows: t.rows, end: t.end, busy: this.busy(t),
    };
  }

  taskOf(tid: string): string | null { return this.terms.get(tid)?.taskId ?? null; }

  /** 有前台程序在跑：本机 Unix shell 看前台进程名；其他情况判断不了，活着就算 */
  private busy(t: Term): boolean {
    if (!t.pty) return false;
    if (!t.canTellBusy) return true;
    // Linux 上 process 是 argv[0]（完整路径，登录 shell 还带 -），先去掉再比
    try { const p = t.pty.process; return !!p && shellBase(p).replace(/^-/, '') !== t.shellName; } catch { return true; }
  }

  /** 正在忙的终端数（退出确认用） */
  busyCount(): number {
    let n = 0;
    for (const t of this.terms.values()) if (this.busy(t)) n++;
    return n;
  }

  aliveCount(): number {
    let n = 0;
    for (const t of this.terms.values()) if (t.pty) n++;
    return n;
  }

  create(taskId: string, o: { shell?: ShellKind; distro?: string; cols?: number; rows?: number } = {}): { id: string; title: string } {
    const factory = this.deps.pty();
    if (!factory) throw new TermError(503, 'pty-unavailable', this.deps.ptyError?.() ?? undefined);
    let spec: ShellSpec | null;
    try { spec = this.deps.resolve(taskId, o.shell, o.distro); } catch (e: any) { throw new TermError(400, e?.message ?? 'error'); }
    if (!spec) throw new TermError(404, 'task-not-found');
    const mine = [...this.terms.values()].filter((t) => t.taskId === taskId);
    // 退出了还没关的也算
    if (mine.length >= this.lim.perTask || this.terms.size >= this.lim.total) throw new TermError(429, 'too-many-terminals');
    // 同名的编号：pwsh 1、pwsh 2…（用最小的空号）
    const used = new Set(mine.map((t) => t.title));
    let n = 1;
    while (used.has(`${spec.title} ${n}`)) n++;
    const t: Term = {
      id: randomBytes(8).toString('hex'), taskId, title: `${spec.title} ${n}`, kind: spec.kind, pick: o.shell, distro: o.distro,
      pty: null, subs: [], shellName: shellBase(spec.file), canTellBusy: spec.canTellBusy, cols: clampCols(o.cols), rows: clampRows(o.rows),
      chunks: [], start: 0, end: 0, pending: [], pendingLen: 0, flushTimer: null, sock: null,
      paused: { net: false, client: false }, ptyPaused: false, netTimer: null, createdAt: Date.now(),
    };
    this.terms.set(t.id, t);
    this.spawn(t, factory, spec);
    return { id: t.id, title: t.title };
  }

  /** 启动（或重启）伪终端；失败时把原因写进输出，终端显示为已退出 */
  private spawn(t: Term, factory: PtyFactory, spec: ShellSpec) {
    t.exit = undefined;
    t.kind = spec.kind;
    t.shellName = shellBase(spec.file);
    t.canTellBusy = spec.canTellBusy;
    let p: PtyLike;
    try {
      p = factory(spec.file, spec.args, { name: 'xterm-256color', cols: t.cols, rows: t.rows, cwd: spec.cwd, env: spec.env, encoding: null });
    } catch (e: any) {
      this.push(t, Buffer.from(`\r\n[AGA] ${String(e?.message ?? e).split('\n')[0]}\r\n`, 'utf8'));
      this.flush(t);
      this.exited(t, { exitCode: -1 });
      return;
    }
    t.pty = p;
    t.ptyPaused = false;
    t.subs = [
      p.onData((d) => { if (t.pty === p) this.push(t, typeof d === 'string' ? Buffer.from(d, 'utf8') : d); }),
      p.onExit((e) => { if (t.pty === p) { this.flush(t); this.exited(t, e); } }),
    ];
    // 连着的界面：网络或界面要求暂停时，新进程也先停着
    this.applyPause(t);
  }

  private exited(t: Term, e: { exitCode: number; signal?: number }) {
    for (const s of t.subs) { try { s.dispose(); } catch { /* 已经释放 */ } }
    t.subs = [];
    t.pty = null;
    t.exit = { code: e.exitCode, ...(e.signal ? { signal: e.signal } : {}) };
    this.stopNetPoll(t);
    // 轮询停了就没人清这个标记：重启后的新进程会一直停着
    t.paused.net = false;
    t.sock?.send(JSON.stringify({ t: 'exit', code: t.exit.code, ...(t.exit.signal ? { signal: t.exit.signal } : {}) }));
  }

  // ---------- 输出 ----------

  /** 攒一下再发：4 ms 一次，或攒够 64 KB 马上发（减少帧数和界面的重绘） */
  private push(t: Term, b: Buffer) {
    if (!b.length) return;
    t.pending.push(b);
    t.pendingLen += b.length;
    if (t.pendingLen >= this.lim.flushBytes) this.flush(t);
    else if (!t.flushTimer) t.flushTimer = setTimeout(() => this.flush(t), this.lim.flushMs);
  }

  private flush(t: Term) {
    if (t.flushTimer) { clearTimeout(t.flushTimer); t.flushTimer = null; }
    if (!t.pendingLen) return;
    const chunk = t.pending.length === 1 ? t.pending[0] : Buffer.concat(t.pending, t.pendingLen);
    t.pending = [];
    t.pendingLen = 0;
    t.chunks.push(chunk);
    t.end += chunk.length;
    // 超过上限：从前面整块丢掉
    while (t.end - t.start > this.lim.ringBytes && t.chunks.length > 1) t.start += t.chunks.shift()!.length;
    if (t.sock) {
      t.sock.send(chunk);
      this.checkNet(t);
    }
  }

  /** 缓存里 from 之后的字节 */
  private since(t: Term, from: number): Buffer {
    const out: Buffer[] = [];
    let off = t.start;
    for (const c of t.chunks) {
      const next = off + c.length;
      if (next > from) out.push(from > off ? c.subarray(from - off) : c);
      off = next;
    }
    return Buffer.concat(out);
  }

  // ---------- 连接 ----------

  /** 界面连上：发 hello，再补发缓存（from 已经被丢掉时先发 gap，再发整个缓存），之后实时推送 */
  attach(tid: string, sock: TermSocket, from: number): TermConn | null {
    const t = this.terms.get(tid);
    if (!t) return null;
    this.flush(t);
    // 一个终端只给一个界面看：之前的那个让出来
    const old = t.sock;
    if (old) {
      this.detach(t);
      try { old.send(JSON.stringify({ t: 'replaced' })); old.close(4001, 'replaced'); } catch { /* 已经断了 */ }
    }
    t.sock = sock;
    sock.send(JSON.stringify({ t: 'hello', start: t.start, end: t.end, cols: t.cols, rows: t.rows, alive: !!t.pty, ...(t.exit ? { exit: t.exit } : {}) }));
    const gap = !Number.isFinite(from) || from < t.start || from > t.end;
    if (gap) sock.send(JSON.stringify({ t: 'gap' }));
    const replay = this.since(t, gap ? t.start : from);
    if (replay.length) { sock.send(replay); this.checkNet(t); }
    return {
      message: (data, binary) => { if (t.sock === sock) this.onMessage(t, data, binary); },
      close: () => { if (t.sock === sock) this.detach(t); },
    };
  }

  private detach(t: Term) {
    t.sock = null;
    this.stopNetPoll(t);
    // 没人看时不暂停：输出照常进缓存（构建、开发服务器接着跑）
    t.paused = { net: false, client: false };
    this.applyPause(t);
  }

  private onMessage(t: Term, data: Buffer, binary: boolean) {
    if (binary) {
      if (!t.pty) return;
      // Windows 的 ConPTY 收字符串
      try { t.pty.write(this.plat === 'windows' ? data.toString('utf8') : data); } catch { /* 刚退出 */ }
      return;
    }
    let m: any;
    try { m = JSON.parse(data.toString('utf8')); } catch { return; }
    if (!m || typeof m !== 'object') return;
    if (m.t === 'resize') this.resize(t, m.cols, m.rows);
    else if (m.t === 'pause') { t.paused.client = true; this.applyPause(t); }
    else if (m.t === 'resume') { t.paused.client = false; this.applyPause(t); }
  }

  private resize(t: Term, cols: unknown, rows: unknown) {
    const c = clampCols(cols);
    const r = clampRows(rows);
    if (c === t.cols && r === t.rows) return;
    t.cols = c;
    t.rows = r;
    try { t.pty?.resize(c, r); } catch { /* 刚退出 */ }
  }

  // ---------- 流量控制 ----------

  private applyPause(t: Term) {
    const want = !!t.sock && (t.paused.net || t.paused.client);
    if (!t.pty || want === t.ptyPaused) return;
    t.ptyPaused = want;
    try { if (want) t.pty.pause(); else t.pty.resume(); } catch { /* 刚退出 */ }
  }

  private checkNet(t: Term) {
    if (!t.sock || t.paused.net || t.sock.bufferedAmount <= this.lim.netHigh) return;
    t.paused.net = true;
    this.applyPause(t);
    t.netTimer = setInterval(() => {
      if (t.sock && t.sock.bufferedAmount >= this.lim.netLow) return;
      this.stopNetPoll(t);
      t.paused.net = false;
      this.applyPause(t);
    }, this.lim.pollMs);
  }

  private stopNetPoll(t: Term) {
    if (t.netTimer) { clearInterval(t.netTimer); t.netTimer = null; }
  }

  // ---------- 重启、结束 ----------

  /** 在同一个标签里重新开（缓存保留） */
  restart(tid: string): { id: string; title: string } {
    const t = this.terms.get(tid);
    if (!t) throw new TermError(404, 'not-found');
    const factory = this.deps.pty();
    if (!factory) throw new TermError(503, 'pty-unavailable', this.deps.ptyError?.() ?? undefined);
    let spec: ShellSpec | null;
    try { spec = this.deps.resolve(t.taskId, t.pick, t.distro); } catch (e: any) { throw new TermError(400, e?.message ?? 'error'); }
    if (!spec) throw new TermError(404, 'task-not-found');
    const old = t.pty;
    if (old) {
      for (const s of t.subs) { try { s.dispose(); } catch { /* 已经释放 */ } }
      t.subs = [];
      t.pty = null;
      this.killPty(old);
    }
    this.flush(t);
    // 和上一次的输出隔开一行
    if (t.end > 0) this.push(t, Buffer.from('\r\n', 'utf8'));
    this.spawn(t, factory, spec);
    if (t.sock && t.pty) {
      this.flush(t);
      t.sock.send(JSON.stringify({ t: 'hello', start: t.start, end: t.end, cols: t.cols, rows: t.rows, alive: true }));
    }
    return { id: t.id, title: t.title };
  }

  /** 关掉标签：结束进程，删掉记录 */
  kill(tid: string): boolean {
    const t = this.terms.get(tid);
    if (!t) return false;
    this.terms.delete(tid);
    if (t.flushTimer) clearTimeout(t.flushTimer);
    this.stopNetPoll(t);
    const sock = t.sock;
    t.sock = null;
    try { sock?.close(1000, 'closed'); } catch { /* 已经断了 */ }
    for (const s of t.subs) { try { s.dispose(); } catch { /* 已经释放 */ } }
    t.subs = [];
    const p = t.pty;
    t.pty = null;
    if (p) this.killPty(p);
    return true;
  }

  /**
   * 结束进程：Unix 先 SIGHUP（shell 会转给它的任务），2 秒后还在就 SIGKILL；
   * Windows 先用 taskkill /T 结束整棵进程树（node-pty 自己的 kill 可能留下孙进程），再 kill
   */
  private killPty(p: PtyLike) {
    // 暂停着的伪终端收不到退出：先恢复
    try { p.resume(); } catch { /* 已经退出 */ }
    if (this.plat === 'windows') {
      const done = () => { try { p.kill(); } catch { /* 已经退出 */ } };
      try { this.exec('taskkill', ['/PID', String(p.pid), '/T', '/F'], { timeout: 3000, windowsHide: true }, () => done()); } catch { done(); }
      return;
    }
    let gone = false;
    const sub = p.onExit(() => { gone = true; });
    try { p.kill('SIGHUP'); } catch { gone = true; }
    const timer = setTimeout(() => {
      try { sub.dispose(); } catch { /* 已经释放 */ }
      if (!gone) { try { p.kill('SIGKILL'); } catch { /* 已经退出 */ } }
    }, this.lim.killGraceMs);
    timer.unref?.();
  }

  /** 新任务页的终端交给刚建好的任务：只改归属，进程、连接、输出缓存都不动。返回交过去几个 */
  adopt(from: string, to: string): number {
    let n = 0;
    for (const t of this.terms.values()) if (t.taskId === from) { t.taskId = to; n++; }
    return n;
  }

  /** 任务删掉了：它的终端都关掉 */
  killTask(taskId: string) {
    for (const t of [...this.terms.values()]) if (t.taskId === taskId) this.kill(t.id);
  }

  /** 退出应用 */
  killAll() {
    for (const id of [...this.terms.keys()]) this.kill(id);
  }
}

/**
 * 删任务时关掉它的终端：关掉了几个时，等 graceMs 再算关好（Windows 上 shell 退出前还占着副本文件夹，删不掉）。
 * 同一个任务被调两次（删任务的事件、删副本之前）时，第二次等的是第一次的那段时间
 */
export function taskTermKiller(terms: Pick<TerminalManager, 'list' | 'killTask'>, graceMs = 1500): (taskId: string) => Promise<void> {
  const waits = new Map<string, Promise<void>>();
  return (taskId) => {
    const n = terms.list(taskId).length;
    terms.killTask(taskId);
    if (n) {
      waits.set(taskId, new Promise((r) => setTimeout(r, graceMs)));
      setTimeout(() => waits.delete(taskId), graceMs + 5000).unref?.();
    }
    return waits.get(taskId) ?? Promise.resolve();
  };
}
