// Linux x64 打包（build-desktop.mjs --linux 调用）：
//   release/AGA-linux-x64/        解开就能跑的应用目录（@electron/packager）
//   release/AGA-linux-x64.deb     装到 /opt/AGA，菜单项、图标、AppArmor 配置
//   release/AGA-linux-x64.tar.gz  解压后运行 ./aga.sh
//   release/AGA-linux-x64.AppImage 需要 AGA_APPIMAGE_RUNTIME 指向 AppImage 的 type2 runtime 文件（CI 下载并校验）
// 不带格式参数时：tar + deb（有 dpkg-deb 时）+ AppImage（设了 AGA_APPIMAGE_RUNTIME 时）。
// 在原生 Linux 上（不是 WSL、没有 --no-install / --dist、不在 CI 里）还会装到 ~/.local/share/aga/app 并加菜单项。
// 上面的纯函数（文字生成、图标解析、WSL 判断）单独导出，test/linux-package.test.ts 测它们。
import { execFileSync, spawn } from 'node:child_process';
import {
  appendFileSync, chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync,
  realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';

export const APP_ID = 'aga';
export const OPT_DIR = '/opt/AGA';
export const ICON_SIZES = [16, 24, 32, 48, 64, 128, 256, 512];
export const HOMEPAGE = 'https://github.com/StudyPP/AGA';
const SUMMARY = 'One local entry point for the coding agents installed on this computer';
// t64 | 旧名：22.04 和 24.04 都能装；libc6 (>= 2.28) 来自 node-pty 的 pty.node
export const DEPENDS = [
  'libc6 (>= 2.28)', 'libgtk-3-0t64 | libgtk-3-0', 'libnss3 (>= 3.26)', 'libnspr4', 'libasound2t64 | libasound2',
  'libatk1.0-0t64 | libatk1.0-0', 'libatk-bridge2.0-0t64 | libatk-bridge2.0-0', 'libatspi2.0-0t64 | libatspi2.0-0',
  'libcups2t64 | libcups2', 'libglib2.0-0t64 | libglib2.0-0', 'libdbus-1-3', 'libcairo2', 'libpango-1.0-0', 'libgbm1',
  'libdrm2', 'libexpat1', 'libudev1', 'libx11-6', 'libx11-xcb1', 'libxcb1', 'libxcomposite1', 'libxdamage1', 'libxext6',
  'libxfixes3', 'libxrandr2', 'libxkbcommon0', 'libstdc++6', 'libgcc-s1', 'xdg-utils', 'ca-certificates',
];
export const RECOMMENDS = ['libnotify4', 'libsecret-1-0', 'git'];

// ---------- 纯函数 ----------

/** package.json 的版本 → Debian 版本：预发布的 - 换成 ~（排在正式版前面），去掉 +build */
export function debVersion(v) {
  return String(v).replace(/\+.*$/, '').replace(/-/g, '~');
}

/** DEBIAN/control */
export function debControl({ version, installedSizeKiB }) {
  return [
    `Package: ${APP_ID}`,
    `Version: ${debVersion(version)}`,
    'Architecture: amd64',
    'Maintainer: AGA <noreply@github.com>',
    `Installed-Size: ${Math.max(1, Math.round(installedSizeKiB))}`,
    'Section: devel',
    'Priority: optional',
    `Homepage: ${HOMEPAGE}`,
    `Depends: ${DEPENDS.join(', ')}`,
    `Recommends: ${RECOMMENDS.join(', ')}`,
    'Description: Agent for Agents',
    ' One local entry point for the coding agents installed on this computer',
    ' (Claude Code, Codex, Gemini CLI and more).',
  ].join('\n') + '\n';
}

/** .desktop 的 Exec 里一个参数：有特殊字符时加双引号（规范要求引号里的 " ` $ \ 前加 \，写进文件时 \ 再写成 \\） */
function execArg(s) {
  if (!/[\s"'\\`$<>~|&;*?#()]/.test(s)) return s;
  return `"${s.replace(/(["`$\\])/g, '\\$1')}"`.replace(/\\/g, '\\\\');
}

