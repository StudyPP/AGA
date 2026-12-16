// Claude Code 长期令牌：设置里的“登录方式”一行、掉线时的提示链接、旧变量的提示、说明对话框。
// 令牌由用户自己设成 CLAUDE_CODE_OAUTH_TOKEN，Claude Code 自己读；AGA 不要、不读、不存，这里只拿到变量在不在（claudeAuth）。
import { useEffect, useId, useState } from 'react';
import type { AgentInfo, AppState } from '../../shared/types.ts';
import { api, ApiError } from './api.ts';
import { embed } from './embed.ts';
import { errorText, useT } from './i18n.ts';
import { Icon, Modal, copyText } from './ui.tsx';
import './cctoken.css';

export const TOKEN_VAR = 'CLAUDE_CODE_OAUTH_TOKEN';
/** Mac：让从程序坞、访达打开的程序也看到这个变量（用户自己在终端里运行，行里没有令牌） */
const LAUNCHCTL_LINE = `launchctl setenv ${TOKEN_VAR} "$${TOKEN_VAR}"`;

type Auth = AgentInfo['claudeAuth'];
type Source = NonNullable<Auth>['source'];

const SRC_KEY: Record<Source, string> = { 'env-token': 'cctoken.src.env', login: 'cctoken.src.login' };
type Platform = AppState['platform'];

/**
 * 嵌在 VS Code 插件里时，AGA 的服务从 VS Code 继承环境变量：重启 AGA 没用，要完全退出 VS Code（关掉所有窗口）再打开。
 * 这些说重启的文案各有一条 .vscode 的版本
 */
const restartKey = (key: string) => (embed ? `${key}.vscode` : key);

/** 令牌只设在 shell 配置文件里、AGA（从程序坞 / 应用菜单打开）看不到：说怎么让 AGA 看到 */
function ProfileOnlyNote({ auth, platform, onOpen }: { auth: Auth; platform?: Platform; onOpen?: () => void }) {
  const { t } = useT();
  if (!auth?.profileOnly) return null;
  return (
    <span className="small warn-line">
      {t(platform === 'mac' ? 'cctoken.profileOnly.mac' : 'cctoken.profileOnly.linux')}
      {onOpen && <>{' '}<button type="button" className="small link-btn" onClick={onOpen}>{t('cctoken.oldVarLink')}</button></>}
    </span>
  );
}

/** 旧版 AGA 用的 AGA_CLAUDE_CODE_OAUTH_TOKEN 还在：说 AGA 不再用它、怎么换成 CLAUDE_CODE_OAUTH_TOKEN */
function OldVarNote({ auth, onOpen }: { auth: Auth; onOpen?: () => void }) {
  const { t } = useT();
  if (!auth?.oldAgaVar) return null;
  // 新变量已经设了（包括只设在配置文件里的：那种情况 ProfileOnlyNote 另外说怎么让 AGA 看到）
  const done = auth.source === 'env-token' || !!auth.profileOnly;
  return (
    <span className="small warn-line">
      {t(done ? 'cctoken.oldVarDone' : restartKey('cctoken.oldVar'))}
      {onOpen && !done && <>{' '}<button type="button" className="small link-btn" onClick={onOpen}>{t('cctoken.oldVarLink')}</button></>}
    </span>
  );
}

/** 卡片里的“登录方式”一行：现在用哪种、被 API 变量盖过时的警告、打开说明的按钮 */
export function ClaudeSignIn({ auth, rejected, onOpen, platform }: { auth: Auth; rejected?: boolean; onOpen: () => void; platform?: Platform }) {
  const { t } = useT();
  const src = auth?.source ?? 'login';
  // 令牌被拒（未登录）时不打勾
  const ok = src !== 'login' && !rejected;
  return (
    <div className="cct-row">
      <div className="cct-line small">
        <span className="muted">{t('cctoken.label')}</span>
        <span className={ok ? 'cct-on' : 'muted'}>
          {ok && <Icon name="check" size={12} />}{t(SRC_KEY[src])}
        </span>
        <button type="button" className="small link-btn" onClick={onOpen}>{src === 'login' ? t('cctoken.use') : t('cctoken.manage')}</button>
      </div>
      {auth?.overriddenBy && <span className="small warn-line">{t('cctoken.overridden', { name: auth.overriddenBy })}</span>}
      <ProfileOnlyNote auth={auth} platform={platform} onOpen={onOpen} />
      <OldVarNote auth={auth} onOpen={onOpen} />
    </div>
  );
}

