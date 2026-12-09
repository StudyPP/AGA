// PowerPoint：左边是页列表（面板窄时变成下拉框），右边是这一页的文本框、表格和备注。
import { useState } from 'react';
import type { PptxModel } from '../../../../shared/officeEdit.ts';
import { useT } from '../../i18n.ts';
import { TableGrid } from './DocEditor.tsx';
import { ParaList, type ParaDraft } from './ParaList.tsx';

export function SlidesEditor({ model, draft, onChange }: { model: PptxModel; draft: ParaDraft; onChange: (patch: Record<string, string[] | null>) => void }) {
  const { t } = useT();
  const [cur, setCur] = useState(0);
  const slide = model.slides[cur] ?? model.slides[0];
  // 改过的页：页列表上带一个小圆点
  const touched = (n: number) => Object.keys(draft).some((id) => id.startsWith(`s${n}:`) || id.startsWith(`n${n}:`));
  const label = (s: PptxModel['slides'][number]) => `${s.n}  ${s.title || t('oe.slide', { n: s.n })}${s.hidden ? ` (${t('oe.hidden')})` : ''}`;
  return (
    // 面板窄于 520px 时页列表变成下拉框（office.css 里的容器查询选显示哪个）
    <div className="oe-slides">
      <select className="oe-slide-select" value={cur} onChange={(e) => setCur(Number(e.target.value))} aria-label={t('oe.slide', { n: '' })}>
          {model.slides.map((s, i) => <option key={s.n} value={i}>{touched(s.n) ? '• ' : ''}{label(s)}</option>)}
      </select>
      <nav className="oe-slide-list">
          {model.slides.map((s, i) => (
            <button key={s.n} type="button" aria-pressed={i === cur} className={s.hidden ? 'hidden-slide' : ''} onClick={() => setCur(i)}>
              <span className="n">{s.n}</span><span className="ellipsis grow">{s.title || t('oe.slide', { n: s.n })}</span>
              {touched(s.n) && <span className="unsaved-dot" />}
            </button>
          ))}
          {model.truncated > 0 && <div className="oe-note">{t('oe.moreSlides', { n: model.truncated })}</div>}
      </nav>
      {slide && (
        <div className="oe-slide">
          <div className="oe-slide-head">{t('oe.slide', { n: slide.n })}{slide.hidden ? ` · ${t('oe.hidden')}` : ''}</div>
          {model.hasAtoms && <div className="oe-note">{t('oe.atomsNote')}</div>}
          {!slide.boxes.some((b) => b.label !== 'notes') && <div className="oe-note">{t('oe.emptySlide')}</div>}
          {slide.boxes.filter((b) => b.label !== 'notes').map((b) => (
            <div key={b.id} className={`oe-box box-${b.label}`}>
              <div className="oe-box-label">{t(`oe.label.${b.label}`)}</div>
              {b.paras && <ParaList paras={b.paras} draft={draft} onChange={onChange} className="oe-box-body" />}
              {b.table && <TableGrid table={b.table} draft={draft} onChange={onChange} />}
            </div>
          ))}
          {slide.skipped > 0 && <div className="oe-note">{t('oe.skipped', { n: slide.skipped })}</div>}
          {slide.boxes.filter((b) => b.label === 'notes').map((b) => (
            <details key={b.id} className="oe-notes" open={Object.keys(draft).some((id) => id.startsWith(`n${slide.n}:`))}>
              <summary>{t('oe.notes')}</summary>
              {b.paras && <ParaList paras={b.paras} draft={draft} onChange={onChange} className="oe-box-body" />}
            </details>
          ))}
        </div>
      )}
    </div>
  );
}
