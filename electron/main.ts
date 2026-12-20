// AGA 桌面应用主进程：在本进程里启动本地服务，再用窗口显示界面。
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, nativeTheme, net, powerSaveBlocker, session, shell } from 'electron';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
// 服务（app.ts）只在搬完数据之后动态加载：它一加载就读 state.json。这里只能静态引用类型和只用 Node 自带模块的 datahome.ts
import type { ServerHandle } from '../server/app.ts';
import { inUse, resolveDataHome, runChange, useDefaultFolder, type PendingChange } from '../server/datahome.ts';
import { isLocalUrl } from '../web/src/browserUrl.ts';

const ICON = join(__dirname, 'icon.png');
const MAC = process.platform === 'darwin';
// 右侧面板预览网页用的独立分区（和界面不共享 Cookie、存储）
const PREVIEW_PARTITION = 'persist:aga-preview';
// 没有 Chromium 沙箱时（Linux 上内核限制了用户命名空间，启动脚本加了 --no-sandbox）：
// 面板里只打开本机网页（开发服务器），外部网页交给系统浏览器，不在没有沙箱的进程里加载任意网页
const NO_SANDBOX = app.commandLine.hasSwitch('no-sandbox');
/** 没有沙箱时面板里不能打开的网址：不是本机的 http(s) 网页 */
const blockedInPreview = (url: string) => NO_SANDBOX && /^https?:\/\//i.test(url) && !isLocalUrl(url);
// 交给系统浏览器：每秒最多一次，防止网页不停地跳转、弹窗
let lastExternal = 0;
function openOutside(url: string) {
  const now = Date.now();
  if (now - lastExternal < 1000) return;
  lastExternal = now;
  shell.openExternal(url).catch(() => { /* 没有浏览器 */ });
}
let win: BrowserWindow | null = null;
let server: ServerHandle | null = null;

// 文字用灰度抗锯齿（和 Codex、macOS 一样平滑）：Windows / Linux 上 Chromium 默认用 ClearType 式的次像素抗锯齿，
// 笔画边缘带红蓝色边，中文小字显得糙。CSS 的 -webkit-font-smoothing 在这两个系统上不起作用，只能用启动开关
if (!MAC) app.commandLine.appendSwitch('disable-lcd-text');

// 只允许开一个 AGA：再次启动时把已有窗口带到前面
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.focus();
  });
  app.whenReady().then(start);
}

// 标题栏颜色跟随界面主题
// 主题（web/src/themes.ts）自己的标题栏颜色；没列的主题用默认
const TITLEBAR: Record<string, { dark: [string, string]; light: [string, string] }> = {
  riso: { dark: ['#0a1b55', '#e2f1ec'], light: ['#d9ece6', '#0a1a4a'] },
};
const overlay = (dark: boolean, style?: unknown) => {
  const c = typeof style === 'string' && Object.hasOwn(TITLEBAR, style) ? TITLEBAR[style][dark ? 'dark' : 'light'] : null;
  return {
    color: c ? c[0] : dark ? '#111418' : '#fbfbfc',
    symbolColor: c ? c[1] : dark ? '#e8ebef' : '#15181d',
    height: 44,
  };
};

