// Antigravity 命令行（agy）登录了没有。没登录时 agy -p 会打开浏览器登录页、等用户把验证码粘贴回终端，
// AGA 运行它时没有终端可粘贴，运行就一直卡着：运行前先问一句（agy login --status，零点几秒），没登录就直接说怎么登录。
// 同一台机器上 Windows 版和 WSL 里的 agy 登录是分开的（WSL 里启动的 Windows 版也读不到 Windows 那边保存的登录）
import { spawn, type ChildProcess } from 'node:child_process';
import type { ProjectEnv } from '../shared/types.ts';
import { spawnInEnv } from './ssh.ts';
import { wslCommand } from './wsl.ts';

export type SignInState = 'in' | 'out' | 'unknown';

/**
 * login --status 的结果：退出码 0 = 登录了；输出里说 not signed in = 没登录。
 * 别的（旧版本没有 login 命令、出错、超时）都算不知道：照常运行，不拦
 */
export function parseSignInStatus(code: number | null, out: string): SignInState {
  if (code === 0) return 'in';
  return /not signed in|not logged in/i.test(out) ? 'out' : 'unknown';
}

/**
 * 问 agy 登录了没有（env：WSL / SSH 项目在那边问那边的 agy）。
 * cwd：本机运行时在哪个目录里问（和真正运行时一样：WSL 里启动的 Windows 版 agy 在 Linux 目录里读不到保存的登录）
 */
export function agSignInState(exe: string, env?: ProjectEnv | null, cwd?: string, timeoutMs = 15000): Promise<SignInState> {
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      // 标准输入关掉：agy 在 Windows 上会一直等它
      child = env ? spawnInEnv(env, exe, ['login', '--status'], { stdio: ['ignore', 'pipe', 'pipe'] })
        : spawn(exe, ['login', '--status'], { ...(cwd ? { cwd } : {}), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch { resolve('unknown'); return; }
    let out = '';
    const add = (d: Buffer) => { if (out.length < 4000) out += String(d); };
    child.stdout?.on('data', add);
    child.stderr?.on('data', add);
    const timer = setTimeout(() => { child.kill(); resolve('unknown'); }, timeoutMs);
    child.on('error', () => { clearTimeout(timer); resolve('unknown'); });
    child.on('close', (code) => { clearTimeout(timer); resolve(parseSignInStatus(code, out)); });
  });
}

/** 登录用的命令：在终端里运行它，浏览器里登录后把验证码粘贴回终端（显示给用户、复制用） */
export interface SignInCommand {
  /** 在哪里运行：本机、WSL 发行版里、SSH 主机上 */
  where: 'local' | 'wsl' | 'ssh';
  /** WSL 发行版名 / SSH 主机 */
  place?: string;
  /** 给人看、复制的命令 */
  text: string;
  /** 在 AGA 服务所在的这台机器上开终端运行的程序和参数（SSH 项目没有：要连过去，让用户自己来） */
  run?: { file: string; args: string[] };
}

const quoteFor = (exe: string) => (/\\/.test(exe) ? `& "${exe}"` : /\s/.test(exe) ? `"${exe}"` : exe);

/** 三个内置 agent 的登录命令的参数 */
export const LOGIN_ARGS: Record<'cc' | 'cx' | 'ag', string[]> = { cc: ['auth', 'login'], cx: ['login'], ag: ['login'] };

export function signInCommand(exe: string, env?: ProjectEnv | null, args: string[] = LOGIN_ARGS.ag): SignInCommand {
  const text = [quoteFor(exe), ...args].join(' ');
  if (env?.kind === 'ssh') return { where: 'ssh', place: env.host, text };
  if (env?.kind === 'wsl') {
    const c = wslCommand(env, exe, args, env.path);
    return { where: 'wsl', place: env.distro, text, run: { file: c.cmd, args: c.args } };
  }
  return { where: 'local', text, run: { file: exe, args } };
}

// ---------- WSL 里的 agent 登录了没有（一次连过去问完三个）----------

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const STATUS_ARGS: Record<'cc' | 'cx' | 'ag', string> = { cc: 'auth status', cx: 'login status', ag: 'login --status' };

/**
 * 在发行版里跑的脚本：每个找到的 agent 问一次登录状态（都不调用模型、不花额度），
 * 再看有没有 bubblewrap（Linux 上 Codex 的沙盒要用）和用哪个包管理器装
 */
export function statusScript(paths: Partial<Record<'cc' | 'cx' | 'ag', string>>): string {
  const lines: string[] = [];
  for (const id of ['cc', 'cx', 'ag'] as const) {
    const exe = paths[id];
    if (!exe) continue;
    lines.push(`out=$(timeout -k 5 20 ${shq(exe)} ${STATUS_ARGS[id]} </dev/null 2>&1); echo "${id}_code=$?"; printf '${id}_out=%s\\n' "$(printf '%s' "$out" | head -c 3000 | tr '\\n\\r' '  ')"`);
  }
  lines.push('command -v bwrap >/dev/null 2>&1 && echo bwrap=1 || echo bwrap=0');
  lines.push('for p in apt-get dnf pacman zypper apk; do command -v $p >/dev/null 2>&1 && { echo pkg=$p; break; }; done');
  // 跑完了的记号（没有它 = 半路出错、超时：结果不可信）；也让脚本以 0 退出（上面的循环没找到包管理器时是 1）
  lines.push('echo done=1');
  return lines.join('\n');
}

/** ok = 脚本跑完了；没跑完时 bwrap 按“有”算（不确定时不提示去装） */
export interface EnvStatus { ok: boolean; signIn: Partial<Record<'cc' | 'cx' | 'ag', SignInState>>; bwrap: boolean; pkg?: string }

export function parseStatus(out: string): EnvStatus {
  const kv = new Map<string, string>();
  for (const l of out.split('\n')) { const i = l.indexOf('='); if (i > 0) kv.set(l.slice(0, i).trim(), l.slice(i + 1)); }
  const signIn: EnvStatus['signIn'] = {};
  for (const id of ['cc', 'cx', 'ag'] as const) {
    if (!kv.has(`${id}_code`)) continue;
    const code = Number(kv.get(`${id}_code`));
    const text = kv.get(`${id}_out`) ?? '';
    signIn[id] = id === 'cc'
      ? (/"loggedIn"\s*:\s*true/.test(text) ? 'in' : /"loggedIn"\s*:\s*false|not logged in/i.test(text) ? 'out' : 'unknown')
      : id === 'cx' ? (code === 0 && /logged in/i.test(text) && !/not logged in/i.test(text) ? 'in' : /not logged in/i.test(text) ? 'out' : 'unknown')
      : parseSignInStatus(code, text);
  }
  const pkg = kv.get('pkg')?.trim();
  const ok = kv.get('done')?.trim() === '1';
  return { ok, signIn, bwrap: kv.has('bwrap') ? kv.get('bwrap')!.trim() === '1' : true, ...(pkg && /^[\w-]+$/.test(pkg) ? { pkg } : {}) };
}

/** 装 bubblewrap 的命令（按发行版的包管理器；不知道时按 apt） */
export function bwrapInstall(pkg?: string): string {
  return pkg === 'dnf' ? 'sudo dnf install bubblewrap' : pkg === 'pacman' ? 'sudo pacman -S bubblewrap'
    : pkg === 'zypper' ? 'sudo zypper install bubblewrap' : pkg === 'apk' ? 'sudo apk add bubblewrap' : 'sudo apt install bubblewrap';
}
