// .gitignore：一次运行新建、改过的文件里，不列被忽略的（bin/、obj/ 这些构建输出）。
// 读项目文件夹和它往上到仓库根目录的那几份（见 projfs.ts projectGitignore）；项目里面子文件夹的 .gitignore、
// .git/info/exclude、全局的忽略规则不看。规则按 git 的写法：
// # 注释、! 取反、结尾 / 只匹配文件夹、开头或中间有 / 时从根目录算、* ? [..] 和 **。

interface Rule { re: RegExp; neg: boolean; dirOnly: boolean }

/** 单独的 *（不是 ** 的）超过这么多个的规则跳过：正则回溯会很慢（.gitignore 是项目里的文件，不能让它卡住 AGA） */
const MAX_STARS = 4;
const MAX_RULE = 1000;

/** 一条规则的通配符 → 正则（匹配整个相对路径）；太复杂的返回 null */
function globRe(glob: string, anchored: boolean): RegExp | null {
  glob = glob.replace(/(?<![*/])\*{2,}(?![*/])/g, '*');
  if ((glob.replace(/\*\*/g, '').match(/\*/g) ?? []).length > MAX_STARS) return null;
  let s = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        const atStart = i === 0 || glob[i - 1] === '/';
        const atEnd = i + 2 === glob.length || glob[i + 2] === '/';
        if (atStart && atEnd) {
          // **/ = 任意几层文件夹（包括 0 层）；结尾的 /** = 里面的所有东西
          if (i + 2 === glob.length) s += '.*';
          else { s += '(?:.*/)?'; i++; }
          i++;
          continue;
        }
      }
      s += '[^/]*';
    } else if (c === '?') s += '[^/]';
    else if (c === '[') {
      const end = glob.indexOf(']', i + 2);
      if (end < 0) { s += '\\['; continue; }
      let body = glob.slice(i + 1, end).replace(/\\/g, '\\\\');
      if (body.startsWith('!')) body = '^' + body.slice(1);
      s += `[${body}]`;
      i = end;
    } else if (c === '\\' && i + 1 < glob.length) { s += glob[++i].replace(/[.*+?^${}()|[\]\\/]/g, '\\$&'); }
    else s += c.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  }
  return new RegExp(anchored ? `^${s}$` : `^(?:.*/)?${s}$`);
}

/** 去掉行尾的空格（git 只去空格，不去 tab；\ 转义的空格留着）。不用正则：很长的空白不会变慢 */
function trimEnd(line: string): string {
  let e = line.length;
  while (e > 0 && line[e - 1] === ' ' && line[e - 2] !== '\\') e--;
  return line.slice(0, e);
}

/** 解析 .gitignore 的内容；之后用 ignored(path) 判断一个相对路径（用 / 分隔）是否被忽略 */
export function gitignoreMatcher(text: string): (path: string) => boolean {
  const rules: Rule[] = [];
  for (const raw of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    let line = trimEnd(raw);
    // 空行、注释；特别长的规则（真实的不会这么长，正则也编不出来）跳过
    if (!line || line.startsWith('#') || line.length > MAX_RULE) continue;
    let neg = false;
    if (line.startsWith('!')) { neg = true; line = line.slice(1); }
    else if (line.startsWith('\\!') || line.startsWith('\\#')) line = line.slice(1);
    let dirOnly = false;
    if (line.endsWith('/')) { dirOnly = true; line = line.replace(/\/+$/, ''); }
    if (!line) continue;
    // 开头或中间有 / 时只从根目录匹配；开头的 / 去掉
    const anchored = line.includes('/');
    line = line.replace(/^\//, '');
    try { const re = globRe(line, anchored); if (re) rules.push({ re, neg, dirOnly }); } catch { /* 写错的规则跳过 */ }
  }
  if (!rules.length) return () => false;
  // 最后一条匹配上的规则说了算：从后往前找，找到就停
  const test = (p: string, dir: boolean) => {
    for (let i = rules.length - 1; i >= 0; i--) {
      const r = rules[i];
      if ((!r.dirOnly || dir) && r.re.test(p)) return !r.neg;
    }
    return false;
  };
  // 同一个文件夹下的文件共用上层文件夹的结果
  const dirs = new Map<string, boolean>();
  const dirIgnored = (d: string): boolean => {
    let v = dirs.get(d);
    if (v === undefined) {
      const up = d.lastIndexOf('/');
      // 上层文件夹被忽略了，里面的东西就算有 ! 也找不回来（和 git 一样）
      v = (up > 0 && dirIgnored(d.slice(0, up))) || test(d, true);
      dirs.set(d, v);
    }
    return v;
  };
  return (path) => {
    const p = path.split('/').filter(Boolean).join('/');
    const up = p.lastIndexOf('/');
    return (up > 0 && dirIgnored(p.slice(0, up))) || test(p, false);
  };
}

/**
 * 几份 .gitignore 合起来：prefix 是从那份文件所在的文件夹到项目文件夹的相对路径（'' = 同一个文件夹）。
 * 例如项目是仓库里的 src/App，仓库根目录的那份的 prefix 是 'src/App/'。有一份说忽略就算忽略
 */
export function gitignoreSet(files: { prefix: string; text: string }[]): (path: string) => boolean {
  const ms = files.filter((f) => f.text.trim()).map((f) => ({ prefix: f.prefix, ig: gitignoreMatcher(f.text) }));
  if (!ms.length) return () => false;
  return (path) => ms.some((m) => m.ig(m.prefix + path));
}
