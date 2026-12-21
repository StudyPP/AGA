// VS Code 插件（原型）：活动栏上一个 AGA 图标，点开是侧边栏里的对话（和 Codex、Claude Code 的插件一样的形式）；
// 流程画布、设置这些要地方的页面，按需在编辑区的标签页里打开。
// 界面还是 AGA 的那一套，用网址参数切到窄栏 / 单页的样子（web/src/embed.ts）；服务是这里启动的一个子进程，没有改。
import * as vscode from 'vscode';
import { fork, type ChildProcess } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { EMBED_BG_PARAM, EMBED_CAPS_PARAM, EMBED_FG_PARAM, EMBED_HASH_RE, EMBED_KIND_PARAM, EMBED_PARAM, EMBED_PREFIX, EMBED_PROJECT_PARAM, EMBED_THEME_PARAM, SEED_COLOR_RE, readHostTheme, type EmbedCap, type EmbedCommand, type EmbedEvent, type EmbedMode, type EmbedRelay, type EmbedRequest, type EmbedTheme } from '../../shared/embed.ts';
import { ENV_PREFER_PORT, ENV_WEB_DIR, type ServerMessage, type StartError } from './protocol.ts';
import { compareVersions, samePlace, serviceIsOlder } from './version.ts';

/** 正在运行的服务：同一个 VS Code 的几个窗口共用一个（各自的插件进程通过这个文件找到它） */
interface Shared {
  url: string;
  pid: number;
  /** 是哪一份插件启动的（插件所在的文件夹）：调试版和安装版会共用同一个服务，用它提醒用户 */
  from?: string;
  /** 它用的数据文件夹：别的窗口换了文件夹、重启了服务（地址常常不变），这边据此知道要重新加载界面 */
  data?: string;
  /** 启动它的那份插件的版本号和构建编号：插件更新后认出旧的服务，换成新的（见 version.ts）。旧版本没记 */
  version?: string;
  build?: string;
}

const zh = vscode.env.language.toLowerCase().startsWith('zh');
const t = (en: string, cn: string) => (zh ? cn : en);

let ctx: vscode.ExtensionContext;
let log: vscode.OutputChannel;
/** 这个窗口自己启动的服务进程；用别的窗口的服务时是 null */
let child: ChildProcess | null = null;
let serverUrl: string | null = null;
/** 正在用的服务的数据文件夹（不知道 = null：旧版本写的 server.json 里没有） */
let serverData: string | null = null;
/** 正在用的服务是哪一次构建启动的（不知道 = undefined：旧版本启动的）。换成新构建的服务时，界面要重新加载（见 Frame.revive） */
let serverBuild: string | undefined;
let starting: Promise<string> | null = null;
/** 已经提醒过“服务是另一份插件启动的” */
let warnedFrom: string | null = null;
/** 已经提醒过“插件更新了，重新加载这个窗口” */
let stalePrompted = false;

const sharedFile = () => join(ctx.globalStorageUri.fsPath, 'server.json');
const portFile = () => join(ctx.globalStorageUri.fsPath, 'port');

function readShared(): Shared | null {
  try {
    const s = JSON.parse(readFileSync(sharedFile(), 'utf8'));
    if (typeof s?.url !== 'string' || !/^http:\/\/localhost:\d+$/.test(s.url) || !Number.isInteger(s.pid)) return null;
    const str = (k: string) => (typeof s[k] === 'string' ? { [k]: s[k] as string } : {});
    return { url: s.url, pid: s.pid, ...str('from'), ...str('data'), ...str('version'), ...str('build') };
  } catch { return null; }
}

function writeShared(s: Shared) {
  try {
    mkdirSync(ctx.globalStorageUri.fsPath, { recursive: true });
    writeFileSync(sharedFile(), JSON.stringify(s));
  } catch (e) { log.appendLine(`[aga] can't write ${sharedFile()}: ${e}`); }
}

/** 只删自己写的那份 */
function clearShared(pid: number | undefined) {
  if (pid !== undefined && readShared()?.pid === pid) rmSync(sharedFile(), { force: true });
}

/**
 * “这个窗口正在启动服务”的记号（globalStorage 里的 starting-<进程号>，内容是开始的时间）。
 * 服务启动要几秒到十几秒，这期间数据文件夹已经占上了、server.json 还没写：别的窗口靠这个记号知道该等一等，
 * 而不是报“别的 AGA 正在用数据文件夹”。
 */
const startingFile = (pid: number = process.pid) => join(ctx.globalStorageUri.fsPath, `starting-${pid}`);

function markStarting(on: boolean) {
  try {
    if (on) { mkdirSync(ctx.globalStorageUri.fsPath, { recursive: true }); writeFileSync(startingFile(), String(Date.now())); }
    else rmSync(startingFile(), { force: true });
  } catch { /* 只是别的窗口不会等这一个 */ }
}

/** 有没有别的窗口正在启动服务（记号太旧、或者那个进程已经没了的不算，顺手删掉） */
function otherStarting(): boolean {
  let names: string[];
  try { names = readdirSync(ctx.globalStorageUri.fsPath); } catch { return false; }
  for (const name of names) {
    const pid = Number(/^starting-(\d+)$/.exec(name)?.[1]);
    if (!pid || pid === process.pid) continue;
    try {
      const at = Number(readFileSync(startingFile(pid), 'utf8'));
      if (Date.now() - at < START_TIMEOUT_MS + 5000) { process.kill(pid, 0); return true; }
    } catch { /* 进程没了 */ }
    rmSync(startingFile(pid), { force: true });
  }
  return false;
}

async function alive(url: string): Promise<boolean> {
  try {
    // 服务只有一个线程，忙的时候回得慢：等久一点，免得把活着的当成没了
    const res = await fetch(`${url}/api/state`, { signal: AbortSignal.timeout(4000) });
    return res.ok;
  } catch { return false; }
}

const startErrors: Record<StartError, (detail: string) => string> = {
  'data-change-pending': (d) => t(
    `AGA's data folder is being changed to ${d}. Open the AGA desktop app once so it can finish, then try again.`,
    `AGA 的数据文件夹正在改到 ${d}。先打开一次 AGA 桌面版让它搬完，再试。`),
  'data-missing': (d) => t(
    `Can't find AGA's data folder ${d}. The drive may not be connected. You can set another folder in the setting "aga.dataFolder".`,
    `找不到 AGA 的数据文件夹 ${d}，那个盘可能没连上。可以在设置 "aga.dataFolder" 里换一个文件夹。`),
  'in-use': (d) => t(
    `Another AGA (the desktop app, or npm start) is using the data folder ${d}. Close it, or set a separate folder in the setting "aga.dataFolder".`,
    `别的 AGA（桌面版或 npm start）正在用数据文件夹 ${d}。关掉它，或者在设置 "aga.dataFolder" 里另设一个文件夹。`),
  failed: (d) => t(`AGA couldn't start: ${d}`, `AGA 启动不了：${d}`),
};

/** 服务多久没启动好就不等了（启动时要清理独立副本，最多 10 秒，加上加载） */
const START_TIMEOUT_MS = 45_000;
/** 界面的网页多久没加载好就算打不开（正常一两秒；连不上那个端口时页面是一片空白，没有任何提示） */
const READY_TIMEOUT_MS = 20_000;

