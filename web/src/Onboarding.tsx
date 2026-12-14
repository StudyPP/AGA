// 首次使用向导：四步（agent → 谁做谁审 → 导入项目 → 外观和通知），浮在首页上面。
// 每次“继续”马上把这一步的选择和进度存到设置里：中途退出不丢，下次打开从存下的那步接着来。
import { useEffect, useRef, useState, type KeyboardEvent as RKeyboardEvent, type ReactNode } from 'react';
import { CATALOG, entryOf, installHint, isUserAgentId } from '../../shared/agents.ts';
import type { AgentId, AgentInfo, AppState, Lang, PermissionMode, ProjectCandidate, RoleColors, RolePaletteId, WslDistroInfo } from '../../shared/types.ts';
import { api, ApiError } from './api.ts';
import { errorText, useT } from './i18n.ts';
import { ImportList, importChosen, useImportScan } from './ImportProjects.tsx';
import { LogoMark } from './Logo.tsx';
import { askNotifyPermission, notifyPermission, notifySoundOf, testNotification, type NotifyPermission } from './notify.ts';
import { WIZARD_STEPS, agentsPatch, closePatch, pickRoles, resumeStep, stepPatch, type Outcome, type RoleAgent } from './onboardingFlow.ts';
import { ROLE_KEYS, ROLE_PALETTES, applyRoleColors, paletteColors } from './rolePalettes.ts';
import type { ThemePref } from './Settings.tsx';
import { useDocStyle, useDocTheme } from './SettingsRoleColors.tsx';
import { StylePicker } from './StylePicker.tsx';
import type { ThemeStyle } from './themes.ts';
import { AgentIcon, Icon, Switch, copyText, desktop, modKey } from './ui.tsx';
import './onboarding.css';

type CatRow = { id: AgentId; added: boolean; path: string | null; app?: boolean };

// 第 1 步就开始在后台查项目，到第 3 步时直接有结果；失败了下次再查
let scanP: Promise<ProjectCandidate[]> | null = null;
const scanCached = () => (scanP ??= api.scanProjects().catch((e) => { scanP = null; throw e; }));

const CATALOG_IDS = CATALOG.map((e) => e.id);
const errOf = (t: (k: string) => string, e: unknown) => errorText(t, e instanceof ApiError ? e.message : String(e));

/** 家目录缩成 ~（只用来显示） */
const tildify = (p: string) => p
  .replace(/^[a-z]:\\Users\\[^\\]+(?=\\|$)/i, '~')
  .replace(/^\/(?:home|Users)\/[^/]+(?=\/|$)/, '~')
  .replace(/^\/root(?=\/|$)/, '~');

// summary 也能拿到焦点（“没装的”折叠列表），漏掉它 Tab 会跳回第一个
const FOCUSABLE = 'details > summary, button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export interface OnboardingProps {
  state: AppState;
  theme: ThemePref;
  setTheme: (t: ThemePref) => void;
  themeStyle: ThemeStyle;
  setThemeStyle: (v: ThemeStyle) => void;
  notify: (m: string) => void;
  /** 把某个文件夹设成当前项目（首页卡片上的那个） */
  onProject: (path: string) => void;
  openSettings: (to: { tab: string; row?: string }) => void;
  /** 向导关掉了（开始使用 / 稍后 / 跳过）：聚焦首页的输入框 */
  onFinish: () => void;
}

