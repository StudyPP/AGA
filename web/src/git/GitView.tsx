// 源代码管理（右侧面板原来的“变更”标签）：状态、轮询、选中的文件和所有写操作都在这里。
// 原则：AGA 自己从不暂存、提交、推送或丢弃；每个写操作都来自这里的一次点击或按键，AI 只起草说明。
import { useEffect, useMemo, useRef, useState } from 'react';
import type { GitStatus, GitStatusResult, Task } from '../../../shared/types.ts';
import { GIT_EVENT, api, gitApi, gitExpect, type GitExpect } from '../api.ts';
import { useT } from '../i18n.ts';
import { useShortcut } from '../hotkeys.tsx';
import { Icon, ResizeHandle, plural, sshHostOf, useHeight } from '../ui.tsx';
import { CommitBox, type CommitOpts } from './CommitBox.tsx';
import { ConfirmDialog, type ConfirmSpec } from './Confirm.tsx';
import { AllChanges, CommitDiff, FileDiff } from './DiffPane.tsx';
import { FileSections } from './FileSections.tsx';
import type { StatusFeed } from './useChangeTotals.ts';
import { ActBtn, GitHeader } from './GitHeader.tsx';
import { HistoryView } from './HistoryView.tsx';
import { StashMenu } from './StashMenu.tsx';
import { workLocal } from '../worktree.ts';
import {
  GROUPS, discardPlan, errorAction, gitErrorText, groupRows, loadErrorKind, nextSlowRuns, pollDelay, projectRel, sameRepo, splitPath,
  type Group, type Row,
} from './model.ts';

interface Fail { code: string; detail?: string }
type ActResult<T> = { ok: true; r: T } | { ok: false; fail: Fail };

/** 收起了哪些组、差异看文件还是全部：每个任务记一份（本页面内） */
const viewPrefs = new Map<string, { collapsed: Partial<Record<Group, boolean>>; mode: 'file' | 'all' }>();

const errOf = (e: any): Fail => ({ code: String(e?.message ?? e ?? 'error'), ...(e?.detail ? { detail: String(e.detail) } : {}) });

