// SSH 项目：项目在远程机器上，agent 用远程机器上的 Linux 版（各自的登录、远程的 git / python / npm）。
// - 用系统自带的 ssh（Windows 是 C:\Windows\System32\OpenSSH\ssh.exe），读用户的 ~/.ssh/config、密钥和 ssh-agent。
//   不输密码：只支持密钥登录（BatchMode）；第一次连接要先在终端里 ssh 一次，确认主机指纹。
// - 文件、git 等短命令走每台主机一个常驻的 bash（一个连接，命令一条接一条），输出用 base64 传回。
// - agent 每次运行开一个 ssh 连接（标准输入输出直接接上）；停止时在远程按进程组结束它。
// 项目路径写成 ssh://主机/绝对路径，例如 ssh://me@server/home/me/app（主机可以是 ~/.ssh/config 里的别名）。
import { execFile, spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { AgentId, FileEntry, ProjectEnv, SshEnv } from '../shared/types.ts';
import { SKIP } from './files.ts';
import { platform } from './platform.ts';
import { LOCATE, parseLocate, spawnInWsl, type EnvSpawnExtra } from './wsl.ts';

/** ssh://me@server/home/me/app → { host: 'me@server', path: '/home/me/app' } */
export function parseSshUri(p: string): SshEnv | null {
  const m = /^ssh:\/\/([^/\s\\]+)(\/[^\0]*)?$/i.exec(p.trim());
  if (!m) return null;
  const path = (m[2] ?? '/').replace(/\/+$/, '') || '/';
  return { kind: 'ssh', host: m[1], path };
}

export const sshUri = (host: string, path: string) => `ssh://${host}${`/${path}`.replace(/\/+/g, '/').replace(/(.)\/$/, '$1')}`;

/** POSIX shell 单引号字符串 */
export const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * 交给远程登录 shell 的一条命令：bash 脚本经 base64 传过去，由 bash 解开运行。
 * sshd 用用户的登录 shell 解释这条命令，它可能是 fish、csh（单引号里的 \'、换行和 POSIX 不一样，q() 的引号会被打破）；
 * base64 里没有引号、反斜杠和换行，哪种 shell 读到的都一样
 */
export function remoteBash(script: string): string {
  return `exec bash -lc 'eval "$(printf %s ${Buffer.from(script, 'utf8').toString('base64')} | base64 -d)"'`;
}

const SSH = platform === 'windows' && existsSync('C:\\Windows\\System32\\OpenSSH\\ssh.exe') ? 'C:\\Windows\\System32\\OpenSSH\\ssh.exe' : 'ssh';
// BatchMode：不弹密码 / 指纹确认（AGA 没法回答，会一直卡住）
// AGA_SSH_ARGS：额外的 ssh 参数（JSON 数组），例如 ["-F", "C:\\Users\\me\\aga-ssh-config"]
const EXTRA: string[] = (() => { try { const v = JSON.parse(process.env.AGA_SSH_ARGS ?? '[]'); return Array.isArray(v) ? v.map(String) : []; } catch { return []; } })();
/** 保存的连接里指定的私钥：主机（host 或 host:端口）→ 本机路径 */
const keys = new Map<string, string>();
const keyArgs = (key?: string) => (key ? ['-i', expandHome(key), '-o', 'IdentitiesOnly=yes'] : []);
const connArgs = (host: string) => keyArgs(keys.get(host));
export const expandHome = (p: string) => p.replace(/^~(?=$|[\\/])/, homedir());
/** 项目路径里的主机：端口不是 22 时带上端口 */
export const sshTarget = (c: { host: string; port?: number }) => (c.port && c.port !== 22 ? `${c.host}:${c.port}` : c.host);

/** 设置里的连接变了：换了密钥的主机断开重连 */
export function setSshConnections(list: { host: string; port?: number; key?: string }[]) {
  const next = new Map(list.filter((c) => c.key).map((c) => [sshTarget(c), c.key!] as [string, string]));
  for (const h of new Set([...keys.keys(), ...next.keys()])) {
    if (keys.get(h) === next.get(h)) continue;
    sessions.get(h)?.close();
    agentCache.delete(h);
  }
  keys.clear();
  for (const [h, k] of next) keys.set(h, k);
}

const KEEP = ['-o', 'ConnectTimeout=15', '-o', 'ServerAliveInterval=30', '-o', 'ServerAliveCountMax=4'];
const OPTS = ['-T', '-o', 'BatchMode=yes', ...KEEP, ...EXTRA];
/** 带端口（me@server:2222）时用 ssh://me@server:2222 的写法，否则原样（~/.ssh/config 的别名照常生效） */
const dest = (host: string) => (/:\d+$/.test(host) ? `ssh://${host}` : host);

/**
 * 能交给 ssh 的主机：user@host、别名，可带 :端口。
 * 不许空格、引号，也不能以 - 或 @ 开头（会被 ssh 当成参数，例如 -oProxyCommand=…）
 */
export function validSshHost(h: unknown): h is string {
  return typeof h === 'string' && /^[\w.@%+~-]{1,200}(?::\d{1,5})?$/.test(h) && !h.startsWith('-') && !h.startsWith('@');
}

/**
 * 终端里交互登录用的 ssh 命令：有真正的终端（-t），所以不用 -T 和 BatchMode，
 * 能回答主机指纹、输入密钥口令。进到项目目录（没有就回主目录），换成用户的登录 shell
 */
export function sshTtyArgs(env: SshEnv): [string, string[]] {
  if (!validSshHost(env.host)) throw new Error('ssh-bad-host');
  const script = `cd ${q(env.path)} 2>/dev/null || cd; exec "\${SHELL:-/bin/sh}" -l`;
  return [SSH, [...KEEP, ...EXTRA, '-t', ...connArgs(env.host), '--', dest(env.host), script]];
}

/** 连接失败的原因（从 ssh 的错误输出判断） */
export function sshErrorCode(stderr: string): 'ssh-auth' | 'ssh-hostkey' | 'ssh-connect' {
  if (/host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(stderr)) return 'ssh-hostkey';
  if (/permission denied|too many authentication failures|no supported authentication/i.test(stderr)) return 'ssh-auth';
  return 'ssh-connect';
}

export class SshError extends Error {
  constructor(code: string, readonly detail = '') { super(code); }
}

// ---------- 常驻的 bash：短命令 ----------

const BOOT = [
  // 每条命令：在子 shell 里运行（不影响下一条），标准输出转成 base64 一行，后面跟“@@AGA 编号 退出码”
  `__aga() { ( eval "$1" ) </dev/null 2>/dev/null | base64 | tr -d '\\n'; local s=\${PIPESTATUS[0]}; printf '\\n@@AGA %s %s\\n' "$2" "$s"; }`,
  'echo @@AGA_READY',
  '',
].join('\n');

interface Pending { id: number; script: string; resolve: (r: { code: number; out: Buffer }) => void; reject: (e: Error) => void; timeoutMs: number }

class Session {
  private proc: ChildProcess;
  private buf = '';
  private ready = false;
  private queue: Pending[] = [];
  private current: Pending | null = null;
  private timer: NodeJS.Timeout | null = null;
  private idle: NodeJS.Timeout | null = null;
  private stderr = '';
  private nextId = 1;
  dead = false;

  constructor(readonly host: string, private onDead: () => void) {
    this.proc = spawn(SSH, [...OPTS, ...connArgs(host), '--', dest(host), 'exec bash -l'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.proc.stdout!.setEncoding('latin1');
    this.proc.stdout!.on('data', (d: string) => this.onData(d));
    this.proc.stderr!.on('data', (d: Buffer) => { this.stderr = (this.stderr + d.toString('utf8')).slice(-4000); });
    this.proc.on('error', (e) => this.fail(new SshError('ssh-missing', e.message)));
    this.proc.on('close', () => this.fail(new SshError(sshErrorCode(this.stderr), this.stderr.trim())));
    this.proc.stdin!.on('error', () => { /* 连接断了：close 里处理 */ });
    this.proc.stdin!.write(BOOT);
    // 连不上时（例如网络不通）别一直等
    this.arm(30000);
  }

  run(script: string, timeoutMs: number): Promise<{ code: number; out: Buffer }> {
    if (this.dead) return Promise.reject(new SshError('ssh-connect'));
    return new Promise((resolve, reject) => {
      this.queue.push({ id: this.nextId++, script, resolve, reject, timeoutMs });
      this.pump();
    });
  }

  private arm(ms: number) {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.fail(new SshError(this.ready ? 'ssh-timeout' : 'ssh-connect', this.stderr.trim())), ms);
  }

  private pump() {
    if (!this.ready || this.current || this.dead) return;
    const next = this.queue.shift();
    if (!next) {
      if (this.timer) { clearTimeout(this.timer); this.timer = null; }
      // 空闲 10 分钟后断开
      this.idle ??= setTimeout(() => this.close(), 10 * 60 * 1000);
      this.idle.unref?.();
      return;
    }
    if (this.idle) { clearTimeout(this.idle); this.idle = null; }
    this.current = next;
    this.arm(next.timeoutMs);
    this.proc.stdin!.write(`__aga ${q(next.script)} ${next.id}\n`);
  }

  private onData(d: string) {
    this.buf += d;
    if (!this.ready) {
      const i = this.buf.indexOf('@@AGA_READY\n');
      if (i < 0) { this.buf = this.buf.slice(-64); return; }
      this.buf = this.buf.slice(i + '@@AGA_READY\n'.length);
      this.ready = true;
      this.pump();
    }
    for (;;) {
      const i = this.buf.indexOf('\n@@AGA ');
      if (i < 0) return;
      const end = this.buf.indexOf('\n', i + 1);
      if (end < 0) return;
      const [, rid, code] = this.buf.slice(i + 1, end).split(' ');
      const b64 = this.buf.slice(0, i);
      this.buf = this.buf.slice(end + 1);
      const cur = this.current;
      this.current = null;
      if (cur && String(cur.id) === rid) cur.resolve({ code: Number(code) || 0, out: Buffer.from(b64, 'base64') });
      this.pump();
    }
  }

  private fail(err: Error) {
    if (this.dead) return;
    this.dead = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.idle) clearTimeout(this.idle);
    for (const p of [this.current, ...this.queue]) p?.reject(err);
    this.current = null;
    this.queue = [];
    try { this.proc.kill(); } catch { /* 已经退出 */ }
    this.onDead();
  }

  close() { this.fail(new SshError('ssh-closed')); }
}

const sessions = new Map<string, Session>();

/** 在远程主机上（登录 shell 里）运行一段 bash，返回退出码和标准输出 */
export function sshRun(host: string, script: string, timeoutMs = 30000): Promise<{ code: number; out: Buffer }> {
  let s = sessions.get(host);
  if (!s || s.dead) {
    const made: Session = new Session(host, () => { if (sessions.get(host) === made) sessions.delete(host); });
    sessions.set(host, made);
    s = made;
  }
  return s.run(script, timeoutMs);
}

/** 文本输出；失败（非 0 退出）时抛错 */
export async function sshText(host: string, script: string, timeoutMs?: number): Promise<string> {
  const r = await sshRun(host, script, timeoutMs);
  if (r.code !== 0) throw new SshError('ssh-command', `exit ${r.code}`);
  return r.out.toString('utf8');
}

/** 一次性的 ssh 命令，把 data 写进它的标准输入（写大文件用：不经过常驻的 bash） */
export function sshPipe(host: string, script: string, data: Buffer, timeoutMs = 120000): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve, reject) => {
    const p = execFile(SSH, [...OPTS, ...connArgs(host), '--', dest(host), remoteBash(script)],
      { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
      (err, out, stderr) => {
        if (err && typeof (err as any).code !== 'number') return reject(new SshError(sshErrorCode(stderr), stderr));
        // 255 是 ssh 自己失败（连不上、认证失败）
        if ((err as any)?.code === 255) return reject(new SshError(sshErrorCode(stderr), stderr));
        resolve({ code: err ? (err as any).code : 0, out, err: stderr });
      });
    p.stdin!.on('error', () => { /* 连接失败时 */ });
    p.stdin!.end(data);
  });
}

