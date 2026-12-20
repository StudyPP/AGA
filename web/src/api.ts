import { useEffect, useState } from 'react';
import type {
  CodexLink, AgentNode, AgentNodeDetail, AgentTranscript,
  AcpAuthMethodInfo, AgentId, AgentUsage, Annotation, Attachment, AppState, ApprovalDecision, ExtList, FileEntry, FilePreview, Flow, HistoryJob, ModelCatalog, ProjectCandidate, PanelPin, ProjectInfo, ServerEvent, Settings, SshConnection, SshHostInfo, Task, WslAgentStatus, WslDistroInfo,
  TerminalCreate, TerminalInfo, TerminalShells,
  GitCommit, GitStash, GitStatus, GitStatusResult, WorktreeApplyResult, WorktreeStatus,
} from '../../shared/types.ts';
import { setUserAgents } from '../../shared/agents.ts';
import type { OfficeBase, OfficeModelResponse, OfficeSaveRequest, OfficeSaveResult } from '../../shared/officeEdit.ts';
import { historyJobEvent, newerTask } from './history.ts';
import { WRITE_HEADERS } from '../../shared/types.ts';
import { DATA_FOLDER_EVENT, type DataFolderInfo, type FolderCheck } from './dataFolder.ts';

/** 接口返回的错误：message 是错误码；detail 是原因（git 的原话等，有时有） */
export class ApiError extends Error {
  detail?: string;
  /** 整个错误回复（有的接口带更多字段，例如 Office 编辑的 app / id / reason） */
  body?: Record<string, unknown>;
  constructor(message: string, detail?: string) { super(message); if (detail) this.detail = detail; }
}

async function call<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    // 写请求都带 x-aga（服务端据此挡住别的网页借浏览器发的请求）
    headers: { ...(method !== 'GET' ? WRITE_HEADERS : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new ApiError(data.error ?? `HTTP ${res.status}`, typeof data.detail === 'string' ? data.detail : undefined);
    if (data && typeof data === 'object') err.body = data;
    throw err;
  }
  return data as T;
}

