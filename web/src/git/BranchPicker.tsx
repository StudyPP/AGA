// 分支菜单：首页项目卡片和 Git 视图共用。本地分支（当前的打勾）；首页是“新建分支…”就地输入，
// Git 视图多一个搜索框，输入的名字没有时出现“新建分支 <名字>”。切换的拒绝（有改动、未跟踪文件冲突、任务在跑）都由服务端判断。
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react';
import type { BranchList } from '../api.ts';
import { errorText, useT } from '../i18n.ts';
import { Icon, MenuCheck, useMenuNav } from '../ui.tsx';
import { canCreateBranch, filterBranches, gitErrorText, normBranch } from './model.ts';

/**
 * 固定定位的弹出菜单：贴在按钮下面（不被滚动区域裁掉），下面放不下而上面更宽时翻到上面，太长就在菜单里滚动。
 * align = right 时菜单右边和按钮右边对齐（面板右上角的“…”）
 */
export function useFixedPlace(open: boolean, btn: RefObject<HTMLElement | null>, menu: RefObject<HTMLElement | null>, deps: unknown[], width = 260, align: 'left' | 'right' = 'left'): CSSProperties {
  const [pos, setPos] = useState<CSSProperties>({});
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const a = btn.current?.getBoundingClientRect();
      const m = menu.current;
      if (!a || !m) return;
      const need = m.scrollHeight;
      const below = window.innerHeight - a.bottom - 18;
      const above = a.top - 18;
      const left = Math.max(8, Math.min(align === 'right' ? a.right - width : a.left, window.innerWidth - width - 8));
      setPos(need > below && above > below
        ? { left, bottom: window.innerHeight - a.top + 6, maxHeight: above }
        : { left, top: a.bottom + 6, maxHeight: below });
    };
    place();
    window.addEventListener('resize', place);
    document.addEventListener('scroll', place, true);
    return () => { window.removeEventListener('resize', place); document.removeEventListener('scroll', place, true); };
  }, [open, ...deps]);
  return pos;
}

export interface BranchPickerProps {
  /** 按钮上显示的文字（当前分支、分离的 HEAD……） */
  label: string;
  /** 读屏用的按钮名 */
  ariaLabel: string;
  title?: string;
  load: () => Promise<BranchList>;
  switchTo: (name: string) => Promise<unknown>;
  create: (name: string) => Promise<unknown>;
  /** 切换 / 新建成功之后 */
  onChanged: () => void;
  /** 列分支失败（菜单关掉，交给外面提示） */
  onLoadError: (code: string) => void;
  /** Git 视图：带搜索框和“新建分支 <名字>” */
  search?: boolean;
  /** 按钮的样式：首页是 pc-mini，Git 视图是 git-branch-btn */
  variant: 'home' | 'git';
  disabled?: boolean;
  icon?: ReactNode;
  /** 不能切换 / 新建分支的原因（独立副本任务）：分支照样列出，只是不能点 */
  lockReason?: string | null;
}