export function Onboarding({ state, theme, setTheme, themeStyle, setThemeStyle, notify, onProject, openSettings, onFinish }: OnboardingProps) {
  const { t, lang } = useT();
  const s = state.settings;
  const ob = s.onboarding;
  const [step, setStep] = useState(() => resumeStep(ob));
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [gone, setGone] = useState(false);
  const card = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);

  // 第 1 步：支持列表里每个软件在本机的情况，和勾选
  const [cat, setCat] = useState<CatRow[] | null>(null);
  const [checked, setChecked] = useState<Set<AgentId> | null>(null);
  // 第 1 步“继续”时定下来的 agent（第 2 步只在这里面选）；从第 2 步接着来时按设置算
  const [chosen, setChosen] = useState<AgentId[] | null>(null);
  // 第 2 步
  const [roles, setRoles] = useState<{ executor: AgentId | null; reviewer: AgentId | null } | null>(null);
  const [perm, setPerm] = useState<PermissionMode>(s.permission === 'ask' ? 'ask' : s.permission === 'full' ? 'full' : 'auto');
  // 第 3 步：侧栏里已有的不列出
  const scan = useImportScan(step >= 2, scanCached, s.projects);

  useEffect(() => {
    scanCached().catch(() => {});
    return () => { scanP = null; };
  }, []);

  // 打开时和换步时把焦点放到标题上（读屏会念出这一步）
  useEffect(() => { heading.current?.focus({ preventScroll: true }); }, [step]);

  const save = (patch: Parameters<typeof api.settings>[0]) => api.settings(patch).catch((e) => { notify(errOf(t, e)); throw e; });

  const close = (outcome: Outcome, at = step) => {
    setConfirm(false);
    setGone(true);
    // 关掉后焦点回到首页的输入框（不然落在页面上）
    onFinish();
    save({ onboarding: closePatch(ob, outcome, at) }).catch(() => setGone(false));
  };

  // ---------- 第 1 步 ----------
  const enabledIds = (s.agents ?? []).filter((a) => !(s.disabledAgents ?? []).includes(a));
  const roleCands = (): RoleAgent[] => {
    const ids = chosen ?? enabledIds;
    return ids
      .map((id) => ({ id, info: state.agents.find((a) => a.id === id) }))
      .filter((x) => chosen ? true : !!x.info?.path)
      .map((x) => ({ id: x.id, health: x.info?.health ?? 'untested' }));
  };

  const continueAgents = async () => {
    const found = (cat ?? []).filter((c) => c.path).map((c) => c.id);
    const on = checked ?? new Set(found);
    const pick = CATALOG_IDS.filter((a) => found.includes(a) && on.has(a));
    if (cat) {
      const patch = agentsPatch(CATALOG_IDS, found, on, s.agents ?? [], s.disabledAgents ?? []);
      await save({ ...patch, onboarding: stepPatch(ob, 1) });
      setChosen(pick);
    } else await save({ onboarding: stepPatch(ob, 1) });
    setRoles(null);
  };

  // ---------- 第 2 步 ----------
  const cands = roleCands();
  const r = roles ?? pickRoles(cands, s);
  const continueRoles = async () => {
    // 一个 agent 都没有时只存权限，不动原来的执行者 / 审查者
    const who = cands.length ? { ...(r.executor ? { executor: r.executor } : {}), reviewer: r.reviewer, autoReview: !!r.reviewer } : {};
    await save({ ...who, permission: perm, onboarding: stepPatch(ob, 2) });
  };

  // ---------- 第 3 步 ----------
  const continueProjects = async (skip = false) => {
    const paths = skip ? [] : scan.chosen;
    if (paths.length) {
      // 同时在后台导入这些项目的历史会话（Claude Code、Codex、Antigravity 的；做完时再提示一次）
      const added = await importChosen(t, paths, notify, true).catch((e) => { notify(errOf(t, e)); throw e; });
      // 最近用过的那个当作当前项目（列表是按最近使用排的）
      const first = paths.find((p) => added.includes(p)) ?? added[0];
      if (first) onProject(first);
    }
    await save({ onboarding: stepPatch(ob, 3) });
  };

  const next = async (skip = false) => {
    if (busy) return;
    if (step === WIZARD_STEPS - 1) { close('done', WIZARD_STEPS); return; }
    setBusy(true);
    try {
      if (step === 0) await continueAgents();
      else if (step === 1) await continueRoles();
      else if (step === 2) await continueProjects(skip);
      setStep(step + 1);
    } catch { /* 已经提示过 */ } finally { setBusy(false); }
  };
  const back = () => { if (step > 0) setStep(step - 1); };

  /** 跳到设置里某一行：先存好这一步，回到首页时接着来 */
  const goSettings = (tab: string, row?: string) => {
    save({ onboarding: stepPatch(ob, step) }).catch(() => {});
    openSettings({ tab, row });
  };

  const setLang = (l: Lang) => {
    try { localStorage.setItem('aga.langChosen', '1'); } catch { /* 无痕模式 */ }
    if (l !== lang) api.settings({ lang: l }).catch(() => {});
  };

  // Tab 只在卡片里转；Ctrl/⌘+Enter = 继续；Esc = 问要不要跳过
  const onKey = (e: RKeyboardEvent) => {
    // 输入法正在选词：Esc / Enter 是给输入法的
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === 'Tab' && card.current) {
      const list = [...card.current.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.offsetParent !== null || el === document.activeElement);
      const scope = confirm ? list.filter((el) => el.closest('.onb-confirm')) : list;
      if (!scope.length) return;
      const first = scope[0];
      const last = scope[scope.length - 1];
      const active = document.activeElement as HTMLElement | null;
      const at = scope.indexOf(active as HTMLElement);
      // 焦点在范围里、只是不在列表上（标题、卡片本身）：交给浏览器按顺序走，只在真正的两头转回来
      const inScope = !!active && (confirm ? !!active.closest('.onb-confirm') : card.current.contains(active));
      if (at === -1 && inScope) return;
      if (e.shiftKey && (at <= 0)) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && (at === -1 || at === scope.length - 1)) { e.preventDefault(); first.focus(); }
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault(); e.stopPropagation();
      setConfirm(!confirm);
      return;
    }
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !confirm) { e.preventDefault(); next(); }
  };

  if (gone) return null;
  const titles = ['onb.agents.title', 'onb.roles.title', 'onb.projects.title', 'onb.look.title'];
  const leads = ['onb.agents.lead', 'onb.roles.lead', 'onb.projects.lead', 'onb.look.lead'];
  const last = step === WIZARD_STEPS - 1;
  return (
    // 点背景不让焦点落到 body 上：否则 Esc 和 Tab 都不归卡片管了
    <div className="onb-back" onMouseDown={(e) => { if (e.target === e.currentTarget) { e.preventDefault(); setConfirm(true); } }}>
      <div ref={card} className="onb-card" tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="onb-title" aria-describedby="onb-step-title" onKeyDown={onKey}>
        <header className="onb-head">
          <LogoMark size={22} />
          <h1 id="onb-title" className="onb-welcome">{t('onb.welcome')}</h1>
          <span className="spacer" />
          <div className="seg keep onb-lang" role="group" aria-label={t('onb.language')}>
            <button type="button" aria-pressed={lang === 'zh'} onClick={() => setLang('zh')} lang="zh-CN">中文</button>
            <button type="button" aria-pressed={lang === 'en'} onClick={() => setLang('en')} lang="en">English</button>
          </div>
        </header>
        <div className="onb-stepper">
          <div className="onb-bars" aria-hidden="true">
            {Array.from({ length: WIZARD_STEPS }, (_, i) => <span key={i} className={i < step ? 'done' : i === step ? 'on' : ''} />)}
          </div>
          <span className="onb-count">{t('onb.stepOf', { n: step + 1, total: WIZARD_STEPS })}</span>
        </div>
        <div className="onb-body" key={step}>
          <h2 id="onb-step-title" ref={heading} tabIndex={-1} className="onb-title">{t(titles[step])}</h2>
          <p className="onb-lead">{t(leads[step])}</p>
          {step === 0 && <AgentsStep state={state} cat={cat} setCat={setCat} checked={checked} setChecked={setChecked} />}
          {step === 1 && <RolesStep cands={cands} roles={r} setRoles={setRoles} perm={perm} setPerm={setPerm} onSettings={() => goSettings('permissions', 'permissions.full')} />}
          {step === 2 && <ProjectsStep scan={scan} notify={notify} onProject={onProject} />}
          {step === 3 && <LookStep state={state} theme={theme} setTheme={setTheme} themeStyle={themeStyle} setThemeStyle={setThemeStyle} />}
        </div>
        <footer className="onb-foot">
          {step > 0 && <button type="button" className="btn" onClick={back} disabled={busy}><Icon name="arrowLeft" size={14} />{t('onb.back')}</button>}
          <span className="spacer" />
          <button type="button" className="btn ghost" onClick={() => close('later')}>{t('onb.later')}</button>
          {step === 2 && <button type="button" className="btn" disabled={busy} onClick={() => next(true)}>{t('onb.skipStep')}</button>}
          <button type="button" className="btn primary onb-next" disabled={busy} onClick={() => next()} title={`${modKey()}+Enter`}>
            {busy && <span className="spinner" aria-hidden="true" />}
            {last ? t('onb.start') : step === 2 && scan.chosen.length ? t('onb.importContinue', { n: scan.chosen.length }) : t('onb.continue')}
          </button>
        </footer>
        {confirm && <SkipConfirm onKeep={() => setConfirm(false)} onSkip={() => close('skipped')} />}
      </div>
    </div>
  );
}

