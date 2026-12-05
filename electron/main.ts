// AGA 桌面应用主进程：在本进程里启动本地服务，再用窗口显示界面。
import { app, BrowserWindow, dialog, ipcMain, nativeTheme, shell } from 'electron';
import { join } from 'node:path';
import { startServer } from '../server/app.ts';

const ICON = join(__dirname, 'icon.png');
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
  app.setAppUserModelId('AGA');
  server = await startServer({ port: 0, webDir: join(__dirname, 'web') });

  win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    title: 'AGA',
    icon: ICON,
    show: false,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#0d0f12' : '#f5f6f8',
    titleBarStyle: 'hidden',
    titleBarOverlay: overlay(nativeTheme.shouldUseDarkColors),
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
  win.removeMenu();
  win.once('ready-to-show', () => win?.show());

  // 新窗口和外部链接一律交给系统浏览器
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith(server!.url)) { e.preventDefault(); if (/^https?:\/\//.test(url)) shell.openExternal(url); }
  });
  // <webview> 只用于预览，不给它 Node 权限
  win.webContents.on('will-attach-webview', (_e, prefs) => {
    delete (prefs as any).preload;
    prefs.nodeIntegration = false;
    prefs.contextIsolation = true;
  });

  await win.loadURL(server.url);
}

ipcMain.handle('aga:pick-folder', async () => {
  if (!win) return null;
  const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'] });
  return r.canceled ? null : r.filePaths[0] ?? null;
});

ipcMain.on('aga:theme', (_e, theme: 'dark' | 'light') => {
  try { win?.setTitleBarOverlay(overlay(theme === 'dark')); } catch { /* 不支持时忽略 */ }
});

ipcMain.handle('aga:open-path', (_e, p: string) => shell.openPath(p));
ipcMain.handle('aga:show-in-folder', (_e, p: string) => shell.showItemInFolder(p));

app.on('window-all-closed', () => {
  server?.close();
  app.quit();
});
