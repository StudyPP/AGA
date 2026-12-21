// 服务端与界面共用的数据结构
import { CATALOG } from './agents.ts';
export { AGENT_NAMES, AGENT_SHORT } from './agents.ts';

/**
 * 写接口（非 GET 的 /api）必须带的请求头：x-aga: 1。
 * 自定义请求头让别的网页（包括本机其他端口上的）发不出"简单请求"，浏览器会先发预检，而本服务不答应预检
 */
export const WRITE_HEADER = 'x-aga';
export const WRITE_HEADERS: Readonly<Record<string, string>> = { [WRITE_HEADER]: '1' };

/** agent：cc / cx / ag 有专门的适配；其余是支持列表里的命令行 agent（见 shared/agents.ts） */
export type AgentId = string;
export type BuiltinAgent = 'cc' | 'cx' | 'ag';
export const AGENT_IDS: BuiltinAgent[] = ['cc', 'cx', 'ag'];
export const isBuiltinAgent = (a: unknown): a is BuiltinAgent => a === 'cc' || a === 'cx' || a === 'ag';
/** 写法合法的 agent id：支持列表里的，或用户 ACP agent 的 u-xxxxxx（有没有这个 agent 另外看） */
export const AGENT_ID_RE = new RegExp(`^(?:${CATALOG.map((a) => a.id).join('|')}|u-[a-z0-9]{6})$`);
/** 模型名（设置、流程、命令行参数里）：ACP agent 报的模型名可能带 /（例如 anthropic/claude-sonnet-4） */
export const MODEL_ID_RE = /^[\w.:/@+-]{1,120}$/;
/** 设置里存的模型名（空 = 默认） */
export const MODEL_ID_OR_EMPTY_RE = /^[\w.:/@+-]{0,120}$/;

/** 后台小活（总结、画流程）用的 agent 和模型：没有 / 空 = 自动；模型、强度只在选了 agent 时有 */
export interface AgentModelPick { agent?: AgentId; model?: string; effort?: string }

/**
 * 用户自己添加的 ACP agent（设置 → Agent → 添加 → 其他 ACP agent）。只经 /api/custom-agents 改，PUT /api/settings 改不了。
 * 环境变量只有名字在这里（发给界面）；值存在 state.json 的 agentEnv 里，永远不发给界面
 */
export interface CustomAgent {
  /** u- 加 6 个小写字母或数字 */
  id: AgentId;
  name: string;
  /** 徽标上的 1–3 个字；没有时按名字取 */
  short?: string;
  /** #rrggbb；没有时按 id 选 */
  color?: string;
  /** 程序名（在 PATH 上找）或完整路径 */
  command: string;
  /** 让它以 ACP 模式启动的参数 */
  args: string[];
  /** 设了的环境变量（只有名字） */
  env?: { name: string; set: true }[];
  /** 给用户看的备注；AGA 分配任务时也参考（不发给 agent） */
  notes?: string;
  /** 从哪个模板填的（只是记录） */
  template?: string;
  /** 删掉了：留着名字和颜色，旧消息照样显示 */
  removed?: true;
  at: number;
}
export const CUSTOM_AGENTS_MAX = 20;

export type Lang = 'zh' | 'en';

/** 连接状态：untested = 找到了引擎但还没实际发过消息 */
export type AgentHealth = 'missing' | 'untested' | 'ready' | 'logged-out' | 'error';

export interface AgentInfo {
  id: AgentId;
  name: string;
  path: string | null;
  health: AgentHealth;
  healthDetail?: string;
  checkedAt?: number;
  busy: boolean;
  /** 能否“在桌面软件中打开” */
  canOpenDesktop: boolean;
  /** 用的是设置里指定的命令行路径（agentPaths）；指定了却没有这项 = 那个路径不能用，退回了自动查找 */
  customPath?: boolean;
  /** 正在用的引擎从哪来（只有命令行 agent 有）：custom = 设置里指定的路径，cli = 自动找到的命令行 */
  source?: 'custom' | 'cli';
  /**
   * 只有 cc：AGA 的环境里有哪些和 Claude 登录有关的变量（只看有没有，AGA 不读值）。
   * env-token = 用户自己设了 CLAUDE_CODE_OAUTH_TOKEN；login = 照常用命令行的登录文件。
   * overriddenBy：环境里有这个变量，它会盖过令牌 / 登录。oldAgaVar：旧版 AGA 用的 AGA_CLAUDE_CODE_OAUTH_TOKEN 还在
   */
  claudeAuth?: ClaudeAuthInfo;
  /** 用户自己添加的 ACP agent */
  user?: true;
  /** 只有 cx、原生 Linux：没装 bubblewrap（Codex 用自带的，每次运行提示一句）时是装它的命令 */
  bwrapInstall?: string;
  /**
   * ACP：mode = 支持列表里的命令行用不用 ACP 运行（text = 装的版本不认 ACP，以纯文本运行；unknown = 还没看过）；
   * agent / version = agent 自己报的名字、版本（上次检查时）
   */
  acp?: { mode: 'acp' | 'text' | 'broken' | 'unknown'; agent?: string; version?: string };
  /** 用户 ACP agent 上次检查时报的登录方式（terminal 的 command 是要在终端里运行的命令，打开之前给用户看） */
  auth?: { methods: AcpAuthMethodInfo[] };
}

export interface AcpAuthMethodInfo {
  id: string;
  name: string;
  description?: string;
  type: 'agent' | 'terminal';
  /** terminal：完整的命令（给用户看） */
  command?: string;
  /** terminal：会设的环境变量的名字 */
  envNames?: string[];
}

export interface ClaudeAuthInfo {
  source: 'env-token' | 'login';
  overriddenBy?: 'ANTHROPIC_API_KEY' | 'ANTHROPIC_AUTH_TOKEN';
  oldAgaVar?: true;
  /** CLAUDE_CODE_OAUTH_TOKEN 只设在登录 shell 的配置文件里，AGA（从程序坞 / 应用菜单打开）的环境里没有：Claude Code 从 AGA 启动时拿不到 */
  profileOnly?: true;
  /** AGA 在 WSL 里、用的是 Windows 版 claude.exe：看的是 Windows 那边的变量（设置步骤按 Windows 的来） */
  windowsSide?: true;
}

export interface ToolStep {
  name: string;
  detail: string;
  /** agent 自己写的这一步在做什么（Claude Code 命令的 description），有时界面上用它代替命令 */
  desc?: string;
  /** 这次调用启动了 agent 地图里的哪个节点（AgentNode.id） */
  node?: string;
}

// ---------- agent 地图：一步里 agent 启动的子 agent、工作流、后台命令 ----------

export type AgentNodeKind = 'agent' | 'workflow' | 'shell' | 'remote' | 'other';
/** lost = AGA 重启前还在跑，之后收不到消息了 */
export type AgentNodeStatus = 'pending' | 'running' | 'done' | 'error' | 'stopped' | 'lost';

/** 节点摘要：跟着消息存进 state.json、推给界面，所以很小（详细内容在 AgentNodeDetail 里，按需读） */
export interface AgentNode {
  /** 本地编号 n1、n2…（引擎的 id 在详细内容的 ref 里） */
  id: string;
  /** 谁启动的；null = 这一步的 agent 自己 */
  parentId: string | null;
  kind: AgentNodeKind;
  title: string;
  /** 子 agent 的类型（Explore、Plan…） */
  agentType?: string;
  model?: string;
  effort?: string;
  /** 工作流里的阶段 */
  phase?: string;
  background?: boolean;
  status: AgentNodeStatus;
  startedAt: number;
  endedAt?: number;
  durationMs?: number;
  tokens?: number;
  toolCount?: number;
  lastTool?: string;
  /** 详细内容变一次加一，界面据此重新读选中的节点 */
  rev: number;
}

/** 节点的详细内容：不放进任务里，运行中在内存里、结束后存在单独的文件里 */
export interface AgentNodeDetail {
  id: string;
  prompt?: string;
  result?: string;
  /** 子 agent 自己说的话（最后一段） */
  text?: string;
  error?: string;
  /** 最近的工具调用 */
  tools: ToolStep[];
  /** 前面还有多少条没留下 */
  toolsDropped?: number;
  /**
   * 引擎里的编号和输出文件。conversationId：Antigravity 子 agent 自己的会话；
   * file：输出文件（Antigravity 是它报告的 log_uri，只用来对一下位置，真正读的路径由数据目录和会话编号拼出来）
   */
  ref?: { toolUseId?: string; taskId?: string; agentId?: string; runId?: string; threadId?: string; conversationId?: string; file?: string };
}