async function start() {
  // 任务栏分组和通知用的应用 ID：只有 Windows 需要（Linux 用 package.json 的 desktopName）
  if (process.platform === 'win32') app.setAppUserModelId('AGA');
  // macOS 需要应用菜单，Cmd+C / Cmd+V / Cmd+Q 等快捷键才能用
  if (MAC) {
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      { role: 'appMenu' }, { role: 'editMenu' },
      // 缩放交给界面处理（它记住比例，下次打开还是这个大小）
      { label: 'View', submenu: [{ role: 'reload' }, { role: 'toggleDevTools' }, { type: 'separator' },
        { label: 'Actual Size', accelerator: 'CmdOrCtrl+0', click: () => win?.webContents.send('aga:zoom', 0) },
        { label: 'Zoom In', accelerator: 'CmdOrCtrl+=', click: () => win?.webContents.send('aga:zoom', 1) },
        { label: 'Zoom In', accelerator: 'CmdOrCtrl+Plus', visible: false, click: () => win?.webContents.send('aga:zoom', 1) },
        { label: 'Zoom Out', accelerator: 'CmdOrCtrl+-', click: () => win?.webContents.send('aga:zoom', -1) },
        { type: 'separator' }, { role: 'togglefullscreen' }] },
      { role: 'windowMenu' },
    ]));
  }
  // Windows 打包版：node-pty 从 app.asar.unpacked 加载。它的 conout Worker 和 fork 出去的脚本要真实的目录，
  // 而 node-pty 只会把 node_modules.asar 换成 .unpacked，不认 app.asar。
  // macOS 不设：spawn-helper 的路径 node-pty 自己会把 app.asar 换成 app.asar.unpacked，已经是 unpacked 时会换错
  if (app.isPackaged && process.platform === 'win32') process.env.AGA_NODE_PTY_PATH = join(process.resourcesPath, 'app.asar.unpacked', 'node_modules', 'node-pty');
  // 设置里改过数据位置：先搬数据（或改用那里），找不到数据位置时问用户；用户选了退出就不启动
  if (!(await prepareData())) { app.quit(); return; }
  const { startServer } = await import('../server/app.ts');
  // 尽量每次用同一个端口：界面的 localStorage 按网址（含端口）分开存，端口一变面板标签、最近打开这些就清空了
  // 检查更新用 Electron 的 net.fetch：走系统代理（和浏览器一样连得上 GitHub）
  server = await startServer({ port: 0, preferPort: lastPort(), webDir: join(__dirname, 'web'), desktop: true, relaunch, appDir: appFolder(), fetch: net.fetch as typeof fetch });
  saveLastPort(Number(new URL(server.url).port));
  // 预览网页只给复制到剪贴板和全屏，其他权限（摄像头、通知、定位……）一律不给
  const preview = session.fromPartition(PREVIEW_PARTITION);
  const allowed = new Set(['clipboard-sanitized-write', 'fullscreen']);
  preview.setPermissionRequestHandler((_wc, perm, cb) => cb(allowed.has(perm)));
  preview.setPermissionCheckHandler((_wc, perm) => allowed.has(perm));
  // 没有沙箱时兜底：任何方式（地址栏、后退前进、重定向、子框架）要加载的外部网页一律拦下；本机网页引用的脚本、图片不拦
  if (NO_SANDBOX) {
    preview.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (d, cb) => {
      cb({ cancel: (d.resourceType === 'mainFrame' || d.resourceType === 'subFrame') && blockedInPreview(d.url) });
    });
  }

  win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    title: 'AGA',
    ...(MAC ? {} : { icon: ICON }),
    show: false,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#0d0f12' : '#f5f6f8',
    // Windows：隐藏标题栏，右上角留系统按钮；macOS：红绿灯嵌在左上角
    ...(MAC
      ? { titleBarStyle: 'hiddenInset' as const, trafficLightPosition: { x: 16, y: 15 } }
      : { titleBarStyle: 'hidden' as const, titleBarOverlay: overlay(nativeTheme.shouldUseDarkColors) }),
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      // 预览面板用 <webview> 显示网页（不在主窗口里直接加载外部网页）
      webviewTag: true,
      // 右侧面板预览 PDF 用 Chromium 自带的阅读器
      plugins: true,
      // 告诉界面沙箱关着（preload 读 process.argv）：面板里的外部网页改在系统浏览器打开
      additionalArguments: NO_SANDBOX ? ['--aga-no-sandbox'] : [],
    },
  });
  if (!MAC) win.removeMenu();
  // 主窗口有了再关进度窗口（先关的话没有窗口了，会触发 window-all-closed 退出）
  closeProgress();
  // 全屏时 macOS 的红绿灯会隐藏：告诉界面，左上角不用再给它们留位置
  const sendFullscreen = () => win?.webContents.send('aga:fullscreen', win.isFullScreen());
  win.on('enter-full-screen', sendFullscreen);
  win.on('leave-full-screen', sendFullscreen);
  win.webContents.on('did-finish-load', sendFullscreen);
  win.once('ready-to-show', () => win?.show());
  // 还有任务或终端在跑时关窗口 / 退出：先问一下（停掉的 agent 不会接着做，终端里的程序也会结束）
  win.on('close', (e) => {
    if (quitConfirmed || !server) return;
    const st = server.settings();
    const n = st.confirmQuitRunning === false ? 0 : server.runningTasks();
    const t = st.terminalConfirmClose === false ? 0 : server.liveTerminals();
    if (!n && !t) return;
    e.preventDefault();
    if (!asking) askQuit(n, t);
  });
  // 有任务在跑时不让系统休眠（只阻止挂起，屏幕照常关）
  server.onState(updateKeepAwake);

  // 新窗口和外部链接一律交给系统浏览器
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!sameOrigin(url)) { e.preventDefault(); if (/^https?:\/\//.test(url)) shell.openExternal(url); }
  });
  // <webview> 只用于预览，不给它 Node 权限；只能打开 http(s) 网页，固定用预览分区
  win.webContents.on('will-attach-webview', (e, prefs, params) => {
    delete (prefs as any).preload;
    delete (prefs as any).preloadURL;
    prefs.nodeIntegration = false;
    prefs.contextIsolation = true;
    if (!/^https?:\/\//i.test(params.src ?? '')) { e.preventDefault(); return; }
    if (blockedInPreview(params.src)) { e.preventDefault(); openOutside(params.src); return; }
    // 分区要改在 prefs 上（改 params 没用：这时网页的设置已经按 params 生成好了）
    prefs.partition = PREVIEW_PARTITION;
    prefs.sandbox = true;
    prefs.webSecurity = true;
  });

  await win.loadURL(server.url);
}

