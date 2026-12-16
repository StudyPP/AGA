import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { packagesFromRollupBundle } from './scripts/third-party-notices.mjs';

const ROOT = fileURLToPath(new URL('.', import.meta.url));

/**
 * 记下界面里打包进去了哪些 npm 包（代码和字体等素材都算），写 dist/web/.bundled-packages.json：
 * 打包桌面版和 VS Code 插件时用它生成 THIRD_PARTY_NOTICES.txt（scripts/third-party-notices.mjs）
 */
function bundledPackagesPlugin(): Plugin {
  let viteRoot = ROOT;
  return {
    name: 'aga:bundled-packages',
    apply: 'build',
    configResolved(config) { viteRoot = config.root; },
    generateBundle(_options, bundle) {
      const packages = packagesFromRollupBundle(bundle, { root: ROOT, assetBase: viteRoot });
      this.emitFile({ type: 'asset', fileName: '.bundled-packages.json', source: JSON.stringify({ packages }, null, 2) + '\n' });
    },
  };
}

export default defineConfig({
  root: 'web',
  plugins: [react(), bundledPackagesPlugin()],
  build: { outDir: '../dist/web', emptyOutDir: true },
});
