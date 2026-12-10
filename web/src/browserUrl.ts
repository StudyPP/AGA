// 右侧面板里网页标签用到的网址小工具（不依赖界面，测试里直接用）。

/** 输入的东西像不像网址：带 http(s)://、localhost、IP、或者 xx.yy 这样的域名，且不含空格 */
export const looksLikeUrl = (s: string) => {
  const v = s.trim();
  return !!v && !/\s/.test(v)
    && /^(https?:\/\/|localhost(:\d+)?([/?#]|$)|\[::1\](:\d+)?([/?#]|$)|\d{1,3}(\.\d{1,3}){3}(:\d+)?([/?#]|$)|[\w-]+(\.[\w-]+)+(:\d+)?([/?#]|$))/i.test(v);
};

/**
 * 一定是网址的输入：带 http(s)://、localhost、IP、或者写了端口（xx.yy:8080）。
 * 只是 xx.yy 的（README.md、example.com）不算——这种也可能是文件名。
 */
export const strongUrl = (s: string) => {
  const v = s.trim();
  // localhost / IP 后面必须是端口、路径或结尾：localhost.pem、127.0.0.1.log 是文件名
  return looksLikeUrl(v) && (/^(https?:\/\/|(localhost|\[::1\]|\d{1,3}(\.\d{1,3}){3})(:\d+)?([/?#]|$))/i.test(v) || /:\d+([/?#]|$)/.test(v));
};

/** 补上 http://（本机开发服务器一般没有 https） */
export const normalizeUrl = (s: string) => {
  const v = s.trim();
  return /^https?:\/\//i.test(v) ? v : `http://${v}`;
};

/** 地址栏里输入的内容 → 要打开的网址；不像网址时返回 null */
export const addressToUrl = (s: string): string | null => {
  if (!looksLikeUrl(s)) return null;
  try {
    const u = new URL(normalizeUrl(s));
    return /^https?:$/.test(u.protocol) ? normalizeUrl(s) : null;
  } catch { return null; }
};

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '0.0.0.0', '[::1]', '::1']);

/** 指向本机的 http(s) 网址（开发服务器之类） */
export const isLocalUrl = (url: string) => {
  try {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol)) return false;
    const h = u.hostname.toLowerCase();
    return LOCAL_HOSTS.has(h) || h.endsWith('.localhost') || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
  } catch { return false; }
};

/** 在面板里打开前整理一下：0.0.0.0 在 Windows 上连不上，换成 localhost */
export const previewUrl = (url: string) => {
  try {
    const u = new URL(url);
    if (u.hostname === '0.0.0.0') u.hostname = 'localhost';
    return u.href;
  } catch { /* 原样返回 */ }
  return url;
};

/** 网址的标准写法（http://localhost:5173 和 http://localhost:5173/ 是同一个） */
export const canonUrl = (url: string) => {
  try { return new URL(url).href; } catch { return url; }
};

/** 两个网址是不是同一个网页 */
export const sameUrl = (a: string, b: string) => canonUrl(a) === canonUrl(b);

/** 面板里最多同时开几个网页标签 */
export const MAX_URL_TABS = 12;

/** 标签上显示的名字：有网页标题用标题，否则用去掉协议的网址 */
export const urlTabLabel = (url: string, title?: string) => (title?.trim() ? title.trim() : url.replace(/^https?:\/\//i, '').replace(/\/$/, ''));
