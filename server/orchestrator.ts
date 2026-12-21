// 任务编排：执行 → 自动交给另一个 agent 审查 → 逐条交回修复；以及并行对比和互相审查。
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, rmdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, posix, resolve } from 'node:path';
import type {
  AcpAuthMethodInfo, AgentId, AgentInfo, AgentLimits, CustomAgent, Annotation, AgentMessage, Attachment, AppState, ApprovalDecision, ApprovalRequest, ClaudeAuthInfo, CompareMessage, Flow, FlowMessage, FlowStep, LevelAction, Message,
  CodexLink, ModelCatalog, ProjectCandidate, ProjectEnv, ProjectInfo, SshConnection, SshHostInfo, WslAgentStatus, WslDistroInfo, WslEnv, ReviewItem, RunUsage, Settings, StepContext, Task, TaskSummary, UsageTotals, AgentNode, AgentNodeDetail,
  AgentTranscript, RunTrace, ProjectWorktreeSupport, TaskWorktree, WorktreeApplyResult, WorktreeInclude, WorktreeStatus,
  HistoryAgent, HistoryAgentResult, HistoryJob, HistoryProjectResult, PanelPin, ProjectFolderError,
} from '../shared/types.ts';
import { AGA_PLUGIN_IDS, HISTORY_AGENTS, HISTORY_CAP, PROJECT_FOLDERS_MAX, PROJECT_FOLDERS_PROJECTS_MAX, isRoundSummary, type AgaPluginId } from '../shared/types.ts';
import { draftPick, mergePick, resolvePick } from '../shared/agentPick.ts';
import { AGENT_ID_RE, AGENT_IDS, AGENT_NAMES, CUSTOM_AGENTS_MAX, MODEL_ID_OR_EMPTY_RE, MODEL_ID_RE, GIT_AI_INSTRUCTIONS_MAX, PENDING_LIST_MAX, WORKTREE_BY_PROJECT_MAX, ONBOARDING_MAX_STEP, PANEL_PINS_MAX, PANEL_PINS_PROJECTS_MAX, REVIEW_INSTRUCTIONS_MAX, SETTING_PATH_MAX, SHORTCUT_COMBO_RE, SHORTCUT_ID_RE, SHORTCUT_MAX, SIDE_TASKS_OPTIONS, isBuiltinAgent, modelOptionFor } from '../shared/types.ts';
import { TERMINAL_CURSOR_STYLES, TERMINAL_DOCKS, TERMINAL_FONT_FAMILY_MAX, TERMINAL_FONT_SIZE, TERMINAL_SCROLLBACK, TERMINAL_SHELL_PATH_MAX, TERMINAL_SHELL_SETTINGS, WSL_DISTRO_RE } from '../shared/types.ts';
import { CATALOG, DEFAULT_AGENTS, entryOf, isCatalogId, isUserAgentId, setUserAgents, type CliSpec } from '../shared/agents.ts';
import { MAX_LOOPS, compileFlow, dropFrameKinds, flowFromSteps, flowName, loopLimit, sanitizeFlow, simpleSteps, stagesOf, uniqueFlowName } from '../shared/flow.ts';
import { findKind, isSummaryStep, kindsFor, sanitizeKind, sanitizeRoleColors } from '../shared/roles.ts';
import {
  ADAPTERS, acpModeOf, agentLaunch, engineHome, locateCli, locateDesktopApp, launchCmd, nodeMissing, resolveCustomPath, resolveShim, runEngine,
  type RunHandle,
} from './engines.ts';
import { GitError, addWorktree, applyPatch, canIsolate, diffStat, fullDiff, gitInfo, gitInit, gitSource, hasHead, removeWorktree, snapshot, treeDiff, workingPatch } from './git.ts';
import { ATTACH_DIR, isImageFile, touchedFiles } from './files.ts';
import { headState, repoCtx, stagedForAi, withRepoLock } from './gitops.ts';
import { buildCommitPrompt, cleanCommitMessage } from '../shared/gitPrompt.ts';
import { cleanPin, pinId, pinsOf } from '../shared/panelPins.ts';
import { folderPathOk, foldersOf, pathInside as folderInside, samePath as sameFolder } from '../shared/projectFolders.ts';
import { inWorktree, runDirs } from './projectFolders.ts';
import { attachmentCopy, makeProjectDir, projectFiles, projectGitignore, projectIsDir, removeProjectFile, saveProjectAttachment } from './projfs.ts';
import { gitignoreSet } from '../shared/gitignore.ts';
import { expandHome, parseSshUri, setSshConnections, validSshHost, sshAgents, sshCheck, sshConfigHosts, sshProbe, sshTarget, sshUri, type SshAgents } from './ssh.ts';
import { agyModelId, CLI_MODEL_READERS, forgetModels, modelCatalog } from './models.ts';
import { checkCwdOk, isDir, isOnWindowsDrive, isPosixNative, openExternal, openTerminal, openTerminalScript, platform, psQuote, toAgentPath, toLocalPath, which, winHome, windowsSideCwd, worktreeRoot } from './platform.ts';
import { claudeAuthProbe, type ClaudeAuthProbe } from './claudeAuth.ts';
import { acpAuthenticate, acpProbe, agentDirFor, probeDir, redact, windowsProgramUnderWsl, type AcpInit, type AcpProbe } from './acp.ts';
import { cleanCustomAgent, displayCommand, locateUserCommand, newUserAgentId, TERMINAL_ENV_DROP_RE, TOMBSTONES_MAX, type CustomAgentInput } from './customAgents.ts';
import { probe } from './probes.ts';
import { agSignInState, bwrapInstall, LOGIN_ARGS, parseStatus, signInCommand, statusScript, type SignInCommand, type SignInState } from './agSignIn.ts';
import {
  adoptPrompt, annotationsPrompt, attachmentsPrompt, answerPrompt, collabNote, crossReviewPrompt, fixPrompt, flowParsePrompt, parseFlowJson, parseQuestion, parseReview, pickPrompt, planPrompt,
  nextNote, parseNext, parseTitle, planNote, PROBE_PROMPT, titleNote, questionNote, reviewNotes, reviewPrompt, reviewRequestPrompt, reviewTextPrompt, revisePlanPrompt, workFromPlanPrompt, worktreeNote, foldersNote,
  summaryPrompt, type SummaryStep, earlierConversationPrompt, type EarlierItem,
} from './prompts.ts';
import { FORGOTTEN_MAX, dataDir, dataSource, defaultDataDir, dropHistory, emptyUsage, isWorkBuddyAppEngine, load, loadHistory, save, saveHistory, stateLoad, type Persisted } from './store.ts';
import { readPointer, samePath } from './datahome.ts';
import { AgentMapFold, markLost } from './agentmap.ts';
import type { ReplayDeps } from './devReplay.ts';
import { pruneAgentMaps, readAgentMap, removeAgentMaps, saveAgentMap } from './agentmap-store.ts';
import { readAgChild, readAgChildEnv, readTranscript, runEnvScript, type ScriptRunner } from './transcript.ts';
import { agEnricher } from './agEnrich.ts';
import { consumeCodexReset, readLimits } from './usage.ts';
import { parseWslUnc, wslAgents, wslBash, wslDistros, wslEnvOf, wslSelf, type WslAgents } from './wsl.ts';
import {
  aheadOf, agaBranchOf, appliedAfterUndo, applyToProject, createTaskWorktree, isAgaBranchFor, isUnder, keepTrees, listWorktrees, parseLockReason, removeTaskWorktree, resolveInstance, snapshotWorktree,
  stageLeftovers, undoApply, worktreeCounts, worktreeRootFor, writeRelativeGitdir, type RemovalJob, type RootCtx, type WorktreeCounts,
} from './worktree.ts';
import { copyIncluded, killAllScripts, readWorktreeScripts, runCommands, scriptEnvFor, scriptModeFor, type RunResult, type ScriptsRead } from './worktreeScripts.ts';
import { codexProjects, ensureAgyProject, ensureCodexProject, findCodexProject, moveCodexThreads, openCodexApp, type CodexProject } from './app-projects.ts';
import { Budget, hasSqlite, readCopilot, readCursor, readGeminiCli, readOpenCode, scanAgentProjects, withSqlite, type ScanOptions } from './project-import.ts';
import { HISTORY_CONVERT, LISTERS, historyMessages, sameProject, type HistCand, type SqlQuery } from './history.ts';

/** 一步跑完后留给下一步的上下文 */
type StepOutput = StepContext;

/** 并行执行的一个分支：在自己的工作副本里运行，等审查者挑选 */
interface Branch { agent: AgentId; nodeId: string; message: AgentMessage; dir?: string; base?: string; patch: Buffer; ok: boolean }

/** 一组并行步骤之后，下一步怎么走 */
type StepResult = 'next' | 'jump' | 'halt';

/** 允许过的副本脚本：每个仓库最多记这么多个哈希、最多这么多个仓库（先进先出） */
const WORKTREE_TRUST_HASHES = 20;
const WORKTREE_TRUST_REPOS = 200;
/** setup 的输出最多隔多久推一次 */
const SETUP_LOG_EVERY_MS = 1000;

/** 设置项目的额外文件夹失败：code 见 ProjectFolderError（bad-request = 请求体不对）；folder = 出错的那一项（原样） */
export class ProjectFolderErr extends Error {
  constructor(readonly code: ProjectFolderError | 'bad-request', readonly folder?: string) { super(code); }
}

/**
 * 项目所在仓库的根目录（本机路径）：项目文件夹去掉 sub（rev-parse --show-prefix）那几级。不用 git 给的路径：这里要和项目路径同一种写法。
 * 项目就是仓库根目录时原样用；在子文件夹里时从项目文件夹的真实路径往上走（git 的 prefix 是按真实路径算的，
 * 项目路径是指进仓库子文件夹的符号链接时，按字面往上走会走到仓库外面）。取不到真实路径（文件夹不在了）时按字面走
 */
export function repoTopLocal(cwd: string, sub: string): string {
  const n = sub.split('/').filter(Boolean).length;
  if (!n) return resolve(cwd);
  let base = cwd;
  try { base = realpathSync(cwd); } catch { /* 按字面 */ }
  return resolve(base, ...Array<string>(n).fill('..'));
}

/** 本机文件夹的真实路径（符号链接、联接点、Windows 的别名都解开）；取不到时 null */
function realDir(p: string): string | null {
  try { return realpathSync.native(p); } catch { return null; }
}

/** 允许过的脚本的键：仓库根目录；Windows 盘上的路径（C:\…、/mnt/c/…）不分大小写 */
export function trustKeyOf(top: string): string {
  const k = top.replace(/(.)[\\/]+$/, '$1');
  return /^([A-Za-z]:|\/mnt\/[a-z](\/|$))/i.test(k) ? k.toLowerCase() : k;
}

/** 流程运行到哪了（暂停后用来继续） */
interface FlowRun {
  steps: FlowStep[];
  index: number;
  text: string;
  /** 没单独设次数的循环最多回去几次 */
  maxLoops: number;
  /** 一共回去了几次（所有循环加起来） */
  loops: number;
  /** 每条循环回去了几次（键 = 审查那一步的下标）；上限是那一步的 loopMax ?? maxLoops */
  loopCounts?: Record<number, number>;
  fix: { items: ReviewItem[]; reviewer: AgentId; summary?: string } | null;
  plan: StepOutput | null;
  last: StepOutput | null;
  notes: string;
  /** 回答问题时用这段话代替这一步原本的任务 */
  answer?: string;
  /** 并行执行、还没挑选的分支 */
  branches?: Branch[];
  /** 并行分支里被选中的那个：循环回那一组时只让它修 */
  winner?: { stage: number; nodeId: string; agent: AgentId };
  /** 审查等级触发“问我”时：用户选重做 / 继续 / 停下 */
  decide?: { loopTo: number | null; next: number; keys: LevelAction[]; fix: FlowRun['fix']; from?: number };
  /** 这次运行的 id：写进每条消息；有流程概览时就是概览消息的 id */
  flowId?: string;
  /** 用户停下后点了“继续”：这一步在原会话里接着做（审查重新审一次） */
  interrupted?: boolean;
  /** 继续停下的运行：停在按顺序做的一组中间时，跳过前面已经做完的 */
  resumeAt?: boolean;
}

const id = () => randomUUID().slice(0, 8);
/** 打开导入的任务时最多等历史消息准备好多久（再久就先返回，好了推 task 事件） */
export const OPEN_WAIT_MS = 300;
/** 同一次导入里同一个文件的同一条查询只跑一次（几个项目共用读到的会话表） */
const memoSql = (sql: SqlQuery | null): SqlQuery | null => {
  if (!sql) return null;
  const seen = new Map<string, Promise<any[] | null>>();
  return (file, q) => {
    const k = `${file}\0${q}`;
    let p = seen.get(k);
    if (!p) { p = sql(file, q); seen.set(k, p); }
    return p;
  };
};

/** 起草提交说明最多等这么久 */
const COMMIT_MESSAGE_TIMEOUT = 90000;
/** 让 AI 画流程最多等这么久 */
const DRAFT_FLOW_TIMEOUT = 120000;
/** 本机运行的 Antigravity：运行中隔多久读一次子 agent 自己的记录（毫秒） */
const AG_POLL_MS = 2000;

/**
 * 存下的循环计数换回运行里用的。旧数据只有总数：每个审查步骤都按已经回去了这么多次算
 * （和以前所有循环共用一个上限一样严，不会多跑）。
 */
function savedCounts(steps: FlowStep[], loops: number, counts?: Record<number, number>): Record<number, number> {
  if (counts && typeof counts === 'object') return { ...counts };
  const out: Record<number, number> = {};
  if (loops > 0) steps.forEach((s, i) => { if (s.loopTo != null || s.role === 'review') out[i] = loops; });
  return out;
}

/** 可替换的依赖：测试时换成假的引擎 */
export interface OrchestratorDeps {
  run?: typeof runEngine;
  /** 数据目录上次是从哪搬来的（实例 id、旧副本根目录用）；不传时读 location.json（AGA_HOME 时没有） */
  movedFrom?: string | null;
  /** agent 地图读子 agent 完整记录：本机引擎的数据目录、在 WSL / SSH 里跑读文件的脚本（测试里换成假的） */
  transcript?: { home?: (agent: AgentId, exe?: string) => string | undefined; run?: ScriptRunner };
  locate?: (agent: AgentId) => string | null;
  /** Antigravity 登录了没有（运行前问一句）；给了假的引擎（run）而没给这个时不问 */
  agStatus?: (exe: string, env?: ProjectEnv | null, cwd?: string) => Promise<SignInState>;
  /** 命令要用 Node.js 运行、却找不到 node（测试里可以换掉） */
  nodeMissing?: (path: string) => boolean;
  /** 是否把项目同步到三个软件里（测试时关掉，免得在真实的软件里建项目） */
  syncApps?: boolean;
  /** Codex 的项目列表和移动会话（测试时换成假的） */
  codex?: { list: () => Promise<CodexProject[]>; move: (threadIds: string[], projectId: string) => Promise<number> };
  /** 判断项目是否在 WSL 里、找发行版里的 agent（测试时默认不当作 WSL 项目） */
  wsl?: { envOf: (local: string, agentCwd: string) => WslEnv | null; agents: (distro: string, refresh?: boolean) => Promise<WslAgents>; bash?: (distro: string, script: string, timeoutMs?: number) => Promise<string>; distros?: () => Promise<string[]> };
  /** 远程主机上的 agent（测试时换成假的） */
  ssh?: { agents: (host: string, refresh?: boolean) => Promise<SshAgents> };
  /**
   * WSL 项目里，发行版里没装的命令行 agent（WorkBuddy 等）退回用 Windows 版，在 \\wsl.localhost\… 路径上运行。
   * 默认 Windows 和 WSL 上开着（测试里可以换掉）
   */
  windowsCliOnWsl?: boolean;
  /** 读模型列表（测试时换成假的，免得启动真的命令行） */
  modelCatalog?: typeof modelCatalog;
  /** 画流程最多等多久（毫秒；测试时改短） */
  draftTimeout?: number;
  /**
   * Claude Code 会拿到哪些和登录有关的变量（只看有没有；测试时换成假的）。
   * 函数 = 固定的结果；对象 = 按 Claude Code 的位置看（WSL 上的 Windows 版 claude.exe 看 Windows 那边），检测 agent 时 refresh
   */
  claudeAuth?: (() => ClaudeAuthInfo) | ClaudeAuthProbe;
  /** 开发用（AGA_DEV_REPLAY）：任务里 Claude Code 或 Codex（看录音的格式）的步骤按录下的输出回放，别的照常（见 devReplay.ts） */
  replay?: ReplayDeps;
  /**
   * 导入历史会话（测试里换成临时目录和假的 SQLite）：home = 这个项目用哪个数据目录（null = 不支持，例如远程项目）；
   * others = 别的数据目录（只数“在别处”的会话）；sql = 读 SQLite（null = 没有）；unsupported = 这个项目在别的 agent 里也有记录。
   * 换了引擎（测试）又没给时，不读本机真实的数据目录
   */
  history?: {
    home?: (agent: HistoryAgent, p: ProjectInfo) => string | null;
    others?: (agent: HistoryAgent, home: string) => string[];
    sql?: SqlQuery | null;
    unsupported?: (p: ProjectInfo, same: (raw: string) => boolean) => Promise<AgentId[]>;
    cap?: number;
  };
}

