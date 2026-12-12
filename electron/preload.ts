// 给界面用的少量桌面能力；在浏览器里运行时这些都不存在，界面会退回到网页做法
import { contextBridge, ipcRenderer, webFrame } from 'electron';

contextBridge.exposeInMainWorld('aga', {
  desktop: true,
  platform: process.platform,
  // 没有 Chromium 沙箱（Linux 上用 --no-sandbox 启动）：面板里只开本机网页，外部网页在系统浏览器打开
  noSandbox: process.argv.includes('--aga-no-sandbox'),
  pickFolder: (start?: string): Promise<string | null> => ipcRenderer.invoke('aga:pick-folder', start),
  setTheme: (theme: 'dark' | 'light', style?: string) => ipcRenderer.send('aga:theme', theme, style),
  openPath: (p: string): Promise<string> => ipcRenderer.invoke('aga:open-path', p),
  showInFolder: (p: string): Promise<void> => ipcRenderer.invoke('aga:show-in-folder', p),
  onFullscreen: (cb: (on: boolean) => void) => { ipcRenderer.on('aga:fullscreen', (_e, on: boolean) => cb(on)); },
  // 缩放：界面记住比例，启动时设回来（Chromium 按网址记的缩放在每次换端口后就丢了）
  setZoom: (factor: number) => webFrame.setZoomFactor(factor),
  onZoom: (cb: (dir: number) => void) => { ipcRenderer.on('aga:zoom', (_e, dir: number) => cb(dir)); },
  // 面板网页里要开新窗口的链接：交给界面开成新的网页标签；返回取消订阅
  onOpenUrl: (cb: (url: string) => void) => {
    const f = (_e: unknown, url: string) => cb(url);
    ipcRenderer.on('aga:open-url', f);
    return () => { ipcRenderer.off('aga:open-url', f); };
  },
  // 任务栏 / Dock 上等用户回答的任务数；0 = 清掉
  setBadge: (count: number) => ipcRenderer.send('aga:badge', count),
  // 清掉面板网页的 Cookie、存储和缓存
  clearPreviewData: (): Promise<void> => ipcRenderer.invoke('aga:clear-preview'),
  // 终端的令牌（连终端的 WebSocket、调终端接口用）
  terminalToken: (): Promise<string | null> => ipcRenderer.invoke('aga:term-token'),
  // 焦点在面板网页里时按 Ctrl/Cmd+L：跳到地址栏
  onFocusAddress: (cb: () => void) => {
    const f = () => cb();
    ipcRenderer.on('aga:focus-address', f);
    return () => { ipcRenderer.off('aga:focus-address', f); };
  },
});
