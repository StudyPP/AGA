// 界面嵌在 VS Code 插件里时（侧边栏、编辑区标签页）：嵌入方式、和外壳之间的消息。约定见 shared/embed.ts。
// 没嵌入时（浏览器、桌面版）embed 是 null，这里的函数退回到浏览器自己的做法，界面的行为和原来一样。
import { useEffect, useState } from 'react';
import {
  EMBED_CAPS_PARAM, EMBED_KIND_PARAM, EMBED_MODES, EMBED_PARAM, EMBED_PREFIX, EMBED_PROJECT_PARAM, EMBED_THEME_PARAM, asThemeKind, nextHostTheme, themeOfKind,
  type EmbedCap, type EmbedEvent, type EmbedKey, type EmbedMode, type EmbedRelay, type EmbedRequest, type EmbedTheme, type EmbedThemeKind, type HostTheme,
} from '../../shared/embed.ts';
import { setHostReduceMotion } from './motion.ts';

/**
 * 外壳那一页的来源。只认 VS Code 的 Webview（vscode-webview://…）：别的网页就算把 AGA 放进 iframe、带上 embed 参数，
 * 也不当成外壳——不给它发消息，也不听它的（不然它能替用户点“确定”、让输入框选上流程）。
 * 同一个来源的页面也算（它本来就能直接操作这一页，不多给什么）：测试时用 AGA 自己的服务放一页来充当外壳。
 */
const hostOrigin = ((): string | null => {
  // 测试在 Node 里直接引入界面的模块：没有 window，当成没嵌入
  if (typeof window === 'undefined' || window.parent === window) return null;
  const o = location.ancestorOrigins?.[0];
  return typeof o === 'string' && (o.startsWith('vscode-webview://') || o === location.origin) ? o : null;
})();

const query = new URLSearchParams(hostOrigin ? location.search : '');
const asMode = (v: string | null): EmbedMode | null => (EMBED_MODES as readonly string[]).includes(v ?? '') ? (v as EmbedMode) : null;

/** 嵌入方式；null = 没嵌在别的程序里 */
export const embed: EmbedMode | null = hostOrigin ? asMode(query.get(EMBED_PARAM)) : null;
const caps = new Set((query.get(EMBED_CAPS_PARAM) ?? '').split(','));
/** 外壳会不会做这件事（见 shared/embed.ts 的 EMBED_CAPS_PARAM） */
export const hostCan = (cap: EmbedCap): boolean => !!embed && caps.has(cap);
/** 外壳打开的项目文件夹（只有侧边栏有） */
export const embedProject: string | null = embed === 'sidebar' ? query.get(EMBED_PROJECT_PARAM) || null : null;

const asTheme = (v: unknown): EmbedTheme | null => (v === 'dark' || v === 'light' ? v : null);
const kind0 = embed ? asThemeKind(query.get(EMBED_KIND_PARAM)) : null;
let theme: EmbedTheme | null = kind0 ? themeOfKind(kind0) : embed ? asTheme(query.get(EMBED_THEME_PARAM)) : null;
/** 外壳的主题（种类、变量、减少动画）：收到第一条 aga:theme 前只有网址上的种类 */
let hostTheme: HostTheme | null = theme ? { theme, kind: kind0 ?? theme, vars: null, reduceMotion: false } : null;
/** 上次用上的变量（JSON）：外壳重发一样的就不再删了重设 */
let appliedVars = '';

// 第一次画出来之前就标上：样式（embed.css）按它切换
if (embed) document.documentElement.dataset.embed = embed;

// ---------- 跟随 VS Code 的颜色（设置 → 外观 → 主题里的“VS Code”） ----------
// 记在这一页的浏览器存储里（aga.hostColors = on / off，默认 on）。index.html 的预先脚本在第一次画出来前就按它标好了
const HOST_COLORS_KEY = 'aga.hostColors';
const readHostColorsPref = (): boolean => {
  try { return localStorage.getItem(HOST_COLORS_KEY) !== 'off'; } catch { return true; }
};
let hostColorsPref = typeof window === 'undefined' ? true : readHostColorsPref();
const hostColorListeners = new Set<() => void>();

/** 现在是不是用 VS Code 的颜色：嵌在新版插件里、而且用户没换成 AGA 自己的主题。是的话 AGA 的主题当成默认的（孔版印刷不用） */
export function hostColorsOn(): boolean { return hostCan('theme-vars') && hostColorsPref; }

function syncHostColors() {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  if (hostColorsOn()) root.dataset.hostColors = 'on';
  else delete root.dataset.hostColors;
}

