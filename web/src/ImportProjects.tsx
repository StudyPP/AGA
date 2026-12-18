// 从 agent 软件导入项目：列出 Claude Code、Codex、Antigravity 等软件里用过的文件夹，勾选后加进侧栏。
// 列表本身（筛选、最近 / 全选 / 全不选、勾选）是 ImportList + useImportScan，对话框和首次使用向导共用。
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import type { ProjectCandidate } from '../../shared/types.ts';
import { api, ApiError } from './api.ts';
import { errorText, useT, type T } from './i18n.ts';
import { AgentIcon, Icon, Modal, agentName, plural } from './ui.tsx';
import { watchHistoryJob } from './history.ts';
import { HISTORY_AGENTS, HISTORY_CAP } from '../../shared/types.ts';
import './projimport.css';

const DAY = 86400_000;
const wslDistro = (p: string) => /^[\\/]{2}wsl(?:\.localhost|\$)[\\/]([^\\/]+)/i.exec(p)?.[1] ?? null;

/** 多久以前用过：今天 / 3 天前 / 2 个月前 */
export function agoText(t: T, at: number, now = Date.now()): string {
  const d = now - at;
  if (d < DAY) return d < 3600_000 * 1.5 ? t('import.today') : t('import.hours', { n: Math.floor(d / 3600_000) });
  if (d < 45 * DAY) return t('import.days', { n: Math.round(d / DAY) });
  if (d < 365 * DAY) return t('import.months', { n: Math.round(d / (30 * DAY)) });
  return t('import.years', { n: Math.round(d / (365 * DAY)) });
}

const recentOnes = (list: ProjectCandidate[]) => list.filter((c) => (c.lastUsed ?? 0) > Date.now() - 30 * DAY).map((c) => c.path);

/**
 * 查找候选项目和勾选状态。active 变成 true 时重新查（对话框每次打开都查一遍）；
 * load 可以换成缓存的查找（向导在第 1 步就开始查，到第 3 步直接有结果）；hide 里的路径不列出（侧栏里已有的）
 */
export function useImportScan(active: boolean, load: () => Promise<ProjectCandidate[]> = api.scanProjects, hide: string[] = []) {
  const { t } = useT();
  const [raw, setRaw] = useState<ProjectCandidate[] | null>(null);
  const [err, setErr] = useState('');
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [q, setQ] = useState('');
  const hideKey = hide.join('\n');
  const list = useMemo(() => {
    if (!raw || !hide.length) return raw;
    const h = new Set(hide);
    return raw.filter((c) => !h.has(c.path));
  }, [raw, hideKey]);
  const scan = (fresh = false) => {
    setRaw(null); setErr('');
    let alive = true;
    (fresh ? api.scanProjects() : load()).then((r) => {
      if (!alive) return;
      setRaw(r);
      // 默认选上最近 30 天用过的
      setPicked(new Set(recentOnes(r)));
    }).catch((e) => { if (alive) { setErr(errorText(t, e instanceof ApiError ? e.message : String(e))); setRaw([]); } });
    return () => { alive = false; };
  };
  useEffect(() => {
    if (!active) return;
    setQ('');
    return scan();
  }, [active]);
  const shown = useMemo(() => {
    const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
    return (list ?? []).filter((c) => words.every((w) => `${c.name} ${c.path}`.toLowerCase().includes(w)));
  }, [list, q]);
  /** 按列表顺序（最近用过的在前）的已选路径 */
  const chosen = (list ?? []).filter((c) => picked.has(c.path)).map((c) => c.path);
  return { list, err, picked, setPicked, q, setQ, shown, chosen, rescan: () => { scan(true); } };
}
export type ImportScan = ReturnType<typeof useImportScan>;

/**
 * 导入：返回加进去的路径；有结果时用 notify 报数（成功几个、失败几个）。
 * history：同时在后台导入这些项目的历史会话，做完时 App 再提示一次导入了多少（见 history.ts）
 */
export async function importChosen(t: T, paths: string[], notify: (m: string) => void, history = false): Promise<string[]> {
  const r = await api.importProjects(paths, history);
  const lead = [
    r.added.length ? plural(t('import.done', { n: r.added.length }), r.added.length) : '',
    r.failed.length ? t('import.someFailed', { n: r.failed.length }) : '',
  ].filter(Boolean).join('\n');
  const msg = [lead, r.history ? t('hist.running') : ''].filter(Boolean).join('\n');
  if (msg) notify(msg);
  // 先提示上面这句再等历史会话的结果（很快做完时结果马上就来，顺序反了会被上面这句盖掉）；
  // 结果的提示会盖掉上面这句，所以把添加了几个、几个没成带上
  if (r.history) watchHistoryJob(r.history.job, api.historyJob, undefined, undefined, lead || undefined);
  return r.added;
}

const HIST_KEY = 'aga.importHistory';
/** 对话框里“同时导入历史会话”勾不勾（默认勾上；记在这个浏览器里） */
function useWithHistory(): [boolean, (v: boolean) => void] {
  const [on, setOn] = useState(() => { try { return localStorage.getItem(HIST_KEY) !== '0'; } catch { return true; } });
  const set = (v: boolean) => { setOn(v); try { localStorage.setItem(HIST_KEY, v ? '1' : '0'); } catch { /* 存不了就只管这一次 */ } };
  return [on, set];
}

