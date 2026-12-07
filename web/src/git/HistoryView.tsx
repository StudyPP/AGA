// 历史：最近的提交（每页 50 个，只读），点一个在下面的差异区里看它的改动。
import { useEffect, useState } from 'react';
import type { GitCommit } from '../../../shared/types.ts';
import { gitApi } from '../api.ts';
import { useT } from '../i18n.ts';
import { Icon, useRel } from '../ui.tsx';
import { gitErrorText, navIndex, refLabels } from './model.ts';

export function HistoryView({ taskId, head, selected, onSelect, onBack }: {
  taskId: string;
  /** HEAD 变了（提交、撤销、切分支）就重新读第一页 */
  head: string | null;
  selected: string | null;
  onSelect: (sha: string) => void;
  onBack: () => void;
}) {
  const { t } = useT();
  const rel = useRel();
  const [commits, setCommits] = useState<GitCommit[] | null>(null);
  const [more, setMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const load = (skip: number) => {
    setLoading(true);
    return gitApi.log(taskId, skip).then((r) => {
      setCommits((old) => (skip && old ? [...old, ...r.commits] : r.commits));
      setMore(r.more); setErr(null);
    }).catch((e) => setErr(gitErrorText(t, e?.message ?? String(e)))).finally(() => setLoading(false));
  };
  useEffect(() => { void load(0); }, [taskId, head]);

  return (
    <div className="git-history">
      <div className="git-hist-bar">
        <button type="button" className="btn sm ghost" onClick={onBack}><Icon name="arrowLeft" size={13} />{t('git.history.back')}</button>
        <span className="spacer" />
        <span className="small muted">{t('git.history.title')}</span>
      </div>
      {err && <div className="pane-msg" role="alert">{err}</div>}
      {!commits && !err && <div className="pane-msg muted">…</div>}
      {commits && !commits.length && <div className="pane-msg muted">{t('git.history.empty')}</div>}
      {commits && commits.length > 0 && (
        <div role="listbox" aria-label={t('git.history.list')} className="git-rows git-commits"
          onKeyDown={(e) => {
            const el = (e.target as HTMLElement).closest<HTMLElement>('[data-idx]');
            if (!el) return;
            const i = Number(el.dataset.idx);
            const n = navIndex(e.key, i, commits.length);
            if (n !== null) { e.preventDefault(); (el.parentElement?.querySelector(`[data-idx="${n}"]`) as HTMLElement | null)?.focus(); return; }
            if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(commits[i].sha); }
          }}>
          {commits.map((c, i) => (
            <div key={c.sha} role="option" aria-selected={c.sha === selected} tabIndex={(selected ? c.sha === selected : i === 0) ? 0 : -1} data-idx={i}
              className={`git-log-row${c.sha === selected ? ' sel' : ''}`} title={`${c.short} · ${c.author} · ${new Date(c.at).toLocaleString()}`}
              onClick={() => onSelect(c.sha)}>
              <span className="git-sha mono">{c.short}</span>
              <span className="git-subj ellipsis">{c.subject}</span>
              {refLabels(c.refs).map((r) => <span key={r} className="git-tag mono">{r}</span>)}
              <span className="git-meta ellipsis">{c.author} · {t('git.history.ago', { t: rel(c.at) })}</span>
            </div>
          ))}
        </div>
      )}
      {more && (
        <button type="button" className="btn sm ghost git-more" disabled={loading} onClick={() => { void load(commits?.length ?? 0); }}>
          {loading && <span className="spinner" aria-hidden="true" />}{t('git.history.more')}
        </button>
      )}
    </div>
  );
}
