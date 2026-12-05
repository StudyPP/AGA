import { useEffect, useState } from 'react';
import type { AgentId, AppState, Lang, PermissionMode, SshConnection, SshHostInfo, WslDistroInfo } from '../../shared/types.ts';
import { SshDialog } from './SshDialog.tsx';
import { FONT_SCALES, stepZoom, useZoom } from './zoom.ts';
import { AGENT_IDS } from '../../shared/types.ts';
import { api, useModels } from './api.ts';
import { errorText, useT } from './i18n.ts';
import { AgentIcon, Icon, Switch, agentName } from './ui.tsx';

export type ThemePref = 'system' | 'light' | 'dark';

/** 一个 agent 的模型和强度：勾选哪些出现在选择器里 */
function ModelVisibility({ agent, state }: { agent: AgentId; state: AppState }) {
  const { t } = useT();
  const cat = useModels(agent);
  const vm = state.settings.visibleModels[agent] ?? [];
  const ve = state.settings.visibleEfforts[agent] ?? [];
  const efforts = [...new Set((cat?.models ?? []).flatMap((m) => m.efforts))];
  const toggle = (list: string[], v: string) => (list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);
  const label = (e: string) => (t(`effort.${e}`) === `effort.${e}` ? e : t(`effort.${e}`));
  return (
    <div className="set-row agent-row-set">
      <AgentIcon agent={agent} size={26} />
      <div className="grow col vis-col">
        <b>{agentName(agent)}</b>
        {!cat && <span className="small muted">{t('model.loading')}</span>}
        {cat && cat.models.length > 0 && (
          <div className="vis-group">
            <span className="small muted">{t('settings.visibleModels')}</span>
            <div className="chip-set">
              <button type="button" className="tchip" aria-pressed={!vm.length} onClick={() => api.settings({ visibleModels: { [agent]: [] } as any })}>{t('settings.showAll')}</button>
              {cat.models.map((m) => (
                <button key={m.id} type="button" className="tchip" aria-pressed={vm.includes(m.id)}
                  onClick={() => api.settings({ visibleModels: { [agent]: toggle(vm, m.id) } as any })}>{m.label}</button>
              ))}
            </div>
          </div>
        )}
        {efforts.length > 0 && (
          <div className="vis-group">
            <span className="small muted">{t('settings.visibleEfforts')}</span>
            <div className="chip-set">
              <button type="button" className="tchip" aria-pressed={!ve.length} onClick={() => api.settings({ visibleEfforts: { [agent]: [] } as any })}>{t('settings.showAll')}</button>
              {efforts.map((e) => (
                <button key={e} type="button" className="tchip" aria-pressed={ve.includes(e)}
                  onClick={() => api.settings({ visibleEfforts: { [agent]: toggle(ve, e) } as any })}>{label(e)}</button>
              ))}
            </div>
          </div>
        )}
        {cat && cat.models.length > 0 && efforts.length === 0 && <span className="small muted">{t('model.noEffort')}</span>}
      </div>
    </div>
  );
}

