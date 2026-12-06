import { useEffect, useState } from 'react';
import type { AgentId, AppState, Lang, PermissionMode, SshConnection, SshHostInfo, WslDistroInfo } from '../../shared/types.ts';
import { SshDialog } from './SshDialog.tsx';
import { FONT_SCALES, stepZoom, useZoom } from './zoom.ts';
import { AGENT_IDS } from '../../shared/types.ts';
import { flowDockOf } from '../../shared/flow.ts';
import { api, useModels } from './api.ts';
import { errorText, useT } from './i18n.ts';
import { AgentIcon, Icon, Switch, agentName } from './ui.tsx';
import { AgentsPanel } from './SettingsAgents.tsx';
import { CanvasPanel } from './SettingsCanvas.tsx';
import { ShortcutsPanel } from './SettingsShortcuts.tsx';
import { RoleColorsSection } from './SettingsRoleColors.tsx';
import { version as APP_VERSION } from '../../package.json';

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

type Section = 'general' | 'appearance' | 'shortcuts' | 'agents' | 'models' | 'workflow' | 'canvas' | 'permissions' | 'connections' | 'about';
const GROUPS: { id: Section; icon: string }[][] = [
  [{ id: 'general', icon: 'gear' }, { id: 'appearance', icon: 'sun' }, { id: 'shortcuts', icon: 'keyboard' }],
  [{ id: 'agents', icon: 'users' }, { id: 'models', icon: 'cpu' }, { id: 'permissions', icon: 'shieldCheck' }],
  [{ id: 'workflow', icon: 'route' }, { id: 'canvas', icon: 'frame' }],
  [{ id: 'connections', icon: 'globe' }, { id: 'about', icon: 'question' }],
];

/** 一行设置：左边标题和说明，右边控件 */
function Row({ title, hint, children, wrap }: { title: string; hint?: string; children?: React.ReactNode; wrap?: boolean }) {
  return (
    <div className={`set-row${wrap ? ' wrap' : ''}`}>
      <span className="grow col"><span>{title}</span>{hint && <span className="small muted">{hint}</span>}</span>
      {children}
    </div>
  );
}