/** “跳过设置？”小确认框：继续设置 / 跳过 */
function SkipConfirm({ onKeep, onSkip }: { onKeep: () => void; onSkip: () => void }) {
  const { t } = useT();
  const keep = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    keep.current?.focus();
    return () => { if (prev?.isConnected) prev.focus(); };
  }, []);
  return (
    <div className="onb-confirm-back" onMouseDown={(e) => { if (e.target === e.currentTarget) onKeep(); }}>
      <div className="onb-confirm" role="alertdialog" aria-modal="true" aria-labelledby="onb-skip-title" aria-describedby="onb-skip-hint">
        <b id="onb-skip-title">{t('onb.skipTitle')}</b>
        <span id="onb-skip-hint" className="small muted">{t('onb.skipHint')}</span>
        <div className="row-btns">
          <span className="spacer" />
          <button type="button" className="btn" onClick={onSkip}>{t('onb.skip')}</button>
          <button ref={keep} type="button" className="btn primary" onClick={onKeep}>{t('onb.keepGoing')}</button>
        </div>
      </div>
    </div>
  );
}

// ---------- 第 1 步：你的 agent ----------

function HealthPill({ info, testing }: { info?: AgentInfo; testing: boolean }) {
  const { t } = useT();
  const h = testing ? 'busy' : info?.busy ? 'busy' : info?.health ?? 'untested';
  const label = testing ? t('settings.testing') : info?.busy ? t('health.busy') : t(`health.${info?.health ?? 'untested'}`);
  return <span className={`onb-pill ${h}`}><span className={`dot ${h}`} />{label}</span>;
}

