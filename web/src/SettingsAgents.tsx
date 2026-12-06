// 设置 → Agent：添加了的 agent 软件（开关、登录、测试、删除），和从支持列表里添加新的。
import { useEffect, useState } from 'react';
import { CATALOG, entryOf } from '../../shared/agents.ts';
import type { AgentId, AgentInfo, AppState } from '../../shared/types.ts';
import { api, ApiError } from './api.ts';
import { errorText, useT } from './i18n.ts';
import { AgentIcon, Icon, Popover, Switch, copyText, useRel } from './ui.tsx';

/** 在终端里运行的登录命令：Windows 路径用 PowerShell 的 & "…"，其他用引号 */
function loginCommand(agent: AgentId, path: string): string {
  const exe = /\\/.test(path) ? `& "${path}"` : /\s/.test(path) ? `"${path}"` : path;
  const args = entryOf(agent)?.cli?.login ?? (agent === 'cx' ? ['login'] : []);
  return [exe, ...args].join(' ');
}

const canLogin = (id: AgentId) => id !== 'ag';

/** 可执行文件名（不带 .exe/.cmd）和运行环境：claude · 本地 / WSL · Ubuntu / SSH · host；完整路径只放在 title 里 */
function pathMeta(path: string, local: string): string {
  const exe = (path.split(/[\\/]/).filter(Boolean).pop() ?? path).replace(/\.(exe|cmd|bat|ps1)$/i, '');
  const wsl = /^[\\/]{2}wsl(?:\.localhost|\$)[\\/]([^\\/]+)/i.exec(path)?.[1];
  const ssh = /^ssh:\/\/([^/\s\\]+)/i.exec(path)?.[1];
  return `${exe} · ${wsl ? `WSL · ${wsl}` : ssh ? `SSH · ${ssh}` : local}`;
}

/** 行尾的 ⋯ 菜单：重新登录（已就绪时）、复制路径、删除 */
function AgentMoreMenu({ path, onRemove, onSignIn }: { path?: string | null; onRemove: () => void; onSignIn?: () => void }) {
  const { t } = useT();
  const [open, setOpen] = useState(false);
  return (
    <span className="pop-anchor">
      <button type="button" className="icon-btn" aria-label={t('task.more')} title={t('task.more')} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon name="more" size={16} />
      </button>
      <Popover menu label={t('task.more')} open={open} onClose={() => setOpen(false)} anchor="bottom-right" className="menu-pop">
        {onSignIn && (
          <button type="button" role="menuitem" tabIndex={-1} className="menu-row" onClick={() => { setOpen(false); onSignIn(); }}>
            <Icon name="terminal" size={16} /><span className="label">{t('settings.signInAgain')}</span>
          </button>
        )}
        {path && (
          <button type="button" role="menuitem" tabIndex={-1} className="menu-row" onClick={() => { copyText(path); setOpen(false); }}>
            <Icon name="copy" size={16} /><span className="label">{t('settings.copyPath')}</span>
          </button>
        )}
        {path && <div className="menu-sep" />}
        <button type="button" role="menuitem" tabIndex={-1} className="menu-row danger" onClick={() => { setOpen(false); onRemove(); }}>
          <Icon name="trash" size={16} /><span className="label">{t('settings.removeAgent')}</span>
        </button>
      </Popover>
    </span>
  );
}

function CopyLine({ text }: { text: string }) {
  const { t } = useT();
  const [copied, setCopied] = useState(false);
  return (
    <div className="login-cmd">
      <code className="mono small grow">{text}</code>
      <button type="button" className="btn sm" onClick={() => { copyText(text); setCopied(true); setTimeout(() => setCopied(false), 1500); }}>
        <Icon name={copied ? 'check' : 'copy'} size={13} />{copied ? t('settings.copied') : t('settings.copy')}
      </button>
    </div>
  );
}

function LoginBox({ agent, path }: { agent: AgentId; path: string }) {
  const { t } = useT();
  const [err, setErr] = useState('');
  const how = agent === 'cc' || agent === 'cx' ? t(`settings.loginHow.${agent}`) : t('settings.loginHow.cli');
  return (
    <div className="login-box">
      <span className="small muted">{how}</span>
      <div className="login-cmd">
        <CopyLine text={loginCommand(agent, path)} />
        <button type="button" className="btn sm primary" onClick={() => { setErr(''); api.openLogin(agent).catch((e) => setErr(errorText(t, e instanceof ApiError ? e.message : String(e)))); }}>
          <Icon name="terminal" size={13} />{t('settings.openTerminal')}
        </button>
      </div>
      {err && <span className="small err-text">{err}</span>}
    </div>
  );
}

