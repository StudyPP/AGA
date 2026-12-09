// 从各个 agent 软件的记录里找用户用过的项目文件夹，让用户一次导入到 AGA 的侧栏。
// 只读这些软件记下的路径、时间和会话数，不读会话内容。每个读取都限时、限文件数，出错就跳过。
import { createReadStream, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { copyFile, mkdtemp, open, rm, stat } from 'node:fs/promises';
import * as zlib from 'node:zlib';
import { homedir, tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import type { AgentId, ProjectCandidate } from '../shared/types.ts';
import { isDir, platform, toAgentPath, winHome, type Platform } from './platform.ts';

/** 读到的一条原始记录：路径还是各软件自己的写法 */
export interface RawHit { raw: string; agent: AgentId; sessions?: number; lastUsed?: number }

/** 每个读取器的预算：超时或读的文件太多就停 */
export class Budget {
  private deadline: number;
  constructor(ms: number, private files: number) { this.deadline = Date.now() + ms; }
  ok(): boolean { return Date.now() < this.deadline && this.files-- > 0; }
  /** 还没超时 */
  alive(): boolean { return Date.now() < this.deadline; }
  /** 还剩多少个文件的额度 */
  get left(): number { return Math.max(0, this.files); }
}

/** 把 total 个额度分给几个目录：少的先拿够，剩下的平分给多的，每个目录至少 min 个 */
export function fairShares(counts: number[], total: number, min = 20): number[] {
  const out = new Array<number>(counts.length).fill(0);
  const order = counts.map((n, i) => i).sort((a, b) => counts[a] - counts[b]);
  let rest = total;
  order.forEach((i, k) => {
    const even = Math.floor(rest / (order.length - k));
    out[i] = Math.min(counts[i], Math.max(min, even));
    rest = Math.max(0, rest - out[i]);
  });
  return out;
}

// ---------- 小工具 ----------

const listDir = (p: string): string[] => { try { return readdirSync(p); } catch { return []; } };
const mtimeOf = (p: string): number | undefined => { try { return statSync(p).mtimeMs; } catch { return undefined; } };
const readText = (p: string): string | null => { try { return readFileSync(p, 'utf8').replace(/^\uFEFF/, ''); } catch { return null; } };
const readJson = (p: string): any => { const s = readText(p); if (s == null) return null; try { return JSON.parse(s); } catch { return null; } };
const mtimeAsync = (p: string): Promise<number | undefined> => stat(p).then((x) => x.mtimeMs, () => undefined);

/** 并发处理（WSL 读 Windows 盘上的文件很慢，一个个读要几秒） */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (x: T, i: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); } };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/** 宽松地解析 JSONC：去掉注释和结尾多余的逗号 */
export function parseJsonc(s: string): any {
  let out = '';
  let inStr = false;
  for (let i = 0; i < s.length;) {
    const c = s[i];
    if (inStr) {
      out += c;
      if (c === '\\') { out += s[i + 1] ?? ''; i += 2; continue; }
      if (c === '"') inStr = false;
      i++;
      continue;
    }
    if (c === '"') { inStr = true; out += c; i++; continue; }
    if (c === '/' && s[i + 1] === '/') { while (i < s.length && s[i] !== '\n') i++; continue; }
    if (c === '/' && s[i + 1] === '*') { const e = s.indexOf('*/', i + 2); i = e < 0 ? s.length : e + 2; continue; }
    out += c;
    i++;
  }
  return JSON.parse(out.replace(/^\uFEFF/, '').replace(/,(\s*[}\]])/g, '$1'));
}

/** 一段会话记录里第一个 "cwd" 的值 */
function cwdIn(buf: Buffer): string | null {
  try {
    const m = /"cwd"\s*:\s*("(?:[^"\\]|\\.)*")/.exec(buf.toString('utf8'));
    const v = m ? JSON.parse(m[1]) : null;
    return typeof v === 'string' && v ? v : null;
  } catch {
    return null;
  }
}

