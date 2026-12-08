// 换着看第几次运行：‹ 2 ›。接力条右边、竖向流程图标题里共用；只有一次运行时不显示
import { useEffect, useRef, type RefObject } from 'react';
import { useT } from './i18n.ts';
import { Icon } from './ui.tsx';
import './cycleswitch.css';

export function CycleSwitch({ cycle, total, name, onPick }: {
  /** 现在显示的是第几次（从 0 开始） */
  cycle: number;
  total: number;
  /** 这次运行的流程名（悬停提示里带上） */
  name: string;
  onPick: (c: number) => void;
}) {
  const { t } = useT();
  if (total < 2) return null;
  const tip = `${t('cycle.of', { n: cycle + 1, total })}${name ? ` · ${name}` : ''}`;
  return (
    <span className="cycle-switch" role="group" aria-label={t('cycle.label')}>
      <button type="button" className="cs-btn cs-prev" disabled={cycle <= 0} aria-label={t('cycle.prev')} title={t('cycle.prev')}
        onClick={() => onPick(cycle - 1)}>
        <Icon name="chevronRight" size={12} stroke={2} />
      </button>
      {/* 位数按总数留好，换数字时不跳 */}
      <span key={cycle} className="cs-num num" title={`${tip}\n${t('cycle.wheel')}`} aria-hidden="true" style={{ minWidth: `${String(total).length}ch` }}>{cycle + 1}</span>
      {/* 读屏念完整的“第几次，共几次 · 流程名” */}
      <span className="sr-only">{tip}</span>
      <button type="button" className="cs-btn cs-next" disabled={cycle >= total - 1} aria-label={t('cycle.next')} title={t('cycle.next')}
        onClick={() => onPick(cycle + 1)}>
        <Icon name="chevronRight" size={12} stroke={2} />
      </button>
    </span>
  );
}

/** 一格滚轮（或触控板滑这么远）换一次 */
const WHEEL_STEP_PX = 50;
/** 换了以后这么久不再换：转得快、触控板惯性时不会一下跳过好几次 */
const WHEEL_COOLDOWN_MS = 200;

/**
 * 在流程图（接力条、竖向流程图）上滚动滚轮换第几次运行：往下是后一次，往上是前一次。
 * step 为 null（只有一次运行）时不管，滚轮照常滚对话；accept 返回 false 的也不管（流程图自己要滚的时候）
 */
export function useWheelCycle(ref: RefObject<HTMLElement>, step: ((d: 1 | -1) => void) | null, accept?: (e: WheelEvent) => boolean) {
  const latest = useRef({ step, accept });
  latest.current = { step, accept };
  const on = !!step;
  useEffect(() => {
    const el = ref.current;
    if (!el || !on) return;
    let acc = 0;
    let lastAt = 0;
    let until = 0;
    // React 的 onWheel 是被动的，拦不住对话跟着滚：自己挂
    const wheel = (e: WheelEvent) => {
      const { step: fn, accept: ok } = latest.current;
      if (!fn || e.ctrlKey || (ok && !ok(e))) return;
      e.preventDefault();
      const now = performance.now();
      // 刚切过：触控板的惯性还在滚时一直往后推，一次划动只切一次（停一下再滚才切下一个）
      if (now < until) { until = now + WHEEL_COOLDOWN_MS; lastAt = now; acc = 0; return; }
      if (now - lastAt > 300) acc = 0;
      lastAt = now;
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
      acc += (Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX) * unit;
      if (Math.abs(acc) < WHEEL_STEP_PX) return;
      fn(acc > 0 ? 1 : -1);
      acc = 0;
      until = now + WHEEL_COOLDOWN_MS;
    };
    el.addEventListener('wheel', wheel, { passive: false });
    return () => el.removeEventListener('wheel', wheel);
  }, [ref, on]);
}
