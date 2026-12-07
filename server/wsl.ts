// WSL 项目：项目在 WSL 的文件系统里时，agent 用 WSL 里的 Linux 版（各自的登录、Linux 的 git / python / npm）。
// - Windows 上的 AGA：通过 wsl.exe -d <发行版> --cd <路径> 启动；文件通过 \\wsl.localhost\<发行版>\... 读写。
// - 在 WSL 里运行的 AGA（开发时）：同一个发行版里直接启动。
import { execFile, spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { existsSync } from 'node:fs';
import { posix } from 'node:path';
import { CATALOG } from '../shared/agents.ts';
import type { AgentId, FileEntry, WslEnv } from '../shared/types.ts';
import { SKIP } from './files.ts';
import { platform, windowsSideCwd } from './platform.ts';

/** 当前进程自己所在的发行版（只在 WSL 里有） */
const selfDistro = platform === 'wsl' ? process.env.WSL_DISTRO_NAME ?? '' : '';

/** AGA 自己就在这个发行版里运行（不用经过 wsl.exe） */
export const wslSelf = (distro: string) => platform === 'wsl' && distro === selfDistro;

/** \\wsl.localhost\Ubuntu\home\me\app 或 \\wsl$\Ubuntu\... → { distro, path: /home/me/app } */
export function parseWslUnc(p: string): WslEnv | null {
  const m = /^[\\/]{2}wsl(?:\.localhost|\$)[\\/]([^\\/]+)(?:[\\/](.*))?$/i.exec(p.trim());
  if (!m) return null;
  const rest = (m[2] ?? '').replace(/\\/g, '/').replace(/\/+$/, '');
  return { kind: 'wsl', distro: m[1], path: `/${rest}` };
}

/**
 * 这个项目是不是在 WSL 里。local 是本进程用的路径，agentCwd 是 Windows 形式的路径。
 * WSL 里运行时：不在 /mnt/<盘符> 下的路径都在当前发行版里。
 */
export function wslEnvOf(local: string, agentCwd: string): WslEnv | null {
  const unc = parseWslUnc(agentCwd) ?? parseWslUnc(local);
  if (platform === 'wsl') {
    if (/^\/mnt\/[a-z](\/|$)/.test(local)) return null;
    if (!local.startsWith('/')) return unc;
    return { kind: 'wsl', distro: unc?.distro ?? selfDistro, path: local };
  }
  return platform === 'windows' ? unc : null;
}

/**
 * 启动时的额外设置：prependPath 加到 PATH 最前面（nvm 装的命令行要用同一目录里的 node）。
 * 只在这个目录里有 node 时才加：/usr/bin、~/.local/bin 这样的目录放到最前面，会盖过用户自己排好的 PATH（pyenv、asdf 等）
 */
export interface EnvSpawnExtra { prependPath?: string }

/** 在 WSL 里运行一个程序：同一个发行版就直接运行，否则经过 wsl.exe（用登录 shell，带上用户的 PATH） */
export function wslCommand(env: WslEnv, exe: string, args: string[], cwd = env.path, extra: EnvSpawnExtra = {}): { cmd: string; args: string[]; cwd?: string; env?: NodeJS.ProcessEnv } {
  const dir = extra.prependPath;
  if (platform === 'wsl' && env.distro === selfDistro) {
    return dir && existsSync(posix.join(dir, 'node')) ? { cmd: exe, args, cwd, env: { ...process.env, PATH: `${dir}:${process.env.PATH ?? ''}` } } : { cmd: exe, args, cwd };
  }
  // 目录作为参数传进去（不拼进脚本），不用担心引号
  const script = dir ? ['[ -x "$1/node" ] && PATH="$1:$PATH"; shift; exec "$@"', 'aga', dir] : ['exec "$@"', 'aga'];
  return {
    cmd: 'wsl.exe',
    args: ['-d', env.distro, '--cd', cwd, '--exec', '/bin/bash', '-lc', ...script, exe, ...args],
    cwd: windowsSideCwd,
  };
}

export function spawnInWsl(env: WslEnv, exe: string, args: string[], opts: SpawnOptions = {}, extra: EnvSpawnExtra = {}): ChildProcess {
  const c = wslCommand(env, exe, args, env.path, extra);
  return spawn(c.cmd, c.args, { ...opts, cwd: c.cwd, ...(c.env ? { env: c.env } : {}), windowsHide: true });
}

/** 在发行版里跑一段 bash（登录 shell），返回标准输出 */
export function wslBash(distro: string, script: string, timeoutMs = 30000): Promise<string> {
  const env: WslEnv = { kind: 'wsl', distro, path: '/' };
  const direct = platform === 'wsl' && distro === selfDistro;
  const cmd = direct ? '/bin/bash' : 'wsl.exe';
  const args = direct ? ['-lc', script] : ['-d', env.distro, '--cd', '~', '--exec', '/bin/bash', '-lc', script];
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { cwd: direct ? undefined : windowsSideCwd, encoding: 'utf8', timeout: timeoutMs, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });
}

