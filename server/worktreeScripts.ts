// 任务副本的脚本和复制：项目仓库根目录 aga.json 里的 setup / teardown（参照 Paseo 的 paseo.json），
// 以及按 .worktreeinclude 把被 git 忽略的文件（.env 之类）复制进新副本。
// 脚本是用户自己仓库里的配置：每条命令原样交给 shell 运行（从不用 shell:true），一条失败就停，整组共用一个超时。
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, type Dirent } from 'node:fs';
import { cp, lstat, mkdir, readdir, realpath } from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { ProjectEnv, WorktreeInclude, WorktreeScripts } from '../shared/types.ts';
import {
  WORKTREE_CONFIG_FILE, WORKTREE_INCLUDE_FILE, WORKTREE_LOG_MAX, WORKTREE_SCRIPT_TIMEOUT_MAX, WORKTREE_SETUP_TIMEOUT, WORKTREE_TEARDOWN_TIMEOUT,
} from '../shared/types.ts';
import { gitPath, gitRun, localGitPath } from './git.ts';
import { repoCtx } from './gitops.ts';
import { platform as hostPlatform, powershell, type Platform } from './platform.ts';
import { terminalEnv } from './shell.ts';

// ---------- aga.json ----------

/** aga.json 最大 64 KB；每组最多 20 条命令，每条最多 2000 个字符 */
export const WORKTREE_CONFIG_MAX = 64 * 1024;
export const WORKTREE_COMMANDS_MAX = 20;
export const WORKTREE_COMMAND_LEN_MAX = 2000;
/** 超时最少 1 秒 */
export const WORKTREE_SCRIPT_TIMEOUT_MIN = 1000;

export interface ScriptsRead { scripts: WorktreeScripts | null; error?: string }

/** 脚本内容的哈希：固定顺序的 JSON 的完整 sha256（64 位十六进制；截短了能凑出两组哈希相同的脚本） */
export function scriptsHash(s: Pick<WorktreeScripts, 'setup' | 'teardown' | 'setupTimeoutMs' | 'teardownTimeoutMs'>): string {
  const canon = JSON.stringify({ setup: s.setup, teardown: s.teardown, setupTimeoutMs: s.setupTimeoutMs, teardownTimeoutMs: s.teardownTimeoutMs });
  return createHash('sha256').update(canon).digest('hex');
}

/**
 * 命令里不许有的字符：换行（一条字符串就是一条命令；cmd 只跑第一行，面板上也能用空行把后面的藏起来）、
 * 其他控制字符（制表符除外）、看不见的格式字符和改变显示顺序的双向控制字符（显示的和实际跑的不一样）
 */
const BAD_COMMAND_CHARS = /[\u0000-\u0008\u000A-\u001F\u007F-\u009F\u00AD\u061C\u180E\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF]/;

/** 一组命令：字符串或字符串数组；空的去掉。格式不对时返回错误原因 */
function commandList(v: unknown, name: string): string[] | string {
  if (v === undefined || v === null) return [];
  const list = typeof v === 'string' ? [v] : Array.isArray(v) ? v : null;
  if (!list) return `"${name}" must be a string or an array of strings`;
  const out: string[] = [];
  for (const c of list) {
    if (typeof c !== 'string') return `"${name}" must be a string or an array of strings`;
    const cmd = c.trim();
    if (!cmd) continue;
    if (cmd.includes('\0')) return `"${name}" contains a NUL character`;
    if (/[\r\n]/.test(cmd)) return `a "${name}" command spans several lines; use an array with one command per entry`;
    if (BAD_COMMAND_CHARS.test(cmd)) return `a "${name}" command contains control or invisible formatting characters`;
    if (cmd.length > WORKTREE_COMMAND_LEN_MAX) return `a "${name}" command is longer than ${WORKTREE_COMMAND_LEN_MAX} characters`;
    out.push(cmd);
  }
  if (out.length > WORKTREE_COMMANDS_MAX) return `"${name}" has more than ${WORKTREE_COMMANDS_MAX} commands`;
  return out;
}

/** 超时：没写用默认值；写了就取整、夹在 [1 秒, WORKTREE_SCRIPT_TIMEOUT_MAX] */
function timeoutOf(v: unknown, def: number, name: string): number | string {
  if (v === undefined || v === null) return def;
  if (typeof v !== 'number' || !Number.isFinite(v)) return `"${name}" must be a number of milliseconds`;
  return Math.min(WORKTREE_SCRIPT_TIMEOUT_MAX, Math.max(WORKTREE_SCRIPT_TIMEOUT_MIN, Math.round(v)));
}

