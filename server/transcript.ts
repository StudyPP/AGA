// agent 地图里子 agent 的“完整记录”：从 agent 自己写在磁盘上的会话记录里读出来，整理成简短的几种条目。
// - Claude Code：<数据目录>/projects/<项目目录名>/<会话>/subagents/(workflows/<runId>/)?agent-<agentId>.jsonl
// - Codex：<数据目录>/sessions/<年>/<月>/<日>/rollout-<时间>-<线程>(_<分页>)?.jsonl(.zst)
// - Antigravity：<数据目录>/brain/<子 agent 的会话>/.system_generated/logs/transcript.jsonl（数据目录是 ~/.gemini/antigravity-cli，
//   agy 报告的 log_uri 指到旁边的 antigravity / antigravity-ide 时用那个）
// 路径只在这里用 m.trace 和格式检查过的编号拼出来，读之前确认真实路径（解开链接后）还在数据目录的 projects / sessions / brain 下面。
// 只读文件结尾的一段（最多 2MB），只留几个字段，返回的内容不超过 256KB。WSL / SSH 里的记录用一段固定的 shell 脚本读。
import { closeSync, createReadStream, openSync, readdirSync, readSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';
import { Writable, type Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import * as zlib from 'node:zlib';
import type { AgentTranscript, ProjectEnv, TranscriptEntry, TranscriptMissing } from '../shared/types.ts';
import { AG_CONVERSATION, agChildSummary, agRecords, agToolDetail, type AgChildSummary } from './agNodes.ts';
import { q, sshRun } from './ssh.ts';
import { wslBash } from './wsl.ts';

export const TRANSCRIPT_LIMITS = {
  /** 最多读文件结尾这么多字节 */
  bytes: 2 * 1024 * 1024,
  /** Codex 记录的第一行（会话信息）最多读这么多 */
  head: 1024 * 1024,
  /** 返回的内容（JSON）最多这么大 */
  response: 256 * 1024,
  /** 默认条数、最多条数 */
  entries: 200,
  maxEntries: 500,
  /** 每条文字最多这么长；工具结果短一些 */
  text: 4000,
  result: 1500,
  /** WSL / SSH 那边没有 zstd 时，压缩的记录不超过这么大就整个传过来在这边解（base64 后不超过 wslBash 的输出上限） */
  rawZstd: 4 * 1024 * 1024,
  /** 找项目目录、工作流目录、Codex 日期目录时最多看这么多个 */
  scanDirs: 2000,
} as const;

/** 拼进路径的编号的格式 */
export const TRANSCRIPT_IDS = {
  session: /^[0-9a-f-]{8,64}$/,
  agentId: /^[\w-]{1,64}$/,
  runId: /^wf_[\w-]{1,64}$/,
  threadId: /^[0-9a-f-]{36}$/,
  conversationId: AG_CONVERSATION,
} as const;

/** 节点在引擎里的编号（AgentNodeDetail.ref 里的几项）；file 只有 Antigravity 用（它报告的 log_uri，只用来对位置） */
export interface TranscriptRef { agentId?: string; runId?: string; threadId?: string; conversationId?: string; file?: string }

export type TranscriptSource = AgentTranscript['source'];

/** Claude Code 的项目目录名：路径里不是字母数字的都换成 -（C:\Users\me\app → C--Users-me-app） */
export const claudeProjectKey = (cwd: string) => cwd.replace(/[^A-Za-z0-9]/g, '-');

/** Claude Code 的目录名超过这么长时截短、加哈希（找不到时扫一遍 projects/*） */
const CLAUDE_KEY_MAX = 200;

// ---------- 整理条目 ----------

const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
const short = (v: unknown, n = 160) => clip(typeof v === 'string' ? v : JSON.stringify(v ?? ''), n);
const when = (v: unknown) => {
  const t = typeof v === 'string' ? Date.parse(v) : NaN;
  return Number.isFinite(t) ? { at: t } : {};
};

/** 一段内容里的文字（字符串，或一组块里的 text / input_text / output_text；图片记成 [image]） */
function blocksText(c: unknown): string {
  if (typeof c === 'string') return c;
  if (!Array.isArray(c)) return '';
  return c.map((b: any) => {
    if (typeof b === 'string') return b;
    if (typeof b?.text === 'string' && /text$/.test(String(b.type ?? 'text'))) return b.text;
    if (b?.type === 'image' || b?.type === 'input_image') return '[image]';
    return '';
  }).filter(Boolean).join('\n\n');
}

/** Claude Code 工具调用的参数摘要（和步骤里的工具记录一样取法） */
const claudeDetail = (i: any) => short(i?.command ?? i?.file_path ?? i?.path ?? i?.pattern ?? i?.url ?? i?.description ?? i ?? '');

/** Claude Code 的会话记录（.jsonl 的若干行）→ 条目。只认 user / assistant / system，别的记录（请求、附件、快照…）跳过 */
export function claudeEntries(lines: string[]): TranscriptEntry[] {
  const out: TranscriptEntry[] = [];
  const names = new Map<string, string>();
  for (const line of lines) {
    let j: any;
    try { j = JSON.parse(line); } catch { continue; }
    if (!j || typeof j !== 'object') continue;
    const at = when(j.timestamp);
    if (j.type === 'assistant') {
      for (const b of Array.isArray(j.message?.content) ? j.message.content : []) {
        if (b?.type === 'text' && str(b.text)?.trim()) out.push({ role: 'assistant', text: b.text, ...at });
        else if (b?.type === 'tool_use' && str(b.name)) {
          if (str(b.id)) names.set(b.id, b.name);
          out.push({ role: 'tool', tool: { name: b.name, detail: claudeDetail(b.input) }, ...at });
        }
        // thinking 不留
      }
    } else if (j.type === 'user') {
      // isMeta：Claude Code 自己插进去的提示（不是谁说的话）
      if (j.isMeta === true) continue;
      const c = j.message?.content;
      if (typeof c === 'string') {
        if (c.trim()) out.push({ role: 'user', text: c, ...at });
        continue;
      }
      for (const b of Array.isArray(c) ? c : []) {
        if (b?.type === 'tool_result') {
          const name = names.get(str(b.tool_use_id) ?? '');
          out.push({ role: 'result', text: blocksText(b.content), ...(name ? { tool: { name, detail: '' } } : {}), ...(b.is_error === true ? { error: true } : {}), ...at });
        } else if (b?.type === 'text' && str(b.text)?.trim()) out.push({ role: 'user', text: b.text, ...at });
        else if (b?.type === 'image') out.push({ role: 'user', text: '[image]', ...at });
      }
    } else if (j.type === 'system') {
      const text = str(j.content)?.trim() || str(j.subtype);
      if (text) out.push({ role: 'system', text, ...(j.level === 'error' ? { error: true } : {}), ...at });
    }
  }
  return out;
}

/** Codex 函数调用的参数（JSON 字符串）摘要：命令、路径、查询，否则整个参数 */
function codexArgs(a: unknown): string {
  let v: any = a;
  if (typeof a === 'string') { try { v = JSON.parse(a); } catch { return short(a); } }
  const cmd = v?.cmd ?? v?.command;
  if (Array.isArray(cmd)) return short(cmd.join(' '));
  return short(cmd ?? v?.path ?? v?.file_path ?? v?.query ?? v?.url ?? v ?? '');
}

/** apply_patch 之类自定义工具的输入：补丁里改的文件，否则第一行 */
function customInput(name: string, input: unknown): string {
  const s = typeof input === 'string' ? input : JSON.stringify(input ?? '');
  const files = [...s.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map((m) => m[1].trim());
  if (files.length) return short(files.join(', '));
  return short(/patch/i.test(name) ? '' : s.split('\n')[0]);
}

/**
 * Codex 的会话记录 → 条目。meta 是第一行（session_meta）的内容：
 * 分出来的子 agent 的记录先抄了一遍上级的历史（序号小于 subagent_history_start_ordinal 的），这些不算；
 * 带线程编号的记录只留这个线程的。
 * 不少记录里这个序号等于记录的条数（子 agent 自己做的事都在它前面，上级的历史压缩成了一条 compacted 或者根本没有）：
 * 读到的记录里没有一条到了这个序号、也没有上级的 session_meta 时，不按它过滤
 */
export function codexEntries(lines: string[], threadId: string, meta?: any): TranscriptEntry[] {
  const out: TranscriptEntry[] = [];
  const names = new Map<string, string>();
  const recs: any[] = [];
  for (const line of lines) {
    try { recs.push(JSON.parse(line)); } catch { /* 半行、坏行跳过 */ }
  }
  let start: number | undefined = meta && meta.id === threadId && typeof meta.subagent_history_start_ordinal === 'number' ? meta.subagent_history_start_ordinal : undefined;
  if (start != null) {
    const s = start;
    const crossed = recs.some((r) => typeof r?.ordinal === 'number' && r.ordinal >= s);
    const replayed = recs.some((r) => r?.type === 'session_meta' && typeof r.payload?.id === 'string' && r.payload.id !== threadId);
    if (!crossed && !replayed) start = undefined;
  }
  // 子 agent 自己的路径（/root/agent-1）：agent 之间的消息按它分是谁说的
  const me = str(meta?.source?.subagent?.thread_spawn?.agent_path);
  for (const r of recs) {
    const p = r?.payload;
    if (!p || typeof p !== 'object' || r.type === 'session_meta') continue;
    if (start != null && typeof r.ordinal === 'number' && r.ordinal < start) continue;
    const tid = p.thread_id ?? p.threadId;
    if (typeof tid === 'string' && tid !== threadId) continue;
    const at = when(r.timestamp);
    if (r.type === 'response_item') {
      switch (p.type) {
        case 'message': {
          const text = blocksText(p.content);
          // developer / system 是给模型的设定，不算对话
          if ((p.role === 'user' || p.role === 'assistant') && text.trim()) out.push({ role: p.role, text, ...at });
          break;
        }
        case 'agent_message': {
          const text = blocksText(p.content);
          if (text.trim()) out.push({ role: me && p.author === me ? 'assistant' : 'user', text, ...at });
          break;
        }
        case 'function_call': case 'custom_tool_call': {
          const name = str(p.name) ?? 'tool';
          if (str(p.call_id)) names.set(p.call_id, name);
          out.push({ role: 'tool', tool: { name, detail: p.type === 'function_call' ? codexArgs(p.arguments) : customInput(name, p.input) }, ...at });
          break;
        }
        case 'web_search_call':
          out.push({ role: 'tool', tool: { name: 'web_search', detail: short(p.action?.query ?? '') }, ...at });
          break;
        case 'function_call_output': case 'custom_tool_call_output': {
          const name = names.get(str(p.call_id) ?? '');
          const o = p.output;
          const text = typeof o === 'string' ? o : Array.isArray(o) ? blocksText(o) : typeof o?.content === 'string' ? o.content : '';
          out.push({ role: 'result', text, ...(name ? { tool: { name, detail: '' } } : {}), ...(o?.success === false ? { error: true } : {}), ...at });
          break;
        }
        case 'compaction':
          out.push({ role: 'system', text: 'compacted', ...at });
          break;
        // reasoning（加密的）等不留
      }
    } else if (r.type === 'event_msg') {
      if (p.type === 'turn_aborted') out.push({ role: 'system', text: `turn_aborted${str(p.reason) ? `: ${p.reason}` : ''}`, ...at });
      else if (p.type === 'error' && str(p.message)) out.push({ role: 'system', text: p.message, error: true, ...at });
    } else if (r.type === 'compacted') {
      out.push({ role: 'system', text: 'compacted', ...at });
    }
  }
  return out;
}

/**
 * Antigravity 子 agent 的记录 → 条目：SYSTEM → system，USER_EXPLICIT → user，模型回复（PLANNER_RESPONSE）的文字 → assistant、
 * 它的 tool_calls → tool；后面的 GENERIC 按顺序是那几个工具的结果（ERROR / CANCELED 算失败）。思考（thinking）不留
 */
export function antigravityEntries(lines: string[]): TranscriptEntry[] {
  const out: TranscriptEntry[] = [];
  let pending: string[] = [];
  for (const r of agRecords(lines)) {
    const at = when(r.created_at);
    const content = str(r.content);
    const status = str(r.status) ?? '';
    if (r.source === 'SYSTEM') {
      // 系统消息没有内容时不留；别的（CHECKPOINT 等）至少记个名字
      const text = content?.trim() ? content : r.type !== 'SYSTEM_MESSAGE' ? str(r.type)?.toLowerCase() : undefined;
      if (text) out.push({ role: 'system', text, ...at });
    } else if (r.source === 'USER_EXPLICIT' || r.source === 'USER') {
      if (content?.trim()) out.push({ role: 'user', text: content, ...at });
    } else if (r.source === 'MODEL' && r.type === 'PLANNER_RESPONSE') {
      if (content?.trim()) out.push({ role: 'assistant', text: content, ...at });
      pending = [];
      for (const c of Array.isArray(r.tool_calls) ? r.tool_calls : []) {
        if (!str(c?.name)) continue;
        pending.push(c.name);
        out.push({ role: 'tool', tool: { name: c.name, detail: agToolDetail(c.args) }, ...at });
      }
      if (status === 'ERROR' || status === 'CANCELED') out.push({ role: 'system', text: str(r.error) ?? status.toLowerCase(), error: true, ...at });
    } else if (r.source === 'MODEL') {
      const name = pending.shift();
      const failed = status === 'ERROR' || status === 'CANCELED';
      const text = (failed ? str(r.error) ?? content ?? status.toLowerCase() : content) ?? '';
      if (!text && !name) continue;
      out.push({ role: 'result', text, ...(name ? { tool: { name, detail: '' } } : {}), ...(failed ? { error: true } : {}), ...at });
    }
  }
  return out;
}

/** 条数、每条长度、总大小都限住；留最新的。返回是不是截掉了东西。大小按 UTF-8 字节算（中文一个字 3 字节） */
export function boundEntries(list: TranscriptEntry[], limit: number, maxJson: number = TRANSCRIPT_LIMITS.response - 1024): { entries: TranscriptEntry[]; cut: boolean } {
  let cut = list.length > limit;
  const kept: TranscriptEntry[] = [];
  let size = 2;
  for (let i = list.length - 1; i >= 0 && kept.length < limit; i--) {
    const e = list[i];
    const max = e.role === 'result' ? TRANSCRIPT_LIMITS.result : TRANSCRIPT_LIMITS.text;
    const x: TranscriptEntry = { ...e };
    if (x.text != null && x.text.length > max) { x.text = clip(x.text, max); cut = true; }
    const n = Buffer.byteLength(JSON.stringify(x)) + 1;
    if (size + n > maxJson) { cut = true; break; }
    size += n;
    kept.push(x);
  }
  if (kept.length < list.length) cut = true;
  return { entries: kept.reverse(), cut };
}

// ---------- 找文件 ----------

const isFile = (p: string) => { try { return statSync(p).isFile(); } catch { return false; } };
const isDir = (p: string) => { try { return statSync(p).isDirectory(); } catch { return false; } };
const list = (p: string) => { try { return readdirSync(p); } catch { return []; } };

/** 编号的格式都对；不对时是哪一个 */
export function checkIds(source: TranscriptSource, session: string | undefined, ref: TranscriptRef): TranscriptMissing | null {
  if (source === 'antigravity') {
    if (!ref.conversationId) return 'no-ref';
    return TRANSCRIPT_IDS.conversationId.test(ref.conversationId) ? null : 'bad-id';
  }
  if (source === 'claude') {
    if (!ref.agentId) return 'no-ref';
    if (!session) return 'no-session';
    if (!TRANSCRIPT_IDS.session.test(session) || !TRANSCRIPT_IDS.agentId.test(ref.agentId)) return 'bad-id';
    return null;
  }
  if (!ref.threadId) return 'no-ref';
  return TRANSCRIPT_IDS.threadId.test(ref.threadId) ? null : 'bad-id';
}

/** Claude Code 子 agent 的记录文件在数据目录 projects 下的相对路径（按顺序试）；workflows/* 是不知道 runId 时 */
export function claudeRelPaths(dir: string, session: string, ref: TranscriptRef): string[] {
  const sub = `${dir}/${session}/subagents`;
  return [
    ...(ref.runId ? [`${sub}/workflows/${ref.runId}/agent-${ref.agentId}.jsonl`] : []),
    `${sub}/agent-${ref.agentId}.jsonl`,
    `${sub}/workflows/*/agent-${ref.agentId}.jsonl`,
  ];
}

/** 本机：Claude Code 子 agent 的记录文件；找不到为 null */
export function findClaudeFile(root: string, cwd: string, session: string, ref: TranscriptRef): string | null {
  const key = claudeProjectKey(cwd);
  const tryDir = (dir: string): string | null => {
    for (const rel of claudeRelPaths(dir, session, ref)) {
      if (!rel.includes('*')) {
        const p = join(root, ...rel.split('/'));
        if (isFile(p)) return p;
        continue;
      }
      // 工作流目录里找（最多看 scanDirs 个）
      const wf = join(root, dir, session, 'subagents', 'workflows');
      for (const d of list(wf).slice(0, TRANSCRIPT_LIMITS.scanDirs)) {
        const p = join(wf, d, `agent-${ref.agentId}.jsonl`);
        if (isFile(p)) return p;
      }
    }
    return null;
  };
  if (isDir(join(root, key, session))) return tryDir(key);
  // 目录名太长时被截短加了哈希（或者项目路径的写法和运行时不一样）：扫一遍 projects/*/<会话>，开头一样的先看
  const prefix = key.slice(0, CLAUDE_KEY_MAX);
  const dirs = list(root).slice(0, TRANSCRIPT_LIMITS.scanDirs).sort((a, b) => Number(!a.startsWith(prefix)) - Number(!b.startsWith(prefix)));
  for (const d of dirs) {
    if (!isDir(join(root, d, session)) && !isFile(join(root, d, `${session}.jsonl`))) continue;
    const f = tryDir(d);
    if (f) return f;
  }
  return null;
}

/** Codex 线程的记录文件名：rollout-<时间>-<线程>(_<分页>).jsonl(.zst) */
const rolloutRe = (threadId: string) => new RegExp(`^rollout-.+-${threadId}(?:_[\\w-]+)?\\.jsonl(?:\\.zst)?$`);

/** 本机：Codex 线程的记录文件（有几页时取最新一页，pages = 一共几页）；找不到为 null */
export function findCodexFile(root: string, threadId: string, near?: number): { file: string; pages: number } | null {
  const re = rolloutRe(threadId);
  const pick = (dirs: string[]) => {
    const hits = dirs.flatMap((d) => list(join(root, d)).filter((n) => re.test(n)).map((n) => ({ d, n })));
    if (!hits.length) return null;
    // 文件名里有时间：排在最后的是最新的一页
    hits.sort((a, b) => (a.n < b.n ? -1 : a.n > b.n ? 1 : 0));
    const last = hits[hits.length - 1];
    return { file: join(root, ...last.d.split('/'), last.n), pages: hits.length };
  };
  const day = (t: number, utc: boolean) => {
    const d = new Date(t);
    const [y, m, dd] = utc ? [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()] : [d.getFullYear(), d.getMonth() + 1, d.getDate()];
    return `${y}/${String(m).padStart(2, '0')}/${String(dd).padStart(2, '0')}`;
  };
  if (near != null && Number.isFinite(near)) {
    // 节点开始的那天（本地和 UTC 各算一次）和前后一天
    const days = [...new Set([-1, 0, 1].flatMap((k) => [day(near + k * 86400000, false), day(near + k * 86400000, true)]))];
    const hit = pick(days.filter((d) => isDir(join(root, d))));
    if (hit) return hit;
  }
  // 整个扫一遍（新的日期先看，最多 scanDirs 个目录）
  const days: string[] = [];
  outer: for (const y of list(root).filter((n) => /^\d{4}$/.test(n)).sort().reverse()) {
    for (const m of list(join(root, y)).filter((n) => /^\d{2}$/.test(n)).sort().reverse()) {
      for (const d of list(join(root, y, m)).filter((n) => /^\d{2}$/.test(n)).sort().reverse()) {
        days.push(`${y}/${m}/${d}`);
        if (days.length >= TRANSCRIPT_LIMITS.scanDirs) break outer;
      }
    }
  }
  return pick(days);
}

/** Windows 的盘（/mnt/c 这样的 drvfs，或者 Windows 上）不分大小写 */
export const caseless = (p: string, plat: NodeJS.Platform = process.platform) => plat === 'win32' || /^\/mnt\/[a-z](\/|$)/i.test(p);

/** 解开链接后的真实路径在 root 下面时返回它，否则 null */
export function confined(file: string, root: string): string | null {
  let rf: string, rr: string;
  try { rf = realpathSync(file); rr = realpathSync(root); } catch { return null; }
  const base = rr.endsWith(sep) ? rr : rr + sep;
  const norm = (s: string) => (caseless(rr) ? s.toLowerCase() : s);
  return norm(rf).startsWith(norm(base)) ? rf : null;
}

// ---------- Antigravity 的记录在哪 ----------

/** ~/.gemini 下 Antigravity 的数据目录：命令行（agy）、桌面版、IDE */
export const AG_DIRS = ['antigravity-cli', 'antigravity', 'antigravity-ide'] as const;

/** 子 agent 的记录文件相对 brain/ 的路径 */
export const agLogRel = (id: string) => `${id}/.system_generated/logs/transcript.jsonl`;

/**
 * agy 报告的 log_uri（file:///C:/Users/…、file:///home/…、file://wsl.localhost/<发行版>/…）是不是这个子 agent 在
 * .gemini/<Antigravity 的数据目录>/brain/<会话>/.system_generated/logs/transcript.jsonl：是的话返回那个数据目录名，否则 null。
 * 没有 log_uri（子 agent 还没结束）时是命令行的目录。
 * 只用来核对和选目录：真正读的路径由 AGA 算出来的数据目录和检查过格式的会话编号拼出来，不照着 URI 里的盘符、用户目录去读
 */
export function agLogDir(uri: string | undefined, id: string): string | null {
  if (uri == null || uri === '') return AG_DIRS[0];
  if (typeof uri !== 'string' || uri.length > 600 || !/^file:\/\//i.test(uri)) return null;
  let p: string;
  try { p = decodeURIComponent(uri.slice('file://'.length)); } catch { return null; }
  p = p.replace(/\\/g, '/');
  if (p.includes('\0') || p.split('/').some((x) => x === '.' || x === '..')) return null;
  const m = /\/\.gemini\/(antigravity(?:-cli|-ide)?)\/brain\/([^/]+)\/\.system_generated\/logs\/transcript\.jsonl$/i.exec(p);
  if (!m || m[2].toLowerCase() !== id) return null;
  return m[1].toLowerCase();
}

/**
 * 本机：Antigravity 子 agent 的记录文件。home 是 Antigravity 的数据目录（m.trace.home，~/.gemini/antigravity-cli）；
 * log_uri 指到旁边的数据目录（antigravity 等）时在那里找。解开链接后必须还是 <brain>/<会话>/.system_generated/logs/transcript.jsonl
 * （链接到 brain 外面、brain 里别的会话或别的文件都不读）
 */
export function agLogFile(home: string, id: string, uri?: string): { file: string } | { missing: TranscriptMissing } {
  if (!TRANSCRIPT_IDS.conversationId.test(id)) return { missing: 'bad-id' };
  const dir = agLogDir(uri, id);
  if (!dir) return { missing: 'outside' };
  // 标准位置（.gemini/<数据目录>）才换到旁边的目录；别的（自定义、测试）只看它自己的 brain/
  const base = (AG_DIRS as readonly string[]).includes(basename(home).toLowerCase()) ? join(dirname(home), dir) : home;
  const root = join(base, 'brain');
  const rel = agLogRel(id);
  const file = join(root, ...rel.split('/'));
  if (!isFile(file)) return { missing: 'not-found' };
  const real = confined(file, root);
  if (!real) return { missing: 'outside' };
  let rr: string;
  try { rr = realpathSync(root); } catch { return { missing: 'not-found' }; }
  const norm = (x: string) => (caseless(rr) ? x.toLowerCase() : x);
  if (norm(relative(rr, real).split(sep).join('/')) !== norm(rel)) return { missing: 'outside' };
  return { file: real };
}

// ---------- 读文件 ----------

const Z = zlib as any;
/** 这个 Node 能不能解 zstd（Electron 里的 Node 24 能；开发时的 Node 20 不能） */
export let zstdAvailable = () => typeof Z.zstdDecompressSync === 'function';
/** 测试用：假装解不开 */
export function setZstdAvailable(f: (() => boolean) | null) { zstdAvailable = f ?? (() => typeof Z.zstdDecompressSync === 'function'); }

/** 读到的内容：head = 第一行（要的时候），text = 结尾的一段（去掉了被截断的第一行），cut = 前面还有 */
export interface TailRead { head?: string; text: string; cut: boolean }

/** 一段字节里的第一行（没有换行时整段都不算） */
const firstLine = (b: Buffer) => { const i = b.indexOf(10); return i < 0 ? undefined : b.subarray(0, i).toString('utf8'); };

/** 从结尾的一段里去掉第一行（它多半只有后半截） */
function dropFirst(b: Buffer): string {
  const i = b.indexOf(10);
  return i < 0 ? '' : b.subarray(i + 1).toString('utf8');
}

/** 本机读未压缩的文件：结尾 maxBytes 字节；head 时再读第一行 */
export function readTailLocal(path: string, maxBytes: number, head = false): TailRead {
  const fd = openSync(path, 'r');
  try {
    const size = statSync(path).size;
    const start = Math.max(0, size - maxBytes);
    const buf = Buffer.alloc(size - start);
    let got = 0;
    while (got < buf.length) {
      const n = readSync(fd, buf, got, buf.length - got, start + got);
      if (n <= 0) break;
      got += n;
    }
    const tail = buf.subarray(0, got);
    if (start === 0) return { ...(head ? { head: firstLine(tail) } : {}), text: tail.toString('utf8'), cut: false };
    let h: string | undefined;
    if (head) {
      const hb = Buffer.alloc(Math.min(TRANSCRIPT_LIMITS.head, size));
      const n = readSync(fd, hb, 0, hb.length, 0);
      h = firstLine(hb.subarray(0, n));
    }
    return { ...(h != null ? { head: h } : {}), text: dropFirst(tail), cut: true };
  } finally {
    closeSync(fd);
  }
}

/**
 * 文件经过解压流一块块交给 take。用 pipeline：解压出错（文件截断、坏了、还在写）时读文件的流也关掉，
 * 不留着打开的文件（Windows 上还会锁住文件，Codex 改不了、删不了）
 */
export async function decodeFile(path: string, decoder: Transform, take: (c: Buffer) => void): Promise<void> {
  await pipeline(createReadStream(path), decoder, new Writable({ write(c: Buffer, _e, cb) { take(c); cb(); } }));
}

/** 解出来的内容一块块收下：边收边丢，只留开头一行（head 时）和结尾 maxBytes 字节 */
function tailCollector(maxBytes: number, head: boolean) {
  const chunks: Buffer[] = [];
  let kept = 0;
  let total = 0;
  let headBuf: Buffer | null = head ? Buffer.alloc(0) : null;
  let headLine: string | undefined;
  const take = (c: Buffer) => {
    total += c.length;
    if (headBuf && headLine === undefined) {
      if (headBuf.length < TRANSCRIPT_LIMITS.head) headBuf = Buffer.concat([headBuf, c.subarray(0, TRANSCRIPT_LIMITS.head - headBuf.length)]);
      const l = firstLine(headBuf);
      if (l !== undefined) headLine = l;
      if (l !== undefined || headBuf.length >= TRANSCRIPT_LIMITS.head) headBuf = null;
    }
    chunks.push(c);
    kept += c.length;
    // 多留一个字节：知道前面还有没有
    while (chunks.length > 1 && kept - chunks[0].length > maxBytes) kept -= chunks.shift()!.length;
  };
  const done = (): TailRead => {
    let all = Buffer.concat(chunks);
    const cut = total > maxBytes;
    if (all.length > maxBytes) all = all.subarray(all.length - maxBytes);
    return { ...(headLine !== undefined ? { head: headLine } : {}), text: cut ? dropFirst(all) : all.toString('utf8'), cut };
  };
  return { take, done };
}

/** 同步解 zstd 时最多解出这么多 */
const ZSTD_SYNC_MAX = 64 * 1024 * 1024;

/** 一整段 zstd 压缩的字节（WSL / SSH 那边没有 zstd 时整个传过来的）→ 读到的内容 */
export function readZstdBuffer(raw: Buffer, maxBytes: number, head = false): TailRead {
  const c = tailCollector(maxBytes, head);
  const out = Z.zstdDecompressSync(raw, { maxOutputLength: ZSTD_SYNC_MAX });
  if (raw.length && !out.length) throw new Error('zstd-empty');
  c.take(out);
  return c.done();
}

/** 本机读 zstd 压缩的文件：边解边丢，只留开头一行和结尾 maxBytes 字节 */
export async function readZstdLocal(path: string, maxBytes: number, head = false): Promise<TailRead> {
  if (typeof Z.createZstdDecompress !== 'function') {
    // 只有同步版本时：最多解出 64MB
    const fd = openSync(path, 'r');
    let raw: Buffer;
    try {
      const size = statSync(path).size;
      raw = Buffer.alloc(size);
      readSync(fd, raw, 0, size, 0);
    } finally { closeSync(fd); }
    return readZstdBuffer(raw, maxBytes, head);
  }
  const c = tailCollector(maxBytes, head);
  let got = 0;
  await decodeFile(path, Z.createZstdDecompress(), (b) => { got += b.length; c.take(b); });
  // Node 22 解截断的 .zst 不报错、什么也解不出（Node 24 报 Z_BUF_ERROR）：有内容的文件解出空的当作读失败
  if (!got && statSync(path).size) throw new Error('zstd-empty');
  return c.done();
}

// ---------- WSL / SSH ----------

/** WSL / SSH 里的数据目录：由那边的 shell 展开（不同用户、不同设置） */
export const ENV_HOME = { claude: '${CLAUDE_CONFIG_DIR:-$HOME/.claude}', codex: '${CODEX_HOME:-$HOME/.codex}', gemini: '$HOME/.gemini' } as const;

/** 脚本的退出码：95 = 压缩的记录但那边没有 zstd（也不能整个传过来），96 = 不在，97 = 指到了数据目录外面，94 = 建不了临时文件 */
export const SCRIPT_EXIT = { zstd: 95, missing: 96, outside: 97, tmp: 94 } as const;

/** 路径里的一段相对路径：* 留给 shell 展开，别的部分都加单引号（编号已经检查过格式，这里再挡一次 ..） */
function relGlob(rel: string): string {
  const parts = rel.split('/').filter(Boolean);
  if (!parts.length || parts.some((p) => p === '..' || p === '.')) throw new Error('bad-path');
  return parts.map((p) => p.split('*').map((s) => (s ? q(s) : '')).join('*')).join('/');
}

/** 数据目录：ENV_HOME 里的两种写法用双引号（让 shell 展开变量），后面跟的和别的路径都用单引号 */
function rootExpr(root: string): string {
  for (const v of Object.values(ENV_HOME)) {
    if (root === v) return `"${v}"`;
    if (root.startsWith(`${v}/`)) return `"${v}"/${relGlob(root.slice(v.length + 1))}`;
  }
  return q(root);
}

/** PATH 里没有 zstd 时再看的位置（系统目录、Homebrew、~/.local、conda） */
export const ZSTD_PLACES = ['/usr/bin/zstd', '/usr/local/bin/zstd', '/opt/homebrew/bin/zstd', '"$HOME/.local/bin/zstd"', '"$HOME/anaconda3/bin/zstd"', '"$HOME/miniconda3/bin/zstd"', '/opt/conda/bin/zstd'];

/**
 * 在 WSL / 远程主机上读一个记录文件的固定脚本：paths 是相对 root 的几个候选（可以有 *），取第一个存在的（last 时取最后一个）。
 * exact 时（只有一个、没有 * 的候选）解开链接后还必须正好是它。
 * 两边都用 readlink -f 解开链接，文件不在 root 下面就退出 97，找不到 96。
 * 输出：head 时先是 “@@AGA-HEAD” 一行和文件的第一行，然后 “@@AGA-TAIL 0|1” 一行（1 = 前面还有），再是结尾 maxBytes 字节（去掉被截断的第一行）。
 * .zst 用那边的 zstd 解开：PATH 里没有时再看几个常见的位置（登录 shell 不一定加载 ~/.bashrc 里加的 PATH）；
 * 都没有时，给了 raw 且文件不超过 raw 字节就输出 “@@AGA-RAW” 一行和整个文件的 base64（这边解），否则退出 95
 */
export function transcriptScript(paths: string | string[], root: string, maxBytes: number, o: { head?: boolean; last?: boolean; raw?: number; exact?: boolean } = {}): string {
  const m = Math.max(1, Math.floor(maxBytes));
  const cands = (Array.isArray(paths) ? paths : [paths]).map((p) => `"$r"/${relGlob(p)}`).join(' ');
  return [
    `r=$(readlink -f -- ${rootExpr(root)} 2>/dev/null) || exit ${SCRIPT_EXIT.missing}`,
    `[ -d "$r" ] || exit ${SCRIPT_EXIT.missing}`,
    'f=',
    `for c in ${cands}; do [ -f "$c" ] || continue; f=$c; ${o.last ? '' : 'break; '}done`,
    `[ -n "$f" ] || exit ${SCRIPT_EXIT.missing}`,
    `p=$(readlink -f -- "$f" 2>/dev/null) || exit ${SCRIPT_EXIT.missing}`,
    `case "$p" in "$r"/*) ;; *) exit ${SCRIPT_EXIT.outside} ;; esac`,
    // exact：解开链接后还得正好是那个路径（只有一个、没有 * 的候选时用）
    ...(o.exact && !Array.isArray(paths) && !paths.includes('*') ? [`[ "$p" = "$r"/${relGlob(paths)} ] || exit ${SCRIPT_EXIT.outside}`] : []),
    `z=0; zs=; case "$p" in *.zst) z=1 ;; esac`,
    `if [ $z = 1 ]; then`,
    `  for c in "$(command -v zstd 2>/dev/null)" ${ZSTD_PLACES.join(' ')}; do [ -n "$c" ] && [ -x "$c" ] && { zs=$c; break; }; done`,
    o.raw && o.raw > 0
      ? `  [ -n "$zs" ] || { [ "$(wc -c < "$p")" -le ${Math.floor(o.raw)} ] || exit ${SCRIPT_EXIT.zstd}; echo @@AGA-RAW; base64 < "$p" | tr -d '\\r\\n'; echo; exit 0; }`
      : `  [ -n "$zs" ] || exit ${SCRIPT_EXIT.zstd}`,
    'fi',
    `t=$(mktemp 2>/dev/null) || exit ${SCRIPT_EXIT.tmp}`,
    `trap 'rm -f "$t"' EXIT`,
    ...(o.head ? [
      'echo @@AGA-HEAD',
      `if [ $z = 1 ]; then "$zs" -dcq -- "$p" 2>/dev/null; else cat -- "$p"; fi | head -c ${TRANSCRIPT_LIMITS.head} | head -n 1`,
      'echo',
    ] : []),
    `if [ $z = 1 ]; then "$zs" -dcq -- "$p" 2>/dev/null | tail -c ${m + 1}; else tail -c ${m + 1} -- "$p"; fi > "$t"`,
    // 读到的比 maxBytes 多：前面还有，第一行只有后半截，去掉
    `if [ "$(wc -c < "$t")" -gt ${m} ]; then echo '@@AGA-TAIL 1'; tail -c ${m} -- "$t" | tail -n +2; else echo '@@AGA-TAIL 0'; cat -- "$t"; fi`,
  ].join('\n');
}

/** 脚本的输出 → 读到的内容（raw = 那边没有 zstd、整个传过来的压缩文件）；格式不对为 null */
export function parseScriptOutput(out: string): TailRead | { raw: Buffer } | null {
  let head: string | undefined;
  // 登录 shell 的配置文件可能先打印了别的：从第一个标记开始
  const at = (mark: string) => (out.startsWith(mark) ? 0 : (out.indexOf(`\n${mark}`) + 1 || -1));
  const raw = at('@@AGA-RAW\n');
  if (raw >= 0) {
    const b64 = out.slice(raw + '@@AGA-RAW\n'.length).trim();
    return /^[A-Za-z0-9+/]*={0,2}$/.test(b64) ? { raw: Buffer.from(b64, 'base64') } : null;
  }
  const h = at('@@AGA-HEAD\n');
  const t0 = at('@@AGA-TAIL ');
  if (t0 < 0) return null;
  let rest = out.slice(h >= 0 && h < t0 ? h : t0);
  if (rest.startsWith('@@AGA-HEAD\n')) {
    const i = rest.indexOf('\n@@AGA-TAIL ');
    if (i < 0) return null;
    head = rest.slice('@@AGA-HEAD\n'.length, i).replace(/\n+$/, '') || undefined;
    rest = rest.slice(i + 1);
  }
  const m = /^@@AGA-TAIL ([01])\n/.exec(rest);
  if (!m) return null;
  return { ...(head ? { head } : {}), text: rest.slice(m[0].length), cut: m[1] === '1' };
}

/** 跑脚本：WSL 用 wslBash（非 0 退出会抛错，错误的 code 是退出码），SSH 用 sshRun */
export type ScriptRunner = (env: ProjectEnv, script: string) => Promise<{ code: number; out: string }>;

export const runEnvScript: ScriptRunner = async (env, script) => {
  if (env.kind === 'ssh') {
    const r = await sshRun(env.host, script, 60000);
    return { code: r.code, out: r.out.toString('utf8') };
  }
  try {
    return { code: 0, out: await wslBash(env.distro, script, 60000) };
  } catch (e: any) {
    if (typeof e?.code === 'number') return { code: e.code, out: '' };
    throw e;
  }
};

/** 脚本的退出码 → 读不到的原因 */
export function scriptMissing(code: number): TranscriptMissing | null {
  if (code === 0) return null;
  if (code === SCRIPT_EXIT.missing) return 'not-found';
  if (code === SCRIPT_EXIT.outside) return 'outside';
  if (code === SCRIPT_EXIT.zstd) return 'zstd-remote';
  return 'unreadable';
}

// ---------- 合起来 ----------

export interface TranscriptQuery {
  source: TranscriptSource;
  /** 本机运行时的数据目录（m.trace.home，或现在算出来的） */
  home?: string;
  /** 在 WSL / SSH 里运行的：用这个环境读 */
  env?: ProjectEnv;
  /** m.trace 的会话和目录（Claude Code 用） */
  session?: string;
  cwd: string;
  ref: TranscriptRef;
  /** 节点开始的时间（Codex 先看那几天的目录） */
  near?: number;
  limit?: number;
}

/** 本机读过的：按（路径, 大小, 修改时间, 条数）记住，文件没变就不再读 */
const cache = new Map<string, AgentTranscript>();
const CACHE_MAX = 24;

const result = (source: AgentTranscript['source'], missing: TranscriptMissing): AgentTranscript => ({ source, entries: [], truncated: false, missing });

/** 读到的内容 → 条目（Codex 的第一行是会话信息） */
function toTranscript(q0: TranscriptQuery, r: TailRead, more: boolean, limit: number): AgentTranscript {
  const lines = r.text.split('\n').filter((l) => l.trim());
  let meta: any;
  if (q0.source === 'codex' && r.head) { try { meta = JSON.parse(r.head)?.payload; } catch { /* 读不出来就不按它过滤 */ } }
  const all = q0.source === 'claude' ? claudeEntries(lines) : q0.source === 'antigravity' ? antigravityEntries(lines) : codexEntries(lines, q0.ref.threadId!, meta);
  const b = boundEntries(all, limit);
  return { source: q0.source, entries: b.entries, truncated: r.cut || more || b.cut };
}

/** 读一个子 agent 的完整记录（找不到、读不了时 missing 说明原因，不抛错） */
export async function readTranscript(q0: TranscriptQuery, run: ScriptRunner = runEnvScript): Promise<AgentTranscript> {
  const { source } = q0;
  const limit = Math.max(1, Math.min(TRANSCRIPT_LIMITS.maxEntries, Math.floor(q0.limit ?? TRANSCRIPT_LIMITS.entries) || TRANSCRIPT_LIMITS.entries));
  // runId 只是个提示（不对时到 workflows/* 里找）：格式不对的不拼进路径
  const ref: TranscriptRef = { ...q0.ref, runId: q0.ref.runId && TRANSCRIPT_IDS.runId.test(q0.ref.runId) ? q0.ref.runId : undefined };
  q0 = { ...q0, ref };
  const bad = checkIds(source, q0.session, ref);
  if (bad) return result(source, bad);
  if (source === 'antigravity') return readAntigravity(q0, ref.conversationId!, limit, run);
  const sub = source === 'claude' ? 'projects' : 'sessions';

  if (q0.env) {
    // WSL / SSH：候选路径交给那边的 shell 找
    const root = `${source === 'claude' ? ENV_HOME.claude : ENV_HOME.codex}/${sub}`;
    const key = claudeProjectKey(q0.cwd);
    const paths = source === 'claude'
      ? [...claudeRelPaths(key || '-', q0.session!, ref), ...claudeRelPaths('*', q0.session!, ref)]
      : [`*/*/*/rollout-*-${ref.threadId}.jsonl*`, `*/*/*/rollout-*-${ref.threadId}_*.jsonl*`];
    let r: { code: number; out: string };
    // 这边能解 zstd：那边没有 zstd 时把压缩的文件整个传过来
    const raw = zstdAvailable() ? TRANSCRIPT_LIMITS.rawZstd : 0;
    try { r = await run(q0.env, transcriptScript(paths, root, TRANSCRIPT_LIMITS.bytes, { head: source === 'codex', last: source === 'codex', raw })); }
    catch { return result(source, 'env'); }
    const miss = scriptMissing(r.code);
    if (miss) return result(source, miss);
    const got = parseScriptOutput(r.out);
    if (!got) return result(source, 'unreadable');
    if (!('raw' in got)) return toTranscript(q0, got, false, limit);
    let read: TailRead;
    try { read = readZstdBuffer(got.raw, TRANSCRIPT_LIMITS.bytes, source === 'codex'); } catch { return result(source, 'unreadable'); }
    return toTranscript(q0, read, false, limit);
  }

  if (!q0.home) return result(source, 'not-found');
  const root = join(q0.home, sub);
  let file: string | null;
  let more = false;
  if (source === 'claude') file = findClaudeFile(root, q0.cwd, q0.session!, ref);
  else {
    const hit = findCodexFile(root, ref.threadId!, q0.near);
    file = hit?.file ?? null;
    // 有好几页：前面几页没读
    more = !!hit && hit.pages > 1;
  }
  if (!file) return result(source, 'not-found');
  const real = confined(file, root);
  if (!real) return result(source, 'outside');
  let st;
  try { st = statSync(real); } catch { return result(source, 'not-found'); }
  if (!st.isFile()) return result(source, 'not-found');
  const zst = real.endsWith('.zst');
  if (zst && !zstdAvailable()) return result(source, 'zstd');
  const key = `${real}\n${st.size}\n${st.mtimeMs}\n${limit}`;
  const hit = cache.get(key);
  if (hit) { cache.delete(key); cache.set(key, hit); return hit; }
  let read: TailRead;
  try { read = zst ? await readZstdLocal(real, TRANSCRIPT_LIMITS.bytes, source === 'codex') : readTailLocal(real, TRANSCRIPT_LIMITS.bytes, source === 'codex'); }
  catch { return result(source, 'unreadable'); }
  const out = toTranscript(q0, read, more, limit);
  cache.set(key, out);
  while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
  return out;
}

/** WSL / SSH：那边的 ~/.gemini/<数据目录>/brain 下一个子 agent 的记录（结尾一段），数据目录按 log_uri 选（只认那三个名字） */
async function readAgEnv(env: ProjectEnv, id: string, uri: string | undefined, run: ScriptRunner): Promise<TailRead | TranscriptMissing> {
  if (!TRANSCRIPT_IDS.conversationId.test(id)) return 'bad-id';
  const dir = agLogDir(uri, id);
  if (!dir) return 'outside';
  let r: { code: number; out: string };
  try { r = await run(env, transcriptScript(agLogRel(id), `${ENV_HOME.gemini}/${dir}/brain`, TRANSCRIPT_LIMITS.bytes, { exact: true })); }
  catch { return 'env'; }
  const miss = scriptMissing(r.code);
  if (miss) return miss;
  const got = parseScriptOutput(r.out);
  return !got || 'raw' in got ? 'unreadable' : got;
}

/** 读一个 Antigravity 子 agent 的完整记录（编号已经检查过） */
async function readAntigravity(q0: TranscriptQuery, id: string, limit: number, run: ScriptRunner): Promise<AgentTranscript> {
  const source = 'antigravity';
  if (q0.env) {
    const got = await readAgEnv(q0.env, id, q0.ref.file, run);
    if (typeof got === 'string') return result(source, got);
    return toTranscript(q0, got, false, limit);
  }
  if (!q0.home) return result(source, 'not-found');
  const f = agLogFile(q0.home, id, q0.ref.file);
  if ('missing' in f) return result(source, f.missing);
  let st;
  try { st = statSync(f.file); } catch { return result(source, 'not-found'); }
  const key = `${f.file}\n${st.size}\n${st.mtimeMs}\n${limit}`;
  const hit = cache.get(key);
  if (hit) { cache.delete(key); cache.set(key, hit); return hit; }
  let read: TailRead;
  try { read = readTailLocal(f.file, TRANSCRIPT_LIMITS.bytes); } catch { return result(source, 'unreadable'); }
  const out = toTranscript(q0, read, false, limit);
  cache.set(key, out);
  while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
  return out;
}

/** 子 agent 的记录算出来的节点内容：按（路径, 大小, 修改时间）记住 */
const agCache = new Map<string, AgChildSummary>();

/**
 * 本机：读 Antigravity 子 agent 的记录，算出地图节点的用量、工具和结果（见 agNodes.ts 的 agChildSummary）；读不到时是原因。
 * 和完整记录一样的限制：位置必须对（agLogFile），只读结尾 2MB
 */
export function readAgChild(home: string, id: string, uri?: string): AgChildSummary | TranscriptMissing {
  const f = agLogFile(home, id, uri);
  if ('missing' in f) return f.missing;
  let st;
  try { st = statSync(f.file); } catch { return 'not-found'; }
  const key = `${f.file}\n${st.size}\n${st.mtimeMs}`;
  const hit = agCache.get(key);
  if (hit) return hit;
  let read: TailRead;
  try { read = readTailLocal(f.file, TRANSCRIPT_LIMITS.bytes); } catch { return 'unreadable'; }
  const s = agChildSummary(read.text.split('\n').filter((l) => l.trim()), read.cut);
  agCache.set(key, s);
  while (agCache.size > CACHE_MAX) agCache.delete(agCache.keys().next().value!);
  return s;
}

/** WSL / SSH 里运行的：用固定的脚本读那边的记录（同样的位置检查、只读结尾 2MB），算出节点内容 */
export async function readAgChildEnv(env: ProjectEnv, id: string, uri: string | undefined, run: ScriptRunner = runEnvScript): Promise<AgChildSummary | TranscriptMissing> {
  const got = await readAgEnv(env, id, uri, run);
  if (typeof got === 'string') return got;
  return agChildSummary(got.text.split('\n').filter((l) => l.trim()), got.cut);
}

/** 测试用 */
export function clearTranscriptCache() { cache.clear(); agCache.clear(); }