/** 各 agent 在一个用户目录下的数据目录 */
const histDir = (agent: HistoryAgent, home: string) => (agent === 'cc' ? join(home, '.claude') : agent === 'cx' ? join(home, '.codex') : join(home, '.gemini', 'antigravity-cli'));
const sameDir = (a: string, b: string) => (/^\/mnt\/[a-z]\//i.test(a) || process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);

/** 接手时之前的对话最多放多少字（新的在前）；一条用户消息、一条回复各最多多少字；剩下的篇幅不到 EARLIER_MIN 就不放 */
const EARLIER_MAX = 12000;
const EARLIER_USER_MAX = 1500;
const EARLIER_AGENT_MAX = 3000;
const EARLIER_MIN = 1000;
/**
 * 之前的对话能用多少字：Antigravity 和命令行 agent 的请求放在命令行上，超过 24000 字会从后面截掉，
 * 请求在最后，所以整个提示词（说明 + 之前的对话 + 请求）控制在 20000 字以内，请求本身不会被截
 */
const earlierBudget = (prompt: string, instructions?: string) => Math.max(0, Math.min(EARLIER_MAX, 20000 - 600 - prompt.length - (instructions?.length ?? 0)));
/** 原生 Linux 上用哪个包管理器（给出装 bubblewrap 的命令） */
const linuxPkg = () => ['apt-get', 'dnf', 'pacman', 'zypper', 'apk'].find((p) => which(p)) ?? undefined;
const clipText = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}\n[…]` : s);

export class Orchestrator extends EventEmitter {
  private data: Persisted = load();
  private running = new Map<string, { taskId: string; agent: AgentId; handle: RunHandle }>();
  private paths: Record<AgentId, string | null> = { cc: null, cx: null, ag: null };
  private pendingTask = new Map<string, NodeJS.Timeout>();
  private approvals = new Map<string, { taskId: string; messageId: string; resolve: (d: ApprovalDecision) => void }>();
  private runFn: typeof runEngine;
  private syncApps: boolean;
  private locateFn: (agent: AgentId) => string | null;
  private replay: ReplayDeps | null;
  /** 用的是设置里指定的路径（不是自动找到的） */
  private customPaths: Partial<Record<AgentId, boolean>> = {};
  /** 命令行 agent 找到了，但它要用 Node.js 运行、本机找不到 node（见 nodeMissing）：不算能用 */
  private noNode: Partial<Record<AgentId, boolean>> = {};
  private nodeMissingFn: (path: string) => boolean;
  /** cc / cx / ag 上次确认引擎位置的时间（见 ensureEngine） */
  private builtinCheckedAt: Partial<Record<AgentId, number>> = {};
  /** 命令行 agent 正在用的引擎从哪来 */
  private sources: Partial<Record<AgentId, 'custom' | 'cli'>> = {};
  /** 上次 detect 时开着的 agent（路径变了时清掉检查结果用） */
  private detectedOn = new Set<AgentId>();
  private codexApi?: OrchestratorDeps['codex'];
  private wslApi: NonNullable<OrchestratorDeps['wsl']>;
  private sshApi: NonNullable<OrchestratorDeps['ssh']>;
  private windowsCliOnWsl: boolean;
  private draftTimeout: number;
  private modelCatalogFn: typeof modelCatalog;
  private claudeAuthApi: ClaudeAuthProbe;
  /** 用户 ACP agent 上次检查（握手）时报的：名字、版本、能力、登录方式 */
  private acpInfo: Partial<Record<AgentId, { init: AcpInit; at: number }>> = {};

  constructor(deps: OrchestratorDeps = {}) {
    super();
    this.runFn = deps.run ?? runEngine;
    this.transcriptDeps = { home: deps.transcript?.home ?? engineHome, run: deps.transcript?.run ?? runEnvScript };
    this.agStatus = deps.agStatus ?? (deps.run ? async () => 'unknown' : agSignInState);
    const h = deps.history;
    const fake = !!deps.run && !h;
    this.histDeps = {
      home: h?.home ?? (fake ? () => null : (agent, p) => this.historyHome(agent, p)),
      others: h?.others ?? (h || fake ? () => [] : (agent, home) => [...new Set([homedir(), winHome].filter((x): x is string => !!x))].map((x) => histDir(agent, x)).filter((d) => !sameDir(d, home) && existsSync(d))),
      sql: h && 'sql' in h ? h.sql ?? null : undefined,
      unsupported: h?.unsupported ?? (h || fake ? async () => [] : async (_p, same) => otherAgentsHere(same)),
      cap: h?.cap ?? HISTORY_CAP,
    };
    // 命令行 agent 也只通过这里找（测试里换掉后就不会碰到本机 PATH）
    // 用户的 ACP agent 总是按它自己写的命令找（不受 deps.locate 影响）
    setUserAgents(this.data.settings.customAgents);
    const locateBase = deps.locate ?? ((a: AgentId) => {
      if (isBuiltinAgent(a)) return ADAPTERS[a].locate();
      const c = this.custom(a);
      return c ? locateCli(c.commands) : null;
    });
    this.locateFn = (a) => {
      if (!isUserAgentId(a)) return locateBase(a);
      const d = this.user(a);
      return d ? locateUserCommand(d.command) : null;
    };
    // 回放时本机没装那个 agent 也能跑任务步骤
    if (deps.replay) { const base = this.locateFn; const ra = deps.replay.agent; this.locateFn = (a) => base(a) ?? (a === ra ? `/dev-replay/${ra}` : null); }
    this.replay = deps.replay ?? null;
    this.nodeMissingFn = deps.nodeMissing ?? nodeMissing;
    this.syncApps = deps.syncApps ?? !deps.run;
    this.codexApi = deps.codex;
    this.wslApi = deps.wsl ?? (deps.run ? { envOf: () => null, agents: async () => ({ paths: {}, at: 0 }) } : { envOf: wslEnvOf, agents: wslAgents });
    this.sshApi = deps.ssh ?? { agents: sshAgents };
    this.windowsCliOnWsl = deps.windowsCliOnWsl ?? (platform === 'windows' || platform === 'wsl');
    this.draftTimeout = deps.draftTimeout ?? DRAFT_FLOW_TIMEOUT;
    // 测试（换了引擎）时不从命令行读命令行 agent 的模型列表，免得启动本机真的 CodeBuddy
    this.modelCatalogFn = deps.modelCatalog ?? (deps.run ? (a, exe, refresh) => modelCatalog(a, exe, refresh, {} as typeof CLI_MODEL_READERS) : modelCatalog);
    const ca = deps.claudeAuth ?? (deps.run ? () => ({ source: 'login' as const }) : null);
    this.claudeAuthApi = typeof ca === 'function' ? { info: ca, refresh: () => {} }
      : ca ?? claudeAuthProbe({ platform, cwd: windowsSideCwd ?? '/mnt/c', onChange: () => this.emit('state', this.state()) });
    setSshConnections(this.data.settings.sshConnections ?? []);
    this.initInstance(deps.movedFrom !== undefined ? deps.movedFrom ?? undefined : dataSource === 'env' ? undefined : readPointer()?.movedFrom);
    // agent 地图的详细内容：没有消息用着的、太多的删掉
    pruneAgentMaps(new Set(this.data.tasks.flatMap((t) => t.messages.flatMap((m) => (m.kind === 'agent' && m.agents?.length ? [m.id] : [])))));
    // 旧版本的流程名是截断的任务描述：改成按步骤起的名字（短名字多半是用户自己起的，保留）
    let renamed = false;
    for (const f of this.data.flows) {
      // 旧流程里节点抄了框的分工：去掉（结果不变），之后改框的分工才带得到节点上
      f.nodes = dropFrameKinds(f.nodes, f.frames ?? []);
      if (f.autoName !== undefined) continue;
      const steps = compileFlow(f, this.data.settings.customRoles ?? []);
      if (f.name.length > 8 && steps.length) { f.name = flowName(steps, f.maxLoops, this.data.settings.lang, this.data.settings.customRoles ?? []); f.autoName = true; renamed = true; }
      else f.autoName = false;
    }
    // 旧版本自动起的名字是“Opus → Codex ↻2”这样的箭头串：按形状重新起一次（只做一次）
    if (this.data.flowNames !== 2) {
      if (this.data.flows.some((f) => f.autoName === true)) { this.renameAutoFlows(); renamed = true; }
      this.data.flowNames = 2;
    }
    if (renamed) save(this.data);
    this.detect();
  }

  // ---------- 状态 ----------

  /** 添加了的 agent（含暂时关掉的） */
  private allIds(): AgentId[] {
    return (this.data.settings.agents ?? DEFAULT_AGENTS).filter((a) => AGENT_ID_RE.test(a) && (isCatalogId(a) || !!this.user(a)));
  }

  /** 能用的 agent：关掉的不算 */
  private enabledIds(): AgentId[] {
    const off = new Set(this.data.settings.disabledAgents ?? []);
    return this.allIds().filter((a) => !off.has(a));
  }

  /** 命令行 agent 的参数（cc / cx / ag 没有） */
  private custom(agent: AgentId): CliSpec | undefined {
    return entryOf(agent)?.cli;
  }

  /** 有没有这个 agent：支持列表里的，或用户添加过的（删掉的也算：旧消息、旧流程还认得） */
  has(agent: unknown): agent is AgentId {
    return isCatalogId(agent) || (isUserAgentId(agent) && (this.data.settings.customAgents ?? []).some((a) => a.id === agent));
  }

  /** 还在的 agent：支持列表里的，或用户添加了、没删掉的（检查、读模型、登录这些接口用；删掉的回 404） */
  isLiveAgent(agent: unknown): agent is AgentId {
    return isCatalogId(agent) || (isUserAgentId(agent) && !!this.user(agent));
  }

  /** 用户自己添加的 ACP agent 的定义（删掉的不算） */
  private user(agent: AgentId): CustomAgent | undefined {
    if (!isUserAgentId(agent)) return undefined;
    const d = (this.data.settings.customAgents ?? []).find((a) => a.id === agent);
    return d && !d.removed ? d : undefined;
  }

  /** 用户 ACP agent 运行时的参数和环境变量（值只交给子进程） */
  private acpOpts(agent: AgentId): NonNullable<import('./engines.ts').RunOptions['acp']> {
    const d = this.user(agent)!;
    const env = this.data.agentEnv?.[agent] ?? {};
    return { args: [...d.args], ...(Object.keys(env).length ? { env: { ...env } } : {}), secrets: Object.values(env) };
  }

  /** 交给引擎的：命令行 agent 的参数（custom），或用户 ACP agent 的（acp），和本机的可执行文件 */
  private engineOpts(agent: AgentId): Pick<import('./engines.ts').RunOptions, 'custom' | 'acp' | 'exe'> {
    if (this.user(agent)) return { acp: this.acpOpts(agent), ...this.localExe(agent) };
    const c = this.custom(agent);
    return { ...(c ? { custom: c } : {}), ...this.localExe(agent) };
  }

  /** 支持列表：每个软件是否已添加、在本机找到的路径（用于设置里的“添加 agent”） */
  catalog(): { id: AgentId; added: boolean; path: string | null }[] {
    const added = new Set(this.allIds());
    return CATALOG.map((e) => {
      const p = (added.has(e.id) ? this.paths[e.id] : null) ?? this.locateFn(e.id);
      return { id: e.id, added: added.has(e.id), path: p ? toAgentPath(p) : null };
    });
  }

  /**
   * 重新找每个 agent 的引擎。路径变了的（前后都开着的）agent 之前的检查结果不再算数：
   * 设置里改了路径、装了别的版本，都一样
   */
  detect() {
    const on = new Set(this.enabledIds());
    const before = this.paths;
    const wasOn = this.detectedOn;
    this.detectedOn = on;
    this.paths = {};
    this.customPaths = {};
    this.sources = {};
    this.noNode = {};
    this.builtinCheckedAt = {};
    for (const a of this.allIds()) {
      if (isBuiltinAgent(a)) this.builtinCheckedAt[a] = Date.now();
      if (!on.has(a)) { this.paths[a] = null; continue; }
      // 关掉的 agent 就像没装一样；设置里指定了能用的路径就先用它（只管本机，WSL / SSH 各自找）
      const custom = isUserAgentId(a) ? null : resolveCustomPath(this.data.settings.agentPaths?.[a]);
      this.paths[a] = custom ?? this.locateFn(a);
      if (custom) this.customPaths[a] = true;
      if (this.paths[a] && entryOf(a)?.cli) this.sources[a] = custom ? 'custom' : 'cli';
      // npm 装的命令行（.cmd 包装、#!/usr/bin/env node 脚本）没有 node 跑不起来：例如以前一键安装时借用了桌面软件自带的 Node
      // 以前的检查结果不再算数（借用软件的 Node 时可能是就绪）：装好 Node.js 后是“未测试”
      if (this.paths[a] && entryOf(a)?.cli && !isUserAgentId(a) && this.nodeMissingFn(this.paths[a]!)) { this.noNode[a] = true; delete this.data.health[a]; }
    }
    for (const a of on) if (wasOn.has(a) && (before[a] ?? null) !== (this.paths[a] ?? null)) delete this.data.health[a];
    // WSL 上用 Windows 版 claude.exe 时：在后台重新看 Windows 那边的变量（只看有没有）
    if (on.has('cc')) this.claudeAuthApi.refresh(this.paths.cc ?? null);
  }

  /**
   * 用之前确认找到的引擎还在：不在了（卸载、换了位置）就重新找，不用记住的旧路径
   */
  private ensureEngine(agent: AgentId): void {
    if (isBuiltinAgent(agent)) {
      // cc / cx / ag：桌面应用更新后引擎可能换了位置（Codex 商店版每个版本一个包目录），旧的可能还留着、但不认新模型。
      // 设置里指定了路径的不管；其他的最多一分钟重新找一次，找到的不一样就重新检测
      if (this.customPaths[agent] || !this.detectedOn.has(agent)) return;
      const now = Date.now();
      if ((this.builtinCheckedAt[agent] ?? 0) + 60_000 > now) return;
      this.builtinCheckedAt[agent] = now;
      const p = this.paths[agent] ?? null;
      if ((p && !existsSync(p)) || this.locateFn(agent) !== p) this.detect();
      return;
    }
    const p = this.paths[agent];
    if (p && !existsSync(p)) this.detect();
  }

  /**
   * 本机运行时用哪个可执行文件：命令行 agent 一律用这里找到的；
   * cc / cx / ag 只有指定了路径时交给引擎，否则引擎自己找
   */
  private localExe(agent: AgentId): { exe: string } | {} {
    this.ensureEngine(agent);
    const p = this.paths[agent];
    return p && (this.customPaths[agent] || !isBuiltinAgent(agent)) ? { exe: p } : {};
  }

  /** 当前设置（不拼整个状态，给桌面外壳频繁读取用） */
  currentSettings(): Settings {
    return this.data.settings;
  }

  /** 正在运行的任务数（含流程两步之间的）：桌面应用退出前确认、防止休眠用 */
  runningTasks(): number {
    const ids = new Set([...this.running.values(), ...this.setupWaiting.values()].map((r) => r.taskId));
    for (const [taskId, n] of this.activeFlows) if (n > 0) ids.add(taskId);
    return ids.size;
  }

  agents(): AgentInfo[] {
    return this.enabledIds().map((a) => {
      const path = this.paths[a] ?? null;
      // 找不到 node：不管以前检查的结果（以前借用桌面软件的 Node 时可能是就绪），显示要先装 Node.js
      const h = path && this.noNode[a] ? { health: 'error' as const, detail: 'no-node', at: undefined } : this.data.health[a];
      return {
        id: a,
        name: AGENT_NAMES[a] ?? a,
        path: path ? toAgentPath(path) : null,
        health: !path ? 'missing' : h?.health ?? 'untested',
        healthDetail: h?.detail,
        checkedAt: h?.at,
        busy: [...this.running.values(), ...this.setupWaiting.values()].some((r) => r.agent === a),
        canOpenDesktop: a === 'cc' ? (platform === 'windows' || platform === 'wsl' || platform === 'mac') : a === 'ag' ? !!locateDesktopApp('ag') : false,
        ...(this.customPaths[a] ? { customPath: true } : {}),
        ...(this.sources[a] ? { source: this.sources[a] } : {}),
        ...(a === 'cc' ? { claudeAuth: this.claudeAuthApi.info(path) } : {}),
        // 原生 Linux 上的 Codex 用 bubblewrap 做沙盒：没装时 Codex 用自带的一份、每次运行提示一句
        ...(a === 'cx' && path && platform === 'linux' && !this.custom(a) && !which('bwrap') ? { bwrapInstall: bwrapInstall(linuxPkg()) } : {}),
        ...this.acpAgentInfo(a, path),
      };
    });
  }

  /** ACP 相关的：支持列表里的命令行用不用 ACP；用户 agent 自己报的名字、版本、登录方式 */
  private acpAgentInfo(agent: AgentId, path: string | null): Pick<AgentInfo, 'user' | 'acp' | 'auth'> {
    const d = this.user(agent);
    if (!d) return this.custom(agent)?.acp ? { acp: { mode: acpModeOf(path) } } : {};
    const info = this.acpInfo[agent]?.init;
    const ai = info?.agentInfo;
    return {
      user: true,
      acp: { mode: 'acp', ...(ai?.title || ai?.name ? { agent: ai.title ?? ai.name } : {}), ...(ai?.version ? { version: ai.version } : {}) },
      ...(info ? { auth: { methods: info.authMethods.map((m) => this.authMethodInfo(d, m)) } } : {}),
    };
  }

  private authMethodInfo(d: CustomAgent, m: AcpInit['authMethods'][number]): AcpAuthMethodInfo {
    const envNames = Object.keys(m.env ?? {}).filter((k) => !TERMINAL_ENV_DROP_RE.test(k));
    return {
      id: m.id, name: m.name, ...(m.description ? { description: m.description } : {}), type: m.type,
      ...(m.type === 'terminal' ? { command: displayCommand([d.command, ...d.args, ...(m.args ?? [])]), ...(envNames.length ? { envNames } : {}) } : {}),
    };
  }

  state(): AppState {
    return {
      agents: this.agents(),
      tasks: this.data.tasks.slice().sort((a, b) => b.updatedAt - a.updatedAt).map((t) => this.summary(t)),
      settings: this.data.settings,
      platform,
      flows: this.data.flows,
      usage: this.data.usage,
      codexLinked: Object.entries(this.data.appProjects).filter(([, v]) => v.cxLinked).map(([k]) => k),
      ...(this.histBusy.size ? { historyBusy: [...this.histBusy.keys()] } : {}),
      ...(this.updater ? { updater: this.updater } : {}),
    };
  }

  /** 打包好的桌面版：更新检查的结果（见 updates.ts）；null = 不检查（开发版、网页版、VS Code 插件） */
  private updater: NonNullable<AppState['updater']> | null = null;
  setUpdater(u: NonNullable<AppState['updater']>) {
    this.updater = u;
    this.emit('state', this.state());
  }

  task(taskId: string): Task | undefined {
    return this.data.tasks.find((t) => t.id === taskId);
  }

  private summary(t: Task): TaskSummary {
    const agentMsgs = t.messages.filter((m): m is AgentMessage => m.kind === 'agent');
    // 每轮结束后写总结的 agent 不算（侧栏不多出一个头像）
    const agents = [...new Set([...(t.imported ? [t.imported.agent] : []), ...agentMsgs.filter((m) => !isRoundSummary(m)).map((m) => m.agent)])];
    // 流程两步之间（以及最后一步之后写总结之前）没有 agent 在跑，但这次运行还没完：也算在跑，免得“完成”的通知中途就弹
    const running = agentMsgs.some((m) => m.status === 'running') || (this.activeFlows.get(t.id) ?? 0) > 0;
    const flow = t.messages.some((m) => m.kind === 'compare') ? 'compare' : agentMsgs.some((m) => m.role === 'review') ? 'review' : 'single';
    const asking = agentMsgs.some((m) => m.question && !m.question.answer);
    // 每轮结束后的总结不改状态（总结失败了也不算任务出错）。流程里做完的“总结”一步也不改：
    // 状态看这次运行里它前面的那一步（审查还剩几条问题照样显示）；总结一步失败时流程停下，算出错
    const real = agentMsgs.filter((m) => !isRoundSummary(m));
    let last = real.pop();
    if (last?.role === 'summary' && last.status === 'done') {
      const flowId = last.flowId;
      last = real.filter((m) => m.role !== 'summary' && m.flowId === flowId).pop() ?? last;
    }
    let statusKey = 'side.empty';
    let statusVars: Record<string, string> | undefined;
    if (running) statusKey = 'side.running';
    else if (asking) statusKey = 'side.question';
    else if (last?.status === 'error') statusKey = 'side.error';
    else if (last?.role === 'review' && last.review) {
      const open = last.review.items.filter((i) => i.state === 'open').length;
      if (last.review.verdict === 'pass' && !open) statusKey = 'side.passed';
      else { statusKey = 'side.reviewItems'; statusVars = { n: String(open) }; }
    } else if (flow === 'compare') statusKey = 'side.compare';
    else if (last) statusKey = 'side.done';
    // 导入的历史会话：在 AGA 里还没接着做过
    if (t.imported && !agentMsgs.some((m) => !m.hist)) { statusKey = 'side.imported'; statusVars = undefined; }
    const w = t.worktree;
    return {
      id: t.id, title: t.title, cwd: t.agentCwd, updatedAt: t.updatedAt, agents, running, statusKey, statusVars, flow, ...(t.pinned ? { pinned: true } : {}),
      ...(t.imported ? { imported: t.imported.agent } : {}),
      ...(w ? { worktree: {
        branch: w.branch, ...(w.missing ? { missing: true } : {}), ...(w.pending != null ? { pending: w.pending } : {}), ...(w.ahead != null ? { ahead: w.ahead } : {}),
        ...(w.outside ? { outside: w.outside } : {}), ...(w.embedded?.length ? { embedded: w.embedded.length } : {}),
        ...(w.setup ? { setup: w.setup.state } : {}),
      } } : {}),
    };
  }

  /** 存下并推送任务，不改 updatedAt（独立副本的计数、missing 之类：不是用户做了什么，侧栏的顺序不变） */
  private publish(t: Task) {
    save(this.data);
    const p = this.pendingTask.get(t.id);
    if (p) { clearTimeout(p); this.pendingTask.delete(t.id); }
    this.emit('task', t);
    this.emit('state', this.state());
  }

  private touch(t: Task, immediate = false) {
    t.updatedAt = Date.now();
    save(this.data);
    // 流式输出时合并推送，每个任务最多 10 次/秒
    if (immediate) {
      const p = this.pendingTask.get(t.id);
      if (p) { clearTimeout(p); this.pendingTask.delete(t.id); }
      this.emit('task', t);
      this.emit('state', this.state());
      return;
    }
    if (this.pendingTask.has(t.id)) return;
    this.pendingTask.set(t.id, setTimeout(() => {
      this.pendingTask.delete(t.id);
      this.emit('task', t);
    }, 100));
  }

  // ---------- 设置与项目 ----------

  enginePaths(): Record<AgentId, string | null> {
    return { ...this.paths };
  }

  models(agent: AgentId, refresh = false): Promise<ModelCatalog> {
    // 命令行 agent：有读法的（WorkBuddy）从命令行读；其他的没有模型列表，用它自己的默认模型（支持列表里写了的除外）
    const user = this.user(agent);
    if (!isBuiltinAgent(agent) && !this.custom(agent) && !user) return Promise.resolve({ agent, models: [], fast: false, error: 'missing' });
    this.ensureEngine(agent);
    if (this.noNode[agent]) return Promise.resolve({ agent, models: [], fast: false, error: 'no-node' });
    if (user) {
      const o = this.acpOpts(agent);
      return this.modelCatalogFn(agent, this.paths[agent] ?? null, refresh, undefined, undefined, { args: o.args, env: o.env, secrets: o.secrets });
    }
    return this.modelCatalogFn(agent, this.paths[agent] ?? null, refresh);
  }

  /** 在终端里打开 agent 的命令行，用来登录（Claude：输入 /login；Codex：codex login） */
  async openLogin(agent: AgentId, methodId?: string) {
    this.ensureEngine(agent);
    const exe = this.paths[agent];
    if (!exe) throw new Error('missing');
    if (this.noNode[agent]) throw new Error('no-node');
    if (this.user(agent)) return this.openUserLogin(agent, exe, methodId);
    const c = this.custom(agent);
    // 登录后重新读模型列表（没登录时读到的是“未登录”）
    forgetModels(agent);
    // npm 装的 .cmd 包装改成直接用 node 运行，否则会提示找不到 node 然后关掉
    // .ps1 换成旁边的 .cmd 再转换（直接打开 .ps1 会用记事本打开）
    const [cmd, pre] = /\.ps1$/i.test(exe) ? launchCmd(exe) : resolveShim(exe);
    const win = (x: string) => (x.startsWith('/') ? toAgentPath(x) : x);
    await openTerminal(win(cmd), [...pre.map(win), ...(c ? c.login : agent === 'cx' ? ['login'] : [])]);
  }

  /**
   * 在终端里运行 Claude Code 自己的 setup-token（登录在 Anthropic 自己的流程里完成，令牌只显示在那个窗口里）。
   * AGA 不读那个窗口的输出；用户自己把令牌设成 CLAUDE_CODE_OAUTH_TOKEN。窗口留着，让用户复制
   */
  async openClaudeSetupToken() {
    const exe = this.paths.cc;
    if (!exe) throw new Error('missing');
    const [cmd, pre] = /\.ps1$/i.test(exe) ? launchCmd(exe) : resolveShim(exe);
    const win = (x: string) => (x.startsWith('/') ? toAgentPath(x) : x);
    const winArgv = [win(cmd), ...pre.map(win), 'setup-token'];
    const shQ = (x: string) => `'${x.replace(/'/g, `'\\''`)}'`;
    const note = this.data.settings.lang === 'zh'
      ? 'AGA：要使用上面的令牌，请自己把它设成用户环境变量 CLAUDE_CODE_OAUTH_TOKEN，然后重启 AGA。AGA 不读这个窗口。令牌不要给别人看，设好后关掉这个窗口。'
      : 'AGA: to use the token shown above, set it yourself as the user environment variable CLAUDE_CODE_OAUTH_TOKEN, then restart AGA. AGA does not read this window. Keep the token private, then close this window.';
    const ps = [
      "$ErrorActionPreference = 'Continue'",
      "$Host.UI.RawUI.WindowTitle = 'AGA · claude setup-token'",
      `& ${winArgv.map(psQuote).join(' ')}`,
      `Write-Host ''; Write-Host ${psQuote(note)} -ForegroundColor Cyan`,
    ].join('\n');
    const sh = `${[cmd, ...pre, 'setup-token'].map(shQ).join(' ')}; printf '\\n%s\\n' ${shQ(note)}`;
    await openTerminalScript(ps, sh);
  }

  // ---------- 用户自己添加的 ACP agent ----------

  /** 加一个：存定义（环境变量的值另存在 agentEnv），加进 agent 列表 */
  createCustomAgent(input: CustomAgentInput): { id: AgentId } {
    const s = this.data.settings;
    const list = [...(s.customAgents ?? [])];
    if (list.filter((a) => !a.removed).length >= CUSTOM_AGENTS_MAX) throw new Error('too-many-agents');
    const { def, env } = cleanCustomAgent(input);
    const id = newUserAgentId(new Set(list.map((a) => a.id)));
    list.push({ id, ...def, at: Date.now() });
    s.customAgents = list;
    if (Object.keys(env).length) (this.data.agentEnv ??= {})[id] = env;
    s.agents = [...this.allIds(), id];
    this.customAgentsChanged();
    return { id };
  }

  /** 改一个：命令、参数、环境变量变了时之前的检查结果和模型列表不再算数 */
  updateCustomAgent(agent: AgentId, input: CustomAgentInput): void {
    const s = this.data.settings;
    const prev = this.user(agent);
    if (!prev) throw new Error('not-found');
    const prevEnv = this.data.agentEnv?.[agent] ?? {};
    const { def, env } = cleanCustomAgent(input, prev, prevEnv);
    const changed = def.command !== prev.command || JSON.stringify(def.args) !== JSON.stringify(prev.args) || JSON.stringify(env) !== JSON.stringify(prevEnv);
    s.customAgents = (s.customAgents ?? []).map((a) => (a.id === agent ? { id: agent, ...def, at: prev.at } : a));
    if (Object.keys(env).length) (this.data.agentEnv ??= {})[agent] = env;
    else if (this.data.agentEnv) delete this.data.agentEnv[agent];
    if (changed) {
      forgetModels(agent);
      delete this.data.health[agent];
      delete this.acpInfo[agent];
    }
    this.customAgentsChanged();
  }

  /** 删一个：从 agent 列表里去掉、忘掉环境变量的值；名字、颜色留着（旧消息还要显示） */
  removeCustomAgent(agent: AgentId): void {
    const s = this.data.settings;
    const d = this.user(agent);
    if (!d) throw new Error('not-found');
    const tomb: CustomAgent = { id: d.id, name: d.name, ...(d.short ? { short: d.short } : {}), ...(d.color ? { color: d.color } : {}), command: '', args: [], removed: true, at: d.at };
    let list = (s.customAgents ?? []).map((a) => (a.id === agent ? tomb : a));
    const tombs = list.filter((a) => a.removed);
    if (tombs.length > TOMBSTONES_MAX) { const drop = new Set(tombs.slice(0, tombs.length - TOMBSTONES_MAX).map((a) => a.id)); list = list.filter((a) => !drop.has(a.id)); }
    s.customAgents = list;
    if (this.data.agentEnv) delete this.data.agentEnv[agent];
    forgetModels(agent);
    delete this.data.health[agent];
    delete this.acpInfo[agent];
    setUserAgents(s.customAgents);
    // 从列表里去掉，并换掉用它的默认执行者、审查者（updateSettings 会保存、推送）
    this.updateSettings({ agents: (s.agents ?? DEFAULT_AGENTS).filter((a) => a !== agent) });
  }

  private customAgentsChanged() {
    setUserAgents(this.data.settings.customAgents);
    this.detect();
    save(this.data);
    this.emit('state', this.state());
  }

  /** 交给用户 ACP agent 的启动参数（检查、测试、登录用） */
  private userSpawn(exe: string, args: string[], env: Record<string, string>) {
    const cwd = probeDir(dataDir);
    return { exe, args, ...(Object.keys(env).length ? { env } : {}), secrets: Object.values(env), cwd, agentCwd: agentDirFor(exe, cwd) };
  }

  /** 能不能让 agent 用终端登录：启动的程序会重新解析参数（.bat / .cmd 没能换成 node）时不能（规范要求） */
  private terminalAuthOk(exe: string): boolean {
    const l = agentLaunch(exe);
    return !/\.(bat|cmd)$/i.test(l.cmd);
  }

  /**
   * “测试连接”：启动、握手、开一个会话（不发消息），返回 agent 的名字、版本、登录状态、模型。
   * 只给 id：测试存好的；给了 command 等：测试表单里的（没填值的环境变量用存好的）。存好的顺便记下检查结果
   */
  async testCustomAgent(input: CustomAgentInput & { id?: unknown }): Promise<Record<string, unknown>> {
    const id = typeof input?.id === 'string' && isUserAgentId(input.id) ? input.id : undefined;
    const prev = id ? this.user(id) : undefined;
    if (id && !prev) throw new Error('not-found');
    const draft = input.command !== undefined || input.args !== undefined || input.env !== undefined;
    const { def, env } = draft ? cleanCustomAgent(input, prev, id ? this.data.agentEnv?.[id] ?? {} : {}, true) : { def: prev!, env: this.data.agentEnv?.[id!] ?? {} };
    if (!def) throw new Error('bad-request');
    const exe = locateUserCommand(def.command);
    if (!exe) return { ok: false, error: 'not-found' };
    const r = await acpProbe(this.userSpawn(exe, def.args, env), { session: true, terminalAuth: this.terminalAuthOk(exe) });
    if (id && !draft) this.noteProbe(id, r);
    const temp: CustomAgent = { id: id ?? 'u-000000', name: def.name, command: def.command, args: def.args, at: 0 };
    return {
      ok: r.ok && r.auth !== 'required',
      ...(r.init?.agentInfo ? { agent: r.init.agentInfo } : {}),
      ...(r.init ? { protocolVersion: r.init.protocolVersion, caps: { resume: r.init.caps.resume, load: r.init.caps.loadSession, image: r.init.caps.image, systemPrompt: r.init.caps.systemPrompt } } : {}),
      auth: r.auth,
      authMethods: (r.init?.authMethods ?? []).map((m) => this.authMethodInfo(temp, m)),
      models: { labels: (r.models ?? []).slice(0, 20).map((m) => m.label), count: r.models?.length ?? 0 },
      ...(r.modes ? { modes: r.modes } : {}),
      ...(r.error ? { error: r.error } : {}),
      ...(r.detail ? { detail: redact(r.detail, Object.values(env)) } : {}),
    };
  }

  /** 记下用户 agent 的检查结果（连接状态、登录方式） */
  private noteProbe(agent: AgentId, r: AcpProbe) {
    if (r.init) this.acpInfo[agent] = { init: r.init, at: Date.now() };
    const detail = r.detail ? redact(r.detail, Object.values(this.data.agentEnv?.[agent] ?? {})) : undefined;
    this.data.health[agent] = r.ok && r.auth !== 'required'
      ? { health: 'ready', at: Date.now() }
      : r.auth === 'required' ? { health: 'logged-out', at: Date.now() }
      : { health: 'error', detail: [r.error, detail].filter(Boolean).join(': ').slice(0, 500), at: Date.now() };
    save(this.data);
    this.emit('state', this.state());
  }

  /** 用户 agent 用它自己的登录方式（type agent）登录：只在用户点了按钮时调用 */
  async authenticate(agent: AgentId, methodId: unknown): Promise<void> {
    const d = this.user(agent);
    if (!d) throw new Error('not-found');
    const m = this.acpInfo[agent]?.init.authMethods.find((x) => x.id === methodId);
    if (!m || m.type !== 'agent') throw new Error('no-such-method');
    this.ensureEngine(agent);
    const exe = this.paths[agent];
    if (!exe) throw new Error('missing');
    const env = this.data.agentEnv?.[agent] ?? {};
    await acpAuthenticate(this.userSpawn(exe, d.args, env), m.id);
    forgetModels(agent);
    await this.check(agent);
  }

  /** 用户 agent 的终端登录方式：在终端里运行它（参数逐个传，不经 shell 拼接）；界面先给用户看过这条命令 */
  private async openUserLogin(agent: AgentId, exe: string, methodId?: string) {
    const d = this.user(agent)!;
    const m = this.acpInfo[agent]?.init.authMethods.find((x) => x.id === methodId && x.type === 'terminal')
      ?? (methodId === undefined ? this.acpInfo[agent]?.init.authMethods.find((x) => x.type === 'terminal') : undefined);
    if (!m) throw new Error('no-terminal-login');
    if (!this.terminalAuthOk(exe)) throw new Error('no-terminal-login');
    forgetModels(agent);
    const [cmd, pre] = /\.ps1$/i.test(exe) ? launchCmd(exe) : resolveShim(exe);
    const win = (x: string) => (x.startsWith('/') && windowsProgramUnderWsl(cmd) ? toAgentPath(x) : x);
    // agent 要设的环境变量：影响程序查找、加载、信任的不传；用户自己设的照常带上
    const methodEnv = Object.fromEntries(Object.entries(m.env ?? {}).filter(([k]) => !TERMINAL_ENV_DROP_RE.test(k)));
    const env = { ...(this.data.agentEnv?.[agent] ?? {}), ...methodEnv };
    await openTerminal(win(cmd), [...pre.map(win), ...d.args, ...(m.args ?? [])], Object.keys(env).length ? { env } : {});
  }

  updateSettings(patch: Partial<Settings>) {
    // WorkBuddy 只用公开的命令行：指向桌面软件里引擎的路径说明原因（不悄悄丢掉，否则输入框又变回原样、看不出为什么）
    const wbPath = (patch.agentPaths as Record<string, unknown> | null | undefined)?.wb;
    if (typeof wbPath === 'string' && isWorkBuddyAppEngine(wbPath)) throw new Error('wb-app-engine');
    const s = this.data.settings;
    // 添加 / 删除 agent：先更新，后面的检查才认得新 id
    if (Array.isArray(patch.agents)) {
      // 支持列表里的，或用户添加了、还没删掉的（用户 agent 只经 /api/custom-agents 增删；patch.customAgents 不认）
      s.agents = [...new Set(patch.agents.filter((a) => typeof a === 'string' && AGENT_ID_RE.test(a) && (isCatalogId(a) || !!this.user(a))))];
      const ids = new Set(this.allIds());
      s.disabledAgents = (s.disabledAgents ?? []).filter((a) => ids.has(a));
    }
    if (Array.isArray(patch.disabledAgents)) {
      const ids = new Set(this.allIds());
      s.disabledAgents = [...new Set(patch.disabledAgents.filter((a) => typeof a === 'string' && ids.has(a)))];
    }
    if (Array.isArray(patch.agents) || Array.isArray(patch.disabledAgents)) {
      this.detect();
      // 停用了默认的执行者或审查者：换成还开着的
      const on = this.enabledIds();
      if (!on.includes(s.executor) && on.length) s.executor = on[0];
      if (s.reviewer && !on.includes(s.reviewer)) s.reviewer = on.find((a) => a !== s.executor) ?? null;
    }
    const known = new Set(this.allIds());
    if (patch.executor && known.has(patch.executor)) s.executor = patch.executor;
    if (patch.reviewer === null || (patch.reviewer && known.has(patch.reviewer))) s.reviewer = patch.reviewer;
    if (typeof patch.sideAgentIcons === 'boolean') s.sideAgentIcons = patch.sideAgentIcons;
    if (patch.agentRingSize === 'small' || patch.agentRingSize === 'medium' || patch.agentRingSize === 'large') s.agentRingSize = patch.agentRingSize;
    if (typeof patch.showTaskStatus === 'boolean') s.showTaskStatus = patch.showTaskStatus;
    if (patch.flowDock === 'top' || patch.flowDock === 'left') s.flowDock = patch.flowDock;
    if (patch.sendKey === 'enter' || patch.sendKey === 'mod-enter') s.sendKey = patch.sendKey;
    if (typeof patch.notify === 'boolean') s.notify = patch.notify;
    if (typeof patch.notifyHost === 'boolean') s.notifyHost = patch.notifyHost;
    if (typeof patch.designFirst === 'boolean') s.designFirst = patch.designFirst;
    if (patch.canvas && typeof patch.canvas === 'object') {
      const c = patch.canvas as Omit<NonNullable<Settings['canvas']>, 'draft' | 'commonModels'> & { draft?: unknown; commonModels?: string[] | null };
      const prev = s.canvas;
      s.canvas = {
        recommend: typeof c.recommend === 'boolean' ? c.recommend : s.canvas?.recommend ?? true,
        ...(Array.isArray(c.commonModels)
          ? { commonModels: c.commonModels.filter((x) => typeof x === 'string' && /^[\w-]{2,14}:[\w.:/@+-]{0,120}$/.test(x)).slice(0, 16) }
          : s.canvas?.commonModels ? { commonModels: s.canvas.commonModels } : {}),
        ...(c.edgeStyle === 'elbow' || c.edgeStyle === 'curve' ? { edgeStyle: c.edgeStyle } : s.canvas?.edgeStyle ? { edgeStyle: s.canvas.edgeStyle } : {}),
        ...(c.pillShape === 'pill' || c.pillShape === 'rounded' ? { pillShape: c.pillShape } : s.canvas?.pillShape ? { pillShape: s.canvas.pillShape } : {}),
      };
      // 画流程用的 agent 和模型：可以只传一部分；null = 恢复自动
      const prevDraft = prev?.draft;
      const draft = c.draft === null ? {} : c.draft && typeof c.draft === 'object' ? mergePick(prevDraft, c.draft, (a) => known.has(a)) : prevDraft ?? {};
      if (Object.keys(draft).length) s.canvas.draft = draft;
      if (c.commonModels === null) delete s.canvas.commonModels;
    }
    // 快捷键：只存改过的。整个是 null = 全部恢复默认；某个命令是 null = 这个恢复默认；空数组 = 不分配
    // 请求体可能不是对象（"x"、5）：in 会抛错，先判断
    if (patch && typeof patch === 'object' && Object.prototype.hasOwnProperty.call(patch, 'shortcuts')) {
      const v = (patch as { shortcuts?: unknown }).shortcuts;
      if (v === null) delete s.shortcuts;
      else if (v && typeof v === 'object' && !Array.isArray(v)) {
        const next: Record<string, string[]> = { ...(s.shortcuts ?? {}) };
        for (const [id, list] of Object.entries(v as Record<string, unknown>).slice(0, 100)) {
          if (!SHORTCUT_ID_RE.test(id)) continue;
          if (list === null) { delete next[id]; continue; }
          if (!Array.isArray(list) || list.length > SHORTCUT_MAX) continue;
          if (!list.every((x) => typeof x === 'string' && x.length <= 40 && SHORTCUT_COMBO_RE.test(x))) continue;
          next[id] = [...new Set(list as string[])];
        }
        const ids = Object.keys(next);
        if (!ids.length) delete s.shortcuts;
        else if (ids.length <= 100) s.shortcuts = next;
      }
    }
    // 角色颜色：null = 恢复默认；对象整个替换（不是对象的忽略）
    if (patch && typeof patch === 'object' && Object.prototype.hasOwnProperty.call(patch, 'roleColors')) {
      const v = (patch as { roleColors?: unknown }).roleColors;
      if (v === null || (v && typeof v === 'object' && !Array.isArray(v))) {
        const rc = sanitizeRoleColors(v);
        if (rc) s.roleColors = rc; else delete s.roleColors;
      }
    }
    let rename = false;
    if (Array.isArray(patch.customRoles)) {
      const before = JSON.stringify(s.customRoles ?? []);
      s.customRoles = patch.customRoles.map(sanitizeKind).filter((k): k is NonNullable<typeof k> => !!k).slice(0, 30);
      // 自定义类型改了名字、删了或换了基础角色：自动起的名字里有类型的名字，流程的形状也可能变了
      if (JSON.stringify(s.customRoles) !== before) rename = true;
    }
    if (typeof patch.autoReview === 'boolean') s.autoReview = patch.autoReview;
    if ((patch.lang === 'zh' || patch.lang === 'en') && patch.lang !== s.lang) {
      s.lang = patch.lang;
      // 换了语言：自动起名的流程跟着换成新语言的名字（用户自己起的不动）
      rename = true;
    }
    if (rename) this.renameAutoFlows();
    if (patch.permission === 'ask' || patch.permission === 'auto' || patch.permission === 'full') s.permission = patch.permission;
    if (patch.models && typeof patch.models === 'object') {
      for (const a of this.allIds()) {
        const c = patch.models[a];
        if (!c) continue;
        // 只接受普通的模型名，避免把奇怪的字符拼进命令行参数
        const clean = (v: unknown) => (typeof v === 'string' && MODEL_ID_OR_EMPTY_RE.test(v) ? v : '');
        s.models = { ...s.models, [a]: { model: clean(c.model), effort: clean(c.effort), ...(typeof c.fast === 'boolean' ? { fast: c.fast } : {}), ...(typeof c.ultracode === 'boolean' ? { ultracode: c.ultracode } : {}) } };
      }
    }
    const cleanList = (v: unknown) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && MODEL_ID_RE.test(x)).slice(0, 60) : null);
    for (const key of ['visibleModels', 'visibleEfforts'] as const) {
      const v = patch[key];
      if (!v || typeof v !== 'object') continue;
      for (const a of this.allIds()) {
        if (!(a in v)) continue;
        const list = cleanList(v[a]);
        const next = { ...s[key] };
        if (list) next[a] = list; else delete next[a];
        s[key] = next;
      }
    }
    if (typeof patch.routing === 'boolean') s.routing = patch.routing;
    if (typeof patch.codexLinkedProjects === 'boolean') s.codexLinkedProjects = patch.codexLinkedProjects;
    if (typeof patch.wslAgents === 'boolean') s.wslAgents = patch.wslAgents;
    if (typeof patch.updateCheck === 'boolean') s.updateCheck = patch.updateCheck;
    // 不再提示的版本：版本号的样子才收；空字符串 = 清掉
    if (typeof patch.updateSkip === 'string') {
      if (/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(patch.updateSkip)) s.updateSkip = patch.updateSkip;
      else if (!patch.updateSkip) delete s.updateSkip;
    }
    if (Number.isInteger(patch.maxLoops) && patch.maxLoops! >= 0 && patch.maxLoops! <= MAX_LOOPS) s.maxLoops = patch.maxLoops!;
    const prevPaths = JSON.stringify(s.agentPaths ?? {});
    applyMoreSettings(s, patch, known);
    // 改了命令行路径：重新找；路径变了的 agent 之前的检查结果不再算数
    if (JSON.stringify(s.agentPaths ?? {}) !== prevPaths) this.detect();
    save(this.data);
    this.emit('state', this.state());
  }

  async project(input: string): Promise<ProjectInfo> {
    // 远程项目：ssh://主机/路径，agent 用远程主机上的
    const ssh = parseSshUri(input);
    if (ssh) {
      const uri = sshUri(ssh.host, ssh.path);
      const exists = await projectIsDir(uri);
      const g = exists ? await gitInfo(uri) : { isGit: false };
      return { input, cwd: uri, agentCwd: uri, exists, isGit: g.isGit, branch: g.branch, env: { ...ssh, path: parseSshUri(uri)!.path }, warnNotWindowsDrive: false, ...(exists ? { worktree: 'ssh' as const } : {}) };
    }
    const cwd = toLocalPath(input);
    const exists = isDir(cwd);
    const g = exists ? await gitInfo(cwd) : { isGit: false };
    const agentCwd = toAgentPath(cwd);
    // WSL 里的项目：agent 用发行版里的 Linux 版（设置里可以关掉，回到 Windows 版）
    const env = this.data.settings.wslAgents === false ? null : this.wslApi.envOf(cwd, agentCwd);
    const worktree = exists ? await this.worktreeSupport(cwd, env ?? undefined, g.isGit) : undefined;
    return {
      input, cwd, agentCwd, exists, isGit: g.isGit, branch: g.branch,
      ...(env ? { env } : {}),
      warnNotWindowsDrive: !env && platform === 'wsl' && !isOnWindowsDrive(cwd),
      ...(worktree ? { worktree } : {}),
    };
  }

  // ---------- 独立副本（git worktree） ----------

  /** 这个 AGA 实例：锁住副本时写进原因（aga:<实例>:<任务>），清理时只管自己的。存在 state.json 里：数据目录搬走后不变 */
  private inst!: { id: string; dir: string };
  get instanceId(): string { return this.inst.id; }

  /** 实例 id 已经写进 state.json（没写时第一次锁副本之前先写下去：不然崩溃后下次启动换了 id，认不出自己锁的副本） */
  private instSaved = false;

  /**
   * 定下实例 id（见 resolveInstance）；刚从别处搬来、旧位置还有副本时把旧的副本根目录记下来（启动清理在那下面也找孤儿）。
   * 只改内存里的，不在这里保存：state.json 读不了时 AGA 用空的数据启动，这时一保存就把用户的文件盖掉了。下次正常保存时一起写下去
   */
  private initInstance(movedFrom: string | undefined) {
    const before = this.data.instance;
    this.inst = resolveInstance({ instance: before, dataDir, movedFrom, loaded: stateLoad.kind === 'file', same: samePath });
    this.instSaved = before?.id === this.inst.id && before?.dir === this.inst.dir;
    if (!this.instSaved) this.data.instance = { ...this.inst };
    if (movedFrom) {
      const old = join(movedFrom, 'worktrees');
      const list = this.data.worktreeRootsOld ?? [];
      let has = false;
      try { has = readdirSync(old).length > 0; } catch { /* 没有 */ }
      if (has && !samePath(old, join(dataDir, 'worktrees')) && !list.some((r) => samePath(r, old))) this.data.worktreeRootsOld = [...list, old].slice(-10);
    }
  }

  /** 锁副本之前：实例 id 还没写进 state.json 就马上写 */
  private persistInstance() {
    if (this.instSaved) return;
    save(this.data, true);
    this.instSaved = true;
  }

  /** 有没有任务的独立副本在这个文件夹下面（改数据位置的对话框里提一句） */
  hasWorktreesUnder(dir: string): boolean {
    return this.data.tasks.some((t) => !!t.worktree?.dir && isUnder(t.worktree.dir, dir));
  }

  /** 建过副本的项目文件夹 */
  worktreeRepoList(): string[] { return [...(this.data.worktreeRepos ?? [])]; }
  /** 以前的数据目录下还留着副本的根目录 */
  oldWorktreeRoots(): string[] { return [...(this.data.worktreeRootsOld ?? [])]; }

  /** 马上把状态写下去（改数据位置之前） */
  saveNow() { save(this.data, true); }
  /** 构造的时间：启动时的清理只删这之前就有的并行分支残留 */
  private bornAt = Date.now();
  /** 正在建副本的任务（启动时的清理不能把它们当孤儿） */
  private creating = new Set<string>();
  /** 正在删的副本（按任务） */
  private removing = new Set<string>();
  /** 删副本之前等任务的终端关掉（app.ts 设置） */
  terminalsGone: (taskId: string) => Promise<void> = async () => {};

  private async rootCtx(): Promise<RootCtx> {
    // 原生 Windows 经 wsl.exe 用 WSL 的 git 时，别的盘上的项目副本放在那个盘上（.git 才能写成相对路径）
    const wslGit = platform === 'windows' && (await gitSource()) === 'wsl';
    return { platform, winHome, dataDir, self: wslSelf, ...(wslGit ? { wslGit } : {}) };
  }

  /** 项目能不能建独立副本（ProjectInfo.worktree） */
  private async worktreeSupport(cwd: string, env: ProjectInfo['env'], isGit: boolean): Promise<ProjectWorktreeSupport> {
    if (!isGit) return 'not-git';
    if (!worktreeRootFor({ cwd, env }, await this.rootCtx()) || (platform === 'windows' && parseWslUnc(cwd))) return 'unc';
    return (await hasHead(cwd)) ? 'ok' : 'no-commit';
  }

  /**
   * 任务实际干活的地方：独立副本任务换成副本里对应的位置（项目是子目录时也是子目录），其他任务原样返回。
   * 只是一份浅拷贝（不存下来）；任务的 cwd / agentCwd / env 仍是项目本身（侧栏分组、Codex 项目等都按项目）
   */
  workView(t: Task): Task {
    const w = t.worktree;
    if (!w) return t;
    const sub = w.sub.replace(/[\\/]+$/, '');
    const cwd = sub ? join(w.dir, sub) : w.dir;
    const sep = w.agentDir.includes('\\') ? '\\' : '/';
    const agentCwd = sub ? `${w.agentDir.replace(/[\\/]+$/, '')}${sep}${sub.split('/').join(sep)}` : w.agentDir;
    const envRoot = w.envPath ?? w.dir;
    const env = t.env ? { ...t.env, path: sub ? posix.join(envRoot, sub) : envRoot } : undefined;
    return { ...t, cwd, agentCwd, ...(env ? { env } : {}) };
  }

  /** 任务实际干活的本机文件夹 */
  workDir(t: Task): string {
    return this.workView(t).cwd;
  }

  /**
   * 副本在不在：看 <副本>/.git（只看文件夹不够：往不在的副本里存附件之类会建出一个空文件夹，它不是仓库）。
   * 不在时记下 missing（回来了就清掉），状态变了就推送（不改 updatedAt）
   */
  private checkWorktree(t: Task): boolean {
    const w = t.worktree;
    if (!w) return true;
    const ok = existsSync(join(w.dir, '.git'));
    if (!ok !== !!w.missing) {
      if (ok) delete w.missing; else w.missing = true;
      this.publish(t);
    }
    if (ok && !this.gitdirChecked.has(t.id)) {
      // 以前建的副本（v1 在原生 Windows 上经 WSL 的 git 建的）.git 里是 /mnt/c/... 的绝对路径：改成相对的，每个任务只看一次。写不了（文件被占着）下次再试
      try {
        writeRelativeGitdir(w.dir);
        this.gitdirChecked.add(t.id);
      } catch (e) {
        console.error('[aga] worktree relative gitdir', (e as Error)?.message ?? e);
      }
    }
    return ok;
  }

  /** 已经看过 .git 要不要改成相对路径的任务 */
  private gitdirChecked = new Set<string>();

  /** 定时看一下独立副本在不在（磁盘连上后 missing 自己消失）；app.ts 启动时开 */
  watchWorktrees(ms = 30000) {
    const timer = setInterval(() => { for (const t of this.data.tasks) if (t.worktree) this.checkWorktree(t); }, ms);
    timer.unref?.();
    return () => clearInterval(timer);
  }

  /** 独立副本的文件夹在不在（Git 视图用；顺便更新 missing） */
  worktreeFolderOk(taskId: string): boolean {
    const t = this.task(taskId);
    return !!t && this.checkWorktree(t);
  }

  /** 把算好的计数记到任务上；变了返回 true */
  private storeCounts(w: TaskWorktree, c: WorktreeCounts): boolean {
    const emb = c.embedded.length ? c.embedded.slice(0, 20) : undefined;
    const changed = w.pending !== c.pending.length || w.ahead !== c.ahead || (w.outside ?? 0) !== c.outside || (w.embedded ?? []).join('\0') !== (emb ?? []).join('\0');
    w.pending = c.pending.length;
    w.ahead = c.ahead;
    if (c.outside) w.outside = c.outside; else delete w.outside;
    if (emb) w.embedded = emb; else delete w.embedded;
    return changed;
  }

  /** 运行、应用、Git 视图的写操作、编辑器保存之后：重新算未应用的文件数、分支上的提交数（侧栏、标题栏、删除确认用）。emit：变了就推送（不改 updatedAt） */
  private async refreshWorktreeCounts(t: Task, emit = false) {
    const w = t.worktree;
    if (!w || !existsSync(join(w.dir, '.git'))) return;
    try {
      if (this.storeCounts(w, await worktreeCounts(w)) && emit) this.publish(t);
    } catch (e) {
      console.error('[aga] worktree counts', (e as Error)?.message ?? e);
    }
  }

  /** 副本里的文件变了（Git 视图的写操作、编辑器保存）：重新算计数，变了就推送 */
  async worktreeTouched(taskId: string) {
    const t = this.task(taskId);
    if (t?.worktree && !this.isLive(t.id)) await this.refreshWorktreeCounts(t, true);
  }

  private worktreeTask(taskId: string): Task & { worktree: TaskWorktree } {
    const t = this.task(taskId);
    if (!t) throw new Error('task-not-found');
    if (!t.worktree) throw new GitError('bad-request', 'not a worktree task');
    if (!this.checkWorktree(t)) throw new GitError('worktree-missing');
    return t as Task & { worktree: TaskWorktree };
  }

  /** 正在进行的应用 / 撤销（按任务）：这时来的取状态等它做完、用它算好的状态，不另外算一遍 */
  private wtOps = new Map<string, Promise<{ status: WorktreeStatus }>>();
  /** 正在算的状态（按任务）：几个窗口同时开着面板时共用一次 */
  private wtStatusJobs = new Map<string, Promise<WorktreeStatus>>();

  /** 独立副本的状态（面板打开时取） */
  async worktreeStatus(taskId: string): Promise<WorktreeStatus> {
    this.worktreeTask(taskId);
    const op = this.wtOps.get(taskId);
    if (op) {
      const r = await op.catch(() => null);
      if (r) return r.status;
    }
    let job = this.wtStatusJobs.get(taskId);
    if (!job) {
      job = (async () => {
        const t = this.worktreeTask(taskId);
        const headJob = headState(t.cwd).catch(() => ({}));
        // setup 正在往副本里写文件（npm ci 之类）：add -A 碰上写到一半的文件会失败（short read），过一会儿再试一次
        const c = await worktreeCounts(t.worktree).catch(async (e) => {
          if (!this.setups.has(taskId) || !(e instanceof GitError) || e.message !== 'git-failed') throw e;
          await new Promise((r) => setTimeout(r, 300));
          return worktreeCounts(t.worktree);
        });
        return this.statusOf(t, c, await headJob);
      })();
      const mine = job;
      this.wtStatusJobs.set(taskId, mine);
      void mine.finally(() => { if (this.wtStatusJobs.get(taskId) === mine) this.wtStatusJobs.delete(taskId); }).catch(() => {});
    }
    return job;
  }

  /** 算好的计数、项目的分支和进行中的操作 → 面板要的状态（计数顺便记到任务上，变了就推送） */
  private statusOf(t: Task & { worktree: TaskWorktree }, c: WorktreeCounts, head: { branch?: string; op?: WorktreeStatus['projectOp'] }): WorktreeStatus {
    const w = t.worktree;
    if (this.storeCounts(w, c)) this.publish(t);
    return {
      exists: true, dir: w.dir, agentDir: w.agentDir, branch: w.branch, ...(w.baseBranch ? { baseBranch: w.baseBranch } : {}),
      forkCommit: w.forkCommit, baseCommit: w.baseCommit, carried: w.carried,
      pending: c.pending.slice(0, PENDING_LIST_MAX), pendingTotal: c.pending.length, ahead: c.ahead,
      outside: c.outside, sub: w.sub, embedded: c.embedded.slice(0, 20),
      ...(w.applied ? { applied: { at: w.applied.at, files: w.applied.files, ...(w.applied.conflicts?.length ? { conflicts: w.applied.conflicts } : {}) } } : {}),
      canUndo: !!w.applied?.undo,
      busy: this.busyIn(this.workDir(t)), projectBusy: this.busyIn(t.cwd),
      ...(head.branch ? { projectBranch: head.branch } : {}),
      ...(head.op ? { projectOp: head.op } : {}),
      ...(w.baseRef ? { baseRef: w.baseRef } : {}),
      ...(w.scripts ? { scripts: { setup: w.scripts.setup, teardown: w.scripts.teardown, hash: w.scripts.hash } } : {}),
      trusted: this.scriptsTrusted(t),
      ...(w.setup ? { setup: w.setup } : {}),
      ...(w.included ? { included: w.included } : {}),
    };
  }

  /**
   * 应用 / 撤销之前：副本里的任务、项目里的任务都没在跑（马上看），项目里没有进行中的合并 / 变基（git，和后面的准备同时做）。
   * 返回项目的分支和进行中的操作（之后的状态直接用）和 gate（有进行中的操作时失败）
   */
  private guardApply(t: Task) {
    if (this.busyIn(this.workDir(t))) throw new GitError('worktree-running');
    if (this.busyIn(t.cwd)) throw new GitError('task-running');
    const head = headState(t.cwd);
    const gate = head.then((h) => { if (h.op) throw new GitError('git-op-in-progress'); return h; });
    head.catch(() => {});
    gate.catch(() => {});
    return { head, gate };
  }

  private async projectLock<T>(t: Task, fn: () => Promise<T>): Promise<T> {
    const ctx = await repoCtx(t.cwd);
    if (!ctx) throw new GitError('not-git');
    return withRepoLock(ctx.key, fn);
  }

  /** 应用 / 撤销进行中记下来（取状态的等它） */
  private trackWtOp<T extends { status: WorktreeStatus }>(taskId: string, job: Promise<T>): Promise<T> {
    this.wtOps.set(taskId, job);
    void job.finally(() => { if (this.wtOps.get(taskId) === job) this.wtOps.delete(taskId); }).catch(() => {});
    return job;
  }

  /**
   * 把副本里还没应用的改动应用到项目文件夹（未提交的改动；用户暂存的内容不动）。
   * 之后的计数、状态用应用时已经知道的（副本的树、项目的分支），不再从头算
   */
  async applyWorktree(taskId: string, force = false): Promise<{ result: WorktreeApplyResult; status: WorktreeStatus }> {
    const t = this.worktreeTask(taskId);
    return this.trackWtOp(taskId, (async () => {
      const { result, counts, head } = await this.projectLock(t, async () => {
        const g = this.guardApply(t);
        const w = t.worktree;
        const ahead = aheadOf(w.dir, w);
        ahead.catch(() => {});
        const r = await applyToProject(t.cwd, w, { force, gate: g.gate });
        if (r.applied) {
          w.applied = r.applied;
          // 记着的树挂到引用上（三次 git）：不让用户等，排在这把锁的下一个，下一次应用、撤销、删副本都在它之后。
          // 这期间被 git gc 清掉的风险可以不计：没有引用的新对象 gc 默认两周后才删
          void this.projectLock(t, () => this.keepWorktreeTrees(t)).catch(() => {});
        }
        // 副本这边刚算过树：只差一次 diff，多半连 diff 都不用
        const c = await worktreeCounts(w, { cur: r.cur, ahead }).catch((e) => { console.error('[aga] worktree counts', (e as Error)?.message ?? e); return null; });
        return { result: r.result, counts: c, head: await g.head.catch(() => ({})) };
      });
      const lang = this.data.settings.lang;
      if (result.status === 'applied') this.note(t, 'note.wtApplied', { n: String(result.files.length) });
      else if (result.status === 'conflicts') this.note(t, 'note.wtConflicts', { n: String(result.conflicts.length), files: result.conflicts.slice(0, 10).join(lang === 'en' ? ', ' : '、') });
      else if (result.status === 'failed') this.note(t, 'note.wtApplyFailed', { detail: (result.detail ?? '').slice(0, 500) });
      this.touch(t, true);
      if (result.status !== 'nothing' && result.status !== 'failed') this.emit('git-changed', t.id, t.cwd);
      return { result, status: counts ? this.statusOf(t, counts, head) : await this.freshStatus(t) };
    })());
  }

  /** 撤销上次应用；应用之后文件又改过时要 force。撤销后的计数和撤销同时算（撤销只动项目文件夹，副本不变） */
  async undoWorktreeApply(taskId: string, force = false): Promise<{ undone: string[]; status: WorktreeStatus }> {
    const t = this.worktreeTask(taskId);
    return this.trackWtOp(taskId, (async () => {
      const { undone, counts, head } = await this.projectLock(t, async () => {
        const g = this.guardApply(t);
        const w = t.worktree;
        const next = appliedAfterUndo(w);
        const after: TaskWorktree = { ...w };
        if (next) after.applied = next; else delete after.applied;
        const countsJob = worktreeCounts(after).catch((e) => { console.error('[aga] worktree counts', (e as Error)?.message ?? e); return null; });
        let r: Awaited<ReturnType<typeof undoApply>>;
        try {
          r = await undoApply(t.cwd, w, force, { gate: g.gate });
        } catch (e) {
          await countsJob;
          throw e;
        }
        if (r.applied) w.applied = r.applied; else delete w.applied;
        // 不用再挂一次记着的树：撤销后剩下的（起点、上次应用之前）应用时已经挂上了
        return { undone: r.undone, counts: await countsJob, head: await g.head.catch(() => ({})) };
      });
      this.note(t, 'note.wtUndone', { n: String(undone.length) });
      this.touch(t, true);
      this.emit('git-changed', t.id, t.cwd);
      return { undone, status: counts ? this.statusOf(t, counts, head) : await this.freshStatus(t) };
    })());
  }

  /** 从头算一次状态（应用 / 撤销后算计数失败时） */
  private async freshStatus(t: Task & { worktree: TaskWorktree }): Promise<WorktreeStatus> {
    const [c, head] = await Promise.all([worktreeCounts(t.worktree), headState(t.cwd).catch(() => ({}))]);
    return this.statusOf(t, c, head);
  }

  /** 任务记着的树挂到 refs/aga/wt/<任务> 上，免得 git gc 清掉；失败只记日志 */
  private async keepWorktreeTrees(t: Task) {
    // 排在锁里的这段时间任务被删了（删副本时会删掉这个引用）：不再挂，不然引用删不掉、树一直留着
    if (!t.worktree || this.task(t.id) !== t || this.removing.has(t.id) || (this.data.pendingRemovals ?? []).some((x) => x.taskId === t.id)) return;
    await keepTrees(t.cwd, t.id, t.worktree).catch((e) => console.error('[aga] worktree keep trees', (e as Error)?.message ?? e));
  }

  /** 记下要删的副本（存进 state.json：失败了下次启动再试），然后删 */
  private removalJob(t: Task): RemovalJob {
    const w = t.worktree!;
    // teardown：设置里没关脚本、这个仓库此刻允许过这组脚本时才跑（只跑一次，见 runTeardown）
    const td = w.scripts?.teardown.length && this.data.settings.worktreeScripts !== false && this.scriptsTrusted(t as Task & { worktree: TaskWorktree }) ? w.scripts : null;
    return {
      taskId: t.id, repo: t.cwd, dir: w.dir, root: w.root, branch: w.branch, baseCommit: w.baseCommit, from: w.applied?.tree ?? w.baseTree, at: Date.now(),
      ...(td ? { teardown: { commands: td.teardown, timeoutMs: td.teardownTimeoutMs, source: repoTopLocal(t.cwd, w.sub), branch: w.branch, ...(t.env ? { env: t.env } : {}), ...(w.envPath ? { envPath: w.envPath } : {}) } } : {}),
    };
  }

  /**
   * 删一个副本：先存快照（存不了就不删，留着下次再试），再删副本和分支。成功后从待删列表里去掉
   */
  private async runRemoval(job: RemovalJob): Promise<boolean> {
    if (this.removing.has(job.taskId)) return false;
    this.removing.add(job.taskId);
    try {
      let done = false;
      const ctx = existsSync(job.repo) ? await repoCtx(job.repo).catch(() => null) : null;
      if (ctx) {
        done = await withRepoLock(ctx.key, async () => {
          // 快照只存一次：删到一半失败后再试时，文件夹可能只剩一半，用第一次存的
          let snap = job.snap;
          if (snap === undefined) {
            snap = await snapshotWorktree(job);
            job.snap = snap;
            save(this.data);
          }
          return removeTaskWorktree(job, snap);
        });
      }
      if (done) {
        this.data.pendingRemovals = (this.data.pendingRemovals ?? []).filter((x) => x.taskId !== job.taskId);
        save(this.data);
      }
      return done;
    } catch (e) {
      console.error('[aga] removing worktree', job.dir, (e as Error)?.message ?? e);
      return false;
    } finally {
      this.removing.delete(job.taskId);
    }
  }

  /** 删任务时：等它的运行停下、终端关掉（和 setup 结束）、跑完 teardown，再存快照、删副本 */
  private async removeAfterStop(taskId: string, job: RemovalJob) {
    // 等运行停下、跑 teardown 这段时间启动时的清理不碰它（不然 teardown 可能在 agent 还没停时就跑）
    this.afterStop.add(taskId);
    try {
      const start = Date.now();
      const live = () => [...this.running.values()].some((r) => r.taskId === taskId) || (this.activeFlows.get(taskId) ?? 0) > 0;
      while (live() && Date.now() - start < 60000) await new Promise((r) => setTimeout(r, 50));
      await this.terminalsGone(taskId).catch(() => {});
      // 还在按 .worktreeinclude 复制（任务删了，复制会在下一条之前停下）：等它停，不然复制会在删掉之后又把文件夹建出来
      await this.including.get(taskId)?.catch(() => {});
      // 还在跑的 setup（deleteTask 已经叫停）：等它的进程结束
      await this.setups.get(taskId)?.promise.catch(() => {});
      // teardown 在仓库锁外面跑，跑完（不管成败）才删
      await this.runTeardown(job);
    } finally {
      this.afterStop.delete(taskId);
    }
    // AGA 正在退出（teardown 被叫停了）：不删，下次启动再跑 teardown、再删
    if (this.quitting) return;
    if (await this.runRemoval(job)) return;
    // 没删成（Windows 上文件还被占着之类）：过一会儿再试一次，还不行就等下次启动
    await new Promise((r) => setTimeout(r, this.removalRetryMs).unref?.());
    if ((this.data.pendingRemovals ?? []).some((x) => x.taskId === taskId)) await this.runRemoval(job);
  }

  /** 正在等运行停下、跑 teardown 的删除（启动时的清理先不碰） */
  private afterStop = new Set<string>();

  /** 删副本失败后多久再试一次 */
  removalRetryMs = 10000;

  // ---------- 副本的脚本（aga.json 的 setup / teardown） ----------

  /** 正在跑的 setup（按任务）：run() 开始前等它；删任务、用户停下时中止 */
  private setups = new Map<string, { promise: Promise<void>; ctrl: AbortController }>();
  /** 等 setup 的运行（按任务）：用户在等的时候点了停止 */
  private setupWaits = new Map<string, Set<() => void>>();
  /** 正在跑的 teardown（按任务）：同一个只跑一次；AGA 退出时中止 */
  private teardowns = new Map<string, { promise: Promise<void>; ctrl: AbortController }>();
  /** 正在按 .worktreeinclude 复制的（按任务）：删任务时等它停下再删副本 */
  private including = new Map<string, Promise<unknown>>();
  /** 在等副本 setup 的运行（按消息）：还不在 running 里，但算这个 agent 忙 */
  private setupWaiting = new Map<string, { taskId: string; agent: AgentId }>();
  /** stopAll 之后：AGA 正在退出 */
  private quitting = false;

  /** 允许过的脚本按这个键记：项目所在仓库的根目录（本机路径；Windows 盘上的不分大小写） */
  private trustKey(t: Task & { worktree: TaskWorktree }): string {
    return trustKeyOf(repoTopLocal(t.cwd, t.worktree.sub));
  }

  /** 任务的脚本在这个仓库允许过（没有脚本为 false） */
  private scriptsTrusted(t: Task & { worktree: TaskWorktree }): boolean {
    const h = t.worktree.scripts?.hash;
    return !!h && !!this.data.worktreeTrust?.[this.trustKey(t)]?.includes(h);
  }

  /** 记下允许过的脚本：每个仓库最多 WORKTREE_TRUST_HASHES 个、最多 WORKTREE_TRUST_REPOS 个仓库，先进先出（刚允许的排到最后） */
  private addTrust(key: string, hash: string) {
    const all: Record<string, string[]> = { ...(this.data.worktreeTrust ?? {}) };
    const list = (all[key] ?? []).filter((h) => h !== hash);
    delete all[key];
    all[key] = [...list, hash].slice(-WORKTREE_TRUST_HASHES);
    const keys = Object.keys(all);
    for (const k of keys.slice(0, Math.max(0, keys.length - WORKTREE_TRUST_REPOS))) delete all[k];
    this.data.worktreeTrust = all;
    save(this.data);
  }

  /**
   * 在后台跑任务副本的 setup（不在仓库锁里）：状态 running，输出最多每秒推一次（不改 updatedAt），结束后记下结果、加一条说明。
   * 这期间开始的运行先等它（run()）；删任务、用户停下时中止（结束整棵进程树）
   */
  private startSetup(t: Task & { worktree: TaskWorktree }) {
    const w = t.worktree;
    const sc = w.scripts;
    if (!sc?.setup.length || this.setups.has(t.id)) return;
    const ctrl = new AbortController();
    const startedAt = Date.now();
    w.setup = { state: 'running', startedAt };
    const mode = scriptModeFor(platform, w.dir, t.env);
    const env = scriptEnvFor(mode, { worktreeDir: w.dir, sourceTop: repoTopLocal(t.cwd, w.sub), branch: w.branch, taskId: t.id });
    // 任务删掉了、换了副本：结果不再记
    const mine = () => this.task(t.id) === t && t.worktree === w && w.setup?.state === 'running' && w.setup.startedAt === startedAt;
    let timer: NodeJS.Timeout | null = null;
    let tail = '';
    const onOutput = (log: string) => {
      tail = log;
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        if (mine()) { w.setup!.log = tail; this.publish(t); }
      }, SETUP_LOG_EVERY_MS);
    };
    const entry = { ctrl, promise: Promise.resolve() };
    entry.promise = runCommands(sc.setup, { cwd: w.dir, env, timeoutMs: sc.setupTimeoutMs, mode, onOutput, signal: ctrl.signal })
      .catch((e): RunResult => ({ ok: false, code: null, timedOut: false, stopped: false, log: String((e as Error)?.message ?? e), ms: Date.now() - startedAt }))
      .then((r) => {
        if (timer) { clearTimeout(timer); timer = null; }
        if (!mine()) return;
        w.setup = {
          state: r.ok ? 'ok' : 'failed', startedAt, endedAt: Date.now(),
          ...(r.ok ? {} : { code: r.code }), ...(r.timedOut ? { timedOut: true } : {}), ...(r.stopped ? { stopped: true } : {}),
          ...(!r.ok && r.failedStep !== undefined ? { failedStep: r.failedStep } : {}), ...(r.log ? { log: r.log } : {}),
        };
        if (!r.ok) console.error('[aga] worktree setup failed', t.id, r.timedOut ? 'timed out' : r.stopped ? 'stopped' : `exit ${r.code}`);
        // 用户自己停下的不加说明
        if (r.ok) this.note(t, 'note.wtSetupOk', { s: String(Math.round(r.ms / 100) / 10), ms: String(r.ms) });
        else if (r.timedOut) this.note(t, 'note.wtSetupTimeout');
        else if (!r.stopped) this.note(t, 'note.wtSetupFailed', { code: r.code === null ? '?' : String(r.code) });
        this.publish(t);
      })
      .finally(() => { if (this.setups.get(t.id) === entry) this.setups.delete(t.id); });
    this.setups.set(t.id, entry);
    this.publish(t);
  }

  /** 运行开始前：任务副本的 setup 还在跑就等它（等的时候用户点了停止返回 false） */
  private async waitSetup(t: Task): Promise<boolean> {
    const s = this.setups.get(t.id);
    if (!s) return true;
    let stopped = false;
    let wake = () => {};
    const woke = new Promise<void>((r) => { wake = () => { stopped = true; r(); }; });
    const set = this.setupWaits.get(t.id) ?? new Set();
    set.add(wake);
    this.setupWaits.set(t.id, set);
    try {
      await Promise.race([s.promise.catch(() => {}), woke]);
    } finally {
      set.delete(wake);
      if (!set.size && this.setupWaits.get(t.id) === set) this.setupWaits.delete(t.id);
    }
    return !stopped;
  }

  /**
   * 面板上的“允许并运行” / “再跑一次” / 只允许（只有 teardown 时）：
   * trust = 记下允许（hash 必须是任务记着的那组，不然界面看到的已经不是现在的：worktree-scripts-changed）；
   * 有 setup 时（重新）跑：这个仓库要已经允许过（或这次允许）
   */
  async worktreeSetup(taskId: string, o: { trust?: boolean; hash?: unknown } = {}): Promise<WorktreeStatus> {
    const t = this.worktreeTask(taskId);
    const w = t.worktree;
    if (this.setups.has(taskId) || w.setup?.state === 'running') throw new GitError('worktree-setup-running');
    const sc = w.scripts;
    if (o.trust) {
      if (!sc || typeof o.hash !== 'string' || o.hash !== sc.hash) throw new GitError('worktree-scripts-changed');
      this.addTrust(this.trustKey(t), sc.hash);
    }
    if (sc?.setup.length) {
      if (!this.scriptsTrusted(t)) throw new GitError('worktree-scripts-changed');
      this.startSetup(t);
    } else if (!o.trust) throw new GitError('worktree-no-scripts');
    else this.publish(t);
    return this.worktreeStatus(taskId);
  }

  /** 不跑 setup（等允许、失败了时） */
  async worktreeSetupSkip(taskId: string): Promise<WorktreeStatus> {
    const t = this.worktreeTask(taskId);
    const w = t.worktree;
    if (this.setups.has(taskId) || w.setup?.state === 'running') throw new GitError('worktree-setup-running');
    if (!w.setup || (w.setup.state !== 'approval' && w.setup.state !== 'failed')) throw new GitError('bad-request', 'nothing to skip');
    w.setup = { ...w.setup, state: 'skipped' };
    this.publish(t);
    return this.worktreeStatus(taskId);
  }

  /** 停下正在跑的 setup（结束整棵进程树）：记为失败（stopped） */
  async worktreeSetupStop(taskId: string): Promise<WorktreeStatus> {
    this.worktreeTask(taskId);
    const s = this.setups.get(taskId);
    if (s) {
      s.ctrl.abort();
      await s.promise.catch(() => {});
    }
    return this.worktreeStatus(taskId);
  }

  /**
   * 删副本之前跑 teardown（在副本根目录里，仓库锁外面）：只跑一次，跑完不管成败都记 tornDown；失败只记日志，不挡删除。
   * 文件夹不在了（盘没连上）不跑也不记，下次启动再试
   */
  private runTeardown(job: RemovalJob): Promise<void> {
    const td = job.teardown;
    // 设置里关了脚本（删任务之后才关的也算）：不跑
    if (!td || job.tornDown || this.quitting || this.data.settings.worktreeScripts === false || !existsSync(job.dir)) return Promise.resolve();
    const running = this.teardowns.get(job.taskId);
    if (running) return running.promise;
    const ctrl = new AbortController();
    const entry = { ctrl, promise: Promise.resolve() };
    entry.promise = (async () => {
      let stopped = false;
      try {
        const mode = scriptModeFor(platform, job.dir, td.env);
        const env = scriptEnvFor(mode, { worktreeDir: job.dir, sourceTop: td.source, branch: td.branch, taskId: job.taskId });
        const r = await runCommands(td.commands, { cwd: job.dir, env, timeoutMs: td.timeoutMs, mode, signal: ctrl.signal });
        stopped = r.stopped;
        if (!r.ok) console.error('[aga] worktree teardown failed', job.taskId, r.timedOut ? 'timed out' : r.stopped ? 'stopped' : `exit ${r.code}`, r.log.slice(-1000));
      } catch (e) {
        console.error('[aga] worktree teardown', job.taskId, (e as Error)?.message ?? e);
      }
      // AGA 退出时被叫停的不记：下次启动再跑
      if (stopped) return;
      job.tornDown = true;
      save(this.data);
    })().finally(() => { if (this.teardowns.get(job.taskId) === entry) this.teardowns.delete(job.taskId); });
    this.teardowns.set(job.taskId, entry);
    return entry.promise;
  }

  /**
   * 启动时的清理（只管这个实例自己的）：
   * a. 副本文件夹不见了的任务记下 missing（回来了就清掉）
   * b. 建过副本的仓库里，锁着 aga:<本实例>:<任务> 但任务已经不在的副本（孤儿）：存快照后删掉
   * c. 这个实例的任务留下的并行分支临时副本（<worktreeRoot()>/<任务>-*，before 之前就有的）
   * d. 上次没删成的副本再试一次
   * 远程、UNC 的仓库跳过；别的实例锁着的不动；出错只记日志
   */
  async reconcileWorktrees(o: { before?: number } = {}): Promise<void> {
    const before = o.before ?? this.bornAt;
    const ids = () => new Set(this.data.tasks.map((t) => t.id));
    try {
      for (const t of this.data.tasks) if (t.worktree) this.checkWorktree(t);
      const pendingIds = new Set((this.data.pendingRemovals ?? []).map((j) => j.taskId));
      for (const repo of [...new Set(this.data.worktreeRepos ?? [])]) {
        if (parseSshUri(repo) || /^[\\/]{2}/.test(repo) || !existsSync(repo)) continue;
        try {
          const ctx = await repoCtx(repo);
          if (!ctx) continue;
          const orphans = await withRepoLock(ctx.key, async () => {
            const list = await listWorktrees(repo);
            const live = ids();
            return list.flatMap((e) => {
              const l = e.locked !== undefined ? parseLockReason(e.locked) : null;
              if (!l || l.inst !== this.instanceId || live.has(l.taskId) || this.creating.has(l.taskId) || pendingIds.has(l.taskId)) return [];
              return [{ e, taskId: l.taskId }];
            });
          });
          // 只删在 AGA 自己的副本根目录下的
          const roots = [join(dataDir, 'worktrees'), worktreeRootFor({ cwd: repo }, await this.rootCtx())?.local, ...(this.data.worktreeRootsOld ?? [])].filter((r): r is string => !!r);
          for (const { e, taskId } of orphans) {
            // 只删 AGA 给这个任务建的分支：副本里检出的可能是 agent 切过去的用户自己的分支
            const checkedOut = e.branch?.replace(/^refs\/heads\//, '') ?? '';
            const branch = isAgaBranchFor(checkedOut, taskId) ? checkedOut : (await agaBranchOf(repo, taskId)) ?? '';
            const dir = toLocalPath(e.path);
            const root = roots.find((r) => isUnder(dir, r));
            if (!root) continue;
            const job: RemovalJob = { taskId, repo, dir, root, branch, at: Date.now() };
            // 还没删成：记下来，下次启动再试
            this.data.pendingRemovals = [...(this.data.pendingRemovals ?? []).filter((x) => x.taskId !== taskId), job];
            save(this.data);
            await this.runRemoval(job);
          }
        } catch (e) {
          console.error('[aga] worktree reconcile', repo, (e as Error)?.message ?? e);
        }
      }
      // 旧数据目录下的副本根目录：副本都删完了就把它（和空了的旧数据目录）删掉，不再记着
      if (this.data.worktreeRootsOld?.length) {
        const keep = this.data.worktreeRootsOld.filter((r) => {
          let names: string[];
          try { names = readdirSync(r); } catch { return false; }
          if (names.length) return true;
          try {
            rmdirSync(r);
            const parent = dirname(r);
            if (!samePath(parent, defaultDataDir) && !samePath(parent, dataDir) && readdirSync(parent).length === 0) rmdirSync(parent);
          } catch { /* 下次再说 */ }
          return false;
        });
        if (keep.length !== this.data.worktreeRootsOld.length) {
          this.data.worktreeRootsOld = keep.length ? keep : undefined;
          save(this.data);
        }
      }
      // 并行分支的残留：任务还在、没有在跑
      const byId = new Map(this.data.tasks.map((t) => [t.id, t]));
      for (const dir of stageLeftovers(worktreeRoot(), ids(), before)) {
        const t = byId.get(dir.split(/[\\/]/).pop()!.slice(0, 8));
        if (!t || this.isLive(t.id)) continue;
        const base = this.workDir(t);
        try {
          for (const n of readdirSync(dir)) {
            const sub = join(dir, n);
            if (existsSync(base)) await removeWorktree(base, sub).catch(() => {});
            else rmSync(sub, { recursive: true, force: true });
          }
          rmSync(dir, { recursive: true, force: true });
        } catch (e) {
          console.error('[aga] stage leftovers', dir, (e as Error)?.message ?? e);
        }
      }
      for (const job of [...(this.data.pendingRemovals ?? [])]) {
        if (this.afterStop.has(job.taskId)) continue;
        if (ids().has(job.taskId)) {
          // 任务又在了（不该发生）：不删
          this.data.pendingRemovals = this.data.pendingRemovals!.filter((x) => x !== job);
          continue;
        }
        // 上次删的时候还没跑 teardown（AGA 中途退出）：先跑
        await this.runTeardown(job);
        await this.runRemoval(job);
      }
    } catch (e) {
      console.error('[aga] worktree reconcile', (e as Error)?.message ?? e);
    }
  }

  /** 任务在跑（含流程两步之间、并行分支还等着挑选） */
  private isLive(taskId: string): boolean {
    if ([...this.running.values()].some((r) => r.taskId === taskId) || (this.activeFlows.get(taskId) ?? 0) > 0) return true;
    for (const runs of [this.pausedRuns, this.stoppedRuns]) if (runs.get(taskId)?.branches?.length) return true;
    return false;
  }

  /** recent = false：只加进侧栏，不算“最近打开” */
  private remember(agentCwd: string, recent = true) {
    if (recent) {
      const r = this.data.settings.recentProjects.filter((p) => p !== agentCwd);
      r.unshift(agentCwd);
      this.data.settings.recentProjects = r.slice(0, 8);
    }
    if (!this.data.settings.projects.includes(agentCwd)) this.data.settings.projects = [agentCwd, ...this.data.settings.projects];
  }

  // ---------- 项目 ----------

  /** 这个文件夹在 Codex / Antigravity 里对应的项目：找不到就新建；失败时返回 undefined（任务照常运行） */
  private projectJobs = new Map<string, Promise<string | undefined>>();
  async appProject(agent: 'cx' | 'ag', agentCwd: string): Promise<string | undefined> {
    const known = this.data.appProjects[agentCwd]?.[agent];
    // 只用 Codex 应用里建的项目：已关联就直接用；否则去找一下（有间隔），找不到就不归项目
    if (agent === 'cx' && this.data.settings.codexLinkedProjects) {
      if (known && this.data.appProjects[agentCwd]?.cxLinked) return known;
      const link = await this.codexLink(agentCwd);
      return link.linked ? link.projectId : undefined;
    }
    if (known) return known;
    if (!this.syncApps || !this.paths[agent] || (isPosixNative && agent === 'ag')) return undefined;
    const key = `${agent}|${agentCwd}`;
    if (!this.projectJobs.has(key)) {
      this.projectJobs.set(key, (async () => {
        try {
          const pid = agent === 'cx' ? await ensureCodexProject(this.paths.cx!, agentCwd) : ensureAgyProject(agentCwd);
          this.data.appProjects[agentCwd] = { ...this.data.appProjects[agentCwd], [agent]: pid };
          save(this.data);
          return pid;
        } catch (e) {
          console.error('[aga] project sync', agent, (e as Error)?.message ?? e);
          return undefined;
        } finally {
          this.projectJobs.delete(key);
        }
      })());
    }
    return this.projectJobs.get(key)!;
  }

  private codexAvailable() {
    return !!this.codexApi || (this.syncApps && !!this.paths.cx);
  }

  private codexList(): Promise<CodexProject[]> {
    return this.codexApi ? this.codexApi.list() : codexProjects(this.paths.cx!);
  }

  /**
   * 找这个文件夹在 Codex 应用里关联的项目（Codex 应用里建的、关联了 ChatGPT 的项目）。
   * 找到后记下来，并把 AGA 在这个文件夹里的 Codex 会话移进去。不强制时同一个文件夹一分钟内只查一次。
   */
  private linkChecks = new Map<string, { at: number; done: boolean; job: Promise<CodexLink> }>();
  async codexLink(agentCwd: string, force = false): Promise<CodexLink> {
    const ap = this.data.appProjects[agentCwd];
    if (!this.codexAvailable()) return { linked: !!ap?.cxLinked, projectId: ap?.cxLinked ? ap.cx : undefined };
    const prev = this.linkChecks.get(agentCwd);
    // 正在查的直接共用；查完的结果一分钟内复用（强制时重新查）
    if (prev && (!prev.done || (!force && Date.now() - prev.at < 60000))) return prev.job;
    const job = (async (): Promise<CodexLink> => {
      try {
        const hit = findCodexProject(await this.codexList(), agentCwd, true);
        const cur = this.data.appProjects[agentCwd];
        if (!hit) {
          // 关联的项目被删了：忘掉它
          if (cur?.cxLinked) {
            this.data.appProjects[agentCwd] = { ...cur, cx: undefined, cxLinked: false };
            save(this.data);
            this.emit('state', this.state());
          }
          return { linked: false };
        }
        let moved: number | undefined;
        if (cur?.cx !== hit.id || !cur?.cxLinked) {
          this.data.appProjects[agentCwd] = { ...cur, cx: hit.id, cxLinked: true };
          save(this.data);
          this.emit('state', this.state());
          // 之前的 Codex 会话移进这个项目
          // 独立副本任务的会话在副本里（不归这个项目），不移
          // 从 Codex 导入的会话是用户自己的，留在原来的项目里
          // （复制出来的任务还没运行时会话还是原来那个：按所有导入过的会话排除）
          const userOwn = new Set(this.data.tasks.flatMap((t) => (t.imported?.agent === 'cx' ? [t.imported.session] : [])));
          const threads = this.data.tasks.filter((t) => t.agentCwd === agentCwd && t.sessions.cx && !t.worktree && !userOwn.has(t.sessions.cx)).map((t) => t.sessions.cx!);
          if (threads.length) {
            moved = await (this.codexApi ? this.codexApi.move(threads, hit.id) : moveCodexThreads(this.paths.cx!, threads, hit.id)).catch(() => 0);
          }
        }
        return { linked: true, projectId: hit.id, name: hit.name, ...(moved != null ? { moved } : {}) };
      } catch (e) {
        console.error('[aga] codex link', (e as Error)?.message ?? e);
        this.linkChecks.delete(agentCwd);
        return { linked: !!this.data.appProjects[agentCwd]?.cxLinked, projectId: this.data.appProjects[agentCwd]?.cx };
      }
    })();
    const entry = { at: Date.now(), done: false, job };
    this.linkChecks.set(agentCwd, entry);
    job.finally(() => { entry.done = true; });
    return job;
  }

  /** 打开 Codex 应用，让用户在里面建项目（建好后 AGA 会自动找到并关联） */
  async openCodexForProject(): Promise<void> {
    if (isPosixNative) throw new Error('unsupported');
    await openCodexApp();
  }

  /** 在 Codex 和 Antigravity 里建好同名项目（Claude 按文件夹分组，不需要） */
  async syncProject(agentCwd: string): Promise<{ cx?: string; ag?: string; codex?: CodexLink }> {
    // WSL 里的项目用 Linux 版 agent，不在 Windows 的 Codex / Antigravity 里建项目
    if (parseSshUri(agentCwd)) return {};
    if (this.data.settings.wslAgents !== false && this.wslApi.envOf(toLocalPath(agentCwd), agentCwd)) return {};
    const codex = this.codexAvailable() ? await this.codexLink(agentCwd, true) : undefined;
    const [cx, ag] = await Promise.all([this.appProject('cx', agentCwd), this.appProject('ag', agentCwd)]);
    return { ...(cx ? { cx } : {}), ...(ag ? { ag } : {}), ...(codex ? { codex } : {}) };
  }

  /** 把已有文件夹加进侧栏 */
  async addProject(input: string): Promise<ProjectInfo> {
    const p = await this.project(input);
    if (!p.exists) throw new Error('folder-not-found');
    this.remember(p.agentCwd);
    save(this.data);
    this.emit('state', this.state());
    // 同时在 Codex 和 Antigravity 里建好项目（后台进行，不耽误界面）
    this.syncProject(p.agentCwd).catch(() => {});
    return p;
  }

  /** 新建项目文件夹（可选 git init），并加进侧栏 */
  async createProject(parent: string, name: string, git: boolean): Promise<ProjectInfo> {
    const clean = name.trim();
    if (!clean || !/^[^\\/:*?"<>|]{1,80}$/.test(clean) || /^\.+$/.test(clean)) throw new Error('bad-name');
    const dir = await makeProjectDir(parseSshUri(parent) ? parent : toLocalPath(parent), clean);
    if (git) await gitInit(dir);
    return this.addProject(dir);
  }

  /** 上一次扫描找到的文件夹（导入时只认这些，或确实存在的文件夹） */
  private scanned = new Set<string>();

  /** 扫一遍各 agent 软件记下的项目文件夹（不含侧栏里已有的） */
  async scanProjects(opts: ScanOptions = {}): Promise<ProjectCandidate[]> {
    const list = await scanAgentProjects({ existing: this.data.settings.projects, ...opts });
    this.scanned = new Set(list.map((c) => c.path));
    for (const c of list) this.scanAgents.set(c.path, c.sources.map((x) => x.agent));
    return list;
  }

  /** 扫描时看到的：每个文件夹在哪些 agent 里有记录（导入历史会话时说哪些还不能导入） */
  private scanAgents = new Map<string, AgentId[]>();

  /**
   * 把扫描到的文件夹加进侧栏。和“添加项目”一样，但不在 Codex / Antigravity 里建项目，也不算“最近打开”。
   * history：同时在后台导入这些项目的历史会话（返回进度的编号，见 importHistory）
   */
  async importProjects(paths: unknown, o: { history?: boolean } = {}): Promise<{ added: string[]; failed: { path: string; error: string }[]; history?: { job: string } }> {
    const list = [...new Set(Array.isArray(paths) ? paths.filter((p): p is string => typeof p === 'string' && !!p.trim() && p.length < 1024) : [])].slice(0, 500);
    const added: string[] = [];
    const failed: { path: string; error: string }[] = [];
    for (const input of list) {
      try {
        if (parseSshUri(input) || (!this.scanned.has(input) && !isDir(toLocalPath(input)))) throw new Error('folder-not-found');
        const p = await this.project(input);
        if (!p.exists) throw new Error('folder-not-found');
        added.push(p.agentCwd);
      } catch (e) {
        failed.push({ path: input, error: (e as Error)?.message ?? 'error' });
      }
    }
    // 倒着加：列表里排在前面的，在侧栏里也排在前面
    for (const a of [...added].reverse()) this.remember(a, false);
    if (added.length) {
      save(this.data);
      this.emit('state', this.state());
    }
    return { added, failed, ...(o.history && added.length ? { history: this.importHistory(added) } : {}) };
  }

  // ---------- 导入历史会话 ----------

  private histDeps!: {
    home: (agent: HistoryAgent, p: ProjectInfo) => string | null;
    others: (agent: HistoryAgent, home: string) => string[];
    /** undefined = 用 Node 自带的 SQLite（有的话） */
    sql: SqlQuery | null | undefined;
    unsupported: (p: ProjectInfo, same: (raw: string) => boolean) => Promise<AgentId[]>;
    cap: number;
  };
  /** 最近的几次导入（GET /api/history/:job） */
  private histJobs: HistoryJob[] = [];
  /** 正在导入的项目 → 排着的次数 */
  private histBusy = new Map<string, number>();
  /** 同一个项目的导入一个个来（按项目） */
  private histLocks = new Map<string, Promise<unknown>>();
  /** 正在转换消息的导入任务 */
  private histLoading = new Map<string, Promise<void>>();

  /**
   * 读这个项目的历史会话用哪个数据目录：就是以后接着做时引擎读的那个。
   * 远程项目、别的 WSL 发行版里的项目：这个版本不支持（null）
   */
  private historyHome(agent: HistoryAgent, p: ProjectInfo): string | null {
    if (p.env?.kind === 'ssh') return null;
    if (p.env?.kind === 'wsl') {
      // AGA 就在这个发行版里：agent 用这里的数据目录
      if (!wslSelf(p.env.distro)) return null;
      const h = homedir();
      if (agent === 'cc') return process.env.CLAUDE_CONFIG_DIR?.trim() || join(h, '.claude');
      if (agent === 'cx') return process.env.CODEX_HOME?.trim() || join(h, '.codex');
      return join(h, '.gemini', 'antigravity-cli');
    }
    return this.transcriptDeps.home(agent, this.paths[agent] ?? undefined) ?? null;
  }

  private async historySql(): Promise<SqlQuery | null> {
    if (this.histDeps.sql !== undefined) return this.histDeps.sql;
    return (await hasSqlite()) ? (file, sql) => withSqlite(file, (db) => db.prepare(sql).all() as any[]) : null;
  }

  /**
   * 去重：own = AGA 自己用过的会话（任务的、每一步运行记下的、停下时记下的、删掉的任务的），不导入，也不算找到；
   * imported = 已经导入过的（导入后接着做，会话还是同一个：算“已在”，不算 AGA 自己的）；
   * removed = 用户删掉的导入任务的会话：是用户自己的会话，照样算在最近 cap 个里，只是不再导入（不拿更早的补上）
   */
  private historyIndex(agent: HistoryAgent): { own: Set<string>; imported: Set<string>; removed: Set<string> } {
    const own = new Set<string>();
    const imported = new Set<string>();
    const removed = new Set<string>();
    for (const t of this.data.tasks) {
      if (t.imported?.agent === agent) imported.add(t.imported.session);
      const s = t.sessions[agent];
      if (s) own.add(s);
      if (t.stopped?.session) own.add(t.stopped.session);
      for (const m of t.messages) if (m.kind === 'agent' && m.trace?.session) own.add(m.trace.session);
    }
    const mineOf = (list: string[] | undefined, into: Set<string>) => {
      for (const k of list ?? []) {
        const i = k.indexOf(':');
        if (i > 0 && k.slice(0, i) === agent) into.add(k.slice(i + 1));
      }
    };
    mineOf(this.data.forgottenSessions, own);
    mineOf(this.data.removedImports, removed);
    for (const x of imported) { own.delete(x); removed.delete(x); }
    for (const x of removed) own.delete(x);
    return { own, imported, removed };
  }

  /** 删任务时记下它用过的会话：以后导入历史会话时不再导进来（导入的那个会话单独记：它是用户自己的会话，见 historyIndex） */
  private forgetSessions(t: Task) {
    const keys = new Set<string>();
    for (const [a, x] of Object.entries(t.sessions)) if (x) keys.add(`${a}:${x}`);
    for (const m of t.messages) if (m.kind === 'agent' && m.trace?.session) keys.add(`${m.agent}:${m.trace.session}`);
    const imp = t.imported ? `${t.imported.agent}:${t.imported.session}` : '';
    if (imp) {
      keys.delete(imp);
      this.data.removedImports = [...(this.data.removedImports ?? []).filter((k) => k !== imp), imp].slice(-FORGOTTEN_MAX);
    }
    if (!keys.size) return;
    this.data.forgottenSessions = [...(this.data.forgottenSessions ?? []).filter((k) => !keys.has(k)), ...keys].slice(-FORGOTTEN_MAX);
  }

  /**
   * 在后台导入这些项目（agentCwd）的历史会话，马上返回进度的编号。每做完一个项目推一次 history 事件；
   * 正在导入的项目在 state.historyBusy 里。再导入一次是安全的：已经导入过的、AGA 自己的不会重复
   */
  importHistory(paths: unknown): { job: string } {
    const list = [...new Set(Array.isArray(paths) ? paths.filter((x): x is string => typeof x === 'string' && !!x.trim() && x.length < 1024) : [])].slice(0, 500);
    const job: HistoryJob = { id: id(), paths: list, done: 0, results: [], finished: !list.length, cap: this.histDeps.cap };
    this.histJobs = [...this.histJobs, job].slice(-10);
    for (const x of list) this.histBusy.set(x, (this.histBusy.get(x) ?? 0) + 1);
    if (list.length) this.emit('state', this.state());
    else this.emit('history', job);
    // 这次导入的几个项目共用读到的会话表（Codex 的表有好几 MB，不每个项目都读一遍）
    const sql = this.historySql().then(memoSql);
    // 开始时就在侧栏里的项目：导入的时候被移除了就不再加回去
    const listed = new Set(list.filter((x) => this.data.settings.projects.includes(x)));
    void (async () => {
      for (const path of list) {
        let r: HistoryProjectResult;
        try {
          r = await this.historyLock(path, async () => this.historyFor(path, job.cap, await sql, listed.has(path)));
        } catch (e) {
          console.error('[aga] history import', (e as Error)?.message ?? e);
          r = { path, agents: [], unsupported: [], error: 'error' };
        }
        job.results.push(r);
        job.done++;
        const n = (this.histBusy.get(path) ?? 1) - 1;
        if (n > 0) this.histBusy.set(path, n); else this.histBusy.delete(path);
        job.finished = job.done >= list.length;
        this.emit('history', job);
        this.emit('state', this.state());
      }
    })();
    return { job: job.id };
  }

  /** 导入的进度（最近 10 次） */
  historyJob(jobId: string): HistoryJob | undefined {
    return this.histJobs.find((j) => j.id === jobId);
  }

  private historyLock<T>(path: string, fn: () => Promise<T>): Promise<T> {
    const key = path.toLowerCase();
    const prev = this.histLocks.get(key) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    const tail = next.catch(() => {});
    this.histLocks.set(key, tail);
    void tail.then(() => { if (this.histLocks.get(key) === tail) this.histLocks.delete(key); });
    return next;
  }

  /** 一个项目：每个 agent 列出会话、去重，最近的 cap 个变成任务（只记标题和时间，消息第一次打开时再转换） */
  private async historyFor(path: string, cap: number, sql: SqlQuery | null, listed = false): Promise<HistoryProjectResult> {
    // 用户在导入开始后把项目从侧栏移除了：不导入（不然会把项目加回去）
    const gone = () => listed && !this.data.settings.projects.includes(path);
    if (gone()) return { path, agents: [], unsupported: [], error: 'removed' };
    let p: ProjectInfo;
    try { p = await this.project(path); } catch { return { path, agents: [], unsupported: [], error: 'folder-not-found' }; }
    if (!p.exists) return { path, agents: [], unsupported: [], error: 'folder-not-found' };
    const same = sameProject(p.cwd, platform, process.env.WSL_DISTRO_NAME);
    const keyPaths = [...new Set([p.agentCwd, p.cwd, ...(p.env?.kind === 'wsl' ? [p.env.path] : [])])];
    const agents: HistoryAgentResult[] = [];
    let added = 0;
    for (const agent of HISTORY_AGENTS) {
      const zero: HistoryAgentResult = { agent, found: 0, window: 0, imported: 0, already: 0 };
      const home = this.histDeps.home(agent, p);
      if (!home) { agents.push({ ...zero, reason: 'env' }); continue; }
      const idx = this.historyIndex(agent);
      const own = (x: string) => idx.own.has(x);
      let list;
      try {
        list = await LISTERS[agent]({ home, same, keyPaths, own, cap, sql });
      } catch (e) {
        // 只记 agent 和错误，不记路径以外的内容
        console.error('[aga] history list', agent, (e as Error)?.message ?? e);
        agents.push({ ...zero, reason: 'unreadable' });
        continue;
      }
      // 在别的数据目录里的（WSL 和 Windows 各有一份）：只数
      const away = new Set(list.elsewhere);
      for (const other of this.histDeps.others(agent, home)) {
        try {
          const l = await LISTERS[agent]({ home: other, same, keyPaths, own, cap, sql, countOnly: true });
          for (const x of l.elsewhere) away.add(x);
        } catch { /* 数不了就不数 */ }
      }
      // 列的时候可能有了新的任务、项目可能被移除了：再看一次
      if (gone()) return { path, agents: [], unsupported: [], error: 'removed' };
      const now = this.historyIndex(agent);
      for (const x of [...list.seen, ...now.imported, ...now.own, ...now.removed]) away.delete(x);
      let imported = 0;
      let already = 0;
      let removed = 0;
      for (const c of list.cands) {
        if (now.imported.has(c.id)) { already++; continue; }
        if (now.removed.has(c.id)) { removed++; continue; }
        if (now.own.has(c.id)) continue;
        this.data.tasks.push(this.importedTask(p, agent, home, c));
        imported++;
      }
      added += imported;
      agents.push({
        ...zero, found: list.found, window: list.cands.length, imported, already, ...(list.more ? { more: true as const } : {}), ...(removed ? { removed } : {}),
        ...(away.size ? { elsewhere: away.size } : {}), ...(list.reason ? { reason: list.reason } : {}),
      });
      await new Promise((r) => setImmediate(r));
    }
    let unsupported: AgentId[] = [];
    try {
      const known = this.scanAgents.get(path) ?? await this.histDeps.unsupported(p, same);
      unsupported = [...new Set(known)].filter((a) => !(HISTORY_AGENTS as readonly string[]).includes(a));
    } catch { /* 不说 */ }
    if (added) {
      // 只加进侧栏（已经在就不动），不算“最近打开”
      this.remember(p.agentCwd, false);
      save(this.data);
      this.emit('state', this.state());
    }
    return { path, agents, unsupported };
  }

  /** 导入的会话 → 任务：时间用会话自己的（侧栏按它排），发消息时接着这个会话，标题是会话的标题（不再让 agent 起） */
  private importedTask(p: ProjectInfo, agent: HistoryAgent, home: string, c: HistCand): Task {
    const title = c.title.length > 60 ? `${c.title.slice(0, 60)}…` : c.title;
    return {
      id: id(), title: title || `${AGENT_NAMES[agent] ?? agent} ${new Date(c.updatedAt).toISOString().slice(0, 10)}`, titled: true,
      cwd: p.cwd, agentCwd: p.agentCwd, ...(p.env ? { env: p.env } : {}),
      createdAt: c.createdAt, updatedAt: c.updatedAt, sessions: { [agent]: c.id }, messages: [],
      imported: { agent, session: c.id, at: Date.now(), home, ...(c.dir ? { dir: c.dir } : {}), pending: true },
    };
  }

  /**
   * 打开任务（GET /api/tasks/:id）：导入的会话第一次打开时把记录转换成消息（或者把存好的读回来）。
   * 只等一小会儿（快的一次就带着消息返回）；还没好就先返回任务（界面显示“正在读取历史记录…”），转换完会推 task 事件
   */
  async openTask(taskId: string, waitMs = OPEN_WAIT_MS): Promise<Task | undefined> {
    const t = this.task(taskId);
    if (!t?.imported?.pending) return t;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([this.loadImported(t), new Promise<void>((r) => { timer = setTimeout(r, waitMs); })]);
    clearTimeout(timer);
    return t;
  }

  /**
   * 把导入的会话的记录转换成消息，放在任务最前面（同一个任务同时只转换一次）；不改 updatedAt。
   * 转换好的存在单独的文件里（state.json 里不存，见 store.persisted）；重启后从那里读回来，读不到再转换一次
   * （这时只要任务里第一条消息之前的记录：之后的是在 AGA 里接着做的，已经在任务里了）
   */
  loadImported(t: Task): Promise<void> {
    const imp = t.imported;
    if (!imp?.pending) return Promise.resolve();
    let job = this.histLoading.get(t.id);
    if (!job) {
      job = (async () => {
        const stored = imp.msgs ? await loadHistory(t.id, imp.msgs) : null;
        let msgs: Message[] | null = stored && imp.conv === HISTORY_CONVERT ? stored : null;
        let fresh = false;
        if (!msgs) {
          fresh = true;
          try {
            msgs = await historyMessages(imp, t.createdAt, id, t.messages[0]?.at);
          } catch (e) {
            console.error('[aga] history read', imp.agent, (e as Error)?.message ?? e);
            msgs = [{ kind: 'note', id: id(), at: t.createdAt, key: 'hist.from', vars: { agent: imp.agent } }, { kind: 'note', id: id(), at: t.createdAt, key: 'hist.missing' }];
          }
          // 旧规则转的结果还在、原记录却读不到了：留着旧的（不把能看的历史换成“读不到”）
          if (stored && !msgs.some((m) => m.kind !== 'note')) { msgs = stored; fresh = false; }
        }
        if (!imp.pending) return;
        // 存不下来：留在 state.json 里（不设 msgs）
        if (fresh) {
          if (this.task(t.id) === t && (await saveHistory(t.id, msgs))) { imp.msgs = msgs.length; imp.conv = HISTORY_CONVERT; }
          else { delete imp.msgs; delete imp.conv; }
          // 存的时候任务被删了：文件也删掉
          if (this.task(t.id) !== t) dropHistory(t.id);
          if (!imp.pending) return;
        }
        t.messages = [...msgs, ...t.messages];
        delete imp.pending;
        // 任务在转换的时候被删了：不再推
        if (this.task(t.id) === t) this.publish(t);
      })().finally(() => this.histLoading.delete(t.id));
      this.histLoading.set(t.id, job);
    }
    return job;
  }

  /** 从侧栏移除项目（不删除文件夹，也不删任务；额外文件夹留着，再加回来时还在） */
  removeProject(agentCwd: string) {
    this.data.settings.projects = this.data.settings.projects.filter((p) => p !== agentCwd);
    save(this.data);
    this.emit('state', this.state());
  }

  /** 一个文件夹的写法和位置（不看 git，比 project() 快）：本机路径、agentCwd 写法、在不在、在哪个环境里 */
  private async folderWhere(input: string): Promise<{ cwd: string; agentCwd: string; exists: boolean; env: ProjectEnv | null }> {
    const ssh = parseSshUri(input);
    if (ssh) {
      const uri = sshUri(ssh.host, ssh.path);
      return { cwd: uri, agentCwd: uri, exists: await projectIsDir(uri).catch(() => false), env: { ...ssh, path: parseSshUri(uri)!.path } };
    }
    const cwd = toLocalPath(input);
    const agentCwd = toAgentPath(cwd);
    const env = this.data.settings.wslAgents === false ? null : this.wslApi.envOf(cwd, agentCwd);
    return { cwd, agentCwd, exists: isDir(cwd), env };
  }

  /**
   * 换掉一个项目的额外文件夹（PUT /api/project-folders）。project 要在项目列表里（否则 no-such-project）；
   * 每一项都检查（第一个不行的抛 ProjectFolderErr，带上它原来的写法），都存 agentCwd 写法；空列表 = 删掉。返回新的列表
   */
  async setProjectFolders(project: unknown, folders: unknown): Promise<string[]> {
    if (typeof project !== 'string' || !folderPathOk(project.trim()) || !Array.isArray(folders)) throw new ProjectFolderErr('bad-request');
    const main = await this.folderWhere(project.trim());
    // 从侧栏移除了、但还有任务的项目：分组还在、运行时也还用这些文件夹，所以也能改
    const known = [...this.data.settings.projects, ...this.data.tasks.map((t) => t.agentCwd)];
    const key = known.find((p) => p === main.agentCwd) ?? known.find((p) => sameFolder(p, main.agentCwd));
    if (!key) throw new ProjectFolderErr('no-such-project');
    // 符号链接、联接点：再按真实路径比一次（本机的才查；取不到时只按字面比）
    const realMain = main.env?.kind === 'ssh' ? null : realDir(main.cwd);
    const reals: string[] = [];
    if (folders.length > PROJECT_FOLDERS_MAX) throw new ProjectFolderErr('too-many', String(folders[PROJECT_FOLDERS_MAX] ?? ''));
    const sshHost = main.env?.kind === 'ssh' ? main.env.host.toLowerCase() : null;
    const distro = main.env?.kind === 'wsl' ? main.env.distro.toLowerCase() : null;
    const out: string[] = [];
    for (const raw of folders) {
      const input = typeof raw === 'string' ? raw.trim() : '';
      const shown = typeof raw === 'string' ? raw : String(raw);
      if (!folderPathOk(input)) throw new ProjectFolderErr('bad-path', shown);
      const w = await this.folderWhere(input);
      if (!folderPathOk(w.agentCwd)) throw new ProjectFolderErr('bad-path', shown);
      // 环境：SSH 项目只能用同一台主机上的；WSL 项目（用发行版里的 agent）只能用同一个发行版或 Windows 盘上的；本机项目不能用 ssh://
      const isSsh = w.env?.kind === 'ssh';
      if (sshHost ? !(isSsh && w.env!.kind === 'ssh' && w.env!.host.toLowerCase() === sshHost) : isSsh) throw new ProjectFolderErr('other-env', shown);
      if (distro && w.env && (w.env.kind !== 'wsl' || w.env.distro.toLowerCase() !== distro)) throw new ProjectFolderErr('other-env', shown);
      if (!w.exists) throw new ProjectFolderErr('missing', shown);
      if (sameFolder(w.agentCwd, key)) throw new ProjectFolderErr('same-as-project', shown);
      if (folderInside(key, w.agentCwd)) throw new ProjectFolderErr('inside-project', shown);
      // 主文件夹在它里面：独立副本里的任务就能改到原来的项目
      if (folderInside(w.agentCwd, key)) throw new ProjectFolderErr('contains-project', shown);
      if (out.some((o) => sameFolder(o, w.agentCwd) || folderInside(o, w.agentCwd) || folderInside(w.agentCwd, o))) throw new ProjectFolderErr('duplicate', shown);
      const real = isSsh ? null : realDir(w.cwd);
      if (real && realMain) {
        if (sameFolder(real, realMain)) throw new ProjectFolderErr('same-as-project', shown);
        if (folderInside(realMain, real)) throw new ProjectFolderErr('inside-project', shown);
        if (folderInside(real, realMain)) throw new ProjectFolderErr('contains-project', shown);
      }
      if (real && reals.some((o) => sameFolder(o, real) || folderInside(o, real) || folderInside(real, o))) throw new ProjectFolderErr('duplicate', shown);
      if (real) reals.push(real);
      out.push(w.agentCwd);
    }
    const s = this.data.settings;
    const next: Record<string, string[]> = { ...(s.projectFolders ?? {}) };
    delete next[key];
    if (out.length) next[key] = out;
    // 记的项目太多：先丢已经不在项目列表里的，再丢最早的（改过的排在最后）
    const keys = Object.keys(next);
    let extra = keys.length - PROJECT_FOLDERS_PROJECTS_MAX;
    if (extra > 0) {
      const listed = new Set(known);
      for (const k of [...keys.filter((k) => !listed.has(k)), ...keys.filter((k) => listed.has(k))]) {
        if (extra <= 0) break;
        if (k === key) continue;
        delete next[k];
        extra--;
      }
    }
    if (Object.keys(next).length) s.projectFolders = next; else delete s.projectFolders;
    save(this.data);
    this.emit('state', this.state());
    return out;
  }

  /**
   * 新建任务。o.worktree：在独立副本里做（carry = 带上未提交的改动，没给时按设置）；hint 是任务描述，只用来起分支名。
   * 副本在这里就建好（可能要一会儿）：失败时抛错，界面保留输入框里的文字
   */
  async createTask(input: string, o: { worktree?: { carry?: boolean; base?: string } | boolean; hint?: string } = {}): Promise<Task> {
    const p = await this.project(input);
    if (!p.exists) throw new Error('folder-not-found');
    const tid = id();
    const make = (worktree?: TaskWorktree): Task => ({
      id: tid, title: '', cwd: p.cwd, agentCwd: p.agentCwd, ...(p.env ? { env: p.env } : {}), createdAt: Date.now(), updatedAt: Date.now(), sessions: {}, messages: [],
      ...(worktree ? { worktree } : {}),
    });
    if (!o.worktree) {
      const t = make();
      this.data.tasks.push(t);
      this.remember(p.agentCwd);
      this.touch(t, true);
      return t;
    }
    if (p.worktree !== 'ok') throw new GitError('worktree-unsupported', p.worktree ?? '');
    const root = worktreeRootFor(p, await this.rootCtx());
    const ctx = root ? await repoCtx(p.cwd) : null;
    if (!root || !ctx) throw new GitError('worktree-unsupported');
    const carry = typeof o.worktree === 'object' && typeof o.worktree.carry === 'boolean' ? o.worktree.carry : this.data.settings.worktreeCarry !== false;
    const base = typeof o.worktree === 'object' ? o.worktree.base : undefined;
    // 项目仓库根目录的 aga.json：建副本时读一次，记在任务上（之后改了不影响这个任务）；设置里关了脚本时不读
    const top = repoTopLocal(p.cwd, ctx.prefix);
    const read: ScriptsRead = this.data.settings.worktreeScripts === false ? { scripts: null } : readWorktreeScripts(top);
    if (read.error) console.error('[aga] worktree scripts', top, read.error);
    let t: Task & { worktree: TaskWorktree };
    this.creating.add(tid);
    try {
      // 建副本、把任务记下来在同一把仓库锁里：启动时的清理不会把建了一半的当成孤儿
      t = await withRepoLock(ctx.key, async () => {
        this.persistInstance();
        const wt = await createTaskWorktree(p, { taskId: tid, hint: (o.hint ?? '').slice(0, 80), carry, root, inst: this.instanceId, toAgent: toAgentPath, ...(base !== undefined ? { base } : {}) });
        if (read.scripts) {
          wt.scripts = read.scripts;
          if (read.scripts.setup.length) wt.setup = { state: this.data.worktreeTrust?.[trustKeyOf(top)]?.includes(read.scripts.hash) ? 'running' : 'approval' };
        }
        const t = make(wt) as Task & { worktree: TaskWorktree };
        this.data.tasks.push(t);
        if (!(this.data.worktreeRepos ?? []).includes(p.cwd)) this.data.worktreeRepos = [...(this.data.worktreeRepos ?? []), p.cwd];
        this.remember(p.agentCwd);
        this.touch(t, true);
        save(this.data, true);
        return t;
      });
    } finally {
      this.creating.delete(tid);
    }
    // 锁外面：按 .worktreeinclude 复制被忽略的文件（.env 之类；可能要一会儿），再在后台跑 setup（先复制好，setup 可能要用）
    const w = t.worktree;
    // 删任务时 removeAfterStop 等这次复制停下（任务删了，复制在下一条之前就停）
    const copying = copyIncluded(p.cwd, w.dir, { alive: () => this.task(tid) === t }).catch(() => null);
    this.including.set(tid, copying);
    let inc: WorktreeInclude | null;
    try { inc = await copying; } finally { if (this.including.get(tid) === copying) this.including.delete(tid); }
    // 复制的这段时间任务被删了：不再记、不再跑
    if (this.task(tid) !== t) return t;
    if (inc) { w.included = inc; this.publish(t); }
    if (read.error) this.note(t, 'note.wtScriptsBad', { reason: read.error.slice(0, 500) });
    if (w.setup?.state === 'running') {
      // 允许过：直接跑（startSetup 重新记 running 和开始时间）
      delete w.setup;
      this.startSetup(t);
    }
    return t;
  }

  /** 复制任务（接口用）：导入的会话先把历史消息准备好，复制出来的那份也有 */
  async duplicate(taskId: string): Promise<Task> {
    const src = this.task(taskId);
    if (src?.imported?.pending) await this.loadImported(src);
    return this.duplicateTask(taskId);
  }

  /** 复制任务：消息、批注原样复制；各 agent 的会话下次运行时分叉，两边各走各的 */
  duplicateTask(taskId: string): Task {
    const src = this.task(taskId);
    if (!src) throw new Error('task-not-found');
    // 独立副本任务：复制出来的会和原来的共用一个副本，暂不支持
    if (src.worktree) throw new GitError('worktree-duplicate');
    const copy: Task = JSON.parse(JSON.stringify(src));
    copy.id = id();
    copy.title = src.title ? `${src.title} (2)` : '';
    copy.titled = src.titled;
    copy.createdAt = copy.updatedAt = Date.now();
    copy.forked = Object.keys(src.sessions) as AgentId[];
    delete copy.pinned;
    delete copy.paused;
    copy.attachments = [];
    // 导入的会话的复制：不再是“导入的”（下次运行分叉出新会话，不接着原来的）；历史消息跟着任务存在 state.json 里，
    // 开头的说明换成“复制的”
    if (copy.imported) {
      const from = copy.imported.agent;
      delete copy.imported;
      for (const m of copy.messages) if (m.kind === 'note' && m.key === 'hist.from') { m.key = 'hist.copied'; m.vars = { agent: from }; }
    }
    for (const m of copy.messages) {
      if (m.kind === 'flow' && m.live) m.live = false;
      if (m.kind !== 'agent') continue;
      if (m.status === 'running') m.status = 'stopped';
      for (const a of m.approvals ?? []) if (a.state === 'pending') a.state = 'decline';
      // 复制出来的那份收不到这些子 agent 的消息了
      markLost(m.agents);
    }
    this.data.tasks.push(copy);
    save(this.data);
    this.emit('state', this.state());
    return copy;
  }

  updateTask(taskId: string, patch: { title?: string; pinned?: boolean }) {
    const t = this.task(taskId);
    if (!t) throw new Error('task-not-found');
    if (typeof patch.title === 'string') {
      const title = patch.title.replace(/\s+/g, ' ').trim().slice(0, 120);
      if (title) { t.title = title; t.titled = true; }
    }
    if (typeof patch.pinned === 'boolean') { if (patch.pinned) t.pinned = true; else delete t.pinned; }
    save(this.data);
    this.emit('state', this.state());
  }

  deleteTask(taskId: string) {
    this.stop(taskId);
    // 还在跑的 setup：先结束（整棵进程树），removeAfterStop 等它结束再跑 teardown、删副本
    this.setups.get(taskId)?.ctrl.abort();
    const t = this.task(taskId);
    // 独立副本：记下要删的（任务删了之后也在），等运行停下、终端关掉后存快照、删掉
    if (t?.worktree) {
      const job = this.removalJob(t);
      this.data.pendingRemovals = [...(this.data.pendingRemovals ?? []).filter((x) => x.taskId !== taskId), job];
      void this.removeAfterStop(taskId, job);
    }
    if (t) { void this.forgetStopped(t); void this.forgetPaused(t); this.forgetSessions(t); if (t.imported) dropHistory(t.id); }
    this.data.tasks = this.data.tasks.filter((t) => t.id !== taskId);
    // agent 地图的详细内容：复制出来的任务和原来的共用（消息 id 一样），都删了才删
    if (t) {
      const used = new Set(this.data.tasks.flatMap((x) => x.messages.map((m) => m.id)));
      removeAgentMaps(t.messages.flatMap((m) => (m.kind === 'agent' && m.agents?.length && !used.has(m.id) ? [m.id] : [])));
    }
    save(this.data);
    // 任务的终端跟着关掉（app.ts 监听）
    this.emit('task-deleted', taskId);
    this.emit('state', this.state());
  }

  // ---------- 运行 agent ----------

  private push<M extends Message>(t: Task, m: M): M {
    t.messages.push(m);
    this.touch(t, true);
    return m;
  }

  private note(t: Task, key: string, vars?: Record<string, string>) {
    this.push(t, { kind: 'note', id: id(), at: Date.now(), key, vars });
  }

  private isBusy(taskId: string, agent: AgentId) {
    // 在等副本 setup 的运行也算（还不在 running 里，setup 跑完就开始）
    return [...this.running.values(), ...this.setupWaiting.values()].some((r) => r.taskId === taskId && r.agent === agent);
  }

  /** 这个项目里有没有任务在跑（含流程两步之间、并行分支的工作副本还在时）：切换 / 新建分支、Git 视图里的拉取 / 丢弃前检查 */
  busyIn(cwd: string): boolean {
    const norm = (p: string) => {
      const x = p.replace(/[\\/]+$/, '');
      return process.platform === 'win32' ? x.replace(/\//g, '\\').toLowerCase() : x;
    };
    const want = norm(cwd);
    const ids = new Set([...this.running.values(), ...this.setupWaiting.values()].map((r) => r.taskId));
    for (const [taskId, n] of this.activeFlows) if (n > 0) ids.add(taskId);
    // 并行分支还等着挑选（停在提问或被停下）：选中的那个之后会打到工作区上，拉取、丢弃、切分支会和它打架
    for (const runs of [this.pausedRuns, this.stoppedRuns]) for (const [taskId, r] of runs) if (r.branches?.length) ids.add(taskId);
    return [...ids].some((taskId) => {
      const t = this.task(taskId);
      // 独立副本任务只占着它自己的副本，不占项目文件夹
      return !!t && norm(this.workDir(t)) === want;
    });
  }

  /** 正在执行的流程（按任务计数）：两步之间不在 running 里，但还会动工作区 */
  private activeFlows = new Map<string, number>();
  /** 运行中的消息的 agent 地图（结束后从文件读详细内容） */
  private maps = new Map<string, AgentMapFold>();
  private transcriptDeps: { home: (agent: AgentId, exe?: string) => string | undefined; run: ScriptRunner };
  private agStatus: (exe: string, env?: ProjectEnv | null, cwd?: string) => Promise<SignInState>;
  /** 问过、登录了的 agy（哪个程序、在哪运行）→ 到什么时候不用再问 */
  private agSignedIn = new Map<string, number>();

  private agKey = (exe: string, env: ProjectEnv | null) => `${env ? `${env.kind}:${env.kind === 'wsl' ? env.distro : env.host}` : 'local'}|${exe}`;

  /**
   * 这个 agy 没登录（问不出来的算登录了，照常运行）。登录了的 10 分钟内不再问；
   * 期间有一次运行没拿到会话就出错、停下了，就忘掉（可能是登出了，卡在登录页上被停下）
   */
  private async agSignedOut(exe: string, env: ProjectEnv | null, cwd?: string): Promise<boolean> {
    const key = this.agKey(exe, env);
    if ((this.agSignedIn.get(key) ?? 0) > Date.now()) return false;
    const s = await this.agStatus(exe, env, cwd);
    if (s === 'in') this.agSignedIn.set(key, Date.now() + 10 * 60_000);
    else this.agSignedIn.delete(key);
    return s === 'out';
  }

  /**
   * 在这台机器上开一个终端运行 Antigravity 的登录命令（运行时发现没登录的那条消息里记着）。
   * AGA 自己在 WSL 里时，终端是 Windows 的：发行版里的程序经过 wsl.exe 运行
   */
  async openSignIn(taskId: string, messageId: string): Promise<void> {
    const m = this.task(taskId)?.messages.find((x): x is AgentMessage => x.kind === 'agent' && x.id === messageId);
    const run = m?.signIn?.run;
    if (!run) throw new Error('not-found');
    await this.openRun(run);
  }

  /** 这一步用的模型、强度、加速、Ultracode：流程里指定了就用流程的，否则用设置里的 */
  private choice(agent: AgentId, step?: Pick<FlowStep, 'model' | 'effort' | 'fast' | 'ultracode'>) {
    const d = this.data.settings.models[agent] ?? { model: '', effort: '' };
    const model = step?.model || d.model || undefined;
    const effort = (step?.model ? step.effort : step?.effort || d.effort) || undefined;
    const fast = step?.fast ? true : d.fast;
    // Ultracode 只有 Claude Code 有
    const ultracode = agent === 'cc' && !!(step?.ultracode || d.ultracode);
    return { model, effort, fast, ultracode };
  }

  /**
   * 交给引擎的模型和强度（运行步骤、画流程共用）：
   * - Antigravity 的强度写在模型名里：把“模型 + 强度”拼回完整的模型名，不再单独传强度
   * - 命令行 agent、用户的 ACP agent（checkList 时）：选的模型已经不在账号的列表里时，改用它自己的默认模型（unavailable）；
   *   强度只在选的模型（没选时是它的默认模型）支持这一档时才带上（模型列表里每个模型各有各的强度）
   */
  private async engineModel(agent: AgentId, model: string | undefined, effort: string | undefined, checkList = true):
    Promise<{ model?: string; effort?: string; unavailable?: boolean; effortDropped?: boolean }> {
    const custom = this.custom(agent);
    const user = this.user(agent);
    if (agent === 'ag' && model) {
      const cat = await this.models('ag').catch(() => null);
      return { model: agyModelId(cat?.models.find((x) => x.id === model), model, effort ?? ''), effort: undefined };
    }
    if (!(custom || user) || !checkList || !(effort || ((custom?.modelReader || custom?.acp || user) && model))) return { model, effort };
    const cat = custom?.modelReader || custom?.acp || user ? await this.models(agent).catch(() => null) : null;
    const out: { model?: string; effort?: string; unavailable?: boolean; effortDropped?: boolean } = { model, effort };
    if (model && cat?.complete && !cat.error && !cat.models.some((x) => x.id === model)) { out.model = undefined; out.unavailable = true; }
    const option = modelOptionFor(cat, out.model);
    if (effort && !option?.efforts.includes(effort)) { out.effort = undefined; out.effortDropped = true; }
    return out;
  }

  /**
   * 交给第一次加入这个任务的 agent 的之前的对话：这次运行之前的用户消息和 agent 的回复（导入的历史会话也算），
   * 从新往旧放，放到 budget 个字为止，按时间顺序返回。不放：这次运行所在的流程 / 并行对比里的（流程自己会传计划、意见），
   * 触发这次运行的那条用户消息（已经在请求里），提示、没做完的运行。一条都没有时返回 null。
   * 导入的 Claude Code 会话再附上完整记录的路径（agent 在同一个环境里能读到的写法），想看细节可以自己读
   */
  private earlierConversation(t: Task, m: AgentMessage, agent: AgentId, budget: number, since = false, winFallback = false): { items: EarlierItem[]; omitted: boolean; since?: true; transcript?: string; from?: AgentId } | null {
    if (budget < EARLIER_MIN) return null;
    if (since && m.role !== 'exec' && m.role !== 'plan' && m.role !== 'answer') return null;
    const msgs = t.messages;
    let cut = msgs.indexOf(m);
    if (cut < 0) cut = msgs.length;
    const group = m.flowId ?? m.compareId;
    if (group) {
      const first = msgs.findIndex((x) => ((x.kind === 'flow' || x.kind === 'compare') && x.id === group) || (x.kind === 'agent' && (x.flowId === group || x.compareId === group)));
      if (first >= 0 && first < cut) cut = first;
    }
    if (cut > 0 && msgs[cut - 1].kind === 'user') cut--;
    // 续接的：从它在现在这个会话里上次运行之后算起（没启动就出错的、新开会话的总结和并行分支不算：那些不在这个会话里）。
    // 上次运行就在这次的流程 / 并行对比里：流程自己会传，不放。之后没有别的 agent 说过话也不用放。
    // 不放：审查意见（由“改这几条”的请求明确交给执行者，再放一遍会把忽略的也带上）；
    // 它自己也回答过的那组并行对比里别人的回答（采用它的方案时，“上面的方案”会被看成别人的）
    let start = 0;
    const own = new Set<string>();
    if (since) {
      const session = t.sessions[agent];
      const imp = t.imported;
      // 导入的历史消息算在导入的那个会话里；复制出来的任务没有 imported，它的会话是从那个会话分叉来的，也算
      const ranHere = (x: Message) => x.kind === 'agent' && x.agent === agent
        && (x.trace?.session === session || (!!x.hist && (!imp || (imp.agent === agent && imp.session === session))));
      const here = msgs.indexOf(m) < 0 ? msgs.length : msgs.indexOf(m);
      let last = -1;
      for (let i = here - 1; i >= 0; i--) if (ranHere(msgs[i])) { last = i; break; }
      if (last < 0 || last >= cut) return null;
      start = last + 1;
      for (const x of msgs) if (x.kind === 'agent' && x.compareId && ranHere(x)) own.add(x.compareId);
    }
    const skip = (x: Message) => since && x.kind === 'agent' && (x.role === 'review' || (!!x.compareId && own.has(x.compareId)));
    if (since && !msgs.slice(start, cut).some((x) => x.kind === 'agent' && x.agent !== agent && x.status === 'done' && x.text.trim() && !skip(x))) return null;
    const items: EarlierItem[] = [];
    let used = 0;
    let omitted = false;
    for (let i = cut - 1; i >= start; i--) {
      const x = msgs[i];
      if (x.kind === 'note' && x.key === 'hist.earlier') omitted = true;
      if (skip(x)) continue;
      let it: EarlierItem | null = null;
      if (x.kind === 'user' && x.text.trim()) it = { who: 'user', text: clipText(x.text.trim(), EARLIER_USER_MAX) };
      else if (x.kind === 'agent' && x.status === 'done') {
        const text = x.role === 'review' && x.review ? [x.review.verdict === 'pass' ? 'Review: pass' : 'Review: changes requested', x.review.summary ?? '', ...x.review.items.map((r) => `- ${r.title}`)].filter(Boolean).join('\n') : x.text.trim();
        if (text) it = { who: x.agent, text: clipText(text, EARLIER_AGENT_MAX) };
      }
      if (!it) continue;
      // 每条前面的“### 名字”和空行也算进篇幅
      const cost = it.text.length + (it.who === 'user' ? 8 : (AGENT_NAMES[it.who] ?? it.who).length + 6);
      if (used + cost > budget) { omitted = true; break; }
      items.unshift(it);
      used += cost;
    }
    if (!items.length) return null;
    if (since) return { items, omitted, since: true };
    const imp = t.imported;
    let transcript: string | undefined;
    if (imp?.agent === 'cc' && imp.dir && msgs.some((x) => x.kind === 'agent' && x.hist)) {
      const local = join(imp.home, 'projects', imp.dir, `${imp.session}.jsonl`);
      if (existsSync(local)) {
        // agent 在 WSL 里运行：\\wsl.localhost\… 换成发行版里的路径；在 Windows 版程序里运行（包括 WSL 项目退回用 Windows 版的）：换成 Windows 路径；
        // SSH 上的读不到本机的，不给
        const inWsl = t.env?.kind === 'wsl' && !winFallback;
        const unc = inWsl ? parseWslUnc(local) : null;
        transcript = t.env?.kind === 'ssh' ? undefined
          : inWsl ? (unc ? unc.path : local.startsWith('/') ? local : undefined)
          : winFallback ? toAgentPath(local)
          : this.paths[agent] && windowsProgramUnderWsl(this.paths[agent]!) ? toAgentPath(local) : local;
      }
    }
    return { items, omitted, ...(transcript ? { transcript } : {}), ...(imp && msgs.some((x) => x.kind === 'agent' && x.hist) ? { from: imp.agent } : {}) };
  }

  /** 运行一个 agent，把它的输出写进一条消息；结束后返回这条消息 */
  private async run(t: Task, agent: AgentId, role: AgentMessage['role'], prompt: string, extra?: Partial<AgentMessage>,
    opts: {
      step?: Pick<FlowStep, 'model' | 'effort' | 'fast' | 'ultracode'>; instructions?: string;
      /** 并行分支：在这个工作副本里运行（本机路径和交给 agent 的路径），用新会话、不记会话 */
      dir?: { cwd: string; agentCwd: string };
      /** 不续接、也不记下会话（同一组里同一个 agent 出现第二次时） */
      fresh?: boolean;
      /** 不让 agent 向用户提问（并行运行时） */
      noQuestion?: boolean;
      /** 不用加速和 Ultracode（每轮结束后的总结：一次性的小活） */
      light?: boolean;
    } = {}): Promise<AgentMessage> {
    // 开始新的运行：之前停下的那次不再继续
    await this.forgetStopped(t);
    const fresh = !!(opts.fresh || opts.dir);
    // 实际干活的地方：并行分支的临时副本，或任务的独立副本，或项目本身
    const w = this.workView(t);
    const cwd = opts.dir?.cwd ?? w.cwd;
    const custom = this.custom(agent);
    // 用户自己添加的 ACP agent
    const user = this.user(agent);
    const c = this.choice(agent, opts.step);
    if (opts.light) { c.fast = false; c.ultracode = false; }
    const m = this.push<AgentMessage>(t, {
      kind: 'agent', id: id(), at: Date.now(), agent, role, status: 'running', text: '', tools: [], warnings: [],
      model: c.model, effort: c.effort, ...(c.fast ? { fast: true } : {}), ...(c.ultracode ? { ultracode: true } : {}),
      ...extra,
    });
    // 独立副本的文件夹不见了：不在不存在的目录里启动
    if (t.worktree && !opts.dir && !this.checkWorktree(t)) {
      m.status = 'error'; m.error = 'worktree-missing'; m.endedAt = Date.now();
      this.touch(t, true);
      return m;
    }
    // 副本的 setup 还在跑（npm ci 之类）：先等它（等允许、失败了的不等）；等的时候用户点了停止就不跑了。
    // 等的这段时间这个 agent 算忙（isBusy），别的入口不能再起一个续接同一个会话的运行
    if (t.worktree && !opts.dir) {
      this.setupWaiting.set(m.id, { taskId: t.id, agent });
      let ok: boolean;
      try { ok = await this.waitSetup(t); } finally { this.setupWaiting.delete(m.id); }
      if (!ok) {
        m.status = 'stopped'; m.endedAt = Date.now();
        this.touch(t, true);
        return m;
      }
    }
    // 用户的 ACP agent 只在本机运行：SSH 项目用不了
    if (user && t.env?.kind === 'ssh') {
      m.status = 'error'; m.error = 'ssh-custom'; m.endedAt = Date.now();
      this.touch(t, true);
      return m;
    }
    // WSL / SSH 项目：用发行版里或远程主机上的 agent（命令行 agent 也一样）
    const found = t.env ? await this.envAgents(t.env) : undefined;
    const wslExe = found?.paths[agent];
    // 发行版里没装的命令行 agent：退回用 Windows 版，在 \\wsl.localhost\… 路径上运行（用 Windows 的工具，给出提示）。
    // 内置的三个不退回（登录、会话各自分开，Antigravity 还会弹浏览器登录页）；SSH 项目本机的命令行够不着远程目录
    // 用户的 ACP agent 在 WSL 项目里同样用本机（Windows 那边）的
    const winFallback = !!((custom || user) && t.env?.kind === 'wsl' && !wslExe && this.paths[agent] && this.windowsCliOnWsl);
    if (t.env && !wslExe && !winFallback) {
      const remote = t.env.kind === 'ssh';
      m.status = 'error'; m.error = remote ? ((found as SshAgents).error ?? 'ssh-missing') : 'wsl-missing'; m.endedAt = Date.now();
      if (remote && (found as SshAgents).detail) m.warnings.push((found as SshAgents).detail!.slice(0, 500));
      this.touch(t, true);
      return m;
    }
    if (!t.env) this.ensureEngine(agent);
    if (!t.env && !this.paths[agent]) {
      m.status = 'error'; m.error = 'missing'; m.endedAt = Date.now();
      this.touch(t, true);
      return m;
    }
    // 用本机的命令行（也包括 WSL 项目退回用 Windows 版的），它要 Node.js 却找不到 node
    if ((!t.env || winFallback) && this.noNode[agent]) {
      m.status = 'error'; m.error = 'no-node'; m.endedAt = Date.now();
      this.touch(t, true);
      return m;
    }
    // 项目在 WSL 文件系统里、却用 Windows 版时，Antigravity 找不到缓存的登录，会弹出浏览器登录页：直接拦下
    if (agent === 'ag' && !t.env && platform === 'wsl' && !isOnWindowsDrive(cwd)) {
      m.status = 'error'; m.error = 'wsl-path'; m.endedAt = Date.now();
      this.touch(t, true);
      return m;
    }
    // Antigravity 没登录：运行时它会打开浏览器登录页、等着把验证码粘贴回终端，AGA 这里没地方粘贴，会一直卡着。
    // 先问一句（在这次要运行的地方问这次要用的 agy），没登录就直接结束，告诉用户在哪里运行什么命令登录
    if (agent === 'ag' && !custom && !user && !(this.replay && this.replay.agent === agent && !t.env)) {
      const agEnv = winFallback ? null : t.env ?? null;
      const agExe = agEnv ? wslExe : this.paths.ag;
      // 本机运行时在这次运行的目录里问（WSL 里的 Windows 版 agy 要在 Windows 盘上才读得到登录）
      const askCwd = agEnv ? undefined : cwd;
      if (agExe && (await this.agSignedOut(agExe, agEnv, askCwd))) {
        m.status = 'error'; m.error = 'ag-signin'; m.signIn = signInCommand(agExe, agEnv); m.endedAt = Date.now();
        this.touch(t, true);
        return m;
      }
    }
    const write = role === 'exec';
    // WSL / SSH 里的命令行不是读列表的那个：不按本机的模型列表检查
    const em = await this.engineModel(agent, c.model, c.effort, !(t.env && !winFallback));
    if (em.unavailable) { m.warnings.push(`model-unavailable:${c.model}`); delete m.model; }
    if (em.effortDropped) delete m.effort;
    const engineModel = em.model;
    const engineEffort = em.effort;
    // 开发用的回放（AGA_DEV_REPLAY）：这一步按录音回放，不运行真的 agent
    const replaying = !!this.replay && this.replay.agent === agent && !t.env && !custom && !user;
    // 会话归到 Codex / Antigravity 里同名的项目下（回放的步骤没有真的会话）
    // 并行分支、独立副本不归到 Codex / Antigravity 的项目里（不在项目文件夹里）
    // 从这个 agent 导入的会话是用户自己的：不挪到 AGA 建的项目里
    const projectId = (agent !== 'cx' && agent !== 'ag') || t.env || opts.dir || t.worktree || replaying || t.imported?.agent === agent ? undefined : await this.appProject(agent, t.agentCwd);
    // 需要用户做决定时用 AGA 的提问格式（审查和并行回答不提问）
    const asks = (role === 'exec' || role === 'plan') && !opts.noQuestion;
    const runCwd = opts.dir?.agentCwd ?? (w.env && !winFallback ? w.env.path : w.agentCwd);
    // 项目的额外文件夹：按任务的项目现查（独立副本、导入、复制出来的任务都一样），换成这次运行的 agent 认得的写法
    // 独立副本任务：仓库里的（项目是子文件夹时的兄弟文件夹）换成副本里的那份，不给原来的
    const stored = foldersOf(this.data.settings, t.agentCwd);
    const addDirs = runDirs(t.worktree && stored.length ? inWorktree(stored, {
      top: repoTopLocal(t.cwd, t.worktree.sub), dir: t.worktree.dir, toLocal: toLocalPath, toStored: toAgentPath, real: realDir, isDir,
    }) : stored, {
      env: winFallback ? null : w.env, cwd: runCwd,
      windowsForm: winFallback || platform === 'windows' || (!w.env && !!this.paths[agent] && windowsProgramUnderWsl(this.paths[agent]!)),
      selfDistro: platform === 'wsl' ? process.env.WSL_DISTRO_NAME ?? '' : '', toLocal: toLocalPath, toWin: toAgentPath,
    });
    const wtNote = t.worktree && !opts.dir && (role === 'exec' || role === 'plan')
      ? worktreeNote(this.data.settings.lang, { branch: t.worktree.branch, dir: w.env && !winFallback ? w.env.path : w.agentCwd, extra: addDirs.length > 0 }) : '';
    const instructions = [opts.instructions, wtNote, foldersNote(this.data.settings.lang, addDirs, write), asks ? questionNote(this.data.settings.lang) : '',
      role === 'exec' || role === 'plan' ? nextNote(this.data.settings.lang) : '',
      // 执行时：几步的工作记进待办列表（界面上显示成进度）。只给自带待办工具的 Claude Code、Codex
      // （codex exec 那条路径不带说明，不加）
      role === 'exec' && !custom && (agent === 'cc' || (agent === 'cx' && !process.env.AGA_CODEX_EXEC)) ? planNote(this.data.settings.lang, agent) : '',
      // 还没有像样的标题：让这次运行顺便起一个（审查、总结不起）
      role !== 'review' && role !== 'summary' && !t.titled ? titleNote(this.data.settings.lang) : '']
      .filter(Boolean).join('\n\n') || undefined;
    // 第一次在这个任务里运行的 agent（没有自己的会话、并行分支的新会话、复制任务后接不上原会话的）：
    // 任务里之前的对话放在这次的请求前面（见 earlierConversation）。有了会话以后续接就行，不再放
    // 复制的任务：Claude Code 和 Codex（app-server）分叉时带着原来的对话；别的开新会话，要放
    const forkKeeps = agent === 'cc' || (agent === 'cx' && !custom && !process.env.AGA_CODEX_EXEC);
    const joining = (role === 'exec' || role === 'plan' || role === 'answer')
      && (fresh || !t.sessions[agent] || (!!t.forked?.includes(agent) && !forkKeeps));
    // 已经有会话的（续接）：它上次回复之后别的 agent 做过的（中间换过 agent），也放上；只有它自己和用户的话时不放（都在会话里）
    const earlier = this.earlierConversation(t, m, agent, earlierBudget(prompt, instructions), !joining, winFallback);
    const sent = earlier ? earlierConversationPrompt(this.data.settings.lang, earlier.items, earlier, prompt) : prompt;
    // 记下运行前的文件，结束后比较出新建、改过的文件
    const before = write ? await projectFiles(cwd, opts.dir ? undefined : w.env, '', 5000) : null;
    // 提到的图片附件直接交给能看图的引擎（Claude、Codex）；其他附件 agent 按路径自己打开
    const images = this.attachedImages(w, prompt);
    // 用户 agent 的命令本来就是这个 Linux 里的程序（AGA 自己在 WSL 里运行时）：不是“用了 Windows 版”，不提示
    if (winFallback && (!user || platform === 'windows' || windowsProgramUnderWsl(this.paths[agent]!))) m.warnings.push('wsl-windows-cli');
    // agent 地图：这一步启动的子 agent、工作流、后台命令
    const map = new AgentMapFold(m.id);
    this.maps.set(m.id, map);
    const traceCwd = opts.dir?.agentCwd ?? (w.env && !winFallback ? w.env.path : w.agentCwd);
    // 会话记录写在哪：WSL / SSH 里的由那边算；本机的记下引擎的数据目录（以后设置变了也找得到）
    const inEnv = !!t.env && !winFallback;
    const traceHome = inEnv ? undefined : this.transcriptDeps.home(agent, this.paths[agent] ?? undefined);
    const traceWhere: Pick<RunTrace, 'home' | 'env'> = inEnv ? { env: true } : traceHome ? { home: traceHome } : {};
    // 回放的步骤不报告会话（录下的不能续接），但地图照样实时更新：一开始就记上
    if (replaying) m.trace = { cwd: traceCwd, map: 1 };
    // Antigravity：子 agent 的状态、用时、用量、工具和结果不在输出里，从它自己写在磁盘上的记录里补上（见 agEnrich.ts）。
    // 本机的运行中每 2 秒读一次；WSL / SSH 里的每读一次都要连过去，只在结束时读（最多 20 个）
    const agChanged = () => {
      m.agents = map.nodes;
      saveAgentMap(m.id, () => map.file());
      this.touch(t);
    };
    const agEnv = inEnv ? t.env : undefined;
    const enricher = agent !== 'ag' || custom ? null
      : agEnv ? agEnricher(map, (id, file) => readAgChildEnv(agEnv, id, file, this.transcriptDeps.run), agChanged, { maxFinal: 20 })
      : traceHome ? agEnricher(map, (id, file) => readAgChild(traceHome, id, file), agChanged, { pollMs: AG_POLL_MS })
      : null;
    const runFn: typeof this.runFn = replaying ? (_a, _p, o) => this.replay!.run(o) : this.runFn;
    const handle = runFn(agent, sent, {
      ...(images.length ? { images } : {}),
      ...(winFallback ? { exe: this.paths[agent]! } : w.env ? { env: w.env, exe: wslExe } : this.localExe(agent)),
      ...(custom ? { custom } : {}),
      ...(user ? { acp: this.acpOpts(agent) } : {}),
      // ACP：续接的会话上次结束时的累计花费（这一步的花费 = 结束时的累计 − 它）
      ...(!fresh && t.sessions[agent] && t.acpCost?.[agent]?.session === t.sessions[agent] ? { costBase: t.acpCost[agent]!.usd } : {}),
      cwd,
      write,
      resume: fresh ? undefined : t.sessions[agent],
      fork: fresh ? undefined : t.forked?.includes(agent),
      model: engineModel,
      effort: engineEffort,
      fast: c.fast,
      ...(c.ultracode ? { ultracode: true } : {}),
      instructions,
      projectId,
      permission: this.data.settings.permission,
      agentCwd: runCwd,
      ...(addDirs.length ? { addDirs } : {}),
      // 授权请求：先挂到消息上让界面显示，等用户点了再把决定交回给 agent
      onApproval: (req) => new Promise<ApprovalDecision>((resolve) => {
        const a: ApprovalRequest = {
          id: id(), kind: req.kind, detail: req.detail, reason: req.reason, state: 'pending',
          ...(req.title ? { title: req.title.slice(0, 200) } : {}), ...(req.scope ? { scope: req.scope } : {}),
        };
        (m.approvals ??= []).push(a);
        this.approvals.set(a.id, { taskId: t.id, messageId: m.id, resolve });
        this.touch(t, true);
      }),
      onEvent: (e) => {
        if (e.kind === 'node' || e.kind === 'node-tool' || e.kind === 'node-text') {
          // 没变化的不推给界面（进度事件很多）
          if (!map.apply(e)) return;
          m.agents = map.nodes;
          if (map.dropped) m.agentsDropped = map.dropped;
          saveAgentMap(m.id, () => map.file());
          this.touch(t);
          // Antigravity 的子 agent 启动好了（有了自己的会话编号）：之后去读它的记录
          enricher?.saw(e);
          return;
        }
        if (e.kind === 'session') {
          // 记下会话（并行分支、新开的会话也记，以后读子 agent 的完整记录用）
          m.trace = { session: e.id, cwd: traceCwd, map: e.map ? 1 : 0, ...traceWhere };
          // 续接不了的（命令行 agent，例如 WorkBuddy）：只记在消息上。记成任务的会话的话，
          // 重启后这一步会被当作中断、下一次运行还会带上续接提示，而这条路径根本没有续接
          if (fresh) return;
          if (e.resumable === false) { this.touch(t); return; }
          t.sessions[agent] = e.id;
          this.sessionOf.set(m, e.id);
          if (t.forked?.includes(agent)) t.forked = t.forked.filter((a) => a !== agent);
        }
        else if (e.kind === 'text') m.text += e.delta ? e.text : (m.text ? '\n\n' : '') + e.text;
        else if (e.kind === 'tool') {
          const node = map.resolve(e.node);
          m.tools.push({ name: e.name, detail: e.detail, ...(e.desc ? { desc: e.desc } : {}), ...(node ? { node } : {}) });
        }
        else if (e.kind === 'plan') m.plan = e.items;
        else if (e.kind === 'warn') m.warnings.push(e.text);
        else if (e.kind === 'question') m.question = e.question;
        else if (e.kind === 'limits') this.setLimits(agent, { windows: e.windows, plan: e.plan, resetCredits: e.resetCredits }, true);
        this.touch(t);
      },
    });
    this.running.set(m.id, { taskId: t.id, agent, handle });
    // 流程里这一步还没启动时（算改动、找环境里的 agent……）用户点了停止：stop() 那时找不到在跑的 agent，只记了下来。
    // 马上停下，免得流程最后一步（或每轮的总结）照样跑完、停止就这么丢了。记号留着给这一组别的分支，流程结束时清掉
    if (extra?.flowId && this.stopAsked.has(t.id) && this.activeFlows.get(t.id)) handle.stop();
    this.emit('state', this.state());
    const r = await handle.done;
    this.running.delete(m.id);
    // Antigravity：先把每个子 agent 的记录再读一遍（结束那一刻记录可能刚写完），读出来已经结束的按记录算
    await enricher?.finish();
    // 还开着的子 agent 跟着结束了；详细内容马上写下去
    map.finish();
    if (map.nodes.length) { m.agents = map.nodes; saveAgentMap(m.id, () => map.file(), true); }
    this.maps.delete(m.id);
    // 结束时还没回答的授权请求：视为拒绝
    for (const a of m.approvals ?? []) {
      if (a.state !== 'pending') continue;
      a.state = 'decline';
      this.approvals.get(a.id)?.resolve('decline');
      this.approvals.delete(a.id);
    }
    if (r.session && !fresh) { t.sessions[agent] = r.session; this.sessionOf.set(m, r.session); }
    // ACP：记下会话到这里累计的花费（下次续接时减掉）
    if (r.session && !fresh && typeof r.costTotal === 'number') (t.acpCost ??= {})[agent] = { session: r.session, usd: r.costTotal };
    // stream-json 的命令行 agent 没报会话（不认这个参数的旧版本）：这一步没有 agent 地图
    if (custom?.format === 'claude-stream' && !m.trace) m.trace = { cwd: traceCwd, map: 0, ...traceWhere };
    if (!m.text && r.text) m.text = r.text;
    m.endedAt = Date.now();
    if (r.ok) m.status = 'done';
    else if (r.error === 'stopped') m.status = 'stopped';
    else { m.status = 'error'; m.error = r.error; }
    // Antigravity 没拿到会话就出错、停下了：下次运行前重新问登录了没有（可能登出了）
    if (agent === 'ag' && !custom && !user && m.status !== 'done' && !r.session) {
      const exe = winFallback || !t.env ? this.paths.ag : wslExe;
      if (exe) this.agSignedIn.delete(this.agKey(exe, winFallback ? null : t.env ?? null));
    }
    // WSL 里的 agent 有自己的登录：没登录时提示在 WSL 里登录一次
    if (t.env && !winFallback && m.status === 'error' && (r.loggedOut || /auth|login|log in|sign in|credential|401/i.test(r.error ?? ''))) m.error = t.env.kind === 'ssh' ? 'ssh-login' : 'wsl-login';
    if (r.usage) m.usage = r.usage;
    if (r.subUsage) m.usageSub = r.subUsage;
    // 账号的总用量算上子 agent 的（和实际消耗的额度一致）
    this.addUsage(agent, m.model || 'default', sumUsage(r.usage, r.subUsage), m.endedAt - m.at);
    // 回复末尾的提问块：取出来显示成选项卡片
    if (m.status === 'done' && role !== 'review' && role !== 'summary') {
      const q = parseQuestion(m.text);
      if (q) { m.question = q.question; m.text = q.text; }
    }
    // 标题块：从正文里去掉；任务还没有标题时用它（并行回答时先到的那个算）
    const ti = parseTitle(m.text);
    if (ti) {
      m.text = ti.text;
      if (ti.title && !t.titled) { t.title = ti.title; t.titled = true; }
    }
    // 回复末尾的下一步建议：从正文里去掉，单独存
    if (role !== 'review' && role !== 'summary') {
      const n = parseNext(m.text);
      if (n) { m.text = n.text; if (n.suggestion && !m.question) m.suggestion = n.suggestion; }
    }
    // 记下连接状态
    if (t.env && !winFallback) { /* WSL 里的登录状态和 Windows 版无关，不改连接状态 */ }
    else if (r.ok) this.data.health[agent] = { health: 'ready', at: Date.now() };
    else if (r.loggedOut) this.data.health[agent] = { health: 'logged-out', detail: r.error, at: Date.now() };
    if (write && m.status !== 'error') {
      const diff = await fullDiff(cwd);
      m.diffStat = diffStat(diff);
    }
    if (before && m.status !== 'error') {
      // 空列表也记下：界面据此只显示这次运行动过的文件
      const fenv = opts.dir ? undefined : w.env;
      const [after, gi] = await Promise.all([projectFiles(cwd, fenv, '', 5000), projectGitignore(cwd, fenv)]);
      // .gitignore 里忽略的（构建输出）不算；git 在管的（diff 里有的）照样算，就算规则匹配上
      const ig = gitignoreSet(gi);
      const inDiff = new Set((m.diffStat ?? []).map((f) => f.path));
      m.files = touchedFiles(before, after, 30, (p) => !inDiff.has(p) && ig(p));
    }
    if (write && t.worktree && !opts.dir) await this.refreshWorktreeCounts(t);
    this.touch(t, true);
    return m;
  }

  private setTitle(t: Task, text: string) {
    if (!t.title) t.title = text.replace(/\s+/g, ' ').trim().slice(0, 48);
  }

  /** 把任务交给执行者；做完后按设置自动交给审查者 */
  async send(taskId: string, text: string, executor: AgentId, reviewer: AgentId | null) {
    return this.runFlow(taskId, text, simpleSteps(executor, reviewer), { source: 'manual' });
  }

  /**
   * 按流程执行：每一步交给对应的 agent；审查不通过且画了回边时，回到那一步重做（最多 maxLoops 次）。
   * agent 提问时流程暂停，用户回答后从这一步继续。
   */
  async runFlow(taskId: string, text: string, steps: FlowStep[], o: { source: 'auto' | 'manual'; name?: string; maxLoops?: number; ref?: string }) {
    const t = this.task(taskId);
    if (!t) throw new Error('task-not-found');
    if (!steps.length) throw new Error('bad-request');
    for (const a of new Set(steps.map((s) => s.agent))) if (this.isBusy(t.id, a)) throw new Error('agent-busy');
    // 导入的历史会话还没转换：先把以前的消息放上去，新的排在后面
    await this.loadImported(t);
    // 还没发出的文件批注随这条消息一起交给 agent
    const lang = this.data.settings.lang;
    const pending = (t.annotations ?? []).filter((a) => !a.sentIn);
    const files = (t.attachments ?? []).filter((a) => !a.sentIn);
    if (!text.trim() && !pending.length && !files.length) throw new Error('bad-request');
    const shown = text.trim() || (pending.length ? (lang === 'en' ? 'Make the changes in my annotations' : '按批注修改') : (lang === 'en' ? 'Take a look at the attached files' : '看看附件'));
    this.setTitle(t, text.trim() || files.map((a) => a.name).join(', ') || shown);
    t.paused = undefined;
    // 之前暂停 / 停下的运行不会再继续了：清掉它留下的工作副本，免得它挡住这次运行的清理
    await this.forgetPaused(t);
    await this.forgetStopped(t);
    const um = this.push(t, {
      kind: 'user', id: id(), at: Date.now(), text: text.trim(),
      ...(pending.length ? { annotations: pending.map((a) => ({ ...a })) } : {}),
      ...(files.length ? { attachments: files.map((a) => ({ ...a })) } : {}),
    });
    if (!um.text && !files.length) um.text = shown;
    for (const a of [...pending, ...files]) a.sentIn = um.id;
    text = [shown, pending.length ? annotationsPrompt(lang, pending) : '', files.length ? attachmentsPrompt(lang, files) : ''].filter(Boolean).join('\n\n');
    const maxLoops = o.maxLoops ?? this.data.settings.maxLoops;
    // 最常见的“一个做、一个审”不显示流程概览，和以前一样
    const plain = o.source === 'manual' && !o.name && !o.ref && steps.length <= 2 && steps[0].role === 'work' && (steps.length === 1 || steps[1].role === 'review') && steps.every((s) => s.loopTo == null);
    // 每次运行一个 id，写进这次的每条消息：界面据此只把这次的消息算进接力条
    const flowId = id();
    if (!plain) this.push<FlowMessage>(t, { kind: 'flow', id: flowId, at: Date.now(), name: o.name, steps, maxLoops, source: o.source, ...(o.ref ? { ref: o.ref } : {}), live: true });
    await this.continueFlow(t, { steps, index: 0, text, maxLoops, loops: 0, loopCounts: {}, fix: null, plan: null, last: null, notes: '', flowId });
  }

  /** 流程概览消息（不显示概览的运行没有） */
  private flowMsg(t: Task, r: FlowRun): FlowMessage | undefined {
    if (!r.flowId) return undefined;
    return t.messages.find((m): m is FlowMessage => m.kind === 'flow' && m.id === r.flowId);
  }

  /** 标记流程是否还在跑（两步之间也算） */
  private setLive(t: Task, r: FlowRun, live: boolean) {
    const f = this.flowMsg(t, r);
    if (!f || f.live === live) return;
    f.live = live;
    this.touch(t, true);
  }

  /** 每条消息带上：第几步、属于哪次运行。有流程概览时只有一步也标第 0 步 */
  private stamp(t: Task, r: FlowRun, i: number): Partial<AgentMessage> {
    const step = r.steps.length > 1 || this.flowMsg(t, r) ? i : undefined;
    return { ...(step != null ? { step } : {}), ...(r.flowId ? { flowId: r.flowId } : {}) };
  }

  private async continueFlow(t: Task, r: FlowRun) {
    this.setLive(t, r, true);
    this.activeFlows.set(t.id, (this.activeFlows.get(t.id) ?? 0) + 1);
    this.stopAsked.delete(t.id);
    try {
      while (r.index < r.steps.length) {
        // 用户在两步之间点了停止：停在下一步开始前，继续时从这一步做起
        if (this.stopAsked.delete(t.id)) {
          const last = this.lastAgentMsg(t);
          if (last) await this.markStopped(t, r, r.index, last);
          return;
        }
        const stage = stagesOf(r.steps).find((g) => r.index >= g.start && r.index < g.start + g.steps.length)!;
        let members = stage.steps.map((s, k) => ({ s, i: stage.start + k }));
        // 停在一组里按顺序做的某一步：继续时跳过前面已经做完的
        if (r.resumeAt && r.index > stage.start) members = members.filter((x) => x.i >= r.index);
        r.resumeAt = undefined;
        // 循环回到并行执行的一组、而且已经选出了分支：只让选中的那个修
        if (members.length > 1 && r.fix && r.winner?.stage === stage.start) {
          const w = members.filter((x) => x.s.nodeId === r.winner!.nodeId);
          if (w.length) members = w;
        }
        const res = members.length === 1 ? await this.runOne(t, r, members[0].s, members[0].i) : await this.runStage(t, r, members);
        if (res === 'halt') return;
        if (res === 'jump') continue;
        r.index = stage.start + stage.steps.length;
      }
      // 跑完了：按设置写一段这一轮的总结（出错、停下、等回答、审查等级叫停时都不写，那些都还能接着做）
      await this.summarizeRun(t, r);
    } finally {
      // 停在等用户回答的地方时保留分支；其他情况（结束、出错、停止）清掉工作副本。按这次运行判断，不按任务
      if (this.pausedRuns.get(t.id) !== r && this.stoppedRuns.get(t.id) !== r) await this.dropBranches(t, r);
      // 结束、出错、停下或等用户回答：不再算在跑
      this.setLive(t, r, false);
      const n = (this.activeFlows.get(t.id) ?? 1) - 1;
      if (n > 0) this.activeFlows.set(t.id, n); else { this.activeFlows.delete(t.id); this.stopAsked.delete(t.id); }
      // 计数减完再广播一次：防休眠等靠 state 事件重算“还有没有在跑”
      this.emit('state', this.state());
    }
  }

  private pausedRuns = new Map<string, FlowRun>();
  /** 两步之间点了停止的任务：下一步开始前停下 */
  private stopAsked = new Set<string>();
  /** 用户停下的运行（按任务）：点“继续”时接着跑 */
  private stoppedRuns = new Map<string, FlowRun>();
  /** 每条消息那次运行拿到的会话（新开会话的不记）：停下后继续时，只有它还是 agent 的当前会话才能“接着做” */
  private sessionOf = new WeakMap<AgentMessage, string>();

  /** 记下停在哪一步：内存里留着这次运行，任务上存一份（重启后也能继续） */
  private async markStopped(t: Task, r: FlowRun, index: number, m: AgentMessage, stage = false) {
    r.index = index;
    if (this.stoppedRuns.get(t.id) !== r) await this.forgetStopped(t);
    this.stoppedRuns.set(t.id, r);
    t.stopped = {
      messageId: m.id, steps: r.steps, index, text: r.text, maxLoops: r.maxLoops, loops: r.loops, loopCounts: { ...r.loopCounts }, flowId: r.flowId,
      ...(r.winner ? { winner: r.winner } : {}), fix: r.fix, plan: r.plan, last: r.last, notes: r.notes, ...(stage ? { stage: true } : {}),
      ...(this.sessionOf.get(m) ? { session: this.sessionOf.get(m) } : {}),
    };
    this.touch(t, true);
  }

  /** 停下的运行作废（开始了新的运行、删除任务）：删掉它留下的工作副本 */
  private async forgetStopped(t: Task) {
    const old = this.stoppedRuns.get(t.id);
    this.stoppedRuns.delete(t.id);
    t.stopped = undefined;
    if (old) await this.dropBranches(t, old);
  }

  /** 任务里最后一条 agent 消息（每轮结束后的总结不算：它不是流程里的一步，不能停在它后面、也不能继续它） */
  private lastAgentMsg(t: Task): AgentMessage | undefined {
    for (let i = t.messages.length - 1; i >= 0; i--) {
      const m = t.messages[i];
      if (m.kind === 'agent' && !isRoundSummary(m)) return m;
    }
    return undefined;
  }

  /** 接着做被打断的那一步时交给 agent 的话 */
  private resumePrompt(plan: boolean): string {
    const en = this.data.settings.lang === 'en';
    // 计划：下一步只拿到这次的回复，所以要完整的一份
    if (plan) return en ? 'You were interrupted. Finish the plan and reply with the complete plan.' : '刚才被打断了。请把计划做完，并完整地给出整份计划。';
    return en ? 'You were interrupted. Continue where you left off and finish the task.' : '刚才被打断了。请从中断的地方接着做，把任务做完。';
  }

  /**
   * 继续用户停下的运行：停下的那一步在原会话里接着做（审查重新审一次），然后跑完后面的步骤。
   * 不在流程里的单独运行（交回修复、采用方案、重启前没跑完的）也能继续：同一个 agent 在原会话里接着做。
   */
  async resume(taskId: string) {
    const t = this.task(taskId);
    if (!t) throw new Error('task-not-found');
    const last = this.lastAgentMsg(t);
    // 停在两步之间时，最后一条消息是做完的上一步：看存下的停止位置
    const gap = !!t.stopped && t.stopped.messageId === last?.id;
    // 每轮结束后的总结不能“继续”（它不是流程里的一步，停下就停下了；lastAgentMsg 已经跳过它）
    if (!last || (last.status !== 'stopped' && !gap) || last.compareId || last.role === 'answer') throw new Error('not-found');
    if ([...this.running.values()].some((x) => x.taskId === t.id) || this.activeFlows.get(t.id)) throw new Error('agent-busy');
    const saved = t.stopped;
    // 内存里没有（重启过）：按存下的状态重建
    let r: FlowRun | null = saved ? this.stoppedRuns.get(t.id) ?? {
      steps: saved.steps, index: saved.index, text: saved.text, maxLoops: saved.maxLoops, loops: saved.loops,
      loopCounts: savedCounts(saved.steps, saved.loops, saved.loopCounts), flowId: saved.flowId,
      ...(saved.winner ? { winner: saved.winner } : {}),
      fix: this.liveFix(t, saved.fix), plan: saved.plan ?? null, last: saved.last ?? null, notes: saved.notes ?? '',
    } : null;
    // 从这里拿走：接下来的运行不会把它当成旧的清掉
    this.stoppedRuns.delete(t.id);
    t.stopped = undefined;
    t.paused = undefined;
    await this.forgetPaused(t);
    if (r && saved) {
      // 并行的一组停下时整组重做；单独的一步：停下时那次运行的会话还在用，就在原会话里接着做，
      // 还没拿到会话就停了（或用的是单独开的会话）时，按原来的话重做这一步
      const agent = r.steps[saved.index]?.agent;
      r.resumeAt = !saved.stage;
      r.interrupted = !saved.stage && !!saved.session && !!agent && saved.session === t.sessions[agent];
      await this.continueFlow(t, r);
      return;
    }
    // 没存下停在哪（旧数据，或停下时还没来得及存）：最后一条消息属于有概览的流程时，按概览重建，从那一步跑完后面的
    const flow = last.flowId ? t.messages.find((m): m is FlowMessage => m.kind === 'flow' && m.id === last.flowId) : undefined;
    if (flow && last.step != null && flow.steps[last.step]) {
      const stage = stagesOf(flow.steps).find((g) => last.step! >= g.start && last.step! < g.start + g.steps.length)!;
      // 并行的一组：分支已经没了，整组重做
      const alone = stage.steps.length === 1;
      r = {
        steps: flow.steps, index: alone ? last.step : stage.start, text: this.lastUserText(t, last), maxLoops: flow.maxLoops, loops: 0, loopCounts: {},
        fix: null, plan: null, last: null, notes: '', flowId: flow.id,
        interrupted: alone && flow.steps[last.step].role !== 'review' && !!t.sessions[last.agent],
      };
      await this.continueFlow(t, r);
      return;
    }
    if (last.role === 'review') {
      await this.review(t, this.lastUserText(t, last), this.executorFor(t, last) ?? last.agent, last.agent);
      return;
    }
    await this.continueFlow(t, {
      steps: [{ nodeId: 'resume', agent: last.agent, role: last.role === 'plan' ? 'plan' : 'work', model: last.model ?? '', effort: last.effort ?? '', fast: !!last.fast, ...(last.ultracode ? { ultracode: true } : {}) }],
      index: 0, text: this.lastUserText(t, last), maxLoops: 0, loops: 0, fix: null, plan: null, last: null, notes: '',
      interrupted: !!t.sessions[last.agent],
      // 只有概览消息还在时 flowId 才会让这条消息算成第 0 步；概览不在了就带上原来的 flowId
      ...(last.flowId && !flow ? { flowId: last.flowId } : {}),
    });
  }

  /** 暂停的运行换成另一个（或作废）时：删掉旧运行留下的工作副本 */
  private async forgetPaused(t: Task, next?: FlowRun) {
    const old = this.pausedRuns.get(t.id);
    if (old && old !== next) await this.dropBranches(t, old);
    if (next) this.pausedRuns.set(t.id, next); else this.pausedRuns.delete(t.id);
  }

  /** 这一步的分工说明 + 协作说明 */
  private collab(r: FlowRun, i: number): string | undefined {
    const lang = this.data.settings.lang;
    const kind = findKind(r.steps[i].kind, lang, this.data.settings.customRoles);
    return collabNote(lang, r.steps, i, kind) || undefined;
  }

  /** 计划 / 执行这一步交给 agent 的话 */
  private stepPrompt(r: FlowRun, s: FlowStep): string {
    const lang = this.data.settings.lang;
    if (r.interrupted) return this.resumePrompt(s.role === 'plan');
    if (r.answer) return r.answer;
    if (r.fix) {
      if (s.role === 'plan') return revisePlanPrompt(lang, r.fix.reviewer, r.fix.items, r.fix.summary);
      // 并行分支里选中的那个：它的改动已经放进工作区，但它当时用的是单独的会话
      if (r.winner && r.winner.nodeId === s.nodeId) {
        const notes = reviewNotes(lang, r.fix.reviewer, r.fix.items, r.fix.summary);
        return workFromPlanPrompt(lang, r.text, null, `${lang === 'en' ? 'Your version was chosen and is now in the working tree. Fix these points:' : '你的版本被选中，已经放进工作区。请修复这些问题：'}\n${notes}`);
      }
      return fixPrompt(lang, r.fix.reviewer, r.fix.items);
    }
    if (s.role === 'plan') return planPrompt(lang, r.text);
    if (r.plan || r.notes) {
      // 同一个 agent 做的计划已经在它的会话里，不用再贴一遍
      const same = r.plan?.agent === s.agent;
      return workFromPlanPrompt(lang, r.text, same ? null : r.plan, [same ? (lang === 'en' ? 'Follow the plan you made above.' : '按你上面制定的计划执行。') : '', r.notes].filter(Boolean).join('\n\n'));
    }
    return r.text;
  }

  /** 单独的一步 */
  private async runOne(t: Task, r: FlowRun, s: FlowStep, i: number): Promise<StepResult> {
    const collab = this.collab(r, i);
    const extra = this.stamp(t, r, i);
    let m: AgentMessage | null;
    if (isSummaryStep(s)) {
      // 总结：不打分、没有改动也照样写、不回去重做（停下后继续时重新写一次）
      r.interrupted = undefined;
      m = await this.summaryStep(t, r, s, i, collab);
    } else if (s.role === 'review') {
      // 停下后继续的审查：重新审一次
      r.interrupted = undefined;
      m = await this.reviewStep(t, r, s, i, collab);
      if (!m) return 'next';
    } else {
      const prompt = this.stepPrompt(r, s);
      r.interrupted = undefined;
      r.answer = undefined;
      r.fix = null;
      m = await this.run(t, s.agent, s.role === 'plan' ? 'plan' : 'exec', prompt, extra, { step: s, instructions: collab });
      if (m.status === 'done') {
        const out: StepOutput = { agent: s.agent, role: s.role === 'plan' ? 'plan' : 'work', text: m.text };
        if (s.role === 'plan') r.plan = out;
        r.last = out;
        r.notes = '';
      }
    }
    // 用户停下：记住这一步，点“继续”时接着做
    if (m.status === 'stopped') { await this.markStopped(t, r, i, m); return 'halt'; }
    if (m.status !== 'done') return 'halt';
    // agent 在问用户：流程暂停，回答后从这一步继续
    if (m.question && !m.question.answer) {
      t.paused = { messageId: m.id, steps: r.steps, index: i, text: r.text, maxLoops: r.maxLoops, loops: r.loops, loopCounts: { ...r.loopCounts }, flowId: r.flowId,
        ...(r.winner ? { winner: r.winner } : {}) };
      await this.forgetPaused(t, r);
      if (i < r.steps.length - 1) this.note(t, 'note.paused', { agent: s.agent });
      this.touch(t, true);
      return 'halt';
    }
    if (s.role === 'review' && m.review) return this.afterReview(t, r, [{ s, i, m }]);
    return 'next';
  }

  /**
   * 并行的一组：同时运行。
   * - 两个以上执行者：各自在一份工作副本（git worktree）里做，互不干扰；下一步的审查者比较后选一个放回工作区。
   *   项目不是 git 仓库（或在 WSL / 远程主机上）时没法隔开，改为一个接一个地在工作区里做。
   * - 计划、审查是只读的，直接一起跑。
   */
  private async runStage(t: Task, r: FlowRun, members: { s: FlowStep; i: number }[]): Promise<StepResult> {
    const works = members.filter((x) => x.s.role === 'work');
    const wd = this.workDir(t);
    let isolate = works.length >= 2 && !t.env && (await canIsolate(wd));
    if (works.length >= 2 && !isolate) {
      this.note(t, 'note.parallelSequential');
      for (const x of members) {
        const res = await this.runOne(t, r, x.s, x.i);
        if (res !== 'next') return res;
      }
      return 'next';
    }
    // 每个执行者一份工作副本：从 HEAD 建，再放上工作区里还没提交的改动，记下这时的快照作为起点
    const dirs = new Map<string, { cwd: string; agentCwd: string; base: string }>();
    if (isolate) {
      const patch = await workingPatch(wd);
      if (!patch) isolate = false;
      const root = join(worktreeRoot(), `${t.id}-${id()}`);
      for (const x of patch ? works : []) {
        const dir = join(root, x.s.nodeId.replace(/[^\w-]/g, '') || id());
        const ok = await addWorktree(wd, dir) && await applyPatch(dir, patch!);
        // .worktreeinclude 里的被忽略的文件（.env 之类）也复制过去；尽力而为，不影响快照（被忽略的文件不在快照里）
        if (ok) await copyIncluded(wd, dir, { alive: () => this.task(t.id) === t }).catch(() => null);
        const base = ok ? await snapshot(dir) : null;
        if (!base) { isolate = false; break; }
        dirs.set(x.s.nodeId, { cwd: dir, agentCwd: toAgentPath(dir), base });
      }
      if (!isolate) {
        for (const [, d] of dirs) await removeWorktree(wd, d.cwd);
        this.note(t, 'note.parallelSequential');
        for (const x of members) {
          const res = await this.runOne(t, r, x.s, x.i);
          if (res !== 'next') return res;
        }
        return 'next';
      }
      this.note(t, 'note.parallelBuild', { n: String(works.length) });
    } else this.note(t, 'note.parallel', { n: String(members.length) });

    const seen = new Set<AgentId>();
    const fix = r.fix;
    r.fix = null;
    r.answer = undefined;
    // 并行的一组停下后继续：整组重新做（分支的工作副本已经删了）
    r.interrupted = undefined;
    const results = await Promise.all(members.map(async (x) => {
      const collab = this.collab(r, x.i);
      const dir = dirs.get(x.s.nodeId);
      // 同一组里同一个 agent 第二次出现：开新会话，免得两个运行挤在一个会话里
      const fresh = seen.has(x.s.agent);
      seen.add(x.s.agent);
      if (isSummaryStep(x.s)) return { ...x, m: await this.summaryStep(t, r, x.s, x.i, collab) };
      if (x.s.role === 'review') return { ...x, m: await this.reviewStep(t, r, x.s, x.i, collab, fresh) };
      const prompt = this.stepPrompt({ ...r, fix }, x.s);
      const branch = dir ? { branch: { index: works.findIndex((w) => w.s.nodeId === x.s.nodeId), of: works.length } } : {};
      const m = await this.run(t, x.s.agent, x.s.role === 'plan' ? 'plan' : 'exec', prompt, { ...this.stamp(t, r, x.i), ...branch },
        { step: x.s, instructions: collab, noQuestion: true, fresh, ...(dir ? { dir: { cwd: dir.cwd, agentCwd: dir.agentCwd } } : {}) });
      return { ...x, m };
    }));

    const stopped = results.find((x) => x.m?.status === 'stopped');
    if (stopped) {
      for (const [, d] of dirs) await removeWorktree(wd, d.cwd);
      // 继续时整组重做：修复意见留着
      r.fix = fix;
      await this.markStopped(t, r, members[0].i, stopped.m!, true);
      return 'halt';
    }
    // 计划：几份合在一起交给下一步
    const plans = results.filter((x) => x.s.role === 'plan' && x.m?.status === 'done');
    if (plans.length) {
      const text = plans.length === 1 ? plans[0].m!.text : plans.map((x) => `## ${AGENT_NAMES[x.s.agent] ?? x.s.agent}\n${x.m!.text}`).join('\n\n');
      r.plan = { agent: plans[0].s.agent, role: 'plan', text };
      r.last = r.plan;
      r.notes = '';
    }
    // 执行：隔开运行的分支取出各自的改动，等下一步挑选
    const built = results.filter((x) => x.s.role === 'work');
    if (dirs.size) {
      const branches: Branch[] = [];
      for (const x of built) {
        const d = dirs.get(x.s.nodeId)!;
        const after = x.m?.status === 'done' ? await snapshot(d.cwd) : null;
        const patch = after ? await treeDiff(d.cwd, d.base, after) : null;
        // 取不全改动（太大、git 出错）的分支不能用：放回去会丢东西
        branches.push({ agent: x.s.agent, nodeId: x.s.nodeId, message: x.m!, dir: d.cwd, base: d.base, patch: patch ?? Buffer.alloc(0), ok: x.m?.status === 'done' && !!patch });
      }
      r.branches = branches;
      r.notes = '';
      if (!branches.some((b) => b.ok)) { await this.dropBranches(t, r); return 'halt'; }
      // 后面不是审查（总结不挑选）：没人挑选，用第一个做成的分支
      const next = r.steps[members[members.length - 1].i + 1];
      if (next?.role !== 'review' || isSummaryStep(next)) await this.pickBranch(t, r, branches.findIndex((b) => b.ok), members[0].i);
    } else if (built.length) {
      const w = built.find((x) => x.m?.status === 'done');
      if (w) r.last = { agent: w.s.agent, role: 'work', text: w.m!.text };
    }
    if (results.some((x) => x.m && x.m.status === 'error') && !results.some((x) => x.m?.status === 'done')) return 'halt';
    const reviews = results.filter((x) => x.s.role === 'review' && x.m?.status === 'done' && x.m.review) as { s: FlowStep; i: number; m: AgentMessage }[];
    return reviews.length ? this.afterReview(t, r, reviews) : 'next';
  }

  /** 把选中的分支放进工作区，删掉所有工作副本 */
  private async pickBranch(t: Task, r: FlowRun, index: number, stageStart: number) {
    const b = r.branches?.[index];
    if (!b) return;
    const ok = await applyPatch(this.workDir(t), b.patch);
    this.note(t, ok ? 'note.branchPicked' : 'note.branchApplyFailed', { agent: b.agent, letter: String.fromCharCode(65 + index) });
    r.winner = { stage: stageStart, nodeId: b.nodeId, agent: b.agent };
    r.last = { agent: b.agent, role: 'work', text: b.message.text };
    await this.dropBranches(t, r);
    // 选中的版本放进了副本：侧栏、标题栏的未应用文件数跟着变
    if (ok && t.worktree) await this.refreshWorktreeCounts(t, true);
  }

  private async dropBranches(t: Task, r: FlowRun) {
    const list = r.branches ?? [];
    r.branches = undefined;
    for (const b of list) if (b.dir) await removeWorktree(this.workDir(t), b.dir).catch(() => {});
  }

  /**
   * 审查之后怎么走：
   * - 按目标分级的审查：由达到的等级决定（继续 / 回去重做 / 问我 / 停下）
   * - 普通审查：不通过且画了回边时回去重做，否则继续（把意见带给下一步）
   * 几个审查者并行时取最严的那个。
   */
  private async afterReview(t: Task, r: FlowRun, list: { s: FlowStep; i: number; m: AgentMessage }[]): Promise<StepResult> {
    const lang = this.data.settings.lang;
    const stageStart = Math.min(...list.map((x) => x.i));
    const next = Math.max(...list.map((x) => x.i)) + 1;
    // 并行分支：按第一个给出选择的审查者，把选中的那个放进工作区
    if (r.branches?.length) {
      const pick = list.map((x) => x.m.review?.pick).find((p) => p != null && r.branches![p]?.ok);
      const idx = pick ?? r.branches.findIndex((b) => b.ok);
      const branchStage = stagesOf(r.steps).find((g) => g.steps.some((s) => s.nodeId === r.branches![0].nodeId))?.start ?? stageStart;
      for (const x of list) if (x.m.review) x.m.review.pick = idx;
      await this.pickBranch(t, r, idx, branchStage);
    }
    const rank: Record<LevelAction, number> = { continue: 0, loop: 1, ask: 2, stop: 3 };
    let action: LevelAction = 'continue';
    let loopTo: number | null = null;
    // 重做算在哪条循环上：给出这个动作的审查步骤
    let from: number | null = null;
    for (const { s, i, m } of list) {
      const rv = m.review!;
      const open = rv.items.filter((x) => x.state === 'open');
      let a: LevelAction;
      if (s.goal && rv.level != null) {
        const lv = s.goal.levels[Math.min(s.goal.levels.length - 1, Math.max(0, rv.level))];
        rv.levelName = lv.name;
        a = lv.action;
      } else a = rv.verdict === 'changes' && open.length && s.loopTo != null ? 'loop' : 'continue';
      rv.action = a;
      // 回去重做：画了回边就回到那里，否则回到最近的执行步骤
      const target = s.loopTo ?? [...r.steps.keys()].filter((k) => k < i && r.steps[k].role === 'work').pop() ?? null;
      if (rank[a] > rank[action]) { action = a; loopTo = target; from = i; }
      else if (a === action && loopTo == null) { loopTo = target; from = i; }
    }
    if ((action === 'loop' || action === 'ask') && loopTo == null && action === 'loop') action = 'continue';
    this.touch(t, true);
    const first = list[0].m;
    const items = list.flatMap((x) => x.m.review!.items.filter((it) => it.state === 'open'));
    const summary = list.map((x) => x.m.review!.summary).filter(Boolean).join('\n\n') || undefined;
    // 按目标审查但没列出具体问题时，把整体评价当成要修的一条
    const fixItems: ReviewItem[] = items.length ? items : summary ? [{ id: id(), severity: 'must', title: summary.slice(0, 200), detail: summary.length > 200 ? summary : '', state: 'open' }] : [];
    const fix = { items: fixItems, reviewer: first.agent, summary };

    if (action === 'stop') {
      this.note(t, 'note.flowStopped', { level: first.review?.levelName ?? '' });
      return 'halt';
    }
    if (action === 'ask') {
      const keys: LevelAction[] = loopTo != null ? ['loop', 'continue', 'stop'] : ['continue', 'stop'];
      const label = (k: LevelAction) => (lang === 'en' ? { loop: 'Redo', continue: 'Continue', stop: 'Stop here', ask: '' }[k] : { loop: '回去重做', continue: '继续', stop: '到此为止', ask: '' }[k]);
      first.question = {
        question: lang === 'en' ? `The review rated it “${first.review?.levelName ?? ''}”. What next?` : `审查结果是“${first.review?.levelName ?? ''}”。接下来怎么做？`,
        options: keys.map((k) => ({ label: label(k) })), multi: false,
      };
      r.decide = { loopTo, next, keys, fix, ...(from != null ? { from } : {}) };
      // winner 和合并后的修复意见也存下来：重启后回答“重做”时照样只让选中的分支修、带上所有审查者的意见
      t.paused = { messageId: first.id, steps: r.steps, index: next, text: r.text, maxLoops: r.maxLoops, loops: r.loops, loopCounts: { ...r.loopCounts }, flowId: r.flowId,
        ...(r.winner ? { winner: r.winner } : {}), decision: { loopTo, next, keys, fix, ...(from != null ? { from } : {}) } };
      await this.forgetPaused(t, r);
      this.touch(t, true);
      return 'halt';
    }
    if (action === 'loop' && loopTo != null) {
      // 每条循环按自己的次数算：回边上单独设了用它，否则用流程的默认值
      const k = from ?? stageStart;
      const max = loopLimit(r.steps[k] ?? {}, r.maxLoops);
      const used = r.loopCounts?.[k] ?? 0;
      if (used < max) {
        r.loopCounts = { ...r.loopCounts, [k]: used + 1 };
        r.loops++;
        for (const x of items) x.state = 'sent';
        r.fix = fix;
        this.note(t, 'note.loop', { n: String(used + 1), max: String(max), agent: r.steps[loopTo].agent });
        r.index = loopTo;
        return 'jump';
      }
      this.note(t, 'note.loopLimit', { max: String(max) });
    }
    if (next < r.steps.length) r.notes = reviewNotes(lang, first.agent, items, summary);
    return 'next';
  }

  /** 这一轮的总结交给 agent 的话：任务、这次运行的每一步（按时间）、回去重做了几次、现在的改动 */
  private async summaryPromptFor(t: Task, r: FlowRun): Promise<string> {
    const lang = this.data.settings.lang;
    const custom = this.data.settings.customRoles;
    const en = lang === 'en';
    const roleWord: Record<AgentMessage['role'], string> = en
      ? { plan: 'Plan', exec: 'Work', review: 'Review', answer: 'Answer', summary: 'Summary' }
      : { plan: '计划', exec: '执行', review: '审查', answer: '回答', summary: '总结' };
    const msgs = r.flowId ? t.messages.filter((m): m is AgentMessage => m.kind === 'agent' && m.flowId === r.flowId && m.role !== 'summary') : [];
    const steps: SummaryStep[] = msgs.map((m) => {
      const st = m.step != null ? r.steps[m.step] : undefined;
      const base = findKind(st?.kind, lang, custom)?.name ?? roleWord[m.role];
      const rv = m.review;
      const count = (state: string) => rv?.items.filter((x) => x.state === state).length ?? 0;
      const files = m.files?.length ? m.files.map((f) => f.path) : m.diffStat?.map((f) => f.path);
      return {
        name: m.step != null ? `${m.step + 1}. ${base}` : base, agent: m.agent, status: m.status, text: m.text,
        ...(rv ? { review: {
          verdict: rv.verdict, ...(rv.summary ? { summary: rv.summary } : {}), open: count('open'), sent: count('sent'), ignored: count('ignored'), ...(rv.levelName ? { level: rv.levelName } : {}),
          ...(rv.items.length ? { items: rv.items.map((x) => ({ severity: x.severity, title: x.title, state: x.state })) } : {}),
        } } : {}),
        ...(files?.length ? { files } : {}),
      };
    });
    const diff = await fullDiff(this.workDir(t)).catch(() => '');
    return summaryPrompt(lang, { task: r.text, steps, loops: r.loops, ...(diff.trim() ? { diff } : {}) });
  }

  /** 流程里的“总结”一步：只读、开新会话、不提问，用这一步自己的 agent 和模型；分工说明（collab）里带着这个分工的要求 */
  private async summaryStep(t: Task, r: FlowRun, s: FlowStep, i: number, collab?: string): Promise<AgentMessage> {
    const prompt = await this.summaryPromptFor(t, r);
    return this.run(t, s.agent, 'summary', prompt, this.stamp(t, r, i), { step: s, instructions: collab, fresh: true, noQuestion: true });
  }

  /**
   * 每轮结束后的总结（设置里打开时）：只总结多于一步、正常跑完、做成了东西的运行；
   * 流程最后已经有“总结”一步时不再写。用设置里选的 agent 和模型，没选（或用不了）时用这一轮最后做事的 agent 和它的默认模型。
   * 只读、开新会话（不占执行者的会话）、不提问；失败了只是一条失败的总结，不影响任务的状态
   */
  private async summarizeRun(t: Task, r: FlowRun) {
    const set = this.data.settings.runSummary;
    if (!set?.on || !r.flowId || r.steps.length <= 1) return;
    // 最后一步做完时用户点了停止：不写了
    if (this.stopAsked.delete(t.id)) return;
    const mine = t.messages.filter((m): m is AgentMessage => m.kind === 'agent' && m.flowId === r.flowId);
    if (!mine.some((m) => m.status === 'done' && m.role !== 'summary')) return;
    // 流程最后一组里有“总结”一步、而且它做完了：不再写。按流程的形状看，不按消息的先后（并行的一组里谁先写进来不一定）
    const tail = stagesOf(r.steps).at(-1);
    if (tail?.steps.some((s, k) => isSummaryStep(s) && mine.some((m) => m.role === 'summary' && m.step === tail.start + k && m.status === 'done'))) return;
    const lastExec = mine.filter((m) => m.role === 'exec' && m.status === 'done').pop()?.agent;
    const usable = await this.usableIn(t);
    const who = resolvePick(set, usable, [...(lastExec ? [lastExec] : []), ...this.enabledIds()]);
    if (!who) return;
    const prompt = await this.summaryPromptFor(t, r);
    // 算改动的时候用户点了停止（那时没有 agent 在跑，stop() 只记了下来）：不写了
    if (this.stopAsked.delete(t.id)) return;
    await this.run(t, who.agent, 'summary', prompt, { flowId: r.flowId },
      { step: { model: who.model ?? '', effort: who.effort ?? '', fast: false }, fresh: true, noQuestion: true, light: true });
  }

  /**
   * 这个任务里能用的 agent（启用了的）：本机项目看本机有没有装；WSL / SSH 项目看发行版里或远程主机上找到的
   * （WSL 项目里命令行 agent 和用户的 ACP agent 可以退回用 Windows 版，和 run() 一样）；SSH 项目不算用户的 ACP agent（只在本机运行）
   */
  private async usableIn(t: Task): Promise<AgentId[]> {
    const ids = this.enabledIds();
    if (!t.env) return ids.filter((a) => !!this.paths[a]);
    const env = t.env;
    const found = await this.envAgents(env).catch(() => undefined);
    return ids.filter((a) => {
      if (env.kind === 'ssh' && this.user(a)) return false;
      if (found?.paths[a]) return true;
      return env.kind === 'wsl' && !!(this.custom(a) || this.user(a)) && !!this.paths[a] && this.windowsCliOnWsl;
    });
  }

  /** 审查一步：有 diff 审 diff；没有 diff（计划、或不是 git 仓库）审前一步的结果；什么都没有时直接按用户的要求审查；并行分支时比较后选一个 */
  private async reviewStep(t: Task, r: FlowRun, s: FlowStep, i: number, collab?: string, fresh = false): Promise<AgentMessage | null> {
    const lang = this.data.settings.lang;
    // 用户的审查清单：每种审查提示都带上
    const checklist = this.data.settings.reviewInstructions;
    const prev = r.last;
    let prompt: string;
    const ok = (r.branches ?? []).filter((b) => b.ok);
    if (r.branches && ok.length >= 2) {
      prompt = pickPrompt(lang, r.text, r.branches.map((b) => ({ agent: b.agent, diff: b.ok ? b.patch.toString('utf8') : '', text: b.ok ? b.message.text : (lang === 'en' ? '(failed)' : '（失败）') })), s.goal, checklist);
      this.note(t, 'note.branchesToReview', { reviewer: s.agent, n: String(r.branches.length) });
    } else {
      if (r.branches && ok.length === 1) {
        // 只有一个分支做成了：直接用它，照常审查
        await this.pickBranch(t, r, r.branches.indexOf(ok[0]), stagesOf(r.steps).find((g) => g.steps.some((x) => x.nodeId === ok[0].nodeId))?.start ?? i);
      }
      const last = r.last;
      if (last?.role === 'plan') {
        prompt = reviewTextPrompt(lang, r.text, last.agent, 'plan', last.text, s.goal, checklist);
      } else {
        const diff = await fullDiff(this.workDir(t));
        if (diff.trim()) prompt = reviewPrompt(lang, r.text, last?.agent ?? null, diff, s.goal, checklist);
        else if (last && (await gitInfo(this.workDir(t))).isGit) {
          this.note(t, 'note.noChanges', { executor: last.agent });
          return null;
        } else if (last) prompt = reviewTextPrompt(lang, r.text, last.agent, 'work', last.text, s.goal, checklist);
        else prompt = reviewRequestPrompt(lang, r.text, s.goal, checklist);
      }
      if (prev) this.note(t, prev.role === 'plan' ? 'note.planToReview' : 'note.handedToReview', { reviewer: s.agent, executor: (r.last ?? prev).agent });
    }
    const m = await this.run(t, s.agent, 'review', prompt, this.stamp(t, r, i), { step: s, instructions: collab, fresh });
    if (m.status !== 'done') return m;
    this.applyReview(t, m);
    return m;
  }

  private applyReview(t: Task, m: AgentMessage) {
    const parsed = parseReview(m.text);
    m.review = parsed
      ? {
        verdict: parsed.verdict, summary: parsed.summary, items: parsed.items.map((i) => ({ ...i, id: id(), state: 'open' as const })),
        ...(parsed.level != null ? { level: parsed.level } : {}), ...(parsed.pick != null ? { pick: parsed.pick } : {}),
      }
      : { verdict: 'unparsed', items: [] };
    this.touch(t, true);
  }

  /** 单独审查一次（“再审一次”、采用方案后） */
  private async review(t: Task, taskText: string, executor: AgentId, reviewer: AgentId) {
    const r: FlowRun = { steps: [{ nodeId: 'review', agent: reviewer, role: 'review', model: '', effort: '', fast: false }], index: 0, text: taskText,
      maxLoops: 0, loops: 0, fix: null, plan: null, last: { agent: executor, role: 'work', text: '' }, notes: '' };
    await this.reviewStep(t, r, r.steps[0], 0);
  }

  /** 存盘的修复意见换回消息里的同一批条目（标记“已发出”时界面上的条目也跟着变） */
  private liveFix(t: Task, fix: FlowRun['fix'] | undefined): FlowRun['fix'] {
    if (!fix) return null;
    const byId = new Map<string, ReviewItem>();
    for (const m of t.messages) if (m.kind === 'agent') for (const it of m.review?.items ?? []) byId.set(it.id, it);
    return { ...fix, items: fix.items.map((it) => byId.get(it.id) ?? it) };
  }

  /** 用户回答 agent 的提问：发回给这个 agent；流程因此暂停的，从这一步继续 */
  async answer(taskId: string, messageId: string, answer: string) {
    const t = this.task(taskId);
    const m = t?.messages.find((x): x is AgentMessage => x.kind === 'agent' && x.id === messageId);
    if (!t || !m?.question) throw new Error('not-found');
    if (m.question.answer) throw new Error('already-answered');
    if (this.isBusy(t.id, m.agent)) throw new Error('agent-busy');
    m.question.answer = answer;
    this.push(t, { kind: 'user', id: id(), at: Date.now(), text: answer });
    const decision = t.paused?.messageId === m.id ? t.paused.decision : undefined;
    // 内存里没有（重启过）：按存下的状态重建，winner 和修复意见也恢复
    const saved = t.paused;
    const paused = saved?.messageId === m.id ? this.pausedRuns.get(t.id) ?? ({
      steps: saved.steps, index: saved.index, text: saved.text, maxLoops: saved.maxLoops, loops: saved.loops,
      loopCounts: savedCounts(saved.steps, saved.loops, saved.loopCounts), flowId: saved.flowId,
      ...(saved.winner ? { winner: saved.winner } : {}),
      ...(saved.decision ? { decide: { loopTo: saved.decision.loopTo, next: saved.decision.next, keys: saved.decision.keys, fix: this.liveFix(t, saved.decision.fix),
        ...(saved.decision.from != null ? { from: saved.decision.from } : {}) } } : {}),
      fix: null, plan: null, last: null, notes: '',
    } as FlowRun) : null;
    t.paused = undefined;
    // 回答的不是暂停的那条时，旧的暂停运行作废，清掉它的工作副本
    if (!paused) await this.forgetPaused(t);
    else this.pausedRuns.delete(t.id);
    // 审查等级触发的“问我”：按用户的选择重做、继续或停下
    if (paused && decision) {
      const k = decision.keys[m.question.options.findIndex((o) => o.label === answer)] ?? 'continue';
      const d = paused.decide;
      paused.decide = undefined;
      if (k === 'stop') { this.note(t, 'note.flowStopped', { level: m.review?.levelName ?? '' }); await this.dropBranches(t, paused); return; }
      if (k === 'loop' && decision.loopTo != null) {
        // 算在哪条循环上：存下的审查步骤；旧数据没有时找指回同一步的审查，再不行就算在下一步之前的那一步上
        const lt = decision.loopTo;
        const from = d?.from ?? decision.from ?? (() => {
          const j = paused.steps.findIndex((s, x) => x < decision.next && s.loopTo === lt);
          return j >= 0 ? j : Math.max(0, decision.next - 1);
        })();
        const used = (paused.loopCounts?.[from] ?? 0) + 1;
        paused.loopCounts = { ...paused.loopCounts, [from]: used };
        paused.loops++;
        const fix = d?.fix ?? { items: (m.review?.items ?? []).filter((x) => x.state === 'open'), reviewer: m.agent, summary: m.review?.summary };
        for (const x of fix.items) x.state = 'sent';
        paused.fix = fix;
        paused.index = decision.loopTo;
        this.note(t, 'note.loop', { n: String(used), max: String(loopLimit(paused.steps[from] ?? {}, paused.maxLoops)), agent: paused.steps[decision.loopTo].agent });
      } else {
        paused.index = decision.next;
        if (m.review && decision.next < paused.steps.length) paused.notes = reviewNotes(this.data.settings.lang, m.agent, m.review.items.filter((x) => x.state === 'open'), m.review.summary);
      }
      await this.continueFlow(t, paused);
      return;
    }
    if (paused) {
      paused.answer = answer;
      await this.continueFlow(t, paused);
      return;
    }
    const role = m.role === 'plan' ? 'plan' : 'work';
    await this.continueFlow(t, { steps: [{ nodeId: 'answer', agent: m.agent, role, model: m.model ?? '', effort: m.effort ?? '', fast: !!m.fast, ...(m.ultracode ? { ultracode: true } : {}) }],
      index: 0, text: answer, maxLoops: 0, loops: 0, fix: null, plan: null, last: null, notes: '', answer });
  }

  // ---------- 文件批注 ----------

  addAnnotation(taskId: string, input: any): Annotation {
    const t = this.task(taskId);
    if (!t) throw new Error('task-not-found');
    const comment = String(input?.comment ?? '').trim().slice(0, 2000);
    const path = String(input?.path ?? '').trim().slice(0, 400);
    if (!comment || !path || path.includes('..')) throw new Error('bad-request');
    const num = (v: unknown) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.round(Number(v)) : undefined);
    const frac = (v: unknown) => Math.min(1, Math.max(0, Number(v) || 0));
    const a: Annotation = {
      id: id(), path, comment, at: Date.now(),
      ...(num(input.page) ? { page: num(input.page) } : {}),
      ...(num(input.line) ? { line: num(input.line) } : {}),
      ...(input.quote ? { quote: String(input.quote).slice(0, 1000) } : {}),
      ...(Array.isArray(input.rects) ? { rects: input.rects.slice(0, 40).map((r: any) => ({ x: frac(r.x), y: frac(r.y), w: frac(r.w), h: frac(r.h) })) } : {}),
    };
    (t.annotations ??= []).push(a);
    this.touch(t, true);
    return a;
  }

  // ---------- WSL ----------

  /** 每个发行版里找到的 agent（设置页显示） */
  /** 发行版里的三个 agent 登录了没有、有没有 bubblewrap（连过去一次问完；一分钟内重复问用上次的） */
  private wslStatusCache = new Map<string, { at: number; job: Promise<Omit<WslAgentStatus, 'agents'> & { ok: boolean; signIn: Partial<Record<'cc' | 'cx' | 'ag', SignInState>>; paths: Partial<Record<'cc' | 'cx' | 'ag', string>>; home?: string }> }>();
  /** 在发行版里测试连接的结果（发行版|agent → 结果；不存盘） */
  private wslChecks = new Map<string, NonNullable<WslAgentStatus['agents']['cc']>['check']>();

  private async knownDistro(distro: string): Promise<string> {
    const names = await (this.wslApi.distros ?? wslDistros)();
    const hit = names.find((n) => n.toLowerCase() === distro.toLowerCase());
    if (!hit) throw new Error('not-found');
    return hit;
  }

  async wslStatus(distroIn: string, refresh = false): Promise<WslAgentStatus> {
    const distro = await this.knownDistro(distroIn);
    let c = this.wslStatusCache.get(distro);
    if (!c || refresh || Date.now() - c.at > 60_000) {
      const job = (async () => {
        const found = await this.wslApi.agents(distro, refresh);
        const paths: Partial<Record<'cc' | 'cx' | 'ag', string>> = {};
        for (const a of ['cc', 'cx', 'ag'] as const) if (found.paths[a]) paths[a] = found.paths[a];
        const out = await (this.wslApi.bash ?? wslBash)(distro, statusScript(paths), 90_000).catch(() => '');
        const s = parseStatus(out);
        return { distro, paths, home: found.home, signIn: s.signIn, bwrap: s.bwrap, bwrapInstall: bwrapInstall(s.pkg), at: Date.now(), ok: s.ok };
      })();
      const entry = { at: Date.now(), job };
      c = entry;
      this.wslStatusCache.set(distro, entry);
      // 没问成（发行版没起来、超时）：不记，下次重新问
      job.then((r) => { if (!r.ok && this.wslStatusCache.get(distro) === entry) this.wslStatusCache.delete(distro); },
        () => { if (this.wslStatusCache.get(distro) === entry) this.wslStatusCache.delete(distro); });
    }
    const r = await c.job;
    const agents: WslAgentStatus['agents'] = {};
    for (const a of ['cc', 'cx', 'ag'] as const) {
      const path = r.paths[a];
      if (!path) continue;
      const signIn = r.signIn[a] ?? 'unknown';
      // 测试的结果和刚问到的登录状态对不上（测试之后登录了、登出了）：不用旧的测试结果
      let check = this.wslChecks.get(`${distro}|${a}`);
      if (check && ((signIn === 'in' && check.health === 'logged-out') || (signIn === 'out' && check.health === 'ready'))) check = undefined;
      agents[a] = { path, signIn, ...(check ? { check } : {}) };
    }
    return { distro, agents, bwrap: r.bwrap, bwrapInstall: r.bwrapInstall, at: r.at };
  }

  /**
   * 测试发行版里的这个 agent（WSL 里的项目用的就是它）：和本机的测试一样发一句很短的话。
   * Antigravity 先问登录了没有：没登录时它会打开浏览器登录页一直等，不发
   */
  async checkInWsl(agent: 'cc' | 'cx' | 'ag', distroIn: string): Promise<WslAgentStatus> {
    const distro = await this.knownDistro(distroIn);
    const found = await this.wslApi.agents(distro);
    const exe = found.paths[agent];
    if (!exe) throw new Error('missing');
    const env: WslEnv = { kind: 'wsl', distro, path: found.home ?? '/' };
    let result: NonNullable<WslAgentStatus['agents']['cc']>['check'];
    // 用户自己点的测试：不用记着的“登录了”，重新问
    if (agent === 'ag') this.agSignedIn.delete(this.agKey(exe, env));
    if (agent === 'ag' && (await this.agSignedOut(exe, env))) result = { health: 'logged-out', at: Date.now() };
    else {
      const r = await this.runFn(agent, PROBE_PROMPT, { cwd: windowsSideCwd ?? process.cwd(), env, exe, agentCwd: env.path, write: false, onEvent: () => {} }).done;
      result = r.ok ? { health: 'ready', at: Date.now() } : { health: r.loggedOut ? 'logged-out' : 'error', ...(r.error ? { detail: r.error.slice(0, 300) } : {}), at: Date.now() };
    }
    this.wslChecks.set(`${distro}|${agent}`, result);
    return this.wslStatus(distro, true);
  }

  /** 发行版里这个 agent 的登录命令（open：顺便在这台机器上开终端运行；VS Code 里由插件在它自己的终端里运行） */
  async wslSignIn(agent: 'cc' | 'cx' | 'ag', distroIn: string, open: boolean): Promise<SignInCommand> {
    const distro = await this.knownDistro(distroIn);
    const found = await this.wslApi.agents(distro);
    const exe = found.paths[agent];
    if (!exe) throw new Error('missing');
    const cmd = signInCommand(exe, { kind: 'wsl', distro, path: found.home ?? '/' }, LOGIN_ARGS[agent]);
    // 登录后重新问（不用等一分钟）；之前测试的结果作废
    this.wslStatusCache.delete(distro);
    this.wslChecks.delete(`${distro}|${agent}`);
    if (agent === 'ag') this.agSignedIn.delete(this.agKey(exe, { kind: 'wsl', distro, path: found.home ?? '/' }));
    if (open && cmd.run) await this.openRun(cmd.run);
    return cmd;
  }

  /** 在这台机器上开终端运行（AGA 在 WSL 里时终端是 Windows 的：发行版里的程序经过 wsl.exe，Windows 版程序换成 Windows 路径） */
  private async openRun(run: { file: string; args: string[] }): Promise<void> {
    const onWsl = platform === 'wsl' && run.file.startsWith('/');
    if (onWsl && !windowsProgramUnderWsl(run.file)) await openTerminal('wsl.exe', ['-d', process.env.WSL_DISTRO_NAME ?? '', '--', run.file, ...run.args]);
    else await openTerminal(onWsl ? toAgentPath(run.file) : run.file, run.args);
  }

  async wslInfo(refresh = false): Promise<WslDistroInfo[]> {
    const names = await wslDistros();
    return Promise.all(names.map(async (name) => {
      const r = await this.wslApi.agents(name, refresh);
      return { name, agents: r.paths, home: r.home };
    }));
  }

  /** 项目所在环境里的 agent */
  private envAgents(env: ProjectEnv): Promise<WslAgents | SshAgents> {
    return env.kind === 'ssh' ? this.sshApi.agents(env.host) : this.wslApi.agents(env.distro);
  }

  // ---------- SSH ----------

  /** 保存的连接、~/.ssh/config 里的主机和已有项目用到的主机；check 时测试连接并找 agent */
  async sshHosts(check?: string, refresh = false): Promise<SshHostInfo[]> {
    // 主机会拼进 ssh 的参数：先检查
    if (check !== undefined && !validSshHost(check)) throw new Error('ssh-bad-host');
    const config = sshConfigHosts();
    const saved = this.data.settings.sshConnections ?? [];
    const used = [...new Set(this.data.settings.projects.map((p) => parseSshUri(p)?.host).filter((h): h is string => !!h))];
    const hosts = [...new Set([...saved.map(sshTarget), ...used, ...config, ...(check ? [check] : [])])];
    return Promise.all(hosts.map(async (host): Promise<SshHostInfo> => {
      const c = saved.find((x) => sshTarget(x) === host);
      const base = { host, config: config.includes(host), used: used.includes(host), ...(c ? { id: c.id, ...(c.name ? { name: c.name } : {}) } : {}) };
      if (host !== check) return base;
      const r = await this.sshApi.agents(host, refresh);
      if (r.error) {
        // 没有缓存的错误时再测一次连接，给出具体原因
        const c = await sshCheck(host);
        if (!c.ok) return { ...base, checked: true, ok: false, error: c.error, detail: c.detail };
        const again = await this.sshApi.agents(host, true);
        return { ...base, checked: true, ok: !again.error, error: again.error, detail: again.detail, home: again.home, agents: again.paths };
      }
      return { ...base, checked: true, ok: true, home: r.home, agents: r.paths };
    }));
  }

  /** 检查并整理一个 SSH 连接（新建或修改） */
  private cleanSsh(input: any): Omit<SshConnection, 'id'> {
    const host = String(input?.host ?? '').trim();
    // user@host 或别名；不许空格、引号，也不能以 - 开头（会被 ssh 当成参数）
    if (!/^[\w.@%+~-]{1,200}$/.test(host) || host.startsWith('-') || host.startsWith('@')) throw new Error('ssh-bad-host');
    const port = input?.port === '' || input?.port == null ? undefined : Number(input.port);
    if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) throw new Error('ssh-bad-port');
    const key = String(input?.key ?? '').trim().replace(/^"(.*)"$/, '$1');
    if (key && (key.length > 500 || /[\0\n]/.test(key))) throw new Error('ssh-key-missing');
    if (key && !existsSync(expandHome(key))) throw new Error('ssh-key-missing');
    const name = String(input?.name ?? '').trim().slice(0, 60);
    return { host, ...(port && port !== 22 ? { port } : {}), ...(key ? { key } : {}), ...(name ? { name } : {}) };
  }

  private saveSsh(list: SshConnection[]) {
    this.data.settings.sshConnections = list;
    setSshConnections(list);
    save(this.data);
    this.emit('state', this.state());
  }

  addSshConnection(input: unknown): SshConnection {
    const c = { id: id(), ...this.cleanSsh(input) };
    const list = this.data.settings.sshConnections ?? [];
    if (list.some((x) => sshTarget(x) === sshTarget(c))) throw new Error('ssh-exists');
    this.saveSsh([...list, c]);
    return c;
  }

  updateSshConnection(connId: string, input: unknown): SshConnection {
    const list = this.data.settings.sshConnections ?? [];
    const i = list.findIndex((x) => x.id === connId);
    if (i < 0) throw new Error('not-found');
    const c = { id: connId, ...this.cleanSsh(input) };
    if (list.some((x) => x.id !== connId && sshTarget(x) === sshTarget(c))) throw new Error('ssh-exists');
    this.saveSsh(list.map((x, j) => (j === i ? c : x)));
    return c;
  }

  removeSshConnection(connId: string) {
    this.saveSsh((this.data.settings.sshConnections ?? []).filter((x) => x.id !== connId));
  }

  /** 测试一个还没保存的连接 */
  async testSsh(input: unknown): Promise<SshHostInfo> {
    const c = this.cleanSsh(input);
    const host = sshTarget(c);
    const r = await sshProbe(host, c.key);
    return { host, config: false, used: false, checked: true, ok: r.ok, error: r.error, detail: r.detail, home: r.home, agents: r.paths };
  }

  // ---------- 附件 ----------

  async addAttachment(taskId: string, name: string, data: Buffer): Promise<Attachment> {
    const t = this.task(taskId);
    if (!t) throw new Error('task-not-found');
    if ((t.attachments ?? []).filter((a) => !a.sentIn).length >= 20) throw new Error('too-many');
    // 副本不在时不能往里存（会建出一个不是仓库的空文件夹）
    if (t.worktree && !this.checkWorktree(t)) throw new Error('worktree-missing');
    const saved = await saveProjectAttachment(this.workDir(t), name || 'file', data);
    const a: Attachment = { id: id(), at: Date.now(), ...saved };
    (t.attachments ??= []).push(a);
    this.touch(t, true);
    return a;
  }

  /** 去掉还没发出的附件（连同文件） */
  async removeAttachment(taskId: string, attachmentId: string) {
    const t = this.task(taskId);
    if (!t) throw new Error('task-not-found');
    const a = (t.attachments ?? []).find((x) => x.id === attachmentId && !x.sentIn);
    if (!a) return;
    t.attachments = t.attachments!.filter((x) => x !== a);
    this.touch(t, true);
    await removeProjectFile(this.workDir(t), a.path);
  }

  /** 这段提示里提到的图片附件 → 本机路径和交给 agent 的路径（t 是 workView 之后的：独立副本任务的附件在副本里） */
  private attachedImages(t: Task, prompt: string): { local: string; agent: string }[] {
    const out: { local: string; agent: string }[] = [];
    const re = new RegExp(`${ATTACH_DIR.replace(/[.]/g, '\\.')}/[^\\s\`'"）)]+`, 'g');
    for (const rel of new Set(prompt.match(re) ?? [])) {
      if (!isImageFile(rel)) continue;
      // SSH 项目：本机留的那一份
      const local = t.env?.kind === 'ssh' ? attachmentCopy(t.cwd, rel) : join(t.cwd, rel);
      if (!existsSync(local)) continue;
      if (t.env) { out.push({ local, agent: `${t.env.path.replace(/\/$/, '')}/${rel}` }); continue; }
      const sep = t.agentCwd.includes('\\') ? '\\' : '/';
      out.push({ local, agent: `${t.agentCwd}${sep}${rel.split('/').join(sep)}` });
    }
    return out.slice(0, 10);
  }

  /**
   * 在 AGA 里改过一个 Office 文件（Office 编辑插件）：这个文件的批注去掉 PDF 上的位置（文字变了，位置可能错开），
   * 引用的文字、意见、页码都保留，交给 agent 的内容不变
   */
  officeEdited(taskId: string, rel: string) {
    const t = this.task(taskId);
    if (!t) return;
    let hit = false;
    for (const a of t.annotations ?? []) if (a.path === rel && a.rects) { delete a.rects; hit = true; }
    if (hit) this.touch(t, true);
  }

  removeAnnotation(taskId: string, annotationId: string) {
    const t = this.task(taskId);
    if (!t) throw new Error('task-not-found');
    t.annotations = (t.annotations ?? []).filter((a) => a.id !== annotationId || a.sentIn);
    this.touch(t, true);
  }

  // ---------- 流程（画布） ----------

  saveFlow(input: unknown): Flow {
    const f = sanitizeFlow(input);
    if (!f) throw new Error('bad-request');
    // 自动起名的：和别的流程重名时加区分词（和界面用同一个函数，结果一样）
    if (f.autoName && f.nodes.length) f.name = uniqueFlowName(f, this.data.flows, this.data.settings.lang, this.data.settings.customRoles ?? []);
    const i = this.data.flows.findIndex((x) => x.id === f.id);
    if (i >= 0) this.data.flows[i] = f; else this.data.flows.unshift(f);
    this.data.flows = this.data.flows.slice(0, 50);
    save(this.data);
    this.emit('state', this.state());
    return f;
  }

  /**
   * 自动起名的流程全部按现在的语言重新起名：从最旧的开始（新流程排在前面），
   * 最旧的拿到不带区分词的名字。用户自己起的名字不动。不保存，调用的地方保存。
   */
  private renameAutoFlows() {
    const lang = this.data.settings.lang;
    const custom = this.data.settings.customRoles ?? [];
    const done = this.data.flows.filter((f) => f.autoName !== true);
    for (const f of this.data.flows.filter((x) => x.autoName === true).reverse()) {
      if (compileFlow(f, custom).length) f.name = uniqueFlowName(f, done, lang, custom);
      done.push(f);
    }
  }

  deleteFlow(flowId: string) {
    this.data.flows = this.data.flows.filter((f) => f.id !== flowId);
    save(this.data);
    this.emit('state', this.state());
  }

  /** 用保存的流程（或界面直接传来的流程）执行任务 */
  async sendWithFlow(taskId: string, text: string, flowInput: unknown, source: 'auto' | 'manual') {
    const f = sanitizeFlow(flowInput);
    if (!f) throw new Error('bad-request');
    const steps = compileFlow(f, this.data.settings.customRoles ?? []);
    if (!steps.length) throw new Error('empty-flow');
    const saved = this.data.flows.some((x) => x.id === f.id);
    // 记下用的是哪个已保存的流程：下次打开这个任务时输入框还选着它
    return this.runFlow(taskId, text, steps, { source, name: saved ? f.name : undefined, maxLoops: f.maxLoops, ...(saved ? { ref: f.id } : {}) });
  }

  /**
   * 让一个 agent（只读、不用工具）把一段描述画成流程。用设置 › 画布里选的 agent 和模型；
   * 没选（或用不了）时用 Claude Code 的 haiku，没有 Claude Code 时用第一个能用的 agent 和它的默认模型
   */
  async draftFlow(description: string): Promise<Flow> {
    const lang = this.data.settings.lang;
    const enabled = this.enabledIds();
    const usable = enabled.filter((a) => !!this.paths[a]);
    const pick = draftPick(this.data.settings.canvas?.draft, usable, enabled);
    if (!pick) throw new Error('no-agents');
    const who = pick.agent;
    const catalogs: Partial<Record<AgentId, import('../shared/types.ts').ModelOption[]>> = {};
    for (const a of usable) catalogs[a] = (await this.models(a)).models;
    const cwd = windowsSideCwd ?? process.cwd();
    // 和流程里的步骤一样：没选模型时用设置里这个 agent 的默认；Antigravity 拼强度、命令行 agent 检查模型列表
    const c = this.choice(who, { model: pick.model ?? '', effort: pick.effort ?? '', fast: false });
    const em = await this.engineModel(who, c.model, c.effort);
    const started = Date.now();
    const h = this.runFn(who, flowParsePrompt(lang, description, catalogs, kindsFor(null, lang, this.data.settings.customRoles)), {
      cwd, write: false, onEvent: () => {}, model: em.model, effort: em.effort, ...this.engineOpts(who),
    });
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => { h.stop(); reject(new Error('draft-timeout')); }, this.draftTimeout); });
    const r = await Promise.race([h.done, timeout]).finally(() => clearTimeout(timer));
    this.addUsage(who, c.model || 'default', r.usage, Date.now() - started);
    save(this.data);
    if (!r.ok) throw new Error(r.error ?? 'error');
    const parsed = parseFlowJson(r.text);
    if (!parsed) throw new Error('unparsed');
    // 模型名不在列表里的去掉，避免传给引擎一个不存在的模型
    for (const st of parsed.steps) {
      const list = catalogs[st.agent] ?? [];
      const m = list.find((x) => x.id === st.model);
      if (!m) { st.model = ''; st.effort = ''; } else if (!m.efforts.includes(st.effort)) st.effort = '';
    }
    // 名字按步骤自动起（比 AI 起的或截断的描述更好认）
    return flowFromSteps(parsed.steps, '', parsed.maxLoops, lang, this.data.settings.customRoles ?? []);
  }

  /**
   * Git 视图的 ✦：让一个 agent 根据暂存的改动起草提交说明（只读、一次性），返回给用户编辑。
   * 设置里没打开时拒绝（不只靠界面藏按钮）；只把暂存的 diff 放进提示词，agent 在一个空的临时目录里运行，什么都读不到；
   * 这里从不提交
   */
  async commitMessage(taskId: string): Promise<{ message: string }> {
    const t = this.task(taskId);
    if (!t) throw new Error('task-not-found');
    const s = this.data.settings;
    if (s.gitAiCommit !== true) throw new Error('ai-off');
    const enabled = this.enabledIds();
    const who = s.gitAiAgent && enabled.includes(s.gitAiAgent) && this.paths[s.gitAiAgent] ? s.gitAiAgent : enabled.find((a) => this.paths[a]);
    if (!who) throw new Error('no-agents');
    const input = await stagedForAi(this.workDir(t));
    const prompt = buildCommitPrompt({ ...input, instructions: s.gitAiInstructions, uiLang: s.lang });
    // 空的临时目录（Windows 版 agent 要能打开，WSL 下放在 Windows 那边）
    const base = dirname(worktreeRoot());
    mkdirSync(base, { recursive: true });
    const cwd = mkdtempSync(join(base, 'aga-commit-'));
    const model = who === 'cc' ? 'haiku' : undefined;
    const started = Date.now();
    try {
      const h = this.runFn(who, prompt, { cwd, write: false, onEvent: () => {}, model, ...this.engineOpts(who) });
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => { h.stop(); reject(new Error('git-timeout')); }, COMMIT_MESSAGE_TIMEOUT); });
      const r = await Promise.race([h.done, timeout]).finally(() => clearTimeout(timer));
      this.addUsage(who, model || 'default', r.usage, Date.now() - started);
      save(this.data);
      if (!r.ok) throw new Error(r.error ?? 'error');
      const message = cleanCommitMessage(r.text);
      if (!message) throw new Error('ai-empty');
      return { message };
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }

  /** agent 地图里一个节点的摘要和详细内容（运行中从内存，结束后从文件）；找不到为 null */
  agentNode(taskId: string, messageId: string, nodeId: string): { node: AgentNode; detail: AgentNodeDetail | null } | null {
    const m = this.task(taskId)?.messages.find((x): x is AgentMessage => x.kind === 'agent' && x.id === messageId);
    const node = m?.agents?.find((n) => n.id === nodeId);
    if (!m || !node) return null;
    // 运行中从内存读；结束后从文件读。没记过详细内容的节点给个空的；null 只表示文件没了
    const live = this.maps.get(m.id);
    const file = live ? null : readAgentMap(m.id);
    const empty: AgentNodeDetail = { id: node.id, tools: [] };
    const detail = live ? live.detail(node.id) ?? empty : file ? file.detail[node.id] ?? empty : null;
    return { node, detail };
  }

  /**
   * agent 地图里一个子 agent 的完整记录：从 Claude Code / Codex / Antigravity 自己的会话记录里读（只读结尾一段，条数有上限）。
   * 节点只按 m.agents 里的编号找；路径由 m.trace 和节点的引擎编号拼出来（编号先检查格式）。找不到节点为 null
   */
  async agentTranscript(taskId: string, messageId: string, nodeId: string, limit?: number): Promise<AgentTranscript | null> {
    const t = this.task(taskId);
    const m = t?.messages.find((x): x is AgentMessage => x.kind === 'agent' && x.id === messageId);
    const node = m?.agents?.find((n) => n.id === nodeId);
    if (!t || !m || !node) return null;
    const source = m.agent === 'cc' ? 'claude' : m.agent === 'cx' ? 'codex' : m.agent === 'ag' ? 'antigravity' : null;
    if (!source) return { source: 'claude', entries: [], truncated: false, missing: 'unsupported' };
    const none = (missing: AgentTranscript['missing']): AgentTranscript => ({ source, entries: [], truncated: false, missing });
    const tr = m.trace;
    if (!tr) return none('no-session');
    const live = this.maps.get(m.id);
    const file = live ? null : readAgentMap(m.id);
    const detailOf = (id: string) => (live ? live.detail(id) : file?.detail[id]);
    const ref = detailOf(node.id)?.ref ?? {};
    // 工作流里的 agent：runId 记在工作流那个节点上
    const runId = ref.runId ?? (node.parentId ? detailOf(node.parentId)?.ref?.runId : undefined);
    // 在 WSL / SSH 里跑的：项目现在还得在那个环境里（不然那边的目录对不上）
    if (tr.env && !t.env) return none('env');
    return readTranscript({
      source,
      ...(tr.env ? { env: t.env } : { home: tr.home ?? this.transcriptDeps.home(m.agent, this.paths[m.agent] ?? undefined) }),
      session: tr.session,
      cwd: tr.cwd,
      ref: { agentId: ref.agentId, runId, threadId: ref.threadId, conversationId: ref.conversationId, file: ref.file },
      near: node.startedAt,
      limit,
    }, this.transcriptDeps.run);
  }

  // ---------- 用量 ----------

  private addUsage(agent: AgentId, model: string, u: RunUsage | undefined, ms: number) {
    const total = (this.data.usage[agent] ??= emptyUsage());
    const add = (x: UsageTotals) => {
      x.runs++;
      x.ms += Math.max(0, ms);
      x.inputTokens += u?.inputTokens ?? 0;
      x.outputTokens += u?.outputTokens ?? 0;
      x.cachedTokens += u?.cachedTokens ?? 0;
      x.costUsd += u?.costUsd ?? 0;
    };
    add(total);
    add(total.byModel[model] ??= { runs: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0, costUsd: 0, ms: 0 });
  }

  /** 记下引擎报告的额度；运行中的报告可能只有一部分窗口，按 id 合并 */
  private setLimits(agent: AgentId, l: Omit<AgentLimits, 'at'>, merge = false) {
    const u = (this.data.usage[agent] ??= emptyUsage());
    const prev = merge ? u.limits?.windows ?? [] : [];
    const key = (w: { id: string; label?: string }) => `${w.id}|${w.label ?? ''}`;
    const windows = [...prev.filter((w) => !l.windows.some((x) => key(x) === key(w))), ...l.windows];
    u.limits = {
      at: Date.now(), windows,
      plan: l.plan ?? (merge ? u.limits?.plan : undefined),
      resetCredits: l.resetCredits ?? (merge ? u.limits?.resetCredits : undefined),
      ...(l.error ? { error: l.error } : {}),
    };
    save(this.data);
    if (!merge) this.emit('state', this.state());
  }

  /** 向三个软件要最新的额度（不消耗额度） */
  async refreshLimits(agents: AgentId[] = AGENT_IDS) {
    await Promise.all(agents.filter((a) => isBuiltinAgent(a)).map(async (a) => {
      const l = await readLimits(a, this.paths[a]);
      if (l.error && this.data.usage[a]?.limits?.windows.length) {
        // 读取失败时保留上一次的结果，只记下错误
        this.setLimits(a, { ...this.data.usage[a].limits!, error: l.error }, false);
      } else this.setLimits(a, l, false);
    }));
  }

  /** 把 AGA 自己统计的用量清零（不影响软件本身的额度） */
  resetUsage(agent: AgentId | null) {
    for (const a of agent ? [agent] : Object.keys(this.data.usage)) {
      const limits = this.data.usage[a]?.limits;
      this.data.usage[a] = { ...emptyUsage(), ...(limits ? { limits } : {}) };
    }
    save(this.data);
    this.emit('state', this.state());
  }

  /** 用掉一次 Codex 赠送的额度重置（界面上已确认） */
  async useCodexReset() {
    const exe = this.paths.cx;
    if (!exe) throw new Error('missing');
    if (!(this.data.usage.cx?.limits?.resetCredits ?? 0)) throw new Error('no-reset-credits');
    await consumeCodexReset(exe);
    await this.refreshLimits(['cx']);
  }

  /** 审查意见：交回执行者修复（itemId 为空时交回全部未处理的意见）或忽略 */
  async reviewAction(taskId: string, messageId: string, itemId: string | null, action: 'fix' | 'ignore' | 'rereview') {
    const t = this.task(taskId);
    const rm = t?.messages.find((m): m is AgentMessage => m.id === messageId && m.kind === 'agent');
    if (!t || !rm) throw new Error('not-found');
    const executor = this.executorFor(t, rm);
    if (action === 'rereview') {
      const taskText = this.lastUserText(t, rm);
      await this.review(t, taskText, executor ?? rm.agent, rm.agent);
      return;
    }
    const items = (rm.review?.items ?? []).filter((i) => i.state === 'open' && (!itemId || i.id === itemId));
    if (!items.length) return;
    if (action === 'ignore') {
      for (const i of items) i.state = 'ignored';
      this.touch(t, true);
      return;
    }
    if (!executor) throw new Error('no-executor');
    if (this.isBusy(t.id, executor)) throw new Error('agent-busy');
    for (const i of items) i.state = 'sent';
    this.note(t, 'note.sentBack', { executor, reviewer: rm.agent, n: String(items.length) });
    await this.run(t, executor, 'exec', fixPrompt(this.data.settings.lang, rm.agent, items));
  }

  private executorFor(t: Task, before: Message): AgentId | undefined {
    const idx = t.messages.indexOf(before);
    for (let i = idx - 1; i >= 0; i--) {
      const m = t.messages[i];
      if (m.kind === 'agent' && m.role === 'exec') return m.agent;
    }
    return undefined;
  }

  private lastUserText(t: Task, before: Message): string {
    const idx = t.messages.indexOf(before);
    for (let i = idx - 1; i >= 0; i--) {
      const m = t.messages[i];
      if (m.kind === 'user') return m.text;
    }
    return t.title;
  }

  /** 同一个问题同时问所有可用的 agent（只读） */
  async compare(taskId: string, text: string, agents?: AgentId[]) {
    const t = this.task(taskId);
    if (!t) throw new Error('task-not-found');
    // 没指定时问所有能用的：SSH 项目里不算用户自己的 ACP agent（只在本机运行，输入框里也不让选）
    const list = (agents ?? this.enabledIds().filter((a) => !(isUserAgentId(a) && t.env?.kind === 'ssh'))).filter((a) => this.paths[a]);
    if (!list.length) throw new Error('no-agents');
    if (list.some((a) => this.isBusy(t.id, a))) throw new Error('agent-busy');
    await this.loadImported(t);
    this.setTitle(t, text);
    const files = (t.attachments ?? []).filter((a) => !a.sentIn);
    const um = this.push(t, { kind: 'user', id: id(), at: Date.now(), text, ...(files.length ? { attachments: files.map((a) => ({ ...a })) } : {}) });
    for (const a of files) a.sentIn = um.id;
    const c = this.push<CompareMessage>(t, { kind: 'compare', id: id(), at: Date.now(), agents: list });
    const lang = this.data.settings.lang;
    const prompt = answerPrompt(lang, files.length ? `${text}\n\n${attachmentsPrompt(lang, files)}` : text);
    await Promise.all(list.map((a) => this.run(t, a, 'answer', prompt, { compareId: c.id })));
  }

  /** 对比之后：让每个 agent 看其他人的回答再表态 */
  async crossReview(taskId: string, compareId: string) {
    const t = this.task(taskId);
    const c = t?.messages.find((m): m is CompareMessage => m.kind === 'compare' && m.id === compareId);
    if (!t || !c) throw new Error('not-found');
    const answers = this.latestAnswers(t, compareId);
    const done = answers.filter((a) => a.status === 'done');
    if (done.length < 2) throw new Error('need-two-answers');
    if (done.some((a) => this.isBusy(t.id, a.agent))) throw new Error('agent-busy');
    const question = this.lastUserText(t, c);
    this.note(t, 'note.crossReview');
    await Promise.all(done.map((a) => this.run(t, a.agent, 'answer',
      crossReviewPrompt(this.data.settings.lang, question, done.filter((o) => o.agent !== a.agent).map((o) => ({ agent: o.agent, text: o.text }))),
      { compareId })));
  }

  private latestAnswers(t: Task, compareId: string): AgentMessage[] {
    const by = new Map<AgentId, AgentMessage>();
    for (const m of t.messages) if (m.kind === 'agent' && m.compareId === compareId) by.set(m.agent, m);
    return [...by.values()];
  }

  /** 采用某个 agent 的方案：让它接着自己的会话去执行 */
  async adopt(taskId: string, compareId: string, agent: AgentId, reviewer: AgentId | null) {
    const t = this.task(taskId);
    const c = t?.messages.find((m): m is CompareMessage => m.kind === 'compare' && m.id === compareId);
    if (!t || !c) throw new Error('not-found');
    if (this.isBusy(t.id, agent)) throw new Error('agent-busy');
    c.chosen = agent;
    this.note(t, 'note.adopted', { agent });
    const question = this.lastUserText(t, c);
    const m = await this.run(t, agent, 'exec', adoptPrompt(this.data.settings.lang));
    if (m.status === 'done' && reviewer && reviewer !== agent) await this.review(t, question, agent, reviewer);
  }

  /** 用户对授权请求的决定 */
  approve(taskId: string, approvalId: string, decision: ApprovalDecision) {
    const p = this.approvals.get(approvalId);
    const t = this.task(taskId);
    if (!p || !t || p.taskId !== taskId) throw new Error('not-found');
    const m = t.messages.find((x): x is AgentMessage => x.kind === 'agent' && x.id === p.messageId);
    const a = m?.approvals?.find((x) => x.id === approvalId);
    if (a) a.state = decision;
    this.approvals.delete(approvalId);
    p.resolve(decision);
    this.touch(t, true);
  }

  /** 退出应用前：停止所有正在运行的 agent */
  stopAll() {
    this.quitting = true;
    for (const [, r] of this.running) r.handle.stop();
    // 副本的 setup、teardown 是单独的进程组：AGA 退出时一起结束（setup 下次启动记为 interrupted；teardown 没记 tornDown，下次启动再跑）。
    // 退出后定时器不会再走，SIGTERM 之后补的 SIGKILL 发不出去：这里直接 SIGKILL
    for (const [, s] of this.setups) s.ctrl.abort();
    for (const [, s] of this.teardowns) s.ctrl.abort();
    killAllScripts();
  }

  stop(taskId: string) {
    let any = false;
    for (const [, r] of this.running) if (r.taskId === taskId) { r.handle.stop(); any = true; }
    // 在等副本 setup 的运行：不等了（setup 本身接着跑）
    for (const wake of this.setupWaits.get(taskId) ?? []) { wake(); any = true; }
    // 流程在两步之间（没有 agent 在跑）：记下来，下一步开始前停下
    if (!any && this.activeFlows.get(taskId)) this.stopAsked.add(taskId);
  }

  /** 发一条很短的只读消息，确认引擎能用、已登录 */
  async check(agent: AgentId) {
    // 删掉的用户 agent：不检查、不写连接状态
    if (!this.isLiveAgent(agent)) return;
    this.detect();
    if (!this.paths[agent]) {
      this.data.health[agent] = { health: 'missing', at: Date.now() };
      this.emit('state', this.state());
      return;
    }
    // 要 Node.js 却找不到 node：不用启动就知道跑不起来（agents() 里显示要先装 Node.js）
    if (this.noNode[agent]) {
      save(this.data);
      this.emit('state', this.state());
      return;
    }
    // 必须在 Windows 盘上的目录里测试：Antigravity 在 WSL 路径下找不到缓存的登录，会去弹浏览器登录页（\\wsl.localhost\… 也不行）
    const recent = toLocalPath(this.data.settings.recentProjects[0] ?? '');
    const cwd = checkCwdOk(recent) && isDir(recent) ? recent : windowsSideCwd ?? process.cwd();
    // 用户的 ACP agent：握手、开一个会话就知道能不能用、登没登录（不发消息、不调用模型）
    const user = this.user(agent);
    if (user) {
      const env = this.data.agentEnv?.[agent] ?? {};
      const exe = this.paths[agent]!;
      const r = await acpProbe(this.userSpawn(exe, user.args, env), { session: true, terminalAuth: this.terminalAuthOk(exe) });
      this.noteProbe(agent, r);
      return;
    }
    // Antigravity：先问登录了没有（没登录时发消息会打开浏览器登录页一直等）
    if (agent === 'ag' && !this.custom(agent)) this.agSignedIn.delete(this.agKey(this.paths.ag!, null));
    if (agent === 'ag' && !this.custom(agent) && (await this.agSignedOut(this.paths.ag!, null, cwd))) {
      this.data.health.ag = { health: 'logged-out', at: Date.now() };
      save(this.data);
      this.emit('state', this.state());
      return;
    }
    const go = () => this.runFn(agent, PROBE_PROMPT, { cwd, write: false, onEvent: () => {}, ...this.engineOpts(agent) }).done;
    // Claude Code 的检查和读额度、读模型列表的检查进程排队（共用一个登录文件，同时刷新会把登录弄丢）；连点两次共用一次
    const r = agent === 'cc' ? await probe('cc', 'check', (hold) => { const d = go(); hold(d); return d; }) : await go();
    this.data.health[agent] = r.ok
      ? { health: 'ready', at: Date.now() }
      : { health: r.loggedOut ? 'logged-out' : 'error', detail: r.error, at: Date.now() };
    save(this.data);
    this.emit('state', this.state());
  }

  /** 在桌面软件中打开当前任务 */
  async openDesktop(taskId: string, agent: AgentId) {
    const t = this.task(taskId);
    if (!t) throw new Error('task-not-found');
    if (agent === 'cc') {
      // 有会话时：claude://resume 把这个会话导入 Claude 桌面应用（归在项目文件夹下）并打开
      if (t.sessions.cc && /^[\w-]{8,80}$/.test(t.sessions.cc)) {
        await openExternal(`claude://resume?session=${encodeURIComponent(t.sessions.cc)}`);
        return;
      }
      // 还没有会话：claude://code/new 新开一个 Code 会话，并预选文件夹、预填任务
      const q = t.title || '';
      const url = `claude://code/new?folder=${encodeURIComponent(this.workView(t).agentCwd)}${q ? `&q=${encodeURIComponent(q)}` : ''}`;
      await openExternal(url);
      return;
    }
    if (agent === 'ag') {
      const app = locateDesktopApp('ag');
      if (!app) throw new Error('missing');
      // Start-Process 要自己加引号；Linux 上直接作为参数传给程序，不用引号
      const dir = this.workView(t).agentCwd;
      await openExternal(toAgentPath(app), [isPosixNative ? dir : `"${dir}"`]);
      return;
    }
    throw new Error('unsupported');
  }
}