function startChild(): Promise<string> {
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = { ...process.env, [ENV_WEB_DIR]: join(ctx.extensionPath, 'web') };
    // 上次的端口记在这台机器上（和 server.json 放一起）：globalState 是本机窗口和远程窗口共用的，
    // 记在那里的话 WSL / SSH 窗口会去抢本机窗口的服务正在用的端口，转发出来的地址就撞了
    let last = 0;
    try { last = Number(readFileSync(portFile(), 'utf8')); } catch { /* 第一次 */ }
    if (Number.isInteger(last) && last > 0 && last < 65536) env[ENV_PREFER_PORT] = String(last);
    const folder = vscode.workspace.getConfiguration('aga').get<string>('dataFolder')?.trim();
    if (folder) {
      if (!isAbsolute(folder)) return reject(new Error(t(`The setting "aga.dataFolder" must be a full path: ${folder}`, `设置 "aga.dataFolder" 要写完整路径：${folder}`)));
      env.AGA_HOME = folder;
    }
    // execArgv 清空：调试插件时插件进程带着 --inspect，子进程不要跟着占调试端口
    const c = fork(join(ctx.extensionPath, 'server.cjs'), [], { env, execArgv: [], stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    child = c;
    let ready = false;
    const giveUp = setTimeout(() => {
      if (ready) return;
      c.kill();
      reject(new Error(startErrors.failed(t(`the service didn't start within ${START_TIMEOUT_MS / 1000} seconds. See "AGA: Show Log".`, `服务 ${START_TIMEOUT_MS / 1000} 秒内没启动好。见“AGA: Show Log”。`))));
    }, START_TIMEOUT_MS);
    c.stdout?.on('data', (d) => log.append(String(d)));
    c.stderr?.on('data', (d) => log.append(String(d)));
    c.on('message', (m: ServerMessage) => {
      if (m.type === 'ready') {
        ready = true;
        clearTimeout(giveUp);
        serverUrl = m.url;
        serverData = m.dataDir;
        // 启动的是文件夹里现在的 server.cjs：记文件夹里现在的版本和构建（这个插件进程读到的可能已经过时了）
        const disk = onDisk();
        serverBuild = disk.build;
        if (c.pid !== undefined) writeShared({ url: m.url, pid: c.pid, from: ctx.extensionPath, data: m.dataDir, ...disk });
        try { writeFileSync(portFile(), new URL(m.url).port); } catch { /* 只是下次不优先用这个端口 */ }
        resolve(m.url);
      } else if (m.type === 'error') {
        if (child === c) child = null;
        reject(Object.assign(new Error(startErrors[m.code](m.detail)), { code: m.code }));
      }
    });
    c.on('error', (e) => reject(new Error(startErrors.failed(e.message))));
    c.on('exit', (code) => {
      clearTimeout(giveUp);
      clearShared(c.pid);
      if (child === c) { child = null; serverUrl = null; }
      if (!ready) return reject(new Error(startErrors.failed(t(`the service exited (code ${code}). See "AGA: Show Log".`, `服务退出了（代码 ${code}）。见“AGA: Show Log”。`))));
      log.appendLine(`[aga] service exited (code ${code})`);
    });
  });
}

/** 这一份插件的版本号和构建编号（打包脚本写进清单的 agaBuild；没经过打包脚本的没有） */
function thisCopy(): { version: string; build?: string } {
  const m = ctx.extension.packageJSON as { version?: unknown; agaBuild?: unknown };
  return { version: typeof m.version === 'string' ? m.version : '0.0.0', ...(typeof m.agaBuild === 'string' ? { build: m.agaBuild } : {}) };
}

/** 这一份插件的文件夹里现在装着的版本和构建（读不到就用这个插件进程启动时的） */
const onDisk = (): { version: string; build?: string } => {
  const m = manifestAt(ctx.extensionPath);
  return m?.version ? { version: m.version, ...(m.build ? { build: m.build } : {}) } : thisCopy();
};

/** 这个窗口的插件进程是旧的：文件夹里已经换成了别的版本或构建（就地更新了），或者文件夹没了（更新到了新文件夹）。重新加载窗口才会换上 */
function thisWindowStale(): boolean {
  const m = manifestAt(ctx.extensionPath);
  const mine = thisCopy();
  return !m || m.version !== mine.version || (!!m.build && m.build !== mine.build);
}

/** 那个文件夹里现在那份插件的版本号和构建编号；文件夹没了、读不了是 null */
function manifestAt(dir: string): { version?: string; build?: string } | null {
  try {
    const m = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    return { ...(typeof m?.version === 'string' ? { version: m.version } : {}), ...(typeof m?.agaBuild === 'string' ? { build: m.agaBuild } : {}) };
  } catch { return null; }
}

/**
 * 要停的还是不是那个服务：server.json 还记着同一个进程号和地址、那个进程也还在。
 * 进程号会被系统重用（Windows 上很快）：记录换了（别的窗口换掉了它、它退出时删了记录）就不能按旧的进程号去停。
 * 不用“地址还连得上”判断：服务忙的时候回得慢，会被当成没了
 */
function stillThere(s: Shared): boolean {
  const cur = readShared();
  return !!cur && cur.pid === s.pid && cur.url === s.url && !isGone(s.pid);
}

/** 服务里正在运行的任务有几个；问不到是 null */
async function runningTasks(url: string): Promise<number | null> {
  try {
    const res = await fetch(`${url}/api/state`, { signal: AbortSignal.timeout(4000) });
    if (!res.ok) return null;
    const tasks = ((await res.json()) as { tasks?: unknown } | null)?.tasks;
    return Array.isArray(tasks) ? tasks.filter((x: { running?: unknown }) => x?.running === true).length : null;
  } catch { return null; }
}

const isGone = (pid: number) => { try { process.kill(pid, 0); return false; } catch (e) { return (e as NodeJS.ErrnoException)?.code !== 'EPERM'; } };

/**
 * 停掉更早的插件启动的服务（别的窗口里的子进程），等它退出。Mac / Linux 上 SIGTERM 会先把数据写下去再退出（server-main.ts）；
 * Windows 上没有这样的信号，进程是直接结束的：服务改了数据最多 2 秒内写下去，所以先等一会儿、再确认没有任务在跑
 */
async function stopService(s: Shared): Promise<boolean> {
  if (process.platform === 'win32') {
    await new Promise((r) => setTimeout(r, 2500));
    // 等的时候别的窗口已经把它换掉了（同时打开了好几个新窗口）：算停了，接着去启动（撞上了会用那个窗口新启动的）
    if (!stillThere(s)) return true;
    if ((await runningTasks(s.url)) !== 0) return false;
  }
  if (!stillThere(s)) return true;
  try { process.kill(s.pid, 'SIGTERM'); } catch { /* 已经没了，或者不是这个用户的 */ }
  const until = Date.now() + 10_000;
  while (!isGone(s.pid)) {
    if (Date.now() > until) return false;
    await new Promise((r) => setTimeout(r, 200));
  }
  return true;
}

/** 已经问过“要不要现在重启”的那个服务（进程号）：同一个不反复问 */
let askedRestart: number | null = null;

/**
 * 正在跑的服务是更早的插件启动的（插件更新了，别的窗口还开着）：没有任务在跑就停掉它，返回 true，接着启动这一份的；
 * 有任务在跑就先接着用它，问一句要不要现在重启（重启会停下正在跑的任务）
 */
async function replaceOlder(s: Shared): Promise<boolean> {
  if (!serviceIsOlder(s, { path: ctx.extensionPath, ...thisCopy() }, manifestAt)) return false;
  const busy = await runningTasks(s.url);
  if (busy === 0) {
    log.appendLine(`[aga] the running AGA service (pid ${s.pid}, ${s.version ?? 'older version'}, from ${s.from}) is older than this copy (${thisCopy().version}): restarting it`);
    if (await stopService(s)) return true;
    log.appendLine('[aga] the older service did not stop; using it for now');
    return false;
  }
  // 已经就“更新了、等任务做完”说过了：接下来 adopt 不再提醒“由另一份插件启动”
  if (busy !== null && s.from) warnedFrom = s.from;
  if (busy !== null && askedRestart !== s.pid) {
    askedRestart = s.pid;
    // Windows 上停进程是直接结束的，正在跑的任务来不及停下、最后的输出来不及写下去：不给按钮，让用户在任务做完后重新加载那个窗口
    //（那个窗口的插件进程一退出，服务会自己好好地停下）
    if (process.platform === 'win32') {
      void vscode.window.showInformationMessage(t(
        `AGA was updated, but ${busy} task(s) are running, so this window uses the older AGA service for now. When they finish, reload the other VS Code windows that have AGA open (Developer: Reload Window) to switch to the new version.`,
        `AGA 更新了，但有 ${busy} 个任务正在运行，这个窗口先接着用旧版本的服务。等它们做完，把其他开着 AGA 的 VS Code 窗口重新加载一下（Developer: Reload Window），就会换成新版本。`));
    } else {
      const now = t('Restart Now', '现在重启');
      void vscode.window.showInformationMessage(t(
        `AGA was updated, but the running AGA service is still the older version because ${busy} task(s) are running. Restart it when they finish to use the new version. Restarting now stops them.`,
        `AGA 更新了，但有 ${busy} 个任务正在运行，现在用的还是旧版本的服务。等它们做完再重启，就能用上新版本；现在重启会停下这些任务。`), now).then(async (pick) => {
        if (pick !== now) return;
        await restartOlder(s);
      });
    }
  }
  return false;
}

