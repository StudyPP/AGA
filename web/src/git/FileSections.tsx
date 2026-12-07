// 改动的文件：冲突 / 已暂存 / 更改 三组，可以收起。每行：状态字母、文件名、淡色的目录、+a −d，悬停或聚焦时出现操作。
// 键盘：↑/↓（Home/End）移动，Enter 看差异，空格暂存或取消暂存，Delete 丢弃（先确认）。
import { useLayoutEffect, useRef, type KeyboardEvent as RKeyboardEvent } from 'react';
import type { GitStatus } from '../../../shared/types.ts';
import { useT } from '../i18n.ts';
import { Icon } from '../ui.tsx';
import { ActBtn, GitMenu, MenuItem } from './GitHeader.tsx';
import { GROUPS, canDiscard, groupRows, navIndex, projectRel, splitPath, visibleRows, type Group, type Row } from './model.ts';

export interface FileActions {
  stage: (rows: Row[] | 'all') => void;
  unstage: (rows: Row[] | 'all') => void;
  discard: (rows: Row[]) => void;
  open: (row: Row) => void;
  select: (row: Row) => void;
}

const CODE_CLASS: Record<string, string> = { M: 'mod', A: 'add', D: 'del', R: 'ren', C: 'ren', T: 'mod', U: 'conf', '?': 'add' };

