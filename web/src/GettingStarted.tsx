// 首页项目卡片下面的“开始使用”小清单：四项按状态自己打勾，没做的点了直接去做；可以隐藏。
// 向导是“稍后 / 跳过”关掉的，第一行是“完成设置”，点了接着向导上次那步。
import type { AppState } from '../../shared/types.ts';
import { api } from './api.ts';
import { useT } from './i18n.ts';
import { CHECK_IDS, WIZARD_STEPS, checklist, checklistVisible, doneCount, hideChecklistPatch, needsFinish, resumeStep, type CheckId } from './onboardingFlow.ts';
import { Icon } from './ui.tsx';
import './onboarding.css';

export function GettingStarted({ state, actions, onFinishSetup }: {
  state: AppState;
  /** 没做的那一项点了做什么 */
  actions: Record<CheckId, () => void>;
  /** 重新打开向导 */
  onFinishSetup: () => void;
}) {
  const { t } = useT();
  const ob = state.settings.onboarding;
  const items = checklist(state);
  if (!checklistVisible(ob, items)) return null;
  const n = doneCount(items);
  const hide = () => api.settings({ onboarding: hideChecklistPatch(ob) }).catch(() => {});
  return (
    <section className="gs-card" aria-labelledby="gs-title">
      <div className="gs-head">
        <span id="gs-title" className="gs-title">{t('onb.gs.title')}</span>
        <span className="gs-count">{t('onb.gs.count', { n, total: CHECK_IDS.length })}</span>
        <span className="spacer" />
        <button type="button" className="btn sm ghost" onClick={hide}>{t('onb.gs.hide')}</button>
      </div>
      <div className="gs-bar" aria-hidden="true"><span style={{ width: `${(n / CHECK_IDS.length) * 100}%` }} /></div>
      <ul className="gs-list">
        {needsFinish(ob) && (
          <li>
            <button type="button" className="gs-row gs-finish" onClick={onFinishSetup}>
              <span className="gs-mark todo" aria-hidden="true"><Icon name="arrowRight" size={11} /></span>
              <span className="grow">{t('onb.gs.finish')}</span>
              <span className="gs-meta">{t('onb.stepOf', { n: resumeStep(ob) + 1, total: WIZARD_STEPS })}</span>
              <Icon name="chevronRight" size={13} className="gs-chev" />
            </button>
          </li>
        )}
        {CHECK_IDS.map((k) => (
          <li key={k}>
            {items[k] ? (
              <span className="gs-row done">
                <span className="gs-mark ok" aria-hidden="true"><Icon name="check" size={11} stroke={2.2} /></span>
                <span className="grow">{t(`onb.gs.${k}`)}</span>
                <span className="sr-only">{t('onb.gs.doneSr')}</span>
              </span>
            ) : (
              <button type="button" className="gs-row" onClick={actions[k]}>
                <span className="gs-mark" aria-hidden="true" />
                <span className="grow">{t(`onb.gs.${k}`)}</span>
                <span className="gs-meta">{t(`onb.gs.${k}Go`)}</span>
                <Icon name="chevronRight" size={13} className="gs-chev" />
              </button>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