/** 菜单项。exec 是可执行文件（deb：/opt/AGA/aga；开发安装：绝对路径；tar 里那份只作参考：aga.sh）；appImage 时 Exec=aga */
export function desktopEntry({ exec = `${OPT_DIR}/aga`, appImage = false } = {}) {
  const bin = appImage ? APP_ID : exec;
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Name=AGA',
    'GenericName=Coding agent hub',
    `Comment=${SUMMARY}`,
    `Exec=${execArg(bin)} %U`,
    // 只有绝对路径才写 TryExec（相对的会按 PATH 找，找不到菜单项就被藏起来）
    ...(!appImage && bin.startsWith('/') ? [`TryExec=${bin}`] : []),
    `Icon=${APP_ID}`,
    'Terminal=false',
    'Categories=Development;',
    'Keywords=agent;claude;codex;gemini;ai;',
    'StartupNotify=true',
    `StartupWMClass=${APP_ID}`,
  ].join('\n') + '\n';
}

/**
 * AppRun / tar 里的 aga.sh：系统不允许非特权用户命名空间（Ubuntu 23.10+ 的 AppArmor 限制等）、
 * 旁边也没有 root 的 SUID chrome-sandbox 时，加 --no-sandbox 启动，否则 Chromium 直接退出。
 * bin 是 sh 表达式，例如 '"$HERE/aga"'
 */
export function launcherScript(bin) {
  return `#!/bin/sh
HERE="$(dirname "$(readlink -f "$0")")"
NS=1
[ "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null)" = 1 ] && NS=0
[ "$(cat /proc/sys/kernel/unprivileged_userns_clone 2>/dev/null)" = 0 ] && NS=0
if [ "$NS" = 1 ] && command -v unshare >/dev/null 2>&1 && ! unshare -Ur true 2>/dev/null; then NS=0; fi
# A root-owned SUID chrome-sandbox next to the binary (tarball users who ran chown/chmod) keeps the sandbox on.
SB="$(dirname ${bin})/chrome-sandbox"
if [ "$NS" = 0 ] && ! { [ -u "$SB" ] && [ "$(stat -c %u "$SB" 2>/dev/null)" = 0 ]; }; then
  exec ${bin} --no-sandbox "$@"
fi
exec ${bin} "$@"
`;
}

/** DEBIAN/postinst */
export function postinst() {
  return `#!/bin/sh
set -e
# Chromium SUID sandbox fallback (kernels without unprivileged user namespaces)
chmod 4755 ${OPT_DIR}/chrome-sandbox || true
# Ubuntu 23.10+ restricts unprivileged user namespaces through AppArmor: install a profile that allows them for ${OPT_DIR}/aga.
# The parse check skips releases whose AppArmor lacks abi/4.0 (e.g. 22.04), where the profile is not needed.
if command -v apparmor_parser >/dev/null 2>&1 && apparmor_parser --skip-kernel-load --debug ${OPT_DIR}/resources/apparmor-profile >/dev/null 2>&1; then
  cp -f ${OPT_DIR}/resources/apparmor-profile /etc/apparmor.d/${APP_ID}
  if ! { [ -x /usr/bin/ischroot ] && /usr/bin/ischroot; } && command -v aa-enabled >/dev/null 2>&1 && aa-enabled --quiet 2>/dev/null; then
    apparmor_parser --replace --write-cache --skip-read-cache /etc/apparmor.d/${APP_ID} || true
  fi
fi
command -v update-desktop-database >/dev/null 2>&1 && update-desktop-database -q /usr/share/applications || true
command -v gtk-update-icon-cache >/dev/null 2>&1 && gtk-update-icon-cache -qtf /usr/share/icons/hicolor || true
exit 0
`;
}

/** DEBIAN/postrm：升级时不动 AppArmor 配置，只在卸载时删 */
export function postrm() {
  return `#!/bin/sh
set -e
case "$1" in
  remove|purge)
    if [ -f /etc/apparmor.d/${APP_ID} ]; then
      command -v apparmor_parser >/dev/null 2>&1 && apparmor_parser -R /etc/apparmor.d/${APP_ID} >/dev/null 2>&1 || true
      rm -f /etc/apparmor.d/${APP_ID}
    fi
    command -v update-desktop-database >/dev/null 2>&1 && update-desktop-database -q /usr/share/applications || true
    command -v gtk-update-icon-cache >/dev/null 2>&1 && gtk-update-icon-cache -qtf /usr/share/icons/hicolor || true
    ;;
esac
exit 0
`;
}

/** 放在 /opt/AGA/resources/apparmor-profile，由 postinst 按条件装到 /etc/apparmor.d（不直接放进包里：22.04 不认 abi/4.0） */
export function apparmorProfile() {
  return `abi <abi/4.0>,
include <tunables/global>

profile ${APP_ID} ${OPT_DIR}/aga flags=(unconfined) {
  userns,

  # Site-specific additions and overrides. See local/README for details.
  include if exists <local/${APP_ID}>
}
`;
}

