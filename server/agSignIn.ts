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

export function signInCommand(exe: string, env?: ProjectEnv | null): SignInCommand {
  if (env?.kind === 'ssh') return { where: 'ssh', place: env.host, text: `${quoteFor(exe)} login` };
  if (env?.kind === 'wsl') {
    const c = wslCommand(env, exe, ['login'], env.path);
    return { where: 'wsl', place: env.distro, text: `${quoteFor(exe)} login`, run: { file: c.cmd, args: c.args } };
  }
  return { where: 'local', text: `${quoteFor(exe)} login`, run: { file: exe, args: ['login'] } };
}