// ---------- agent 进程 ----------

let runSeq = 0;

/**
 * 在远程运行 agent 的命令（单独拿出来，测试里可以在本机的 bash 里跑）。
 * 登录 shell 里运行（带上用户的 PATH）；exec 之后 agent 的进程号就是写下的这个，也是进程组号。
 * prependPath：加到 PATH 最前面的目录（目录里有 node 时才加；nvm 装的命令行要用同一目录里的 node）。
 * 参数（提示词等）都在 base64 里，远程的登录 shell 不会解释它们
 */
export function sshAgentScript(path: string, exe: string, args: string[], pidFile: string, extra: EnvSpawnExtra = {}): string {
  const dir = extra.prependPath;
  const set = `set -- ${[path, ...(dir ? [dir] : []), exe, ...args].map(q).join(' ')}`;
  const script = `${set}\ncd "$1" || exit 97; shift; ${dir ? '[ -x "$1/node" ] && PATH="$1:$PATH"; shift; ' : ''}echo $$ > ${q(pidFile)}; exec "$@"`;
  return remoteBash(script);
}

/**
 * 在远程项目目录里启动 agent。返回本地 ssh 进程；kill() 时先在远程结束 agent（连同它启动的子进程），再断开连接。
 * ssh 没有终端时，断开连接不会结束远程的进程，所以要记下远程的进程号。
 */
