import DOMPurify from 'dompurify';
import { Marked } from 'marked';
import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { AgentId } from '../../shared/types.ts';
import { AGENT_NAMES, AGENT_SHORT } from '../../shared/types.ts';
import { entryOf } from '../../shared/agents.ts';
import { useT } from './i18n.ts';
import { previewUrl } from './browserUrl.ts';
import { linkOpensInPanel } from './links.ts';
import { decorateLinks } from './fileLinks.ts';
import { copyInHost, embed } from './embed.ts';
import type { LinkTarget } from '../../shared/types.ts';
import ccIcon from './assets/agents/cc.png';
import cxIcon from './assets/agents/cx.png';
import agIcon from './assets/agents/ag.png';
import gmIcon from './assets/agents/gm.svg';
import cuIcon from './assets/agents/cu.svg';
import cpIcon from './assets/agents/cp.svg';
import ocIcon from './assets/agents/oc.svg';
import qwIcon from './assets/agents/qw.svg';
import wbIcon from './assets/agents/wb.png';

/** agent 的名字；用户的 ACP agent 登记后也在 AGENT_NAMES 里，都没有时显示 id */
export const agentName = (a: AgentId): string => AGENT_NAMES[a] ?? a;

/** 桌面应用里由 preload 注入；浏览器里为 undefined */
export const desktop: undefined | {
  desktop: true;
  /** 'win32' | 'darwin' | 'linux'（旧版本的桌面外壳没有） */
  platform?: string;
  /** 没有 Chromium 沙箱：面板里只打开本机网页，外部网页交给系统浏览器（旧版本的桌面外壳没有） */
  noSandbox?: boolean;
  pickFolder: (start?: string) => Promise<string | null>;
  setTheme: (t: 'dark' | 'light', style?: string) => void;
  openPath: (p: string) => Promise<string>;
  /** 旧版本的桌面外壳没有 */
  showInFolder?: (p: string) => Promise<void>;
  onFullscreen?: (cb: (on: boolean) => void) => void;
  setZoom?: (factor: number) => void;
  onZoom?: (cb: (dir: number) => void) => void;
  /** 面板网页要开新窗口时的网址；返回取消订阅（旧版本的桌面外壳没有） */
  onOpenUrl?: (cb: (url: string) => void) => () => void;
  /** 焦点在面板网页里时按了 Ctrl/Cmd+L */
  onFocusAddress?: (cb: () => void) => () => void;
  /** 任务栏 / Dock 上的数字（Windows 上是小红点）；0 = 清掉（旧版本的桌面外壳没有） */
  setBadge?: (count: number) => void;
  /** 清掉面板网页的 Cookie、存储和缓存（旧版本的桌面外壳没有） */
  clearPreviewData?: () => Promise<void>;
  /** 终端令牌（只给主窗口里的界面；旧版本的桌面外壳没有） */
  terminalToken?: () => Promise<string | null>;
} = (window as any).aga;

// ---------- agent 图标：随应用打包的固定版本（不同电脑上看起来一样），其他 agent 显示文字徽标 ----------

// 命令行 agent 的图标：按各家官方标志做成方块（Gemini、Copilot、Cursor、OpenCode、Qwen 来自 LobeHub Icons（MIT）/ Simple Icons（CC0），WorkBuddy 取自它的安装包）
const ICONS: Partial<Record<AgentId, string>> = { cc: ccIcon, cx: cxIcon, ag: agIcon, gm: gmIcon, cu: cuIcon, cp: cpIcon, oc: ocIcon, qw: qwIcon, wb: wbIcon };

export function AgentIcon({ agent, size = 20 }: { agent: AgentId; size?: number }) {
  const src = ICONS[agent];
  if (!src) {
    // 命令行 agent：缩写 + 品牌色
    return (
      <span className="badge custom" style={{ width: size, height: size, fontSize: Math.max(8, size * 0.4), background: entryOf(agent)?.color ?? '#666' }} aria-hidden="true">
        {AGENT_SHORT[agent] ?? agent.slice(0, 2).toUpperCase()}
      </span>
    );
  }
  return (
    <span className={`agent-icon ${agent}`} aria-hidden="true"
      // Codex 的图标是白色线条，垫一块黑底并留一点边（百分比内边距是按父元素宽度算的，所以用像素）
      style={{ width: size, height: size, padding: agent === 'cx' ? Math.round(size * 0.16) : 0 }}>
      <img src={src} alt="" draggable={false} />
    </span>
  );
}

// ---------- 线条图标 ----------
// 有几个（齿轮、太阳、月亮、分支、用户、闪电、搜索）的路径取自 Feather Icons（MIT）/ Lucide（ISC），许可证见打包时生成的 THIRD_PARTY_NOTICES.txt

