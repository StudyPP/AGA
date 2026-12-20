// AGA 本地服务：只监听 127.0.0.1，提供界面和 API。
import { randomBytes } from 'node:crypto';
import { createReadStream, existsSync, lstatSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { extname, join, normalize } from 'node:path';
import type { AgentId, ServerEvent, Settings, ShellKind, Task, TerminalShells } from '../shared/types.ts';
import { AGENT_ID_RE, SHELL_KINDS, WRITE_HEADER, WSL_DISTRO_RE } from '../shared/types.ts';
import { AGENT_ID_SEG } from '../shared/agents.ts';
import { CustomAgentError } from './customAgents.ts';
import { collectDiagnostics } from './diagnostics.ts';
import { extensionAction, listExtensions } from './extensions.ts';
import { createAgentsFile, previewProjectFile, projectExistingFiles, projectFileLocal, projectFiles, projectInstructionsName, readInstructions, readProjectRaw, saveProjectText, writeInstructions } from './projfs.ts';
import { SshError, sshListDirs, validSshHost } from './ssh.ts';
import { MAX_ATTACHMENT, MAX_PATH_LOOKUP, mimeOf } from './files.ts';
import { officeToPdf } from './office.ts';
import { createBranch, fullDiff, gitSource, initRepo, listBranches, switchBranch } from './git.ts';
import * as gitops from './gitops.ts';
import { headAtOrBelowBase } from './worktree.ts';
import { Orchestrator, ProjectFolderErr } from './orchestrator.ts';
import { foldersOf } from '../shared/projectFolders.ts';
import { devReplay } from './devReplay.ts';
import { openUserEnvDialog, pickFolder, platform, toLocalPath, winHome } from './platform.ts';
import { dataDir, dataSource, defaultDataDir, flush as flushState, stateLoad } from './store.ts';
import { cleanupOld, inUse, itemsToMove, posixUnsafe, readPointer, sizeOf, startHeartbeat } from './datahome.ts';
import { cancelChange, checkTarget, dismissError, requestChange, type CheckCtx } from './datafolder.ts';
import { flushAgentMaps } from './agentmap-store.ts';
import { loadPty, ptyStatus } from './pty.ts';
import { listShellsHere, resolveShellHere } from './shell.ts';
import { createTermWs, hostOk, originOk, tokenOk } from './terminal-ws.ts';
import { TermError, TerminalManager, projectTermKey, taskTermKiller } from './terminals.ts';
import { wslDistros } from './wsl.ts';
import { UpdateChecker } from './updates.ts';
import pkgJson from '../package.json' with { type: 'json' };

/** 退出前把还没写的都写下去：state.json 和 agent 地图的详细内容 */
const flush = () => { flushState(); flushAgentMaps(); };

// 界面文件所在目录；startServer 时设定（命令行和桌面应用位置不同）
let WEB_DIR = '';
// 开发用：AGA_DEV_REPLAY 时 Claude Code 或 Codex 的步骤按录下的输出回放（见 devReplay.ts；打包的应用不认）
const replay = devReplay();
const orch = new Orchestrator(replay ? { replay } : {});

// ---------- 终端 ----------
// 令牌：startServer 时生成。桌面版经 IPC 交给界面，浏览器里由页面自己 POST /api/terminal-token 取
let TERM_TOKEN = '';
let DESKTOP = false;
/** 打包好的桌面版：检查有没有新版本（见 updates.ts）；其他时候没有 */
let UPDATES: UpdateChecker | null = null;
/** 实际监听的端口（Host / Origin 检查用） */
let PORT = 0;
/** 新任务页的项目终端：key（p-…）→ 在哪个文件夹开 shell（还没有任务时用；重启终端也走这里） */
const projectShells = new Map<string, Pick<Task, 'cwd' | 'agentCwd' | 'env'>>();
const terminals = new TerminalManager({
  pty: () => {
    const m = loadPty();
    return m ? (file, args, opts) => m.spawn(file, args, opts) : null;
  },
  ptyError: () => ptyStatus().error,
  resolve: (taskId, pick, distro) => {
    const t = orch.task(taskId);
    // 独立副本任务的终端开在副本里；不是任务时看是不是新任务页的项目终端
    const spec = t ? orch.workView(t) : projectShells.get(taskId);
    return spec ? resolveShellHere(spec, orch.currentSettings(), pick, distro) : null;
  },
  plat: platform,
});
/** 删任务时关掉它的终端；删独立副本之前等一会儿（Windows 上 shell 还占着文件夹时删不掉）。两处谁先调用都一样 */
const killTaskTerms = taskTermKiller(terminals);
orch.on('task-deleted', (taskId: string) => { void killTaskTerms(taskId); });
orch.terminalsGone = killTaskTerms;

/** 终端的 REST 接口都要带令牌（x-aga-term） */
const termAuthed = (req: IncomingMessage) => tokenOk(req.headers['x-aga-term'] as string | undefined, TERM_TOKEN);

function termFail(res: ServerResponse, e: any) {
  if (e instanceof TermError) return json(res, e.status, { error: e.message, ...(e.detail ? { detail: e.detail } : {}) });
  json(res, 400, { error: e?.message ?? 'error' });
}

/** 本机能用的 shell 和 WSL 发行版：查一次要几百毫秒，缓存 60 秒 */
let shellCache: { at: number; job: Promise<TerminalShells> } | null = null;
function terminalShells(): Promise<TerminalShells> {
  if (shellCache && Date.now() - shellCache.at < 60000) return shellCache.job;
  const job = (async () => ({ shells: listShellsHere(), distros: platform === 'windows' ? await wslDistros() : [] }))();
  shellCache = { at: Date.now(), job };
  job.catch(() => { shellCache = null; });
  return job;
}

// ---------- 服务端推送（SSE） ----------
const clients = new Set<ServerResponse>();
function broadcast(ev: ServerEvent) {
  const data = `data: ${JSON.stringify(ev)}\n\n`;
  for (const c of clients) c.write(data);
}
orch.on('state', (state) => broadcast({ type: 'state', state }));
orch.on('task', (task) => broadcast({ type: 'task', task }));
// 导入历史会话的进度
orch.on('history', (job) => broadcast({ type: 'history', job }));
// 独立副本应用 / 撤销改了项目文件夹：开着这个仓库的 Git 视图刷新
orch.on('git-changed', (taskId: string, cwd: string) => broadcast({ type: 'git', taskId, cwd }));

// ---------- 工具函数 ----------
function json(res: ServerResponse, code: number, body: unknown) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

/** 带 HTTP 状态的错误：顶层按 status 回复 */
class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

/** JSON 请求体的上限：能编辑的文本最大 1 MB，转义后也放得下 */
export const MAX_JSON_BODY = 8 * 1024 * 1024;

/**
 * 读整个请求体，最多 cap 字节。声明的长度超了直接拒绝；没声明（分块）时超了就不再存，读完后拒绝。
 * 超了抛 HttpError(413, 'too-large')
 */
async function readBody(req: IncomingMessage, cap: number): Promise<Buffer> {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > cap) throw new HttpError(413, 'too-large');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size <= cap) chunks.push(c as Buffer);
  }
  if (size > cap) throw new HttpError(413, 'too-large');
  return Buffer.concat(chunks);
}

async function body(req: IncomingMessage): Promise<any> {
  const buf = await readBody(req, MAX_JSON_BODY);
  if (!buf.length) return {};
  try { return JSON.parse(buf.toString('utf8')); } catch { throw new HttpError(400, 'bad-request'); }
}

/**
 * 写请求（非 GET 的 /api）只收 AGA 自己页面发的：
 * - 带 Origin 时必须正好是本服务（http://localhost:端口 或 http://127.0.0.1:端口；桌面版的窗口也是加载这个地址）。
 *   本机别的端口上的网页（预览面板里的开发服务器、ssh 端口转发）也不行
 * - 必须带 x-aga: 1。浏览器跨源发自定义请求头要先预检，本服务不答应预检，所以没带 Origin 的浏览器请求也发不进来
 */
export function writeAllowed(headers: IncomingMessage['headers'], port: number): boolean {
  const origin = headers.origin;
  if (origin !== undefined && !originOk(origin, port)) return false;
  return headers[WRITE_HEADER] === '1';
}

/** 写法对、而且有这个 agent（支持列表里的，或用户添加过的） */
const isAgent = (a: unknown): a is AgentId => typeof a === 'string' && AGENT_ID_RE.test(a) && orch.has(a);
/** 路由里的 agent id（支持列表的两个字母，或用户 agent 的 u-xxxxxx） */
const agentRoute = (tail: string) => new RegExp(`^/api/agents/${AGENT_ID_SEG}/${tail}$`);
/** 用户 agent 的表单出错：bad-name 等，400 */
function customFail(res: ServerResponse, e: any) {
  json(res, e?.message === 'not-found' ? 404 : 400, { error: e instanceof CustomAgentError || typeof e?.message === 'string' ? e.message : 'error' });
}
const agentOrNull = (a: unknown): AgentId | null => (isAgent(a) ? a : null);
/** 检查、读模型、登录、安装这些接口：只认还在的 agent（删掉的用户 agent 只留着给旧消息显示名字，这里回 404） */
const isLiveAgent = (a: unknown): a is AgentId => typeof a === 'string' && AGENT_ID_RE.test(a) && orch.isLiveAgent(a);