export function spawnInSsh(env: SshEnv, exe: string, args: string[], opts: SpawnOptions = {}, extra: EnvSpawnExtra = {}): ChildProcess {
  const pidFile = `/tmp/aga-${process.pid}-${Date.now().toString(36)}-${++runSeq}.pid`;
  const remote = sshAgentScript(env.path, exe, args, pidFile, extra);
  const child = spawn(SSH, [...OPTS, ...connArgs(env.host), '--', dest(env.host), remote], { ...opts, cwd: undefined, windowsHide: true });
  const localKill = child.kill.bind(child);
  let killed = false;
  child.kill = (signal?: NodeJS.Signals | number) => {
    if (killed) return localKill(signal);
    killed = true;
    const sig = signal === 'SIGKILL' ? 'KILL' : 'TERM';
    sshRun(env.host, `p=$(cat ${q(pidFile)} 2>/dev/null) && [ -n "$p" ] && { kill -${sig} -- -"$p" 2>/dev/null || kill -${sig} "$p"; }; rm -f ${q(pidFile)}`, 15000)
      .catch(() => {})
      .finally(() => setTimeout(() => { try { localKill(signal); } catch { /* 已经退出 */ } }, 1500));
    return true;
  };
  child.on('close', () => { if (!killed) sshRun(env.host, `rm -f ${q(pidFile)}`, 15000).catch(() => {}); });
  return child;
}