const paths: Record<string, string> = {
  plus: 'M12 5v14M5 12h14',
  minus: 'M5 12h14',
  paperclip: 'M21 11.5l-8.6 8.6a5.5 5.5 0 0 1-7.8-7.8l8.9-8.9a3.7 3.7 0 0 1 5.2 5.2l-8.9 8.9a1.8 1.8 0 0 1-2.6-2.6l8.2-8.2',
  image: 'M4 4h16v16H4zM4 16l5-5 4 4 2-2 5 5M15.5 9.5a1.5 1.5 0 1 0 0-.01',
  at: 'M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0zM16 12v1.5a2.5 2.5 0 0 0 5 0V12a9 9 0 1 0-3.5 7.1',
  eye: 'M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12zM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z',
  code: 'M9 7l-5 5 5 5M15 7l5 5-5 5',
  collapseAll: 'M12 3v6M9 6l3 3 3-3M12 21v-6M9 18l3-3 3 3M4 12h16',
  expandAll: 'M12 9V3M9 6l3-3 3 3M12 15v6M9 18l3 3 3-3M4 12h16',
  list: 'M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01',
  folderOpen: 'M3 7a2 2 0 0 1 2-2h4l2 2h7a2 2 0 0 1 2 2v1M3 7v10a2 2 0 0 0 2 2h12.5a2 2 0 0 0 1.9-1.4L21.5 12a1.5 1.5 0 0 0-1.4-2H7.4a2 2 0 0 0-1.9 1.4L3 19',
  arrow: 'M5 12h14M13 6l6 6-6 6',
  up: 'M12 19V5M6 11l6-6 6 6',
  folder: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
  gear: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z',
  external: 'M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5',
  download: 'M12 4v11M7 10l5 5 5-5M5 20h14',
  stop: 'M7 7h10v10H7z',
  play: 'M8 5.5v13l10.5-6.5z',
  trash: 'M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3',
  refresh: 'M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7',
  check: 'M5 12l5 5 9-10',
  sun: 'M12 17a5 5 0 1 0 0-10 5 5 0 0 0 0 10zM12 1v2M12 21v2M4.2 4.2l1.4 1.4M18.4 18.4l1.4 1.4M1 12h2M21 12h2M4.2 19.8l1.4-1.4M18.4 5.6l1.4-1.4',
  moon: 'M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z',
  monitor: 'M3 4h18v12H3zM8 20h8M12 16v4',
  globe: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM2 12h20M12 2a15 15 0 0 1 0 20M12 2a15 15 0 0 0 0 20',
  search: 'M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14zM21 21l-4.3-4.3',
  panel: 'M3 5h18v14H3zM15 5v14',
  panelBottom: 'M3 5h18v14H3zM3 14h18',
  sidebar: 'M3 5h18v14H3zM9 5v14',
  undo: 'M9 14L4 9l5-5M4 9h10.5a5.5 5.5 0 0 1 0 11H11',
  redo: 'M15 14l5-5-5-5M20 9H9.5a5.5 5.5 0 0 0 0 11H13',
  grid: 'M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z',
  tidy: 'M4 6h7M4 12h11M4 18h5M17 4l1 2 2 1-2 1-1 2-1-2-2-1 2-1zM19 14l.7 1.3L21 16l-1.3.7L19 18l-.7-1.3L17 16l1.3-.7z',
  map: 'M9 4L3 6v14l6-2 6 2 6-2V4l-6 2-6-2zM9 4v14M15 6v14',
  chevronDown: 'M6 9l6 6 6-6',
  chevronRight: 'M9 6l6 6-6 6',
  bolt: 'M13 2L4 14h7l-1 8 9-12h-7z',
  hand: 'M8 13V5.5a1.5 1.5 0 0 1 3 0V12M11 11V4.5a1.5 1.5 0 0 1 3 0V12M14 11.5V6.5a1.5 1.5 0 0 1 3 0V15a6 6 0 0 1-6 6h-1a6 6 0 0 1-5-2.7L3 15.5a1.5 1.5 0 0 1 2.5-1.7L8 16',
  shield: 'M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z',
  shieldCheck: 'M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6zM9 12l2 2 4-4',
  alert: 'M12 3l10 18H2zM12 10v5M12 18h.01',
  more: 'M5 12h.01M12 12h.01M19 12h.01',
  copy: 'M9 9h11v11H9zM5 15H4V4h11v1',
  pin: 'M9 4h6l-1 6 4 4H6l4-4zM12 14v6',
  duplicate: 'M9 9h11v11H9zM5 15H4V4h11v1M14.5 12v5M12 14.5h5',
  file: 'M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8zM14 3v5h5',
  x: 'M6 6l12 12M18 6L6 18',
  plug: 'M9 2v5M15 2v5M6 7h12v4a6 6 0 0 1-12 0zM12 17v5',
  diff: 'M12 3v18M5 8h4M7 6v4M15 16h4',
  review: 'M4 5h16v11H8l-4 4zM8 9h8M8 12h5',
  users: 'M16 19v-1a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v1M9 10a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM22 19v-1a4 4 0 0 0-3-3.9M16 4.1a3 3 0 0 1 0 5.8',
  clock: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 7v5l3 2',
  reset: 'M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5',
  terminal: 'M4 5h16v14H4zM7 9l3 3-3 3M12 15h5',
  flow: 'M5 6h4v4H5zM15 14h4v4h-4zM9 8h3a2 2 0 0 1 2 2v4a2 2 0 0 0 2 2M5 14h4v4H5z',
  gauge: 'M12 14l4-4M3.5 17a9 9 0 1 1 17 0',
  question: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM9.5 9a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .9-1 1.6V14M12 17.5h.01',
  route: 'M6 19a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM18 9a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM6 15V9a4 4 0 0 1 4-4h6M18 9v6a4 4 0 0 1-4 4H8',
  loop: 'M17 2l3 3-3 3M3 11V9a4 4 0 0 1 4-4h13M7 22l-3-3 3-3M21 13v2a4 4 0 0 1-4 4H4',
  edit: 'M4 20h4L19 9l-4-4L4 16zM14 6l4 4',
  folderPlus: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2zM12 11v5M9.5 13.5h5',
  zoomFit: 'M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5',
  frame: 'M4 4h16v16H4zM4 9h16',
  target: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM12 12h.01',
  parallel: 'M4 7h4c2 0 3 1 4 2.5M4 17h4c2 0 3-1 4-2.5M12 9.5c1 1.5 2 2.5 4 2.5h4M12 14.5c1-1.5 2-2.5 4-2.5M17 9l3 3-3 3',
  // 独立副本（git worktree）：主线继续往前、另分出一条并行的箭头，和 Git 按钮的分支图标分开
  worktree: 'M3 6.5h18M18 3.5l3 3-3 3M5 6.5c5.5 0 5 11 10.5 11H21M18 14.5l3 3-3 3',
  branch: 'M6 3v12M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM18 9a9 9 0 0 1-9 9',
  boltFill: 'M13 2L4 14h7l-1 8 9-12h-7z',
  // Ultracode：一个节点分出多个子 agent
  orchestrate: 'M14 6a2 2 0 1 1-4 0 2 2 0 0 1 4 0zM7 18a2 2 0 1 1-4 0 2 2 0 0 1 4 0zM14 18a2 2 0 1 1-4 0 2 2 0 0 1 4 0zM21 18a2 2 0 1 1-4 0 2 2 0 0 1 4 0zM12 8v8M11 7.7L6 16.3M13 7.7l5 8.6',
  // 别名和新图标（设计规范里用到的名字）
  arrowUp: 'M12 19V5M6 11l6-6 6 6',
  arrowDown: 'M12 5v14M6 13l6 6 6-6',
  arrowRight: 'M5 12h14M13 6l6 6-6 6',
  arrowLeft: 'M19 12H5M11 6l-6 6 6 6',
  close: 'M6 6l12 12M18 6L6 18',
  box: 'M12 3l8 4.5v9L12 21l-8-4.5v-9zM4 7.5l8 4.5 8-4.5M12 12v9',
  // 远程连接：一上一下两个尖括号（WSL / SSH）
  remote: 'M3.5 4l6 6-6 6M20.5 8l-6 6 6 6',
  cpu: 'M7 7h10v10H7zM10 10h4v4h-4zM10 3v4M14 3v4M10 17v4M14 17v4M3 10h4M3 14h4M17 10h4M17 14h4',
  note: 'M6 3h9l4 4v13a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1zM14 3v5h5M8.5 13h7M8.5 17h5',
  book: 'M4 5a2 2 0 0 1 2-2h13v15H6a2 2 0 0 0-2 2zM4 20a2 2 0 0 0 2 2h13v-4M8 7h7',
  grip: 'M9 6h.01M15 6h.01M9 12h.01M15 12h.01M9 18h.01M15 18h.01',
  keyboard: 'M3 6.5A1.5 1.5 0 0 1 4.5 5h15A1.5 1.5 0 0 1 21 6.5v11a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5zM7 9.5h.01M10.5 9.5h.01M14 9.5h.01M17.5 9.5h.01M7 12.5h.01M10.5 12.5h.01M14 12.5h.01M17.5 12.5h.01M8 15.5h8',
  bell: 'M6 9a6 6 0 0 1 12 0c0 6 2.5 8 2.5 8h-17S6 15 6 9zM10.3 20.5a2 2 0 0 0 3.4 0',
  browser: 'M3 5.5A1.5 1.5 0 0 1 4.5 4h15A1.5 1.5 0 0 1 21 5.5v13a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18.5zM3 9h18M6.5 6.5h.01M9 6.5h.01',
};