/** 用户点了“现在重启”：停掉旧的服务（正在跑的任务会停下），启动这一份的，界面接着连上 */
async function restartOlder(s: Shared): Promise<void> {
  // 消息可能放了很久：那个服务已经没了（换掉了、窗口关了）就不去停，只把界面换到现在的服务上
  if (stillThere(s)) {
    try { process.kill(s.pid, 'SIGTERM'); } catch { /* 已经没了 */ }
    const until = Date.now() + 10_000;
    while (!isGone(s.pid) && Date.now() < until) await new Promise((r) => setTimeout(r, 200));
  }
  if (serverUrl === s.url && !child) serverUrl = null;
  try {
    await ensureServer();
  } catch (e) {
    void vscode.window.showErrorMessage(e instanceof Error ? e.message : String(e));
    return;
  }
  if (sidebar) void sidebar.frame.revive();
  if (page) void page.frame.revive();
}

/** 用别的窗口启动的服务 */
function adopt(shared: Shared): string {
  serverUrl = shared.url;
  serverData = shared.data ?? null;
  serverBuild = shared.build;
  // 别的窗口里另一份插件（安装版 / 调试版）启动的服务：界面和服务都是那一份的，改了代码重新构建也看不到变化
  // 这个窗口的插件进程是旧的（插件更新了，窗口还没重新加载），用着新版本的服务：说一声，给个重新加载窗口的按钮。
  // 只在这一份自己被换掉时说（调试版这类别的文件夹里的新版本，重新加载也换不过来，照旧走下面的提醒）
  const theirs = shared.version ?? (shared.from ? manifestAt(shared.from)?.version : undefined);
  // 更新装进了旁边的新文件夹（同一个扩展目录里 <发布者>.<名字>-<新版本>，旧文件夹到重启前都还在）也算
  const newerSibling = !!shared.from && !!theirs && compareVersions(theirs, thisCopy().version) > 0
    && samePlace(dirname(shared.from), dirname(ctx.extensionPath)) && basename(shared.from).toLowerCase().startsWith(`${ctx.extension.id.toLowerCase()}-`);
  if (!stalePrompted && (newerSibling || (thisWindowStale() && (!theirs || compareVersions(theirs, thisCopy().version) >= 0)))) {
    stalePrompted = true;
    if (shared.from) warnedFrom = shared.from;
    log.appendLine(`[aga] this window runs an older copy of the extension (${thisCopy().version}); the service is ${theirs ?? 'newer'}`);
    const reload = t('Reload Window', '重新加载窗口');
    void vscode.window.showInformationMessage(t(
      `AGA was updated${theirs ? ` to ${theirs}` : ''}. Reload this window to use the new version here too.`,
      `AGA 已经更新${theirs ? `到 ${theirs}` : ''}。重新加载这个窗口，这里也会用上新版本。`), reload).then((pick) => {
      if (pick === reload) void vscode.commands.executeCommand('workbench.action.reloadWindow');
    });
    return shared.url;
  }
  if (shared.from && !samePlace(shared.from, ctx.extensionPath) && warnedFrom !== shared.from) {
    warnedFrom = shared.from;
    log.appendLine(`[aga] using the AGA service started by another copy of the extension: ${shared.from}`);
    void vscode.window.showWarningMessage(t(
      `AGA is already running from another copy of the extension (${shared.from}). This window uses that one. Close AGA in the other window to use this copy.`,
      `AGA 已经由另一份插件启动了（${shared.from}），这个窗口用的是那一份。想用这一份，先关掉那个窗口里的 AGA。`));
  }
  return shared.url;
}

/** 服务的地址：已经有在运行的（这个窗口或别的窗口启动的）就用它，没有就启动 */
function ensureServer(): Promise<string> {
  if (starting) return starting;
  const p = (async () => {
    if (serverUrl && (child || (await alive(serverUrl)))) {
      // 用着别的窗口的服务：它可能换过数据文件夹重启了（地址没变），接下来加载的页面要记对
      if (!child) { const s = readShared(); if (s?.url === serverUrl && s.data) serverData = s.data; }
      return serverUrl;
    }
    // 第二轮：停掉旧的服务以后，别的窗口（旧版插件）可能抢先又启动了一个旧的，再换一次；还是这样就先用着它，不来回抢
    for (let round = 0; ; round++) {
      const shared = readShared();
      // 更早的插件启动的（插件更新了）：能停就停掉，接着启动这一份的
      if (shared && (await alive(shared.url)) && !(await replaceOlder(shared))) return adopt(shared);
      markStarting(true);
      try {
        return await startChild();
      } catch (e) {
        if ((e as { code?: StartError }).code !== 'in-use') throw e;
        // 数据文件夹有人在用。如果是另一个窗口里的这个插件正在启动（它留了记号），等它起来就用它的；
        // 不是的话（桌面版、npm start）马上报“别的 AGA 正在用”
        markStarting(false);
        const until = Date.now() + START_TIMEOUT_MS;
        let found: Shared | null = null;
        for (;;) {
          const s = readShared();
          if (s && (await alive(s.url))) { found = s; break; }
          if (!otherStarting() || Date.now() > until) break;
          await new Promise((r) => setTimeout(r, 500));
        }
        // 那个窗口可能刚好在两次查看之间启动好了
        if (!found) { const s = readShared(); if (s && (await alive(s.url))) found = s; }
        if (!found) throw e;
        // 起来的那个也可能是旧版插件启动的：回到上面再看一次（上面会决定换掉还是用它）
        if (round >= 1 || !serviceIsOlder(found, { path: ctx.extensionPath, ...thisCopy() }, manifestAt)) return adopt(found);
      } finally {
        markStarting(false);
      }
    }
  })();
  starting = p;
  const done = () => { if (starting === p) starting = null; };
  p.then(done, done);
  return p;
}

// ---------- 显示界面的 Webview（侧边栏视图、编辑区标签页） ----------

/** 亮暗：只用在网址上（界面第一次画出来之前、旧版界面）；之后的主题由那一页的脚本自己读、自己发（见 frameHtml） */
const themeOf = (): EmbedTheme => {
  const k = vscode.window.activeColorTheme.kind;
  return k === vscode.ColorThemeKind.Light || k === vscode.ColorThemeKind.HighContrastLight ? 'light' : 'dark';
};

/** 侧边栏用的项目：工作区的第一个本地文件夹（远程窗口里是远程那边的路径，服务也在那边） */
const projectFolder = (): string | undefined =>
  // Windows 上 fsPath 的盘符是小写的（c:\…），AGA 存的是大写（C:\…）：不统一的话同一个文件夹会被当成两个项目
  vscode.workspace.workspaceFolders?.find((f) => f.uri.scheme === 'file')?.uri.fsPath.replace(/^[a-z]:/, (d) => d.toUpperCase());

function nonce(): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let s = '';
  for (let i = 0; i < 32; i++) s += chars[Math.floor(Math.random() * chars.length)];
  return s;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