function AgentsStep({ state, cat, setCat, checked, setChecked }: {
  state: AppState;
  cat: CatRow[] | null; setCat: (c: CatRow[]) => void;
  checked: Set<AgentId> | null; setChecked: (s: Set<AgentId>) => void;
}) {
  const { t } = useT();
  const s = state.settings;
  const [loading, setLoading] = useState(cat === null);
  const [err, setErr] = useState('');
  const [testing, setTesting] = useState<Partial<Record<AgentId, number>>>({});
  const [loginErr, setLoginErr] = useState<Partial<Record<AgentId, string>>>({});
  const [setupStarted, setSetupStarted] = useState<Partial<Record<AgentId, boolean>>>({});
  const [wsl, setWsl] = useState<WslDistroInfo[]>([]);

  const detect = () => {
    setLoading(true); setErr('');
    api.detect().catch(() => {})
      .then(() => api.agentCatalog())
      .then((list) => {
        // 默认全勾上；以前添加了又关掉的不勾；重新检测时新找到的也勾上，已有的勾选不变
        const off = new Set(s.disabledAgents ?? []);
        const before = new Set((cat ?? []).filter((c) => c.path).map((c) => c.id));
        const fresh = list.filter((c) => c.path && !before.has(c.id) && !(c.added && off.has(c.id))).map((c) => c.id);
        setChecked(new Set([...(checked ?? []), ...fresh]));
        setCat(list);
      })
      .catch((e) => setErr(errOf(t, e)))
      .finally(() => setLoading(false));
  };
  useEffect(() => {
    if (cat === null) detect();
    if (state.platform === 'windows') api.wsl().then(setWsl).catch(() => {});
  }, []);
  // 推送带来开始测试之后的检测时间时结束“测试中”（刚添加的 agent 可能带着以前的检测时间，所以按开始时间比）
  useEffect(() => {
    setTesting((cur) => {
      const next = { ...cur };
      for (const a of state.agents) if (a.id in next && (a.checkedAt ?? 0) >= next[a.id]!) delete next[a.id];
      return next;
    });
  }, [state.agents]);

  const found = (cat ?? []).filter((c) => c.path);
  const missing = (cat ?? []).filter((c) => !c.path);
  const on = checked ?? new Set<AgentId>();
  const infoOf = (id: AgentId) => state.agents.find((a) => a.id === id);

  /** 测试前先确保已添加、没关掉（服务端只测添加了的） */
  const test = async (ids: AgentId[]) => {
    if (!ids.length) return;
    const added = s.agents ?? [];
    const off = s.disabledAgents ?? [];
    const need = ids.filter((id) => !added.includes(id) || off.includes(id));
    const start = Date.now();
    setTesting((x) => ({ ...x, ...Object.fromEntries(ids.map((id) => [id, start])) }));
    try {
      if (need.length) {
        const all = new Set([...added, ...ids]);
        // 用户自己添加的 ACP agent 留在后面（支持列表里没有它们）
        await api.settings({ agents: [...CATALOG_IDS.filter((a) => all.has(a)), ...added.filter(isUserAgentId)], disabledAgents: off.filter((a) => !ids.includes(a)) });
      }
      await Promise.all(ids.map((id) => api.check(id).catch(() => setTesting(({ [id]: _, ...rest }) => rest))));
    } catch {
      setTesting((x) => { const n = { ...x }; for (const id of ids) delete n[id]; return n; });
    }
  };
  const signIn = (id: AgentId) => {
    setLoginErr((x) => ({ ...x, [id]: '' }));
    api.openLogin(id).catch((e) => setLoginErr((x) => ({ ...x, [id]: errOf(t, e) })));
  };
  const setup = (id: AgentId) => {
    api.setupCli(id).then(() => setSetupStarted((x) => ({ ...x, [id]: true }))).catch((e) => setLoginErr((x) => ({ ...x, [id]: errOf(t, e) })));
  };
  const toggle = (id: AgentId) => {
    const n = new Set(on);
    if (n.has(id)) n.delete(id); else n.add(id);
    setChecked(n);
  };
  const wslRows = wsl.filter((d) => Object.keys(d.agents).length > 0);

  return (
    <div className="onb-agents">
      <div className="onb-sub">
        <span className="onb-label">{t('onb.agents.found')}</span>
        <span className="spacer" />
        {found.length > 1 && <button type="button" className="btn sm" disabled={loading || !found.some((c) => on.has(c.id))} onClick={() => test(found.filter((c) => on.has(c.id)).map((c) => c.id))}>{t('onb.agents.testAll')}</button>}
        <button type="button" className="btn sm ghost" disabled={loading} onClick={detect}><Icon name="refresh" size={13} />{t('settings.redetect')}</button>
      </div>
      {loading && !cat ? (
        <div className="onb-tiles" aria-busy="true" aria-label={t('onb.agents.detecting')}>
          {[0, 1, 2].map((i) => <div key={i} className="onb-tile skel" aria-hidden="true"><span className="sk-icon" /><span className="sk-lines"><span /><span /></span></div>)}
        </div>
      ) : err ? <p className="small err-text">{err}</p> : found.length === 0 ? (
        <div className="onb-empty" role="status">
          <Icon name="search" size={20} />
          <span className="strong">{t('onb.agents.none')}</span>
          <span className="small muted">{t('onb.agents.noneHint')}</span>
        </div>
      ) : (
        <div className="onb-tiles" role="group" aria-label={t('onb.agents.found')}>
          {found.map((c) => {
            const e = entryOf(c.id);
            const info = infoOf(c.id);
            const isOn = on.has(c.id);
            const busyTest = c.id in testing;
            const signedOut = info?.health === 'logged-out';
            return (
              <div key={c.id} className={`onb-tile${isOn ? ' on' : ''}`}>
                <label className="onb-tile-main">
                  <input type="checkbox" checked={isOn} onChange={() => toggle(c.id)} aria-label={e?.name ?? c.id} />
                  <AgentIcon agent={c.id} size={28} />
                  <span className="onb-tile-text">
                    <span className="onb-tile-name">{e?.name ?? c.id}<span className="faint-text small"> · {e?.maker}</span></span>
                    <span className="mono small muted ellipsis" title={c.path!}>{tildify(c.path!)}</span>
                  </span>
                </label>
                <div className="onb-tile-foot">
                  <HealthPill info={info} testing={busyTest} />
                  <span className="spacer" />
                  {signedOut && c.id !== 'ag' && <button type="button" className="btn sm primary" onClick={() => signIn(c.id)}><Icon name="terminal" size={13} />{t('settings.signIn')}</button>}
                  <button type="button" className="btn sm" disabled={busyTest} onClick={() => test([c.id])}>{busyTest ? t('settings.testing') : t('onb.agents.test')}</button>
                </div>
                {signedOut && c.id === 'ag' && <span className="small muted">{t('settings.login.ag')}</span>}
                {info && (info.health === 'error' || info.health === 'logged-out') && info.healthDetail && <span className="small warn-line onb-detail">{info.healthDetail.slice(0, 200)}</span>}
                {loginErr[c.id] && <span className="small err-text">{loginErr[c.id]}</span>}
              </div>
            );
          })}
        </div>
      )}
      {wslRows.length > 0 && (
        <p className="small muted onb-wsl"><Icon name="box" size={13} />
          {t('onb.agents.wsl', { list: wslRows.map((d) => `${d.name} (${Object.keys(d.agents).map((a) => entryOf(a)?.name ?? a).join(', ')})`).join(' · ') })}
        </p>
      )}
      {cat && missing.length > 0 && (
        <details className="onb-missing" open={found.length === 0}>
          <summary><Icon name="chevronRight" size={12} className="onb-chev" />{t('onb.agents.notInstalled', { n: missing.length })}</summary>
          <div className="onb-missing-list">
            {missing.map((c) => {
              const e = entryOf(c.id);
              if (!e) return null;
              // 原生 Linux 上 Claude Code、Codex 给安装命令（没有桌面软件）
              const install = installHint(e, state.platform);
              const url = /^https?:/.test(install);
              return (
                <div key={c.id} className="onb-miss-row">
                  <AgentIcon agent={c.id} size={20} />
                  <span className="grow col">
                    <span className="small">{e.name}<span className="faint-text"> · {e.maker}</span></span>
                    {c.app && e.setup && <span className="small muted">{setupStarted[c.id] ? t('onb.agents.setupStarted') : t('settings.appFound', { app: e.name })}</span>}
                    {loginErr[c.id] && <span className="small err-text">{loginErr[c.id]}</span>}
                  </span>
                  {c.app && e.setup
                    ? <button type="button" className="btn sm" onClick={() => setup(c.id)}><Icon name="terminal" size={13} />{t('settings.setupCli')}</button>
                    : url ? <a className="btn sm ghost" href={install} target="_blank" rel="noreferrer"><Icon name="external" size={13} />{t('settings.getIt')}</a>
                      : <CopyCmd text={install} />}
                </div>
              );
            })}
          </div>
        </details>
      )}
    </div>
  );
}

