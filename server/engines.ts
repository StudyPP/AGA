// 三个 agent 引擎的适配层：找到可执行文件、拼参数、把各自的输出转成统一事件。
// AGA 不读取、不保存任何登录凭据；每个引擎沿用它自己的登录状态。
// 唯一的例外：用户自己设的 AGA_CLAUDE_CODE_OAUTH_TOKEN 只转交给 AGA 启动的 Claude Code（见 claudeAuth.ts），不存、不记录。
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, posix, relative } from 'node:path';
import { createInterface } from 'node:readline';
import { CATALOG, entryOf, LOGGED_OUT_RE, type CliSpec, type DesktopEngine } from '../shared/agents.ts';
import type { AgentId, AgentQuestion, ApprovalDecision, ApprovalKind, BuiltinAgent, LimitWindow, PermissionMode, ProjectEnv, RunUsage } from '../shared/types.ts';
import { claudeAuth, claudeEnv, localTarget, type ClaudeTarget } from './claudeAuth.ts';
import { claudeHasFlag, FORWARD_TEXT_FLAG, FORWARD_TEXT_REJECTED, forgetClaudeFlags, helpText } from './claudeFlags.ts';
import { codexWritableRoots, runCodexAppServer } from './codex-appserver.ts';
import { runAcp } from './acp.ts';
import { questionFromTool } from './prompts.ts';
import { childEnv, compareVersionDesc, isOnWindowsDrive, isPosixNative, platform, toAgentPath, toLocalPath, which, windowsSideCwd, winHome } from './platform.ts';
import { noteRunStart } from './probes.ts';
import { spawnInEnv } from './ssh.ts';
import { engineTee } from './tee.ts';
import type { NodeEvent } from './agentmap.ts';
import { codebuddyResults, type CodebuddyWaiting, nodesFromSystem, nodesFromUser, spawnFromToolUse } from './claudeNodes.ts';
import { agStepNodes } from './agNodes.ts';
import { wslSelf } from './wsl.ts';
import { dataDir } from './store.ts';
import { resolveDataHome } from './datahome.ts';

export type EngineEvent =
  /**
   * map：这样运行时会报告子 agent（agent 地图的 node 事件）。
   * resumable false：这条路径续接不了这个会话（命令行 agent，没有 --resume）：只记在消息上，不当作任务的会话
   */
  | { kind: 'session'; id: string; map?: boolean; resumable?: false }
  | { kind: 'text'; text: string; delta?: boolean }
  /** node：这次调用启动的子 agent / 工作流 / 后台命令在引擎里的编号（agent 地图） */
  | { kind: 'tool'; name: string; detail: string; node?: string }
  | NodeEvent
  | { kind: 'warn'; text: string }
  /** add：这一段的用量，加到前面的上（一个进程可能报好几次）；否则替换 */
  | { kind: 'usage'; usage: RunUsage; add?: boolean }
  | { kind: 'limits'; windows: LimitWindow[]; plan?: string; resetCredits?: number }
  | { kind: 'question'; question: AgentQuestion }
  | { kind: 'done'; ok: boolean; error?: string; loggedOut?: boolean };

export interface RunOptions {
  /** 本机路径，用作子进程工作目录 */
  cwd: string;
  /** true = 允许改文件（执行）；false = 只读（审查、回答） */
  write: boolean;
  /** 续接已有会话 */
  resume?: string;
  /** 从 resume 的会话分叉出一个新会话（复制出来的任务第一次运行时）；不支持分叉的引擎改为开新会话 */
  fork?: boolean;
  onEvent: (e: EngineEvent) => void;
  /** 指定可执行文件（测试用）；默认自动查找 */
  exe?: string;
  /** 模型和思考强度；为空时用软件自己的默认设置 */
  model?: string;
  effort?: string;
  /** 执行时的授权档位（只读时忽略） */
  permission?: PermissionMode;
  /** agent 运行中请求授权时调用；返回用户的决定 */
  onApproval?: (r: { kind: ApprovalKind; detail: string; reason?: string; title?: string; scope?: 'step' }) => Promise<ApprovalDecision>;
  /** 交给 agent 的工作目录（Windows 形式）；默认同 cwd */
  agentCwd?: string;
  /** 项目的额外文件夹（已经换成这次运行的 agent 认得的绝对路径）：agent 也能读，执行时也能改。读模型、测试连接不给 */
  addDirs?: string[];
  /** Codex 用哪种方式驱动：默认 app-server（会话会出现在 Codex 应用里），exec 为旧方式 */
  protocol?: 'app-server' | 'exec';
  /** 加速模式；undefined = 用软件自己的设置 */
  fast?: boolean;
  /** Ultracode（只有 Claude Code）：本次会话一直用动态工作流编排子 agent；undefined = 不设 */
  ultracode?: boolean;
  /** 附加说明（协作说明、提问格式）：Claude 放进系统提示，Codex 放进开发者说明，Antigravity 放在任务前面 */
  instructions?: string;
  /** 这个任务在 Codex / Antigravity 里对应的项目 id（会话归到这个项目下） */
  projectId?: string;
  /** 项目在 WSL 里或远程主机上：exe 是那里的路径，经 wsl.exe / ssh 启动（工作目录是 env.path） */
  env?: ProjectEnv;
  /** 随任务交给 agent 看的图片：local 是本机路径（读文件用），agent 是交给 agent 的路径 */
  images?: { local: string; agent: string }[];
  /** 设置里注册的 agent（id 不是内置的三个时必须给） */
  /** 命令行 agent 的参数（支持列表里 cc / cx / ag 以外的） */
  custom?: CliSpec;
  /**
   * 用 ACP 运行（见 acp.ts）：用户自己添加的 agent 必须给；支持列表里的命令行 agent 由 runCliAcpOrText 按 --help 填上。
   * args = 进入 ACP 的参数；env = 用户设的环境变量（值，不记录）；secrets = 要从报错里抹掉的值；
   * readModes / writeModes = 只读 / 可写步骤切到的模式
   */
  acp?: { args: string[]; env?: Record<string, string>; secrets?: string[]; readModes?: string[]; writeModes?: string[] };
  /** ACP：续接的会话上次结束时累计花了多少美元（算这一步的花费用） */
  costBase?: number;
}

export interface RunHandle {
  done: Promise<{
    ok: boolean; session?: string; error?: string; loggedOut?: boolean; text: string; usage?: RunUsage;
    /** 子 agent 的用量（不在 usage 里；Codex 的子线程） */
    subUsage?: RunUsage;
    /** ACP：会话到这一步结束时累计花了多少美元（下次续接时作为 costBase） */
    costTotal?: number;
    /** ACP：还没发任务就失败了（启动、握手时），可以改用纯文本方式再跑 */
    acpFallback?: boolean;
  }>;
  stop: () => void;
}

interface ArgsInput {
  write: boolean; resume?: string; fork?: boolean; prompt: string; model?: string; effort?: string; permission?: PermissionMode; fast?: boolean; ultracode?: boolean; instructions?: string; projectId?: string; images?: boolean;
  /** Claude Code：这个版本认 --forward-subagent-text（--help 里有），子 agent 的文字和孙辈的工具调用也报告出来 */
  forwardText?: boolean;
  /** 项目的额外文件夹（见 RunOptions.addDirs）；Antigravity 只在 addDirOk（--help 里有 --add-dir）时带上 */
  addDirs?: string[];
  addDirOk?: boolean;
}

interface Adapter {
  locate(): string | null;
  args(o: ArgsInput): string[];
  /** 'stdin' 时任务内容从标准输入送入 */
  promptVia: 'stdin' | 'argv';
  /** 带图片时标准输入的内容（默认就是任务文字） */
  stdin?(prompt: string, images: { local: string; agent: string }[]): string;
  parse(ev: any): EngineEvent[];
}

// ---------- 查找可执行文件 ----------

function subdirs(dir: string): string[] {
  try {
    return readdirSync(dir).map((n) => join(dir, n)).filter((p) => {
      try { return statSync(p).isDirectory(); } catch { return false; }
    });
  } catch {
    return [];
  }
}

const byMtimeDesc = (a: string, b: string) => statSync(b).mtimeMs - statSync(a).mtimeMs;
const exe = (name: string) => (platform === 'windows' || platform === 'wsl' ? `${name}.exe` : name);

function onPath(name: string): string | null {
  const sep = platform === 'windows' ? ';' : ':';
  for (const dir of (process.env.PATH ?? '').split(sep)) {
    const p = join(dir, platform === 'windows' ? `${name}.exe` : name);
    if (dir && existsSync(p)) return p;
  }
  return null;
}

// ---------- macOS ----------
// 桌面应用的引擎放在带版本号的目录里，具体层级各版本不同：在这些目录下限深度找可执行文件，取最新的一个。

const isExec = (p: string) => { try { const s = statSync(p); return s.isFile() && (s.mode & 0o111) !== 0; } catch { return false; } };

function findExec(root: string, name: string, depth: number, out: string[] = []): string[] {
  if (depth < 0) return out;
  let names: string[];
  try { names = readdirSync(root); } catch { return out; }
  for (const n of names) {
    const p = join(root, n);
    if (n === name && isExec(p)) out.push(p);
    else if (depth > 0) { try { if (statSync(p).isDirectory()) findExec(p, name, depth - 1, out); } catch { /* 跳过 */ } }
  }
  return out;
}

const newest = (list: string[]) => list.filter(isExec).sort(byMtimeDesc)[0] ?? null;
const macHome = () => process.env.HOME ?? '';
const macApps = (names: string[]) => names.flatMap((n) => [join('/Applications', `${n}.app`), join(macHome(), 'Applications', `${n}.app`)]).filter((p) => existsSync(p));

function macClaude(): string | null {
  // Claude 桌面应用：~/Library/Application Support/Claude/claude-code/<版本>/…/claude
  const support = join(macHome(), 'Library/Application Support');
  const bundled = subdirs(support).filter((d) => /^Claude/i.test(d.split('/').pop() ?? ''))
    .flatMap((d) => findExec(join(d, 'claude-code'), 'claude', 5));
  return newest(bundled) ?? newest([join(macHome(), '.local/bin/claude'), join(macHome(), '.claude/local/claude')]) ?? onPath('claude');
}

function macCodex(): string | null {
  // Codex 应用（或合并后的 ChatGPT 应用）包里自带的 codex，其次 PATH 和 VS Code 扩展
  const inApp = macApps(['Codex', 'ChatGPT']).flatMap((a) => findExec(join(a, 'Contents'), 'codex', 4));
  const support = join(macHome(), 'Library/Application Support');
  const downloaded = ['Codex', 'com.openai.codex', 'OpenAI/Codex', 'ChatGPT'].flatMap((d) => findExec(join(support, d), 'codex', 3));
  const ext = subdirs(join(macHome(), '.vscode/extensions')).filter((d) => /openai\.chatgpt-/.test(d)).flatMap((d) => findExec(join(d, 'bin'), 'codex', 2));
  return newest(inApp) ?? newest(downloaded) ?? onPath('codex') ?? newest(ext);
}

function macAgy(): string | null {
  return newest([join(macHome(), '.gemini/bin/agy')]) ?? onPath('agy');
}

// ---------- 原生 Linux（及其他 Unix） ----------

/**
 * 原生 Linux 上找 cc / cx / ag：PATH 优先（登录 shell 的 PATH 已经补好了），其次各自的默认安装位置。
 * cc：官方安装脚本放在 ~/.local/bin，旧版本地安装在 ~/.claude/local；cx：VS Code / Cursor / Windsurf 的 Codex 扩展里带的；
 * ag：和 Mac 一样先看 ~/.gemini/bin/agy
 */
