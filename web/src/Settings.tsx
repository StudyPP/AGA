import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as RKeyboardEvent } from 'react';
import type { AgentId, AppState, Lang, PermissionMode, ReduceMotion, SshConnection, SshHostInfo, WslDistroInfo } from '../../shared/types.ts';
import { SIDE_TASKS_OPTIONS } from '../../shared/types.ts';
import { SshDialog } from './SshDialog.tsx';
import { FONT_SCALES, stepZoom, useZoom } from './zoom.ts';
import { AGENT_IDS, isBuiltinAgent } from '../../shared/types.ts';
import { isUserAgentId } from '../../shared/agents.ts';
import { flowDockOf } from '../../shared/flow.ts';
import { api, useModels } from './api.ts';
import { errorText, makeT, useT } from './i18n.ts';
import { AgentIcon, Icon, Switch, agentName, desktop, plural, useRel } from './ui.tsx';
import { AgentsPanel } from './SettingsAgents.tsx';
import { CanvasPanel } from './SettingsCanvas.tsx';
import { ShortcutsPanel } from './SettingsShortcuts.tsx';
import { RoleColorsSection } from './SettingsRoleColors.tsx';
import { TerminalPanel } from './SettingsTerminal.tsx';
import { GitPanel } from './SettingsGit.tsx';
import { AgentModelPicker, pickIsAuto } from './AgentModelPicker.tsx';
import { DataFolderRow } from './SettingsData.tsx';
import { pluginOn, setAgaPlugin } from './agaPlugins.ts';
import { version as APP_VERSION } from '../../package.json';
import {
  SETTINGS_GROUPS, SETTINGS_TABS, embedTabs, entryHint, entryTitle, groupBySection, isSettingsTab, matchSettings, modelRowId, searchTerms, settingsEntries, tabIcon, tabLabelKey,
  type SettingEntry, type SettingPlatform, type SettingsTab,
} from './settingsIndex.ts';
import { Hl } from './SearchDialog.tsx';
import { StylePicker } from './StylePicker.tsx';
import type { ThemeStyle } from './themes.ts';
import { isMac } from './hotkeys.tsx';
import { posixHost } from './hostPlatform.ts';
import { motionReduced } from './motion.ts';
import { embed, openHostSettings } from './embed.ts';
import { BrowserPanel, DiagnosticsRow, ModelDefaults, NotificationsPanel, ProjectsPanel, ReviewChecklistRow, Row, RunSetupRow } from './SettingsMore.tsx';

export { SETTINGS_GROUPS, SETTINGS_ROWS, agentRows, type SettingsTab } from './settingsIndex.ts';
export { Row } from './SettingsMore.tsx';

export type ThemePref = 'system' | 'light' | 'dark';

/** 一个 agent 的模型和强度：默认用哪个，勾选哪些出现在选择器里 */
function ModelVisibility({ agent, state }: { agent: AgentId; state: AppState }) {
  const { t } = useT();
  const cat = useModels(agent);
  const vm = state.settings.visibleModels[agent] ?? [];
  const ve = state.settings.visibleEfforts[agent] ?? [];
  const efforts = [...new Set((cat?.models ?? []).flatMap((m) => m.efforts))];
  const toggle = (list: string[], v: string) => (list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);
  const label = (e: string) => (t(`effort.${e}`) === `effort.${e}` ? e : t(`effort.${e}`));
  return (
    <div className="set-row agent-row-set" data-setting-id={modelRowId(agent)}>
      <AgentIcon agent={agent} size={26} />
      <div className="grow col vis-col">
        <b>{agentName(agent)}</b>
        {!cat && <span className="small muted">{t('model.loading')}</span>}
        {cat?.error && cat.error !== 'missing' && <span className="small muted">{cat.error === 'logged-out' ? t('model.loggedOut', { agent: agentName(agent) }) : cat.error === 'no-node' ? t('err.no-node') : t('model.error')}</span>}
        <ModelDefaults agent={agent} state={state} />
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
      </div>
    </div>
  );
}

type Section = SettingsTab;

/** 'aga:settings-tab' 事件的内容：分组 id（旧写法），或 { tab, row } 跳到某一行 */
type TabRequest = string | { tab: string; row?: string };
const readRequest = (d: unknown): { tab: Section | null; row: string | null } => {
  if (typeof d === 'string') return { tab: isSettingsTab(d) ? d : null, row: null };
  if (d && typeof d === 'object') {
    const r = d as { tab?: unknown; row?: unknown };
    return { tab: isSettingsTab(r.tab) ? r.tab : null, row: typeof r.row === 'string' ? r.row : null };
  }
  return { tab: null, row: null };
};

