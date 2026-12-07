// 把 git diff 的输出拆成文件和行（变更面板、Git 视图共用）。
// 比只看 “diff --git a/x b/x” 那一行可靠：带引号的路径、路径里有 “ b/”、二进制文件、改名都能认；
// 按 @@ 里的行数读内容，内容里以 --- / +++ 开头的行不会被当成文件头。

export interface DiffLine { kind: 'add' | 'del' | 'ctx' | 'hunk'; text: string; newNo?: number; oldNo?: number }
export interface DiffFile {
  path: string;
  /** 改名前的路径 */
  oldPath?: string;
  status?: 'added' | 'deleted' | 'renamed' | 'modified';
  binary?: boolean;
  lines: DiffLine[];
}

const ESC: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 };

/** git 的 C 风格引号："a/\303\274 x" → a/ü x（八进制是 UTF-8 字节） */
export function unquoteGitPath(s: string): string {
  if (s.length < 2 || !s.startsWith('"') || !s.endsWith('"')) return s;
  const body = s.slice(1, -1);
  const enc = new TextEncoder();
  const bytes: number[] = [];
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c !== '\\') {
      // 按码点取（emoji 等是两个 UTF-16 单元）
      const ch = String.fromCodePoint(body.codePointAt(i)!);
      for (const b of enc.encode(ch)) bytes.push(b);
      i += ch.length - 1;
      continue;
    }
    const n = body[i + 1];
    if (/[0-7]/.test(n ?? '')) {
      const oct = /^[0-7]{1,3}/.exec(body.slice(i + 1))![0];
      bytes.push(parseInt(oct, 8) & 255);
      i += oct.length;
    } else if (n !== undefined && n in ESC) { bytes.push(ESC[n]); i++; }
    else if (n !== undefined) { for (const b of enc.encode(n)) bytes.push(b); i++; }
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

/** --- / +++ 行里的路径：去掉 a/ b/ 前缀；带空格的名字 git 会在后面加一个制表符 */
function headerPath(raw: string): string | null {
  const v = raw.replace(/\t$/, '');
  if (v === '/dev/null') return null;
  const p = v.startsWith('"') ? unquoteGitPath(v) : v;
  return p.replace(/^[ab]\//, '');
}

/** rename from / to 行里的路径：没有前缀，只可能带引号 */
const barePath = (raw: string) => (raw.startsWith('"') ? unquoteGitPath(raw) : raw);

/** diff --git 那一行：带引号时按引号拆；不带时先猜（路径里有 “ b/” 时不准，后面的 +++ / rename to 会改正） */
function gitLinePath(rest: string): { a: string; b: string } | null {
  const q = /^("(?:[^"\\]|\\.)*"|\S+) ("(?:[^"\\]|\\.)*")$/.exec(rest) ?? /^("(?:[^"\\]|\\.)*") (.+)$/.exec(rest);
  if (q && (q[1].startsWith('"') || q[2].startsWith('"'))) {
    const a = unquoteGitPath(q[1]).replace(/^a\//, '');
    const b = unquoteGitPath(q[2]).replace(/^b\//, '');
    return { a, b };
  }
  // 两边一样长时（没改名）正好从中间分开，路径里有 “ b/” 也不会错
  const m = /^a\/(.*) b\/(.*)$/.exec(rest);
  if (!m) return null;
  if (rest.length % 2 === 1) {
    const half = (rest.length - 1) / 2;
    const a = rest.slice(0, half);
    const b = rest.slice(half + 1);
    if (a.startsWith('a/') && b.startsWith('b/') && a.slice(2) === b.slice(2)) return { a: a.slice(2), b: b.slice(2) };
  }
  const lazy = /^a\/(.+?) b\/(.+)$/.exec(rest);
  return lazy ? { a: lazy[1], b: lazy[2] } : { a: m[1], b: m[2] };
}

export function parseDiff(diff: string): DiffFile[] {
  const files: DiffFile[] = [];
  let cur: DiffFile | null = null;
  let oldNo = 0;
  let newNo = 0;
  // 当前块还剩几行旧的 / 新的没读
  let oldLeft = 0;
  let newLeft = 0;
  for (const line of diff.split('\n')) {
    if (cur && (oldLeft > 0 || newLeft > 0)) {
      const c = line[0];
      if (c === ' ' || (line === '' && oldLeft > 0 && newLeft > 0)) {
        cur.lines.push({ kind: 'ctx', text: line.slice(1), newNo: newNo++, oldNo: oldNo++ });
        oldLeft--; newLeft--;
        continue;
      }
      if (c === '-' && oldLeft > 0) { cur.lines.push({ kind: 'del', text: line.slice(1), oldNo: oldNo++ }); oldLeft--; continue; }
      if (c === '+' && newLeft > 0) { cur.lines.push({ kind: 'add', text: line.slice(1), newNo: newNo++ }); newLeft--; continue; }
      if (c === '\\') continue;
      // 行数对不上（被截断的输出）：当作这个块结束了，往下按文件头处理
      oldLeft = 0; newLeft = 0;
    }
    if (line.startsWith('diff --git ')) {
      const p = gitLinePath(line.slice('diff --git '.length));
      cur = { path: p?.b ?? line.slice('diff --git '.length), lines: [] };
      if (p && p.a !== p.b) cur.oldPath = p.a;
      files.push(cur);
      continue;
    }
    if (!cur) continue;
    if (line.startsWith('\\')) continue;
    const h = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(line);
    if (h) {
      oldNo = +h[1]; newNo = +h[3];
      oldLeft = h[2] === undefined ? 1 : +h[2];
      newLeft = h[4] === undefined ? 1 : +h[4];
      cur.lines.push({ kind: 'hunk', text: line });
      continue;
    }
    if (line.startsWith('new file mode')) { cur.status = 'added'; continue; }
    if (line.startsWith('deleted file mode')) { cur.status = 'deleted'; continue; }
    // rename / copy from、to 后面的路径不带 a/ b/ 前缀（文件夹恰好叫 a 或 b 时不能去掉），只去引号
    if (line.startsWith('rename from ') || line.startsWith('copy from ')) { cur.oldPath = barePath(line.slice(line.indexOf(' from ') + 6)); cur.status = 'renamed'; continue; }
    if (line.startsWith('rename to ') || line.startsWith('copy to ')) { cur.path = barePath(line.slice(line.indexOf(' to ') + 4)); cur.status = 'renamed'; continue; }
    if (line.startsWith('Binary files ') || line === 'GIT binary patch') { cur.binary = true; continue; }
    if (line.startsWith('+++ ')) { const p = headerPath(line.slice(4)); if (p) cur.path = p; continue; }
    if (line.startsWith('--- ')) {
      const p = headerPath(line.slice(4));
      // 删掉的文件：+++ 是 /dev/null，路径以这里为准
      if (p && cur.status === 'deleted') cur.path = p;
      continue;
    }
  }
  for (const f of files) {
    if (!f.status) f.status = f.oldPath && f.oldPath !== f.path ? 'renamed' : 'modified';
    if (f.oldPath === f.path) delete f.oldPath;
  }
  return files;
}