/** 实心图标：用填充画（其余都是线条） */
const FILLED = new Set(['boltFill', 'play']);

/**
 * 线条图标（24 视框）。stroke = 线宽（默认 1.8；菜单勾 1.75、循环 1.5）。
 * 可用的名字见上面的 paths，例如 route、chevronRight、chevronDown、pin、search、folder、folderPlus、terminal、monitor、box、
 * branch、worktree、note、book、arrowUp、arrowRight、paperclip、target、loop、boltFill、check、plus、x/close、users、shield、alert、grip。
 */
export function Icon({ name, size = 16, className, stroke = 1.8 }: { name: keyof typeof paths | string; size?: number; className?: string; stroke?: number }) {
  const filled = FILLED.has(name);
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill={filled ? 'currentColor' : 'none'} stroke="currentColor" className={className}
      strokeWidth={filled ? 1 : stroke} strokeLinecap="round" strokeLinejoin="round"><path d={paths[name]} /></svg>
  );
}

/** 菜单里选中项的勾（克莱因蓝，14px） */
export const MenuCheck = () => <Icon name="check" size={14} stroke={1.75} className="menu-check" />;

/** 快捷键标签：<Kbd>Ctrl O</Kbd> */
export const Kbd = ({ children }: { children: ReactNode }) => <kbd className="kbd">{children}</kbd>;

