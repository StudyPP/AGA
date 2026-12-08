// Claude Code 长期令牌：设置里的“登录方式”一行、掉线时的提示链接、说明对话框。
// AGA 不向用户要令牌、也不保存：只读用户自己设的环境变量，这里只拿到来源（claudeAuth）。
import { useEffect, useId, useState } from 'react';
import type { AgentInfo, AppState } from '../../shared/types.ts';
import { api, ApiError } from './api.ts';
import { errorText, useT } from './i18n.ts';
import { Icon, Modal, copyText } from './ui.tsx';
import './cctoken.css';

export const AGA_TOKEN_VAR = 'AGA_CLAUDE_CODE_OAUTH_TOKEN';
const ENV_TOKEN_VAR = 'CLAUDE_CODE_OAUTH_TOKEN';

type Auth = AgentInfo['claudeAuth'];
type Source = NonNullable<Auth>['source'];

const SRC_KEY: Record<Source, string> = { 'aga-token': 'cctoken.src.aga', 'env-token': 'cctoken.src.env', login: 'cctoken.src.login' };

/** 卡片里的“登录方式”一行：现在用哪种、被 API 变量盖过时的警告、打开说明的按钮 */
export function ClaudeSignIn({ auth, rejected, onOpen }: { auth: Auth; rejected?: boolean; onOpen: () => void }) {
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
    </div>
  );
}

/** 未登录时登录按钮下面的一行：总是掉线？改用长期令牌。已经在用令牌时：令牌被拒，生成新的；有 API 变量时：被拒的是它 */
export function ClaudeTokenHint({ auth, onOpen }: { auth: Auth; onOpen: () => void }) {
  const { t } = useT();
  if (auth?.overriddenBy) return <span className="small warn-line cct-hint">{t('cctoken.overrideRejected', { name: auth.overriddenBy })}</span>;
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

/** 说明对话框：先是醒目的注意事项，再是步骤；正在用令牌时多一段“停止使用” */
export function ClaudeTokenGuide({ open, onClose, auth, platform, rejected }: { open: boolean; onClose: () => void; auth: Auth; platform: AppState['platform']; rejected?: boolean }) {
  const { t } = useT();
  const win = platform === 'windows';
  const src = auth?.source ?? 'login';
  const active = src !== 'login';
  const varName = src === 'env-token' ? ENV_TOKEN_VAR : AGA_TOKEN_VAR;
  const uid = useId();
  const [err, setErr] = useState('');
  const [created, setCreated] = useState(false);
  // 点过“生成令牌”或“打开环境变量”后，Windows 上定时重新检测，设好变量后这里自己变成“长期令牌”
  const [watch, setWatch] = useState(0);
  useEffect(() => { if (!open) { setErr(''); setCreated(false); setWatch(0); } }, [open]);
  useEffect(() => {
    if (!open || !watch || !win) return;
    const iv = setInterval(() => { api.detect().catch(() => {}); }, 10000);
    const stop = setTimeout(() => clearInterval(iv), 10 * 60 * 1000);
    return () => { clearInterval(iv); clearTimeout(stop); };
  }, [open, watch, win]);
  // 打不开终端 / 环境变量窗口时说怎么自己打开（通用的 terminal-failed 说“复制下面的命令”，这里没有命令）
  const fail = (e: unknown) => {
    const code = e instanceof ApiError ? e.message : String(e);
    setErr(code === 'terminal-failed' ? t('cctoken.err.terminal') : code === 'open-failed' ? t('cctoken.err.env') : errorText(t, code));
  };
  const create = () => {
    setErr('');
    api.claudeSetupToken().then(() => { setCreated(true); setWatch((n) => n + 1); }).catch(fail);
  };
  const openEnv = () => {
    setErr('');
    api.openUserEnvVars().then(() => setWatch((n) => n + 1)).catch(fail);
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
              <code className="cct-code">{AGA_TOKEN_VAR}</code>
              <CopyBtn text={AGA_TOKEN_VAR} label={t('cctoken.copyName')} />
            </span>
          </li>
          <li>{t('cctoken.win.3')}</li>
          <li>{t('cctoken.win.4')}</li>
        </>
      ) : (
        <>
          <li>
            <span>{t('cctoken.unix.2', { name: AGA_TOKEN_VAR })}</span>
            <span className="cct-acts">
              <code className="cct-code">export {AGA_TOKEN_VAR}=…</code>
              <CopyBtn text={`export ${AGA_TOKEN_VAR}=`} label={t('cctoken.copyLine')} />
            </span>
          </li>
          <li>{t('cctoken.unix.3')}</li>
        </>
      )}
    </ol>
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
        {src === 'env-token' && <span className="small muted">{t('cctoken.envGlobal')}</span>}
        {auth?.overriddenBy && <span className="small warn-line">{t('cctoken.overridden', { name: auth.overriddenBy })}</span>}

        <div className="cct-warn" role="note" aria-labelledby={`${uid}-warn`}>
          <div id={`${uid}-warn`} className="cct-warn-title"><Icon name="alert" size={14} />{t('cctoken.warnTitle')}</div>
          <ul>
            <li><b>{t('cctoken.warn.power')}</b></li>
            <li>{t('cctoken.warn.once')}</li>
            <li>{t('cctoken.warn.own')}</li>
            <li>{t('cctoken.warn.env')}</li>
            <li>{t('cctoken.warn.limits')}</li>
          </ul>
        </div>

        {active && (
          <section className="cct-sec">
            <b className="small">{t('cctoken.stopTitle')}</b>
            <span className="small">{t(!win ? 'cctoken.stop.unix' : src === 'env-token' ? 'cctoken.stop.winEnv' : 'cctoken.stop.win', { name: varName })}</span>
            {win && <span className="cct-acts">{envBtn}</span>}
            <span className="small faint-text">{t('cctoken.stop.note')}</span>
          </section>
        )}

        {active
          ? <details className="cct-sec cct-more" open={rejected || undefined}><summary className="small"><Icon name="chevronRight" size={12} className="cct-chev" />{t('cctoken.renew')}</summary>{steps}</details>
          : <section className="cct-sec"><b className="small">{t('cctoken.steps')}</b>{steps}</section>}

        {err && <span className="small err-text">{err}</span>}
        <span className="small faint-text">{t('cctoken.scope')}</span>
        <div className="row-btns modal-foot">
          <span className="spacer" />
          <button type="button" className="btn" onClick={onClose}>{t('cctoken.close')}</button>
        </div>
      </div>
    </Modal>
  );
}