/** 换成跟随 VS Code（true）或 AGA 自己的主题（false） */
export function setHostColors(on: boolean) {
  if (on !== hostColorsPref) {
    hostColorsPref = on;
    try { localStorage.setItem(HOST_COLORS_KEY, on ? 'on' : 'off'); } catch { /* 无痕模式 */ }
  }
  syncHostColors();
  for (const f of [...hostColorListeners]) f();
}

/** hostColorsOn()，跟着切换 */
export function useHostColors(): boolean {
  const [v, setV] = useState(hostColorsOn);
  useEffect(() => {
    const f = () => setV(hostColorsOn());
    hostColorListeners.add(f);
    f();
    return () => { hostColorListeners.delete(f); };
  }, []);
  return v;
}

if (typeof document !== 'undefined') {
  const root = document.documentElement;
  if (!hostCan('theme-vars')) {
    // 没嵌入（或者外壳不是 VS Code）、旧版插件：预先脚本标上的这些都不要，界面和原来一样
    delete root.dataset.hostPending;
    delete root.dataset.hostColors;
    if (!embed) {
      delete root.dataset.embed;
      delete root.dataset.vscodeKind;
      root.style.removeProperty('--host-seed-bg');
      root.style.removeProperty('--host-seed-fg');
    }
  } else {
    syncHostColors();
    // 别的 VS Code 窗口里改了（共用一份浏览器存储的页面会收到 storage 事件）
    window.addEventListener('storage', (e) => {
      if (e.key !== HOST_COLORS_KEY) return;
      const on = e.newValue !== 'off';
      if (on !== hostColorsPref) setHostColors(on);
    });
  }
}

/** 用上外壳的主题：变量写到 <html> 的行内样式上（名字和 VS Code 的一样），再标上种类、亮暗 */
function applyHostTheme(t: HostTheme) {
  const root = document.documentElement;
  const key = t.vars ? JSON.stringify(t.vars) : '';
  if (t.vars && key !== appliedVars) {
    // 只删 --vscode-*：--fs（字号）、--user-*（角色颜色）、--host-seed-* 也在行内样式上
    const old: string[] = [];
    for (let i = 0; i < root.style.length; i++) if (root.style[i].startsWith('--vscode-')) old.push(root.style[i]);
    for (const n of old) root.style.removeProperty(n);
    for (const [n, v] of Object.entries(t.vars)) root.style.setProperty(n, v);
    appliedVars = key;
  }
  root.dataset.vscodeKind = t.kind;
  root.dataset.theme = t.theme;
  setHostReduceMotion(t.reduceMotion);
  if (t.vars) delete root.dataset.hostPending;
}

const listeners = new Set<(e: EmbedEvent) => void>();
/** 加载好之前收到的转交（外壳会等 aga:ready 再发，这里再兜一层：监听的组件可能还没挂上） */
let pendingRelays: EmbedRelay[] = [];

function toHost(m: EmbedRequest) {
  if (embed && hostOrigin) window.parent.postMessage(m, hostOrigin);
}

let confirmSeq = 0;
const confirms = new Map<number, (ok: boolean) => void>();
const picks = new Map<number, (path: string | null) => void>();

if (embed && hostOrigin) {
  window.addEventListener('message', (e) => {
    if (e.source !== window.parent || e.origin !== hostOrigin) return;
    const d = e.data as EmbedEvent;
    if (!d || typeof d.type !== 'string' || !d.type.startsWith(EMBED_PREFIX)) return;
    if (d.type === 'aga:theme') {
      const next = nextHostTheme(hostTheme, d, hostCan('theme-vars'));
      if (!next || next === hostTheme) return;
      hostTheme = next;
      theme = next.theme;
      // 直接在这里改，不等 React：颜色和亮暗同一帧换过来
      applyHostTheme(next);
    } else if (d.type === 'aga:confirm-result') {
      const done = confirms.get(d.id);
      confirms.delete(d.id);
      done?.(d.ok === true);
      return;
    } else if (d.type === 'aga:pick-folder-result') {
      const done = picks.get(d.id);
      picks.delete(d.id);
      done?.(typeof d.path === 'string' && d.path ? d.path : null);
      return;
    } else if (d.type === 'aga:relay' && !listeners.size) {
      pendingRelays.push(d.relay);
      return;
    }
    for (const f of [...listeners]) f(d);
  });
}