/** 在项目所在的环境里启动 agent：WSL 发行版里，或远程主机上 */
export function spawnInEnv(env: ProjectEnv, exe: string, args: string[], opts: SpawnOptions = {}, extra: EnvSpawnExtra = {}): ChildProcess {
  return env.kind === 'ssh' ? spawnInSsh(env, exe, args, opts, extra) : spawnInWsl(env, exe, args, opts, extra);
}

// ---------- 远程主机上的 agent ----------

export interface SshAgents { paths: Partial<Record<AgentId, string>>; home?: string; at: number; error?: string; detail?: string }
const agentCache = new Map<string, Promise<SshAgents>>();

/** 远程主机上的 agent（找法和 WSL 一样：Claude 桌面应用部署的 ~/.claude/remote/ccd-cli、PATH、VS Code 扩展、nvm 等） */
export function sshAgents(host: string, refresh = false): Promise<SshAgents> {
  const hit = agentCache.get(host);
  if (hit && !refresh) return hit;
  const job = sshText(host, LOCATE, 45000).then((out) => ({ ...parseLocate(out), at: Date.now() }), (e: any) => ({ paths: {}, at: Date.now(), error: e instanceof SshError ? e.message : 'ssh-connect', detail: e?.detail ?? String(e?.message ?? e) }));
  agentCache.set(host, job);
  job.then((r) => setTimeout(() => { if (agentCache.get(host) === job) agentCache.delete(host); }, Object.keys(r.paths).length ? 600000 : 20000).unref?.());
  return job;
}

