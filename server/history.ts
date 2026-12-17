// 导入历史会话：从 Claude Code、Codex、Antigravity 自己的记录里找出某个项目文件夹里的会话，变成 AGA 的任务。
// - 列会话时只读每个文件开头、结尾的一小段（和 SQLite 里的会话表），限时、限文件数；
// - 会话内容等用户第一次打开任务时才转换成消息（只读文件结尾一段，条数、大小都限住）；
// - AGA 自己跑的会话、AGA 的辅助运行（起标题、写提交说明、画流程、检查连接、审查）、子 agent、空会话都不导入。
// 记录里的文字只放进任务，不写日志、不发到任何地方。
import { existsSync, readdirSync } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import * as zlib from 'node:zlib';
import { join } from 'node:path';
import type { AgentMessage, HistoryAgent, Message, NoteMessage, TaskImport, TranscriptEntry, UserMessage } from '../shared/types.ts';
import { COMMIT_PROMPT_INTRO } from '../shared/gitPrompt.ts';
import { FLOW_PARSE_INTRO, PROBE_PROMPT, REVIEW_SCHEMA, SUMMARY_INTRO } from './prompts.ts';
import { Budget, canZstd, codexSourceOk, codexUserThread, mapLimit, parseAgentPath, pathKey, toLocal } from './project-import.ts';
import type { Platform } from './platform.ts';
import {
  TRANSCRIPT_IDS, TRANSCRIPT_LIMITS, agLogFile, antigravityEntries, boundEntries, claudeEntries, claudeProjectKey, codexEntries, confined, findCodexFile,
  readTailLocal, readZstdLocal, zstdAvailable, type TailRead,
} from './transcript.ts';

// ---------- 小工具 ----------

const listDir = (p: string): string[] => { try { return readdirSync(p); } catch { return []; } };
const mtimeAsync = (p: string): Promise<number | undefined> => stat(p).then((x) => x.mtimeMs, () => undefined);
const str = (v: unknown) => (typeof v === 'string' ? v : undefined);

/** 一行：空白合成一个空格 */
export const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();

/** 时间：毫秒数、秒数、ISO 字符串、Antigravity 的 “2026-11-23 10:23:04.7396984+00:00”（小数位太多 Date.parse 不认） */
export function parseTime(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v < 1e12 ? v * 1000 : v;
  if (typeof v !== 'string' || !v.trim()) return undefined;
  if (/^\d+$/.test(v.trim())) return parseTime(Number(v));
  const s = v.trim().replace(/^(\d{4}-\d{2}-\d{2}) /, '$1T').replace(/(\.\d{3})\d+/, '$1');
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : undefined;
}

/** 文件开头最多 bytes 字节（读不了为 null） */
async function readHead(file: string, bytes: number): Promise<string | null> {
  let fh: Awaited<ReturnType<typeof open>> | undefined;
  try {
    fh = await open(file, 'r');
    const buf = Buffer.alloc(bytes);
    const { bytesRead } = await fh.read(buf, 0, bytes, 0);
    return buf.subarray(0, bytesRead).toString('utf8');
  } catch {
    return null;
  } finally {
    await fh?.close().catch(() => {});
  }
}

/** zstd 压缩的文件解开后的开头一段（解不了为 null） */
function readZstHead(file: string, bytes: number): Promise<string | null> {
  const make = (zlib as any).createZstdDecompress as (() => NodeJS.ReadWriteStream & { destroy(): void }) | undefined;
  if (!make) return Promise.resolve(null);
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let n = 0;
    let done = false;
    const src = createReadStream(file, { highWaterMark: 16384 });
    const z = make();
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      src.destroy();
      z.destroy();
      resolve(ok || n ? Buffer.concat(chunks).subarray(0, bytes).toString('utf8') : null);
    };
    z.on('data', (c: Buffer) => { chunks.push(c); n += c.length; if (n >= bytes) finish(true); });
    z.on('end', () => finish(true));
    z.on('error', () => finish(false));
    src.on('error', () => finish(false));
    src.pipe(z);
  });
}

/** 一段文字里能解析的 JSON 行（开头一段的最后一行多半只有半截，跳过） */
function jsonLines(text: string): any[] {
  const out: any[] = [];
  for (const l of text.split('\n')) {
    if (!l.trim()) continue;
    try { const j = JSON.parse(l); if (j && typeof j === 'object') out.push(j); } catch { /* 半行 */ }
  }
  return out;
}

/** 一段内容里的文字（字符串，或一组块里的 text / input_text） */
function contentText(c: unknown): string {
  if (typeof c === 'string') return c;
  if (!Array.isArray(c)) return '';
  return c.map((b: any) => (typeof b === 'string' ? b : typeof b?.text === 'string' && /text$/.test(String(b.type ?? 'text')) ? b.text : '')).filter(Boolean).join('\n\n');
}

// ---------- 认出 AGA 自己的运行 ----------

/**
 * AGA 交给 agent 的说明里的格式块（提问、下一步、标题）：代码块标记后面紧跟真的换行。
 * 源代码里（prompts.ts）换行写成反斜杠加 n：用户贴一段源代码不会被当成 AGA 的话
 */