// 一加载就要主题（不等 React 挂好）：外壳那一页的脚本直接回，通常一帧之内就到。
// 万一没回（消息丢了）：过一会儿也把界面显示出来，用网址上的底色和 AGA 自己的颜色
if (hostCan('theme-vars') && hostOrigin) {
  toHost({ type: 'aga:theme-request' });
  window.setTimeout(() => { delete document.documentElement.dataset.hostPending; }, 400);
}

/** 听外壳发来的事；返回取消 */
export function onEmbedEvent(cb: (e: EmbedEvent) => void): () => void {
  listeners.add(cb);
  if (pendingRelays.length) {
    const q = pendingRelays;
    pendingRelays = [];
    for (const relay of q) cb({ type: 'aga:relay', relay });
  }
  return () => { listeners.delete(cb); };
}

// 外壳把焦点交过来时（点了视图的标题、按了“新任务”、从编辑器右上角的按钮过来）：光标放进输入框，可以直接打字。
// 界面加载时自己不去抢焦点（见 Composer.tsx），所以要在这里补上
// 用鼠标点进来的不算：点哪儿焦点就该在哪儿
if (embed && typeof window !== 'undefined') {
  let pointerAt = -Infinity;
  window.addEventListener('pointerdown', () => { pointerAt = performance.now(); }, true);
  window.addEventListener('focus', () => {
    if (performance.now() - pointerAt < 500) return;
    if (document.activeElement && document.activeElement !== document.body) return;
    // 对话里选着字：光标一进输入框，选中的就没了（复制不了）
    const sel = getSelection();
    if (sel && !sel.isCollapsed) return;
    document.getElementById('aga-prompt')?.focus({ preventScroll: true });
  });
}

/** 侧边栏换了任务：告诉外壳（视图换边、服务换了地址时界面会重新加载，外壳带着这个地址回到原来的任务） */
export function reportView(hash: string) { if (embed === 'sidebar') toHost({ type: 'aga:view', hash }); }

/** 界面挂好了：外壳可以把排着的消息发过来了 */
export function embedReady() { toHost({ type: 'aga:ready' }); }

/** 外壳现在的亮暗；没嵌入、或者外壳没说时是 null（界面用自己的设置） */
export function useEmbedTheme(): EmbedTheme | null {
  const [v, setV] = useState(theme);
  useEffect(() => onEmbedEvent((e) => { if (e.type === 'aga:theme') setV(theme); }), []);
  return v;
}

/**
 * 让用户确认。嵌入时由外壳弹确认框（VS Code 的 Webview 里浏览器自己的 confirm() 弹不出来，直接返回 false）；
 * 没嵌入时就是 confirm()。
 */
export function ask(text: string): Promise<boolean> {
  if (!embed) return Promise.resolve(confirm(text));
  return new Promise((resolve) => {
    const id = ++confirmSeq;
    confirms.set(id, resolve);
    toHost({ type: 'aga:confirm', id, text });
  });
}

/**
 * 嵌入时用外壳的文件夹对话框选一个文件夹（远程窗口里浏览的是远程那台机器）；取消了是 null。
 * near：从哪个文件夹开始（外壳那边的写法）。先看 hostCan('pick-folder')：外壳不会时返回 null
 */
export function pickFolderInHost(near?: string): Promise<string | null> {
  if (!hostCan('pick-folder') || !hostOrigin) return Promise.resolve(null);
  return new Promise((resolve) => {
    const id = ++confirmSeq;
    picks.set(id, resolve);
    toHost({ type: 'aga:pick-folder', id, ...(near ? { near } : {}) });
  });
}

/** 在外壳自己的终端里运行登录命令（VS Code 的终端能粘贴验证码）。外壳不会时返回 false（用 AGA 自己开终端） */
export function signInInHost(file: string, args: string[]): boolean {
  if (!hostCan('sign-in') || !hostOrigin) return false;
  toHost({ type: 'aga:sign-in', file, args });
  return true;
}

/** 嵌在 VS Code 里：打开它的源代码管理（旧版插件不认时返回 false） */
export function openChangesInHost(): boolean {
  if (!hostCan('scm') || !hostOrigin) return false;
  toHost({ type: 'aga:open-changes' });
  return true;
}

/** 告诉用户一件事（出错了）。嵌入时用外壳的确认框，没嵌入时就是 alert() */
export function tell(text: string): void {
  if (embed) void ask(text);
  else alert(text);
}

/** 嵌入时在外壳的编辑器里打开文件，返回 true；没嵌入时返回 false（调用的地方照原来的办法打开） */
export function openInHost(path: string, line?: number): boolean {
  if (!embed) return false;
  toHost({ type: 'aga:open-file', path, ...(line ? { line } : {}) });
  return true;
}