/** Office 编辑插件开着没有（默认关；和 server/officeEdit/index.ts 的 officeEditOn 一样，这里不为它加载插件代码） */
const officeEditEnabled = () => orch.currentSettings().plugins?.officeEdit === true;
/** 在 AGA 里改过 Office 文件：批注去掉 PDF 上的位置；独立副本任务的“有改动”记号跟着更新 */
function officeSaved(taskId: string, rel: string) {
  orch.officeEdited(taskId, rel);
  const t = orch.task(taskId);
  if (t?.worktree) void orch.worktreeTouched(t.id);
}

/** 长时间运行的操作：立即返回，进度通过 SSE 推送；出错时推一条状态 */
function background(p: Promise<unknown>) {
  p.catch((err) => console.error('[aga]', err?.message ?? err));
}

// ---------- Git 视图 ----------
// 都按任务找项目（用存下的 t.cwd，不收请求里的路径），都要终端令牌；写操作还要 Origin 正好是 AGA 自己的页面
const GIT_READS = new Set(['status', 'diff', 'log', 'show', 'stashes', 'branches']);
const GIT_WRITES = new Set(['stage', 'unstage', 'discard', 'commit', 'push', 'pull', 'fetch', 'commit-message', 'op', 'stash', 'undo-commit', 'branch']);

function gitFail(res: ServerResponse, e: any) {
  const detail = e instanceof gitops.GitError || e instanceof SshError ? e.detail : '';
  json(res, 400, { error: e?.message ?? 'error', ...(detail ? { detail: String(detail).slice(-4000) } : {}) });
}

/** 界面看到的 HEAD（head = 提交 id，branch = 分支名，null = 没有）：和现在的不一样时什么都不做 */
function gitExpect(b: any): gitops.GitGuard['expect'] {
  const ok = (v: unknown) => v === null || (typeof v === 'string' && v.length <= 256);
  const e: NonNullable<gitops.GitGuard['expect']> = {};
  if (b && Object.prototype.hasOwnProperty.call(b, 'head')) { if (!ok(b.head)) throw new gitops.GitError('bad-request'); e.oid = b.head; }
  if (b && Object.prototype.hasOwnProperty.call(b, 'branch')) { if (!ok(b.branch)) throw new gitops.GitError('bad-request'); e.head = b.branch; }
  return Object.keys(e).length ? e : undefined;
}

/** Git 视图、独立副本的接口都要终端令牌；写请求带了 Origin 时必须正好是本服务（浏览器跨站发的写请求一定带 Origin） */
function gitGuardOk(req: IncomingMessage, res: ServerResponse, write: boolean): boolean {
  if (!termAuthed(req)) { json(res, 403, { error: 'forbidden' }); return false; }
  if (write && req.headers.origin !== undefined && !originOk(req.headers.origin, PORT)) { json(res, 403, { error: 'forbidden' }); return false; }
  return true;
}

async function gitRoute(req: IncomingMessage, res: ServerResponse, m: RegExpExecArray) {
  const action = m[2];
  const write = req.method !== 'GET';
  if (!(write ? GIT_WRITES : GIT_READS).has(action)) return json(res, 404, { error: 'not-found' });
  if (!gitGuardOk(req, res, write)) return;
  const t = orch.task(m[1]);
  if (!t) return json(res, 404, { error: 'task-not-found' });
  // 独立副本任务：读写副本（固定在自己的分支上；stash 是整个仓库共用的，不给用）
  const cwd = orch.workDir(t);
  const busy = () => orch.busyIn(cwd);
  try {
    if (t.worktree) {
      if (!orch.worktreeFolderOk(t.id)) throw new gitops.GitError('worktree-missing');
      if (action === 'stashes') return json(res, 200, { stashes: [] });
      if (write && (action === 'branch' || action === 'stash')) throw new gitops.GitError('worktree-branch-locked');
      // 撤销起点提交（AGA 带过去的未提交改动）或更早的提交：之后丢弃、应用会把项目里用户自己的改动改回去
      if (write && action === 'undo-commit' && await headAtOrBelowBase(cwd, t.worktree.baseCommit)) throw new gitops.GitError('worktree-base-commit');
    }
    if (!write) {
      const sp = new URL(req.url ?? '', 'http://x').searchParams;
      switch (action) {
        case 'status': return json(res, 200, await gitops.gitStatus(cwd, busy()));
        case 'diff': return json(res, 200, await gitops.fileDiff(cwd, { path: sp.get('path'), staged: sp.get('staged') === '1', untracked: sp.get('untracked') === '1', orig: sp.get('orig') ?? undefined }));
        case 'log': return json(res, 200, await gitops.log(cwd, Number(sp.get('skip') ?? 0) || 0));
        case 'show': return json(res, 200, await gitops.show(cwd, sp.get('sha')));
        case 'stashes': return json(res, 200, { stashes: await gitops.stashes(cwd) });
        default: return json(res, 200, { ...(await gitops.branches(cwd)), busy: busy() });
      }
    }
    let b: any;
    try { b = await body(req); } catch { return json(res, 400, { error: 'bad-request' }); }
    if (!b || typeof b !== 'object' || Array.isArray(b)) return json(res, 400, { error: 'bad-request' });
    if (action === 'commit-message') return json(res, 200, await orch.commitMessage(t.id));
    const g: gitops.GitGuard = { busy, expect: gitExpect(b) };
    let out: unknown;
    switch (action) {
      case 'stage': out = await gitops.stage(cwd, { paths: b.paths, all: b.all === true }, g); break;
      case 'unstage': out = await gitops.unstage(cwd, { paths: b.paths, all: b.all === true }, g); break;
      case 'discard': out = await gitops.discard(cwd, { paths: b.paths }, g); break;
      case 'commit': out = await gitops.commit(cwd, { message: b.message, amend: b.amend === true, signoff: b.signoff === true, trackedOnly: b.trackedOnly === true, confirmPushed: b.confirmPushed === true }, g); break;
      case 'push': out = { status: await gitops.push(cwd, { publish: b.publish === true }, g) }; break;
      case 'pull': out = { status: await gitops.pull(cwd, g) }; break;
      case 'fetch': out = { status: await gitops.fetchRemote(cwd, g) }; break;
      case 'op': out = { status: await gitops.opAction(cwd, b.action, g) }; break;
      case 'stash': out = { status: await gitops.stashAction(cwd, { action: b.action, ref: b.ref, oid: b.oid, untracked: b.untracked === true, message: b.message }, g) }; break;
      case 'undo-commit': out = { status: await gitops.undoCommit(cwd, g) }; break;
      default: out = await gitops.branchAction(cwd, { action: b.action, name: b.name }, g);
    }
    // 开着同一个仓库的其他窗口 / 任务跟着刷新
    broadcast({ type: 'git', taskId: t.id, cwd });
    json(res, 200, out);
    // 独立副本：未应用的文件数、提交数跟着变（侧栏、删除确认用）
    if (t.worktree) void orch.worktreeTouched(t.id);
  } catch (e) { gitFail(res, e); }
}

// ---------- 独立副本 ----------
// GET 状态；POST apply（应用到项目文件夹）、undo（撤销上次应用，body { force?: boolean }）、
// setup（body { trust?: true, hash?: string }：允许这组脚本 / 再跑一次 setup）、setup-skip、setup-stop。和 Git 视图一样要令牌和 Origin。
// 允许脚本只能走这里（不在设置里：PUT /api/settings 改不了）
const WORKTREE_WRITES = new Set(['apply', 'undo', 'setup', 'setup-skip', 'setup-stop']);
async function worktreeRoute(req: IncomingMessage, res: ServerResponse, m: RegExpExecArray) {
  const action = m[2] ?? 'status';
  const write = req.method !== 'GET';
  if (write ? !WORKTREE_WRITES.has(action) : action !== 'status') return json(res, 404, { error: 'not-found' });
  if (!gitGuardOk(req, res, write)) return;
  const t = orch.task(m[1]);
  if (!t) return json(res, 404, { error: 'task-not-found' });
  try {
    if (!write) return json(res, 200, await orch.worktreeStatus(t.id));
    let b: any;
    try { b = await body(req); } catch { return json(res, 400, { error: 'bad-request' }); }
    if (!b || typeof b !== 'object' || Array.isArray(b)) return json(res, 400, { error: 'bad-request' });
    if (action === 'apply') return json(res, 200, await orch.applyWorktree(t.id, b.force === true));
    if (action === 'setup') return json(res, 200, await orch.worktreeSetup(t.id, { trust: b.trust === true, hash: b.hash }));
    if (action === 'setup-skip') return json(res, 200, await orch.worktreeSetupSkip(t.id));
    if (action === 'setup-stop') return json(res, 200, await orch.worktreeSetupStop(t.id));
    return json(res, 200, await orch.undoWorktreeApply(t.id, b.force === true));
  } catch (e) { gitFail(res, e); }
}