/** 放进 <script> 里的值：JSON 本身不转义 <，值里有 </script> 就会提前结束脚本 */
const js = (v: unknown) => JSON.stringify(v).replace(/</g, '\\u003c');
/** 这个插件会做的事（shared/embed.ts 的 EMBED_CAPS_PARAM） */
const CAPS: EmbedCap[] = ['pick-folder', 'theme-vars', 'sign-in', 'scm'];

const PAGE_CSS = `
  html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; }
  iframe { display: block; width: 100%; height: 100%; border: 0; }
  .note { box-sizing: border-box; height: 100%; padding: 16px; display: flex; flex-direction: column; gap: 10px; align-items: flex-start;
    color: var(--vscode-foreground); font: var(--vscode-font-size) var(--vscode-font-family); line-height: 1.5; }
  .note button { color: var(--vscode-button-foreground); background: var(--vscode-button-background); border: 0; border-radius: 2px; padding: 5px 12px; cursor: pointer; font: inherit; }
  .note button:hover { background: var(--vscode-button-hoverBackground); }
`;

/** 界面那一页：一个 iframe，加一小段脚本在界面和插件之间转交消息（约定见 shared/embed.ts） */
function frameHtml(origin: string, mode: EmbedMode, hash: string): string {
  const n = nonce();
  const q = new URLSearchParams({ [EMBED_PARAM]: mode, [EMBED_THEME_PARAM]: themeOf() });
  const project = projectFolder();
  if (mode === 'sidebar') sidebarProject = project;
  if (mode === 'sidebar' && project) q.set(EMBED_PROJECT_PARAM, project);
  q.set(EMBED_CAPS_PARAM, CAPS.join(','));
  const base = `${origin}/?${q}`;
  const seedBg = mode === 'sidebar' ? '--vscode-sideBar-background' : '--vscode-editor-background';
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; frame-src ${origin}; style-src 'nonce-${n}'; script-src 'nonce-${n}'">
<style nonce="${n}">${PAGE_CSS}</style>
</head>
<body>
<iframe id="aga"></iframe>
<script nonce="${n}">
  const vscode = acquireVsCodeApi();
  const frame = document.getElementById('aga');
  const origin = ${js(origin)};
  const hashOk = ${EMBED_HASH_RE.toString()};
  const seedOk = ${SEED_COLOR_RE.toString()};
  // 读这一页上 VS Code 写的主题（shared/embed.ts 的 readHostTheme，原样放进来）
  const readHostTheme = (${readHostTheme.toString()});
  // 网址上带上主题种类和底色、字色：界面第一次画出来就是 VS Code 的颜色（整套变量太大，放不进网址，加载好后再发）
  const first = readHostTheme(document);
  const seed = new URLSearchParams({ ${js(EMBED_KIND_PARAM)}: first.kind });
  const bg = first.vars[${js(seedBg)}], fg = first.vars['--vscode-foreground'];
  if (bg && bg.length <= 64 && seedOk.test(bg)) seed.set(${js(EMBED_BG_PARAM)}, bg);
  if (fg && fg.length <= 64 && seedOk.test(fg)) seed.set(${js(EMBED_FG_PARAM)}, fg);
  // 换页（host:navigate）也要用这个地址：问号后面一变界面就会整个重新加载
  const base = ${js(base)} + '&' + seed;
  frame.src = base + ${js(hash)};
  // 把主题发给界面：界面要的时候、界面加载好时（这两次都发），VS Code 改了主题、字体时（和上次一样就不发）
  let lastTheme = '';
  const sendTheme = (force) => {
    const t = readHostTheme(document);
    const m = { type: 'aga:theme', theme: t.theme, kind: t.kind, vars: t.vars, reduceMotion: t.reduceMotion };
    const key = JSON.stringify(m);
    if (!force && key === lastTheme) return;
    lastTheme = key;
    if (frame.contentWindow) frame.contentWindow.postMessage(m, origin);
  };
  // VS Code 换主题时先删掉全部 --vscode-* 再一个个设上（几百个）：攒到这一轮做完再读一次
  let themeQueued = false;
  const themeChanged = () => {
    if (themeQueued) return;
    themeQueued = true;
    queueMicrotask(() => { themeQueued = false; sendTheme(false); });
  };
  const watcher = new MutationObserver(themeChanged);
  watcher.observe(document.documentElement, { attributes: true, attributeFilter: ['style'] });
  watcher.observe(document.body, { attributes: true, attributeFilter: ['class', 'data-vscode-theme-kind'] });
  window.addEventListener('message', (e) => {
    const d = e.data;
    if (!d || typeof d.type !== 'string') return;
    if (e.source === frame.contentWindow) {
      // 界面发来的：只收 AGA 自己那一页的
      if (e.origin !== origin || !d.type.startsWith(${js(EMBED_PREFIX)})) return;
      // 界面没用上的组合键：在这一页上重新发一次，VS Code 才收得到（焦点在 iframe 里时它听不到按键，命令面板这些快捷键就都不管用了）
      if (d.type === 'aga:key') { if (d.key && typeof d.key === 'object') window.dispatchEvent(new KeyboardEvent('keydown', d.key)); return; }
      // 界面要主题：这一页自己回，不转给插件（主题变量只在这一页上有）
      if (d.type === 'aga:theme-request') { sendTheme(true); return; }
      vscode.postMessage(d);
      if (d.type === 'aga:ready') sendTheme(true);
    } else if (e.origin !== window.origin) {
      // 下面是插件发来的：VS Code 从包着这一页的那一层转进来，那一层和这一页同一个来源。别的网页、别的 iframe 发的不算。
      // 不能拿 e.source 和 window.parent 比：VS Code 注入的脚本把这一页的 window.parent 改成了它自己
      return;
    } else if (d.type === 'host:navigate') {
      // 插件让界面换页：只换 # 后面的部分，界面不会重新加载
      if (typeof d.hash === 'string' && hashOk.test(d.hash)) frame.src = base + d.hash;
    } else if (d.type.startsWith(${js(EMBED_PREFIX)})) {
      frame.contentWindow.postMessage(d, origin);
    }
  });
  // 这个视图拿到焦点时把焦点交给界面，不然要先点一下键盘才管用。
  // 要等这次焦点变化结束再交：浏览器在换焦点的过程中不理会新的换焦点请求，当场交等于没交
  window.addEventListener('focus', () => setTimeout(() => { if (document.hasFocus()) frame.contentWindow.focus(); }, 0));
  // 界面还在加载时视图就已经拿到焦点了：加载好后补交一次
  frame.addEventListener('load', () => { if (document.hasFocus()) frame.contentWindow.focus(); });
</script>
</body>
</html>`;
}

/** 界面还没出来时的那一页：正在启动，或者启动不了（带“重试”） */
function noteHtml(text: string, retry: boolean): string {
  const n = nonce();
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${n}'; script-src 'nonce-${n}'">
<style nonce="${n}">${PAGE_CSS}</style>
</head>
<body>
<div class="note">
  <div>${esc(text)}</div>
  ${retry ? `<button id="retry">${esc(t('Try again', '重试'))}</button>` : ''}
</div>
<script nonce="${n}">
  const vscode = acquireVsCodeApi();
  const b = document.getElementById('retry');
  if (b) b.addEventListener('click', () => vscode.postMessage({ type: 'host:retry' }));
</script>
</body>
</html>`;
}

/** 界面在 Webview 里要用的地址（远程窗口里是转发到本机的地址） */
async function externalOrigin(url: string): Promise<string> {
  const ext = await vscode.env.asExternalUri(vscode.Uri.parse(url));
  const origin = `${ext.scheme}://${ext.authority}`;
  // 服务只认 localhost:自己的端口（server/terminal-ws.ts 的 hostOk / originOk）：转发后地址变了的话接口会拒绝
  const port = new URL(url).port;
  if (origin !== `http://localhost:${port}` && origin !== `http://127.0.0.1:${port}`) {
    void vscode.window.showWarningMessage(t(
      `AGA is reached at ${origin} here, not at localhost:${port}, so it will refuse requests. This setup isn't supported yet.`,
      `在这里 AGA 的地址是 ${origin}，不是 localhost:${port}，它会拒绝请求。目前还不支持这种情况。`));
  }
  return origin;
}