export function posixAgentPath(id: 'cc' | 'cx' | 'ag', home: string): string | null {
  if (id === 'cc') return onPath('claude') ?? newest([join(home, '.local/bin/claude'), join(home, '.claude/local/claude')]);
  if (id === 'cx') {
    const roots = ['.vscode/extensions', '.vscode-insiders/extensions', '.cursor/extensions', '.windsurf/extensions'];
    const ext = roots.flatMap((r) => subdirs(join(home, r)))
      .filter((d) => /^openai\.chatgpt-/.test(d.split('/').pop() ?? ''))
      .flatMap((d) => findExec(join(d, 'bin'), 'codex', 2));
    return onPath('codex') ?? newest(ext);
  }
  return newest([join(home, '.gemini/bin/agy')]) ?? onPath('agy');
}

function locateClaude(): string | null {
  if (platform === 'mac') return macClaude();
  // Claude 桌面应用自带的引擎：AppData/Local/Claude-Data/<包名>/claude-code/<版本>/<哈希>/claude.exe
  if (winHome) {
    const hits: string[] = [];
    for (const pkg of subdirs(join(winHome, 'AppData/Local/Claude-Data'))) {
      for (const ver of subdirs(join(pkg, 'claude-code'))) {
        for (const h of subdirs(ver)) {
          const p = join(h, exe('claude'));
          if (existsSync(p)) hits.push(p);
        }
      }
    }
    if (hits.length) return hits.sort(byMtimeDesc)[0];
    const local = join(winHome, '.local/bin', exe('claude'));
    if (existsSync(local)) return local;
  }
  return isPosixNative ? posixAgentPath('cc', homedir()) : null;
}

// ---------- Windows 商店版（MSIX）的 Codex 应用 ----------
// 新版 Codex 应用装在 C:\Program Files\WindowsApps\OpenAI.Codex_<版本>_x64__<发布者>\，引擎在 app\resources\codex.exe。
// WindowsApps 不让列目录：装在哪从注册表里 AppX 的包记录读（HKCU，不用管理员）

const APPX_PACKAGES = 'HKCU\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages';

/** `reg query <Packages> /f <名字>_ /k` 的输出 → 这个名字的包的全名，新版本在前 */
export function parseAppxPackageNames(out: string, name: string): string[] {
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`\\\\(${esc}_(\\d+(?:\\.\\d+)*)_[A-Za-z0-9]+__[a-z0-9]+)\\s*$`, 'i');
  const hits = out.split(/\r?\n/).map((l) => re.exec(l.trim())).filter((m): m is RegExpExecArray => !!m);
  return hits.sort((a, b) => compareVersionDesc(a[2], b[2])).map((m) => m[1]);
}

/** `reg query <包> /v PackageRootFolder` 的输出 → 包的安装目录（Windows 写法） */
export function parseAppxRoot(out: string): string | null {
  return /PackageRootFolder\s+REG_\w+\s+(.+?)\s*$/m.exec(out)?.[1] ?? null;
}

const appxCache = new Map<string, { at: number; roots: string[] }>();