/** 测试一个（可能还没保存的）连接：一次性连上，取主目录和 agent */
export function sshProbe(host: string, key?: string): Promise<SshAgents & { ok: boolean }> {
  if (key && !existsSync(expandHome(key))) return Promise.resolve({ ok: false, paths: {}, at: Date.now(), error: 'ssh-key-missing' });
  return new Promise((resolve) => {
    execFile(SSH, [...OPTS, ...keyArgs(key), '--', dest(host), remoteBash(LOCATE)],
      { encoding: 'utf8', timeout: 45000, maxBuffer: 1024 * 1024, windowsHide: true }, (err, out, stderr) => {
        const at = Date.now();
        if (err && (!out || (err as any).code === 255 || typeof (err as any).code !== 'number')) {
          return resolve({ ok: false, paths: {}, at, error: (err as any).killed ? 'ssh-timeout' : sshErrorCode(stderr ?? ''), detail: (stderr ?? '').trim().split('\n').slice(-3).join('\n') });
        }
        resolve({ ok: true, ...parseLocate(out), at });
      });
  });
}

/** ~/.ssh/config 里写了的主机（不含通配符） */
export function sshConfigHosts(): string[] {
  const file = join(homedir(), '.ssh', 'config');
  let text = '';
  try { text = readFileSync(file, 'utf8'); } catch { return []; }
  const out: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*Host\s+(.+)$/i.exec(line);
    if (!m) continue;
    for (const h of m[1].split(/\s+/)) if (h && !/[*?!]/.test(h) && !out.includes(h)) out.push(h);
  }
  return out;
}

// ---------- 项目里的文件 ----------

/** 进入项目目录，把相对路径解析成绝对路径并确认没有跑出项目（含符号链接）。之后 $f 是文件 */
const resolveIn = (root: string, rel: string, mustExist = true) => [
  `cd ${q(root)} || exit 90`,
  'b=$(pwd -P)',
  mustExist
    ? `f=$(realpath -e -- ${q(rel || '.')} 2>/dev/null) || exit 91`
    : `d=$(realpath -e -- "$(dirname -- ${q(rel)})" 2>/dev/null) || exit 91; f="$d/$(basename -- ${q(rel)})"`,
  'case "$f" in "$b"|"$b"/*) ;; *) exit 92;; esac',
].join('\n');

const fileError = (code: number) => (code === 91 ? 'not-found' : code === 92 ? 'outside-project' : code === 93 ? 'is-directory' : code === 90 ? 'folder-not-found' : 'error');

export async function sshIsDir(env: SshEnv): Promise<boolean> {
  return (await sshRun(env.host, `[ -d ${q(env.path)} ]`)).code === 0;
}

export async function sshMkdir(env: SshEnv): Promise<void> {
  const r = await sshRun(env.host, `[ -e ${q(env.path)} ] && exit 94; mkdir -- ${q(env.path)}`);
  if (r.code === 94) throw new Error('already-exists');
  if (r.code !== 0) throw new Error('folder-not-found');
}

/** 文件的大小、修改时间（毫秒），不超过 maxBytes 时连内容一起取回 */
export async function sshReadFile(env: SshEnv, rel: string, maxBytes: number): Promise<{ size: number; mtime: number; data?: Buffer }> {
  const r = await sshRun(env.host, [
    resolveIn(env.path, rel),
    '[ -d "$f" ] && exit 93',
    `find "$f" -maxdepth 0 -printf '%s %T@\\n'`,
    `[ "$(stat -c %s "$f")" -le ${Math.floor(maxBytes)} ] && cat -- "$f"`,
    'exit 0',
  ].join('\n'), 60000);
  if (r.code !== 0) throw new Error(fileError(r.code));
  const nl = r.out.indexOf(10);
  const [size, t] = r.out.subarray(0, nl).toString('utf8').split(' ');
  const st = { size: Number(size) || 0, mtime: Math.round(Number(t) * 1000) || 0 };
  return st.size <= maxBytes ? { ...st, data: r.out.subarray(nl + 1) } : st;
}

/** 写文件（覆盖）；mustExist 时只能改已有的文件。返回写入后的大小和修改时间 */
export async function sshWriteFile(env: SshEnv, rel: string, data: Buffer, opts: { mustExist?: boolean; mkdirs?: string } = {}): Promise<{ size: number; mtime: number }> {
  const script = [
    opts.mkdirs ? `mkdir -p -- ${q(`${env.path}/${opts.mkdirs}`)} || exit 90` : '',
    resolveIn(env.path, rel, !!opts.mustExist),
    '[ -d "$f" ] && exit 93',
    'cat > "$f" || exit 95',
    `find "$f" -maxdepth 0 -printf '%s %T@'`,
  ].filter(Boolean).join('\n');
  const r = await sshPipe(env.host, script, data);
  if (r.code !== 0) throw new Error(fileError(r.code));
  const [size, t] = r.out.trim().split(' ');
  return { size: Number(size) || 0, mtime: Math.round(Number(t) * 1000) || 0 };
}