/** 是不是界面自己的地址：比较 origin（前缀比较会被 http://localhost:端口@别的网站 绕过） */
function sameOrigin(url: string | undefined): boolean {
  if (!url || !server) return false;
  try { return new URL(url).origin === new URL(server.url).origin; } catch { return false; }
}

/** IPC 只接受主窗口里界面自己发来的（别的网页、webview 发来的一律不理） */
function fromUi(e: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent): boolean {
  return !!win && e.sender === win.webContents && sameOrigin(e.senderFrame?.url);
}

// ---------- 数据位置（启动时搬数据、找不到时问用户） ----------
/** 界面语言：服务还没加载，直接看一眼那个文件夹里 state.json 的设置；没有时按系统语言 */
function peekZh(dir: string | undefined): boolean {
  if (dir) {
    try {
      const l = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'))?.settings?.lang;
      if (l === 'en') return false;
      if (l === 'zh') return true;
    } catch { /* 没有、读不了 */ }
  }
  return app.getLocale().toLowerCase().startsWith('zh');
}

let progressWin: BrowserWindow | null = null;
let progressText = '';

function setProgress(text: string) {
  if (text === progressText) return;
  progressText = text;
  progressWin?.webContents.executeJavaScript(`document.getElementById('t').textContent = ${JSON.stringify(text)}`).catch(() => {});
}

/** 一行字的小窗口：搬数据超过 400 毫秒才出来 */
function showProgress(text: string) {
  const dark = nativeTheme.shouldUseDarkColors;
  const esc = text.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]!));
  const html = `<!doctype html><meta charset="utf-8"><title>AGA</title><body style="margin:0;height:100vh;display:flex;align-items:center;justify-content:center;`
    + `font:14px system-ui,-apple-system,'Segoe UI',sans-serif;background:${dark ? '#111418' : '#fbfbfc'};color:${dark ? '#e8ebef' : '#15181d'};-webkit-user-select:none">`
    + `<div id="t">${esc}</div></body>`;
  progressText = text;
  progressWin = new BrowserWindow({
    width: 360, height: 120, frame: false, resizable: false, maximizable: false, minimizable: false, fullscreenable: false, title: 'AGA',
    ...(MAC ? {} : { icon: ICON }), backgroundColor: dark ? '#111418' : '#fbfbfc',
    webPreferences: { sandbox: true, contextIsolation: true },
  });
  progressWin.on('closed', () => { progressWin = null; });
  void progressWin.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
}