/** Mac 上显示 ⌘，其他系统显示 Ctrl */
export const modKey = () => (/mac/i.test(navigator.platform) ? '⌘' : 'Ctrl');

// ---------- 菜单键盘操作：↑/↓ 移动、Home/End、首字母跳转、Tab 留在菜单里 ----------

const ITEM_SEL = '[role^="menuitem"]:not([aria-disabled="true"]):not(:disabled)';

/** 菜单里能聚焦的行（不含子菜单里的） */
function menuItems(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(ITEM_SEL)].filter((el) => el.closest('[role="menu"]') === root);
}

// ---------- 输入方式：用鼠标时不画焦点框，用键盘时照常 ----------

/** 最近一次操作是鼠标/触摸还是键盘（写在 <html data-input> 上，CSS 据此隐藏焦点框） */
export const inputModality = (): 'pointer' | 'keyboard' =>
  (typeof document !== 'undefined' && document.documentElement.dataset.input === 'pointer') ? 'pointer' : 'keyboard';

// 导航用的键：按了就算键盘操作；在输入框里打字、移动光标不算
const NAV_KEYS = new Set(['Tab', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Enter', ' ', 'Home', 'End', 'PageUp', 'PageDown', 'F6']);
const isEditable = (el: EventTarget | null) => el instanceof HTMLElement && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));
if (typeof document !== 'undefined') {
  const set = (v: 'pointer' | 'keyboard') => { if (document.documentElement.dataset.input !== v) document.documentElement.dataset.input = v; };
  document.addEventListener('pointerdown', () => set('pointer'), true);
  document.addEventListener('keydown', (e) => {
    if (!NAV_KEYS.has(e.key) || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key !== 'Tab' && e.key !== 'Escape' && isEditable(e.target)) return;
    set('keyboard');
  }, true);
}

/** 菜单打开时该聚焦的元素：带 data-autofocus 的（如搜索框）→ 打勾的那一行 → 第一行。
 *  用鼠标打开时不聚焦某一行，只聚焦菜单本身（方向键照样能用） */
export function focusMenuStart(root: HTMLElement) {
  const auto = [...root.querySelectorAll<HTMLElement>('[data-autofocus]')].find((el) => el.closest('[role="menu"]') === root);
  if (!auto && inputModality() === 'pointer') {
    if (!root.hasAttribute('tabindex')) root.tabIndex = -1;
    root.focus({ preventScroll: true });
    return;
  }
  const items = menuItems(root);
  (auto ?? items.find((el) => el.getAttribute('aria-checked') === 'true') ?? items[0])?.focus({ preventScroll: true });
}

/**
 * 给 role="menu" 的容器加键盘操作。打开时聚焦 data-autofocus 的元素（或 aria-checked 的那一行、第一行）。
 * autoFocus 可以是函数：打开那一刻再决定（子菜单悬停打开时不抢焦点）。
 * 用法：const ref = useMenuNav(open); <div ref={ref} role="menu" onKeyDown={...}>
 */
export function useMenuNav<T extends HTMLElement = HTMLDivElement>(open: boolean, opts: { autoFocus?: boolean | (() => boolean) } = {}) {
  const ref = useRef<T>(null);
  useEffect(() => {
    const root = ref.current;
    if (!open || !root) return;
    const af = typeof opts.autoFocus === 'function' ? opts.autoFocus() : opts.autoFocus;
    if (af !== false) focusMenuStart(root);
    const onKey = (e: KeyboardEvent) => {
      // 只处理焦点在这一层菜单里的按键（子菜单自己处理）
      const active = document.activeElement as HTMLElement | null;
      if (!active || active.closest('[role="menu"]') !== root) return;
      if ((active as HTMLInputElement).tagName === 'INPUT' && !['ArrowDown', 'ArrowUp', 'Tab'].includes(e.key)) return;
      const items = menuItems(root);
      const i = items.indexOf(active);
      const go = (n: number) => { e.preventDefault(); items[(n + items.length) % items.length]?.focus(); };
      if (e.key === 'ArrowDown') go(i + 1);
      else if (e.key === 'ArrowUp') go(i < 0 ? items.length - 1 : i - 1);
      else if (e.key === 'Home') go(0);
      else if (e.key === 'End') go(items.length - 1);
      else if (e.key === 'Tab') go(e.shiftKey ? i - 1 : i + 1);
      else if (e.key.length === 1 && /\p{L}/u.test(e.key) && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const k = e.key.toLowerCase();
        const order = [...items.slice(i + 1), ...items.slice(0, i + 1)];
        const hit = order.find((el) => (el.dataset.label ?? el.textContent ?? '').trim().toLowerCase().startsWith(k));
        if (hit) { e.preventDefault(); hit.focus(); }
      }
    };
    root.addEventListener('keydown', onKey);
    return () => root.removeEventListener('keydown', onKey);
  }, [open]);
  return ref;
}