export function Settings({ state, theme, setTheme, fontScale, setFontScale, setLang }: {
  state: AppState;
  theme: ThemePref;
  setTheme: (t: ThemePref) => void;
  fontScale: number;
  setFontScale: (v: number) => void;
  setLang: (l: Lang) => void;
}) {
  const { t, lang } = useT();
  const s = state.settings;
  // 正在测试的 agent → 开始测试前的检测时间；推送带来新的检测时间后结束
  const [testing, setTesting] = useState<Partial<Record<AgentId, number>>>({});
  const [system, setSystem] = useState<{ git: 'native' | 'wsl' | 'missing'; dataDir: string } | null>(null);

  useEffect(() => { api.system().then(setSystem).catch(() => {}); }, []);
  useEffect(() => {
    setTesting((cur) => {
      const next = { ...cur };
      for (const a of state.agents) if (a.id in next && (a.checkedAt ?? 0) !== next[a.id]) delete next[a.id];
      return next;
    });
  }, [state.agents]);

  const test = (a: AgentId) => {
    setTesting((x) => ({ ...x, [a]: state.agents.find((y) => y.id === a)?.checkedAt ?? 0 }));
    api.check(a).catch(() => setTesting(({ [a]: _, ...rest }) => rest));
  };
  const fmtTime = (ms?: number) => (ms ? new Date(ms).toLocaleString(lang === 'zh' ? 'zh-CN' : 'en-US') : '');
  const perms: { id: PermissionMode; icon: string }[] = [{ id: 'ask', icon: 'hand' }, { id: 'auto', icon: 'shieldCheck' }, { id: 'full', icon: 'alert' }];

  return (
    <div className="page">
      <div className="page-head drag">
        <h1>{t('settings.title')}</h1>
        <span className="spacer" />
        <span className="titlebar-space" />
      </div>
      <div className="page-inner">
        <section className="set-section">
          <h2>{t('settings.general')}</h2>
          <div className="set-card">
            <div className="set-row">
              <span className="grow">{t('app.lang')}</span>
              <div className="seg">
                <button type="button" aria-pressed={lang === 'zh'} onClick={() => setLang('zh')}>中文</button>
                <button type="button" aria-pressed={lang === 'en'} onClick={() => setLang('en')}>English</button>
              </div>
            </div>
            <div className="set-row">
              <span className="grow">{t('app.theme')}</span>
              <div className="seg">
                {(['system', 'light', 'dark'] as ThemePref[]).map((x) => (
                  <button key={x} type="button" aria-pressed={theme === x} onClick={() => setTheme(x)}>
                    <Icon name={x === 'system' ? 'monitor' : x === 'light' ? 'sun' : 'moon'} size={14} />{t(`theme.${x}`)}
                  </button>
                ))}
              </div>
            </div>
            <div className="set-row">
              <span className="grow">{t('app.fontSize')}</span>
              <div className="seg">
                {FONT_SCALES.map((v, i) => (
                  <button key={v} type="button" aria-pressed={fontScale === v} onClick={() => setFontScale(v)}>{t(`fontSize.${i}`)}</button>
                ))}
              </div>
            </div>
            <ZoomRow />
          </div>
        </section>

        <section className="set-section">
          <h2>{t('settings.agents')}</h2>
          <p className="muted">{t('settings.agentsIntro')}</p>
          <div className="set-card">
            {state.agents.map((a) => (
              <div key={a.id} className="set-row agent-row-set">
                <AgentIcon agent={a.id} size={32} />
                <div className="grow col">
                  <div className="row">
                    <b>{a.name}</b>
                    <span className="small row"><span className={`dot ${a.busy ? 'busy' : a.health}`} />{a.busy ? t('health.busy') : t(`health.${a.health}`)}</span>
                  </div>
                  {a.path ? <span className="mono small muted wrap">{a.path}</span> : <span className="small">{t('settings.notFound')}</span>}
                  {a.checkedAt && <span className="small muted">{t('settings.checkedAt', { t: fmtTime(a.checkedAt) })}</span>}
                  {(a.health === 'logged-out' || a.health === 'error') && a.healthDetail && <span className="small warn-line">{a.healthDetail.slice(0, 300)}</span>}
                  {a.health === 'logged-out' && <span className="small">{t(`settings.login.${a.id}`)}</span>}
                </div>
                {a.path
                  ? <button type="button" className="btn" disabled={a.id in testing} onClick={() => test(a.id)}>{a.id in testing ? t('settings.testing') : t('settings.test')}</button>
                  : <button type="button" className="btn" onClick={() => api.detect().catch(() => {})}>{t('settings.redetect')}</button>}
              </div>
            ))}
          </div>
          <p className="muted small">{t('settings.testHint')}</p>
        </section>

        <section className="set-section">
          <h2>{t('settings.flow')}</h2>
          <div className="set-card">
            <div className="set-row">
              <span className="grow">{t('settings.executor')}</span>
              <div className="seg">
                {AGENT_IDS.map((a) => (
                  <button key={a} type="button" aria-pressed={s.executor === a} onClick={() => api.settings({ executor: a })}>
                    <AgentIcon agent={a} size={14} />{agentName(a)}
                  </button>
                ))}
              </div>
            </div>
            <div className="set-row">
              <span className="grow">{t('settings.reviewer')}</span>
              <div className="seg">
                {AGENT_IDS.map((a) => (
                  <button key={a} type="button" aria-pressed={s.reviewer === a} onClick={() => api.settings({ reviewer: a })}>
                    <AgentIcon agent={a} size={14} />{agentName(a)}
                  </button>
                ))}
              </div>
            </div>
            <div className="set-row">
              <span className="grow col"><span>{t('settings.autoReview')}</span><span className="small muted">{t('settings.autoReviewHint')}</span></span>
              <Switch checked={s.autoReview} label={t('settings.autoReview')} onChange={(v) => api.settings({ autoReview: v })} />
            </div>
            <div className="set-row">
              <span className="grow col"><span>{t('settings.routing')}</span><span className="small muted">{t('settings.routingHint')}</span></span>
              <Switch checked={s.routing} label={t('settings.routing')} onChange={(v) => api.settings({ routing: v })} />
            </div>
            <div className="set-row">
              <span className="grow col"><span>{t('settings.codexLinked')}</span><span className="small muted">{t('settings.codexLinkedHint')}</span></span>
              <Switch checked={s.codexLinkedProjects ?? true} label={t('settings.codexLinked')} onChange={(v) => api.settings({ codexLinkedProjects: v })} />
            </div>
            <WslRow on={s.wslAgents !== false} />
            <SshRow saved={s.sshConnections ?? []} />
            <div className="set-row">
              <span className="grow">{t('settings.maxLoops')}</span>
              <div className="seg">
                {[0, 1, 2, 3, 5].map((n) => (
                  <button key={n} type="button" aria-pressed={s.maxLoops === n} onClick={() => api.settings({ maxLoops: n })}>{t('settings.times', { n })}</button>
                ))}
              </div>
            </div>
            <div className="set-row">
              <span className="grow col"><span>{t('settings.readonly')}</span><span className="small muted">{t('settings.readonlyHint')}</span></span>
              <span className="small ok">{t('settings.alwaysOn')}</span>
            </div>
            <div className="set-row">
              <span className="grow col"><span>{t('settings.confirmFix')}</span><span className="small muted">{t('settings.confirmFixHint')}</span></span>
              <span className="small ok">{t('settings.alwaysOn')}</span>
            </div>
          </div>
        </section>

        <section className="set-section">
          <h2>{t('settings.models')}</h2>
          <p className="muted">{t('settings.modelsIntro')}</p>
          <div className="set-card">
            {state.agents.filter((a) => a.health !== 'missing').map((a) => <ModelVisibility key={a.id} agent={a.id} state={state} />)}
          </div>
        </section>

        <section className="set-section">
          <h2>{t('settings.permissions')}</h2>
          <div className="set-card">
            {perms.map((p) => (
              <button key={p.id} type="button" className={`set-row choice${p.id === 'full' ? ' danger' : ''}`} aria-pressed={s.permission === p.id}
                onClick={() => api.settings({ permission: p.id })}>
                <Icon name={p.icon} size={16} />
                <span className="grow col"><span>{t(`perm.${p.id}`)}</span><span className="small muted">{t(`perm.${p.id}Hint`)}</span></span>
                {s.permission === p.id && <Icon name="check" size={16} />}
              </button>
            ))}
          </div>
          <p className="muted small">{t('perm.note')}</p>
        </section>

        {system && (
          <section className="set-section">
            <div className="set-card">
              <div className="set-row">
                <span className="grow">{t('settings.git')}</span>
                <span className={`small${system.git === 'missing' ? ' warn-line' : ' muted'}`}>{t(`settings.git.${system.git}`)}</span>
              </div>
              <div className="set-row">
                <span className="grow">{t('settings.data')}</span>
                <span className="mono small muted wrap">{system.dataDir}</span>
              </div>
            </div>
          </section>
        )}
      </div>
    </div>
  );
}

