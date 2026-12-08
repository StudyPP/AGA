// Git 视图的顶栏：分支按钮 · ↑n ↓n · 主按钮（推送 / 发布 / 拉取）· 刷新 · “…”菜单。另外放几个视图里共用的小部件（带原因的禁用按钮、固定定位的菜单）。
import { useEffect, useId, useRef, useState, type MouseEvent as RMouseEvent, type ReactNode } from 'react';
import type { GitStatus } from '../../../shared/types.ts';
import { gitApi, gitExpect } from '../api.ts';
import { useT } from '../i18n.ts';
import { Icon, plural, useMenuNav } from '../ui.tsx';
import { BranchPicker, useFixedPlace } from './BranchPicker.tsx';
import { syncState } from './model.ts';

/**
 * 按钮：不能点时用 aria-disabled（不用 disabled，悬停照样能看到原因），原因同时放在 title 和 aria-describedby 里
 */
export function ActBtn({ why, title, className, onClick, children, label, pressed, tabIndex }: {
  why?: string | null; title?: string; className: string; onClick: (e: RMouseEvent<HTMLButtonElement>) => void; children: ReactNode; label?: string; pressed?: boolean; tabIndex?: number;
}) {
  const id = useId();
  return (
    <>
      <button type="button" className={className} aria-disabled={why ? true : undefined} aria-describedby={why ? id : undefined}
        aria-label={label} aria-pressed={pressed} title={why ?? title ?? label} tabIndex={tabIndex}
        onClick={(e) => { if (why) { e.preventDefault(); return; } onClick(e); }}>
        {children}
      </button>
      {why && <span id={id} className="sr-only">{why}</span>}
    </>
  );
}

/** 菜单里的一行；不能用时把原因写在第二行 */
export function MenuItem({ icon, label, hint, why, danger, flip, onPick }: {
  icon: string; label: string; hint?: string; why?: string | null; danger?: boolean; flip?: boolean; onPick: () => void;
}) {
  const sub = why ?? hint;
  return (
    <button type="button" role="menuitem" tabIndex={-1} className={`menu-row${sub ? ' two' : ''}${danger ? ' danger' : ''}`} data-label={label}
      aria-disabled={why ? true : undefined} title={why ?? undefined} onClick={() => { if (!why) onPick(); }}>
      <Icon name={icon} size={16} className={flip ? 'git-down' : undefined} />
      {sub ? <span className="label col"><span className="ellipsis">{label}</span><span className="mi-hint ellipsis">{sub}</span></span>
        : <span className="label">{label}</span>}
    </button>
  );
}

/** “…”这类按钮打开的菜单：固定定位，点外面或按 Esc 关闭，关闭后焦点回到按钮 */
export function GitMenu({ label, icon = 'more', width = 248, align = 'right', children, btnClass = 'icon-btn sm' }: {
  label: string; icon?: string; width?: number; align?: 'left' | 'right'; btnClass?: string; children: (close: () => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  const wrap = useRef<HTMLSpanElement>(null);
  const menu = useMenuNav(open);
  const pos = useFixedPlace(open, btn, menu, [], width, align);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (!wrap.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);
  const close = () => { setOpen(false); btn.current?.focus(); };
  return (
    <span ref={wrap} className="pop-anchor git-menu-anchor">
      <button ref={btn} type="button" className={btnClass} aria-label={label} title={label} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon name={icon} size={15} />
      </button>
      {open && (
        <div ref={menu} role="menu" aria-label={label} className={`pop git-pop ${pos.bottom != null ? 'up' : 'down'}`} style={{ ...pos, width }}
          onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); } }}>
          {children(close)}
        </div>
      )}
    </span>
  );
}

export interface HeaderActions {
  refresh: () => void;
  push: () => void;
  publish: () => void;
  pull: () => void;
  fetch: () => void;
  undo: () => void;
  stash: () => void;
  history: () => void;
  terminal: () => void;
  /** 切换 / 新建分支之后用服务端返回的状态 */
  setStatus: (s: GitStatus) => void;
  /** 列分支失败 */
  loadError: (code: string) => void;
}

