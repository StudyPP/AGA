// WSL 项目：项目在 WSL 的文件系统里时，agent 用 WSL 里的 Linux 版（各自的登录、Linux 的 git / python / npm）。
// - Windows 上的 AGA：通过 wsl.exe -d <发行版> --cd <路径> 启动；文件通过 \\wsl.localhost\<发行版>\... 读写。
// - 在 WSL 里运行的 AGA（开发时）：同一个发行版里直接启动。
import { execFile, spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import type { AgentId, FileEntry, WslEnv } from '../shared/types.ts';
import { SKIP, listFiles } from './files.ts';
import { platform, windowsSideCwd } from './platform.ts';

/** 当前进程自己所在的发行版（只在 WSL 里有） */
const selfDistro = platform === 'wsl' ? process.env.WSL_DISTRO_NAME ?? '' : '';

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

/** 在 WSL 里运行一个程序：同一个发行版就直接运行，否则经过 wsl.exe（用登录 shell，带上用户的 PATH） */
export function wslCommand(env: WslEnv, exe: string, args: string[], cwd = env.path): { cmd: string; args: string[]; cwd?: string } {
  if (platform === 'wsl' && env.distro === selfDistro) return { cmd: exe, args, cwd };
  return {
    cmd: 'wsl.exe',
    args: ['-d', env.distro, '--cd', cwd, '--exec', '/bin/bash', '-lc', 'exec "$@"', 'aga', exe, ...args],
    cwd: windowsSideCwd,
  };
}

export function spawnInWsl(env: WslEnv, exe: string, args: string[], opts: SpawnOptions = {}): ChildProcess {
  const c = wslCommand(env, exe, args);
  return spawn(c.cmd, c.args, { ...opts, cwd: c.cwd, windowsHide: true });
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
 * 找到发行版里的三个 agent：
 * - Claude Code：Claude 桌面应用部署到 WSL 的 ~/.claude/remote/ccd-cli/<版本>（取最新），其次 PATH 里的 claude
 * - Codex：PATH 里的 codex，其次 VS Code / Cursor 扩展自带的 Linux 版（取最新）
 * - Antigravity：~/.gemini/bin/agy，其次 PATH 里的 agy
 */
const LOCATE = [
  'pick() { for f in "$@"; do [ -n "$f" ] && [ -x "$f" ] && [ ! -d "$f" ] && { echo "$f"; return; }; done; }',
  'cc=$(pick $(ls -1d "$HOME"/.claude/remote/ccd-cli/* 2>/dev/null | sort -V | tail -1) "$(command -v claude)" "$HOME/.local/bin/claude" "$HOME/.claude/local/claude")',
  'cx=$(pick "$(command -v codex)" $(ls -1d "$HOME"/.vscode-server/extensions/openai.chatgpt-*/bin/linux-*/codex "$HOME"/.cursor-server/extensions/openai.chatgpt-*/bin/linux-*/codex 2>/dev/null | sort -V | tail -1))',
  'ag=$(pick "$HOME/.gemini/bin/agy" "$(command -v agy)")',
  'echo "cc=$cc"; echo "cx=$cx"; echo "ag=$ag"; echo "home=$HOME"',
].join('\n');

export interface WslAgents { paths: Partial<Record<AgentId, string>>; home?: string; at: number }
const cache = new Map<string, Promise<WslAgents>>();

export function wslAgents(distro: string, refresh = false): Promise<WslAgents> {
  const hit = cache.get(distro);
  if (hit && !refresh) return hit;
  const job = wslBash(distro, LOCATE).then((out) => {
    const kv = Object.fromEntries(out.split('\n').map((l) => l.trim().split('=')).filter((p) => p.length >= 2).map(([k, ...v]) => [k, v.join('=')]));
    const paths: Partial<Record<AgentId, string>> = {};
    for (const a of ['cc', 'cx', 'ag'] as AgentId[]) if (kv[a]) paths[a] = kv[a];
    return { paths, home: kv.home || undefined, at: Date.now() };
  }, () => ({ paths: {}, at: Date.now() }));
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

/** 项目文件列表：WSL 项目（且不在同一个发行版里运行时）在发行版里列，其他直接读 */
export function projectFiles(cwd: string, env: WslEnv | undefined, query = '', limit = 300): Promise<FileEntry[]> {
  if (env && !(platform === 'wsl' && env.distro === selfDistro)) return wslListFiles(env, query, limit);
  return Promise.resolve(listFiles(cwd, query, limit));
}