/** 第三方许可证全文的文件名（scripts/third-party-notices.mjs 生成，放在应用目录里） */
export const NOTICES_FILE = 'THIRD_PARTY_NOTICES.txt';

/** usr/share/doc/aga/copyright */
export function copyrightText() {
  return `AGA ${HOMEPAGE}\n`
    + `License: MIT. AGA's licence and the licences of the third-party code it includes: ${OPT_DIR}/${NOTICES_FILE}\n`
    + `Electron: ${OPT_DIR}/LICENSE; Chromium and its components: ${OPT_DIR}/LICENSES.chromium.html\n`;
}

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** PNG 的宽高（IHDR）；不是 PNG 返回 null */
export function pngSize(buf) {
  if (buf.length < 24 || !buf.subarray(0, 8).equals(PNG_SIG) || buf.toString('latin1', 12, 16) !== 'IHDR') return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

/** 从 .ico 里取出 PNG 编码的各个尺寸：Map<边长, PNG 数据>（宽度 0 表示 256；BMP 编码的跳过） */
export function icoFrames(buf) {
  const out = new Map();
  if (buf.length < 6 || buf.readUInt16LE(0) !== 0 || buf.readUInt16LE(2) !== 1) throw new Error('不是 .ico 文件');
  const count = buf.readUInt16LE(4);
  for (let i = 0; i < count; i++) {
    const e = 6 + i * 16;
    if (e + 16 > buf.length) break;
    const size = buf[e] || 256;
    const len = buf.readUInt32LE(e + 8);
    const off = buf.readUInt32LE(e + 12);
    if (off + len > buf.length) continue;
    const data = buf.subarray(off, off + len);
    if (data.subarray(0, 8).equals(PNG_SIG)) out.set(size, Buffer.from(data));
  }
  return out;
}

/** 是不是 WSL：和 server/platform.ts 的 detectPlatform 规则一样（不看 AGA_PLATFORM） */
export function isWslHost({ procVersion, env, exists }) {
  if (/microsoft/i.test(procVersion ?? '')) return true;
  if (env.WSL_DISTRO_NAME || env.WSL_INTEROP) return true;
  return exists('/proc/sys/fs/binfmt_misc/WSLInterop') || exists('/run/WSL');
}

/** 系统不允许非特权用户命名空间：Chromium 的沙盒起不来，要 SUID chrome-sandbox 或 --no-sandbox。read 读不到时返回 null 或抛错 */
export function sandboxRestricted(read = readOr) {
  const get = (p) => { try { return (read(p) ?? '').trim(); } catch { return ''; } };
  return get('/proc/sys/kernel/apparmor_restrict_unprivileged_userns') === '1' || get('/proc/sys/kernel/unprivileged_userns_clone') === '0';
}

/**
 * 要生成哪些格式。显式选的（--deb/--tar/--appimage）和 --dist 下的都是必须的（缺工具就失败）；
 * 什么都没选时：tar，有 dpkg-deb 时 deb，设了 AGA_APPIMAGE_RUNTIME 时 AppImage
 */
export function linuxPlan(argv, env, { hasDpkg, wsl }) {
  const dist = argv.includes('--dist');
  const picked = ['deb', 'tar', 'appimage'].filter((f) => argv.includes(`--${f}`));
  const formats = picked.length ? picked
    : ['tar', ...(hasDpkg || dist ? ['deb'] : []), ...(env.AGA_APPIMAGE_RUNTIME ? ['appimage'] : [])];
  return {
    formats: new Set(formats),
    required: dist || picked.length > 0,
    install: !wsl && !dist && !argv.includes('--no-install') && !env.CI,
  };
}

// ---------- 打包 ----------

function readOr(p) {
  try { return readFileSync(p, 'utf8'); } catch { return null; }
}

/** PATH 上有没有这个命令 */
function has(cmd) {
  return (process.env.PATH ?? '').split(delimiter).some((d) => {
    if (!d) return false;
    try { const s = statSync(join(d, cmd)); return s.isFile() && (s.mode & 0o111) !== 0; } catch { return false; }
  });
}

function writeMode(path, content, mode) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  chmodSync(path, mode);
}

/** 目录一律 0755（不受 umask 影响，包里的权限固定） */
function fixDirModes(dir) {
  chmodSync(dir, 0o755);
  for (const e of readdirSync(dir, { withFileTypes: true })) if (e.isDirectory()) fixDirModes(join(dir, e.name));
}