/** 一个显示着界面的 Webview */
class Frame {
  /** 界面加载好之前要发给它的消息先排着 */
  private queue: EmbedEvent[] = [];
  private ready = false;
  /** 现在显示的是哪个服务的界面；null = 还没显示出来 */
  private shown: string | null = null;
  private loading = 0;
  /** 现在在哪一页（重新加载时回到这一页） */
  private hash = '';
  private gone = false;
  /** load() 还在等服务起来 */
  private starting = false;
  /** 这一页加载时服务用的数据文件夹 */
  private data: string | null = null;
  /** 这一页加载时服务是哪一次构建（旧版本启动的不知道）：服务换成了别的构建，界面也要跟着换（重新加载） */
  private build: string | undefined;
  private waiting: ReturnType<typeof setTimeout> | undefined;
  private readonly sub: vscode.Disposable;

  constructor(readonly webview: vscode.Webview, readonly mode: EmbedMode) {
    webview.options = { enableScripts: true };
    this.sub = webview.onDidReceiveMessage((m) => void this.receive(m));
  }

  /** 视图没了（关了、换边了）：还在路上的加载不要再去碰它（碰了会抛 “Webview is disposed”） */
  dispose() {
    this.loading++;
    this.shown = null;
    this.gone = true;
    clearTimeout(this.waiting);
    this.sub.dispose();
  }

  /** 启动服务（没启动的话），显示界面 */
  async load(hash = ''): Promise<void> {
    const turn = ++this.loading;
    this.hash = hash;
    this.ready = false;
    this.shown = null;
    this.webview.html = noteHtml(t('Starting AGA…', '正在启动 AGA…'), false);
    this.starting = true;
    try {
      const url = await ensureServer();
      const origin = await externalOrigin(url);
      if (turn !== this.loading) return;
      this.shown = url;
      this.data = serverData;
      this.build = serverBuild;
      this.webview.html = frameHtml(origin, this.mode, hash);
      // 服务起来了，但 Webview 里的网页一直没报到（端口被别的程序占着、转发没通）：不留一片空白，说清楚并给个重试
      clearTimeout(this.waiting);
      this.waiting = setTimeout(() => {
        if (turn !== this.loading || this.ready) return;
        log.appendLine(`[${this.mode}] the page at ${origin} did not load within ${READY_TIMEOUT_MS / 1000}s`);
        this.shown = null;
        this.webview.html = noteHtml(t(`AGA is running, but its page at ${origin} didn't load in this window.`, `AGA 已经启动，但它的页面（${origin}）在这个窗口里打不开。`), true);
      }, READY_TIMEOUT_MS);
    } catch (e: any) {
      if (turn !== this.loading) return;
      this.webview.html = noteHtml(e?.message ?? String(e), true);
    } finally {
      if (turn === this.loading) this.starting = false;
    }
  }

  /**
   * 服务不在了（用的是别的窗口的服务、那个窗口关了）：换一个服务。地址没变就不动这一页（界面自己会重新连上），
   * 地址变了才重新加载。地址没变但数据文件夹换了（别的窗口改了设置、重启了服务，端口照旧）也要重新加载：
   * 不然这一页还显示着旧文件夹里的那个对话。
   */
  async revive(): Promise<void> {
    const was = this.shown;
    if (!was) return;
    if (await alive(was)) {
      // 还连得上，但可能已经是重新启动过的另一个服务了：这个窗口自己启动的看 serverData
      //（这一页收着的时候重启的，当时没轮到它），别的窗口启动的看 server.json
      const shared = child ? null : readShared();
      const now = child ? (was === serverUrl ? serverData : null) : shared?.url === was ? shared.data ?? null : null;
      // 服务换成了另一次构建启动的（插件更新后旧的服务被换掉，端口照旧）：界面还是旧服务给的那份，重新加载才是新的
      const nowBuild = child ? (was === serverUrl ? serverBuild : undefined) : shared?.url === was ? shared.build : undefined;
      if (this.shown !== was) return;
      if (nowBuild && nowBuild !== this.build) {
        if (!child) { serverBuild = nowBuild; if (now) serverData = now; }
        await this.load(this.hash);
        return;
      }
      if (!now) return;
      if (!child) serverData = now;
      // 加载时还不知道用的哪个文件夹（旧版本启动的服务没写）：现在记下，不用重新加载
      if (!this.data) this.data = now;
      else if (now !== this.data) await this.load(this.hash);
      return;
    }
    try {
      const next = await ensureServer();
      if (this.shown !== was) return;
      if (next !== was || (this.data && serverData && serverData !== this.data) || (serverBuild && serverBuild !== this.build)) await this.load(this.hash);
      else if (!this.data) this.data = serverData;
    } catch (e: any) {
      if (this.gone || this.shown !== was) return;
      this.shown = null;
      this.ready = false;
      this.webview.html = noteHtml(e?.message ?? String(e), true);
    }
  }

  post(e: EmbedEvent) {
    if (this.ready) void this.webview.postMessage(e);
    else this.queue.push(e);
  }

  /** 让界面换到另一页（不重新加载）。界面还没显示出来时返回 false */
  navigate(hash: string): boolean {
    if (!this.shown) return false;
    this.hash = hash;
    void this.webview.postMessage({ type: 'host:navigate', hash });
    return true;
  }

  /** 去这一页：界面显示着就只换页；正在加载的就是这一页就等它；不然重新加载 */
  go(hash: string) {
    if (this.navigate(hash)) return;
    if (this.starting && this.hash === hash) return;
    void this.load(hash);
  }

  private async receive(m: EmbedRequest | { type: 'host:retry' }): Promise<void> {
    if (!m || typeof m.type !== 'string') return;
    // 记一笔（只记种类）：界面里点了没反应时，看 “AGA” 输出面板就知道消息到没到插件这边
    if (m.type !== 'aga:view') log.appendLine(`[${this.mode}] ${m.type}`);
    switch (m.type) {
      case 'aga:view':
        if (this.mode === 'sidebar' && typeof m.hash === 'string' && EMBED_HASH_RE.test(m.hash)) {
          this.hash = m.hash;
          sidebarHash = m.hash;
          // 重启插件、重新加载窗口后也回到这个任务
          void ctx.workspaceState.update(HASH_KEY, { hash: m.hash, project: projectFolder() ?? '' });
          const id = /^#\/task\/([\w-]+)$/.exec(m.hash)?.[1];
          if (id) rememberOpened(id);
        }
        return;
      case 'host:retry':
        return this.load(this.hash);
      case 'aga:ready': {
        this.ready = true;
        const q = this.queue;
        this.queue = [];
        for (const e of q) void this.webview.postMessage(e);
        return;
      }
      case 'aga:open-file':
        return openFile(m.path, m.line);
      case 'aga:open-changes':
        void vscode.commands.executeCommand('workbench.view.scm');
        return;
      case 'aga:open-external': {
        if (typeof m.url === 'string' && /^(https?|mailto):/i.test(m.url)) {
          // 直接给字符串：先转成 Uri 的话 VS Code 会把 %23、%26 这些解开再拼回去，打开的就不是原来的网址了（microsoft/vscode#85930）
          void vscode.env.openExternal(m.url as unknown as vscode.Uri);
        }
        return;
      }
      case 'aga:copy':
        // 嵌入的页面自己写不了剪贴板；这个接口在远程窗口里写的也是用户眼前那台电脑的剪贴板
        if (typeof m.text === 'string') await vscode.env.clipboard.writeText(m.text);
        return;
      case 'aga:open-page':
        return openPage(typeof m.hash === 'string' ? m.hash : '', m.relay);
      case 'aga:confirm': {
        const yes = t('OK', '确定');
        const ok = (await vscode.window.showWarningMessage(String(m.text ?? ''), { modal: true }, yes)) === yes;
        void this.webview.postMessage({ type: 'aga:confirm-result', id: m.id, ok } satisfies EmbedEvent);
        return;
      }
      case 'aga:pick-folder': {
        const path = await pickFolder(m.near);
        void this.webview.postMessage({ type: 'aga:pick-folder-result', id: m.id, path } satisfies EmbedEvent);
        return;
      }
      case 'aga:sign-in':
        return signInTerminal(m.file, m.args);
      case 'aga:relay':
        return relay(this, m.relay, !!m.focus);
      case 'aga:notify':
        return notifyTask(this, m);
      case 'aga:host-settings':
        return openHostSettings(m.what);
    }
  }
}

