// 任务顶部的独立副本小标签和它的面板：分支、基于哪里、还没应用到项目文件夹的改动、应用 / 撤销、打开文件夹。
// 小标签上的数字来自任务本身（服务端在运行、应用、Git 视图的写操作之后算好），不用轮询；面板打开时才取完整状态，
// 开着时（页面可见）每 3 秒取一次：别的任务跑完、项目里的合并做完、终端里改了文件，这些都不会改这个任务。
// 应用 / 撤销进行中不取（结果里带着新的状态）；刚做完时服务端推来的 git 事件是这次自己做的，也不再取。
// aga.json 里有脚本时多一节 setup：等允许、运行中（输出跟着 3 秒一次的轮询更新）、完成、失败、跳过。
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Task, WorktreeApplyResult, WorktreeStatus } from '../../shared/types.ts';
import { GIT_EVENT, worktreeApi } from './api.ts';
import { useT } from './i18n.ts';
import { Icon, copyText, desktop, plural, sshHostOf } from './ui.tsx';
import { useFixedPlace } from './git/BranchPicker.tsx';
import { ActBtn } from './git/GitHeader.tsx';
import { ConfirmDialog, type ConfirmSpec } from './git/Confirm.tsx';
import { gitErrorText } from './git/model.ts';
import { applyBlock, baseLine, includeLine, panelSummary, pendingRows, scriptListing, setupMark, setupView, shortBranch, workLocal, workRoot, type SetupAction, type SetupView } from './worktree.ts';
import './worktree.css';

/** 面板开着时最快多久取一次状态 */
const REFETCH_MS = 3000;
const SETUP_REFETCH_MS = 1000;
/** 应用 / 撤销做完后这么久之内的 git 事件算是这次自己做的（状态已经在结果里了） */
const OWN_EVENT_MS = 1500;
const PANEL_W = 360;
const DETAILS_KEY = 'aga.wtDetails';

type Result = { kind: 'apply'; r: WorktreeApplyResult } | { kind: 'undo'; n: number } | { kind: 'error'; code: string; detail?: string };

