// Claude Code 用什么登录由它自己决定：AGA 不读、不存、不转交任何 Claude 令牌，也不替它设 CLAUDE_CODE_OAUTH_TOKEN。
// 用户自己设的 CLAUDE_CODE_OAUTH_TOKEN 和别的环境变量一样原样传给子进程，由 Claude Code 自己读。
// 这里只看几个变量在不在（只看有没有，不看值），给设置页显示：
// - 一般看 AGA 自己的环境（Claude Code 从 AGA 继承的就是它）；
// - Mac / 从应用菜单打开的 Linux 桌面版：再看登录 shell 里有没有（配置文件里设了、AGA 却看不到的情况）；
// - AGA 在 WSL 里、用的是 Windows 版 claude.exe：看 Windows 那边（claude.exe 拿到的是 Windows 的变量，不是 WSL 的）。
// 子进程只打印固定的记号（1 或变量的序号），变量的值从不经过 AGA。
import { execFile } from 'node:child_process';
import type { ClaudeAuthInfo } from '../shared/types.ts';

export const TOKEN_VAR = 'CLAUDE_CODE_OAUTH_TOKEN';
/** 旧版 AGA 用过的变量：现在不用了，只看在不在，好提示用户改用 CLAUDE_CODE_OAUTH_TOKEN */
export const OLD_AGA_VAR = 'AGA_CLAUDE_CODE_OAUTH_TOKEN';
/** 环境里有它们时 Claude Code 先用它们，令牌和登录都不用（按 Claude Code 自己的优先顺序） */
const OVERRIDES = ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY'] as const;

/** 变量设了（不为空）：只看长度，值不拿出来、不记、不传 */
const isSet = (env: NodeJS.ProcessEnv, k: string) => (env[k]?.length ?? 0) > 0;

// ---------- 登录 shell 里有没有（Mac、Linux 桌面版） ----------

/** 登录 shell 的配置文件里设了哪些（只有有没有） */
export interface ProfileVars { token: boolean; old: boolean }

const PROFILE_MARK = '__AGA_CCVARS__';
/**
 * 接在读 PATH 的那条登录 shell 命令后面（先用 ; 隔开）：交给 /bin/sh 用 ${名字:+1} 展开，
 * 设了（不为空）只打印 1，没设打印空串，值本身不会出现在输出里。
 * 用 /bin/sh 而不是登录 shell 自己：fish 等不认 ${…:+…}；sh 只看得到导出了的变量，正好是 Claude Code 能拿到的那些。
 */
export const PROFILE_VARS_CMD = `/bin/sh -c 'printf "${PROFILE_MARK}%s.%s${PROFILE_MARK}" "\${${TOKEN_VAR}:+1}" "\${${OLD_AGA_VAR}:+1}"'`;

/** 解析 PROFILE_VARS_CMD 的输出：只认 1 和空，别的（没有记号、内容不对）一律当没读到 */
export function parseProfileVars(out: string): ProfileVars | null {
  const m = new RegExp(`${PROFILE_MARK}(1?)\\.(1?)${PROFILE_MARK}`).exec(out);
  return m ? { token: m[1] === '1', old: m[2] === '1' } : null;
}

let profileVars: ProfileVars | null = null;
/** 启动时读登录 shell 的那一段（platform.ts）记下结果 */
export function setProfileVars(v: ProfileVars | null): void { profileVars = v ? { token: !!v.token, old: !!v.old } : null; }
export function getProfileVars(): ProfileVars | null { return profileVars; }

// ---------- Windows 那边有没有（AGA 在 WSL 里、用 Windows 版 claude.exe 时） ----------

/** 在 Windows 那边要看的变量；输出里用序号代替名字 */
const WIN_VARS = [TOKEN_VAR, OLD_AGA_VAR, ...OVERRIDES] as const;
const WIN_MARK = (i: number) => `__AGA_V${i}__`;

/** 交给 cmd.exe /c 的一行：每个设了的变量打印一个固定记号（cmd 的 if defined 不展开值） */
export const WINDOWS_VARS_CMD = WIN_VARS.map((k, i) => `(if defined ${k} echo ${WIN_MARK(i)})`).join(' & ');

/** 解析 WINDOWS_VARS_CMD 的输出 → 设了的变量名（只认记号） */
export function parseWindowsVars(out: string): Set<string> {
  const got = new Set<string>();
  WIN_VARS.forEach((k, i) => { if (out.split(/\r?\n/).some((l) => l.trim() === WIN_MARK(i))) got.add(k); });
  return got;
}