/** 这一步运行时的会话和目录（以后从 agent 自己的记录里读完整内容用） */
export interface RunTrace {
  /** 没有时是没有真的会话（开发用的回放） */
  session?: string;
  cwd: string;
  /**
   * 运行时会不会报告子 agent（agent 地图）：1 = 会，0 = 这样运行的不报告（例如 AGA_CODEX_EXEC 时的 codex exec）。
   * 没有这个字段的是加这个标记之前跑的（Claude Code 那时已经会报告，别的 agent 还不会）
   */
  map?: 0 | 1;
  /**
   * 引擎的数据目录（本机运行的 Claude Code 的 ~/.claude 或 CLAUDE_CONFIG_DIR，Codex 的 ~/.codex 或 CODEX_HOME，
   * Antigravity 命令行的 ~/.gemini/antigravity-cli）：
   * 以后读子 agent 的完整记录用。WSL / SSH 里运行的没有（那边的目录由那边的 shell 算）
   */
  home?: string;
  /** 在 WSL 发行版或远程主机里运行的 */
  env?: boolean;
}

/** 子 agent 完整记录里的一条（从 agent 自己的会话记录整理出来，只留这几个字段） */
export interface TranscriptEntry {
  role: 'user' | 'assistant' | 'tool' | 'result' | 'system';
  text?: string;
  /** tool：调用的工具和参数摘要；result：对应的工具名 */
  tool?: { name: string; detail: string };
  at?: number;
  /** 工具结果是失败的 */
  error?: boolean;
}

/**
 * 读不到完整记录的原因：no-ref = 这个节点对不上记录文件；bad-id = 编号格式不对；no-session = 这一步没有会话；
 * not-found = 文件不在；outside = 文件（链接）指到了数据目录外面；zstd = 压缩的记录，这个版本解不开；
 * env = 运行的环境（WSL / SSH）变了或连不上；unreadable = 读失败；unsupported = 这个 agent 不支持
 */
export type TranscriptMissing = 'no-ref' | 'bad-id' | 'no-session' | 'not-found' | 'outside' | 'zstd' | 'zstd-remote' | 'env' | 'unreadable' | 'unsupported';

export interface AgentTranscript {
  source: 'claude' | 'codex' | 'antigravity';
  entries: TranscriptEntry[];
  /** 前面还有没读的（文件太长只读了结尾、条数或大小超了上限、文字截短了） */
  truncated: boolean;
  missing?: TranscriptMissing;
}

export interface DiffStatFile {
  path: string;
  added: number;
  removed: number;
}

export type Severity = 'must' | 'suggest';

export interface ReviewItem {
  id: string;
  severity: Severity;
  title: string;
  detail: string;
  file?: string;
  line?: number;
  state: 'open' | 'sent' | 'ignored';
}

/** 审查结论。按目标分级时还有达到的等级和由此触发的动作；并行分支时还有选中的分支 */
export interface ReviewResult {
  verdict: 'pass' | 'changes' | 'unparsed';
  items: ReviewItem[];
  summary?: string;
  /** 达到的等级（下标，0 = 最低） */
  level?: number;
  levelName?: string;
  /** 这个等级触发的动作 */
  action?: LevelAction;
  /** 并行分支：选中第几条（从 0 开始） */
  pick?: number;
}

export type MessageStatus = 'running' | 'done' | 'error' | 'stopped';

/** 执行时的授权档位，对应 Codex 的“每次询问 / 帮我判断 / 完全访问” */
export type PermissionMode = 'ask' | 'auto' | 'full';

export type ApprovalDecision = 'accept' | 'acceptForSession' | 'decline';

/**
 * 授权请求的种类：command = 运行命令；edit = 改文件；delete / move = 删除、移动文件；fetch = 访问网络；
 * mode = 切换 agent 的模式；other = 其他工具（后五种只有 ACP agent 会问）
 */
export type ApprovalKind = 'command' | 'edit' | 'delete' | 'move' | 'fetch' | 'mode' | 'other';
export const APPROVAL_KINDS: ApprovalKind[] = ['command', 'edit', 'delete', 'move', 'fetch', 'mode', 'other'];

export interface ApprovalRequest {
  id: string;
  kind: ApprovalKind;
  detail: string;
  reason?: string;
  /** agent 自己写的标题（ACP；纯文字显示，最多 200 字） */
  title?: string;
  /** step = “都允许”只管这一步剩下的同类请求（ACP agent）；没有 = 这个会话（Codex） */
  scope?: 'step';
  state: 'pending' | ApprovalDecision;
}

export interface UserMessage {
  kind: 'user';
  id: string;
  at: number;
  text: string;
  /** 随这条消息一起发出的批注 */
  annotations?: Annotation[];
  /** 随这条消息一起发出的附件 */
  attachments?: Attachment[];
}

/** 用户上传或粘贴的附件，存在项目的 .aga/attachments 里，随下一条消息交给 agent */
export interface Attachment {
  id: string;
  /** 项目里的相对路径 */
  path: string;
  name: string;
  size: number;
  image: boolean;
  at: number;
  /** 已随哪条消息发出 */
  sentIn?: string;
}

/** 在文件上做的批注（PDF、Office、Markdown、代码……），随下一条消息交给 agent 修改 */
export interface Annotation {
  id: string;
  /** 项目里的相对路径 */
  path: string;
  /** PDF / Office：第几页（从 1 开始） */
  page?: number;
  /** 代码：第几行 */
  line?: number;
  /** 选中的文字 */
  quote?: string;
  /** PDF 上的高亮位置，按页面宽高的比例（0–1） */
  rects?: { x: number; y: number; w: number; h: number }[];
  comment: string;
  at: number;
  /** 随哪条消息发出；空 = 还没发 */
  sentIn?: string;
}

/** agent 在回复里向用户提的问题（界面显示成可点的选项卡片） */
export interface AgentQuestion {
  question: string;
  options: { label: string; description?: string }[];
  multi: boolean;
  /** 用户的回答；未回答时为空 */
  answer?: string;
}

/** 一次运行用掉的量（引擎报告了多少就记多少） */
export interface RunUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  costUsd?: number;
}

/** agent 的待办列表里的一项：pending 还没开始，active 正在做，done 做完了 */
export interface PlanItem { text: string; status: 'pending' | 'active' | 'done' }

export interface AgentMessage {
  kind: 'agent';
  id: string;
  at: number;
  agent: AgentId;
  /** plan = 只读做计划；exec = 可写执行；review = 只读审查；answer = 只读回答（并行对比）；
   *  summary = 只读总结（流程里的“总结”一步有 step；每轮结束后自动的总结没有 step，见 isRoundSummary） */
  role: 'plan' | 'exec' | 'review' | 'answer' | 'summary';
  /** 加速模式 */
  fast?: boolean;
  /** Ultracode（Claude Code 的动态工作流编排） */
  ultracode?: boolean;
  /** agent 的待办列表（Claude Code 的 TodoWrite、Codex 的计划、ACP 的 plan）：运行中跟着更新，结束后留着最后的样子 */
  plan?: PlanItem[];
  /** 回复末尾向用户提的问题 */
  question?: AgentQuestion;
  /** agent 建议的下一步（输入框里按 Tab 填入） */
  suggestion?: string;
  usage?: RunUsage;
  /** 它启动的子 agent 的用量（不在 usage 里） */
  usageSub?: RunUsage;
  /** 属于流程的第几步（从 0 开始） */
  step?: number;
  /** 属于哪次流程运行（流程概览消息的 id；不显示概览的“做 + 审”也有自己的 id） */
  flowId?: string;
  status: MessageStatus;
  text: string;
  tools: ToolStep[];
  warnings: string[];
  error?: string;
  endedAt?: number;
  /** 执行结束时工作区相对 HEAD 的改动 */
  diffStat?: DiffStatFile[];
  /** 这次运行新建、修改的文件（不依赖 git；按运行前后的文件列表比较） */
  files?: TouchedFile[];
  /** 审查结论（role = review 时）；summary 是审查者的整体评价 */
  review?: ReviewResult;
  /** 并行的执行分支：第几条（从 0 开始）、共几条；在单独的工作副本里运行 */
  branch?: { index: number; of: number };
  /** 属于哪一组并行对比 */
  compareId?: string;
  /** 这次用的模型和思考强度（为空 = 软件默认） */
  model?: string;
  effort?: string;
  /** 运行中 agent 发来的授权请求（目前只有 Codex 会发） */
  approvals?: ApprovalRequest[];
  /** agent 地图：这一步启动的子 agent、工作流、后台命令（扁平，按 parentId 连起来，最多 200 个） */
  agents?: AgentNode[];
  /** 超过上限没记下的节点数 */
  agentsDropped?: number;
  trace?: RunTrace;
  /** 从 agent 软件的会话记录转换来的（导入的历史会话）：界面不显示重跑、审查、用量、用时 */
  hist?: true;
  /**
   * 运行前发现 agent 没登录（error = ag-signin）：在哪里运行什么命令登录。
   * run：在 AGA 服务所在的机器上开终端运行的程序和参数（SSH 项目没有）
   */
  signIn?: { where: 'local' | 'wsl' | 'ssh'; place?: string; text: string; run?: { file: string; args: string[] } };
}