function CopyCmd({ text }: { text: string }) {
  const { t } = useT();
  const [done, setDone] = useState(false);
  return (
    <button type="button" className="btn sm ghost onb-cmd" title={text} onClick={() => { copyText(text); setDone(true); setTimeout(() => setDone(false), 1500); }}>
      <Icon name={done ? 'check' : 'copy'} size={13} /><code className="mono ellipsis">{done ? t('settings.copied') : text}</code>
    </button>
  );
}

// ---------- 第 2 步：谁来做、谁审查 ----------

const PERMS = ['ask', 'auto'] as const;

function RolesStep({ cands, roles, setRoles, perm, setPerm, onSettings }: {
  cands: RoleAgent[];
  roles: { executor: AgentId | null; reviewer: AgentId | null };
  setRoles: (r: { executor: AgentId | null; reviewer: AgentId | null }) => void;
  perm: PermissionMode; setPerm: (p: PermissionMode) => void; onSettings: () => void;
}) {
  const { t } = useT();
  const name = (id: AgentId) => entryOf(id)?.name ?? id;
  // 单选组：方向键在两项间移动并选中（读屏会提示用方向键）
  const onRadioKey = (e: RKeyboardEvent<HTMLDivElement>) => {
    const d = e.key === 'ArrowDown' || e.key === 'ArrowRight' ? 1 : e.key === 'ArrowUp' || e.key === 'ArrowLeft' ? -1 : 0;
    if (!d) return;
    e.preventDefault();
    const at = PERMS.indexOf(perm as (typeof PERMS)[number]);
    const i = at === -1 ? (d > 0 ? 0 : PERMS.length - 1) : (at + d + PERMS.length) % PERMS.length;
    setPerm(PERMS[i]);
    e.currentTarget.querySelectorAll<HTMLElement>('[role="radio"]')[i]?.focus();
  };
  const setExec = (id: AgentId) => setRoles({ executor: id, reviewer: roles.reviewer === id ? cands.find((c) => c.id !== id)?.id ?? null : roles.reviewer });
  const agentChip = (id: AgentId, pressed: boolean, onClick: () => void, health?: string) => (
    <button key={id} type="button" className="tchip onb-agent-chip" aria-pressed={pressed} onClick={onClick}>
      <AgentIcon agent={id} size={16} />{name(id)}{health && health !== 'ready' && <span className="faint-text"> · {t(`health.${health}`)}</span>}
    </button>
  );
  const stage = (role: 'plan' | 'work' | 'review', agent: AgentId | null) => (
    <span className={`onb-stage${agent ? '' : ' off'}`}>
      <span className={`dot ${role}`} />
      <span className="onb-stage-name">{t(`onb.roles.${role}`)}</span>
      {agent ? <AgentIcon agent={agent} size={16} /> : <span className="faint-text small">—</span>}
    </span>
  );
  return (
    <div className="onb-roles">
      <div className="onb-strip" aria-hidden="true">
        {stage('plan', roles.executor)}
        <Icon name="arrowRight" size={14} className="faint-text" />
        {stage('work', roles.executor)}
        <Icon name="arrowRight" size={14} className="faint-text" />
        {stage('review', roles.reviewer)}
      </div>
      {cands.length === 0 ? <p className="small muted">{t('onb.roles.none')}</p> : (
        <>
          <div className="onb-field">
            <span className="onb-label" id="onb-exec">{t('onb.roles.builder')}</span>
            <div className="chip-set" role="group" aria-labelledby="onb-exec">
              {cands.map((c) => agentChip(c.id, roles.executor === c.id, () => setExec(c.id), c.health))}
            </div>
          </div>
          <div className="onb-field">
            <span className="onb-label" id="onb-rev">{t('onb.roles.reviewer')}</span>
            <div className="chip-set" role="group" aria-labelledby="onb-rev">
              {cands.filter((c) => c.id !== roles.executor).map((c) => agentChip(c.id, roles.reviewer === c.id, () => setRoles({ ...roles, reviewer: c.id }), c.health))}
              <button type="button" className="tchip" aria-pressed={roles.reviewer === null} onClick={() => setRoles({ ...roles, reviewer: null })}>{t('onb.roles.noReview')}</button>
            </div>
            <span className="small muted">{cands.length > 1 ? t('onb.roles.hint') : t('onb.roles.onlyOne')}</span>
          </div>
        </>
      )}
      <div className="onb-field">
        <span className="onb-label" id="onb-perm">{t('onb.roles.perm')}</span>
        <div className="onb-radios" role="radiogroup" aria-labelledby="onb-perm" onKeyDown={onRadioKey}>
          {PERMS.map((p, i) => (
            <button key={p} type="button" role="radio" aria-checked={perm === p} className="onb-radio" onClick={() => setPerm(p)}
              tabIndex={perm === p || (!PERMS.includes(perm as never) && i === 0) ? 0 : -1}>
              <span className="onb-radio-dot" aria-hidden="true" />
              <span className="col">
                <span className="strong">{t(`onb.perm.${p}`)}</span>
                <span className="small muted">{t(p === 'ask' ? 'perm.askHint' : 'perm.autoHint')}</span>
              </span>
            </button>
          ))}
        </div>
        <span className="small muted">
          {perm === 'full' ? t('onb.perm.isFull') : t('onb.perm.fullNote')}{' '}
          <button type="button" className="link-btn small" onClick={onSettings}>{t('onb.perm.open')}</button>
        </span>
      </div>
    </div>
  );
}

