// 打包桌面应用（默认 Windows）：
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
//   node scripts/build-desktop.mjs --linux   Linux x64（见 scripts/linux-package.mjs）：release/AGA-linux-x64/、.tar.gz、.deb，
//     设了 AGA_APPIMAGE_RUNTIME 时还有 .AppImage。--deb / --tar / --appimage 只生成选中的格式。
//     在原生 Linux 上（开发版）：装到 ~/.local/share/aga/app（AGA_INSTALL_DIR 可改）并加菜单项；在 WSL 里只构建，不安装。
//     加 --no-install 不安装；加 --dist 或在 CI 里：不安装，选中的格式都必须生成（缺工具就失败）
import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { packager } from '@electron/packager';
import { packagesFromMetafile, readPackageList, writeNotices } from './third-party-notices.mjs';

const require = createRequire(import.meta.url);
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const STAGE = join(ROOT, 'dist/desktop');
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const electronVersion = require('electron/package.json').version;
const MAC = process.argv.includes('--mac');
const LINUX = process.argv.includes('--linux');
if (MAC && LINUX) throw new Error('--mac 和 --linux 只能选一个');

console.log('› 构建界面');
execFileSync(process.execPath, [join(ROOT, 'node_modules/vite/bin/vite.js'), 'build'], { cwd: ROOT, stdio: 'inherit' });

console.log('› 打包主进程');
rmSync(STAGE, { recursive: true, force: true });
mkdirSync(STAGE, { recursive: true });
// node-pty 是原生模块，单独放进 node_modules（见 stageNodePty）；ws 的两个可选加速包没装，不打进来
// import.meta 在 cjs 里是空的：server/pty.ts 这时用 __filename
const common = {
  bundle: true, platform: 'node', format: 'cjs', target: 'node22', external: ['electron', 'vite', 'node-pty', 'bufferutil', 'utf-8-validate'],
  define: { 'import.meta.url': 'undefined' }, logLevel: 'warning',
  // metafile：打进去了哪些 npm 包（THIRD_PARTY_NOTICES.txt）；metafile 里的路径相对 absWorkingDir
  metafile: true, absWorkingDir: ROOT,
};
const bundled = [];
const record = (result) => { bundled.push(...packagesFromMetafile(result.metafile, { root: ROOT, workDir: ROOT })); return result; };
// Office 编辑插件的 worker 线程（server/officeEdit/worker.ts）打成一段代码放进主进程的常量里，用 eval 启动：
// 不需要 asar 外面的单独文件
const officeWorker = record(await build({ ...common, entryPoints: [join(ROOT, 'server/officeEdit/worker.ts')], write: false }));
const workerDefine = { __AGA_OFFICE_WORKER__: JSON.stringify(officeWorker.outputFiles[0].text) };
record(await build({ ...common, define: { ...common.define, ...workerDefine }, entryPoints: [join(ROOT, 'electron/main.ts')], outfile: join(STAGE, 'main.cjs') }));
record(await build({ ...common, entryPoints: [join(ROOT, 'electron/preload.ts')], outfile: join(STAGE, 'preload.cjs') }));
// 包列表只给构建用，不放进应用
cpSync(join(ROOT, 'dist/web'), join(STAGE, 'web'), { recursive: true, filter: (f) => !f.endsWith('.bundled-packages.json') });
cpSync(join(ROOT, 'build/icon.png'), join(STAGE, 'icon.png'));
writeFileSync(join(STAGE, 'package.json'), JSON.stringify({
  name: 'aga', productName: 'AGA', version: pkg.version, description: pkg.description, main: 'main.cjs',
  // Linux：Wayland 的 app_id、Dock 上的数字和门户都按它找 aga.desktop
  ...(LINUX ? { desktopName: 'aga.desktop' } : {}),
}, null, 2));
const PTY_TARGET = MAC ? 'darwin-arm64' : LINUX ? 'linux-x64' : 'win32-x64';
stageNodePty(PTY_TARGET);
// node-pty 整个目录放在 asar 外面：原生模块、spawn-helper、conout Worker 都要真实的文件
const ASAR = { unpackDir: 'node_modules/node-pty' };

// 打包进去的第三方代码和字体的许可证全文（界面的包列表由 vite.config.ts 写出，其余来自上面 esbuild 的 metafile）；
// 缺许可证时这里失败。node-pty 原样复制进来；node-addon-api 是它编译进 pty.node / conpty.node 的头文件库
const NOTICES = 'THIRD_PARTY_NOTICES.txt';
const notices = writeNotices({
  packages: [
    ...readPackageList(join(ROOT, 'dist/web/.bundled-packages.json')), ...bundled,
    { name: 'node-pty', dir: 'node_modules/node-pty' }, { name: 'node-addon-api', dir: 'node_modules/node-addon-api' },
  ],
  target: 'desktop', version: pkg.version,
}).text;
console.log(`  ${NOTICES}：放在应用目录里，和 Electron 的 LICENSE、LICENSES.chromium.html 在一起`);