/** 商店版应用的安装目录（本机路径），新版本在前；查一次记一分钟（每次运行都会找引擎） */
function appxRoots(name: string): string[] {
  if (platform !== 'windows' && platform !== 'wsl') return [];
  const hit = appxCache.get(name);
  if (hit && Date.now() - hit.at < 60_000) return hit.roots;
  const reg = (args: string[]) => execFileSync(platform === 'windows' ? 'reg' : 'reg.exe', ['query', ...args],
    { cwd: windowsSideCwd, encoding: 'utf8', timeout: 10000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  let roots: string[] = [];
  try {
    roots = parseAppxPackageNames(reg([APPX_PACKAGES, '/f', `${name}_`, '/k']), name).slice(0, 3).flatMap((full) => {
      try {
        const root = parseAppxRoot(reg([`${APPX_PACKAGES}\\${full}`, '/v', 'PackageRootFolder']));
        return root ? [toLocalPath(root)] : [];
      } catch { return []; }
    });
  } catch { /* 没装商店版（找不到时 reg 返回非零） */ }
  appxCache.set(name, { at: Date.now(), roots });
  return roots;
}

function locateCodex(): string | null {
  if (platform === 'mac') return macCodex();
  // 桌面应用自带的完整引擎：商店版在包目录的 app/resources/ 里；旧的安装方式在 AppData/Local/OpenAI/Codex/bin/<哈希>/。
  // 两种都可能留在机器上（换成商店版后旧目录不会删）：取最新的一个，免得一直用旧版本的引擎（它不认新模型）。
  // ~/.codex/.sandbox-bin 里那份缺少命令执行组件：能对话，但改不了文件，只作最后的备选。
  if (winHome) {
    const full = [
      ...appxRoots('OpenAI.Codex').map((r) => join(r, 'app/resources', exe('codex'))),
      ...subdirs(join(winHome, 'AppData/Local/OpenAI/Codex/bin')).map((d) => join(d, exe('codex'))),
    ].filter((p) => existsSync(p))
      .sort(byMtimeDesc);
    if (full.length) return full[0];
    const fallback = join(winHome, '.codex/.sandbox-bin', exe('codex'));
    if (existsSync(fallback)) return fallback;
  }
  return isPosixNative ? posixAgentPath('cx', homedir()) : null;
}

function locateAntigravity(): string | null {
  if (platform === 'mac') return macAgy();
  if (winHome) {
    const p = join(winHome, '.gemini/bin', exe('agy'));
    if (existsSync(p)) return p;
  }
  return isPosixNative ? posixAgentPath('ag', homedir()) : null;
}

/** 注册的 agent 的命令：绝对路径（Windows 路径也行）或 PATH 上的命令名 */
export function locateCommand(cmd: string): string | null {
  const c = cmd.trim().replace(/^"(.*)"$/, '$1');
  if (!c) return null;
  if (/[\\/]/.test(c)) {
    const local = toLocalPath(c);
    if (existsSync(local) && !statSync(local).isDirectory()) return local;
    if (!/\.exe$/i.test(local) && (platform === 'windows' || platform === 'wsl') && existsSync(`${local}.exe`)) return `${local}.exe`;
    return null;
  }
  const sep = platform === 'windows' ? ';' : ':';
  const names = platform === 'windows' ? [`${c}.exe`, `${c}.cmd`, c] : [c];
  for (const dir of (process.env.PATH ?? '').split(sep)) {
    for (const n of names) { const p = join(dir, n); if (dir && existsSync(p)) return p; }
  }
  // 一键安装把命令行装在 npm 的 Windows 全局目录（%APPDATA%\npm），从桌面打开的 AGA 的 PATH 里不一定有它；WSL 下也看这里
  const npm = winNpmDir();
  if (npm) for (const n of [`${c}.exe`, `${c}.cmd`]) { const p = join(npm, n); if (existsSync(p)) return p; }
  return null;
}

/**
 * 只认这些 MSIX 包里的 npm 目录：Claude 桌面应用（在它的终端里装的命令行在这里）。
 * 别的包不看：沙盒里的商店应用能往自己的 LocalCache 里写文件，不能让 AGA 去运行它们
 */
const MSIX_PACKAGES = /^AnthropicPBC\.Claude_[a-z0-9]+$/i;

/** 目录列表缓存一分钟：Packages 下常有上百个目录，WSL 下经 /mnt/c 读很慢 */
let msixCache: { at: number; root: string; dirs: string[] } | null = null;

/**
 * MSIX 打包的软件里看到的 npm 全局目录：%LOCALAPPDATA%\Packages\<包>\LocalCache\Roaming\npm
 * （在这些软件的终端里装的，%APPDATA% 被虚拟化到这里）。只认 MSIX_PACKAGES 里的包。root 测试时可以换掉
 */
export function msixNpmDirs(root: string | null = msixPackagesRoot()): string[] {
  if (!root) return [];
  if (msixCache && msixCache.root === root && Date.now() - msixCache.at < 60000) return msixCache.dirs;
  let dirs: string[] = [];
  try {
    dirs = readdirSync(root).filter((d) => MSIX_PACKAGES.test(d)).map((d) => join(root, d, 'LocalCache/Roaming/npm')).filter((d) => existsSync(d));
  } catch { /* 没有 Packages 目录 */ }
  msixCache = { at: Date.now(), root, dirs };
  return dirs;
}

function msixPackagesRoot(): string | null {
  if (platform === 'windows') return process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Packages') : winHome ? join(winHome, 'AppData/Local/Packages') : null;
  if (platform === 'wsl') return winHome ? join(winHome, 'AppData/Local/Packages') : null;
  return null;
}

/** Windows 上 npm 的默认全局目录：%APPDATA%\npm（漫游目录可能被重定向，优先用环境变量） */
export function winNpmDir(): string | null {
  if (platform === 'windows') return process.env.APPDATA ? join(process.env.APPDATA, 'npm') : winHome ? join(winHome, 'AppData/Roaming/npm') : null;
  if (platform === 'wsl') return winHome ? join(winHome, 'AppData/Roaming/npm') : null;
  return null;
}

/** 本机用户目录：Windows（含 WSL 下看到的 Windows 目录）或 Mac / Linux */
const userHome = () => (platform === 'windows' || platform === 'wsl' ? winHome : platform === 'mac' ? macHome() : null);

/** 一键安装用的桌面软件（例如 WorkBuddy）：找到时返回路径 */
export function locateSetupApp(id: AgentId): string | null {
  const s = CATALOG.find((e) => e.id === id)?.setup;
  if (!s) return null;
  if (platform === 'mac') return s.app.mac ? macApps(s.app.mac)[0] ?? null : null;
  if (s.app.win && winHome) { const p = join(winHome, s.app.win); return existsSync(p) ? p : null; }
  return null;
}

/** 桌面软件自带的 Node：版本目录里 current 文件指向的那个，其次最新的；返回 node 所在的目录 */
export function bundledNodeDir(rel: string): string | null {
  const home = userHome();
  return home ? nodeDirIn(join(home, rel)) : null;
}

/** 版本目录里的 Node：current 文件写的那个版本，其次最新的版本目录 */
export function nodeDirIn(root: string): string | null {
  const bin = (d: string) => [d, join(d, 'bin')].find((b) => existsSync(join(b, exe('node')))) ?? null;
  try {
    const cur = readFileSync(join(root, 'current'), 'utf8').trim();
    if (cur && !/[\\/]|\.\./.test(cur)) { const b = bin(join(root, cur)); if (b) return b; }
  } catch { /* 没有 current 文件 */ }
  for (const d of subdirs(root).sort(byMtimeDesc)) { const b = bin(d); if (b) return b; }
  return null;
}

/** 没装 Node 时，借用支持列表里桌面软件自带的 Node */
export function fallbackNode(): string | null {
  for (const e of CATALOG) {
    const d = e.setup?.node ? bundledNodeDir(e.setup.node) : null;
    if (d) return join(d, exe('node'));
  }
  return null;
}

// ---------- 桌面软件自带的引擎（支持列表里的 desktop） ----------

/** 找到的桌面软件和它的引擎 */
export interface DesktopEngineFound {
  /** 软件装在哪：Windows 是安装目录，Mac 是 .app */
  appPath: string;
  /** 打开桌面软件用的程序（登录时打开它）；找不到时 null */
  launcher: string | null;
  /** 引擎入口（本机路径）；用不了时 null（见 problem） */
  engine: string | null;
  /** 运行引擎的程序：runtime 是 electron 时是软件的 Electron 程序，exec 时就是 engine */
  exe: string | null;
  version?: string;
  problem?: 'updating' | 'incomplete';
}

/** 版本目录名：1.2.3 或 1.2.3.4（.staging、.gc-deleting 之类正在装 / 删的不算） */
const VERSION_DIR = /^\d{1,5}\.\d{1,5}\.\d{1,5}(\.\d{1,10})?$/;
const cmpVersion = (a: string, b: string) => {
  const x = a.split('.').map(Number); const y = b.split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
};

/**
 * 安装目录里 activation.record 写的当前版本（WorkBuddy 的格式：第 1 行 XX-ACTIVATION-1，第 3 行状态，第 4 行版本）。
 * 状态是 healthy（正常）或 pending（新版本试用中）时才算；recovery、格式不对时返回 null
 */
export function activeVersion(root: string): string | null {
  try {
    const raw = readFileSync(join(root, 'activation.record'), 'latin1');
    if (raw.length > 256) return null;
    const lines = raw.split('\n');
    if (!/^[A-Z]+-ACTIVATION-1$/.test(lines[0]?.trim() ?? '')) return null;
    const phase = lines[2]?.trim();
    const v = lines[3]?.trim() ?? '';
    return (phase === 'healthy' || phase === 'pending') && VERSION_DIR.test(v) ? v : null;
  } catch { return null; }
}

/** 引擎入口在、requires 里的文件都在 */
function engineComplete(spec: DesktopEngine, engine: string): boolean {
  try { if (!statSync(engine).isFile()) return false; } catch { return false; }
  return (spec.requires ?? []).every((r) => existsSync(join(dirname(engine), r)));
}

/** 软件更新时放的标记文件：15 分钟内的才算（更新程序崩了留下的不算） */
function updatingNow(p: string): boolean {
  try { return Date.now() - statSync(p).mtimeMs < 15 * 60_000; } catch { return false; }
}

/** Mac 软件 Info.plist 里的一项（Info.plist 是文本格式时能读到） */
function macPlistValue(app: string, key: string): string | undefined {
  try {
    const m = new RegExp(`<key>${key}</key>\\s*<string>([^<]{1,80})</string>`).exec(readFileSync(join(app, 'Contents/Info.plist'), 'utf8'));
    return m?.[1].trim() || undefined;
  } catch { return undefined; }
}
/** Mac 软件的版本 */
const macAppVersion = (app: string) => macPlistValue(app, 'CFBundleShortVersionString');

/**
 * Mac 包里运行引擎的程序：打包的 Electron 软件会把主程序改名成软件名（Info.plist 的 CFBundleExecutable），
 * 先用它，再用支持列表里写的名字，最后用 .app 的名字
 */
function macExeCandidates(app: string, mac: NonNullable<DesktopEngine['mac']>): string[] {
  const named = macPlistValue(app, 'CFBundleExecutable');
  const names = [...(named && !/[\\/]/.test(named) ? [`Contents/MacOS/${named}`] : []), mac.exe, `Contents/MacOS/${basename(app).replace(/\.app$/i, '')}`];
  return [...new Set(names)].map((n) => join(app, n));
}

/**
 * 找桌面软件和它自带的引擎（只在 Windows / WSL 下看的 Windows 目录 / Mac 上；原生 Linux 没有）。
 * 软件没装返回 null；装了但引擎用不了时 engine 是 null、problem 说明原因。
 * 每次都重新找：软件更新后旧版本目录会被删掉，不能记住上次的路径。home、macApps 测试时可以换掉
 */
export function findDesktopEngine(spec: DesktopEngine, o: { plat?: string; home?: string | null; macApps?: (names: string[]) => string[] } = {}): DesktopEngineFound | null {
  const plat = o.plat ?? platform;
  if (plat === 'mac') {
    if (!spec.mac) return null;
    const apps = (o.macApps ?? macApps)(spec.mac.apps);
    if (!apps.length) return null;
    for (const app of apps) {
      const engine = join(app, spec.mac.engine);
      const exe = spec.runtime === 'exec' ? engine : macExeCandidates(app, spec.mac).find((x) => existsSync(x));
      if (exe && engineComplete(spec, engine)) return { appPath: app, launcher: app, engine, exe, version: macAppVersion(app) };
    }
    return { appPath: apps[0], launcher: apps[0], engine: null, exe: null, problem: 'incomplete' };
  }
  if (plat !== 'windows' && plat !== 'wsl') return null;
  const home = o.home !== undefined ? o.home : winHome;
  const w = spec.win;
  if (!w || !home) return null;
  const root = join(home, w.root);
  const versions = join(root, 'versions');
  const launcherPath = join(root, w.launcher);
  const launcher = existsSync(launcherPath) ? launcherPath : null;
  if (!launcher && !existsSync(versions)) return null;
  const base = { appPath: root, launcher };
  if (w.updating && updatingNow(join(root, w.updating))) return { ...base, engine: null, exe: null, problem: 'updating' };
  // 先用记录里的当前版本，其次版本号从大到小
  let names: string[] = [];
  try { names = readdirSync(versions).filter((n) => VERSION_DIR.test(n)).sort(cmpVersion).reverse(); } catch { /* 没有 versions 目录 */ }
  const active = activeVersion(root);
  for (const v of [...new Set([...(active ? [active] : []), ...names])]) {
    const dir = join(versions, v);
    const engine = join(dir, w.engine);
    const exe = spec.runtime === 'exec' ? engine : join(dir, w.exe);
    if (engineComplete(spec, engine) && existsSync(exe)) return { ...base, engine, exe, version: v };
  }
  // 旧布局：没有 versions 目录，直接装在 root 下
  if (w.flatExe) {
    const engine = join(root, w.engine);
    const exe = spec.runtime === 'exec' ? engine : join(root, w.flatExe);
    if (engineComplete(spec, engine) && existsSync(exe)) return { ...base, engine, exe };
  }
  return { ...base, engine: null, exe: null, problem: 'incomplete' };
}

/** 支持列表里写了桌面引擎的 agent：找它的桌面软件和引擎 */
export function locateDesktopEngine(id: AgentId): DesktopEngineFound | null {
  const d = entryOf(id)?.desktop;
  return d ? findDesktopEngine(d) : null;
}

/** 这一平台上桌面引擎在软件里的位置（Mac 用 mac，Windows / WSL 用 win）；没写 = 这一平台不支持 */
export function desktopLayout(spec: DesktopEngine, plat: string = platform): DesktopEngine['mac'] | DesktopEngine['win'] | undefined {
  return plat === 'mac' ? spec.mac : plat === 'windows' || plat === 'wsl' ? spec.win : undefined;
}

/** desktopEngineAt 的结果：哪个 agent、怎么运行、版本、打开桌面软件用的程序（登录时用；找不到时 null） */
export interface DesktopEngineAt { id: AgentId; spec: DesktopEngine; exe: string; version?: string; launcher: string | null }

/**
 * 这个路径是不是某个桌面软件里的引擎入口（自动找到的、设置里指定的都认）：
 * 按支持列表里写的位置倒推出软件目录和运行它的程序。不是时返回 null。
 * Windows、Mac 的文件系统默认不分大小写（WSL 下的 /mnt/c 也是）：比较时不分
 */
export function desktopEngineAt(path: string, plat: string = platform): DesktopEngineAt | null {
  const p = path.replace(/\\/g, '/').toLowerCase();
  for (const e of CATALOG) {
    const d = e.desktop;
    const layout = d && desktopLayout(d, plat);
    if (!d || !layout || !p.endsWith(`/${layout.engine.toLowerCase()}`)) continue;
    const dir = path.slice(0, path.length - layout.engine.length - 1);
    if (plat === 'mac') {
      const exe = d.runtime === 'exec' ? path : macExeCandidates(dir, d.mac!).find((x) => existsSync(x));
      if (exe) return { id: e.id, spec: d, exe, version: macAppVersion(dir), launcher: dir };
      continue;
    }
    const w = d.win!;
    // 版本目录 root/versions/<版本>，或旧布局直接是 root
    const v = basename(dir);
    const versioned = VERSION_DIR.test(v) && basename(dirname(dir)).toLowerCase() === 'versions';
    const root = versioned ? dirname(dirname(dir)) : dir;
    const launcherPath = join(root, w.launcher);
    const launcher = existsSync(launcherPath) ? launcherPath : null;
    if (d.runtime === 'exec') return { id: e.id, spec: d, exe: path, launcher, ...(versioned ? { version: v } : {}) };
    const exe = [w.exe, ...(w.flatExe ? [w.flatExe] : [])].map((n) => join(dir, n)).find((x) => existsSync(x));
    if (!exe) continue;
    return { id: e.id, spec: d, exe, launcher, ...(versioned ? { version: v } : {}) };
  }
  return null;
}

/**
 * 桌面引擎自己的配置目录（configDirEnv 指向这里）：AGA 的数据目录下 engines/<agent>。
 * WSL 下运行的是 Windows 程序：AGA 的数据目录不在 Windows 盘上时放到 Windows 版 AGA 的数据目录下（默认 Windows 用户目录的 .aga，
 * Windows 版改过位置时跟着它的 location.json 走：不然 Windows 版搬走数据后这里还指着删掉的旧副本）
 */
export function engineConfigDir(id: AgentId, winProgram: boolean, root: string = dataDir, winAga: (home: string) => string = windowsAgaDir): string {
  const base = winProgram && platform === 'wsl' && !isOnWindowsDrive(root) && winHome ? winAga(winHome) : root;
  return join(base, 'engines', id);
}

/** Windows 版 AGA 的数据目录（WSL 下看到的路径）：它的 location.json 记着的位置，没有时 <Windows 用户目录>/.aga */
export function windowsAgaDir(winHomeLocal: string): string {
  return resolveDataHome({ env: {}, home: winHomeLocal, mapDir: toLocalPath }).dir;
}

/**
 * 本机运行的 Claude Code / Codex / Antigravity 把会话记录写在哪个数据目录（agent 地图读子 agent 的完整记录用）：
 * Claude Code 是 CLAUDE_CONFIG_DIR，没设时 ~/.claude；Codex 是 CODEX_HOME，没设时 ~/.codex；Antigravity 是 ~/.gemini/antigravity-cli。
 * Windows 程序的 ~ 是 Windows 用户目录；WSL 下运行 Windows 程序时 AGA 的环境变量传不过去（没列进 WSLENV），只看 Windows 用户目录。
 * 别的 agent 为 undefined
 */
export function engineHomeFor(agent: AgentId, o: { plat: string; exe?: string; winHome: string | null; home: string; env: NodeJS.ProcessEnv }): string | undefined {
  // Antigravity 命令行（agy）：~/.gemini/antigravity-cli（子 agent 的记录在它的 brain/ 下；桌面版 IDE 用旁边的 antigravity）。
  // agy 程序里有 GEMINI_HOME 这样的变量名，但没核实它的含义，不跟着改
  const v = agent === 'cc' ? { env: 'CLAUDE_CONFIG_DIR', dir: '.claude' } : agent === 'cx' ? { env: 'CODEX_HOME', dir: '.codex' }
    : agent === 'ag' ? { env: '', dir: join('.gemini', 'antigravity-cli') } : null;
  if (!v) return undefined;
  const set = v.env ? o.env[v.env]?.trim() : undefined;
  // WSL 下：/mnt/<盘符>/… 上的 .exe 是 Windows 程序（没给路径时，本机自动找到的也是 Windows 的）
  const winFromWsl = o.plat === 'wsl' && (!o.exe || /^\/mnt\/[a-z]\//i.test(o.exe) || /\.exe$/i.test(o.exe));
  if (winFromWsl) return o.winHome ? join(o.winHome, v.dir) : undefined;
  if (set) return set;
  return join(o.plat === 'windows' && o.winHome ? o.winHome : o.home, v.dir);
}

export const engineHome = (agent: AgentId, exe?: string): string | undefined =>
  engineHomeFor(agent, { plat: platform, exe, winHome, home: homedir(), env: process.env });

/** 启动一个 agent 引擎：程序、参数（放在 agent 自己的参数前面）、环境变量（undefined = 照常继承） */
export interface Launch { cmd: string; args: string[]; env?: NodeJS.ProcessEnv }

/**
 * 桌面引擎的启动方式，和桌面软件自己启动它一样：electron 的用软件的 Electron 程序加 ELECTRON_RUN_AS_NODE=1 运行入口脚本，
 * 再加上支持列表里写的环境变量；configDirEnv 里的变量指向 AGA 自己的目录（configDir，不传时按 engineConfigDir），
 * 不碰单独装的命令行和桌面软件的配置目录。WSL 下运行 Windows 程序时，这些变量要列进 WSLENV 才传得过去，路径也要换成 Windows 写法
 */
export function desktopLaunch(script: string, at: { id: AgentId; spec: DesktopEngine; exe: string }, plat: string = platform, base: NodeJS.ProcessEnv = childEnv() ?? process.env, configDir?: string): Launch {
  const winExe = plat === 'wsl' && /^\/mnt\/[a-z]\//.test(at.exe);
  const extra: Record<string, string> = { ...(at.spec.env ?? {}), ...(at.spec.runtime === 'electron' ? { ELECTRON_RUN_AS_NODE: '1' } : {}) };
  if (at.spec.configDirEnv?.length) {
    const dir = configDir ?? engineConfigDir(at.id, winExe);
    try { mkdirSync(dir, { recursive: true }); } catch { /* 建不了：引擎自己会再试 */ }
    for (const k of at.spec.configDirEnv) extra[k] = winExe ? toAgentPath(dir) : dir;
  }
  const env: NodeJS.ProcessEnv = { ...base, ...extra };
  if (winExe) env.WSLENV = [base.WSLENV, ...Object.keys(extra).map((k) => `${k}/w`)].filter(Boolean).join(':');
  if (at.spec.runtime === 'exec') return { cmd: script, args: [], env };
  return { cmd: at.exe, args: [winExe ? toAgentPath(script) : script], env };
}

/**
 * 本机的命令行 agent 怎么启动（跑任务、读模型列表、看版本、登录都用它）：桌面软件里的引擎按 desktopLaunch；
 * 其他按 cliLaunch（.cmd 包装改用 node 跑入口等）
 */
export function agentLaunch(path: string, plat: string = platform): Launch {
  const at = desktopEngineAt(path, plat);
  if (at) return desktopLaunch(path, at, plat);
  const [cmd, args] = cliLaunch(path);
  return { cmd, args, env: childEnv() };
}

// ---------- 用户在设置里指定的路径 ----------

/** Windows 上能直接当命令用的扩展名（.cmd / .bat / .ps1 启动时再转换，见 launchCmd） */
const WIN_EXEC_EXT = /\.(exe|cmd|bat|ps1)$/i;

/**
 * Windows 包装能不能不经 cmd.exe 启动：只认 npm 生成的、能改用 node 直接跑入口的 .cmd。
 * 加 shell 会让任务内容经过 cmd.exe 解释（BatBadBut），所以别的批处理一律不收。
 * .ps1 换成旁边同名的 .cmd（npm 总会一起生成）；不经 PowerShell，避免停止时只杀掉外壳
 */
function usableWrapper(c: string): string | null {
  if (/\.exe$/i.test(c)) return c;
  const cmd = /\.ps1$/i.test(c) ? c.replace(/\.ps1$/i, '.cmd') : c;
  if (cmd !== c && !existsSync(cmd)) return null;
  return resolveShim(cmd)[0] !== cmd ? cmd : null;
}

/**
 * 设置里给某个 agent 指定的命令行路径：是能运行的文件才用，否则返回 null（照常自动查找）。
 * Windows 只认可执行的扩展名（没写扩展名时试 .exe / .cmd）；WSL 下 Windows 盘上的程序同样按扩展名；其他看执行权限
 */
export function resolveCustomPath(raw: string | undefined, plat: string = platform, toLocal: (p: string) => string = toLocalPath): string | null {
  const p0 = typeof raw === 'string' ? raw.trim().replace(/^"(.*)"$/, '$1') : '';
  if (!p0) return null;
  const p = toLocal(p0);
  const win = plat === 'windows' || plat === 'wsl';
  const cands = win && !WIN_EXEC_EXT.test(p) ? [p, `${p}.exe`, `${p}.cmd`] : [p];
  for (const c of cands) {
    let st;
    try { st = statSync(c); } catch { continue; }
    if (!st.isFile()) continue;
    // 桌面软件里的引擎入口（不带扩展名的 Node 脚本）：用软件自己的 Electron 运行，见 desktopEngineAt
    if (desktopEngineAt(c, plat)) return c;
    if (win && WIN_EXEC_EXT.test(c)) { const u = usableWrapper(c); if (u) return u; continue; }
    if (plat !== 'windows' && (st.mode & 0o111) !== 0) return c;
  }
  return null;
}

/**
 * 启动命令：.cmd / .bat 不能不经 cmd.exe 直接启动，改用 node 跑它的入口（resolveShim）；
 * .ps1 用旁边同名的 .cmd（设置里的路径已经换好，这里兜底）。其他照原样
 */
export function launchCmd(path: string): [string, string[]] {
  if (/\.ps1$/i.test(path)) {
    const cmd = path.replace(/\.ps1$/i, '.cmd');
    return existsSync(cmd) ? resolveShim(cmd) : [path, []];
  }
  return /\.(cmd|bat)$/i.test(path) ? resolveShim(path) : [path, []];
}

/**
 * 找命令行 agent：按顺序试几个命令名；都没有时再看 Claude 桌面应用的 MSIX 包里的 npm 目录。
 * MSIX 目录只在这里找（只找命令行 agent 的命令名），不用来找 node、npm 这些。msix 测试时可以换掉
 */
export function locateCli(commands: string[], msix: () => string[] = msixNpmDirs): string | null {
  for (const c of commands) { const p = locateCommand(c); if (p) return p; }
  for (const c of commands) {
    if (!/^[\w.-]+$/.test(c)) continue;
    for (const dir of msix()) for (const n of [`${c}.exe`, `${c}.cmd`]) { const p = join(dir, n); if (existsSync(p)) return p; }
  }
  return null;
}

/** 路径在 %LOCALAPPDATA%\Packages 下面（MSIX 包的目录） */
function inMsixPackages(path: string): boolean {
  const root = msixPackagesRoot();
  if (!root) return false;
  const rel = relative(root, path);
  return !!rel && !rel.startsWith('..') && !isAbsolute(rel);
}

/**
 * npm 在 Windows 上装的命令是 .cmd 包装，不能直接带着任意参数启动（要经过 cmd.exe，会解释参数里的特殊字符）。
 * 读出它调用的入口脚本，改成用 node 直接运行。入口可能是 .js，也可能是不带扩展名、以 #!/usr/bin/env node 开头的脚本：
 * npm（cmd-shim）生成的包装最后一行是 "%_prog%" "%dp0%\…\入口" %*。
 * Mac / Linux 上没有 node 时，node 脚本改用桌面软件自带的 Node 运行。
 */
export function resolveShim(path: string): [string, string[]] {
  if (!/\.(cmd|bat)$/i.test(path)) return platform === 'mac' || isPosixNative ? nodeScript(path) : [path, []];
  try {
    const body = readFileSync(path, 'utf8');
    const m = /"%~?dp0%\\?([^"]+)"\s*%\*/i.exec(body) ?? /"%~?dp0%\\?([^"]+?\.(?:c|m)?js)"/i.exec(body);
    // 入口是 .js，或者包装会找 node.exe（cmd-shim 给 node 脚本写的），才改用 node 运行
    if (m && (/\.(?:c|m)?js$/i.test(m[1]) || /%~?dp0%?\\node\.exe/i.test(body))) {
      const js = join(dirname(path), m[1].replace(/\\/g, '/'));
      if (existsSync(js) && !statSync(js).isDirectory()) {
        // 包装旁边的 node.exe 优先；包装在 MSIX 包的目录里时不用它，用 PATH 上的 node
        const local = join(dirname(path), 'node.exe');
        // WSL 下 Windows 盘上的包装是给 Windows 用的：要用 Windows 的 node.exe（Linux 的 node 看不到 Windows 上的登录）
        const node = existsSync(local) && !inMsixPackages(path) ? local
          : platform === 'wsl' && isOnWindowsDrive(path) ? locateCommand('node.exe') ?? fallbackNode()
          : locateCommand('node') ?? fallbackNode() ?? 'node';
        if (!node) return [path, []];
        // WSL 下用 Windows 的 node.exe 时，脚本路径要换成 Windows 的写法
        return [node, [platform === 'wsl' && /\.exe$/i.test(node) ? toAgentPath(js) : js]];
      }
    }
  } catch { /* 读不出来就照原样运行 */ }
  return [path, []];
}

/**
 * 本机的命令行 agent 怎么启动：.cmd 包装改用 node 跑入口（没装 Node 时借桌面软件自带的），
 * .ps1 换成旁边的 .cmd；Mac / Linux 上没有 node 的 node 脚本也借用自带的 Node。跑任务和读模型列表都用它
 */
export function cliLaunch(path: string): [string, string[]] {
  return /\.ps1$/i.test(path) ? launchCmd(path) : resolveShim(path);
}

/** Mac / Linux：PATH 上没有 node、而命令是 node 脚本时，用桌面软件自带的 Node 运行它 */
function nodeScript(path: string): [string, string[]] {
  if (locateCommand('node')) return [path, []];
  try {
    const fd = openSync(path, 'r');
    const buf = Buffer.alloc(128);
    const n = readSync(fd, buf, 0, 128, 0);
    closeSync(fd);
    if (/^#!.*\bnode\b/.test(buf.subarray(0, n).toString('utf8').split('\n')[0])) {
      const node = fallbackNode();
      if (node) return [node, [path]];
    }
  } catch { /* 照原样运行 */ }
  return [path, []];
}

/** 把参数模板切成参数：支持双引号、单引号 */
export function splitArgs(s: string): string[] {
  const out: string[] = [];
  let cur = '';
  let q: string | null = null;
  let has = false;
  for (const ch of s) {
    if (q) { if (ch === q) q = null; else cur += ch; continue; }
    if (ch === '"' || ch === "'") { q = ch; has = true; continue; }
    if (/\s/.test(ch)) { if (cur || has) out.push(cur); cur = ''; has = false; continue; }
    cur += ch;
  }
  if (cur || has) out.push(cur);
  return out;
}

/**
 * 注册的普通命令的参数：{prompt} 换成任务，{model} 换成模型，{effort} 换成推理强度
 * （没选模型 / 强度时连同前面的选项一起去掉）
 */
export function customArgs(template: string, prompt: string, model?: string, effort?: string): { args: string[]; viaStdin: boolean } {
  const raw = splitArgs(template);
  const args: string[] = [];
  let viaStdin = true;
  const values: [string, string | undefined][] = [['{model}', model], ['{effort}', effort]];
  for (let i = 0; i < raw.length; i++) {
    const a = raw[i];
    const slot = values.find(([k]) => a.includes(k));
    if (slot) {
      const [k, v] = slot;
      if (!v) { if (a === k && args.length && args[args.length - 1].startsWith('-')) args.pop(); continue; }
      args.push(a.replaceAll(k, v));
      continue;
    }
    if (a.includes('{prompt}')) { viaStdin = false; args.push(a.replaceAll('{prompt}', prompt)); continue; }
    args.push(a);
  }
  return { args, viaStdin };
}

export function locateDesktopApp(id: AgentId): string | null {
  if (platform === 'mac') {
    const names: Record<string, string[]> = { cc: ['Claude'], cx: ['Codex', 'ChatGPT'], ag: ['Antigravity'] };
    return names[id] ? macApps(names[id])[0] ?? null : null;
  }
  if (id === 'ag' && winHome) {
    const p = join(winHome, 'AppData/Local/Programs/antigravity/Antigravity.exe');
    return existsSync(p) ? p : null;
  }
  if (id === 'ag' && isPosixNative) return linuxAgyApp(existsSync, (n) => which(n));
  return null;
}

/** Linux 上的 Antigravity 桌面应用：deb / tar 的安装位置，其次 PATH 上的 antigravity */
export function linuxAgyApp(exists: (p: string) => boolean, whichFn: (name: string) => string | null): string | null {
  return ['/usr/bin/antigravity', '/usr/share/antigravity/antigravity', '/opt/Antigravity/antigravity'].find((p) => exists(p)) ?? whichFn('antigravity');
}

// ---------- 适配器 ----------

const short = (s: unknown, n = 160) => {
  const str = typeof s === 'string' ? s : JSON.stringify(s ?? '');
  return str.length > n ? `${str.slice(0, n)}…` : str;
};

// 见 shared/agents.ts：含 Claude Code 登录过期、刷新失败等说法
const LOGGED_OUT = LOGGED_OUT_RE;

const claude: Adapter = {
  locate: locateClaude,
  // auto：由 Claude 自己判断哪些操作可以直接放行；plan：只读
  // 每次询问：可以改文件，命令一律不放行（无界面模式没法弹框）；帮我判断：auto；完全访问：bypassPermissions
  // 加速、Ultracode：-p 模式下要每次用 --settings 打开（不会写进用户设置）；两个都设时合成一个 --settings
  // AskUserQuestion 在无界面模式下没法用，改用 AGA 的提问格式；--disallowedTools 会吞掉后面的参数，所以放最后
  // --forward-subagent-text：子 agent 的文字、思考也带着 parent_tool_use_id 发出来（进 agent 地图，不算这一步的文字；思考丢掉）
  // --add-dir（项目的额外文件夹）也会吞掉后面的参数：每个前面都写一次，放在 --disallowedTools 前面
  args: ({ write, resume, fork, model, effort, permission = 'auto', fast, ultracode, instructions, images, forwardText, addDirs = [] }) => ['-p', '--output-format', 'stream-json', '--verbose',
    ...(forwardText ? [FORWARD_TEXT_FLAG] : []),
    // 带图片时改用 stream-json 输入，把图片作为消息内容直接交给模型
    ...(images ? ['--input-format', 'stream-json'] : []),
    '--permission-mode', !write ? 'plan' : permission === 'ask' ? 'acceptEdits' : permission === 'full' ? 'bypassPermissions' : 'auto',
    ...(resume ? ['--resume', resume, ...(fork ? ['--fork-session'] : [])] : []),
    ...(model ? ['--model', model] : []), ...(effort ? ['--effort', effort] : []),
    ...(fast !== undefined || ultracode ? ['--settings', JSON.stringify({ ...(fast !== undefined ? { fastMode: fast } : {}), ...(ultracode ? { ultracode: true } : {}) })] : []),
    ...(instructions ? ['--append-system-prompt', instructions] : []),
    ...addDirs.flatMap((d) => ['--add-dir', d]),
    '--disallowedTools', 'AskUserQuestion'],
  promptVia: 'stdin',
  stdin: (prompt, images) => `${JSON.stringify({
    type: 'user',
    message: {
      role: 'user',
      content: [
        { type: 'text', text: prompt },
        ...images.flatMap((i) => {
          try {
            return [{ type: 'image', source: { type: 'base64', media_type: imageMime(i.local), data: readFileSync(i.local).toString('base64') } }];
          } catch { return []; }
        }),
      ],
    },
  })}\n`,
  parse: (ev) => claudeFrame(ev),
};

/** CodeBuddy 一次运行里要记住的：还在等 tool_result 的节点（tool_use id → 种类） */
interface CodebuddyRun { waiting: CodebuddyWaiting }

/**
 * Claude Code 格式的 stream-json 一帧 → 事件。
 * cb：这是 CodeBuddy Code（WorkBuddy）的输出，带着这次运行的状态。和 Claude Code 不一样的地方（按它的程序包里写帧的代码）：
 * task_type 是工具名；-p 下没有后台运行（要求后台的 Agent 前台跑完、Bash 被拒绝），节点的结束看它的 tool_result；
 * 用量按 result._meta 的 sessionCost 分主 agent 和子 agent（见 codebuddyResultUsage），total_cost_usd 一直是 0（不算花费）、
 * 失败的原因在 errors 里；出错时还可能直接输出 {type:'error', error}。
 * keepalive、status、mcp_status、ai-title、topic、stream_event 这些帧不用（落到最后的 return []）
 */
function claudeFrame(ev: any, cb?: CodebuddyRun): EngineEvent[] {
  if (ev.type === 'system' && ev.subtype === 'init') return typeof ev.session_id === 'string' && ev.session_id ? [{ kind: 'session', id: ev.session_id, map: true }] : [];
  if (ev.type === 'assistant') {
    const parent: string | undefined = ev.parent_tool_use_id || undefined;
    const out: EngineEvent[] = [];
    // CodeBuddy：子 agent、后台命令都等它的 tool_result 来结束（-p 下要求后台的 Agent 也是前台跑完，先不算后台；
    // 真的转到后台时 task_started 会补上）
    const wait = (spawn: NodeEvent | null) => {
      if (!cb || spawn?.kind !== 'node' || !spawn.create) return;
      if (spawn.create.kind === 'agent') {
        spawn.create.background = false;
        cb.waiting.set(spawn.ref, 'agent');
      } else if (spawn.create.kind === 'shell') cb.waiting.set(spawn.ref, 'shell');
    };
    for (const c of ev.message?.content ?? []) {
      // 子 agent（Agent 等启动的）的输出带 parent_tool_use_id：进 agent 地图里那个子 agent，不算这一步自己的文字、工具和提问
      if (parent) {
        if (c.type === 'text' && c.text) out.push({ kind: 'node-text', ref: parent, text: c.text });
        else if (c.type === 'tool_use' && c.name !== 'AskUserQuestion') {
          const spawn = spawnFromToolUse(c, parent);
          if (spawn) out.push(spawn);
          wait(spawn);
          const i = c.input ?? {};
          out.push({ kind: 'node-tool', ref: parent, tool: { name: String(c.name ?? ''), detail: short(i.command ?? i.file_path ?? i.path ?? i.pattern ?? i.url ?? i.description ?? i), ...(spawn ? { node: spawn.ref } : {}) } });
        }
        continue;
      }
      if (c.type === 'text' && c.text) out.push({ kind: 'text', text: c.text });
      if (c.type === 'tool_use' && c.name === 'AskUserQuestion') {
        const q = questionFromTool(c.input);
        if (q) out.push({ kind: 'question', question: q });
      } else if (c.type === 'tool_use') {
        const i = c.input ?? {};
        // 启动子 agent / 工作流 / 后台命令的：先建节点，工具记录指向它
        const spawn = spawnFromToolUse(c);
        if (spawn) out.push(spawn);
        wait(spawn);
        out.push({ kind: 'tool', name: c.name, detail: short(i.command ?? i.file_path ?? i.path ?? i.pattern ?? i.url ?? i.description ?? i), ...(spawn ? { node: spawn.ref } : {}) });
      }
    }
    return out;
  }
  if (ev.type === 'user') return cb ? [...nodesFromUser(ev), ...codebuddyResults(ev, cb.waiting)] : nodesFromUser(ev);
  if (ev.type === 'system' && ev.subtype !== 'init') {
    // 前台子 agent 转到后台（CodeBuddy 的 ctrl+b）：之后的 task_* 帧来结束它，tool_result 只是“已转到后台”
    if (cb && ev.subtype === 'task_started' && typeof ev.tool_use_id === 'string') cb.waiting.delete(ev.tool_use_id);
    return nodesFromSystem(ev, cb ? 'codebuddy' : undefined);
  }
  if (ev.type === 'rate_limit_event') return [{ kind: 'limits', windows: claudeWindows(ev.rate_limit_info) }];
  if (ev.type === 'result') {
    const denied: any[] = ev.permission_denials ?? [];
    const { usage, add } = cb ? { usage: codebuddyResultUsage(ev).usage, add: false } : claudeResultUsage(ev);
    const out: EngineEvent[] = denied.map((d) => ({ kind: 'warn', text: `denied:${d.tool_name ?? ''} ${short(d.tool_input?.command ?? d.tool_input?.file_path ?? '')}` }));
    const errors = cb && Array.isArray(ev.errors) ? ev.errors.filter((x: unknown): x is string => typeof x === 'string' && !!x.trim()).join('\n') : '';
    const msg = typeof ev.result === 'string' && ev.result ? ev.result : errors;
    out.push({ kind: 'usage', usage, ...(add ? { add: true } : {}) });
    if (ev.fast_mode_disabled_reason && ev.fast_mode_disabled_reason !== 'sdk_opt_in_required') out.push({ kind: 'warn', text: `fast-unavailable:${ev.fast_mode_disabled_reason}` });
    if (ev.is_error) out.push({ kind: 'done', ok: false, error: msg || ev.subtype, loggedOut: LOGGED_OUT.test(msg) });
    else out.push({ kind: 'done', ok: true });
    return out;
  }
  // CodeBuddy 的命令行没连上它自己的后台服务等情况（CliExecutor.writeError）
  if (cb && ev.type === 'error') {
    const msg = typeof ev.error === 'string' ? ev.error : short(ev.error ?? 'error', 400);
    return [{ kind: 'done', ok: false, error: msg, loggedOut: LOGGED_OUT.test(msg) }];
  }
  return [];
}

/** CodeBuddy Code 的 stream-json：每次运行一个（记着还在等结果的前台子 agent） */
export function codebuddyParser(): (ev: any) => EngineEvent[] {
  const run: CodebuddyRun = { waiting: new Map() };
  return (ev) => (ev && typeof ev === 'object' ? claudeFrame(ev, run) : []);
}

/**
 * CodeBuddy 的 result 里的用量。它的 input_tokens 是模型接口的 prompt_tokens（OpenAI 的算法，已经包含读缓存、写缓存），
 * cache_read_input_tokens 是其中读缓存的部分（它自己算上下文用量时也是减掉缓存）：输入 = input − 读缓存，写缓存已经在里面。
 * 输入比缓存还少的是 Anthropic 的算法（input 不含缓存）：照 Claude Code 的算。
 * total_cost_usd 写死是 0：不当作花费；也没有 model_usage_since_last_result，一次运行只有一个 result
 */
/**
 * CodeBuddy 一次运行的用量（真实录制核对过）：result._meta 的 sessionCost 按成员列出主 agent 和每个子 agent
 * （inputTokens 不含缓存读取），主 agent 的算这一步的，子 agent 的加起来另记（像 Codex 的 usageSub）。
 * 注意 result.usage 的 input_tokens 是所有成员含缓存读取的合计，cache_read_input_tokens 却只是主 agent 的，不能直接相减。
 * 没有 sessionCost 时用 modelUsage（所有成员合计），再没有才用 result.usage 推算
 */
export function codebuddyResultUsage(ev: any): { usage: RunUsage; sub?: RunUsage } {
  const n = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) && x > 0 ? x : 0);
  const of = (u: any): RunUsage => ({ inputTokens: n(u?.inputTokens) + n(u?.cacheWriteTokens), outputTokens: n(u?.outputTokens), cachedTokens: n(u?.cacheReadTokens) });
  const members: any[] = Array.isArray(ev?._meta?.['codebuddy.ai/sessionCost']?.members) ? ev._meta['codebuddy.ai/sessionCost'].members : [];
  const main = members.find((m) => m?.name === 'main' && !m?.sessionId);
  if (main?.usage) {
    const rest = members.filter((m) => m !== main && m?.usage);
    if (!rest.length) return { usage: of(main.usage) };
    const sub = rest.map((m) => of(m.usage)).reduce((a, b) => ({ inputTokens: a.inputTokens! + b.inputTokens!, outputTokens: a.outputTokens! + b.outputTokens!, cachedTokens: a.cachedTokens! + b.cachedTokens! }));
    return { usage: of(main.usage), sub };
  }
  const mu = ev?.modelUsage;
  if (mu && typeof mu === 'object' && !Array.isArray(mu) && Object.keys(mu).length) {
    const out: RunUsage = { inputTokens: 0, outputTokens: 0, cachedTokens: 0 };
    for (const m of Object.values<any>(mu)) {
      out.inputTokens! += n(m?.inputTokens) + n(m?.cacheCreationInputTokens);
      out.outputTokens! += n(m?.outputTokens);
      out.cachedTokens! += n(m?.cacheReadInputTokens);
    }
    return { usage: out };
  }
  return { usage: codebuddyUsage(ev?.usage) };
}

export function codebuddyUsage(u: any): RunUsage {
  const n = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) && x > 0 ? x : 0);
  const input = n(u?.input_tokens);
  const read = n(u?.cache_read_input_tokens);
  const write = n(u?.cache_creation_input_tokens);
  return { inputTokens: input >= read + write ? input - read : input + write, outputTokens: n(u?.output_tokens), cachedTokens: read };
}