/** WSL：开关，和每个发行版里找到的 agent */
function WslRow({ on }: { on: boolean }) {
  const { t } = useT();
  const [list, setList] = useState<WslDistroInfo[] | null>(null);
  const [busy, setBusy] = useState(false);
  const load = (refresh = false) => { setBusy(true); api.wsl(refresh).then(setList).catch(() => setList([])).finally(() => setBusy(false)); };
  useEffect(() => { load(); }, []);
  return (
    <div className="set-row wrap">
      <span className="grow col"><span>{t('settings.wslAgents')}</span><span className="small muted">{t('settings.wslAgentsHint')}</span></span>
      <Switch checked={on} label={t('settings.wslAgents')} onChange={(v) => api.settings({ wslAgents: v })} />
      {on && (
        <div className="wsl-list">
          {list === null && <span className="small muted">…</span>}
          {list?.length === 0 && <span className="small muted">{t('settings.wslNone')}</span>}
          {list?.map((d) => (
            <div key={d.name} className="wsl-distro">
              <span className="mono small">{d.name}</span>
              {AGENT_IDS.map((a) => (
                <span key={a} className={`wsl-agent${d.agents[a] ? '' : ' off'}`} title={d.agents[a] ?? `${agentName(a)} · ${t('err.missing')}`}>
                  <AgentIcon agent={a} size={13} />{agentName(a)}{d.agents[a] ? <Icon name="check" size={12} className="ok" /> : <Icon name="x" size={12} />}
                </span>
              ))}
            </div>
          ))}
          {list && list.length > 0 && <button type="button" className="link-btn small" disabled={busy} onClick={() => load(true)}>{t('settings.wslRefresh')}</button>}
        </div>
      )}
    </div>
  );
}