// ---------- 第 3 步：导入项目 ----------

function ProjectsStep({ scan, notify, onProject }: { scan: ReturnType<typeof useImportScan>; notify: (m: string) => void; onProject: (p: string) => void }) {
  const { t } = useT();
  const [busy, setBusy] = useState(false);
  const open = async () => {
    setBusy(true);
    try {
      // 桌面应用用系统的文件夹对话框；浏览器里由本地服务弹出
      if (!desktop) notify(t('project.picking'));
      const p = desktop ? await desktop.pickFolder() : (await api.pickFolder()).path;
      if (!p) return;
      const r = await api.addProject(p);
      onProject(r.agentCwd);
      notify(t('onb.projects.added', { name: r.agentCwd.split(/[\\/]/).filter(Boolean).pop() ?? r.agentCwd }));
    } catch (e) { notify(errOf(t, e)); } finally { setBusy(false); }
  };
  const openBtn = (big: boolean): ReactNode => (
    <button type="button" className={`btn${big ? ' primary onb-big' : ''}`} disabled={busy} onClick={open}>
      <Icon name="folderOpen" size={big ? 16 : 14} />{t('project.open')}
    </button>
  );
  const { list, chosen } = scan;
  return (
    <div className="onb-projects import-proj">
      <ImportList scan={scan} autoFocus={false} empty={(
        <div className="onb-empty" role="status">
          <Icon name="folder" size={22} />
          <span className="strong">{t('onb.projects.none')}</span>
          <span className="small muted">{t('onb.projects.noneHint')}</span>
          {openBtn(true)}
        </div>
      )} />
      {list && list.length > 0 && (
        <div className="onb-sub">
          {openBtn(false)}
          <span className="spacer" />
          <span className="small muted">{t('import.count', { n: chosen.length, total: list.length })}</span>
        </div>
      )}
      {list && list.length === 0 && scan.err && <div className="onb-sub">{openBtn(false)}<button type="button" className="btn sm ghost" onClick={scan.rescan}><Icon name="refresh" size={13} />{t('import.retry')}</button></div>}
    </div>
  );
}