/** 每轮结束后自动写的总结（不是流程里的一步）：不算新的一次运行、不改侧栏状态、不能“继续” */
export const isRoundSummary = (m: Pick<AgentMessage, 'role' | 'step'>): boolean => m.role === 'summary' && m.step == null;

export interface NoteMessage {
  kind: 'note';
  id: string;
  at: number;
  /** i18n 键 + 参数，由界面翻译 */
  key: string;
  vars?: Record<string, string>;
}

export interface CompareMessage {
  kind: 'compare';
  id: string;
  at: number;
  agents: AgentId[];
  chosen?: AgentId;
}

/** 按流程执行：开头显示一条步骤概览 */
export interface FlowMessage {
  kind: 'flow';
  id: string;
  at: number;
  name?: string;
  steps: FlowStep[];
  maxLoops: number;
  /** auto = 从任务描述里识别出来的；manual = 用户选的或画的 */
  source: 'auto' | 'manual';
  /** 用的是已保存的流程时它的 id（流程库里删了就找不到了）；识别出来的、画了没保存的没有。旧数据没有 */
  ref?: string;
  /** 流程还在跑（含两步之间）；结束、出错、停下或等用户回答时为 false。旧数据没有 */
  live?: boolean;
}

export type Message = UserMessage | AgentMessage | NoteMessage | CompareMessage | FlowMessage;

// ---------- 流程：谁先做什么、谁审查、是否循环 ----------

/** 三种基本角色决定权限：plan 只读做计划，work 可以改文件，review 只读审查 */
export type StepRole = 'plan' | 'work' | 'review';
export const STEP_ROLES: StepRole[] = ['plan', 'work', 'review'];

/**
 * 分工：基本角色下的细分（写代码、写作、美工……），也可以自定义。
 * 细分不改变权限，只给 agent 一段说明，并影响推荐的模型。
 */
export interface RoleKind {
  id: string;
  base: StepRole;
  name: string;
  /** 交给 agent 的说明 */
  instructions: string;
  /** 自定义分工自己的颜色（#rrggbb）；没设置 = 用基本角色的颜色 */
  color?: string;
}

/** 审查到某个等级后做什么：继续 / 回去重做 / 问我 / 停下 */
export type LevelAction = 'continue' | 'loop' | 'ask' | 'stop';

export interface ReviewLevel {
  name: string;
  /** 达到这个等级的标准 */
  desc: string;
  action: LevelAction;
}

/** 按目标审查：目标、分级标准，以及每个等级触发的动作 */
export interface ReviewGoal {
  /** 为空 = 以任务本身为目标 */
  goal: string;
  /** 从低到高 */
  levels: ReviewLevel[];
}

export interface FlowNode {
  id: string;
  agent: AgentId;
  /** 空字符串 = 用设置里的默认值 */
  model: string;
  effort: string;
  fast: boolean;
  /** Ultracode（只有 Claude Code）；旧流程里没有 */
  ultracode?: boolean;
  x: number;
  y: number;
  /** 大分工：不在框里时用；在框里时框优先（设小分工时也记下分工的基本角色） */
  role?: StepRole;
  /** 小分工（RoleKind 的 id）：属于现在的大分工时比框的优先，不属于时不用（不删） */
  kind?: string;
  /** 审查节点：按目标分级审查 */
  goal?: ReviewGoal;
}

