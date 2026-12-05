// 打包 Windows 桌面应用：
//   1. 构建界面（vite）
//   2. 把主进程、本地服务、preload 打成单文件（esbuild）
//   3. 用 @electron/packager 生成 Windows x64 应用（不需要 Windows 上装任何构建工具）
//   4. 在 WSL 里构建时，复制到 Windows 盘上（默认 C:\Users\<你>\AGA），方便直接双击运行
//
//   node scripts/build-desktop.mjs [--no-copy]
//   node scripts/build-desktop.mjs --mac     macOS（Apple 芯片，arm64）。
//     在 Mac 上（开发版）：本地签名后装到 /Applications/AGA.app（AGA_INSTALL_DIR 可改），正在运行的 AGA 先正常退出，装好再打开。
//     加 --dist 或在 CI 里：不安装，生成 release/AGA-mac-arm64.dmg 和 .zip（GitHub Releases 用）。
//     在 Linux / WSL 上：生成没签名的 release/AGA-mac-arm64.zip，在 Mac 上解压后需要做一次本地签名（见 README）
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { packager } from '@electron/packager';

const require = createRequire(import.meta.url);
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const STAGE = join(ROOT, 'dist/desktop');
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const electronVersion = require('electron/package.json').version;
const MAC = process.argv.includes('--mac');

console.log('› 构建界面');
execFileSync(process.execPath, [join(ROOT, 'node_modules/vite/bin/vite.js'), 'build'], { cwd: ROOT, stdio: 'inherit' });

console.log('› 打包主进程');
rmSync(STAGE, { recursive: true, force: true });
mkdirSync(STAGE, { recursive: true });
const common = { bundle: true, platform: 'node', format: 'cjs', target: 'node22', external: ['electron', 'vite'], logLevel: 'warning' };
await build({ ...common, entryPoints: [join(ROOT, 'electron/main.ts')], outfile: join(STAGE, 'main.cjs') });
await build({ ...common, entryPoints: [join(ROOT, 'electron/preload.ts')], outfile: join(STAGE, 'preload.cjs') });
cpSync(join(ROOT, 'dist/web'), join(STAGE, 'web'), { recursive: true });
cpSync(join(ROOT, 'build/icon.png'), join(STAGE, 'icon.png'));
writeFileSync(join(STAGE, 'package.json'), JSON.stringify({
  name: 'aga', productName: 'AGA', version: pkg.version, description: pkg.description, main: 'main.cjs',
}, null, 2));

if (MAC) {
  console.log(`› 生成 macOS 应用（Electron ${electronVersion}，arm64）`);
  const [macOut] = await packager({
    dir: STAGE,
    name: 'AGA',
    platform: 'darwin',
    arch: 'arm64',
    electronVersion,
    icon: join(ROOT, 'build/icon.icns'),
    out: join(ROOT, 'release'),
    overwrite: true,
    asar: true,
    prune: false,
    appVersion: pkg.version,
    appBundleId: 'app.aga.desktop',
    appCategoryType: 'public.app-category.developer-tools',
    darwinDarkModeSupport: true,
  });
  const zip = join(ROOT, 'release', 'AGA-mac-arm64.zip');
  rmSync(zip, { force: true });
  if (process.platform === 'darwin') {
    // 在 Mac 上构建：本地签名（ad-hoc）。没有签名的 Apple 芯片程序根本不能运行；
    // 签过之后，下载的人第一次打开时在“隐私与安全性”里点“仍要打开”即可，不用开终端
    const app = join(macOut, 'AGA.app');
    execFileSync('codesign', ['--force', '--deep', '--sign', '-', app], { stdio: 'inherit' });
    execFileSync('codesign', ['--verify', '--deep', '--strict', app], { stdio: 'inherit' });
    if (!process.env.CI && !process.argv.includes('--dist')) {
      installMac(app);
      process.exit(0);
    }
    execFileSync('ditto', ['-c', '-k', '--keepParent', app, zip]);
    // 磁盘映像：打开后把 AGA 拖进“应用程序”
    const dmgDir = join(ROOT, 'release', 'dmg');
    rmSync(dmgDir, { recursive: true, force: true });
    mkdirSync(dmgDir, { recursive: true });
    execFileSync('ditto', [app, join(dmgDir, 'AGA.app')]);
    execFileSync('ln', ['-s', '/Applications', join(dmgDir, 'Applications')]);
    const dmg = join(ROOT, 'release', 'AGA-mac-arm64.dmg');
    rmSync(dmg, { force: true });
    execFileSync('hdiutil', ['create', '-volname', 'AGA', '-srcfolder', dmgDir, '-ov', '-format', 'UDZO', dmg], { stdio: 'inherit' });
    console.log('  →', dmg);
  } else {
    // zip -y 保留 Electron 框架里的符号链接（丢了的话应用打不开）
    execFileSync('zip', ['-qry', zip, 'AGA.app'], { cwd: macOut });
  }
  console.log('  →', zip);
  const isWslHost = existsSync('/proc/version') && /microsoft/i.test(readFileSync('/proc/version', 'utf8'));
  if (isWslHost && !process.argv.includes('--no-copy')) {
    const winHome = execFileSync('wslpath', [execFileSync('cmd.exe', ['/c', 'echo %USERPROFILE%'], { cwd: '/mnt/c', encoding: 'utf8' }).trim()], { encoding: 'utf8' }).trim();
    const dir = join(winHome, 'AGA-mac');
    mkdirSync(dir, { recursive: true });
    cpSync(zip, join(dir, 'AGA-mac-arm64.zip'));
    console.log('  已复制到', execFileSync('wslpath', ['-w', join(dir, 'AGA-mac-arm64.zip')], { encoding: 'utf8' }).trim());
  }
  process.exit(0);
}