/**
 * 一次运行的用量。后台任务（工作流、后台命令）结束后 Claude Code 会在同一个进程里再开一轮，每轮一个 result。
 * modelUsage、total_cost_usd 是累计的，而且接着上一次会话（--resume）算，包括以前几次运行的：不能用。
 * model_usage_since_last_result 是从上一个 result 到这个之间的（第一个 result 就是这个进程开始以来的），
 * 一个进程里的加起来正好是这次运行的（add）。没有这个字段的旧版本退回只看这一轮的 usage（替换）
 */
export function claudeResultUsage(ev: any): { usage: RunUsage; add: boolean } {
  const since = ev.model_usage_since_last_result;
  if (since && typeof since === 'object' && !Array.isArray(since)) {
    const n = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : 0);
    const out = { inputTokens: 0, outputTokens: 0, cachedTokens: 0, costUsd: 0 };
    for (const m of Object.values<any>(since)) {
      out.inputTokens += n(m?.inputTokens) + n(m?.cacheCreationInputTokens);
      out.outputTokens += n(m?.outputTokens);
      out.cachedTokens += n(m?.cacheReadInputTokens);
      out.costUsd += n(m?.costUSD);
    }
    return { usage: out, add: true };
  }
  const u = ev.usage ?? {};
  return {
    usage: {
      inputTokens: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0), outputTokens: u.output_tokens ?? 0,
      cachedTokens: u.cache_read_input_tokens ?? 0, costUsd: typeof ev.total_cost_usd === 'number' ? ev.total_cost_usd : undefined,
    },
    add: false,
  };
}