export const api = {
  /** shortcuts：命令 → 组合键，null = 恢复默认；整个 null = 全部恢复默认 */
  /** panelPins：项目 → { pinId: 固定项, null = 取消固定 }（按项合并） */
  settings: (patch: Omit<Partial<Settings>, 'shortcuts' | 'panelPins'> & {
    shortcuts?: Record<string, string[] | null> | null;
    panelPins?: Record<string, Record<string, PanelPin | null>>;
  }) => call('PUT', '/api/settings', patch),
  project: (path: string) => call<ProjectInfo>('POST', '/api/project', { path }),
  pickFolder: () => call<{ path: string | null }>('POST', '/api/pick-folder'),
  check: (agent: string) => call('POST', `/api/agents/${agent}/check`),
  detect: () => call<AppState>('POST', '/api/agents/detect'),
  models: (agent: AgentId, refresh = false) => call<ModelCatalog>('GET', `/api/agents/${agent}/models${refresh ? '?refresh' : ''}`),
  /** methodId：用户 ACP agent 的终端登录方式（界面先把命令给用户看过） */
  openLogin: (agent: AgentId, methodId?: string) => call('POST', `/api/agents/${agent}/login`, methodId ? { methodId } : undefined),
  /** 在终端里运行官方的 claude setup-token（用户自己复制令牌、自己设变量；AGA 不读那个窗口） */
  claudeSetupToken: () => call('POST', '/api/agents/cc/setup-token'),
  /** Windows：打开当前用户的“环境变量”对话框；其他平台报 unsupported */
  openUserEnvVars: () => call('POST', '/api/system/user-env'),
  agentCatalog: () => call<{ id: AgentId; added: boolean; path: string | null }[]>('GET', '/api/agents/catalog'),
  // 诊断信息（纯文本，复制给开发者）：不含主机名、项目路径和任务内容
  diagnostics: () => call<{ text: string }>('GET', '/api/diagnostics'),
  /** 桌面版：现在检查有没有新版本 */
  checkUpdate: () => call<NonNullable<AppState['updater']>>('POST', '/api/update/check'),
  wsl: (refresh = false) => call<WslDistroInfo[]>('GET', `/api/wsl${refresh ? '?refresh' : ''}`),
  /** 发行版里的三个 agent：登录了没有、bubblewrap */
  wslStatus: (distro: string, refresh = false) => call<WslAgentStatus>('GET', `/api/wsl/${encodeURIComponent(distro)}/status${refresh ? '?refresh' : ''}`),
  wslCheck: (distro: string, agent: 'cc' | 'cx' | 'ag') => call<WslAgentStatus>('POST', `/api/wsl/${encodeURIComponent(distro)}/agents/${agent}/check`),
  wslSignIn: (distro: string, agent: 'cc' | 'cx' | 'ag', open: boolean) => call<{ text: string; run?: { file: string; args: string[] } }>('POST', `/api/wsl/${encodeURIComponent(distro)}/agents/${agent}/sign-in`, { open }),
  ssh: (check?: string, refresh = false) => call<SshHostInfo[]>('GET', `/api/ssh?${check ? `check=${encodeURIComponent(check)}` : ''}${refresh ? '&refresh' : ''}`),
  sshTest: (c: Omit<SshConnection, 'id'>) => call<SshHostInfo>('POST', '/api/ssh/test', c),
  sshAdd: (c: Omit<SshConnection, 'id'>) => call<SshConnection>('POST', '/api/ssh/connections', c),
  sshUpdate: (id: string, c: Omit<SshConnection, 'id'>) => call<SshConnection>('PUT', `/api/ssh/connections/${id}`, c),
  sshRemove: (id: string) => call('DELETE', `/api/ssh/connections/${id}`),
  sshDirs: (host: string, path: string) => call<{ path: string; dirs: string[] }>('GET', `/api/ssh/dirs?host=${encodeURIComponent(host)}&path=${encodeURIComponent(path)}`),
  /** worktree：在独立副本里做（carry = 带上未提交的改动，不写时按设置；base = 从哪个分支建，不写 = 项目当前的 HEAD）；
   *  hint：任务描述，只用来起分支名。建副本可能要一会儿 */
  // 建独立副本会写仓库：和 Git 视图一样带令牌
  createTask: (path: string, o?: { worktree?: { carry?: boolean; base?: string }; hint?: string }) => (o?.worktree
    ? termCall<Task>('POST', '/api/tasks', { path, worktree: o.worktree, ...(o.hint ? { hint: o.hint.slice(0, 80) } : {}) })
    : call<Task>('POST', '/api/tasks', { path })),
  task: (id: string) => call<Task>('GET', `/api/tasks/${id}`),
  deleteTask: (id: string) => call('DELETE', `/api/tasks/${id}`),
  duplicateTask: (id: string) => call<Task>('POST', `/api/tasks/${id}/duplicate`),
  updateTask: (id: string, patch: { title?: string; pinned?: boolean }) => call('PATCH', `/api/tasks/${id}`, patch),
  diff: (id: string) => call<{ diff: string }>('GET', `/api/tasks/${id}/diff`),
  send: (id: string, text: string, agent: string, reviewer: string | null) => call('POST', `/api/tasks/${id}/send`, { text, agent, reviewer }),
  compare: (id: string, text: string) => call('POST', `/api/tasks/${id}/compare`, { text }),
  reviewAction: (id: string, messageId: string, itemId: string | null, action: 'fix' | 'ignore' | 'rereview') =>
    call('POST', `/api/tasks/${id}/review-action`, { messageId, itemId, action }),
  crossReview: (id: string, compareId: string) => call('POST', `/api/tasks/${id}/cross-review`, { compareId }),
  adopt: (id: string, compareId: string, agent: string, reviewer: string | null) =>
    call('POST', `/api/tasks/${id}/adopt`, { compareId, agent, reviewer }),
  stop: (id: string) => call('POST', `/api/tasks/${id}/stop`),
  resume: (id: string) => call('POST', `/api/tasks/${id}/resume`),
  signIn: (id: string, messageId: string) => call('POST', `/api/tasks/${id}/sign-in`, { messageId }),
  approve: (id: string, approvalId: string, decision: ApprovalDecision) => call('POST', `/api/tasks/${id}/approve`, { approvalId, decision }),
  /** 回复里提到的相对路径在不在任务的文件夹里（最多 64 个）：在的给相对路径，否则 null */
  paths: (id: string, paths: string[]) => call<{ paths: (string | null)[] }>('POST', `/api/tasks/${id}/paths`, { paths }),
  files: (id: string, q: string, all = false) => call<FileEntry[]>('GET', `/api/tasks/${id}/files?q=${encodeURIComponent(q)}${all ? '&all=1' : ''}`),
  file: (id: string, path: string) => call<FilePreview>('GET', `/api/tasks/${id}/file?path=${encodeURIComponent(path)}`),
  saveFile: (id: string, path: string, content: string, mtime?: number) => call<{ mtime: number; size: number }>('PUT', `/api/tasks/${id}/file`, { path, content, mtime }),
  // Office 编辑插件（插件关着时服务端回 403 plugin-off）
  officeModel: (id: string, path: string, sheet = 0) => call<OfficeModelResponse>('GET', `/api/tasks/${id}/office-model?path=${encodeURIComponent(path)}${sheet ? `&sheet=${sheet}` : ''}`),
  officeSave: (id: string, body: OfficeSaveRequest) => call<OfficeSaveResult>('POST', `/api/tasks/${id}/office-edit`, body),
  officeUndo: (id: string, path: string, backup: string, sha256: string) => call<OfficeBase>('POST', `/api/tasks/${id}/office-edit/undo`, { path, backup, sha256 }),
  extensions: (refresh = false) => call<ExtList>('GET', `/api/extensions${refresh ? '?refresh' : ''}`),
  extensionAction: (key: string, action: 'enable' | 'disable' | 'remove') => call<ExtList>('POST', '/api/extensions/action', { key, action }),
  system: () => call<{ platform: string; git: 'native' | 'wsl' | 'missing'; dataDir: string }>('GET', '/api/system'),
  openDesktop: (id: string, agent: string) => call('POST', `/api/tasks/${id}/open-desktop`, { agent }),
  sendFlow: (id: string, text: string, flow: Flow, source: 'auto' | 'manual') => call('POST', `/api/tasks/${id}/flow`, { text, flow, source }),
  answer: (id: string, messageId: string, answer: string) => call('POST', `/api/tasks/${id}/answer`, { messageId, answer }),
  addAnnotation: (id: string, a: Partial<Annotation>) => call<Annotation>('POST', `/api/tasks/${id}/annotations`, a),
  deleteAnnotation: (id: string, annotationId: string) => call('DELETE', `/api/tasks/${id}/annotations/${annotationId}`),
  uploadAttachment: async (id: string, file: Blob, name: string): Promise<Attachment> => {
    const res = await fetch(`/api/tasks/${id}/attachments?name=${encodeURIComponent(name)}`, { method: 'POST', headers: WRITE_HEADERS, body: file });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new ApiError(data.error ?? `HTTP ${res.status}`);
    return data;
  },
  deleteAttachment: (id: string, attachmentId: string) => call('DELETE', `/api/tasks/${id}/attachments/${attachmentId}`),
  /** agent 地图里一个节点的摘要和详细内容；detail 为 null = 详细内容的文件没了 */
  agentNode: (id: string, messageId: string, nodeId: string) =>
    call<{ node: AgentNode; detail: AgentNodeDetail | null }>('GET', `/api/tasks/${id}/messages/${messageId}/agent-node?id=${encodeURIComponent(nodeId)}`),
  agentTranscript: (id: string, messageId: string, nodeId: string, limit = 200) =>
    call<AgentTranscript>('GET', `/api/tasks/${id}/messages/${messageId}/agent-node?id=${encodeURIComponent(nodeId)}&view=transcript&limit=${limit}`),
  rawUrl: (id: string, path: string) => `/api/tasks/${id}/raw?path=${encodeURIComponent(path)}`,
  saveFlow: (flow: Flow) => call<Flow>('PUT', '/api/flows', flow),
  deleteFlow: (id: string) => call('DELETE', `/api/flows/${id}`),
  draftFlow: (text: string) => call<Flow>('POST', '/api/flows/draft', { text }),
  refreshUsage: (agent?: AgentId) => call<Record<AgentId, AgentUsage>>('POST', '/api/usage/refresh', { agent }),
  resetUsage: (agent: AgentId | null) => call('POST', '/api/usage/reset', { agent }),
  codexReset: () => call('POST', '/api/usage/codex-reset'),
  addProject: (path: string) => call<ProjectInfo>('POST', '/api/projects', { path }),
  createProject: (parent: string, name: string, git: boolean) => call<ProjectInfo>('POST', '/api/projects/create', { parent, name, git }),
  syncProject: (path: string) => call<{ cx?: string; ag?: string; codex?: CodexLink }>('POST', '/api/projects/sync', { path }),
  openCodexProject: () => call('POST', '/api/projects/open-codex', {}),
  removeProject: (path: string) => call('POST', '/api/projects/remove', { path }),
  /** 项目的工作文件夹（主文件夹以外 agent 也能读写的）：决定 agent 能改哪些文件，和 Git 视图一样带令牌。
   *  folders = 整个新列表（空 = 全部移除）；返回存好的列表（服务端换成和项目一样的路径形式）。
   *  出错时 ApiError.message 是错误码，body.folder 是出错的那一个 */
  projectFolders: (project: string, folders: string[]) => termCall<{ folders: string[] }>('PUT', '/api/project-folders', { project, folders }),
  scanProjects: () => call<ProjectCandidate[]>('GET', '/api/projects/scan'),
  /** history：同时在后台导入这些项目的历史会话（返回 history.job；做完时有 history 事件） */
  importProjects: (paths: string[], history = false) =>
    call<{ added: string[]; failed: { path: string; error: string }[]; history?: { job: string } }>('POST', '/api/projects/import', { paths, ...(history ? { history: true } : {}) }),
  /** 导入一个项目（agentCwd）的历史会话：马上返回进度的编号 */
  importHistory: (path: string) => call<{ job: string }>('POST', '/api/projects/history', { path }),
  historyJob: (job: string) => call<HistoryJob>('GET', `/api/history/${encodeURIComponent(job)}`),
  // 首页卡片：分支、git init、说明文件
  branches: (path: string) => call<BranchList>('POST', '/api/projects/branches', { path }),
  switchBranch: (path: string, name: string) => call<BranchList>('POST', '/api/projects/switch-branch', { path, name }),
  newBranch: (path: string, name: string) => call<BranchList>('POST', '/api/projects/new-branch', { path, name }),
  gitInit: (path: string) => call<BranchList>('POST', '/api/projects/git-init', { path }),
  hasInstructions: (path: string) => call<{ has: boolean; name?: string | null }>('POST', '/api/projects/instructions', { path }),
  readInstructions: (path: string, name?: string) => call<{ name: string; content: string; mtime: number }>('POST', '/api/projects/read-instructions', { path, name }),
  saveInstructions: (path: string, name: string, content: string, mtime?: number) =>
    call<{ name: string; mtime: number; size: number }>('POST', '/api/projects/save-instructions', { path, name, content, mtime }),
  createAgents: (path: string) => call<{ path: string }>('POST', '/api/projects/create-agents', { path }),
};