function closeProgress() {
  progressWin?.destroy();
  progressWin = null;
}

/**
 * 启动前处理数据位置：location.json 里记着更改就先做（搬数据 / 改用那里；失败时留在原来的位置，原因记在 lastError，界面会说）；
 * 记着的位置找不到（盘没连上）时问：重试 / 用默认位置 / 退出。返回 false = 用户选了退出
 */
async function prepareData(): Promise<boolean> {
  for (;;) {
    const change: PendingChange | undefined = resolveDataHome().pointer?.change;
    if (!change) break;
    const zh = peekZh(change.from);
    const text = (f: number) => (zh ? `正在搬 AGA 的数据… ${Math.floor(f * 100)}%` : `Moving AGA data… ${Math.floor(f * 100)}%`);
    let fraction = 0;
    const timer = setTimeout(() => showProgress(text(fraction)), 400);
    let r: Awaited<ReturnType<typeof runChange>> | null = null;
    // 出错都在 runChange 里处理掉了（回滚、记 lastError）；这里再兜一层，免得窗口永远出不来
    try { r = await runChange({ onProgress: (f) => { fraction = f; setProgress(text(f)); } }); }
    catch (e) { console.error('[aga] data folder change failed:', (e as Error)?.message ?? e); }
    clearTimeout(timer);
    setProgress(zh ? '正在启动…' : 'Starting…');
    if (r?.status !== 'locked') break;
    // 另一个 AGA（比如命令行版）正在搬：等它搬完
    const opts: Electron.MessageBoxOptions = {
      type: 'info', buttons: zh ? ['重试', '退出'] : ['Retry', 'Quit'], defaultId: 0, cancelId: 1, noLink: true,
      message: zh ? '另一个 AGA 正在搬数据' : 'Another AGA is moving the data',
      detail: zh ? '等它搬完再打开。' : 'Open AGA again once it has finished.',
    };
    const a = progressWin ? await dialog.showMessageBox(progressWin, opts) : await dialog.showMessageBox(opts);
    if (a.response !== 0) return false;
  }
  for (;;) {
    const h = resolveDataHome();
    if (!h.missing) {
      // 别的 AGA（VS Code 里的 AGA、npm start）正在用这个文件夹：两边各自保存整个 state.json，会互相覆盖
      if (!inUse(h.dir)) return true;
      const zh = peekZh(undefined);
      const opts: Electron.MessageBoxOptions = {
        type: 'warning', buttons: zh ? ['重试', '退出'] : ['Retry', 'Quit'], defaultId: 0, cancelId: 1, noLink: true,
        message: zh ? '另一个 AGA 正在用这个数据位置' : 'Another AGA is using this data folder',
        detail: zh
          ? `VS Code 里的 AGA（或 npm start）正在用 ${h.dir}。两个同时开会互相覆盖任务和设置。先关掉它再重试。`
          : `AGA in VS Code (or npm start) is using ${h.dir}. Running both at once would overwrite each other's tasks and settings. Close it, then Retry.`,
      };
      const r = progressWin ? await dialog.showMessageBox(progressWin, opts) : await dialog.showMessageBox(opts);
      if (r.response !== 0) return false;
      continue;
    }
    const zh = peekZh(undefined);
    const where = h.why === 'broken' ? h.lost : h.dir;
    // 用默认位置会打开一个空的 AGA：说清楚原来的任务还在、怎么换回去
    const back = zh
      ? `用默认位置会打开一个空的 AGA。原来的任务还在${where ? ` ${where}` : '原处'}，之后可以在 设置 › 通用 › 数据位置 换回去。`
      : `The default folder starts empty. Your tasks stay${where ? ` in ${where}` : ' where they were'}; you can switch back later in Settings › General › Data folder.`;
    const head = h.why === 'unsafe'
      ? { message: zh ? `没有打开数据位置 ${h.dir}` : `AGA didn't open the data folder ${h.dir}`,
        detail: zh ? '它被换成了链接，或者其他用户也能改它。为了安全，先不用它。' : 'It was replaced by a link, or other users can change it, so AGA left it alone.' }
      : h.why === 'broken'
        ? { message: zh ? '记着数据位置的文件坏了' : 'The file that remembers the data folder is damaged',
          detail: zh ? `${h.defaultDir} 里的 location.json 读不了。` : `location.json in ${h.defaultDir} can't be read.` }
        : { message: zh ? `找不到数据位置 ${h.dir}` : `Can't find the data folder ${h.dir}`,
          detail: zh ? '可能是那个盘还没连上。' : 'The drive may not be connected.' };
    const opts: Electron.MessageBoxOptions = {
      type: 'warning',
      buttons: zh ? ['重试', '用默认位置', '退出'] : ['Retry', 'Use default folder', 'Quit'],
      defaultId: 0,
      cancelId: 2,
      noLink: true,
      message: head.message,
      detail: `${head.detail}\n\n${back}`,
    };
    const r = progressWin ? await dialog.showMessageBox(progressWin, opts) : await dialog.showMessageBox(opts);
    if (r.response === 1) useDefaultFolder(undefined, h.why);
    else if (r.response !== 0) return false;
  }
}

