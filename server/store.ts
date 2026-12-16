// 任务和设置保存在数据目录的 state.json 里（只存在本机）。数据目录默认 ~/.aga，可以在设置里改（见 datahome.ts）。
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, isAbsolute } from 'node:path';
import { pause, resolveDataHome } from './datahome.ts';
import type { AgentHealth, AgentId, AgentUsage, Flow, Message, ProjectEnv, Settings, Task } from '../shared/types.ts';
import { markLost } from './agentmap.ts';

// 只看已经提交的位置（搬数据在启动时、加载这个模块之前做完）
// 测试保险：在 node --test 里（子进程也继承 NODE_TEST_CONTEXT），没设 AGA_HOME、位置也不在临时目录下面时
// 改用一个新的临时文件夹（也写进 AGA_HOME，子进程跟着用），免得测试读写真的 ~/.aga
if (process.env.NODE_TEST_CONTEXT && !process.env.AGA_HOME && !isUnder(resolveDataHome().dir, tmpdir())) {
  process.env.AGA_HOME = mkdtempSync(join(tmpdir(), 'aga-test-home-'));
}
const HOME = resolveDataHome();
const DIR = HOME.dir;
const FILE = join(DIR, 'state.json');

function isUnder(dir: string, root: string): boolean {
  const r = relative(root, dir);
  return !!r && !r.startsWith('..') && !isAbsolute(r);
}

export interface Persisted {
  version: 1;
  settings: Settings;
  tasks: Task[];
  health: Partial<Record<AgentId, { health: AgentHealth; detail?: string; at: number }>>;
  flows: Flow[];
  usage: Record<AgentId, AgentUsage>;
  /** 项目文件夹（Windows 路径）→ 在 Codex / Antigravity 里对应的项目 id */
  appProjects: Record<string, { cx?: string; ag?: string; cxLinked?: boolean }>;
  /** 2 = 自动起名的流程已经从箭头串（“Opus → Codex ↻2”）改成按形状起的名字 */
  flowNames?: 2;
  /** 这个实例建过独立副本的项目文件夹（启动时在这些仓库里找孤儿副本） */
  worktreeRepos?: string[];
  /** 还没删成的独立副本（任务已经删了）：启动时再试 */
  pendingRemovals?: PendingRemoval[];
  /** 允许自动跑的副本脚本：仓库根目录（本机路径）→ 允许过的 WorktreeScripts.hash（每个仓库最多 20 个、最多 200 个仓库，先进先出）。
   *  只能经 POST /api/tasks/:id/worktree/setup（要终端令牌和来源检查）写，不在 settings 里（PUT /api/settings 改不了） */
  worktreeTrust?: Record<string, string[]>;
  /** 删掉的任务用过的会话（"agent:编号"，最多 FORGOTTEN_MAX 个，先进先出）：导入历史会话时不再把它们导进来 */
  forgottenSessions?: string[];
  /** 用户删掉的导入任务的会话（"agent:编号"，最多 FORGOTTEN_MAX 个）：再导入时还在窗口里，但不再导进来（也不拿更早的补上） */
  removedImports?: string[];
  /**
   * 用户 ACP agent 的环境变量的值（可能是 API key）：agent id → 名字 → 值。不在 settings 里，
   * 所以 GET /api/state、推送的状态、诊断信息里都没有；只在启动那个 agent 时交给它
   */
  agentEnv?: Record<AgentId, Record<string, string>>;
  /**
   * 这个 AGA 实例（独立副本的锁写 aga:<id>:<任务>）和当时的数据目录。没有时按数据目录算（和以前一样）；
   * 数据目录搬走后 id 不变（见 Orchestrator 的 resolveInstance），手动复制的文件夹换新的 id
   */
  instance?: { id: string; dir: string };
  /** 以前的数据目录下的副本根目录（搬家后旧副本留在原处）：启动清理时也在这些下面找孤儿，空了就删掉 */
  worktreeRootsOld?: string[];
}

export const FORGOTTEN_MAX = 5000;