/**
 * 子菜单：一行触发（文字 + 当前值 + ›），在右边打开另一个 .pop（放不下时翻到左边）。
 * 悬停 120ms 打开（不抢焦点），移开后留 300ms 让指针走到子菜单上；点击、→、Enter 打开并聚焦进去；←、Esc 关闭并把焦点还给这一行。
 * 父菜单在子菜单打开时给这一行 aria-expanded=true（背景 --active）。
 */
export function SubMenu({ label, meta, icon, disabled, width = 200, className, children, onOpenChange }: {
  label: ReactNode; meta?: ReactNode; icon?: ReactNode; disabled?: boolean; width?: number; className?: string;
  children: ReactNode | ((close: () => void) => ReactNode); onOpenChange?: (open: boolean) => void;
}) {
  const [open, setOpenRaw] = useState(false);
  const [flip, setFlip] = useState(false);
  const [shift, setShift] = useState(0);
  const wrap = useRef<HTMLDivElement>(null);
  const row = useRef<HTMLButtonElement>(null);
  const timer = useRef<number>();
  // 怎么打开的：悬停打开不抢焦点（父菜单的数字键、方向键照常用）
  const via = useRef<'hover' | 'key' | 'click'>('click');
  const menu = useMenuNav(open, { autoFocus: () => via.current !== 'hover' });
  const setOpen = (v: boolean) => { setOpenRaw(v); onOpenChange?.(v); };
  const openBy = (how: 'hover' | 'key' | 'click') => { via.current = how; setOpen(true); };
  const later = (fn: () => void, ms: number) => { window.clearTimeout(timer.current); timer.current = window.setTimeout(fn, ms); };
  const close = (focusRow = true) => { window.clearTimeout(timer.current); setOpen(false); if (focusRow) row.current?.focus(); };
  // 已经开着（悬停打开的）时，→ / Enter / 点击把焦点移进子菜单
  const enter = () => { via.current = 'key'; if (menu.current) focusMenuStart(menu.current); };
  // 鼠标移开关闭：焦点在子菜单里时还给这一行，不掉到 <body>；在别处时不动它
  const leave = () => close(!!wrap.current?.contains(document.activeElement));
  useEffect(() => () => window.clearTimeout(timer.current), []);
  // 打开时量一下：右边放不下就翻到左边；下边放不下就往上挪
  useLayoutEffect(() => {
    if (!open || !wrap.current) { setShift(0); return; }
    const r = wrap.current.getBoundingClientRect();
    setFlip(r.right + width + 8 > window.innerWidth);
    const pop = menu.current;
    if (pop) {
      const h = pop.getBoundingClientRect().height;
      const over = r.top - 6 + h - (window.innerHeight - 8);
      setShift(over > 0 ? -Math.min(over, Math.max(0, r.top - 14)) : 0);
    }
  }, [open, width]);
  return (
    <div ref={wrap} className="submenu-anchor"
      // 侧边栏里子菜单盖在父菜单上（旁边放不下，见 embed.css）：悬停不打开，不然鼠标路过就把下面几行盖住了
      onMouseEnter={() => { if (!disabled && embed !== 'sidebar') later(() => { if (!open) openBy('hover'); }, 120); }}
      onMouseLeave={() => { if (open) later(leave, 300); else window.clearTimeout(timer.current); }}>
      <button ref={row} type="button" role="menuitem" aria-haspopup="menu" aria-expanded={open} aria-disabled={disabled || undefined}
        className={`menu-row${className ? ` ${className}` : ''}`} tabIndex={-1} data-label={typeof label === 'string' ? label : undefined}
        onClick={() => {
          if (disabled) return;
          window.clearTimeout(timer.current);
          // 悬停已经打开时，点击是“进入”，不是关掉
          if (!open) openBy('click'); else if (via.current === 'hover') enter(); else close();
        }}
        onKeyDown={(e) => {
          if (disabled || !(e.key === 'ArrowRight' || e.key === 'Enter' || e.key === ' ')) return;
          e.preventDefault(); e.stopPropagation();
          if (open) enter(); else openBy('key');
        }}>
        {icon}
        <span className="label">{label}</span>
        {meta != null && <span className="meta">{meta}</span>}
        <Icon name="chevronRight" size={12} className="chev" />
      </button>
      {open && (
        <div ref={menu} role="menu" className={`pop submenu${flip ? ' flip' : ''}`} style={{ width, marginTop: shift }}
          onMouseEnter={() => window.clearTimeout(timer.current)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowLeft' || e.key === 'Escape') {
              if ((e.target as HTMLElement).tagName === 'INPUT' && e.key === 'ArrowLeft') return;
              e.preventDefault(); e.stopPropagation(); e.nativeEvent.stopImmediatePropagation(); close();
            }
          }}>
          {typeof children === 'function' ? children(() => close(false)) : children}
        </div>
      )}
    </div>
  );
}

