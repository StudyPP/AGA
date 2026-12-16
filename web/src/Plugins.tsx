// 插件页：三个软件各自的插件、技能、MCP，标出属于谁，可以启用/停用/移除。
// 最前面的 “AGA” 一栏是 AGA 自带的可选插件（见 agaPlugins.ts），开关即时生效。
import { useEffect, useMemo, useState } from 'react';
import type { AgaPluginId, AgentId, ExtItem, ExtKind, ExtList, Settings } from '../../shared/types.ts';
import { AGENT_IDS } from '../../shared/types.ts';
import { api, ApiError } from './api.ts';
import { errorText, useT } from './i18n.ts';
import { AgentIcon, Icon, Switch, agentName } from './ui.tsx';
import { LogoMark } from './Logo.tsx';
import { AGA_PLUGINS, pluginOn, setAgaPlugin } from './agaPlugins.ts';
import { ask } from './embed.ts';

const KINDS: ExtKind[] = ['plugin', 'skill', 'mcp'];

export function Plugins({ notify, settings }: { notify: (m: string) => void; settings: Pick<Settings, 'plugins'> }) {
  const { t } = useT();
  const [list, setList] = useState<ExtList | null>(null);
  const [loading, setLoading] = useState(false);
  const [kind, setKind] = useState<ExtKind>('plugin');
  const [agent, setAgent] = useState<AgentId | 'all' | 'aga'>('all');
  const [agaBusy, setAgaBusy] = useState<AgaPluginId | null>(null);
  const [q, setQ] = useState('');
  const [busy, setBusy] = useState<string | null>(null);

  const load = (refresh = false) => {
    setLoading(true);
    api.extensions(refresh).then(setList).catch((e) => notify(String(e))).finally(() => setLoading(false));
  };
  useEffect(() => { load(); }, []);

  const items = useMemo(() => (list?.items ?? []).filter((i) => i.kind === kind && agent !== 'aga' && (agent === 'all' || i.agent === agent)
    && (!q.trim() || `${i.name} ${i.description ?? ''} ${i.id}`.toLowerCase().includes(q.trim().toLowerCase()))), [list, kind, agent, q]);
  // AGA 自带插件只在“插件”类里，“全部”和 “AGA” 两栏显示
  const agaRows = kind === 'plugin' && (agent === 'all' || agent === 'aga')
    ? AGA_PLUGINS.filter((p) => !q.trim() || `${t(p.name)} ${t(p.desc)}`.toLowerCase().includes(q.trim().toLowerCase())) : [];
  const count = (k: ExtKind, a: AgentId | 'all' | 'aga' = 'all') => (a === 'aga' ? 0 : (list?.items ?? []).filter((i) => i.kind === k && (a === 'all' || i.agent === a)).length)
    + (k === 'plugin' && (a === 'all' || a === 'aga') ? AGA_PLUGINS.length : 0);
  const toggleAga = async (id: AgaPluginId, v: boolean) => {
    setAgaBusy(id);
    try { await setAgaPlugin(id, v, t('oe.offConfirm')); } catch (e) { notify(errorText(t, e instanceof ApiError ? e.message : String(e))); } finally { setAgaBusy(null); }
  };

  const act = async (item: ExtItem, action: 'enable' | 'disable' | 'remove') => {
    if (action === 'remove') {
      const msg = t(item.kind === 'skill' ? 'plugins.removeSkillConfirm' : 'plugins.removeConfirm', { name: item.name, agent: agentName(item.agent) });
      if (!(await ask(msg))) return;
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
            <button type="button" aria-pressed={agent === 'aga'} onClick={() => setAgent('aga')}>
              <LogoMark size={14} />{t('agaPlugins.tab')} <span className="count">{count(kind, 'aga')}</span>
            </button>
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
        {!list && agent !== 'aga' && <div className="pane-msg muted">{t('plugins.loading')}</div>}
        {(list || agent === 'aga') && items.length === 0 && agaRows.length === 0 && <div className="pane-msg muted">{t('plugins.empty')}</div>}

        <div className="ext-list">
          {agaRows.map((p) => {
            const on = pluginOn(settings, p.id);
            return (
              <div key={`aga:${p.id}`} className={`ext-row${on ? '' : ' off'}`} data-aga-plugin={p.id}>
                <span className="aga-plugin-icon"><LogoMark size={28} /></span>
                <div className="ext-main">
                  <div className="ext-name">
                    <b>{t(p.name)}</b>
                    <span className="owner">{t('agaPlugins.owner')}</span>
                    <span className="tag">{t('agaPlugins.builtin')}</span>
                  </div>
                  <div className="ext-desc">{t(p.desc)}</div>
                </div>
                <div className="ext-acts">
                  <Switch checked={on} label={`${t(p.name)}: ${on ? t('plugins.enabled') : t('plugins.disabled')}`}
                    disabled={agaBusy === p.id} onChange={(v) => toggleAga(p.id, v)} />
                </div>
              </div>
            );
          })}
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