/**
 * 解析 aga.json 的内容。没有 worktree 项、两组命令都是空的 → 没有脚本（不算错）；
 * JSON 不对、格式不对 → 没有脚本，error 是原因（建副本照常）
 */
export function parseWorktreeScripts(text: string): ScriptsRead {
  let doc: unknown;
  try { doc = JSON.parse(text.replace(/^\uFEFF/, '')); } catch (e: any) { return { scripts: null, error: `invalid JSON: ${e?.message ?? e}` }; }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return { scripts: null, error: 'the file must contain a JSON object' };
  const wt = (doc as Record<string, unknown>).worktree;
  if (wt === undefined || wt === null) return { scripts: null };
  if (typeof wt !== 'object' || Array.isArray(wt)) return { scripts: null, error: '"worktree" must be an object' };
  const w = wt as Record<string, unknown>;
  const setup = commandList(w.setup, 'setup');
  if (typeof setup === 'string') return { scripts: null, error: setup };
  const teardown = commandList(w.teardown, 'teardown');
  if (typeof teardown === 'string') return { scripts: null, error: teardown };
  const setupTimeoutMs = timeoutOf(w.setupTimeoutMs, WORKTREE_SETUP_TIMEOUT, 'setupTimeoutMs');
  if (typeof setupTimeoutMs === 'string') return { scripts: null, error: setupTimeoutMs };
  const teardownTimeoutMs = timeoutOf(w.teardownTimeoutMs, WORKTREE_TEARDOWN_TIMEOUT, 'teardownTimeoutMs');
  if (typeof teardownTimeoutMs === 'string') return { scripts: null, error: teardownTimeoutMs };
  if (!setup.length && !teardown.length) return { scripts: null };
  const body = { setup, teardown, setupTimeoutMs, teardownTimeoutMs };
  return { scripts: { ...body, hash: scriptsHash(body) } };
}

/** 读项目仓库根目录（本机路径）的 aga.json：没有这个文件 → 没有脚本；太大、读不了、格式不对 → 没有脚本并给出原因 */
export function readWorktreeScripts(repoTopLocal: string): ScriptsRead {
  const file = join(repoTopLocal, WORKTREE_CONFIG_FILE);
  let size: number;
  try {
    const st = statSync(file);
    if (!st.isFile()) return { scripts: null, error: `${WORKTREE_CONFIG_FILE} is not a file` };
    size = st.size;
  } catch (e: any) {
    if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') return { scripts: null };
    return { scripts: null, error: `can't read ${WORKTREE_CONFIG_FILE}: ${e?.message ?? e}` };
  }
  if (size > WORKTREE_CONFIG_MAX) return { scripts: null, error: `${WORKTREE_CONFIG_FILE} is larger than ${WORKTREE_CONFIG_MAX / 1024} KB` };
  let text: string;
  try { text = readFileSync(file, 'utf8'); } catch (e: any) { return { scripts: null, error: `can't read ${WORKTREE_CONFIG_FILE}: ${e?.message ?? e}` }; }
  const r = parseWorktreeScripts(text);
  return r.error ? { scripts: null, error: `${WORKTREE_CONFIG_FILE}: ${r.error}` } : r;
}

// ---------- 用哪个 shell、什么环境变量 ----------

/**
 * posix = Mac / Linux / WSL 里的项目：用户的登录 shell -lc；
 * cmd = 原生 Windows：cmd.exe /d /s /c；
 * wsl-win = AGA 在 WSL 里、副本在 Windows 盘上、agent 是 Windows 版：经互操作在 Windows 那边跑 cmd.exe
 */
export type ScriptMode = 'posix' | 'cmd' | 'wsl-win';

export function scriptModeFor(plat: Platform, worktreeDirLocal: string, taskEnv?: ProjectEnv): ScriptMode {
  if (plat === 'windows') return 'cmd';
  if (plat === 'wsl' && taskEnv?.kind !== 'wsl' && /^\/mnt\/[a-z](\/|$)/.test(worktreeDirLocal)) return 'wsl-win';
  return 'posix';
}