// ---------- 弹出层：点外面或按 Esc 关闭 ----------

/**
 * 弹出层。menu = 菜单模式：.pop 表面、role="menu"、useMenuNav 的键盘操作（行要用 .menu-row + role="menuitem" + tabIndex=-1），
 * 关闭时（Esc 或选了一项）把焦点还给打开它的按钮；点外面关闭时不动焦点。
 */
export function Popover({ open, onClose, children, className, anchor = 'bottom-left', menu, label }: {
  open: boolean; onClose: () => void; children: ReactNode; className?: string;
  anchor?: 'bottom-left' | 'bottom-right' | 'top-left' | 'top-right';
  menu?: boolean; label?: string;
}) {
  const ref = useMenuNav<HTMLDivElement>(open && !!menu);
  // 打开前的焦点（触发按钮）；点外面关闭时清掉，不抢焦点
  const opener = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (open && menu) opener.current = document.activeElement as HTMLElement | null;
  }, [open, menu]);
  useEffect(() => {
    if (open || !opener.current) return;
    const a = document.activeElement;
    if (!a || a === document.body) opener.current.focus({ preventScroll: true });
    opener.current = null;
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const parent = ref.current?.parentElement;
      if (parent && !parent.contains(e.target as Node)) { opener.current = null; onClose(); }
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey); };
  }, [open, onClose]);
  if (!open) return null;
  if (menu) return <div ref={ref} className={`pop ${anchor}${className ? ` ${className}` : ''}`} role="menu" aria-label={label}>{children}</div>;
  return <div ref={ref} className={`popover ${anchor}${className ? ` ${className}` : ''}`} role="dialog">{children}</div>;
}

/** 拖动改宽度；宽度存在 localStorage。side = 被拖的面板在把手的哪一边 */
export function useWidth(key: string, initial: number, min: number, max: number) {
  const [w, setW] = useState(() => {
    const v = Number(localStorage.getItem(key));
    return Number.isFinite(v) && v >= min && v <= max ? v : initial;
  });
  useEffect(() => { localStorage.setItem(key, String(Math.round(w))); }, [key, w]);
  return [w, (v: number) => setW(Math.min(max, Math.max(min, v)))] as const;
}

/** 拖动改高度（终端）；上限按窗口高度算，窗口变矮时跟着截 */
export function useHeight(key: string, initial: number, min: number, max: () => number) {
  const [h, setH] = useState(() => {
    const v = Number(localStorage.getItem(key));
    return Number.isFinite(v) && v >= min ? v : initial;
  });
  useEffect(() => { localStorage.setItem(key, String(Math.round(h))); }, [key, h]);
  const eff = Math.min(h, Math.max(min, max()));
  // 只改窗口高度时别的东西不会重新渲染：自己听 resize，截出来的高度变了才重新渲染
  const shown = useRef(eff);
  shown.current = eff;
  const hRef = useRef(h);
  hRef.current = h;
  const maxRef = useRef(max);
  maxRef.current = max;
  const [, bump] = useState(0);
  useEffect(() => {
    const on = () => { if (Math.min(hRef.current, Math.max(min, maxRef.current())) !== shown.current) bump((n) => n + 1); };
    window.addEventListener('resize', on);
    return () => window.removeEventListener('resize', on);
  }, [min]);
  return [eff, (v: number) => setH(Math.min(max(), Math.max(min, v)))] as const;
}

/**
 * 拖动把手。axis = x（默认）改宽度：side 是被拖的面板在把手的哪一边（left / right）；
 * axis = y 改高度：side 是 top（面板在把手上面）或 bottom（在下面，如终端）。
 */
export function ResizeHandle({ width, setWidth, side, label, axis = 'x', onEnd }: {
  width: number; setWidth: (w: number) => void; side: 'left' | 'right' | 'top' | 'bottom'; label: string; axis?: 'x' | 'y'; onEnd?: () => void;
}) {
  const start = useRef<{ p: number; w: number } | null>(null);
  const y = axis === 'y';
  // 面板在把手的左边 / 上面：往右 / 往下拖变大
  const grow = side === 'left' || side === 'top' ? 1 : -1;
  const cls = y ? 'resizing-y' : 'resizing';
  return (
    <div className={`resize-handle${y ? ' y' : ''}`} role="separator" aria-orientation={y ? 'horizontal' : 'vertical'} aria-label={label} tabIndex={0}
      onPointerDown={(e) => { (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId); start.current = { p: y ? e.clientY : e.clientX, w: width }; document.body.classList.add(cls); }}
      onPointerMove={(e) => { if (!start.current) return; const d = (y ? e.clientY : e.clientX) - start.current.p; setWidth(start.current.w + grow * d); }}
      onPointerUp={() => { start.current = null; document.body.classList.remove(cls); onEnd?.(); }}
      onKeyDown={(e) => {
        const less = y ? 'ArrowUp' : 'ArrowLeft';
        const more = y ? 'ArrowDown' : 'ArrowRight';
        if (e.key === less) setWidth(width - grow * 16);
        if (e.key === more) setWidth(width + grow * 16);
      }} />
  );
}