export function WorktreeChip({ task, notify, onDelete }: { task: Task; notify: (m: string) => void; onDelete: () => void }) {
  const { t, lang } = useT();
  const w = task.worktree!;
  const [open, setOpen] = useState(false);
  const [st, setSt] = useState<WorktreeStatus | null>(null);
  const [loadErr, setLoadErr] = useState<{ code: string; detail?: string } | null>(null);
  const [busy, setBusy] = useState<'apply' | 'undo' | 'setup' | null>(null);
  const [setupErr, setSetupErr] = useState<{ code: string; detail?: string } | null>(null);
  /** 正在做的 setup 操作（按钮上转圈） */
  const [doing, setDoing] = useState<SetupAction | null>(null);
  const [result, setResult] = useState<Result | null>(null);
  const [confirm, setConfirm] = useState<ConfirmSpec | null>(null);
  /** 详情展开没有：记在本机，下次打开面板还是一样 */
  const [detailsOpen, setDetailsOpen] = useState(() => localStorage.getItem(DETAILS_KEY) === '1');
  useEffect(() => { localStorage.setItem(DETAILS_KEY, detailsOpen ? '1' : '0'); }, [detailsOpen]);
  const wrap = useRef<HTMLSpanElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const pos = useFixedPlace(open, btn, panel, [!!st, st?.pending.length, result, loadErr, st?.setup?.state, setupErr], PANEL_W);
  const missing = !!w.missing || loadErr?.code === 'worktree-missing';
  const pending = w.pending ?? 0;

  // ---------- 读状态：打开时一次；开着时任务有变化（运行中、跑完）最多 3 秒一次 ----------
  const last = useRef(0);
  /** 上次应用 / 撤销做完的时间 */
  const opDone = useRef(0);
  /** 应用 / 撤销开始时加一：之前发出去的取状态回来时已经过时了，丢掉 */
  const epoch = useRef(0);
  const inflight = useRef(false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const fetchNow = async () => {
    if (inflight.current) return;
    inflight.current = true;
    last.current = Date.now();
    const at = epoch.current;
    try {
      const s = await worktreeApi.status(task.id);
      if (alive.current && at === epoch.current) { setSt(s); setLoadErr(null); }
    } catch (e: any) {
      if (alive.current && at === epoch.current) setLoadErr({ code: String(e?.message ?? e), ...(e?.detail ? { detail: String(e.detail) } : {}) });
    } finally { inflight.current = false; }
  };
  // setup 在跑时每秒取一次（看得到输出），否则 3 秒
  const setupRunning = st?.setup?.state === 'running';
  useEffect(() => {
    if (!open) return;
    if (busy) return;
    const every = setupRunning ? SETUP_REFETCH_MS : REFETCH_MS;
    const wait = Math.max(0, last.current + every - Date.now());
    const first = window.setTimeout(() => { void fetchNow(); }, wait);
    // 开着时轮询（页面不可见时跳过；离上次太近的也跳过）
    const tick = window.setInterval(() => {
      if (document.visibilityState === 'visible' && Date.now() - last.current >= every - 200) void fetchNow();
    }, every);
    return () => { window.clearTimeout(first); window.clearInterval(tick); };
  }, [open, task.updatedAt, busy, setupRunning]);
  // 服务端推的 git 事件：这个任务、项目文件夹或副本的仓库变了，马上取一次
  const busyRef = useRef(busy);
  busyRef.current = busy;
  useEffect(() => {
    if (!open) return;
    const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    const mine = new Set([task.cwd, w.dir, workLocal(task)].map(norm));
    const on = (e: Event) => {
      const ev = (e as CustomEvent<{ taskId: string; cwd: string }>).detail;
      if (!ev || busyRef.current || Date.now() - opDone.current < OWN_EVENT_MS) return;
      if (ev.taskId === task.id || mine.has(norm(ev.cwd ?? ''))) void fetchNow();
    };
    window.addEventListener(GIT_EVENT, on);
    return () => window.removeEventListener(GIT_EVENT, on);
  }, [open, task.id, task.cwd, w.dir, w.sub]);
  // 关掉时清掉上次的结果；下次打开重新取
  useEffect(() => { if (!open) { setResult(null); setSetupErr(null); last.current = 0; } }, [open]);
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
    setBusy('apply'); setResult(null); epoch.current++;
    try {
      const r = await worktreeApi.apply(task.id, force);
      if (alive.current) { setSt(r.status); setResult({ kind: 'apply', r: r.result }); }
    } catch (e: any) {
      // 带过去的改动在副本里被撤回去了：说清楚会把项目里哪些文件改回去，用户确认了再强制应用
      if (e?.message === 'worktree-reverts-carried' && alive.current) {
        const names = String(e.detail ?? '').split('\n').map((x) => x.trim()).filter(Boolean);
        setConfirm({ title: t('wt.revertTitle'), body: t('wt.revertBody'), names, ok: t('wt.revertForce'), danger: true, run: () => { void apply(true); } });
      } else if (alive.current) setResult(fail(e));
    } finally { last.current = opDone.current = Date.now(); if (alive.current) setBusy(null); }
  };
  const undo = async (force = false) => {
    if (busy) return;
    setBusy('undo'); setResult(null); epoch.current++;
    try {
      const r = await worktreeApi.undo(task.id, force);
      if (alive.current) { setSt(r.status); setResult({ kind: 'undo', n: r.undone.length }); }
    } catch (e: any) {
      // 应用之后又改过的文件：说清楚会覆盖哪些，用户确认了再强制撤销
      if (e?.message === 'undo-changed' && alive.current) {
        const names = String(e.detail ?? '').split('\n').map((x) => x.trim()).filter(Boolean);
        setConfirm({ title: t('wt.undoTitle'), body: t('wt.undoBody'), names, ok: t('wt.undoForce'), danger: true, run: () => { void undo(true); } });
      } else if (alive.current) setResult(fail(e));
    } finally { last.current = opDone.current = Date.now(); if (alive.current) setBusy(null); }
  };

  // ---------- setup 脚本：允许并运行、只允许、运行、跳过、停止 ----------
  const setupAct = async (a: SetupAction) => {
    if (busy || !st?.scripts) return;
    setBusy('setup'); setDoing(a); setSetupErr(null); epoch.current++;
    try {
      const s = a === 'skip' ? await worktreeApi.setupSkip(task.id)
        : a === 'stop' ? await worktreeApi.setupStop(task.id)
          : await worktreeApi.setup(task.id, a === 'allowRun' || a === 'allow' ? { trust: true, hash: st.scripts.hash } : {});
      if (alive.current) setSt(s);
    } catch (e: any) {
      if (alive.current) setSetupErr({ code: String(e?.message ?? e), ...(e?.detail ? { detail: String(e.detail) } : {}) });
      // 脚本和看到的不一样了、已经在跑了：取一次新的状态给用户看
      if (e?.message === 'worktree-scripts-changed' || e?.message === 'worktree-setup-running') void fetchNow();
    } finally { last.current = opDone.current = Date.now(); if (alive.current) { setBusy(null); setDoing(null); } }
  };

  const local = !!desktop && !sshHostOf(task.agentCwd);
  const root = workRoot(task);
  const block = st ? applyBlock(st, 'apply') : null;
  const undoBlock = st ? applyBlock(st, 'undo') : null;
  const why = (b: { key: string; op?: string } | null) => (busy ? t('wt.working') : b ? t(b.key, b.op ? { op: t(`git.op.${b.op}`) } : undefined) : null);
  const when = (at: number) => new Date(at).toLocaleString(lang === 'zh' ? 'zh-CN' : 'en', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  const mark = missing ? null : setupMark(w.setup?.state);
  const markText = mark === 'run' ? t('wt.setup.chipRunning') : mark ? t(w.setup?.state === 'failed' ? 'wt.setup.failed' : 'wt.setup.chipAsk') : '';
  const chipTitle = missing ? t('wt.sideMissing')
    : `${t('wt.chip', { branch: w.branch })}${pending ? ` · ${plural(t('wt.chipPending', { n: pending }), pending)}` : ''}${markText ? ` · ${markText}` : ''}`;
  const base = baseLine({ ...w, baseRef: w.baseRef ?? st?.baseRef });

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
    const sv = setupView(st);
    const lastConflicts = st.applied?.conflicts?.length && !(result?.kind === 'apply' && result.r.status === 'conflicts') ? st.applied.conflicts : null;
    const sum = panelSummary(st);
    // 刚应用成功：那一行就写“已应用 N 个文件（未提交）”，不再另起一行结果
    const fresh = result?.kind === 'apply' && result.r.status === 'applied' && !result.r.skipped?.length && sum === 'applied' ? result.r.files.length : null;
    body = (
      <>
        {sv && <SetupSection v={sv} busy={busy} doing={doing} err={setupErr} onAct={(a) => { void setupAct(a); }} />}
        <div className="wt-sec wt-main">
          {sum === 'pending' ? (
            <>
              <div className="wt-sec-title">{t('wt.pending')}<span className="wt-count">{st.pendingTotal}</span></div>
              <ul className="wt-files">
                {rows.map((f) => (
                  <li key={f.path} title={f.path}>
                    <span className="mono ellipsis grow">{f.path}</span>
                    <span className="wt-stat mono"><span className="add">+{f.added}</span> <span className="del">−{f.removed}</span></span>
                  </li>
                ))}
                {more > 0 && <li className="muted wt-more">{t('wt.more', { n: more })}</li>}
              </ul>
            </>
          ) : sum === 'applied' ? (
            <div className="wt-state ok" role={fresh != null ? 'status' : undefined}><Icon name="check" size={14} /><span>{fresh != null ? plural(t('wt.res.applied', { n: fresh }), fresh) : t('wt.allApplied')}</span></div>
          ) : <div className="wt-state muted">{t('wt.noChanges')}</div>}
          {st.ahead > 0 && <div className="small muted wt-ahead"><Icon name="branch" size={12} />{plural(t('wt.ahead', { n: st.ahead }), st.ahead)}</div>}
          {st.outside > 0 && <div className="small warn-line wt-note">{plural(t('wt.outside', { n: st.outside, sub: st.sub.replace(/\/+$/, '') }), st.outside)}</div>}
          {st.embedded.length > 0 && (
            <div className="small warn-line wt-note">{t('wt.embedded', { paths: st.embedded.slice(0, 5).join(lang === 'zh' ? '、' : ', ') + (st.embedded.length > 5 ? '…' : '') })}</div>
          )}
          {lastConflicts && (
            <div className="small warn-line wt-note">
              {t('wt.lastConflicts', { files: lastConflicts.slice(0, 8).join(lang === 'zh' ? '、' : ', ') })}
              <div>{t('wt.conflictSides', { branch: w.branch })}</div>
            </div>
          )}
          {result && fresh == null && <ResultLine res={result} branch={w.branch} />}
          {(sum === 'pending' || st.canUndo) && (
            <div className="wt-acts">
              {sum === 'pending' && (
                <ActBtn className="btn sm primary" why={why(block)} title={t('wt.applyHint')} onClick={() => { void apply(); }}>
                  {busy === 'apply' ? <span className="spinner" aria-hidden="true" /> : <Icon name="arrowDown" size={13} />}
                  <span className="ellipsis">{t('wt.apply')}</span>
                </ActBtn>
              )}
              {st.canUndo && (
                <ActBtn className="btn sm" why={why(undoBlock)} onClick={() => { void undo(); }}>
                  {busy === 'undo' ? <span className="spinner" aria-hidden="true" /> : <Icon name="undo" size={13} />}
                  <span className="ellipsis">{t('wt.undo')}</span>
                </ActBtn>
              )}
            </div>
          )}
          {sum === 'pending' && <div className="small muted wt-note">{t('wt.applyNote')}</div>}
        </div>
      </>
    );
  }

  const inc = st ? includeLine(st.included) : null;
  const details = missing ? null : (
    <details className="wt-details" open={detailsOpen} onToggle={(e) => setDetailsOpen((e.currentTarget as HTMLDetailsElement).open)}>
      <summary className="small muted">{t('wt.details')}</summary>
      <dl className="wt-facts small">
        <dt>{t('wt.d.branch')}</dt><dd className="mono ellipsis" title={w.branch}>{w.branch}</dd>
        <dt>{t('wt.d.from')}</dt><dd className="mono ellipsis">{base.vars.branch ? `${base.vars.branch} · ${base.vars.sha}` : base.vars.sha}</dd>
        <dt>{t('wt.d.folder')}</dt><dd className="mono ellipsis" title={root}>{root}</dd>
        {st?.applied && st.applied.files > 0 && (<><dt>{t('wt.d.applied')}</dt><dd>{plural(t('wt.d.appliedVal', { when: when(st.applied.at), n: st.applied.files }), st.applied.files)}</dd></>)}
      </dl>
      {st?.carried && <div className="small muted wt-note">{t('wt.carried')}</div>}
      {inc && (
        <div className="small muted wt-note">
          {plural(t(inc.key, inc.vars), Number(inc.vars?.n ?? 0))}
          {inc.error && <div className="warn-line">{t('wt.include.error', { error: inc.error })}</div>}
        </div>
      )}
      <div className="small muted wt-note">{t('wt.footer')}</div>
    </details>
  );

  return (
    <span ref={wrap} className="pop-anchor wt-anchor no-drag">
      <button ref={btn} type="button" className={`wt-chip${missing ? ' missing' : ''}${mark ? ` setup-${mark}` : ''}`} aria-haspopup="dialog" aria-expanded={open}
        title={chipTitle} aria-label={chipTitle} onClick={() => setOpen(!open)}>
        <Icon name={missing ? 'alert' : 'worktree'} size={12} />
        <span className="mono ellipsis">{shortBranch(w.branch)}</span>
        {!missing && pending > 0 && <span className="wt-badge" aria-hidden="true">{pending > 99 ? '99+' : pending}</span>}
        {/* setup 正在跑：小转圈；等允许、失败了：一个提醒的点 */}
        {mark === 'run' && <span className="pc-spin wt-chip-spin" aria-hidden="true" />}
        {mark === 'attn' && <span className="wt-dot" aria-hidden="true" />}
      </button>
      {open && (
        <div ref={panel} role="dialog" aria-label={t('wt.title')} tabIndex={-1} className={`pop wt-panel ${pos.bottom != null ? 'up' : 'down'}`}
          style={{ ...pos, width: PANEL_W }}
          onKeyDown={(e) => { if (e.key === 'Escape' && !confirm) { e.preventDefault(); e.stopPropagation(); setOpen(false); btn.current?.focus(); } }}>
          <div className="wt-head">
            <span className="wt-label grow">{t('wt.title')}</span>
            {local && !missing && (
              <button type="button" className="icon-btn sm" aria-label={t('wt.openFolder')} title={t('wt.openFolder')}
                onClick={() => { void desktop?.openPath(root); }}><Icon name="folder" size={14} /></button>
            )}
            <button type="button" className="icon-btn sm" aria-label={t('wt.copyPath')} title={`${t('wt.copyPath')}\n${root}`}
              onClick={() => { copyText(root); notify(t('msg.copied')); }}><Icon name="copy" size={14} /></button>
          </div>
          {!missing && <div className="small muted wt-intro">{t('wt.intro')}</div>}
          {body}
          {details}
        </div>
      )}
      <ConfirmDialog spec={confirm} onClose={() => setConfirm(null)} />
    </span>
  );
}

