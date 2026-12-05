// 任务编排：执行 → 自动交给另一个 agent 审查 → 逐条交回修复；以及并行对比和互相审查。
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type {
  AgentId, AgentInfo, AgentLimits, Annotation, AgentMessage, Attachment, AppState, ApprovalDecision, ApprovalRequest, CompareMessage, Flow, FlowMessage, FlowStep, Message,
  CodexLink, ProjectEnv, ProjectInfo, SshConnection, SshHostInfo, WslDistroInfo, WslEnv, ReviewItem, RunUsage, Settings, Task, TaskSummary, UsageTotals,
} from '../shared/types.ts';
import { AGENT_IDS, AGENT_NAMES } from '../shared/types.ts';
import { compileFlow, flowFromSteps, flowName, sanitizeFlow, simpleSteps } from '../shared/flow.ts';
import { ADAPTERS, locateDesktopApp, runEngine, type RunHandle } from './engines.ts';
import { diffStat, fullDiff, gitInfo, gitInit } from './git.ts';
import { ATTACH_DIR, isImageFile, touchedFiles } from './files.ts';
import { attachmentCopy, makeProjectDir, projectFiles, projectIsDir, removeProjectFile, saveProjectAttachment } from './projfs.ts';
import { expandHome, parseSshUri, setSshConnections, sshAgents, sshCheck, sshConfigHosts, sshProbe, sshTarget, sshUri, type SshAgents } from './ssh.ts';
import { agyModelId, modelCatalog } from './models.ts';
import { isDir, isOnWindowsDrive, openExternal, platform, toAgentPath, toLocalPath, windowsSideCwd } from './platform.ts';
import {
  adoptPrompt, annotationsPrompt, attachmentsPrompt, answerPrompt, collabNote, crossReviewPrompt, fixPrompt, flowParsePrompt, parseFlowJson, parseQuestion, parseReview, planPrompt,
  nextNote, parseNext, parseTitle, titleNote, questionNote, reviewNotes, reviewPrompt, reviewRequestPrompt, reviewTextPrompt, revisePlanPrompt, workFromPlanPrompt,
} from './prompts.ts';
import { emptyUsage, load, save, type Persisted } from './store.ts';
import { consumeCodexReset, readLimits } from './usage.ts';
import { wslAgents, wslDistros, wslEnvOf, type WslAgents } from './wsl.ts';
import { codexProjects, ensureAgyProject, ensureCodexProject, findCodexProject, moveCodexThreads, openCodexApp, type CodexProject } from './app-projects.ts';

/** 一步跑完后留给下一步的上下文 */
interface StepOutput { agent: AgentId; role: 'plan' | 'work'; text: string }

/** 流程运行到哪了（暂停后用来继续） */
interface FlowRun {
  steps: FlowStep[];
  index: number;
  text: string;
  maxLoops: number;
  loops: number;
  fix: { items: ReviewItem[]; reviewer: AgentId; summary?: string } | null;
  plan: StepOutput | null;
  last: StepOutput | null;
  notes: string;
  /** 回答问题时用这段话代替这一步原本的任务 */
  answer?: string;
}

const id = () => randomUUID().slice(0, 8);

/** 可替换的依赖：测试时换成假的引擎 */
export interface OrchestratorDeps {
  run?: typeof runEngine;
  locate?: (agent: AgentId) => string | null;
  /** 是否把项目同步到三个软件里（测试时关掉，免得在真实的软件里建项目） */
  syncApps?: boolean;
  /** Codex 的项目列表和移动会话（测试时换成假的） */
  codex?: { list: () => Promise<CodexProject[]>; move: (threadIds: string[], projectId: string) => Promise<number> };
  /** 判断项目是否在 WSL 里、找发行版里的 agent（测试时默认不当作 WSL 项目） */
  wsl?: { envOf: (local: string, agentCwd: string) => WslEnv | null; agents: (distro: string, refresh?: boolean) => Promise<WslAgents> };
  /** 远程主机上的 agent（测试时换成假的） */
  ssh?: { agents: (host: string, refresh?: boolean) => Promise<SshAgents> };
}