/** 居中的对话框：点背景或按 Esc 关闭 */
export function Modal({ open, onClose, title, children, describedBy, className, onEscape, head }: {
  open: boolean; onClose: () => void; title: string; children: ReactNode;
  /** 正文的 id：读屏软件连同标题一起念 */ describedBy?: string;
  /** 加在 .modal 上（调宽度、布局） */ className?: string;
  /** Esc 先交给它：返回 true = 它处理了（比如退回上一层），不关对话框 */ onEscape?: () => boolean;
  /** 标题栏里标题后面、关闭按钮前面的内容 */ head?: ReactNode;
}) {
  const back = useRef<HTMLDivElement>(null);
  const escRef = useRef(onEscape);
  escRef.current = onEscape;
  useEffect(() => {
    if (!open) return;
    // 叠了两层对话框时，Esc 只关最上面那个
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      const all = document.querySelectorAll('.modal-back');
      if (back.current && all[all.length - 1] !== back.current) return;
      if (escRef.current?.()) return;
      onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, onClose]);
  // 关掉后焦点回到打开它的地方（还在页面上的话）。用 layout effect：里面的内容在自己的 effect 里移焦点之前就记下
  useLayoutEffect(() => {
    if (!open) return;
    const opener = document.activeElement as HTMLElement | null;
    return () => { if (opener && opener.isConnected && opener !== document.body) opener.focus({ preventScroll: true }); };
  }, [open]);
  if (!open) return null;
  // 挂到 body 上：祖先有 transform / overflow 时，fixed 的遮罩会被截成一条，盖不满整个窗口。
  // 后打开的对话框后挂上去，所以上面按 DOM 顺序找“最上面那个”仍然成立。
  return createPortal(
    <div ref={back} className="modal-back" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className={`modal${className ? ` ${className}` : ''}`} role="dialog" aria-modal="true" aria-label={title} aria-describedby={describedBy}>
        <div className="modal-head"><b className="grow">{title}</b>{head}<button type="button" className="icon-btn sm" aria-label="×" onClick={onClose}><Icon name="x" size={14} /></button></div>
        {children}
      </div>
    </div>,
    document.body,
  );
}

/** 英文里的 “word(s)” 按数量选单复数；中文没有这种写法，原样返回 */
export function plural(s: string, n: number | string | undefined): string {
  if (n === undefined || !s.includes('(s)')) return s;
  const one = Number(n) === 1;
  return s.replace(/(\w+)\(s\)/g, (_, w: string) => (one ? w : `${w}s`));
}

/** 相对时间（不带 “前/ago”）：5 分钟 / 2 h 3 min / 1 d 4 h */
export function useRel() {
  const { lang } = useT();
  return (at: number) => {
    const abs = Math.abs(at - Date.now());
    const zh = lang === 'zh';
    if (abs < 3600_000) { const m = Math.max(1, Math.round(abs / 60000)); return zh ? `${m} 分钟` : `${m} min`; }
    if (abs < 86400_000) { const h = Math.floor(abs / 3600_000); const m = Math.round((abs % 3600_000) / 60000); return zh ? `${h} 小时 ${m} 分` : `${h} h ${m} min`; }
    const d = Math.floor(abs / 86400_000); const h = Math.round((abs % 86400_000) / 3600_000);
    return zh ? `${d} 天 ${h} 小时` : `${d} d ${h} h`;
  };
}

/** 开关（替代复选框，样式接近 Codex 的设置页） */
export function Switch({ checked, onChange, label, disabled }: { checked: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <button type="button" role="switch" aria-checked={checked} aria-label={label} className="switch-btn" disabled={disabled}
      onClick={() => onChange(!checked)}>
      <span className="knob" />
    </button>
  );
}

// ---------- Markdown：marked 渲染 + DOMPurify 清理；文件路径可以点开预览 ----------

/** 任务页提供：把回复里提到的文件路径换成项目里的相对路径，并在右侧打开 */
export const PreviewContext = createContext<{
  /** line：路径后面带的行号（只有嵌在 VS Code 里、在它的编辑器里打开时用得上） */
  openFile?: (path: string, line?: number) => void;
  /** 能在项目里找到时返回相对路径，否则 null（文件列表里没有的相对路径要等服务端查过，见 track） */
  resolve?: (p: string) => string | null;
  /** 这条消息（el）里试过的路径：消息在屏幕上时去服务端查，结果变了调用 fn 一次（重新处理这条消息）。返回取消函数 */
  track?: (el: Element, raws: string[], fn: () => void) => () => void;
  rawUrl?: (p: string) => string;
  /** 在右侧面板打开网页（只有桌面应用里有） */
  openUrl?: (url: string) => void;
  /** 打开这个任务的改动（桌面应用、网页：右侧面板的“改动”；VS Code：源代码管理） */
  showChanges?: () => void;
}>({});

