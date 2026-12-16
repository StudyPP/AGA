// AGA 支持的 agent 软件。用户在设置里从这个列表里添加；删掉后就像没装一样，要用得重新添加。
// cc / cx / ag 有专门的适配（会话、用量、权限、模型列表）；其余的是命令行 agent，用无界面模式运行，标准输出就是回复。
// 命令行 agent 只用它单独安装的公开命令行（在 PATH 等处找），不运行别家桌面软件里带的引擎。
// cc / cx / ag 的查找见 engines.ts 的 locateClaude / locateCodex / locateAntigravity（会先找各自桌面软件带的引擎）。
import type { AgentId, CustomAgent } from './types.ts';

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
  /**
   * 标准输出的格式：text（默认）= 输出就是回复；claude-stream = 和 Claude Code 一样的 stream-json（每行一帧，
   * 回复、工具调用、子 agent、用量、会话都从帧里读，见 server/engines.ts 的 runTextCommand）。
   * claude-stream 时不是 JSON 的行照样当回复文字（不认这个参数的旧版本照常能用）
   */
  format?: 'text' | 'claude-stream';
  /**
   * 能用 ACP（Agent Client Protocol，标准输入输出上的 JSON-RPC）运行：有续接、授权、工具调用和花费。
   * 运行前看一次 `--help`（见 engines.ts 的 runCliAcpOrText），装的版本不认 ACP 时照旧用上面的 write / read 参数以纯文本运行
   */
  acp?: AcpCliSpec;
  /**
   * 项目的额外文件夹用哪个参数交给它：只在它的 `--help` 里有这个参数时带上（ACP 的会话另外看它报不报 additionalDirectories）。
   * repeat = 每个文件夹写一次 `参数 路径`；comma = 一个 `参数=a,b`（写成一个参数，不会吞掉后面的任务文字）。
   * 都放在模板前面（下一个 - 开头的参数结束可变长的列表）
   */
  addDir?: { flag: string; join?: 'repeat' | 'comma' };
}

/** 支持列表里的命令行 agent 怎么进入 ACP 模式 */
export interface AcpCliSpec {
  /** 按顺序：`<命令> --help` 的输出能匹配 help（正则的源码，m 标志）的第一个，用它的 args 启动 */
  variants: { args: string[]; help: string }[];
  /** 只读的步骤（计划、审查、回答）切到的模式（agent 列出了这个值才切；没写时用通用的 plan / read-only） */
  readModes?: string[];
  /** 可写的步骤：会话停在只读模式时切回去的模式 */
  writeModes?: string[];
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
   * agent 地图：live = 运行时会报告它启动的子 agent（引擎的解析见 claudeNodes.ts / codexNodes.ts / agNodes.ts）；没有 = 地图里写“还不支持”。
   * 只是这个 agent 的默认运行方式；每一步实际报不报告记在消息的 trace.map 上（AGA_CODEX_EXEC 时的 codex exec 不报告）
   */
  mapSupport?: 'live';
  /** 用户自己添加的 ACP agent（见 setUserAgents）：没有 cli、install、maker */
  user?: CustomAgent;
}