/** cp -a：保留权限和符号链接 */
function copyTree(from, to) {
  mkdirSync(to, { recursive: true });
  execFileSync('cp', ['-a', `${from}/.`, `${to}/`]);
}

function writeIcons(icons, hicolor) {
  for (const s of ICON_SIZES) writeMode(join(hicolor, `${s}x${s}`, 'apps', `${APP_ID}.png`), icons.get(s), 0o644);
}

/** 16–256 从 icon.ico 取（和 Windows 图标同一套像素，小尺寸是简化版），512 用 build/icon-512.png；尺寸不对就停下 */
function loadIcons(ROOT) {
  const icons = icoFrames(readFileSync(join(ROOT, 'build/icon.ico')));
  icons.set(512, readFileSync(join(ROOT, 'build/icon-512.png')));
  for (const s of ICON_SIZES) {
    const png = icons.get(s);
    const sz = png && pngSize(png);
    if (!sz || sz.width !== s || sz.height !== s) throw new Error(`图标缺少 ${s}x${s}（build/icon.ico / build/icon-512.png）`);
  }
  return icons;
}

/** 缺文件就停下（终端会在运行时才坏） */
function verifyFiles(what, dir, files, exec = false) {
  const bad = files.filter((f) => {
    try { const s = statSync(join(dir, f)); return exec && (s.mode & 0o111) === 0; } catch { return true; }
  });
  if (bad.length) throw new Error(`${what} 缺少文件${exec ? '或不可执行' : ''}（${dir}）：${bad.join(', ')}`);
}

/** 构建 Linux 版本（build-desktop.mjs 已经准备好 STAGE 和 node-pty） */
export async function buildLinux({ ROOT, STAGE, ASAR, version, electronVersion, argv, notices }) {
  if (!notices) throw new Error(`没有 ${NOTICES_FILE} 的内容（build-desktop.mjs 生成）`);
  const { packager } = await import('@electron/packager');
  const release = join(ROOT, 'release');
  const wsl = isWslHost({ procVersion: readOr('/proc/version'), env: process.env, exists: existsSync });
  const plan = linuxPlan(argv, process.env, { hasDpkg: has('dpkg-deb'), wsl });
  const runtime = process.env.AGA_APPIMAGE_RUNTIME;
  // 先检查工具，免得打包完才失败；不是必须的格式缺工具就跳过
  const skip = (f, why) => {
    if (plan.required) throw new Error(`不能生成 ${f}：${why}`);
    console.log(`  跳过 ${f}：${why}`);
    plan.formats.delete(f);
  };
  if (plan.formats.has('deb') && !has('dpkg-deb')) skip('deb', '没有 dpkg-deb');
  if (plan.formats.has('appimage')) {
    if (!runtime || !existsSync(runtime)) skip('AppImage', '没有设置 AGA_APPIMAGE_RUNTIME（AppImage type2 runtime 文件）');
    else if (!has('mksquashfs')) skip('AppImage', '没有 mksquashfs（squashfs-tools）');
  }

  console.log(`› 生成 Linux 应用（Electron ${electronVersion}，x64）`);
  // 上次的产物先删掉：跳过的格式不会留下旧文件
  for (const f of ['AGA-linux-x64.deb', 'AGA-linux-x64.tar.gz', 'AGA-linux-x64.AppImage', 'aga.squashfs', 'deb', 'AGA.AppDir']) {
    rmSync(join(release, f), { recursive: true, force: true });
  }
  const [out] = await packager({
    dir: STAGE,
    name: 'AGA',
    executableName: APP_ID,
    platform: 'linux',
    arch: 'x64',
    electronVersion,
    out: release,
    overwrite: true,
    asar: ASAR,
    prune: false,
    appVersion: version,
  });
  verifyFiles('打包后的 node-pty', join(out, 'resources/app.asar.unpacked/node_modules/node-pty'), ['prebuilds/linux-x64/pty.node', 'lib/unixTerminal.js']);
  verifyFiles('Linux 应用', out, [APP_ID, 'chrome-sandbox', 'chrome_crashpad_handler'], true);
  // 第三方许可证放在应用目录里、Electron 的 LICENSE 旁边：deb（/opt/AGA）、AppImage、tar 都从这里复制，都带上
  writeMode(join(out, NOTICES_FILE), notices, 0o644);
  verifyFiles('Linux 应用的许可证文件', out, ['LICENSE', 'LICENSES.chromium.html', NOTICES_FILE]);
  // packager 建的顶层目录是 0700：tar 解开后别人（或 root 装到 /opt 时）进不去
  fixDirModes(out);
  const icons = loadIcons(ROOT);
  const made = [out];

  // deb 和 AppImage 用 packager 的原样输出，所以在 tar 加 aga.sh 等文件之前做
  if (plan.formats.has('deb')) made.push(buildDeb({ release, out, version, icons }));
  if (plan.formats.has('appimage')) made.push(buildAppImage({ release, out, icons, runtime }));
  if (plan.formats.has('tar')) {
    writeMode(join(out, `${APP_ID}.sh`), launcherScript(`"$HERE/${APP_ID}"`), 0o755);
    writeMode(join(out, `${APP_ID}.png`), icons.get(256), 0o644);
    writeMode(join(out, `${APP_ID}.desktop`), desktopEntry({ exec: `${APP_ID}.sh` }), 0o644);
    const tgz = join(release, 'AGA-linux-x64.tar.gz');
    execFileSync('tar', ['-C', release, '--owner=0', '--group=0', '-czf', tgz, 'AGA-linux-x64']);
    made.push(tgz);
  }

  if (plan.install) installLinux(out, icons);
  else if (wsl) console.log(`  在 WSLg 里运行：release/AGA-linux-x64/${APP_ID}  （加 AGA_PLATFORM=linux 测原生 Linux 的行为）`);
  for (const f of made) console.log('  →', f);
}

