// 诊断信息：用户报告问题时复制给开发者。只写版本、环境和找没找到 agent，
// 不写主机名、项目路径、任务内容、环境变量和任何令牌；用户目录一律换成 ~。
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import { basename } from 'node:path';
import pkg from '../package.json' with { type: 'json' };
import type { AgentHealth, AgentId, AgentInfo } from '../shared/types.ts';
import { agentLaunch } from './engines.ts';
import { loginShellPath, platform, platformOverridden, toAgentPath, winHome, windowsSideCwd } from './platform.ts';

export interface DiagAgent {
  id: AgentId;
  name: string;
  path: string | null;
  health: AgentHealth;
  version?: string | null;
  customPath?: boolean;
  /** 引擎从哪来（命令行 agent）：例如 “WorkBuddy app 5.12.3”、“CLI” */
  engine?: string;
  /** 写了桌面引擎、但没在用它时：软件找没找到、为什么没用 */
  desktopNote?: string;
}

export interface DiagInput {
  version: string;
  os: string;
  arch: string;
  platform: string;
  node: string;
  electron?: string;
  git: string;
  /** 数据目录的完整路径（只输出最后一段） */
  dataDir: string;
  /** 数据目录从哪来：default / custom（设置里改过）/ env（AGA_HOME）；不写路径 */
  dataFolder?: string;
  agents: DiagAgent[];
  /** null = 这个系统没有 WSL；undefined = 没查到（超时） */
  wsl?: { agents: AgentId[] }[] | null;
  ssh: number;
  /** 终端后端（node-pty）能不能用；没有时不写这一行 */
  terminal?: { ok: boolean; version: string | null; error: string | null };
  /** 原生 Linux 的几行（linuxDiagLines） */
  linux?: string[];
}

export interface LinuxDiagInput {
  /** /etc/os-release 的内容；读不到时为 null */
  osRelease: string | null;
  env: NodeJS.ProcessEnv;
  execPath: string;
  argv: string[];
  /** PATH 是从登录 shell 读到的 */
  loginShellPath: boolean;
  /** 平台是用 AGA_PLATFORM 指定的 */
  overridden?: boolean;
}

