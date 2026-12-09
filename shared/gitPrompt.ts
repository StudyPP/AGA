// 起草提交说明：拼给 agent 的提示词、清理 agent 的回答。只用暂存的改动；AGA 不会因此提交任何东西。
import type { GitFileCode, Lang } from './types.ts';

/** 补丁一共最多给这么多字（平分给各个文件） */
export const AI_PATCH_BUDGET = 60000;
/** 文件列表最多这么多字 */
export const AI_FILES_BUDGET = 6000;
/** 补丁超过这么大时只给文件列表 */
export const AI_PATCH_LIMIT = 1024 * 1024;
export const AI_SUBJECT_MAX = 72;
export const AI_BODY_MAX = 2000;
const TRUNC = '[… truncated]';

/** 可能含密钥的文件：只给名字，内容一律不发 */
export const SECRET_FILE_RE = new RegExp('(^|/)(' + [
  '\\.env(\\..*)?', '\\.envrc', '\\.git-credentials', '\\.aws/credentials', '\\.pypirc', '\\.pgpass', '\\.htpasswd', '\\.npmrc', '\\.netrc',
  'credentials?\\.json', 'secrets?\\.(json|ya?ml|toml)',
  '.*\\.tfvars(\\.json)?', '.*\\.tfstate(\\.backup)?',
  '.*\\.(pem|key|p12|pfx|jks|keystore|kdbx|asc|gpg)',
  'id_(rsa|dsa|ed25519|ecdsa)(\\.pub)?',
].join('|') + ')$', 'i');

export interface CommitPromptInput {
  branch: string | null;
  files: { code: GitFileCode; path: string; orig?: string }[];
  /** 暂存的补丁（git diff --cached）；太大时为空，patchTooLarge = true */
  patch: string;
  patchTooLarge?: boolean;
  /** 最近的提交标题（风格参考） */
  subjects: string[];
  /** 设置里的附加要求 */
  instructions?: string;
  /** 界面语言：只有最近的提交不是英文时才用它指定说明的语言 */
  uiLang: Lang;
}

