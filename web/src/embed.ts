// 界面嵌在 VS Code 插件里时（侧边栏、编辑区标签页）：嵌入方式、和外壳之间的消息。约定见 shared/embed.ts。
// 没嵌入时（浏览器、桌面版）embed 是 null，这里的函数退回到浏览器自己的做法，界面的行为和原来一样。
import { useEffect, useState } from 'react';
import {
  EMBED_CAPS_PARAM, EMBED_MODES, EMBED_PARAM, EMBED_PREFIX, EMBED_PROJECT_PARAM, EMBED_THEME_PARAM,
  type EmbedCap, type EmbedEvent, type EmbedKey, type EmbedMode, type EmbedRelay, type EmbedRequest, type EmbedTheme,
} from '../../shared/embed.ts';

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
let theme: EmbedTheme | null = embed ? asTheme(query.get(EMBED_THEME_PARAM)) : null;

// 第一次画出来之前就标上：样式（embed.css）按它切换
if (embed) document.documentElement.dataset.embed = embed;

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
      const next = asTheme(d.theme);
      if (!next) return;
      theme = next;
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