/**
 * 这个项目在不能导入历史会话的 agent（Gemini CLI、Copilot、OpenCode、Cursor）里也有记录：用导入项目时的读取器看一遍（限时）。
 * 只看路径，不读会话内容
 */
let otherHits: { at: number; hits: Promise<{ agent: AgentId; raw: string }[]> } | null = null;
async function otherAgentsHere(same: (raw: string) => boolean): Promise<AgentId[]> {
  // 读一遍记 1 分钟（一次导入好几个项目、连着点几个项目时不重复读）；每个读取器之间让出事件循环
  if (!otherHits || Date.now() - otherHits.at > 60_000) {
    const tick = () => new Promise((r) => setImmediate(r));
    const hits = (async () => {
      const all: { agent: AgentId; raw: string }[] = [];
      for (const h of [...new Set([homedir(), winHome].filter((x): x is string => !!x))]) {
        for (const read of [() => readGeminiCli(h), () => readCopilot(h), () => readOpenCode(h, new Budget(300, 500)), () => readCursor(h, new Budget(300, 500))]) {
          for (const x of read()) all.push({ agent: x.agent, raw: x.raw });
          await tick();
        }
      }
      return all;
    })();
    otherHits = { at: Date.now(), hits };
  }
  const out = new Set<AgentId>();
  for (const x of await otherHits.hits) if (same(x.raw)) out.add(x.agent);
  return [...out];
}