// ---------- 数据位置 ----------
// 决定 AGA 读写哪些文件：和用户 agent 的接口一样要终端令牌、Origin 正好是本服务（GET 也要：里面有路径和错误原因）
/** 桌面版：重启应用（startServer 时设定）；命令行没有，要用户自己重启 */
let RELAUNCH: (() => void) | null = null;
let APP_DIR: string | undefined;

/**
 * 系统会清理的、别的用户也能写的临时文件夹（os.tmpdir() 之外：/tmp 在 Mac 上不是 os.tmpdir()）。
 * AGA_TEST_TMP_OK=1：只拦 os.tmpdir()（测试的子进程把它指到别处，假的用户目录、目标都只能在 /tmp 下面）
 */
function tempDirs(): string[] {
  if (process.env.AGA_TEST_TMP_OK === '1') return [tmpdir()];
  if (platform === 'windows') {
    const sys = process.env.SystemRoot || 'C:\\Windows';
    return [tmpdir(), join(sys, 'Temp')];
  }
  return [
    tmpdir(), '/tmp', '/var/tmp', '/dev/shm', ...(platform === 'mac' ? ['/private/tmp', '/private/var/tmp'] : []),
    ...(platform === 'wsl' && winHome ? [join(winHome, 'AppData/Local/Temp'), toLocalPath('C:\\Windows\\Temp')] : []),
  ];
}

/** 这台电脑上所有用户共用的文件夹 */
function sharedDirs(): string[] {
  if (platform === 'windows') return [process.env.PUBLIC || 'C:\\Users\\Public'];
  if (platform === 'wsl') return [toLocalPath('C:\\Users\\Public')];
  if (platform === 'mac') return ['/Users/Shared'];
  return [];
}