/** 改了数据位置之后重启（启动时搬）：用户刚在对话框里确认过，不再问“有终端在运行” */
function relaunch() {
  quitConfirmed = true;
  // AppImage：process.execPath 是挂载出来的临时目录里的程序，要重新运行 AppImage 文件本身
  app.relaunch(process.env.APPIMAGE ? { execPath: process.env.APPIMAGE } : undefined);
  app.quit();
}

/** 打包的应用所在的文件夹（数据不能放进去：安装、更新时会被换掉）；macOS 是 .app 包 */
/** 上次用的端口，存在 Electron 自己的用户数据文件夹里（localStorage 也在那里，和数据位置无关） */
const portFile = () => join(app.getPath('userData'), 'last-port.json');
function lastPort(): number | undefined {
  try {
    const n = JSON.parse(readFileSync(portFile(), 'utf8'))?.port;
    return Number.isInteger(n) && n >= 1024 && n <= 65535 ? n : undefined;
  } catch { return undefined; }
}
function saveLastPort(port: number) {
  if (!Number.isInteger(port) || port === lastPort()) return;
  try { writeFileSync(portFile(), JSON.stringify({ port })); } catch { /* 写不进去：下次换个端口，只是界面记住的东西清空 */ }
}

function appFolder(): string | undefined {
  if (!app.isPackaged) return undefined;
  const exe = process.execPath;
  if (MAC) { const i = exe.indexOf('.app/'); if (i > 0) return exe.slice(0, i + 4); }
  return dirname(exe);
}

// ---------- 退出确认 ----------
let quitConfirmed = false;
let asking = false;

/** 退出确认的文字：n 个任务、t 个终端在运行 */
function quitText(zh: boolean, n: number, t: number): { message: string; detail: string } {
  const tasks = zh ? (n > 1 ? `${n} 个任务` : '1 个任务') : (n > 1 ? `${n} tasks` : '1 task');
  const terms = zh ? (t > 1 ? `${t} 个终端` : '1 个终端') : (t > 1 ? `${t} terminals` : '1 terminal');
  if (n && t) {
    return zh
      ? { message: `有 ${tasks}和 ${terms}正在运行`, detail: '退出会停止正在运行的 agent，并结束终端里的程序。' }
      : { message: `${tasks} and ${terms} are still running`, detail: 'Quitting stops the running agents and ends the programs in the terminals.' };
  }
  if (t) {
    return zh
      ? { message: t > 1 ? `有 ${terms}正在运行程序` : '有终端正在运行程序', detail: '退出会结束终端里的程序。' }
      : { message: t > 1 ? `${terms} are still running` : 'A terminal is still running', detail: 'Quitting ends the programs in the terminals.' };
  }
  return zh
    ? { message: n > 1 ? `有 ${n} 个任务正在运行` : '有任务正在运行', detail: '退出会停止正在运行的 agent。' }
    : { message: n > 1 ? `${n} tasks are still running` : 'A task is still running', detail: 'Quitting stops the running agents.' };
}