function AgentSelect({ value, ids, onChange, allowNone, noneLabel, label }: { value: AgentId | null; ids: AgentId[]; onChange: (a: AgentId | null) => void; allowNone?: boolean; noneLabel?: string; label: string }) {
  return (
    <span className="agent-select">
      {value && <AgentIcon agent={value} size={16} />}
      <select className="input" aria-label={label} value={value ?? ''} onChange={(e) => onChange(e.target.value || null)}>
        {allowNone && <option value="">{noneLabel}</option>}
        {ids.map((a) => <option key={a} value={a}>{agentName(a)}</option>)}
      </select>
    </span>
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
  const [sec, setSec] = useState<Section>(() => {
    let v: string | null = null;
    try { v = sessionStorage.getItem('aga.settingsTab'); } catch { /* 无痕模式 */ }
    return GROUPS.flat().some((x) => x.id === v) ? (v as Section) : 'general';
  });
  const [system, setSystem] = useState<{ git: 'native' | 'wsl' | 'missing'; dataDir: string; platform?: string } | null>(null);
  // 执行者 / 审查者只列装好且没停用的 agent；当前选的那个即使不可用也留着，免得下拉框显示成别的
  const off = new Set(s.disabledAgents ?? []);
  const usable = state.agents.filter((a) => a.health !== 'missing' && !off.has(a.id)).map((a) => a.id);
  const withCur = (cur: AgentId | null) => (cur && !usable.includes(cur) ? [...usable, cur] : usable);
  const mac = navigator.platform.toLowerCase().includes('mac');
  useEffect(() => { api.system().then(setSystem).catch(() => {}); }, []);
  useEffect(() => { try { sessionStorage.setItem('aga.settingsTab', sec); } catch { /* 无痕模式 */ } }, [sec]);
  // 其它地方（如模型菜单）要求打开某个分组
  useEffect(() => {
    const on = (e: Event) => { const v = (e as CustomEvent<string>).detail; if (GROUPS.flat().some((x) => x.id === v)) setSec(v as Section); };
    window.addEventListener('aga:settings-tab', on);
    return () => window.removeEventListener('aga:settings-tab', on);
  }, []);
  const perms: { id: PermissionMode; icon: string }[] = [{ id: 'ask', icon: 'hand' }, { id: 'auto', icon: 'shieldCheck' }, { id: 'full', icon: 'alert' }];
  const askNotify = (v: boolean) => {
    if (v && 'Notification' in window && Notification.permission === 'default') Notification.requestPermission().catch(() => {});
    api.settings({ notify: v });
  };

  return (
    <div className="page settings-page">
      <div className="page-head drag">
        <h1>{t('settings.title')}</h1>
        <span className="spacer" />
        <span className="titlebar-space" />
      </div>
      <div className="settings-body">
        <nav className="set-nav" aria-label={t('settings.title')}>
          {GROUPS.map((g, i) => (
            <div key={i} className="set-nav-group">
              {g.map((x) => (
                <button key={x.id} type="button" aria-current={sec === x.id ? 'page' : undefined} onClick={() => setSec(x.id)}>
                  <Icon name={x.icon} size={16} />{t(`settings.tab.${x.id}`)}
                </button>
              ))}
            </div>
          ))}
        </nav>
        <div className="set-content">
          {/* 快捷键页的标题行右边有“全部恢复默认”，自己画 */}
          {sec !== 'shortcuts' && <h2 className="set-h">{t(`settings.tab.${sec}`)}</h2>}

          {sec === 'shortcuts' && <ShortcutsPanel state={state} />}

          {sec === 'general' && (
            <>
              <div className="set-card">
                <Row title={t('app.lang')}>
                  <div className="seg">
                    <button type="button" aria-pressed={lang === 'zh'} onClick={() => setLang('zh')}>中文</button>
                    <button type="button" aria-pressed={lang === 'en'} onClick={() => setLang('en')}>English</button>
                  </div>
                </Row>
                <Row title={t('settings.sendKey')} hint={t('settings.sendKeyHint')}>
                  <div className="seg">
                    <button type="button" aria-pressed={(s.sendKey ?? 'enter') === 'enter'} onClick={() => api.settings({ sendKey: 'enter' })}>Enter</button>
                    <button type="button" aria-pressed={s.sendKey === 'mod-enter'} onClick={() => api.settings({ sendKey: 'mod-enter' })}>{mac ? '⌘' : 'Ctrl'} + Enter</button>
                  </div>
                </Row>
                <Row title={t('settings.notify')} hint={t('settings.notifyHint')}>
                  <Switch checked={!!s.notify} label={t('settings.notify')} onChange={askNotify} />
                </Row>
              </div>
            </>
          )}

          {sec === 'appearance' && (
            <>
            <div className="set-card">
              <Row title={t('app.theme')}>
                <div className="seg">
                  {(['system', 'light', 'dark'] as ThemePref[]).map((x) => (
                    <button key={x} type="button" aria-pressed={theme === x} onClick={() => setTheme(x)}>
                      <Icon name={x === 'system' ? 'monitor' : x === 'light' ? 'sun' : 'moon'} size={14} />{t(`theme.${x}`)}
                    </button>
                  ))}
                </div>
              </Row>
              <Row title={t('app.fontSize')}>
                <div className="seg">
                  {FONT_SCALES.map((v, i) => (
                    <button key={v} type="button" aria-pressed={fontScale === v} onClick={() => setFontScale(v)}>{t(`fontSize.${i}`)}</button>
                  ))}
                </div>
              </Row>
              <ZoomRow />
              <Row title={t('settings.ringSize')} hint={t('settings.ringSizeHint')}>
                <div className="seg keep">
                  {(['small', 'medium', 'large'] as const).map((v) => (
                    <button key={v} type="button" aria-pressed={(s.agentRingSize ?? 'medium') === v} onClick={() => api.settings({ agentRingSize: v })}>{t(`settings.ringSize.${v}`)}</button>
                  ))}
                </div>
              </Row>
              <Row title={t('settings.sideAgentIcons')} hint={t('settings.sideAgentIconsHint')}>
                <Switch checked={s.sideAgentIcons !== false} label={t('settings.sideAgentIcons')} onChange={(v) => api.settings({ sideAgentIcons: v })} />
              </Row>
              <Row title={t('settings.showTaskStatus')} hint={t('settings.showTaskStatusHint')}>
                <Switch checked={s.showTaskStatus !== false} label={t('settings.showTaskStatus')} onChange={(v) => api.settings({ showTaskStatus: v })} />
              </Row>
              <Row title={t('settings.flowDock')} hint={t('settings.flowDockHint')}>
                <div className="seg keep">
                  {(['top', 'left'] as const).map((v) => (
                    <button key={v} type="button" aria-pressed={flowDockOf(s) === v} onClick={() => api.settings({ flowDock: v })}>{t(`settings.flowDock.${v}`)}</button>
                  ))}
                </div>
              </Row>
            </div>
            <RoleColorsSection state={state} />
            </>
          )}

          {sec === 'agents' && <AgentsPanel state={state} />}

          {sec === 'models' && (
            <>
              <p className="muted">{t('settings.modelsIntro')}</p>
              <div className="set-card">
                {state.agents.filter((a) => a.health !== 'missing').map((a) => <ModelVisibility key={a.id} agent={a.id} state={state} />)}
              </div>
            </>
          )}

          {sec === 'workflow' && (
            <>
              <div className="set-card">
                <Row title={t('settings.executor')} hint={t('settings.executorHint')}>
                  <AgentSelect label={t('settings.executor')} value={s.executor} ids={withCur(s.executor)} onChange={(a) => a && api.settings({ executor: a })} />
                </Row>
                <Row title={t('settings.reviewer')} hint={t('settings.autoReviewHint')}>
                  <AgentSelect label={t('settings.reviewer')} value={s.autoReview ? s.reviewer : null} ids={withCur(s.autoReview ? s.reviewer : null)} allowNone noneLabel={t('settings.noReview')}
                    onChange={(a) => api.settings(a ? { autoReview: true, reviewer: a } : { autoReview: false })} />
                </Row>
                <Row title={t('settings.routing')} hint={t('settings.routingHint')}>
                  <Switch checked={s.routing} label={t('settings.routing')} onChange={(v) => api.settings({ routing: v })} />
                </Row>
                <Row title={t('settings.designFirst')} hint={t('settings.designFirstHint')}>
                  <Switch checked={!!s.designFirst} label={t('settings.designFirst')} onChange={(v) => api.settings({ designFirst: v })} />
                </Row>
                <Row title={t('settings.maxLoops')} hint={t('settings.maxLoopsHint')}>
                  <div className="seg">
                    {[0, 1, 2, 3, 5].map((n) => (
                      <button key={n} type="button" aria-pressed={s.maxLoops === n} onClick={() => api.settings({ maxLoops: n })}>{n === 0 ? t('settings.noRedo') : t('settings.timesShort', { n })}</button>
                    ))}
                  </div>
                </Row>
              </div>
              <h3 className="set-sub">{t('settings.safety')}</h3>
              <div className="set-card">
                <Row title={t('settings.readonly')} hint={t('settings.readonlyHint')}><span className="agent-status"><span className="dot ok" />{t('settings.alwaysOn')}</span></Row>
                <Row title={t('settings.confirmFix')} hint={t('settings.confirmFixHint')}><span className="agent-status"><span className="dot ok" />{t('settings.alwaysOn')}</span></Row>
              </div>
            </>
          )}

          {sec === 'canvas' && <CanvasPanel state={state} />}

          {sec === 'permissions' && (
            <>
              <div className="set-card">
                {perms.map((p) => (
                  <button key={p.id} type="button" className={`set-row choice${p.id === 'full' ? ' danger' : ''}`} aria-pressed={s.permission === p.id}
                    onClick={() => api.settings({ permission: p.id })}>
                    <Icon name={p.icon} size={16} />
                    <span className="grow col"><span>{t(`perm.${p.id}`)}</span><span className="small muted">{t(`perm.${p.id}Hint`)}</span></span>
                    {s.permission === p.id && <Icon name="check" size={14} className="menu-check" />}
                  </button>
                ))}
              </div>
              <p className="muted small">{t('perm.note')}</p>
            </>
          )}

          {sec === 'connections' && (
            <div className="set-card">
              <Row title={t('settings.codexLinked')} hint={t('settings.codexLinkedHint')}>
                <Switch checked={s.codexLinkedProjects ?? true} label={t('settings.codexLinked')} onChange={(v) => api.settings({ codexLinkedProjects: v })} />
              </Row>
              <WslRow on={s.wslAgents !== false} />
              <SshRow saved={s.sshConnections ?? []} />
            </div>
          )}

          {sec === 'about' && (
            <div className="set-card">
              <Row title="AGA"><span className="small muted mono">v{APP_VERSION}</span></Row>
              {system && (
                <>
                  <Row title={t('settings.git')}><span className={`small${system.git === 'missing' ? ' warn-line' : ' muted'}`}>{t(`settings.git.${system.git}`)}</span></Row>
                  <Row title={t('settings.data')}><span className="mono small muted ellipsis set-path" title={system.dataDir}>{system.dataDir.split(/[\\/]/).filter(Boolean).slice(-2).join('/')}</span></Row>
                </>
              )}
            </div>
          )}
        </div>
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
                  <AgentIcon agent={a} size={14} />{agentName(a)}{d.agents[a] ? <span className="dot ok" /> : null}
                </span>
              ))}
            </div>
          ))}
          {list && list.length > 0 && <button type="button" className="btn sm ghost" disabled={busy} onClick={() => load(true)}>{t('settings.wslRefresh')}</button>}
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
                  <AgentIcon agent={a} size={14} />{agentName(a)}{h.agents?.[a] ? <span className="dot ok" /> : null}
                </span>
              ))}
              {h.checked && !h.ok && <span className="small err-text" title={h.detail}>{errorText(t, h.error ?? 'ssh-connect')}</span>}
              <span className="spacer" />
              <button type="button" className="btn sm ghost" disabled={!!busy} onClick={() => test(h.host)}>{busy === h.host ? '…' : t('settings.sshTest')}</button>
              {conn && <button type="button" className="btn sm ghost" onClick={() => setDialog({ edit: conn })}>{t('ssh.edit')}</button>}
              {conn && <button type="button" className="btn sm ghost" onClick={() => api.sshRemove(conn.id)}>{t('ssh.remove')}</button>}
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