export function BranchPicker({ label, ariaLabel, title, load, switchTo, create, onChanged, onLoadError, search, variant, disabled, icon, lockReason }: BranchPickerProps) {
  const { t } = useT();
  const [open, setOpen] = useState(false);
  const [list, setList] = useState<BranchList | null>(null);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const [q, setQ] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const menu = useMenuNav(open && !!list);
  const wrap = useRef<HTMLSpanElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const width = search ? 280 : 260;
  const pos = useFixedPlace(open, btn, menu, [list?.branches.length, adding, err, q], width);
  useEffect(() => {
    setAdding(false); setName(''); setQ(''); setErr(null); setBusy(null);
    if (!open) return;
    let alive = true;
    setList(null);
    load().then((l) => { if (alive) setList(l); })
      .catch((e) => { if (alive) { setOpen(false); onLoadError(e?.message ?? String(e)); } });
    const onDown = (e: MouseEvent) => { if (!wrap.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', onDown);
    return () => { alive = false; document.removeEventListener('mousedown', onDown); };
  }, [open]);
  const close = () => { setOpen(false); btn.current?.focus(); };
  const run = (key: string, p: () => Promise<unknown>) => {
    setBusy(key); setErr(null);
    // 首页沿用原来的通用错误文案
    const text = (code: string) => (variant === 'home' ? errorText(t, code) : gitErrorText(t, code));
    p().then(() => { close(); onChanged(); }).catch((e) => setErr(text(e?.message ?? String(e)))).finally(() => setBusy(null));
  };
  // 项目里有任务在跑、独立副本任务：不能切换 / 新建（服务端也会拒绝）
  const locked = !!list?.busy || !!lockReason;
  const lockText = lockReason || t('home.branchBusy');
  const pick = (b: string) => {
    if (busy) return;
    if (b === list?.current) { close(); return; }
    if (locked) { setErr(lockText); return; }
    run(b, () => switchTo(b));
  };
  const doCreate = (raw: string) => {
    const n = normBranch(raw);
    if (!n || busy) return;
    if (locked) { if (variant !== 'home') setErr(lockText); return; }
    run('+', () => create(n));
  };
  const cancelAdd = () => {
    setAdding(false); setName(''); setErr(null);
    requestAnimationFrame(() => menu.current?.querySelector<HTMLElement>('[data-new]')?.focus());
  };
  const shown = list ? (search ? filterBranches(list.branches, q) : list.branches) : [];
  const creatable = list && search ? canCreateBranch(list.branches, q) : null;
  const home = variant === 'home';
  return (
    <span ref={wrap} className={home ? 'pop-anchor pc-anchor' : 'pop-anchor git-branch-anchor'}>
      <button ref={btn} type="button" className={home ? 'pc-mini' : 'git-branch-btn'} aria-haspopup="menu" aria-expanded={open} aria-label={ariaLabel}
        title={title} disabled={disabled} onClick={() => setOpen(!open)}>
        {icon ?? <Icon name="branch" size={14} />}
        <span className={home ? 'pc-branch' : 'git-branch-name'}>{label}</span>
        <Icon name="chevronDown" size={10} className="pc-chev" />
      </button>
      {open && (
        <div ref={menu} role="menu" aria-label={t('home.branches')} style={{ ...pos, ...(home ? {} : { width }) }}
          className={`pop pc-pop pc-fixed pc-branches${home ? '' : ' git-branches'} ${pos.bottom != null ? 'up' : 'down'}`}
          onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); } }}>
          {!list ? <div className="pc-loading"><span className="pc-spin" aria-hidden="true" /></div> : (
            <>
              {search && (
                <div className="pc-newbranch git-branch-search">
                  <Icon name="search" size={14} />
                  <input autoFocus data-autofocus value={q} placeholder={t('git.branch.search')} aria-label={t('git.branch.search')} spellCheck={false}
                    onChange={(e) => { setQ(e.target.value); setErr(null); }}
                    onKeyDown={(e) => {
                      if (e.key !== 'Enter') return;
                      e.preventDefault();
                      // 回车：名字正好有就切过去；没有且能新建就新建；否则切到第一个匹配的
                      const exact = list.branches.find((b) => b === normBranch(q));
                      if (exact) pick(exact);
                      else if (creatable) doCreate(creatable);
                      else if (shown[0]) pick(shown[0]);
                    }} />
                </div>
              )}
              <div className="pc-blist">
                {shown.map((b) => (
                  <button key={b} type="button" role="menuitemradio" aria-checked={b === list.current} className="menu-row" tabIndex={-1}
                    title={locked && b !== list.current ? lockText : b} aria-disabled={locked && b !== list.current ? true : undefined}
                    data-label={b} onClick={() => pick(b)}>
                    <span className="label pc-bname">{b}</span>
                    {busy === b ? <span className="pc-spin" aria-hidden="true" /> : b === list.current && <MenuCheck />}
                  </button>
                ))}
                {search && !shown.length && !creatable && <div className="pop-note">{t('git.branch.none')}</div>}
              </div>
              {search ? (
                creatable && (
                  <>
                    {shown.length > 0 && <div className="menu-sep" />}
                    <button type="button" role="menuitem" className="menu-row" tabIndex={-1} aria-disabled={locked || undefined}
                      title={locked ? lockText : undefined} onClick={() => doCreate(creatable)}>
                      <Icon name="plus" size={16} /><span className="label">{t('git.branch.create', { name: creatable })}</span>
                      {busy === '+' && <span className="pc-spin" aria-hidden="true" />}
                    </button>
                  </>
                )
              ) : (
                <>
                  {list.branches.length > 0 && <div className="menu-sep" />}
                  {adding ? (
                    <div className="pc-newbranch">
                      <Icon name="branch" size={16} />
                      <input autoFocus data-autofocus value={name} placeholder={t('home.branchName')} aria-label={t('home.branchName')} spellCheck={false}
                        role="menuitem" onChange={(e) => { setName(e.target.value); setErr(null); }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') { e.preventDefault(); doCreate(name); }
                          else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancelAdd(); }
                        }} />
                      {busy === '+' && <span className="pc-spin" aria-hidden="true" />}
                    </div>
                  ) : (
                    <button type="button" role="menuitem" className="menu-row" tabIndex={-1} data-new aria-disabled={locked || undefined}
                      title={locked ? lockText : undefined} onClick={() => { if (locked) { setErr(lockText); return; } setAdding(true); setErr(null); }}>
                      <Icon name="plus" size={16} /><span className="label">{t('home.newBranch')}</span>
                    </button>
                  )}
                </>
              )}
              {err && <div className="pc-err" role="alert">{err}</div>}
            </>
          )}
        </div>
      )}
    </span>
  );
}