function folderCtx(): CheckCtx {
  const s = orch.currentSettings();
  const local = (p: string) => (!p || /^ssh:\/\//i.test(p) ? '' : toLocalPath(p));
  return {
    platform,
    current: dataDir,
    defaultDir: defaultDataDir,
    home: homedir(),
    // 项目的额外文件夹也算（agent 能改那里）
    projects: [...new Set([...(s.projects ?? []), ...(s.recentProjects ?? []), ...orch.worktreeRepoList(),
      ...Object.keys(s.projectFolders ?? {}).flatMap((k) => foldersOf(s, k))].map(local).filter(Boolean))],
    worktreeRoots: [join(dataDir, 'worktrees'), ...(winHome ? [join(winHome, '.aga-worktrees')] : []), ...orch.oldWorktreeRoots()],
    tmpdirs: tempDirs(),
    sharedDirs: sharedDirs().filter(Boolean),
    appDir: APP_DIR,
    toLocal: toLocalPath,
    dataBytes: async () => { try { return await sizeOf(dataDir, await itemsToMove(dataDir)); } catch { return 0; } },
    inUse,
  };
}

/** 找不到位置时记下的那个文件夹现在又能用了（盘连回来了）：对话框里给“换回去” */
function reachable(dir: string): boolean {
  try { return !!dir && existsSync(join(dir, 'state.json')) && !lstatSync(dir).isSymbolicLink() && posixUnsafe(dir, { exists: true, kind: 'aga' }) === null; } catch { return false; }
}

function dataFolderInfo() {
  const p = dataSource === 'env' ? null : readPointer();
  const c = p?.change;
  const e = p?.lastError;
  return {
    dir: dataDir, defaultDir: defaultDataDir, source: dataSource, restart: RELAUNCH ? 'auto' : 'manual',
    // requested = 等重启；committed = 已经搬过去了、收尾（旧位置的 state.json 改名）没做完，下次启动再试
    ...(c ? { pending: { mode: c.mode, to: c.to, at: c.at, step: c.step === 'committed' ? 'finishing' : 'waiting' } } : {}),
    ...(e ? { lastError: { ...e, ...(e.code === 'missing' && reachable(e.to) ? { reachable: true } : {}) } } : {}),
    // 这次启动时 state.json 读不了：AGA 空着启动的，原文件另存在 backup（没能另存时不覆盖它）
    ...(stateLoad.kind === 'unreadable' ? { unreadable: { ...(stateLoad.backup ? { backup: stateLoad.backup } : {}) } } : {}),
    busy: orch.runningTasks() > 0,
    hasWorktrees: orch.hasWorktreesUnder(dataDir),
  };
}

async function dataFolderRoute(req: IncomingMessage, res: ServerResponse, m: RegExpExecArray) {
  const action = m[1] ?? '';
  if (!gitGuardOk(req, res, true)) return;
  if (req.method === 'GET') return json(res, 200, dataFolderInfo());
  let b: any;
  try { b = await body(req); } catch { return json(res, 400, { error: 'bad-request' }); }
  if (!b || typeof b !== 'object' || Array.isArray(b)) return json(res, 400, { error: 'bad-request' });
  if (action === 'check') {
    if (typeof b.path !== 'string' || !b.path.trim()) return json(res, 400, { error: 'bad-request' });
    return json(res, 200, await checkTarget(b.path, folderCtx()));
  }
  if (dataSource === 'env') return json(res, 409, { error: 'env' });
  if (action === 'cancel') { const r = cancelChange(homedir()); return json(res, r.status, r.body); }
  if (action === 'dismiss') { const r = dismissError(homedir()); return json(res, r.status, r.body); }
  const r = await requestChange({
    home: homedir(), env: process.env, current: dataDir, running: () => orch.runningTasks(),
    check: (p, opts) => checkTarget(p, folderCtx(), 0, opts), saveNow: () => { orch.saveNow(); flush(); }, inUse,
  }, b.path);
  if (r.status !== 200) return json(res, r.status, r.body);
  const relaunch = RELAUNCH;
  json(res, 200, { ...r.body, restart: relaunch ? 'auto' : 'manual' });
  // 桌面版：回复送出去之后重启（启动时搬数据，搬之前什么都不会再写）
  if (relaunch) setTimeout(relaunch, 300);
}

// ---------- 路由 ----------
type Handler = (req: IncomingMessage, res: ServerResponse, m: RegExpExecArray) => Promise<void> | void;
const routes: [string, RegExp, Handler][] = [
  ['GET', /^\/api\/state$/, (_q, res) => json(res, 200, orch.state())],
  ['GET', /^\/api\/events$/, (req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    res.write(`data: ${JSON.stringify({ type: 'state', state: orch.state() })}\n\n`);
    clients.add(res);
    const ping = setInterval(() => res.write(': ping\n\n'), 25000);
    req.on('close', () => { clearInterval(ping); clients.delete(res); });
  }],
  ['PUT', /^\/api\/settings$/, async (req, res) => {
    const patch = await body(req);
    // 不收的设置（WorkBuddy 指向桌面软件里的引擎）：说明原因
    try { orch.updateSettings(patch); } catch (e: any) { if (e?.message !== 'wb-app-engine') throw e; return json(res, 400, { error: e.message }); }
    json(res, 200, orch.state().settings);
  }],
  ['POST', /^\/api\/project$/, async (req, res) => json(res, 200, await orch.project(String((await body(req)).path ?? '')))],
  ['POST', /^\/api\/pick-folder$/, async (_q, res) => json(res, 200, { path: await pickFolder() })],
  ['POST', agentRoute('check'), (_q, res, m) => {
    if (!isLiveAgent(m[1])) return json(res, 404, { error: 'not-found' });
    background(orch.check(m[1])); json(res, 202, {});
  }],
  ['GET', agentRoute('models'), async (req, res, m) => {
    if (!isLiveAgent(m[1])) return json(res, 404, { error: 'not-found' });
    const refresh = new URL(req.url ?? '', 'http://x').searchParams.has('refresh');
    json(res, 200, await orch.models(m[1], refresh));
  }],
  // 登录：支持列表里的照旧在终端里打开；用户的 ACP agent 用它报的终端登录方式（body.methodId）
  ['POST', agentRoute('login'), async (req, res, m) => {
    if (!isLiveAgent(m[1])) return json(res, 404, { error: 'not-found' });
    try {
      const b = await body(req).catch(() => ({}));
      await orch.openLogin(m[1], typeof b?.methodId === 'string' ? b.methodId : undefined); json(res, 200, {});
    }
    catch (e: any) { json(res, 400, { error: e?.message ?? 'error' }); }
  }],
  // 用户的 ACP agent 用它自己的登录方式（type agent）：只在用户点了按钮时调用；可能要等用户在浏览器里登录完
  ['POST', agentRoute('authenticate'), async (req, res, m) => {
    if (!gitGuardOk(req, res, true)) return;
    if (!isLiveAgent(m[1])) return json(res, 404, { error: 'not-found' });
    try { const b = await body(req); await orch.authenticate(m[1], b?.methodId); json(res, 200, {}); }
    catch (e: any) { customFail(res, e); }
  }],
  // 用户自己添加的 ACP agent：增、改、删、测试连接。环境变量的值只进不出（GET /api/state 里只有名字）。
  // 这些接口能决定运行什么程序：和 Git 视图一样要终端令牌，Origin 必须正好是本服务
  ['POST', /^\/api\/custom-agents$/, async (req, res) => {
    if (!gitGuardOk(req, res, true)) return;
    try { json(res, 200, orch.createCustomAgent(await body(req))); }
    catch (e: any) { customFail(res, e); }
  }],
  ['POST', /^\/api\/custom-agents\/test$/, async (req, res) => {
    if (!gitGuardOk(req, res, true)) return;
    try { json(res, 200, await orch.testCustomAgent(await body(req))); }
    catch (e: any) { customFail(res, e); }
  }],
  ['PUT', /^\/api\/custom-agents\/(u-[a-z0-9]{6})$/, async (req, res, m) => {
    if (!gitGuardOk(req, res, true)) return;
    try { orch.updateCustomAgent(m[1], await body(req)); json(res, 200, {}); }
    catch (e: any) { customFail(res, e); }
  }],
  ['DELETE', /^\/api\/custom-agents\/(u-[a-z0-9]{6})$/, (req, res, m) => {
    if (!gitGuardOk(req, res, true)) return;
    try { orch.removeCustomAgent(m[1]); json(res, 200, {}); }
    catch (e: any) { customFail(res, e); }
  }],
  // 项目的额外文件夹：整个换掉 { project, folders }。agent 能改这些文件夹：和用户 agent 一样要终端令牌，Origin 必须正好是本服务
  ['PUT', /^\/api\/project-folders$/, async (req, res) => {
    if (!gitGuardOk(req, res, true)) return;
    let b: any;
    try { b = await body(req); } catch { return json(res, 400, { error: 'bad-request' }); }
    if (!b || typeof b !== 'object' || Array.isArray(b)) return json(res, 400, { error: 'bad-request' });
    try { json(res, 200, { folders: await orch.setProjectFolders(b.project, b.folders) }); }
    catch (e: any) {
      if (!(e instanceof ProjectFolderErr)) throw e;
      json(res, e.code === 'no-such-project' ? 404 : 400, { error: e.code, ...(e.folder !== undefined ? { folder: e.folder } : {}) });
    }
  }],
  // Claude Code 的长期令牌：在终端里运行官方的 claude setup-token（AGA 不读输出、不存令牌）
  ['POST', /^\/api\/agents\/cc\/setup-token$/, async (_q, res) => {
    try { await orch.openClaudeSetupToken(); json(res, 200, {}); }
    catch (e: any) { json(res, 400, { error: e?.message ?? 'error' }); }
  }],
  // Windows：打开当前用户的“环境变量”对话框（用户自己设 CLAUDE_CODE_OAUTH_TOKEN 用）
  ['POST', /^\/api\/system\/user-env$/, async (_q, res) => {
    try { await openUserEnvDialog(); json(res, 200, {}); }
    catch (e: any) { json(res, 400, { error: e?.message ?? 'error' }); }
  }],
  ['GET', /^\/api\/agents\/catalog$/, (_q, res) => json(res, 200, orch.catalog())],
  // 诊断信息（复制给开发者用）：不含主机名、项目路径、任务内容、环境变量和令牌
  ['GET', /^\/api\/diagnostics$/, async (_q, res) => json(res, 200, await collectDiagnostics({
    agents: () => orch.agents(),
    enginePaths: () => orch.enginePaths(),
    sshCount: () => orch.currentSettings().sshConnections?.length ?? 0,
    wslInfo: () => orch.wslInfo(),
    git: () => gitSource(),
    dataDir,
    dataFolder: dataSource,
    terminal: () => ptyStatus(),
  }))],
  ['GET', /^\/api\/data-folder$/, dataFolderRoute],
  ['POST', /^\/api\/data-folder\/(check|change|cancel|dismiss)$/, dataFolderRoute],
  ['GET', /^\/api\/system$/, async (_q, res) => json(res, 200, { platform, git: await gitSource(), dataDir })],
  ['GET', /^\/api\/extensions$/, async (req, res) => {
    const refresh = new URL(req.url ?? '', 'http://x').searchParams.has('refresh');
    json(res, 200, await listExtensions(orch.enginePaths(), refresh));
  }],
  ['POST', /^\/api\/extensions\/action$/, async (req, res) => {
    const b = await body(req);
    if (!['enable', 'disable', 'remove'].includes(b.action)) return json(res, 400, { error: 'bad-request' });
    try {
      await extensionAction(orch.enginePaths(), String(b.key), b.action);
      json(res, 200, await listExtensions(orch.enginePaths(), true));
    } catch (e: any) { json(res, 400, { error: e?.message ?? 'error' }); }
  }],
  // agent 地图里一个节点的详细内容（id 只拿来和这条消息的节点比，不当路径用）
  ['GET', /^\/api\/tasks\/([\w-]+)\/messages\/([\w-]+)\/agent-node$/, async (req, res, m) => {
    const sp = new URL(req.url ?? '', 'http://x').searchParams;
    const node = sp.get('id') ?? '';
    // view=transcript：子 agent 的完整记录（从 agent 自己的会话记录里读，条数有上限）
    if (sp.get('view') === 'transcript') {
      const lim = Number(sp.get('limit') ?? '');
      const tr = await orch.agentTranscript(m[1], m[2], node, Number.isFinite(lim) && lim > 0 ? lim : undefined);
      if (!tr) return json(res, 404, { error: 'not-found' });
      return json(res, 200, tr);
    }
    const r = orch.agentNode(m[1], m[2], node);
    if (!r) return json(res, 404, { error: 'not-found' });
    json(res, 200, r);
  }],
  ['GET', /^\/api\/tasks\/([\w-]+)\/files$/, async (req, res, m) => {
    const t = orch.task(m[1]);
    if (!t) return json(res, 404, { error: 'task-not-found' });
    const sp = new URL(req.url ?? '', 'http://x').searchParams;
    // all=1：文件树要整个项目（上限高一些）；独立副本任务看副本
    const v = orch.workView(t);
    json(res, 200, await projectFiles(v.cwd, v.env, sp.get('q') ?? '', sp.get('all') === '1' ? 5000 : 300));
  }],
  // 回复里提到的相对路径在不在（只读）：文件列表只取前 300 个，大项目里靠后的文件要单独查。
  // 用 POST：一次最多 64 个路径，放进网址会太长；照写请求的规矩要 x-aga 和本服务的 Origin
  ['POST', /^\/api\/tasks\/([\w-]+)\/paths$/, async (req, res, m) => {
    const t = orch.task(m[1]);
    if (!t) return json(res, 404, { error: 'task-not-found' });
    const b = await body(req);
    if (!Array.isArray(b?.paths) || b.paths.length > MAX_PATH_LOOKUP) return json(res, 400, { error: 'bad-request' });
    // 独立副本任务查副本（和预览、打开文件用的是同一个文件夹）
    const v = orch.workView(t);
    json(res, 200, { paths: await projectExistingFiles(v.cwd, b.paths, v.env) });
  }],
  ['GET', /^\/api\/tasks\/([\w-]+)\/file$/, async (req, res, m) => {
    const t = orch.task(m[1]);
    if (!t) return json(res, 404, { error: 'task-not-found' });
    try { json(res, 200, await previewProjectFile(orch.workDir(t), new URL(req.url ?? '', 'http://x').searchParams.get('path') ?? '')); }
    catch (e: any) { json(res, 400, { error: e?.message ?? 'error' }); }
  }],
  ['PUT', /^\/api\/tasks\/([\w-]+)\/file$/, async (req, res, m) => {
    // 在 AGA 里编辑后保存（只限项目里的文本文件）
    const t = orch.task(m[1]);
    if (!t) return json(res, 404, { error: 'task-not-found' });
    const b = await body(req);
    if (typeof b.path !== 'string' || typeof b.content !== 'string') return json(res, 400, { error: 'bad-request' });
    try {
      json(res, 200, await saveProjectText(orch.workDir(t), b.path, b.content, typeof b.mtime === 'number' ? b.mtime : undefined));
      if (t.worktree) void orch.worktreeTouched(t.id);
    }
    catch (e: any) { json(res, e?.message === 'changed-on-disk' ? 409 : 400, { error: e?.message ?? 'error' }); }
  }],
  ['GET', /^\/api\/tasks\/([\w-]+)\/raw$/, async (req, res, m) => {
    // 原始文件（PDF、图片、Markdown 里引用的图片）：只限项目里的文件
    const t = orch.task(m[1]);
    if (!t) return json(res, 404, { error: 'task-not-found' });
    const rel = new URL(req.url ?? '', 'http://x').searchParams.get('path') ?? '';
    let src: { path: string } | { data: Buffer };
    try { src = await readProjectRaw(orch.workDir(t), rel); }
    catch (e: any) { return json(res, 400, { error: e?.message ?? 'error' }); }
    const type = mimeOf(rel);
    // PDF 要交给浏览器自带的阅读器（沙箱里不能用）；其他类型一律放进沙箱，SVG 之类的文件里的脚本不会运行
    res.writeHead(200, {
      'content-type': type, 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff',
      ...(type === 'application/pdf' ? {} : { 'content-security-policy': "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'" }),
    });
    if ('data' in src) res.end(src.data); else createReadStream(src.path).pipe(res);
  }],
  // 附件：请求体就是文件内容，文件名放在 ?name=
  ['POST', /^\/api\/tasks\/([\w-]+)\/attachments$/, async (req, res, m) => {
    try {
      // 附件的上限比 JSON 的大（MAX_ATTACHMENT）
      const data = await readBody(req, MAX_ATTACHMENT);
      const name = new URL(req.url ?? '', 'http://x').searchParams.get('name') ?? 'file';
      json(res, 200, await orch.addAttachment(m[1], name, data));
    } catch (e: any) { json(res, e instanceof HttpError ? e.status : 400, { error: e.message }); }
  }],
  ['DELETE', /^\/api\/tasks\/([\w-]+)\/attachments\/([\w-]+)$/, async (_q, res, m) => {
    try { await orch.removeAttachment(m[1], m[2]); json(res, 200, {}); } catch (e: any) { json(res, 400, { error: e.message }); }
  }],
  // 文件批注
  ['POST', /^\/api\/tasks\/([\w-]+)\/annotations$/, async (req, res, m) => {
    try { json(res, 200, orch.addAnnotation(m[1], await body(req))); } catch (e: any) { json(res, 400, { error: e.message }); }
  }],
  ['DELETE', /^\/api\/tasks\/([\w-]+)\/annotations\/([\w-]+)$/, (_q, res, m) => {
    try { orch.removeAnnotation(m[1], m[2]); json(res, 200, {}); } catch (e: any) { json(res, 400, { error: e.message }); }
  }],
  // Office 文档：用本机的 Word / PowerPoint 转成 PDF 后预览（结果按文件修改时间缓存）
  ['GET', /^\/api\/tasks\/([\w-]+)\/office$/, async (req, res, m) => {
    const t = orch.task(m[1]);
    if (!t) return json(res, 404, { error: 'task-not-found' });
    try {
      const pdf = await officeToPdf(await projectFileLocal(orch.workDir(t), new URL(req.url ?? '', 'http://x').searchParams.get('path') ?? ''));
      res.writeHead(200, { 'content-type': 'application/pdf', 'cache-control': 'no-cache' });
      createReadStream(pdf).pipe(res);
    } catch (e: any) { json(res, 400, { error: e?.message ?? 'error' }); }
  }],
  // Office 编辑插件（可选，默认关）：读可编辑的模型、保存修改、撤销上一次保存。插件关着时一律 403 plugin-off，
  // 代码也只在打开后才加载（./officeEdit/）。护栏和文本文件的保存一样：路径必须在项目里（解开链接后）、写请求要 x-aga 和本服务的 Origin
  ['GET', /^\/api\/tasks\/([\w-]+)\/office-model$/, async (req, res, m) => {
    if (!officeEditEnabled()) return json(res, 403, { error: 'plugin-off' });
    const t = orch.task(m[1]);
    if (!t) return json(res, 404, { error: 'task-not-found' });
    const oe = await import('./officeEdit/index.ts');
    const sp = new URL(req.url ?? '', 'http://x').searchParams;
    try { json(res, 200, await oe.getModel(orch.workDir(t), sp.get('path') ?? '', Number(sp.get('sheet') ?? 0) || 0)); }
    catch (e: any) { const r = oe.officeErrorReply(e); json(res, r.status, r.body); }
  }],
  ['POST', /^\/api\/tasks\/([\w-]+)\/office-edit$/, async (req, res, m) => {
    if (!officeEditEnabled()) return json(res, 403, { error: 'plugin-off' });
    const t = orch.task(m[1]);
    if (!t) return json(res, 404, { error: 'task-not-found' });
    const oe = await import('./officeEdit/index.ts');
    const b = await body(req);
    try {
      const r = await oe.saveEdits(orch.workDir(t), b);
      officeSaved(t.id, String(b.path));
      json(res, 200, r);
    } catch (e: any) { const r = oe.officeErrorReply(e); json(res, r.status, r.body); }
  }],
  ['POST', /^\/api\/tasks\/([\w-]+)\/office-edit\/undo$/, async (req, res, m) => {
    if (!officeEditEnabled()) return json(res, 403, { error: 'plugin-off' });
    const t = orch.task(m[1]);
    if (!t) return json(res, 404, { error: 'task-not-found' });
    const oe = await import('./officeEdit/index.ts');
    const b = await body(req);
    try {
      const r = await oe.undoSave(orch.workDir(t), b);
      officeSaved(t.id, String(b.path));
      json(res, 200, r);
    } catch (e: any) { const r = oe.officeErrorReply(e); json(res, r.status, r.body); }
  }],
  // 流程
  ['PUT', /^\/api\/flows$/, async (req, res) => {
    try { json(res, 200, orch.saveFlow(await body(req))); } catch (e: any) { json(res, 400, { error: e.message }); }
  }],
  ['DELETE', /^\/api\/flows\/([\w-]+)$/, (_q, res, m) => { orch.deleteFlow(m[1]); json(res, 200, {}); }],
  ['POST', /^\/api\/flows\/draft$/, async (req, res) => {
    const b = await body(req);
    const text = String(b.text ?? '').trim();
    if (!text) return json(res, 400, { error: 'bad-request' });
    // 用哪个 agent、模型看设置 › 画布（请求里的 agent 不再用）
    try { json(res, 200, await orch.draftFlow(text.slice(0, 4000))); }
    catch (e: any) { json(res, 400, { error: e?.message ?? 'error' }); }
  }],
  // 用量
  ['POST', /^\/api\/usage\/refresh$/, async (req, res) => {
    const b = await body(req);
    await orch.refreshLimits(isAgent(b.agent) ? [b.agent] : undefined);
    json(res, 200, orch.state().usage);
  }],
  ['POST', /^\/api\/usage\/reset$/, async (req, res) => { const b = await body(req); orch.resetUsage(agentOrNull(b.agent)); json(res, 200, {}); }],
  ['POST', /^\/api\/usage\/codex-reset$/, async (_q, res) => {
    try { await orch.useCodexReset(); json(res, 200, orch.state().usage); } catch (e: any) { json(res, 400, { error: e?.message ?? 'error' }); }
  }],
  // 项目
  ['POST', /^\/api\/projects$/, async (req, res) => {
    try { json(res, 200, await orch.addProject(String((await body(req)).path ?? ''))); } catch (e: any) { json(res, 400, { error: e.message }); }
  }],
  ['POST', /^\/api\/projects\/create$/, async (req, res) => {
    const b = await body(req);
    try { json(res, 200, await orch.createProject(String(b.parent ?? ''), String(b.name ?? ''), !!b.git)); } catch (e: any) { json(res, 400, { error: e.message }); }
  }],
  ['POST', /^\/api\/projects\/sync$/, async (req, res) => {
    json(res, 200, await orch.syncProject(String((await body(req)).path ?? '')));
  }],
  ['POST', /^\/api\/projects\/open-codex$/, async (_q, res) => {
    try { await orch.openCodexForProject(); json(res, 200, {}); } catch (e: any) { json(res, 400, { error: e.message }); }
  }],
  // 从 agent 软件的记录里导入项目
  ['GET', /^\/api\/projects\/scan$/, async (_q, res) => {
    try { json(res, 200, await orch.scanProjects()); } catch (e: any) { json(res, 500, { error: e?.message ?? 'error' }); }
  }],
  // { paths, history?: true }：history = 同时在后台导入这些项目的历史会话（返回 history.job，进度见 GET /api/history/:job 和 SSE 的 history 事件）
  ['POST', /^\/api\/projects\/import$/, async (req, res) => {
    const b = await body(req);
    json(res, 200, await orch.importProjects(b?.paths, { history: b?.history === true }));
  }],
  // { path }：导入一个项目的历史会话（侧栏项目菜单）
  ['POST', /^\/api\/projects\/history$/, async (req, res) => {
    const path = (await body(req))?.path;
    if (typeof path !== 'string' || !path.trim() || path.length >= 1024) return json(res, 400, { error: 'bad-request' });
    json(res, 200, orch.importHistory([path]));
  }],
  ['GET', /^\/api\/history\/([\w-]+)$/, (_q, res, m) => {
    const job = orch.historyJob(m[1]);
    job ? json(res, 200, job) : json(res, 404, { error: 'not-found' });
  }],
  ['POST', /^\/api\/projects\/remove$/, async (req, res) => { orch.removeProject(String((await body(req)).path ?? '')); json(res, 200, {}); }],
  // 首页的分支小菜单和说明卡片：path 是项目路径（本机 / WSL / ssh://），先按 /api/project 的规则换成实际位置
  ['POST', /^\/api\/projects\/(branches|switch-branch|new-branch|git-init|instructions|create-agents|read-instructions|save-instructions)$/, async (req, res, m) => {
    const b = await body(req);
    try {
      const p = await orch.project(String(b.path ?? ''));
      if (!p.exists) throw new Error('folder-not-found');
      const name = String(b.name ?? '').trim();
      // 这个项目里有任务在跑（含并行分支的工作副本）时不许换分支：跑完的改动会落到别的分支上
      if ((m[1] === 'switch-branch' || m[1] === 'new-branch') && orch.busyIn(p.cwd)) throw new Error('task-running');
      switch (m[1]) {
        case 'branches': return json(res, 200, { ...(await listBranches(p.cwd)), busy: orch.busyIn(p.cwd) });
        case 'switch-branch': return json(res, 200, await switchBranch(p.cwd, name));
        case 'new-branch': return json(res, 200, await createBranch(p.cwd, name));
        case 'git-init': return json(res, 200, await initRepo(p.cwd));
        case 'instructions': { const file = await projectInstructionsName(p.cwd); return json(res, 200, { has: !!file, name: file }); }
        // 首页编辑说明文件：只能读写根目录下的 AGENTS.md / CLAUDE.md
        case 'read-instructions': return json(res, 200, await readInstructions(p.cwd, b.name ? String(b.name) : undefined));
        case 'save-instructions': return json(res, 200, await writeInstructions(p.cwd, String(b.name ?? ''), b.content, typeof b.mtime === 'number' ? b.mtime : undefined));
        default: return json(res, 200, { path: await createAgentsFile(p.cwd) });
      }
    } catch (e: any) { json(res, 400, { error: e?.message ?? 'error' }); }
  }],
  // 重新找 agent
  ['POST', /^\/api\/agents\/detect$/, (_q, res) => { orch.detect(); const st = orch.state(); broadcast({ type: 'state', state: st }); json(res, 200, st); }],
  // SSH：主机列表（check=主机 时测试连接、找 agent），远程文件夹（选位置用）
  ['GET', /^\/api\/ssh$/, async (req, res) => {
    const sp = new URL(req.url ?? '', 'http://x').searchParams;
    try { json(res, 200, await orch.sshHosts(sp.get('check') || undefined, sp.has('refresh'))); } catch (e: any) { json(res, 400, { error: e.message }); }
  }],
  ['POST', /^\/api\/ssh\/test$/, async (req, res) => {
    try { json(res, 200, await orch.testSsh(await body(req))); } catch (e: any) { json(res, 400, { error: e.message }); }
  }],
  ['POST', /^\/api\/ssh\/connections$/, async (req, res) => {
    try { json(res, 200, orch.addSshConnection(await body(req))); } catch (e: any) { json(res, 400, { error: e.message }); }
  }],
  ['PUT', /^\/api\/ssh\/connections\/([\w-]+)$/, async (req, res, m) => {
    try { json(res, 200, orch.updateSshConnection(m[1], await body(req))); } catch (e: any) { json(res, 400, { error: e.message }); }
  }],
  ['DELETE', /^\/api\/ssh\/connections\/([\w-]+)$/, (_q, res, m) => { orch.removeSshConnection(m[1]); json(res, 200, {}); }],
  ['GET', /^\/api\/ssh\/dirs$/, async (req, res) => {
    const sp = new URL(req.url ?? '', 'http://x').searchParams;
    const host = sp.get('host') ?? '';
    // 主机会拼进 ssh 的参数：以 - 开头的会被当成选项
    if (!validSshHost(host)) return json(res, 400, { error: 'bad-request' });
    try { json(res, 200, await sshListDirs(host, sp.get('path') ?? '')); } catch (e: any) { json(res, 400, { error: e.message }); }
  }],
  // 发行版里的 Claude Code、Codex、Antigravity：登录了没有、bubblewrap（?refresh 重新问）
  ['GET', /^\/api\/wsl\/([^/]+)\/status$/, async (req, res, m) => {
    const distro = decodeURIComponent(m[1]);
    if (!WSL_DISTRO_RE.test(distro)) return json(res, 400, { error: 'bad-request' });
    try { json(res, 200, await orch.wslStatus(distro, new URL(req.url ?? '', 'http://x').searchParams.has('refresh'))); } catch (e: any) { json(res, 400, { error: e.message }); }
  }],
  // 测试发行版里的这个 agent（发一句很短的话）；结束后返回新的状态
  ['POST', /^\/api\/wsl\/([^/]+)\/agents\/(cc|cx|ag)\/check$/, async (_q, res, m) => {
    const distro = decodeURIComponent(m[1]);
    if (!WSL_DISTRO_RE.test(distro)) return json(res, 400, { error: 'bad-request' });
    try { json(res, 200, await orch.checkInWsl(m[2] as 'cc' | 'cx' | 'ag', distro)); } catch (e: any) { json(res, 400, { error: e.message }); }
  }],
  // 发行版里这个 agent 的登录命令；{ open: true } 时在这台机器上开终端运行
  ['POST', /^\/api\/wsl\/([^/]+)\/agents\/(cc|cx|ag)\/sign-in$/, async (req, res, m) => {
    const distro = decodeURIComponent(m[1]);
    if (!WSL_DISTRO_RE.test(distro)) return json(res, 400, { error: 'bad-request' });
    try {
      const b = await body(req).catch(() => ({}));
      json(res, 200, await orch.wslSignIn(m[2] as 'cc' | 'cx' | 'ag', distro, b?.open === true));
    } catch (e: any) { json(res, 400, { error: e.message }); }
  }],
  // 桌面版：现在检查有没有新版本（用户在设置里点的；设置关着也检查）
  ['POST', /^\/api\/update\/check$/, async (_q, res) => {
    if (!UPDATES) return json(res, 404, { error: 'not-found' });
    json(res, 200, await UPDATES.check());
  }],
  ['GET', /^\/api\/wsl$/, async (req, res) => {
    try { json(res, 200, await orch.wslInfo(new URL(req.url ?? '', 'http://x').searchParams.has('refresh'))); } catch (e: any) { json(res, 400, { error: e.message }); }
  }],
  // { path, worktree?: true | { carry?: boolean, base?: string }, hint?: string }：worktree = 在独立副本里做（base = 起点分支 / 引用，没有 = 项目的 HEAD）；
  // hint = 任务描述（只用来起分支名）
  ['POST', /^\/api\/tasks$/, async (req, res) => {
    try {
      const b = await body(req);
      // 建独立副本会写仓库（建分支、检出、带改动的提交、跑仓库的钩子）：和 Git 视图一样要令牌和本服务的 Origin
      if (b?.worktree && !gitGuardOk(req, res, true)) return;
      const bw = b.worktree && typeof b.worktree === 'object' && !Array.isArray(b.worktree) ? b.worktree : null;
      // 起点：不是字符串时 worktree-bad-base；字符串由 createTaskWorktree 检查
      if (bw && bw.base != null && typeof bw.base !== 'string') throw new gitops.GitError('worktree-bad-base');
      const wt = b.worktree === true ? true : bw
        ? { ...(typeof bw.carry === 'boolean' ? { carry: bw.carry } : {}), ...(typeof bw.base === 'string' ? { base: bw.base } : {}) } : undefined;
      json(res, 200, await orch.createTask(String(b.path ?? ''), { worktree: wt, hint: typeof b.hint === 'string' ? b.hint.slice(0, 80) : undefined }));
    } catch (e: any) {
      const detail = e instanceof gitops.GitError ? e.detail : '';
      json(res, 400, { error: e?.message ?? 'error', ...(detail ? { detail: String(detail).slice(-4000) } : {}) });
    }
  }],
  // 导入的历史会话第一次打开时在这里把记录转换成消息（只等一小会儿，没好就先返回，好了推 task 事件）
  ['GET', /^\/api\/tasks\/([\w-]+)$/, async (_q, res, m) => {
    const t = await orch.openTask(m[1]);
    t ? json(res, 200, t) : json(res, 404, { error: 'task-not-found' });
  }],
  ['POST', /^\/api\/tasks\/([\w-]+)\/duplicate$/, async (_q, res, m) => {
    try { json(res, 200, await orch.duplicate(m[1])); } catch (e: any) { json(res, 400, { error: e?.message ?? 'error' }); }
  }],
  ['PATCH', /^\/api\/tasks\/([\w-]+)$/, async (q, res, m) => { orch.updateTask(m[1], await body(q)); json(res, 200, {}); }],
  ['DELETE', /^\/api\/tasks\/([\w-]+)$/, (_q, res, m) => { orch.deleteTask(m[1]); json(res, 200, {}); }],
  ['GET', /^\/api\/tasks\/([\w-]+)\/git\/([a-z-]+)$/, gitRoute],
  ['GET', /^\/api\/tasks\/([\w-]+)\/worktree$/, worktreeRoute],
  ['POST', /^\/api\/tasks\/([\w-]+)\/worktree\/([a-z-]+)$/, worktreeRoute],
  ['POST', /^\/api\/tasks\/([\w-]+)\/git\/([a-z-]+)$/, gitRoute],
  ['GET', /^\/api\/tasks\/([\w-]+)\/diff$/, async (_q, res, m) => {
    const t = orch.task(m[1]);
    if (!t) return json(res, 404, { error: 'task-not-found' });
    json(res, 200, { diff: await fullDiff(orch.workDir(t)) });
  }],
  // 终端：列表（刷新页面后重新连上）、新建、重启、关掉。shell 只能选种类，程序和参数由服务端决定
  ['GET', /^\/api\/tasks\/([\w-]+)\/terminals$/, (req, res, m) => {
    if (!termAuthed(req)) return json(res, 403, { error: 'forbidden' });
    json(res, 200, terminals.list(m[1]));
  }],
  ['POST', /^\/api\/tasks\/([\w-]+)\/terminals$/, async (req, res, m) => {
    if (!termAuthed(req)) return json(res, 403, { error: 'forbidden' });
    const b = await body(req);
    if (b.shell !== undefined && !(SHELL_KINDS as readonly string[]).includes(b.shell)) return json(res, 400, { error: 'bad-request' });
    if (b.distro !== undefined && (typeof b.distro !== 'string' || !WSL_DISTRO_RE.test(b.distro))) return json(res, 400, { error: 'bad-request' });
    try { json(res, 200, terminals.create(m[1], { shell: b.shell as ShellKind | undefined, distro: b.distro, cols: b.cols, rows: b.rows })); } catch (e) { termFail(res, e); }
  }],
  // 新任务页的终端：还没有任务，按项目登记一个 key，之后和任务 id 一样用（列表、新建、重启、关掉）。
  // 刚用“打开文件夹”选的、还没建过任务的文件夹也行（和建任务一样，只要文件夹在）
  ['POST', /^\/api\/project-terminals$/, async (req, res) => {
    if (!termAuthed(req)) return json(res, 403, { error: 'forbidden' });
    const b = await body(req);
    if (!b || typeof b !== 'object' || Array.isArray(b) || typeof b.path !== 'string' || !b.path.trim() || Object.keys(b).some((k) => k !== 'path')) return json(res, 400, { error: 'bad-request' });
    const info = await orch.project(b.path);
    if (!info.exists) return json(res, 404, { error: 'not-found' });
    const key = projectTermKey(info.agentCwd);
    projectShells.set(key, { cwd: info.cwd, agentCwd: info.agentCwd, ...(info.env ? { env: info.env } : {}) });
    json(res, 200, { key });
  }],
  // 第一次发送建好任务后：新任务页的终端交给这个任务（只在任务就在项目文件夹里干活时，独立副本任务不行）
  ['POST', /^\/api\/tasks\/([\w-]+)\/terminals\/adopt$/, async (req, res, m) => {
    if (!termAuthed(req)) return json(res, 403, { error: 'forbidden' });
    const b = await body(req);
    const from = b && typeof b === 'object' ? b.from : undefined;
    const spec = typeof from === 'string' && /^p-[0-9a-f]{16}$/.test(from) ? projectShells.get(from) : undefined;
    if (!spec) return json(res, 400, { error: 'bad-request' });
    const t = orch.task(m[1]);
    if (!t) return json(res, 404, { error: 'task-not-found' });
    if (orch.workView(t).cwd !== spec.cwd) return json(res, 409, { error: 'cwd-mismatch' });
    json(res, 200, { n: terminals.adopt(from, t.id) });
  }],
  ['POST', /^\/api\/terminals\/([\w-]+)\/restart$/, (req, res, m) => {
    if (!termAuthed(req)) return json(res, 403, { error: 'forbidden' });
    try { json(res, 200, terminals.restart(m[1])); } catch (e) { termFail(res, e); }
  }],
  ['DELETE', /^\/api\/terminals\/([\w-]+)$/, (req, res, m) => {
    if (!termAuthed(req)) return json(res, 403, { error: 'forbidden' });
    terminals.kill(m[1]) ? json(res, 200, {}) : json(res, 404, { error: 'not-found' });
  }],
  ['GET', /^\/api\/terminal\/shells$/, async (req, res) => {
    if (!termAuthed(req)) return json(res, 403, { error: 'forbidden' });
    json(res, 200, await terminalShells());
  }],
  // 浏览器里取令牌：只给 AGA 自己的页面（Origin 正好是本服务）。桌面版经 IPC 取，这里不给
  ['POST', /^\/api\/terminal-token$/, (req, res) => {
    if (DESKTOP || !originOk(req.headers.origin, PORT)) return json(res, 403, { error: 'forbidden' });
    json(res, 200, { token: TERM_TOKEN });
  }],
];

// 这些操作会运行很久：先检查参数并返回 202，进度通过 SSE 推送
const actions: [RegExp, (taskId: string, b: any) => Promise<unknown>][] = [
  [/^\/api\/tasks\/([\w-]+)\/send$/, (tid, b) => {
    // 文字可以为空：只发批注
    if (!isAgent(b.agent)) throw new Error('bad-request');
    return orch.send(tid, String(b.text ?? '').trim(), b.agent, agentOrNull(b.reviewer));
  }],
  [/^\/api\/tasks\/([\w-]+)\/flow$/, (tid, b) => {
    if (!b.flow) throw new Error('bad-request');
    return orch.sendWithFlow(tid, String(b.text ?? '').trim(), b.flow, b.source === 'auto' ? 'auto' : 'manual');
  }],
  [/^\/api\/tasks\/([\w-]+)\/answer$/, (tid, b) => {
    const answer = String(b.answer ?? '').trim();
    if (!answer) throw new Error('bad-request');
    return orch.answer(tid, String(b.messageId), answer.slice(0, 4000));
  }],
  [/^\/api\/tasks\/([\w-]+)\/compare$/, (tid, b) => {
    if (!String(b.text ?? '').trim()) throw new Error('bad-request');
    return orch.compare(tid, String(b.text).trim(), Array.isArray(b.agents) ? b.agents.filter(isAgent) : undefined);
  }],
  [/^\/api\/tasks\/([\w-]+)\/review-action$/, (tid, b) => {
    if (!['fix', 'ignore', 'rereview'].includes(b.action)) throw new Error('bad-request');
    return orch.reviewAction(tid, String(b.messageId), b.itemId ? String(b.itemId) : null, b.action);
  }],
  [/^\/api\/tasks\/([\w-]+)\/cross-review$/, (tid, b) => orch.crossReview(tid, String(b.compareId))],
  [/^\/api\/tasks\/([\w-]+)\/adopt$/, (tid, b) => {
    if (!isAgent(b.agent)) throw new Error('bad-request');
    return orch.adopt(tid, String(b.compareId), b.agent, agentOrNull(b.reviewer));
  }],
  [/^\/api\/tasks\/([\w-]+)\/stop$/, async (tid) => orch.stop(tid)],
  // 继续用户停下的运行
  [/^\/api\/tasks\/([\w-]+)\/resume$/, (tid) => orch.resume(tid)],
  // 运行前发现 Antigravity 没登录的那条消息：在这台机器上开终端运行登录命令
  [/^\/api\/tasks\/([\w-]+)\/sign-in$/, async (tid, b) => {
    if (typeof b?.messageId !== 'string' || !/^[\w-]{1,80}$/.test(b.messageId)) throw new Error('bad-request');
    await orch.openSignIn(tid, b.messageId);
  }],
  [/^\/api\/tasks\/([\w-]+)\/approve$/, async (tid, b) => {
    if (!['accept', 'acceptForSession', 'decline'].includes(b.decision)) throw new Error('bad-request');
    orch.approve(tid, String(b.approvalId), b.decision);
  }],
  [/^\/api\/tasks\/([\w-]+)\/open-desktop$/, (tid, b) => {
    if (!isAgent(b.agent)) throw new Error('bad-request');
    return orch.openDesktop(tid, b.agent);
  }],
];

async function handleApi(req: IncomingMessage, res: ServerResponse, path: string): Promise<boolean> {
  for (const [method, re, h] of routes) {
    const m = re.exec(path);
    if (m && req.method === method) { await h(req, res, m); return true; }
  }
  if (req.method === 'POST') {
    for (const [re, fn] of actions) {
      const m = re.exec(path);
      if (!m) continue;
      const b = await body(req);
      // 先同步跑到第一个 await，参数错误、agent 正忙等问题能直接返回给界面
      let p: Promise<unknown>;
      try { p = fn(m[1], b); } catch (e: any) { json(res, 400, { error: e.message }); return true; }
      const early = await Promise.race([p.then(() => null, (e) => e), new Promise((r) => setTimeout(() => r('pending'), 30))]);
      if (early && early !== 'pending') { json(res, 400, { error: (early as Error).message }); return true; }
      if (early === 'pending') background(p);
      json(res, 202, {});
      return true;
    }
  }
  return false;
}

// ---------- 静态文件 / 开发模式 ----------
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json', '.woff2': 'font/woff2',
};