/** 装了桌面软件、但没有命令行：一个按钮打开终端，装好命令行后接着登录；之后定时重新检测，找到后这个框自己消失 */
function SetupBox({ agent, name, install }: { agent: AgentId; name: string; install: string }) {
  const { t } = useT();
  // 每点一次重新开始 10 分钟的检测；超时后改回提示，让用户自己点“重新检测”
  const [runs, setRuns] = useState(0);
  const [polling, setPolling] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const started = runs > 0;
  useEffect(() => {
    if (!runs) return;
    setPolling(true);
    const iv = setInterval(() => { api.detect().catch(() => {}); }, 4000);
    const stop = setTimeout(() => { clearInterval(iv); setPolling(false); }, 10 * 60 * 1000);
    return () => { clearInterval(iv); clearTimeout(stop); };
  }, [runs]);
  const run = () => {
    setErr(''); setBusy(true);
    api.setupCli(agent)
      .then(() => setRuns((n) => n + 1))
      .catch((e) => setErr(errorText(t, e instanceof ApiError ? e.message : String(e))))
      .finally(() => setBusy(false));
  };
  return (
    <div className="setup-box">
      <span className="small setup-found"><Icon name="check" size={13} />{t('settings.appFound', { app: name })}</span>
      <span className="small muted">{!started ? t('settings.setupHow') : polling ? t('settings.setupStarted') : t('settings.setupStopped')}</span>
      <button type="button" className={`btn sm setup-run${started ? '' : ' primary'}`} disabled={busy} onClick={run}>
        <Icon name="terminal" size={13} />{started ? t('settings.setupAgain') : t('settings.setupCli')}
      </button>
      <span className="small faint-text setup-manual">{t('settings.setupManual')}</span>
      <CopyLine text={install} />
      {err && <span className="small err-text">{err}</span>}
    </div>
  );
}

function AgentRow({ id, info, enabled, testing, onTest, onToggle, onRemove }: {
  id: AgentId;
  info?: AgentInfo;
  enabled: boolean;
  testing: boolean;
  onTest: () => void;
  onToggle: (on: boolean) => void;
  onRemove: () => void;
}) {
  const { t, lang } = useT();
  const e = entryOf(id);
  const [login, setLogin] = useState(false);
  const name = e?.name ?? id;
  const rel = useRel();
  const fmtTime = (ms?: number) => (ms ? new Date(ms).toLocaleString(lang === 'zh' ? 'zh-CN' : 'en-US') : '');
  // 能登录的 agent；只有没就绪（未登录 / 出错 / 未测试）时才在行里显示“登录”，就绪时放进 ⋯ 菜单
  const loginable = enabled && canLogin(id) && !!info?.path;
  const needsLogin = loginable && !!info && info.health !== 'ready';
  useEffect(() => { if (info?.health === 'logged-out') setLogin(true); }, [info?.health]);
  return (
    <div className={`set-row agent-row-set${enabled ? '' : ' off'}`}>
      <AgentIcon agent={id} size={34} />
      <div className="grow col agent-row-main">
        <div className="row agent-row-title">
          <b>{name}</b>
          {e?.maker && <span className="small faint-text">{e.maker}</span>}
          {enabled && info && (
            <span className="agent-status" title={info.checkedAt ? t('settings.checkedAt', { t: fmtTime(info.checkedAt) }) : undefined}>
              <span className={`dot ${info.busy ? 'busy' : info.setupApp ? 'logged-out' : info.health}`} />{info.busy ? t('health.busy') : info.setupApp ? t('health.setup') : t(`health.${info.health}`)}
            </span>
          )}
          {enabled && info?.checkedAt && !info.busy && (
            <span className="agent-checked" title={t('settings.checkedAt', { t: fmtTime(info.checkedAt) })}>· {t('settings.checkedAgo', { t: rel(info.checkedAt) })}</span>
          )}
          {!enabled && <span className="small muted">{t('settings.agentOff')}</span>}
        </div>
        {enabled && (info?.path
          ? <span className="small muted ellipsis agent-meta" title={info.path}>{pathMeta(info.path, t('env.local'))}</span>
          : info?.setupApp && e ? <SetupBox agent={id} name={name} install={e.install} /> : (
            <div className="install-hint">
              <span className="small">{t('settings.notFound')}</span>
              {e && (/^https?:/.test(e.install)
                ? <a className="small link-btn" href={e.install} target="_blank" rel="noreferrer">{t('settings.getIt')}</a>
                : <CopyLine text={e.install} />)}
            </div>
          ))}
        {enabled && info && (info.health === 'logged-out' || info.health === 'error') && info.healthDetail && <span className="small warn-line">{info.healthDetail.slice(0, 300)}</span>}
        {enabled && info?.health === 'logged-out' && id === 'ag' && <span className="small">{t('settings.login.ag')}</span>}
        {loginable && login && <LoginBox agent={id} path={info!.path!} />}
      </div>
      <div className="agent-row-actions">
        {loginable && (needsLogin || login) && <button type="button" className="btn sm ghost" aria-expanded={login} onClick={() => setLogin(!login)}>{t('settings.signIn')}</button>}
        {enabled && (info?.path
          ? <button type="button" className="btn sm" disabled={testing} onClick={onTest}>{testing ? t('settings.testing') : t('settings.test')}</button>
          : <button type="button" className="btn sm" onClick={() => api.detect().catch(() => {})}>{t('settings.redetect')}</button>)}
        <Switch checked={enabled} label={t('settings.enableAgent', { agent: name })} onChange={onToggle} />
        <AgentMoreMenu path={info?.path} onRemove={onRemove} onSignIn={loginable && !needsLogin ? () => setLogin(true) : undefined} />
      </div>
    </div>
  );
}