/** 消息里的链接在哪打开（设置 → 浏览器）；App 跟着设置更新 */
let linkPref: LinkTarget = 'local-panel';
export const setLinkTarget = (v: LinkTarget | undefined) => { linkPref = v ?? 'local-panel'; };
/** 终端里的链接也按这个设置走 */
export const getLinkTarget = () => linkPref;

const chatMd = new Marked({ gfm: true, breaks: true });
const docMd = new Marked({ gfm: true, breaks: false });

const svgIcon = (name: string) =>
  `<svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="${paths[name]}"/></svg>`;

/** 代码块加一条标题栏：语言 + 复制按钮（点击在 Markdown 的 onClick 里处理） */
function decorateCode(el: HTMLElement, plain: string, copyLabel: string) {
  for (const pre of el.querySelectorAll('pre')) {
    if (pre.parentElement?.classList.contains('code-block')) continue;
    const code = pre.querySelector('code');
    const lang = /language-([\w+#.-]+)/.exec(code?.className ?? '')?.[1];
    const box = document.createElement('div');
    box.className = 'code-block';
    const head = document.createElement('div');
    head.className = 'code-head';
    const label = document.createElement('span');
    label.className = 'code-lang';
    label.innerHTML = svgIcon('code');
    label.append(lang && lang !== 'text' && lang !== 'plaintext' ? lang : plain);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'icon-btn code-copy';
    btn.title = copyLabel;
    btn.setAttribute('aria-label', copyLabel);
    btn.innerHTML = svgIcon('copy');
    head.append(label, btn);
    pre.replaceWith(box);
    box.append(head, pre);
  }
}

export function Markdown({ text, doc, base = '' }: { text: string; doc?: boolean; base?: string }) {
  const ctx = useContext(PreviewContext);
  const { t } = useT();
  const ref = useRef<HTMLDivElement>(null);
  const html = useMemo(() => {
    const raw = (doc ? docMd : chatMd).parse(text, { async: false }) as string;
    return DOMPurify.sanitize(raw, { ADD_ATTR: ['target'], FORBID_TAGS: ['style', 'form', 'input', 'button', 'iframe', 'area', 'map'] });
  }, [text, doc]);

  // 服务端查到了之前不认识的路径（或者文件没了）：重新处理一遍（innerHTML 不变，只是重新加上文件链接）
  const [found, setFound] = useState(0);
  // 渲染后处理：外部链接在浏览器打开；项目里的文件路径变成可点的链接；相对路径的图片从项目里加载
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    // 消息里的文件路径变成可点的链接（消息自带的 data-url / data-path 不算数）；在屏幕上时去服务端查，结果变了再来一遍
    const tried = decorateLinks(el, { resolve: ctx.resolve, openUrl: !!ctx.openUrl, rawUrl: ctx.rawUrl, doc, base });
    decorateCode(el, t('code.plain'), t('msg.copy'));
    return tried.length > 0 && ctx.track ? ctx.track(el, tried, () => setFound((n) => n + 1)) : undefined;
  }, [html, ctx, base, t, found, doc]);

  return (
    <div ref={ref} className={`md${doc ? ' doc' : ''}`}
      onClick={(e) => {
        const copy = (e.target as HTMLElement).closest('.code-copy') as HTMLElement | null;
        if (copy) {
          copyText(copy.closest('.code-block')?.querySelector('pre')?.textContent?.replace(/\n$/, '') ?? '');
          copy.innerHTML = svgIcon('check');
          copy.classList.add('done');
          window.setTimeout(() => { copy.innerHTML = svgIcon('copy'); copy.classList.remove('done'); }, 1500);
          return;
        }
        const link = (e.target as HTMLElement).closest('a[data-url]') as HTMLElement | null;
        // Ctrl / Cmd 点：面板和系统浏览器对调；Shift 点照旧交给系统
        if (link?.dataset.url && ctx.openUrl && !e.shiftKey) {
          if (linkOpensInPanel(link.dataset.url, linkPref, e.ctrlKey || e.metaKey)) { e.preventDefault(); ctx.openUrl(previewUrl(link.dataset.url)); return; }
          // 交给系统浏览器：Ctrl 点 target=_blank 在有的环境里不会走新窗口，自己开
          if (e.ctrlKey || e.metaKey) { e.preventDefault(); window.open(link.dataset.url, '_blank', 'noreferrer'); return; }
        }
        const target = (e.target as HTMLElement).closest('[data-path]') as HTMLElement | null;
        if (target?.dataset.path && ctx.openFile) { e.preventDefault(); ctx.openFile(target.dataset.path, Number(target.dataset.line ?? target.closest<HTMLElement>('a[data-path]')?.dataset.line) || undefined); }
      }}
      dangerouslySetInnerHTML={{ __html: html }} />
  );
}

export function copyText(text: string) {
  // 嵌在 VS Code 里：页面自己写不了剪贴板，交给它
  if (copyInHost(text)) return;
  navigator.clipboard?.writeText(text).catch(() => {});
}

/** 远程（SSH）项目的路径：ssh://主机/路径。本机程序打不开 */
export const sshHostOf = (p: string): string | null => /^ssh:\/\/([^/\s\\]+)/i.exec(p)?.[1] ?? null;