if (LINUX) {
  const { buildLinux } = await import('./linux-package.mjs');
  await buildLinux({ ROOT, STAGE, ASAR, version: pkg.version, electronVersion, argv: process.argv, notices });
  process.exit(0);
}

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
    asar: ASAR,
    prune: false,
    appVersion: pkg.version,
    appBundleId: 'app.aga.desktop',
    appCategoryType: 'public.app-category.developer-tools',
    darwinDarkModeSupport: true,
  });
  const zip = join(ROOT, 'release', 'AGA-mac-arm64.zip');
  rmSync(zip, { force: true });
  // 发出去的只有 AGA.app（zip、dmg），packager 放在它旁边的 Electron 许可证带不出去：
  // 和第三方许可证一起放进 AGA.app/Contents/Resources（在签名之前）
  const macRes = join(macOut, 'AGA.app/Contents/Resources');
  for (const f of ['LICENSE', 'LICENSES.chromium.html']) cpSync(join(macOut, f), join(macRes, f));
  writeFileSync(join(macRes, NOTICES), notices);
  verifyFiles('macOS 应用的许可证文件', macRes, ['LICENSE', 'LICENSES.chromium.html', NOTICES]);
  const macPty = join(macOut, 'AGA.app/Contents/Resources/app.asar.unpacked/node_modules/node-pty/prebuilds', PTY_TARGET);
  verifyFiles('打包后的 node-pty', macPty, ['pty.node', 'spawn-helper']);
  if (process.platform === 'darwin') {
    // 在 Mac 上构建：本地签名（ad-hoc）。没有签名的 Apple 芯片程序根本不能运行；
    // 签过之后，下载的人第一次打开时在“隐私与安全性”里点“仍要打开”即可，不用开终端
    const app = join(macOut, 'AGA.app');
    // --deep 不签 Resources 里零散的二进制文件：node-pty 的两个先单独签
    for (const f of ['pty.node', 'spawn-helper']) execFileSync('codesign', ['--force', '--sign', '-', join(macPty, f)], { stdio: 'inherit' });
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
  asar: ASAR,
  prune: false,
  appVersion: pkg.version,
  win32metadata: { CompanyName: 'AGA', FileDescription: 'AGA', ProductName: 'AGA', InternalName: 'AGA', OriginalFilename: 'AGA.exe' },
});
// unpackDir 写错时这里就发现，不会发出一个开不了终端的版本
verifyFiles('打包后的 node-pty', join(out, 'resources/app.asar.unpacked/node_modules/node-pty'), [
  `prebuilds/${PTY_TARGET}/conpty.node`, 'lib/worker/conoutSocketWorker.js',
]);
writeFileSync(join(out, NOTICES), notices);
verifyFiles('Windows 应用的许可证文件', out, ['LICENSE', 'LICENSES.chromium.html', NOTICES]);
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

/**
 * 只把目标平台要用的 node-pty 文件放进 STAGE/node_modules/node-pty：package.json、LICENSE、lib/ 和
 * prebuilds/<目标>（不要调试符号 .pdb、其他平台、源码）。不在 STAGE 里跑 npm
 */
function stageNodePty(target) {
  const src = join(ROOT, 'node_modules/node-pty');
  const dst = join(STAGE, 'node_modules/node-pty');
  mkdirSync(dst, { recursive: true });
  for (const f of ['package.json', 'LICENSE']) cpSync(join(src, f), join(dst, f));
  cpSync(join(src, 'lib'), join(dst, 'lib'), { recursive: true, filter: (f) => !/\.test\.js$|\.map$/.test(f) });
  cpSync(join(src, 'prebuilds', target), join(dst, 'prebuilds', target), { recursive: true, filter: (f) => !f.endsWith('.pdb') });
  // Linux 的 node-pty 直接 forkpty，没有 spawn-helper
  const need = target.startsWith('win32')
    ? [`prebuilds/${target}/conpty.node`, `prebuilds/${target}/conpty_console_list.node`, `prebuilds/${target}/conpty/conpty.dll`,
      `prebuilds/${target}/conpty/OpenConsole.exe`, 'lib/worker/conoutSocketWorker.js', 'lib/conpty_console_list_agent.js']
    : target.startsWith('linux') ? [`prebuilds/${target}/pty.node`]
    : [`prebuilds/${target}/pty.node`, `prebuilds/${target}/spawn-helper`];
  verifyFiles('node-pty', dst, need);
  if (target.startsWith('darwin')) chmodSync(join(dst, 'prebuilds', target, 'spawn-helper'), 0o755);
}

/** 缺文件就停下（终端会在运行时才坏） */
function verifyFiles(what, dir, files) {
  const missing = files.filter((f) => !existsSync(join(dir, f)));
  if (missing.length) throw new Error(`${what} 缺少文件（${dir}）：${missing.join(', ')}`);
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
