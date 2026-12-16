// 打包 VS Code 插件（原型）到 dist/vscode：
//   1. 构建界面（vite）
//   2. 把插件入口和本地服务各打成一个文件（esbuild）
//   3. 放好清单、图标、界面文件
//
//   node scripts/build-vscode.mjs [--no-web]     --no-web：dist/web 已经是新的，不重新构建界面
//
// 试用：在 VS Code 里打开这个仓库，运行和调试里选“AGA: Run VS Code Extension”（.vscode/launch.json），按 F5
// 打成 .vsix（vsce 4 要 Node 22 以上）：cd dist/vscode && npx @vscode/vsce package --no-dependencies --allow-missing-repository
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const require = createRequire(import.meta.url);
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SRC = join(ROOT, 'vscode');
const STAGE = join(ROOT, 'dist/vscode');
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));

if (!process.argv.includes('--no-web') || !existsSync(join(ROOT, 'dist/web/index.html'))) {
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
};
// Office 编辑插件的 worker 线程打成一段代码放进服务的常量里（见 build-desktop.mjs）
const officeWorker = await build({ ...common, entryPoints: [join(ROOT, 'server/officeEdit/worker.ts')], write: false });
const workerDefine = { __AGA_OFFICE_WORKER__: JSON.stringify(officeWorker.outputFiles[0].text) };
await build({ ...common, define: { ...common.define, ...workerDefine }, entryPoints: [join(SRC, 'src/server-main.ts')], outfile: join(STAGE, 'server.cjs') });
await build({ ...common, entryPoints: [join(SRC, 'src/extension.ts')], outfile: join(STAGE, 'extension.cjs') });
cpSync(join(ROOT, 'dist/web'), join(STAGE, 'web'), { recursive: true });
cpSync(join(ROOT, 'build/icon.png'), join(STAGE, 'icon.png'));
for (const f of ['activitybar.svg', 'icon-light.svg', 'icon-dark.svg']) cpSync(join(SRC, f), join(STAGE, f));
cpSync(join(ROOT, 'LICENSE'), join(STAGE, 'LICENSE'));

// 清单：版本号跟着 AGA；开发用的字段不带
const { devDependencies: _d, private: _p, ...manifest } = JSON.parse(readFileSync(join(SRC, 'package.json'), 'utf8'));
writeFileSync(join(STAGE, 'package.json'), JSON.stringify({ ...manifest, version: pkg.version }, null, 2));

console.log(`✓ ${STAGE}`);
