// 减少动画：设置里的 跟随系统 / 开 / 关 → <html> 上的 reduce-motion 类。
// 设置要等服务端推送才有，开场动画在那之前就要决定放不放，所以本机再记一份。
import type { ReduceMotion } from '../../shared/types.ts';

const KEY = 'aga.reduceMotion';

const systemReduced = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

/** 设置值（没有时用上次记下的）是否意味着要减少动画 */
export function wantsReduced(pref: ReduceMotion | undefined, system = systemReduced()): boolean {
  const p = pref ?? 'system';
  return p === 'on' || (p === 'system' && system);
}

/** 上次记下的设置（服务端设置还没到时用） */
export function savedReduceMotion(): ReduceMotion {
  try {
    const v = localStorage.getItem(KEY);
    return v === 'on' || v === 'off' ? v : 'system';
  } catch { return 'system'; }
}

/** 现在要不要减少动画：看 <html> 上的类；还没设置过类时按记下的设置和系统算 */
export function motionReduced(): boolean {
  const el = document.documentElement;
  if (el.classList.contains('reduce-motion')) return true;
  if (el.dataset.motion === 'set') return false;
  return wantsReduced(savedReduceMotion());
}

// 设置到之前先按上次记下的设置加上类：CSS 只看这个类（不直接用 @media），设置里的 开 / 关 才能覆盖系统
if (typeof document !== 'undefined') document.documentElement.classList.toggle('reduce-motion', wantsReduced(savedReduceMotion()));

/** 按设置切换 <html> 的类，并记下设置；返回取消监听系统变化的函数 */
export function applyReduceMotion(pref: ReduceMotion | undefined): () => void {
  const p = pref ?? 'system';
  try { localStorage.setItem(KEY, p); } catch { /* 无痕模式 */ }
  const el = document.documentElement;
  el.dataset.motion = 'set';
  const set = () => el.classList.toggle('reduce-motion', wantsReduced(p));
  set();
  if (p !== 'system' || typeof matchMedia !== 'function') return () => {};
  const mq = matchMedia('(prefers-reduced-motion: reduce)');
  mq.addEventListener?.('change', set);
  return () => mq.removeEventListener?.('change', set);
}