export function GitHeader({ taskId, s, pending, refreshing, worktree, a }: {
  taskId: string; s: GitStatus; pending: string | null; refreshing?: boolean;
  /** 独立副本任务的分支：不能切换 / 新建分支，没有 stash */
  worktree?: string | null;
  a: HeaderActions;
}) {
  const { t } = useT();
  const b = s.branch;
  const sync = syncState(s);
  const opName = s.op ? t(`git.op.${s.op}`) : '';
  const label = b.head ?? (b.oid ? t('git.branch.detached', { sha: b.oid.slice(0, 7) }) : 'HEAD');
  const busyKey = (k: string) => pending === k;
  // 切换 / 新建分支：成功用返回的状态；仓库在别处变了时顺手刷新（错误本身由分支菜单显示）
  const after = (p: Promise<{ status: GitStatus }>) => p.then((r) => a.setStatus(r.status), (e) => {
    if (e?.message === 'git-stale') a.refresh();
    throw e;
  });
  // 主按钮：推送 / 发布 / 拉取；分叉、没远程、分离、有进行中的操作时不能点，原因写在 title 里
  let primary: ReactNode = null;
  const spin = (k: string) => (busyKey(k) ? <span className="spinner git-spin" aria-hidden="true" /> : null);
  const lock = pending ? t('git.working') : null;
  // 文字放在 .ellipsis 里：面板很窄时按钮跟着缩，不把分支名挤没
  const txt = (s: string) => <span className="ellipsis">{s}</span>;
  if (sync.kind === 'push') {
    primary = <ActBtn className="btn sm primary git-sync" why={lock} onClick={a.push}>{spin('push') ?? <Icon name="arrowUp" size={13} />}{txt(t('git.sync.push', { n: sync.n }))}</ActBtn>;
  } else if (sync.kind === 'publish') {
    // “没有上游”不再单独占一块：写进按钮的提示里
    primary = <ActBtn className="btn sm primary git-sync" why={lock} title={`${t('git.sync.noUpstream')} · ${t('git.sync.publishHint')}`} onClick={a.publish}>{spin('publish') ?? <Icon name="arrowUp" size={13} />}{txt(t('git.sync.publish'))}</ActBtn>;
  } else if (sync.kind === 'pull') {
    primary = <ActBtn className="btn sm primary git-sync" why={sync.blocked ? t('git.sync.busyHint') : lock} onClick={a.pull}>{spin('pull') ?? <Icon name="arrowUp" size={13} className="git-down" />}{txt(t('git.sync.pull', { n: sync.n }))}</ActBtn>;
  } else if (sync.kind === 'diverged') {
    primary = <ActBtn className="btn sm git-sync" why={t('git.sync.divergedHint', { upstream: b.upstream ?? '', ahead: sync.ahead, behind: sync.behind })} onClick={() => {}}>{txt(t('git.sync.diverged'))}</ActBtn>;
  } else if (sync.kind === 'noRemote') {
    primary = <ActBtn className="btn sm ghost git-sync" why={t('git.sync.noRemoteHint')} onClick={() => {}}>{txt(t('git.sync.noRemote'))}</ActBtn>;
  } else if (sync.kind === 'detached') {
    primary = <ActBtn className="btn sm ghost git-sync" why={t('git.sync.detachedHint')} onClick={() => {}}>{txt(t('git.menu.push'))}</ActBtn>;
  } else if (sync.kind === 'op') {
    primary = <ActBtn className="btn sm ghost git-sync" why={t('git.sync.opHint', { op: opName })} onClick={() => {}}>{txt(t('git.menu.push'))}</ActBtn>;
  }

  // “…”菜单里各项为什么不能用；另一个 Git 操作还在跑时也说出来（不然点了没反应）
  const noUp = !b.upstream;
  const whyPull = (s.op ? t('git.sync.opHint', { op: opName }) : noUp ? t('git.err.no-upstream') : s.busy ? t('git.sync.busyHint') : null) ?? lock;
  const whyPush = (s.op ? t('git.sync.opHint', { op: opName }) : !b.oid ? t('git.branch.unborn') : b.head === null ? t('git.sync.detachedHint')
    : !b.upstream && !s.hasRemote ? t('git.sync.noRemoteHint') : null) ?? lock;
  const whyUndo = (!s.canUndo ? t('git.menu.undoOff') : s.busy ? t('git.err.task-running') : null) ?? lock;
  const whyFetch = (!s.hasRemote ? t('git.sync.noRemoteFetch') : null) ?? lock;

  return (
    <div className="git-head">
      <BranchPicker variant="git" search label={label} ariaLabel={`${t('git.branch.pick')}: ${label}`} title={b.head ?? label}
        load={() => gitApi.branches(taskId)}
        switchTo={(name) => after(gitApi.branch(taskId, gitExpect(s), 'switch', name))}
        create={(name) => after(gitApi.branch(taskId, gitExpect(s), 'create', name))}
        onChanged={() => {}} onLoadError={a.loadError} lockReason={worktree ? t('git.err.worktree-branch-locked') : null} />
      {b.upstream ? (
        (b.ahead > 0 || b.behind > 0) ? (
          <span className="git-ab" title={`${t('git.sync.upstream', { upstream: b.upstream })} · ${plural(t('git.sync.ahead', { n: b.ahead }), b.ahead)} · ${plural(t('git.sync.behind', { n: b.behind }), b.behind)}`}>
            <span aria-hidden="true">↑{b.ahead} ↓{b.behind}</span>
            <span className="sr-only">{plural(t('git.sync.ahead', { n: b.ahead }), b.ahead)}, {plural(t('git.sync.behind', { n: b.behind }), b.behind)}</span>
          </span>
        ) : <span className="git-ab muted" title={t('git.sync.upstream', { upstream: b.upstream })}>{t('git.sync.upToDate')}</span>
      ) : b.head !== null && b.oid && sync.kind !== 'publish' ? <span className="git-ab muted">{t('git.sync.noUpstream')}</span> : null}
      <span className="spacer" />
      {primary}
      <button type="button" className="icon-btn sm" aria-label={t('git.refresh')} title={t('git.refresh')} aria-busy={refreshing || undefined} onClick={a.refresh}>
        <Icon name="refresh" size={14} className={refreshing ? 'git-turn' : undefined} />
      </button>
      <GitMenu label={t('git.more')} width={256}>
        {(close) => (
          <>
            <MenuItem icon="refresh" label={t('git.menu.fetch')} why={whyFetch} onPick={() => { close(); a.fetch(); }} />
            <MenuItem icon="arrowUp" flip label={t('git.menu.pull')} why={whyPull} onPick={() => { close(); a.pull(); }} />
            <MenuItem icon="arrowUp" label={noUp && s.hasRemote ? t('git.sync.publish') : t('git.menu.push')} why={whyPush}
              onPick={() => { close(); if (noUp) a.publish(); else a.push(); }} />
            <div className="menu-sep" />
            {!worktree && <MenuItem icon="box" label={t('git.menu.stash')} onPick={() => { close(); a.stash(); }} />}
            <MenuItem icon="clock" label={t('git.menu.history')} onPick={() => { close(); a.history(); }} />
            <MenuItem icon="undo" label={t('git.menu.undo')} hint={t('git.menu.undoHint')} why={whyUndo} onPick={() => { close(); a.undo(); }} />
            <div className="menu-sep" />
            <MenuItem icon="terminal" label={t('git.menu.terminal')} onPick={() => { close(); a.terminal(); }} />
          </>
        )}
      </GitMenu>
    </div>
  );
}