async function askQuit(n: number, t = 0) {
  if (!win || !server) return;
  asking = true;
  const zh = server.settings().lang !== 'en';
  try {
    const r = await dialog.showMessageBox(win, {
      type: 'warning',
      buttons: zh ? ['退出', '取消'] : ['Quit', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
      ...quitText(zh, n, t),
      checkboxLabel: zh ? '不再询问' : "Don't ask again",
    });
    if (r.response !== 0) return;
    if (r.checkboxChecked) {
      // 只关掉这次问到的那一项
      server.updateSettings({ ...(n ? { confirmQuitRunning: false } : {}), ...(t ? { terminalConfirmClose: false } : {}) });
      // 设置是延后写盘的，马上退出会丢：先写下去
      server.flush();
    }
    quitConfirmed = true;
    // macOS 上关窗口不一定退出：直接退出应用（app.quit 不走 window-all-closed，由 will-quit 停掉 agent 和终端）
    app.quit();
  } finally {
    asking = false;
  }
}

// ---------- 防止休眠 ----------
let blocker: number | null = null;

function updateKeepAwake() {
  if (!server) return;
  const want = server.runningTasks() > 0 && server.settings().keepAwake !== false;
  if (want && blocker === null) blocker = powerSaveBlocker.start('prevent-app-suspension');
  else if (!want && blocker !== null) {
    if (powerSaveBlocker.isStarted(blocker)) powerSaveBlocker.stop(blocker);
    blocker = null;
  }
}

// ---------- 任务栏 / Dock 数字 ----------
// Windows 的任务栏图标不能显示数字：在图标右下角叠一个小红点
let redDot: Electron.NativeImage | null = null;

/** 画一个带白边的红点（BGRA、预乘透明度），size 是像素边长 */
function dotBitmap(size: number): Buffer {
  const buf = Buffer.alloc(size * size * 4);
  const c = (size - 1) / 2;
  const outer = size / 2;
  const inner = outer - size / 16 - 0.5;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const d = Math.hypot(x - c, y - c);
      const a = Math.max(0, Math.min(1, outer - d));
      const red = Math.max(0, Math.min(1, inner - d));
      // 里面红色（#E5484D），边上一圈白色
      const r = 0xe5 * red + 0xff * (1 - red);
      const g = 0x48 * red + 0xff * (1 - red);
      const b = 0x4d * red + 0xff * (1 - red);
      const i = (y * size + x) * 4;
      buf[i] = Math.round(b * a);
      buf[i + 1] = Math.round(g * a);
      buf[i + 2] = Math.round(r * a);
      buf[i + 3] = Math.round(255 * a);
    }
  }
  return buf;
}

function badgeImage(): Electron.NativeImage {
  if (redDot) return redDot;
  const img = nativeImage.createFromBitmap(dotBitmap(16), { width: 16, height: 16, scaleFactor: 1 });
  img.addRepresentation({ scaleFactor: 2, width: 32, height: 32, buffer: dotBitmap(32) });
  redDot = img;
  return img;
}

let lastBadge = 0;
ipcMain.on('aga:badge', (e, count: unknown) => {
  if (!fromUi(e)) return;
  const n = typeof count === 'number' && Number.isFinite(count) ? Math.max(0, Math.min(9999, Math.floor(count))) : 0;
  if (n === lastBadge) return;
  lastBadge = n;
  try {
    if (process.platform === 'win32') {
      const zh = server?.settings().lang !== 'en';
      win?.setOverlayIcon(n ? badgeImage() : null, n ? (zh ? `${n} 个任务在等你回答` : `${n} waiting for you`) : '');
    } else app.setBadgeCount(n);
  } catch { /* 不支持时忽略 */ }
});