let sidebar: { frame: Frame; view: vscode.WebviewView } | null = null;
let page: { frame: Frame; panel: vscode.WebviewPanel } | null = null;
/** 侧边栏视图还没打开过时，要给它的消息先放这里 */
let forSidebar: EmbedEvent[] = [];
/** 侧边栏的界面上次加载时用的项目文件夹 */
let sidebarProject: string | undefined;
/** 侧边栏开着的任务（#/task/<id>）。视图换边时旧的那个被 VS Code 关掉、新的那个从头加载：带着它回到原来的任务 */
let sidebarHash = '';
/**
 * 这个窗口的侧边栏里开过的任务（最近的 200 个，重启后还在）。窗口没开文件夹时，哪些任务算“这个窗口的”
 * 只能靠它：界面那一页重新加载（换边、重试）后自己就不记得了。
 */
const OPENED_KEY = 'aga.openedTasks';
let openedTasks: string[] = [];
function rememberOpened(id: string) {
  if (openedTasks[openedTasks.length - 1] === id) return;
  openedTasks = [...openedTasks.filter((x) => x !== id), id].slice(-200);
  void ctx.workspaceState.update(OPENED_KEY, openedTasks);
}
/** 正显示着的任务通知的文字（见 notifyTask） */
const notesUp = new Set<string>();
const HASH_KEY = 'aga.sidebarHash';
/** 侧边栏的视图上次从“看得见”变成看不见（收起、被关掉）是什么时候；一直看得见、或者没打开过是 0 */
let sideHiddenAt = 0;

const PAGE_TITLES: Record<string, [string, string]> = {
  '#/flows': ['AGA Flows', 'AGA 流程'],
  '#/settings': ['AGA Settings', 'AGA 设置'],
  '#/usage': ['AGA Usage', 'AGA 用量'],
  '#/plugins': ['AGA Plugins', 'AGA 插件'],
};
const pageTitle = (hash: string) => { const p = PAGE_TITLES[hash]; return p ? t(p[0], p[1]) : 'AGA'; };

/** 在编辑区的标签页里打开界面的一页（流程画布、设置……）；已经开着就换到那一页 */
async function openPage(hash: string, r?: EmbedRelay): Promise<void> {
  if (!EMBED_HASH_RE.test(hash)) return;
  if (!page) {
    const panel = vscode.window.createWebviewPanel('aga.page', pageTitle(hash), vscode.ViewColumn.Active, {
      enableScripts: true,
      // 切到别的标签页再回来时界面还在（不重新加载、不断开事件流、画布上没保存的改动不丢）
      retainContextWhenHidden: true,
    });
    panel.iconPath = vscode.Uri.joinPath(ctx.extensionUri, 'icon.png');
    const frame = new Frame(panel.webview, 'page');
    const mine = { frame, panel };
    page = mine;
    panel.onDidDispose(() => { frame.dispose(); if (page === mine) page = null; });
    panel.onDidChangeViewState(() => { if (panel.active) void frame.revive(); });
    void frame.load(hash);
  } else {
    page.panel.title = pageTitle(hash);
    page.panel.reveal();
    if (!page.frame.navigate(hash)) void page.frame.load(hash);
  }
  if (r) page.frame.post({ type: 'aga:relay', relay: r });
}

/** 把一个界面的事转交给另一个界面：侧边栏 ⇄ 标签页 */
async function relay(from: Frame, r: EmbedRelay, focus: boolean): Promise<void> {
  if (!r || typeof r !== 'object') return;
  if (from.mode === 'sidebar') {
    // 侧边栏只会让标签页去画布
    return openPage('#/flows', r);
  }
  const e: EmbedEvent = { type: 'aga:relay', relay: r };
  if (sidebar) sidebar.frame.post(e);
  // 外观（配色、字号）不排队：侧边栏打开时自己读存着的值。排着的旧值到时候反而会盖掉后来在别的窗口里改的
  else if (r.kind !== 'look') forSidebar.push(e);
  if (focus) await focusSidebar();
}

/**
 * 任务完成、出错或在等回答：用 VS Code 的通知弹出来，带一个“打开任务”按钮。
 * 只认这个窗口现在的侧边栏发来的（标签页、换边后被关掉的旧视图发的不算，不然同一件事弹两次）。
 */
async function notifyTask(from: Frame, m: Extract<EmbedRequest, { type: 'aga:notify' }>): Promise<void> {
  if (typeof m.title !== 'string' || typeof m.body !== 'string') return;
  const test = m.kind === 'test';
  const task = typeof m.task === 'string' && /^[\w-]+$/.test(m.task) ? m.task : null;
  if (!test) {
    if (!task || from !== sidebar?.frame) return;
    // 界面不认得是不是这个窗口的任务（窗口没开文件夹）：只报在这个窗口里开过的
    if (m.mine !== true && !openedTasks.includes(task)) return;
    // 窗口在前台、AGA 的视图也看得见：他已经看到了
    if (m.unlessFront && vscode.window.state.focused && sidebar.view.visible) return;
  }
  // 标题是用户或 agent 写的字：VS Code 会把通知里的 [字](command:…) 变成能点的命令链接，拆开它
  const clean = (s: string) => s.replace(/\s+/g, ' ').replace(/\]\(/g, '] (').trim();
  const title = clean(m.title).slice(0, 60);
  const base = `${title ? `${title}: ` : ''}${clean(m.body).slice(0, 200)}`;
  // 文字一模一样的两条通知，VS Code 会把前一条关掉：两个同名的任务都跑完时只剩一条。还显示着就加个序号
  let text = base;
  for (let n = 2; notesUp.has(text); n++) text = `${base} (${n})`;
  // 出错用警告（黄色）。不用错误那一级：带按钮的错误通知不会自己消失，还会穿过“请勿打扰”
  const show = m.kind === 'failed' ? vscode.window.showWarningMessage : vscode.window.showInformationMessage;
  if (!task) { void show(text); return; }
  const open = t('Open Task', '打开任务');
  notesUp.add(text);
  let pick: string | undefined;
  try { pick = await show(text, open); } finally { notesUp.delete(text); }
  if (pick !== open) return;
  // 这条通知可能在通知中心里放了很久才被点：侧边栏这时可能收着、换过边，重新找
  const hash = `#/task/${task}`;
  sidebarHash = hash;
  await focusSidebar();
  sidebar?.frame.go(hash);
}

/**
 * 数据文件夹的设置改了：服务是启动时读它的，而且几个窗口共用一个服务，所以改了不会马上生效，
 * 只重新加载一个没在跑服务的窗口也没用。在窗口有焦点的那一边说清楚（别的窗口也会收到这个事件）。
 */
