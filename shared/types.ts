// 服务端与界面共用的数据结构

export type AgentId = 'cc' | 'cx' | 'ag';
export const AGENT_IDS: AgentId[] = ['cc', 'cx', 'ag'];
export const AGENT_NAMES: Record<AgentId, string> = { cc: 'Claude Code', cx: 'Codex', ag: 'Antigravity' };
export const AGENT_SHORT: Record<AgentId, string> = { cc: 'CC', cx: 'CX', ag: 'AG' };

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
}

export interface ToolStep {
  name: string;
  detail: string;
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

export type MessageStatus = 'running' | 'done' | 'error' | 'stopped';

/** 执行时的授权档位，对应 Codex 的“每次询问 / 帮我判断 / 完全访问” */
export type PermissionMode = 'ask' | 'auto' | 'full';

export type ApprovalDecision = 'accept' | 'acceptForSession' | 'decline';

export interface ApprovalRequest {
  id: string;
  kind: 'command' | 'edit';
  detail: string;
  reason?: string;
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

export interface AgentMessage {
  kind: 'agent';
  id: string;
  at: number;
  agent: AgentId;
  /** plan = 只读做计划；exec = 可写执行；review = 只读审查；answer = 只读回答（并行对比） */
  role: 'plan' | 'exec' | 'review' | 'answer';
  /** 加速模式 */
  fast?: boolean;
  /** 回复末尾向用户提的问题 */
  question?: AgentQuestion;
  /** agent 建议的下一步（输入框里按 Tab 填入） */
  suggestion?: string;
  usage?: RunUsage;
  /** 属于流程的第几步（从 0 开始） */
  step?: number;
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
  review?: { verdict: 'pass' | 'changes' | 'unparsed'; items: ReviewItem[]; summary?: string };
  /** 属于哪一组并行对比 */
  compareId?: string;
  /** 这次用的模型和思考强度（为空 = 软件默认） */
  model?: string;
  effort?: string;
  /** 运行中 agent 发来的授权请求（目前只有 Codex 会发） */
  approvals?: ApprovalRequest[];
}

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
}

export type Message = UserMessage | AgentMessage | NoteMessage | CompareMessage | FlowMessage;

// ---------- 流程：谁先做什么、谁审查、是否循环 ----------

export type StepRole = 'plan' | 'work' | 'review';
export const STEP_ROLES: StepRole[] = ['plan', 'work', 'review'];

export interface FlowNode {
  id: string;
  agent: AgentId;
  /** 空字符串 = 用设置里的默认值 */
  model: string;
  effort: string;
  fast: boolean;
  x: number;
  y: number;
  /** 不在任何框里时的角色 */
  role?: StepRole;
}

/** 画布上的框：框里的模型都承担这个角色 */
export interface FlowFrame {
  id: string;
  role: StepRole;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface FlowEdge {
  id: string;
  from: string;
  to: string;
}

export interface Flow {
  id: string;
  name: string;
  nodes: FlowNode[];
  frames: FlowFrame[];
  edges: FlowEdge[];
  /** 审查不通过时最多回到前面重做几次 */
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
  /** 审查不通过时回到哪一步（步骤下标） */
  loopTo?: number;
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
  paused?: { messageId: string; steps: FlowStep[]; index: number; text: string; maxLoops: number; loops: number };
}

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
}

/** 某个 agent 的模型和思考强度；空字符串 = 用该软件自己的默认设置 */
export interface ModelChoice {
  model: string;
  effort: string;
  /** 加速模式 */
  fast?: boolean;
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
  /** 读取失败时的说明 */
  error?: string;
}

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
  /** 保存的 SSH 连接（名字、主机、端口、密钥） */
  sshConnections?: SshConnection[];
}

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
}

export interface AppState {
  agents: AgentInfo[];
  tasks: TaskSummary[];
  settings: Settings;
  platform: 'windows' | 'wsl' | 'mac' | 'other';
  flows: Flow[];
  usage: Record<AgentId, AgentUsage>;
  /** 已关联 Codex 应用项目的文件夹 */
  codexLinked: string[];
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
  | { type: 'task'; task: Task };
