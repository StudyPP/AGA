// 设置 → Agent：添加了的 agent 软件（开关、登录、测试、删除），和从支持列表里添加新的。
import { useEffect, useState } from 'react';
import { CATALOG, entryOf, installHint, isUserAgentId, userAgentOf } from '../../shared/agents.ts';
import type { AcpAuthMethodInfo, AgentId, AgentInfo, AppState, CustomAgent, WslAgentStatus } from '../../shared/types.ts';
import { acpApi, api, ApiError } from './api.ts';
import { commandLine, customErrText, healthDetailText, sortMethods } from './acpForm.ts';
import { CustomAgentDialog } from './CustomAgentDialog.tsx';
import { errorText, useT } from './i18n.ts';
import { AgentIcon, Icon, Popover, Switch, copyText, plural, useRel } from './ui.tsx';
import { agentRowId } from './settingsIndex.ts';
import { PathInput, looksAbsolute } from './SettingsMore.tsx';
import { ClaudeSignIn, ClaudeTokenGuide, ClaudeTokenHint } from './ClaudeTokenGuide.tsx';
import { ask, signInInHost, tell } from './embed.ts';

/** 在终端里运行的登录命令：Windows 路径用 PowerShell 的 & "…"，其他用引号 */
function loginCommand(agent: AgentId, path: string): string {
  const exe = /\\/.test(path) ? `& "${path}"` : /\s/.test(path) ? `"${path}"` : path;
  const args = entryOf(agent)?.cli?.login ?? (agent === 'cx' ? ['login'] : []);
  return [exe, ...args].join(' ');
}

const canLogin = (id: AgentId) => id !== 'ag';

/** Windows 的程序（C:\… 或 WSL 里看到的 /mnt/c/…） */
const windowsPath = (p: string) => /^[A-Za-z]:[\\/]|^\/mnt\/[a-zA-Z]\//.test(p);

/** 可执行文件名（不带 .exe/.cmd）和运行环境：claude · 本地 / WSL · Ubuntu / SSH · host；完整路径只放在 title 里 */
function pathMeta(path: string, local: string): string {
  const exe = (path.split(/[\\/]/).filter(Boolean).pop() ?? path).replace(/\.(exe|cmd|bat|ps1)$/i, '');
  const wsl = /^[\\/]{2}wsl(?:\.localhost|\$)[\\/]([^\\/]+)/i.exec(path)?.[1];
  const ssh = /^ssh:\/\/([^/\s\\]+)/i.exec(path)?.[1];
  return `${exe} · ${wsl ? `WSL · ${wsl}` : ssh ? `SSH · ${ssh}` : local}`;
}