export class Orchestrator extends EventEmitter {
  private data: Persisted = load();
  private running = new Map<string, { taskId: string; agent: AgentId; handle: RunHandle }>();
  private paths: Record<AgentId, string | null> = { cc: null, cx: null, ag: null };
  private pendingTask = new Map<string, NodeJS.Timeout>();
  private approvals = new Map<string, { taskId: string; messageId: string; resolve: (d: ApprovalDecision) => void }>();
  private runFn: typeof runEngine;
  private syncApps: boolean;
  private locateFn: (agent: AgentId) => string | null;
  private codexApi?: OrchestratorDeps['codex'];
  private wslApi: NonNullable<OrchestratorDeps['wsl']>;
  private sshApi: NonNullable<OrchestratorDeps['ssh']>;

  constructor(deps: OrchestratorDeps = {}) {
    super();
    this.runFn = deps.run ?? runEngine;
    this.locateFn = deps.locate ?? ((a) => ADAPTERS[a].locate());
    this.syncApps = deps.syncApps ?? !deps.run;
    this.codexApi = deps.codex;
    this.wslApi = deps.wsl ?? (deps.run ? { envOf: () => null, agents: async () => ({ paths: {}, at: 0 }) } : { envOf: wslEnvOf, agents: wslAgents });
    this.sshApi = deps.ssh ?? { agents: sshAgents };
    setSshConnections(this.data.settings.sshConnections ?? []);
    // 旧版本的流程名是截断的任务描述：改成按步骤起的名字（短名字多半是用户自己起的，保留）
    let renamed = false;
    for (const f of this.data.flows) {
      if (f.autoName !== undefined) continue;
      const steps = compileFlow(f);
      if (f.name.length > 8 && steps.length) { f.name = flowName(steps, f.maxLoops, this.data.settings.lang); f.autoName = true; renamed = true; }
      else f.autoName = false;
    }
    if (renamed) save(this.data);
    this.detect();
  }

  // ---------- 状态 ----------

  detect() {
    for (const a of AGENT_IDS) this.paths[a] = this.locateFn(a);
  }

