// 用量页：三个软件各自报告的额度（含重置时间），以及 AGA 里运行累计的 token、费用和时长。
import { useEffect, useState } from 'react';
import type { AgentId, AgentUsage, AppState, LimitWindow, UsageTotals } from '../../shared/types.ts';
import { AGENT_IDS } from '../../shared/types.ts';
import { api, ApiError } from './api.ts';
import { errorText, useT } from './i18n.ts';
import { AgentIcon, Icon, agentName } from './ui.tsx';

const fmtNum = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(2)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e4 ? `${(n / 1e3).toFixed(1)}K` : String(Math.round(n)));
const fmtMs = (ms: number) => {
  const m = Math.round(ms / 60000);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
};

function useRel() {
  const { lang } = useT();
  return (at: number) => {
    const diff = at - Date.now();
    const abs = Math.abs(diff);
    const zh = lang === 'zh';
    if (abs < 3600_000) { const m = Math.max(1, Math.round(abs / 60000)); return zh ? `${m} 分钟` : `${m} min`; }
    if (abs < 86400_000) { const h = Math.floor(abs / 3600_000); const m = Math.round((abs % 3600_000) / 60000); return zh ? `${h} 小时 ${m} 分` : `${h} h ${m} min`; }
    const d = Math.floor(abs / 86400_000); const h = Math.round((abs % 86400_000) / 3600_000);
    return zh ? `${d} 天 ${h} 小时` : `${d} d ${h} h`;
  };
}

function LimitBar({ w }: { w: LimitWindow }) {
  const { t, lang } = useT();
  const rel = useRel();
  const p = w.usedPercent ?? 0;
  const level = p >= 90 ? 'hot' : p >= 70 ? 'warm' : 'ok';
  const name = t(`usage.window.${w.id}`) === `usage.window.${w.id}` ? w.id : t(`usage.window.${w.id}`);
  return (
    <div className="limit">
      <div className="limit-head">
        <span className="strong">{name}{w.label ? <span className="muted"> · {w.label}</span> : null}</span>
        <span className="spacer" />
        <span className="small">{w.usedPercent == null ? '—' : t('usage.used', { p })}</span>
      </div>
      <div className={`limit-track ${level}`}><span style={{ width: `${Math.min(100, Math.max(0, p))}%` }} /></div>
      {w.resetsAt && (
        <div className="small muted" title={new Date(w.resetsAt).toLocaleString(lang === 'zh' ? 'zh-CN' : 'en-US')}>
          <Icon name="clock" size={11} /> {w.resetsAt > Date.now() ? t('usage.resetsIn', { t: rel(w.resetsAt) }) : new Date(w.resetsAt).toLocaleString()}
        </div>
      )}
    </div>
  );
}

function Totals({ u }: { u: UsageTotals }) {
  const { t } = useT();
  return (
    <div className="totals">
      <div><b>{u.runs}</b><span>{t('usage.runs')}</span></div>
      <div><b>{fmtNum(u.inputTokens)}</b><span>{t('usage.tokensIn')}</span></div>
      <div><b>{fmtNum(u.outputTokens)}</b><span>{t('usage.tokensOut')}</span></div>
      <div><b>{fmtNum(u.cachedTokens)}</b><span>{t('usage.cached')}</span></div>
      <div><b>{u.costUsd ? `$${u.costUsd.toFixed(2)}` : '—'}</b><span>{t('usage.cost')}</span></div>
      <div><b>{fmtMs(u.ms)}</b><span>{t('usage.time')}</span></div>
    </div>
  );
}