// ---------- 终端 ----------

/** 终端接口的错误：status 是 HTTP 状态（503 = node-pty 加载不了，429 = 终端太多），detail 是原因 */
export class TermApiError extends ApiError {
  constructor(message: string, readonly status: number, detail?: string) { super(message, detail); }
}

let termToken: Promise<string> | null = null;

/** 终端令牌：桌面版经 IPC 取，浏览器里向本服务要一次；之后复用 */
export function terminalToken(): Promise<string> {
  termToken ??= (async () => {
    const aga = (window as any).aga as { terminalToken?: () => Promise<string | null> } | undefined;
    if (aga?.terminalToken) {
      const t = await aga.terminalToken();
      if (!t) throw new TermApiError('forbidden', 403);
      return t;
    }
    const res = await fetch('/api/terminal-token', { method: 'POST', headers: WRITE_HEADERS });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || typeof data.token !== 'string') throw new TermApiError(data.error ?? `HTTP ${res.status}`, res.status);
    return data.token as string;
  })();
  // 取失败时下次重新取
  termToken.catch(() => { termToken = null; });
  return termToken;
}

/** 带令牌调终端、Git 视图等要令牌的接口；403 时重新取一次令牌再试（服务重启后令牌会变） */
async function termCall<T = any>(method: string, path: string, body?: unknown, retry = true): Promise<T> {
  const token = await terminalToken();
  const res = await fetch(path, {
    method,
    headers: { 'x-aga-term': token, ...(method !== 'GET' ? WRITE_HEADERS : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 403 && retry) { termToken = null; return termCall<T>(method, path, body, false); }
  if (!res.ok) {
    const err = new TermApiError(data.error ?? `HTTP ${res.status}`, res.status, data.detail);
    // 有的接口带更多字段（例如工作文件夹的 folder = 哪一个不行）
    if (data && typeof data === 'object') err.body = data;
    throw err;
  }
  return data as T;
}

/** 要令牌的写接口（终端、Git 视图）：同一个包装 */
export const writeCall = termCall;

/** 数据位置（设置 → 通用）：都要令牌（决定 AGA 读写哪些文件） */
export const dataFolderApi = {
  get: () => termCall<DataFolderInfo>('GET', '/api/data-folder'),
  check: (path: string) => termCall<FolderCheck>('POST', '/api/data-folder/check', { path }),
  change: (path: string) => termCall<{ mode: 'move' | 'switch'; to: string; restart: 'auto' | 'manual' }>('POST', '/api/data-folder/change', { path }),
  cancel: () => termCall('POST', '/api/data-folder/cancel', {}),
  dismiss: () => termCall('POST', '/api/data-folder/dismiss', {}),
};

// ---------- 用户自己添加的 ACP agent ----------
// 这些接口决定运行什么程序：和 Git 视图一样带令牌。环境变量的值只发不收（状态里只有名字）

/** 表单发给服务端的：env 要发整张表；value 不写 = 留着存好的值，null = 删掉，字符串 = 设成它 */
export interface CustomAgentPayload {
  name?: string;
  command?: string;
  args?: string | string[];
  env?: { name: string; value?: string | null }[];
  notes?: string;
  color?: string;
  short?: string;
  template?: string;
}

/** “测试连接”的结果（见 server/orchestrator.ts 的 testCustomAgent） */
export interface AcpTestResult {
  ok: boolean;
  agent?: { name?: string; title?: string; version?: string };
  protocolVersion?: number;
  caps?: { resume: boolean; load: boolean; image: boolean; systemPrompt: boolean };
  auth: 'ok' | 'required' | 'unknown';
  authMethods: AcpAuthMethodInfo[];
  models: { labels: string[]; count: number };
  modes?: { id: string; name: string }[];
  error?: string;
  detail?: string;
}

export const acpApi = {
  create: (p: CustomAgentPayload) => termCall<{ id: AgentId }>('POST', '/api/custom-agents', p),
  update: (id: AgentId, p: CustomAgentPayload) => termCall('PUT', `/api/custom-agents/${id}`, p),
  remove: (id: AgentId) => termCall('DELETE', `/api/custom-agents/${id}`),
  /** 只给 id：测试存好的（结果记进连接状态）；带上表单：测试表单里的（不存；没填值的环境变量用 id 那个 agent 存好的） */
  test: (p: CustomAgentPayload & { id?: AgentId }) => termCall<AcpTestResult>('POST', '/api/custom-agents/test', p),
  /** 用 agent 自己的登录方式（type agent）：只在用户点了按钮时调用；可能要等用户在浏览器里登录完 */
  authenticate: (id: AgentId, methodId: string) => termCall('POST', `/api/agents/${id}/authenticate`, { methodId }),
};

export const termApi = {
  /** 任务的终端（刷新页面后重新连上用） */
  list: (taskId: string) => termCall<TerminalInfo[]>('GET', `/api/tasks/${taskId}/terminals`),
  create: (taskId: string, o: TerminalCreate) => termCall<{ id: string; title: string }>('POST', `/api/tasks/${taskId}/terminals`, o),
  /** 在同一个标签里重新开（输出保留） */
  restart: (tid: string) => termCall<{ id: string; title: string }>('POST', `/api/terminals/${tid}/restart`),
  close: (tid: string) => termCall('DELETE', `/api/terminals/${tid}`),
  shells: () => termCall<TerminalShells>('GET', '/api/terminal/shells'),
  /** 新任务页的项目终端：按项目登记，拿到一个和任务 id 一样用的 key */
  projectKey: (path: string) => termCall<{ key: string }>('POST', '/api/project-terminals', { path }),
  /** 建好任务后把新任务页的终端交给它 */
  adopt: (taskId: string, from: string) => termCall<{ n: number }>('POST', `/api/tasks/${taskId}/terminals/adopt`, { from }),
  /** WebSocket 地址；令牌放在子协议里：new WebSocket(url, termProtocols(token)) */
  wsUrl: (tid: string, from: number) => `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/terminals/${tid}/ws?from=${Math.max(0, Math.floor(from))}`,
};

/** WebSocket 的子协议：服务端只回 aga-term */
export const termProtocols = (token: string) => ['aga-term', `tok.${token}`];

// ---------- Git 视图 ----------
// 都按任务调用，服务端用任务存下的项目路径；出错时抛 TermApiError（message 是错误码，detail 是 git 的原话，按纯文本显示）。
// 写操作带上界面看到的 HEAD（gitExpect(status)）：仓库在别处变了时服务端返回 git-stale，什么都不做

/** 写操作要带的 HEAD：head = 提交 id，branch = 分支名（null = 还没有提交 / 分离的 HEAD） */
export interface GitExpect { head: string | null; branch: string | null }
export const gitExpect = (s: GitStatus): GitExpect => ({ head: s.branch.oid, branch: s.branch.head });

/** 一个文件的 diff 看哪一份：staged = 已暂存，untracked = 未跟踪的新文件；改名时 orig 是原路径 */
export interface GitDiffQuery { path: string; staged?: boolean; untracked?: boolean; orig?: string }

/** 服务端推的 git 事件转成的窗口事件名（detail 是 { type:'git', taskId, cwd }） */
export const GIT_EVENT = 'aga:git';

const gitBase = (id: string) => `/api/tasks/${encodeURIComponent(id)}/git`;

export const gitApi = {
  status: (id: string) => writeCall<GitStatusResult>('GET', `${gitBase(id)}/status`),
  diff: (id: string, q: GitDiffQuery) => writeCall<{ diff: string; truncated: boolean }>('GET',
    `${gitBase(id)}/diff?path=${encodeURIComponent(q.path)}${q.staged ? '&staged=1' : ''}${q.untracked ? '&untracked=1' : ''}${q.orig ? `&orig=${encodeURIComponent(q.orig)}` : ''}`),
  /** paths 是相对仓库根目录的路径；all = 全部（含未跟踪的新文件） */
  stage: (id: string, x: GitExpect, o: { paths?: string[]; all?: boolean }) => writeCall<GitStatus>('POST', `${gitBase(id)}/stage`, { ...x, ...o }),
  unstage: (id: string, x: GitExpect, o: { paths?: string[]; all?: boolean }) => writeCall<GitStatus>('POST', `${gitBase(id)}/unstage`, { ...x, ...o }),
  /** 一定要先让用户确认（未跟踪的文件会被删掉） */
  discard: (id: string, x: GitExpect, paths: string[]) => writeCall<GitStatus>('POST', `${gitBase(id)}/discard`, { ...x, paths }),
  /** trackedOnly：什么都没暂存时先暂存已跟踪文件的改动；confirmPushed：已推送的提交也要修改（用户确认过） */
  commit: (id: string, x: GitExpect, o: { message: string; amend?: boolean; signoff?: boolean; trackedOnly?: boolean; confirmPushed?: boolean }) =>
    writeCall<{ sha: string; summary: string; status: GitStatus }>('POST', `${gitBase(id)}/commit`, { ...x, ...o }),
  /** publish：没有上游时推到 origin（或唯一的远程）并设为上游 */
  push: (id: string, x: GitExpect, o: { publish?: boolean } = {}) => writeCall<{ status: GitStatus }>('POST', `${gitBase(id)}/push`, { ...x, ...o }),
  pull: (id: string, x: GitExpect) => writeCall<{ status: GitStatus }>('POST', `${gitBase(id)}/pull`, x),
  fetch: (id: string, x: GitExpect) => writeCall<{ status: GitStatus }>('POST', `${gitBase(id)}/fetch`, x),
  /** 起草提交说明（设置里打开了才行）：只返回文字，不提交 */
  commitMessage: (id: string) => writeCall<{ message: string }>('POST', `${gitBase(id)}/commit-message`, {}),
  /** 继续 / 放弃进行中的合并、变基等 */
  op: (id: string, x: GitExpect, action: 'continue' | 'abort') => writeCall<{ status: GitStatus }>('POST', `${gitBase(id)}/op`, { ...x, action }),
  log: (id: string, skip = 0) => writeCall<{ commits: GitCommit[]; more: boolean }>('GET', `${gitBase(id)}/log?skip=${Math.max(0, Math.floor(skip))}`),
  show: (id: string, sha: string) => writeCall<{ diff: string; truncated: boolean }>('GET', `${gitBase(id)}/show?sha=${encodeURIComponent(sha)}`),
  stashes: (id: string) => writeCall<{ stashes: GitStash[] }>('GET', `${gitBase(id)}/stashes`),
  /** push：存起来（untracked = 连未跟踪的一起）；pop / drop 要带 ref（stash@{n}）和列表里的 oid（编号移动了服务端拒绝），drop 先让用户确认 */
  stash: (id: string, x: GitExpect, o: { action: 'push'; untracked?: boolean; message?: string } | { action: 'pop' | 'drop'; ref: string; oid: string }) =>
    writeCall<{ status: GitStatus }>('POST', `${gitBase(id)}/stash`, { ...x, ...o }),
  undoCommit: (id: string, x: GitExpect) => writeCall<{ status: GitStatus }>('POST', `${gitBase(id)}/undo-commit`, x),
  /** 分支（按任务；首页的 api.branches 等按路径的不变） */
  branches: (id: string) => writeCall<BranchList>('GET', `${gitBase(id)}/branches`),
  branch: (id: string, x: GitExpect, action: 'switch' | 'create', name: string) =>
    writeCall<{ branches: BranchList; status: GitStatus }>('POST', `${gitBase(id)}/branch`, { ...x, action, name }),
};

// ---------- 独立副本 ----------
// 和 Git 视图一样要令牌；出错时抛 TermApiError（undo-changed 时 detail 是之后又改过的文件，一行一个）
const wtBase = (id: string) => `/api/tasks/${encodeURIComponent(id)}/worktree`;
export const worktreeApi = {
  status: (id: string) => writeCall<WorktreeStatus>('GET', wtBase(id)),
  /** force：带过去的改动在副本里被撤回去了也照样应用（用户确认过） */
  apply: (id: string, force = false) => writeCall<{ result: WorktreeApplyResult; status: WorktreeStatus }>('POST', `${wtBase(id)}/apply`, force ? { force: true } : {}),
  /** force：应用之后又改过的文件也恢复（用户确认过） */
  undo: (id: string, force = false) => writeCall<{ undone: string[]; status: WorktreeStatus }>('POST', `${wtBase(id)}/undo`, force ? { force: true } : {}),
  /** 跑 aga.json 里的 setup（再跑一次）；trust + hash：同时允许这个仓库的这份脚本（hash 对不上时 worktree-scripts-changed） */
  setup: (id: string, o: { trust?: true; hash?: string } = {}) => writeCall<WorktreeStatus>('POST', `${wtBase(id)}/setup`, o),
  /** 不跑 setup（等允许或失败时） */
  setupSkip: (id: string) => writeCall<WorktreeStatus>('POST', `${wtBase(id)}/setup-skip`, {}),
  /** 停下正在跑的 setup */
  setupStop: (id: string) => writeCall<WorktreeStatus>('POST', `${wtBase(id)}/setup-stop`, {}),
};

/** 项目的本地分支（current 是当前分支；新仓库还没提交时也会列出） */
/** busy：这个项目里有任务在跑，暂时不能切换 / 新建分支（只有列分支时带） */
export interface BranchList { isGit: boolean; current?: string; branches: string[]; busy?: boolean }

/** 各 agent 的模型列表：第一次用到时向服务端要一次，之后复用 */
const catalogs = new Map<AgentId, Promise<ModelCatalog>>();
/** 已经拿到的模型列表：新挂载的菜单直接用，不先闪一下“加载中” */
const loadedCatalogs = new Map<AgentId, ModelCatalog>();
/** 什么时候向服务端要的：过了 CATALOG_STALE_MS 再用到时重新要（服务端自己会定时重读引擎，新模型要能出现） */
const catalogAt = new Map<AgentId, number>();
const CATALOG_STALE_MS = 5 * 60_000;
/** 这个 agent 的模型列表请求：没有、或已经旧了就重新向服务端要（拿到前菜单仍用 loadedCatalogs 里旧的） */
function catalogRequest(agent: AgentId): Promise<ModelCatalog> {
  const old = catalogs.get(agent);
  if (old && Date.now() - (catalogAt.get(agent) ?? 0) < CATALOG_STALE_MS) return old;
  const p = api.models(agent).catch((e): ModelCatalog => ({ agent, models: [], fast: false, error: String(e) }));
  catalogs.set(agent, p);
  catalogAt.set(agent, Date.now());
  return p;
}
/** 不在组件里时取模型列表（共用上面的缓存）；读不到或超过 ms 毫秒给 null */
export function catalogOf(agent: AgentId, ms = 3000): Promise<ModelCatalog | null> {
  const got = loadedCatalogs.get(agent);
  if (got) {
    // 先给手上的；旧了顺便重新要一次，下次就是新的
    catalogRequest(agent).then((c) => { if (!c.error) loadedCatalogs.set(agent, c); });
    return Promise.resolve(got);
  }
  const p = catalogRequest(agent).then((c) => {
    if (c.error) { catalogs.delete(agent); return null; }
    loadedCatalogs.set(agent, c);
    return c;
  });
  return Promise.race([p, new Promise<null>((r) => window.setTimeout(() => r(null), ms))]);
}
export function useModels(agent: AgentId): ModelCatalog | null {
  const [got, setGot] = useState<ModelCatalog | null>(() => loadedCatalogs.get(agent) ?? null);
  useEffect(() => {
    let alive = true;
    catalogRequest(agent).then((c) => {
      if (c.error) { catalogs.delete(agent); loadedCatalogs.delete(agent); } else loadedCatalogs.set(agent, c);
      if (alive) setGot(c);
    });
    return () => { alive = false; };
  }, [agent]);
  // 换了 agent 时不显示上一个 agent 的列表
  const cat = got?.agent === agent ? got : loadedCatalogs.get(agent) ?? null;
  return cat;
}

/** 几个 agent 的模型列表（任务描述识别模型名、流程画布用）；不传时是三个内置的。retry 变了就把读失败的再取一次 */
export function useAllModels(ids: AgentId[] = ['cc', 'cx', 'ag'], retry = 0): Partial<Record<AgentId, ModelCatalog>> {
  const [all, setAll] = useState<Partial<Record<AgentId, ModelCatalog>>>({});
  const key = `${ids.join(',')}#${retry}`;
  useEffect(() => {
    let alive = true;
    for (const agent of ids) {
      catalogRequest(agent).then((c) => {
        if (c.error) catalogs.delete(agent); else loadedCatalogs.set(agent, c);
        if (alive) setAll((m) => (m[agent] === c ? m : { ...m, [agent]: c }));
      });
    }
    return () => { alive = false; };
  }, [key]);
  const out: Partial<Record<AgentId, ModelCatalog>> = {};
  for (const a of ids) if (all[a]) out[a] = all[a];
  return out;
}

/** 订阅服务端推送：应用状态 + 各任务的最新内容 */
export function useLive() {
  const [state, setState] = useState<AppState | null>(null);
  const [tasks, setTasks] = useState<Record<string, Task>>({});
  const [connected, setConnected] = useState(true);

  useEffect(() => {
    let es: EventSource | null = null;
    let retry: number | undefined;
    let lost = false;
    const open = () => {
      es = new EventSource('/api/events');
      es.onopen = () => {
        setConnected(true);
        // 断过又连上（服务可能重启过）：让只读一次的地方（数据位置）重新读
        if (lost) { lost = false; window.dispatchEvent(new Event(DATA_FOLDER_EVENT)); }
      };
      es.onmessage = (msg) => {
        const ev = JSON.parse(msg.data) as ServerEvent;
        // 用户的 ACP agent：先登记名字、简称、颜色，之后渲染时 entryOf / AGENT_NAMES 才认得它们
        if (ev.type === 'state') { setUserAgents(ev.state.settings.customAgents); setState(ev.state); }
        else if (ev.type === 'task') setTasks((m) => ({ ...m, [ev.task.id]: ev.task }));
        // 仓库被 Git 视图改了：开着的 Git 视图自己听这个事件刷新（不放进 React 状态，免得整个应用重画）
        else if (ev.type === 'git') window.dispatchEvent(new CustomEvent(GIT_EVENT, { detail: ev }));
        // 导入历史会话的进度：这个窗口发起的那次做完时提示（见 history.ts）
        else if (ev.type === 'history') historyJobEvent(ev.job);
      };
      es.onerror = () => {
        lost = true;
        setConnected(false);
        es?.close();
        retry = window.setTimeout(open, 2000);
      };
    };
    open();
    return () => { es?.close(); window.clearTimeout(retry); };
  }, []);

  const loadTask = async (id: string) => {
    const t = await api.task(id);
    // 推送的 task 事件可能比这次读的返回先到（导入的会话转换好了就推）：已经有更新的就不拿旧的盖掉
    setTasks((m) => (m[id] && newerTask(m[id], t) ? m : { ...m, [id]: t }));
  };

  return { state, tasks, connected, loadTask };
}