/** 要删的独立副本（任务删掉之后也在：失败了下次启动再试） */
export interface PendingRemoval {
  taskId: string;
  /** 项目文件夹（跑 git 用） */
  repo: string;
  dir: string;
  /** 副本根目录：直接删文件夹之前确认在这下面 */
  root: string;
  branch: string;
  /** 起点提交、上次应用的树（或起点的树）：判断有没有没应用的改动；启动清理时发现的孤儿没有 */
  baseCommit?: string;
  from?: string;
  /** 已经存过快照（删到一半失败、下次再试时不再存：文件夹可能只剩一半）：提交 id，null = 没有要存的 */
  snap?: string | null;
  at: number;
  /** 删之前要跑的 teardown（只在删任务时脚本已被允许才有；启动清理时发现的孤儿没有）：只跑一次，跑过记 tornDown */
  teardown?: { commands: string[]; timeoutMs: number; source: string; branch: string; env?: ProjectEnv; envPath?: string };
  tornDown?: boolean;
}

export const emptyUsage = (): AgentUsage => ({ since: Date.now(), runs: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0, costUsd: 0, ms: 0, byModel: {} });

const defaults = (): Persisted => ({
  version: 1,
  settings: {
    executor: 'cc', reviewer: 'cx', autoReview: true, lang: 'zh', recentProjects: [], projects: [], models: {},
    visibleModels: {}, visibleEfforts: {}, permission: 'auto', routing: true, maxLoops: 2, codexLinkedProjects: true, wslAgents: true,
  },
  tasks: [],
  health: {},
  flows: [],
  usage: { cc: emptyUsage(), cx: emptyUsage(), ag: emptyUsage() },
  appProjects: {},
});

/** 老用户（已有任务或项目）升级后不强制弹首次使用向导：直接记为已看过。全新安装保持没设置 */
export function migrateOnboarding(data: Pick<Persisted, 'settings' | 'tasks'>, now = Date.now()) {
  const s = data.settings;
  if (s.onboarding) return;
  const used = (data.tasks?.length ?? 0) > 0 || (s.projects?.length ?? 0) > 0 || (s.recentProjects?.length ?? 0) > 0;
  if (used) s.onboarding = { v: 1, closedAt: now, outcome: 'upgraded', step: 4 };
}

/**
 * 路径是 WorkBuddy 桌面软件里带的引擎（Windows：…/WorkBuddyAI/…/resources/app.asar.unpacked/cli/bin/codebuddy；
 * Mac：WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/bin/codebuddy）。AGA 不运行它，只用公开的命令行
 */
export function isWorkBuddyAppEngine(path: string): boolean {
  return /[\\/]app\.asar\.unpacked[\\/]cli[\\/](?:bin|dist)[\\/]codebuddy[\w.-]*$/i.test(path.trim().replace(/^"(.*)"$/, '$1'));
}

/**
 * 旧版本可以让 WorkBuddy 用桌面软件里带的引擎（设置里“引擎”选“WorkBuddy 软件”，或自定义路径指向软件里的引擎）。
 * 现在只用公开的命令行：去掉引擎来源的设置和指向软件里的自定义路径，自动改用命令行（没装时显示没找到和安装方法）；
 * 用过软件引擎的，之前的检查结果（多半是未登录）也不再算数
 */
export function migrateWorkBuddyEngine(data: Pick<Persisted, 'settings' | 'health'>) {
  const s = data.settings as Settings & { engineSource?: Record<string, unknown> };
  let usedApp = false;
  if (s.engineSource !== undefined) {
    usedApp = s.engineSource?.wb === 'desktop';
    delete s.engineSource;
  }
  const custom = s.agentPaths?.wb;
  if (typeof custom === 'string' && isWorkBuddyAppEngine(custom)) {
    usedApp = true;
    const next = { ...s.agentPaths };
    delete next.wb;
    if (Object.keys(next).length) s.agentPaths = next; else delete s.agentPaths;
  }
  if (usedApp && data.health) delete data.health.wb;
}

/**
 * 旧版本让 WorkBuddy 桌面软件里的引擎把配置（含登录）放在数据目录的 engines/wb 下。现在不用了：删掉（只删 AGA 自己数据目录里的，
 * 失败就算了），免得搬数据目录时一直带着它。engines 空了也删掉。删过之后目录不在了，以后启动什么也不做
 */
