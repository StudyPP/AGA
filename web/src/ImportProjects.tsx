// 从 agent 软件导入项目：列出 Claude Code、Codex、Antigravity 等软件里用过的文件夹，勾选后加进侧栏。
import { useEffect, useMemo, useState } from 'react';
import type { ProjectCandidate } from '../../shared/types.ts';
import { api, ApiError } from './api.ts';
import { errorText, useT, type T } from './i18n.ts';
import { AgentIcon, Icon, Modal, agentName, plural } from './ui.tsx';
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

export function ImportProjects({ open, onClose, notify }: { open: boolean; onClose: () => void; notify: (m: string) => void }) {
  const { t } = useT();
  const [list, setList] = useState<ProjectCandidate[] | null>(null);
  const [err, setErr] = useState('');
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [q, setQ] = useState('');
  const [busy, setBusy] = useState(false);

  const scan = () => {
    setList(null); setErr('');
    api.scanProjects().then((r) => {
      setList(r);
      // 默认选上最近 30 天用过的
      setPicked(new Set(recentOnes(r)));
    }).catch((e) => { setErr(errorText(t, e instanceof ApiError ? e.message : String(e))); setList([]); });
  };
  useEffect(() => {
    if (!open) return;
    setQ('');
    scan();
  }, [open]);

  const shown = useMemo(() => {
    const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
    return (list ?? []).filter((c) => words.every((w) => `${c.name} ${c.path}`.toLowerCase().includes(w)));
  }, [list, q]);

  const toggle = (path: string) => setPicked((s) => {
    const n = new Set(s);
    if (n.has(path)) n.delete(path); else n.add(path);
    return n;
  });
  const go = async () => {
    // 按列表顺序导入（最近用过的在前，侧栏里也在前）
    const paths = (list ?? []).filter((c) => picked.has(c.path)).map((c) => c.path);
    if (!paths.length) return;
    setBusy(true);
    try {
      const r = await api.importProjects(paths);
      const msg = [r.added.length ? plural(t('import.done', { n: r.added.length }), r.added.length) : '', r.failed.length ? t('import.someFailed', { n: r.failed.length }) : ''].filter(Boolean).join('\n');
      if (msg) notify(msg);
      onClose();
    } catch (e) {
      notify(errorText(t, e instanceof ApiError ? e.message : String(e)));
    } finally {
      setBusy(false);
    }
  };

  const n = (list ?? []).filter((c) => picked.has(c.path)).length;
  return (
    <Modal open={open} onClose={onClose} title={t('import.title')}>
      <div className="new-project import-proj">
        <span className="small muted">{t('import.intro')}</span>
        {list === null ? (
          <div className="import-empty" role="status"><span className="spinner" aria-hidden="true" />{t('import.loading')}</div>
        ) : list.length === 0 ? (
          <div className="import-empty col" role="status">
            <Icon name="folder" size={22} />
            <span className="strong">{err || t('import.empty')}</span>
            {!err && <span className="small muted">{t('import.emptyHint')}</span>}
          </div>
        ) : (
          <>
            <div className="import-tools">
              <span className="import-filter">
                <Icon name="search" size={14} />
                <input className="input" value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('import.filter')} aria-label={t('import.filter')} autoFocus spellCheck={false} />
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
                          title={`${agentName(s.agent) ?? s.agent}${s.sessions ? ` · ${plural(t('import.sessions', { n: s.sessions }), s.sessions)}` : ''}${s.lastUsed ? ` · ${agoText(t, s.lastUsed)}` : ''}`}>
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
        )}
        <div className="row-btns modal-foot">
          {list && list.length > 0 ? <span className="small muted">{t('import.count', { n, total: list.length })}</span> : list && (
            <button type="button" className="btn sm ghost" onClick={scan}><Icon name="refresh" size={13} />{t('import.retry')}</button>
          )}
          <span className="spacer" />
          <button type="button" className="btn" onClick={onClose}>{t('newProject.cancel')}</button>
          <button type="button" className="btn primary" disabled={busy || !n} onClick={go}>{t('import.go', { n })}</button>
        </div>
      </div>
    </Modal>
  );
}
