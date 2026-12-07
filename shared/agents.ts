// AGA 支持的 agent 软件。用户在设置里从这个列表里添加；删掉后就像没装一样，要用得重新添加。
// cc / cx / ag 有专门的适配（会话、用量、权限、模型列表）；其余的是命令行 agent，用无界面模式运行，标准输出就是回复。
import type { AgentId } from './types.ts';

export interface CliSpec {
  /** 按顺序找的命令名 */
  commands: string[];
  /**
   * 可以改文件时的参数；{prompt} 换成要发的话，{model} 换成选的模型、{effort} 换成选的推理强度
   * （没选时连同前面的参数名一起去掉）
   */
  write: string;
  /** 只读（计划、审查、回答）时的参数 */
  read: string;
  /** 登录：在终端里运行的参数 */
  login: string[];
  /** 固定的模型列表（读不到列表的命令行用） */
  models?: string[];
  /** 怎么从命令行读模型列表（不发消息、不花额度），见 server/models.ts 的 CLI_MODEL_READERS */
  modelReader?: 'codebuddy';
}

export interface AgentEntry {
  id: AgentId;
  name: string;
  short: string;
  maker: string;
  /** 徽标颜色（没有图标时） */
  color: string;
  /** 安装方法（命令或网址） */
  install: string;
  /** 原生 Linux 上的安装命令（没有桌面软件的，install 是下载页时用这个） */
  installLinux?: string;
  cli?: CliSpec;
  /**
   * 同一家有桌面软件、命令行要另装时的一键安装：找到桌面软件但没有命令行，就在终端里用 npm 装上并打开登录。
   * app：Windows 上相对用户目录的路径、Mac 上的 .app 名；node：软件自带 Node 的版本目录（相对用户目录），没装 Node 时借用
   */
  setup?: { app: { win?: string; mac?: string[] }; npm: string; node?: string };
}

export const CATALOG: AgentEntry[] = [
  { id: 'cc', name: 'Claude Code', short: 'CC', maker: 'Anthropic', color: '#d97757', install: 'https://claude.ai/download', installLinux: 'curl -fsSL https://claude.ai/install.sh | bash' },
  { id: 'cx', name: 'Codex', short: 'CX', maker: 'OpenAI', color: '#111111', install: 'https://openai.com/codex', installLinux: 'npm install -g @openai/codex' },
  { id: 'ag', name: 'Antigravity', short: 'AG', maker: 'Google', color: '#4f9cf9', install: 'https://antigravity.google' },
  {
    id: 'gm', name: 'Gemini CLI', short: 'GE', maker: 'Google', color: '#4285f4', install: 'npm install -g @google/gemini-cli',
    cli: { commands: ['gemini'], write: '--approval-mode yolo --output-format text --model {model} {prompt}', read: '--approval-mode default --output-format text --model {model} {prompt}', login: [] },
  },
  {
    id: 'cu', name: 'Cursor CLI', short: 'CU', maker: 'Cursor', color: '#2b2b2b', install: 'https://cursor.com/cli',
    cli: { commands: ['cursor-agent', 'agent'], write: '-p --force --output-format text --model {model} {prompt}', read: '-p --output-format text --model {model} {prompt}', login: ['login'] },
  },
  {
    id: 'cp', name: 'GitHub Copilot CLI', short: 'GH', maker: 'GitHub', color: '#6e40c9', install: 'npm install -g @github/copilot',
    cli: { commands: ['copilot'], write: '-p {prompt} --allow-all-tools --model {model}', read: '-p {prompt} --allow-all-tools --deny-tool=write --deny-tool=shell --model {model}', login: [] },
  },
  {
    id: 'oc', name: 'OpenCode', short: 'OC', maker: 'SST', color: '#e8590c', install: 'npm install -g opencode-ai',
    cli: { commands: ['opencode'], write: 'run --model {model} {prompt}', read: 'run --agent plan --model {model} {prompt}', login: ['auth', 'login'] },
  },
  {
    id: 'qw', name: 'Qwen Code', short: 'QW', maker: 'Alibaba', color: '#615ced', install: 'npm install -g @qwen-code/qwen-code',
    cli: { commands: ['qwen'], write: '--approval-mode yolo --model {model} -p {prompt}', read: '--approval-mode default --model {model} -p {prompt}', login: [] },
  },
  {
    // 腾讯 WorkBuddy 本身没有命令行；用同一账号的 CodeBuddy Code CLI（WorkBuddy 文档里叫 WorkBuddy Code CLI）。
    // -y 会盖过 --permission-mode，所以只读时不能带 -y。登录：在终端里直接运行 codebuddy，按提示选登录方式
    id: 'wb', name: 'WorkBuddy', short: 'WB', maker: 'Tencent', color: '#0cc8a4', install: 'npm install -g @tencent-ai/codebuddy-code',
    // 模型列表用 ACP 的 session/new 读（不发消息）；--effort 只在选的模型支持那一档时才带上
    cli: {
      commands: ['codebuddy', 'cbc'], write: '-p -y --output-format text --model {model} --effort {effort} {prompt}',
      read: '-p --permission-mode plan --output-format text --model {model} --effort {effort} {prompt}', login: [], modelReader: 'codebuddy',
    },
    setup: { app: { win: 'AppData/Local/Programs/WorkBuddyAI/WorkBuddyAI.exe', mac: ['WorkBuddy', 'WorkBuddyAI'] }, npm: '@tencent-ai/codebuddy-code', node: '.workbuddy-ai/binaries/node/versions' },
  },
];

/** 原生 Linux / 其他 Unix（没有 Windows、Mac 的桌面软件） */
export const posixHost = (p?: string | null) => p === 'linux' || p === 'other';

/** 给用户看的安装方法：原生 Linux 上有 installLinux 时用它，其他时候用 install */
export function installHint(e: Pick<AgentEntry, 'install' | 'installLinux'>, plat?: string | null): string {
  return posixHost(plat) && e.installLinux ? e.installLinux : e.install;
}

export const CATALOG_IDS = CATALOG.map((a) => a.id);
export const entryOf = (id: AgentId): AgentEntry | undefined => CATALOG.find((a) => a.id === id);
/**
 * 能读到软件自己报告的额度（5 小时、每周……）的：只有三个内置的。
 * 命令行 agent（WorkBuddy 等）的命令行不提供账号的额度，界面上直接说明，不去读
 */
export const reportsLimits = (id: AgentId): boolean => { const e = entryOf(id); return !!e && !e.cli; };
/** 没设置时默认添加的 */
export const DEFAULT_AGENTS: AgentId[] = ['cc', 'cx', 'ag'];
