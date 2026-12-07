// 全局快捷键：一个 keydown 监听（App 里装一次），组件用 useShortcut 注册处理函数；同一个命令后挂上的、开着的那个生效。
import { useEffect, useRef, useSyncExternalStore } from 'react';
import { comboText, effectiveBindings, commandOf, eventToCombo, hasCommandModifier, matchCommands, type Overrides } from './shortcuts.ts';
import { desktop } from './ui.tsx';

/** Mac：桌面外壳报的平台，浏览器里看 navigator.platform */
export const isMac = () => (desktop?.platform ? desktop.platform === 'darwin' : /mac/i.test(navigator.platform));
/** Linux 桌面（桌面外壳报的平台；浏览器里看 navigator.platform，Android 不算） */
export const isLinux = () => (desktop?.platform ? desktop.platform === 'linux' : /linux/i.test(navigator.platform) && !/android/i.test(navigator.userAgent));

// ---------- 设置里改过的快捷键（App 从状态里同步过来） ----------

let overrides: Overrides = undefined;
const subs = new Set<() => void>();
export function setShortcutOverrides(o: Overrides) {
  if (o === overrides) return;
  overrides = o;
  subs.forEach((f) => f());
}
const subscribe = (f: () => void) => { subs.add(f); return () => { subs.delete(f); }; };
export const getShortcutOverrides = () => overrides;
export const useShortcutOverrides = () => useSyncExternalStore(subscribe, getShortcutOverrides);

/** 第一个组合键的文字（⌘⇧F / Ctrl+Shift+F）；没分配时是空字符串 */
export function useShortcutLabel(id: string): string {
  const o = useShortcutOverrides();
  const cmd = commandOf(id);
  const first = cmd ? effectiveBindings(cmd, o)[0] : undefined;
  return first ? comboText(first, isMac()) : '';
}

/** 菜单行右边的快捷键标签；没分配时不显示 */
export function ShortcutKbd({ id }: { id: string }) {
  const label = useShortcutLabel(id);
  return label ? <kbd className="kbd">{label}</kbd> : null;
}

// ---------- 录制中：设置页在录新的组合键时全局快捷键不触发 ----------

let recording = 0;
export function setRecording(on: boolean) { recording = Math.max(0, recording + (on ? 1 : -1)); }

// ---------- 处理函数 ----------

/** 返回 false = 这次不处理（比如条件不满足），按键照常传下去 */
export type ShortcutHandler = (e: KeyboardEvent, binding: string) => boolean | void;
interface Entry { fn: { current: ShortcutHandler } }
const handlers = new Map<string, Entry[]>();

/** 注册命令的处理函数；enabled 为 false 时不挂。同一个命令有几个时，后挂上的先试 */
export function useShortcut(id: string, handler: ShortcutHandler, enabled = true) {
  const fn = useRef(handler);
  fn.current = handler;
  useEffect(() => {
    if (!enabled) return;
    const entry: Entry = { fn };
    const list = handlers.get(id) ?? [];
    list.push(entry);
    handlers.set(id, list);
    return () => {
      const l = handlers.get(id);
      if (!l) return;
      const i = l.indexOf(entry);
      if (i >= 0) l.splice(i, 1);
    };
  }, [id, enabled]);
}

const isEditable = (el: Element | null) => el instanceof HTMLElement && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));

function onKeyDown(e: KeyboardEvent) {
  if (recording > 0 || e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
  // 对话框开着时不动后面的页面
  if (document.querySelector('[aria-modal="true"]')) return;
  const mac = isMac();
  const combo = eventToCombo(e, mac);
  if (!combo) return;
  const hits = matchCommands(combo, overrides, mac);
  if (!hits.length) return;
  const target = e.target instanceof Element ? e.target : null;
  // 在输入框、菜单、列表里：只认带 Mod / Ctrl / Alt 的（Mac 上 ⌥ 不算），单独的 [ 照样能打字、菜单里的字母键照常用
  const local = isEditable(target) || !!target?.closest('[role="menu"],[role="listbox"],[role="dialog"]');
  for (const { cmd, binding } of hits) {
    if (local && !hasCommandModifier(binding, mac)) continue;
    const list = handlers.get(cmd.id);
    if (!list?.length) continue;
    // 开关类的命令按住不放时不重复触发（但也不让浏览器拿去用）
    if (e.repeat && !cmd.repeat) { e.preventDefault(); return; }
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i].fn.current(e, binding) === false) continue;
      e.preventDefault();
      e.stopPropagation();
      return;
    }
  }
}

let installed = false;
/** 装上全局监听（只装一次） */
export function installShortcuts() {
  if (installed) return;
  installed = true;
  window.addEventListener('keydown', onKeyDown);
}
