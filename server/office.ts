// Office 文档预览：用本机装的 Word / PowerPoint 把文档导出成 PDF，再用 PDF 阅读器显示（可以批注）。
// 结果按“路径 + 大小 + 修改时间”缓存；一次只转一个，避免同时开好几个 Word。
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, extname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { dataDir } from './store.ts';
import { compareVersionDesc, isPosixNative, platform, powershell, psQuote, toAgentPath, which, winHome } from './platform.ts';

const WORD = new Set(['.docx', '.doc', '.rtf', '.odt']);
const SLIDES = new Set(['.pptx', '.ppt', '.odp']);

/** 转换结果放在 Windows 能写的地方（WSL 下放到 Windows 的临时目录） */
function cacheDir(): string {
  const dir = platform === 'wsl' && winHome ? join(winHome, 'AppData/Local/Temp/aga-office') : join(dataDir, 'cache', 'office');
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** 生成转换用的 PowerShell 脚本。只在转换前没有打开的文档时才退出 Office，不会关掉用户正在用的窗口 */
export function officeScript(input: string, output: string, ext: string): string {
  const release = '[void][Runtime.InteropServices.Marshal]::ReleaseComObject($app)';
  if (WORD.has(ext)) {
    return [
      "$ErrorActionPreference = 'Stop'",
      '$app = New-Object -ComObject Word.Application',
      '$app.Visible = $false',
      '$app.DisplayAlerts = 0',
      '$before = $app.Documents.Count',
      'try {',
      // Open(文件, 确认转换, 只读, 加入最近使用)
      `  $d = $app.Documents.Open(${psQuote(input)}, $false, $true, $false)`,
      `  $d.ExportAsFixedFormat(${psQuote(output)}, 17)`,
      '  $d.Close(0)',
      '} finally { if ($before -eq 0 -and $app.Documents.Count -eq 0) { $app.Quit() }; ' + release + ' }',
    ].join('\n');
  }
  if (SLIDES.has(ext)) {
    return [
      "$ErrorActionPreference = 'Stop'",
      '$app = New-Object -ComObject PowerPoint.Application',
      '$before = $app.Presentations.Count',
      'try {',
      // Open(文件, 只读, 无标题, 不显示窗口)
      `  $p = $app.Presentations.Open(${psQuote(input)}, -1, 0, 0)`,
      `  $p.SaveAs(${psQuote(output)}, 32)`,
      '  $p.Close()',
      '} finally { if ($before -eq 0 -and $app.Presentations.Count -eq 0) { $app.Quit() }; ' + release + ' }',
    ].join('\n');
  }
  throw new Error('unsupported');
}

/** macOS：用 LibreOffice（如果装了）无界面转成 PDF；Microsoft Office for Mac 不能可靠地在后台转换 */
const SOFFICE = ['/Applications/LibreOffice.app/Contents/MacOS/soffice', '/opt/homebrew/bin/soffice', '/usr/local/bin/soffice'];

export interface SofficeDeps {
  which(name: string): string | null;
  exists(p: string): boolean;
  readdir(p: string): string[];
}

const realDeps: SofficeDeps = { which: (n) => which(n), exists: existsSync, readdir: (p) => readdirSync(p) };

/** 可能的 soffice 位置（按顺序，可能有不存在的）。Linux：PATH、发行版的包、官方 deb（/opt/libreoffice<版本>，取最新）、snap */
export function sofficeCandidates(plat: 'mac' | 'linux', d: SofficeDeps = realDeps): string[] {
  if (plat === 'mac') return SOFFICE;
  let opt: string[] = [];
  try { opt = d.readdir('/opt').filter((n) => /^libreoffice/i.test(n)).sort(compareVersionDesc).map((n) => `/opt/${n}/program/soffice`); } catch { /* 没有 /opt */ }
  const all = [d.which('soffice'), d.which('libreoffice'), '/usr/bin/soffice', '/usr/lib/libreoffice/program/soffice', ...opt, '/snap/bin/libreoffice']
    .filter((p): p is string => !!p);
  // snap 版排在最后：PATH 里加了 /snap/bin，which 可能先找到它；同时装了别的版本时用别的
  return [...all.filter((p) => !isSnap(p)), ...all.filter(isSnap)];
}

const isSnap = (p: string) => p.startsWith('/snap/');

/**
 * 转换用的临时目录放在哪里。snap 版 LibreOffice 有自己私有的 /tmp，写到 /tmp 的 PDF AGA 看不到（只会报 no output）；
 * 放到 ~/snap/<snap 名>/common：snap 能写，外面也是同一个路径。/snap/bin/libreoffice 的 snap 名是 libreoffice，
 * /snap/bin/foo.bar 的是 foo
 */
export function sofficeWorkRoot(exe: string, home: string, tmp: string): string {
  if (!isSnap(exe)) return tmp;
  return join(home, 'snap', basename(exe).split('.')[0] || 'libreoffice', 'common');
}

/** 找到的第一个 soffice；没有时为 null */
export function findSoffice(plat: 'mac' | 'linux', d: SofficeDeps = realDeps): string | null {
  return sofficeCandidates(plat, d).find((p) => d.exists(p)) ?? null;
}

/** 找不到 LibreOffice 时的错误：Mac 沿用 no-office，Linux 明确说要 LibreOffice */
export const noSofficeError = (plat: 'mac' | 'linux') => (plat === 'linux' ? 'no-libreoffice' : 'no-office');

/** 移动文件；临时目录和缓存不在同一个文件系统（/tmp 是 tmpfs）时 rename 会报 EXDEV，改成复制 */
function moveFile(from: string, to: string): void {
  try { renameSync(from, to); } catch (e: any) {
    if (e?.code !== 'EXDEV') throw e;
    copyFileSync(from, to);
  }
}

function sofficeToPdf(input: string, out: string, plat: 'mac' | 'linux'): Promise<void> {
  const exe = findSoffice(plat);
  if (!exe) return Promise.reject(new Error(noSofficeError(plat)));
  const root = sofficeWorkRoot(exe, homedir(), tmpdir());
  try { mkdirSync(root, { recursive: true }); } catch { /* 下面的 mkdtemp 会报错 */ }
  const dir = mkdtempSync(join(root, 'aga-office-'));
  // Linux：用单独的配置目录，用户开着 LibreOffice 时也能转换（否则会交给已经开着的那个，什么也不输出）
  const profile = plat === 'linux' ? [`-env:UserInstallation=${pathToFileURL(join(dir, 'profile')).href}`] : [];
  // snap 版只能读家目录里不隐藏的文件：先把要转的文件复制到它能读的临时目录里
  let src = input;
  if (isSnap(exe)) { try { src = join(dir, basename(input)); copyFileSync(input, src); } catch { src = input; } }
  return new Promise((resolve, reject) => {
    execFile(exe, [...profile, '--headless', '--convert-to', 'pdf', '--outdir', dir, src], { timeout: 180000 }, (err) => {
      const made = join(dir, `${basename(input, extname(input))}.pdf`);
      try {
        if (!err && existsSync(made)) { moveFile(made, out); resolve(); }
        else reject(new Error(`office-failed: ${String(err?.message ?? 'no output').slice(0, 300)}`));
      } catch (e: any) {
        reject(new Error(`office-failed: ${String(e?.message ?? e).slice(0, 300)}`));
      }
      rmSync(dir, { recursive: true, force: true });
    });
  });
}

let queue: Promise<unknown> = Promise.resolve();

/**
 * 转换结果的缓存键：路径 + 大小 + 修改时间，再加 inode 和 ctime——在 AGA 里改过的文件是原子替换的，inode 一定变，
 * 即使大小相同、修改时间精度很粗（FAT 2 秒）也不会拿到旧的 PDF
 */
export function cacheKey(full: string, st: { size: number; mtimeMs: number; ino?: number | bigint; ctimeMs?: number }): string {
  return createHash('sha1').update(`${full}|${st.size}|${st.mtimeMs}|${st.ino ?? ''}|${st.ctimeMs ?? ''}`).digest('hex').slice(0, 20);
}

export async function officeToPdf(full: string): Promise<string> {
  const ext = extname(full).toLowerCase();
  if (!WORD.has(ext) && !SLIDES.has(ext)) throw new Error('unsupported');
  const st = statSync(full);
  const key = cacheKey(full, st);
  const out = join(cacheDir(), `${key}.pdf`);
  if (existsSync(out)) return out;
  const job = queue.then(async () => {
    if (existsSync(out)) return;
    if (platform === 'mac') { await sofficeToPdf(full, out, 'mac'); return; }
    if (isPosixNative) { await sofficeToPdf(full, out, 'linux'); return; }
    try {
      await powershell(officeScript(toAgentPath(full), toAgentPath(out), ext), 180000);
    } catch (e: any) {
      const msg = String(e?.message ?? e);
      // 没装 Office：COM 类没有注册
      throw new Error(/80040154|class not registered|没有注册|Cannot create|无法创建/i.test(msg) ? 'no-office' : `office-failed: ${msg.split('\n').slice(-3).join(' ').slice(0, 300)}`);
    }
  });
  queue = job.catch(() => {});
  await job;
  if (!existsSync(out)) throw new Error('office-failed');
  return out;
}
