// Word / PowerPoint 共用：一组连续的段落（正文里连着的几段、一个表格格子、一个文本框）。
// 每段一个自动长高的输入框：Enter 拆段、Shift+Enter 段内换行、段首 Backspace 和上一段合并、Tab 插入制表符。
// 图片、页码等原子在文字里是 U+FFFC（很多字体里看不见），界面上换成 ▢ 显示，不能删也不能新加。
import { useLayoutEffect, useRef, useState } from 'react';
import { ATOM, type TextPara } from '../../../../shared/officeEdit.ts';
import { useT } from '../../i18n.ts';
import { Icon } from '../../ui.tsx';

export type ParaDraft = Record<string, string[]>;

const atoms = (s: string) => s.split(ATOM).length - 1;
/** 原子在界面上的样子 */
export const SHOW_ATOM = '▢';
const shown = (s: string) => s.replaceAll(ATOM, SHOW_ATOM);
const stored = (s: string) => s.replaceAll(SHOW_ATOM, ATOM);

/** 下一次渲染后把光标放到哪 */
let pendingFocus: { key: string; pos: number } | null = null;

export function ParaList({ paras, draft, onChange, className }: {
  paras: TextPara[];
  draft: ParaDraft;
  /** 改了哪些段：id → texts（和原文一样时传 null，表示没改） */
  onChange: (patch: Record<string, string[] | null>) => void;
  className?: string;
}) {
  const textsOf = (p: TextPara) => draft[p.id] ?? [p.text];
  const set = (patch: Record<string, string[]>) => {
    const out: Record<string, string[] | null> = {};
    for (const [id, texts] of Object.entries(patch)) {
      const p = paras.find((x) => x.id === id)!;
      out[id] = texts.length === 1 && texts[0] === p.text ? null : texts;
    }
    onChange(out);
  };
  return (
    <div className={className}>
      {paras.map((p, i) => {
        const texts = textsOf(p);
        if (p.lock) return <LockedPara key={p.id} p={p} />;
        if (!texts.length) return null;
        return texts.map((text, k) => (
          <ParaInput key={`${p.id}#${k}`} k={`${p.id}#${k}`} p={p} text={text} changed={!!draft[p.id]}
            onText={(v) => {
              const next = [...texts]; next[k] = v;
              // 原子不能删、不能挪到新段里
              const total = next.reduce((n, s) => n + atoms(s), 0);
              if (total !== atoms(p.text) || next.slice(1).some((s) => s.includes(ATOM))) return false;
              set({ [p.id]: next });
              return true;
            }}
            onSplit={(pos) => {
              const before = text.slice(0, pos), after = text.slice(pos);
              if (after.includes(ATOM)) return false;
              const next = [...texts.slice(0, k), before, after, ...texts.slice(k + 1)];
              pendingFocus = { key: `${p.id}#${k + 1}`, pos: 0 };
              set({ [p.id]: next });
              return true;
            }}
            onMergeUp={() => {
              if (k > 0) {
                const prev = texts[k - 1];
                const next = [...texts.slice(0, k - 1), prev + text, ...texts.slice(k + 1)];
                pendingFocus = { key: `${p.id}#${k - 1}`, pos: prev.length };
                set({ [p.id]: next });
                return true;
              }
              // 和上一段（同一组里、没删掉的）合并：本段删掉，文字接到上一段末尾
              if (!p.canDelete) return false;
              let j = i - 1;
              while (j >= 0 && !paras[j].lock && !textsOf(paras[j]).length) j--;
              const q = paras[j];
              if (!q || q.lock) return false;
              const qt = textsOf(q);
              if (texts.slice(1).some((s) => s.includes(ATOM))) return false;
              const last = qt[qt.length - 1];
              pendingFocus = { key: `${q.id}#${qt.length - 1}`, pos: last.length };
              set({ [q.id]: [...qt.slice(0, -1), last + texts[0], ...texts.slice(1)], [p.id]: [] });
              return true;
            }} />
        ));
      })}
    </div>
  );
}

function LockedPara({ p }: { p: TextPara }) {
  const { t } = useT();
  return (
    <div className={`oe-p oe-locked${p.look ? ` look-${p.look}` : ''}`} title={t(`oe.lock.${p.lock}`)}>
      <Icon name="shield" size={12} /><span>{shown(p.text) || ' '}</span>
    </div>
  );
}

function ParaInput({ k, p, text, changed, onText, onSplit, onMergeUp }: {
  k: string; p: TextPara; text: string; changed: boolean;
  onText: (v: string) => boolean;
  onSplit: (pos: number) => boolean;
  onMergeUp: () => boolean;
}) {
  const { t } = useT();
  const ref = useRef<HTMLTextAreaElement>(null);
  const [blocked, setBlocked] = useState(false);
  useLayoutEffect(() => {
    if (pendingFocus?.key === k && ref.current) {
      const pos = pendingFocus.pos;
      pendingFocus = null;
      ref.current.focus();
      ref.current.setSelectionRange(pos, pos);
    }
  });
  const flash = () => { setBlocked(true); window.setTimeout(() => setBlocked(false), 2200); };
  return (
    <div className={`oe-p${p.look ? ` look-${p.look}` : ''}${p.align ? ` align-${p.align}` : ''}${changed ? ' changed' : ''}`}>
      <textarea ref={ref} className="oe-input" value={shown(text)} rows={1} spellCheck={false} data-para={k}
        aria-label={shown(text).slice(0, 40) || t('oe.label.text')}
        onChange={(e) => { if (!onText(stored(e.target.value.replace(/\r/g, '')))) flash(); }}
        onPaste={(e) => {
          // 只收纯文本；换行在 Word 里是段内换行（要拆段请按 Enter）
          const s = e.clipboardData.getData('text/plain');
          if (!s) return;
          e.preventDefault();
          const el = e.currentTarget;
          const clean = s.replace(/\r\n?/g, '\n').replaceAll(ATOM, '').replaceAll(SHOW_ATOM, '');
          const next = text.slice(0, el.selectionStart) + clean + text.slice(el.selectionEnd);
          const pos = el.selectionStart + clean.length;
          if (onText(next)) requestAnimationFrame(() => el.setSelectionRange(pos, pos)); else flash();
        }}
        onKeyDown={(e) => {
          const el = e.currentTarget;
          if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            if (el.selectionStart !== el.selectionEnd) return;
            if (!onSplit(el.selectionStart)) flash();
            return;
          }
          if (e.key === 'Backspace' && el.selectionStart === 0 && el.selectionEnd === 0) {
            e.preventDefault();
            onMergeUp();
            return;
          }
          if (e.key === 'Tab' && !e.ctrlKey && !e.altKey && !e.shiftKey) {
            e.preventDefault();
            const a = el.selectionStart, b = el.selectionEnd;
            if (onText(text.slice(0, a) + '\t' + text.slice(b))) requestAnimationFrame(() => el.setSelectionRange(a + 1, a + 1));
          }
        }} />
      {blocked && <div className="oe-blocked" role="status">{t('oe.atomBlocked')}</div>}
    </div>
  );
}