export const CATALOG: AgentEntry[] = [
  { id: 'cc', name: 'Claude Code', short: 'CC', maker: 'Anthropic', color: '#d97757', install: 'https://claude.ai/download', installLinux: 'curl -fsSL https://claude.ai/install.sh | bash', mapSupport: 'live' },
  { id: 'cx', name: 'Codex', short: 'CX', maker: 'OpenAI', color: '#111111', install: 'https://openai.com/codex', installLinux: 'npm install -g @openai/codex', mapSupport: 'live' },
  { id: 'ag', name: 'Antigravity', short: 'AG', maker: 'Google', color: '#4f9cf9', install: 'https://antigravity.google', mapSupport: 'live' },
  {
    id: 'gm', name: 'Gemini CLI', short: 'GE', maker: 'Google', color: '#4285f4', install: 'npm install -g @google/gemini-cli',
    cli: { commands: ['gemini'], write: '--approval-mode yolo --output-format text --model {model} {prompt}', read: '--approval-mode default --output-format text --model {model} {prompt}', login: [],
      // 新版是 --acp，旧版叫 --experimental-acp（旧的参数名、模式名没有实测）
      acp: { variants: [{ args: ['--acp'], help: '(^|[\\s,])--acp(?![\\w-])' }, { args: ['--experimental-acp'], help: '(^|[\\s,])--experimental-acp(?![\\w-])' }], readModes: ['plan'], writeModes: ['default'] },
      // 参数名没有实测（没装）：--help 里有才用
      addDir: { flag: '--include-directories', join: 'comma' } },
  },
  {
    id: 'cu', name: 'Cursor CLI', short: 'CU', maker: 'Cursor', color: '#2b2b2b', install: 'https://cursor.com/cli',
    cli: { commands: ['cursor-agent', 'agent'], write: '-p --force --output-format text --model {model} {prompt}', read: '-p --output-format text --model {model} {prompt}', login: ['login'],
      // `cursor-agent acp` 子命令（稳定版有没有没实测，所以先看 --help）
      acp: { variants: [{ args: ['acp'], help: '^\\s+acp\\b' }], readModes: ['plan', 'ask'], writeModes: ['agent'] } },
  },
  {
    id: 'cp', name: 'GitHub Copilot CLI', short: 'GH', maker: 'GitHub', color: '#6e40c9', install: 'npm install -g @github/copilot',
    cli: { commands: ['copilot'], write: '-p {prompt} --allow-all-tools --model {model}', read: '-p {prompt} --allow-all-tools --deny-tool=write --deny-tool=shell --model {model}', login: [],
      acp: { variants: [{ args: ['--acp'], help: '(^|[\\s,])--acp(?![\\w-])' }], readModes: ['plan'] },
      // 参数名没有实测（没装）：--help 里有才用
      addDir: { flag: '--add-dir' } },
  },
  {
    id: 'oc', name: 'OpenCode', short: 'OC', maker: 'SST', color: '#e8590c', install: 'npm install -g opencode-ai',
    cli: { commands: ['opencode'], write: 'run --model {model} {prompt}', read: 'run --agent plan --model {model} {prompt}', login: ['auth', 'login'],
      // `opencode acp` 子命令；模式就是 OpenCode 的 agent（plan / build）
      acp: { variants: [{ args: ['acp'], help: '(^|\\s)(opencode )?acp\\b' }], readModes: ['plan'], writeModes: ['build'] } },
  },
  {
    id: 'qw', name: 'Qwen Code', short: 'QW', maker: 'Alibaba', color: '#615ced', install: 'npm install -g @qwen-code/qwen-code',
    cli: { commands: ['qwen'], write: '--approval-mode yolo --model {model} -p {prompt}', read: '--approval-mode default --model {model} -p {prompt}', login: [],
      acp: { variants: [{ args: ['--acp'], help: '(^|[\\s,])--acp(?![\\w-])' }, { args: ['--experimental-acp'], help: '(^|[\\s,])--experimental-acp(?![\\w-])' }], readModes: ['plan'], writeModes: ['default'] },
      addDir: { flag: '--include-directories', join: 'comma' } },
  },
  {
    // 腾讯 WorkBuddy 本身没有命令行；只用公开的 CodeBuddy Code CLI（npm 包 @tencent-ai/codebuddy-code，WorkBuddy 文档里叫 WorkBuddy Code CLI），
    // 不运行 WorkBuddy 桌面软件里带的引擎。
    // -y 会盖过 --permission-mode，所以只读时不能带 -y。登录：在终端里直接运行 codebuddy，按提示选登录方式
    // 输出用 stream-json（帧和 Claude Code 的一样，子 agent 带 parent_tool_use_id）：有 agent 地图、用量和会话编号。
    // 和 Claude Code 不同，CodeBuddy 的 stream-json 不需要 --verbose。会话只记在消息上（以后读子 agent 的记录用），
    // 不拿来续接：这条路径没有 --resume
    id: 'wb', name: 'WorkBuddy', short: 'WB', maker: 'Tencent', color: '#0cc8a4', install: 'npm install -g @tencent-ai/codebuddy-code', mapSupport: 'live',
    // 模型列表用 ACP 的 session/new 读（不发消息）；--effort 只在选的模型支持那一档时才带上
    cli: {
      commands: ['codebuddy', 'cbc'], write: '-p -y --output-format stream-json --model {model} --effort {effort} {prompt}',
      read: '-p --permission-mode plan --output-format stream-json --model {model} --effort {effort} {prompt}', login: [], modelReader: 'codebuddy',
      format: 'claude-stream',
      // --add-dir <directories...>（命令行 2.189 的 --help 里有）：可变长，放在模板前面，下一个 -p 结束列表
      addDir: { flag: '--add-dir' },
    },
  },
];

/** 原生 Linux / 其他 Unix（没有 Windows、Mac 的桌面软件） */
export const posixHost = (p?: string | null) => p === 'linux' || p === 'other';

/** 给用户看的安装方法：原生 Linux 上有 installLinux 时用它，其他时候用 install */
export function installHint(e: Pick<AgentEntry, 'install' | 'installLinux'>, plat?: string | null): string {
  return posixHost(plat) && e.installLinux ? e.installLinux : e.install;
}