/** 应用 / 撤销的结果（对话里也会有一条说明） */
function ResultLine({ res, branch }: { res: Result; branch: string }) {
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
        <div>{t('wt.conflictSides', { branch })}</div>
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

/** setup 那一节：一行状态、要跑的命令（等允许时）、输出、按钮 */
function SetupSection({ v, busy, doing, err, onAct }: { v: SetupView; busy: string | null; doing: SetupAction | null; err: { code: string; detail?: string } | null; onAct: (a: SetupAction) => void }) {
  const { t } = useT();
  const label: Record<SetupAction, string> = {
    allowRun: t('wt.setup.allowRun'), allow: t('wt.setup.allow'), skip: t('wt.setup.skip'), stop: t('wt.setup.stop'), run: t('wt.setup.run'), rerun: t('wt.setup.rerun'),
  };
  const lineText = plural(t(v.line.key, v.line.vars), Number(v.line.vars?.n ?? 0));
  return (
    <div className="wt-sec wt-setup">
      <div className="wt-sec-title">{t('wt.setup.title')}</div>
      <div className={`wt-setup-line small ${v.tone}`} role={v.tone === 'err' ? 'alert' : 'status'}>
        {v.tone === 'run' && <span className="pc-spin" aria-hidden="true" />}
        {v.tone === 'warn' && <Icon name="alert" size={13} />}
        <span>{lineText}</span>
      </div>
      {v.commands && (v.commands.setup.length > 0 || v.commands.teardown.length > 0) && (
        <pre className="approval-detail git-detail wt-cmds">{scriptListing(t, v.commands)}</pre>
      )}
      {v.log != null && (v.logOpen
        ? <LogTail log={v.log} />
        : v.log && <details className="wt-log-more small"><summary className="muted">{t('wt.setup.showLog')}</summary><LogTail log={v.log} /></details>)}
      {err && (
        <div className="wt-result err small" role="alert">
          {gitErrorText(t, err.code)}
          {err.detail && <pre className="approval-detail git-detail">{err.detail}</pre>}
        </div>
      )}
      {v.actions.length > 0 && (
        <div className="wt-acts">
          {v.actions.map((a, i) => (
            <ActBtn key={a} className={`btn sm${i === 0 && (a === 'allowRun' || a === 'allow') ? ' primary' : ''}`} why={busy ? t('wt.working') : null}
              onClick={() => onAct(a)}>
              {doing === a ? <span className="spinner" aria-hidden="true" />
                : <Icon name={a === 'stop' ? 'stop' : a === 'skip' ? 'close' : a === 'allow' ? 'check' : 'play'} size={13} />}
              <span className="ellipsis">{label[a]}</span>
            </ActBtn>
          ))}
        </div>
      )}
      {v.kind === 'approval' && <div className="small muted wt-note">{t('wt.setup.allowHint')}</div>}
    </div>
  );
}

/** setup 的输出：新内容来了滚到最下面（用户往上翻着看时不动） */
function LogTail({ log }: { log: string }) {
  const { t } = useT();
  const ref = useRef<HTMLPreElement>(null);
  const stick = useRef(true);
  useLayoutEffect(() => { const el = ref.current; if (el && stick.current) el.scrollTop = el.scrollHeight; }, [log]);
  return (
    <pre ref={ref} className="approval-detail git-detail wt-log" tabIndex={0} aria-label={t('wt.setup.showLog')}
      onScroll={(e) => { const el = e.currentTarget; stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 8; }}>
      {log || <span className="muted">{t('wt.setup.noLog')}</span>}
    </pre>
  );
}
