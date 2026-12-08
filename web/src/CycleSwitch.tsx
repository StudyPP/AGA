// 换着看第几次运行：‹ 2 ›。接力条右边、竖向流程图标题里共用；只有一次运行时不显示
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
      <span key={cycle} className="cs-num num" title={tip} aria-hidden="true" style={{ minWidth: `${String(total).length}ch` }}>{cycle + 1}</span>
      {/* 读屏念完整的“第几次，共几次 · 流程名” */}
      <span className="sr-only">{tip}</span>
      <button type="button" className="cs-btn cs-next" disabled={cycle >= total - 1} aria-label={t('cycle.next')} title={t('cycle.next')}
        onClick={() => onPick(cycle + 1)}>
        <Icon name="chevronRight" size={12} stroke={2} />
      </button>
    </span>
  );
}
