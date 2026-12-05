// Office 文档预览：用本机装的 Word / PowerPoint 把文档导出成 PDF，再用 PDF 阅读器显示（可以批注）。
// 结果按“路径 + 大小 + 修改时间”缓存；一次只转一个，避免同时开好几个 Word。
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, extname, join } from 'node:path';
import { dataDir } from './store.ts';
import { platform, powershell, psQuote, toAgentPath, winHome } from './platform.ts';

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

function sofficeToPdf(input: string, out: string): Promise<void> {
  const exe = SOFFICE.find((p) => existsSync(p));
  if (!exe) return Promise.reject(new Error('no-office'));
  const dir = mkdtempSync(join(tmpdir(), 'aga-office-'));
  return new Promise((resolve, reject) => {
    execFile(exe, ['--headless', '--convert-to', 'pdf', '--outdir', dir, input], { timeout: 180000 }, (err) => {
      const made = join(dir, `${basename(input, extname(input))}.pdf`);
      if (!err && existsSync(made)) { renameSync(made, out); resolve(); }
      else reject(new Error(`office-failed: ${String(err?.message ?? 'no output').slice(0, 300)}`));
      rmSync(dir, { recursive: true, force: true });
    });
  });
}

let queue: Promise<unknown> = Promise.resolve();

export async function officeToPdf(full: string): Promise<string> {
  const ext = extname(full).toLowerCase();
  if (!WORD.has(ext) && !SLIDES.has(ext)) throw new Error('unsupported');
  if (platform === 'other') throw new Error('no-office');
  const st = statSync(full);
  const key = createHash('sha1').update(`${full}|${st.size}|${st.mtimeMs}`).digest('hex').slice(0, 20);
  const out = join(cacheDir(), `${key}.pdf`);
  if (existsSync(out)) return out;
  const job = queue.then(async () => {
    if (existsSync(out)) return;
    if (platform === 'mac') { await sofficeToPdf(full, out); return; }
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