export function dropOldEngineConfig(root: string) {
  const dir = join(root, 'engines');
  if (!existsSync(join(dir, 'wb'))) return;
  try { rmSync(join(dir, 'wb'), { recursive: true, force: true }); } catch { /* 删不掉就留着 */ }
  try { if (!readdirSync(dir).length) rmdirSync(dir); } catch { /* 同上 */ }
}

/**
 * 上次 load() 读到了什么：file = 真的读到了；missing = 没有（新装）；unreadable = 在但读不了 / 不是 AGA 的数据
 * （云盘的占位文件、没同步完、正被别的程序占着、写坏了）。读不了时原文件另存为 backup；连另存都做不到时不写 state.json（见 save）
 */
export let stateLoad: { kind: 'file' | 'missing' | 'unreadable'; backup?: string; error?: string } = { kind: 'missing' };
/** state.json 读不了又没能另存：先不写（不能用空的数据盖掉用户的文件），等能把它挪开再写 */
let blocked = false;

/** 读 state.json：被占着（Windows 上杀毒、云盘同步）时等一等再试几次 */
function readState(): string {
  for (let i = 0; ; i++) {
    try { return readFileSync(FILE, 'utf8'); } catch (e) {
      const code = (e as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT' || i >= 3) throw e;
      pause(150 * (i + 1));
    }
  }
}

export function load(): Persisted {
  let text: string;
  try { text = readState(); } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') { stateLoad = { kind: 'missing' }; blocked = false; return defaults(); }
    console.error(`[aga] can't read ${FILE} (${code ?? e}); starting empty and leaving the file alone`);
    stateLoad = { kind: 'unreadable', error: String(code ?? 'read') };
    blocked = true;
    return defaults();
  }
  try {
    const data = fromText(text);
    dropOldEngineConfig(DIR);
    stateLoad = { kind: 'file' };
    blocked = false;
    return data;
  } catch (e) {
    // 读到了但不是 AGA 的数据（写坏了、只同步了一半）：原样另存一份，之后照常保存
    const backup = `${FILE}.unreadable-${Date.now()}`;
    console.error(`[aga] ${FILE} is not valid AGA data (${(e as Error)?.message ?? e}); keeping a copy as ${backup}`);
    try {
      writeFileSync(backup, text, process.platform === 'win32' ? undefined : { mode: 0o600 });
      stateLoad = { kind: 'unreadable', backup };
      blocked = false;
    } catch {
      stateLoad = { kind: 'unreadable', error: 'backup' };
      blocked = true;
    }
    return defaults();
  }
}

function fromText(text: string): Persisted {
  const raw = JSON.parse(text);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('not an object');
  const d = defaults();
  const data: Persisted = { ...d, ...raw, settings: { ...d.settings, ...raw.settings }, usage: { ...d.usage, ...raw.usage } };
  // 旧版本没有项目列表：用最近的项目补上
  if (!raw.settings?.projects) data.settings.projects = [...data.settings.recentProjects];
  migrateOnboarding(data);
  migrateWorkBuddyEngine(data);
  // 上次退出时仍在运行的消息，标记为已停止
  for (const t of data.tasks) {
    // 导入的任务的历史消息存在单独的文件里：打开时再读回来
    if (t.imported?.msgs) t.imported.pending = true;
    // 上次退出时还在跑的副本 setup：算失败（interrupted），用户可以再跑一次
    const su = t.worktree?.setup;
    if (su?.state === 'running') { su.state = 'failed'; su.interrupted = true; su.code = null; }
    for (const m of t.messages) {
      if (m.kind === 'agent' && m.status === 'running') m.status = 'stopped';
      // 还在跑的子 agent：重启后收不到它们的消息了
      if (m.kind === 'agent') markLost(m.agents);
      // 上次退出时还在跑的流程也算结束了
      if (m.kind === 'flow' && m.live) m.live = false;
    }
  }
  return data;
}

/** 读不了的 state.json 挪开（改名成 state.json.unreadable-<时间>），之后才能写新的；挪不开时抛错（下次再试） */
function moveUnreadableAside() {
  const backup = `${FILE}.unreadable-${Date.now()}`;
  try { renameSync(FILE, backup); } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') throw e;
  }
  blocked = false;
  if (existsSync(backup)) stateLoad = { ...stateLoad, backup };
}