console.log(`› 生成 Windows 应用（Electron ${electronVersion}）`);
const [out] = await packager({
  dir: STAGE,
  name: 'AGA',
  platform: 'win32',
  arch: 'x64',
  electronVersion,
  icon: join(ROOT, 'build/icon.ico'),
  out: join(ROOT, 'release'),
  overwrite: true,
  asar: true,
  prune: false,
  appVersion: pkg.version,
  win32metadata: { CompanyName: 'AGA', FileDescription: 'AGA', ProductName: 'AGA', InternalName: 'AGA', OriginalFilename: 'AGA.exe' },
});
console.log('  →', out);

// 在 WSL 里构建时复制到 Windows 盘，Windows 才能直接运行
const isWsl = existsSync('/proc/version') && /microsoft/i.test(readFileSync('/proc/version', 'utf8'));
if (isWsl && !process.argv.includes('--no-copy')) {
  const winHome = execFileSync('wslpath', [execFileSync('cmd.exe', ['/c', 'echo %USERPROFILE%'], { cwd: '/mnt/c', encoding: 'utf8' }).trim()], { encoding: 'utf8' }).trim();
  // AGA_INSTALL_DIR 可以写 Windows 路径（C:\\...）或 WSL 路径
  const custom = process.env.AGA_INSTALL_DIR;
  const target = custom ? (/^[A-Za-z]:[\\/]/.test(custom) ? execFileSync('wslpath', [custom], { encoding: 'utf8' }).trim() : custom) : join(winHome, 'AGA');
  // AGA 正在运行时文件被占用，删到一半会坏掉：先停下
  let running = false;
  try { running = /^AGA\.exe/im.test(execFileSync('tasklist.exe', ['/FI', 'IMAGENAME eq AGA.exe'], { cwd: '/mnt/c', encoding: 'utf8' })); } catch { /* 查不到就照常 */ }
  if (running) {
    console.error('  AGA 正在运行，先关掉再装（构建结果在', out, '）');
    process.exit(1);
  }
  rmSync(target, { recursive: true, force: true });
  cpSync(out, target, { recursive: true });
  console.log('  已复制到', execFileSync('wslpath', ['-w', target], { encoding: 'utf8' }).trim());
}

/** Mac 开发版：退出正在运行的 AGA（正常退出，让它保存状态），换成新构建的，再打开 */
function installMac(app) {
  const target = process.env.AGA_INSTALL_DIR ? join(process.env.AGA_INSTALL_DIR, 'AGA.app') : '/Applications/AGA.app';
  const running = () => { try { execFileSync('pgrep', ['-xq', 'AGA']); return true; } catch { return false; } };
  if (running()) {
    console.log('› 退出正在运行的 AGA');
    try { execFileSync('osascript', ['-e', 'tell application id "app.aga.desktop" to quit']); } catch { /* 下面再查 */ }
    for (let i = 0; i < 60 && running(); i++) execFileSync('sleep', ['0.25']);
    if (running()) {
      console.error('  AGA 没有退出，先手动关掉再装（构建结果在', app, '）');
      process.exit(1);
    }
  }
  rmSync(target, { recursive: true, force: true });
  // ditto 保留 Electron 框架里的符号链接和签名
  execFileSync('ditto', [app, target]);
  console.log('  已安装到', target);
  execFileSync('open', [target]);
}