export function FileSections({ s, collapsed, setCollapsed, selected, focus, setFocus, pending, a }: {
  s: GitStatus;
  collapsed: Partial<Record<Group, boolean>>;
  setCollapsed: (g: Group, v: boolean) => void;
  selected: string | null;
  focus: number;
  setFocus: (i: number) => void;
  pending: string | null;
  a: FileActions;
}) {
  const { t } = useT();
  const list = useRef<HTMLDivElement>(null);
  const groups = groupRows(s);
  const rows = visibleRows(s, collapsed);
  const cur = Math.min(focus, rows.length - 1);
  // 键盘操作后（行被移到别的组、列表变短）焦点留在原来的位置附近，不掉到页面上：等列表真的变了再放回去
  const sig = rows.map((r) => r.key).join('\n');
  const keepFocus = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (keepFocus.current === null || keepFocus.current === sig) return;
    keepFocus.current = null;
    const el = document.activeElement;
    if (el && el !== document.body && !list.current?.contains(el)) return;
    list.current?.querySelector<HTMLElement>(`[data-idx="${Math.max(0, cur)}"]`)?.focus();
  });
  const busyWhy = s.busy ? t('git.err.task-running') : pending ? t('git.working') : null;
  const lockWhy = pending ? t('git.working') : null;

  const onKey = (e: RKeyboardEvent<HTMLDivElement>) => {
    const el = (e.target as HTMLElement).closest<HTMLElement>('[data-idx]');
    if (!el || e.altKey || e.ctrlKey || e.metaKey) return;
    const i = Number(el.dataset.idx);
    const row = rows[i];
    if (!row) return;
    const n = navIndex(e.key, i, rows.length);
    if (n !== null) {
      e.preventDefault();
      setFocus(n);
      list.current?.querySelector<HTMLElement>(`[data-idx="${n}"]`)?.focus();
      return;
    }
    if (e.key === 'Enter') { e.preventDefault(); a.select(row); return; }
    if (e.key === ' ' || e.key === 'Spacebar') {
      e.preventDefault();
      if (lockWhy) return;
      keepFocus.current = sig;
      if (row.group === 'staged') a.unstage([row]); else a.stage([row]);
      return;
    }
    if (e.key === 'Delete' || (e.key === 'Backspace' && e.shiftKey)) {
      e.preventDefault();
      if (!canDiscard(row) || busyWhy) return;
      keepFocus.current = sig;
      a.discard([row]);
    }
  };

  let idx = -1;
  const total = s.staged.length + s.unstaged.length + s.untracked.length + s.conflicts.length;
  if (!total) {
    return (
      <div className="git-empty">
        <div className="git-empty-title">{t('git.empty')}</div>
        <div className="small muted">{t('git.emptyHint')}</div>
      </div>
    );
  }
  return (
    <div ref={list} className="git-files" onKeyDown={onKey}>
      {GROUPS.map((g) => {
        const items = groups[g];
        if (!items.length) return null;
        const name = t(`git.section.${g}`);
        const closed = !!collapsed[g];
        return (
          <section key={g} className={`git-sec git-sec-${g}`}>
            <div className="git-sec-head">
              <button type="button" className="git-sec-toggle" aria-expanded={!closed} onClick={() => setCollapsed(g, !closed)}>
                <Icon name={closed ? 'chevronRight' : 'chevronDown'} size={12} />
                <span className="git-sec-name">{name}</span>
                <span className="git-count">{items.length}</span>
              </button>
              <span className="spacer" />
              <span className="git-sec-acts">
                {g === 'staged' && (
                  <ActBtn className="icon-btn sm" label={t('git.act.unstageAll')} why={lockWhy} onClick={() => a.unstage('all')}><Icon name="minus" size={14} /></ActBtn>
                )}
                {g === 'changes' && (
                  <>
                    <ActBtn className="icon-btn sm" label={t('git.act.stageAll')} why={lockWhy} onClick={() => a.stage('all')}><Icon name="plus" size={14} /></ActBtn>
                    <GitMenu label={t('git.section.more', { name })} width={220}>
                      {(close) => (
                        <MenuItem icon="undo" danger label={t('git.act.discardAll')} why={busyWhy}
                          onPick={() => { close(); a.discard(items); }} />
                      )}
                    </GitMenu>
                  </>
                )}
                {g === 'conflicts' && (
                  <ActBtn className="icon-btn sm" label={t('git.act.stageAll')} why={lockWhy} onClick={() => a.stage(items)}><Icon name="plus" size={14} /></ActBtn>
                )}
              </span>
            </div>
            {!closed && (
              <div role="listbox" aria-label={name} className="git-rows">
                {items.map((r) => {
                  idx++;
                  const i = idx;
                  const e = r.entry;
                  const { name: base, dir } = splitPath(e.path);
                  const rel = projectRel(e.path, s.prefix);
                  const code = r.untracked ? '?' : e.code;
                  const letter = r.untracked ? 'U' : e.code;
                  const codeName = r.untracked ? t('git.code.untracked') : t(`git.code.${e.code}`);
                  const sel = r.key === selected;
                  return (
                    <div key={r.key} role="option" aria-selected={sel} tabIndex={i === Math.max(0, cur) ? 0 : -1} data-idx={i}
                      className={`git-row${sel ? ' sel' : ''}${rel === null ? ' outside' : ''}`}
                      title={[e.path, codeName, e.orig ? t('git.renamedFrom', { path: e.orig }) : '', rel === null ? t('git.outside') : ''].filter(Boolean).join(' · ')}
                      onClick={() => { setFocus(i); a.select(r); }} onFocus={() => setFocus(i)} onDoubleClick={() => { if (rel !== null) a.open(r); }}>
                      <span className={`git-code ${CODE_CLASS[code] ?? ''}`} aria-label={codeName}>{letter}</span>
                      <span className="git-name ellipsis">{base}</span>
                      <span className="git-dir ellipsis">{dir}</span>
                      {e.sub && <span className="git-tag">{t('git.submodule')}</span>}
                      {e.binary ? <span className="git-tag">{t('git.binary')}</span> : (e.add != null || e.del != null) && (
                        <span className="git-nums" aria-hidden="true">
                          {e.add ? <span className="add">+{e.add}</span> : null}{e.del ? <span className="del">−{e.del}</span> : null}
                        </span>
                      )}
                      <span className="git-row-acts" onClick={(ev) => ev.stopPropagation()} onDoubleClick={(ev) => ev.stopPropagation()}>
                        {rel !== null && !e.sub && (
                          <button type="button" className="icon-btn sm" tabIndex={-1} aria-label={`${t('git.act.open')} ${e.path}`} title={t('git.act.open')} onClick={() => a.open(r)}>
                            <Icon name="external" size={13} />
                          </button>
                        )}
                        {canDiscard(r) && (
                          <ActBtn className="icon-btn sm" tabIndex={-1} label={`${t('git.act.discard')} ${e.path}`} title={t('git.act.discard')} why={busyWhy} onClick={() => a.discard([r])}>
                            <Icon name="undo" size={13} />
                          </ActBtn>
                        )}
                        {r.group === 'staged' ? (
                          <ActBtn className="icon-btn sm" tabIndex={-1} label={`${t('git.act.unstage')} ${e.path}`} title={t('git.act.unstage')} why={lockWhy} onClick={() => a.unstage([r])}>
                            <Icon name="minus" size={14} />
                          </ActBtn>
                        ) : (
                          <ActBtn className="icon-btn sm" tabIndex={-1} label={`${t('git.act.stage')} ${e.path}`} title={t('git.act.stage')} why={lockWhy} onClick={() => a.stage([r])}>
                            <Icon name="plus" size={14} />
                          </ActBtn>
                        )}
                      </span>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        );
      })}
    </div>
  );
}
