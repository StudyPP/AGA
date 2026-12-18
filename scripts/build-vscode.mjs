// 打包 VS Code 插件到 dist/vscode；加 --vsix 再打成 release/aga.vsix：
//   1. 构建界面（vite）
//   2. 把插件入口和本地服务各打成一个文件（esbuild）
//   3. 放好清单、图标、界面文件
//
//   node scripts/build-vscode.mjs [--no-web] [--vsix] [--dev]
//     --no-web：dist/web 已经是新的，不重新构建界面
//     --dev：试用包。版本号是下一个补丁版本加 -dev.<时间>（比如 0.8.9-dev.202612180300），装上后在自己的文件夹里，
//            不和商店版同名（同名的话 VS Code 会接着用缓存的旧图标），商店出了正式的下一版会提示更新
//
// 试用：在 VS Code 里打开这个仓库，运行和调试里选“AGA: Run VS Code Extension”（.vscode/launch.json），按 F5
// --vsix 用的 vsce 4 要 Node 22 以上。两个商店（VS Code Marketplace、Open VSX）发布的是同一个 .vsix
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { packagesFromMetafile, readPackageList, writeNotices } from './third-party-notices.mjs';

const require = createRequire(import.meta.url);
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SRC = join(ROOT, 'vscode');
const STAGE = join(ROOT, 'dist/vscode');
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));

// 旧的 dist/web 里没有包列表（.bundled-packages.json）时也重新构建
if (!process.argv.includes('--no-web') || !existsSync(join(ROOT, 'dist/web/index.html')) || !existsSync(join(ROOT, 'dist/web/.bundled-packages.json'))) {
  console.log('› 构建界面');
  const vite = join(dirname(require.resolve('vite/package.json')), 'bin/vite.js');
  execFileSync(process.execPath, [vite, 'build'], { cwd: ROOT, stdio: 'inherit' });
}

console.log('› 打包插件');
rmSync(STAGE, { recursive: true, force: true });
mkdirSync(STAGE, { recursive: true });
// 和桌面版一样（scripts/build-desktop.mjs）：import.meta 在 cjs 里是空的。
// node-pty 不带（原生模块，要按平台分发）：server/pty.ts 加载不到时只是 AGA 自己的终端不可用
const common = {
  bundle: true, platform: 'node', format: 'cjs', target: 'node22', external: ['vscode', 'vite', 'node-pty', 'bufferutil', 'utf-8-validate'],
  define: { 'import.meta.url': 'undefined' }, logLevel: 'warning',
  // metafile：打进去了哪些 npm 包（THIRD_PARTY_NOTICES.txt）；metafile 里的路径相对 absWorkingDir
  metafile: true, absWorkingDir: ROOT,
};
const bundled = [];
const record = (result) => { bundled.push(...packagesFromMetafile(result.metafile, { root: ROOT, workDir: ROOT })); return result; };
// Office 编辑插件的 worker 线程打成一段代码放进服务的常量里（见 build-desktop.mjs）
const officeWorker = record(await build({ ...common, entryPoints: [join(ROOT, 'server/officeEdit/worker.ts')], write: false }));
const workerDefine = { __AGA_OFFICE_WORKER__: JSON.stringify(officeWorker.outputFiles[0].text) };
record(await build({ ...common, define: { ...common.define, ...workerDefine }, entryPoints: [join(SRC, 'src/server-main.ts')], outfile: join(STAGE, 'server.cjs') }));
record(await build({ ...common, entryPoints: [join(SRC, 'src/extension.ts')], outfile: join(STAGE, 'extension.cjs') }));
// 包列表只给构建用，不放进插件
cpSync(join(ROOT, 'dist/web'), join(STAGE, 'web'), { recursive: true, filter: (f) => !f.endsWith('.bundled-packages.json') });
cpSync(join(ROOT, 'build/icon.png'), join(STAGE, 'icon.png'));
for (const f of ['activitybar.svg', 'icon-light.svg', 'icon-dark.svg']) cpSync(join(SRC, f), join(STAGE, f));
cpSync(join(ROOT, 'LICENSE'), join(STAGE, 'LICENSE'));
// 打包进去的第三方代码和字体的许可证全文（界面的包列表由 vite.config.ts 写出）；缺许可证时这里失败
const notices = writeNotices({
  packages: [...readPackageList(join(ROOT, 'dist/web/.bundled-packages.json')), ...bundled],
  out: join(STAGE, 'THIRD_PARTY_NOTICES.txt'), target: 'vscode', version: pkg.version,
});
console.log(`  THIRD_PARTY_NOTICES.txt：${notices.entries.length} 个包`);
// 商店页面和它的“更新日志”那一页
for (const f of ['README.md', 'CHANGELOG.md']) cpSync(join(SRC, f), join(STAGE, f));

// 清单：版本号跟着 AGA（试用包见上面的 --dev）；开发用的字段不带。
// agaBuild：这一次构建的编号（插件、服务、界面的内容算出来的）。几个窗口共用一个服务，插件靠它认出正在跑的服务
// 是不是更早的一次构建（同一个文件夹里换了新版、或者换了版本），见 vscode/src/version.ts
const { private: _p, ...manifest } = JSON.parse(readFileSync(join(SRC, 'package.json'), 'utf8'));
const hash = createHash('sha256');
for (const f of ['server.cjs', 'extension.cjs', 'web/index.html']) hash.update(readFileSync(join(STAGE, f)));
const agaBuild = hash.digest('hex').slice(0, 12);
const devVersion = () => {
  const [maj, min, patch] = pkg.version.split(/[.-]/).map(Number);
  const at = new Date().toISOString().replace(/\D/g, '').slice(0, 12);
  return `${maj}.${min}.${patch + 1}-dev.${at}`;
};
const version = process.argv.includes('--dev') ? devVersion() : pkg.version;
writeFileSync(join(STAGE, 'package.json'), JSON.stringify({ ...manifest, version, agaBuild }, null, 2));
console.log(`  版本 ${version}，构建 ${agaBuild}`);

console.log(`✓ ${STAGE}`);

if (process.argv.includes('--vsix')) {
  const out = join(ROOT, 'release/aga.vsix');
  mkdirSync(dirname(out), { recursive: true });
  // 版本写死：发布时用的工具不能自己悄悄换新版
  execFileSync('npx', ['--yes', '@vscode/vsce@4.1.1', 'package', '--no-dependencies', '--out', out], { cwd: STAGE, stdio: 'inherit', shell: process.platform === 'win32' });
  console.log(`✓ ${out}`);
}
