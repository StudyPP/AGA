// Office 编辑插件的服务端：读模型、保存（冲突检查 → 打补丁 → 自检 → 锁文件 → 备份 → 原子写）、撤销上一次保存。
// 只在插件打开时由 app.ts 动态加载；路由在 app.ts 里先检查开关（关着回 403 plugin-off）。
// 解析和改写在 worker 线程里做（core.ts / worker.ts）；这里只管磁盘：路径、冲突、备份、写入。
import { createHash, randomBytes } from 'node:crypto';
import { accessSync, closeSync, constants as fsc, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync, writeSync, chmodSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, extname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import type { Settings } from '../../shared/types.ts';
import {
  OFFICE_EDIT_EXTS, OFFICE_EDIT_MAX,
  type OfficeApp, type OfficeBase, type OfficeModelResponse, type OfficeSaveResult, type OfficeWarning,
} from '../../shared/officeEdit.ts';
import { insideProject } from '../files.ts';
import { parseSshUri } from '../ssh.ts';
import { dataDir } from '../store.ts';
import { OfficeError, tooComplex } from './zip.ts';

export { OfficeError };

/** 插件开着没有（默认关；见 web/src/agaPlugins.ts 的 defaultOn） */
export const officeEditOn = (s: Settings) => s.plugins?.officeEdit === true;

const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const editableExt = (p: string) => (OFFICE_EDIT_EXTS as readonly string[]).includes(extname(p).slice(1).toLowerCase());

// ---------- 读文件 ----------

interface Local { full: string; bytes: Buffer; size: number; mtime: number; mtimeMs: number; ino: number; nlink: number; mode: number }

/** 项目里的 Office 文件（realpath 后仍在项目里；路径和链接指向的真实文件都得是能编辑的扩展名；≤ 30 MB） */
function readLocal(root: string, rel: string): Local {
  if (parseSshUri(root)) throw new OfficeError('remote-unsupported');
  if (!editableExt(rel)) throw new OfficeError('not-editable');
  const full = insideProject(root, rel);
  if (!editableExt(full)) throw new OfficeError('not-editable');
  const st = statSync(full);
  if (st.isDirectory()) throw new OfficeError('is-directory');
  if (!st.isFile()) throw new OfficeError('not-editable');
  if (st.size > OFFICE_EDIT_MAX) throw new OfficeError('too-large', 413);
  const bytes = readFileSync(full);
  return { full, bytes, size: st.size, mtime: Math.round(st.mtimeMs), mtimeMs: st.mtimeMs, ino: st.ino, nlink: st.nlink, mode: st.mode };
}

/** 能不能按“写临时文件再改名”的方式保存：只读文件不写（改名会绕过只读）；有硬链接的不写（改名会断开链接） */
function checkWritable(f: Local): void {
  try { accessSync(f.full, fsc.W_OK); } catch { throw new OfficeError('file-read-only', 403); }
  if (f.nlink > 1) throw new OfficeError('hard-link', 409);
}

/**
 * 写入前最后确认（同步调用，和改名之间没有 await）：路径解开链接后还是同一个文件、文件没被别人改过。
 * 解析和改写要几秒，这期间 agent 可能改了文件，目录也可能被换成指向项目外的链接
 */
function recheck(root: string, rel: string, f: Local, sha: string): void {
  let full: string;
  try { full = insideProject(root, rel); } catch { throw new OfficeError('changed-on-disk', 409); }
  if (full !== f.full) throw new OfficeError('changed-on-disk', 409);
  const st = statSync(full);
  if (st.size !== f.size || st.mtimeMs !== f.mtimeMs || st.ino !== f.ino || st.nlink !== f.nlink) throw new OfficeError('changed-on-disk', 409);
  if (sha256(readFileSync(full)) !== sha) throw new OfficeError('changed-on-disk', 409);
}

/** 文件在 Office / LibreOffice 里开着（同目录有锁文件）：~$名字（Word 对长文件名去掉前两个字），.~lock.名字# */
export function openIn(full: string): OfficeApp | undefined {
  const dir = dirname(full), name = basename(full);
  const ext = extname(name).toLowerCase();
  const app: OfficeApp = ext === '.docx' ? 'word' : ext === '.pptx' ? 'powerpoint' : ext.startsWith('.xls') ? 'excel' : 'office';
  const cands = [`~$${name}`, name.length > 2 ? `~$${name.slice(2)}` : '', name.length > 1 ? `~$${name.slice(1)}` : ''].filter(Boolean);
  for (const c of cands) if (existsSync(join(dir, c))) return app;
  if (existsSync(join(dir, `.~lock.${name}#`))) return 'libreoffice';
  return undefined;
}

// ---------- 模型（在 worker 线程里解析） ----------

export { applyEdits, modelOf } from './core.ts';

export async function getModel(root: string, rel: string, sheet = 0): Promise<OfficeModelResponse> {
  const f = readLocal(root, rel);
  const model = await inWorker<{ model: OfficeModelResponse['model'] }>({ op: 'model', ext: extname(rel).slice(1).toLowerCase(), sheet }, f.bytes);
  const app = openIn(f.full);
  return { base: { sha256: sha256(f.bytes), size: f.size, mtime: f.mtime }, model: model.model, ...(app ? { openIn: app } : {}) };
}

// ---------- worker 线程 ----------

// 桌面版打包时 esbuild 把 worker.ts 打成一段代码放进这个常量（scripts/build-desktop.mjs）；源码运行（tsx、测试）时没有
declare const __AGA_OFFICE_WORKER__: string | undefined;
/** worker 的内存上限（解析一个 30 MB 的文件用不了这么多；超过就是恶意或异常的文件） */
const WORKER_HEAP_MB = 1024;
const WORKER_TIMEOUT = 120_000;
const MAX_WORKERS = 2;

function workerCode(): string {
  if (typeof __AGA_OFFICE_WORKER__ === 'string') return __AGA_OFFICE_WORKER__;
  // 源码运行：worker 里先注册 tsx（父线程的 --import 不会带进 worker），再加载 worker.ts
  const api = pathToFileURL(createRequire(import.meta.url).resolve('tsx/esm/api').replace(/\.cjs$/, '.mjs')).href;
  const url = new URL('./worker.ts', import.meta.url).href;
  return `(async () => { const m = await import(${JSON.stringify(api)}); m.register(); await import(${JSON.stringify(url)}); })()`
    + `.catch((e) => { console.error('[aga] office worker:', e?.message ?? e); process.exit(1); })`;
}

let running = 0;
const waiting: (() => void)[] = [];
async function slot(): Promise<() => void> {
  if (running >= MAX_WORKERS) await new Promise<void>((r) => waiting.push(r));
  running++;
  return () => { running--; waiting.shift()?.(); };
}

/** 在新的 worker 线程里做一件事（文件字节复制一份传过去）；内存超限、超时 → too-complex */
async function inWorker<T>(job: Record<string, unknown>, bytes: Buffer): Promise<T> {
  const release = await slot();
  try {
    const copy = new Uint8Array(bytes);
    return await new Promise<T>((resolve, reject) => {
      const w = new Worker(workerCode(), { eval: true, resourceLimits: { maxOldGenerationSizeMb: WORKER_HEAP_MB, maxYoungGenerationSizeMb: 64 } });
      let done = false;
      const finish = (fn: () => void) => { if (done) return; done = true; clearTimeout(timer); fn(); void w.terminate(); };
      const timer = setTimeout(() => finish(() => reject(tooComplex())), WORKER_TIMEOUT);
      w.on('message', (m: any) => finish(() => {
        if (m?.ok) resolve(m as T);
        else {
          if (m?.detail) console.error('[aga] office worker error:', m.detail);
          reject(new OfficeError(String(m?.error ?? 'error'), Number(m?.status) || 500, m?.extra ?? {}));
        }
      }));
      w.on('error', (e: any) => finish(() => {
        if (e?.code === 'ERR_WORKER_OUT_OF_MEMORY') reject(tooComplex());
        else { console.error('[aga] office worker failed:', e?.code ?? e?.message); reject(new OfficeError('error', 500)); }
      }));
      w.on('exit', () => finish(() => reject(new OfficeError('error', 500))));
      w.postMessage({ ...job, bytes: copy }, [copy.buffer]);
    });
  } finally { release(); }
}

// ---------- 备份 ----------

interface BackupEntry { id: string; root: string; rel: string; oldSha: string; newSha: string; at: number; size: number }
const backupDir = () => join(dataDir, 'backups', 'office');
const indexPath = () => join(backupDir(), 'index.json');
function readIndex(): BackupEntry[] {
  try { const v = JSON.parse(readFileSync(indexPath(), 'utf8')); return Array.isArray(v) ? v : []; } catch { return []; }
}
function writeIndex(list: BackupEntry[]) {
  const tmp = `${indexPath()}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, JSON.stringify(list));
  renameSync(tmp, indexPath());
}
export const BACKUP_KEEP = 20;
const BACKUP_DAYS = 14;
const BACKUP_TOTAL = 1024 * 1024 * 1024;

function stamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** 保存前把原文件备份到数据文件夹；顺手清理（每个文件最近 20 份，14 天，合计 1 GB） */
function backup(root: string, rel: string, bytes: Buffer, oldSha: string, newSha: string): string {
  try {
    mkdirSync(backupDir(), { recursive: true });
    const safe = basename(rel).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(-80);
    const id = `${stamp()}-${randomBytes(3).toString('hex')}-${oldSha.slice(0, 8)}-${safe}`;
    writeFileSync(join(backupDir(), id), bytes, { flag: 'wx' });
    let list = readIndex();
    list.push({ id, root, rel, oldSha, newSha, at: Date.now(), size: bytes.length });
    list = prune(list);
    writeIndex(list);
    return id;
  } catch (e: any) {
    if (e instanceof OfficeError) throw e;
    console.error('[aga] office backup failed:', e?.code ?? e?.message);
    throw new OfficeError('backup-failed', 500);
  }
}
function prune(list: BackupEntry[]): BackupEntry[] {
  const now = Date.now();
  const keep: BackupEntry[] = [];
  const perFile = new Map<string, number>();
  let total = 0;
  for (const e of [...list].sort((a, b) => b.at - a.at)) {
    const k = `${e.root}|${e.rel}`;
    const n = (perFile.get(k) ?? 0) + 1;
    perFile.set(k, n);
    if (n > BACKUP_KEEP || now - e.at > BACKUP_DAYS * 86400000 || total + e.size > BACKUP_TOTAL) {
      try { rmSync(join(backupDir(), e.id), { force: true }); } catch { /* 下次再删 */ }
      continue;
    }
    total += e.size;
    keep.push(e);
  }
  // 索引里没有的旧文件（上次写索引失败留下的）
  try {
    const ids = new Set(keep.map((e) => e.id));
    for (const n of readdirSync(backupDir())) if (n !== 'index.json' && !n.endsWith('.tmp') && !ids.has(n)) {
      const st = statSync(join(backupDir(), n));
      if (now - st.mtimeMs > 3600000) rmSync(join(backupDir(), n), { force: true });
    }
  } catch { /* 没有目录 */ }
  return keep.sort((a, b) => a.at - b.at);
}

// ---------- 原子写 ----------

/** 同目录写临时文件（点开头，文件树不显示）→ fsync → 保留权限。目录不能写 → 403 no-permission */
function writeTemp(full: string, data: Buffer, mode?: number): string {
  const tmp = join(dirname(full), `.${basename(full)}.aga-${randomBytes(4).toString('hex')}.tmp`);
  try {
    const fd = openSync(tmp, 'wx', 0o600);
    try {
      let off = 0;
      while (off < data.length) off += writeSync(fd, data, off, data.length - off);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    if (mode !== undefined && process.platform !== 'win32') { try { chmodSync(tmp, mode & 0o7777); } catch { /* 权限改不了就用默认的 */ } }
    return tmp;
  } catch (e: any) {
    try { rmSync(tmp, { force: true }); } catch { /* 已经不在 */ }
    if (['EACCES', 'EPERM', 'EROFS'].includes(e?.code)) throw new OfficeError('no-permission', 403);
    throw e;
  }
}
/** 临时文件改名覆盖原文件。Windows 上文件被 Office 占用 → 423 file-locked */
function commitTemp(tmp: string, full: string): void {
  try { renameSync(tmp, full); } catch (e: any) {
    try { rmSync(tmp, { force: true }); } catch { /* 已经不在 */ }
    if (['EBUSY', 'EPERM', 'EACCES', 'ETXTBSY'].includes(e?.code)) throw new OfficeError('file-locked', 423);
    throw e;
  }
}
export function atomicWrite(full: string, data: Buffer, mode?: number): void {
  commitTemp(writeTemp(full, data, mode), full);
}

/** 备份 → 写临时文件 → 最后确认 → 改名。全程同步 */
function replaceFile(root: string, rel: string, f: Local, sha: string, data: Buffer, backupNewSha: string): string {
  // 临时文件写在哪个目录之前先确认路径没变（目录可能刚被换成指向项目外的链接）
  let full = '';
  try { full = insideProject(root, rel); } catch { /* 下面报 */ }
  if (full !== f.full) throw new OfficeError('changed-on-disk', 409);
  const id = backup(root, rel, f.bytes, sha, backupNewSha);
  const tmp = writeTemp(f.full, data, f.mode);
  try { recheck(root, rel, f, sha); } catch (e) { try { rmSync(tmp, { force: true }); } catch { /* 已经不在 */ } throw e; }
  commitTemp(tmp, f.full);
  return id;
}

// ---------- 保存 / 撤销 ----------

/** 同一个文件的保存排队做（防止连点两次） */
const queues = new Map<string, Promise<unknown>>();
function serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = queues.get(key) ?? Promise.resolve();
  const job = prev.catch(() => {}).then(fn);
  const tail = job.catch(() => {});
  queues.set(key, tail);
  void tail.then(() => { if (queues.get(key) === tail) queues.delete(key); });
  return job;
}

export interface SaveBody { path?: unknown; base?: unknown; edits?: unknown; ignoreLock?: unknown }

export function saveEdits(root: string, body: SaveBody): Promise<OfficeSaveResult> {
  if (typeof body.path !== 'string' || typeof body.base !== 'string') return Promise.reject(new OfficeError('bad-request'));
  const rel = body.path, base = body.base;
  return serial(`${root}|${rel}`, async () => {
    const f = readLocal(root, rel);
    const oldSha = sha256(f.bytes);
    if (oldSha !== base) throw new OfficeError('changed-on-disk', 409);
    checkWritable(f);
    const r = await inWorker<{ out: Uint8Array; warnings: OfficeWarning[] }>({ op: 'apply', ext: extname(rel).slice(1).toLowerCase(), edits: body.edits }, f.bytes);
    const out = Buffer.from(r.out.buffer, r.out.byteOffset, r.out.byteLength);
    const warnings = r.warnings;
    if (body.ignoreLock !== true) {
      const app = openIn(f.full);
      if (app) throw new OfficeError('open-in-office', 423, { app });
    }
    // 从这里到写完没有 await
    const newSha = sha256(out);
    const id = replaceFile(root, rel, f, oldSha, out, newSha);
    const st = statSync(f.full);
    return { sha256: newSha, size: st.size, mtime: Math.round(st.mtimeMs), backup: id, warnings };
  });
}

export function undoSave(root: string, body: { path?: unknown; backup?: unknown; sha256?: unknown }): Promise<OfficeBase> {
  if (typeof body.path !== 'string' || typeof body.backup !== 'string' || typeof body.sha256 !== 'string') return Promise.reject(new OfficeError('bad-request'));
  const rel = body.path, id = body.backup, sha = body.sha256;
  return serial(`${root}|${rel}`, async () => {
    const entry = readIndex().find((e) => e.id === id);
    if (!entry || entry.root !== root || entry.rel !== rel || entry.newSha !== sha) throw new OfficeError('not-found', 404);
    const f = readLocal(root, rel);
    if (sha256(f.bytes) !== sha) throw new OfficeError('changed-on-disk', 409);
    let old: Buffer;
    try { old = readFileSync(join(backupDir(), id)); } catch { throw new OfficeError('not-found', 404); }
    if (sha256(old) !== entry.oldSha) throw new OfficeError('not-found', 404);
    checkWritable(f);
    // 被换下来的这个版本也备份一份
    replaceFile(root, rel, f, sha, old, entry.oldSha);
    const st = statSync(f.full);
    return { sha256: entry.oldSha, size: st.size, mtime: Math.round(st.mtimeMs) };
  });
}

/** 路由出错时的回复 */
export function officeErrorReply(e: any): { status: number; body: Record<string, unknown> } {
  if (e instanceof OfficeError) return { status: e.status, body: { error: e.message, ...e.extra } };
  const code = String(e?.message ?? 'error');
  if (code === 'not-found' || code === 'outside-project') return { status: 400, body: { error: code } };
  if (e?.code === 'ENOENT') return { status: 400, body: { error: 'not-found' } };
  console.error('[aga] office edit:', e?.code ?? code);
  return { status: 500, body: { error: 'error' } };
}