const AGA_BLOCK_RE = /```aga-(?:question|next|title)\r?\n/;
/** agy、自定义命令行没有系统提示参数：AGA 把说明放在任务前面，用这个隔开（engines.ts） */
const AGA_SEP = '\n\n---\n\n';

/**
 * 这段用户消息是 AGA 发的（AGA 自己的运行，或者起标题、写提交说明、画流程、检查连接、审查这种辅助运行）。
 * text 要先用 cleanUserText 去掉 agent 软件塞进去的东西（提醒、IDE 选中的内容、<USER_REQUEST> 包装）：
 * 只认 AGA 的说明和提示词本身的样子，不在用户贴的内容、IDE 附上的文件里找
 * - 检查连接：整句就是那句（说明后面也算）
 * - 画流程、写提交说明、每轮的总结：以那一句开头（说明后面也算）
 * - 审查：里面有展开后的 JSON 格式（源代码里是 ${REVIEW_SCHEMA}，不会对上）
 * - 提问 / 下一步 / 标题的格式块
 */
export function isAgaPrompt(text: string | undefined): boolean {
  const t = text?.trim();
  if (!t) return false;
  const i = t.indexOf(AGA_SEP);
  const parts = i >= 0 ? [t, t.slice(i + AGA_SEP.length).trim()] : [t];
  if (parts.some((x) => x === PROBE_PROMPT || x.startsWith(FLOW_PARSE_INTRO) || x.startsWith(COMMIT_PROMPT_INTRO) || x.startsWith(SUMMARY_INTRO.en) || x.startsWith(SUMMARY_INTRO.zh))) return true;
  return t.includes(REVIEW_SCHEMA.slice(1)) || AGA_BLOCK_RE.test(t);
}

/**
 * 用户消息里 agent 软件自己塞进去的东西去掉；整条都是这种（环境信息、命令输出、子 agent 的通知……）时返回空字符串
 * - Claude Code：<system-reminder>、<task-notification>、<local-command-stdout>、Caveat:、斜杠命令（<command-name> 换成 “/命令 参数”）
 * - Codex：开头的 <environment_context> 之类的标签块，或 “# AGENTS.md instructions”
 * - Antigravity：用户的话在 <USER_REQUEST> 里，后面的 <ADDITIONAL_METADATA> 去掉
 */
export function cleanUserText(agent: HistoryAgent, s: string): string {
  let x = s;
  if (agent === 'cc') {
    // 提醒、IDE 插件附上的打开的文件 / 选中的内容
    x = x.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').replace(/<(ide_[a-z_]+)>[\s\S]*?<\/\1>/g, '');
    if (/^\s*<(task-notification|local-command-stdout|local-command-stderr|local-command-caveat|bash-stdout|bash-stderr|user-memory-input)\b/.test(x)) return '';
    const cmd = /<command-name>([\s\S]*?)<\/command-name>/.exec(x);
    if (cmd) {
      const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(x);
      x = `${cmd[1].trim()} ${args?.[1].trim() ?? ''}`;
    }
    if (/^\s*Caveat:/.test(x) || /^\s*\[Request interrupted by user/.test(x)) return '';
  } else if (agent === 'cx') {
    x = x.trim();
    if (/^# AGENTS\.md instructions/.test(x)) return '';
    // 子 agent 之间传的消息（Codex 桌面版的多 agent：Message Type: MESSAGE / FINAL_ANSWER / NEW_TASK）不是用户说的话
    if (/^Message Type: [A-Z_]+\r?\n(?:Task name|Sender): /.test(x)) return '';
    // 开头的 <environment_context>…</environment_context> 这类块（可能有好几个）去掉；用户自己写的话一般不以标签块开头
    for (let m; (m = /^<([A-Za-z_][\w-]*)>[\s\S]*?<\/\1>\s*/.exec(x));) x = x.slice(m[0].length);
  } else {
    const m = /<USER_REQUEST>([\s\S]*?)(?:<\/USER_REQUEST>|$)/.exec(x);
    if (m) x = m[1];
    x = x.replace(/<ADDITIONAL_METADATA>[\s\S]*?(?:<\/ADDITIONAL_METADATA>|$)/g, '');
  }
  return x.trim();
}

/** 记录里的路径是不是这个项目文件夹（只认这个文件夹本身，子文件夹、上级文件夹都不算；和导入项目时的规则一样） */
export function sameProject(cwd: string, plat: Platform, distro?: string): (raw: string) => boolean {
  // 两边都去掉结尾的分隔符再比（盘符根目录 “C:\\” 两边都成了 “C:”，“/” 留着）
  const bare = (s: string) => s.replace(/[\\/]+$/, '') || s;
  const want = pathKey(bare(cwd), plat);
  return (raw) => {
    if (typeof raw !== 'string' || !raw) return false;
    const p = parseAgentPath(raw, plat);
    const l = p && toLocal(p, plat, distro);
    return !!l && pathKey(bare(l.local), plat) === want;
  };
}

/** 去掉结尾的分隔符，盘符根目录除外（Claude Code 的目录名按 “C:\\” 算，是 “C--”） */
export const trimSep = (p: string) => (/^[A-Za-z]:[\\/]+$/.test(p) ? p.slice(0, 3) : p.replace(/[\\/]+$/, '') || p);

// ---------- 列会话 ----------

/** 一个可以导入的会话 */
export interface HistCand { id: string; title: string; createdAt: number; updatedAt: number; dir?: string }

export interface HistList {
  /** 最近的 ≤ cap 个，新的在前 */
  cands: HistCand[];
  /** 看过的、符合条件的会话数 */
  found: number;
  /** 超了预算（时间、文件数）有没看的：found 只是下限 */
  more?: boolean;
  /** 这个项目在这里接不上的会话（桌面版的、记录文件不在的）：编号 */
  elsewhere: Set<string>;
  /** 符合条件的会话编号（算别处的会话时去重用） */
  seen: Set<string>;
  reason?: 'no-sqlite' | 'unreadable';
}

/** 跑一条 SQL，返回所有行；读不了为 null */
export type SqlQuery = (file: string, sql: string) => Promise<any[] | null>;

export interface ListOptions {
  /** 引擎的数据目录（~/.claude、~/.codex、~/.gemini/antigravity-cli） */
  home: string;
  same: (raw: string) => boolean;
  /** Claude Code：项目目录名按这几种路径写法算 */
  keyPaths: string[];
  /** AGA 自己的、删掉的任务的会话：不算 */
  own: (id: string) => boolean;
  cap: number;
  /** null = 这个运行环境没有 SQLite */
  sql: SqlQuery | null;
  /** 只数会话（别的数据目录）：不读文件内容 */
  countOnly?: boolean;
  ms?: number;
  files?: number;
}

const empty = (): HistList => ({ cands: [], found: 0, elsewhere: new Set(), seen: new Set() });

/** Claude Code 的目录名超过这么长时截短、加哈希 */
const CLAUDE_KEY_MAX = 200;
/** projects 下的目录名 */
export const CLAUDE_DIR_RE = /^[A-Za-z0-9-]{1,255}$/;

/** Claude Code 会话记录开头一段里要的东西 */
interface ClaudeHead { cwd?: string; entry?: string; first?: number; prompt?: string; title?: string; summary?: string }

function claudeHead(text: string): ClaudeHead {
  const h: ClaudeHead = {};
  for (const j of jsonLines(text)) {
    if (!h.cwd && str(j.cwd)) h.cwd = j.cwd;
    if (!h.entry && str(j.entrypoint)) h.entry = j.entrypoint;
    if (h.first == null && j.timestamp) h.first = parseTime(j.timestamp);
    if (j.type === 'custom-title' && str(j.customTitle)?.trim()) h.title = j.customTitle;
    else if (j.type === 'ai-title' && str(j.aiTitle)?.trim() && !h.title) h.title = j.aiTitle;
    else if (j.type === 'summary' && str(j.summary)?.trim()) h.summary = j.summary;
    else if (j.type === 'user' && !h.prompt && j.isMeta !== true && j.isSidechain !== true && j.isCompactSummary !== true) {
      const clean = cleanUserText('cc', contentText(j.message?.content));
      if (clean) h.prompt = clean;
    }
  }
  return h;
}

/** 结尾一段：最后的自定义标题 / AI 起的标题 / 摘要 / 最后一句话、最后的时间 */
function claudeTail(text: string): { title?: string; ai?: string; summary?: string; lastPrompt?: string; last?: number } {
  const o: ReturnType<typeof claudeTail> = {};
  for (const j of jsonLines(text)) {
    if (j.type === 'custom-title' && str(j.customTitle)?.trim()) o.title = j.customTitle;
    else if (j.type === 'ai-title' && str(j.aiTitle)?.trim()) o.ai = j.aiTitle;
    else if (j.type === 'summary' && str(j.summary)?.trim()) o.summary = j.summary;
    else if (j.type === 'last-prompt' && str(j.lastPrompt)?.trim()) o.lastPrompt = j.lastPrompt;
    const t = parseTime(j.timestamp);
    if (t) o.last = Math.max(o.last ?? 0, t);
  }
  return o;
}

/**
 * Claude Code（桌面版的 Code 也用这个目录）：<数据目录>/projects/<项目目录名>/<会话>.jsonl，只看第一层（子 agent 在 <会话>/subagents 下）。
 * 不要：AGA 和别的程序用 -p 跑的（entrypoint 是 sdk-…）、开头是 AGA 的话的、没有用户消息的、cwd 不是这个文件夹的
 */
export async function listClaude(o: ListOptions): Promise<HistList> {
  const out = empty();
  const root = join(o.home, 'projects');
  const keys = [...new Set(o.keyPaths.filter(Boolean).map((p) => claudeProjectKey(trimSep(p)).toLowerCase()))];
  const dirs = listDir(root).filter((d) => CLAUDE_DIR_RE.test(d) && !d.startsWith('ssh-') && keys.some((k) => {
    const l = d.toLowerCase();
    return l === k || (k.length > CLAUDE_KEY_MAX && l.startsWith(k.slice(0, CLAUDE_KEY_MAX)));
  }));
  const ids = new Set<string>();
  const files = dirs.flatMap((dir) => listDir(join(root, dir)).flatMap((f) => {
    const id = f.endsWith('.jsonl') ? f.slice(0, -6) : '';
    if (!TRANSCRIPT_IDS.session.test(id) || ids.has(id) || o.own(id)) return [];
    ids.add(id);
    return [{ dir, id, file: join(root, dir, f) }];
  }));
  if (o.countOnly) {
    // 别的数据目录：只看开头一小段，和这里一样的规则（这个文件夹的、有用户的话、不是 -p 跑的、不是 AGA 的话）；
    // 超了预算没看的不算（不知道是不是）
    const b = new Budget(o.ms ?? 2000, o.files ?? 200);
    const ok = await mapLimit(files, 12, async (f) => {
      if (!b.ok()) { out.more = true; return false; }
      const h = claudeHead((await readHead(f.file, 32768)) ?? '');
      return !!h.cwd && o.same(h.cwd) && !!h.prompt && !h.entry?.startsWith('sdk-') && !isAgaPrompt(h.prompt);
    });
    files.forEach((f, i) => { if (ok[i]) out.elsewhere.add(f.id); });
    return out;
  }
  const b = new Budget(o.ms ?? 5000, o.files ?? 400);
  const timed = (await mapLimit(files, 16, async (x) => ({ ...x, m: b.alive() ? await mtimeAsync(x.file) : undefined })))
    .filter((x): x is typeof x & { m: number } => x.m != null).sort((x, y) => y.m - x.m);
  // 看不完的（超时、超过文件数）：不算找到，只说“至少”
  let unseen = files.length - timed.length;
  const heads = await mapLimit(timed, 12, async (x): Promise<ClaudeHead | null> => {
    if (!b.ok()) return null;
    let text = await readHead(x.file, 65536);
    if (text == null) return {};
    let h = claudeHead(text);
    // 开头有很大的记录（附件、快照）：再多读一点
    if ((!h.cwd || !h.prompt) && Buffer.byteLength(text) >= 65536) {
      text = await readHead(x.file, 262144);
      if (text != null) h = claudeHead(text);
    }
    return h;
  });
  for (let i = 0; i < timed.length; i++) {
    const x = timed[i];
    const h = heads[i];
    if (!h) { unseen++; continue; }
    if (!h.cwd || !o.same(h.cwd)) continue;
    if (h.entry?.startsWith('sdk-') || isAgaPrompt(h.prompt)) continue;
    if (out.cands.length < o.cap) {
      let tail: ReturnType<typeof claudeTail> = {};
      try { tail = claudeTail(readTailLocal(x.file, 131072).text); } catch { /* 读不了就用开头的 */ }
      const prompt = h.prompt ?? (tail.lastPrompt ? cleanUserText('cc', tail.lastPrompt) : '');
      if (!prompt) continue;
      const title = oneLine(tail.title ?? h.title ?? tail.ai ?? tail.summary ?? h.summary ?? prompt);
      const updatedAt = tail.last ?? x.m;
      out.cands.push({ id: x.id, dir: x.dir, title, createdAt: Math.min(h.first ?? updatedAt, updatedAt), updatedAt });
    } else if (!h.prompt) continue;
    out.seen.add(x.id);
  }
  out.found = out.seen.size;
  if (unseen) out.more = true;
  out.cands.sort((a, b2) => b2.updatedAt - a.updatedAt);
  return out;
}

/** 最新的 state_N.sqlite */
function codexDb(home: string): string | undefined {
  const f = listDir(home).filter((n) => /^state_\d+\.sqlite$/.test(n)).sort((x, y) => Number(y.match(/\d+/)![0]) - Number(x.match(/\d+/)![0]))[0];
  return f ? join(home, f) : undefined;
}

/** 规则和导入对话框共用（在 project-import.ts） */
export { codexSourceOk };
export function codexRowOk(r: any, same: (raw: string) => boolean): boolean {
  if (!r || typeof r.id !== 'string' || !TRANSCRIPT_IDS.threadId.test(r.id)) return false;
  if (!same(r.cwd)) return false;
  if (!codexUserThread(r)) return false;
  const prompt = cleanUserText('cx', str(r.first_user_message) || str(r.preview) || '');
  return !!prompt && !isAgaPrompt(prompt);
}

/** 记录文件开头那行 session_meta 里的 originator（读不到为 undefined） */
async function rolloutOriginator(file: string): Promise<string | undefined> {
  const head = file.endsWith('.zst') ? await readZstHead(file, 65536) : await readHead(file, 65536);
  const m = head ? /"originator"\s*:\s*("(?:[^"\\]|\\.)*")/.exec(head) : null;
  try { return m ? JSON.parse(m[1]) : undefined; } catch { return undefined; }
}

/** threads 表里要的列（随版本变：有哪些读哪些）；第一句话很长时只取开头（认 AGA 的话看开头就够） */
const CX_COLS = ['id', 'cwd', 'archived', 'originator', 'source', 'attached_thread_parent_id', 'thread_source', 'first_user_message', 'preview', 'name', 'title',
  'created_at', 'created_at_ms', 'updated_at', 'updated_at_ms'];
const CX_LONG: Record<string, number> = { first_user_message: 16384, preview: 2048 };

/** 读 threads 表要的列（表结构读不到为 null） */
async function codexRows(sql: SqlQuery, db: string): Promise<any[] | null> {
  const info = await sql(db, 'PRAGMA table_info(threads)');
  const have = new Set((info ?? []).map((c: any) => c?.name).filter((n: unknown) => typeof n === 'string'));
  if (!have.has('id') || !have.has('cwd')) return null;
  const cols = CX_COLS.filter((c) => have.has(c)).map((c) => (CX_LONG[c] ? `substr(${c}, 1, ${CX_LONG[c]}) AS ${c}` : c));
  return sql(db, `SELECT ${cols.join(', ')} FROM threads`);
}

/**
 * Codex：有 SQLite 时读 state_N.sqlite 的 threads 表，没有时扫最近的 rollout 记录。
 * 不要：AGA 开的（originator = aga；早先的线程表里没记 originator，进窗口前看一眼记录文件）、codex exec、子 agent、归档的、空的
 */
export async function listCodex(o: ListOptions): Promise<HistList> {
  const db = codexDb(o.home);
  const rows = db && o.sql ? await codexRows(o.sql, db) : null;
  if (!rows) return o.countOnly ? empty() : listCodexRollouts(o);
  const out = empty();
  const ok = rows.filter((r) => codexRowOk(r, o.same) && !o.own(r.id));
  if (o.countOnly) { for (const r of ok) out.elsewhere.add(r.id); return out; }
  const time = (r: any, k: string) => parseTime(r[`${k}_ms`]) ?? parseTime(r[k]) ?? 0;
  ok.sort((a, b) => time(b, 'updated_at') - time(a, 'updated_at'));
  const b = new Budget(o.ms ?? 5000, o.files ?? 400);
  for (const r of ok) out.seen.add(r.id);
  let found = 0;
  let i = 0;
  for (; i < ok.length && out.cands.length < o.cap; i++) {
    const r = ok[i];
    const createdAt = time(r, 'created_at');
    if (!r.originator && b.ok()) {
      const f = findCodexFile(join(o.home, 'sessions'), r.id, createdAt || undefined);
      if (f && (await rolloutOriginator(f.file)) === 'aga') continue;
    }
    const updatedAt = time(r, 'updated_at') || createdAt || Date.now();
    const first = cleanUserText('cx', str(r.first_user_message) || str(r.preview) || '');
    out.cands.push({ id: r.id, title: oneLine(str(r.name) || str(r.title) || first), createdAt: Math.min(createdAt || updatedAt, updatedAt), updatedAt });
    found++;
  }
  // 窗口外的：记了 originator 的（不是 AGA 的）都算；没记的不知道是不是 AGA 早先开的，不算，只说“至少”
  for (; i < ok.length; i++) {
    if (ok[i].originator) found++;
    else out.more = true;
  }
  out.found = found;
  return out;
}

/** session_index.jsonl（结尾 4MB）：每个线程最后起的名字 */
function codexNames(home: string): Map<string, string> {
  const m = new Map<string, string>();
  const f = join(home, 'session_index.jsonl');
  if (!existsSync(f)) return m;
  let text = '';
  try { text = readTailLocal(f, 4 * 1024 * 1024).text; } catch { return m; }
  for (const j of jsonLines(text)) if (str(j.id) && str(j.thread_name)?.trim()) m.set(j.id, j.thread_name);
  return m;
}

/** 没有 SQLite 时：sessions/年/月/日/rollout-*.jsonl(.zst)，新的先看，读每个文件开头的会话信息和第一句话 */
async function listCodexRollouts(o: ListOptions): Promise<HistList> {
  const out = empty();
  const root = join(o.home, 'sessions');
  const b = new Budget(o.ms ?? 5000, o.files ?? 300);
  const desc = (p: string) => listDir(p).sort().reverse();
  const files: string[] = [];
  scan: for (const y of desc(root).filter((n) => /^\d{4}$/.test(n))) {
    for (const mo of desc(join(root, y)).filter((n) => /^\d{2}$/.test(n))) {
      for (const d of desc(join(root, y, mo)).filter((n) => /^\d{2}$/.test(n))) {
        for (const f of desc(join(root, y, mo, d))) {
          const zst = /^rollout-.*\.jsonl\.zst$/.test(f);
          if (!zst && !/^rollout-.*\.jsonl$/.test(f)) continue;
          if (files.length >= (o.files ?? 300)) break scan;
          if (!zst || canZstd) files.push(join(root, y, mo, d, f));
        }
      }
    }
  }
  const names = codexNames(o.home);
  const got = await mapLimit(files, 12, async (file) => {
    if (!b.ok()) return null;
    const head = file.endsWith('.zst') ? await readZstHead(file, 131072) : await readHead(file, 131072);
    if (!head) return undefined;
    const recs = jsonLines(head);
    const meta = recs.find((r) => r.type === 'session_meta')?.payload;
    if (!meta || !str(meta.id) || !TRANSCRIPT_IDS.threadId.test(meta.id)) return undefined;
    let prompt = '';
    for (const r of recs) {
      const p = r?.payload;
      const t = r.type === 'response_item' && p?.type === 'message' && p.role === 'user' ? contentText(p.content)
        : r.type === 'event_msg' && p?.type === 'user_message' ? str(p.message) ?? '' : '';
      const c = t ? cleanUserText('cx', t) : '';
      if (c) { prompt = c; break; }
    }
    return { meta, prompt, m: (await mtimeAsync(file)) ?? 0 };
  });
  const seenIds = new Set<string>();
  const ok: { id: string; title: string; createdAt: number; updatedAt: number }[] = [];
  let unseen = 0;
  for (const g of got) {
    if (g === null) { unseen++; continue; }
    if (!g) continue;
    const { meta } = g;
    if (seenIds.has(meta.id)) continue;
    seenIds.add(meta.id);
    if (!o.same(meta.cwd) || meta.originator === 'aga' || !codexSourceOk(meta.source) || o.own(meta.id)) continue;
    const name = names.get(meta.id);
    if ((!g.prompt && !name) || isAgaPrompt(g.prompt)) continue;
    const updatedAt = g.m || parseTime(meta.timestamp) || Date.now();
    ok.push({ id: meta.id, title: oneLine(name ?? g.prompt), createdAt: Math.min(parseTime(meta.timestamp) ?? updatedAt, updatedAt), updatedAt });
  }
  ok.sort((a, b2) => b2.updatedAt - a.updatedAt);
  out.cands = ok.slice(0, o.cap);
  for (const c of ok) out.seen.add(c.id);
  out.found = ok.length;
  if (unseen || files.length >= (o.files ?? 300)) out.more = true;
  return out;
}

/** Antigravity 会话表里要的列（有哪些读哪些） */
const AG_COLS = ['conversation_id', 'title', 'preview', 'step_count', 'last_modified_time', 'workspace_uris', 'app_data_dir', 'parent_conversation_id', 'nesting_depth', 'battle_id', 'winning_conversation_id'];

/** 会话表里的一行：是不是这个项目里、用户自己开的顶层会话（子 agent、对战里输了的、没有步骤的不算）；不看 app_data_dir */
export function agRowOk(r: any, same: (raw: string) => boolean): boolean {
  if (!r || typeof r.conversation_id !== 'string' || !TRANSCRIPT_IDS.conversationId.test(r.conversation_id)) return false;
  if (Number(r.nesting_depth) > 0 || (r.parent_conversation_id && r.parent_conversation_id !== '')) return false;
  if (r.battle_id && r.winning_conversation_id !== r.conversation_id) return false;
  if (r.step_count != null && !(Number(r.step_count) > 0)) return false;
  let uris: unknown;
  try { uris = r.workspace_uris ? JSON.parse(r.workspace_uris) : []; } catch { return false; }
  return Array.isArray(uris) && uris.some((u) => typeof u === 'string' && same(u));
}

/** agy 自己（命令行）的会话：--conversation 能接着做。桌面版（antigravity）、IDE 的接不上 */
const agCliRow = (r: any) => r.app_data_dir == null || r.app_data_dir === '' || r.app_data_dir === 'antigravity-cli';

/** 只读到半行的 JSON 里 "content" 的开头一段（解不出为 undefined） */
export function partialContent(line: string): string | undefined {
  const m = /"content"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(line);
  if (!m) return undefined;
  let body = m[1];
  // 结尾可能断在转义的中间（\u12、单独的 \）：去掉几个字符再试
  for (let k = 0; k < 8 && body; k++) {
    try { return JSON.parse(`"${body}"`) as string; } catch { body = body.slice(0, -1); }
  }
  return undefined;
}

/** Antigravity 记录开头：第一句用户的话（去掉包装的）、第一条记录的时间 */
function agHead(text: string): { prompt?: string; first?: number } {
  const o: ReturnType<typeof agHead> = {};
  for (const l of text.split('\n')) {
    if (!l.trim()) continue;
    let j: any;
    try { j = JSON.parse(l); } catch {
      // 第一句话特别长（只读到半行）：用读到的开头一段（认 AGA 的话只看开头的说明和提示词）
      if (!o.prompt && /"source"\s*:\s*"USER(?:_EXPLICIT)?"/.test(l)) {
        const c = cleanUserText('ag', partialContent(l) ?? '');
        if (c) o.prompt = c;
      }
      continue;
    }
    if (o.first == null) o.first = parseTime(j?.created_at);
    if (!o.prompt && (j?.source === 'USER_EXPLICIT' || j?.source === 'USER') && str(j.content)?.trim()) {
      const c = cleanUserText('ag', j.content);
      if (c) o.prompt = c;
    }
    if (o.prompt) break;
  }
  return o;
}

/**
 * Antigravity：~/.gemini/antigravity-cli/conversation_summaries.db（要 SQLite），记录在 brain/<会话>/.system_generated/logs/transcript.jsonl。
 * 这个表里也有桌面版的会话（app_data_dir = antigravity）：agy 接不上，算在“别处”
 */
export async function listAntigravity(o: ListOptions): Promise<HistList> {
  const out = empty();
  if (!o.sql) return { ...out, reason: 'no-sqlite' };
  const file = join(o.home, 'conversation_summaries.db');
  if (!existsSync(file)) return out;
  const info = await o.sql(file, 'PRAGMA table_info(conversation_summaries)');
  const have = new Set((info ?? []).map((c: any) => c?.name).filter((n: unknown) => typeof n === 'string'));
  if (!have.has('conversation_id') || !have.has('workspace_uris')) return { ...out, reason: info ? undefined : 'unreadable' };
  const rows = await o.sql(file, `SELECT ${AG_COLS.filter((c) => have.has(c)).join(', ')} FROM conversation_summaries`);
  if (!rows) return { ...out, reason: 'unreadable' };
  const ok = rows.filter((r) => agRowOk(r, o.same) && !o.own(r.conversation_id));
  if (o.countOnly) { for (const r of ok) out.elsewhere.add(r.conversation_id); return out; }
  const mine = ok.filter(agCliRow);
  for (const r of ok) if (!agCliRow(r)) out.elsewhere.add(r.conversation_id);
  const time = (r: any) => parseTime(r.last_modified_time) ?? 0;
  mine.sort((a, b) => time(b) - time(a));
  const b = new Budget(o.ms ?? 5000, o.files ?? 400);
  const heads = await mapLimit(mine, 12, async (r) => {
    if (!b.ok()) return null;
    const f = agLogFile(o.home, r.conversation_id);
    if ('missing' in f) return undefined;
    const text = await readHead(f.file, 65536);
    return text == null ? undefined : { ...agHead(text), m: (await mtimeAsync(f.file)) ?? 0 };
  });
  let unseen = 0;
  for (let i = 0; i < mine.length; i++) {
    const r = mine[i];
    const h = heads[i];
    if (h === null) { unseen++; continue; }
    // 记录文件不在：接不上，也算在“别处”
    if (!h) { out.elsewhere.add(r.conversation_id); continue; }
    if (isAgaPrompt(h.prompt)) continue;
    const title = oneLine(str(r.title) || str(r.preview) || h.prompt || '');
    if (!h.prompt && !title) continue;
    out.seen.add(r.conversation_id);
    if (out.cands.length >= o.cap) continue;
    const updatedAt = time(r) || h.m || Date.now();
    out.cands.push({ id: r.conversation_id, title, createdAt: Math.min(h.first ?? updatedAt, updatedAt), updatedAt });
  }
  out.found = out.seen.size;
  if (unseen) out.more = true;
  return out;
}

export const LISTERS: Record<HistoryAgent, (o: ListOptions) => Promise<HistList>> = { cc: listClaude, cx: listCodex, ag: listAntigravity };

// ---------- 转换成消息 ----------

/** 转换时最多留这么多条、这么大（JSON 字节） */
export const HISTORY_LIMITS = { entries: 300, bytes: 160 * 1024, userText: 4000, agentText: 8000, tools: 40 } as const;

type Read = { read: TailRead; more: boolean } | { missing: 'missing' | 'zstd' };

/** 转换规则的版本：改了转换（比如新认出 Codex 桌面版的指令）时加 1，存着的旧结果打开时重新转换 */
export const HISTORY_CONVERT = 2;

/** 找到并读导入的会话的记录（结尾 2MB）；位置都用格式检查过的编号拼出来，读之前确认还在数据目录下面 */
async function readImported(imp: TaskImport, near: number): Promise<Read> {
  try {
    if (imp.agent === 'cc') {
      if (!imp.dir || !CLAUDE_DIR_RE.test(imp.dir) || !TRANSCRIPT_IDS.session.test(imp.session)) return { missing: 'missing' };
      const root = join(imp.home, 'projects');
      const real = confined(join(root, imp.dir, `${imp.session}.jsonl`), root);
      if (!real) return { missing: 'missing' };
      return { read: readTailLocal(real, TRANSCRIPT_LIMITS.bytes), more: false };
    }
    if (imp.agent === 'cx') {
      if (!TRANSCRIPT_IDS.threadId.test(imp.session)) return { missing: 'missing' };
      const root = join(imp.home, 'sessions');
      const hit = findCodexFile(root, imp.session, near);
      const real = hit && confined(hit.file, root);
      if (!hit || !real) return { missing: 'missing' };
      if (real.endsWith('.zst')) {
        if (!zstdAvailable()) return { missing: 'zstd' };
        return { read: await readZstdLocal(real, TRANSCRIPT_LIMITS.bytes, true), more: hit.pages > 1 };
      }
      return { read: readTailLocal(real, TRANSCRIPT_LIMITS.bytes, true), more: hit.pages > 1 };
    }
    const f = agLogFile(imp.home, imp.session);
    if ('missing' in f) return { missing: 'missing' };
    return { read: readTailLocal(f.file, TRANSCRIPT_LIMITS.bytes), more: false };
  } catch {
    return { missing: 'missing' };
  }
}

/** 记录 → 条目：只留用户的话（去掉软件塞进去的）、agent 的回复和工具调用；工具结果、系统消息不留 */
export function importEntries(agent: HistoryAgent, lines: string[], id: string, meta?: any): TranscriptEntry[] {
  let all: TranscriptEntry[];
  if (agent === 'cc') {
    // 子 agent（sidechain）的记录、压缩后的摘要不是这段对话
    all = claudeEntries(lines.filter((l) => !l.includes('"isSidechain":true') && !l.includes('"isCompactSummary":true')));
  } else if (agent === 'cx') all = codexEntries(lines, id, meta);
  else all = antigravityEntries(lines);
  const out: TranscriptEntry[] = [];
  for (const e of all) {
    if (e.role === 'user') {
      const text = cleanUserText(agent, e.text ?? '');
      if (text) out.push({ ...e, text });
    } else if (e.role === 'assistant' && agent === 'cx' && e.text) {
      const text = cleanCodexReply(e.text);
      if (text.trim()) out.push({ ...e, text });
    } else if (e.role === 'assistant' || e.role === 'tool') out.push(e);
  }
  return out;
}

// 指令的属性 {a="…" b="…"}：引号里可以有 }；不认反斜杠转义（Codex 写 Windows 路径时反斜杠是原样的，路径里不会有引号）
const DIRECTIVE_ATTRS = String.raw`\{(?:[^}"]|"[^"]*")*\}`;
const LEAF_DIRECTIVE_RE = new RegExp(String.raw`^\s*::[A-Za-z][\w-]*${DIRECTIVE_ATTRS}\s*$`);
const CONTAINER_OPEN_RE = new RegExp(String.raw`^\s*:::[A-Za-z][\w-]*${DIRECTIVE_ATTRS}\s*$`);
const CITATION_RE = new RegExp(String.raw`:codex-file-citation(${DIRECTIVE_ATTRS})`, 'g');

/**
 * Codex 桌面版回复里它自己的指令（不是 Markdown，AGA 显示出来是一串原文）：
 * - 行内的文件引用 :codex-file-citation{path="…"} 换成 `路径`
 * - 独占一行的 ::code-comment{…}、::browser-complete{…}、::created-thread{…} 去掉
 * - 容器 :::writing{…} … ::: 的开头、结尾两行去掉（里面的内容留着）；只去掉配得上开头的结尾
 * 代码块（``` 或 ~~~，按 CommonMark：同样的字符、至少一样长才结束）里的不动
 */
export function cleanCodexReply(s: string): string {
  if (!s.includes('::') && !s.includes(':codex-file-citation')) return s;
  let fence: { ch: string; n: number } | null = null;
  let open = 0;
  const out: string[] = [];
  for (const line of s.split('\n')) {
    const f = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line.replace(/\r$/, ''));
    if (fence) {
      if (f && f[1][0] === fence.ch && f[1].length >= fence.n && !f[2].trim()) fence = null;
      out.push(line);
      continue;
    }
    if (f && !(f[1][0] === '`' && f[2].includes('`'))) { fence = { ch: f[1][0], n: f[1].length }; out.push(line); continue; }
    if (LEAF_DIRECTIVE_RE.test(line)) continue;
    if (CONTAINER_OPEN_RE.test(line)) { open++; continue; }
    if (open > 0 && /^\s*:{3,}\s*$/.test(line)) { open--; continue; }
    out.push(line.replace(CITATION_RE, (_m, attrs: string) => {
      const p = /(?:^\{|\s)path="([^"]*)"/.exec(attrs)?.[1];
      return p ? `\`${p}\`` : '';
    }));
  }
  return out.join('\n');
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

