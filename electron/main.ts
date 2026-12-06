// AGA 桌面应用主进程：在本进程里启动本地服务，再用窗口显示界面。
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeTheme, session, shell } from 'electron';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { startServer } from '../server/app.ts';

const ICON = join(__dirname, 'icon.png');
const MAC = process.platform === 'darwin';
// 右侧面板预览网页用的独立分区（和界面不共享 Cookie、存储）
const PREVIEW_PARTITION = 'persist:aga-preview';
let win: BrowserWindow | null = null;
let server: { url: string; close: () => void } | null = null;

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
  if (!MAC) app.setAppUserModelId('AGA');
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
  server = await startServer({ port: 0, webDir: join(__dirname, 'web') });
  // 预览网页只给复制到剪贴板和全屏，其他权限（摄像头、通知、定位……）一律不给
  const preview = session.fromPartition(PREVIEW_PARTITION);
  const allowed = new Set(['clipboard-sanitized-write', 'fullscreen']);
  preview.setPermissionRequestHandler((_wc, perm, cb) => cb(allowed.has(perm)));
  preview.setPermissionCheckHandler((_wc, perm) => allowed.has(perm));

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
    },
  });
  if (!MAC) win.removeMenu();
  // 全屏时 macOS 的红绿灯会隐藏：告诉界面，左上角不用再给它们留位置
  const sendFullscreen = () => win?.webContents.send('aga:fullscreen', win.isFullScreen());
  win.on('enter-full-screen', sendFullscreen);
  win.on('leave-full-screen', sendFullscreen);
  win.webContents.on('did-finish-load', sendFullscreen);
  win.once('ready-to-show', () => win?.show());

  // 新窗口和外部链接一律交给系统浏览器
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith(server!.url)) { e.preventDefault(); if (/^https?:\/\//.test(url)) shell.openExternal(url); }
  });
  // <webview> 只用于预览，不给它 Node 权限；只能打开 http(s) 网页，固定用预览分区
  win.webContents.on('will-attach-webview', (e, prefs, params) => {
    delete (prefs as any).preload;
    delete (prefs as any).preloadURL;
    prefs.nodeIntegration = false;
    prefs.contextIsolation = true;
    if (!/^https?:\/\//i.test(params.src ?? '')) { e.preventDefault(); return; }
    // 分区要改在 prefs 上（改 params 没用：这时网页的设置已经按 params 生成好了）
    prefs.partition = PREVIEW_PARTITION;
    prefs.sandbox = true;
    prefs.webSecurity = true;
  });

  await win.loadURL(server.url);
}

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
    if (/^https?:\/\//i.test(url) && now - lastOpen >= 1000) { lastOpen = now; host()?.send('aga:open-url', url); }
    return { action: 'deny' };
  });
  // 只在 http(s) 之间跳转
  wc.on('will-navigate', (e, url) => { if (!/^(https?:|about:blank)/i.test(url)) e.preventDefault(); });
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

ipcMain.handle('aga:pick-folder', async (_e, start?: unknown) => {
  if (!win) return null;
  // 从“放在”里填的位置开始（例如 \\wsl.localhost\Ubuntu\home\me）：系统对话框的侧栏里不一定有 WSL
  const defaultPath = typeof start === 'string' && start.trim() && existsSync(start.trim()) ? start.trim() : undefined;
  const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'], ...(defaultPath ? { defaultPath } : {}) });
  return r.canceled ? null : r.filePaths[0] ?? null;
});

ipcMain.on('aga:theme', (_e, theme: 'dark' | 'light') => {
  if (MAC) return;
  try { win?.setTitleBarOverlay(overlay(theme === 'dark')); } catch { /* 不支持时忽略 */ }
});

ipcMain.handle('aga:open-path', (_e, p: string) => shell.openPath(p));
ipcMain.handle('aga:show-in-folder', (_e, p: string) => shell.showItemInFolder(p));

app.on('window-all-closed', () => {
  server?.close();
  app.quit();
});