/** 两段用量加起来 */
function plusUsage(a: RunUsage | undefined, b: RunUsage): RunUsage {
  if (!a) return { ...b };
  const n = (x?: number, y?: number) => (x ?? 0) + (y ?? 0);
  return {
    inputTokens: n(a.inputTokens, b.inputTokens), outputTokens: n(a.outputTokens, b.outputTokens), cachedTokens: n(a.cachedTokens, b.cachedTokens),
    ...(a.costUsd != null || b.costUsd != null ? { costUsd: n(a.costUsd, b.costUsd) } : {}),
  };
}

const codex: Adapter = {
  locate: locateCodex,
  // 项目的额外文件夹（只在 workspace-write 时）：新会话用 --add-dir；exec resume 没有 --add-dir，改用 -c 设可写目录
  args: ({ write, resume, model, effort, addDirs = [] }) => {
    const sandbox = write ? 'workspace-write' : 'read-only';
    const choose = [...(model ? ['-m', model] : []), ...(effort ? ['-c', `model_reasoning_effort="${effort}"`] : [])];
    const dirs = write ? addDirs : [];
    return resume
      ? ['exec', 'resume', '--json', '--skip-git-repo-check', '-c', `sandbox_mode="${sandbox}"`, ...codexWritableRoots(write, 'auto', dirs), ...choose, resume, '-']
      : ['exec', '--json', '--skip-git-repo-check', '-s', sandbox, ...dirs.flatMap((d) => ['--add-dir', d]), ...choose, '-'];
  },
  promptVia: 'stdin',
  parse(ev) {
    if (ev.type === 'thread.started') return [{ kind: 'session', id: ev.thread_id }];
    const it = ev.item;
    if (ev.type === 'item.started' && it?.type === 'command_execution') return [{ kind: 'tool', name: 'shell', detail: short(it.command) }];
    if (ev.type === 'item.completed') {
      if (it?.type === 'agent_message' && it.text) return [{ kind: 'text', text: it.text }];
      if (it?.type === 'file_change') {
        return [{ kind: 'tool', name: 'edit', detail: short((it.changes ?? []).map((c: any) => c.path).join(', ')) }];
      }
      if (it?.type === 'mcp_tool_call' || it?.type === 'web_search') return [{ kind: 'tool', name: it.type, detail: short(it.tool ?? it.query ?? '') }];
      if (it?.type === 'error') return [{ kind: 'warn', text: short(it.message, 300) }];
    }
    if (ev.type === 'turn.completed') return [{ kind: 'done', ok: true }];
    if (ev.type === 'turn.failed' || ev.type === 'error') {
      const msg = ev.error?.message ?? ev.message ?? 'error';
      return [{ kind: 'done', ok: false, error: msg, loggedOut: LOGGED_OUT.test(msg) }];
    }
    return [];
  },
};