ipcMain.handle('aga:clear-preview', async (e) => {
  if (!fromUi(e)) return;
  const s = session.fromPartition(PREVIEW_PARTITION);
  await s.clearStorageData();
  await s.clearCache();
});

// 面板里的预览网页（<webview>）
const LOCAL_HOST = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\]|::1)$/i;
const isLocal = (url: string) => { try { return LOCAL_HOST.test(new URL(url).hostname); } catch { return false; } };

app.on('web-contents-created', (_e, wc) => {
  if (wc.getType() !== 'webview') return;
  const host = () => wc.hostWebContents ?? win?.webContents;
  // 新窗口不在这里开：交给界面开成面板里的新标签。每秒最多一个，防止网页不停地弹窗
  let lastOpen = 0;
  wc.setWindowOpenHandler(({ url }) => {
    const now = Date.now();
    if (blockedInPreview(url)) openOutside(url);
    else if (/^https?:\/\//i.test(url) && now - lastOpen >= 1000) { lastOpen = now; host()?.send('aga:open-url', url); }
    return { action: 'deny' };
  });
  // 只在 http(s) 之间跳转；没有沙箱时点到外部网页的链接交给系统浏览器
  wc.on('will-navigate', (e, url) => {
    if (!/^(https?:|about:blank)/i.test(url)) e.preventDefault();
    else if (blockedInPreview(url)) { e.preventDefault(); openOutside(url); }
  });
  if (NO_SANDBOX) {
    // 重定向到外部网页、子框架（iframe）里的外部网页也不加载
    wc.on('will-redirect', (e) => {
      if (blockedInPreview(e.url)) { e.preventDefault(); if (e.isMainFrame) openOutside(e.url); }
    });
    wc.on('will-frame-navigate', (e) => { if (!e.isMainFrame && blockedInPreview(e.url)) e.preventDefault(); });
  }
  // 焦点在网页里时 Ctrl/Cmd+L 也能跳到地址栏
  wc.on('before-input-event', (e, input) => {
    if (input.type === 'keyDown' && (input.control || input.meta) && !input.alt && !input.shift && input.key.toLowerCase() === 'l') {
      e.preventDefault();
      host()?.send('aga:focus-address');
    }
  });
});

// 证书有问题：只放过本机的开发服务器（自签证书），其他一律拒绝
app.on('certificate-error', (e, wc, url, _err, _cert, cb) => {
  if (wc.getType() === 'webview' && wc.session === session.fromPartition(PREVIEW_PARTITION) && isLocal(url)) {
    e.preventDefault();
    cb(true);
  } else cb(false);
});

ipcMain.handle('aga:pick-folder', async (e, start?: unknown) => {
  if (!win || !fromUi(e)) return null;
  // 从“放在”里填的位置开始（例如 \\wsl.localhost\Ubuntu\home\me）：系统对话框的侧栏里不一定有 WSL
  const defaultPath = typeof start === 'string' && start.trim() && existsSync(start.trim()) ? start.trim() : undefined;
  const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'], ...(defaultPath ? { defaultPath } : {}) });
  return r.canceled ? null : r.filePaths[0] ?? null;
});

ipcMain.on('aga:theme', (_e, theme: 'dark' | 'light', style?: unknown) => {
  if (MAC) return;
  try { win?.setTitleBarOverlay(overlay(theme === 'dark', style)); } catch { /* 不支持时忽略 */ }
});

// 终端令牌只经 IPC 给主窗口里的界面（不走 HTTP）
ipcMain.handle('aga:term-token', (e) => (fromUi(e) && server ? server.terminalToken : null));

ipcMain.handle('aga:open-path', (e, p: string) => (fromUi(e) ? shell.openPath(p) : ''));
ipcMain.handle('aga:show-in-folder', (e, p: string) => { if (fromUi(e)) shell.showItemInFolder(p); });

app.on('window-all-closed', () => {
  server?.close();
  app.quit();
});

// app.quit() 和 macOS 的 Cmd+Q 不走 window-all-closed：在这里停掉 agent、结束终端，并把最后的状态写下去
app.on('will-quit', () => { server?.close(); });
