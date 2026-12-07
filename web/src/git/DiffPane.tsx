// 差异显示：一行一行的渲染（DiffLines，各处共用）、选中文件 / 提交的差异、以及原来“变更”标签的整个工作区差异（AllChanges）。
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import type { AgentId, ReviewItem, Task } from '../../../shared/types.ts';
import { parseDiff, type DiffFile, type DiffLine } from '../../../shared/diff.ts';
import { api, gitApi, type GitDiffQuery } from '../api.ts';
import { useT } from '../i18n.ts';
import { AgentIcon, Icon, agentName, plural } from '../ui.tsx';
import { gitErrorText, type Row } from './model.ts';

/** 差异的行：行号、+/−、内容；after 可以在某一行后面插东西（审查意见） */
export function DiffLines({ lines, after }: { lines: DiffLine[]; after?: (l: DiffLine) => ReactNode }) {
  return (
    <div className="diff-lines">
      {lines.map((l, i) => (
        <div key={i}>
          <div className={`diff-line ${l.kind}`}>
            <span className="ln">{l.kind === 'del' ? l.oldNo : l.kind === 'hunk' ? '' : l.newNo}</span>
            <span className="sg">{l.kind === 'add' ? '+' : l.kind === 'del' ? '−' : ''}</span>
            <span>{l.text}</span>
          </div>
          {after?.(l)}
        </div>
      ))}
    </div>
  );
}

const countOf = (f: DiffFile, k: 'add' | 'del') => f.lines.filter((l) => l.kind === k).length;

/** 一个文件块（标题可折叠），提交的差异和整个工作区的差异共用 */
function FileBlock({ f, tools, after }: { f: DiffFile; tools?: ReactNode; after?: (l: DiffLine) => ReactNode }) {
  const { t } = useT();
  return (
    <details className="diff-file" open>
      <summary>
        <span className="mono ellipsis grow" title={f.oldPath ? t('git.renamedFrom', { path: f.oldPath }) : f.path}>{f.path}</span>
        <span className="add">+{countOf(f, 'add')}</span>
        <span className="del">−{countOf(f, 'del')}</span>
        {tools}
      </summary>
      {f.binary ? <div className="pane-msg muted">{t('git.diff.binary')}</div> : <DiffLines lines={f.lines} after={after} />}
    </details>
  );
}

/**
 * 选中的那一个文件的差异（已暂存 / 未暂存 / 新文件）。sig 变了（行数、状态变了）、手动刷新（bump）、
 * 每次读到新状态和 agent 每次运行结束（tick）时重新取：未跟踪的文件没有行数，同样行数的改写也看不出来
 */
export function FileDiff({ taskId, row, sig, bump, tick }: { taskId: string; row: Row; sig: string; bump: number; tick?: string | number }) {
  const { t } = useT();
  const [got, setGot] = useState<{ files: DiffFile[]; truncated: boolean } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const conflict = row.group === 'conflicts';
  useEffect(() => {
    if (conflict) return;
    let alive = true;
    const q: GitDiffQuery = row.untracked ? { path: row.entry.path, untracked: true }
      : row.group === 'staged' ? { path: row.entry.path, staged: true, ...(row.entry.orig ? { orig: row.entry.orig } : {}) }
        : { path: row.entry.path };
    gitApi.diff(taskId, q).then((d) => { if (alive) { setGot({ files: parseDiff(d.diff), truncated: d.truncated }); setErr(null); } })
      .catch((e) => { if (alive) setErr(gitErrorText(t, e?.message ?? String(e))); });
    return () => { alive = false; };
  }, [taskId, row.key, sig, bump, tick]);
  if (conflict) return <div className="pane-msg">{t('git.diff.conflict')}</div>;
  if (err) return <div className="pane-msg" role="alert">{err}</div>;
  if (!got) return <div className="pane-msg muted">…</div>;
  const f = got.files[0];
  return (
    <>
      {got.truncated && <div className="git-note">{t('git.diff.truncated')}</div>}
      {!f ? <div className="pane-msg muted">{t('git.diff.none')}</div>
        : f.binary || row.entry.binary ? <div className="pane-msg muted">{t('git.diff.binary')}</div>
          : <DiffLines lines={f.lines} />}
    </>
  );
}

/** 一个提交的改动（历史里点开） */
export function CommitDiff({ taskId, sha }: { taskId: string; sha: string }) {
  const { t } = useT();
  const [got, setGot] = useState<{ files: DiffFile[]; truncated: boolean } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    setGot(null); setErr(null);
    gitApi.show(taskId, sha).then((d) => { if (alive) setGot({ files: parseDiff(d.diff), truncated: d.truncated }); })
      .catch((e) => { if (alive) setErr(gitErrorText(t, e?.message ?? String(e))); });
    return () => { alive = false; };
  }, [taskId, sha]);
  if (err) return <div className="pane-msg" role="alert">{err}</div>;
  if (!got) return <div className="pane-msg muted">…</div>;
  return (
    <>
      {got.truncated && <div className="git-note">{t('git.diff.truncated')}</div>}
      {!got.files.length && <div className="pane-msg muted">{t('git.diff.none')}</div>}
      {got.files.map((f, i) => <FileBlock key={`${i}:${f.path}`} f={f} />)}
    </>
  );
}

/** 整个工作区相对 HEAD 的差异（原来的“变更”标签），带上最近一次审查里还没处理的意见 */
export function AllChanges({ task, refreshKey, bump, openFile }: { task: Task; refreshKey: string; bump: number; openFile: (p: string) => void }) {
  const { t } = useT();
  const [diff, setDiff] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    api.diff(task.id).then((d) => { if (alive) setDiff(d.diff); }).catch(() => { if (alive) setDiff(''); });
    return () => { alive = false; };
  }, [task.id, refreshKey, bump]);
  const files = useMemo(() => parseDiff(diff ?? ''), [diff]);

  // 最近一次审查里带文件和行号、还没处理的意见，插到对应的行后面
  const comments = useMemo(() => {
    const out: { agent: AgentId; it: ReviewItem }[] = [];
    for (const m of [...task.messages].reverse()) {
      if (m.kind === 'agent' && m.role === 'review' && m.review) {
        for (const it of m.review.items) if (it.file && it.line && it.state === 'open') out.push({ agent: m.agent, it });
        break;
      }
    }
    return out;
  }, [task.messages]);
  const commentsFor = (path: string, newNo?: number) => (newNo == null ? [] : comments.filter((c) =>
    c.it.line === newNo && (path === c.it.file || path.endsWith(`/${c.it.file}`) || c.it.file!.endsWith(`/${path}`))));

  if (diff === null) return <div className="pane-msg muted">…</div>;
  return (
    <>
      <div className="git-note muted">{files.length ? plural(t('diff.files', { n: files.length }), files.length) : t('diff.empty')}</div>
      {files.map((f) => (
        <FileBlock key={f.path} f={f}
          tools={(
            <button type="button" className="icon-btn sm" title={t('diff.preview')} aria-label={`${t('diff.preview')} ${f.path}`}
              onClick={(e) => { e.preventDefault(); openFile(f.path); }}>
              <Icon name="external" size={13} />
            </button>
          )}
          after={(l) => (l.kind === 'del' ? null : commentsFor(f.path, l.newNo).map(({ agent, it }) => (
            <div key={it.id} className="diff-comment">
              <div className="row"><AgentIcon agent={agent} size={14} /><b className="small">{agentName(agent)}</b><span className={`pill ${it.severity}`}>{t(`review.${it.severity}`)}</span></div>
              {it.title}
            </div>
          )))} />
      ))}
    </>
  );
}
