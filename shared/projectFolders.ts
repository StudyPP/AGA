// 项目的额外文件夹（settings.projectFolders）：服务器和界面共用的检查（settings.json 可能被手改过，读的时候也过一遍）。
// 路径都是 agentCwd 形式：Windows 路径 / \\wsl.localhost\… / ssh://主机/路径 / posix 路径。
import { PROJECT_FOLDERS_MAX, SETTING_PATH_MAX, type Settings } from './types.ts';

const CTRL_RE = /[\u0000-\u001f\u007f]/;
/** 看起来是绝对路径：/x、C:\x、\\server\share、ssh://主机/路径 */
const ABS_RE = /^(?:\/|[A-Za-z]:[\\/]|\\\\|\/\/|ssh:\/\/[^/\s\\]+(?:\/|$))/i;
/**
 * 同一个文件夹的另一种写法，按字面比较认不出来：\\?\C:\x、\\.\C:\x（设备路径）、\\主机\C$\x（盘符的管理共享）。
 * 不收：不然包含主文件夹的文件夹能换个写法加进来
 */
const ALIAS_RE = /^[\\/]{2}(?:[?.][\\/]|[^\\/]+[\\/][A-Za-z]\$(?:[\\/]|$))/;

/** 能不能当额外文件夹存（只看写法，不看存不存在） */
export function folderPathOk(x: unknown): x is string {
  return typeof x === 'string' && !!x && x.length <= SETTING_PATH_MAX && !CTRL_RE.test(x) && ABS_RE.test(x) && !ALIAS_RE.test(x);
}

/** 去掉 . 和 ..（不能越过根） */
const segs = (parts: string[]) => {
  const out: string[] = [];
  for (const p of parts) {
    if (!p || p === '.') continue;
    if (p === '..') out.pop();
    else out.push(p);
  }
  return out;
};

/** Windows 路径的各级：末尾的 . 和空格 Windows 会去掉（C:\work. 就是 C:\work） */
const winSegs = (parts: string[]) => segs(parts.map((p) => (p === '.' || p === '..' ? p : p.replace(/[. ]+$/, ''))));

/**
 * 比较用的写法：Windows 路径和 UNC 不分大小写、每级末尾的 . 和空格去掉、分隔符统一成 /；\\wsl$\ 和 \\wsl.localhost\ 算同一个；
 * ssh:// 的主机不分大小写、路径分大小写；posix 路径分大小写。末尾的 / 去掉
 */
export function pathKey(p: string): string {
  const s = p.trim();
  const ssh = /^ssh:\/\/([^/\s\\]+)(\/.*)?$/i.exec(s);
  if (ssh) return `ssh://${ssh[1].toLowerCase()}/${segs((ssh[2] ?? '/').split('/')).join('/')}`;
  const drive = /^([A-Za-z]):[\\/]?(.*)$/.exec(s);
  if (drive) return `${drive[1].toLowerCase()}:/${winSegs(drive[2].split(/[\\/]/)).join('/')}`.toLowerCase();
  if (/^[\\/]{2}[^\\/]/.test(s)) {
    const parts = winSegs(s.slice(2).split(/[\\/]/));
    if (parts[0] && /^wsl(?:\.localhost|\$)$/i.test(parts[0])) parts[0] = 'wsl.localhost';
    return `//${parts.join('/')}`.toLowerCase();
  }
  return `/${segs(s.split('/')).join('/')}`;
}

/** 同一个文件夹 */
export const samePath = (a: string, b: string) => pathKey(a) === pathKey(b);

/** child 在 parent 里面（不含相同） */
export function pathInside(parent: string, child: string): boolean {
  const p = pathKey(parent);
  const c = pathKey(child);
  if (p === c) return false;
  return c.startsWith(p.endsWith('/') ? p : `${p}/`);
}

/** 相同或互相包含 */
export const pathsOverlap = (a: string, b: string) => samePath(a, b) || pathInside(a, b) || pathInside(b, a);

/** 文件夹名（显示用） */
export const folderName = (p: string) => {
  const s = p.replace(/^ssh:\/\/[^/]+/i, '').replace(/[\\/]+$/, '');
  return s.split(/[\\/]/).pop() || p;
};

/** 某个项目的额外文件夹（检查过、去掉重复和主文件夹、最多 PROJECT_FOLDERS_MAX 个） */
export function foldersOf(settings: Pick<Settings, 'projectFolders'> | null | undefined, project: string): string[] {
  const all = settings?.projectFolders;
  if (!all || typeof all !== 'object' || Array.isArray(all) || !Object.prototype.hasOwnProperty.call(all, project)) return [];
  const list = all[project];
  if (!Array.isArray(list)) return [];
  const seen = new Set<string>([pathKey(project)]);
  const out: string[] = [];
  for (const x of list) {
    if (!folderPathOk(x)) continue;
    const k = pathKey(x);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(x);
    if (out.length >= PROJECT_FOLDERS_MAX) break;
  }
  return out;
}