const antigravity: Adapter = {
  locate: locateAntigravity,
  // 执行时不传 --mode：用 agy 的默认自动模式，由它自己判断哪些命令可直接放行。
  // 传 accept-edits 时任何命令都需要授权，而无界面模式无法弹框，会被全部拒绝。
  // agy 没有系统提示参数：附加说明放在任务前面
  // 项目的额外文件夹：--add-dir（可重复）；旧版本不认这个参数会直接报错，只在 --help 里有它时带上（addDirOk）
  args: ({ write, resume, prompt, model, effort, permission = 'auto', instructions, projectId, addDirs = [], addDirOk }) => ['-p', instructions ? `${instructions}\n\n---\n\n${prompt}` : prompt, '--output-format', 'stream-json',
    // 会话归到 Antigravity 里对应的项目（否则都在“CLI Project”下）
    ...(projectId ? ['--project', projectId] : []),
    ...(addDirOk ? addDirs.flatMap((d) => ['--add-dir', d]) : []),
    ...(!write ? ['--mode', 'plan'] : permission === 'ask' ? ['--mode', 'accept-edits'] : permission === 'full' ? ['--dangerously-skip-permissions'] : []),
    ...(resume ? ['--conversation', resume] : []),
    ...(model ? ['--model', model] : []), ...(effort ? ['--effort', effort] : [])],
  promptVia: 'argv',
  // 会话都标上 map：agy 的 stream-json 报告它启动的子 agent（见 agNodes.ts）。
  // 会话只取主 agent 的（init、step_update、result 上的 conversation_id）；子 agent 的会话编号只当节点的别名
  parse(ev) {
    if (ev.event === 'init') return ev.conversation_id ? [{ kind: 'session', id: ev.conversation_id, map: true }] : [];
    const su = ev.step_update;
    if (ev.event === 'step_update' && su) {
      const out: EngineEvent[] = [];
      if (su.conversation_id) out.push({ kind: 'session', id: su.conversation_id, map: true });
      // 子 agent：先出节点，再出这一步的工具记录（记录要指到已经有的节点）
      const sub = agStepNodes(su);
      out.push(...sub.nodes);
      for (const t of sub.tools) out.push({ kind: 'tool', ...t });
      if (su.step_type === 'agent_response' && su.text_delta) out.push({ kind: 'text', text: su.text_delta, delta: true });
      if (su.step_type === 'tool' && su.state === 'ACTIVE') {
        const p = su.tool_info?.parameters ?? {};
        out.push({ kind: 'tool', name: su.tool_name ?? 'tool', detail: short(p.CommandLine ?? p.Path ?? p.Url ?? p.Query ?? '') });
      }
      return out;
    }
    if (ev.event === 'result') {
      const r = ev.result ?? {};
      const out: EngineEvent[] = [];
      if (r.conversation_id) out.push({ kind: 'session', id: r.conversation_id, map: true });
      if (r.usage) {
        out.push({ kind: 'usage', usage: {
          inputTokens: r.usage.input_tokens ?? 0, outputTokens: (r.usage.output_tokens ?? 0) + (r.usage.thinking_tokens ?? 0), cachedTokens: r.usage.cache_read_tokens ?? 0,
        } });
      }
      const denied: any[] = r.denied_actions ?? [];
      for (const d of denied) out.push({ kind: 'warn', text: `denied:${d.display_name ?? d.action ?? ''}` });
      const empty = !String(r.response ?? '').trim();
      // 被拒后它仍会报告 SUCCESS 但什么都没做：这种情况算失败
      // 是否掉线只看 error 和 status：回复正文里谈到“Invalid API key”等是在说用户的代码
      if (r.status !== 'SUCCESS') out.push({ kind: 'done', ok: false, error: short(r.error ?? r.status, 400), loggedOut: LOGGED_OUT.test(`${r.error ?? ''} ${r.status ?? ''}`) });
      else if (denied.length && empty) out.push({ kind: 'done', ok: false, error: 'denied' });
      else out.push({ kind: 'done', ok: true });
      return out;
    }
    return [];
  },
};

const CLAUDE_WINDOW: Record<string, string> = { five_hour: '5h', seven_day: 'weekly', seven_day_opus: 'weekly-opus', seven_day_sonnet: 'weekly-sonnet' };