// 绝对路径：/…、C:\… 或 C:/…、\\server\share
const ABS_PATH_RE = /^(?:\/|[A-Za-z]:[\\/]|\\\\)/;
// 路径里不该有控制字符（换行等会被拼进命令行）
const CTRL_RE = /[\u0000-\u001f\u007f]/;
const has = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);
const oneOf = <T extends string>(v: unknown, list: readonly T[]): v is T => typeof v === 'string' && (list as readonly string[]).includes(v);

/** 向导进度：形状不对就不收 */
function sanitizeOnboarding(v: unknown): Settings['onboarding'] | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  if (o.v !== 1) return null;
  if (!Number.isInteger(o.step) || (o.step as number) < 0 || (o.step as number) > ONBOARDING_MAX_STEP) return null;
  if (!(o.closedAt === null || (typeof o.closedAt === 'number' && Number.isFinite(o.closedAt) && o.closedAt >= 0))) return null;
  if (o.outcome !== undefined && !oneOf(o.outcome, ['done', 'later', 'skipped', 'upgraded'] as const)) return null;
  if (o.checklistHidden !== undefined && typeof o.checklistHidden !== 'boolean') return null;
  return {
    v: 1, closedAt: o.closedAt as number | null, step: o.step as number,
    ...(o.outcome !== undefined ? { outcome: o.outcome as 'done' } : {}),
    ...(o.checklistHidden !== undefined ? { checklistHidden: o.checklistHidden as boolean } : {}),
  };
}

