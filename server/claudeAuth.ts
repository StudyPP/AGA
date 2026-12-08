// AGA 启动的 Claude Code 用什么登录。
// 用户可以自己运行 `claude setup-token` 拿到一年期的令牌，设成用户环境变量 AGA_CLAUDE_CODE_OAUTH_TOKEN：
// AGA 只在自己启动的 Claude Code 进程里把它换成 CLAUDE_CODE_OAUTH_TOKEN（不用刷新，几个进程同时跑也不会把登录弄丢）。
// AGA 不要、不存、不记录、不发送这个令牌：它只在这里读出来、放进子进程的环境变量。不写日志、错误、诊断、命令行，界面只拿到来源。
import { execFile } from 'node:child_process';
import type { ClaudeAuthInfo } from '../shared/types.ts';
import { childEnv, isOnWindowsDrive, loginShellVars, platform } from './platform.ts';

export const AGA_TOKEN_VAR = 'AGA_CLAUDE_CODE_OAUTH_TOKEN';
export const TOKEN_VAR = 'CLAUDE_CODE_OAUTH_TOKEN';
/** 环境里有它们时 Claude Code 先用它们，令牌和登录都不用（按 Claude Code 自己的优先顺序） */
const OVERRIDES = ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY'] as const;

/** token 只在服务端拼子进程环境时用，不能放进状态、日志 */
export interface ClaudeAuth extends ClaudeAuthInfo { token?: string }

