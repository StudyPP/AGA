// 首页项目卡片上的“项目文件夹 / 独立副本”小菜单：新任务直接在项目文件夹里改，还是在独立副本（git worktree）里改。
// 每个项目记住上次的选择（settings.worktreeByProject），没选过用设置里的默认；建好任务后不能再换（写在按钮的悬停提示里）。
// 菜单只有两行（名字 + 一行不截断的短说明），选了独立副本时多一行“带上未提交的改动”开关
// （旁边的起点选了别的分支时这一行灰掉：未提交的改动属于当前分支）。
import { useEffect, useRef, useState } from 'react';
import type { ProjectWorktreeSupport } from '../../shared/types.ts';
import { useT } from './i18n.ts';
import { Icon, MenuCheck, useMenuNav } from './ui.tsx';
import { useFixedPlace } from './git/BranchPicker.tsx';
import { worktreeOffReason } from './worktree.ts';

export function WorktreeMini({ support, on, carry, carryOff, onChange, onCarry }: {
  /** 项目能不能用独立副本（ProjectInfo.worktree） */
  support: ProjectWorktreeSupport | undefined;
  /** 当前选的是独立副本 */
  on: boolean;
  /** 带上未提交的改动（设置里的 worktreeCarry） */
  carry: boolean;
  /** 不能带上未提交的改动的原因（i18n 键）：起点选了别的分支 */
  carryOff?: string | null;
  onChange: (on: boolean) => void;
  onCarry: (v: boolean) => void;
}) {
  const { t } = useT();
  const [open, setOpen] = useState(false);
  const menu = useMenuNav(open);
  const wrap = useRef<HTMLSpanElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const off = worktreeOffReason(support);
  const active = on && !off;
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (!wrap.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);
  const pos = useFixedPlace(open, btn, menu, [active], 300);
  const label = active ? t('wt.mini.on') : t('wt.mini.off');
  const close = () => { setOpen(false); btn.current?.focus(); };
  const pick = (v: boolean) => { onChange(v); if (!v) close(); };
  const carryOn = carry && !carryOff;
  const toggleCarry = () => { if (!carryOff) onCarry(!carry); };
  return (
    <span ref={wrap} className="pop-anchor pc-anchor">
      <button ref={btn} type="button" className={`pc-mini pc-wt${active ? ' on' : ''}`} aria-haspopup="menu" aria-expanded={open}
        aria-label={t('wt.mini.aria', { where: label })} aria-disabled={off ? true : undefined} title={off ? t(off) : t('wt.mini.tip')}
        onClick={() => { if (!off) setOpen(!open); }}>
        <Icon name={active ? 'worktree' : 'folder'} size={14} /><span className="pc-env">{label}</span>
        {!off && <Icon name="chevronDown" size={10} className="pc-chev" />}
      </button>
      {open && (
        <div ref={menu} role="menu" aria-label={t('wt.mini.aria', { where: label })} style={{ ...pos, width: 300 }}
          className={`pop pc-pop pc-fixed wt-menu ${pos.bottom != null ? 'up' : 'down'}`}
          onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); } }}>
          <button type="button" role="menuitemradio" aria-checked={!active} className="menu-row two" tabIndex={-1} data-label={t('wt.menu.direct')} onClick={() => pick(false)}>
            <Icon name="folder" size={16} />
            <span className="label col"><span>{t('wt.menu.direct')}</span><span className="mi-hint">{t('wt.menu.directHint')}</span></span>
            {!active && <MenuCheck />}
          </button>
          <button type="button" role="menuitemradio" aria-checked={active} className="menu-row two" tabIndex={-1} data-label={t('wt.menu.worktree')} onClick={() => pick(true)}>
            <Icon name="worktree" size={16} />
            <span className="label col"><span>{t('wt.menu.worktree')}</span><span className="mi-hint">{t('wt.menu.worktreeHint')}</span></span>
            {active && <MenuCheck />}
          </button>
          {active && (
            <>
              <div className="menu-sep" />
              {/* 一行就够：说明放在悬停提示里 */}
              <div role="menuitemcheckbox" aria-checked={carryOn} aria-disabled={carryOff ? true : undefined} tabIndex={-1} className="menu-row switch-row" data-label={t('wt.menu.carry')}
                title={carryOff ? t(carryOff) : t('wt.menu.carryHint')}
                onClick={toggleCarry}
                onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleCarry(); } }}>
                <span className="label">{t('wt.menu.carry')}</span>
                {/* 开关只是显示（不能单独聚焦、读屏软件也不读）；整行是唯一能操作的，点哪里都切换 */}
                <span className="row-switch" aria-hidden="true">
                  <span className={`switch-btn${carryOn ? ' on' : ''}`}><span className="knob" /></span>
                </span>
              </div>
            </>
          )}
        </div>
      )}
    </span>
  );
}