let timer: NodeJS.Timeout | null = null;
let latest: Persisted | null = null;
/** 第一次还没写下去的改动是什么时候（没有待写的为 0） */
let pendingSince = 0;
/** 停下来 400ms 再写；一直在改（agent 连续输出）时最多隔 2 秒也写一次，崩溃时不会丢掉整段运行 */
const SAVE_DEBOUNCE_MS = 400;
const SAVE_MAX_WAIT_MS = 2000;

export function save(data: Persisted, now = false) {
  latest = data;
  if (timer) clearTimeout(timer);
  const write = () => {
    timer = null;
    if (!latest) return;
    if (!existsSync(DIR)) mkdirSync(DIR, { recursive: true });
    if (blocked) moveUnreadableAside();
    const tmp = `${FILE}.tmp`;
    // 里面有用户 agent 的环境变量（可能是 API key）：Mac / Linux 上只让自己读写
    writeFileSync(tmp, JSON.stringify(persisted(latest)), process.platform === 'win32' ? undefined : { mode: 0o600 });
    renameSync(tmp, FILE);
    pendingSince = 0;
  };
  // 计时器里写：失败（Windows 上杀毒、索引程序正占着文件）时不能抛出去（主进程会弹错误框），记下来过一秒再试
  const later = () => {
    try { write(); } catch (e) {
      console.error('[aga] saving state.json failed, retrying:', e);
      if (!timer) timer = setTimeout(later, 1000);
    }
  };
  const t = Date.now();
  if (!pendingSince) pendingSince = t;
  if (now) return write();
  timer = setTimeout(later, Math.max(0, Math.min(SAVE_DEBOUNCE_MS, pendingSince + SAVE_MAX_WAIT_MS - t)));
}

/** 退出前把还没写的立刻写下去：Electron 退出时不会等这 400ms 的计时器 */
export function flush() {
  if (timer && latest) save(latest, true);
}

export const dataDir = DIR;
/** 数据目录从哪来（env = AGA_HOME，custom = 设置里改过，default = ~/.aga） */
export const dataSource = HOME.source;
export const defaultDataDir = HOME.defaultDir;

// ---------- 导入的任务的历史消息：单独存，不写进 state.json ----------
// state.json 每次保存都整个重写；历史消息每个任务可能有上百 KB，放在这里会让每次保存都变慢

/** 写进 state.json 的样子：历史消息在内存里的导入任务，去掉最前面那几条（在单独的文件里） */
export function persisted(data: Persisted): Persisted {
  const strip = (t: Task) => !!t.imported?.msgs && !t.imported.pending;
  if (!Array.isArray(data.tasks) || !data.tasks.some(strip)) return data;
  return { ...data, tasks: data.tasks.map((t) => (strip(t) ? { ...t, messages: t.messages.slice(t.imported!.msgs) } : t)) };
}

const HIST_DIR = join(DIR, 'history');
const histFile = (taskId: string) => (/^[\w-]{1,64}$/.test(taskId) ? join(HIST_DIR, `${taskId}.json`) : null);

/** 存一个任务的历史消息；成功返回 true */
export async function saveHistory(taskId: string, msgs: Message[]): Promise<boolean> {
  const f = histFile(taskId);
  if (!f) return false;
  try {
    await mkdir(HIST_DIR, { recursive: true });
    await writeFile(`${f}.tmp`, JSON.stringify(msgs));
    await rename(`${f}.tmp`, f);
    return true;
  } catch (e) {
    console.error('[aga] saving history failed:', (e as Error)?.message ?? e);
    return false;
  }
}

/** 读回一个任务的历史消息（没有、读不了、条数不对为 null） */
export async function loadHistory(taskId: string, n: number): Promise<Message[] | null> {
  const f = histFile(taskId);
  if (!f) return null;
  try {
    const v = JSON.parse(await readFile(f, 'utf8'));
    return Array.isArray(v) && v.length === n && v.every((m) => m && typeof m === 'object' && typeof m.kind === 'string' && typeof m.id === 'string') ? v : null;
  } catch {
    return null;
  }
}

/** 删任务时删掉它的历史消息文件 */
export function dropHistory(taskId: string) {
  const f = histFile(taskId);
  if (f) try { rmSync(f, { force: true }); } catch { /* 下次再说 */ }
}