/** 我们给脚本的变量（wsl-win 时要列进 WSLENV；路径加 /p，让 WSL 换成 Windows 形式） */
const VAR_PATHS = ['AGA_WORKTREE_PATH', 'AGA_SOURCE_CHECKOUT_PATH'];
const VAR_PLAIN = ['AGA_WORKTREE_BRANCH', 'AGA_TASK_ID'];

/** 原生 Windows 上 cmd 看到的路径：用 WSL 里的 git 时 git 给的是 /mnt/c/... 形式，换回 C:\...；斜杠一律换成反斜杠 */
function cmdPath(p: string): string {
  const m = /^\/mnt\/([a-z])(\/.*)?$/.exec(p);
  if (m) return `${m[1].toUpperCase()}:${(m[2] ?? '\\').replace(/\//g, '\\')}`;
  return /^[A-Za-z]:[\\/]/.test(p) ? p.replace(/\//g, '\\') : p;
}

export interface ScriptVars { worktreeDir: string; sourceTop: string; branch: string; taskId: string }

/**
 * 脚本的环境变量：终端用的那份（去掉 Electron、agent 会话之类的变量），加上 AGA_WORKTREE_PATH（副本根目录）、
 * AGA_SOURCE_CHECKOUT_PATH（项目仓库根目录）、AGA_WORKTREE_BRANCH、AGA_TASK_ID。路径都传本机路径：
 * cmd 时换成 Windows 形式；wsl-win 时经 WSLENV 的 /p 由 WSL 换
 */
export function scriptEnvFor(mode: ScriptMode, v: ScriptVars, base: NodeJS.ProcessEnv = process.env, plat: Platform = hostPlatform): Record<string, string> {
  const env = terminalEnv(base, plat);
  const conv = mode === 'cmd' ? cmdPath : (p: string) => p;
  const ours: Record<string, string> = {
    AGA_WORKTREE_PATH: conv(v.worktreeDir),
    AGA_SOURCE_CHECKOUT_PATH: conv(v.sourceTop),
    AGA_WORKTREE_BRANCH: v.branch,
    AGA_TASK_ID: v.taskId,
  };
  for (const k of Object.keys(ours)) for (const key of Object.keys(env)) if (key.toUpperCase() === k) delete env[key];
  Object.assign(env, ours);
  if (mode === 'wsl-win') {
    const names = new Set([...VAR_PATHS, ...VAR_PLAIN]);
    const keep = (env.WSLENV ?? '').split(':').filter((e) => e && !names.has(e.split('/')[0]));
    env.WSLENV = [...keep, ...VAR_PATHS.map((k) => `${k}/p`), ...VAR_PLAIN].join(':');
  }
  return env;
}

/** posix 时用的 shell：用户的登录 shell 是常见的 POSIX shell 就用它，否则（fish、nu 等）用 /bin/sh */
const POSIX_SHELLS = new Set(['bash', 'zsh', 'sh', 'dash', 'ksh', 'mksh']);
export function posixShell(shell: string | null | undefined = process.env.SHELL): string {
  if (!shell) { try { shell = userInfo().shell; } catch { /* 没有 */ } }
  return shell && shell.startsWith('/') && POSIX_SHELLS.has(basename(shell)) && existsSync(shell) ? shell : '/bin/sh';
}

// ---------- 运行 ----------

export interface RunOpts {
  cwd: string;
  env: Record<string, string>;
  /** 整组命令一共可以跑多久 */
  timeoutMs: number;
  mode: ScriptMode;
  /** 有新输出时：到现在为止输出的最后 WORKTREE_LOG_MAX 个字符（调用方自己限频） */
  onOutput?: (logTail: string) => void;
  /** 中止 = 用户停下（stopped） */
  signal?: AbortSignal;
}

export interface RunResult {
  ok: boolean;
  /** 最后一条命令的退出码（被杀、起不来时 null；没有命令时 0） */
  code: number | null;
  timedOut: boolean;
  stopped: boolean;
  /** 失败、超时、停下时是第几条命令（从 0 开始） */
  failedStep?: number;
  log: string;
  ms: number;
}

/** 被杀之后等管道关上最多多久：后台进程自己另起了进程组、还拿着输出时不一直等 */
const CLOSE_GRACE = 2000;
/** posix：SIGTERM 之后多久补一个 SIGKILL */
const KILL_GRACE = 3000;

/** 起一条命令。wsl-win 的命令放在名字带标记的环境变量里（cmd 读命令行时展开），命令行里就有这个标记，停的时候按它找到 Windows 那边的进程 */
function spawnStep(cmd: string, o: RunOpts): { child: ChildProcess; marker?: string } {
  if (o.mode === 'posix') {
    return { child: spawn(posixShell(), ['-lc', cmd], { cwd: o.cwd, env: o.env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] }) };
  }
  if (o.mode === 'cmd') {
    return {
      child: spawn(o.env.ComSpec || process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${cmd}"`],
        { cwd: o.cwd, env: o.env, windowsHide: true, windowsVerbatimArguments: true, stdio: ['ignore', 'pipe', 'pipe'] }),
    };
  }
  // wsl-win：WSL 互操作拼 Windows 命令行时会把参数里的 " 改成 \"，cmd 不认。所以命令放进名字带标记的环境变量，
  // 外层 cmd 的参数里只有 %变量%（没有空格和引号，不会被改）。外层展开后的内容不再展开 %…%，但照样解析 ^ " & 之类：
  // 全部用 ^ 转义，外层原样起内层 cmd /d /s /c "<命令>"，由内层正常解析、展开
  const marker = `AGARUN${randomBytes(12).toString('hex')}`;
  const name = `AGA_RUN_${marker}`;
  const env = { ...o.env, [name]: cmdEscape(`cmd /d /s /c "${cmd}"`), WSLENV: [o.env.WSLENV, name].filter(Boolean).join(':') };
  return { child: spawn('cmd.exe', ['/d', '/c', `%${name}%`], { cwd: o.cwd, env, stdio: ['ignore', 'pipe', 'pipe'] }), marker };
}