export async function sshRemoveFile(env: SshEnv, rel: string): Promise<void> {
  await sshRun(env.host, `${resolveIn(env.path, rel)}\n[ -f "$f" ] && rm -f -- "$f"`);
}

/** 远程项目里查文件在不在的脚本：项目里（解开链接后）是文件的，输出它的序号，一行一个 */
export const existingFilesScript = (root: string, rels: string[]) => [
  `cd ${q(root)} || exit 90`,
  'b=$(pwd -P)',
  ...rels.map((r, i) => `f=$(realpath -e -- ${q(r)} 2>/dev/null) && case "$f" in "$b"/*) [ -f "$f" ] && echo ${i};; esac`),
  'exit 0',
].join('\n');

/** 脚本的输出 → 每个路径在不在 */
export function parseExistingFiles(out: string, n: number): boolean[] {
  const hit = new Set(out.split('\n').map((s) => s.trim()).filter((s) => /^\d+$/.test(s)).map(Number));
  return Array.from({ length: n }, (_v, i) => hit.has(i));
}

/**
 * 远程项目：每个相对路径是不是项目里的文件（解开链接后仍在项目里），一次 ssh 查完。
 * rels 要先用 lookupRel 规范过（不含换行、..）；连不上、出错时全部当作没有
 */
export async function sshExistingFiles(env: SshEnv, rels: string[]): Promise<boolean[]> {
  if (!rels.length) return [];
  try {
    const r = await sshRun(env.host, existingFilesScript(env.path, rels), 30000);
    if (r.code === 0) return parseExistingFiles(r.out.toString('utf8'), rels.length);
  } catch { /* 连不上：当作没有 */ }
  return rels.map(() => false);
}

/** 列出项目里的文件（跳过依赖和构建目录、隐藏目录），按路径排序 */
export async function sshListFiles(env: SshEnv, query = '', limit = 300): Promise<FileEntry[]> {
  const prune = [...SKIP].map((n) => `-name '${n}'`).join(' -o ');
  const script = `cd ${q(env.path)} && find . -mindepth 1 \\( ${prune} -o \\( -name '.*' ! -name .github \\) \\) -prune -o -type f -printf '%P\\t%s\\t%T@\\n' 2>/dev/null | LC_ALL=C sort | head -n 20000`;
  let out = '';
  try { out = (await sshRun(env.host, script, 60000)).out.toString('utf8'); } catch { return []; }
  const ql = query.toLowerCase();
  const files: FileEntry[] = [];
  for (const line of out.split('\n')) {
    const [path, size, t] = line.split('\t');
    if (!path || (ql && !path.toLowerCase().includes(ql))) continue;
    files.push({ path, size: Number(size) || 0, mtime: Math.round(Number(t) * 1000) || 0 });
    if (files.length >= limit) break;
  }
  return files;
}

/** 远程项目里运行 git（只读的命令）；失败且不允许失败时返回 null */
export async function sshGit(env: SshEnv, args: string[], allowFail = false): Promise<string | null> {
  try {
    const r = await sshRun(env.host, `cd ${q(env.path)} && git -c core.quotepath=off ${args.map(q).join(' ')}`, 60000);
    return r.code !== 0 && !allowFail ? null : r.out.toString('utf8');
  } catch { return null; }
}

/** 远程 git 的标准输入上限：经常驻 bash 的一行命令传过去，不能太大 */
export const SSH_GIT_INPUT_MAX = 1024 * 1024;

/**
 * 远程项目里运行 git，返回退出码、标准输出和错误输出（Git 视图用）。
 * 常驻 bash 只传回标准输出，所以错误输出先写进临时文件，跟在一个随机分隔行后面一起传回；
 * 标准输入是常驻 bash 的控制通道，要喂给 git 的内容用 base64 嵌进命令里。连不上 / 超时抛 SshError
 */