/** 行尾的 ⋯ 菜单：重新登录（已就绪时）、自定义路径、复制路径、删除 */
function AgentMoreMenu({ path, onRemove, onSignIn, onCustomPath }: { path?: string | null; onRemove: () => void; onSignIn?: () => void; onCustomPath?: () => void }) {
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
        {onCustomPath && (
          <button type="button" role="menuitem" tabIndex={-1} className="menu-row" onClick={() => { setOpen(false); onCustomPath(); }}>
            <Icon name="folderOpen" size={16} /><span className="label">{t('set2.setPath')}</span>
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

/** 路径示例里的命令名：内置的三个按实际命令，其余用目录里的第一个命令 */
const CMD_NAME: Partial<Record<AgentId, string>> = { cc: 'claude', cx: 'codex', ag: 'agy' };
const cmdName = (id: AgentId) => CMD_NAME[id] ?? entryOf(id)?.cli?.commands[0] ?? id;

/** 自定义命令行路径（只管本机；WSL / SSH 里照旧自动找）：回车或离开时保存，恢复自动 = 清掉 */
function CustomPathBox({ agent, name, value, onDone, platform }: { agent: AgentId; name: string; value: string; onDone: () => void; platform: AppState['platform'] }) {
  const { t } = useT();
  const [err, setErr] = useState('');
  const save = (v: string) => {
    setErr('');
    api.settings({ agentPaths: { [agent]: v } })
      // 换了路径后重新找一遍，状态马上更新
      .then(() => api.detect().catch(() => {}))
      .catch((e) => setErr(errorText(t, e instanceof ApiError ? e.message : String(e))));
  };
  return (
    <div className="path-box">
      <span className="small muted">{t('set2.customPathHint', { agent: name })}</span>
      <div className="path-field">
        <PathInput value={value} label={t('set2.customPath')} placeholder={t(platform === 'windows' ? 'set2.customPathPlaceholderWin' : 'set2.customPathPlaceholder', { cmd: cmdName(agent) })} onSave={save} invalid={(v) => !looksAbsolute(v)} />
        {value
          ? <button type="button" className="btn sm ghost" onClick={() => save('')}>{t('set2.reset')}</button>
          : <button type="button" className="btn sm ghost" onClick={onDone}>{t('set2.close')}</button>}
      </div>
      <span className="small faint-text">{t('set2.pathRule')}</span>
      {err && <span className="small err-text">{err}</span>}
    </div>
  );
}

type WslId = 'cc' | 'cx' | 'ag';
const isWslId = (id: AgentId): id is WslId => id === 'cc' || id === 'cx' || id === 'ag';

/** 各发行版里的三个 agent（WSL 里的项目用它们）：状态、正在测试 / 重新检查的、测试、登录 */
interface WslCopiesState {
  list: WslAgentStatus[] | null;
  busy: Set<string>;
  test: (distro: string, agent: WslId) => void;
  signIn: (distro: string, agent: WslId) => Promise<string | null>;
  refresh: (distro: string, agent: WslId) => Promise<WslAgentStatus | null>;
}

function useWslCopies(on: boolean, t: ReturnType<typeof useT>['t']): WslCopiesState {
  const [list, setList] = useState<WslAgentStatus[] | null>(null);
  const [busy, setBusy] = useState<Set<string>>(new Set());
  const put = (r: WslAgentStatus) => setList((cur) => (cur ?? []).map((x) => (x.distro === r.distro ? r : x)));
  const key = (d: string, a: WslId) => `${d}|${a}`;
  const mark = (k: string, on: boolean) => setBusy((s) => { const n = new Set(s); if (on) n.add(k); else n.delete(k); return n; });
  const fail = (e: unknown) => tell(errorText(t, e instanceof ApiError ? e.message : String(e)));
  useEffect(() => {
    if (!on) { setList(null); return; }
    let live = true;
    api.wsl().then((ds) => {
      if (!live) return;
      // 三个都没找到的发行版不问（不用为它启动发行版）
      const withAgents = ds.filter((d) => d.agents.cc || d.agents.cx || d.agents.ag);
      setList(withAgents.map((d) => ({ distro: d.name, agents: {}, bwrap: true, bwrapInstall: '', at: 0 })));
      for (const d of withAgents) {
        api.wslStatus(d.name).then((r) => { if (live) put(r); })
          // 问不到：不一直显示“…”，当作没找到（这一行就不显示了）
          .catch(() => { if (live) put({ distro: d.name, agents: {}, bwrap: true, bwrapInstall: '', at: Date.now() }); });
      }
    }).catch(() => { if (live) setList([]); });
    return () => { live = false; };
  }, [on]);
  return {
    list,
    busy,
    test: (distro, agent) => {
      mark(key(distro, agent), true);
      api.wslCheck(distro, agent).then(put).catch(fail).finally(() => mark(key(distro, agent), false));
    },
    // 登录命令：VS Code 里在它自己的终端里运行，其他时候由 AGA 开终端；返回命令（显示出来，可以复制）。
    // 开终端失败时也返回命令，让用户自己运行
    signIn: async (distro, agent) => {
      let cmd: { text: string; run?: { file: string; args: string[] } };
      try { cmd = await api.wslSignIn(distro, agent, false); } catch (e) { fail(e); return null; }
      if (!(cmd.run && signInInHost(cmd.run.file, cmd.run.args))) await api.wslSignIn(distro, agent, true).catch(fail);
      return cmd.text;
    },
    refresh: async (distro, agent) => {
      mark(key(distro, agent), true);
      try { const r = await api.wslStatus(distro, true); put(r); return r; } catch (e) { fail(e); return null; } finally { mark(key(distro, agent), false); }
    },
  };
}

/**
 * 一个 agent 在各发行版里的那一份：装了没有、登录了没有、测试、登录；Codex 没有 bubblewrap 时给出安装命令。
 * main：本机这一行用的程序（AGA 在 WSL 里、本机用的就是这个发行版里的同一个时，不再列一遍）
 */
function WslCopies({ id, name, wsl, main }: { id: WslId; name: string; wsl: WslCopiesState; main?: string | null }) {
  const { t } = useT();
  const rel = useRel();
  const [cmds, setCmds] = useState<Record<string, string>>({});
  // 三个都没装的发行版（例如只用来跑别的东西的）不列出来
  const list = (wsl.list ?? []).filter((d) => (!d.at || Object.keys(d.agents).length > 0) && !(main && d.agents[id]?.path === main));
  if (!list.length) return null;
  return (
    <div className="wsl-copies">
      {list.map((d) => {
        const a = d.agents[id];
        const loading = !d.at;
        const busy = wsl.busy.has(`${d.distro}|${id}`);
        // 测试过（而且和登录状态对得上）：显示测试结果；没测试过：显示登录状态
        const check = a?.check;
        const dot = check ? check.health : a?.signIn === 'in' ? 'ready' : a?.signIn === 'out' ? 'logged-out' : 'untested';
        const label = check ? `${t(`health.${check.health}`)} · ${t('settings.checkedAgo', { t: rel(check.at) })}`
          : t(`settings.wslCopy.${a?.signIn ?? 'unknown'}`);
        const recheck = () => { void wsl.refresh(d.distro, id).then((r) => { if (r?.agents[id]?.signIn === 'in') setCmds(({ [d.distro]: _, ...rest }) => rest); }); };
        return (
          <div key={d.distro} className="wsl-copy">
            <div className="row wsl-copy-line">
              <span className="wsl-copy-where" title={t('settings.wslCopy.hint', { agent: name })}><Icon name="remote" size={12} />WSL · {d.distro}</span>
              {loading ? <span className="small muted">…</span>
                : !a ? <span className="small muted">{t('settings.wslCopy.missing')}</span>
                : (
                  <>
                    <span className="agent-status" title={a.path}><span className={`dot ${busy ? 'busy' : dot}`} />{busy ? t('settings.testing') : label}</span>
                    <span className="grow" />
                    {a.signIn !== 'in' && <button type="button" className="btn sm ghost" disabled={busy} onClick={() => { void wsl.signIn(d.distro, id).then((c) => c && setCmds((x) => ({ ...x, [d.distro]: c }))); }}>{t('settings.signIn')}</button>}
                    <button type="button" className="btn sm" disabled={busy} onClick={() => wsl.test(d.distro, id)}>{busy ? t('settings.testing') : t('settings.test')}</button>
                  </>
                )}
            </div>
            {a && check && check.health !== 'ready' && check.detail && <span className="small warn-line">{check.detail.slice(0, 300)}</span>}
            {cmds[d.distro] && (
              <div className="wsl-copy-signin">
                <span className="small muted">{t('settings.wslCopy.signInHint', { distro: d.distro })}</span>
                <CopyLine text={cmds[d.distro]} />
                <button type="button" className="small link-btn self-start" disabled={busy} onClick={recheck}>{t('settings.wslCopy.recheck')}</button>
              </div>
            )}
            {id === 'cx' && a && !d.bwrap && d.at > 0 && (
              <div className="wsl-copy-signin">
                <span className="small warn-line">{t('settings.bwrap.missing', { distro: d.distro })}</span>
                <CopyLine text={d.bwrapInstall} />
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

function AgentRow({ id, info, enabled, testing, onTest, onToggle, onRemove, customPath, platform, wsl }: {
  /** WSL 里的那一份（只有 Claude Code、Codex、Antigravity，WSL 开着时） */
  wsl?: WslCopiesState;
  id: AgentId;
  /** 设置里给这个 agent 填的本机路径 */
  customPath?: string;
  platform: AppState['platform'];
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
  const [pathOpen, setPathOpen] = useState(false);
  // Claude Code：长期令牌的说明对话框
  const [tokenGuide, setTokenGuide] = useState(false);
  const isCc = id === 'cc';
  const showPath = pathOpen || !!customPath;
  const name = e?.name ?? id;
  // 安装方法：原生 Linux 上有安装命令时用命令
  const install = e ? installHint(e, platform) : '';
  const rel = useRel();
  const fmtTime = (ms?: number) => (ms ? new Date(ms).toLocaleString(lang === 'zh' ? 'zh-CN' : 'en-US') : '');
  // 找到了命令行，但它要 Node.js、本机没有：先装 Node.js（不能登录、测试，按钮换成“重新检测”）
  const noNode = enabled && !!info?.path && info.healthDetail === 'no-node';
  // 能登录的 agent；只有没就绪（未登录 / 出错 / 未测试）时才在行里显示“登录”，就绪时放进 ⋯ 菜单
  const loginable = enabled && canLogin(id) && !!info?.path && !noNode;
  const needsLogin = loginable && !!info && info.health !== 'ready';
  // Claude Code 用的是令牌或 ANTHROPIC_* 变量时，未登录 = 它们被拒，重新登录没用：不自动展开登录
  const ccAuth = isCc ? info?.claudeAuth : undefined;
  const tokenInUse = !!ccAuth && (ccAuth.source !== 'login' || !!ccAuth.overriddenBy);
  const tokenRejected = tokenInUse && info?.health === 'logged-out';
  useEffect(() => { if (info?.health === 'logged-out' && !tokenInUse) setLogin(true); }, [info?.health, tokenInUse]);
  return (
    <div className={`set-row agent-row-set${enabled ? '' : ' off'}`} data-setting-id={agentRowId(id)}>
      <AgentIcon agent={id} size={34} />
      <div className="grow col agent-row-main">
        <div className="row agent-row-title">
          <b>{name}</b>
          {e?.maker && <span className="small faint-text">{e.maker}</span>}
          {enabled && info && (
            <span className="agent-status" title={info.checkedAt ? t('settings.checkedAt', { t: fmtTime(info.checkedAt) }) : undefined}>
              <span className={`dot ${info.busy ? 'busy' : info.health}`} />{info.busy ? t('health.busy') : t(`health.${info.health}`)}
            </span>
          )}
          {enabled && info?.checkedAt && !info.busy && (
            <span className="agent-checked" title={t('settings.checkedAt', { t: fmtTime(info.checkedAt) })}>· {t('settings.checkedAgo', { t: rel(info.checkedAt) })}</span>
          )}
          {customPath && <button type="button" className="path-badge" title={customPath} onClick={() => setPathOpen(true)}>{t('set2.customPath')}</button>}
          {!enabled && <span className="small muted">{t('settings.agentOff')}</span>}
        </div>
        {enabled && (info?.path
          ? <span className="small muted ellipsis agent-meta" title={info.path}>{pathMeta(info.path, (platform === 'wsl' && windowsPath(info.path)) || (platform === 'windows' && wsl?.list?.some((d) => d.at && Object.keys(d.agents).length)) ? 'Windows' : t('env.local'))}</span>
          : (
            <div className="install-hint">
              {/* 安装方法是命令（命令行 agent，原生 Linux 上的 Claude Code、Codex）：说装命令行工具，给出安装命令 */}
              <span className="small">{t(!/^https?:/.test(install) ? 'settings.notFoundCli' : 'settings.notFound')}</span>
              {!showPath && <button type="button" className="small link-btn" onClick={() => setPathOpen(true)}>{t('set2.setPath')}</button>}
              {e && (/^https?:/.test(install)
                ? <a className="small link-btn" href={install} target="_blank" rel="noreferrer">{t('settings.getIt')}</a>
                : <CopyLine text={install} />)}
            </div>
          ))}
        {/* 设了路径但服务端没用上（不存在、不能运行、不支持的包装）：说一声，不然以为在用自己的 */}
        {enabled && customPath && info && !info.customPath && <span className="small warn-line">{t('set2.customPathUnused')}</span>}
        {enabled && info && (info.health === 'logged-out' || info.health === 'error') && info.healthDetail && <span className="small warn-line">{noNode ? t('err.no-node') : info.healthDetail.slice(0, 300)}</span>}
        {/* 装的命令行版本不认 ACP：照旧以纯文本运行。没读到说明、握手失败（不是版本的问题）：只说暂时用纯文本 */}
        {enabled && info?.path && info.acp?.mode === 'text' && <span className="small acp-text-mode">{t('acp.textMode')}</span>}
        {enabled && info?.path && info.acp?.mode === 'broken' && <span className="small acp-text-mode">{t('acp.brokenMode')}</span>}
        {enabled && info?.health === 'logged-out' && id === 'ag' && <span className="small">{t('settings.login.ag')}</span>}
        {/* 原生 Linux 上的 Codex 没有 bubblewrap：给出安装命令 */}
        {enabled && id === 'cx' && info?.bwrapInstall && (
          <div className="wsl-copy-signin"><span className="small warn-line">{t('settings.bwrap.missingLocal')}</span><CopyLine text={info.bwrapInstall} /></div>
        )}
        {/* Claude Code 的登录方式：长期令牌还是普通登录；不管用哪个引擎都能用令牌 */}
        {enabled && isCc && info?.path && (
          <div className="cct-wrap" data-setting-id="agents.cc-signin"><ClaudeSignIn auth={info.claudeAuth} rejected={tokenRejected} onOpen={() => setTokenGuide(true)} platform={platform} /></div>
        )}
        {loginable && login && <LoginBox agent={id} path={info!.path!} />}
        {enabled && isCc && info?.path && info.health === 'logged-out' && <ClaudeTokenHint auth={info.claudeAuth} onOpen={() => setTokenGuide(true)} />}
        {isCc && <ClaudeTokenGuide open={tokenGuide} onClose={() => setTokenGuide(false)} auth={info?.claudeAuth} platform={platform} rejected={tokenRejected} />}
        {enabled && showPath && <CustomPathBox agent={id} name={name} value={customPath ?? ''} platform={platform} onDone={() => setPathOpen(false)} />}
        {/* 发行版里的那一份放在最后：上面的登录、令牌、路径说的都是本机（Windows）的这一份 */}
        {enabled && wsl && isWslId(id) && <WslCopies id={id} name={name} wsl={wsl} main={info?.path} />}
      </div>
      <div className="agent-row-actions">
        {loginable && (needsLogin || login) && <button type="button" className="btn sm ghost" aria-expanded={login} onClick={() => setLogin(!login)}>{t('settings.signIn')}</button>}
        {enabled && (info?.path && !noNode
          ? <button type="button" className="btn sm" disabled={testing} onClick={onTest}>{testing ? t('settings.testing') : t('settings.test')}</button>
          : <button type="button" className="btn sm" onClick={() => api.detect().catch(() => {})}>{t('settings.redetect')}</button>)}
        <Switch checked={enabled} label={t('settings.enableAgent', { agent: name })} onChange={onToggle} />
        <AgentMoreMenu path={info?.path} onRemove={onRemove} onSignIn={loginable && !needsLogin ? () => setLogin(true) : undefined}
          onCustomPath={enabled && !showPath ? () => setPathOpen(true) : undefined} />
      </div>
    </div>
  );
}

// ---------- 用户自己添加的 ACP agent ----------

/** ⋯ 菜单：编辑、复制命令、删除（命令本身就是路径，没有“自定义路径”） */
function UserMoreMenu({ cmd, onEdit, onRemove }: { cmd: string; onEdit: () => void; onRemove: () => void }) {
  const { t } = useT();
  const [open, setOpen] = useState(false);
  return (
    <span className="pop-anchor">
      <button type="button" className="icon-btn" aria-label={t('task.more')} title={t('task.more')} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon name="more" size={16} />
      </button>
      <Popover menu label={t('task.more')} open={open} onClose={() => setOpen(false)} anchor="bottom-right" className="menu-pop">
        <button type="button" role="menuitem" tabIndex={-1} className="menu-row" onClick={() => { setOpen(false); onEdit(); }}>
          <Icon name="edit" size={16} /><span className="label">{t('acp.row.edit')}</span>
        </button>
        <button type="button" role="menuitem" tabIndex={-1} className="menu-row" onClick={() => { copyText(cmd); setOpen(false); }}>
          <Icon name="copy" size={16} /><span className="label">{t('acp.row.copyCmd')}</span>
        </button>
        <div className="menu-sep" />
        <button type="button" role="menuitem" tabIndex={-1} className="menu-row danger" onClick={() => { setOpen(false); onRemove(); }}>
          <Icon name="trash" size={16} /><span className="label">{t('acp.remove')}</span>
        </button>
      </Popover>
    </span>
  );
}

/**
 * 用户 ACP agent 的登录：列出它上次检查时报的登录方式。
 * agent = 它自己打开登录页（只在用户点按钮时调用）；terminal = 先把命令给用户看，再在终端里打开
 */
function AcpLoginBox({ agent, name, methods, hasEnv, mac }: { agent: AgentId; name: string; methods?: AcpAuthMethodInfo[]; hasEnv: boolean; mac: boolean }) {
  const { t } = useT();
  const [err, setErr] = useState('');
  const [waiting, setWaiting] = useState('');
  const fail = (e: unknown) => setErr(customErrText(t, e instanceof ApiError ? e.message : String(e)));
  const signIn = (m: AcpAuthMethodInfo) => {
    setErr(''); setWaiting(m.id);
    acpApi.authenticate(agent, m.id).catch(fail).finally(() => setWaiting(''));
  };
  const openTerm = (m: AcpAuthMethodInfo) => { setErr(''); api.openLogin(agent, m.id).catch(fail); };
  return (
    <div className="login-box">
      {!methods ? <span className="small muted">{t('acp.login.untested')}</span>
        : !methods.length ? <span className="small muted">{t('acp.login.none')}</span> : (
          <div className="acp-methods">
            {sortMethods(methods).map((m) => m.type === 'agent' ? (
              <div key={m.id} className="acp-method">
                <div className="acp-method-head">
                  <button type="button" className="btn sm primary" disabled={!!waiting} onClick={() => signIn(m)}>{t('acp.login.agent', { method: m.name })}</button>
                  <span className="small muted">{waiting === m.id ? t('acp.login.waiting', { agent: name }) : t('acp.login.agentHint', { agent: name })}</span>
                </div>
                {m.description && <span className="small faint-text">{m.description}</span>}
              </div>
            ) : (
              <div key={m.id} className="acp-method">
                <span className="small muted">{m.name}{m.description ? ` · ${m.description}` : ''}</span>
                <span className="small">{t('acp.login.terminalHint')}</span>
                {/* 规范要求：打开终端之前先给用户看要运行的命令 */}
                {m.command && <CopyLine text={m.command} />}
                {!!m.envNames?.length && <span className="small faint-text">{t('acp.login.envNames', { names: m.envNames.join(', ') })}</span>}
                {mac && (hasEnv || !!m.envNames?.length) && <span className="small warn-line">{t('acp.login.macEnv')}</span>}
                <div className="acp-method-head">
                  <button type="button" className="btn sm" onClick={() => openTerm(m)}><Icon name="terminal" size={13} />{t('acp.login.terminal')}</button>
                </div>
              </div>
            ))}
          </div>
        )}
      {err && <span className="small err-text">{err}</span>}
    </div>
  );
}

function UserAgentRow({ id, info, enabled, testing, onTest, onToggle, onRemove, onEdit, platform }: {
  id: AgentId;
  info?: AgentInfo;
  enabled: boolean;
  testing: boolean;
  platform: AppState['platform'];
  onTest: () => void;
  onToggle: (on: boolean) => void;
  onRemove: () => void;
  onEdit: (a: CustomAgent) => void;
}) {
  const { t, lang } = useT();
  const def = userAgentOf(id);
  const [login, setLogin] = useState(false);
  const rel = useRel();
  const name = def?.name ?? info?.name ?? id;
  const cmd = def ? commandLine(def.command, def.args) : '';
  const needsLogin = enabled && info?.health === 'logged-out';
  useEffect(() => { if (info?.health === 'logged-out') setLogin(true); }, [info?.health]);
  const fmtTime = (ms?: number) => (ms ? new Date(ms).toLocaleString(lang === 'zh' ? 'zh-CN' : 'en-US') : '');
  // agent 自己报的名字和版本（上次检查时）
  const reported = [info?.acp?.agent, info?.acp?.version].filter(Boolean).join(' ');
  return (
    <div className={`set-row agent-row-set${enabled ? '' : ' off'}`} data-setting-id={agentRowId(id)}>
      <AgentIcon agent={id} size={34} />
      <div className="grow col agent-row-main">
        <div className="row agent-row-title">
          <b>{name}</b>
          {/* agent 自己报的名字、版本只放在提示里，行里不再多一段字 */}
          <span className="acp-tag" title={[t('acp.row.tagHint'), reported].filter(Boolean).join(' · ')}>{t('acp.row.tag')}</span>
          {enabled && info && (
            <span className="agent-status" title={info.checkedAt ? t('settings.checkedAt', { t: fmtTime(info.checkedAt) }) : undefined}>
              <span className={`dot ${info.busy ? 'busy' : info.health}`} />{info.busy ? t('health.busy') : t(`health.${info.health}`)}
            </span>
          )}
          {enabled && info?.checkedAt && !info.busy && (
            <span className="agent-checked" title={t('settings.checkedAt', { t: fmtTime(info.checkedAt) })}>· {t('settings.checkedAgo', { t: rel(info.checkedAt) })}</span>
          )}
          {!enabled && <span className="small muted">{t('settings.agentOff')}</span>}
        </div>
        {def?.notes && <span className="small ellipsis acp-notes-line" title={def.notes}>{def.notes}</span>}
        {enabled && (info?.path
          ? <span className="small muted ellipsis agent-meta" title={info.path}>{cmd} · {t('env.local')}{def?.env?.length ? ` · ${plural(t('acp.row.envCount', { n: def.env.length }), def.env.length)}` : ''}</span>
          : (
            <span className="small warn-line">
              {t('acp.err.not-found')} · <code className="mono">{def?.command}</code>{' '}
              {def && <button type="button" className="small link-btn" onClick={() => onEdit(def)}>{t('acp.row.edit')}</button>}
            </span>
          ))}
        {enabled && info && (info.health === 'logged-out' || info.health === 'error') && info.healthDetail && <span className="small warn-line">{healthDetailText(t, info.healthDetail).slice(0, 300)}</span>}
        {enabled && info?.path && login && <AcpLoginBox agent={id} name={name} methods={info.auth?.methods} hasEnv={!!def?.env?.length} mac={platform === 'mac'} />}
      </div>
      <div className="agent-row-actions">
        {enabled && info?.path && (needsLogin || login) && <button type="button" className="btn sm ghost" aria-expanded={login} onClick={() => setLogin(!login)}>{t('settings.signIn')}</button>}
        {enabled && (info?.path
          ? <button type="button" className="btn sm" disabled={testing} onClick={onTest}>{testing ? t('settings.testing') : t('settings.test')}</button>
          : <button type="button" className="btn sm" onClick={() => api.detect().catch(() => {})}>{t('settings.redetect')}</button>)}
        <Switch checked={enabled} label={t('settings.enableAgent', { agent: name })} onChange={onToggle} />
        {def && <UserMoreMenu cmd={cmd} onEdit={() => onEdit(def)} onRemove={onRemove} />}
      </div>
    </div>
  );
}

/** “添加 agent”：支持列表里还没添加的软件；最下面是“其他 ACP agent…”（填命令接入任何支持 ACP 的 agent） */
function AddAgentMenu({ added, onAdd, onCustom }: { added: AgentId[]; onAdd: (id: AgentId) => void; onCustom: () => void }) {
  const { t } = useT();
  const [open, setOpen] = useState(false);
  const [found, setFound] = useState<Record<string, { path: string | null }> | null>(null);
  useEffect(() => {
    if (!open) return;
    api.agentCatalog().then((list) => setFound(Object.fromEntries(list.map((x) => [x.id, x])))).catch(() => setFound({}));
  }, [open]);
  const rest = CATALOG.filter((e) => !added.includes(e.id));
  return (
    <span className="pop-anchor" data-setting-id="agents.custom">
      <button type="button" className="btn sm" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon name="plus" size={13} />{t('settings.addAgent')}<Icon name="chevronDown" size={12} />
      </button>
      <Popover menu label={t('settings.addAgent')} open={open} onClose={() => setOpen(false)} anchor="bottom-right" className="menu-pop add-agent-pop">
        {rest.length > 0 && <div className="pop-title">{t('settings.supported')}</div>}
        {rest.map((e) => {
          const f = found?.[e.id];
          const p = f?.path;
          return (
            <button key={e.id} type="button" role="menuitem" tabIndex={-1} className="menu-row two add-agent-item" data-label={e.name} onClick={() => { onAdd(e.id); setOpen(false); }}>
              <AgentIcon agent={e.id} size={26} />
              <span className="label col">
                <span className="mi-title">{e.name} <span className="muted small">· {e.maker}</span></span>
                <span className={`mi-hint${p ? ' ok' : ''}`}>{found === null ? '…' : p ? t('settings.foundHere') : t('settings.notInstalled')}</span>
              </span>
              <Icon name="plus" size={14} className="muted" />
            </button>
          );
        })}
        {rest.length > 0 && <div className="menu-sep" />}
        <button type="button" role="menuitem" tabIndex={-1} className="menu-row two add-agent-item" data-label={t('acp.add')} onClick={() => { setOpen(false); onCustom(); }}>
          <span className="badge custom add-acp-icon" aria-hidden="true"><Icon name="plus" size={14} /></span>
          <span className="label col">
            <span className="mi-title">{t('acp.add')}</span>
            <span className="mi-hint">{t('acp.addHint')}</span>
          </span>
        </button>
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
  const remove = async (id: AgentId) => {
    // 用户的 ACP agent 是真的删掉（命令、存的环境变量都没了，不能从“添加”里加回来）：确认时说清楚
    const question = isUserAgentId(id) ? t('acp.removeConfirm', { name: entryOf(id)?.name ?? id }) : t('settings.removeAgentConfirm', { agent: entryOf(id)?.name ?? id });
    if (!(await ask(question))) return;
    // 用户的 ACP agent：删掉定义（名字留着给旧消息用）；支持列表里的只是从列表里去掉
    if (isUserAgentId(id)) acpApi.remove(id).catch((e) => tell(customErrText(t, e instanceof ApiError ? e.message : String(e))));
    else api.settings({ agents: added.filter((x) => x !== id) }).catch(() => {});
  };
  const add = (id: AgentId) => api.settings({ agents: [...added, id] }).catch(() => {});
  // WSL 开着（Windows 上、AGA 在 WSL 里）：各发行版里的那一份也列出来
  const wsl = useWslCopies(s.wslAgents !== false && (state.platform === 'windows' || state.platform === 'wsl'), t);
  // 添加 / 修改 ACP agent 的对话框：null = 关着，'new' = 新建
  const [dialog, setDialog] = useState<CustomAgent | 'new' | null>(null);
  return (
    <section className="set-section">
      <div className="row nowrap agents-head" data-setting-id="agents.add">
        <p className="muted grow">{t('settings.agentsIntro')}</p>
        <AddAgentMenu added={added} onAdd={add} onCustom={() => setDialog('new')} />
      </div>
      {added.length ? (
        <div className="set-card agents-card">
          {added.map((id) => isUserAgentId(id) ? (
            <UserAgentRow key={id} id={id} info={state.agents.find((a) => a.id === id)} enabled={!disabled.has(id)} testing={id in testing} platform={state.platform}
              onTest={() => test(id)} onToggle={(on) => toggle(id, on)} onRemove={() => remove(id)} onEdit={(a) => setDialog(a)} />
          ) : (
            <AgentRow key={id} id={id} info={state.agents.find((a) => a.id === id)} enabled={!disabled.has(id)} testing={id in testing} customPath={s.agentPaths?.[id]} platform={state.platform}
              onTest={() => test(id)} onToggle={(on) => toggle(id, on)} onRemove={() => remove(id)} wsl={wsl} />
          ))}
        </div>
      ) : <div className="set-card empty-card muted small">{t('settings.noAgents')}</div>}
      {/* 有发行版里的那一份时说一句：WSL 里的项目用它们，登录分开 */}
      {wsl.list?.some((d) => d.at && Object.keys(d.agents).length) && <p className="muted small">{t('settings.wslCopy.note')}</p>}
      <p className="muted small">{t('settings.testHint')}</p>
      <CustomAgentDialog open={dialog !== null} edit={dialog === 'new' ? null : dialog} onClose={() => setDialog(null)} />
    </section>
  );
}
