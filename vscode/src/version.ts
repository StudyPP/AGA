// 几个窗口共用一个 AGA 服务（globalStorage 里的 server.json）。插件更新以后，别的窗口里旧版插件启动的服务还在跑，
// 新装的这一份要认出来，换成自己的（不然界面、服务都还是旧的）。这里只放判断，不引 vscode，测试能直接跑。

/** 版本号比较（semver：1.2.3、1.2.3-dev.4）：a 比 b 新是正数，一样是 0。认不出来的按 0.0.0 算 */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string) => {
    const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(v.trim());
    return m ? { nums: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] ? m[4].split('.') : [] } : { nums: [0, 0, 0], pre: [] };
  };
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < 3; i++) if (x.nums[i] !== y.nums[i]) return x.nums[i] - y.nums[i];
  // 带 -xxx 的比不带的旧（0.8.9-dev.1 < 0.8.9）
  if (!x.pre.length || !y.pre.length) return (x.pre.length ? -1 : 0) - (y.pre.length ? -1 : 0);
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i];
    const q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    if (p === q) continue;
    const pn = /^\d+$/.test(p);
    const qn = /^\d+$/.test(q);
    if (pn && qn) return Number(p) - Number(q);
    if (pn !== qn) return pn ? -1 : 1;
    return p < q ? -1 : 1;
  }
  return 0;
}

/** 正在运行的服务是哪一份插件、哪一次构建启动的（server.json 里记着的；旧版本只记了 from） */
export interface ServiceOrigin { from?: string; version?: string; build?: string }
/** 这一份插件（version、build 是这个插件进程启动时读到的清单，文件夹里的可能已经换成新的了） */
export interface ThisCopy { path: string; version: string; build?: string }
/** 文件夹里现在那份插件的清单（版本号、构建编号）；文件夹没了、读不了是 null */
export type ManifestAt = (dir: string) => { version?: string; build?: string } | null;

/**
 * 正在运行的服务是不是比这一份更早的插件启动的（是的话这一份该换上自己的）：
 * - 同一个文件夹：构建编号不一样，而且文件夹里现在的就是这一份（旧版本没记构建编号，也算）。
 *   文件夹里已经换成别的构建了，说明这个窗口自己才是旧的（插件进程还没重启）：不算，不然两个窗口会来回停掉对方的服务
 * - 别的文件夹：版本号比这一份旧就是。server.json 没记版本时读那个文件夹的清单；文件夹已经没了（卸载了、更新后删了）也算
 * - 这一份没有构建编号（没经过打包脚本）、不知道是谁启动的：不算，照旧共用
 * 版本一样或者更新的别的文件夹（比如调试版和安装版）：不算，照旧提醒“由另一份插件启动”
 */
export function serviceIsOlder(s: ServiceOrigin, mine: ThisCopy, manifestAt: ManifestAt): boolean {
  if (!mine.build || !s.from) return false;
  if (samePlace(s.from, mine.path)) return s.build !== mine.build && manifestAt(mine.path)?.build === mine.build;
  const v = s.version ?? manifestAt(s.from)?.version ?? null;
  if (v === null) return true;
  return compareVersions(mine.version, v) > 0;
}

/** Windows 上路径不分大小写、两种斜杠 */
export const samePlace = (a: string, b: string) => {
  const n = (p: string) => (/^[A-Za-z]:[\\/]/.test(p) ? p.replace(/\//g, '\\').toLowerCase() : p).replace(/[\\/]+$/, '');
  return n(a) === n(b);
};