/**
 * 通知、退出、外观、路径等较新的设置：逐项严格检查，不合法的忽略。
 * 请求体可能不是对象，所以每项都先确认 patch 是对象
 */
export function applyMoreSettings(s: Settings, patch: unknown, known: Set<AgentId>) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return;
  const p = patch as Record<string, unknown>;
  if (has(p, 'onboarding')) {
    const ob = sanitizeOnboarding(p.onboarding);
    if (ob) s.onboarding = ob;
  }
  // 通知事件：可以只传一部分，和现有的合并
  if (p.notifyOn && typeof p.notifyOn === 'object' && !Array.isArray(p.notifyOn)) {
    const n = p.notifyOn as Record<string, unknown>;
    const cur = s.notifyOn ?? { done: true, question: true, failed: true };
    const pick = (k: 'done' | 'question' | 'failed') => (typeof n[k] === 'boolean' ? (n[k] as boolean) : cur[k]);
    s.notifyOn = { done: pick('done'), question: pick('question'), failed: pick('failed') };
  }
  // AGA 自带插件的开关：只收认识的 id、只收 boolean，和现有的合并
  if (p.plugins && typeof p.plugins === 'object' && !Array.isArray(p.plugins)) {
    const next: Partial<Record<AgaPluginId, boolean>> = { ...(s.plugins ?? {}) };
    for (const [k, v] of Object.entries(p.plugins as Record<string, unknown>)) {
      if ((AGA_PLUGIN_IDS as readonly string[]).includes(k) && typeof v === 'boolean') next[k as AgaPluginId] = v;
    }
    s.plugins = next;
  }
  if (oneOf(p.notifyWhen, ['background', 'always'] as const)) s.notifyWhen = p.notifyWhen;
  if (oneOf(p.notifySound, ['off', 'soft', 'chime'] as const)) s.notifySound = p.notifySound;
  if (oneOf(p.reduceMotion, ['system', 'on', 'off'] as const)) s.reduceMotion = p.reduceMotion;
  if (oneOf(p.linkTarget, ['local-panel', 'panel', 'system'] as const)) s.linkTarget = p.linkTarget;
  for (const k of ['dockBadge', 'confirmQuitRunning', 'keepAwake', 'newProjectGit', 'gitAiCommit', 'warnModelSwitch'] as const) {
    if (typeof p[k] === 'boolean') s[k] = p[k] as boolean;
  }
  if (typeof p.sideTasksPerProject === 'number' && (SIDE_TASKS_OPTIONS as readonly number[]).includes(p.sideTasksPerProject)) s.sideTasksPerProject = p.sideTasksPerProject;
  // 每个 agent 的命令行路径：只认识的 agent、绝对路径；空字符串 = 恢复自动查找
  if (p.agentPaths && typeof p.agentPaths === 'object' && !Array.isArray(p.agentPaths)) {
    const next: Partial<Record<AgentId, string>> = { ...(s.agentPaths ?? {}) };
    for (const [a, v] of Object.entries(p.agentPaths as Record<string, unknown>).slice(0, 50)) {
      if (!known.has(a) || typeof v !== 'string') continue;
      const path = v.trim();
      if (!path) { delete next[a]; continue; }
      if (path.length > SETTING_PATH_MAX || CTRL_RE.test(path) || !ABS_PATH_RE.test(path)) continue;
      // WorkBuddy 只用公开的命令行：不收桌面软件里的引擎
      if (a === 'wb' && isWorkBuddyAppEngine(path)) continue;
      next[a] = path;
    }
    if (Object.keys(next).length) s.agentPaths = next; else delete s.agentPaths;
  }
  if (typeof p.reviewInstructions === 'string') {
    const text = p.reviewInstructions.slice(0, REVIEW_INSTRUCTIONS_MAX);
    if (text.trim()) s.reviewInstructions = text; else delete s.reviewInstructions;
  }
  // 每轮结束后的总结：可以只传一部分（开关、agent、模型、强度）；agent 为空 = 自动（模型、强度一起清掉）；null = 恢复默认（关）
  if (p.runSummary === null) delete s.runSummary;
  else if (p.runSummary && typeof p.runSummary === 'object' && !Array.isArray(p.runSummary)) {
    const r = p.runSummary as Record<string, unknown>;
    const on = typeof r.on === 'boolean' ? r.on : !!s.runSummary?.on;
    const next = { ...(on ? { on: true } : {}), ...mergePick(s.runSummary, r, (a) => known.has(a)) };
    if (Object.keys(next).length) s.runSummary = next; else delete s.runSummary;
  }
  // 起草提交说明用的 agent：空字符串 = 自动
  if (typeof p.gitAiAgent === 'string') {
    if (!p.gitAiAgent) delete s.gitAiAgent;
    else if (known.has(p.gitAiAgent)) s.gitAiAgent = p.gitAiAgent;
  }
  // 附加要求：允许换行和制表符，其他控制字符不收；超长不收（不悄悄截断）
  if (typeof p.gitAiInstructions === 'string' && p.gitAiInstructions.length <= GIT_AI_INSTRUCTIONS_MAX && !/[\u0000-\u0008\u000b-\u001f\u007f]/.test(p.gitAiInstructions)) {
    if (p.gitAiInstructions.trim()) s.gitAiInstructions = p.gitAiInstructions; else delete s.gitAiInstructions;
  }
  applyWorktreeSettings(s, p);
  applyPanelPins(s, p);
  if (typeof p.newProjectDir === 'string') {
    const dir = p.newProjectDir.trim();
    if (!dir) delete s.newProjectDir;
    else if (dir.length <= SETTING_PATH_MAX && !CTRL_RE.test(dir)) s.newProjectDir = dir;
  }
  applyTerminalSettings(s, p);
}