async function dataFolderChanged(): Promise<void> {
  // 服务是这个窗口启动的：不管有没有焦点都说（要重新加载的就是这个窗口；没焦点时通知会留到切回来）
  if (!child) {
    if (!vscode.window.state.focused || !serverUrl) return;
    // 记着的地址可能已经没人在跑了（那个窗口关了）：那就没什么要说的，下次启动直接用新的文件夹
    if (!(await alive(serverUrl))) { if (!child) serverUrl = null; return; }
    if (child) return;
    void vscode.window.showInformationMessage(t(
      'AGA is running from another VS Code window, so it keeps using the old data folder for now. Reload that window, or close every VS Code window, to switch. Existing data is not moved.',
      'AGA 现在是另一个 VS Code 窗口启动的，暂时还在用原来的数据文件夹。重新加载那个窗口，或者把 VS Code 的窗口都关掉再开，才会换过去。原来的数据不会搬过去。'));
    return;
  }
  const reload = t('Reload Window', '重新加载窗口');
  const pick = await vscode.window.showInformationMessage(t(
    'AGA uses the new data folder after it restarts. Existing data is not moved. Reloading this window restarts AGA and interrupts tasks that are running.',
    'AGA 重新启动后才用新的数据文件夹，原来的数据不会搬过去。重新加载这个窗口会重启 AGA，正在跑的任务会被打断。'), reload);
  if (pick === reload) await vscode.commands.executeCommand('workbench.action.reloadWindow');
}

/** 打开 VS Code 自己的设置里 AGA 的那几项，或者快捷键设置里 AGA 的命令 */
async function openHostSettings(what: unknown): Promise<void> {
  // 按插件筛：只列 AGA 的命令（搜 “AGA:” 会先列一堆模糊匹配上的 agent… 命令）
  if (what === 'keys') await vscode.commands.executeCommand('workbench.action.openGlobalKeybindings', `@ext:${ctx.extension.id}`);
  else if (what === 'data-folder') {
    // 这一项是“机器”级的：远程窗口（WSL / SSH）里它只列在设置的“远程”那一页，“用户”那一页搜不到
    if (vscode.env.remoteName) await vscode.commands.executeCommand('workbench.action.openRemoteSettings', { query: 'aga.dataFolder' });
    else await vscode.commands.executeCommand('workbench.action.openSettings', 'aga.dataFolder');
  }
  else if (what === 'settings') await vscode.commands.executeCommand('workbench.action.openSettings', `@ext:${ctx.extension.id}`);
}

/** 在编辑器里打开界面上点的文件 */
async function openFile(path: unknown, line: unknown): Promise<void> {
  if (typeof path !== 'string' || !isAbsolute(path)) return;
  const uri = vscode.Uri.file(path);
  const n = typeof line === 'number' && Number.isInteger(line) && line > 0 ? line - 1 : undefined;
  try {
    const doc = await vscode.workspace.openTextDocument(uri);
    await vscode.window.showTextDocument(doc, { preview: true, selection: n === undefined ? undefined : new vscode.Range(n, 0, n, 0) });
  } catch {
    // 不是文本（图片、PDF……）：交给 VS Code 按文件类型打开
    try { await vscode.commands.executeCommand('vscode.open', uri); } catch (e: any) {
      void vscode.window.showErrorMessage(t(`Can't open ${path}: ${e?.message ?? e}`, `打不开 ${path}：${e?.message ?? e}`));
    }
  }
}

const sidebarProvider: vscode.WebviewViewProvider = {
  resolveWebviewView(view) {
    const frame = new Frame(view.webview, 'sidebar');
    const mine = { frame, view };
    // 左右两个视图各解析一次；换边之后哪个显示着，消息就发给哪个
    const take = () => {
      sidebar = mine;
      for (const e of forSidebar) frame.post(e);
      forSidebar = [];
    };
    take();
    let seen = view.visible;
    const hid = () => { if (seen) sideHiddenAt = Date.now(); seen = false; };
    view.onDidDispose(() => { hid(); frame.dispose(); if (sidebar === mine) sidebar = null; });
    view.onDidChangeVisibility(() => {
      if (view.visible) { seen = true; take(); void frame.revive(); } else hid();
    });
    void frame.load(sidebarHash);
  },
};

// ---------- 侧边栏放哪一边 ----------
// 默认在右边栏（VS Code 叫 secondary side bar，Codex、Claude Code 的视图也在那里），设置 aga.sidebarLocation 可以改到左边。
// 清单里两边各声明了一个视图，when 条件按设置只显示一个；右边栏的声明从 VS Code 1.106 才有，旧版本只有左边的

const VIEW_LEFT = 'aga.chat';
const VIEW_RIGHT = 'aga.chatSecondary';

/** 这个编辑器认不认右边栏的声明（1.106 起）。Cursor 的版本号对不上 VS Code 的，当成不认 */
function rightSupported(): boolean {
  if (/cursor/i.test(vscode.env.appName ?? '')) return false;
  const [major = 0, minor = 0] = vscode.version.split('.').map(Number);
  return major > 1 || (major === 1 && minor >= 106);
}

/** 现在显示的是哪个视图（和清单里的 when 条件一致） */
const sideViewId = (): string =>
  rightSupported() && vscode.workspace.getConfiguration('aga').get<string>('sidebarLocation') !== 'left' ? VIEW_RIGHT : VIEW_LEFT;

/** 把侧边栏的 AGA 带到前面（那一边收着的话会打开） */
const focusSidebar = () => vscode.commands.executeCommand(`${sideViewId()}.focus`);
/** 让侧边栏的 AGA 露出来，但不把键盘焦点从编辑器里拿走 */
const revealSidebar = () => vscode.commands.executeCommand(`${sideViewId()}.focus`, { preserveFocus: true });

async function moveSidebar(to: 'left' | 'right'): Promise<void> {
  try {
    await vscode.workspace.getConfiguration('aga').update('sidebarLocation', to, vscode.ConfigurationTarget.Global);
    await focusSidebar();
  } catch (e) {
    void vscode.window.showErrorMessage(e instanceof Error ? e.message : String(e));
  }
}

/** 认得的登录命令：程序（按文件名；WSL 里 Claude 桌面版带的引擎是 ~/.claude/remote/ccd-cli/<版本>）和它的登录参数 */
const SIGN_IN_COMMANDS: { re: RegExp; args: string[] }[] = [
  { re: /(^|[\\/])agy(\.exe)?$/i, args: ['login'] },
  { re: /(^|[\\/])codex(\.exe)?$/i, args: ['login'] },
  { re: /(^|[\\/])claude(\.exe)?$|[\\/]\.claude[\\/]remote[\\/]ccd-cli[\\/][^\\/]+$/i, args: ['auth', 'login'] },
];

/**
 * 在 VS Code 的终端里运行 agent 的登录命令（Antigravity 要在终端里粘贴浏览器给的验证码）。
 * 只认 Antigravity、Codex、Claude Code 的登录命令（直接运行，或者经过 wsl.exe 到发行版里运行）：页面发来的别的命令不运行
 */
function signInTerminal(file: unknown, args: unknown): void {
  if (typeof file !== 'string' || !Array.isArray(args) || !args.every((a) => typeof a === 'string')) return;
  const list = args as string[];
  // 路径里可以有空格（用户名带空格）：终端直接运行这个程序，不经过 shell
  const login = (p: string, a: string[]) => !/[\x00-\x1f]/.test(p)
    && SIGN_IN_COMMANDS.some((c) => c.re.test(p) && a.length === c.args.length && c.args.every((x, i) => a[i] === x));
  // 只认服务生成的两种写法（server/agSignIn.ts 的 signInCommand、server/wsl.ts 的 wslCommand），逐项比较
  const direct = login(file, list);
  const viaWsl = /(^|[\\/])wsl(\.exe)?$/i.test(file) && list.length >= 11
    && list[0] === '-d' && list[2] === '--cd' && list[4] === '--exec' && list[5] === '/bin/bash' && list[6] === '-lc'
    && list[7] === 'exec "$@"' && list[8] === 'aga' && login(list[9], list.slice(10));
  if (!direct && !viaWsl) {
    log.appendLine(`[aga] refused to run a sign-in command that is not an agent sign-in: ${file}`);
    void vscode.window.showWarningMessage(t('AGA did not open the sign-in terminal: the command was not an agent sign-in. Copy the command shown in AGA and run it yourself.', 'AGA 没有打开登录终端：命令不是 agent 的登录命令。请复制 AGA 里显示的命令自己运行。'));
    return;
  }
  const term = vscode.window.createTerminal({ name: t('AGA sign-in', 'AGA 登录'), shellPath: file, shellArgs: list });
  term.show();
}

