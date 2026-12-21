// 项目文件列表和预览（只读，限定在项目文件夹内）。
import { existsSync, mkdirSync, readdirSync, readFileSync, realpath as realpathCb, realpathSync, statSync, writeFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { promisify } from 'node:util';
import { basename, extname, join, relative, resolve, sep } from 'node:path';
import type { FileEntry, FilePreview, TouchedFile } from '../shared/types.ts';
import { LIST_DEPTH, SKIP } from '../shared/fileList.ts';

export { SKIP };
const IMAGE: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.bmp': 'image/bmp', '.ico': 'image/x-icon',
};
const MAX_TEXT = 1024 * 1024;
/** 用 Office 转成 PDF 预览的文档；表格用 SheetJS 直接显示 */
export const OFFICE_DOC = new Set(['.docx', '.doc', '.rtf', '.odt', '.pptx', '.ppt', '.odp']);
export const OFFICE_SHEET = new Set(['.xlsx', '.xls', '.xlsm', '.ods']);
const MIME: Record<string, string> = {
  ...IMAGE, '.pdf': 'application/pdf', '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8', '.json': 'application/json',
  '.csv': 'text/plain; charset=utf-8', '.mp4': 'video/mp4', '.webm': 'video/webm', '.mp3': 'audio/mpeg', '.wav': 'audio/wav',
};
/** 原始文件的类型；网页、脚本一律当纯文本，避免在 AGA 的页面里运行 */
export const mimeOf = (p: string) => MIME[extname(p).toLowerCase()] ?? 'text/plain; charset=utf-8';
const MAX_IMAGE = 8 * 1024 * 1024;

/** 列出项目里的文件（跳过依赖和构建目录），最多 limit 个 */
export function listFiles(root: string, query = '', limit = 300): FileEntry[] {
  const q = query.toLowerCase();
  const out: FileEntry[] = [];
  const walk = (dir: string, depth: number) => {
    if (out.length >= limit || depth > LIST_DEPTH) return;
    let names: string[];
    try { names = readdirSync(dir); } catch { return; }
    for (const n of names.sort()) {
      if (out.length >= limit) return;
      if (SKIP.has(n) || (n.startsWith('.') && n !== '.github')) continue;
      const p = join(dir, n);
      let st;
      try { st = statSync(p); } catch { continue; }
      if (st.isDirectory()) walk(p, depth + 1);
      else {
        const rel = relative(root, p).split(sep).join('/');
        if (!q || rel.toLowerCase().includes(q)) out.push({ path: rel, size: st.size, mtime: Math.round(st.mtimeMs) });
      }
    }
  };
  walk(root, 0);
  return out;
}

/** 运行前后的文件列表 → 新建和改过的文件（新建的在前，最多 limit 个） */
export function touchedFiles(before: FileEntry[], after: FileEntry[], limit = 30, ignored?: (path: string) => boolean): TouchedFile[] {
  const old = new Map(before.map((f) => [f.path, f]));
  const out: TouchedFile[] = [];
  for (const f of after) {
    // 项目 .gitignore 里忽略的（构建输出等）不算
    if (ignored?.(f.path)) continue;
    const o = old.get(f.path);
    if (!o) out.push({ path: f.path, size: f.size, status: 'new' });
    else if (o.mtime !== f.mtime || o.size !== f.size) out.push({ path: f.path, size: f.size, status: 'modified' });
  }
  return out.sort((a, b) => (a.status === b.status ? 0 : a.status === 'new' ? -1 : 1)).slice(0, limit);
}

/** 把相对路径解析到项目内；越界（含符号链接跳出）时抛错 */
export function insideProject(root: string, rel: string): string {
  const base = realpathSync(root);
  const full = resolve(base, rel);
  if (!existsSync(full)) throw new Error('not-found');
  const real = realpathSync(full);
  if (real !== base && !real.startsWith(base + sep)) throw new Error('outside-project');
  return real;
}

// ---------- 回复里提到的相对路径：查一下项目里有没有这个文件 ----------

/** 一次最多查这么多个路径；每个路径最长这么多个字符 */
export const MAX_PATH_LOOKUP = 64;
export const MAX_LOOKUP_PATH_LEN = 400;

/**
 * 要查的路径 → 规范的项目内相对路径（/ 分隔，去掉开头的 ./ 和结尾的 /）。
 * 绝对路径、带 ..、空、太长、含 NUL 或换行的一律不查（null）
 */
export function lookupRel(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw || raw.length > MAX_LOOKUP_PATH_LEN || /[\0\r\n]/.test(raw)) return null;
  const p = raw.replace(/\\/g, '/');
  // 绝对路径（/x、//主机、C:/x、C:x）不认：界面自己能判断绝对路径在不在项目里
  if (p.startsWith('/') || /^[a-z]:/i.test(p)) return null;
  const parts = p.split('/').filter((s) => s !== '' && s !== '.');
  if (!parts.length || parts.includes('..')) return null;
  return parts.join('/');
}

/**
 * 本机（含 \\wsl.localhost 路径）：每个路径是不是项目里的文件（解开链接后仍在项目里），是的话给出相对路径。
 * 异步、并行地查：项目在 9P（/mnt/c、\\wsl.localhost）上时一个个同步查会把服务端（桌面应用的主进程）卡住几百毫秒到几秒。
 * realpath 用 fs.realpath（和 insideProject 用的 realpathSync 同一种实现，结果的写法一致）
 */