/** 条目 → AGA 的消息：每句用户的话一条；它后面 agent 的回复和工具调用合成一条（像 AGA 自己的一次运行） */
export function entriesToMessages(agent: HistoryAgent, entries: TranscriptEntry[], newId: () => string, fallbackAt: number): Message[] {
  const out: Message[] = [];
  let at = fallbackAt;
  let cur: { texts: string[]; tools: { name: string; detail: string }[]; first: number; last: number } | null = null;
  const flush = () => {
    if (!cur) return;
    if (cur.texts.length || cur.tools.length) {
      const m: AgentMessage = {
        kind: 'agent', id: newId(), at: cur.first, agent, role: 'exec', status: 'done', hist: true,
        text: clip(cur.texts.join('\n\n'), HISTORY_LIMITS.agentText), tools: cur.tools.slice(-HISTORY_LIMITS.tools), warnings: [], endedAt: cur.last,
      };
      out.push(m);
    }
    cur = null;
  };
  for (const e of entries) {
    if (e.at) at = e.at;
    if (e.role === 'user') {
      flush();
      const last = out[out.length - 1];
      // 连着几块用户内容（文字 + 图片）合成一条
      if (last?.kind === 'user') last.text = clip(`${last.text}\n\n${e.text ?? ''}`, HISTORY_LIMITS.userText);
      else out.push({ kind: 'user', id: newId(), at, text: clip(e.text ?? '', HISTORY_LIMITS.userText) } satisfies UserMessage);
      continue;
    }
    cur ??= { texts: [], tools: [], first: at, last: at };
    cur.last = at;
    if (e.role === 'assistant' && e.text?.trim()) cur.texts.push(e.text.trim());
    else if (e.role === 'tool' && e.tool) cur.tools.push({ name: e.tool.name, detail: e.tool.detail });
  }
  flush();
  return out;
}