/** Claude 的 rate_limit_event：各个窗口的使用比例（0–1）和重置时间（秒） */
export function claudeWindows(info: any): LimitWindow[] {
  if (!info) return [];
  const uw = info.unifiedWindows ?? info.unified_windows;
  if (uw && typeof uw === 'object') {
    return Object.entries(uw).map(([k, v]: [string, any]) => ({
      id: CLAUDE_WINDOW[k] ?? k,
      usedPercent: typeof v?.utilization === 'number' ? Math.round(v.utilization * 100) : null,
      resetsAt: v?.resetsAt ? v.resetsAt * 1000 : undefined,
      status: v?.status,
    }));
  }
  return [{ id: CLAUDE_WINDOW[info.rateLimitType] ?? info.rateLimitType ?? 'limit', usedPercent: typeof info.utilization === 'number' ? Math.round(info.utilization * 100) : null, resetsAt: info.resetsAt ? info.resetsAt * 1000 : undefined, status: info.status }];
}

export function imageMime(p: string): string {
  const e = p.toLowerCase().split('.').pop();
  return e === 'jpg' || e === 'jpeg' ? 'image/jpeg' : e === 'gif' ? 'image/gif' : e === 'webp' ? 'image/webp' : 'image/png';
}

export const ADAPTERS: Record<BuiltinAgent, Adapter> = { cc: claude, cx: codex, ag: antigravity };

// Windows 命令行长度上限约 32K 字符；走参数传入的任务内容要留余量
const ARGV_PROMPT_LIMIT = 24000;

export function runEngine(id: AgentId, prompt: string, o: RunOptions): RunHandle {
  // 用户自己添加的 ACP agent
  if (o.acp) return runAcp(id, prompt, o);
  // 支持列表里能用 ACP 的命令行 agent：装的版本认 ACP 就用它，否则照旧以纯文本运行（AGA_ACP=0 时一律纯文本）
  if (o.custom?.acp && process.env.AGA_ACP !== '0') return runCliAcpOrText(id, prompt, o);
  if (o.custom) return runTextCommand(id, prompt, o);
  const a = ADAPTERS[id as BuiltinAgent];
  if (!a) return { done: Promise.resolve({ ok: false, error: 'missing', text: '' }), stop: () => {} };
  const path = o.exe ?? (o.env ? null : a.locate());
  // 本机运行时 .cmd / .ps1 之类的包装要转换后才能启动（用户在设置里指定的路径可能是这种）
  const [cmd, pre] = path && !o.env ? launchCmd(path) : [path, [] as string[]];
  if (id === 'cx' && cmd && (o.protocol ?? (process.env.AGA_CODEX_EXEC ? 'exec' : 'app-server')) === 'app-server') {
    return runCodexAppServer(cmd, prompt, o, pre);
  }
  let child: ChildProcess | null = null;
  let stopped = false;
  // Claude Code：先看用户有没有设 AGA 用的令牌（Windows 上要读注册表，异步）
  const authReady = id === 'cc' && path ? claudeAuth() : Promise.resolve(null);
  // 同时问一下这个版本认不认 --forward-subagent-text（--help，每个可执行文件只问一次；超时、出错就不加）
  // Antigravity 有额外文件夹时问一下认不认 --add-dir（同样只跑 --help、按可执行文件记住）
  const agDirs = id === 'ag' && !!o.addDirs?.length;
  const probeAt: [string, string[], ProjectEnv | undefined] | null = (id === 'cc' || agDirs) && path ? (o.env ? [path, [], o.env] : [cmd!, pre, undefined]) : null;
  const forwardReady = probeAt && id === 'cc' ? claudeHasFlag(FORWARD_TEXT_FLAG, ...probeAt).catch(() => false) : Promise.resolve(false);
  const addDirReady = probeAt && agDirs ? claudeHasFlag('--add-dir', ...probeAt).catch(() => false) : Promise.resolve(false);

  const launch = (auth: Awaited<typeof authReady>, forwardText: boolean, addDirOk = false): Promise<Awaited<RunHandle['done']>> => new Promise((resolve) => {
    if (!path) return resolve({ ok: false, error: 'missing', text: '' });
    // 读令牌时已经点了停止
    if (stopped) return resolve({ ok: false, error: 'stopped', text: '' });
    if (a.promptVia === 'argv' && prompt.length > ARGV_PROMPT_LIMIT) {
      prompt = `${prompt.slice(0, ARGV_PROMPT_LIMIT)}\n\n[…内容过长，已截断 / truncated]`;
    }
    try {
      // 只有 Claude 的命令行能分叉；其他的分叉时开新会话（不能和原任务共用一个会话）
      const resume = o.fork && a !== claude ? undefined : o.resume;
      const args = a.args({ write: o.write, resume, fork: o.fork, prompt, model: o.model, effort: o.effort, permission: o.permission, fast: o.fast, ultracode: o.ultracode, instructions: o.instructions, projectId: o.projectId, images: !!(o.images?.length && a.stdin), forwardText, addDirs: o.addDirs, addDirOk });
      if (o.env) {
        // WSL 里的 Claude Code 也带上令牌（经 WSLENV 传过去）；SSH 不传：令牌不离开本机
        const wslTarget = id === 'cc' && o.env.kind === 'wsl' ? wslClaudeTarget(o.env.distro) : null;
        const env = wslTarget ? claudeEnv(childEnv() ?? process.env, auth, wslTarget) : undefined;
        child = spawnInEnv(o.env, path, args, { stdio: ['pipe', 'pipe', 'pipe'], ...(env ? { env } : {}) });
      } else {
        const env = id === 'cc' ? claudeEnv(childEnv() ?? process.env, auth, localTarget(cmd!)) : childEnv();
        child = spawn(cmd!, [...pre, ...args], { cwd: o.cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env });
        // 本机的 Claude Code 运行刚启动时可能在刷新登录：这段时间里 AGA 先不启动检查进程（见 probes.ts）
        if (id === 'cc') noteRunStart('cc');
      }
    } catch (err) {
      return resolve({ ok: false, error: String(err), text: '' });
    }
    // 一定要关闭标准输入：否则 agy 在 Windows 上会一直等待
    child.stdin!.on('error', () => {});
    child.stdin!.end(a.promptVia !== 'stdin' ? '' : o.images?.length && a.stdin ? a.stdin(prompt, o.images) : prompt);

    let session: string | undefined;
    let text = '';
    let usage: RunUsage | undefined;
    let final: Extract<EngineEvent, { kind: 'done' }> | null = null;
    let stderr = '';
    child.stderr!.on('data', (d) => { stderr = (stderr + d).slice(-4000); });
    const tee = engineTee(id);
    createInterface({ input: child.stdout! }).on('line', (line) => {
      tee?.(line);
      let ev: unknown;
      try { ev = JSON.parse(line); } catch { return; }
      for (const e of a.parse(ev)) {
        if (e.kind === 'session') { if (session === e.id) continue; session = e.id; }
        if (e.kind === 'text') text += e.delta ? e.text : (text ? '\n\n' : '') + e.text;
        if (e.kind === 'done') { final = e; continue; }
        if (e.kind === 'usage') usage = e.add ? plusUsage(usage, e.usage) : e.usage;
        o.onEvent(e);
      }
    });
    child.on('error', (err) => resolve({ ok: false, error: String(err), session, text }));
    child.on('close', (code) => {
      const f = final as Extract<EngineEvent, { kind: 'done' }> | null;
      if (stopped) return resolve({ ok: false, error: 'stopped', session, text, usage });
      if (f?.ok) return resolve({ ok: true, session, text, usage });
      // 记的答案过时了（同一路径换成了不认 --forward-subagent-text 的旧版本）：忘掉，这一步不带它再跑一次
      if (forwardText && probeAt && !f && !session && !text && FORWARD_TEXT_REJECTED.test(stderr)) {
        forgetClaudeFlags(...probeAt);
        return resolve(launch(auth, false));
      }
      const error = f?.error || stderr.trim().split('\n').slice(-3).join('\n') || `exit ${code}`;
      resolve({ ok: false, error, session, text, usage, loggedOut: f?.loggedOut || LOGGED_OUT.test(error) || LOGGED_OUT.test(stderr) });
    });
  });
  const done = Promise.all([authReady, forwardReady, addDirReady]).then(([auth, forwardText, addDirOk]) => launch(auth, forwardText, addDirOk));

  return {
    done,
    stop: () => {
      stopped = true;
      const c = child as ChildProcess | null;
      c?.kill();
    },
  };
}

/** 经 wsl.exe（或同一个发行版里直接）启动 WSL 里的 Claude Code 时，令牌怎么传过去 */
function wslClaudeTarget(distro: string): ClaudeTarget {
  if (platform === 'windows') return 'wsl-from-win';
  return wslSelf(distro) ? 'local' : 'wsl-from-wsl';
}

/**
 * 把标准输出按行分成 JSON 帧和普通文字（claude-stream 格式的命令行 agent 用）。
 * 一行是 JSON 对象且带 type 才算帧；别的行原样（连换行）当文字，所以不认 stream-json 的命令行输出的还是原来的文字。
 * 第一帧必须像是 stream-json 开头的帧（system，或者一开始就失败时的 result / error），在那之前别的 JSON 行
 * （比如回复里单独一行的 {"type":"module"}）也当文字。
 * 一行开头不是 { 时不等这一行结束，马上当文字交出去（普通文字照样一点点显示）
 */
export function frameSplitter(onFrame: (ev: any, line: string) => void, onText: (text: string) => void): { push: (d: string) => void; end: () => void } {
  let buf = '';
  /** 这一行已经确定是文字（开头已经交出去了） */
  let textLine = false;
  /** 已经看到过开头的帧 */
  let started = false;
  const opens = (ev: any) => ev.type === 'system' || (ev.type === 'result' && typeof ev.is_error === 'boolean') || (ev.type === 'error' && ev.error != null);
  const line = (raw: string) => {
    const s = raw.replace(/\r?\n$/, '');
    if (s.trimStart().startsWith('{')) {
      try {
        const ev = JSON.parse(s);
        if (ev && typeof ev === 'object' && !Array.isArray(ev) && typeof ev.type === 'string' && (started || opens(ev))) {
          started = true;
          onFrame(ev, s);
          return;
        }
      } catch { /* 不是 JSON：当文字 */ }
    }
    onText(raw);
  };
  return {
    push(d) {
      while (d) {
        const i = d.indexOf('\n');
        const piece = i < 0 ? d : d.slice(0, i + 1);
        d = i < 0 ? '' : d.slice(i + 1);
        if (textLine) {
          onText(piece);
          if (i >= 0) textLine = false;
          continue;
        }
        buf += piece;
        if (i >= 0) { const l = buf; buf = ''; line(l); continue; }
        // 一行还没完：开头不是 {（也不是空白）就是文字，先交出去
        const head = buf.trimStart();
        if (head && !head.startsWith('{')) { onText(buf); buf = ''; textLine = true; }
      }
    },
    end() {
      if (buf) { const l = buf; buf = ''; line(l); }
      textLine = false;
    },
  };
}

/**
 * claude-stream 输出里夹着的普通文字：看到过帧之后，只有空白的整行不要（帧之间的空行）；
 * 文字的一行还没结束时只有空白的一段（比如单独来的换行）是这一行的一部分，要留着
 */
export function plainFilter(): { frame: () => void; keep: (d: string) => boolean } {
  let framed = false;
  let midLine = false;
  return {
    frame: () => { framed = true; },
    keep: (d) => {
      if (framed && !midLine && !d.trim()) return false;
      midLine = !d.endsWith('\n');
      return true;
    },
  };
}

/** 命令行 agent 的额外文件夹参数（CliSpec.addDir）；comma 写法里带逗号的路径没法表示，不给 */
export function cliAddDirArgs(spec: CliSpec['addDir'], dirs: string[] | undefined): string[] {
  if (!spec || !dirs?.length) return [];
  if (spec.join === 'comma') {
    const ok = dirs.filter((d) => !d.includes(','));
    return ok.length ? [`${spec.flag}=${ok.join(',')}`] : [];
  }
  return dirs.flatMap((d) => [spec.flag, d]);
}

