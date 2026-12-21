// ACP（Agent Client Protocol，v1）：标准输入输出上一行一个 JSON-RPC 2.0 消息。AGA 是客户端，agent 是子进程。
// 用在两处：支持列表里能用 ACP 的命令行 agent（Gemini CLI、Qwen Code、OpenCode、Copilot CLI、Cursor CLI，见 engines.ts 的 runCliAcpOrText），
// 和用户自己添加的 ACP agent（设置 → Agent → 其他 ACP agent）。手写，和 codex-appserver.ts 一样不加依赖。
//
// AGA 不替 agent 读写文件、不开终端（不声明 fs / terminal），agent 发来的这类请求一律回 -32601。
// 授权：agent 改文件、运行命令之前问 AGA（session/request_permission），按这一步能不能改文件和设置里的授权档位回答，
// 要问用户的走聊天里的授权卡片。只看工具的 kind 和选项的 kind，不看标题、选项名（agent 写的，不可信）。
// 环境变量的值（用户在自定义 agent 里填的，可能是 API key）只交给子进程；报错、stderr 里出现时换成 ••••
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join, posix } from 'node:path';
import { LOGGED_OUT_RE } from '../shared/agents.ts';
import { MODEL_ID_RE, type AgentId, type ApprovalDecision, type ApprovalKind, type ModelOption, type PermissionMode, type ProjectEnv, type RunUsage } from '../shared/types.ts';
import type { EngineEvent, RunHandle, RunOptions } from './engines.ts';
import { agentLaunch, imageMime } from './engines.ts';
import { isOnWindowsDrive, killWindowsByMarker, platform, toAgentPath } from './platform.ts';
import { spawnInEnv } from './ssh.ts';
import { engineTee } from './tee.ts';
import pkg from '../package.json' with { type: 'json' };
import { planFromAcp } from '../shared/plan.ts';

// 告诉 agent 自己是哪个版本的 AGA（跟着 package.json，发版时不用另外改）
const VERSION = pkg.version;
export const ACP_PROTOCOL_VERSION = 1;

/** 各种等待（毫秒）；测试里可以改短 */
export const ACP_LIMITS = {
  /** initialize 的回复：本机、WSL / SSH */
  init: 30_000, initEnv: 60_000,
  /** session/new、load、resume（可能要启动 MCP、回放历史） */
  session: 120_000,
  /** 每次 set_config_option */
  config: 15_000,
  /** 停止：发了 session/cancel 之后等回复多久，再关标准输入 */
  cancelGrace: 5_000,
  /** 关了标准输入之后多久还没退出就结束进程 */
  killGrace: 3_000,
  /** 一行最长多少字符（超过的整行丢掉） */
  maxLine: 16 * 1024 * 1024,
  /** 进程退出了、管道却还被它的子进程占着（没有 close）：等多久就当它已经走了 */
  exitDrain: 1_500,
};
export function setAcpLimits(o: Partial<typeof ACP_LIMITS>) { Object.assign(ACP_LIMITS, o); }

/** 只读步骤找的通用模式名（agent 列出了才切） */
export const GENERIC_READ_MODES = ['plan', 'read-only', 'readonly', 'read_only'];
/** 可写步骤从只读模式切回去时找的通用模式名 */
export const GENERIC_WRITE_MODES = ['default', 'code', 'build', 'agent'];

const clip = (s: unknown, n = 160) => {
  const str = typeof s === 'string' ? s : JSON.stringify(s ?? '') ?? '';
  return str.length > n ? `${str.slice(0, n)}…` : str;
};

/**
 * 看不见、会改变显示顺序的字符（双向控制、零宽、标签字符）换成看得见的 ⟨U+202E⟩：
 * 授权卡片上的命令、路径、网址是 agent 写的，不能让它显示的和实际运行的不一样（规范 security 一节）
 */
// eslint-disable-next-line no-misleading-character-class
const HIDDEN_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]|\uDB40[\uDC00-\uDC7F]/g;
export function revealHidden(text: string): string {
  return String(text ?? '').replace(HIDDEN_RE, (c) => `⟨U+${(c.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}⟩`);
}

/** 把文字里出现的密钥（长度 ≥ 4 的环境变量值）换成 •••• */
export function redact(text: string, secrets: string[] = []): string {
  let out = String(text ?? '');
  for (const s of [...secrets].filter((x) => typeof x === 'string' && x.length >= 4).sort((a, b) => b.length - a.length)) out = out.split(s).join('••••');
  return out;
}

