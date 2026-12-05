// 项目文件的读写：本机（含 WSL 的 \\wsl.localhost 路径）直接读写；SSH 项目（ssh://主机/路径）经过 ssh。
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import type { FileEntry, FilePreview, ProjectEnv, SshEnv } from '../shared/types.ts';
import {
  ATTACH_DIR, MAX_ATTACHMENT, MAX_TEXT_BYTES, attachmentPath, insideProject, isImageFile, listFiles, previewFile, previewFromData, previewLimit,
  saveAttachment, saveTextFile, textToSave,
} from './files.ts';
import { isDir, platform, winHome } from './platform.ts';
import { parseSshUri, q, sshIsDir, sshListFiles, sshMkdir, sshReadFile, sshRemoveFile, sshRun, sshUri, sshWriteFile } from './ssh.ts';
import { dataDir } from './store.ts';
import { wslListFiles, wslSelf } from './wsl.ts';

const MAX_RAW = 64 * 1024 * 1024;

/** 远程文件在本机的副本放在这里（WSL 下放到 Windows 的临时目录，Office 才能打开） */
function localCache(kind: string): string {
  const dir = platform === 'wsl' && winHome ? join(winHome, 'AppData/Local/Temp', `aga-${kind}`) : join(dataDir, 'cache', kind);
  mkdirSync(dir, { recursive: true });
  return dir;
}

const hash = (s: string) => createHash('sha1').update(s).digest('hex').slice(0, 16);

/** 项目文件列表：SSH 项目在远程列；WSL 项目（且不在同一个发行版里运行时）在发行版里列；其他直接读 */
export function projectFiles(cwd: string, env: ProjectEnv | undefined, query = '', limit = 300): Promise<FileEntry[]> {
  if (env?.kind === 'ssh') return sshListFiles(env, query, limit);
  if (env && !wslSelf(env.distro)) return wslListFiles(env, query, limit);
  return Promise.resolve(listFiles(cwd, query, limit));
}

export const sshOf = (root: string): SshEnv | null => parseSshUri(root);

export async function previewProjectFile(root: string, rel: string): Promise<FilePreview> {
  const ssh = sshOf(root);
  if (!ssh) return previewFile(root, rel);
  const r = await sshReadFile(ssh, rel, previewLimit(rel));
  return previewFromData(rel, r.size, r.mtime, r.data);
}

export async function saveProjectText(root: string, rel: string, content: string, baseMtime?: number): Promise<{ mtime: number; size: number }> {
  const ssh = sshOf(root);
  if (!ssh) return saveTextFile(root, rel, content, baseMtime);
  const r = await sshReadFile(ssh, rel, MAX_TEXT_BYTES);
  const out = textToSave(rel, r.size, r.mtime, r.data, content, baseMtime);
  return sshWriteFile(ssh, rel, Buffer.from(out, 'utf8'), { mustExist: true });
}

/** 原始文件：本机的给出路径（流式发送），远程的取回内容 */
export async function readProjectRaw(root: string, rel: string): Promise<{ path: string } | { data: Buffer }> {
  const ssh = sshOf(root);
  if (!ssh) {
    const full = insideProject(root, rel);
    if (statSync(full).isDirectory()) throw new Error('is-directory');
    return { path: full };
  }
  const r = await sshReadFile(ssh, rel, MAX_RAW);
  if (!r.data) throw new Error('too-large');
  return { data: r.data };
}

/** 文件在本机的路径（远程文件先下载一份，按大小和修改时间缓存）：Office 预览用 */
export async function projectFileLocal(root: string, rel: string): Promise<string> {
  const ssh = sshOf(root);
  if (!ssh) return insideProject(root, rel);
  const r = await sshReadFile(ssh, rel, MAX_RAW);
  if (!r.data) throw new Error('too-large');
  const out = join(localCache('remote'), `${hash(`${root}|${rel}|${r.size}|${r.mtime}`)}${extname(rel).toLowerCase()}`);
  if (!existsSync(out)) writeFileSync(out, r.data);
  return out;
}

/** SSH 项目的图片附件在本机留一份（Claude 的图片要从本机读出来交给它） */
export const attachmentCopy = (root: string, rel: string) => join(localCache('attachments'), hash(root), rel);

export async function saveProjectAttachment(root: string, name: string, data: Buffer): Promise<{ path: string; name: string; size: number; image: boolean }> {
  const ssh = sshOf(root);
  if (!ssh) return saveAttachment(root, name, data);
  if (data.length > MAX_ATTACHMENT) throw new Error('too-large');
  const { safe, rel } = attachmentPath(name);
  await sshRun(ssh.host, `cd ${q(ssh.path)} && mkdir -p ${ATTACH_DIR} && { [ -f .aga/.gitignore ] || echo '*' > .aga/.gitignore; }`);
  await sshWriteFile(ssh, rel, data);
  const image = isImageFile(safe);
  if (image) {
    const copy = attachmentCopy(root, rel);
    mkdirSync(dirname(copy), { recursive: true });
    writeFileSync(copy, data);
  }
  return { path: rel, name: safe, size: data.length, image };
}

export async function removeProjectFile(root: string, rel: string): Promise<void> {
  const ssh = sshOf(root);
  if (!ssh) { try { rmSync(insideProject(root, rel), { force: true }); } catch { /* 文件已经不在 */ } return; }
  await sshRemoveFile(ssh, rel).catch(() => {});
  try { rmSync(attachmentCopy(root, rel), { force: true }); } catch { /* 没有副本 */ }
}

export async function projectIsDir(root: string): Promise<boolean> {
  const ssh = sshOf(root);
  return ssh ? sshIsDir(ssh).catch(() => false) : isDir(root);
}

/** 新建项目文件夹：parent 是 ssh://主机/路径 时在远程建；返回新文件夹 */
export async function makeProjectDir(parent: string, name: string): Promise<string> {
  const ssh = sshOf(parent);
  if (!ssh) {
    if (!isDir(parent)) throw new Error('folder-not-found');
    const dir = join(parent, name);
    if (isDir(dir)) throw new Error('already-exists');
    mkdirSync(dir);
    return dir;
  }
  if (!(await sshIsDir(ssh).catch(() => false))) throw new Error('folder-not-found');
  const path = `${ssh.path.replace(/\/$/, '')}/${name}`;
  await sshMkdir({ ...ssh, path });
  return sshUri(ssh.host, path);
}
