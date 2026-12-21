// 项目文件的读写：本机（含 WSL 的 \\wsl.localhost 路径）直接读写；SSH 项目（ssh://主机/路径）经过 ssh。
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import type { FileEntry, FilePreview, ProjectEnv, SshEnv, WslEnv } from '../shared/types.ts';
import {
  ATTACH_DIR, MAX_ATTACHMENT, MAX_TEXT_BYTES, attachmentPath, existingFiles, insideProject, isImageFile, listFiles, lookupRel, previewFile, previewFromData, previewLimit,
  saveAttachment, saveTextFile, textToSave,
} from './files.ts';
import { isDir, platform, winHome } from './platform.ts';
import { existingFilesScript, parseExistingFiles, parseSshUri, q, sshExistingFiles, sshIsDir, sshListFiles, sshMkdir, sshReadFile, sshRemoveFile, sshRun, sshUri, sshWriteFile } from './ssh.ts';
import { dataDir } from './store.ts';
import { wslCommand, wslListFiles, wslSelf } from './wsl.ts';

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

const MAX_GITIGNORE = 256 * 1024;

/**
 * 项目的 .gitignore（没有、读不了时是空的列表）：本机的项目从项目文件夹往上找到仓库根目录（有 .git 的那层，最多 8 层），
 * 一路上的 .gitignore 都读（项目是仓库里的子文件夹时，构建输出的规则常写在仓库根目录）。
 * SSH 项目经 ssh、WSL 项目（AGA 不在那个发行版里时）经 wsl.exe 只读项目文件夹里的那份
 */
export async function projectGitignore(cwd: string, env: ProjectEnv | undefined, run: RunFile = runFile): Promise<{ prefix: string; text: string }[]> {
  try {
    if (env?.kind === 'ssh') {
      const r = await sshReadFile(env, '.gitignore', MAX_GITIGNORE);
      return r.data ? [{ prefix: '', text: r.data.toString('utf8') }] : [];
    }
    if (env && !wslSelf(env.distro)) {
      const c = wslCommand(env, '/bin/sh', ['-c', `head -c ${MAX_GITIGNORE} .gitignore 2>/dev/null || true`]);
      return [{ prefix: '', text: await run(c.cmd, c.args, c.cwd) }];
    }
    const out: { prefix: string; text: string }[] = [];
    let dir = cwd;
    let prefix = '';
    for (let i = 0; i < 8; i++) {
      const f = join(dir, '.gitignore');
      try { if (existsSync(f) && statSync(f).size <= MAX_GITIGNORE) out.push({ prefix, text: readFileSync(f, 'utf8') }); } catch { /* 读不了的跳过 */ }
      if (existsSync(join(dir, '.git'))) break;
      const up = dirname(dir);
      if (up === dir) break;
      prefix = `${basename(dir)}/${prefix}`;
      dir = up;
    }
    // 没找到仓库（不是 git 项目）：只用项目文件夹自己的那份
    return existsSync(join(dir, '.git')) ? out : out.filter((f) => !f.prefix);
  } catch { return []; }
}

/** 运行一个程序，返回标准输出（出错时 reject） */
export type RunFile = (cmd: string, args: string[], cwd?: string) => Promise<string>;
const runFile: RunFile = (cmd, args, cwd) => new Promise((resolve, reject) => {
  execFile(cmd, args, { cwd, encoding: 'utf8', timeout: 30000, windowsHide: true, maxBuffer: 1024 * 1024 }, (err, out) => (err ? reject(err) : resolve(out)));
});

/**
 * WSL 项目（AGA 不在这个发行版里运行，比如 Windows 上的桌面应用）：在发行版里一次查完（和列文件一样经过 wsl.exe），
 * 不经过 \\wsl.localhost 一个个查（9P 很慢）。rels 要先用 lookupRel 规范过；出错时全部当作没有
 */
export async function wslExistingFiles(env: WslEnv, rels: string[], run: RunFile = runFile): Promise<boolean[]> {
  if (!rels.length) return [];
  const c = wslCommand(env, '/bin/sh', ['-c', existingFilesScript(env.path, rels)]);
  try { return parseExistingFiles(await run(c.cmd, c.args, c.cwd), rels.length); } catch { return rels.map(() => false); }
}