/** AGA 在 WSL 里时，这个 Claude Code 是不是 Windows 程序（没找到时也按 Windows 版算：WSL 上 AGA 只自动找 Windows 版） */
export function usesWindowsClaude(platform: string, ccPath: string | null): boolean {
  if (platform !== 'wsl') return false;
  return !ccPath || /\.exe$/i.test(ccPath) || /^\/mnt\/[a-z]\//i.test(ccPath);
}

/** 在 Windows 那边运行 cmd.exe（从 Windows 盘上的目录启动，免得 cmd 报 UNC 路径的警告）；只返回标准输出 */
function runCmdExe(cwd: string): (line: string) => Promise<string> {
  return (line) => new Promise((resolve, reject) => {
    execFile('cmd.exe', ['/d', '/c', line], { cwd, encoding: 'utf8', timeout: 10_000, windowsHide: true }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });
}

// ---------- 合起来 ----------

/** 从一组“设了的变量名”得出给设置页的信息 */
function infoOf(has: (k: string) => boolean): ClaudeAuthInfo {
  const over = OVERRIDES.find((k) => has(k));
  return {
    source: has(TOKEN_VAR) ? 'env-token' : 'login',
    ...(over ? { overriddenBy: over } : {}),
    ...(has(OLD_AGA_VAR) ? { oldAgaVar: true as const } : {}),
  };
}

/**
 * Claude Code 会拿到的环境里有哪些和登录有关的变量（只有有没有）。
 * profile：登录 shell 里有没有（见 PROFILE_VARS_CMD）。旧变量只设在配置文件里也算（旧版 AGA 从登录 shell 读它）；
 * 令牌只设在配置文件里、AGA 的环境里没有时标 profileOnly：Claude Code 从 AGA 启动时拿不到它。
 */
export function claudeAuthInfo(env: NodeJS.ProcessEnv = process.env, profile: ProfileVars | null = profileVars): ClaudeAuthInfo {
  const info = infoOf((k) => isSet(env, k));
  if (profile?.old && !info.oldAgaVar) info.oldAgaVar = true;
  if (profile?.token && info.source === 'login') info.profileOnly = true;
  return info;
}

export interface ClaudeAuthProbe {
  /** 现在的情况（不启动进程：Windows 那边用上次看到的） */
  info(ccPath: string | null): ClaudeAuthInfo;
  /** 重新看一次 Windows 那边（检测 agent 时调用；不是 WSL + Windows 版 claude.exe 时什么都不做） */
  refresh(ccPath: string | null): void;
}

export interface ClaudeAuthProbeOptions {
  platform: string;
  /** Windows 那边运行 cmd.exe 的目录（WSL 下是 Windows 用户目录或 /mnt/c） */
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** 运行 cmd.exe /d /c <line>，返回标准输出（测试时换成假的） */
  run?: (line: string) => Promise<string>;
  /** Windows 那边的结果变了（设置页要重画） */
  onChange?: () => void;
  /** 结果最多用多久（毫秒），过了下次 info() 时在后台再看一次 */
  maxAgeMs?: number;
  now?: () => number;
}

/** 按平台和 Claude Code 的位置决定看哪边的变量；Windows 那边的结果记下来，检测 agent 时或过期后在后台更新 */
export function claudeAuthProbe(o: ClaudeAuthProbeOptions): ClaudeAuthProbe {
  const env = o.env ?? process.env;
  const run = o.run ?? runCmdExe(o.cwd ?? '/mnt/c');
  const now = o.now ?? Date.now;
  const maxAge = o.maxAgeMs ?? 5 * 60_000;
  let win: { names: Set<string>; at: number } | null = null;
  /** 上次看失败的时间（null = 没失败过） */
  let failedAt: number | null = null;
  let busy = false;
  const key = (s: Set<string>) => [...s].sort().join(',');
  const start = () => {
    if (busy) return;
    busy = true;
    run(WINDOWS_VARS_CMD).then((out) => {
      const names = parseWindowsVars(out);
      const changed = !win || key(win.names) !== key(names);
      win = { names, at: now() };
      if (changed) o.onChange?.();
    }, () => { failedAt = now(); }).finally(() => { busy = false; });
  };
  return {
    info(ccPath) {
      if (!usesWindowsClaude(o.platform, ccPath)) return claudeAuthInfo(env);
      // 还没看过、或结果太旧：后台再看（失败后也隔一阵再试）。没结果前按 WSL 自己的环境（WSLENV 带过去的那些 claude.exe 也拿得到）
      if ((!win || now() - win.at > maxAge) && (failedAt === null || now() - failedAt > maxAge)) start();
      const names = win?.names;
      const info = names ? infoOf((k) => names.has(k)) : infoOf((k) => isSet(env, k));
      return { ...info, windowsSide: true };
    },
    refresh(ccPath) {
      if (usesWindowsClaude(o.platform, ccPath)) { failedAt = null; start(); }
    },
  };
}
