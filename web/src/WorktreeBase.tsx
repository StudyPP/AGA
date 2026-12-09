// 首页项目卡片上选了独立副本时，分支那一格换成这个小菜单：新副本从哪个本地分支开始（不切换项目的分支）。当前分支排第一、也是默认；
// 选了别的分支时，旁边菜单里的“带上未提交的改动”灰掉（服务端也不会带）。只在这一页记住，不存进设置。
import { useEffect, useRef, useState } from 'react';
import { api } from './api.ts';
import { errorText, useT } from './i18n.ts';
import { Icon, MenuCheck, useMenuNav } from './ui.tsx';
import { useFixedPlace } from './git/BranchPicker.tsx';
import { baseChoices } from './worktree.ts';

export function WorktreeBase({ path, current, value, onChange, notify }: {
  path: string;
  /** 项目当前的分支（分离的 HEAD 时没有） */
  current: string | undefined;
  /** 选的起点；null = 当前分支 */
  value: string | null;
  onChange: (b: string | null) => void;
  notify: (m: string) => void;
}) {
  const { t } = useT();
  const [open, setOpen] = useState(false);
  const [list, setList] = useState<string[] | null>(null);
  const menu = useMenuNav(open && !!list);
  const wrap = useRef<HTMLSpanElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const pos = useFixedPlace(open, btn, menu, [list?.length], 240);
  const chosen = value && value !== current ? value : null;
  const name = chosen ?? current ?? 'HEAD';
  useEffect(() => {
    if (!open) return;
    let alive = true;
    setList(null);
    api.branches(path).then((l) => { if (alive) setList(baseChoices(l.branches, l.current ?? current)); })
      .catch((e) => { if (alive) { setOpen(false); notify(errorText(t, e?.message ?? String(e))); } });
    const onDown = (e: MouseEvent) => { if (!wrap.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', onDown);
    return () => { alive = false; document.removeEventListener('mousedown', onDown); };
  }, [open]);
  const close = () => { setOpen(false); btn.current?.focus(); };
  const pick = (b: string | null) => { onChange(b && b !== current ? b : null); close(); };
  return (
    <span ref={wrap} className="pop-anchor pc-anchor">
      <button ref={btn} type="button" className={`pc-mini pc-wt-base${chosen ? ' other' : ''}`} aria-haspopup="menu" aria-expanded={open}
        aria-label={t('wt.base.aria', { branch: name })} title={t('wt.base.tip')} onClick={() => setOpen(!open)}>
        <Icon name="branch" size={14} />
        <span className="pc-branch">{name}</span>
        <Icon name="chevronDown" size={10} className="pc-chev" />
      </button>
      {open && (
        <div ref={menu} role="menu" aria-label={t('wt.base.tip')} style={{ ...pos, width: 240 }}
          className={`pop pc-pop pc-fixed pc-branches wt-base-menu ${pos.bottom != null ? 'up' : 'down'}`}
          onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); } }}>
          {!list ? <div className="pc-loading"><span className="pc-spin" aria-hidden="true" /></div> : (
            <div className="pc-blist">
              {/* 分离的 HEAD：第一行是 HEAD 本身（默认） */}
              {!current && (
                <button type="button" role="menuitemradio" aria-checked={!chosen} className="menu-row" tabIndex={-1} data-label="HEAD" onClick={() => pick(null)}>
                  <span className="label pc-bname">HEAD</span>
                  <span className="wt-base-cur">{t('wt.base.current')}</span>
                  {!chosen && <MenuCheck />}
                </button>
              )}
              {list.map((b) => {
                const sel = b === (chosen ?? current);
                return (
                  <button key={b} type="button" role="menuitemradio" aria-checked={sel} className="menu-row" tabIndex={-1} title={b} data-label={b}
                    onClick={() => pick(b)}>
                    <span className="label pc-bname">{b}</span>
                    {b === current && <span className="wt-base-cur">{t('wt.base.current')}</span>}
                    {sel && <MenuCheck />}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}
    </span>
  );
}