function buildDeb({ release, out, version, icons }) {
  console.log('› 生成 .deb');
  const tree = join(release, 'deb', `${APP_ID}_${debVersion(version)}_amd64`);
  const opt = join(tree, OPT_DIR.slice(1));
  copyTree(out, opt);
  chmodSync(join(opt, 'chrome-sandbox'), 0o4755);
  mkdirSync(join(tree, 'usr/bin'), { recursive: true });
  symlinkSync(`${OPT_DIR}/${APP_ID}`, join(tree, 'usr/bin', APP_ID));
  writeIcons(icons, join(tree, 'usr/share/icons/hicolor'));
  writeMode(join(tree, 'usr/share/applications', `${APP_ID}.desktop`), desktopEntry({ exec: `${OPT_DIR}/${APP_ID}` }), 0o644);
  writeMode(join(opt, 'resources/apparmor-profile'), apparmorProfile(), 0o644);
  writeMode(join(tree, 'usr/share/doc', APP_ID, 'copyright'), copyrightText(), 0o644);
  fixDirModes(tree);
  chmodSync(join(opt, 'chrome-sandbox'), 0o4755);
  const kib = Number(execFileSync('du', ['-sk', '--exclude=DEBIAN', tree], { encoding: 'utf8' }).split(/\s/)[0]);
  writeMode(join(tree, 'DEBIAN/control'), debControl({ version, installedSizeKiB: kib }), 0o644);
  writeMode(join(tree, 'DEBIAN/postinst'), postinst(), 0o755);
  writeMode(join(tree, 'DEBIAN/postrm'), postrm(), 0o755);
  chmodSync(join(tree, 'DEBIAN'), 0o755);
  const deb = join(release, 'AGA-linux-x64.deb');
  execFileSync('dpkg-deb', ['--root-owner-group', '-Zxz', '--build', tree, deb], { stdio: ['ignore', 'ignore', 'inherit'] });
  // 自检：SUID 沙盒、root 所有、控制字段
  const list = execFileSync('dpkg-deb', ['-c', deb], { encoding: 'utf8', maxBuffer: 64 << 20 });
  if (!/^-rwsr-xr-x root\/root .* \.\/opt\/AGA\/chrome-sandbox$/m.test(list)) throw new Error('.deb 里的 chrome-sandbox 不是 root 的 4755');
  const fields = execFileSync('dpkg-deb', ['-f', deb, 'Package', 'Version', 'Architecture'], { encoding: 'utf8' });
  const want = `Package: ${APP_ID}\nVersion: ${debVersion(version)}\nArchitecture: amd64\n`;
  if (fields !== want) throw new Error(`.deb 的控制字段不对：\n${fields}`);
  return deb;
}