export function GitView({ task, refreshKey, aiOn, projectPath, openFile, openTerminal, feed }: {
  task: Task;
  /** 每次拿到新的状态（读到的、写操作返回的）交给顶栏的改动数；挂着时顶栏不再自己读 */
  feed?: StatusFeed;
  refreshKey: string;
  aiOn: boolean;
  /** 首页用的项目路径（初始化仓库用）；没有时用任务的路径 */
  projectPath?: string | null;
  openFile: (p: string) => void;
  openTerminal: () => void;
}) {
  const { t } = useT();
  const [status, setStatus] = useState<GitStatusResult | null>(null);
  const [loadErr, setLoadErr] = useState<Fail | null>(null);
  const [pending, setPendingState] = useState<string | null>(null);
  const [err, setErr] = useState<Fail | null>(null);
  const [showDetail, setShowDetail] = useState(false);
  const [notice, setNotice] = useState<{ sha: string; push: boolean } | null>(null);
  const [view, setView] = useState<'changes' | 'history'>('changes');
  const prefs = viewPrefs.get(task.id) ?? { collapsed: {}, mode: 'file' as const };
  const [collapsed, setCollapsedState] = useState(prefs.collapsed);
  const [mode, setModeState] = useState<'file' | 'all'>(prefs.mode);
  const [selected, setSelected] = useState<string | null>(null);
  const [focus, setFocus] = useState(0);
  const [commitSel, setCommitSel] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<ConfirmSpec | null>(null);
  const [stashOpen, setStashOpen] = useState(false);
  const [bump, setBump] = useState(0);
  // 每次拿到新的状态加一：选中文件的差异跟着重新取（未跟踪的文件没有行数，内容变了状态也看不出来）
  const [tick, setTick] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [abortArmed, setAbortArmed] = useState(false);
  const [initBusy, setInitBusy] = useState(false);
  const [diffH, setDiffH] = useHeight('aga.gitSplit', 260, 80, () => Math.max(80, window.innerHeight - 360));
  const ssh = !!sshHostOf(task.agentCwd);
  // 独立副本任务：读写的是副本（固定在自己的分支上，stash 整个仓库共用，不给用）
  const wtBranch = task.worktree?.branch ?? null;
  const here = workLocal(task);

  const savePrefs = (p: Partial<{ collapsed: Partial<Record<Group, boolean>>; mode: 'file' | 'all' }>) =>
    viewPrefs.set(task.id, { collapsed, mode, ...viewPrefs.get(task.id), ...p });
  const setCollapsed = (g: Group, v: boolean) => { const c = { ...collapsed, [g]: v }; setCollapsedState(c); savePrefs({ collapsed: c }); };
  const setMode = (m: 'file' | 'all') => { setModeState(m); savePrefs({ mode: m }); };

  // ---------- 读状态 ----------
  // 写操作进行中不轮询；轮询开始后有写操作完成（gen 变了）时丢掉这次轮询的结果，免得旧状态盖住新的
  const pendingRef = useRef<string | null>(null);
  const setPending = (k: string | null) => { pendingRef.current = k; setPendingState(k); };
  const inflight = useRef(false);
  const slow = useRef(0);
  const gen = useRef(0);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  // 正在读的时候又要读（写操作刚完成、别的窗口改了仓库）：读完再读一次，不丢这次刷新
  const again = useRef(false);
  const refresh = async (): Promise<void> => {
    if (inflight.current) { again.current = true; return; }
    inflight.current = true;
    again.current = false;
    const g = gen.current;
    const t0 = performance.now();
    try {
      const s = await gitApi.status(task.id);
      if (alive.current && g === gen.current) { setStatus(s); setLoadErr(null); setTick((n) => n + 1); }
    } catch (e) {
      if (alive.current && g === gen.current) setLoadErr(errOf(e));
    } finally {
      slow.current = nextSlowRuns(slow.current, performance.now() - t0);
      inflight.current = false;
    }
    if (again.current && alive.current) return refresh();
  };
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  // 状态换了（读到的、写操作返回的）：交给顶栏；挂着期间顶栏不自己读
  const feedRef = useRef(feed);
  feedRef.current = feed;
  useEffect(() => { if (status) feedRef.current?.push(status); }, [status]);
  useEffect(() => feed?.attach(), [feed]);

  // 打开标签、任务的 agent 消息状态变了（每次运行结束）时读一次
  useEffect(() => { void refreshRef.current(); }, [task.id, refreshKey]);
  // 窗口回到前台、标签页重新可见时读一次
  useEffect(() => {
    const on = () => { if (document.visibilityState === 'visible') void refreshRef.current(); };
    window.addEventListener('focus', on);
    document.addEventListener('visibilitychange', on);
    return () => { window.removeEventListener('focus', on); document.removeEventListener('visibilitychange', on); };
  }, []);
  // 别的窗口 / 任务改了同一个仓库（服务端推的 git 事件）
  useEffect(() => {
    const on = (e: Event) => {
      const ev = (e as CustomEvent<{ taskId: string; cwd: string }>).detail;
      if (ev && (ev.taskId === task.id || sameRepo(ev.cwd, here)) && !pendingRef.current) void refreshRef.current();
    };
    window.addEventListener(GIT_EVENT, on);
    return () => window.removeEventListener(GIT_EVENT, on);
  }, [task.id, here]);
  // 轻量轮询：本机 10 秒、SSH 30 秒，连续几次很慢时退到 60 秒；页面不可见或有写操作时跳过
  useEffect(() => {
    let timer = 0;
    let on = true;
    const tick = async () => {
      if (!on) return;
      if (document.visibilityState === 'visible' && !pendingRef.current) await refreshRef.current();
      if (on) timer = window.setTimeout(tick, pollDelay(ssh, slow.current));
    };
    timer = window.setTimeout(tick, pollDelay(ssh, slow.current));
    return () => { on = false; window.clearTimeout(timer); };
  }, [task.id, ssh]);

  const s: GitStatus | null = status && status.isGit ? status : null;
  // 写操作带的 HEAD 用最新读到的状态（确认框开着时可能又轮询过一次）
  const sRef = useRef(s);
  sRef.current = s;
  // 手动刷新：按钮转起来，SSH 上慢的时候也看得出在读
  const manualRefresh = () => {
    setErr(null);
    setBump((n) => n + 1);
    setRefreshing(true);
    void refresh().finally(() => { if (alive.current) setRefreshing(false); });
  };
  useShortcut('git.refresh', manualRefresh);

  // 提交成功的提示几秒后消失
  useEffect(() => {
    if (!notice) return;
    const id = window.setTimeout(() => setNotice(null), 8000);
    return () => window.clearTimeout(id);
  }, [notice]);
  // 放弃要点两次：第一次之后 3 秒内再点才算
  useEffect(() => {
    if (!abortArmed) return;
    const id = window.setTimeout(() => setAbortArmed(false), 3000);
    return () => window.clearTimeout(id);
  }, [abortArmed]);

  // ---------- 写操作 ----------
  /** 统一的写操作：带上界面看到的 HEAD、锁住按钮、用返回的状态；仓库在别处变了（git-stale）时顺手刷新。quiet = 错误由调用方显示 */
  const act = async <T,>(key: string, call: (x: GitExpect) => Promise<T>, pick: (r: T) => GitStatus, o: { quiet?: boolean } = {}): Promise<ActResult<T>> => {
    const cur = sRef.current;
    if (!cur) return { ok: false, fail: { code: 'not-git' } };
    if (pendingRef.current) return { ok: false, fail: { code: 'git-locked' } };
    setPending(key);
    gen.current++;
    if (!o.quiet) { setErr(null); setShowDetail(false); }
    setNotice(null);
    try {
      const r = await call(gitExpect(cur));
      if (alive.current) setStatus(pick(r));
      return { ok: true, r };
    } catch (e) {
      const f = errOf(e);
      if (alive.current && !o.quiet) setErr(f);
      // 失败时仓库可能已经变了一半（比如先 add -u 再提交，钩子拒绝了）：重新读一次状态
      queueMicrotask(() => { void refreshRef.current(); });
      return { ok: false, fail: f };
    } finally {
      // 写操作期间开始的读（窗口回到前台、手动刷新）拿到的是写到一半的状态：作废，别盖住刚用上的新状态
      gen.current++;
      if (alive.current) setPending(null); else pendingRef.current = null;
    }
  };
  const asStatus = (r: GitStatus) => r;
  const inner = (r: { status: GitStatus }) => r.status;

  const paths = (rows: Row[]) => rows.map((r) => r.entry.path);
  const stage = (rows: Row[] | 'all') => act('stage', (x) => gitApi.stage(task.id, x, rows === 'all' ? { all: true } : { paths: paths(rows) }), asStatus);
  const unstage = (rows: Row[] | 'all') => act('unstage', (x) => gitApi.unstage(task.id, x, rows === 'all' ? { all: true } : { paths: paths(rows) }), asStatus);
  const askDiscard = (rows: Row[]) => {
    const plan = discardPlan(rows);
    if (!plan) return;
    const name = splitPath(plan.paths[0]).name;
    const run = () => { void act('discard', (x) => gitApi.discard(task.id, x, plan.paths), asStatus); };
    // 确认框总是要弹：说清楚是删文件、丢改动还是把删掉的文件找回来
    if (plan.kind === 'delete') setConfirm({ title: t('git.confirm.deleteTitle', { name }), body: t('git.confirm.deleteBody'), ok: t('git.confirm.delete'), danger: true, run });
    else if (plan.kind === 'restore') setConfirm({ title: t('git.confirm.restoreTitle', { name }), body: t('git.confirm.restoreBody'), ok: t('git.confirm.restore'), run });
    else if (plan.kind === 'discard') setConfirm({ title: t('git.confirm.discardTitle', { name }), body: t('git.confirm.discardBody'), ok: t('git.confirm.discard'), danger: true, run });
    else {
      const n = plan.paths.length;
      setConfirm({
        title: plural(t('git.confirm.bulkTitle', { n }), n),
        body: plan.untracked ? plural(t('git.confirm.bulkBody', { k: plan.untracked }), plan.untracked) : t('git.confirm.bulkBodyTracked'),
        names: plan.names, ok: t('git.confirm.discard'), danger: true, run,
      });
    }
  };
  const commit = async (o: CommitOpts, newBranch?: string) => {
    const res = await act('commit', async (x) => {
      // 提交到新分支：先新建（会切过去，改动和暂存都带着），再用新的 HEAD 提交
      let expect = x;
      if (newBranch) expect = gitExpect((await gitApi.branch(task.id, x, 'create', newBranch)).status);
      return gitApi.commit(task.id, expect, o);
    }, (r) => r.status);
    if (!res.ok) return false;
    const st = res.r.status;
    setNotice({ sha: res.r.sha, push: !!st.branch.upstream && st.branch.ahead > 0 && !st.op });
    return true;
  };
  const push = () => act('push', (x) => gitApi.push(task.id, x), inner);
  const publish = () => act('publish', (x) => gitApi.push(task.id, x, { publish: true }), inner);
  const pull = () => act('pull', (x) => gitApi.pull(task.id, x), inner);
  const fetchRemote = () => act('fetch', (x) => gitApi.fetch(task.id, x), inner);
  const undo = () => act('undo', (x) => gitApi.undoCommit(task.id, x), inner);
  const opAction = (action: 'continue' | 'abort') => act(`op-${action}`, (x) => gitApi.op(task.id, x, action), inner);

  // ---------- 选中的文件 ----------
  const all = useMemo(() => (s ? GROUPS.flatMap((g) => groupRows(s)[g]) : []), [s]);
  const selRow = all.find((r) => r.key === selected) ?? null;
  // 选中的文件换了组（暂存 / 取消暂存）时跟过去；没了就清掉
  useEffect(() => {
    if (!selected || !s || selRow) return;
    const path = selected.slice(selected.indexOf(':') + 1);
    setSelected(all.find((r) => r.entry.path === path)?.key ?? null);
  }, [s]);
  const select = (r: Row) => { setSelected(r.key); setMode('file'); };
  const open = (r: Row) => { if (!s) return; const p = projectRel(r.entry.path, s.prefix); if (p !== null) openFile(p); };
  const sig = selRow && s ? `${selRow.entry.code}|${selRow.entry.add ?? ''}|${selRow.entry.del ?? ''}|${selRow.entry.orig ?? ''}|${s.branch.oid ?? ''}` : '';

  // ---------- 初始化 / 出错 ----------
  const init = () => {
    if (initBusy) return;
    setInitBusy(true);
    api.gitInit(projectPath || task.agentCwd).then(() => refresh()).catch((e) => setErr(errOf(e))).finally(() => setInitBusy(false));
  };
  const openAbout = () => {
    // 设置页按 sessionStorage 记的分组打开；已经开着时用事件通知它切换
    try { sessionStorage.setItem('aga.settingsTab', 'about'); sessionStorage.setItem('aga.settingsRow', 'about.git'); } catch { /* 无痕模式 */ }
    location.hash = '#/settings';
    window.dispatchEvent(new CustomEvent('aga:settings-tab', { detail: { tab: 'about', row: 'about.git' } }));
  };

  const errBar = err && (
    <div className="git-alert" role="alert">
      <Icon name="alert" size={14} />
      <div className="git-alert-body">
        <div>{gitErrorText(t, err.code)}</div>
        {err.detail && showDetail && <pre className="approval-detail git-detail">{err.detail}</pre>}
        <div className="git-alert-acts">
          {err.detail && <button type="button" className="link-btn muted small" onClick={() => setShowDetail(!showDetail)}>{showDetail ? t('git.hideDetails') : t('git.details')}</button>}
          {errorAction(err.code) === 'terminal' && <button type="button" className="link-btn small" onClick={openTerminal}>{t('git.menu.terminal')}</button>}
          {errorAction(err.code) === 'pull' && s?.branch.upstream && <button type="button" className="link-btn small" onClick={() => { void pull(); }}>{t('git.menu.pull')}</button>}
        </div>
      </div>
      <button type="button" className="icon-btn sm" aria-label={t('git.dismiss')} title={t('git.dismiss')} onClick={() => setErr(null)}><Icon name="x" size={12} /></button>
    </div>
  );

  let body;
  if (!status && !loadErr) {
    body = <div className="pane-msg muted">{t('git.loading')}</div>;
  } else if (!s && loadErr) {
    const kind = loadErrorKind(loadErr.code);
    // 远程项目上没装 git：说的是那台主机，不用重启 AGA，也不指向本机的设置
    const host = sshHostOf(task.agentCwd);
    const remoteMissing = kind === 'missing' && !!host;
    body = (
      <div className="git-state">
        <Icon name={kind === 'ssh' ? 'remote' : 'alert'} size={20} />
        <div className="git-state-title">{kind === 'missing' ? t('git.missing') : kind === 'ssh' ? t('git.sshDown') : t('git.loadFailed')}</div>
        <div className="small muted">{remoteMissing ? t('git.sshGitMissing', { host: host ?? '' }) : kind === 'missing' ? t('git.missingHint') : gitErrorText(t, loadErr.code)}</div>
        {loadErr.detail && <pre className="approval-detail git-detail">{loadErr.detail}</pre>}
        <div className="row-btns">
          {kind === 'missing' && !remoteMissing && <button type="button" className="btn sm" onClick={openAbout}>{t('git.openAbout')}</button>}
          <button type="button" className="btn sm" onClick={manualRefresh}><Icon name="refresh" size={13} />{t('git.retry')}</button>
        </div>
      </div>
    );
  } else if (status && !status.isGit) {
    body = (
      <div className="git-state">
        <Icon name="branch" size={20} />
        <div className="git-state-title">{t('diff.notGit')}</div>
        <div className="row-btns">
          <button type="button" className="btn sm primary" disabled={initBusy} onClick={init}>
            {initBusy && <span className="spinner" aria-hidden="true" />}{t('git.init')}
          </button>
        </div>
        {errBar}
      </div>
    );
  } else if (s) {
    const opName = s.op ? t(`git.op.${s.op}`) : '';
    const b = s.branch;
    body = (
      <>
        <GitHeader taskId={task.id} s={s} pending={pending} refreshing={refreshing} worktree={wtBranch} a={{
          refresh: manualRefresh, push: () => { void push(); }, publish: () => { void publish(); }, pull: () => { void pull(); }, fetch: () => { void fetchRemote(); },
          undo: () => { void undo(); }, stash: () => setStashOpen(true), history: () => { setView('history'); setCommitSel(null); }, terminal: openTerminal,
          setStatus: (x) => { gen.current++; setStatus(x); }, loadError: (code) => setErr({ code }),
        }} />
        {wtBranch && (
          <div className="git-sub git-wt small muted" title={t('wt.gitHint')}>
            <Icon name="worktree" size={12} /><span className="ellipsis">{t('wt.chip', { branch: wtBranch })}</span>
          </div>
        )}
        {s.prefix && <div className="git-sub small muted" title={`${t('git.subdir', { prefix: s.prefix.replace(/\/$/, '') })}\n${s.top}`}>{t('git.subdir', { prefix: s.prefix.replace(/\/$/, '') })}</div>}
        {errBar}
        {loadErr && (
          <div className="git-banner" role="status" title={loadErr.detail}>{t('git.loadFailed')}: {gitErrorText(t, loadErr.code)}</div>
        )}
        {notice && (
          <div className="git-notice" role="status">
            <Icon name="check" size={13} />
            <span className="grow">{t('git.commit.done', { sha: notice.sha })}</span>
            {notice.push && <button type="button" className="link-btn small" onClick={() => { void push(); }}>{t('git.menu.push')}</button>}
            <button type="button" className="icon-btn sm" aria-label={t('git.dismiss')} title={t('git.dismiss')} onClick={() => setNotice(null)}><Icon name="x" size={12} /></button>
          </div>
        )}
        {s.op && (
          <div className="git-banner op">
            <span className="grow">{s.conflicts.length ? t('git.banner.op', { op: opName }) : t('git.banner.opReady', { op: opName })}</span>
            <ActBtn className="btn sm" why={s.conflicts.length ? t('git.banner.continueOff') : s.busy ? t('git.err.task-running') : pending ? t('git.working') : null}
              onClick={() => { void opAction('continue'); }}>{t('git.banner.continue')}</ActBtn>
            <ActBtn className={`btn sm${abortArmed ? ' git-armed' : ' ghost'}`} why={s.busy ? t('git.err.task-running') : pending ? t('git.working') : null}
              onClick={() => { if (!abortArmed) { setAbortArmed(true); return; } setAbortArmed(false); void opAction('abort'); }}>
              {abortArmed ? t('git.banner.abortConfirm') : t('git.banner.abort')}
            </ActBtn>
          </div>
        )}
        {s.busy && <div className="git-banner busy"><span className="spinner" aria-hidden="true" />{t('git.banner.busy')}</div>}
        {b.head === null && b.oid && !s.op && <div className="git-banner">{t('git.banner.detached', { sha: b.oid.slice(0, 7) })}</div>}
        {s.truncated && <div className="git-banner">{t('git.banner.truncated', { shown: (s.staged.length + s.unstaged.length + s.untracked.length + s.conflicts.length).toLocaleString(), n: s.total.toLocaleString() })}</div>}
        {view === 'history' ? (
          <div className="git-list">
            <HistoryView taskId={task.id} head={b.oid} selected={commitSel} onSelect={setCommitSel} onBack={() => setView('changes')} />
          </div>
        ) : (
          <>
            <CommitBox key={task.id} taskId={task.id} s={s} aiOn={aiOn} pending={pending} onCommit={commit} noNewBranch={wtBranch ? t('git.err.worktree-branch-locked') : null} onError={(code, detail) => setErr({ code, ...(detail ? { detail } : {}) })} />
            <div className="git-list">
              <FileSections s={s} collapsed={collapsed} setCollapsed={setCollapsed} selected={selected} focus={focus} setFocus={setFocus} pending={pending}
                a={{ stage: (r) => { void stage(r); }, unstage: (r) => { void unstage(r); }, discard: askDiscard, open, select }} />
            </div>
          </>
        )}
        <ResizeHandle axis="y" side="bottom" width={diffH} setWidth={setDiffH} label={t('git.diff.resize')} />
        <div className="git-diff" style={{ height: diffH }}>
          <div className="git-diff-bar">
            {view === 'history' ? (
              <span className="small muted ellipsis grow">{commitSel ? commitSel.slice(0, 7) : t('git.history.pick')}</span>
            ) : (
              <>
                <div className="view-toggle git-seg" role="group" aria-label={t('git.diff.mode')}>
                  <button type="button" aria-pressed={mode === 'file'} onClick={() => setMode('file')}>{t('git.diff.file')}</button>
                  <button type="button" aria-pressed={mode === 'all'} onClick={() => setMode('all')}>{t('git.diff.all')}</button>
                </div>
                {mode === 'file' && selRow && (
                  <span className="small muted ellipsis grow" title={selRow.entry.path}>
                    <span className="mono">{selRow.entry.path}</span>
                    {' · '}{selRow.group === 'staged' ? t('git.diff.staged') : selRow.untracked ? t('git.diff.untracked') : selRow.group === 'conflicts' ? t('git.code.U') : t('git.diff.unstaged')}
                  </span>
                )}
                <span className="spacer" />
                {mode === 'file' && selRow && projectRel(selRow.entry.path, s.prefix) !== null && !selRow.entry.sub && (
                  <button type="button" className="icon-btn sm" aria-label={t('git.act.open')} title={t('git.act.open')} onClick={() => open(selRow)}><Icon name="external" size={13} /></button>
                )}
              </>
            )}
          </div>
          <div className="diff-scroll">
            {view === 'history'
              ? (commitSel ? <CommitDiff taskId={task.id} sha={commitSel} /> : null)
              : mode === 'all' ? <AllChanges task={task} refreshKey={`${refreshKey}|${b.oid ?? ''}|${s.staged.length}|${s.unstaged.length}|${s.untracked.length}`} bump={bump} openFile={openFile} />
                : selRow ? <FileDiff taskId={task.id} row={selRow} sig={sig} bump={bump} tick={`${refreshKey}|${tick}`} />
                  : <div className="pane-msg muted">{t('git.diff.pick')}</div>}
          </div>
        </div>
        {!wtBranch && <StashMenu open={stashOpen} onClose={() => setStashOpen(false)} taskId={task.id} s={s}
          run={async (key, call) => { const r = await act(key, call, inner, { quiet: true }); return r.ok ? null : r.fail; }} />}
      </>
    );
  }

  return (
    <div className="git-view">
      {body}
      <ConfirmDialog spec={confirm} onClose={() => setConfirm(null)} />
      <div className="pane-foot">{t('git.footer')}</div>
    </div>
  );
}