/** 装了哪些发行版（wsl.exe -l -q 输出的是 UTF-16） */
export function wslDistros(): Promise<string[]> {
  if (platform !== 'windows' && platform !== 'wsl') return Promise.resolve([]);
  return new Promise((resolve) => {
    execFile('wsl.exe', ['-l', '-q'], { cwd: windowsSideCwd, encoding: 'buffer', timeout: 15000, windowsHide: true }, (err, out) => {
      if (err) return resolve(selfDistro ? [selfDistro] : []);
      const text = (out as Buffer).toString(out.length > 1 && out[1] === 0 ? 'utf16le' : 'utf8');
      resolve(text.replace(/\0/g, '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean));
    });
  });
}

/**
 * 找到发行版里的 agent：
 * - Claude Code：Claude 桌面应用部署到 WSL 的 ~/.claude/remote/ccd-cli/<版本>（取最新），其次 PATH 里的 claude
 * - Codex：PATH 里的 codex，其次 VS Code / Cursor 扩展自带的 Linux 版（取最新）
 * - Antigravity：~/.gemini/bin/agy，其次 PATH 里的 agy
 * - 支持列表里的命令行 agent（WorkBuddy 等）：PATH、~/.local/bin、nvm（取最新的 Node 版本）、~/.npm-global、Volta、Bun。
 *   登录 shell 不一定加载 nvm（~/.bashrc 里非交互时会提前返回），所以要自己去 nvm 的目录里找。
 *   Windows 盘（/mnt/c/...）上的不算
 */
const SAFE_CMD = /^[\w.-]+$/;
const cliLine = (id: string, commands: string[]) => {
  const cands = commands.flatMap((c) => {
    if (!SAFE_CMD.test(c)) throw new Error(`bad command name: ${c}`);
    return [`"$(command -v ${c})"`, `"$HOME/.local/bin/${c}"`, `$(ls -1d "$HOME"/.nvm/versions/node/*/bin/${c} 2>/dev/null | sort -V | tail -1)`,
      `"$HOME/.npm-global/bin/${c}"`, `"$HOME/.volta/bin/${c}"`, `"$HOME/.bun/bin/${c}"`];
  });
  return `${id}=$(pickl ${cands.join(' ')})`;
};
const CLI_AGENTS = CATALOG.filter((e) => e.cli).map((e) => ({ id: e.id, commands: e.cli!.commands }));
/** LOCATE 能找到的 agent */
export const LOCATE_IDS: AgentId[] = ['cc', 'cx', 'ag', ...CLI_AGENTS.map((e) => e.id)];

export const LOCATE = [
  'pick() { for f in "$@"; do [ -n "$f" ] && [ -x "$f" ] && [ ! -d "$f" ] && { echo "$f"; return; }; done; }',
  // 命令行 agent 不要 Windows 盘上的：WSL 默认把 Windows 的 PATH 加进来，npm 在 %APPDATA%\npm 里放的 sh 包装在 /mnt/c 上也是可执行的，
  // 但它要用 Windows 的 node_modules，也没有 Linux 里的登录；跳过它们，发行版里没装时才会退回用 Windows 版
  'pickl() { for f in "$@"; do case "$f" in /mnt/[a-zA-Z]/*) continue;; esac; [ -n "$f" ] && [ -x "$f" ] && [ ! -d "$f" ] && { echo "$f"; return; }; done; }',
  'cc=$(pick $(ls -1d "$HOME"/.claude/remote/ccd-cli/* 2>/dev/null | sort -V | tail -1) "$(command -v claude)" "$HOME/.local/bin/claude" "$HOME/.claude/local/claude")',
  'cx=$(pick "$(command -v codex)" $(ls -1d "$HOME"/.vscode-server/extensions/openai.chatgpt-*/bin/linux-*/codex "$HOME"/.cursor-server/extensions/openai.chatgpt-*/bin/linux-*/codex 2>/dev/null | sort -V | tail -1))',
  'ag=$(pick "$HOME/.gemini/bin/agy" "$(command -v agy)")',
  ...CLI_AGENTS.map((e) => cliLine(e.id, e.commands)),
  `${LOCATE_IDS.map((a) => `echo "${a}=$${a}"`).join('; ')}; echo "home=$HOME"`,
].join('\n');

/** LOCATE 的输出 → 找到的 agent 和主目录 */
export function parseLocate(out: string): { paths: Partial<Record<AgentId, string>>; home?: string } {
  const kv = Object.fromEntries(out.split('\n').map((l) => l.trim().split('=')).filter((p) => p.length >= 2).map(([k, ...v]) => [k, v.join('=')]));
  const paths: Partial<Record<AgentId, string>> = {};
  for (const a of LOCATE_IDS) if (kv[a]) paths[a] = kv[a];
  return { paths, home: kv.home || undefined };
}

export interface WslAgents { paths: Partial<Record<AgentId, string>>; home?: string; at: number }
const cache = new Map<string, Promise<WslAgents>>();

export function wslAgents(distro: string, refresh = false): Promise<WslAgents> {
  const hit = cache.get(distro);
  if (hit && !refresh) return hit;
  const job = wslBash(distro, LOCATE).then((out) => ({ ...parseLocate(out), at: Date.now() }), () => ({ paths: {}, at: Date.now() }));
  cache.set(distro, job);
  // 失败或 10 分钟后重新找（agent 会更新到新的版本目录）
  job.then((r) => setTimeout(() => { if (cache.get(distro) === job) cache.delete(distro); }, Object.keys(r.paths).length ? 600000 : 30000).unref?.());
  return job;
}

/** 发行版里的路径 → Windows 能打开的路径 */
export const wslUnc = (env: WslEnv, linuxPath = env.path) => `\\\\wsl.localhost\\${env.distro}${linuxPath.replace(/\//g, '\\')}`;

/** 列出 WSL 项目里的文件：在发行版里用 find（Windows 通过 \\wsl.localhost 读目录会缓存几秒，刚建的文件看不到） */
export function wslListFiles(env: WslEnv, query = '', limit = 300): Promise<FileEntry[]> {
  const prune = [...SKIP].map((n) => `-name '${n}'`).join(' -o ');
  const script = `find . -mindepth 1 \\( ${prune} -o \\( -name '.*' ! -name .github \\) \\) -prune -o -type f -printf '%P\\t%s\\t%T@\\n' 2>/dev/null | LC_ALL=C sort | head -n 20000`;
  const c = wslCommand(env, '/bin/sh', ['-c', script]);
  return new Promise((resolve) => {
    execFile(c.cmd, c.args, { cwd: c.cwd, encoding: 'utf8', timeout: 30000, maxBuffer: 32 * 1024 * 1024, windowsHide: true }, (err, out) => {
      if (err && !out) return resolve([]);
      const q = query.toLowerCase();
      const files: FileEntry[] = [];
      for (const line of out.split('\n')) {
        const [path, size, t] = line.split('\t');
        if (!path || (q && !path.toLowerCase().includes(q))) continue;
        files.push({ path, size: Number(size) || 0, mtime: Math.round(Number(t) * 1000) || 0 });
        if (files.length >= limit) break;
      }
      resolve(files);
    });
  });
}