/** 嵌入时用系统浏览器打开网址，返回 true（Webview 里开不了新窗口）；没嵌入时返回 false */
export function openExternalInHost(url: string): boolean {
  if (!embed) return false;
  toHost({ type: 'aga:open-external', url });
  return true;
}

/** 在外壳的标签页里打开一页（流程画布、设置……） */
export function openPageInHost(hash: string, relay?: EmbedRelay) {
  toHost({ type: 'aga:open-page', hash, ...(relay ? { relay } : {}) });
}

/** 让外壳弹一条通知（见 shared/embed.ts 的 aga:notify） */
export function notifyInHost(m: Omit<Extract<EmbedRequest, { type: 'aga:notify' }>, 'type'>) {
  toHost({ type: 'aga:notify', ...m });
}

/** 打开外壳自己的设置 / 快捷键设置 */
export function openHostSettings(what: Extract<EmbedRequest, { type: 'aga:host-settings' }>['what']) {
  toHost({ type: 'aga:host-settings', what });
}

/** 转交给另一个界面（侧边栏 ⇄ 标签页）；focus：把那个界面带到前面 */
export function relayToOther(relay: EmbedRelay, focus = false) {
  toHost({ type: 'aga:relay', relay, focus });
}

/** 嵌入时由外壳写剪贴板，返回 true（嵌入的页面自己写不了，而且失败了也没有提示）；没嵌入时返回 false */
export function copyInHost(text: string): boolean {
  if (!embed) return false;
  toHost({ type: 'aga:copy', text });
  return true;
}

// ---------- 嵌入时接管的几件浏览器自己做不了的事 ----------
if (embed && hostOrigin) {
  const isWeb = (u: string) => /^(https?|mailto):/i.test(u);
  // 外部链接：Webview 里开不了新窗口，点了没反应。本机的服务地址（任务里起的开发服务器）也交给系统浏览器
  const open0 = window.open.bind(window);
  window.open = ((url?: string | URL, ...rest: unknown[]) => {
    const u = url === undefined ? '' : String(url);
    if (isWeb(u)) { toHost({ type: 'aga:open-external', url: u }); return null; }
    return (open0 as (...a: unknown[]) => Window | null)(url, ...rest);
  }) as typeof window.open;
  // 放在最后处理：界面自己接管了的链接（在面板里打开、打开文件）会先 preventDefault
  window.addEventListener('click', (e) => {
    if (e.defaultPrevented || e.button !== 0) return;
    const a = (e.target as Element | null)?.closest?.('a[href]') as HTMLAnchorElement | null;
    if (!a || a.target !== '_blank' || !isWeb(a.href)) return;
    e.preventDefault();
    toHost({ type: 'aga:open-external', url: a.href });
  });

  // 界面没用上的组合键交给外壳：焦点在这一页里时 VS Code 收不到按键，命令面板、切换侧边栏这些快捷键都会不管用。
  // 编辑用的键（复制、粘贴、全选、撤销……）留给浏览器自己处理
  const EDIT_KEYS = new Set(['c', 'v', 'x', 'a', 'z', 'y']);
  window.addEventListener('keydown', (e) => {
    if (e.defaultPrevented || e.isComposing) return;
    const mod = e.ctrlKey || e.metaKey;
    const fn = /^F\d{1,2}$/.test(e.key);
    if (!mod && !e.altKey && !fn) return;
    if (['Control', 'Shift', 'Alt', 'Meta'].includes(e.key)) return;
    // AltGr 打字（德语键盘的 @、{ 这些）：在 Windows 上它算 Ctrl+Alt，不是快捷键
    if (e.getModifierState?.('AltGraph')) return;
    if (mod && !e.altKey && !e.shiftKey && EDIT_KEYS.has(e.key.toLowerCase())) return;
    // 在输入框里移动光标、按词删除
    if (mod && !e.altKey && /^(Arrow|Backspace|Delete|Home|End)/.test(e.key)) return;
    const key: EmbedKey = { key: e.key, code: e.code, keyCode: e.keyCode, ctrlKey: e.ctrlKey, shiftKey: e.shiftKey, altKey: e.altKey, metaKey: e.metaKey, repeat: e.repeat };
    // 界面自己的快捷键（hotkeys.tsx、画布、设置页的查找）也挂在 window 上，而且挂得比这里晚：
    // 等它们都跑完再看有没有人用掉这个键，不然 Ctrl+N 这些会界面做一次、VS Code 又做一次
    setTimeout(() => { if (!e.defaultPrevented) toHost({ type: 'aga:key', key }); }, 0);
  });
}