/** 这个命令行的 --help 里有没有额外文件夹的参数（只跑 --help，按可执行文件记住）；有时返回要加的参数 */
export async function cliAddDir(c: CliSpec, path: string, o: Pick<RunOptions, 'addDirs' | 'env'>, help: typeof helpText = helpText): Promise<string[]> {
  if (!c.addDir || !o.addDirs?.length) return [];
  const flag = c.addDir.flag;
  let text: string | null;
  if (o.env) text = await help(path, [], o.env, { slow: true }).catch(() => null);
  else {
    const l = agentLaunch(path);
    text = await help(l.cmd, l.args, undefined, { slow: true, vars: l.env }).catch(() => null);
  }
  const has = text != null && new RegExp(`(^|[\\s,])${flag.replace(/[-]/g, '\\-')}(?![\\w-])`, 'm').test(text);
  return has ? cliAddDirArgs(c.addDir, o.addDirs) : [];
}

/**
 * 支持列表里的命令行 agent：没有续接、权限控制。
 * text 格式：标准输出就是回复。claude-stream 格式（WorkBuddy）：标准输出是 Claude Code 格式的 stream-json，
 * 回复是主 agent 自己的文字（和 Claude Code 一样），另外有工具调用、agent 地图、用量和会话编号；
 * 会话只交给 orchestrator 记在消息上（resumable: false），不返回 session —— 这条路径续接不了，记成任务的会话会被当作中断、发续接提示
 */
function runTextCommand(id: AgentId, prompt: string, o: RunOptions): RunHandle {
  let child: ChildProcess | null = null;
  let stopped = false;
  const c = o.custom!;
  // WSL / SSH 项目：exe 是发行版里 / 远程主机上的路径（找不到时 orchestrator 不会走到这里）
  const path = o.exe ?? (o.env ? null : locateCli(c.commands));
  // 项目的额外文件夹：参数放在模板前面（模板最后常是任务文字，可变长的参数会把它吞掉）
  const dirsReady = path ? cliAddDir(c, path, o) : Promise.resolve([] as string[]);
  const done = dirsReady.then((dirArgs) => new Promise<Awaited<RunHandle['done']>>((resolve) => {
    if (stopped) return resolve({ ok: false, error: 'stopped', text: '' });
    const stream = c.format === 'claude-stream';
    if (!path) return resolve({ ok: false, error: o.env ? (o.env.kind === 'ssh' ? 'ssh-missing' : 'wsl-missing') : 'missing', text: '' });
    const full = o.instructions ? `${o.instructions}\n\n---\n\n${prompt}` : prompt;
    const t = customArgs(o.write ? c.write : c.read, full.length > ARGV_PROMPT_LIMIT ? full.slice(0, ARGV_PROMPT_LIMIT) : full, o.model, o.effort);
    const args = [...dirArgs, ...t.args];
    const viaStdin = t.viaStdin;
    try {
      if (o.env) {
        // 命令所在的目录里有 node 时放到 PATH 最前面：nvm 装的命令行（#!/usr/bin/env node）要用同一目录里的 node，登录 shell 不一定加载 nvm
        child = spawnInEnv(o.env, path, args, { stdio: ['pipe', 'pipe', 'pipe'] }, { prependPath: posix.dirname(path) });
      } else {
        const l = agentLaunch(path);
        child = spawn(l.cmd, [...l.args, ...args], { cwd: o.cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: l.env });
      }
    } catch (err) {
      return resolve({ ok: false, error: String(err), text: '' });
    }
    child.stdin!.on('error', () => {});
    child.stdin!.end(viaStdin ? full : '');
    let text = '';
    let stderr = '';
    let usage: RunUsage | undefined;
    let final: Extract<EngineEvent, { kind: 'done' }> | null = null;
    const filter = plainFilter();
    let session: string | undefined;
    let lastResult = '';
    let subUsage: RunUsage | undefined;
    child.stdout!.setEncoding('utf8');
    const plain = (d: string) => {
      if (!filter.keep(d)) return;
      text += d;
      o.onEvent({ kind: 'text', text: d, delta: true });
    };
    if (stream) {
      const parse = codebuddyParser();
      const tee = engineTee(id);
      const split = frameSplitter((ev, line) => {
        tee?.(line);
        filter.frame();
        // 主 agent 的最后回复（result 帧带着）：解析不出正文时（帧的样子跟预想的不一样）拿它当回复
        if (ev?.type === 'result' && !ev.is_error && typeof ev.result === 'string') lastResult = ev.result;
        if (ev?.type === 'result') subUsage = codebuddyResultUsage(ev).sub;
        for (const e of parse(ev)) {
          if (e.kind === 'session') {
            // 第一个为准（子 agent 的帧里的会话编号不算）；只记在消息上，不当作任务的会话
            if (session) continue;
            session = e.id;
            o.onEvent({ ...e, resumable: false });
            continue;
          }
          if (e.kind === 'text') text += e.delta ? e.text : (text ? '\n\n' : '') + e.text;
          if (e.kind === 'done') { final = e; continue; }
          if (e.kind === 'usage') usage = e.add ? plusUsage(usage, e.usage) : e.usage;
          o.onEvent(e);
        }
      }, (d) => { tee?.(d.replace(/\r?\n$/, '')); plain(d); });
      child.stdout!.on('data', (d: string) => split.push(d));
      child.stdout!.on('end', () => split.end());
    } else {
      child.stdout!.on('data', plain);
    }
    child.stderr!.on('data', (d) => { stderr = (stderr + d).slice(-4000); });
    child.on('error', (err) => resolve({ ok: false, error: String(err), text }));
    child.on('close', (code) => {
      const f = final as Extract<EngineEvent, { kind: 'done' }> | null;
      if (stopped) return resolve({ ok: false, error: 'stopped', text, usage });
      // 有 result 帧时按它；没有时（不认 stream-json 的版本、文字格式）看退出码
      if (f?.ok || (!f && code === 0)) {
        if (!text.trim() && lastResult.trim()) { text = lastResult; o.onEvent({ kind: 'text', text: lastResult }); }
        return resolve({ ok: true, text, usage, ...(subUsage ? { subUsage } : {}) });
      }
      const error = f?.error || stderr.trim().split('\n').slice(-3).join('\n') || `exit ${code}`;
      resolve({ ok: false, error, text, usage, ...(subUsage ? { subUsage } : {}), loggedOut: f?.loggedOut || LOGGED_OUT.test(error) || LOGGED_OUT.test(stderr) });
    });
  }));
  return { done, stop: () => { stopped = true; (child as ChildProcess | null)?.kill(); } };
}

// ---------- 支持列表里的命令行 agent：能用 ACP 时用 ACP ----------

/**
 * 每个命令行（本机路径，或 WSL / SSH 那边的）上次看出来的运行方式：acp = 用 ACP，text = 读到了说明、里面没有 ACP（旧版本），
 * broken = 没读到说明（超时、出错）或 ACP 握手失败：先用纯文本，过一阵再试（这时说“更新”没用，设置里不那样说）
 */
export type AcpRunMode = 'acp' | 'text' | 'broken';
const acpModes = new Map<string, { mode: AcpRunMode; until: number }>();
/** ACP 握手失败后多久之内直接用纯文本 */
const ACP_BROKEN_MS = 10 * 60_000;
const acpKey = (path: string, env?: ProjectEnv) => (env ? `${env.kind}\0${env.kind === 'ssh' ? env.host : env.distro}\0${path}` : `local\0${path}`);

/** 设置里显示：这个命令行用不用 ACP 运行（还没看过 = unknown） */
export function acpModeOf(path: string | null | undefined, env?: ProjectEnv): AcpRunMode | 'unknown' {
  if (!path) return 'unknown';
  const hit = acpModes.get(acpKey(path, env));
  return hit && hit.until > Date.now() ? hit.mode : 'unknown';
}

/** 忘掉看过的运行方式（换了路径、要求重新检查时） */
export function forgetAcpMode(path: string, env?: ProjectEnv) { acpModes.delete(acpKey(path, env)); }

/**
 * 这个命令行进 ACP 用什么参数：看 `--help`（只打印说明，不发消息），第一个能对上的写法；不认 ACP、看不出来时 null（用纯文本）。
 * help 可以换掉（测试用）
 */
export async function acpVariant(spec: NonNullable<CliSpec['acp']>, path: string, env?: ProjectEnv, help: (cmd: string, pre: string[], env?: ProjectEnv) => Promise<string | null> = (c, p, e) => helpText(c, p, e, { slow: true })): Promise<string[] | null> {
  const key = acpKey(path, env);
  const hit = acpModes.get(key);
  if (hit && hit.mode !== 'acp' && hit.until > Date.now()) return null;
  const [cmd, pre] = env ? [path, [] as string[]] : cliLaunch(path);
  const text = await help(cmd, pre, env).catch(() => null);
  const v = text == null ? undefined : spec.variants.find((x) => { try { return new RegExp(x.help, 'm').test(text); } catch { return false; } });
  acpModes.set(key, { mode: v ? 'acp' : text == null ? 'broken' : 'text', until: Date.now() + (v ? 60 * 60_000 : text == null ? ACP_BROKEN_MS : 60 * 60_000) });
  return v ? [...v.args] : null;
}

/**
 * 支持列表里能用 ACP 的命令行 agent（Gemini CLI、Qwen Code、OpenCode、Copilot CLI、Cursor CLI）：
 * 看 --help 认不认 ACP，认就用 ACP 跑（有续接、授权、工具调用和花费），否则照旧以纯文本运行。
 * 用 ACP 时在发任务之前就失败了（握手超时、启动后马上退出、版本不对）：这一步改用纯文本再跑一次（还没发过任务，不会做两遍），
 * 之后 10 分钟内这个命令行直接用纯文本。开了会话之后不再退回
 */
function runCliAcpOrText(id: AgentId, prompt: string, o: RunOptions): RunHandle {
  const c = o.custom!;
  let inner: RunHandle | null = null;
  let stopped = false;
  const done = (async (): Promise<Awaited<RunHandle['done']>> => {
    const path = o.exe ?? (o.env ? null : locateCli(c.commands));
    if (!path) { inner = runTextCommand(id, prompt, o); return inner.done; }
    const args = await acpVariant(c.acp!, path, o.env);
    if (stopped) return { ok: false, error: 'stopped', text: '' };
    if (!args) { inner = runTextCommand(id, prompt, { ...o, exe: path }); return inner.done; }
    // 项目的额外文件夹：--help 里有它的参数时加在启动参数上（开会话前看不到 agent 报不报 additionalDirectories；报了的话会话里另外再给一次）
    const dirArgs = await cliAddDir(c, path, o);
    if (stopped) return { ok: false, error: 'stopped', text: '' };
    inner = runAcp(id, prompt, { ...o, exe: path, acp: { args: [...args, ...dirArgs], readModes: c.acp!.readModes, writeModes: c.acp!.writeModes } });
    const r = await inner.done;
    if (r.ok || !r.acpFallback || stopped) return r;
    acpModes.set(acpKey(path, o.env), { mode: 'broken', until: Date.now() + ACP_BROKEN_MS });
    o.onEvent({ kind: 'warn', text: 'acp-fallback' });
    inner = runTextCommand(id, prompt, { ...o, exe: path });
    return inner.done;
  })();
  return { done, stop: () => { stopped = true; inner?.stop(); } };
}