/** 让侧边栏做一件事（新任务、打开工作文件夹、导入历史会话）：先把侧边栏带到前面，还没打开过的话等它加载好再给 */
async function sidebarCommand(command: EmbedCommand): Promise<void> {
  await focusSidebar();
  const e: EmbedEvent = { type: 'aga:command', command };
  if (sidebar) sidebar.frame.post(e);
  else forSidebar.push(e);
}
const newTask = () => sidebarCommand('new-task');

/**
 * 选一个工作文件夹：用 VS Code 自己的文件夹对话框。远程窗口（WSL / SSH）里插件和服务都在远程那边，
 * 对话框浏览的也是那边，拿到的是那边的路径
 */
async function pickFolder(near: unknown): Promise<string | null> {
  // 起点：界面给的（外壳这边的写法）；用不了时从工作区第一个文件夹的上一级开始
  const first = vscode.workspace.workspaceFolders?.find((f) => f.uri.scheme === 'file')?.uri;
  const start = typeof near === 'string' && isAbsolute(near) ? vscode.Uri.file(near) : first ? vscode.Uri.joinPath(first, '..') : undefined;
  const r = await vscode.window.showOpenDialog({
    canSelectFolders: true, canSelectFiles: false, canSelectMany: false, defaultUri: start,
    openLabel: t('Add Folder', '添加文件夹'), title: t('Add a working folder', '添加工作文件夹'),
  });
  const u = r?.[0];
  if (!u) return null;
  // 远程窗口里点了“显示本地”选的本机文件夹：agent 在远程那边，用不到
  if (u.scheme !== 'file') {
    void vscode.window.showWarningMessage(t('AGA runs on the remote machine, so its agents can only use folders there. Pick a folder on that machine.', 'AGA 运行在远程那台机器上，agent 只能用那边的文件夹。请选那台机器上的文件夹。'));
    return null;
  }
  // 盘符统一成大写（和 projectFolder() 一样）
  return u.fsPath.replace(/^[a-z]:/, (d) => d.toUpperCase());
}

async function openInBrowser(): Promise<void> {
  try {
    // openExternal 自己会把远程窗口里的 localhost 地址转到本机，不用先转一次
    await vscode.env.openExternal(vscode.Uri.parse(await ensureServer()));
  } catch (e: any) {
    void vscode.window.showErrorMessage(e?.message ?? String(e));
  }
}

export function activate(context: vscode.ExtensionContext) {
  ctx = context;
  log = vscode.window.createOutputChannel('AGA');
  // 上次开着的任务：项目文件夹还是那个才回去（多文件夹的工作区换了第一个文件夹后，别把另一个项目的任务打开）
  const saved = context.workspaceState.get<{ hash?: unknown; project?: unknown }>(HASH_KEY);
  if (saved && typeof saved.hash === 'string' && EMBED_HASH_RE.test(saved.hash) && saved.project === (projectFolder() ?? '')) sidebarHash = saved.hash;
  // 旧版本没有右边栏的声明：告诉清单里的 when 条件，视图留在左边。
  // 这个键是“否定”的：插件启动前旧版本会在资源管理器里短暂出现一个收起的 AGA 区块，启动后就换到左边。
  // 不改成“肯定”的键（设了才显示右边）：那样 1.106 起每次打开窗口右边栏都要空着等插件启动
  if (!rightSupported()) void vscode.commands.executeCommand('setContext', 'aga.noSecondarySidebar', true);
  context.subscriptions.push(
    log,
    // 藏起来再显示时界面还在：不重新加载，对话的滚动位置、没发出去的字都留着
    // 两个视图（左边栏的、右边栏的）是同一个界面，按设置只显示其中一个
    vscode.window.registerWebviewViewProvider(VIEW_LEFT, sidebarProvider, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.window.registerWebviewViewProvider(VIEW_RIGHT, sidebarProvider, { webviewOptions: { retainContextWhenHidden: true } }),
    // 编辑器右上角的按钮、命令面板里的 “AGA: Open”
    vscode.commands.registerCommand('aga.open', () => focusSidebar()),
    vscode.commands.registerCommand('aga.moveRight', () => moveSidebar('right')),
    vscode.commands.registerCommand('aga.moveLeft', () => moveSidebar('left')),
    vscode.commands.registerCommand('aga.newTask', newTask),
    vscode.commands.registerCommand('aga.projectFolders', () => sidebarCommand('project-folders')),
    vscode.commands.registerCommand('aga.importHistory', () => sidebarCommand('import-history')),
    vscode.commands.registerCommand('aga.openFlows', () => openPage('#/flows')),
    vscode.commands.registerCommand('aga.openSettings', () => openPage('#/settings')),
    vscode.commands.registerCommand('aga.openUsage', () => openPage('#/usage')),
    vscode.commands.registerCommand('aga.openInBrowser', openInBrowser),
    vscode.commands.registerCommand('aga.showLog', () => log.show()),
    // 换主题不用这里发：VS Code 先发这个事件、后改 Webview 上的变量，这时发出去的亮暗会配上旧的颜色。
    // 由那一页的脚本看着变量变了再发（frameHtml）
    // 换了工作区文件夹：侧边栏跟着换项目
    // 第一个文件夹没变（只是加了、去了别的）就不动：重新加载会把正开着的对话和没发出去的字丢掉
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      if (!sidebar || projectFolder() === sidebarProject) return;
      sidebarHash = '';
      void ctx.workspaceState.update(HASH_KEY, undefined);
      void sidebar.frame.load();
    }),
    // 在设置里（或者别的窗口里）改了放哪一边：原来那边的视图被 VS Code 收走了，把新的那边打开，不然 AGA 就从这个窗口里消失了
    // 别的窗口（没焦点的）也会收到这次改动：只有原来开着 AGA 的才打开，原来收着的不去动它。
    // “原来开着”= 现在还看得见，或者刚刚才因为这次改动被收走（收走和这个事件谁先到不一定）
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('aga.dataFolder')) void dataFolderChanged();
      if (!e.affectsConfiguration('aga.sidebarLocation')) return;
      const wasOpen = !!sidebar?.view.visible || Date.now() - sideHiddenAt < 3000;
      if (vscode.window.state.focused || wasOpen) void revealSidebar();
      else setTimeout(() => { if (Date.now() - sideHiddenAt < 3000) void revealSidebar(); }, 1000);
    }),
  );
  // 装好后第一次：把 AGA 露出来一次。默认在右边栏，那一栏收着的话，装完什么都看不到
  const openedSaved = context.workspaceState.get<unknown>(OPENED_KEY);
  if (Array.isArray(openedSaved)) openedTasks = openedSaved.filter((x): x is string => typeof x === 'string' && /^[\w-]+$/.test(x)).slice(-200);
  if (!context.globalState.get('aga.revealed')) {
    void context.globalState.update('aga.revealed', true);
    void revealSidebar();
  }
  // 用着别的窗口的服务时，那个窗口一关服务就没了，而这边看着的视图不会收到任何事件：隔一会儿看一眼
  const watch = setInterval(() => {
    if (child) return;
    if (sidebar?.view.visible) void sidebar.frame.revive();
    if (page?.panel.visible) void page.frame.revive();
  }, 10_000);
  context.subscriptions.push({ dispose: () => clearInterval(watch) });
}

export function deactivate() {
  // IPC 一断，服务把数据写下去后自己退出（见 server-main.ts）
  const c = child;
  child = null;
  if (!c) return;
  clearShared(c.pid);
  if (c.connected) c.disconnect();
}