/**
 * 回复里提到的相对路径：在 root（任务实际干活的文件夹，和预览用的同一个）里是文件的，给出规范的相对路径，否则 null。
 * env 是这个文件夹所在的环境（workView 的 env）。SSH 项目一次 ssh 查完；WSL 项目（AGA 不在那个发行版里时）一次 wsl.exe 查完；
 * 其他（本机、AGA 自己所在的发行版）直接异步地查
 */
export async function projectExistingFiles(root: string, rels: unknown[], env?: ProjectEnv, run?: RunFile): Promise<(string | null)[]> {
  const ssh = sshOf(root);
  const wsl = !ssh && env?.kind === 'wsl' && !wslSelf(env.distro) ? env : null;
  if (!ssh && !wsl) return existingFiles(root, rels);
  const clean = rels.map(lookupRel);
  const list = clean.filter((r): r is string => !!r);
  const ok = ssh ? await sshExistingFiles(ssh, list) : await wslExistingFiles(wsl!, list, run);
  let i = 0;
  return clean.map((r) => (r && ok[i++] ? r : null));
}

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

// ---------- 项目说明文件（AGENTS.md / CLAUDE.md） ----------
export const INSTRUCTION_FILES = ['AGENTS.md', 'CLAUDE.md'] as const;

/** 新建的 AGENTS.md 的内容：几个空的小标题，用户自己填 */
export const AGENTS_TEMPLATE = [
  '# AGENTS.md',
  '',
  'Instructions for coding agents working in this project.',
  '',
  '## Project',
  '',
  '- What this project is and how it is organised.',
  '',
  '## Commands',
  '',
  '- Build:',
  '- Test:',
  '',
  '## Conventions',
  '',
  '- Code style, naming, and anything agents should always or never do.',
  '',
].join('\n');

/** 项目里有没有 AGENTS.md 或 CLAUDE.md */
export async function projectHasInstructions(root: string): Promise<boolean> {
  return (await projectInstructionsName(root)) != null;
}

/** 项目里现有的说明文件名（两个都有时用 AGENTS.md），没有时 null */
export async function projectInstructionsName(root: string): Promise<InstructionFile | null> {
  const ssh = sshOf(root);
  if (!ssh) return INSTRUCTION_FILES.find((f) => existsSync(join(root, f))) ?? null;
  const r = await sshRun(ssh.host, `cd ${q(ssh.path)} || exit 90\nfor f in ${INSTRUCTION_FILES.join(' ')}; do [ -e "$f" ] && { echo "$f"; exit 0; }; done\nexit 1`);
  if (r.code === 90) throw new Error('folder-not-found');
  if (r.code !== 0) return null;
  const name = r.out.toString('utf8').trim();
  return (INSTRUCTION_FILES as readonly string[]).includes(name) ? name as InstructionFile : null;
}

export type InstructionFile = typeof INSTRUCTION_FILES[number];
/** 首页编辑说明文件的大小上限 */
export const MAX_INSTRUCTIONS = 200 * 1024;

/** 只认项目根目录下的 AGENTS.md / CLAUDE.md */
function instructionName(name: unknown): InstructionFile {
  const n = String(name ?? '');
  if (!(INSTRUCTION_FILES as readonly string[]).includes(n)) throw new Error('bad-name');
  return n as InstructionFile;
}

const keepCrlf = (old: string, text: string) => (old.includes('\r\n') ? text.replace(/\r?\n/g, '\r\n') : text);

/** 读说明文件；不给名字时读现有的那个 */
export async function readInstructions(root: string, name?: string): Promise<{ name: InstructionFile; content: string; mtime: number }> {
  const n = name ? instructionName(name) : await projectInstructionsName(root);
  if (!n) throw new Error('not-found');
  const ssh = sshOf(root);
  if (!ssh) {
    // insideProject 解开链接后检查仍在项目里
    const full = insideProject(root, n);
    const st = statSync(full);
    if (!st.isFile()) throw new Error('is-directory');
    if (st.size > MAX_INSTRUCTIONS) throw new Error('instructions-too-large');
    return { name: n, content: readFileSync(full, 'utf8'), mtime: Math.round(st.mtimeMs) };
  }
  const r = await sshReadFile(ssh, n, MAX_INSTRUCTIONS);
  if (!r.data) throw new Error('instructions-too-large');
  return { name: n, content: r.data.toString('utf8'), mtime: r.mtime };
}

