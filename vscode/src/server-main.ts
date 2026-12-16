// AGA 本地服务，作为插件的子进程运行（不放在插件进程里：服务出错或卡住时不拖累 VS Code 的其他插件）。
// 和 server/index.ts、electron/main.ts 一样：先确认数据位置，再动态加载服务（app.ts 一加载就读 state.json）。
import type { ServerHandle } from '../../server/app.ts';
import { inUse, resolveDataHome, startHeartbeat } from '../../server/datahome.ts';
import { cleanHostEnv } from './hostEnv.ts';
import { ENV_PREFER_PORT, ENV_WEB_DIR, type ServerMessage, type StartError } from './protocol.ts';

// 在 main 里动态加载 app.ts 之前：它启动 agent 时用的就是 process.env
cleanHostEnv(process.env);

const send = (m: ServerMessage, done?: () => void) => {
  if (process.send) process.send(m, () => done?.());
  else done?.();
};

class StartFailure extends Error {
  constructor(readonly code: StartError, detail: string) { super(detail); }
}
function fail(code: StartError, detail: string): never {
  throw new StartFailure(code, detail);
}

async function main() {
  // 插件进程退出（窗口关了、插件停用）时 IPC 断开：把数据写下去再退出。
  // 一开始就挂上：服务启动要好几秒，这期间窗口关了的话，后挂的监听收不到这次断开，服务就成了没人管的进程，还一直占着数据文件夹
  let server: ServerHandle | undefined;
  let stopBeat: (() => void) | undefined;
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    try { server?.close(); stopBeat?.(); } finally { process.exit(0); }
  };
  process.on('disconnect', stop);
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);

  const webDir = process.env[ENV_WEB_DIR];
  if (!webDir) fail('failed', `${ENV_WEB_DIR} is not set`);
  const home = resolveDataHome();
  // 搬数据要显示进度、失败时要问用户：留给桌面版做
  if (home.pointer?.change) fail('data-change-pending', home.pointer.change.to);
  if (home.missing) fail('data-missing', home.dir);
  // 两个进程同时写 state.json 会互相覆盖
  if (inUse(home.dir)) fail('in-use', home.dir);
  // 马上写上“有人在用”：服务自己要到启动完才写，两个窗口前后脚启动时都会以为没人用。
  // 不是原子的（两边同时查、同时写还是会撞上），只是把这个空档从几秒缩到几毫秒
  stopBeat = startHeartbeat(home.dir);

  const { startServer } = await import('../../server/app.ts');
  const prefer = Number(process.env[ENV_PREFER_PORT]);
  server = await startServer({ port: 0, preferPort: Number.isInteger(prefer) ? prefer : undefined, webDir });
  // 启动期间插件进程已经没了
  if (process.send && !process.connected) return stop();
  send({ type: 'ready', url: server.url, dataDir: home.dir });
}

main().catch((e) => {
  const code: StartError = e instanceof StartFailure ? e.code : 'failed';
  const detail = String(e?.message ?? e);
  console.error(`[aga] not starting: ${code} (${detail})`);
  // 等消息发出去再退出
  send({ type: 'error', code, detail }, () => process.exit(1));
});