/** 独立副本的设置。worktreeByProject 是合并的：值为 true / false 时记下，null 时删掉；最多 WORKTREE_BY_PROJECT_MAX 个（多了丢最早的） */
function applyWorktreeSettings(s: Settings, p: Record<string, unknown>) {
  for (const k of ['worktreeDefault', 'worktreeCarry', 'worktreeScripts'] as const) {
    if (typeof p[k] === 'boolean') s[k] = p[k] as boolean;
  }
  const v = p.worktreeByProject;
  if (!v || typeof v !== 'object' || Array.isArray(v)) return;
  const next: Record<string, boolean> = { ...(s.worktreeByProject ?? {}) };
  for (const [k, x] of Object.entries(v as Record<string, unknown>).slice(0, WORKTREE_BY_PROJECT_MAX)) {
    if (!k || k.length > SETTING_PATH_MAX || CTRL_RE.test(k) || k === '__proto__') continue;
    if (x === null) { delete next[k]; continue; }
    if (typeof x !== 'boolean') continue;
    // 改过的排到最后（多了丢最早的）
    delete next[k];
    next[k] = x;
  }
  const keys = Object.keys(next);
  for (const k of keys.slice(0, Math.max(0, keys.length - WORKTREE_BY_PROJECT_MAX))) delete next[k];
  if (Object.keys(next).length) s.worktreeByProject = next; else delete s.worktreeByProject;
}