const realpath = promisify(realpathCb);
export async function existingFiles(root: string, rels: unknown[]): Promise<(string | null)[]> {
  let base: string;
  try { base = await realpath(root); } catch { return rels.map(() => null); }
  return Promise.all(rels.map(async (raw) => {
    const rel = lookupRel(raw);
    if (!rel) return null;
    try {
      const real = await realpath(resolve(base, rel));
      if (real !== base && !real.startsWith(base + sep)) return null;
      return (await stat(real)).isFile() ? rel : null;
    } catch { return null; }
  }));
}

/** 预览需要取回的字节数（PDF、Office 文档另外按原始文件取） */
export function previewLimit(rel: string): number {
  const ext = extname(rel).toLowerCase();
  if (ext === '.pdf' || OFFICE_DOC.has(ext) || OFFICE_SHEET.has(ext)) return 0;
  return IMAGE[ext] ? MAX_IMAGE : MAX_TEXT;
}

/** 按扩展名、大小和内容决定怎么预览；data 是文件内容（超过 previewLimit 时没有） */
export function previewFromData(rel: string, size: number, mtime: number, data?: Buffer): FilePreview {
  const ext = extname(rel).toLowerCase();
  const base = { path: rel, size, mtime };
  if (ext === '.pdf') return { ...base, kind: 'pdf' };
  if (OFFICE_DOC.has(ext)) return { ...base, kind: 'office' };
  if (OFFICE_SHEET.has(ext)) return { ...base, kind: 'sheet' };
  const mime = IMAGE[ext];
  if (mime) {
    if (size > MAX_IMAGE || !data) return { ...base, kind: 'too-large' };
    return { ...base, kind: 'image', content: `data:${mime};base64,${data.toString('base64')}` };
  }
  if (size > MAX_TEXT || !data) return { ...base, kind: 'too-large' };
  // 含 NUL 字节的当作二进制
  if (data.subarray(0, 8000).includes(0)) return { ...base, kind: 'binary' };
  return { ...base, kind: 'text', content: data.toString('utf8') };
}

export function previewFile(root: string, rel: string): FilePreview {
  const full = insideProject(root, rel);
  const st = statSync(full);
  if (st.isDirectory()) throw new Error('is-directory');
  const lim = previewLimit(full);
  return previewFromData(rel, st.size, Math.round(st.mtimeMs), lim && st.size <= lim ? readFileSync(full) : undefined);
}

/** 编辑后要写回的内容：检查能不能改、有没有被别人改过，保留原来的换行符（CRLF / LF） */
export function textToSave(rel: string, size: number, mtime: number, old: Buffer | undefined, content: string, baseMtime?: number): string {
  const ext = extname(rel).toLowerCase();
  if (ext === '.pdf' || OFFICE_DOC.has(ext) || OFFICE_SHEET.has(ext) || IMAGE[ext] || size > MAX_TEXT || !old) throw new Error('not-editable');
  if (old.subarray(0, 8000).includes(0)) throw new Error('not-editable');
  if (baseMtime != null && mtime !== baseMtime) throw new Error('changed-on-disk');
  if (Buffer.byteLength(content) > MAX_TEXT) throw new Error('too-large');
  return old.includes('\r\n') ? content.replace(/\r?\n/g, '\r\n') : content;
}

/**
 * 保存在 AGA 里编辑过的文本文件。只能改项目里已有的文本文件；
 * baseMtime 和磁盘上的不一致（打开后被 agent 或别的程序改过）时拒绝，避免覆盖。
 */
export function saveTextFile(root: string, rel: string, content: string, baseMtime?: number): { mtime: number; size: number } {
  const full = insideProject(root, rel);
  const st = statSync(full);
  if (st.isDirectory()) throw new Error('is-directory');
  const out = textToSave(full, st.size, Math.round(st.mtimeMs), st.size <= MAX_TEXT ? readFileSync(full) : undefined, content, baseMtime);
  writeFileSync(full, out, 'utf8');
  const after = statSync(full);
  return { mtime: Math.round(after.mtimeMs), size: after.size };
}

export const MAX_TEXT_BYTES = MAX_TEXT;

// ---------- 附件 ----------

/** 附件放在项目里，三个 agent 都能直接读；目录里放一个忽略一切的 .gitignore，不会出现在 git 变更里 */
export const ATTACH_DIR = '.aga/attachments';
export const MAX_ATTACHMENT = 30 * 1024 * 1024;
const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);
export const isImageFile = (p: string) => IMAGE_EXT.has(extname(p).toLowerCase());

/** 附件的文件名（去掉路径和不能用的字符）和在项目里的相对路径 */
export function attachmentPath(name: string): { safe: string; rel: string } {
  const safe = basename(name.replace(/\\/g, '/')).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/^[.\s]+/, '').slice(-80) || 'file';
  return { safe, rel: `${ATTACH_DIR}/${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}-${safe}` };
}

export function saveAttachment(root: string, name: string, data: Buffer): { path: string; name: string; size: number; image: boolean } {
  if (data.length > MAX_ATTACHMENT) throw new Error('too-large');
  const dir = join(root, '.aga');
  mkdirSync(join(root, ATTACH_DIR), { recursive: true });
  if (!existsSync(join(dir, '.gitignore'))) writeFileSync(join(dir, '.gitignore'), '*\n');
  const { safe, rel } = attachmentPath(name);
  writeFileSync(join(root, rel), data);
  return { path: rel, name: safe, size: data.length, image: isImageFile(safe) };
}