// 搜索时中英文都看：中文界面里搜 theme、英文界面里搜“主题”都能找到
const TZH = makeT('zh');
const TEN = makeT('en');
const platformOf = (): SettingPlatform => (isMac() ? 'mac' : /win/i.test(desktop?.platform ?? navigator.platform) ? 'win' : 'linux');
const isEditable = (el: Element | null) => el instanceof HTMLElement && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));

// 跳到某一行后的描边闪烁：同一行连着跳时重新计时
const pulseTimers = new WeakMap<HTMLElement, number>();
function pulseRow(el: HTMLElement) {
  el.scrollIntoView({ block: 'center', behavior: motionReduced() ? 'auto' : 'smooth' });
  window.clearTimeout(pulseTimers.get(el));
  el.classList.remove('set-pulse');
  void el.offsetWidth;
  el.classList.add('set-pulse');
  pulseTimers.set(el, window.setTimeout(() => el.classList.remove('set-pulse'), 1700));
  // 焦点放到这一行的第一个控件上（整行就是按钮时放在行上）
  const ctl = el.matches('button:not(:disabled), input, select, textarea') ? el : el.querySelector<HTMLElement>('button:not(:disabled), input, select, textarea');
  ctl?.focus({ preventScroll: true });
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

export function Settings({ state, theme, setTheme, themeStyle, setThemeStyle, fontScale, setFontScale, setLang }: {
  state: AppState;
  theme: ThemePref;
  setTheme: (t: ThemePref) => void;
  themeStyle: ThemeStyle;
  setThemeStyle: (v: ThemeStyle) => void;
  fontScale: number;
  setFontScale: (v: number) => void;
  setLang: (l: Lang) => void;
}) {
  const { t, lang } = useT();
  const s = state.settings;
  const [secWanted, setSec] = useState<Section>(() => {
    let v: string | null = null;
    try { v = sessionStorage.getItem('aga.settingsTab'); } catch { /* 无痕模式 */ }
    return isSettingsTab(v) ? v : 'general';
  });
  // 嵌在 VS Code 里只留用得上的分组（快捷键、Git、浏览器、终端这些 VS Code 自己有）；
  // 记着的、别处转来要打开的分组不在其中时回到“通用”
  const tabs = useMemo(() => (embed ? embedTabs({ platform: platformOf(), host: state.platform }) : SETTINGS_TABS), [state.platform]);
  const groups = useMemo(() => SETTINGS_GROUPS.map((g) => g.filter((x) => tabs.includes(x.id))).filter((g) => g.length), [tabs]);
  const sec: Section = tabs.includes(secWanted) ? secWanted : 'general';
  // 要跳到并高亮的那一行（设置页还没打开时，打开方把它放在 sessionStorage 里）
  const [focusRow, setFocusRow] = useState<string | null>(() => {
    try { const r = sessionStorage.getItem('aga.settingsRow'); sessionStorage.removeItem('aga.settingsRow'); return r; } catch { return null; }
  });
  const content = useRef<HTMLDivElement>(null);
  const [system, setSystem] = useState<{ git: 'native' | 'wsl' | 'missing'; dataDir: string; platform?: string } | null>(null);
  // 执行者 / 审查者只列装好且没停用的 agent；当前选的那个即使不可用也留着，免得下拉框显示成别的
  const off = new Set(s.disabledAgents ?? []);
  const usable = state.agents.filter((a) => a.health !== 'missing' && !off.has(a.id)).map((a) => a.id);
  const withCur = (cur: AgentId | null) => (cur && !usable.includes(cur) ? [...usable, cur] : usable);
  const mac = navigator.platform.toLowerCase().includes('mac');
  useEffect(() => { api.system().then(setSystem).catch(() => {}); }, []);
  useEffect(() => { try { sessionStorage.setItem('aga.settingsTab', sec); } catch { /* 无痕模式 */ } }, [sec]);
  // ---------- 搜索设置 ----------
  const [q, setQ] = useState('');
  const [hit, setHit] = useState(0);
  const searchRef = useRef<HTMLInputElement>(null);
  const searching = !!q.trim();
  const added = s.agents ?? AGENT_IDS;
  // WSL / SSH 里要看的 agent：内置的三个，加上添加了的命令行 agent（WorkBuddy 等）
  // 用户自己添加的 ACP agent 只在本机运行，不在 WSL / SSH 里找
  const envAgentIds: AgentId[] = [...AGENT_IDS, ...added.filter((a) => !isBuiltinAgent(a) && !isUserAgentId(a))];
  const installed = state.agents.filter((a) => a.health !== 'missing').map((a) => a.id);
  // “检查更新”只有打包好的桌面版有（开发版没有 updater）：没有这一行时搜索里也不列
  const hasUpdater = !!state.updater;
  const entries = useMemo(() => settingsEntries({ added, installed }).filter((e) => hasUpdater || e.id !== 'general.update-check'), [added.join(), installed.join(), hasUpdater]);
  // 嵌在 VS Code 里不显示的行和分组，搜索里也不列（embedded）
  const results = useMemo(() => groupBySection(matchSettings(q, TZH, TEN, { desktop: !!desktop, platform: platformOf(), host: state.platform, embedded: !!embed, entries })), [q, entries, state.platform]);
  const tabHits = new Set(results.map((r) => r.entry.tab));
  const cur = Math.min(hit, Math.max(0, results.length - 1));
  useEffect(() => { setHit(0); }, [q]);
  useEffect(() => { document.getElementById(`aga-set-r-${cur}`)?.scrollIntoView({ block: 'nearest' }); }, [cur]);
  const jump = (e: SettingEntry) => { setQ(''); setSec(e.tab); setFocusRow(e.id); };
  const goTab = (tab: Section) => { setQ(''); setSec(tab); };
  const onSearchKey = (e: RKeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && results.length) {
      e.preventDefault();
      const d = e.key === 'ArrowDown' ? 1 : -1;
      setHit((a) => (Math.min(a, results.length - 1) + d + results.length) % results.length);
    } else if (e.key === 'Enter' && searching) {
      e.preventDefault();
      if (results[cur]) jump(results[cur].entry);
    } else if (e.key === 'Escape') {
      // 有字时先清空，空了再按才离开输入框
      e.preventDefault(); e.stopPropagation();
      if (q) setQ(''); else e.currentTarget.blur();
    }
  };
  // Ctrl/⌘ F 和 / 聚焦搜索框（/ 不抢输入框里的字；对话框开着、录快捷键时不管）
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || document.querySelector('[aria-modal="true"]')) return;
      const target = e.target instanceof Element ? e.target : null;
      if (target?.closest('.sc-search.keys, .sc-row.editing')) return;
      const mac = isMac();
      const mod = mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
      const findKey = mod && !e.altKey && !e.shiftKey && (e.key.toLowerCase() === 'f' || e.code === 'KeyF');
      const slash = e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey && !isEditable(target) && !target?.closest('[role="menu"],[role="listbox"],[role="dialog"]');
      if (!findKey && !slash) return;
      e.preventDefault();
      searchRef.current?.focus();
      searchRef.current?.select();
    };
    window.addEventListener('keydown', on);
    return () => window.removeEventListener('keydown', on);
  }, []);

  // 其它地方（模型菜单、全局搜索）要求打开某个分组，或跳到某一行。
  // 画出来的同时就挂上（useLayoutEffect）：嵌在 VS Code 里时这个要求是另一个界面转过来的消息，
  // 可能正好落在“已经读过 sessionStorage、还没开始听事件”的空当里
  useLayoutEffect(() => {
    const on = (e: Event) => {
      const r = readRequest((e as CustomEvent<TabRequest>).detail);
      // 已经打开着就由事件处理，sessionStorage 里那份不要留到下次打开
      try { sessionStorage.removeItem('aga.settingsRow'); } catch { /* 无痕模式 */ }
      if (r.tab || r.row) setQ('');
      if (r.tab) setSec(r.tab);
      if (r.row) setFocusRow(r.row);
    };
    window.addEventListener('aga:settings-tab', on);
    return () => window.removeEventListener('aga:settings-tab', on);
  }, []);
  // 滚到那一行，描边闪一下，焦点放到它的第一个控件上；有些行要等数据到了才出来，多试几次
  useEffect(() => {
    if (!focusRow || searching) return;
    let tries = 0;
    let timer = 0;
    const go = () => {
      const el = content.current?.querySelector<HTMLElement>(`[data-setting-id="${CSS.escape(focusRow)}"]`);
      if (!el && ++tries < 15) { timer = window.setTimeout(go, 80); return; }
      setFocusRow(null);
      if (el) pulseRow(el);
    };
    timer = window.setTimeout(go, 30);
    return () => window.clearTimeout(timer);
  }, [focusRow, sec, searching]);
  const perms: { id: PermissionMode; icon: string }[] = [{ id: 'ask', icon: 'hand' }, { id: 'auto', icon: 'shieldCheck' }, { id: 'full', icon: 'alert' }];

  return (
    <div className="page settings-page">
      <div className="page-head drag">
        <h1>{t('settings.title')}</h1>
        <span className="spacer" />
        <span className="titlebar-space" />
      </div>
      <div className="settings-body">
        <nav className="set-nav" aria-label={t('settings.title')}>
          <div className="set-search" role="search">
            <Icon name="search" size={14} />
            <input ref={searchRef} type="text" value={q} placeholder={t('ssearch.placeholder')} aria-label={t('ssearch.placeholder')} spellCheck={false} autoComplete="off"
              role="combobox" aria-autocomplete="list" aria-expanded={searching} aria-controls="aga-set-results"
              aria-activedescendant={searching && results.length ? `aga-set-r-${cur}` : undefined}
              onChange={(e) => setQ(e.target.value)} onKeyDown={onSearchKey} />
            {q ? (
              <button type="button" className="set-search-clear" aria-label={t('ssearch.clear')} title={t('ssearch.clear')}
                onMouseDown={(e) => e.preventDefault()} onClick={() => { setQ(''); searchRef.current?.focus(); }}>
                <Icon name="x" size={12} />
              </button>
            ) : <kbd className="kbd set-search-kbd" aria-hidden="true">/</kbd>}
          </div>
          {groups.map((g, i) => (
            <div key={i} className="set-nav-group">
              {g.map((x) => (
                <button key={x.id} type="button" aria-current={!searching && sec === x.id ? 'page' : undefined} className={searching && !tabHits.has(x.id) ? 'dim' : undefined}
                  onClick={() => goTab(x.id)}>
                  <Icon name={x.icon} size={16} />{t(tabLabelKey(x.id))}
                </button>
              ))}
            </div>
          ))}
        </nav>
        <div className="set-content" ref={content}>
          {searching ? (
            <SearchResults q={q} results={results} cur={cur} onHover={setHit} onPick={jump} />
          ) : (<>
          {/* 快捷键页的标题行右边有“全部恢复默认”，自己画 */}
          {sec !== 'shortcuts' && <h2 className="set-h">{t(tabLabelKey(sec))}</h2>}

          {sec === 'shortcuts' && <ShortcutsPanel state={state} />}

          {sec === 'general' && (
            <>
              <div className="set-card">
                <Row id="general.lang" title={t('app.lang')}>
                  <div className="seg">
                    <button type="button" aria-pressed={lang === 'zh'} onClick={() => setLang('zh')}>中文</button>
                    <button type="button" aria-pressed={lang === 'en'} onClick={() => setLang('en')}>English</button>
                  </div>
                </Row>
                <Row id="general.send-key" title={t('settings.sendKey')} hint={t('settings.sendKeyHint')}>
                  <div className="seg">
                    <button type="button" aria-pressed={(s.sendKey ?? 'enter') === 'enter'} onClick={() => api.settings({ sendKey: 'enter' })}>Enter</button>
                    <button type="button" aria-pressed={s.sendKey === 'mod-enter'} onClick={() => api.settings({ sendKey: 'mod-enter' })}>{mac ? '⌘' : 'Ctrl'} + Enter</button>
                  </div>
                </Row>
              </div>
              {/* 退出确认和防睡眠只有桌面版能做 */}
              {desktop && (
                <>
                  <h3 className="set-sub">{t('set2.behaviour')}</h3>
                  <div className="set-card">
                    <Row id="general.confirm-quit" title={t('set2.confirmQuit')} hint={t('set2.confirmQuitHint')}>
                      <Switch checked={s.confirmQuitRunning !== false} label={t('set2.confirmQuit')} onChange={(v) => api.settings({ confirmQuitRunning: v }).catch(() => {})} />
                    </Row>
                    <Row id="general.keep-awake" title={t('set2.keepAwake')} hint={t('set2.keepAwakeHint')}>
                      <Switch checked={s.keepAwake !== false} label={t('set2.keepAwake')} onChange={(v) => api.settings({ keepAwake: v }).catch(() => {})} />
                    </Row>
                    {/* 更新提示：只有打包好的桌面版有（开发版、网页版、VS Code 插件没有 updater） */}
                    {state.updater && <UpdateRow on={s.updateCheck !== false} u={state.updater} />}
                  </div>
                </>
              )}
              <DataFolderRow />
              {/* 嵌在 VS Code 里：放哪一边、右上角的按钮、数据位置是 VS Code 自己的设置，快捷键是它的快捷键设置 */}
              {embed && (
                <>
                  <h3 className="set-sub">{t('set2.vsc.title')}</h3>
                  <div className="set-card">
                    <Row id="general.vscode" title={t('set2.vsc.settings')} hint={t('set2.vsc.settingsHint')}>
                      <button type="button" className="btn sm" onClick={() => openHostSettings('settings')}>{t('set2.vsc.open')}</button>
                    </Row>
                    <Row id="general.vscode-keys" title={t('set2.vsc.keys')} hint={t('set2.vsc.keysHint')}>
                      <button type="button" className="btn sm" onClick={() => openHostSettings('keys')}>{t('set2.vsc.open')}</button>
                    </Row>
                  </div>
                </>
              )}
              {/* AGA 自带的可选插件（插件页 “AGA” 一栏里也有同一个开关）。嵌在 VS Code 里没有文件预览，用不上 */}
              {!embed && <div className="set-card">
                <Row id="general.office-edit" title={t('oe.plugin.name')} hint={t('oe.plugin.desc')}>
                  <Switch checked={pluginOn(s, 'officeEdit')} label={t('oe.plugin.name')} onChange={(v) => { setAgaPlugin('officeEdit', v, t('oe.offConfirm')).catch(() => {}); }} />
                </Row>
              </div>}
              {/* 嵌在 VS Code 里没有设置向导：重来一遍只会把另一边（桌面版）的向导重新弹出来 */}
              {!embed && (
                <div className="set-card">
                  <RunSetupRow onboarding={s.onboarding} />
                </div>
              )}
            </>
          )}

          {sec === 'notifications' && <NotificationsPanel state={state} />}

          {sec === 'appearance' && (
            <>
            <div className="set-card">
              <Row id="appearance.style" title={t('app.style')} hint={t('app.styleHint')}>
                <StylePicker value={themeStyle} onChange={setThemeStyle} />
              </Row>
              {/* 嵌在 VS Code 里亮暗跟着它的主题走，这里选了也不起作用 */}
              {!embed && (
                <Row id="appearance.theme" title={t('app.theme')}>
                  <div className="seg">
                    {(['system', 'light', 'dark'] as ThemePref[]).map((x) => (
                      <button key={x} type="button" aria-pressed={theme === x} onClick={() => setTheme(x)}>
                        <Icon name={x === 'system' ? 'monitor' : x === 'light' ? 'sun' : 'moon'} size={14} />{t(`theme.${x}`)}
                      </button>
                    ))}
                  </div>
                </Row>
              )}
              <Row id="appearance.font-size" title={t('app.fontSize')}>
                <div className="seg">
                  {FONT_SCALES.map((v, i) => (
                    <button key={v} type="button" aria-pressed={fontScale === v} onClick={() => setFontScale(v)}>{t(`fontSize.${i}`)}</button>
                  ))}
                </div>
              </Row>
              {/* 嵌在 VS Code 里缩放用 VS Code 自己的（视图 → 外观 → 放大 / 缩小） */}
              {!embed && <ZoomRow />}
              <Row id="appearance.reduce-motion" title={t('set2.reduceMotion')} hint={t('set2.reduceMotionHint')}>
                <div className="seg keep" role="group" aria-label={t('set2.reduceMotion')}>
                  {(['system', 'on', 'off'] as ReduceMotion[]).map((v) => (
                    <button key={v} type="button" aria-pressed={(s.reduceMotion ?? 'system') === v} onClick={() => api.settings({ reduceMotion: v }).catch(() => {})}>{t(`set2.motion.${v}`)}</button>
                  ))}
                </div>
              </Row>
              <Row id="appearance.ring-size" title={t('settings.ringSize')} hint={t('settings.ringSizeHint')}>
                <div className="seg keep">
                  {(['small', 'medium', 'large'] as const).map((v) => (
                    <button key={v} type="button" aria-pressed={(s.agentRingSize ?? 'medium') === v} onClick={() => api.settings({ agentRingSize: v })}>{t(`settings.ringSize.${v}`)}</button>
                  ))}
                </div>
              </Row>
              <Row id="appearance.flow-dock" title={t('settings.flowDock')} hint={t('settings.flowDockHint')}>
                <div className="seg keep">
                  {(['top', 'left'] as const).map((v) => (
                    <button key={v} type="button" aria-pressed={flowDockOf(s) === v} onClick={() => api.settings({ flowDock: v })}>{t(`settings.flowDock.${v}`)}</button>
                  ))}
                </div>
              </Row>
            </div>
            {/* 嵌在 VS Code 里：没有 AGA 自己的侧栏，只有任务菜单；agent 图标的开关也管那里 */}
            {embed && <h3 className="set-sub">{t('set2.taskMenu')}</h3>}
            {embed && <div className="set-card">
              <Row id="appearance.task-menu-agent-icons" title={t('settings.taskMenuAgentIcons')} hint={t('settings.sideAgentIconsHint')}>
                <Switch checked={s.sideAgentIcons !== false} label={t('settings.taskMenuAgentIcons')} onChange={(v) => api.settings({ sideAgentIcons: v })} />
              </Row>
            </div>}
            {/* AGA 自己的任务列表侧栏：嵌在 VS Code 里没有 */}
            {!embed && <h3 className="set-sub">{t('set2.sidebar')}</h3>}
            {!embed && <div className="set-card">
              <Row id="appearance.side-agent-icons" title={t('settings.sideAgentIcons')} hint={t('settings.sideAgentIconsHint')}>
                <Switch checked={s.sideAgentIcons !== false} label={t('settings.sideAgentIcons')} onChange={(v) => api.settings({ sideAgentIcons: v })} />
              </Row>
              <Row id="appearance.show-task-status" title={t('settings.showTaskStatus')} hint={t('settings.showTaskStatusHint')}>
                <Switch checked={s.showTaskStatus !== false} label={t('settings.showTaskStatus')} onChange={(v) => api.settings({ showTaskStatus: v })} />
              </Row>
              <Row id="appearance.side-tasks" title={t('set2.sideTasks')} hint={t('set2.sideTasksHint')}>
                <div className="seg keep" role="group" aria-label={t('set2.sideTasks')}>
                  {SIDE_TASKS_OPTIONS.map((n) => (
                    <button key={n} type="button" aria-pressed={(s.sideTasksPerProject ?? 5) === n} onClick={() => api.settings({ sideTasksPerProject: n }).catch(() => {})}>{n === 0 ? t('set2.all') : n}</button>
                  ))}
                </div>
              </Row>
            </div>}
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
                <Row id="workflow.executor" title={t('settings.executor')} hint={t('settings.executorHint')}>
                  <AgentSelect label={t('settings.executor')} value={s.executor} ids={withCur(s.executor)} onChange={(a) => a && api.settings({ executor: a })} />
                </Row>
                <Row id="workflow.reviewer" title={t('settings.reviewer')} hint={t('settings.autoReviewHint')}>
                  <AgentSelect label={t('settings.reviewer')} value={s.autoReview ? s.reviewer : null} ids={withCur(s.autoReview ? s.reviewer : null)} allowNone noneLabel={t('settings.noReview')}
                    onChange={(a) => api.settings(a ? { autoReview: true, reviewer: a } : { autoReview: false })} />
                </Row>
                <Row id="workflow.routing" title={t('settings.routing')} hint={t('settings.routingHint')}>
                  <Switch checked={s.routing} label={t('settings.routing')} onChange={(v) => api.settings({ routing: v })} />
                </Row>
                <Row id="workflow.design-first" title={t('settings.designFirst')} hint={t('settings.designFirstHint')}>
                  <Switch checked={!!s.designFirst} label={t('settings.designFirst')} onChange={(v) => api.settings({ designFirst: v })} />
                </Row>
                <Row id="workflow.warn-model-switch" title={t('settings.warnModelSwitch')} hint={t('settings.warnModelSwitchHint')}>
                  <Switch checked={s.warnModelSwitch !== false} label={t('settings.warnModelSwitch')} onChange={(v) => api.settings({ warnModelSwitch: v }).catch(() => {})} />
                </Row>
                <Row id="workflow.max-loops" title={t('settings.maxLoops')} hint={t('settings.maxLoopsHint')}>
                  <div className="seg">
                    {[0, 1, 2, 3, 5].map((n) => (
                      <button key={n} type="button" aria-pressed={s.maxLoops === n} onClick={() => api.settings({ maxLoops: n })}>{n === 0 ? t('settings.noRedo') : t('settings.timesShort', { n })}</button>
                    ))}
                  </div>
                </Row>
                <Row id="workflow.run-summary" title={t('set2.summary.on')} hint={t('set2.summary.onHint')}>
                  <Switch checked={!!s.runSummary?.on} label={t('set2.summary.on')} onChange={(v) => api.settings({ runSummary: { on: v } }).catch(() => {})} />
                </Row>
                {s.runSummary?.on && (
                  <Row id="workflow.summary-model" title={t('set2.summary.model')} hint={pickIsAuto(state, s.runSummary) ? t('set2.summary.auto') : undefined} wrap>
                    <AgentModelPicker state={state} value={s.runSummary} label={t('set2.summary.model')} onChange={(p) => api.settings({ runSummary: p }).catch(() => {})} />
                  </Row>
                )}
                <ReviewChecklistRow value={s.reviewInstructions ?? ''} />
              </div>
              <h3 className="set-sub">{t('settings.safety')}</h3>
              <div className="set-card">
                <Row id="workflow.readonly" title={t('settings.readonly')} hint={t('settings.readonlyHint')}><span className="agent-status"><span className="dot ok" />{t('settings.alwaysOn')}</span></Row>
                <Row id="workflow.confirm-fix" title={t('settings.confirmFix')} hint={t('settings.confirmFixHint')}><span className="agent-status"><span className="dot ok" />{t('settings.alwaysOn')}</span></Row>
              </div>
            </>
          )}

          {sec === 'canvas' && <CanvasPanel state={state} />}

          {sec === 'permissions' && (
            <>
              <div className="set-card">
                {perms.map((p) => (
                  <button key={p.id} type="button" className={`set-row choice${p.id === 'full' ? ' danger' : ''}`} aria-pressed={s.permission === p.id} data-setting-id={`permissions.${p.id}`}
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

          {sec === 'projects' && <ProjectsPanel state={state} />}

          {sec === 'git' && <GitPanel state={state} />}

          {sec === 'browser' && <BrowserPanel state={state} />}

          {sec === 'terminal' && <TerminalPanel state={state} />}

          {sec === 'connections' && (
            <div className="set-card">
              {/* 原生 Linux 上没有 WSL（Mac 上照旧显示） */}
              {!posixHost(state.platform) && <WslRow on={s.wslAgents !== false} agents={envAgentIds} />}
              {/* 嵌在 VS Code 里：远程的项目用 VS Code 的 Remote-SSH 打开，AGA 跟着在那台机器上跑 */}
              {!embed && <SshRow saved={s.sshConnections ?? []} agents={envAgentIds} />}
            </div>
          )}

          {sec === 'about' && (
            <div className="set-card">
              <Row id="about.version" title="AGA"><span className="small muted mono">v{APP_VERSION}</span></Row>
              {system && (
                <>
                  <Row id="about.git" title={t('settings.git')}><span className={`small${system.git === 'missing' ? ' warn-line' : ' muted'}`}>{t(system.git === 'missing' && posixHost(state.platform) ? 'settings.git.missingLinux' : `settings.git.${system.git}`)}</span></Row>
                </>
              )}
              <DiagnosticsRow />
            </div>
          )}
          </>)}
        </div>
      </div>
    </div>
  );
}

/** 搜索结果：一张平铺的列表，同一分组的排在一起，每行写成“分组 › 设置” */
function SearchResults({ q, results, cur, onHover, onPick }: {
  q: string; results: { entry: SettingEntry }[]; cur: number; onHover: (i: number) => void; onPick: (e: SettingEntry) => void;
}) {
  const { t } = useT();
  const ts = searchTerms(q);
  const mac = isMac();
  const vars = { key: mac ? '⌘' : 'Ctrl' };
  if (!results.length) {
    return (
      <div className="set-noresult" role="status">
        <Icon name="search" size={20} />
        <p>{t('ssearch.none', { q: q.trim() })}</p>
        <p className="small muted">{t('ssearch.noneHint')}</p>
      </div>
    );
  }
  return (
    <>
      <div className="set-results-head">
        <h2 className="set-h">{t('ssearch.results')}</h2>
        <span className="small muted" role="status">{plural(t('ssearch.count', { n: results.length }), results.length)}</span>
      </div>
      <div className="set-card set-results" id="aga-set-results" role="listbox" aria-label={t('ssearch.results')}>
        {results.map(({ entry: e }, i) => (
          <div key={e.id} id={`aga-set-r-${i}`} role="option" aria-selected={cur === i} data-active={cur === i} className="set-row set-result"
            onMouseMove={() => { if (cur !== i) onHover(i); }} onMouseDown={(ev) => ev.preventDefault()} onClick={() => onPick(e)}>
            <Icon name={tabIcon(e.tab)} size={16} />
            <span className="grow col">
              <span className="set-result-title">
                <span className="muted">{t(tabLabelKey(e.tab))}</span><span className="set-result-sep" aria-hidden="true">›</span>
                <Hl text={entryTitle(e, t, mac, desktop?.platform === 'linux', !!embed)} ts={ts} />
              </span>
              {entryHint(e, !!embed) && <span className="small muted set-result-hint"><Hl text={t(entryHint(e, !!embed)!, vars)} ts={ts} /></span>}
            </span>
            <Icon name="chevronRight" size={14} className="set-result-go" />
          </div>
        ))}
      </div>
      <p className="small muted set-results-keys" aria-hidden="true">{t('ssearch.keys')}</p>
    </>
  );
}

/** 桌面版：检查更新的开关、现在检查、结果（有新版本时可以下载） */
function UpdateRow({ on, u }: { on: boolean; u: NonNullable<AppState['updater']> }) {
  const { t } = useT();
  const rel = useRel();
  const [busy, setBusy] = useState(false);
  const check = () => { setBusy(true); api.checkUpdate().catch(() => {}).finally(() => setBusy(false)); };
  const status = busy ? t('update.checking')
    : u.available ? t('update.availableShort', { v: u.available.version })
    : u.failed ? t('update.failed')
    : u.latest ? t('update.upToDate', { t: rel(u.checkedAt ?? Date.now()) })
    : '';
  return (
    <div className="set-row" data-setting-id="general.update-check">
      <span className="grow col">
        <span>{t('update.setting')}</span>
        <span className="small muted">{t('update.settingHint')}</span>
        <span className="row update-status">
          {status && <span className={`small${u.available && !busy ? '' : ' muted'}`}>{status}</span>}
          {u.available && !busy && <a className="small link-btn" href={u.available.url} target="_blank" rel="noreferrer">{t('update.download')}</a>}
          <button type="button" className="small link-btn" disabled={busy} onClick={check}>{t('update.checkNow')}</button>
        </span>
      </span>
      {/* 打开时马上查一次（不然要等到下一次定时检查，最多几个小时） */}
      <Switch checked={on} label={t('update.setting')} onChange={(v) => api.settings({ updateCheck: v }).then(() => { if (v) check(); }).catch(() => {})} />
    </div>
  );
}

/** WSL：开关，和每个发行版里找到的 agent */
function WslRow({ on, agents }: { on: boolean; agents: AgentId[] }) {
  const { t } = useT();
  const [list, setList] = useState<WslDistroInfo[] | null>(null);
  const [busy, setBusy] = useState(false);
  const load = (refresh = false) => { setBusy(true); api.wsl(refresh).then(setList).catch(() => setList([])).finally(() => setBusy(false)); };
  useEffect(() => { load(); }, []);
  return (
    <div className="set-row wrap" data-setting-id="connections.wsl">
      <span className="grow col"><span>{t('settings.wslAgents')}</span><span className="small muted">{t('settings.wslAgentsHint')}</span></span>
      <Switch checked={on} label={t('settings.wslAgents')} onChange={(v) => api.settings({ wslAgents: v })} />
      {on && (
        <div className="wsl-list">
          {list === null && <span className="small muted">…</span>}
          {list?.length === 0 && <span className="small muted">{t('settings.wslNone')}</span>}
          {list?.map((d) => (
            <div key={d.name} className="wsl-distro">
              <span className="mono small">{d.name}</span>
              {agents.map((a) => (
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
function SshRow({ saved, agents }: { saved: SshConnection[]; agents: AgentId[] }) {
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
    <div className="set-row wrap" data-setting-id="connections.ssh">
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
              {h.checked && h.ok && agents.map((a) => (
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
    <div className="set-row" data-setting-id="appearance.zoom">
      <span className="grow col"><span>{t('app.zoom')}</span><span className="small muted">{t('app.zoomHint', { key: mac ? '⌘' : 'Ctrl' })}</span></span>
      <div className="seg zoom-seg">
        <button type="button" aria-label={t('app.zoomOut')} onClick={() => stepZoom(-1)} disabled={z <= 0.67}>−</button>
        <button type="button" aria-label={t('app.zoomReset')} onClick={() => setZ(1)} aria-pressed={false}>{Math.round(z * 100)}%</button>
        <button type="button" aria-label={t('app.zoomIn')} onClick={() => stepZoom(1)} disabled={z >= 2}>+</button>
      </div>
    </div>
  );
}