let vite: import('vite').ViteDevServer | null = null;

function serveStatic(res: ServerResponse, path: string) {
  const dist = WEB_DIR;
  let file = normalize(join(dist, decodeURIComponent(path)));
  if (!file.startsWith(dist) || !existsSync(file) || statSync(file).isDirectory()) file = join(dist, 'index.html');
  if (!existsSync(file)) {
    res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('界面尚未构建，请运行 npm start / UI not built, run npm start');
    return;
  }
  res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream' });
  createReadStream(file).pipe(res);
}

export interface StartOptions {
  /** 0 = 随机端口（桌面应用用） */
  port: number;
  /** 桌面应用：先试上次用的端口（被占用或不能用时退回 port）。
   *  界面的 localStorage 按网址的端口分开存，端口一变，面板标签、最近打开、文件树展开这些都会清空 */
  preferPort?: number;
  webDir: string;
  /** 开发模式：用 vite 中间件提供界面并热更新 */
  viteConfig?: string;
  /** 桌面应用：终端令牌经 IPC 交给界面，不通过 HTTP 发 */
  desktop?: boolean;
  /** 桌面应用：重启（改数据位置之后）。没有时界面提示用户自己重启 */
  relaunch?: () => void;
  /** 打包的应用所在的文件夹：数据不能放在这里面（更新时会被换掉） */
  appDir?: string;
  /** 桌面版：检查更新用的 fetch（Electron 的 net.fetch 走系统代理；Node 自带的不走，要代理才连得上 GitHub 的用户就一直失败） */
  fetch?: typeof fetch;
}

