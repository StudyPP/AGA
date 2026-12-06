// 三个 agent 的图标：直接取自本机已安装的桌面软件，不打包任何第三方图标。
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentId } from '../shared/types.ts';
import { locateDesktopApp } from './engines.ts';
import { canUsePowershell, platform, powershell, psQuote, toAgentPath } from './platform.ts';
import { execFile } from 'node:child_process';
import { dataDir } from './store.ts';

// Microsoft Store 包里的高清图标，按优先顺序
const APPX: Partial<Record<AgentId, { packages: string[]; files: string[] }>> = {
  cc: {
    packages: ['AnthropicPBC.Claude', 'Claude'],
    files: ['Square44x44Logo.targetsize-256_altform-unplated.png', 'Square150x150Logo.scale-400.png', 'Square150x150Logo.scale-200.png', 'Square44x44Logo.scale-400.png', 'StoreLogo.png'],
  },
  cx: {
    packages: ['OpenAI.Codex'],
    // 白色线条、透明底；界面里给它垫一块黑色圆角底
    files: ['Square44x44Logo.targetsize-256_altform-unplated.png', 'Square150x150Logo.scale-200.png', 'icon.png'],
  },
};

const pending = new Map<AgentId, Promise<Buffer | null>>();

/** macOS：从应用包里的 .icns 转出 256 像素的 PNG */
async function extractMac(agent: AgentId, out: string): Promise<boolean> {
  const app = locateDesktopApp(agent);
  if (!app) return false;
  const run = (cmd: string, args: string[]) => new Promise<string | null>((resolve) =>
    execFile(cmd, args, { encoding: 'utf8', timeout: 20000 }, (err, so) => resolve(err ? null : so.trim())));
  let icon = await run('/usr/bin/plutil', ['-extract', 'CFBundleIconFile', 'raw', join(app, 'Contents/Info.plist')]);
  if (!icon) return false;
  if (!/\.icns$/i.test(icon)) icon += '.icns';
  const src = join(app, 'Contents/Resources', icon);
  if (!existsSync(src)) return false;
  await run('/usr/bin/sips', ['-s', 'format', 'png', '-Z', '256', src, '--out', out]);
  return existsSync(out);
}

async function extract(agent: AgentId, out: string): Promise<boolean> {
  if (platform === 'mac') return extractMac(agent, out);
  if (!canUsePowershell()) return false;
  const dest = psQuote(toAgentPath(out));
  const appx = APPX[agent];
  if (appx) {
    // 找到安装位置，按顺序找第一个存在的图标文件复制出来
    const script = [
      `$pkg = Get-AppxPackage | Where-Object { @(${appx.packages.map(psQuote).join(',')}) -contains $_.Name } | Sort-Object Version -Descending | Select-Object -First 1`,
      'if (-not $pkg) { exit 1 }',
      `foreach ($f in @(${appx.files.map(psQuote).join(',')})) {`,
      `  foreach ($d in @('assets', 'Assets')) { $p = Join-Path (Join-Path $pkg.InstallLocation $d) $f; if (Test-Path $p) { Copy-Item $p ${dest} -Force; exit 0 } }`,
      '}',
      'exit 1',
    ].join('\n');
    try { await powershell(script, 30000); } catch { /* 退回到从 exe 提取 */ }
    if (existsSync(out)) return true;
  }
  const exe = agent === 'ag' ? locateDesktopApp('ag') : null;
  if (!exe) return false;
  // 从 exe 里提取 256 像素的图标（ExtractAssociatedIcon 只有 32 像素，放大会糊）
  const script = [
    'Add-Type -AssemblyName System.Drawing',
    'Add-Type -TypeDefinition \'using System; using System.Runtime.InteropServices; public class AgaIcon { [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern uint PrivateExtractIcons(string f, int i, int cx, int cy, IntPtr[] h, uint[] id, uint n, uint fl); [DllImport("user32.dll")] public static extern bool DestroyIcon(IntPtr h); }\'',
    '$h = New-Object IntPtr[] 1; $id = New-Object uint[] 1',
    `$n = [AgaIcon]::PrivateExtractIcons(${psQuote(toAgentPath(exe))}, 0, 256, 256, $h, $id, 1, 0)`,
    `if ($n -ge 1 -and $h[0] -ne [IntPtr]::Zero) { $i = [System.Drawing.Icon]::FromHandle($h[0]); $i.ToBitmap().Save(${dest}, [System.Drawing.Imaging.ImageFormat]::Png); [AgaIcon]::DestroyIcon($h[0]) | Out-Null }`,
    `else { [System.Drawing.Icon]::ExtractAssociatedIcon(${psQuote(toAgentPath(exe))}).ToBitmap().Save(${dest}, [System.Drawing.Imaging.ImageFormat]::Png) }`,
  ].join('\n');
  try { await powershell(script, 30000); } catch { return false; }
  return existsSync(out);
}

/** 返回 PNG；拿不到时返回 null（界面会退回到文字徽标） */
export function agentIcon(agent: AgentId): Promise<Buffer | null> {
  // 注册的 agent 没有图标，界面用文字徽标
  if (!['cc', 'cx', 'ag'].includes(agent)) return Promise.resolve(null);
  if (!pending.has(agent)) {
    pending.set(agent, (async () => {
      const dir = join(dataDir, 'icons');
      mkdirSync(dir, { recursive: true });
      const out = join(dir, `${agent}.png`);
      // 缓存一周，软件更新后图标可能会变
      const fresh = existsSync(out) && Date.now() - statSync(out).mtimeMs < 7 * 86400000;
      if (!fresh && !(await extract(agent, out)) && !existsSync(out)) return null;
      return readFileSync(out);
    })());
  }
  return pending.get(agent)!;
}
