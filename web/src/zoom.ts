// 界面缩放（Ctrl + / Ctrl - / Ctrl 0，Mac 上是 Cmd）和字号。都只存在本机（localStorage）。
import { useEffect, useState } from 'react';
import { desktop } from './ui.tsx';

const STEPS = [0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2];
const KEY = 'aga.zoom';
const EVENT = 'aga-zoom';

export const getZoom = () => {
  const z = Number(localStorage.getItem(KEY));
  return STEPS.includes(z) ? z : 1;
};

function apply(z: number) {
  // 桌面应用用 Electron 的缩放；在浏览器里用 CSS zoom（浏览器自己的 Ctrl +/- 也照常可用）
  if (desktop?.setZoom) desktop.setZoom(z);
  else document.documentElement.style.zoom = z === 1 ? '' : String(z);
}

export function setZoom(z: number) {
  const next = STEPS.reduce((a, b) => (Math.abs(b - z) < Math.abs(a - z) ? b : a));
  localStorage.setItem(KEY, String(next));
  apply(next);
  window.dispatchEvent(new CustomEvent(EVENT, { detail: next }));
}

/** dir: 1 放大，-1 缩小，0 还原 */
export function stepZoom(dir: number) {
  if (dir === 0) return setZoom(1);
  const i = STEPS.indexOf(getZoom());
  setZoom(STEPS[Math.min(STEPS.length - 1, Math.max(0, i + dir))]);
}

export function useZoom(): [number, (z: number) => void] {
  const [z, setZ] = useState(getZoom);
  useEffect(() => {
    const on = (e: Event) => setZ((e as CustomEvent<number>).detail);
    window.addEventListener(EVENT, on);
    return () => window.removeEventListener(EVENT, on);
  }, []);
  return [z, setZoom];
}

/** 启动时：还原上次的缩放；桌面应用里接管快捷键（Windows 没有菜单，Mac 的菜单发过来） */
export function initZoom(onChange?: (z: number) => void) {
  apply(getZoom());
  if (onChange) window.addEventListener(EVENT, (e) => onChange((e as CustomEvent<number>).detail));
  if (!desktop) return;
  desktop.onZoom?.((dir) => stepZoom(dir));
  // Ctrl + 滚轮（触控板双指缩放也是这个事件，来得很密：隔一会儿才算一步）
  let last = 0;
  window.addEventListener('wheel', (e) => {
    if (!e.ctrlKey || e.deltaY === 0) return;
    e.preventDefault();
    if (e.timeStamp - last < 180) return;
    last = e.timeStamp;
    stepZoom(e.deltaY < 0 ? 1 : -1);
  }, { passive: false });
  // Mac 的 Cmd +/- 由菜单发过来
  if (desktop.platform === 'darwin') return;
  window.addEventListener('keydown', (e) => {
    if (!e.ctrlKey || e.altKey || e.metaKey) return;
    const dir = e.key === '=' || e.key === '+' || e.code === 'NumpadAdd' ? 1 : e.key === '-' || e.key === '_' || e.code === 'NumpadSubtract' ? -1 : e.key === '0' || e.code === 'Numpad0' ? 0 : null;
    if (dir === null) return;
    e.preventDefault();
    stepZoom(dir);
  });
}

// ---------- 字号 ----------

export const FONT_SCALES = [0.9, 1, 1.1, 1.2] as const;

export function useFontScale(): [number, (v: number) => void] {
  const [fs, setFs] = useState(() => {
    const v = Number(localStorage.getItem('aga.fontScale'));
    return (FONT_SCALES as readonly number[]).includes(v) ? v : 1;
  });
  useEffect(() => {
    localStorage.setItem('aga.fontScale', String(fs));
    document.documentElement.style.setProperty('--fs', String(fs));
  }, [fs]);
  return [fs, setFs];
}