/**
 * 新标签页里固定的文件和网页。按项目、按项合并：{ [项目]: { [pinId]: 固定项 | null } }，null 去掉；
 * 新的加在最后（满 PANEL_PINS_MAX 个时不收），已经有的不动；改过的项目排到最后，多了丢最早的
 */
function applyPanelPins(s: Settings, p: Record<string, unknown>) {
  const v = p.panelPins;
  if (!v || typeof v !== 'object' || Array.isArray(v)) return;
  const old = s.panelPins;
  const next: Record<string, PanelPin[]> = old && typeof old === 'object' && !Array.isArray(old) ? { ...old } : {};
  for (const [k, items] of Object.entries(v as Record<string, unknown>).slice(0, PANEL_PINS_PROJECTS_MAX)) {
    if (!k || k.length > SETTING_PATH_MAX || CTRL_RE.test(k) || k === '__proto__') continue;
    if (!items || typeof items !== 'object' || Array.isArray(items)) continue;
    const list = pinsOf({ panelPins: next }, k);
    for (const [id, x] of Object.entries(items as Record<string, unknown>)) {
      const at = list.findIndex((q) => pinId(q) === id);
      if (x === null) { if (at >= 0) list.splice(at, 1); continue; }
      const pin = cleanPin(x);
      if (!pin || pinId(pin) !== id || at >= 0 || list.length >= PANEL_PINS_MAX) continue;
      list.push(pin);
    }
    delete next[k];
    if (list.length) next[k] = list;
  }
  const keys = Object.keys(next);
  for (const k of keys.slice(0, Math.max(0, keys.length - PANEL_PINS_PROJECTS_MAX))) delete next[k];
  if (Object.keys(next).length) s.panelPins = next; else delete s.panelPins;
}

