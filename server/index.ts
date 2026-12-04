// 命令行入口：npm start / npm run dev（在浏览器里打开界面）
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from './app.ts';
import { openExternal } from './platform.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const dev = process.argv.includes('--dev');

const { url } = await startServer({
  port: Number(process.env.AGA_PORT || 4317),
  webDir: join(ROOT, 'dist/web'),
  viteConfig: dev ? join(ROOT, 'vite.config.ts') : undefined,
});
if (process.argv.includes('--open')) openExternal(url).catch(() => {});