/** 桌面外壳要用的少量状态（退出前确认、防止休眠） */
export interface ServerHandle {
  url: string;
  close: () => void;
  /** 把还没写到磁盘的数据立刻写下去（退出前用） */
  flush: () => void;
  /** 正在运行的任务数 */
  runningTasks: () => number;
  settings: () => Settings;
  updateSettings: (patch: Partial<Settings>) => void;
  /** 状态变了（任务开始 / 结束、改设置）时调用 */
  onState: (cb: () => void) => void;
  /** 终端的令牌（桌面版经 IPC 交给界面） */
  terminalToken: string;
  /** 还在运行程序的终端数（判断不了的活着就算）：退出前确认用 */
  liveTerminals: () => number;
}

/** 启动本地服务，返回实际的地址 */
export async function startServer(o: StartOptions): Promise<ServerHandle> {
  WEB_DIR = o.webDir;
  DESKTOP = !!o.desktop;
  RELAUNCH = o.relaunch ?? null;
  APP_DIR = o.appDir;
  TERM_TOKEN = randomBytes(32).toString('hex');
  // 更新提示：只有打包好的桌面版（有 appDir）检查。开发时设 AGA_UPDATE_FROM=0.8.0 这样的版本号，可以在开发版里假装是旧版本来试
  const devFrom = process.env.AGA_UPDATE_FROM;
  if (DESKTOP && (APP_DIR || devFrom)) {
    UPDATES = new UpdateChecker({
      current: devFrom || pkgJson.version,
      enabled: () => orch.state().settings.updateCheck !== false,
      onChange: (s) => orch.setUpdater(s),
      ...(o.fetch ? { fetch: o.fetch } : {}),
    });
    orch.setUpdater({});
    UPDATES.start();
  }
  if (o.viteConfig) {
    const { createServer: createVite } = await import('vite');
    vite = await createVite({ configFile: o.viteConfig, server: { middlewareMode: true }, appType: 'spa' });
  }
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    // API 只认 localhost / 127.0.0.1 加本服务端口的 Host：别的域名解析到 127.0.0.1（DNS 重绑定）读不到数据
    if (url.pathname.startsWith('/api/') && !hostOk(req.headers.host, PORT)) return json(res, 403, { error: 'forbidden' });
    // 只接受 AGA 自己页面发来的写请求，防止别的网页（包括本机其他端口上的）借浏览器调用本地 API（见 writeAllowed）
    if (req.method !== 'GET' && url.pathname.startsWith('/api/') && !writeAllowed(req.headers, PORT)) {
      res.setHeader('connection', 'close');
      return json(res, 403, { error: 'forbidden' });
    }
    try {
      if (url.pathname.startsWith('/api/') && (await handleApi(req, res, url.pathname))) return;
      if (url.pathname.startsWith('/api/')) return json(res, 404, { error: 'not-found' });
      if (vite) return vite.middlewares(req, res);
      serveStatic(res, url.pathname);
    } catch (e: any) {
      if (e instanceof HttpError) {
        // 请求体太大时不读剩下的，回复完就断开
        if (e.status === 413) res.setHeader('connection', 'close');
        if (!res.headersSent) json(res, e.status, { error: e.message });
        return;
      }
      console.error('[aga]', e);
      if (!res.headersSent) json(res, 500, { error: e?.message ?? 'error' });
    }
  });
  // 只有终端用 WebSocket（vite 的热更新用它自己的端口）
  const termWs = createTermWs({ hub: terminals, token: TERM_TOKEN, port: () => PORT });
  server.on('upgrade', (req, socket, head) => {
    if (!req.url?.startsWith('/api/terminals/')) return socket.destroy();
    termWs.handle(req, socket, head);
  });
  // 独立副本的清理（孤儿、并行分支的残留、上次没删成的）：开始接任务之前做完，最多等 10 秒（之后在后台接着做；
  // 建副本和清理用同一把仓库锁，并行分支的残留只删启动之前就有的，所以接着做也不会删到新的）
  await Promise.race([orch.reconcileWorktrees(), new Promise((r) => setTimeout(r, 10000).unref())]);
  // 副本文件夹不见了 / 又回来了（磁盘断开、重新连上）：侧栏的记号跟着变
  orch.watchWorktrees();
  const listen = (port: number) => new Promise<void>((resolve, reject) => {
    const fail = (e: Error) => reject(e);
    server.once('error', fail);
    server.listen(port, '127.0.0.1', () => { server.off('error', fail); resolve(); });
  });
  const preferred = o.preferPort && Number.isInteger(o.preferPort) && o.preferPort >= 1024 && o.preferPort <= 65535 ? o.preferPort : 0;
  if (preferred) await listen(preferred).catch(() => listen(o.port));
  else await listen(o.port);
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : o.port;
  PORT = port;
  const url = `http://localhost:${port}`;
  let closed = false;
  // 别的 AGA 想搬这个文件夹时看得到有人在用
  const stopBeat = startHeartbeat(dataDir);
  // 刚搬过来、这是第一次成功启动：删旧位置的副本（后台做，失败下次再试）
  void cleanupOld({ dir: dataDir, stateOk: stateLoad.kind === 'file' });
  console.log(`AGA running at ${url}`);
  console.log(`platform: ${platform} · data: ${dataDir}${dataSource === 'default' ? '' : ` (${dataSource})`}`);
  for (const a of orch.agents()) console.log(`  ${a.id}  ${a.name.padEnd(12)} ${a.path ?? '(not found)'}`);
  return {
    url,
    // 退出时可能从几处调到（will-quit、window-all-closed）：只做一次
    close: () => {
      if (closed) return;
      closed = true;
      terminals.killAll(); termWs.close(); orch.stopAll(); flush(); stopBeat(); UPDATES?.stop(); server.close();
    },
    flush,
    runningTasks: () => orch.runningTasks(),
    settings: () => orch.currentSettings(),
    updateSettings: (patch) => orch.updateSettings(patch),
    onState: (cb) => { orch.on('state', () => cb()); },
    terminalToken: TERM_TOKEN,
    liveTerminals: () => terminals.busyCount(),
  };
}