/** 数字设置：取整后夹到范围里（不是数字就不收） */
const clampInt = (v: unknown, min: number, max: number): number | null =>
  (typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.round(v))) : null);

/** 终端设置。shell 路径能决定运行什么程序，和 agentPaths 一样只收绝对路径；空字符串 = 恢复默认 */
function applyTerminalSettings(s: Settings, p: Record<string, unknown>) {
  if (oneOf(p.terminalShell, TERMINAL_SHELL_SETTINGS)) s.terminalShell = p.terminalShell;
  if (typeof p.terminalShellPath === 'string') {
    const path = p.terminalShellPath.trim();
    if (!path) delete s.terminalShellPath;
    else if (path.length <= TERMINAL_SHELL_PATH_MAX && !CTRL_RE.test(path) && ABS_PATH_RE.test(path)) s.terminalShellPath = path;
  }
  if (typeof p.terminalWslDistro === 'string') {
    if (!p.terminalWslDistro) delete s.terminalWslDistro;
    else if (WSL_DISTRO_RE.test(p.terminalWslDistro)) s.terminalWslDistro = p.terminalWslDistro;
  }
  if (typeof p.terminalFontFamily === 'string') {
    // 字体名会写进 CSS：不许能跳出声明的字符
    const f = p.terminalFontFamily.trim();
    if (!f) delete s.terminalFontFamily;
    else if (f.length <= TERMINAL_FONT_FAMILY_MAX && !CTRL_RE.test(f) && !/[;{}<>]/.test(f)) s.terminalFontFamily = f;
  }
  const size = clampInt(p.terminalFontSize, TERMINAL_FONT_SIZE.min, TERMINAL_FONT_SIZE.max);
  if (size !== null) s.terminalFontSize = size;
  const sb = clampInt(p.terminalScrollback, TERMINAL_SCROLLBACK.min, TERMINAL_SCROLLBACK.max);
  if (sb !== null) s.terminalScrollback = sb;
  if (oneOf(p.terminalCursorStyle, TERMINAL_CURSOR_STYLES)) s.terminalCursorStyle = p.terminalCursorStyle;
  if (oneOf(p.terminalDock, TERMINAL_DOCKS)) s.terminalDock = p.terminalDock;
  for (const k of ['terminalCursorBlink', 'terminalConfirmClose'] as const) {
    if (typeof p[k] === 'boolean') s[k] = p[k] as boolean;
  }
}

/** 两份用量加起来（都没有时为 undefined） */
export function sumUsage(a?: RunUsage, b?: RunUsage): RunUsage | undefined {
  if (!a || !b) return a ?? b;
  const n = (x?: number, y?: number) => (x ?? 0) + (y ?? 0);
  return {
    inputTokens: n(a.inputTokens, b.inputTokens), outputTokens: n(a.outputTokens, b.outputTokens), cachedTokens: n(a.cachedTokens, b.cachedTokens),
    ...(a.costUsd != null || b.costUsd != null ? { costUsd: n(a.costUsd, b.costUsd) } : {}),
  };
}