/** SSH：保存的连接、~/.ssh/config 里的主机和有项目的主机；测试连接并显示远程找到的 agent */
function SshRow({ saved }: { saved: SshConnection[] }) {
  const { t } = useT();
  const [list, setList] = useState<SshHostInfo[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [dialog, setDialog] = useState<{ edit: SshConnection | null } | null>(null);
  const load = () => api.ssh().then((r) => setList((cur) => r.map((h) => ({ ...(cur?.find((x) => x.host === h.host && x.checked) ?? {}), ...h })))).catch(() => setList([]));
  useEffect(() => { load(); }, [saved]);
  const test = (host: string) => {
    setBusy(host);
    api.ssh(host, true).then((r) => {
      const hit = r.find((x) => x.host === host);
      setList((cur) => (cur ?? r).map((x) => (x.host === host && hit ? hit : x)));
    }).catch(() => {}).finally(() => setBusy(null));
  };
  return (
    <div className="set-row wrap">
      <span className="grow col"><span>{t('settings.ssh')}</span><span className="small muted">{t('settings.sshHint')}</span></span>
      <button type="button" className="btn sm" onClick={() => setDialog({ edit: null })}><Icon name="plus" size={13} />{t('ssh.title')}</button>
      <div className="wsl-list">
        {list === null && <span className="small muted">…</span>}
        {list?.length === 0 && <span className="small muted">{t('settings.sshNone')}</span>}
        {list?.map((h) => {
          const conn = saved.find((c) => c.id === h.id);
          return (
            <div key={h.host} className="wsl-distro">
              <span className="col ssh-name">
                {h.name && <span className="small">{h.name}</span>}
                <span className={`mono small${h.name ? ' muted' : ''}`}>{h.host}</span>
              </span>
              {h.checked && h.ok && AGENT_IDS.map((a) => (
                <span key={a} className={`wsl-agent${h.agents?.[a] ? '' : ' off'}`} title={h.agents?.[a] ?? `${agentName(a)} · ${t('err.missing')}`}>
                  <AgentIcon agent={a} size={13} />{agentName(a)}{h.agents?.[a] ? <Icon name="check" size={12} className="ok" /> : <Icon name="x" size={12} />}
                </span>
              ))}
              {h.checked && !h.ok && <span className="small err-text" title={h.detail}>{errorText(t, h.error ?? 'ssh-connect')}</span>}
              <span className="spacer" />
              <button type="button" className="link-btn small" disabled={!!busy} onClick={() => test(h.host)}>{busy === h.host ? '…' : t('settings.sshTest')}</button>
              {conn && <button type="button" className="link-btn small" onClick={() => setDialog({ edit: conn })}>{t('ssh.edit')}</button>}
              {conn && <button type="button" className="link-btn small" onClick={() => api.sshRemove(conn.id)}>{t('ssh.remove')}</button>}
            </div>
          );
        })}
      </div>
      <SshDialog open={!!dialog} edit={dialog?.edit} onClose={() => setDialog(null)} />
    </div>
  );
}

/** 界面缩放：和 Ctrl + / Ctrl - / Ctrl 0 一样 */
function ZoomRow() {
  const { t } = useT();
  const [z, setZ] = useZoom();
  const mac = navigator.platform.toLowerCase().includes('mac');
  return (
    <div className="set-row">
      <span className="grow col"><span>{t('app.zoom')}</span><span className="small muted">{t('app.zoomHint', { key: mac ? '⌘' : 'Ctrl' })}</span></span>
      <div className="seg zoom-seg">
        <button type="button" aria-label={t('app.zoomOut')} onClick={() => stepZoom(-1)} disabled={z <= 0.67}>−</button>
        <button type="button" aria-label={t('app.zoomReset')} onClick={() => setZ(1)} aria-pressed={false}>{Math.round(z * 100)}%</button>
        <button type="button" aria-label={t('app.zoomIn')} onClick={() => stepZoom(1)} disabled={z >= 2}>+</button>
      </div>
    </div>
  );
}
