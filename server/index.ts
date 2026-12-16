// 命令行入口：npm start / npm run dev（在浏览器里打开界面）
// 先做 location.json 里记着的数据位置更改（搬数据），再加载服务：app.ts 一加载就会读 state.json，所以只能动态加载
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inUse, resolveDataHome, runChange } from './datahome.ts';
import { openExternal } from './platform.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const dev = process.argv.includes('--dev');

const pending = resolveDataHome().pointer?.change;
if (pending) {
  console.log(pending.mode === 'move' ? `Moving AGA data to ${pending.to} …` : `Switching AGA data to ${pending.to} …`);
  let last = -1;
  const r = await runChange({
    onProgress: (f) => {
      const pct = Math.floor(f * 100);
      if (pct >= last + 10 || pct === 100) { last = pct; console.log(`  ${pct}%`); }
    },
  }).catch((e): Awaited<ReturnType<typeof runChange>> => ({ status: 'failed', mode: pending.mode, code: 'copy-failed', detail: String(e?.message ?? e), dir: pending.from }));
  if (r.status === 'locked') {
    console.error('Another AGA is moving the data right now. Start AGA again once it has finished.');
    process.exit(1);
  }
  if (r.status === 'failed') console.error(`Couldn't change the data folder (${r.code}${r.detail ? `: ${r.detail}` : ''}). Still using ${r.dir}.`);
  else if (r.status === 'done') console.log(`Data folder: ${r.dir}`);
}
const home = resolveDataHome();
if (home.missing) {
  // 不悄悄改用默认位置：AGA 会空着启动、保存，等那个盘连回来时用户会很困惑
  if (home.why === 'unsafe') console.error(`Not opening the data folder ${home.dir}: it was replaced by a link, or other users can change it.`);
  else if (home.why === 'broken') console.error(`${home.defaultDir}/location.json can't be read, so AGA doesn't know where the data is${home.lost ? ` (README.txt says ${home.lost})` : ''}.`);
  else console.error(`Can't find the data folder ${home.dir} (no state.json there). The drive may not be connected.`);
  console.error(`Fix that and start AGA again, or set AGA_HOME to use another folder for this run.`);
  process.exit(1);
}

// 别的 AGA（桌面版、VS Code 里的 AGA）正在用：两边各自保存整个 state.json，会互相覆盖
if (inUse(home.dir)) {
  console.error(`Another AGA (the desktop app, or AGA in VS Code) is using the data folder ${home.dir}. Close it and start again, or set AGA_HOME to use another folder for this run.`);
  process.exit(1);
}

const { startServer } = await import('./app.ts');
const { url } = await startServer({
  port: Number(process.env.AGA_PORT || 4317),
  webDir: join(ROOT, 'dist/web'),
  viteConfig: dev ? join(ROOT, 'vite.config.ts') : undefined,
});
if (process.argv.includes('--open')) openExternal(url).catch(() => {});