/** 画布上的框：框里的模型都承担这个角色（和分工） */
export interface FlowFrame {
  id: string;
  role: StepRole;
  /** 分工（RoleKind 的 id）；为空 = 只有基本角色 */
  kind?: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface FlowEdge {
  id: string;
  from: string;
  to: string;
  /** 循环（回边）自己的最多重做次数；没有 = 用流程的 maxLoops */
  max?: number;
}

export interface Flow {
  id: string;
  name: string;
  nodes: FlowNode[];
  frames: FlowFrame[];
  edges: FlowEdge[];
  /** 审查不通过时最多回到前面重做几次：没单独设次数的循环用它 */
  maxLoops: number;
  updatedAt: number;
  /** 名字是按步骤自动起的（改了节点会跟着变）；用户自己改过名字后为 false */
  autoName?: boolean;
}

/** 编译后的一步 */
export interface FlowStep {
  nodeId: string;
  agent: AgentId;
  role: StepRole;
  model: string;
  effort: string;
  fast: boolean;
  /** Ultracode（只有 Claude Code） */
  ultracode?: boolean;
  /** 审查不通过时回到哪一步（步骤下标） */
  loopTo?: number;
  /** 这条循环最多回去几次（回边上单独设的）；没有 = 用流程的 maxLoops */
  loopMax?: number;
  /** 分工 */
  kind?: string;
  /** 并行组：同一组的步骤同时运行（值 = 组里第一步的下标）；没有 = 单独一步 */
  group?: number;
  /** 审查：按目标分级 */
  goal?: ReviewGoal;
}

// ---------- 用量 ----------

export interface LimitWindow {
  /** 例如 5h / weekly / daily */
  id: string;
  /** 额度属于哪一组（例如某个模型、Gemini 模型） */
  label?: string;
  /** 已用百分比；不知道时为 null */
  usedPercent: number | null;
  /** 什么时候重置（毫秒时间戳） */
  resetsAt?: number;
  windowMins?: number;
  /** 引擎报告的状态，例如 allowed / allowed_warning / rejected */
  status?: string;
}

export interface UsageTotals {
  runs: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  costUsd: number;
  ms: number;
}

export interface AgentUsage extends UsageTotals {
  /** 从什么时候开始累计（重置时更新） */
  since: number;
  byModel: Record<string, UsageTotals>;
  /** 引擎最近一次报告的额度 */
  limits?: AgentLimits;
}

export interface AgentLimits {
  at: number;
  windows: LimitWindow[];
  plan?: string;
  /** Codex 赠送的“额度全部重置”次数 */
  resetCredits?: number;
  error?: string;
}

export interface Task {
  id: string;
  title: string;
  /** 标题是 agent 起的（或用户改的）；否则 title 只是第一条消息的开头 */
  titled?: boolean;
  /** 本机路径（服务端用来启动进程、读 git） */
  cwd: string;
  /** 交给 agent 和桌面软件的 Windows 路径（原生 Windows 下与 cwd 相同） */
  agentCwd: string;
  /** 项目在 WSL 里或远程主机上：agent 在那里运行 */
  env?: ProjectEnv;
  createdAt: number;
  updatedAt: number;
  sessions: Partial<Record<AgentId, string>>;
  /** 复制出来的任务：这些 agent 下次运行时从 sessions 里的会话分叉，而不是续接（原任务还在用那个会话） */
  forked?: AgentId[];
  /** 在侧栏置顶 */
  pinned?: boolean;
  messages: Message[];
  /** 文件批注 */
  annotations?: Annotation[];
  /** 附件（还没发出的显示在输入框上方） */
  attachments?: Attachment[];
  /** 流程在某一步等用户回答问题时暂停；回答后从这里继续 */
  paused?: { messageId: string; steps: FlowStep[]; index: number; text: string; maxLoops: number; loops: number; flowId?: string;
    /** 每条循环已经回去了几次（键 = 审查那一步的下标）；旧数据没有 */
    loopCounts?: Record<number, number>;
    /** 并行分支里选中的那个：重启后回到那一组时也只让它修 */
    winner?: { stage: number; nodeId: string; agent: AgentId };
    /** 审查等级触发了“问我”：回答是重做 / 继续 / 停下（keys 对应选项的顺序）；fix 是几个审查者合并后的修复意见 */
    decision?: { loopTo: number | null; next: number; keys: LevelAction[]; fix?: { items: ReviewItem[]; reviewer: AgentId; summary?: string } | null;
      /** 选“重做”时算在哪条循环上（审查那一步的下标）；旧数据没有 */
      from?: number } };
  /** 用户停下了流程里的一步：点“继续”时从这一步接着做（同一个会话），再跑完后面的步骤。开始新的运行时清掉 */
  stopped?: { messageId: string; steps: FlowStep[]; index: number; text: string; maxLoops: number; loops: number; flowId?: string;
    loopCounts?: Record<number, number>;
    winner?: { stage: number; nodeId: string; agent: AgentId };
    fix?: { items: ReviewItem[]; reviewer: AgentId; summary?: string } | null;
    /** 之前几步留下的计划、结果和带给下一步的审查意见 */
    plan?: StepContext | null; last?: StepContext | null; notes?: string;
    /** 停在并行的一组里：继续时整组重做 */
    stage?: boolean;
    /** 停下的那次运行用的会话（还没拿到会话就停了时没有：继续时按原来的话重做这一步） */
    session?: string };
  /** 在独立副本（git worktree）里做的任务：建任务时选，之后不变。cwd / agentCwd / env 仍是项目本身 */
  worktree?: TaskWorktree;
  /** 从 agent 软件导入的历史会话：sessions[agent] 一开始就是这个会话，发消息时接着它做 */
  imported?: TaskImport;
  /** ACP agent：会话上次运行结束时累计花了多少美元（下次续接时减掉它，得出这一步花的） */
  acpCost?: Partial<Record<AgentId, { session: string; usd: number }>>;
}

/** 能导入历史会话的 agent */
export type HistoryAgent = 'cc' | 'cx' | 'ag';
export const HISTORY_AGENTS: readonly HistoryAgent[] = ['cc', 'cx', 'ag'];
/** 每个项目每个 agent 最多导入最近这么多个会话 */
export const HISTORY_CAP = 30;

/** 从 agent 软件导入的历史会话（Task.imported） */
export interface TaskImport {
  agent: HistoryAgent;
  /** 原来的会话 / 线程 / conversation 编号 */
  session: string;
  /** 导入的时间 */
  at: number;
  /** 读记录用：引擎的数据目录（本机路径） */
  home: string;
  /** Claude Code：会话记录在 projects 下的哪个目录（只有字母、数字和 -） */
  dir?: string;
  /**
   * 历史消息不在内存里：还没从记录转换过来（第一次打开任务时转换），或者转换过、存在单独的文件里、重启后还没读回来（msgs 有值）
   */
  pending?: true;
  /** 转换好的历史消息有几条：它们在 messages 的最前面，单独存在 <数据目录>/history/<任务>.json，不写进 state.json */
  msgs?: number;
  /** 存的历史消息是哪个版本的转换规则转的（不是现在的版本时重新转换一次） */
  conv?: number;
}

/** 一个项目里一个 agent 的导入结果 */
export interface HistoryAgentResult {
  agent: HistoryAgent;
  /** 找到的会话数（不含 AGA 自己的、AGA 的辅助运行、空会话） */
  found: number;
  /** 其中最近的 ≤ cap 个 */
  window: number;
  /** 超了读取的预算（时间、文件数），有没看的：found 只是下限（界面显示 “n+”） */
  more?: true;
  /** 窗口里用户之前删掉的导入任务：不再导入 */
  removed?: number;
  /** 这次新建的任务 */
  imported: number;
  /** 窗口里之前已经导入过的 */
  already: number;
  /** 在别的环境 / 桌面版里的会话：这里接不上，没导入 */
  elsewhere?: number;
  /** 没读：env = 远程或别的 WSL 发行版里的项目；no-sqlite = 读不了会话列表（这个运行环境没有 SQLite）；unreadable = 读失败 */
  reason?: 'env' | 'no-sqlite' | 'unreadable';
}

export interface HistoryProjectResult {
  /** 项目（agentCwd 写法） */
  path: string;
  agents: HistoryAgentResult[];
  /** 这个项目在这些 agent 里也有记录，但这个版本还不能导入 */
  unsupported: AgentId[];
  /** folder-not-found 等；removed = 导入的时候用户把项目从侧栏移除了（没导入，也不提示） */
  error?: string;
}

/** 后台导入历史会话的进度（GET /api/history/:job，SSE 的 history 事件） */
export interface HistoryJob {
  id: string;
  paths: string[];
  /** 做完了几个项目 */
  done: number;
  results: HistoryProjectResult[];
  finished: boolean;
  cap: number;
}

/** 任务的独立副本（git worktree）：建任务时选，之后不变 */
export interface TaskWorktree {
  /** 副本的根目录（本机路径：服务端读写文件、跑 git 用） */
  dir: string;
  /** 交给 agent / 桌面软件的根目录（WSL 下是 Windows 形式） */
  agentDir: string;
  /** 项目在 WSL 里（t.env.kind === 'wsl'）时：副本根目录在发行版里的路径 */
  envPath?: string;
  /** 副本放在哪个根目录下（删除时只删这下面的文件夹） */
  root: string;
  /** 项目是仓库里的子目录时的前缀（git rev-parse --show-prefix：以 / 结尾，或空） */
  sub: string;
  branch: string;
  /** 建副本时项目所在的分支（分离的 HEAD 时没有） */
  baseBranch?: string;
  /** 建副本时项目的 HEAD */
  forkCommit: string;
  /** 副本的起点提交：带上了未提交的改动时是 AGA 做的那个提交（固定身份 AGA），否则就是 forkCommit */
  baseCommit: string;
  /** baseCommit 的树：任务自己的改动从这里算 */
  baseTree: string;
  /** 带上了项目里未提交的改动 */
  carried: boolean;
  createdAt: number;
  /** 上次应用到项目文件夹 */
  applied?: {
    at: number;
    /** 应用时副本内容的树：下次只应用这之后的改动 */
    tree: string;
    files: number;
    conflicts?: string[];
    /** 撤销用：应用前后项目的树、动过的路径、这次应用之前的起点（下次应用时换掉，撤销后清掉）；
     *  prevAt/prevFiles/prevConflicts：上一次应用的时间、文件数、冲突文件（撤销后界面显示回上一次） */
    undo?: { pre: string; post: string; paths: string[]; prevTree: string; prevAt?: number; prevFiles?: number; prevConflicts?: string[] };
  };
  /** 副本文件夹不在了（运行、应用、查看状态时发现；回来了就清掉） */
  missing?: boolean;
  /** 还没应用到项目的文件数、分支上 baseCommit 之后的提交数（运行或应用结束时算好，侧栏和标题栏不用另外去查） */
  pending?: number;
  ahead?: number;
  /** 项目是仓库的子目录时：子目录外面改了、不会应用到项目的文件数（删任务时存进快照） */
  outside?: number;
  /** 副本里的嵌套仓库（有自己的 .git）：应用时跳过，快照也存不了里面的文件 */
  embedded?: string[];
  /** 用户选的起点（分支名或别的引用）；没有 = 项目当时的 HEAD */
  baseRef?: string;
  /** 建副本时从项目仓库根目录的 aga.json 读到的脚本（没有这个文件、没有 worktree 项、设置里关了脚本时没有） */
  scripts?: WorktreeScripts;
  /** setup 脚本的状态（有 scripts.setup 时才有） */
  setup?: WorktreeSetup;
  /** 按 .worktreeinclude 从项目复制过来的、被 git 忽略的文件（项目没有 .worktreeinclude 时没有） */
  included?: WorktreeInclude;
}

/** 项目仓库根目录 aga.json 里的 { "worktree": { "setup", "teardown", "setupTimeoutMs", "teardownTimeoutMs" } }（参照 Paseo 的 paseo.json） */
export const WORKTREE_CONFIG_FILE = 'aga.json';
/** 项目仓库根目录的 .worktreeinclude（gitignore 写法）：被 git 忽略、又匹配这里的文件（.env 之类）建副本时复制过去 */
export const WORKTREE_INCLUDE_FILE = '.worktreeinclude';

/** 副本的脚本：每项是一条 shell 命令，按顺序在副本根目录里跑，一条失败就停 */
export interface WorktreeScripts {
  setup: string[];
  teardown: string[];
  /** 毫秒；setup 默认 WORKTREE_SETUP_TIMEOUT，teardown 默认 WORKTREE_TEARDOWN_TIMEOUT，最多 WORKTREE_SCRIPT_TIMEOUT_MAX */
  setupTimeoutMs: number;
  teardownTimeoutMs: number;
  /** 以上内容的哈希（完整的 sha256，64 位十六进制）：用户在这个仓库允许过这个哈希，才自动跑 */
  hash: string;
}
export const WORKTREE_SETUP_TIMEOUT = 10 * 60000;
export const WORKTREE_TEARDOWN_TIMEOUT = 60000;
export const WORKTREE_SCRIPT_TIMEOUT_MAX = 60 * 60000;

/**
 * setup 的状态：approval = 等用户允许（仓库里的脚本第一次出现或改过）；running；ok；failed；skipped = 用户选了不跑
 */
export type WorktreeSetupState = 'approval' | 'running' | 'ok' | 'failed' | 'skipped';
export interface WorktreeSetup {
  state: WorktreeSetupState;
  startedAt?: number;
  endedAt?: number;
  /** 失败时：退出码（被杀时 null）、超时、AGA 退出时还在跑（interrupted）、用户停下（stopped）、哪一条命令（下标） */
  code?: number | null;
  timedOut?: boolean;
  interrupted?: boolean;
  stopped?: boolean;
  failedStep?: number;
  /** 输出（标准输出和标准错误合在一起）的最后 WORKTREE_LOG_MAX 个字符 */
  log?: string;
}
export const WORKTREE_LOG_MAX = 8000;

/** 按 .worktreeinclude 复制的结果：entries = 复制的条目数（整个被忽略的文件夹算一条）；error = 复制失败的原因（副本照常建好） */
export interface WorktreeInclude { entries: number; error?: string }

/** 独立副本的状态（面板打开时取） */
export interface WorktreeStatus {
  exists: boolean;
  dir: string;
  agentDir: string;
  branch: string;
  baseBranch?: string;
  forkCommit: string;
  baseCommit: string;
  carried: boolean;
  /** 还没应用到项目的改动（最多 PENDING_LIST_MAX 行；总数看 pendingTotal） */
  pending: DiffStatFile[];
  pendingTotal: number;
  /** 分支上 baseCommit 之后的提交数 */
  ahead: number;
  /** 项目是仓库的子目录时：子目录（sub）外面改了的文件数，不会应用到项目 */
  outside: number;
  sub: string;
  /** 副本里的嵌套仓库：应用时跳过，删任务时不会存进快照 */
  embedded: string[];
  applied?: { at: number; files: number; conflicts?: string[] };
  canUndo: boolean;
  /** 这个任务自己在跑：不能应用、撤销 */
  busy: boolean;
  /** 项目文件夹里有任务在跑：不能应用、撤销 */
  projectBusy: boolean;
  projectBranch?: string;
  /** 项目里有进行中的合并 / 变基 / 拣选 / 还原：不能应用、撤销 */
  projectOp?: GitOp;
  baseRef?: string;
  /** 建副本时读到的脚本（给用户看要跑什么） */
  scripts?: { setup: string[]; teardown: string[]; hash: string };
  /** 这个仓库允许过 scripts.hash */
  trusted: boolean;
  setup?: WorktreeSetup;
  included?: WorktreeInclude;
}

/** 状态里最多列出这么多个未应用的文件 */
export const PENDING_LIST_MAX = 200;

/** 应用到项目文件夹的结果：applied = 都放好了；conflicts = 有冲突的文件写了冲突标记（其他照常放好）；failed = 什么都没写 */
export interface WorktreeApplyResult {
  status: 'applied' | 'conflicts' | 'failed' | 'nothing';
  files: string[];
  conflicts: string[];
  detail?: string;
  /** 跳过的嵌套仓库（副本里有自己 .git 的文件夹）：仍算没应用 */
  skipped?: string[];
}

/** 一步跑完后留给下一步的上下文（暂停 / 停下后继续时用） */
export interface StepContext { agent: AgentId; role: 'plan' | 'work'; text: string }

export interface TaskSummary {
  id: string;
  title: string;
  cwd: string;
  updatedAt: number;
  agents: AgentId[];
  running: boolean;
  /** 侧栏副标题：键 + 参数 */
  statusKey: string;
  statusVars?: Record<string, string>;
  flow: 'single' | 'review' | 'compare';
  pinned?: boolean;
  /** 独立副本任务：分支、文件夹不见了、未应用的文件数、分支上的提交数 */
  worktree?: { branch: string; missing?: boolean; pending?: number; ahead?: number; outside?: number; embedded?: number; setup?: WorktreeSetupState };
  /** 从这个 agent 导入的历史会话 */
  imported?: AgentId;
}

/** 某个 agent 的模型和思考强度；空字符串 = 用该软件自己的默认设置 */
export interface ModelChoice {
  model: string;
  effort: string;
  /** 加速模式 */
  fast?: boolean;
  /** Ultracode：Claude Code 整个会话用动态工作流编排子 agent */
  ultracode?: boolean;
}

export interface ModelOption {
  id: string;
  label: string;
  /** 这个模型支持的思考强度；为空表示不单独选强度（例如 Antigravity 的模型名里已含强度） */
  efforts: string[];
  /** 支持加速模式 */
  fast?: boolean;
  /** Antigravity：强度写在模型名里，这里记下每个强度对应的完整模型名 */
  variants?: Record<string, string>;
  /** 一句说明（Claude Code 自己给的） */
  hint?: string;
  /** 旧版本等不常用的模型：默认不显示，在设置里勾选后才出现 */
  more?: boolean;
}

export interface ModelCatalog {
  agent: AgentId;
  models: ModelOption[];
  /** 这个软件能不能加速 */
  fast: boolean;
  /** 软件自己的设置里默认是否加速 */
  fastDefault?: boolean;
  /** 能不能开 Ultracode（只有 Claude Code） */
  ultracode?: boolean;
  /** “默认”实际用的模型（id，或认不出 id 时的显示名）；读不到时没有 */
  defaultModel?: string;
  /** “默认”实际用的推理强度；读不到时没有 */
  defaultEffort?: string;
  /** 列表就是账号能用的全部模型（命令行 agent 完整读到时）：不在里面的模型不能用 */
  complete?: boolean;
  /** 读取失败时的说明 */
  error?: string;
  /** 推理强度的显示名（ACP agent 报的） */
  effortLabels?: Record<string, string>;
}

/**
 * 选了某个模型时它的那一项；选“默认”时是“默认”实际用的模型（知道时），否则列表第一个
 * （没选模型时强度按它算：菜单、设置、运行时都一样）
 */
export function modelOptionFor(c: ModelCatalog | null | undefined, model: string | undefined): ModelOption | undefined {
  if (!c) return undefined;
  if (model) return c.models.find((m) => m.id === model);
  return c.models.find((m) => m.id === c.defaultModel) ?? c.models[0];
}

/** AGA 自带的可选插件；以后加新的就在这里加 id */
export const AGA_PLUGIN_IDS = ['officeEdit'] as const;
export type AgaPluginId = typeof AGA_PLUGIN_IDS[number];

export interface Settings {
  executor: AgentId;
  reviewer: AgentId | null;
  autoReview: boolean;
  lang: Lang;
  recentProjects: string[];
  /** 侧栏里的项目（新建或打开过的文件夹，即使还没有任务） */
  projects: string[];
  models: Partial<Record<AgentId, ModelChoice>>;
  /** 选择器里显示哪些模型、哪些强度；没设置 = 全部显示 */
  visibleModels: Partial<Record<AgentId, string[]>>;
  visibleEfforts: Partial<Record<AgentId, string[]>>;
  permission: PermissionMode;
  /** 从任务描述里识别“让谁做、谁审查” */
  routing: boolean;
  /** 识别出“循环”或流程没写时，审查不通过最多重做几次 */
  maxLoops: number;
  /** Codex 只用 Codex 应用里建的项目（关联 ChatGPT，会显示在 Codex 侧栏）；关掉时 AGA 自己建本地项目 */
  codexLinkedProjects: boolean;
  /** WSL 里的项目用发行版里的 Linux 版 agent；关掉时用 Windows 版 */
  wslAgents?: boolean;
  /** 桌面版：检查有没有新版本（启动后和每隔几小时到 GitHub 问一次）；默认开 */
  updateCheck?: boolean;
  /** 桌面版：用户点了“这个版本不再提示”的版本号 */
  updateSkip?: string;
  /** 保存的 SSH 连接（名字、主机、端口、密钥） */
  sshConnections?: SshConnection[];
  /** 添加了的 agent（从支持列表里选），按顺序；没设置 = Claude Code、Codex、Antigravity */
  agents?: AgentId[];
  /** 暂时关掉的 agent：关掉后就像没装一样 */
  disabledAgents?: AgentId[];
  /** 发送：Enter 发送（Shift+Enter 换行），或 Ctrl/⌘+Enter 发送 */
  sendKey?: 'enter' | 'mod-enter';
  /** 任务完成或需要回答时发系统通知（窗口不在前台时） */
  notify?: boolean;
  /** VS Code 插件里的通知总开关（用 VS Code 自己的通知，和上面桌面版的系统通知分开记）；没设置 = 开 */
  notifyHost?: boolean;
  /** 输入框里“先设计流程”开关的状态 */
  designFirst?: boolean;
  /** 运行前如果某个 agent 的会话要换模型（会丢掉提示缓存），先提醒；没设置 = 提醒 */
  warnModelSwitch?: boolean;
  /** 侧栏里任务标题下面显示参与的 agent 图标 */
  sideAgentIcons?: boolean;
  /** 侧栏左下 agent 用量圆环的大小；没设置 = 中 */
  agentRingSize?: RingSize;
  /** 侧栏里任务标题下面显示状态（完成、审查通过…）；没设置 = 显示 */
  showTaskStatus?: boolean;
  /** 运行流程时流程图停在哪：对话顶部的接力条，或对话左边的竖向流程图（窗口不够宽时退回顶部）。拖动流程图可以换；没设置 = 左边 */
  flowDock?: FlowDock;
  /** 旧版：顶部接力条开关（不再使用，只是旧的设置文件里还有） */
  railTop?: boolean;
  /** 旧版：左边竖向流程图开关（只用来推出 flowDock 的默认值：关了 = 停在顶部） */
  flowColumn?: boolean;
  /** 流程画布 */
  canvas?: CanvasSettings;
  /** 自定义的分工 */
  customRoles?: RoleKind[];
  /** 用户自己添加的 ACP agent（只经 /api/custom-agents 改；PUT /api/settings 忽略这一项） */
  customAgents?: CustomAgent[];
  /** 角色颜色：选一套配色，单独改过的角色优先；没设置 = 默认配色 */
  roleColors?: RoleColors;
  /** 改过的快捷键：命令 id → 组合键（空数组 = 不分配）；只存改过的，其余用默认 */
  shortcuts?: Record<string, string[]>;
  /** 首次使用向导的进度；没设置 = 还没运行过 */
  onboarding?: Onboarding;
  /** 哪些事发通知：完成、需要回答、失败；没设置 = 都发。notify 仍是总开关 */
  notifyOn?: NotifyOn;
  /** AGA 自带插件的开关；没设置 = 关（默认值见 web/src/agaPlugins.ts，现在都是关） */
  plugins?: Partial<Record<AgaPluginId, boolean>>;
  /** 什么时候发通知：窗口不在前台时，或一直发；没设置 = 不在前台时 */
  notifyWhen?: NotifyWhen;
  /** 通知提示音；没设置 = 不响 */
  notifySound?: NotifySound;
  /** 任务栏 / Dock 角标显示等你回答的任务数；没设置 = 显示 */
  dockBadge?: boolean;
  /** 有任务在运行时关闭窗口或退出前先确认；没设置 = 确认 */
  confirmQuitRunning?: boolean;
  /** 有任务在运行时不让电脑睡眠；没设置 = 不让 */
  keepAwake?: boolean;
  /** 减少动画：跟随系统、开、关；没设置 = 跟随系统 */
  reduceMotion?: ReduceMotion;
  /** 每个 agent 自定义的本机命令行路径；没设置或空 = 自动查找 */
  agentPaths?: Partial<Record<AgentId, string>>;
  /** 附加到每次审查提示词后面的要求（最多 4000 字） */
  reviewInstructions?: string;
  /** 新建项目时默认放在哪个文件夹；空 = 按当前猜测 */
  newProjectDir?: string;
  /** 新建项目表单里“初始化 git”默认勾不勾；没设置 = 勾 */
  newProjectGit?: boolean;
  /** 桌面版里 agent 消息中的链接在哪打开：本地地址在侧栏浏览器、其他用系统浏览器 / 全在侧栏 / 全用系统浏览器；没设置 = 本地在侧栏 */
  linkTarget?: LinkTarget;
  /** 侧栏每个项目显示几个任务（5、10、20，0 = 全部）；没设置 = 5 */
  sideTasksPerProject?: number;
  /** 终端用哪个 shell（Windows 可选全部；Mac / Linux 只有 default、custom）；没设置 = default */
  terminalShell?: TerminalShellSetting;
  /** terminalShell = custom 时的 shell 程序：绝对路径 */
  terminalShellPath?: string;
  /** 终端选 WSL 时用哪个发行版；没设置 = WSL 的默认发行版 */
  terminalWslDistro?: string;
  /** 终端字体；没设置 = 界面的等宽字体 */
  terminalFontFamily?: string;
  /** 终端字号（8–32）；没设置 = 13 */
  terminalFontSize?: number;
  /** 光标样式；没设置 = block */
  terminalCursorStyle?: TerminalCursorStyle;
  /** 终端位置：对话下面或右侧面板的标签；没设置 = bottom */
  terminalDock?: TerminalDock;
  /** 光标闪烁；没设置 = 闪 */
  terminalCursorBlink?: boolean;
  /** 终端回滚行数（1000–50000）；没设置 = 5000 */
  terminalScrollback?: number;
  /** 关掉还在运行程序的终端、或退出应用时先确认；没设置 = 确认 */
  terminalConfirmClose?: boolean;
  /** Git 视图里的 ✦ 按钮：让 agent 根据暂存的改动起草提交说明；没设置 = 关（暂存的 diff 会发给 agent 的服务商） */
  gitAiCommit?: boolean;
  /** 起草提交说明用哪个 agent；没设置 = 第一个能用的 */
  gitAiAgent?: AgentId;
  /** 每轮（多于一步的运行）结束后让一个 agent 只读地总结这一轮；没设置 = 关。agent 没设置 = 这一轮最后做事的那个 agent */
  runSummary?: { on?: boolean } & AgentModelPick;
  /** 起草提交说明的附加要求（最多 GIT_AI_INSTRUCTIONS_MAX 字），例如“用 Conventional Commits” */
  gitAiInstructions?: string;
  /** 新任务默认在独立副本（git worktree）里做；没设置 = 关 */
  worktreeDefault?: boolean;
  /** 建独立副本时带上项目里未提交的改动；没设置 = 带 */
  worktreeCarry?: boolean;
  /** 跑项目 aga.json 里的副本脚本（setup / teardown；仓库里的脚本第一次出现、改过时仍要用户允许）；没设 = 跑 */
  worktreeScripts?: boolean;
  /** 每个项目（agentCwd）上次在首页选的：独立副本 / 项目文件夹，优先于 worktreeDefault；最多 WORKTREE_BY_PROJECT_MAX 个 */
  worktreeByProject?: Record<string, boolean>;
  /** 每个项目（agentCwd）在新标签页里固定的文件和网页，按固定的先后；最多 PANEL_PINS_PROJECTS_MAX 个项目 */
  panelPins?: Record<string, PanelPin[]>;
  /** 每个项目（主文件夹的 agentCwd）另外用到的文件夹（agentCwd 形式）：任务仍从主文件夹开始，agent 还能读、改这些；
   *  只经 PUT /api/project-folders 改（PUT /api/settings 不收）；每个项目最多 PROJECT_FOLDERS_MAX 个，最多 PROJECT_FOLDERS_PROJECTS_MAX 个项目 */
  projectFolders?: Record<string, string[]>;
}

export const WORKTREE_BY_PROJECT_MAX = 200;

/** 每个项目最多几个额外文件夹 */
export const PROJECT_FOLDERS_MAX = 10;
/** projectFolders 最多记几个项目 */
export const PROJECT_FOLDERS_PROJECTS_MAX = 200;
/** PUT /api/project-folders 失败时的原因（400 时带上出错的那一项 folder；no-such-project 是 404） */
export type ProjectFolderError =
  | 'bad-path' // 不是绝对路径 / 有控制字符 / 太长
  | 'missing' // 文件夹不存在
  | 'same-as-project' // 就是主文件夹
  | 'inside-project' // 在主文件夹里面
  | 'contains-project' // 主文件夹在它里面（独立副本的任务就能改到原项目）
  | 'duplicate' // 和另一个额外文件夹相同或互相包含
  | 'other-env' // 和项目不在同一个环境（SSH 不同主机、WSL 不同发行版……）
  | 'too-many' // 超过 PROJECT_FOLDERS_MAX 个
  | 'no-such-project'; // 项目不在列表里

/** 新标签页里固定的文件（相对工作文件夹的路径）或网页 */
export type PanelPin = { kind: 'file'; path: string } | { kind: 'url'; url: string; title?: string };
/** 每个项目最多固定几个 */
export const PANEL_PINS_MAX = 24;
export const PANEL_PINS_PROJECTS_MAX = 50;
export const PANEL_PIN_URL_MAX = 2048;
export const PANEL_PIN_TITLE_MAX = 120;

/** 首次使用向导：closedAt 是关掉的时间（null = 还开着），step 是停在第几步 */
export interface Onboarding {
  v: 1;
  closedAt: number | null;
  /** 怎么结束的：做完、稍后再说、跳过，或老用户升级时直接标记为已看过 */
  outcome?: 'done' | 'later' | 'skipped' | 'upgraded';
  step: number;
  /** 隐藏“开始使用”清单 */
  checklistHidden?: boolean;
}

/** 向导步数的上限（step 取 0..ONBOARDING_MAX_STEP） */
export const ONBOARDING_MAX_STEP = 10;

/** 哪些事件发通知 */
export interface NotifyOn {
  done: boolean;
  question: boolean;
  failed: boolean;
}

export type NotifyWhen = 'background' | 'always';
export type NotifySound = 'off' | 'soft' | 'chime';
export type ReduceMotion = 'system' | 'on' | 'off';
export type LinkTarget = 'local-panel' | 'panel' | 'system';
/** 侧栏每个项目显示的任务数可选值（0 = 全部） */
export const SIDE_TASKS_OPTIONS = [5, 10, 20, 0] as const;
/** 审查附加要求的长度上限 */
export const REVIEW_INSTRUCTIONS_MAX = 4000;
/** 路径设置的长度上限 */
export const SETTING_PATH_MAX = 1024;

// ---------- 终端 ----------

/** 终端的 shell 种类：界面只传这个，可执行文件和参数由服务端决定 */
export type ShellKind = 'default' | 'pwsh' | 'powershell' | 'cmd' | 'gitbash' | 'wsl';
export const SHELL_KINDS: readonly ShellKind[] = ['default', 'pwsh', 'powershell', 'cmd', 'gitbash', 'wsl'];
/** 设置里的 shell：多一个 custom（用 terminalShellPath） */
export type TerminalShellSetting = ShellKind | 'custom';
export const TERMINAL_SHELL_SETTINGS: readonly TerminalShellSetting[] = [...SHELL_KINDS, 'custom'];
export type TerminalCursorStyle = 'block' | 'bar' | 'underline';
export const TERMINAL_CURSOR_STYLES: readonly TerminalCursorStyle[] = ['block', 'bar', 'underline'];
/** 终端停在对话下面（只占中间这一列），还是作为右侧面板里的一个标签 */
export type TerminalDock = 'bottom' | 'panel';
export const TERMINAL_DOCKS: readonly TerminalDock[] = ['bottom', 'panel'];
/** 终端设置的范围和默认值 */
export const TERMINAL_FONT_SIZE = { min: 8, max: 32, def: 13 } as const;
export const TERMINAL_SCROLLBACK = { min: 1000, max: 50000, def: 5000 } as const;
export const TERMINAL_SHELL_PATH_MAX = 500;
export const TERMINAL_FONT_FAMILY_MAX = 200;
/** WSL 发行版名 */
export const WSL_DISTRO_RE = /^[\w.-]{1,64}$/;

/** 一个终端（GET /api/tasks/:id/terminals） */
export interface TerminalInfo {
  id: string;
  title: string;
  shellKind: ShellKind;
  alive: boolean;
  /** 进程退出了：退出码和信号 */
  exit?: { code: number; signal?: number };
  cols: number;
  rows: number;
  /** 输出缓存的结尾（字节偏移）；重连时 ?from= 用 */
  end: number;
  /** 有前台程序在跑；判断不了时（Windows、WSL、SSH）活着就算 */
  busy: boolean;
}

/** 新建终端（POST /api/tasks/:id/terminals）的请求体 */
export interface TerminalCreate {
  shell?: ShellKind;
  /** shell = wsl 时用哪个发行版（WSL_DISTRO_RE） */
  distro?: string;
  cols: number;
  rows: number;
}

/** 本机能用的 shell（+ 菜单和设置用） */
export interface ShellOption {
  kind: ShellKind;
  /** 产品名（PowerShell 7、Git Bash…）；default 是实际用到的程序名 */
  label: string;
  path?: string;
  available: boolean;
}

/** GET /api/terminal/shells：distros 只有原生 Windows 上有 */
export interface TerminalShells {
  shells: ShellOption[];
  distros: string[];
}

/**
 * 终端 WebSocket 上服务端发的文字帧（二进制帧是输出的字节）。
 * hello：连上时发；重启后在同一个连接上再发一次（这时 alive = true，已收到的字节数不变）
 */
export type TermServerFrame =
  | { t: 'hello'; start: number; end: number; cols: number; rows: number; alive: boolean; exit?: { code: number; signal?: number } }
  | { t: 'gap' }
  | { t: 'exit'; code: number; signal?: number }
  | { t: 'replaced' };

/** 界面发的文字帧（二进制帧是输入） */
export type TermClientFrame = { t: 'resize'; cols: number; rows: number } | { t: 'pause' } | { t: 'resume' };

/** 快捷键命令 id，如 task.new、panel.tree */
export const SHORTCUT_ID_RE = /^[a-z][a-z0-9.-]{0,40}$/;
/** 存下来的组合键（和系统无关）：Mod（Mac 上 ⌘，其他是 Ctrl）、Ctrl、Alt、Shift 按这个顺序，最后是键名，如 Mod+Shift+K */
export const SHORTCUT_COMBO_RE = /^(?:Mod\+)?(?:Ctrl\+)?(?:Alt\+)?(?:Shift\+)?(?:[A-Z0-9]|F(?:[1-9]|1[0-9]|2[0-4])|[[\];',./\\`=-]|Tab|Enter|Escape|Space|Backspace|Delete|Insert|Home|End|PageUp|PageDown|Arrow(?:Up|Down|Left|Right))$/;
/** 每个命令最多几个组合键 */
export const SHORTCUT_MAX = 4;

export interface CanvasSettings {
  /** 按分工推荐模型 */
  recommend: boolean;
  /** 画布左侧“常用模型”：agent:model；没设置 = 自动挑 */
  commonModels?: string[];
  /** 连线的样式：方弧线（横平竖直、拐角圆滑）或曲线；没设置 = 方弧线 */
  edgeStyle?: EdgeStyle;
  /** 流程条上步骤小标签的形状：药丸（两头全圆）或方弧（圆角矩形）；没设置 = 药丸 */
  pillShape?: PillShape;
  /** 让 AI 画流程用的 agent 和模型；没设置 = Claude Code 的 Haiku（没有时第一个能用的 agent） */
  draft?: AgentModelPick;
}

export type EdgeStyle = 'elbow' | 'curve';
export type PillShape = 'pill' | 'rounded';

/** 角色颜色的几套配色（第一套是默认） */
export const ROLE_PALETTE_IDS = ['default', 'ocean', 'warm', 'forest', 'grape', 'contrast'] as const;
export type RolePaletteId = (typeof ROLE_PALETTE_IDS)[number];
/** 颜色只收 #rrggbb */
export const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i;

/** 角色颜色：配色 + 单独改过的角色（#rrggbb，亮暗主题都用这一个） */
export interface RoleColors {
  preset?: RolePaletteId;
  plan?: string;
  work?: string;
  review?: string;
}

/** 侧栏左下 agent 用量圆环的大小 */
export type RingSize = 'small' | 'medium' | 'large';

/** 流程运行时流程图停靠的位置 */
export type FlowDock = 'top' | 'left';

/** 一个保存的 SSH 连接。项目路径里的主机写成 target：host，或 host:端口 */
export interface SshConnection {
  id: string;
  name?: string;
  /** user@hostname，或 ~/.ssh/config 里的别名 */
  host: string;
  port?: number;
  /** 本机上的私钥路径；不填时用 ~/.ssh/config 和 ssh-agent */
  key?: string;
}

/** 一个 WSL 发行版里找到的 agent */
export interface WslDistroInfo {
  name: string;
  agents: Partial<Record<AgentId, string>>;
  home?: string;
}

/**
 * 发行版里的 Claude Code、Codex、Antigravity（WSL 里的项目用它们，登录和 Windows 版分开）：
 * 路径、登录了没有（问它们自己，不调用模型）、上次测试连接的结果；有没有 bubblewrap（Linux 上 Codex 的沙盒用）
 */
export interface WslAgentStatus {
  distro: string;
  agents: Partial<Record<'cc' | 'cx' | 'ag', {
    path: string;
    signIn: 'in' | 'out' | 'unknown';
    check?: { health: 'ready' | 'logged-out' | 'error'; detail?: string; at: number };
  }>>;
  bwrap: boolean;
  /** 装 bubblewrap 的命令 */
  bwrapInstall: string;
  at: number;
}

/** 项目在 Codex 里的状态 */
export interface CodexLink {
  linked: boolean;
  projectId?: string;
  name?: string;
  /** 这次移进项目的会话数 */
  moved?: number;
}

/** 项目在 WSL 里：agent 用这个发行版里的 Linux 版运行 */
export interface WslEnv {
  kind: 'wsl';
  distro: string;
  /** 发行版里的路径，例如 /home/me/app */
  path: string;
}

/** 项目在远程主机上（SSH）：agent 用远程主机上的 Linux 版运行 */
export interface SshEnv {
  kind: 'ssh';
  /** ssh 的目标：~/.ssh/config 里的别名，或 me@server、me@server:2222 */
  host: string;
  /** 远程主机上的绝对路径 */
  path: string;
}

/** 项目不在本机：WSL 发行版里，或远程主机上 */
export type ProjectEnv = WslEnv | SshEnv;

/** 一台 SSH 主机：能否连上、找到的 agent */
export interface SshHostInfo {
  /** 项目路径里用的主机（host 或 host:端口） */
  host: string;
  /** 保存的连接：它的 id 和名字 */
  id?: string;
  name?: string;
  /** 在 ~/.ssh/config 里 */
  config: boolean;
  /** 有项目在这台主机上 */
  used: boolean;
  checked?: boolean;
  ok?: boolean;
  error?: string;
  detail?: string;
  home?: string;
  agents?: Partial<Record<AgentId, string>>;
}

export interface ProjectInfo {
  input: string;
  cwd: string;
  agentCwd: string;
  exists: boolean;
  isGit: boolean;
  branch?: string;
  /** 项目在 WSL 里或远程主机上 */
  env?: ProjectEnv;
  /** 项目不在 Windows 盘上时，Windows 版 agent 可能无法工作 */
  warnNotWindowsDrive: boolean;
  /** 能不能建独立副本：ok；not-git = 不是仓库；no-commit = 还没有提交；ssh = 远程项目；unc = Windows 上的 WSL 项目（暂不支持）。文件夹不在时没有 */
  worktree?: ProjectWorktreeSupport;
}

export type ProjectWorktreeSupport = 'ok' | 'not-git' | 'no-commit' | 'ssh' | 'unc';

/** 从 agent 软件的记录里找到的项目文件夹（导入用） */
export interface ProjectCandidate {
  /** 和 settings.projects 一样的写法（agentCwd） */
  path: string;
  name: string;
  /** 哪些软件用过：会话数、最后使用时间 */
  sources: { agent: AgentId; sessions?: number; lastUsed?: number }[];
  lastUsed?: number;
  exists: boolean;
  /** wsl = 文件夹在 WSL 发行版里 */
  kind: 'local' | 'wsl';
}

export interface AppState {
  agents: AgentInfo[];
  tasks: TaskSummary[];
  settings: Settings;
  /** other = 其他 Unix（BSD 等） */
  platform: 'windows' | 'wsl' | 'mac' | 'linux' | 'other';
  flows: Flow[];
  usage: Partial<Record<AgentId, AgentUsage>>;
  /** 已关联 Codex 应用项目的文件夹 */
  codexLinked: string[];
  /** 正在后台导入历史会话的项目（agentCwd）；没有时不带 */
  historyBusy?: string[];
  /**
   * 打包好的桌面版才有：更新检查的结果。latest = GitHub 上最新发布的版本；available = 比现在新的那个（和发布页）；
   * failed = 上次没问到（没网等）
   */
  updater?: { latest?: string; available?: { version: string; url: string }; checkedAt?: number; failed?: boolean };
}

// ---------- 插件 / 技能 / MCP ----------

export type ExtKind = 'plugin' | 'skill' | 'mcp';

export interface ExtItem {
  /** 唯一键：agent:kind:id */
  key: string;
  agent: AgentId;
  kind: ExtKind;
  id: string;
  name: string;
  description?: string;
  /** 来源：user / project / builtin / synced / remote / plugin:<名字> / marketplace:<名字> */
  source: string;
  /** null = 不知道或不适用 */
  enabled: boolean | null;
  canToggle: boolean;
  canRemove: boolean;
  /** 补充说明（例如 MCP 的启动方式），不含任何密钥 */
  detail?: string;
  path?: string;
}

export interface ExtList {
  items: ExtItem[];
  errors: { agent: AgentId; kind: ExtKind; message: string }[];
  loadedAt: number;
}

// ---------- 文件预览 ----------

export interface FileEntry {
  path: string;
  size: number;
  /** 修改时间（毫秒） */
  mtime?: number;
}

/** 一次运行里新建或改过的文件 */
export interface TouchedFile {
  path: string;
  size: number;
  status: 'new' | 'modified';
}

export interface FilePreview {
  path: string;
  /** pdf / office / sheet：内容不随这里返回，界面直接加载原始文件（office 先转成 PDF） */
  kind: 'text' | 'image' | 'pdf' | 'office' | 'sheet' | 'binary' | 'too-large';
  /** text：文件内容；image：data URL */
  content?: string;
  size: number;
  /** 修改时间（毫秒）：保存时用来判断文件是否被别人改过 */
  mtime?: number;
}

export type ServerEvent =
  | { type: 'state'; state: AppState }
  | { type: 'task'; task: Task }
  /** 某个仓库被 Git 视图改了（暂存、提交、推送……）：开着同一仓库的其他窗口 / 任务刷新 */
  | { type: 'git'; taskId: string; cwd: string }
  /** 导入历史会话的进度：每做完一个项目推一次，最后 finished = true */
  | { type: 'history'; job: HistoryJob };

// ---------- Git 视图 ----------

/** 提交说明附加要求的长度上限 */
export const GIT_AI_INSTRUCTIONS_MAX = 2000;

/** 文件的状态字母：? = 未跟踪，U = 冲突 */
export type GitFileCode = 'M' | 'A' | 'D' | 'R' | 'C' | 'T' | 'U' | '?';

/** 一个改动的文件。path 相对仓库根目录；改名时 orig 是原来的路径 */
export interface GitEntry {
  path: string;
  orig?: string;
  code: GitFileCode;
  /** 增删行数（未跟踪的文件不算，免得每个文件都读一遍） */
  add?: number;
  del?: number;
  binary?: boolean;
  /** 子模块：能暂存，但不提供丢弃 */
  sub?: boolean;
  /** 未跟踪的整个目录（嵌套的仓库）：不提供丢弃 */
  dir?: boolean;
}

/** 进行中的操作（用户在别处开始的合并、变基……）：只提供继续 / 放弃 */
export type GitOp = 'merge' | 'rebase' | 'cherry-pick' | 'revert';

export interface GitBranchState {
  /** null = 分离的 HEAD */
  head: string | null;
  /** null = 还没有提交 */
  oid: string | null;
  upstream?: string;
  ahead: number;
  behind: number;
}

export interface GitStatus {
  isGit: true;
  /** 仓库根目录（git 看到的路径，只用来显示） */
  top: string;
  /** 项目在仓库里的子目录（以 / 结尾；在根目录时为空） */
  prefix: string;
  branch: GitBranchState;
  staged: GitEntry[];
  unstaged: GitEntry[];
  untracked: GitEntry[];
  conflicts: GitEntry[];
  /** 改动太多时只列前 1000 个 */
  truncated: boolean;
  total: number;
  op?: GitOp;
  /** 有远程仓库（没有上游时“发布分支”要用） */
  hasRemote: boolean;
  /** HEAD 已经在上游里：修改上一次提交要先确认 */
  headPushed: boolean;
  /** 能撤销上一次提交（有父提交、还没推送） */
  canUndo: boolean;
  /** 有任务在这个项目里跑（或并行分支等着挑选）：拉取、丢弃、切分支要等 */
  busy: boolean;
}

export type GitStatusResult = GitStatus | { isGit: false };

export interface GitCommit {
  sha: string;
  short: string;
  author: string;
  /** 毫秒 */
  at: number;
  subject: string;
  /** 分支、标签等（%D） */
  refs: string[];
}

export interface GitStash {
  /** stash@{n} */
  ref: string;
  /** 提交 id：取回 / 删掉时一起传回，编号移动了就拒绝 */
  oid: string;
  /** 毫秒 */
  at: number;
  subject: string;
}

/** Git 视图的错误码（接口返回 400 { error, detail? }；ssh-* 原样传出） */
export type GitErrorCode =
  | 'git-missing' | 'not-git' | 'git-locked' | 'git-timeout' | 'identity-unset' | 'nothing-to-commit' | 'sign-failed' | 'commit-failed'
  | 'git-conflicts' | 'push-rejected' | 'push-declined' | 'pull-diverged' | 'local-changes' | 'no-upstream' | 'auth-failed' | 'network'
  | 'task-running' | 'git-stale' | 'bad-path' | 'bad-branch' | 'git-op-in-progress' | 'git-detached' | 'git-failed'
  | 'amend-pushed' | 'no-remote' | 'empty-message' | 'undo-unavailable' | 'nothing-staged' | 'ai-off' | 'ai-empty' | 'too-large' | 'bad-request'
  | 'push-mismatch' | 'folder-missing'
  // 独立副本
  | 'worktree-branch-locked' | 'branch-in-worktree' | 'worktree-missing' | 'worktree-unsupported' | 'worktree-carry-failed' | 'worktree-failed'
  | 'worktree-running' | 'worktree-duplicate' | 'undo-changed' | 'nothing-to-undo'
  | 'undo-failed' | 'undo-bad-name' | 'worktree-base-commit' | 'worktree-reverts-carried'
  // 起点、脚本：bad-base = 选的起点不是这个仓库里的提交；no-scripts = 没有 setup 脚本；setup-running = setup 正在跑；
  // scripts-changed = 允许时看到的脚本和现在记着的不一样（界面刷新后再让用户确认）
  | 'worktree-bad-base' | 'worktree-no-scripts' | 'worktree-setup-running' | 'worktree-scripts-changed';