/** 补丁按文件拆开（每段从 diff --git 开始）；paths 是这一段提到的路径（改名时新旧都有） */
export function splitPatch(patch: string): { path: string; paths: string[]; text: string }[] {
  const out: { path: string; paths: string[]; text: string }[] = [];
  const re = /^diff --git /gm;
  const starts: number[] = [];
  for (let m = re.exec(patch); m; m = re.exec(patch)) starts.push(m.index);
  const strip = (p: string) => p.replace(/\t$/, '').replace(/^"|"$/g, '').replace(/^[ab]\//, '');
  for (let k = 0; k < starts.length; k++) {
    const text = patch.slice(starts[k], k + 1 < starts.length ? starts[k + 1] : patch.length);
    const head = /^diff --git (.*)$/m.exec(text)?.[1] ?? '';
    const named = [...text.matchAll(/^(?:\+\+\+|---|rename from|rename to|copy from|copy to) (.+)$/gm)]
      .map((m) => strip(m[1])).filter((p) => p && p !== '/dev/null');
    const lazy = /^"?a\/(.+?)"? "?b\/(.+?)"?$/.exec(head);
    const paths = [...new Set([...named, ...(lazy ? [lazy[1], lazy[2]] : [])])];
    out.push({ path: named.find((_, i) => i > 0) ?? named[0] ?? lazy?.[2] ?? head, paths, text });
  }
  return out;
}

/** 截到 max 字以内的最后一个整行，后面加上截断标记 */
function cutLines(text: string, max: number): string {
  if (text.length <= max) return text;
  const room = Math.max(0, max - TRUNC.length - 1);
  const cut = text.slice(0, room);
  const nl = cut.lastIndexOf('\n');
  return `${nl > 0 ? cut.slice(0, nl + 1) : ''}${TRUNC}\n`;
}

/**
 * 预算平分给各个文件：小文件用不完的份额再分给大文件（一个 500k 的文件挤不掉别的文件）。
 * 返回每个文件分到的字数
 */
export function fairShare(sizes: number[], budget: number): number[] {
  const out = sizes.map(() => 0);
  let left = budget;
  let open = sizes.map((_, i) => i);
  while (open.length && left > 0) {
    const share = Math.floor(left / open.length);
    if (share <= 0) break;
    const small = open.filter((i) => sizes[i] - out[i] <= share);
    if (!small.length) { for (const i of open) out[i] += share; left -= share * open.length; break; }
    for (const i of small) { left -= sizes[i] - out[i]; out[i] = sizes[i]; }
    open = open.filter((i) => !small.includes(i));
  }
  return out;
}

/** 最近的提交标题是不是大多不是英文（含中日韩文字、西里尔字母等） */
export function subjectsNonEnglish(subjects: string[]): boolean {
  if (!subjects.length) return false;
  const non = subjects.filter((s) => /[^\x00-\x7f‘-”…–—]/.test(s)).length;
  return non * 2 > subjects.length;
}

const LANG_NAME: Record<Lang, string> = { zh: 'Chinese (简体中文)', en: 'English' };

/** 起草提交说明的提示词的第一句（导入历史会话时用来认出这种辅助运行） */
export const COMMIT_PROMPT_INTRO = 'Write a git commit message for the staged changes below.';

export function buildCommitPrompt(i: CommitPromptInput): string {
  const fileLines = i.files.map((f) => `${f.code}\t${f.orig ? `${f.orig} -> ` : ''}${f.path}`).join('\n');
  const parts: string[] = [
    COMMIT_PROMPT_INTRO,
    '',
    'Rules:',
    `- First line: an imperative summary of at most ${AI_SUBJECT_MAX} characters, with no trailing period.`,
    '- Optionally, a blank line and then a short body explaining why the change was made.',
    '- Output the commit message only: no code fences, no quotes, no preamble.',
    '- No trailers (no Co-authored-by, no Signed-off-by) and no mention of AI or of who wrote the message.',
    '- Do not use any tools; everything you need is in this message.',
  ];
  if (subjectsNonEnglish(i.subjects)) parts.push(`- Write the message in ${LANG_NAME[i.uiLang]}.`);
  if (i.branch) parts.push('', `Branch: ${i.branch}`);
  parts.push('', 'Staged files (status, path):', cutLines(fileLines, AI_FILES_BUDGET).trimEnd());
  if (i.subjects.length) parts.push('', 'Recent commit subjects in this repository (match their style):', ...i.subjects.slice(0, 15).map((s) => `- ${s}`));
  const secret = i.files.filter((f) => SECRET_FILE_RE.test(f.path));
  if (i.patchTooLarge || i.patch.length > AI_PATCH_LIMIT) {
    parts.push('', 'The staged diff is too large to include; use the file list above.');
  } else {
    // 可能含密钥的文件：从补丁里拿掉，只留名字
    const chunks = splitPatch(i.patch).filter((c) => !c.paths.some((p) => SECRET_FILE_RE.test(p)));
    const shares = fairShare(chunks.map((c) => c.text.length), AI_PATCH_BUDGET);
    const body = chunks.map((c, k) => cutLines(c.text, shares[k])).filter((t) => t.trim()).join('');
    parts.push('', 'Staged diff:', body.trimEnd() || '(no textual changes)');
  }
  if (secret.length) parts.push('', `Contents withheld (may contain secrets): ${secret.map((f) => f.path).join(', ')}`);
  const extra = (i.instructions ?? '').trim().slice(0, 2000);
  if (extra) parts.push('', 'Additional instructions from the user:', extra);
  return parts.join('\n');
}

/**
 * 清理 agent 的回答：去掉代码围栏、外层引号、署名之类的尾行，标题去句号、限长。
 * 清理完是空的返回 null（界面报 ai-empty，不塞一句凑数的话）
 */
export function cleanCommitMessage(text: string): string | null {
  let t = (text ?? '').replace(/\r\n?/g, '\n').trim();
  // 代码围栏：只去掉围栏那一行
  t = t.split('\n').filter((l) => !/^\s*(```|~~~)/.test(l)).join('\n').trim();
  // 整段被引号包着
  for (const [a, b] of [['"', '"'], ["'", "'"], ['`', '`'], ['“', '”'], ['「', '」']]) {
    if (t.length >= 2 && t.startsWith(a) && t.endsWith(b)) { t = t.slice(a.length, t.length - b.length).trim(); break; }
  }
  const lines = t.split('\n')
    .filter((l) => !/^\W*(co-authored-by|signed-off-by|generated (with|by))\b/i.test(l.trim()))
    .map((l) => l.replace(/\s+$/, ''));
  while (lines.length && !lines[0].trim()) lines.shift();
  if (!lines.length) return null;
  let subject = lines[0].trim().replace(/^(commit message|subject)\s*:\s*/i, '');
  subject = subject.replace(/[.。]+$/, '').trim();
  if (subject.length > AI_SUBJECT_MAX) {
    const cut = subject.slice(0, AI_SUBJECT_MAX + 1);
    const sp = cut.lastIndexOf(' ');
    subject = (sp > 20 ? cut.slice(0, sp) : subject.slice(0, AI_SUBJECT_MAX)).replace(/[\s,;:.。-]+$/, '');
  }
  if (!subject) return null;
  let body = lines.slice(1).join('\n').replace(/\n{3,}/g, '\n\n').trim();
  if (body.length > AI_BODY_MAX) body = body.slice(0, AI_BODY_MAX).trimEnd();
  return body ? `${subject}\n\n${body}` : subject;
}
