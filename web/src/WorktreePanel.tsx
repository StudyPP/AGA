// 任务顶部的独立副本小标签和它的面板：分支、基于哪里、还没应用到项目文件夹的改动、应用 / 撤销、打开文件夹。
// 小标签上的数字来自任务本身（服务端在运行、应用、Git 视图的写操作之后算好），不用轮询；面板打开时才取完整状态，
// 开着时（页面可见）每 3 秒取一次：别的任务跑完、项目里的合并做完、终端里改了文件，这些都不会改这个任务。
import { useEffect, useRef, useState } from 'react';
import type { Task, WorktreeApplyResult, WorktreeStatus } from '../../shared/types.ts';
import { GIT_EVENT, worktreeApi } from './api.ts';
import { useT } from './i18n.ts';
import { Icon, copyText, desktop, plural, sshHostOf } from './ui.tsx';
import { useFixedPlace } from './git/BranchPicker.tsx';
import { ActBtn } from './git/GitHeader.tsx';
import { ConfirmDialog, type ConfirmSpec } from './git/Confirm.tsx';
import { gitErrorText } from './git/model.ts';
import { applyBlock, pendingRows, shortBranch, workLocal, workRoot } from './worktree.ts';
import './worktree.css';

/** 面板开着时最快多久取一次状态 */
const REFETCH_MS = 3000;
const PANEL_W = 360;

type Result = { kind: 'apply'; r: WorktreeApplyResult } | { kind: 'undo'; n: number } | { kind: 'error'; code: string; detail?: string };

