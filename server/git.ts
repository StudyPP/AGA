// 读取工作区改动。AGA 只读 git，不提交、不改动任何东西。
import { execFile } from 'node:child_process';
import type { DiffStatFile } from '../shared/types.ts';
import { parseSshUri, sshFullDiff, sshGit } from './ssh.ts';
import { parseWslUnc } from './wsl.ts';

/** 能用的 git：先找本机的 git；原生 Windows 上没装 git 时，退而用 WSL 里的 git */
type GitRunner = { exe: string; pre: (cwd: string) => string[]; useCwd: boolean };
let runner: Promise<GitRunner | null> | null = null;

function probe(exe: string, args: string[]): Promise<boolean> {
  return new Promise((resolve) => execFile(exe, args, { timeout: 15000, windowsHide: true }, (err) => resolve(!err)));
}

/** C:\a\b → /mnt/c/a/b（给 WSL 里的 git 用） */
export function windowsToWslPath(p: string): string {
  const m = /^([A-Za-z]):[\\/]?(.*)$/.exec(p);
  return m ? `/mnt/${m[1].toLowerCase()}/${m[2].replace(/\\/g, '/')}`.replace(/\/+$/, '') : p.replace(/\\/g, '/');
}

function findGit(): Promise<GitRunner | null> {
  runner ??= (async () => {
    if (await probe('git', ['--version'])) return { exe: 'git', pre: () => [], useCwd: true };
    if (process.platform === 'win32' && (await probe('wsl.exe', ['-e', 'git', '--version']))) {
      return { exe: 'wsl.exe', pre: (cwd: string) => ['-e', 'git', '-C', windowsToWslPath(cwd)], useCwd: false };
    }
    return null;
  })();
  return runner;
}

/** 当前用的是哪个 git（设置页显示用） */
export async function gitSource(): Promise<'native' | 'wsl' | 'missing'> {
  const r = await findGit();
  return !r ? 'missing' : r.exe === 'git' ? 'native' : 'wsl';
}

function gitRaw(cwd: string, args: string[], allowFail = false): Promise<string | null> {
  // 远程项目（ssh://主机/路径）：用远程主机上的 git
  const ssh = parseSshUri(cwd);
  if (ssh) return sshGit(ssh, args, allowFail);
  // WSL 里的项目（\\wsl.localhost\...）：用发行版里的 git，Windows 的 git 会因为文件所有者不同而拒绝
  const wsl = process.platform === 'win32' ? parseWslUnc(cwd) : null;
  if (wsl) {
    return new Promise((resolve) => execFile('wsl.exe', ['-d', wsl.distro, '--cd', wsl.path, '--exec', 'git', '-c', 'core.quotepath=off', ...args],
      { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 30000, windowsHide: true },
      (err, stdout) => resolve(err && !allowFail ? null : (stdout ?? ''))));
  }
  return findGit().then((r) => new Promise((resolve) => {
    if (!r) return resolve(null);
    execFile(r.exe, [...r.pre(cwd), '-c', 'core.quotepath=off', ...args],
      { cwd: r.useCwd ? cwd : undefined, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 30000, windowsHide: true },
      (err, stdout) => resolve(err && !allowFail ? null : (stdout ?? '')));
  }));
}

const git = (cwd: string, args: string[]) => gitRaw(cwd, args);

export async function gitInfo(cwd: string): Promise<{ isGit: boolean; branch?: string }> {
  const top = await git(cwd, ['rev-parse', '--is-inside-work-tree']);
  if (top?.trim() !== 'true') return { isGit: false };
  const branch = (await git(cwd, ['branch', '--show-current']))?.trim() || undefined;
  return { isGit: true, branch };
}

/** 未跟踪的新文件也算改动（只列出，不动暂存区） */
async function untracked(cwd: string): Promise<string[]> {
  const out = await git(cwd, ['ls-files', '--others', '--exclude-standard']);
  return out ? out.split('\n').filter(Boolean) : [];
}

async function hasHead(cwd: string) {
  return (await git(cwd, ['rev-parse', '--verify', 'HEAD'])) !== null;
}

/** 工作区相对 HEAD 的完整 diff（含未跟踪的新文件） */
export async function fullDiff(cwd: string): Promise<string> {
  const ssh = parseSshUri(cwd);
  if (ssh) return sshFullDiff(ssh);
  const base = (await hasHead(cwd)) ? ['diff', 'HEAD'] : ['diff', '--cached'];
  let out = (await git(cwd, [...base, '--no-color'])) ?? '';
  for (const f of (await untracked(cwd)).slice(0, 50)) {
    // 与 /dev/null 比较会以退出码 1 结束，这里照样取输出
    out += (await gitRaw(cwd, ['diff', '--no-color', '--no-index', '--', '/dev/null', f], true)) ?? '';
  }
  return out;
}

export function diffStat(diff: string): DiffStatFile[] {
  const files: DiffStatFile[] = [];
  let cur: DiffStatFile | null = null;
  for (const line of diff.split('\n')) {
    const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (m) { cur = { path: m[2], added: 0, removed: 0 }; files.push(cur); continue; }
    if (!cur || line.startsWith('+++') || line.startsWith('---')) continue;
    if (line.startsWith('+')) cur.added++;
    else if (line.startsWith('-')) cur.removed++;
  }
  return files;
}

/** 新建项目时初始化 git 仓库（只 init，不提交） */
export async function gitInit(cwd: string): Promise<boolean> {
  return (await git(cwd, ['init'])) !== null;
}
