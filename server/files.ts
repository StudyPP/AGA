// 项目文件列表和预览（只读，限定在项目文件夹内）。
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { extname, join, relative, resolve, sep } from 'node:path';
import type { FileEntry, FilePreview } from '../shared/types.ts';

const SKIP = new Set(['.git', 'node_modules', 'dist', 'build', 'out', '.next', '.venv', 'venv', '__pycache__', '.cache', 'target', 'release']);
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
    if (out.length >= limit || depth > 12) return;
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
        if (!q || rel.toLowerCase().includes(q)) out.push({ path: rel, size: st.size });
      }
    }
  };
  walk(root, 0);
  return out;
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

export function previewFile(root: string, rel: string): FilePreview {
  const full = insideProject(root, rel);
  const st = statSync(full);
  if (st.isDirectory()) throw new Error('is-directory');
  const ext = extname(full).toLowerCase();
  if (ext === '.pdf') return { path: rel, kind: 'pdf', size: st.size };
  if (OFFICE_DOC.has(ext)) return { path: rel, kind: 'office', size: st.size };
  if (OFFICE_SHEET.has(ext)) return { path: rel, kind: 'sheet', size: st.size };
  const mime = IMAGE[extname(full).toLowerCase()];
  if (mime) {
    if (st.size > MAX_IMAGE) return { path: rel, kind: 'too-large', size: st.size };
    return { path: rel, kind: 'image', size: st.size, content: `data:${mime};base64,${readFileSync(full).toString('base64')}` };
  }
  if (st.size > MAX_TEXT) return { path: rel, kind: 'too-large', size: st.size };
  const buf = readFileSync(full);
  // 含 NUL 字节的当作二进制
  if (buf.subarray(0, 8000).includes(0)) return { path: rel, kind: 'binary', size: st.size };
  return { path: rel, kind: 'text', size: st.size, content: buf.toString('utf8') };
}