export async function sshGitRun(env: SshEnv, args: string[], o: { input?: string; timeoutMs?: number; env?: Record<string, string> } = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  const mark = `@@AGA_ERR_${randomBytes(8).toString('hex')}`;
  const r = await sshRun(env.host, sshGitScript(env.path, args, mark, o), o.timeoutMs ?? 60000);
  return splitSshGitOutput(r.out.toString('utf8'), r.code, mark);
}

/** sshGitRun 在远程运行的脚本（单独拿出来，测试里可以在本机的 bash 里跑） */
export function sshGitScript(path: string, args: string[], mark: string, o: { input?: string; env?: Record<string, string> } = {}): string {
  const input = o.input ? Buffer.from(o.input, 'utf8') : null;
  if (input && input.length > SSH_GIT_INPUT_MAX) throw new SshError('too-large');
  // 变量名只收正常的名字：值经 q() 引起来
  const vars = Object.entries(o.env ?? {}).filter(([k]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k)).map(([k, v]) => q(`${k}=${v}`)).join(' ');
  const feed = input ? `printf %s ${q(input.toString('base64'))} | base64 -d | ` : '';
  const git = `${feed}env ${vars} git -c core.quotepath=off ${args.map(q).join(' ')} 2>"$e"${input ? '' : ' </dev/null'}`;
  return `cd ${q(path)} || exit 90\ne=$(mktemp) || exit 89\n{ ${git}; c=$?; printf '\\n%s\\n' ${q(mark)}; cat "$e"; rm -f "$e"; exit $c; }`;
}

/** 把远程传回的输出按分隔行拆成标准输出和错误输出 */
export function splitSshGitOutput(text: string, code: number, mark: string): { code: number; stdout: string; stderr: string } {
  const i = text.indexOf(`\n${mark}\n`);
  if (i < 0) return { code: code || 1, stdout: text, stderr: code === 90 ? 'fatal: cannot change to the project folder' : '' };
  return { code, stdout: text.slice(0, i), stderr: text.slice(i + mark.length + 2) };
}

/** 远程项目的完整 diff（含最多 50 个未跟踪的新文件），一次取回 */
export async function sshFullDiff(env: SshEnv, pre: string[] = []): Promise<string> {
  // pre：关掉 fsmonitor、仓库自己的 filter 的 -c 选项；diff 本身不跑外部 diff 和 textconv（仓库配置能借它们运行命令）
  const script = [
    `cd ${q(env.path)} || exit 0`,
    `g() { git -c core.quotepath=off ${pre.map(q).join(' ')} "$@"; }`,
    'if git rev-parse --verify HEAD >/dev/null 2>&1; then g diff HEAD --no-color --no-ext-diff --no-textconv; else g diff --cached --no-color --no-ext-diff --no-textconv; fi',
    'g ls-files --others --exclude-standard | head -n 50 | while IFS= read -r f; do g diff --no-color --no-ext-diff --no-textconv --no-index -- /dev/null "$f"; done',
    'exit 0',
  ].join('\n');
  try { return (await sshRun(env.host, script, 60000)).out.toString('utf8'); } catch { return ''; }
}

/** 测试连接：能否登录，远程的主目录 */
export async function sshCheck(host: string): Promise<{ ok: boolean; home?: string; error?: string; detail?: string }> {
  try {
    const home = (await sshText(host, 'printf %s "$HOME"', 30000)).trim();
    return { ok: true, home };
  } catch (e: any) {
    return { ok: false, error: e instanceof SshError ? e.message : 'ssh-connect', detail: e?.detail };
  }
}

/** 远程目录下的子目录（选文件夹用） */
export async function sshListDirs(host: string, path: string): Promise<{ path: string; dirs: string[] }> {
  const r = await sshRun(host, `cd ${q(path || '.')} 2>/dev/null || cd ~ || exit 90\npwd -P\nfind . -mindepth 1 -maxdepth 1 -type d ! -name '.*' -printf '%f\\n' 2>/dev/null | LC_ALL=C sort | head -n 500`);
  if (r.code !== 0) throw new Error('folder-not-found');
  const [cwd, ...dirs] = r.out.toString('utf8').split('\n');
  return { path: cwd.trim(), dirs: dirs.filter(Boolean) };
}

/** 测试用：关闭所有常驻连接 */
export function closeSshSessions() {
  for (const s of sessions.values()) s.close();
}