/** 候选项目列表：加载中、空、筛选 + 快捷勾选 + 列表；empty 可以换掉默认的空状态 */
export function ImportList({ scan, autoFocus = true, empty }: { scan: ImportScan; autoFocus?: boolean; empty?: ReactNode }) {
  const { t } = useT();
  const { list, err, picked, setPicked, q, setQ, shown } = scan;
  const toggle = (path: string) => setPicked((s) => {
    const n = new Set(s);
    if (n.has(path)) n.delete(path); else n.add(path);
    return n;
  });
  if (list === null) return <div className="import-empty" role="status"><span className="spinner" aria-hidden="true" />{t('import.loading')}</div>;
  if (list.length === 0) {
    return !err && empty ? <>{empty}</> : (
      <div className="import-empty col" role="status">
        <Icon name="folder" size={22} />
        <span className="strong">{err || t('import.empty')}</span>
        {!err && <span className="small muted">{t('import.emptyHint')}</span>}
      </div>
    );
  }
  return (
    <>
      <div className="import-tools">
        <span className="import-filter">
          <Icon name="search" size={14} />
          <input className="input" value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('import.filter')} aria-label={t('import.filter')} autoFocus={autoFocus} spellCheck={false} />
        </span>
        <span className="wsl-pick">
          <button type="button" className="chip sm" onClick={() => setPicked(new Set(recentOnes(list)))}>{t('import.recent')}</button>
          <button type="button" className="chip sm" onClick={() => setPicked((s) => new Set([...s, ...shown.map((c) => c.path)]))}>{t('import.all')}</button>
          <button type="button" className="chip sm" onClick={() => setPicked(new Set())}>{t('import.none')}</button>
        </span>
      </div>
      <div className="import-list" role="list" aria-label={t('import.title')}>
        {shown.map((c) => {
          const distro = c.kind === 'wsl' ? (wslDistro(c.path) ?? 'WSL') : null;
          return (
            <label key={c.path} role="listitem" className={`import-row${picked.has(c.path) ? ' on' : ''}`}>
              <input type="checkbox" checked={picked.has(c.path)} onChange={() => toggle(c.path)} />
              <span className="import-main">
                <span className="import-name">
                  <span className="ellipsis">{c.name}</span>
                  {distro && <span className="env-tag" title={t('side.wslTag', { distro })}><Icon name="remote" size={10} />WSL</span>}
                </span>
                <span className="mono small muted ellipsis" title={c.path}>{c.path}</span>
              </span>
              <span className="import-src">
                {c.sources.map((s) => (
                  <span key={s.agent} className="import-agent"
                    title={`${agentName(s.agent) ?? s.agent}${s.sessions ? ` · ${plural(t('import.sessions', { n: s.sessions }), s.sessions)}` : ''}${s.lastUsed ? ` · ${agoText(t, s.lastUsed)}` : ''}${(HISTORY_AGENTS as readonly string[]).includes(s.agent) ? '' : ` · ${t('import.noHistory')}`}`}>
                    <AgentIcon agent={s.agent} size={14} />
                    {s.sessions ? <span className="import-n">{s.sessions}</span> : null}
                  </span>
                ))}
              </span>
              <span className="import-time small muted">{c.lastUsed ? agoText(t, c.lastUsed) : ''}</span>
            </label>
          );
        })}
        {shown.length === 0 && <span className="small muted import-none">{t('import.noMatch')}</span>}
      </div>
    </>
  );
}

export function ImportProjects({ open, onClose, notify }: { open: boolean; onClose: () => void; notify: (m: string) => void }) {
  const { t } = useT();
  const scan = useImportScan(open);
  const [busy, setBusy] = useState(false);
  const [withHistory, setWithHistory] = useWithHistory();
  const { list, chosen } = scan;
  const go = async () => {
    // 按列表顺序导入（最近用过的在前，侧栏里也在前）
    if (!chosen.length) return;
    setBusy(true);
    try {
      await importChosen(t, chosen, notify, withHistory);
      onClose();
    } catch (e) {
      notify(errorText(t, e instanceof ApiError ? e.message : String(e)));
    } finally {
      setBusy(false);
    }
  };

  const n = chosen.length;
  return (
    <Modal open={open} onClose={onClose} title={t('import.title')}>
      <div className="new-project import-proj">
        <span className="small muted">{t('import.intro')}</span>
        <ImportList scan={scan} />
        {list && list.length > 0 && (
          <label className="check-row import-history" title={t('import.withHistoryHint')}>
            <input type="checkbox" checked={withHistory} onChange={(e) => setWithHistory(e.target.checked)} />
            {t('import.withHistory', { cap: HISTORY_CAP })}
          </label>
        )}
        <div className="row-btns modal-foot">
          {list && list.length > 0 ? <span className="small muted">{t('import.count', { n, total: list.length })}</span> : list && (
            <button type="button" className="btn sm ghost" onClick={scan.rescan}><Icon name="refresh" size={13} />{t('import.retry')}</button>
          )}
          <span className="spacer" />
          <button type="button" className="btn" onClick={onClose}>{t('newProject.cancel')}</button>
          <button type="button" className="btn primary" disabled={busy || !n} onClick={go}>{t('import.go', { n })}</button>
        </div>
      </div>
    </Modal>
  );
}