/** cmd 的特殊字符前面加 ^：解析时当普通字符（引号也不再切换引号状态） */
export function cmdEscape(s: string): string {
  return s.replace(/[\^&|<>()"]/g, '^$&');
}

/** 还在跑的 posix 脚本的进程组（AGA 退出时一起结束，见 killAllScripts） */
const liveGroups = new Set<number>();

/**
 * AGA 退出前：立刻给所有还在跑的 posix 脚本进程组发 SIGKILL（退出后 SIGTERM 之后补的 SIGKILL 不会再发，
 * 不结束的话留下的 teardown 下次启动还会再跑一遍，和它同时跑）。wsl-win、cmd 的不在这里管
 */
export function killAllScripts(): void {
  for (const pid of liveGroups) { try { process.kill(-pid, 'SIGKILL'); } catch { /* 已经结束 */ } }
  liveGroups.clear();
}

/** 结束整棵进程树 */
function killTree(child: ChildProcess, mode: ScriptMode, marker?: string): void {
  const pid = child.pid;
  if (mode === 'posix') {
    if (!pid) return;
    try { process.kill(-pid, 'SIGTERM'); } catch { /* 已经结束 */ }
    setTimeout(() => { try { process.kill(-pid, 'SIGKILL'); } catch { /* 已经结束 */ } }, KILL_GRACE).unref();
    return;
  }
  if (mode === 'cmd') {
    if (pid) execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => {});
    return;
  }
  // wsl-win：结束 Linux 这边的互操作进程并不结束 Windows 那边的。按标记找到 cmd.exe，taskkill /T 连子进程一起结束
  if (marker && /^[A-Za-z0-9]{16,80}$/.test(marker)) {
    powershell(`Get-CimInstance Win32_Process -Filter "CommandLine LIKE '%${marker}%'" | Where-Object { $_.ProcessId -ne $PID } | ForEach-Object { taskkill.exe /PID $_.ProcessId /T /F | Out-Null }`, 30000)
      .catch((e) => console.error('worktree script: kill failed', e?.message ?? e))
      .finally(() => { try { child.kill('SIGKILL'); } catch { /* 已经结束 */ } });
  } else {
    try { child.kill('SIGKILL'); } catch { /* 已经结束 */ }
  }
}

/**
 * 按顺序运行 commands（每条一次 shell 调用），在 cwd 里、带 env；一条退出码不是 0 就停。
 * 超时算整组的；超时、中止时结束整棵进程树。输出（标准输出和错误合在一起，每条前面一行 "$ 命令"）只留最后 WORKTREE_LOG_MAX 个字符
 */
export async function runCommands(commands: string[], o: RunOpts): Promise<RunResult> {
  const start = Date.now();
  const deadline = start + Math.max(0, o.timeoutMs);
  let log = '';
  const append = (s: string) => {
    if (!s) return;
    log = (log + s).slice(-WORKTREE_LOG_MAX);
    o.onOutput?.(log);
  };
  const done = (r: Omit<RunResult, 'log' | 'ms'>): RunResult => ({ ...r, log, ms: Date.now() - start });

  for (let i = 0; i < commands.length; i++) {
    if (o.signal?.aborted) return done({ ok: false, code: null, timedOut: false, stopped: true, failedStep: i });
    const left = deadline - Date.now();
    if (left <= 0) return done({ ok: false, code: null, timedOut: true, stopped: false, failedStep: i });
    append(`${log && !log.endsWith('\n') ? '\n' : ''}$ ${commands[i]}\n`);
    const r = await runStep(commands[i], o, left, append);
    if (r.timedOut || r.stopped || r.code !== 0) {
      return done({ ok: false, code: r.code, timedOut: r.timedOut, stopped: r.stopped, failedStep: i });
    }
  }
  return done({ ok: true, code: 0, timedOut: false, stopped: false });
}

function runStep(cmd: string, o: RunOpts, timeoutMs: number, append: (s: string) => void): Promise<{ code: number | null; timedOut: boolean; stopped: boolean }> {
  return new Promise((resolveStep) => {
    let child: ChildProcess;
    let marker: string | undefined;
    try {
      ({ child, marker } = spawnStep(cmd, o));
    } catch (e: any) {
      append(`${e?.message ?? e}\n`);
      resolveStep({ code: null, timedOut: false, stopped: false });
      return;
    }
    const group = o.mode === 'posix' ? child.pid : undefined;
    if (group) liveGroups.add(group);
    let timedOut = false;
    let stopped = false;
    let killed = false;
    let exitCode: number | null = null;
    let finished = false;
    let graceTimer: NodeJS.Timeout | undefined;
    const dec = { out: new StringDecoder('utf8'), err: new StringDecoder('utf8') };
    child.stdout?.on('data', (b: Buffer) => append(dec.out.write(b)));
    child.stderr?.on('data', (b: Buffer) => append(dec.err.write(b)));

    const kill = () => {
      if (killed) return;
      killed = true;
      killTree(child, o.mode, marker);
    };
    const timer = setTimeout(() => { timedOut = true; kill(); }, timeoutMs);
    const onAbort = () => { stopped = true; kill(); };
    o.signal?.addEventListener('abort', onAbort, { once: true });

    const finish = () => {
      if (finished) return;
      finished = true;
      if (group) liveGroups.delete(group);
      clearTimeout(timer);
      if (graceTimer) clearTimeout(graceTimer);
      o.signal?.removeEventListener('abort', onAbort);
      append(dec.out.end() + dec.err.end());
      // 后台进程还拿着管道：不再读
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolveStep({ code: killed ? null : exitCode, timedOut, stopped });
    };
    child.on('error', (e) => {
      append(`${e.message}\n`);
      exitCode = null;
      finish();
    });
    child.on('exit', (code) => {
      exitCode = code;
      // 管道通常紧跟着关上；后台留下的进程拿着它时，最多再等 CLOSE_GRACE
      graceTimer = setTimeout(finish, CLOSE_GRACE);
    });
    child.on('close', finish);
    if (o.signal?.aborted) onAbort();
  });
}

// ---------- .worktreeinclude ----------

/** 复制的上限：文件数、字节数（超过就停，记下原因，副本照常建好） */
export const INCLUDE_MAX_FILES = 50000;
export const INCLUDE_MAX_BYTES = 2 * 1024 * 1024 * 1024;
const T_INCLUDE_GIT = 60000;
const INCLUDE_GIT_BUFFER = 64 * 1024 * 1024;

/** 一次并发 lstat 多少个 */
const MEASURE_BATCH = 64;

/**
 * 数一个条目里的文件和字节（文件夹、链接也算一个；不跟符号链接），超过剩下的额度就早停；返回 null = 超了。
 * 异步走：服务器和窗口在同一个进程里，WSL 的 /mnt/c、Windows 盘上一次 lstat 要几毫秒，同步走会卡住整个界面
 */
async function measure(p: string, budget: { files: number; bytes: number }): Promise<{ files: number; bytes: number } | null> {
  let st;
  try { st = await lstat(p); } catch { return { files: 0, bytes: 0 }; }
  let files = 1;
  let bytes = st.isFile() ? st.size : 0;
  if (files > budget.files || bytes > budget.bytes) return null;
  if (!st.isDirectory()) return { files, bytes };
  const dirs = [p];
  while (dirs.length) {
    const cur = dirs.pop()!;
    let ents: Dirent[] = [];
    try { ents = await readdir(cur, { withFileTypes: true }); } catch { /* 读不了的跳过 */ }
    files += ents.length;
    if (files > budget.files) return null;
    const regular: string[] = [];
    for (const e of ents) {
      if (e.isDirectory()) dirs.push(join(cur, e.name));
      else if (e.isFile()) regular.push(join(cur, e.name));
    }
    for (let i = 0; i < regular.length; i += MEASURE_BATCH) {
      const sizes = await Promise.all(regular.slice(i, i + MEASURE_BATCH).map((f) => lstat(f).then((x) => x.size, () => 0)));
      for (const n of sizes) bytes += n;
      if (bytes > budget.bytes) return null;
    }
  }
  return { files, bytes };
}

/** 额度的字节数给人看 */
function sizeText(n: number): string {
  return n >= 1024 ** 3 ? `${Math.round(n / 1024 ** 3 * 10) / 10} GB` : n >= 1024 ** 2 ? `${Math.round(n / 1024 ** 2)} MB` : `${n} bytes`;
}

/** entry 在副本里经过的上级文件夹有符号链接（副本的提交里 cfg 可能是指到外面的链接，复制会写到副本外面去） */
async function throughSymlink(top: string, entry: string): Promise<boolean> {
  let cur = top;
  for (const part of entry.split('/').slice(0, -1)) {
    cur = join(cur, part);
    try { if ((await lstat(cur)).isSymbolicLink()) return true; } catch { return false; }
  }
  return false;
}

/** 条目在仓库根目录里（不是绝对路径、没有 ..，解析之后也还在里面） */
function insideTop(top: string, entry: string): boolean {
  if (!entry || isAbsolute(entry) || /^[A-Za-z]:/.test(entry)) return false;
  if (entry.split(/[\\/]/).includes('..')) return false;
  const rel = relative(resolve(top), resolve(top, entry));
  return !!rel && !rel.startsWith('..') && !isAbsolute(rel);
}

/** git status --porcelain=v2 -z 里被忽略的条目（"! 路径"；文件夹以 / 结尾）。"2 " 记录后面还跟着一段原路径 */
export function parseIgnoredZ(out: string): string[] {
  const recs = out.split('\0');
  const res: string[] = [];
  for (let i = 0; i < recs.length; i++) {
    const r = recs[i];
    if (r.startsWith('! ')) res.push(r.slice(2));
    else if (r.startsWith('2 ')) i++;
  }
  return res;
}

/**
 * 被整个忽略的文件夹 dir（以 / 结尾）本身不匹配 .worktreeinclude 时，要不要进去找：
 * 有一条（不是取反的）规则明确写了 dir 里面的路径（build/config.json、/build/*.json）才进去；
 * .env、*.log 这种哪一层都能匹配的不算，免得把 node_modules 之类整个走一遍
 */
export function patternsReachInto(patterns: string[], dir: string): boolean {
  return patterns.some((raw) => {
    const p = raw.replace(/^\//, '');
    return !raw.startsWith('!') && !raw.startsWith('#') && p.length > dir.length && p.startsWith(dir);
  });
}

/** copyIncluded 的选项：alive 返回 false（任务删了）时尽早停下 */
export interface IncludeOpts {
  alive?: () => boolean;
  /** 测试用：额度（默认 INCLUDE_MAX_FILES / INCLUDE_MAX_BYTES） */
  maxFiles?: number;
  maxBytes?: number;
}

/**
 * 按项目仓库根目录的 .worktreeinclude（gitignore 写法）把文件复制到新副本的根目录：
 * 匹配 .worktreeinclude、又被仓库自己的忽略规则忽略、副本里还没有的（整个被忽略的文件夹算一条）。
 * 先用 git status --ignored=matching 列出仓库自己忽略的（没被跟踪的；整个被忽略的文件夹只列一条），
 * 再在一个临时的空仓库里用 git check-ignore 按 .worktreeinclude 的规则逐条判断（规则和 gitignore 完全一样）。
 * 只复制在副本里也被忽略的（副本的 .gitignore 来自它的起点提交，可能没有项目工作区里的规则），
 * 不经过副本里的符号链接写到副本外面去。
 * 项目没有 .worktreeinclude（或不是仓库）时返回 null；出错不抛，记在 error 里。
 * o.alive 返回 false（任务删了）时尽早停下，不再往（可能已经删掉的）副本里写
 */
export async function copyIncluded(projectCwdLocal: string, worktreeTopLocal: string, o: IncludeOpts = {}): Promise<WorktreeInclude | null> {
  const gone = () => !!o.alive && !o.alive();
  let topLocal: string;
  let C: string[];
  try {
    const ctx = await repoCtx(projectCwdLocal);
    if (!ctx) return null;
    topLocal = await localGitPath(ctx.top);
    C = ['-C', ctx.cdup || '.'];
  } catch (e: any) {
    console.error('worktreeinclude: repo lookup failed', e?.message ?? e);
    return null;
  }
  let include: string;
  try {
    const f = join(topLocal, WORKTREE_INCLUDE_FILE);
    if (!statSync(f).isFile()) return null;
    include = readFileSync(f, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  } catch { return null; }

  const opts = { timeoutMs: T_INCLUDE_GIT, maxBuffer: INCLUDE_GIT_BUFFER, env: { GIT_OPTIONAL_LOCKS: '0' } };
  const fail = (what: string, r: { stderr: string; timedOut?: boolean; overflow?: boolean }) =>
    (r.timedOut ? `${what} timed out` : r.overflow ? `${what}: too much output` : r.stderr.trim() || `${what} failed`).slice(0, 500);
  let scratch: string | null = null;
  try {
    // 1. 仓库自己的规则忽略的、没被跟踪的条目（-C 之后在仓库根目录，路径相对那里）
    const st = await gitRun(projectCwdLocal, [...C, '-c', 'core.fsmonitor=false', 'status', '--porcelain=v2', '-z', '--ignored=matching', '--untracked-files=all', '--no-renames', '--ignore-submodules=all'], opts);
    if (st.code !== 0 || st.overflow) return { entries: 0, error: fail('git status', st) };
    const ignored = parseIgnoredZ(st.stdout).filter((e) => insideTop(topLocal, e.replace(/\/+$/, '')));
    if (!ignored.length) return { entries: 0 };

    // 2. 临时的空仓库：.gitignore 就是 .worktreeinclude；不读全局的忽略文件（指向一个不存在的文件）
    scratch = mkdtempSync(join(tmpdir(), 'aga-wtinc-'));
    writeFileSync(join(scratch, '.gitignore'), include);
    const init = await gitRun(scratch, ['init', '-q'], opts);
    if (init.code !== 0) return { entries: 0, error: fail('git init', init) };
    const X = ['-c', 'core.excludesFile=.git/aga-none', '-c', 'core.fsmonitor=false'];
    const match = async (paths: string[]): Promise<Set<string> | string> => {
      const r = await gitRun(scratch!, [...X, 'check-ignore', '-z', '--stdin', '--no-index'], { ...opts, input: paths.join('\0') + '\0' });
      return r.code === 0 || r.code === 1 ? new Set(r.stdout.split('\0').filter(Boolean)) : fail('git check-ignore', r);
    };
    const hit = await match(ignored);
    if (typeof hit === 'string') return { entries: 0, error: hit };
    let wanted = ignored.filter((e) => hit.has(e));

    // 3. 整个被忽略、本身不匹配的文件夹：规则明确写了里面的路径时，进去按 .worktreeinclude 列出匹配的文件
    const patterns = include.split('\n').map((l) => l.trim()).filter(Boolean);
    const reach = ignored.filter((e) => e.endsWith('/') && !hit.has(e) && patternsReachInto(patterns, e));
    if (reach.length) {
      const exFrom = await gitPath(join(scratch, '.gitignore'));
      const ls = await gitRun(projectCwdLocal, [...C, '-c', 'core.fsmonitor=false', 'ls-files', '-z', '--others', '--ignored', `--exclude-from=${exFrom}`, '--', ...reach.map((d) => `:(literal)${d}`)], opts);
      if (ls.code === 0 && !ls.overflow) wanted.push(...ls.stdout.split('\0').filter((e) => e && insideTop(topLocal, e)));
      else console.error(`worktreeinclude: ${fail('git ls-files', ls)}`);
    }
    if (!wanted.length || gone()) return { entries: 0 };

    let entries = 0;
    let failed = 0;
    let firstError = '';
    const problems: string[] = [];
    // 4. 副本里已经有了的不覆盖；上级文件夹在副本里是符号链接的不复制（会写到副本外面；git check-ignore 碰到它也会整个失败）
    const fresh: string[] = [];
    for (const raw of wanted) {
      const entry = raw.replace(/\/+$/, '');
      if (await throughSymlink(worktreeTopLocal, entry)) { failed++; firstError ||= `${entry}: path goes through a symlink in the worktree`; continue; }
      try { await lstat(join(worktreeTopLocal, entry)); continue; } catch { /* 没有 */ }
      fresh.push(raw);
    }
    // 5. 只复制在副本里也被忽略的：不然复制过去就成了没提交的新文件（算进待应用、agent 的 git add -A 会把它提交上去）
    if (fresh.length) {
      const chk = await gitRun(worktreeTopLocal, ['-c', 'core.fsmonitor=false', 'check-ignore', '-z', '--stdin'], { ...opts, input: fresh.join('\0') + '\0' });
      if (chk.code !== 0 && chk.code !== 1) return { entries: 0, error: fail('git check-ignore (worktree)', chk) };
      const there = new Set(chk.stdout.split('\0').filter(Boolean));
      const notIgnored = fresh.filter((e) => !there.has(e));
      if (notIgnored.length) problems.push(`${notIgnored.length} item(s) not copied: not ignored in the worktree (${notIgnored[0]})`);
      wanted = fresh.filter((e) => there.has(e));
    } else wanted = [];

    // 6. 复制。一条太大（超过剩下的额度）就跳过它，接着复制后面的（小的 .env 之类）
    const maxFiles = o.maxFiles ?? INCLUDE_MAX_FILES;
    const maxBytes = o.maxBytes ?? INCLUDE_MAX_BYTES;
    const budget = { files: maxFiles, bytes: maxBytes };
    const wtReal = wanted.length ? await realpath(worktreeTopLocal) : worktreeTopLocal;
    let skipped = 0;
    let firstSkipped = '';
    for (const raw of wanted) {
      if (gone()) break;
      const entry = raw.replace(/\/+$/, '');
      const src = join(topLocal, entry);
      const dst = join(worktreeTopLocal, entry);
      const size = budget.files > 0 && budget.bytes > 0 ? await measure(src, budget) : null;
      if (!size) { skipped++; firstSkipped ||= entry; continue; }
      if (gone()) break;
      try {
        await mkdir(dirname(dst), { recursive: true });
        // 上面查过没有符号链接；再按真实路径确认一次还在副本里
        const rel = relative(wtReal, await realpath(dirname(dst)));
        if (rel.startsWith('..') || isAbsolute(rel)) { failed++; firstError ||= `${entry}: outside the worktree`; continue; }
        await cp(src, dst, { recursive: true, errorOnExist: false, force: false, verbatimSymlinks: true, preserveTimestamps: true });
        budget.files -= size.files;
        budget.bytes -= size.bytes;
        entries++;
      } catch (e: any) {
        failed++;
        firstError ||= `${entry}: ${e?.message ?? e}`;
      }
    }
    if (skipped) problems.unshift(`skipped ${skipped} item(s) over the copy limit (${maxFiles} files / ${sizeText(maxBytes)}), first: ${firstSkipped}`);
    if (failed) problems.push(`${failed} item(s) could not be copied (${firstError})`);
    const error = problems.length ? problems.join('; ').slice(0, 500) : undefined;
    if (error) console.error(`worktreeinclude: ${error}`);
    return error ? { entries, error } : { entries };
  } catch (e: any) {
    console.error('worktreeinclude: copy failed', e?.message ?? e);
    return { entries: 0, error: String(e?.message ?? e).slice(0, 500) };
  } finally {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  }
}

/** 测试用 */
export const _internals = { cmdPath, insideTop, cmdEscape };