/** 在文件开头一段里找第一个 "cwd"（会话记录的第一行可能很长，不整行解析） */
export async function cwdFromHead(file: string, bytes = 65536): Promise<string | null> {
  let fh: Awaited<ReturnType<typeof open>> | undefined;
  try {
    fh = await open(file, 'r');
    const buf = Buffer.alloc(bytes);
    const { bytesRead } = await fh.read(buf, 0, bytes, 0);
    return cwdIn(buf.subarray(0, bytesRead));
  } catch {
    return null;
  } finally {
    await fh?.close().catch(() => {});
  }
}

/** Node 22.15+ / Electron 才能解 zstd */
const zstd = (zlib as any).createZstdDecompress as (() => NodeJS.ReadWriteStream & { destroy(): void }) | undefined;
export const canZstd = typeof zstd === 'function';

/** 同上，读 zstd 压缩的会话记录（.jsonl.zst）：只解开头一段 */
export function cwdFromZstHead(file: string, bytes = 65536): Promise<string | null> {
  if (!zstd) return Promise.resolve(null);
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let n = 0;
    let done = false;
    const src = createReadStream(file, { highWaterMark: 16384 });
    const z = zstd();
    const finish = () => {
      if (done) return;
      done = true;
      src.destroy();
      z.destroy();
      resolve(cwdIn(Buffer.concat(chunks).subarray(0, bytes)));
    };
    z.on('data', (c: Buffer) => { chunks.push(c); n += c.length; if (n >= bytes) finish(); });
    z.on('end', finish);
    z.on('error', finish);
    src.on('error', finish);
    src.pipe(z);
  });
}

/** Codex config.toml 里 [projects."路径"] 的路径 */
export function tomlProjectKeys(toml: string): string[] {
  const out: string[] = [];
  const re = /^\s*\[\s*projects\s*\.\s*("(?:[^"\\]|\\.)*"|'[^']*')\s*\]/gm;
  for (let m; (m = re.exec(toml));) {
    const q = m[1];
    if (q.startsWith("'")) { out.push(q.slice(1, -1)); continue; }
    try { out.push(JSON.parse(q)); } catch { out.push(q.slice(1, -1).replace(/\\\\/g, '\\')); }
  }
  return out;
}

// ---------- 读取器：每个 agent 一个，home 作为参数，方便测试 ----------

/** Claude Code：~/.claude.json 的 projects，和 ~/.claude/projects/<目录>/*.jsonl 会话记录 */
export async function readClaude(home: string, b: Budget): Promise<RawHit[]> {
  const out: RawHit[] = [];
  const j = readJson(join(home, '.claude.json'));
  if (j?.projects && typeof j.projects === 'object') for (const k of Object.keys(j.projects)) out.push({ raw: k, agent: 'cc' });
  const root = join(home, '.claude', 'projects');
  // ssh-<id>：桌面版在远程主机上开的会话，路径是那台机器上的，跳过
  // 先把每个目录列全（会话数就是文件数），额度只花在 stat 上
  const dirs = listDir(root).filter((d) => !d.startsWith('ssh-'))
    .map((d) => ({ dir: join(root, d), names: b.alive() ? listDir(join(root, d)).filter((f) => f.endsWith('.jsonl')) : [] }))
    .filter((x) => x.names.length);
  // 每个目录分一份额度：一个会话特别多的目录不会把别的目录挤掉
  const shares = fairShares(dirs.map((x) => x.names.length), b.left);
  const found = await mapLimit(dirs, 8, async ({ dir, names }, i): Promise<RawHit | null> => {
    if (!b.alive()) return null;
    const files = (await mapLimit(names.slice(0, shares[i]), 16, async (f) => ({ f, m: b.alive() ? await mtimeAsync(join(dir, f)) : undefined })))
      .filter((x): x is { f: string; m: number } => x.m != null).sort((x, y) => y.m - x.m);
    // 只看了一部分文件时，目录的修改时间能补上最近新建的会话
    const lastUsed = Math.max(files[0]?.m ?? 0, (names.length > files.length ? await mtimeAsync(dir) : 0) ?? 0) || undefined;
    // 目录名是把路径里的符号都换成 - 得到的，换不回去：从会话记录里读 cwd
    for (const f of (files.length ? files.map((x) => x.f) : names).slice(0, 3)) {
      const cwd = await cwdFromHead(join(dir, f));
      if (cwd) return { raw: cwd, agent: 'cc', sessions: names.length, lastUsed };
    }
    return null;
  });
  return [...out, ...found.filter((x): x is RawHit => !!x)];
}