export class AcpError extends Error {
  code: number;
  data?: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

/**
 * 是不是“没登录”：规范的 -32000（auth_required），或 CodeBuddy 那样 data.category = auth，或说法像（和以前读 CodeBuddy 模型列表时一样）
 */
export const isAuthError = (e: any): boolean =>
  e?.code === -32000 || e?.data?.category === 'auth' || /auth|log ?in|sign in|unauthori[sz]ed|credential/i.test(String(e?.message ?? ''));

// ---------- 启动 ----------

/** 在哪、怎么启动 agent */
export interface AcpSpawn {
  /** 本机的路径，或 WSL / SSH 那边的路径（projectEnv 时） */
  exe: string;
  /** 进入 ACP 的参数 */
  args: string[];
  /** 用户设的环境变量（值）：盖在 AGA 给子进程的环境上；WSL 下运行 Windows 程序时列进 WSLENV */
  env?: Record<string, string>;
  /** WSL / SSH 项目：经 spawnInEnv 在那边启动（和 runTextCommand 一样） */
  projectEnv?: ProjectEnv;
  /** 本机子进程的工作目录 */
  cwd: string;
  /** 要从报错里抹掉的值 */
  secrets?: string[];
}

/** 本机运行的是 WSL 下的 Windows 程序（环境变量要经 WSLENV 才传得过去，路径要用 Windows 写法） */
export function windowsProgramUnderWsl(cmd: string): boolean {
  return platform === 'wsl' && (/\.exe$/i.test(cmd) || isOnWindowsDrive(cmd));
}

/**
 * WSL 下用 Windows 的 node.exe 跑的 agent（npm 装的 Gemini CLI、Qwen Code、Copilot CLI 等）：命令行里放一个独有的标记，
 * 结束时按标记连它启动的子进程一起结束（只结束 Linux 这边的进程，Windows 那边它开的进程会留下）。
 * 用 node 自己的 --title（只改进程标题），不给 agent 加它不认的参数；别的 .exe 没有通用的写法，只结束它本身
 */
const markers = new WeakMap<ChildProcess, string>();
export function wslMarker(cmd: string): string | null {
  return windowsProgramUnderWsl(cmd) && /^node\.exe$/i.test(basename(cmd)) ? `aga-acp-${randomBytes(12).toString('hex')}` : null;
}

export function spawnAcp(s: AcpSpawn): ChildProcess {
  if (s.projectEnv) return spawnInEnv(s.projectEnv, s.exe, s.args, { stdio: ['pipe', 'pipe', 'pipe'] }, { prependPath: posix.dirname(s.exe) });
  const l = agentLaunch(s.exe);
  let env: NodeJS.ProcessEnv | undefined = l.env;
  if (s.env && Object.keys(s.env).length) {
    const base = l.env ?? process.env;
    env = { ...base, ...s.env };
    if (windowsProgramUnderWsl(l.cmd)) env.WSLENV = [base.WSLENV, ...Object.keys(s.env)].filter(Boolean).join(':');
  }
  const marker = wslMarker(l.cmd);
  const child = spawn(l.cmd, [...(marker ? [`--title=${marker}`] : []), ...l.args, ...s.args], { cwd: s.cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env });
  if (marker) markers.set(child, marker);
  return child;
}

// ---------- JSON-RPC ----------

/** 一条 JSON-RPC 连接（一行一个消息） */
export interface AcpPeer {
  request<T = any>(method: string, params: object, timeoutMs?: number): Promise<T>;
  notify(method: string, params: object): void;
  onNotification(fn: (method: string, params: any) => void): void;
  /** agent 发来的请求：返回结果；不支持的抛 AcpError(-32601) */
  onRequest(fn: (method: string, params: any) => Promise<unknown>): void;
  /** stderr 最后 4000 字（抹掉了密钥） */
  stderrTail(): string;
  /** 收到过不是协议消息的输出（横幅、npm WARN、普通文字） */
  sawNoise(): boolean;
  /** 收到过协议消息 */
  sawJson(): boolean;
  readonly exited: Promise<{ code: number | null; signal: string | null; error?: string }>;
  readonly closed: boolean;
  /** 关标准输入（ACP 的 agent 读到结尾就退出） */
  end(): void;
  /** 结束进程：先普通结束，3 秒后还在就强制；原生 Windows 用 taskkill /T 连子进程一起 */
  kill(): void;
}

/** o.local：本机直接启动的（原生 Windows 上结束时用 taskkill /T 连子进程一起）；WSL / SSH 的用 spawnInEnv 包好的 kill */
export function acpPeer(child: ChildProcess, o: { tee?: ((line: string) => void) | null; maxLine?: number; secrets?: string[]; warn?: (code: string) => void; local?: boolean } = {}): AcpPeer {
  let nextId = 1;
  const pending = new Map<number, { resolve: (v: any) => void; reject: (e: any) => void; timer?: NodeJS.Timeout }>();
  let onNote: (m: string, p: any) => void = () => {};
  let onReq: (m: string, p: any) => Promise<unknown> = async (m) => { throw new AcpError(-32601, `AGA does not support ${m}`); };
  let stderr = '';
  let noise = false;
  let json = false;
  let closed = false;
  let warnedLong = false;
  const maxLine = o.maxLine ?? ACP_LIMITS.maxLine;
  const secrets = o.secrets ?? [];
  const rejectAll = (e: Error) => {
    for (const p of pending.values()) { if (p.timer) clearTimeout(p.timer); p.reject(e); }
    pending.clear();
  };
  let exitedResolve!: (v: { code: number | null; signal: string | null; error?: string }) => void;
  const exited = new Promise<{ code: number | null; signal: string | null; error?: string }>((r) => { exitedResolve = r; });
  child.once('error', (err: any) => {
    closed = true;
    rejectAll(Object.assign(new Error(err?.code === 'ENOENT' ? 'not-found' : 'exited'), { cause: err }));
    exitedResolve({ code: null, signal: null, error: err?.code === 'ENOENT' ? 'not-found' : String(err?.message ?? err) });
  });
  let drainTimer: NodeJS.Timeout | undefined;
  child.once('close', (code, signal) => {
    if (drainTimer) clearTimeout(drainTimer);
    closed = true;
    rejectAll(new Error('exited'));
    exitedResolve({ code, signal });
  });
  // 进程退出了，但它启动的子进程还占着标准输出（包装脚本、留在后台的进程）：close 不会来。等一会儿读完剩下的输出，就当它已经走了
  child.once('exit', (code, signal) => {
    drainTimer = setTimeout(() => {
      if (closed) return;
      closed = true;
      rejectAll(new Error('exited'));
      exitedResolve({ code, signal });
      try { child.stdout?.destroy(); child.stderr?.destroy(); child.stdin?.destroy(); } catch { /* 已经关了 */ }
    }, ACP_LIMITS.exitDrain);
    drainTimer.unref?.();
  });
  child.stdin?.on('error', () => { /* 进程已退出（EPIPE） */ });
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (d: string) => { stderr = (stderr + d).slice(-4000); });