// ---------- 第 4 步：外观和通知 ----------

function LookStep({ state, theme, setTheme, themeStyle, setThemeStyle }: {
  state: AppState; theme: ThemePref; setTheme: (t: ThemePref) => void; themeStyle: ThemeStyle; setThemeStyle: (v: ThemeStyle) => void;
}) {
  const { t } = useT();
  const s = state.settings;
  const doc = useDocTheme();
  const docStyle = useDocStyle();
  const preset = s.roleColors?.preset ?? 'default';
  // 自己改过角色颜色的不算任何一套
  const custom = !!(s.roleColors?.plan || s.roleColors?.work || s.roleColors?.review);
  const [perm, setPerm] = useState<NotifyPermission>(notifyPermission);
  const [sent, setSent] = useState(false);
  useEffect(() => {
    const f = () => setPerm(notifyPermission());
    window.addEventListener('focus', f);
    return () => window.removeEventListener('focus', f);
  }, []);
  const pickPalette = (id: RolePaletteId) => {
    const rc: RoleColors = { preset: id };
    applyRoleColors(rc);
    api.settings({ roleColors: rc }).catch(() => {});
  };
  const setNotify = (v: boolean) => {
    if (v) askNotifyPermission().then(setPerm);
    api.settings({ notify: v }).catch(() => {});
  };
  const test = () => testNotification('AGA', t('onb.look.testBody'), notifySoundOf(s)).then((p) => { setPerm(p); if (p === 'granted') { setSent(true); setTimeout(() => setSent(false), 2000); } });
  return (
    <div className="onb-look">
      <div className="onb-field">
        <span className="onb-label" id="onb-style">{t('app.style')}</span>
        <StylePicker value={themeStyle} onChange={setThemeStyle} labelledBy="onb-style" />
      </div>
      <div className="onb-field">
        <span className="onb-label" id="onb-theme">{t('app.theme')}</span>
        <div className="seg keep" role="group" aria-labelledby="onb-theme">
          {(['system', 'light', 'dark'] as ThemePref[]).map((x) => (
            <button key={x} type="button" aria-pressed={theme === x} onClick={() => setTheme(x)}>
              <Icon name={x === 'system' ? 'monitor' : x === 'light' ? 'sun' : 'moon'} size={14} />{t(`theme.${x}`)}
            </button>
          ))}
        </div>
      </div>
      <div className="onb-field">
        <span className="onb-label" id="onb-pal">{t('onb.look.colors')}</span>
        <div className="onb-palettes" role="group" aria-labelledby="onb-pal">
          {ROLE_PALETTES.map((p) => (
            <button key={p.id} type="button" className="onb-palette" aria-pressed={!custom && preset === p.id} onClick={() => pickPalette(p.id)}>
              <span className="onb-sw" aria-hidden="true">{ROLE_KEYS.map((r) => <span key={r} style={{ background: paletteColors(p, doc, docStyle)[r] }} />)}</span>
              <span className="small">{t(`roleColors.preset.${p.id}`)}</span>
            </button>
          ))}
        </div>
        <span className="small muted">{t('onb.look.colorsHint')}</span>
      </div>
      <div className="onb-notify">
        <div className="row nowrap">
          <Icon name="bell" size={16} className="muted" />
          <span className="grow">{t('onb.look.notify')}</span>
          <Switch checked={!!s.notify} label={t('onb.look.notify')} onChange={setNotify} />
        </div>
        {perm !== 'unsupported' && (
          <div className="row nowrap onb-notify-foot">
            <span className="perm-line small muted"><span className={`dot ${perm === 'granted' ? 'ok' : perm === 'denied' ? 'error' : 'untested'}`} />{t('set2.permLabel', { s: t(`set2.perm.${perm}`) })}</span>
            <span className="spacer" />
            <button type="button" className="btn sm" onClick={test}><Icon name={sent ? 'check' : 'bell'} size={13} />{sent ? t('onb.look.sent') : t('onb.look.test')}</button>
          </div>
        )}
        {perm === 'denied' && <span className="small warn-line">{t('set2.perm.deniedHint')}</span>}
      </div>
    </div>
  );
}