/** “添加 agent”：支持列表里还没添加的软件 */
function AddAgentMenu({ added, onAdd }: { added: AgentId[]; onAdd: (id: AgentId) => void }) {
  const { t } = useT();
  const [open, setOpen] = useState(false);
  const [found, setFound] = useState<Record<string, { path: string | null; app?: boolean }> | null>(null);
  useEffect(() => {
    if (!open) return;
    api.agentCatalog().then((list) => setFound(Object.fromEntries(list.map((x) => [x.id, x])))).catch(() => setFound({}));
  }, [open]);
  const rest = CATALOG.filter((e) => !added.includes(e.id));
  return (
    <span className="pop-anchor">
      <button type="button" className="btn sm" aria-haspopup="menu" aria-expanded={open} disabled={!rest.length} onClick={() => setOpen(!open)}>
        <Icon name="plus" size={13} />{t('settings.addAgent')}<Icon name="chevronDown" size={12} />
      </button>
      <Popover menu label={t('settings.addAgent')} open={open} onClose={() => setOpen(false)} anchor="bottom-right" className="menu-pop add-agent-pop">
        <div className="pop-title">{t('settings.supported')}</div>
        {rest.map((e) => {
          const f = found?.[e.id];
          const p = f?.path;
          return (
            <button key={e.id} type="button" role="menuitem" tabIndex={-1} className="menu-row two add-agent-item" data-label={e.name} onClick={() => { onAdd(e.id); setOpen(false); }}>
              <AgentIcon agent={e.id} size={26} />
              <span className="label col">
                <span className="mi-title">{e.name} <span className="muted small">· {e.maker}</span></span>
                <span className={`mi-hint${p ? ' ok' : ''}`}>{found === null ? '…' : p ? t('settings.foundHere') : f?.app ? t('settings.appFoundAdd') : t('settings.notInstalled')}</span>
              </span>
              <Icon name="plus" size={14} className="muted" />
            </button>
          );
        })}
        <div className="menu-sep" />
        <div className="pop-note small muted">{t('settings.supportedNote')}</div>
      </Popover>
    </span>
  );
}

export function AgentsPanel({ state }: { state: AppState }) {
  const { t } = useT();
  const s = state.settings;
  const added = s.agents ?? ['cc', 'cx', 'ag'];
  const disabled = new Set(s.disabledAgents ?? []);
  // 正在测试的 agent → 开始测试前的检测时间；推送带来新的检测时间后结束
  const [testing, setTesting] = useState<Partial<Record<AgentId, number>>>({});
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
  const toggle = (id: AgentId, on: boolean) => api.settings({ disabledAgents: on ? [...disabled].filter((x) => x !== id) : [...disabled, id] }).catch(() => {});
  const remove = (id: AgentId) => {
    if (!confirm(t('settings.removeAgentConfirm', { agent: entryOf(id)?.name ?? id }))) return;
    api.settings({ agents: added.filter((x) => x !== id) }).catch(() => {});
  };
  const add = (id: AgentId) => api.settings({ agents: [...added, id] }).catch(() => {});
  return (
    <section className="set-section">
      <div className="row nowrap agents-head">
        <p className="muted grow">{t('settings.agentsIntro')}</p>
        <AddAgentMenu added={added} onAdd={add} />
      </div>
      {added.length ? (
        <div className="set-card">
          {added.map((id) => (
            <AgentRow key={id} id={id} info={state.agents.find((a) => a.id === id)} enabled={!disabled.has(id)} testing={id in testing}
              onTest={() => test(id)} onToggle={(on) => toggle(id, on)} onRemove={() => remove(id)} />
          ))}
        </div>
      ) : <div className="set-card empty-card muted small">{t('settings.noAgents')}</div>}
      <p className="muted small">{t('settings.testHint')}</p>
    </section>
  );
}