/** 只认像令牌的值：去掉首尾空白和引号，必须是可见的 ASCII、长度合理（不合格的当没设） */
export function cleanToken(v: string | null | undefined): string | undefined {
  if (typeof v !== 'string') return undefined;
  const s = v.trim().replace(/^(["'])(.*)\1$/, '$2').trim();
  return /^[\x21-\x7e]{20,4096}$/.test(s) ? s : undefined;
}

export interface AuthSources {
  /** Claude Code 会拿到的环境（AGA 自己的环境）：看 CLAUDE_CODE_OAUTH_TOKEN 和 ANTHROPIC_* */
  env: NodeJS.ProcessEnv;
  /** AGA 启动时本进程环境里的 AGA_CLAUDE_CODE_OAUTH_TOKEN（启动时已从 process.env 删掉） */
  startup?: string;
  /** Windows 用户环境变量（注册表 HKCU\Environment）：字符串 = 值，null = 读到了、没设，undefined = 没读或读不出 */
  registry?: string | null;
  /** 注册表读到了就以它为准（Windows：启动时带进来的值可能已经被用户改了或删了） */
  registryWins?: boolean;
  /** Mac / Linux 登录 shell 里的值 */
  shell?: Record<string, string | undefined>;
}

/** 按顺序找：AGA 的变量（Windows 上注册表为准；其他：启动时的环境 → 注册表 → 登录 shell），其次已有的 CLAUDE_CODE_OAUTH_TOKEN，都没有就照常用登录 */
export function resolveClaudeAuth(s: AuthSources): ClaudeAuth {
  const nonEmpty = (k: string) => typeof s.env[k] === 'string' && s.env[k]!.trim() !== '';
  const over = OVERRIDES.find(nonEmpty);
  const extra = over ? { overriddenBy: over } : {};
  const aga = s.registryWins && s.registry !== undefined
    ? cleanToken(s.registry)
    : cleanToken(s.startup) ?? cleanToken(s.registry) ?? cleanToken(s.shell?.[AGA_TOKEN_VAR]);
  if (aga) return { source: 'aga-token', token: aga, ...extra };
  const own = cleanToken(s.env[TOKEN_VAR]) ?? cleanToken(s.shell?.[TOKEN_VAR]);
  if (own) return { source: 'env-token', token: own, ...extra };
  return { source: 'login', ...extra };
}

/** 给界面的部分（不带令牌） */
export const publicAuth = (a: ClaudeAuth): ClaudeAuthInfo => ({ source: a.source, ...(a.overriddenBy ? { overriddenBy: a.overriddenBy } : {}) });

/** reg query 的输出里取一个值（REG_SZ / REG_EXPAND_SZ） */
export function parseRegValue(out: string, name: string): string | null {
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = new RegExp(`^\\s*${esc}\\s+REG_(?:EXPAND_)?SZ\\s+(.*?)\\s*$`, 'mi').exec(out);
  return m ? m[1] : null;
}

/**
 * 从注册表读当前用户的一个环境变量（用户设了、改了、删了之后不用重启 AGA 就能读到）。
 * 值 = 设了；null = reg 跑了、没有这个值（退出码 1）；undefined = 读不出（reg 启动不了、超时）。不带输出
 */
export function readUserEnvVar(name: string): Promise<string | null | undefined> {
  if (platform !== 'windows' && platform !== 'wsl') return Promise.resolve(undefined);
  return new Promise((resolve) => {
    try {
      execFile(platform === 'windows' ? 'reg' : 'reg.exe', ['query', 'HKCU\\Environment', '/v', name],
        { encoding: 'utf8', timeout: 5000, windowsHide: true, maxBuffer: 256 * 1024 },
        (err, stdout) => {
          if (!err) return resolve(parseRegValue(stdout, name));
          const e = err as { code?: unknown; killed?: boolean };
          resolve(e.code === 1 && !e.killed ? null : undefined);
        });
    } catch { resolve(undefined); }
  });
}

const CACHE_MS = 30_000;
let cache: { at: number; auth: ClaudeAuth } | null = null;
let reading: Promise<ClaudeAuth> | null = null;
/** 测试时换掉注册表读取 */
let regReader: (name: string) => Promise<string | null | undefined> = readUserEnvVar;
export function setRegistryReader(f: ((name: string) => Promise<string | null | undefined>) | null) { regReader = f ?? readUserEnvVar; cache = null; }

/**
 * 启动时本进程环境里的 AGA_CLAUDE_CODE_OAUTH_TOKEN：拿出来后从 process.env 删掉（Windows 上不分大小写），
 * 这样 Codex、终端、git 等别的子进程都拿不到它，只有 claudeEnv 把它作为 CLAUDE_CODE_OAUTH_TOKEN 交给 Claude Code
 */
let startupToken: string | undefined;
for (const k of Object.keys(process.env)) {
  if (k.toUpperCase() !== AGA_TOKEN_VAR) continue;
  startupToken ??= process.env[k];
  delete process.env[k];
}
/** 测试用：换掉启动时读到的值 */
export function setStartupToken(v: string | undefined) { startupToken = v; cache = null; }

/** 子进程的基础环境：和平时一样（去掉 AppImage 的变量） */
const baseEnv = (): NodeJS.ProcessEnv => childEnv() ?? process.env;

/** 现在的登录方式（缓存 30 秒；fresh = 重新读注册表） */
export function claudeAuth(fresh = false): Promise<ClaudeAuth> {
  if (!fresh && cache && Date.now() - cache.at < CACHE_MS) return Promise.resolve(cache.auth);
  if (reading) return reading;
  const env = baseEnv();
  // Windows / WSL 每次都读注册表：用户改了、删了变量后不用重启 AGA
  const needReg = platform === 'windows' || platform === 'wsl';
  reading = (needReg ? regReader(AGA_TOKEN_VAR).catch(() => undefined) : Promise.resolve(undefined))
    .then((registry) => {
      // Windows 上注册表为准（启动时的值只在读不出注册表时用）；WSL 里的启动值来自 WSL 自己的环境，不被注册表盖掉
      const auth = resolveClaudeAuth({ env, startup: startupToken, registry, registryWins: platform === 'windows', shell: loginShellVars });
      cache = { at: Date.now(), auth };
      return auth;
    })
    .finally(() => { reading = null; });
  return reading;
}

/** 上次读到的（没读过时 null）：状态里用，不等 */
export const cachedClaudeAuth = (): ClaudeAuth | null => cache?.auth ?? null;

/**
 * 子进程是哪一种：local = 同一边直接运行；win-from-wsl = WSL 里启动 Windows 程序（WSLENV 要 /w）；
 * wsl-from-win = Windows 上经 wsl.exe 启动 WSL 里的程序（WSLENV 要 /u）；wsl-from-wsl = WSL 里经 wsl.exe 去别的发行版（两边都传）
 */
export type ClaudeTarget = 'local' | 'win-from-wsl' | 'wsl-from-win' | 'wsl-from-wsl';

/** 本机启动的程序：WSL 下 Windows 盘上的 / .exe 是 Windows 程序 */
export function localTarget(cmd: string, plat: string = platform): ClaudeTarget {
  return plat === 'wsl' && (isOnWindowsDrive(cmd) || /\.exe$/i.test(cmd)) ? 'win-from-wsl' : 'local';
}

/**
 * 给 Claude Code 子进程的环境：去掉 AGA_CLAUDE_CODE_OAUTH_TOKEN 本身；有令牌时设成 CLAUDE_CODE_OAUTH_TOKEN，
 * 跨 WSL 边界时列进 WSLENV。ANTHROPIC_API_KEY 等不动（只在界面上提示它们会盖过令牌）
 */
export function claudeEnv(base: NodeJS.ProcessEnv, auth: ClaudeAuth | null, target: ClaudeTarget = 'local'): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const k of Object.keys(env)) if (k.toUpperCase() === AGA_TOKEN_VAR) delete env[k];
  const names = new Set([AGA_TOKEN_VAR, TOKEN_VAR]);
  const wslenv = (env.WSLENV ?? '').split(':').filter((e) => e && !names.has(e.split('/')[0]));
  if (auth?.token) {
    env[TOKEN_VAR] = auth.token;
    const flag = target === 'win-from-wsl' ? '/w' : target === 'wsl-from-win' ? '/u' : target === 'wsl-from-wsl' ? '' : null;
    if (flag !== null) wslenv.push(`${TOKEN_VAR}${flag}`);
  }
  if (wslenv.length) env.WSLENV = wslenv.join(':');
  else delete env.WSLENV;
  return env;
}

/** 本机启动 Claude Code 时的环境（会按需读注册表） */
export async function claudeChildEnv(cmd: string, base: NodeJS.ProcessEnv = baseEnv()): Promise<NodeJS.ProcessEnv> {
  return claudeEnv(base, await claudeAuth(), localTarget(cmd));
}