function AgentCard({ agent, u, refreshing, notify }: { agent: AgentId; u: AgentUsage; refreshing: boolean; notify: (m: string) => void }) {
  const { t, lang } = useT();
  const rel = useRel();
  const [busy, setBusy] = useState(false);
  const l = u.limits;
  const models = Object.entries(u.byModel).sort((a, b) => b[1].runs - a[1].runs);
  const useReset = async () => {
    if (!confirm(t('usage.codexResetConfirm'))) return;
    setBusy(true);
    try { await api.codexReset(); } catch (e) { notify(errorText(t, e instanceof ApiError ? e.message : String(e))); } finally { setBusy(false); }
  };
  return (
    <section className="usage-card">
      <div className="usage-head">
        <AgentIcon agent={agent} size={30} />
        <div className="grow col">
          <b>{agentName(agent)}</b>
          <span className="small muted">
            {l?.plan ? `${t('usage.plan', { p: l.plan })} · ` : ''}
            {l ? t('usage.readAt', { t: `${rel(l.at)}${lang === 'zh' ? '前' : ' ago'}` }) : t('usage.notRead')}
          </span>
        </div>
        {agent === 'cx' && (l?.resetCredits ?? 0) > 0 && (
          <button type="button" className="btn soft" disabled={busy || refreshing} onClick={useReset} title={t('usage.codexResetLeft', { n: l!.resetCredits! })}>
            <Icon name="reset" size={14} />{t('usage.codexReset')}<span className="count-badge">{l!.resetCredits}</span>
          </button>
        )}
      </div>
      <div className="usage-limits">
        {refreshing && !l && <div className="muted small"><span className="spinner" /> {t('usage.refreshing')}</div>}
        {l?.windows.map((w, i) => <LimitBar key={i} w={w} />)}
        {l && !l.windows.length && !l.error && <div className="muted small">—</div>}
        {l?.error && <div className="warn-line">{errorText(t, l.error)}</div>}
        {agent !== 'cx' && l && <div className="small muted">{t('usage.noReset', { agent: agentName(agent) })}</div>}
      </div>
      <div className="usage-aga">
        <div className="row">
          <span className="small strong">{t('usage.aga')}</span>
          <span className="small muted">{t('usage.since', { t: new Date(u.since).toLocaleDateString(lang === 'zh' ? 'zh-CN' : 'en-US') })}</span>
          <span className="spacer" />
          <button type="button" className="link-btn" onClick={() => { if (confirm(t('usage.clearConfirm', { agent: agentName(agent) }))) api.resetUsage(agent); }}>{t('usage.clear')}</button>
        </div>
        <Totals u={u} />
        {models.length > 0 && (
          <details className="by-model">
            <summary className="small muted">{t('usage.byModel')}</summary>
            <table>
              <tbody>
                {models.map(([m, x]) => (
                  <tr key={m}><td className="mono">{m}</td><td>{x.runs}</td><td>{fmtNum(x.inputTokens)} / {fmtNum(x.outputTokens)}</td><td>{x.costUsd ? `$${x.costUsd.toFixed(2)}` : ''}</td></tr>
                ))}
              </tbody>
            </table>
          </details>
        )}
      </div>
    </section>
  );
}

export function Usage({ state, notify }: { state: AppState; notify: (m: string) => void }) {
  const { t } = useT();
  const [refreshing, setRefreshing] = useState(false);
  const refresh = async () => {
    setRefreshing(true);
    try { await api.refreshUsage(); } catch (e) { notify(String(e)); } finally { setRefreshing(false); }
  };
  // 打开页面时，额度超过 10 分钟没更新就刷新一次
  useEffect(() => {
    const stale = AGENT_IDS.some((a) => state.agents.find((x) => x.id === a)?.health !== 'missing' && (Date.now() - (state.usage[a]?.limits?.at ?? 0)) > 600_000);
    if (stale) refresh();
  }, []);

  return (
    <div className="page">
      <div className="page-head drag">
        <h1>{t('usage.title')}</h1>
        <span className="spacer" />
        <button type="button" className="btn no-drag" onClick={() => { if (confirm(t('usage.clearConfirm', { agent: t('plugins.all') }))) api.resetUsage(null); }}>{t('usage.clearAll')}</button>
        <button type="button" className="btn no-drag" onClick={refresh} disabled={refreshing}>
          {refreshing ? <span className="spinner" /> : <Icon name="refresh" size={14} />}{refreshing ? t('usage.refreshing') : t('usage.refresh')}
        </button>
        <span className="titlebar-space" />
      </div>
      <div className="page-inner">
        <p className="muted">{t('usage.intro')}</p>
        <div className="usage-grid">
          {AGENT_IDS.filter((a) => state.agents.find((x) => x.id === a)?.health !== 'missing').map((a) => (
            <AgentCard key={a} agent={a} u={state.usage[a]} refreshing={refreshing} notify={notify} />
          ))}
        </div>
      </div>
    </div>
  );
}