/** Node 自带的 SQLite（Node 22.13+ / Electron 才有）；没有时为 null */
let sqliteMod: Promise<any> | null = null;
export function sqliteModule(): Promise<any> {
  // 变量写法：Node 20 的类型里没有这个模块，打包时也不去解析它
  const spec = 'node:sqlite';
  return (sqliteMod ??= import(spec).then((m) => m?.DatabaseSync ?? null, () => null));
}

/** 这个运行环境能不能读 SQLite */
export const hasSqlite = async (): Promise<boolean> => !!(await sqliteModule());

/**
 * 只读打开一个 SQLite 数据库，交给 fn；读不了（没有 SQLite、文件不在、出错）返回 null。
 * WSL 里打开 /mnt 下的数据库会报 disk I/O error：这时复制一份（连同 -wal）到临时目录再读，不超过 maxBytes
 */
export async function withSqlite<T>(file: string, fn: (db: any) => T, maxBytes = 32 * 1024 * 1024): Promise<T | null> {
  if (!existsSync(file)) return null;
  const DatabaseSync = await sqliteModule();
  if (!DatabaseSync) return null;
  try {
    const db = new DatabaseSync(file, { readOnly: true });
    try { return fn(db); } finally { db.close(); }
  } catch { /* 复制一份再读 */ }
  const size = (await stat(file).catch(() => null))?.size ?? Infinity;
  if (size > maxBytes) return null;
  let tmp: string | undefined;
  try {
    tmp = await mkdtemp(join(tmpdir(), 'aga-sqlite-'));
    const copy = join(tmp, 'db.sqlite');
    await copyFile(file, copy);
    await copyFile(`${file}-wal`, `${copy}-wal`).catch(() => {});
    const db = new DatabaseSync(copy);
    try { return fn(db); } finally { db.close(); }
  } catch {
    return null;
  } finally {
    if (tmp) await rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

/** 读 Codex 的会话表；读不了返回 null */
const readCodexDb = (file: string): Promise<RawHit[] | null> => withSqlite(file, queryCodexDb).then((r) => r ?? null);

/** Codex 线程的来源：交互的（vscode = 桌面版 / IDE，cli = 终端）才算；exec、mcp、子 agent（{"subagent":…}）不算 */
export function codexSourceOk(source: unknown): boolean {
  if (source == null || source === '') return true;
  if (typeof source !== 'string') return false;
  const s = source.trim();
  return !s.startsWith('{') && !s.startsWith('"{') && s !== 'exec' && s !== 'mcp';
}

/** Codex 会话表里的一行是不是用户自己的会话（不看文件夹、内容）：归档的、AGA 开的、子 agent、exec / mcp 都不是。
 *  导入对话框的会话数和“导入以前的会话”用同一个规则，两边的数对得上 */
export function codexUserThread(r: any): boolean {
  if (!r || Number(r.archived) || r.originator === 'aga' || !codexSourceOk(r.source)) return false;
  return !r.attached_thread_parent_id && r.thread_source !== 'subagent';
}

const CODEX_FILTER_COLS = ['source', 'archived', 'originator', 'attached_thread_parent_id', 'thread_source'];

export function queryCodexDb(db: any): RawHit[] | null {
  // 只读用得到的列（旧版本的表里没有的列不读，也就不按它过滤）
  const have = new Set((db.prepare('PRAGMA table_info(threads)').all() as { name: unknown }[]).map((c) => c.name));
  const cols = ['cwd', 'updated_at', ...CODEX_FILTER_COLS.filter((c) => have.has(c))];
  const rows = db.prepare(`SELECT ${cols.join(', ')} FROM threads`).all() as Record<string, unknown>[];
  const per = new Map<string, { n: number; t: number }>();
  for (const r of rows) {
    if (typeof r.cwd !== 'string' || !r.cwd) continue;
    const cur = per.get(r.cwd) ?? { n: 0, t: 0 };
    if (codexUserThread(r)) cur.n++;
    // 时间按所有线程算（文件夹最近用过）
    const t = Number(r.updated_at);
    if (t > cur.t) cur.t = t;
    per.set(r.cwd, cur);
  }
  const out: RawHit[] = [];
  for (const [cwd, v] of per) out.push({ raw: cwd, agent: 'cx', sessions: v.n || undefined, lastUsed: v.t > 0 ? (v.t < 1e12 ? v.t * 1000 : v.t) : undefined });
  return out.length ? out : null;
}

/** Codex：config.toml 里信任过的文件夹，和会话记录（有 SQLite 时读 state_N.sqlite，否则扫最近的 rollout 文件） */
export async function readCodex(home: string, b: Budget, o: { sqlite?: boolean; maxRollouts?: number } = {}): Promise<RawHit[]> {
  const out: RawHit[] = [];
  const base = join(home, '.codex');
  const toml = readText(join(base, 'config.toml'));
  if (toml) for (const k of tomlProjectKeys(toml)) out.push({ raw: k, agent: 'cx' });
  if (o.sqlite !== false) {
    const db = listDir(base).filter((f) => /^state_\d+\.sqlite$/.test(f)).sort((x, y) => Number(y.match(/\d+/)![0]) - Number(x.match(/\d+/)![0]))[0];
    const rows = db ? await readCodexDb(join(base, db)) : null;
    if (rows) return [...out, ...rows];
  }
  // sessions/YYYY/MM/DD/rollout-*.jsonl（旧的会压缩成 .jsonl.zst），按日期从新到旧
  const per = new Map<string, { n: number; t: number }>();
  let left = o.maxRollouts ?? 400;
  const desc = (p: string) => listDir(p).sort().reverse();
  const root = join(base, 'sessions');
  const files: string[] = [];
  scan: for (const y of desc(root)) {
    for (const m of desc(join(root, y))) {
      for (const d of desc(join(root, y, m))) {
        const dir = join(root, y, m, d);
        for (const f of desc(dir)) {
          const zst = /^rollout-.*\.jsonl\.zst$/.test(f);
          if (!zst && !/^rollout-.*\.jsonl$/.test(f)) continue;
          // 解不了 zstd 的也算进额度，免得把所有日期目录都列一遍
          if (left-- <= 0 || !b.ok()) break scan;
          if (!zst || canZstd) files.push(join(dir, f));
        }
      }
    }
  }
  const read = await mapLimit(files, 16, async (file) => ({
    cwd: await (file.endsWith('.zst') ? cwdFromZstHead(file) : cwdFromHead(file)),
    t: (await mtimeAsync(file)) ?? 0,
  }));
  for (const { cwd, t } of read) {
    if (!cwd) continue;
    const cur = per.get(cwd);
    per.set(cwd, { n: (cur?.n ?? 0) + 1, t: Math.max(cur?.t ?? 0, t) });
  }
  for (const [cwd, v] of per) out.push({ raw: cwd, agent: 'cx', sessions: v.n, lastUsed: v.t || undefined });
  return out;
}

/** Antigravity：~/.gemini/config/projects/*.json 的 folderUri */
export function readAntigravity(home: string, b: Budget): RawHit[] {
  const out: RawHit[] = [];
  const dir = join(home, '.gemini', 'config', 'projects');
  for (const f of listDir(dir)) {
    if (!f.endsWith('.json') || !b.ok()) continue;
    const p = readJson(join(dir, f));
    const t = mtimeOf(join(dir, f));
    for (const r of p?.projectResources?.resources ?? []) {
      if (typeof r?.folderUri === 'string') out.push({ raw: r.folderUri, agent: 'ag', lastUsed: t });
    }
  }
  return out;
}

/** Cursor：workspaceStorage/<哈希>/workspace.json 的 folder（三个系统的位置都试一下） */
export function readCursor(home: string, b: Budget): RawHit[] {
  const out: RawHit[] = [];
  const roots = ['AppData/Roaming/Cursor/User/workspaceStorage', 'Library/Application Support/Cursor/User/workspaceStorage', '.config/Cursor/User/workspaceStorage'];
  for (const r of roots) {
    const root = join(home, r);
    for (const h of listDir(root)) {
      if (!b.ok()) break;
      const w = readJson(join(root, h, 'workspace.json'));
      if (typeof w?.folder !== 'string') continue;
      out.push({ raw: w.folder, agent: 'cu', lastUsed: mtimeOf(join(root, h, 'state.vscdb')) ?? mtimeOf(join(root, h, 'workspace.json')) });
    }
  }
  return out;
}

/** Gemini CLI：~/.gemini/trustedFolders.json 的键 */
export function readGeminiCli(home: string): RawHit[] {
  const j = readJson(join(home, '.gemini', 'trustedFolders.json'));
  return j && typeof j === 'object' && !Array.isArray(j) ? Object.keys(j).map((raw) => ({ raw, agent: 'gm' })) : [];
}

/** GitHub Copilot CLI：~/.copilot/config.json 的 trusted_folders（文件里可能有注释） */
export function readCopilot(home: string): RawHit[] {
  const s = readText(join(home, '.copilot', 'config.json'));
  if (!s) return [];
  let j: any;
  try { j = parseJsonc(s); } catch { return []; }
  const list = j?.trusted_folders ?? j?.trustedFolders;
  return Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string').map((raw) => ({ raw, agent: 'cp' })) : [];
}

/** OpenCode：~/.local/share/opencode/storage/project/*.json 的 worktree */
export function readOpenCode(home: string, b: Budget): RawHit[] {
  const out: RawHit[] = [];
  const dir = join(home, '.local', 'share', 'opencode', 'storage', 'project');
  for (const f of listDir(dir)) {
    if (!f.endsWith('.json') || !b.ok()) continue;
    const p = readJson(join(dir, f));
    if (typeof p?.worktree !== 'string' || p.worktree === '/') continue;
    const t = Number(p?.time?.updated);
    out.push({ raw: p.worktree, agent: 'oc', lastUsed: t > 0 ? (t < 1e12 ? t * 1000 : t) : mtimeOf(join(dir, f)) });
  }
  return out;
}

// ---------- 路径换算 ----------

/** 各软件的写法统一成三种：Windows 盘符路径、本系统的 / 路径、某个 WSL 发行版里的路径 */
export type ParsedPath =
  | { t: 'win'; drive: string; rest: string[] }
  | { t: 'posix'; path: string }
  | { t: 'wsl'; distro: string; path: string };

const cleanPosix = (p: string) => posix.normalize(p).replace(/(.)\/+$/, '$1');

/** 认出一条路径的写法：file:// 链接、C:/ 和 C:\、/mnt/c/x、wsl:发行版:/x、\\wsl.localhost\发行版\x */
export function parseAgentPath(raw: string, plat: Platform): ParsedPath | null {
  let s = raw.trim().replace(/^"(.*)"$/, '$1');
  if (!s) return null;
  // Cursor 打开 WSL 里的文件夹：vscode-remote://wsl+Ubuntu/home/me/x
  const remote = /^vscode-remote:\/\/wsl(?:\+|%2B)([^/]+)(\/.*)?$/i.exec(s);
  if (remote) return { t: 'wsl', distro: decodeURIComponent(remote[1]), path: cleanPosix(safeDecode(remote[2] ?? '/')) };
  if (/^[a-z][\w+.-]+:\/\//i.test(s) && !/^file:/i.test(s)) return null;
  const file = /^file:\/\/([^/]*)(\/.*)?$/i.exec(s);
  if (file) {
    const host = file[1];
    const p = safeDecode(file[2] ?? '/');
    if (host && !/^localhost$/i.test(host)) {
      // file://wsl.localhost/Ubuntu/home/me/x；其他网络共享不管
      if (!/^wsl(?:\.localhost|\$)$/i.test(host)) return null;
      s = `//${host}${p}`;
    } else s = /^\/[A-Za-z]:/.test(p) ? p.slice(1) : p;
  }
  // \\?\UNC\wsl.localhost\... 和 \\?\C:\...（Codex 会这样记）：换成普通写法
  s = s.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '');
  const wslKey = /^wsl:([^:\\/]+):(\/.*)$/i.exec(s);
  if (wslKey) return { t: 'wsl', distro: wslKey[1], path: cleanPosix(wslKey[2]) };
  const unc = /^[\\/]{2}wsl(?:\.localhost|\$)[\\/]([^\\/]+)(?:[\\/](.*))?$/i.exec(s);
  if (unc) return { t: 'wsl', distro: unc[1], path: cleanPosix(`/${(unc[2] ?? '').replace(/\\/g, '/')}`) };
  const drive = /^([A-Za-z]):(?:[\\/](.*))?$/.exec(s);
  if (drive) return { t: 'win', drive: drive[1].toUpperCase(), rest: (drive[2] ?? '').split(/[\\/]+/).filter((x) => x && x !== '.') };
  if (plat === 'wsl' || plat === 'windows') {
    const mnt = /^\/mnt\/([a-z])(?:\/(.*))?$/i.exec(s);
    if (mnt) return { t: 'win', drive: mnt[1].toUpperCase(), rest: (mnt[2] ?? '').split('/').filter((x) => x && x !== '.') };
  }
  if (s.startsWith('/') && !s.startsWith('//')) return { t: 'posix', path: cleanPosix(s) };
  return null;
}

function safeDecode(s: string): string {
  try { return decodeURIComponent(s); } catch { return s; }
}

/** 换成本进程能打开的路径；kind = wsl 表示文件夹在 WSL 发行版里。本机打不开的返回 null */
export function toLocal(p: ParsedPath, plat: Platform, distro?: string): { local: string; kind: 'local' | 'wsl' } | null {
  if (plat === 'wsl') {
    if (p.t === 'win') return { local: `/mnt/${p.drive.toLowerCase()}${p.rest.length ? `/${p.rest.join('/')}` : ''}`, kind: 'local' };
    if (p.t === 'posix') return { local: p.path, kind: 'wsl' };
    // 别的发行版里的文件夹，这里看不到
    return distro && p.distro.toLowerCase() === distro.toLowerCase() ? { local: p.path, kind: 'wsl' } : null;
  }
  if (plat === 'windows') {
    if (p.t === 'win') return { local: `${p.drive}:\\${p.rest.join('\\')}`, kind: 'local' };
    if (p.t === 'wsl') return { local: `\\\\wsl.localhost\\${p.distro}${p.path === '/' ? '' : p.path.replace(/\//g, '\\')}`, kind: 'wsl' };
    return null;
  }
  return p.t === 'posix' ? { local: p.path, kind: 'local' } : null;
}

/** 去重用的键：Windows 盘上（和 Mac）不分大小写，Linux 路径分大小写 */
export function pathKey(local: string, plat: Platform): string {
  if (plat === 'mac') return local.toLowerCase();
  if (plat === 'wsl') return /^\/mnt\/[a-z](\/|$)/.test(local) ? local.toLowerCase() : local;
  if (plat === 'windows') {
    const unc = /^(\\\\wsl\.localhost\\[^\\]+)(.*)$/i.exec(local);
    return unc ? unc[1].toLowerCase() + unc[2] : local.toLowerCase();
  }
  return local;
}

/** 临时目录、各软件自己的配置目录、Codex 应用给“没有项目的聊天”建的文件夹：不算项目 */
export function isTempPath(local: string, tmp?: string): boolean {
  const p = local.replace(/\\/g, '/').replace(/^\/\/wsl(?:\.localhost|\$)\/[^/]+/i, '').toLowerCase();
  if (tmp) {
    const t = tmp.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    if (t && (p === t || p.startsWith(`${t}/`))) return true;
  }
  return [
    /^\/(var\/)?tmp(\/|$)/,
    /^\/private\/(var\/)?tmp(\/|$)/,
    /^(\/private)?\/var\/folders\//,
    /\/appdata\/local\/temp(\/|$)/,
    /\/\.chatgpt-projects(\/|$)/,
    /\/documents\/codex\/\d{4}-\d{2}-\d{2}(\/|$)/,
    /\/aga-worktrees(\/|$)/,
    // WSL 里的 AGA 放在 /mnt/<盘> 上的独立副本
    /\/\.aga-worktrees(\/|$)/,
    /\/\.(claude|codex|gemini|copilot|cursor|aga)(\/|$)/,
  ].some((re) => re.test(p));
}

/** Windows 盘上全小写的路径（Codex 会这样记）：按磁盘上的真实名字恢复大小写；找不到就原样返回 */
export function realCase(local: string, plat: Platform): string {
  const m = plat === 'wsl' ? /^(\/mnt\/[a-z])((?:\/[^/]+)+)$/.exec(local) : plat === 'windows' ? /^([A-Za-z]:)((?:\\[^\\]+)+)$/.exec(local) : null;
  if (!m || /[A-Z]/.test(m[2])) return local;
  const sep = plat === 'wsl' ? '/' : '\\';
  let cur = m[1];
  for (const seg of m[2].split(sep).filter(Boolean)) {
    const names = listDir(cur + sep);
    const hit = names.includes(seg) ? seg : names.find((n) => n.toLowerCase() === seg.toLowerCase());
    if (!hit) return local;
    cur = `${cur}${sep}${hit}`;
  }
  return cur;
}

/** 盘符根目录、/、/home 这种太浅的位置 */
function isRootish(p: ParsedPath): boolean {
  if (p.t === 'win') return p.rest.length === 0;
  return p.path.split('/').filter(Boolean).length <= 1;
}

// ---------- 汇总 ----------

export interface ScanOptions {
  /** 要找的用户目录（默认本机的和 Windows 的） */
  homes?: string[];
  plat?: Platform;
  /** 当前 WSL 发行版的名字 */
  distro?: string;
  /** 侧栏里已有的项目（agentCwd 写法） */
  existing?: string[];
  /** 本机路径 → 存到设置里的写法（同 orchestrator.project 的 agentCwd） */
  toAgent?: (local: string) => string;
  isDir?: (local: string) => boolean;
  /** 用 SQLite 读 Codex 的会话表（默认读得了就读） */
  sqlite?: boolean;
  readerMs?: number;
  readerFiles?: number;
  tmp?: string;
  /** 保留找不到的文件夹（exists: false） */
  keepMissing?: boolean;
}

/** 把各软件读到的记录合并成一个列表：按文件夹去重，合并来源，过滤掉临时目录、已有的项目，最近用过的在前 */
export function mergeHits(hits: RawHit[], o: ScanOptions & { plat: Platform; homes: string[] }): ProjectCandidate[] {
  const plat = o.plat;
  const toAgent = o.toAgent ?? ((l: string) => l);
  const exists = o.isDir ?? isDir;
  const keyOf = (raw: string) => {
    const p = parseAgentPath(raw, plat);
    const l = p && toLocal(p, plat, o.distro);
    return l ? pathKey(l.local, plat) : null;
  };
  const existing = new Set((o.existing ?? []).map(keyOf).filter((k): k is string => !!k));
  const homes = new Set(o.homes.map(keyOf).filter((k): k is string => !!k));
  const upper = (s: string) => s.replace(/[^A-Z]/g, '').length;

  const map = new Map<string, { local: string; kind: 'local' | 'wsl'; rootish: boolean; sources: Map<AgentId, { sessions?: number; lastUsed?: number }> }>();
  for (const h of hits) {
    const p = parseAgentPath(h.raw, plat);
    if (!p) continue;
    const l = toLocal(p, plat, o.distro);
    if (!l) continue;
    const key = pathKey(l.local, plat);
    let e = map.get(key);
    if (!e) map.set(key, (e = { ...l, rootish: isRootish(p), sources: new Map() }));
    // 有的软件把路径记成全小写：保留大写字母多的那种写法
    else if (upper(l.local) > upper(e.local)) e.local = l.local;
    const s = e.sources.get(h.agent) ?? {};
    if (h.sessions) s.sessions = (s.sessions ?? 0) + h.sessions;
    if (h.lastUsed) s.lastUsed = Math.max(s.lastUsed ?? 0, h.lastUsed);
    e.sources.set(h.agent, s);
  }

  const out: ProjectCandidate[] = [];
  for (const [key, e] of map) {
    if (e.rootish || existing.has(key) || isTempPath(e.local, o.tmp)) continue;
    const sources = [...e.sources].map(([agent, s]) => ({ agent, ...s }));
    // 用户目录本身：只有在里面开过会话才列出来
    if (homes.has(key) && !sources.some((s) => s.sessions)) continue;
    const ok = exists(e.local);
    if (!ok && !o.keepMissing) continue;
    let path: string;
    try { path = toAgent(ok ? realCase(e.local, plat) : e.local); } catch { continue; }
    const lastUsed = Math.max(0, ...sources.map((s) => s.lastUsed ?? 0)) || undefined;
    sources.sort((a, b) => (b.lastUsed ?? 0) - (a.lastUsed ?? 0) || (b.sessions ?? 0) - (a.sessions ?? 0));
    out.push({ path, name: path.split(/[\\/]/).filter(Boolean).pop() ?? path, sources, ...(lastUsed ? { lastUsed } : {}), exists: ok, kind: e.kind });
  }
  return out.sort((a, b) => (b.lastUsed ?? 0) - (a.lastUsed ?? 0) || a.name.localeCompare(b.name));
}

/** 扫一遍各 agent 软件记下的项目文件夹 */
export async function scanAgentProjects(opts: ScanOptions = {}): Promise<ProjectCandidate[]> {
  const plat = opts.plat ?? platform;
  const homes = [...new Set((opts.homes ?? [homedir(), winHome]).filter((h): h is string => !!h))];
  const distro = opts.distro ?? process.env.WSL_DISTRO_NAME;
  const budget = () => new Budget(opts.readerMs ?? 1500, opts.readerFiles ?? 3000);
  const hits: RawHit[] = [];
  const soft = async (f: () => RawHit[] | Promise<RawHit[]>) => {
    try { hits.push(...(await f())); } catch (e) { console.error('[aga] project scan', (e as Error)?.message ?? e); }
    // 让出事件循环，扫描时界面的其他请求还能处理
    await new Promise((r) => setImmediate(r));
  };
  for (const home of homes) {
    await soft(() => readClaude(home, budget()));
    await soft(() => readCodex(home, budget(), { sqlite: opts.sqlite }));
    await soft(() => readAntigravity(home, budget()));
    await soft(() => readCursor(home, budget()));
    await soft(() => readGeminiCli(home));
    await soft(() => readCopilot(home));
    await soft(() => readOpenCode(home, budget()));
  }
  return mergeHits(hits, { ...opts, plat, homes, distro, toAgent: opts.toAgent ?? (plat === platform ? fastAgentPath() : (l) => l), tmp: opts.tmp ?? tmpdir() });
}

/**
 * 存到设置里的写法和“添加项目”一样（toAgentPath）。WSL 里的文件夹每次换算都要运行一次 wslpath，
 * 所以只换算一次根目录（\\wsl.localhost\<发行版>\），其余的拼出来
 */
function fastAgentPath(): (local: string) => string {
  if (platform !== 'wsl') return toAgentPath;
  let root: string | null | undefined;
  return (local) => {
    if (/^\/mnt\/[a-z](\/|$)/.test(local)) return toAgentPath(local);
    if (root === undefined) {
      const r = toAgentPath('/');
      root = /^\\\\wsl(\.localhost|\$)\\[^\\]+\\$/i.test(r) ? r : null;
    }
    return root ? root + local.slice(1).replace(/\//g, '\\') : toAgentPath(local);
  };
}