export const CATALOG_IDS = CATALOG.map((a) => a.id);
/** 支持列表里的 id（两个小写字母） */
export const isCatalogId = (a: unknown): a is AgentId => typeof a === 'string' && CATALOG.some((e) => e.id === a);

// ---------- 用户自己添加的 ACP agent ----------
// id 是 u- 加 6 个小写字母或数字，和支持列表的两个字母不会撞上。名字、简称、颜色登记在这里（服务端读设置后、界面收到状态后调用 setUserAgents），
// 所以 entryOf / AGENT_NAMES / AGENT_SHORT 对它们也能用；删掉的留个墓碑（removed），旧消息照样显示名字

export const USER_AGENT_ID_RE = /^u-[a-z0-9]{6}$/;
export const isUserAgentId = (a: unknown): a is AgentId => typeof a === 'string' && USER_AGENT_ID_RE.test(a);
/** 路由正则里的 agent id 一段 */
export const AGENT_ID_SEG = `(${CATALOG.map((a) => a.id).join('|')}|u-[a-z0-9]{6})`;
/** 用户 agent 没选颜色时按 id 选一个 */
export const USER_AGENT_COLORS = ['#7c5cff', '#0ea5e9', '#16a34a', '#d97706', '#db2777', '#0d9488', '#9333ea', '#64748b'];

export const AGENT_NAMES: Record<AgentId, string> = Object.fromEntries(CATALOG.map((a) => [a.id, a.name]));
export const AGENT_SHORT: Record<AgentId, string> = Object.fromEntries(CATALOG.map((a) => [a.id, a.short]));

const USER = new Map<AgentId, AgentEntry>();

/** 名字的前一两个字（简称，徽标上显示） */
export function shortOf(name: string): string {
  const words = name.trim().split(/[\s_-]+/).filter(Boolean);
  if (!words.length) return '?';
  if (words.length > 1 && /^[A-Za-z0-9]/.test(words[0]) && /^[A-Za-z0-9]/.test(words[1])) return (words[0][0] + words[1][0]).toUpperCase();
  const w = [...words[0]];
  return /^[A-Za-z0-9]/.test(w[0]) ? w.slice(0, 2).join('').toUpperCase() : w[0];
}

export function userColorOf(id: AgentId): string {
  let h = 0;
  for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return USER_AGENT_COLORS[h % USER_AGENT_COLORS.length];
}

/** 登记用户 agent（整个替换）：之后 entryOf、AGENT_NAMES、AGENT_SHORT 都认得它们 */
export function setUserAgents(list: CustomAgent[] | undefined): void {
  for (const id of USER.keys()) { delete AGENT_NAMES[id]; delete AGENT_SHORT[id]; }
  USER.clear();
  for (const a of list ?? []) {
    if (!a || !isUserAgentId(a.id)) continue;
    const short = a.short || shortOf(a.name);
    USER.set(a.id, { id: a.id, name: a.name, short, maker: '', color: a.color || userColorOf(a.id), install: '', user: a });
    AGENT_NAMES[a.id] = a.name;
    AGENT_SHORT[a.id] = short;
  }
}

export const entryOf = (id: AgentId): AgentEntry | undefined => CATALOG.find((a) => a.id === id) ?? USER.get(id);
/** 用户 agent 的定义（不含环境变量的值）；删掉的也有（removed） */
export const userAgentOf = (id: AgentId): CustomAgent | undefined => USER.get(id)?.user;
/**
 * 能读到软件自己报告的额度（5 小时、每周……）的：只有三个内置的。
 * 命令行 agent（WorkBuddy 等）、用户的 ACP agent 不提供账号的额度，界面上直接说明，不去读
 */
export const reportsLimits = (id: AgentId): boolean => id === 'cc' || id === 'cx' || id === 'ag';
/** 没设置时默认添加的 */
export const DEFAULT_AGENTS: AgentId[] = ['cc', 'cx', 'ag'];

/**
 * 引擎报“没登录 / 登录失效”的说法：服务端据此把连接状态标成未登录，界面据此提示重新登录（两边共用）。
 * 包括 Claude Code 登录过期、刷新失败（“OAuth session expired and could not be refreshed”）、令牌被撤销、API key 不对；
 * CodeBuddy 的“Authentication failed. Please use /login command to sign in to your account”
 */
export const LOGGED_OUT_RE = /not logged in|please (run|use) \/login|authentication required|unauthorized|login required|could not be refreshed|oauth session expired|oauth token (has )?(expired|revoked)|login (has )?expired|(login|session|token) has reached its time limit|invalid api key|invalid bearer token/i;