  const write = (msg: object) => {
    if (closed) return;
    try { child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`); } catch { /* 进程已退出 */ }
  };

  const dispatch = (m: any) => {
    if (!m || typeof m !== 'object' || Array.isArray(m)) return;
    const hasId = m.id !== undefined && m.id !== null;
    if (typeof m.method !== 'string' && hasId) {
      const p = typeof m.id === 'number' ? pending.get(m.id) : undefined;
      if (!p) return;
      pending.delete(m.id);
      if (p.timer) clearTimeout(p.timer);
      if (m.error) p.reject(new AcpError(Number(m.error.code) || -32603, redact(String(m.error.message ?? 'error'), secrets), m.error.data));
      else p.resolve(m.result);
      return;
    }
    if (typeof m.method !== 'string') return;
    if (hasId) {
      const rid = m.id;
      Promise.resolve().then(() => onReq(m.method, m.params ?? {})).then(
        (result) => write({ id: rid, result: result ?? null }),
        (e) => write({ id: rid, error: e instanceof AcpError ? { code: e.code, message: e.message } : { code: -32603, message: clip(String(e?.message ?? e), 200) } }),
      );
      return;
    }
    try { onNote(m.method, m.params ?? {}); } catch { /* 处理通知出错不影响连接 */ }
  };

  const line = (raw: string) => {
    const s = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    o.tee?.(s);
    const t = s.trim();
    if (!t) return;
    if (t[0] !== '{' && t[0] !== '[') { noise = true; return; }
    let v: any;
    try { v = JSON.parse(t); } catch { noise = true; return; }
    json = true;
    if (Array.isArray(v)) for (const x of v) dispatch(x);
    else dispatch(v);
  };

  let buf = '';
  let skipping = false;
  const tooLong = () => { if (!warnedLong) { warnedLong = true; o.warn?.('acp-line-too-long'); } };
  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (d: string) => {
    let start = 0;
    for (;;) {
      const i = d.indexOf('\n', start);
      if (i < 0) {
        if (skipping) return;
        buf += d.slice(start);
        if (buf.length > maxLine) { buf = ''; skipping = true; tooLong(); }
        return;
      }
      const piece = d.slice(start, i);
      start = i + 1;
      if (skipping) { skipping = false; continue; }
      const l = buf + piece;
      buf = '';
      if (l.length > maxLine) { tooLong(); continue; }
      line(l);
    }
  });

  return {
    request(method, params, timeoutMs) {
      return new Promise((resolve, reject) => {
        if (closed) return reject(new Error('exited'));
        const id = nextId++;
        const entry: { resolve: (v: any) => void; reject: (e: any) => void; timer?: NodeJS.Timeout } = { resolve, reject };
        if (timeoutMs && timeoutMs > 0) {
          entry.timer = setTimeout(() => { pending.delete(id); reject(new Error('timeout')); }, timeoutMs);
          entry.timer.unref?.();
        }
        pending.set(id, entry);
        write({ id, method, params });
      });
    },
    notify(method, params) { write({ method, params }); },
    onNotification(fn) { onNote = fn; },
    onRequest(fn) { onReq = fn; },
    stderrTail: () => redact(stderr, secrets),
    sawNoise: () => noise,
    sawJson: () => json,
    exited,
    get closed() { return closed; },
    end() { try { child.stdin?.end(); } catch { /* 已经关了 */ } },
    kill() {
      if (closed) return;
      if (platform === 'windows' && o.local && child.pid) {
        execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 }, () => {});
        return;
      }
      const marker = markers.get(child);
      if (marker) {
        // WSL 下的 Windows node：先按标记连子进程一起结束（taskkill /T 要趁它还在），再结束 Linux 这边的
        markers.delete(child);
        void killWindowsByMarker(marker, { tree: true }).catch(() => { /* 没结束掉：下面照样结束这边的 */ }).finally(() => { try { child.kill(); } catch { /* 已经退出 */ } });
        return;
      }
      try { child.kill(); } catch { /* 已经退出 */ }
      const t = setTimeout(() => {
        if (!closed && child.exitCode === null && child.signalCode === null) { try { child.kill('SIGKILL'); } catch { /* 已经退出 */ } }
      }, 3000);
      t.unref?.();
    },
  };
}

/**
 * 收尾。握手成功过（确实是 ACP agent）：关标准输入，等一会儿还没退出就结束进程。
 * 没成功（超时、不是 ACP、版本不对）：直接结束，不关标准输入。那可能是普通的命令行程序，读到结尾会把收到的 initialize 当成任务去跑
 */
function shutdown(peer: AcpPeer, graceMs = ACP_LIMITS.killGrace, handshook = true) {
  if (!handshook) { peer.kill(); return; }
  peer.end();
  if (peer.closed) return;
  const t = setTimeout(() => peer.kill(), graceMs);
  t.unref?.();
  void peer.exited.then(() => clearTimeout(t));
}

// ---------- 握手 ----------

export interface AcpAuthMethod {
  id: string; name: string; description?: string; type: 'agent' | 'terminal';
  args?: string[]; env?: Record<string, string>;
}

export interface AcpInit {
  protocolVersion: number;
  agentInfo?: { name?: string; title?: string; version?: string };
  /** additionalDirectories：会话可以带上工作目录以外的文件夹（session/new、load、resume 的 additionalDirectories） */
  caps: { loadSession: boolean; resume: boolean; close: boolean; image: boolean; systemPrompt: boolean; authStatus: boolean; additionalDirectories?: boolean };
  authMethods: AcpAuthMethod[];
}

const has = (v: unknown) => v !== undefined && v !== null && v !== false;
const str = (v: unknown, n: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, n) : undefined);

export function parseInit(r: any): AcpInit {
  const ac = r?.agentCapabilities ?? {};
  const sc = ac.sessionCapabilities ?? {};
  const methods: AcpAuthMethod[] = [];
  for (const m of Array.isArray(r?.authMethods) ? r.authMethods.slice(0, 10) : []) {
    if (!m || typeof m.id !== 'string' || !m.id || m.id.length > 100) continue;
    const type = m.type === undefined || m.type === 'agent' ? 'agent' : m.type === 'terminal' ? 'terminal' : null;
    // env_var 等规范里已去掉、或不认识的方式：不提供（AGA 不经表单收密钥）
    if (!type) continue;
    const args = Array.isArray(m.args) ? m.args.filter((a: unknown): a is string => typeof a === 'string' && a.length <= 500 && !a.includes('\0')).slice(0, 20) : undefined;
    const env = m.env && typeof m.env === 'object' && !Array.isArray(m.env)
      ? Object.fromEntries(Object.entries(m.env).filter(([k, v]) => /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(k) && typeof v === 'string' && v.length <= 2000).slice(0, 20)) as Record<string, string>
      : undefined;
    methods.push({
      id: m.id, name: str(m.name, 100) ?? m.id, ...(str(m.description, 300) ? { description: str(m.description, 300) } : {}), type,
      ...(type === 'terminal' && args ? { args } : {}), ...(type === 'terminal' && env && Object.keys(env).length ? { env } : {}),
    });
  }
  const info = r?.agentInfo && typeof r.agentInfo === 'object' ? {
    ...(str(r.agentInfo.name, 80) ? { name: str(r.agentInfo.name, 80) } : {}),
    ...(str(r.agentInfo.title, 80) ? { title: str(r.agentInfo.title, 80) } : {}),
    ...(str(r.agentInfo.version, 40) ? { version: str(r.agentInfo.version, 40) } : {}),
  } : undefined;
  return {
    protocolVersion: Number(r?.protocolVersion),
    ...(info && Object.keys(info).length ? { agentInfo: info } : {}),
    caps: {
      loadSession: ac.loadSession === true, resume: has(sc.resume), close: has(sc.close),
      image: ac.promptCapabilities?.image === true, systemPrompt: has(sc.systemPrompt), authStatus: has(ac.auth?.status),
      additionalDirectories: has(sc.additionalDirectories),
    },
    authMethods: methods,
  };
}

/** 握手。版本不是 1 时抛 AcpError(-1, 'acp-protocol')（规范：客户端应断开并告诉用户） */
export async function acpInitialize(peer: AcpPeer, o: { terminalAuth: boolean; timeoutMs?: number }): Promise<AcpInit> {
  const r = await peer.request('initialize', {
    protocolVersion: ACP_PROTOCOL_VERSION,
    // 不声明 fs、terminal（= 不支持）：AGA 不替 agent 读写文件、开终端
    clientCapabilities: { auth: { terminal: o.terminalAuth } },
    clientInfo: { name: 'aga', title: 'AGA', version: VERSION },
  }, o.timeoutMs ?? ACP_LIMITS.init);
  const init = parseInit(r);
  if (init.protocolVersion !== ACP_PROTOCOL_VERSION) throw new AcpError(-1, 'acp-protocol');
  return init;
}

// ---------- 配置项（模型、推理强度、模式） ----------

interface ConfigValue { value: string; name?: string; description?: string; meta?: any }

/** 配置项的值（分组的摊平） */
function optionValues(opt: any): ConfigValue[] {
  const out: ConfigValue[] = [];
  const add = (list: any[]) => {
    for (const x of list) {
      if (!x || typeof x !== 'object') continue;
      if (Array.isArray(x.options)) { add(x.options); continue; }
      if (typeof x.value === 'string') out.push({ value: x.value, name: typeof x.name === 'string' ? x.name : undefined, description: typeof x.description === 'string' ? x.description : undefined, meta: x._meta });
    }
  };
  if (Array.isArray(opt?.options)) add(opt.options);
  return out;
}

const configOptionsOf = (r: any): any[] => (Array.isArray(r?.configOptions) ? r.configOptions : []);
const findOption = (opts: any[], category: string) => opts.find((c) => c?.category === category) ?? opts.find((c) => c?.id === category);

const EFFORT_ID = /^[a-z]{1,16}$/;
export const ACP_EFFORT_RE = /^[\w.-]{1,32}$/;

export interface AcpModels { models: ModelOption[]; defaultModel?: string; defaultEffort?: string; effortLabels?: Record<string, string> }

/**
 * session/new（或 load / resume）回复里的模型列表：
 * 旧的 models.availableModels，或 category 是 model 的配置项（CodeBuddy 用 id = model）。
 * 强度：CodeBuddy 按模型给（_meta.effortOptions；只有一档时当作不能调）；否则 category 是 thought_level 的配置项，每个模型都一样。
 * 显示名重复时在后面加上积分倍率区分；agent 编出来的最后一项（认不出设置里的模型时）去掉
 */
export function parseAcpModels(result: any): AcpModels {
  const fromModels: any[] | undefined = Array.isArray(result?.models?.availableModels)
    ? result.models.availableModels.map((m: any) => ({ id: m?.modelId, name: m?.name, description: m?.description, meta: m?._meta }))
    : undefined;
  const opts = configOptionsOf(result);
  const opt = findOption(opts, 'model');
  const fromOptions: any[] = optionValues(opt).map((o) => ({ id: o.value, name: o.name, description: o.description, meta: o.meta }));
  const raw = (fromModels ?? fromOptions).filter((m) => typeof m.id === 'string' && MODEL_ID_RE.test(m.id) && !m.meta?.disabled);
  const seen = new Set<string>();
  const list = raw.filter((m) => !seen.has(m.id) && !!seen.add(m.id));
  const thought = findOption(opts, 'thought_level');
  const thoughtValues = optionValues(thought).filter((v) => ACP_EFFORT_RE.test(v.value));
  const shared = thoughtValues.map((v) => v.value);
  const names = new Map<string, number>();
  const nameOf = (m: any) => (typeof m.name === 'string' && m.name.trim() ? m.name.trim().slice(0, 80) : m.id);
  for (const m of list) names.set(nameOf(m), (names.get(nameOf(m)) ?? 0) + 1);
  const models = list.map((m): ModelOption => {
    const credits = typeof m.meta?.credits === 'string' ? m.meta.credits.trim() : typeof m.description === 'string' ? m.description.trim() : '';
    const own: string[] | null = Array.isArray(m.meta?.effortOptions)
      ? [...new Set<string>(m.meta.effortOptions.map((e: any) => String(e?.value ?? e)).filter((e: string) => EFFORT_ID.test(e)))]
      : null;
    const efforts = own ? (own.length > 1 ? own : []) : shared.length > 1 ? shared : [];
    const name = nameOf(m);
    return {
      id: m.id,
      label: (names.get(name) ?? 0) > 1 ? `${name} · ${credits || m.id}` : name,
      efforts,
      fast: false,
      ...(credits ? { hint: credits.slice(0, 120) } : {}),
    };
  });
  const cur = result?.models?.currentModelId ?? opt?.currentValue;
  const last = list.at(-1);
  const madeUp = !!last && last.id === cur && nameOf(last) === last.id && last.meta?.credits == null
    && !(Array.isArray(last.meta?.effortOptions) && last.meta.effortOptions.length) && !last.meta?.supportsReasoning;
  const usable = madeUp ? models.slice(0, -1) : models;
  const labels = Object.fromEntries(thoughtValues.filter((v) => v.name && v.name !== v.value).map((v) => [v.value, v.name!.slice(0, 40)]));
  const curEffort = typeof thought?.currentValue === 'string' && shared.includes(thought.currentValue) ? thought.currentValue : undefined;
  return {
    models: usable,
    ...(typeof cur === 'string' && usable.some((m) => m.id === cur) ? { defaultModel: cur } : {}),
    ...(curEffort && shared.length > 1 ? { defaultEffort: curEffort } : {}),
    ...(Object.keys(labels).length && shared.length > 1 ? { effortLabels: labels } : {}),
  };
}

/** 模式：category 是 mode 的配置项，或旧的 modes */
function modesOf(opts: any[], legacy: any): { values: string[]; current?: string; via: 'option' | 'legacy' | null; configId?: string; list: { id: string; name: string }[] } {
  const opt = findOption(opts, 'mode');
  if (opt && typeof opt.id === 'string') {
    const v = optionValues(opt);
    return { values: v.map((x) => x.value), current: typeof opt.currentValue === 'string' ? opt.currentValue : undefined, via: 'option', configId: opt.id, list: v.map((x) => ({ id: x.value, name: x.name ?? x.value })) };
  }
  const am = Array.isArray(legacy?.availableModes) ? legacy.availableModes.filter((m: any) => typeof m?.id === 'string') : [];
  if (am.length) return { values: am.map((m: any) => m.id), current: typeof legacy.currentModeId === 'string' ? legacy.currentModeId : undefined, via: 'legacy', list: am.map((m: any) => ({ id: m.id, name: typeof m.name === 'string' ? m.name : m.id })) };
  return { values: [], via: null, list: [] };
}

/** 这一步要切到哪个模式（不用切时 null）：只读步骤切到只读模式；可写步骤停在只读模式时切回去 */
export function pickMode(values: string[], current: string | undefined, write: boolean, readModes?: string[], writeModes?: string[]): string | null {
  if (!values.length) return null;
  const reads = [...(readModes ?? []), ...GENERIC_READ_MODES];
  if (!write) {
    const want = reads.find((m) => values.includes(m));
    return want && want !== current ? want : null;
  }
  if (!current || !reads.includes(current)) return null;
  const want = [...(writeModes ?? []), ...GENERIC_WRITE_MODES].find((m) => values.includes(m)) ?? values.find((v) => !reads.includes(v));
  return want && want !== current ? want : null;
}

// ---------- 授权 ----------

export type AcpToolKind = 'read' | 'edit' | 'delete' | 'move' | 'search' | 'execute' | 'think' | 'fetch' | 'switch_mode' | 'other';
const TOOL_KINDS = new Set<AcpToolKind>(['read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch', 'switch_mode', 'other']);
export const toolKind = (k: unknown): AcpToolKind => (typeof k === 'string' && TOOL_KINDS.has(k as AcpToolKind) ? k as AcpToolKind : 'other');

const APPROVAL_OF: Record<AcpToolKind, ApprovalKind> = {
  read: 'other', search: 'other', think: 'other',
  execute: 'command', edit: 'edit', delete: 'delete', move: 'move', fetch: 'fetch', switch_mode: 'mode', other: 'other',
};

export interface PermInput { kind: AcpToolKind; write: boolean; permission: PermissionMode; inside: boolean }
export type PermDecision = { action: 'allow' } | { action: 'reject' } | { action: 'ask'; approval: ApprovalKind };

/**
 * 按工具的 kind 决定：读、搜、想总是允许；只读的步骤（计划、审查、回答）其他一律拒绝；
 * full 都允许；auto 时改的文件都在工作目录里就允许，其他的问用户；ask 都问
 */
export function permissionPlan(i: PermInput): PermDecision {
  if (i.kind === 'read' || i.kind === 'search' || i.kind === 'think') return { action: 'allow' };
  if (!i.write) return { action: 'reject' };
  if (i.permission === 'full') return { action: 'allow' };
  if (i.kind === 'edit' && i.permission === 'auto' && i.inside) return { action: 'allow' };
  return { action: 'ask', approval: APPROVAL_OF[i.kind] };
}

export interface AcpOption { optionId: string; name?: string; kind: string }

/**
 * 选哪个选项：允许只选 allow_once。allow_always 的范围由 agent 决定，可能在之后的步骤（续接同一个会话）里一直有效，
 * 那时只读的步骤就拦不住了，所以 AGA 从不选它，用户点了“允许”也不选。拒绝时优先 reject_once。没有合适的 = null（回 cancelled）
 */
export function pickOption(options: AcpOption[], allow: boolean): string | null {
  const list = Array.isArray(options) ? options.filter((o) => o && typeof o.optionId === 'string') : [];
  const order = allow ? ['allow_once'] : ['reject_once', 'reject_always'];
  for (const k of order) { const o = list.find((x) => x.kind === k); if (o) return o.optionId; }
  return null;
}

/** 能不能只允许这一次（agent 给了 allow_once） */
export const canAllowOnce = (options: AcpOption[]): boolean => Array.isArray(options) && options.some((o) => o && typeof o.optionId === 'string' && o.kind === 'allow_once');

/** 路径在目录里（ACP 的路径都是绝对路径；Windows 写法不分大小写） */
export function pathInside(root: string, p: string): boolean {
  const norm = (x: string) => {
    let s = x.replace(/\\/g, '/');
    const win = /^[a-z]:\//i.test(s) || s.startsWith('//');
    s = posix.normalize(s).replace(/\/+$/, '');
    return win ? s.toLowerCase() : s;
  };
  if (!root || !p) return false;
  const abs = p.startsWith('/') || /^[a-z]:[\\/]/i.test(p) || p.startsWith('\\\\');
  if (!abs) return false;
  const r = norm(root);
  const x = norm(p);
  return x === r || x.startsWith(`${r}/`);
}

// ---------- 工具调用 ----------

export interface TrackedToolCall { toolCallId: string; kind?: string; title?: string; rawInput?: any; locations?: any[]; content?: any[]; status?: string; name?: string; emitted?: boolean }

const pathOf = (tc: TrackedToolCall): string | undefined => {
  const diff = Array.isArray(tc.content) ? tc.content.find((c) => c?.type === 'diff' && typeof c.path === 'string') : undefined;
  if (diff) return diff.path;
  const loc = Array.isArray(tc.locations) ? tc.locations.find((l) => typeof l?.path === 'string') : undefined;
  return loc?.path;
};

const pathsOf = (tc: TrackedToolCall): string[] => [
  ...(Array.isArray(tc.locations) ? tc.locations.map((l) => l?.path).filter((x): x is string => typeof x === 'string') : []),
  ...(Array.isArray(tc.content) ? tc.content.filter((c) => c?.type === 'diff').map((c) => c.path).filter((x): x is string => typeof x === 'string') : []),
];

/** 工具调用 → AGA 的工具名和说明（名字选得让 shared/steps.ts 的 kindOf 认得）；think、switch_mode 不显示 */
export function acpTool(tc: TrackedToolCall): { name: string; detail: string } | null {
  const kind = toolKind(tc.kind);
  const title = typeof tc.title === 'string' ? tc.title : '';
  const ri = tc.rawInput && typeof tc.rawInput === 'object' ? tc.rawInput : {};
  const s = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
  let name: string;
  let detail: string | undefined;
  switch (kind) {
    case 'think': case 'switch_mode': return null;
    case 'execute': name = 'Bash'; detail = Array.isArray(ri.command) ? ri.command.join(' ') : s(ri.command) ?? s(ri.cmd); break;
    case 'read': name = 'Read'; detail = pathOf(tc); break;
    case 'edit': name = 'Edit'; detail = pathOf(tc); break;
    case 'delete': name = 'delete_file'; detail = pathOf(tc); break;
    case 'move': name = 'move_file'; detail = pathOf(tc); break;
    case 'search': name = 'Grep'; detail = s(ri.pattern) ?? s(ri.query); break;
    case 'fetch': name = 'WebFetch'; detail = s(ri.url); break;
    default: name = typeof tc.name === 'string' && /^[\w.-]{1,60}$/.test(tc.name) ? tc.name : 'tool'; break;
  }
  return { name, detail: clip(revealHidden(detail ?? title), 160) };
}

/** 授权卡片上的说明最长多少字：更长的不问用户，直接拒绝（截短了用户就看不到后面的部分，不能让他批准没看全的命令） */
export const APPROVAL_DETAIL_MAX = 64 * 1024;

/** 授权卡片上的说明：命令、网址、路径写全，不截短；看不见的字符换成看得见的写法 */
export function approvalDetail(tc: TrackedToolCall): string {
  const kind = toolKind(tc.kind);
  const ri = tc.rawInput && typeof tc.rawInput === 'object' ? tc.rawInput : {};
  let d = '';
  if (kind === 'execute') d = Array.isArray(ri.command) ? ri.command.map((x: unknown) => String(x)).join(' ') : typeof ri.command === 'string' ? ri.command : typeof ri.cmd === 'string' ? ri.cmd : '';
  else if (kind === 'fetch') d = typeof ri.url === 'string' ? ri.url : '';
  else d = [...new Set(pathsOf(tc))].join('\n');
  if (!d) d = typeof tc.title === 'string' ? tc.title : '';
  return revealHidden(d);
}

// ---------- 运行一步 ----------

const textOf = (c: any): string | undefined => (c?.type === 'text' && typeof c.text === 'string' ? c.text : undefined);

/**
 * 用 ACP 跑一步。o.exe 是 agent（本机路径，或 o.env 那边的路径），o.acp 是进入 ACP 的参数等。
 * 结果里的 acpFallback：在发任务之前（启动、握手时）就失败了，可以改用纯文本方式再跑（engines.ts 的 runCliAcpOrText 用）
 */
export function runAcp(id: AgentId, prompt: string, o: RunOptions): RunHandle {
  const a = o.acp ?? { args: [] };
  const secrets = a.secrets ?? [];
  let peer: AcpPeer | null = null;
  let stopped = false;
  let sessionId: string | undefined;
  let prompting = false;
  let caps: AcpInit['caps'] | null = null;
  /** 等用户回答的授权请求：停下时都回 cancelled */
  const perms = new Map<number, (v: unknown) => void>();
  let permSeq = 0;
  let releaseStop!: () => void;
  const stopGate = new Promise<void>((r) => { releaseStop = r; });

  const done = (async (): Promise<Awaited<RunHandle['done']>> => {
    if (!o.exe) return { ok: false, error: o.env ? (o.env.kind === 'ssh' ? 'ssh-missing' : 'wsl-missing') : 'missing', text: '' };
    if (stopped) return { ok: false, error: 'stopped', text: '' };
    let child: ChildProcess;
    try {
      child = spawnAcp({ exe: o.exe, args: a.args, env: a.env, projectEnv: o.env, cwd: o.cwd, secrets });
    } catch (err: any) {
      return { ok: false, error: redact(String(err?.message ?? err), secrets), text: '', acpFallback: true };
    }
    const p = acpPeer(child, { tee: engineTee(id), secrets, warn: (code) => o.onEvent({ kind: 'warn', text: code }), local: !o.env });
    peer = p;
    let text = '';
    let lastMessageId: string | undefined;
    /** 上一段文字之后出现过工具调用、计划：下一段文字是新的一段（messageId 是可选的，很多 agent 不发） */
    let boundary = false;
    /** 提示过“agent 没给只允许一次的选项” */
    let warnedNoOnce = false;
    let replaying = false;
    let replayCost: number | undefined;
    let cum: number | undefined;
    let firstCost: number | undefined;
    let opts: any[] = [];
    let legacyModes: any = null;
    const tools = new Map<string, TrackedToolCall>();
    const allowedKinds = new Set<AcpToolKind>();
    const agentCwd = o.env?.path ?? o.agentCwd ?? o.cwd;
    const roots = [agentCwd, ...(o.addDirs ?? [])];
    const emit = (e: EngineEvent) => {
      if (e.kind === 'text') text += e.text;
      o.onEvent(e);
    };
    const warn = (t: string) => o.onEvent({ kind: 'warn', text: t });
    const track = (u: any): TrackedToolCall | null => {
      const tid = typeof u?.toolCallId === 'string' ? u.toolCallId : null;
      if (!tid) return null;
      const tc = tools.get(tid) ?? { toolCallId: tid };
      for (const k of ['kind', 'title', 'rawInput', 'locations', 'content', 'status', 'name'] as const) if (u[k] !== undefined && u[k] !== null) (tc as any)[k] = u[k];
      if (tools.size < 2000 || tools.has(tid)) tools.set(tid, tc);
      return tc;
    };
    const maybeEmitTool = (tc: TrackedToolCall, final: boolean) => {
      if (tc.emitted || (!tc.kind && !final)) return;
      tc.emitted = true;
      const t = acpTool(tc);
      if (t) emit({ kind: 'tool', ...t });
    };

    p.onNotification((method, params) => {
      if (method !== 'session/update') return;
      if (sessionId && params?.sessionId && params.sessionId !== sessionId) return;
      const u = params?.update ?? {};
      if (u.sessionUpdate === 'usage_update') {
        const c = u.cost;
        if (c && c.currency === 'USD' && typeof c.amount === 'number' && Number.isFinite(c.amount)) {
          if (replaying) replayCost = c.amount;
          else { if (firstCost === undefined) firstCost = c.amount; cum = c.amount; }
        }
        return;
      }
      // 会话/load 回放的历史：不显示
      if (replaying) return;
      switch (u.sessionUpdate) {
        case 'agent_message_chunk': {
          const t = textOf(u.content);
          if (!t) return;
          const mid = typeof u.messageId === 'string' ? u.messageId : undefined;
          const newMessage = boundary || (!!mid && !!lastMessageId && mid !== lastMessageId);
          if (newMessage && text && !text.endsWith('\n\n')) emit({ kind: 'text', text: text.endsWith('\n') ? '\n' : '\n\n', delta: true });
          boundary = false;
          if (mid) lastMessageId = mid;
          emit({ kind: 'text', text: t, delta: true });
          return;
        }
        case 'tool_call': {
          boundary = true;
          const tc = track(u);
          if (tc) maybeEmitTool(tc, false);
          return;
        }
        case 'tool_call_update': {
          boundary = true;
          const tc = track(u);
          if (tc) maybeEmitTool(tc, u.status === 'completed' || u.status === 'failed');
          return;
        }
        case 'plan': {
          boundary = true;
          const items = planFromAcp(u);
          if (items) emit({ kind: 'plan', items });
          return;
        }
        case 'config_option_update':
          if (Array.isArray(u.configOptions)) opts = u.configOptions;
          return;
        case 'current_mode_update':
          if (typeof u.currentModeId === 'string') {
            if (legacyModes) legacyModes.currentModeId = u.currentModeId;
            const mo = findOption(opts, 'mode');
            if (mo) mo.currentValue = u.currentModeId;
          }
          return;
        case 'notice':
          if ((u.level === 'warning' || u.level === 'error') && typeof u.message === 'string') warn(clip(redact(u.message, secrets), 300));
          return;
        default:
          return;
      }
    });

    p.onRequest(async (method, params) => {
      if (method !== 'session/request_permission') throw new AcpError(-32601, `AGA does not support ${method}`);
      const cancelled = { outcome: { outcome: 'cancelled' } };
      const select = (optionId: string | null) => (optionId ? { outcome: { outcome: 'selected', optionId } } : cancelled);
      if (stopped) return cancelled;
      const tcIn = params?.toolCall ?? {};
      const tc = track(tcIn) ?? { toolCallId: '', ...tcIn };
      const kind = toolKind(tcIn.kind ?? tc.kind);
      const options: AcpOption[] = Array.isArray(params?.options) ? params.options : [];
      const paths = pathsOf({ ...tc, ...tcIn });
      // 项目的额外文件夹和工作目录一样算“在项目里”
      const inside = paths.length > 0 && paths.every((x) => roots.some((r) => pathInside(r, x)));
      const plan = permissionPlan({ kind, write: o.write, permission: o.permission ?? 'auto', inside });
      if (plan.action === 'reject') return select(pickOption(options, false));
      // 只给了“总是允许”（没有只允许一次的）：AGA 不替用户长期放行，拒绝这一次并提示
      if (!canAllowOnce(options)) {
        if (!warnedNoOnce) { warnedNoOnce = true; warn('acp-no-allow-once'); }
        return select(pickOption(options, false));
      }
      if (plan.action === 'allow') return select(pickOption(options, true));
      if (allowedKinds.has(kind)) return select(pickOption(options, true));
      if (!o.onApproval) return select(pickOption(options, false));
      const detail = approvalDetail({ ...tc, kind });
      // 太长、卡片上放不全：不问，直接拒绝
      if (detail.length > APPROVAL_DETAIL_MAX) { warn('acp-approval-too-long'); return select(pickOption(options, false)); }
      const key = ++permSeq;
      return new Promise((resolve) => {
        perms.set(key, resolve);
        const title = typeof tc.title === 'string' ? revealHidden(tc.title.slice(0, 200)) : undefined;
        o.onApproval!({ kind: plan.approval, detail, ...(title && title !== detail ? { title } : {}), scope: 'step' }).then((d: ApprovalDecision) => {
          if (!perms.has(key)) return;
          perms.delete(key);
          if (d === 'acceptForSession') allowedKinds.add(kind);
          resolve(select(pickOption(options, d !== 'decline')));
        }, () => {
          if (!perms.has(key)) return;
          perms.delete(key);
          resolve(select(pickOption(options, false)));
        });
      });
    });

    /** 请求；停下时不再等 */
    const call = <T = any>(method: string, params: object, timeoutMs?: number) =>
      Promise.race([p.request<T>(method, params, timeoutMs), stopGate.then((): never => { throw new Error('stopped'); })]);

    const failed = async (e: any, stage: 'init' | 'session' | 'prompt'): Promise<Awaited<RunHandle['done']>> => {
      if (stopped || e?.message === 'stopped') return { ok: false, error: 'stopped', text };
      if (e instanceof AcpError && e.message === 'acp-protocol') return { ok: false, error: 'acp-protocol', text, acpFallback: true };
      if (e?.message === 'timeout') return { ok: false, error: stage === 'init' ? 'acp-init-timeout' : 'acp-timeout', text, ...(stage === 'init' ? { acpFallback: true } : {}) };
      if (e?.message === 'exited' || e?.message === 'not-found') {
        const ex = await p.exited;
        const tail = p.stderrTail().trim().split('\n').slice(-3).join('\n');
        const error = ex.error === 'not-found' ? 'missing' : tail || ex.error || `exit ${ex.code ?? ex.signal}`;
        return { ok: false, error, text, loggedOut: LOGGED_OUT_RE.test(p.stderrTail()), ...(stage === 'init' ? { acpFallback: true } : {}) };
      }
      const msg = clip(redact(String(e?.message ?? e), secrets), 400);
      const loggedOut = isAuthError(e) || LOGGED_OUT_RE.test(msg);
      return { ok: false, error: msg, text, loggedOut, ...(stage === 'init' && !loggedOut ? { acpFallback: true } : {}) };
    };

    /** 握手成功过（确实是 ACP agent）：收尾时才可以关标准输入让它自己退出 */
    let handshook = false;
    try {
      // ---- 握手
      let init: AcpInit;
      try {
        init = await Promise.race([
          acpInitialize(p, { terminalAuth: false, timeoutMs: o.env ? ACP_LIMITS.initEnv : ACP_LIMITS.init }),
          stopGate.then((): never => { throw new Error('stopped'); }),
        ]);
      } catch (e) { return await failed(e, 'init'); }
      handshook = true;
      caps = init.caps;
      if (stopped) return { ok: false, error: 'stopped', text };

      // ---- 会话：续接（不回放）> 载入（回放，忽略）> 新开
      let result: any = null;
      let how: 'resume' | 'load' | 'new' = 'new';
      let instructionsSent = false;
      const resumeId = o.resume && !o.fork ? o.resume : undefined;
      // 项目的额外文件夹：agent 报了 additionalDirectories 才带（没报的靠启动参数、说明）
      const dirs = caps.additionalDirectories && o.addDirs?.length ? { additionalDirectories: o.addDirs } : {};
      try {
        if (resumeId && (caps.resume || caps.loadSession)) {
          try {
            if (caps.resume) {
              result = await call('session/resume', { sessionId: resumeId, cwd: agentCwd, ...dirs, mcpServers: [] }, ACP_LIMITS.session);
              how = 'resume';
            } else {
              replaying = true;
              result = await call('session/load', { sessionId: resumeId, cwd: agentCwd, ...dirs, mcpServers: [] }, ACP_LIMITS.session);
              how = 'load';
            }
            sessionId = resumeId;
          } catch (e: any) {
            if (stopped || e?.message === 'stopped' || e?.message === 'exited' || isAuthError(e)) throw e;
            warn('acp-session-new');
          } finally { replaying = false; }
        } else if (resumeId) warn('acp-session-new');
        if (!sessionId) {
          const sp = o.instructions && caps.systemPrompt ? { mode: 'append', content: [{ type: 'text', text: o.instructions }] } : undefined;
          try {
            result = await call('session/new', { cwd: agentCwd, ...dirs, mcpServers: [], ...(sp ? { systemPrompt: sp } : {}) }, ACP_LIMITS.session);
            instructionsSent = !!sp;
          } catch (e: any) {
            if (!(sp && e instanceof AcpError && e.code === -32602)) throw e;
            // 不接受这样的系统提示：不带它再开一次，说明放在任务前面
            result = await call('session/new', { cwd: agentCwd, ...dirs, mcpServers: [] }, ACP_LIMITS.session);
          }
          if (typeof result?.sessionId !== 'string' || !result.sessionId) throw new AcpError(-32603, 'acp-no-session');
          sessionId = result.sessionId as string;
        }
      } catch (e) { return await failed(e, 'session'); }
      const resumable = caps.resume || caps.loadSession;
      o.onEvent({ kind: 'session', id: sessionId!, ...(resumable ? {} : { resumable: false }) });
      if (stopped) return { ok: false, error: 'stopped', text, ...(resumable ? { session: sessionId } : {}) };

      // ---- 模型、推理强度、模式
      opts = configOptionsOf(result);
      legacyModes = result?.modes && typeof result.modes === 'object' ? { ...result.modes } : null;
      const legacyModels = result?.models && typeof result.models === 'object' ? result.models : null;
      const setOption = async (category: string, configId: string, value: string) => {
        try {
          const r = await call('session/set_config_option', { sessionId, configId, value }, ACP_LIMITS.config);
          if (Array.isArray(r?.configOptions)) opts = r.configOptions;
          else { const op = opts.find((x) => x?.id === configId); if (op) op.currentValue = value; }
        } catch (e: any) {
          if (stopped || e?.message === 'stopped' || e?.message === 'exited') throw e;
          warn(`acp-config:${category}`);
        }
      };
      try {
        if (o.model) {
          const mo = findOption(opts, 'model');
          const listed = optionValues(mo).map((v) => v.value);
          const legacy: string[] = Array.isArray(legacyModels?.availableModels) ? legacyModels.availableModels.map((m: any) => m?.modelId).filter((x: unknown) => typeof x === 'string') : [];
          if (mo && listed.includes(o.model)) { if (mo.currentValue !== o.model) await setOption('model', mo.id, o.model); }
          else if (legacy.includes(o.model)) {
            if (legacyModels.currentModelId !== o.model) {
              try { await call('session/set_model', { sessionId, modelId: o.model }, ACP_LIMITS.config); }
              catch (e: any) { if (stopped || e?.message === 'stopped' || e?.message === 'exited') throw e; warn('acp-config:model'); }
            }
          } else warn(`model-unavailable:${o.model}`);
        }
        if (o.effort) {
          // 换模型后强度的选项可能变了：用 set_config_option 回复里的
          const th = findOption(opts, 'thought_level');
          if (th && optionValues(th).some((v) => v.value === o.effort) && th.currentValue !== o.effort) await setOption('thought_level', th.id, o.effort);
        }
        const md = modesOf(opts, legacyModes);
        const want = pickMode(md.values, md.current, o.write, a.readModes, a.writeModes);
        if (want) {
          if (md.via === 'option') await setOption('mode', md.configId!, want);
          else {
            try { await call('session/set_mode', { sessionId, modeId: want }, ACP_LIMITS.config); if (legacyModes) legacyModes.currentModeId = want; }
            catch (e: any) { if (stopped || e?.message === 'stopped' || e?.message === 'exited') throw e; warn('acp-config:mode'); }
          }
        }
      } catch (e) { return { ...(await failed(e, 'prompt')), ...(resumable ? { session: sessionId } : {}) }; }

      // ---- 发任务
      const full = !instructionsSent && o.instructions ? `${o.instructions}\n\n---\n\n${prompt}` : prompt;
      const blocks: object[] = [{ type: 'text', text: full }];
      if (o.images?.length && caps.image) {
        for (const img of o.images) {
          try {
            if (statSync(img.local).size > 5 * 1024 * 1024) { warn('acp-image-skipped'); continue; }
            blocks.push({ type: 'image', mimeType: imageMime(img.local), data: readFileSync(img.local).toString('base64') });
          } catch { warn('acp-image-skipped'); }
        }
      }
      if (stopped) return { ok: false, error: 'stopped', text, ...(resumable ? { session: sessionId } : {}) };
      prompting = true;
      let r: any;
      try { r = await call('session/prompt', { sessionId, prompt: blocks }); }
      catch (e) { return { ...(await failed(e, 'prompt')), ...(resumable ? { session: sessionId } : {}), ...costPart() }; }
      // 没报 kind 的工具调用（agent 一直没补上）：结束时按 other 显示
      for (const tc of tools.values()) maybeEmitTool(tc, true);
      const reason = String(r?.stopReason ?? 'end_turn');
      const base = { text, ...(resumable ? { session: sessionId } : {}), ...costPart() };
      if (reason === 'cancelled') return { ok: false, error: stopped ? 'stopped' : 'cancelled', ...base };
      if (reason !== 'end_turn') warn(`acp-stop:${reason.replace(/[^\w-]/g, '').slice(0, 30)}`);
      return { ok: true, ...base };
    } finally {
      // 不关会话（下次续接 / 载入）；关标准输入让它退出，不退就结束。没握上手的直接结束
      shutdown(p, ACP_LIMITS.killGrace, handshook);
    }

    /** 这一步的花费：会话累计的花费减去这一步开始时的（续接的会话用上次记下的，载入时回放里的，新会话从 0 开始） */
    function costPart(): { usage?: RunUsage; costTotal?: number } {
      if (cum === undefined) return {};
      const start = sessionId && sessionId === o.resume && !o.fork ? (o.costBase ?? replayCost ?? firstCost ?? 0) : 0;
      return { usage: { costUsd: Math.max(0, cum - start) }, costTotal: cum };
    }
  })();

  return {
    done,
    stop: () => {
      if (stopped) return;
      stopped = true;
      for (const resolve of perms.values()) resolve({ outcome: { outcome: 'cancelled' } });
      perms.clear();
      const p = peer as AcpPeer | null;
      if (!p) return;
      if (sessionId) p.notify('session/cancel', { sessionId });
      // 发了任务：等 agent 回 cancelled（规范要求它回），最多 cancelGrace；之前的阶段直接停
      if (prompting) { const t = setTimeout(releaseStop, ACP_LIMITS.cancelGrace); t.unref?.(); void done.then(() => clearTimeout(t)); }
      else releaseStop();
    },
  };
}

// ---------- 检查、读模型、登录 ----------

export interface AcpProbe {
  ok: boolean;
  init?: AcpInit;
  auth: 'ok' | 'required' | 'unknown';
  models?: ModelOption[];
  defaultModel?: string;
  defaultEffort?: string;
  effortLabels?: Record<string, string>;
  modes?: { id: string; name: string }[];
  /** not-found / exited / timeout / not-acp / acp-protocol / session-failed */
  error?: string;
  /** 报错的细节（抹掉了密钥） */
  detail?: string;
}

/**
 * 启动 agent、握手；session = true 时再开一个会话（读模型列表、确认登录；不发消息、不调用模型）。
 * agentCwd：交给 agent 的工作目录（WSL 下的 Windows 程序要 Windows 写法），没有时用 s.cwd
 */
export async function acpProbe(s: AcpSpawn & { agentCwd?: string }, o: { session: boolean; timeoutMs?: number; terminalAuth: boolean; tee?: string }): Promise<AcpProbe> {
  let child: ChildProcess;
  try { child = spawnAcp(s); } catch (e: any) { return { ok: false, auth: 'unknown', error: e?.code === 'ENOENT' ? 'not-found' : 'exited', detail: redact(String(e?.message ?? e), s.secrets) }; }
  const p = acpPeer(child, { secrets: s.secrets, tee: o.tee ? engineTee(o.tee) : null, local: !s.projectEnv });
  p.onRequest(async (m) => { throw new AcpError(-32601, `AGA does not support ${m}`); });
  const tail = () => p.stderrTail().trim().split('\n').slice(-3).join('\n').slice(0, 500);
  let handshook = false;
  try {
    let init: AcpInit;
    try {
      init = await acpInitialize(p, { terminalAuth: o.terminalAuth, timeoutMs: o.timeoutMs ?? (s.projectEnv ? ACP_LIMITS.initEnv : ACP_LIMITS.init) });
      handshook = true;
    } catch (e: any) {
      if (e instanceof AcpError && e.message === 'acp-protocol') return { ok: false, auth: 'unknown', error: 'acp-protocol' };
      if (e?.message === 'not-found') return { ok: false, auth: 'unknown', error: 'not-found' };
      if (e?.message === 'exited') {
        const ex = await p.exited;
        if (ex.error === 'not-found') return { ok: false, auth: 'unknown', error: 'not-found' };
        return { ok: false, auth: 'unknown', error: p.sawNoise() && !p.sawJson() ? 'not-acp' : 'exited', detail: tail() || `exit ${ex.code ?? ex.signal}` };
      }
      if (e?.message === 'timeout') return { ok: false, auth: 'unknown', error: p.sawNoise() && !p.sawJson() ? 'not-acp' : 'timeout', ...(tail() ? { detail: tail() } : {}) };
      return { ok: false, auth: isAuthError(e) ? 'required' : 'unknown', error: 'acp-error', detail: clip(redact(String(e?.message ?? e), s.secrets), 300) };
    }
    let auth: AcpProbe['auth'] = 'unknown';
    if (init.caps.authStatus) {
      try {
        const st = await p.request('auth/status', {}, 10_000);
        auth = st?.state === 'authenticated' || st?.state === 'not_required' ? 'ok' : st?.state === 'unauthenticated' ? 'required' : 'unknown';
      } catch { /* 不影响 */ }
    }
    if (!o.session) return { ok: true, init, auth };
    try {
      const r = await p.request('session/new', { cwd: s.agentCwd ?? s.cwd, mcpServers: [] }, ACP_LIMITS.session);
      const m = parseAcpModels(r);
      const md = modesOf(configOptionsOf(r), r?.modes);
      return {
        ok: true, init, auth: 'ok', ...m,
        ...(md.list.length ? { modes: md.list.slice(0, 30).map((x) => ({ id: clip(x.id, 60), name: clip(x.name, 60) })) } : {}),
      };
    } catch (e: any) {
      if (isAuthError(e)) return { ok: true, init, auth: 'required' };
      if (e?.message === 'exited' || e?.message === 'timeout') return { ok: false, init, auth, error: e.message === 'timeout' ? 'timeout' : 'exited', ...(tail() ? { detail: tail() } : {}) };
      return { ok: false, init, auth, error: 'session-failed', detail: clip(redact(String(e?.message ?? e), s.secrets), 300) };
    }
  } finally {
    shutdown(p, 1500, handshook);
  }
}

/** 用 agent 自己的登录方式（type agent）登录：只在用户点了按钮时调用。可能会打开浏览器，最多等 timeoutMs */
export async function acpAuthenticate(s: AcpSpawn, methodId: string, timeoutMs = 5 * 60_000): Promise<void> {
  const child = spawnAcp(s);
  const p = acpPeer(child, { secrets: s.secrets, local: !s.projectEnv });
  let handshook = false;
  try {
    await acpInitialize(p, { terminalAuth: false });
    handshook = true;
    await p.request('authenticate', { methodId }, timeoutMs);
  } catch (e: any) {
    if (e instanceof AcpError) throw new Error(clip(redact(e.message, s.secrets), 300));
    throw new Error(e?.message === 'exited' ? (p.stderrTail().trim().split('\n').slice(-2).join('\n') || 'exited').slice(0, 300) : String(e?.message ?? e));
  } finally {
    shutdown(p, 1500, handshook);
  }
}

/** 读模型列表 / 检查时在哪个目录启动 agent：AGA 数据目录下的 acp-probe（有的 agent 会存下会话，存在这里不弄脏用户的项目） */
export function probeDir(dataDir: string): string {
  const d = join(dataDir, 'acp-probe');
  try { mkdirSync(d, { recursive: true }); } catch { /* 建不了：agent 自己会报错 */ }
  return d;
}

/** 交给 agent 的目录写法（WSL 下的 Windows 程序要 Windows 路径） */
export function agentDirFor(exe: string, dir: string): string {
  const l = agentLaunch(exe);
  return windowsProgramUnderWsl(l.cmd) ? toAgentPath(dir) : dir;
}