  agents(): AgentInfo[] {
    return AGENT_IDS.map((a) => {
      const h = this.data.health[a];
      const path = this.paths[a];
      return {
        id: a,
        name: AGENT_NAMES[a],
        path: path ? toAgentPath(path) : null,
        health: !path ? 'missing' : h?.health ?? 'untested',
        healthDetail: h?.detail,
        checkedAt: h?.at,
        busy: [...this.running.values()].some((r) => r.agent === a),
        canOpenDesktop: a === 'cc' ? platform !== 'other' : a === 'ag' ? !!locateDesktopApp('ag') : false,
      };
    });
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
    };
  }

  task(taskId: string): Task | undefined {
    return this.data.tasks.find((t) => t.id === taskId);
  }

  private summary(t: Task): TaskSummary {
    const agentMsgs = t.messages.filter((m): m is AgentMessage => m.kind === 'agent');
    const agents = [...new Set(agentMsgs.map((m) => m.agent))];
    const running = agentMsgs.some((m) => m.status === 'running');
    const flow = t.messages.some((m) => m.kind === 'compare') ? 'compare' : agentMsgs.some((m) => m.role === 'review') ? 'review' : 'single';
    const asking = agentMsgs.some((m) => m.question && !m.question.answer);
    const last = agentMsgs[agentMsgs.length - 1];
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
    return { id: t.id, title: t.title, cwd: t.agentCwd, updatedAt: t.updatedAt, agents, running, statusKey, statusVars, flow, ...(t.pinned ? { pinned: true } : {}) };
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

  models(agent: AgentId, refresh = false) {
    return modelCatalog(agent, this.paths[agent], refresh);
  }

  updateSettings(patch: Partial<Settings>) {
    const s = this.data.settings;
    if (patch.executor && AGENT_IDS.includes(patch.executor)) s.executor = patch.executor;
    if (patch.reviewer === null || (patch.reviewer && AGENT_IDS.includes(patch.reviewer))) s.reviewer = patch.reviewer;
    if (typeof patch.autoReview === 'boolean') s.autoReview = patch.autoReview;
    if (patch.lang === 'zh' || patch.lang === 'en') s.lang = patch.lang;
    if (patch.permission === 'ask' || patch.permission === 'auto' || patch.permission === 'full') s.permission = patch.permission;
    if (patch.models && typeof patch.models === 'object') {
      for (const a of AGENT_IDS) {
        const c = patch.models[a];
        if (!c) continue;
        // 只接受普通的模型名，避免把奇怪的字符拼进命令行参数
        const clean = (v: unknown) => (typeof v === 'string' && /^[\w.:-]{0,80}$/.test(v) ? v : '');
        s.models = { ...s.models, [a]: { model: clean(c.model), effort: clean(c.effort), ...(typeof c.fast === 'boolean' ? { fast: c.fast } : {}) } };
      }
    }
    const cleanList = (v: unknown) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && /^[\w.:-]{1,80}$/.test(x)).slice(0, 60) : null);
    for (const key of ['visibleModels', 'visibleEfforts'] as const) {
      const v = patch[key];
      if (!v || typeof v !== 'object') continue;
      for (const a of AGENT_IDS) {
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
    if (Number.isInteger(patch.maxLoops) && patch.maxLoops! >= 0 && patch.maxLoops! <= 5) s.maxLoops = patch.maxLoops!;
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
      return { input, cwd: uri, agentCwd: uri, exists, isGit: g.isGit, branch: g.branch, env: { ...ssh, path: parseSshUri(uri)!.path }, warnNotWindowsDrive: false };
    }
    const cwd = toLocalPath(input);
    const exists = isDir(cwd);
    const g = exists ? await gitInfo(cwd) : { isGit: false };
    const agentCwd = toAgentPath(cwd);
    // WSL 里的项目：agent 用发行版里的 Linux 版（设置里可以关掉，回到 Windows 版）
    const env = this.data.settings.wslAgents === false ? null : this.wslApi.envOf(cwd, agentCwd);
    return {
      input, cwd, agentCwd, exists, isGit: g.isGit, branch: g.branch,
      ...(env ? { env } : {}),
      warnNotWindowsDrive: !env && platform === 'wsl' && !isOnWindowsDrive(cwd),
    };
  }

  private remember(agentCwd: string) {
    const r = this.data.settings.recentProjects.filter((p) => p !== agentCwd);
    r.unshift(agentCwd);
    this.data.settings.recentProjects = r.slice(0, 8);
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
    if (!this.syncApps || !this.paths[agent] || (platform === 'other' && agent === 'ag')) return undefined;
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
          const threads = this.data.tasks.filter((t) => t.agentCwd === agentCwd && t.sessions.cx).map((t) => t.sessions.cx!);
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
    if (platform === 'other') throw new Error('unsupported');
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

  /** 从侧栏移除项目（不删除文件夹，也不删任务） */
  removeProject(agentCwd: string) {
    this.data.settings.projects = this.data.settings.projects.filter((p) => p !== agentCwd);
    save(this.data);
    this.emit('state', this.state());
  }

  async createTask(input: string): Promise<Task> {
    const p = await this.project(input);
    if (!p.exists) throw new Error('folder-not-found');
    const t: Task = {
      id: id(), title: '', cwd: p.cwd, agentCwd: p.agentCwd, ...(p.env ? { env: p.env } : {}), createdAt: Date.now(), updatedAt: Date.now(), sessions: {}, messages: [],
    };
    this.data.tasks.push(t);
    this.remember(p.agentCwd);
    this.touch(t, true);
    return t;
  }

  /** 复制任务：消息、批注原样复制；各 agent 的会话下次运行时分叉，两边各走各的 */
  duplicateTask(taskId: string): Task {
    const src = this.task(taskId);
    if (!src) throw new Error('task-not-found');
    const copy: Task = JSON.parse(JSON.stringify(src));
    copy.id = id();
    copy.title = src.title ? `${src.title} (2)` : '';
    copy.titled = src.titled;
    copy.createdAt = copy.updatedAt = Date.now();
    copy.forked = Object.keys(src.sessions) as AgentId[];
    delete copy.pinned;
    delete copy.paused;
    copy.attachments = [];
    for (const m of copy.messages) {
      if (m.kind !== 'agent') continue;
      if (m.status === 'running') m.status = 'stopped';
      for (const a of m.approvals ?? []) if (a.state === 'pending') a.state = 'decline';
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
    this.data.tasks = this.data.tasks.filter((t) => t.id !== taskId);
    save(this.data);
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
    return [...this.running.values()].some((r) => r.taskId === taskId && r.agent === agent);
  }

  /** 这一步用的模型、强度、加速：流程里指定了就用流程的，否则用设置里的 */
  private choice(agent: AgentId, step?: Pick<FlowStep, 'model' | 'effort' | 'fast'>) {
    const d = this.data.settings.models[agent] ?? { model: '', effort: '' };
    const model = step?.model || d.model || undefined;
    const effort = (step?.model ? step.effort : step?.effort || d.effort) || undefined;
    const fast = step?.fast ? true : d.fast;
    return { model, effort, fast };
  }

  /** 运行一个 agent，把它的输出写进一条消息；结束后返回这条消息 */
  private async run(t: Task, agent: AgentId, role: AgentMessage['role'], prompt: string, extra?: Partial<AgentMessage>,
    opts: { step?: Pick<FlowStep, 'model' | 'effort' | 'fast'>; instructions?: string } = {}): Promise<AgentMessage> {
    const c = this.choice(agent, opts.step);
    const m = this.push<AgentMessage>(t, {
      kind: 'agent', id: id(), at: Date.now(), agent, role, status: 'running', text: '', tools: [], warnings: [],
      model: c.model, effort: c.effort, ...(c.fast ? { fast: true } : {}),
      ...extra,
    });
    // WSL / SSH 项目：用发行版里或远程主机上的 agent
    const found = t.env ? await this.envAgents(t.env) : undefined;
    const wslExe = found?.paths[agent];
    if (t.env && !wslExe) {
      const remote = t.env.kind === 'ssh';
      m.status = 'error'; m.error = remote ? ((found as SshAgents).error ?? 'ssh-missing') : 'wsl-missing'; m.endedAt = Date.now();
      if (remote && (found as SshAgents).detail) m.warnings.push((found as SshAgents).detail!.slice(0, 500));
      this.touch(t, true);
      return m;
    }
    if (!t.env && !this.paths[agent]) {
      m.status = 'error'; m.error = 'missing'; m.endedAt = Date.now();
      this.touch(t, true);
      return m;
    }
    // 项目在 WSL 文件系统里、却用 Windows 版时，Antigravity 找不到缓存的登录，会弹出浏览器登录页：直接拦下
    if (agent === 'ag' && !t.env && platform === 'wsl' && !isOnWindowsDrive(t.cwd)) {
      m.status = 'error'; m.error = 'wsl-path'; m.endedAt = Date.now();
      this.touch(t, true);
      return m;
    }
    const write = role === 'exec';
    // Antigravity 的强度写在模型名里：把“模型 + 强度”拼回完整的模型名，不再单独传强度
    let engineModel = c.model;
    let engineEffort = c.effort;
    if (agent === 'ag' && c.model) {
      const cat = await this.models('ag').catch(() => null);
      engineModel = agyModelId(cat?.models.find((x) => x.id === c.model), c.model, c.effort ?? '');
      engineEffort = undefined;
    }
    // 会话归到 Codex / Antigravity 里同名的项目下
    const projectId = agent === 'cc' || t.env ? undefined : await this.appProject(agent, t.agentCwd);
    // 需要用户做决定时用 AGA 的提问格式（审查和并行回答不提问）
    const instructions = [opts.instructions, role === 'exec' || role === 'plan' ? questionNote(this.data.settings.lang) : '',
      role === 'exec' || role === 'plan' ? nextNote(this.data.settings.lang) : '',
      // 还没有像样的标题：让这次运行顺便起一个
      role !== 'review' && !t.titled ? titleNote(this.data.settings.lang) : '']
      .filter(Boolean).join('\n\n') || undefined;
    // 记下运行前的文件，结束后比较出新建、改过的文件
    const before = write ? await projectFiles(t.cwd, t.env, '', 5000) : null;
    // 提到的图片附件直接交给能看图的引擎（Claude、Codex）；其他附件 agent 按路径自己打开
    const images = this.attachedImages(t, prompt);
    const handle = this.runFn(agent, prompt, {
      ...(images.length ? { images } : {}),
      ...(t.env ? { env: t.env, exe: wslExe } : {}),
      cwd: t.cwd,
      write,
      resume: t.sessions[agent],
      fork: t.forked?.includes(agent),
      model: engineModel,
      effort: engineEffort,
      fast: c.fast,
      instructions,
      projectId,
      permission: this.data.settings.permission,
      agentCwd: t.env ? t.env.path : t.agentCwd,
      // 授权请求：先挂到消息上让界面显示，等用户点了再把决定交回给 agent
      onApproval: (req) => new Promise<ApprovalDecision>((resolve) => {
        const a: ApprovalRequest = { id: id(), kind: req.kind, detail: req.detail, reason: req.reason, state: 'pending' };
        (m.approvals ??= []).push(a);
        this.approvals.set(a.id, { taskId: t.id, messageId: m.id, resolve });
        this.touch(t, true);
      }),
      onEvent: (e) => {
        if (e.kind === 'session') {
          t.sessions[agent] = e.id;
          if (t.forked?.includes(agent)) t.forked = t.forked.filter((a) => a !== agent);
        }
        else if (e.kind === 'text') m.text += e.delta ? e.text : (m.text ? '\n\n' : '') + e.text;
        else if (e.kind === 'tool') m.tools.push({ name: e.name, detail: e.detail });
        else if (e.kind === 'warn') m.warnings.push(e.text);
        else if (e.kind === 'question') m.question = e.question;
        else if (e.kind === 'limits') this.setLimits(agent, { windows: e.windows, plan: e.plan, resetCredits: e.resetCredits }, true);
        this.touch(t);
      },
    });
    this.running.set(m.id, { taskId: t.id, agent, handle });
    this.emit('state', this.state());
    const r = await handle.done;
    this.running.delete(m.id);
    // 结束时还没回答的授权请求：视为拒绝
    for (const a of m.approvals ?? []) {
      if (a.state !== 'pending') continue;
      a.state = 'decline';
      this.approvals.get(a.id)?.resolve('decline');
      this.approvals.delete(a.id);
    }
    if (r.session) t.sessions[agent] = r.session;
    if (!m.text && r.text) m.text = r.text;
    m.endedAt = Date.now();
    if (r.ok) m.status = 'done';
    else if (r.error === 'stopped') m.status = 'stopped';
    else { m.status = 'error'; m.error = r.error; }
    // WSL 里的 agent 有自己的登录：没登录时提示在 WSL 里登录一次
    if (t.env && m.status === 'error' && (r.loggedOut || /auth|login|log in|sign in|credential|401/i.test(r.error ?? ''))) m.error = t.env.kind === 'ssh' ? 'ssh-login' : 'wsl-login';
    if (r.usage) m.usage = r.usage;
    this.addUsage(agent, m.model || 'default', r.usage, m.endedAt - m.at);
    // 回复末尾的提问块：取出来显示成选项卡片
    if (m.status === 'done' && role !== 'review') {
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
    if (role !== 'review') {
      const n = parseNext(m.text);
      if (n) { m.text = n.text; if (n.suggestion && !m.question) m.suggestion = n.suggestion; }
    }
    // 记下连接状态
    if (t.env) { /* WSL 里的登录状态和 Windows 版无关，不改连接状态 */ }
    else if (r.ok) this.data.health[agent] = { health: 'ready', at: Date.now() };
    else if (r.loggedOut) this.data.health[agent] = { health: 'logged-out', detail: r.error, at: Date.now() };
    if (write && m.status !== 'error') {
      const diff = await fullDiff(t.cwd);
      m.diffStat = diffStat(diff);
    }
    if (before && m.status !== 'error') {
      // 空列表也记下：界面据此只显示这次运行动过的文件
      m.files = touchedFiles(before, await projectFiles(t.cwd, t.env, '', 5000));
    }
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
  async runFlow(taskId: string, text: string, steps: FlowStep[], o: { source: 'auto' | 'manual'; name?: string; maxLoops?: number }) {
    const t = this.task(taskId);
    if (!t) throw new Error('task-not-found');
    if (!steps.length) throw new Error('bad-request');
    for (const a of new Set(steps.map((s) => s.agent))) if (this.isBusy(t.id, a)) throw new Error('agent-busy');
    // 还没发出的文件批注随这条消息一起交给 agent
    const lang = this.data.settings.lang;
    const pending = (t.annotations ?? []).filter((a) => !a.sentIn);
    const files = (t.attachments ?? []).filter((a) => !a.sentIn);
    if (!text.trim() && !pending.length && !files.length) throw new Error('bad-request');
    const shown = text.trim() || (pending.length ? (lang === 'en' ? 'Make the changes in my annotations' : '按批注修改') : (lang === 'en' ? 'Take a look at the attached files' : '看看附件'));
    this.setTitle(t, text.trim() || files.map((a) => a.name).join(', ') || shown);
    t.paused = undefined;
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
    const plain = o.source === 'manual' && !o.name && steps.length <= 2 && steps[0].role === 'work' && (steps.length === 1 || steps[1].role === 'review') && steps.every((s) => s.loopTo == null);
    if (!plain) this.push<FlowMessage>(t, { kind: 'flow', id: id(), at: Date.now(), name: o.name, steps, maxLoops, source: o.source });
    await this.continueFlow(t, { steps, index: 0, text, maxLoops, loops: 0, fix: null, plan: null, last: null, notes: '' });
  }

  private async continueFlow(t: Task, r: FlowRun) {
    const lang = this.data.settings.lang;
    while (r.index < r.steps.length) {
      const i = r.index;
      const s = r.steps[i];
      const collab = collabNote(lang, r.steps, i);
      const extra = { step: r.steps.length > 1 ? i : undefined };
      let m: AgentMessage | null;
      if (s.role === 'review') {
        m = await this.reviewStep(t, r, s, collab);
        if (!m) { r.index++; continue; }
      } else {
        let prompt: string;
        if (r.answer) prompt = r.answer;
        else if (r.fix) prompt = s.role === 'plan' ? revisePlanPrompt(lang, r.fix.reviewer, r.fix.items, r.fix.summary) : fixPrompt(lang, r.fix.reviewer, r.fix.items);
        else if (s.role === 'plan') prompt = planPrompt(lang, r.text);
        else if (r.plan || r.notes) {
          // 同一个 agent 做的计划已经在它的会话里，不用再贴一遍
          const same = r.plan?.agent === s.agent;
          prompt = workFromPlanPrompt(lang, r.text, same ? null : r.plan, [same ? (lang === 'en' ? 'Follow the plan you made above.' : '按你上面制定的计划执行。') : '', r.notes].filter(Boolean).join('\n\n'));
        } else prompt = r.text;
        r.answer = undefined;
        r.fix = null;
        m = await this.run(t, s.agent, s.role === 'plan' ? 'plan' : 'exec', prompt, extra, { step: s, instructions: collab || undefined });
        if (m.status === 'done') {
          const out: StepOutput = { agent: s.agent, role: s.role === 'plan' ? 'plan' : 'work', text: m.text };
          if (s.role === 'plan') r.plan = out;
          r.last = out;
          r.notes = '';
        }
      }
      if (m.status !== 'done') return;
      // agent 在问用户：流程暂停，回答后从这一步继续
      if (m.question && !m.question.answer) {
        t.paused = { messageId: m.id, steps: r.steps, index: i, text: r.text, maxLoops: r.maxLoops, loops: r.loops };
        this.pausedRuns.set(t.id, r);
        if (i < r.steps.length - 1) this.note(t, 'note.paused', { agent: s.agent });
        this.touch(t, true);
        return;
      }
      if (s.role === 'review' && m.review) {
        const open = m.review.items.filter((x) => x.state === 'open');
        if (s.loopTo != null && m.review.verdict === 'changes' && open.length) {
          if (r.loops < r.maxLoops) {
            r.loops++;
            for (const x of open) x.state = 'sent';
            r.fix = { items: open, reviewer: s.agent, summary: m.review.summary };
            this.note(t, 'note.loop', { n: String(r.loops), max: String(r.maxLoops), agent: r.steps[s.loopTo].agent });
            r.index = s.loopTo;
            continue;
          }
          this.note(t, 'note.loopLimit', { max: String(r.maxLoops) });
        } else if (i < r.steps.length - 1) {
          r.notes = reviewNotes(lang, s.agent, open, m.review.summary);
        }
      }
      r.index++;
    }
  }

  private pausedRuns = new Map<string, FlowRun>();

  /** 审查一步：有 diff 审 diff；没有 diff（计划、或不是 git 仓库）审前一步的结果；什么都没有时直接按用户的要求审查 */
  private async reviewStep(t: Task, r: FlowRun, s: FlowStep, collab: string): Promise<AgentMessage | null> {
    const lang = this.data.settings.lang;
    const prev = r.last;
    let prompt: string;
    if (prev?.role === 'plan') {
      prompt = reviewTextPrompt(lang, r.text, prev.agent, 'plan', prev.text);
    } else {
      const diff = await fullDiff(t.cwd);
      if (diff.trim()) prompt = reviewPrompt(lang, r.text, prev?.agent ?? null, diff);
      else if (prev && (await gitInfo(t.cwd)).isGit) {
        this.note(t, 'note.noChanges', { executor: prev.agent });
        return null;
      } else if (prev) prompt = reviewTextPrompt(lang, r.text, prev.agent, 'work', prev.text);
      else prompt = reviewRequestPrompt(lang, r.text);
    }
    if (prev) this.note(t, prev.role === 'plan' ? 'note.planToReview' : 'note.handedToReview', { reviewer: s.agent, executor: prev.agent });
    const m = await this.run(t, s.agent, 'review', prompt, { step: r.steps.length > 1 ? r.steps.indexOf(s) : undefined }, { step: s, instructions: collab || undefined });
    if (m.status !== 'done') return m;
    this.applyReview(t, m);
    return m;
  }

  private applyReview(t: Task, m: AgentMessage) {
    const parsed = parseReview(m.text);
    m.review = parsed
      ? { verdict: parsed.verdict, summary: parsed.summary, items: parsed.items.map((i) => ({ ...i, id: id(), state: 'open' as const })) }
      : { verdict: 'unparsed', items: [] };
    this.touch(t, true);
  }

  /** 单独审查一次（“再审一次”、采用方案后） */
  private async review(t: Task, taskText: string, executor: AgentId, reviewer: AgentId) {
    const r: FlowRun = { steps: [{ nodeId: 'review', agent: reviewer, role: 'review', model: '', effort: '', fast: false }], index: 0, text: taskText,
      maxLoops: 0, loops: 0, fix: null, plan: null, last: { agent: executor, role: 'work', text: '' }, notes: '' };
    await this.reviewStep(t, r, r.steps[0], '');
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
    const paused = t.paused?.messageId === m.id ? this.pausedRuns.get(t.id) ?? (t.paused ? {
      ...t.paused, fix: null, plan: null, last: null, notes: '',
    } as FlowRun : null) : null;
    t.paused = undefined;
    this.pausedRuns.delete(t.id);
    if (paused) {
      paused.answer = answer;
      await this.continueFlow(t, paused);
      return;
    }
    const role = m.role === 'plan' ? 'plan' : 'work';
    await this.continueFlow(t, { steps: [{ nodeId: 'answer', agent: m.agent, role, model: m.model ?? '', effort: m.effort ?? '', fast: !!m.fast }],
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
    const saved = await saveProjectAttachment(t.cwd, name || 'file', data);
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
    await removeProjectFile(t.cwd, a.path);
  }

  /** 这段提示里提到的图片附件 → 本机路径和交给 agent 的路径 */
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
    const i = this.data.flows.findIndex((x) => x.id === f.id);
    if (i >= 0) this.data.flows[i] = f; else this.data.flows.unshift(f);
    this.data.flows = this.data.flows.slice(0, 50);
    save(this.data);
    this.emit('state', this.state());
    return f;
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
    const steps = compileFlow(f);
    if (!steps.length) throw new Error('empty-flow');
    const saved = this.data.flows.some((x) => x.id === f.id);
    return this.runFlow(taskId, text, steps, { source, name: saved ? f.name : undefined, maxLoops: f.maxLoops });
  }

  /** 让一个 agent（默认 Claude 的 haiku，只读、不用工具）把一段描述画成流程 */
  async draftFlow(description: string, agent?: AgentId): Promise<Flow> {
    const lang = this.data.settings.lang;
    const order: AgentId[] = agent ? [agent] : ['cc', 'cx', 'ag'];
    const who = order.find((a) => this.paths[a]);
    if (!who) throw new Error('no-agents');
    const catalogs: Partial<Record<AgentId, import('../shared/types.ts').ModelOption[]>> = {};
    for (const a of AGENT_IDS) if (this.paths[a]) catalogs[a] = (await this.models(a)).models;
    const cwd = windowsSideCwd ?? process.cwd();
    const h = this.runFn(who, flowParsePrompt(lang, description, catalogs), {
      cwd, write: false, onEvent: () => {}, model: who === 'cc' ? 'haiku' : undefined,
    });
    const r = await h.done;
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
    return flowFromSteps(parsed.steps, '', parsed.maxLoops, lang);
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
    await Promise.all(agents.map(async (a) => {
      const l = await readLimits(a, this.paths[a]);
      if (l.error && this.data.usage[a]?.limits?.windows.length) {
        // 读取失败时保留上一次的结果，只记下错误
        this.setLimits(a, { ...this.data.usage[a].limits!, error: l.error }, false);
      } else this.setLimits(a, l, false);
    }));
  }

  /** 把 AGA 自己统计的用量清零（不影响软件本身的额度） */
  resetUsage(agent: AgentId | null) {
    for (const a of agent ? [agent] : AGENT_IDS) {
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
    const list = (agents ?? AGENT_IDS).filter((a) => this.paths[a]);
    if (!list.length) throw new Error('no-agents');
    if (list.some((a) => this.isBusy(t.id, a))) throw new Error('agent-busy');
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
    for (const [, r] of this.running) r.handle.stop();
  }

  stop(taskId: string) {
    for (const [, r] of this.running) if (r.taskId === taskId) r.handle.stop();
  }

  /** 发一条很短的只读消息，确认引擎能用、已登录 */
  async check(agent: AgentId) {
    this.detect();
    if (!this.paths[agent]) {
      this.data.health[agent] = { health: 'missing', at: Date.now() };
      this.emit('state', this.state());
      return;
    }
    // 必须在 Windows 盘上的目录里测试：Antigravity 在 WSL 路径下找不到缓存的登录，会去弹浏览器登录页
    const recent = toLocalPath(this.data.settings.recentProjects[0] ?? '');
    const cwd = recent && isDir(recent) && isOnWindowsDrive(recent) ? recent : windowsSideCwd ?? process.cwd();
    const h = this.runFn(agent, 'Reply with exactly one word: OK. Do not use any tools.', { cwd, write: false, onEvent: () => {} });
    const r = await h.done;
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
      const url = `claude://code/new?folder=${encodeURIComponent(t.agentCwd)}${q ? `&q=${encodeURIComponent(q)}` : ''}`;
      await openExternal(url);
      return;
    }
    if (agent === 'ag') {
      const app = locateDesktopApp('ag');
      if (!app) throw new Error('missing');
      await openExternal(toAgentPath(app), [`"${t.agentCwd}"`]);
      return;
    }
    throw new Error('unsupported');
  }
}