/** 原生 Linux：发行版、桌面会话、安装方式、沙箱、PATH 从哪来。只写这些，不写路径和环境变量的值 */
export function linuxDiagLines(i: LinuxDiagInput): string[] {
  const field = (k: string) => {
    const m = new RegExp(`^${k}=(.*)$`, 'm').exec(i.osRelease ?? '');
    return m ? m[1].trim().replace(/^(["'])(.*)\1$/, '$2') : '';
  };
  const clean = (v: string | undefined) => (v ?? '').replace(/[^\w .:;+\-/()]/g, '').slice(0, 60);
  const distro = clean(field('PRETTY_NAME') || [field('NAME'), field('VERSION_ID')].filter(Boolean).join(' ')) || 'unknown';
  const pkgKind = i.env.APPIMAGE ? 'AppImage' : i.execPath.startsWith('/opt/AGA/') ? 'deb' : 'tar/dev';
  const desktop = clean(i.env.ORIGINAL_XDG_CURRENT_DESKTOP ?? i.env.XDG_CURRENT_DESKTOP) || '-';
  return [
    `Distro: ${distro}`,
    `Session: ${clean(i.env.XDG_SESSION_TYPE) || '-'} / ${desktop}`,
    `Package: ${pkgKind}`,
    ...(i.argv.includes('--no-sandbox') ? ['Sandbox: off (--no-sandbox)'] : []),
    `PATH from login shell: ${i.loginShellPath ? 'yes' : 'no'}`,
    ...(i.overridden ? ['Platform override: AGA_PLATFORM'] : []),
  ];
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** 把文字里的用户目录换成 ~（后面必须是结尾或路径分隔符，免得 /home/a 把 /home/ab 换掉一半） */
export function redactHome(text: string, homes: (string | null | undefined)[]): string {
  const list = [...new Set(homes.map((h) => (h ?? '').replace(/[\\/]+$/, '')).filter((h) => h.length > 1))]
    .sort((a, b) => b.length - a.length);
  let out = text;
  for (const h of list) {
    // Windows 路径不分大小写，正反斜杠都可能出现
    const win = /^[A-Za-z]:[\\/]/.test(h) || h.includes('\\');
    const pat = win ? esc(h).replace(/\\\\|\//g, '[\\\\/]') : esc(h);
    out = out.replace(new RegExp(`${pat}(?=$|[\\\\/\\s"'):,;])`, win ? 'gi' : 'g'), '~');
  }
  // 兜底：用户目录没认对（WSL 下 winHome 猜错）或路径在别的用户、别的盘下，也不能带出用户名
  return out
    .replace(/((?:\b[A-Za-z]:|\/mnt\/[a-z])[\\/])Users([\\/])[^\\/\s"'):,;]+/gi, '$1Users$2<user>')
    .replace(/(\\\\wsl(?:\.localhost|\$)\\[^\\\s]+\\home\\)[^\\\s"'):,;]+/gi, '$1<user>')
    .replace(/(^|[\s"'(])\/(?:home|Users)\/[^/\s"'):,;]+/g, '$1~');
}

/** `--version` 的输出：只取第一行非空文字，去掉控制字符，限长 */
export function cleanVersion(out: string): string | null {
  const line = out.split(/\r?\n/).map((l) => l.replace(/[\u0000-\u001f\u007f]/g, '').trim()).find(Boolean);
  return line ? line.slice(0, 80) : null;
}

/** 拼成纯文本（每行一项，方便贴进 issue） */
export function diagnosticsText(d: DiagInput, homes: (string | null | undefined)[]): string {
  const r = (s: string) => redactHome(s, homes);
  const lines = [
    `AGA ${d.version}`,
    `OS: ${d.os} (${d.arch}), platform ${d.platform}`,
    `Node ${d.node}${d.electron ? `, Electron ${d.electron}` : ', browser mode'}`,
    `Git: ${d.git}`,
    `Data folder: ${basename(d.dataDir.replace(/[\\/]+$/, '')) || '-'}`,
    ...(d.dataFolder ? [`Data location: ${d.dataFolder}`] : []),
    `Agents (${d.agents.length}):`,
    ...d.agents.map((a) => {
      const parts = [`  ${a.id} ${a.name}: ${a.health}`];
      if (a.version) parts.push(r(a.version));
      const tags = [...(a.customPath ? ['custom path'] : []), ...(a.engine && !(a.customPath && a.engine === 'CLI') ? [a.engine] : [])];
      parts.push(a.path ? `${r(a.path)}${tags.length ? ` (${tags.join(', ')})` : ''}` : 'not found');
      if (a.desktopNote) parts.push(a.desktopNote);
      return parts.join(' · ');
    }),
  ];
  if (d.wsl === undefined) lines.push('WSL: not checked (timed out)');
  else if (d.wsl) {
    lines.push(`WSL distros: ${d.wsl.length}`);
    d.wsl.forEach((w, i) => lines.push(`  distro ${i + 1}: ${w.agents.length ? w.agents.join(', ') : 'no agents'}`));
  }
  if (d.linux?.length) lines.push(...d.linux.map(r));
  lines.push(`SSH connections: ${d.ssh}`);
  if (d.terminal) {
    // 加载失败的原因里可能有安装路径：同样换掉用户目录
    lines.push(d.terminal.ok
      ? `Terminal backend: node-pty ${d.terminal.version ?? 'unknown'}`
      : `Terminal backend: unavailable${d.terminal.error ? ` (${r(d.terminal.error)})` : ''}`);
  }
  return lines.join('\n');
}

/**
 * 诊断里引擎来源那一段：在用桌面软件里的引擎时（自动找到的、设置里指定的都算）写软件名和版本；
 * 写了桌面引擎但没用它时说明软件的情况
 */
export function engineDiag(a: Pick<AgentInfo, 'source' | 'desktop' | 'engineSource' | 'desktopEngine'>): Pick<DiagAgent, 'engine' | 'desktopNote'> {
  const d = a.desktop;
  const de = a.desktopEngine;
  const app = d ? `${d.app} app${d.version ? ` ${d.version}` : ''}` : '';
  const engine = de ? `${de.app} app${de.version ? ` ${de.version}` : ''}` : a.source === 'desktop' ? app || 'desktop app' : a.source === 'cli' ? 'CLI' : undefined;
  let desktopNote: string | undefined;
  if (d && !de && a.source !== 'desktop') {
    desktopNote = !d.appFound ? `${d.app} app not found`
      : d.problem ? `${app}: engine ${d.problem}`
      : `${app} engine found${d.sharesLogin ? '' : " (can't use the app's sign-in)"}`;
    if (a.engineSource && a.engineSource !== 'auto') desktopNote += `, engine set to ${a.engineSource}`;
  } else if (d && a.engineSource && a.engineSource !== 'auto') desktopNote = `engine set to ${a.engineSource}`;
  if (a.source === 'custom' && d) desktopNote = desktopNote ? `${desktopNote}; custom path overrides it` : 'custom path overrides the engine choice';
  return { ...(engine ? { engine } : {}), ...(desktopNote ? { desktopNote } : {}) };
}

/** 运行 `<agent> --version`，3 秒没结果就放弃 */
export function agentVersion(path: string, timeoutMs = 3000): Promise<string | null> {
  return new Promise((resolve) => {
    let out = '';
    let done = false;
    const finish = (v: string | null) => { if (!done) { done = true; clearTimeout(timer); resolve(v); } };
    let child: ReturnType<typeof spawn>;
    try {
      // 和跑任务时一样启动（桌面软件里的引擎要用软件的 Electron 和它的环境变量）
      const l = agentLaunch(path);
      child = spawn(l.cmd, [...l.args, '--version'], { cwd: windowsSideCwd ?? os.homedir(), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: l.env });
    } catch { return resolve(null); }
    const timer = setTimeout(() => { try { child.kill(); } catch { /* 已经退出 */ } finish(null); }, timeoutMs);
    const add = (b: Buffer) => { out = (out + b.toString('utf8')).slice(0, 2000); };
    child.stdout?.on('data', add);
    child.stderr?.on('data', add);
    child.on('error', () => finish(null));
    child.on('close', () => finish(cleanVersion(out)));
  });
}

/** 需要的状态由调用方给（app.ts 里是 Orchestrator） */
export interface DiagSource {
  agents(): AgentInfo[];
  enginePaths(): Record<AgentId, string | null>;
  sshCount(): number;
  wslInfo(): Promise<{ agents: Partial<Record<AgentId, string>> }[]>;
  git(): Promise<string>;
  dataDir: string;
  dataFolder?: string;
  /** 终端后端的状态（pty.ts 的 ptyStatus） */
  terminal?(): { ok: boolean; version: string | null; error: string | null };
}

const withTimeout = <T,>(p: Promise<T>, ms: number): Promise<T | undefined> =>
  Promise.race([p.catch(() => undefined), new Promise<undefined>((r) => setTimeout(() => r(undefined), ms).unref?.())]);

/** 用户目录的各种写法：本机的、WSL 下看到的 Windows 目录（/mnt/c/... 和 C:\...） */
export function homeForms(): string[] {
  const list = [os.homedir(), process.env.HOME, process.env.USERPROFILE];
  if (winHome) list.push(winHome, toAgentPath(winHome));
  return list.filter((x): x is string => !!x);
}

function readOsRelease(): string | null {
  for (const p of ['/etc/os-release', '/usr/lib/os-release']) {
    try { return readFileSync(p, 'utf8'); } catch { /* 下一个 */ }
  }
  return null;
}

export async function collectDiagnostics(src: DiagSource): Promise<{ text: string }> {
  const local = src.enginePaths();
  const infos = src.agents();
  const [versions, wsl, git] = await Promise.all([
    Promise.all(infos.map((a) => (local[a.id] ? agentVersion(local[a.id]!) : Promise.resolve(null)))),
    platform === 'windows' || platform === 'wsl' ? withTimeout(src.wslInfo(), 8000) : Promise.resolve(null),
    src.git().catch(() => 'unknown'),
  ]);
  const text = diagnosticsText({
    version: pkg.version,
    os: `${os.type()} ${os.release()}`,
    arch: os.arch(),
    platform,
    node: process.versions.node,
    electron: process.versions.electron,
    git,
    dataDir: src.dataDir,
    ...(src.dataFolder ? { dataFolder: src.dataFolder } : {}),
    agents: infos.map((a, i) => {
      const e = engineDiag(a);
      // Claude Code 用什么登录：只写哪些变量在（AGA 不读值）
      const ca = a.claudeAuth;
      const auth = ca ? `sign-in: ${ca.source}${ca.overriddenBy ? ` (overridden by ${ca.overriddenBy})` : ''}${ca.oldAgaVar ? '; old AGA token variable set (unused)' : ''}` : '';
      const note = [e.desktopNote, auth].filter(Boolean).join('; ');
      return { id: a.id, name: a.name, path: a.path, health: a.health, version: versions[i], customPath: a.customPath, ...e, ...(note ? { desktopNote: note } : {}) };
    }),
    wsl: wsl === null ? null : wsl?.map((d) => ({ agents: Object.keys(d.agents).filter((k) => d.agents[k as AgentId]) as AgentId[] })),
    ssh: src.sshCount(),
    ...(src.terminal ? { terminal: src.terminal() } : {}),
    ...(platform === 'linux' ? { linux: linuxDiagLines({ osRelease: readOsRelease(), env: process.env, execPath: process.execPath, argv: process.argv, loginShellPath, overridden: platformOverridden }) } : {}),
  }, homeForms());
  return { text };
}