/** 未登录时登录按钮下面的一行：总是掉线？改用长期令牌。已经在用令牌时：令牌被拒，生成新的；有 API 变量时：被拒的是它 */
export function ClaudeTokenHint({ auth, onOpen }: { auth: Auth; onOpen: () => void }) {
  const { t } = useT();
  if (auth?.overriddenBy) return <span className="small warn-line cct-hint">{t('cctoken.overrideRejected', { name: auth.overriddenBy })}</span>;
  // 令牌设在配置文件里、AGA 看不到：上面“登录方式”一行已经说了怎么让 AGA 看到它，这里不再劝用户改用令牌
  if (auth?.profileOnly) return null;
  if (auth && auth.source !== 'login') {
    return (
      <span className="small warn-line cct-hint">
        {t('cctoken.rejected')}{' '}
        <button type="button" className="small link-btn" onClick={onOpen}>{t('cctoken.rejectedLink')}</button>
      </span>
    );
  }
  return (
    <span className="small muted cct-hint">
      {t('cctoken.keepsSigningOut')}{' '}
      <button type="button" className="small link-btn" onClick={onOpen}>{t('cctoken.useLink')}</button>
    </span>
  );
}

/** 复制按钮：只复制给定的文字（变量名、不含令牌的那一行） */
function CopyBtn({ text, label }: { text: string; label: string }) {
  const { t } = useT();
  const [done, setDone] = useState(false);
  return (
    <button type="button" className="btn sm" title={label} onClick={() => { copyText(text); setDone(true); setTimeout(() => setDone(false), 1500); }}>
      <Icon name={done ? 'check' : 'copy'} size={13} />{done ? t('cctoken.copied') : label}
    </button>
  );
}

