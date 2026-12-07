// AGA 桌面应用主进程：在本进程里启动本地服务，再用窗口显示界面。
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, nativeTheme, powerSaveBlocker, session, shell } from 'electron';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { startServer, type ServerHandle } from '../server/app.ts';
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
const overlay = (dark: boolean) => ({
  color: dark ? '#111418' : '#fbfbfc',
  symbolColor: dark ? '#e8ebef' : '#15181d',
  height: 44,
});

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
  server = await startServer({ port: 0, webDir: join(__dirname, 'web'), desktop: true });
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

ipcMain.on('aga:theme', (_e, theme: 'dark' | 'light') => {
  if (MAC) return;
  try { win?.setTitleBarOverlay(overlay(theme === 'dark')); } catch { /* 不支持时忽略 */ }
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