function buildAppImage({ release, out, icons, runtime }) {
  console.log('› 生成 AppImage');
  const appDir = join(release, 'AGA.AppDir');
  copyTree(out, join(appDir, 'usr/lib', APP_ID));
  writeMode(join(appDir, 'AppRun'), launcherScript(`"$HERE/usr/lib/${APP_ID}/${APP_ID}"`), 0o755);
  writeMode(join(appDir, `${APP_ID}.desktop`), desktopEntry({ appImage: true }), 0o644);
  writeMode(join(appDir, 'usr/share/applications', `${APP_ID}.desktop`), desktopEntry({ appImage: true }), 0o644);
  writeMode(join(appDir, `${APP_ID}.png`), icons.get(256), 0o644);
  symlinkSync(`${APP_ID}.png`, join(appDir, '.DirIcon'));
  writeIcons(icons, join(appDir, 'usr/share/icons/hicolor'));
  fixDirModes(appDir);
  const sqfs = join(release, 'aga.squashfs');
  execFileSync('mksquashfs', [appDir, sqfs, '-root-owned', '-noappend', '-comp', 'zstd', '-quiet'], { stdio: ['ignore', 'ignore', 'inherit'] });
  const image = join(release, 'AGA-linux-x64.AppImage');
  copyFileSync(runtime, image);
  appendFileSync(image, readFileSync(sqfs));
  chmodSync(image, 0o755);
  rmSync(sqfs, { force: true });
  return image;
}

/** 正在运行的、就是 bin 这个文件的 AGA 主进程（不按名字匹配：只看 /proc/<pid>/exe，跳过 --type= 的子进程） */
function runningMain(bin) {
  let real;
  try { real = realpathSync(bin); } catch { return []; }
  const pids = [];
  for (const d of readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue;
    try {
      if (readlinkSync(`/proc/${d}/exe`) !== real) continue;
      if (readFileSync(`/proc/${d}/cmdline`, 'utf8').split('\0').some((a) => a.startsWith('--type='))) continue;
      pids.push(Number(d));
    } catch { /* 进程已经退出或看不到 */ }
  }
  return pids;
}

/** 原生 Linux 开发版：退出正在运行的 AGA，换成新构建的，加菜单项和图标，再打开 */
function installLinux(out, icons) {
  const home = homedir();
  const target = process.env.AGA_INSTALL_DIR || join(home, '.local/share', APP_ID, 'app');
  const bin = join(target, APP_ID);
  if (runningMain(bin).length) {
    console.log('› 退出正在运行的 AGA');
    for (const pid of runningMain(bin)) { try { process.kill(pid, 'SIGTERM'); } catch { /* 已经退出 */ } }
    for (let i = 0; i < 60 && runningMain(bin).length; i++) execFileSync('sleep', ['0.25']);
    if (runningMain(bin).length) {
      console.error('  AGA 没有退出，先手动关掉再装（构建结果在', out, '）');
      process.exit(1);
    }
  }
  rmSync(target, { recursive: true, force: true });
  copyTree(out, target);
  writeMode(join(target, `${APP_ID}.sh`), launcherScript(`"$HERE/${APP_ID}"`), 0o755);
  const restricted = sandboxRestricted();
  const launch = restricted ? join(target, `${APP_ID}.sh`) : bin;
  const apps = join(home, '.local/share/applications');
  writeMode(join(apps, `${APP_ID}.desktop`), desktopEntry({ exec: launch }), 0o644);
  if (restricted) {
    console.log('  这个系统限制了非特权用户命名空间：菜单项用 aga.sh 启动（没有 Chromium 沙盒）。想开沙盒：');
    console.log(`    sudo chown root:root ${target}/chrome-sandbox && sudo chmod 4755 ${target}/chrome-sandbox`);
  }
  const hicolor = join(home, '.local/share/icons/hicolor');
  writeIcons(icons, hicolor);
  // ~/.local/bin/aga：没有这个文件，或者本来就是指向安装目录的链接时才（重新）建
  const link = join(home, '.local/bin', APP_ID);
  let st = null;
  try { st = lstatSync(link); } catch { /* 没有 */ }
  if (!st || (st.isSymbolicLink() && readlinkSync(link).startsWith(target))) {
    mkdirSync(dirname(link), { recursive: true });
    rmSync(link, { force: true });
    symlinkSync(bin, link);
  } else console.log(`  ${link} 已经存在，不是 AGA 的链接：没有改它`);
  if (has('update-desktop-database')) { try { execFileSync('update-desktop-database', [apps], { stdio: 'ignore' }); } catch { /* 不影响使用 */ } }
  if (has('gtk-update-icon-cache')) { try { execFileSync('gtk-update-icon-cache', ['-qtf', hicolor], { stdio: 'ignore' }); } catch { /* 不影响使用 */ } }
  console.log('  已安装到', target);
  spawn(launch, [], { detached: true, stdio: 'ignore' }).unref();
}