/** 说明对话框：先是醒目的注意事项，再是步骤和“停止使用”（正在用令牌时“停止使用”在前） */
export function ClaudeTokenGuide({ open, onClose, auth, platform, rejected }: { open: boolean; onClose: () => void; auth: Auth; platform: Platform; rejected?: boolean }) {
  const { t } = useT();
  // AGA 在 WSL 里、用的是 Windows 版 claude.exe：它拿的是 Windows 的用户变量，步骤按 Windows 的来
  const wslWin = platform === 'wsl' && !!auth?.windowsSide;
  const win = platform === 'windows' || wslWin;
  const mac = platform === 'mac';
  const src = auth?.source ?? 'login';
  const active = src !== 'login';
  const uid = useId();
  const [err, setErr] = useState('');
  const [created, setCreated] = useState(false);
  useEffect(() => { if (!open) { setErr(''); setCreated(false); } }, [open]);
  // 打不开终端 / 环境变量窗口时说怎么自己打开（通用的 terminal-failed 说“复制下面的命令”，这里没有命令）
  const fail = (e: unknown) => {
    const code = e instanceof ApiError ? e.message : String(e);
    setErr(code === 'terminal-failed' ? t('cctoken.err.terminal') : code === 'open-failed' ? t('cctoken.err.env') : errorText(t, code));
  };
  const create = () => {
    setErr('');
    api.claudeSetupToken().then(() => setCreated(true)).catch(fail);
  };
  const openEnv = () => {
    setErr('');
    api.openUserEnvVars().catch(fail);
  };
  const envBtn = (
    <button type="button" className="btn sm" onClick={openEnv}><Icon name="external" size={13} />{t('cctoken.openEnv')}</button>
  );

  const steps = (
    <ol className="cct-steps small">
      <li>
        <span>{t('cctoken.step1')}</span>
        <span className="cct-acts">
          <button type="button" className={`btn sm${active ? '' : ' primary'}`} onClick={create}><Icon name="terminal" size={13} />{t('cctoken.create')}</button>
          {created && <span className="faint-text">{t('cctoken.created')}</span>}
        </span>
      </li>
      {win ? (
        <>
          <li>
            <span>{t('cctoken.win.2')}</span>
            <span className="cct-acts">
              {envBtn}
              <span className="faint-text">{t('cctoken.varName')}</span>
              <code className="cct-code">{TOKEN_VAR}</code>
              <CopyBtn text={TOKEN_VAR} label={t('cctoken.copyName')} />
            </span>
          </li>
          <li>{t('cctoken.win.3')}</li>
          <li>
            <span>{t(restartKey('cctoken.win.4'))}</span>
            {wslWin && <span className="faint-text">{t('cctoken.wsl.note')}</span>}
          </li>
        </>
      ) : (
        <>
          <li>
            <span>{t('cctoken.unix.2', { name: TOKEN_VAR })}</span>
            <span className="cct-acts">
              <code className="cct-code">export {TOKEN_VAR}=…</code>
              <CopyBtn text={`export ${TOKEN_VAR}=`} label={t('cctoken.copyLine')} />
            </span>
          </li>
          {mac && (
            <li>
              <span>{t('cctoken.mac.3')}</span>
              <span className="cct-acts">
                <code className="cct-code">{LAUNCHCTL_LINE}</code>
                <CopyBtn text={LAUNCHCTL_LINE} label={t('cctoken.copyLine')} />
              </span>
            </li>
          )}
          <li>
            <span>{t(restartKey('cctoken.unix.3'))}</span>
            {!embed && (platform === 'linux' || platform === 'other') && <span className="faint-text">{t('cctoken.linux.note')}</span>}
          </li>
        </>
      )}
    </ol>
  );

  // 怎么停用：删掉变量（Mac 上还要 launchctl unsetenv），再重启 AGA
  const stop = (
    <section className="cct-sec">
      <b className="small">{t('cctoken.stopTitle')}</b>
      <span className="small">{t(restartKey(win ? 'cctoken.stop.win' : mac ? 'cctoken.stop.mac' : 'cctoken.stop.unix'), { name: TOKEN_VAR })}</span>
      {win && <span className="cct-acts">{envBtn}</span>}
      <span className="small faint-text">{t('cctoken.stop.note')}</span>
    </section>
  );

  return (
    <Modal open={open} onClose={onClose} title={t('cctoken.title')} describedBy={`${uid}-intro`}>
      <div className="cct-guide">
        <p id={`${uid}-intro`} className="small muted">{t('cctoken.intro')}</p>
        <div className="cct-now small">
          <span className="muted">{t('cctoken.now')}</span>
          <span className={active && !rejected ? 'cct-on' : undefined}>{active && !rejected && <Icon name="check" size={12} />}{t(SRC_KEY[src])}</span>
        </div>
        {active && rejected && !auth?.overriddenBy && <span className="small warn-line">{t('cctoken.rejected')}</span>}
        {auth?.overriddenBy && <span className="small warn-line">{t('cctoken.overridden', { name: auth.overriddenBy })}</span>}
        <ProfileOnlyNote auth={auth} platform={platform} />
        <OldVarNote auth={auth} />

        <div className="cct-warn" role="note" aria-labelledby={`${uid}-warn`}>
          <div id={`${uid}-warn`} className="cct-warn-title"><Icon name="alert" size={14} />{t('cctoken.warnTitle')}</div>
          <ul>
            <li><b>{t('cctoken.warn.power')}</b></li>
            <li><b>{t('cctoken.warn.global')}</b></li>
            <li>{t('cctoken.warn.once')}</li>
            <li>{t('cctoken.warn.own')}</li>
            <li>{t('cctoken.warn.limits')}</li>
          </ul>
        </div>

        {active && stop}

        {active
          ? <details className="cct-sec cct-more" open={rejected || undefined}><summary className="small"><Icon name="chevronRight" size={12} className="cct-chev" />{t('cctoken.renew')}</summary>{steps}</details>
          : <section className="cct-sec"><b className="small">{t('cctoken.steps')}</b>{steps}</section>}
        {!active && stop}

        {err && <span className="small err-text">{err}</span>}
        <span className="small faint-text">{t(platform === 'wsl' ? 'cctoken.scope.wsl' : 'cctoken.scope')}</span>
        <div className="row-btns modal-foot">
          <span className="spacer" />
          <button type="button" className="btn" onClick={onClose}>{t('cctoken.close')}</button>
        </div>
      </div>
    </Modal>
  );
}
