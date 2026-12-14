// 项目的额外文件夹：每次运行时换成这次运行的 agent 认得的路径写法（和 agentCwd 的选法一样）。
import { relative, isAbsolute, join } from 'node:path';
import { pathInside, pathsOverlap, samePath } from '../shared/projectFolders.ts';
import type { ProjectEnv } from '../shared/types.ts';
import { windowsToWslPath } from './git.ts';
import { parseSshUri } from './ssh.ts';
import { parseWslUnc } from './wsl.ts';

export interface RunDirsCtx {
  /** agent 在哪运行：ssh = 远程主机，wsl = 发行版里的 Linux agent；没有 = 本机（含退回用 Windows 版的 winFallback） */
  env?: ProjectEnv | null;
  /** 本机运行时 agent 要 Windows 写法的路径（原生 Windows、WSL 里启动的 Windows 程序、winFallback） */
  windowsForm: boolean;
  /** 这次运行的工作目录（交给 agent 的写法）：和它相同、包含它、在它里面的不再给 */
  cwd: string;
  /** AGA 自己在 WSL 里运行时所在的发行版（不在 WSL 里 = 空） */
  selfDistro?: string;
  /** 存下的写法 → 本进程用的路径（toLocalPath） */
  toLocal: (p: string) => string;
  /** 本进程的路径 → Windows 写法（toAgentPath） */
  toWin: (p: string) => string;
}

const isWin = (p: string) => /^[A-Za-z]:[\\/]/.test(p) || /^\\\\/.test(p);
const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** 一个存下的额外文件夹 → 这次运行用的写法；够不着（别的主机、别的发行版）时 null */
export function runDirOf(x: string, ctx: RunDirsCtx): string | null {
  const ssh = parseSshUri(x);
  const env = ctx.env;
  if (env?.kind === 'ssh') return ssh && sameName(ssh.host, env.host) ? ssh.path : null;
  if (ssh) return null;
  const unc = parseWslUnc(x);
  if (env?.kind === 'wsl') {
    if (unc) return sameName(unc.distro, env.distro) ? unc.path : null;
    if (/^[A-Za-z]:[\\/]?/.test(x)) return windowsToWslPath(x) || null;
    // AGA 在同一个发行版里运行时存下的 Linux 路径
    if (x.startsWith('/') && ctx.selfDistro && sameName(ctx.selfDistro, env.distro)) return ctx.toLocal(x);
    return null;
  }
  if (ctx.windowsForm) return isWin(x) ? x : ctx.toWin(ctx.toLocal(x));
  // 本机的 Linux / mac 程序：别的发行版里的文件够不着（toLocalPath 会把发行版去掉）
  if (unc && (!ctx.selfDistro || !sameName(unc.distro, ctx.selfDistro))) return null;
  if (unc || /^[A-Za-z]:[\\/]/.test(x)) return ctx.selfDistro ? ctx.toLocal(x) : null;
  return ctx.toLocal(x);
}

/** 这次运行交给 agent 的额外文件夹（去掉够不着的、和工作目录重叠的、重复的） */
export function runDirs(stored: string[], ctx: RunDirsCtx): string[] {
  const out: string[] = [];
  for (const x of stored) {
    const d = runDirOf(x, ctx);
    if (!d || pathsOverlap(d, ctx.cwd) || out.some((o) => pathsOverlap(o, d))) continue;
    out.push(d);
  }
  return out;
}

export interface WorktreeMap {
  /** 项目所在仓库的根目录（本机路径，repoTopLocal） */
  top: string;
  /** 副本的根目录（本机路径） */
  dir: string;
  /** 存下的写法 → 本机路径（toLocalPath） */
  toLocal: (p: string) => string;
  /** 本机路径 → 存的写法（toAgentPath） */
  toStored: (p: string) => string;
  /** 真实路径（符号链接、联接点解开；取不到时 null） */
  real: (p: string) => string | null;
  /** 是不是文件夹 */
  isDir: (p: string) => boolean;
}

/**
 * 独立副本任务：在项目所在仓库里的额外文件夹（项目是仓库的子文件夹时，仓库里别的文件夹）换成副本里对应的位置，
 * 副本里没有的（没提交、被忽略的）不给。原来那份不给 agent：改动会落在原来的项目里，不在副本的分支上，丢弃副本也撤不回。
 * 仓库外面的原样返回。ssh:// 的原样（SSH 项目没有独立副本）
 */
export function inWorktree(stored: string[], m: WorktreeMap): string[] {
  const tops = [m.top, m.real(m.top)].filter((x): x is string => !!x);
  const out: string[] = [];
  for (const x of stored) {
    if (/^ssh:\/\//i.test(x)) { out.push(x); continue; }
    const local = m.toLocal(x);
    let rel: string | null = null;
    for (const l of [local, m.real(local)]) {
      const top = l && tops.find((t) => samePath(t, l) || pathInside(t, l));
      if (!l || !top) continue;
      const r = relative(top, l);
      rel = /^\.\.(?:[\\/]|$)/.test(r) || isAbsolute(r) ? null : r;
      break;
    }
    if (rel === null) {
      // 按路径比在仓库里、却算不出相对位置：不给（宁可少给，也不给原来那份）
      if (tops.some((t) => samePath(t, local) || pathInside(t, local))) continue;
      out.push(x);
      continue;
    }
    const mapped = rel ? join(m.dir, rel) : m.dir;
    if (m.isDir(mapped)) out.push(m.toStored(mapped));
  }
  return out;
}