export function WorktreeChip({ task, notify, onDelete }: { task: Task; notify: (m: string) => void; onDelete: () => void }) {
  const { t, lang } = useT();
  const w = task.worktree!;
  const [open, setOpen] = useState(false);
  const [st, setSt] = useState<WorktreeStatus | null>(null);
  const [loadErr, setLoadErr] = useState<{ code: string; detail?: string } | null>(null);
  const [busy, setBusy] = useState<'apply' | 'undo' | null>(null);
  const [result, setResult] = useState<Result | null>(null);
  const [confirm, setConfirm] = useState<ConfirmSpec | null>(null);
  const wrap = useRef<HTMLSpanElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const pos = useFixedPlace(open, btn, panel, [!!st, st?.pending.length, result, loadErr], PANEL_W);
  const missing = !!w.missing || loadErr?.code === 'worktree-missing';
  const pending = w.pending ?? 0;

  // ---------- 读状态：打开时一次；开着时任务有变化（运行中、跑完）最多 3 秒一次 ----------
  const last = useRef(0);
  const inflight = useRef(false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const fetchNow = async () => {
    if (inflight.current) return;
    inflight.current = true;
    last.current = Date.now();
    try {
      const s = await worktreeApi.status(task.id);
      if (alive.current) { setSt(s); setLoadErr(null); }
    } catch (e: any) {
      if (alive.current) setLoadErr({ code: String(e?.message ?? e), ...(e?.detail ? { detail: String(e.detail) } : {}) });
    } finally { inflight.current = false; }
  };
  useEffect(() => {
    if (!open) return;
    if (busy) return;
    const wait = Math.max(0, last.current + REFETCH_MS - Date.now());
    const first = window.setTimeout(() => { void fetchNow(); }, wait);
    // 开着时轮询（页面不可见时跳过；离上次不到 3 秒的也跳过）
    const tick = window.setInterval(() => {
      if (document.visibilityState === 'visible' && Date.now() - last.current >= REFETCH_MS - 200) void fetchNow();
    }, REFETCH_MS);
    return () => { window.clearTimeout(first); window.clearInterval(tick); };
  }, [open, task.updatedAt, busy]);
  // 服务端推的 git 事件：这个任务、项目文件夹或副本的仓库变了，马上取一次
  const busyRef = useRef(busy);
  busyRef.current = busy;
  useEffect(() => {
    if (!open) return;
    const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    const mine = new Set([task.cwd, w.dir, workLocal(task)].map(norm));
    const on = (e: Event) => {
      const ev = (e as CustomEvent<{ taskId: string; cwd: string }>).detail;
      if (ev && !busyRef.current && (ev.taskId === task.id || mine.has(norm(ev.cwd ?? '')))) void fetchNow();
    };
    window.addEventListener(GIT_EVENT, on);
    return () => window.removeEventListener(GIT_EVENT, on);
  }, [open, task.id, task.cwd, w.dir, w.sub]);
  // 关掉时清掉上次的结果；下次打开重新取
  useEffect(() => { if (!open) { setResult(null); last.current = 0; } }, [open]);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (!confirm && !wrap.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open, confirm]);
  useEffect(() => { if (open) requestAnimationFrame(() => panel.current?.focus({ preventScroll: true })); }, [open]);

  // ---------- 应用、撤销 ----------
  const fail = (e: any): Result => ({ kind: 'error', code: String(e?.message ?? e), ...(e?.detail ? { detail: String(e.detail) } : {}) });
  const apply = async (force = false) => {
    if (busy) return;
    setBusy('apply'); setResult(null);
    try {
      const r = await worktreeApi.apply(task.id, force);
      if (alive.current) { setSt(r.status); setResult({ kind: 'apply', r: r.result }); }
    } catch (e: any) {
      // 带过去的改动在副本里被撤回去了：说清楚会把项目里哪些文件改回去，用户确认了再强制应用
      if (e?.message === 'worktree-reverts-carried' && alive.current) {
        const names = String(e.detail ?? '').split('\n').map((x) => x.trim()).filter(Boolean);
        setConfirm({ title: t('wt.revertTitle'), body: t('wt.revertBody'), names, ok: t('wt.revertForce'), danger: true, run: () => { void apply(true); } });
      } else if (alive.current) setResult(fail(e));
    } finally { last.current = Date.now(); if (alive.current) setBusy(null); }
  };
  const undo = async (force = false) => {
    if (busy) return;
    setBusy('undo'); setResult(null);
    try {
      const r = await worktreeApi.undo(task.id, force);
      if (alive.current) { setSt(r.status); setResult({ kind: 'undo', n: r.undone.length }); }
    } catch (e: any) {
      // 应用之后又改过的文件：说清楚会覆盖哪些，用户确认了再强制撤销
      if (e?.message === 'undo-changed' && alive.current) {
        const names = String(e.detail ?? '').split('\n').map((x) => x.trim()).filter(Boolean);
        setConfirm({ title: t('wt.undoTitle'), body: t('wt.undoBody'), names, ok: t('wt.undoForce'), danger: true, run: () => { void undo(true); } });
      } else if (alive.current) setResult(fail(e));
    } finally { last.current = Date.now(); if (alive.current) setBusy(null); }
  };

  const local = !!desktop && !sshHostOf(task.agentCwd);
  const root = workRoot(task);
  const block = st ? applyBlock(st, 'apply') : null;
  const undoBlock = st ? applyBlock(st, 'undo') : null;
  const why = (b: { key: string; op?: string } | null) => (busy ? t('git.working') : b ? t(b.key, b.op ? { op: t(`git.op.${b.op}`) } : undefined) : null);
  const when = (at: number) => new Date(at).toLocaleString(lang === 'zh' ? 'zh-CN' : 'en', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  const chipTitle = missing ? t('wt.sideMissing')
    : `${t('wt.chip', { branch: w.branch })}${pending ? ` · ${plural(t('wt.chipPending', { n: pending }), pending)}` : ''}`;

  let body;
  if (missing) {
    body = (
      <div className="wt-missing" role="alert">
        <Icon name="alert" size={16} />
        <div className="grow col">
          <span className="wt-missing-title">{t('wt.missing')}</span>
          <span className="small muted">{t('wt.missingHint')}</span>
          <span className="row-btns">
            <button type="button" className="btn sm git-danger" onClick={() => { setOpen(false); onDelete(); }}><Icon name="trash" size={13} />{t('wt.deleteTask')}</button>
          </span>
        </div>
      </div>
    );
  } else if (!st && !loadErr) {
    body = <div className="wt-loading small muted"><span className="pc-spin" aria-hidden="true" />{t('wt.loading')}</div>;
  } else if (!st && loadErr) {
    body = <div className="wt-result err small" role="alert">{gitErrorText(t, loadErr.code)}</div>;
  } else if (st) {
    const { rows, more } = pendingRows(st);
    body = (
      <>
        {st.carried && <div className="wt-carried small muted">{t('wt.carried')}</div>}
        <div className="wt-sec">
          <div className="wt-sec-title">{t('wt.pending')}{st.pendingTotal > 0 && <span className="wt-count">{st.pendingTotal}</span>}</div>
          {rows.length ? (
            <ul className="wt-files">
              {rows.map((f) => (
                <li key={f.path} title={f.path}>
                  <span className="mono ellipsis grow">{f.path}</span>
                  <span className="wt-stat mono"><span className="add">+{f.added}</span> <span className="del">−{f.removed}</span></span>
                </li>
              ))}
              {more > 0 && <li className="muted wt-more">{t('wt.more', { n: more })}</li>}
            </ul>
          ) : <div className="small muted wt-empty">{t('wt.nothing')}</div>}
          {st.ahead > 0 && <div className="small muted wt-ahead"><Icon name="branch" size={12} />{plural(t('wt.ahead', { n: st.ahead }), st.ahead)}</div>}
          {st.outside > 0 && <div className="small warn-line wt-note">{plural(t('wt.outside', { n: st.outside, sub: st.sub.replace(/\/+$/, '') }), st.outside)}</div>}
          {st.embedded.length > 0 && (
            <div className="small warn-line wt-note">{t('wt.embedded', { paths: st.embedded.slice(0, 5).join(lang === 'zh' ? '、' : ', ') + (st.embedded.length > 5 ? '…' : '') })}</div>
          )}
        </div>
        {st.applied && (
          <div className="small muted wt-applied">
            {plural(t('wt.lastApplied', { when: when(st.applied.at), n: st.applied.files }), st.applied.files)}
            {st.applied.conflicts?.length ? <div className="warn-line">{t('wt.lastConflicts', { files: st.applied.conflicts.slice(0, 8).join(lang === 'zh' ? '、' : ', ') })}</div> : null}
          </div>
        )}
        {result && <ResultLine res={result} />}
        <div className="wt-acts">
          <ActBtn className="btn sm primary" why={why(block)} title={t('wt.applyHint')} onClick={() => { void apply(); }}>
            {busy === 'apply' ? <span className="spinner" aria-hidden="true" /> : <Icon name="arrowDown" size={13} />}
            <span className="ellipsis">{t('wt.apply')}</span>
          </ActBtn>
          {st.canUndo && (
            <ActBtn className="btn sm" why={why(undoBlock)} onClick={() => { void undo(); }}>
              {busy === 'undo' ? <span className="spinner" aria-hidden="true" /> : <Icon name="undo" size={13} />}
              <span className="ellipsis">{t('wt.undo')}</span>
            </ActBtn>
          )}
        </div>
      </>
    );
  }

  return (
    <span ref={wrap} className="pop-anchor wt-anchor no-drag">
      <button ref={btn} type="button" className={`wt-chip${missing ? ' missing' : ''}`} aria-haspopup="dialog" aria-expanded={open}
        title={chipTitle} aria-label={chipTitle} onClick={() => setOpen(!open)}>
        <Icon name={missing ? 'alert' : 'branch'} size={12} />
        <span className="mono ellipsis">{shortBranch(w.branch)}</span>
        {!missing && pending > 0 && <span className="wt-badge" aria-hidden="true">{pending > 99 ? '99+' : pending}</span>}
      </button>
      {open && (
        <div ref={panel} role="dialog" aria-label={t('wt.title')} tabIndex={-1} className={`pop wt-panel ${pos.bottom != null ? 'up' : 'down'}`}
          style={{ ...pos, width: PANEL_W }}
          onKeyDown={(e) => { if (e.key === 'Escape' && !confirm) { e.preventDefault(); e.stopPropagation(); setOpen(false); btn.current?.focus(); } }}>
          <div className="wt-head">
            <span className="wt-label">{t('wt.title')}</span>
            <span className="mono ellipsis wt-branch" title={w.branch}>{w.branch}</span>
          </div>
          <div className="small muted wt-base">
            {w.baseBranch ? t('wt.from', { branch: w.baseBranch, sha: w.forkCommit.slice(0, 7) }) : t('wt.fromDetached', { sha: w.forkCommit.slice(0, 7) })}
          </div>
          <div className="wt-path">
            <span className="mono ellipsis grow small" title={root}>{root}</span>
            <button type="button" className="icon-btn sm" aria-label={t('wt.copyPath')} title={t('wt.copyPath')}
              onClick={() => { copyText(root); notify(t('msg.copied')); }}><Icon name="copy" size={13} /></button>
            {local && !missing && (
              <button type="button" className="icon-btn sm" aria-label={t('wt.openFolder')} title={t('wt.openFolder')}
                onClick={() => { void desktop?.openPath(root); }}><Icon name="external" size={13} /></button>
            )}
          </div>
          {body}
          <div className="wt-foot small muted">{t('wt.footer')}</div>
        </div>
      )}
      <ConfirmDialog spec={confirm} onClose={() => setConfirm(null)} />
    </span>
  );
}

/** 应用 / 撤销的结果（对话里也会有一条说明） */
function ResultLine({ res }: { res: Result }) {
  const { t, lang } = useT();
  if (res.kind === 'error') {
    return (
      <div className="wt-result err small" role="alert">
        {gitErrorText(t, res.code)}
        {res.detail && res.code !== 'undo-changed' && res.code !== 'worktree-reverts-carried' && <pre className="approval-detail git-detail">{res.detail}</pre>}
      </div>
    );
  }
  if (res.kind === 'undo') return <div className="wt-result ok small" role="status"><Icon name="check" size={13} />{plural(t('wt.res.undone', { n: res.n }), res.n)}</div>;
  const r = res.r;
  const skipped = r.skipped?.length
    ? <div className="wt-result warn small" role="status">{t('wt.res.skipped', { paths: r.skipped.slice(0, 5).join(lang === 'zh' ? '、' : ', ') })}</div> : null;
  if (skipped && (r.status === 'nothing' || r.status === 'applied')) {
    return <>{r.status === 'applied' && <div className="wt-result ok small" role="status"><Icon name="check" size={13} />{plural(t('wt.res.applied', { n: r.files.length }), r.files.length)}</div>}{skipped}</>;
  }
  if (r.status === 'applied') return <div className="wt-result ok small" role="status"><Icon name="check" size={13} />{plural(t('wt.res.applied', { n: r.files.length }), r.files.length)}</div>;
  if (r.status === 'nothing') return <div className="wt-result small muted" role="status">{t('wt.res.nothing')}</div>;
  if (r.status === 'conflicts') {
    return (
      <div className="wt-result warn small" role="alert">
        {plural(t('wt.res.conflicts', { n: r.conflicts.length }), r.conflicts.length)}
        <span className="mono"> {r.conflicts.slice(0, 8).join(lang === 'zh' ? '、' : ', ')}{r.conflicts.length > 8 ? '…' : ''}</span>
      </div>
    );
  }
  return (
    <div className="wt-result err small" role="alert">
      {t('wt.res.failed')}
      {r.detail && <pre className="approval-detail git-detail">{r.detail}</pre>}
    </div>
  );
}
