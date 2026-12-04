// 插件页：三个软件各自的插件、技能、MCP，标出属于谁，可以启用/停用/移除。
import { useEffect, useMemo, useState } from 'react';
import type { AgentId, ExtItem, ExtKind, ExtList } from '../../shared/types.ts';
import { AGENT_IDS } from '../../shared/types.ts';
import { api, ApiError } from './api.ts';
import { errorText, useT } from './i18n.ts';
import { AgentIcon, Icon, Switch, agentName } from './ui.tsx';

const KINDS: ExtKind[] = ['plugin', 'skill', 'mcp'];

export function Plugins({ notify }: { notify: (m: string) => void }) {
  const { t } = useT();
  const [list, setList] = useState<ExtList | null>(null);
  const [loading, setLoading] = useState(false);
  const [kind, setKind] = useState<ExtKind>('plugin');
  const [agent, setAgent] = useState<AgentId | 'all'>('all');
  const [q, setQ] = useState('');
  const [busy, setBusy] = useState<string | null>(null);

  const load = (refresh = false) => {
    setLoading(true);
    api.extensions(refresh).then(setList).catch((e) => notify(String(e))).finally(() => setLoading(false));
  };
  useEffect(() => { load(); }, []);

  const items = useMemo(() => (list?.items ?? []).filter((i) => i.kind === kind && (agent === 'all' || i.agent === agent)
    && (!q.trim() || `${i.name} ${i.description ?? ''} ${i.id}`.toLowerCase().includes(q.trim().toLowerCase()))), [list, kind, agent, q]);
  const count = (k: ExtKind, a: AgentId | 'all' = 'all') => (list?.items ?? []).filter((i) => i.kind === k && (a === 'all' || i.agent === a)).length;

  const act = async (item: ExtItem, action: 'enable' | 'disable' | 'remove') => {
    if (action === 'remove') {
      const msg = t(item.kind === 'skill' ? 'plugins.removeSkillConfirm' : 'plugins.removeConfirm', { name: item.name, agent: agentName(item.agent) });
      if (!confirm(msg)) return;
    }
    setBusy(item.key);
    try {
      setList(await api.extensionAction(item.key, action));
    } catch (e) {
      notify(errorText(t, e instanceof ApiError ? e.message : String(e)));
    } finally {
      setBusy(null);
    }
  };

  const sourceLabel = (s: string) => {
    const [k, rest] = s.split(':');
    const label = t(`plugins.source.${k}`);
    return rest ? `${label} · ${rest}` : label;
  };

  return (
    <div className="page">
      <div className="page-head drag">
        <h1>{t('plugins.title')}</h1>
        <span className="spacer" />
        <button type="button" className="btn no-drag" onClick={() => load(true)} disabled={loading}>
          <Icon name="refresh" size={14} />{t('plugins.refresh')}
        </button>
        <span className="titlebar-space" />
      </div>
      <div className="page-inner">
        <p className="muted">{t('plugins.intro')} {t('plugins.restartHint')}</p>

        <div className="ext-toolbar">
          <div className="seg" role="tablist">
            {KINDS.map((k) => (
              <button key={k} type="button" role="tab" aria-selected={kind === k} aria-pressed={kind === k} onClick={() => setKind(k)}>
                {t(`plugins.tab.${k}`)} <span className="count">{count(k)}</span>
              </button>
            ))}
          </div>
          <div className="seg">
            <button type="button" aria-pressed={agent === 'all'} onClick={() => setAgent('all')}>{t('plugins.all')}</button>
            {AGENT_IDS.map((a) => (
              <button key={a} type="button" aria-pressed={agent === a} onClick={() => setAgent(a)}>
                <AgentIcon agent={a} size={14} />{agentName(a)} <span className="count">{count(kind, a)}</span>
              </button>
            ))}
          </div>
          <div className="search-box">
            <Icon name="search" size={14} />
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('plugins.search')} aria-label={t('plugins.search')} />
          </div>
        </div>

        {list && list.errors.length > 0 && (
          <div className="err-box">
            {t('plugins.errors')}
            {list.errors.map((e, i) => <div key={i}>{agentName(e.agent)} · {t(`plugins.tab.${e.kind}`)}: {e.message}</div>)}
          </div>
        )}
        {!list && <div className="pane-msg muted">{t('plugins.loading')}</div>}
        {list && items.length === 0 && <div className="pane-msg muted">{t('plugins.empty')}</div>}

        <div className="ext-list">
          {items.map((i) => (
            <div key={i.key} className={`ext-row${i.enabled === false ? ' off' : ''}`}>
              <AgentIcon agent={i.agent} size={28} />
              <div className="ext-main">
                <div className="ext-name">
                  <b>{i.name}</b>
                  <span className={`owner ${i.agent}`}>{agentName(i.agent)}</span>
                  <span className="tag">{sourceLabel(i.source)}</span>
                  {i.detail && i.kind === 'plugin' && <span className="muted small">{i.detail}</span>}
                </div>
                {i.description && <div className="ext-desc">{i.description}</div>}
                {i.detail && i.kind === 'mcp' && <div className="ext-desc mono">{i.detail}</div>}
              </div>
              <div className="ext-acts">
                {i.canToggle && i.enabled !== null
                  ? <Switch checked={i.enabled} label={`${i.name}: ${i.enabled ? t('plugins.enabled') : t('plugins.disabled')}`}
                    disabled={busy === i.key} onChange={(v) => act(i, v ? 'enable' : 'disable')} />
                  : i.enabled !== null && <span className="muted small" title={t('plugins.cantToggle')}>{i.enabled ? t('plugins.enabled') : t('plugins.disabled')}</span>}
                {i.canRemove
                  ? <button type="button" className="icon-btn" aria-label={`${t('plugins.remove')} ${i.name}`} title={t('plugins.remove')}
                    disabled={busy === i.key} onClick={() => act(i, 'remove')}><Icon name="trash" size={15} /></button>
                  : <span className="muted small">{t('plugins.readOnly', { agent: agentName(i.agent) })}</span>}
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