/**
 * 导入的会话 → 消息：开头一条说明从哪导入的；只显示最近一段时多一条“更早的没显示”；读不到记录时说明原因（任务照样能接着做）。
 * near = 会话开始的时间（Codex 先看那几天的目录）；before = 只要这之前的记录（任务里已经有之后在 AGA 里接着做的消息时）
 */
export async function historyMessages(imp: TaskImport, near: number, newId: () => string, before?: number): Promise<Message[]> {
  const note = (key: string, at: number, vars?: Record<string, string>): NoteMessage => ({ kind: 'note', id: newId(), at, key, ...(vars ? { vars } : {}) });
  const r = await readImported(imp, near);
  if ('missing' in r) return [note('hist.from', near, { agent: imp.agent }), note(r.missing === 'zstd' ? 'hist.zstd' : 'hist.missing', near)];
  const lines = r.read.text.split('\n').filter((l) => l.trim());
  let meta: any;
  if (imp.agent === 'cx' && r.read.head) { try { meta = JSON.parse(r.read.head)?.payload; } catch { /* 不按它过滤 */ } }
  const all = importEntries(imp.agent, lines, imp.session, meta).filter((e) => !before || !e.at || e.at < before);
  const b = boundEntries(all, HISTORY_LIMITS.entries, HISTORY_LIMITS.bytes);
  const msgs = entriesToMessages(imp.agent, b.entries, newId, near);
  const first = msgs[0]?.at ?? near;
  const head: Message[] = [note('hist.from', first, { agent: imp.agent })];
  // 文字截短不算：只有前面确实还有记录（文件只读了结尾、有更早的分页、条数或大小超了）时才说
  if (r.read.cut || r.more || b.entries.length < all.length) head.push(note('hist.earlier', first));
  return [...head, ...msgs];
}
