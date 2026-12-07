// 添加 / 修改 SSH 连接：名字、主机、端口、私钥，可以先测试连接（显示远程找到的 agent）。
import { useEffect, useState } from 'react';
import type { SshConnection, SshHostInfo } from '../../shared/types.ts';
import { AGENT_IDS, isBuiltinAgent, type AgentId } from '../../shared/types.ts';
import { api, ApiError } from './api.ts';
import { errorText, useT } from './i18n.ts';
import { AgentIcon, Icon, Modal, agentName } from './ui.tsx';

export function SshDialog({ open, onClose, edit, onSaved }: {
  open: boolean;
  onClose: () => void;
  /** 修改已有的连接；不给时新建 */
  edit?: SshConnection | null;
  onSaved?: (c: SshConnection) => void;
}) {
  const { t } = useT();
  const [name, setName] = useState('');
  const [host, setHost] = useState('');
  const [port, setPort] = useState('');
  const [key, setKey] = useState('');
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<SshHostInfo | { error: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  useEffect(() => {
    if (!open) return;
    setName(edit?.name ?? ''); setHost(edit?.host ?? ''); setPort(edit?.port ? String(edit.port) : ''); setKey(edit?.key ?? '');
    setResult(null); setErr('');
  }, [open, edit]);

  const input = () => ({ name: name.trim(), host: host.trim(), ...(port.trim() ? { port: Number(port.trim()) } : {}), ...(key.trim() ? { key: key.trim() } : {}) });
  const msg = (e: unknown) => errorText(t, e instanceof ApiError ? e.message : String(e));

  const test = async () => {
    setTesting(true); setResult(null); setErr('');
    try { setResult(await api.sshTest(input())); } catch (e) { setResult({ error: msg(e) }); } finally { setTesting(false); }
  };
  const save = async () => {
    setBusy(true); setErr('');
    try {
      const c = edit ? await api.sshUpdate(edit.id, input()) : await api.sshAdd(input());
      onSaved?.(c);
      onClose();
    } catch (e) { setErr(msg(e)); } finally { setBusy(false); }
  };

  return (
    <Modal open={open} onClose={onClose} title={t(edit ? 'ssh.editTitle' : 'ssh.title')}>
      <form className="new-project ssh-form" onSubmit={(e) => { e.preventDefault(); if (host.trim()) save(); }}>
        <span className="small muted">{t('ssh.intro')}</span>
        <label className="field">
          <span className="small strong">{t('ssh.name')}</span>
          <input className="input" autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder={t('ssh.namePh')} maxLength={60} />
        </label>
        <label className="field">
          <span className="small strong">{t('ssh.host')}</span>
          <input className="input mono" value={host} onChange={(e) => { setHost(e.target.value); setResult(null); }} placeholder="user@hostname" spellCheck={false} autoCapitalize="off" />
          <span className="small muted">{t('ssh.hostHint')}</span>
        </label>
        <label className="field">
          <span className="small strong">{t('ssh.port')}</span>
          <input className="input mono" value={port} onChange={(e) => { setPort(e.target.value.replace(/[^\d]/g, '').slice(0, 5)); setResult(null); }} placeholder="22" inputMode="numeric" />
          <span className="small muted">{t('ssh.portHint')}</span>
        </label>
        <label className="field">
          <span className="small strong">{t('ssh.key')}</span>
          <input className="input mono" value={key} onChange={(e) => { setKey(e.target.value); setResult(null); }} placeholder="~/.ssh/id_ed25519" spellCheck={false} />
          <span className="small muted">{t('ssh.keyHint')}</span>
        </label>
        <div className="ssh-test">
          <button type="button" className="btn" disabled={!host.trim() || testing} onClick={test}>{testing ? t('ssh.testing') : t('settings.sshTest')}</button>
          {result && 'ok' in result && result.ok && (
            <div className="ssh-result">
              <span className="small"><Icon name="check" size={13} className="ok" /> {t('ssh.connected', { home: result.home ?? '~' })}</span>
              <span className="wsl-distro">
                {/* 内置的三个总是列出；命令行 agent（WorkBuddy 等）找到了才列出 */}
                {[...AGENT_IDS, ...(Object.keys(result.agents ?? {}) as AgentId[]).filter((a) => !isBuiltinAgent(a))].map((a) => (
                  <span key={a} className={`wsl-agent${result.agents?.[a] ? '' : ' off'}`} title={result.agents?.[a] ?? `${agentName(a)} · ${t('err.missing')}`}>
                    <AgentIcon agent={a} size={13} />{agentName(a)}{result.agents?.[a] ? <Icon name="check" size={12} className="ok" /> : <Icon name="x" size={12} />}
                  </span>
                ))}
              </span>
            </div>
          )}
          {result && 'ok' in result && !result.ok && (
            <span className="small err-text" title={result.detail}>{errorText(t, result.error ?? 'ssh-connect')}{result.detail ? ` (${result.detail.split('\n').pop()})` : ''}</span>
          )}
          {result && !('ok' in result) && <span className="small err-text">{result.error}</span>}
        </div>
        {err && <span className="small err-text">{err}</span>}
        <div className="row-btns modal-foot">
          <span className="spacer" />
          <button type="button" className="btn" onClick={onClose}>{t('newProject.cancel')}</button>
          <button type="submit" className="btn primary" disabled={busy || !host.trim()}>{t(edit ? 'ssh.save' : 'ssh.add')}</button>
        </div>
      </form>
    </Modal>
  );
}