/** 保存说明文件；baseMtime 和磁盘上的不一致时拒绝（打开后被别处改过）。文件不在时新建 */
export async function writeInstructions(root: string, name: string, content: string, baseMtime?: number): Promise<{ name: InstructionFile; mtime: number; size: number }> {
  const n = instructionName(name);
  if (typeof content !== 'string') throw new Error('bad-content');
  if (Buffer.byteLength(content) > MAX_INSTRUCTIONS) throw new Error('instructions-too-large');
  const ssh = sshOf(root);
  if (!ssh) {
    if (!isDir(root)) throw new Error('folder-not-found');
    if (existsSync(join(root, n))) {
      const full = insideProject(root, n);
      const st = statSync(full);
      if (!st.isFile()) throw new Error('is-directory');
      if (baseMtime != null && Math.round(st.mtimeMs) !== baseMtime) throw new Error('changed-on-disk');
      const old = st.size <= MAX_INSTRUCTIONS ? readFileSync(full, 'utf8') : '';
      writeFileSync(full, keepCrlf(old, content), 'utf8');
      const after = statSync(full);
      return { name: n, mtime: Math.round(after.mtimeMs), size: after.size };
    }
    // 新建：wx 不跟随断开的链接写到别处
    try { writeFileSync(join(root, n), content, { flag: 'wx' }); } catch (e: any) {
      throw new Error(e?.code === 'EEXIST' ? 'outside-project' : 'create-failed');
    }
    const st = statSync(join(root, n));
    return { name: n, mtime: Math.round(st.mtimeMs), size: st.size };
  }
  const buf = (old: string) => Buffer.from(keepCrlf(old, content), 'utf8');
  let cur: { mtime: number; data?: Buffer } | null = null;
  try { cur = await sshReadFile(ssh, n, MAX_INSTRUCTIONS); } catch (e: any) { if (e?.message !== 'not-found') throw e; }
  if (cur) {
    if (baseMtime != null && cur.mtime !== baseMtime) throw new Error('changed-on-disk');
    const r = await sshWriteFile(ssh, n, buf(cur.data?.toString('utf8') ?? ''), { mustExist: true });
    return { name: n, ...r };
  }
  // 不存在：是个断开的链接时不写（会写到链接指向的地方）
  const link = await sshRun(ssh.host, `cd ${q(ssh.path)} || exit 90\n[ -L ${n} ] && exit 1\nexit 0`);
  if (link.code === 90) throw new Error('folder-not-found');
  if (link.code !== 0) throw new Error('outside-project');
  const r = await sshWriteFile(ssh, n, buf(''));
  return { name: n, ...r };
}

/** 新建 AGENTS.md（已有说明文件时不覆盖），返回相对路径 */
export async function createAgentsFile(root: string): Promise<string> {
  if (await projectHasInstructions(root)) throw new Error('instructions-exist');
  const ssh = sshOf(root);
  if (!ssh) {
    if (!isDir(root)) throw new Error('folder-not-found');
    // wx：万一同时有人建了（或是个断开的链接），也不覆盖；其他失败不把带绝对路径的系统消息传给界面
    try { writeFileSync(join(root, 'AGENTS.md'), AGENTS_TEMPLATE, { flag: 'wx' }); } catch (e: any) {
      throw new Error(e?.code === 'EEXIST' ? 'instructions-exist' : 'create-failed');
    }
  } else {
    try { await sshWriteFile(ssh, 'AGENTS.md', Buffer.from(AGENTS_TEMPLATE, 'utf8')); } catch (e: any) {
      // ssh 连接本身的错误码（ssh-*）和找不到文件夹照原样给界面；其他（outside-project、error 等）统一成创建失败
      const code = String(e?.message ?? '');
      throw new Error(code.startsWith('ssh-') || code === 'folder-not-found' ? code : 'create-failed');
    }
  }
  return 'AGENTS.md';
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
