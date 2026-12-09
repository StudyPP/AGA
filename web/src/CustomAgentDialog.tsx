// 添加 / 修改用户自己的 ACP agent：名字、命令、参数；高级里是环境变量、备注、徽标颜色。可以先“测试连接”。
// 模板只帮忙填表，不下载、不安装任何东西。环境变量存好后看不到值：只显示“已设置”，可以替换或删掉
import { useEffect, useState } from 'react';
import { ACP_TEMPLATES } from '../../shared/acpTemplates.ts';
import { USER_AGENT_COLORS, shortOf, userColorOf } from '../../shared/agents.ts';
import type { AgentId, CustomAgent } from '../../shared/types.ts';
import { acpApi, api, ApiError, type AcpTestResult, type CustomAgentPayload } from './api.ts';
import { NAME_MAX, NOTES_MAX, ENV_MAX, customErrText, envIssues, envPayload, envRowsOf, joinArgs, newEnvRow, testLines, type EnvRow } from './acpForm.ts';
import { useT } from './i18n.ts';
import { Icon, Modal } from './ui.tsx';
import './acp.css';

export function CustomAgentDialog({ open, onClose, edit, onSaved }: {
  open: boolean;
  onClose: () => void;
  /** 修改已有的；不给时新建 */
  edit?: CustomAgent | null;
  onSaved?: (id: AgentId) => void;
}) {
  const { t } = useT();
  const [template, setTemplate] = useState('');
  const [name, setName] = useState('');
  const [command, setCommand] = useState('');
  const [args, setArgs] = useState('');
  const [env, setEnv] = useState<EnvRow[]>([]);
  const [notes, setNotes] = useState('');
  const [color, setColor] = useState('');
  const [adv, setAdv] = useState(false);
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<AcpTestResult | { failed: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  useEffect(() => {
    if (!open) return;
    setTemplate(edit?.template ?? ''); setName(edit?.name ?? ''); setCommand(edit?.command ?? ''); setArgs(joinArgs(edit?.args ?? []));
    setEnv(envRowsOf(edit)); setNotes(edit?.notes ?? ''); setColor(edit?.color ?? '');
    setAdv(!!(edit?.env?.length || edit?.notes || edit?.color));
    setResult(null); setErr(''); setTesting(false); setBusy(false);
  }, [open, edit]);

  const tpl = ACP_TEMPLATES.find((x) => x.id === template);
  const issues = envIssues(t, env);
  const blocked = issues.some((i) => i.level === 'error');
  const canTest = !!command.trim() && !blocked && !testing;
  const canSave = !!name.trim() && !!command.trim() && !blocked && !busy;
  // 表单一改，上次的测试结果就不算了
  const touch = () => { setResult(null); setErr(''); };

  const pickTemplate = (id: string) => {
    setTemplate(id);
    const x = ACP_TEMPLATES.find((y) => y.id === id);
    if (!x) return;
    // 名字空着或还是上一个模板的名字时才换，用户自己写的不动
    if (!name.trim() || ACP_TEMPLATES.some((y) => y.name === name.trim())) setName(x.name);
    setCommand(x.command);
    setArgs(joinArgs(x.args));
    touch();
  };

  const payload = (): CustomAgentPayload => ({
    name: name.trim(), command: command.trim(), args, env: envPayload(env), notes: notes.trim(),
    ...(color ? { color } : edit?.color ? { color: '' } : {}),
    ...(template ? { template } : {}),
  });
  const msg = (e: unknown) => customErrText(t, e instanceof ApiError ? e.message : String(e));

  // 修改时没动命令、参数、环境变量（怎么启动它没变）
  const sameLaunch = () => !!edit && command.trim() === edit.command && args.trim() === joinArgs(edit.args)
    && env.length === (edit.env?.length ?? 0) && env.every((r) => r.stored && !r.replace);
  const test = async () => {
    setTesting(true); setResult(null); setErr('');
    // 没改怎么启动：测试存好的那个（结果记进列表里这一行的连接状态和登录方式）
    const same = sameLaunch();
    try { setResult(await acpApi.test(same ? { id: edit!.id } : { ...(edit ? { id: edit.id } : {}), ...payload() })); }
    catch (e) { setResult({ failed: msg(e) }); }
    finally { setTesting(false); }
  };
  const save = async () => {
    setBusy(true); setErr('');
    try {
      const p = payload();
      if (edit) {
        const relaunch = !sameLaunch();
        await acpApi.update(edit.id, p);
        // 改了怎么启动：服务端清掉了连接状态和登录方式，和新建时一样马上再检查一次
        if (relaunch) api.check(edit.id).catch(() => {});
        onSaved?.(edit.id);
      } else {
        const { id } = await acpApi.create(p);
        // 马上检查一次：列表里这一行就有连接状态和登录方式
        api.check(id).catch(() => {});
        onSaved?.(id);
      }
      onClose();
    } catch (e) { setErr(msg(e)); } finally { setBusy(false); }
  };

  const setRow = (key: number, patch: Partial<EnvRow>) => { setEnv((rows) => rows.map((r) => (r.key === key ? { ...r, ...patch } : r))); touch(); };
  const badgeColor = color || (edit ? edit.color || userColorOf(edit.id) : USER_AGENT_COLORS[0]);
  const lines = result && !('failed' in result) ? testLines(t, result, name.trim() || command.trim()) : null;

  return (
    <Modal open={open} onClose={onClose} title={edit ? t('acp.dialog.editTitle', { name: edit.name }) : t('acp.dialog.title')} className="acp-modal">
      <form className="new-project acp-form" onSubmit={(e) => { e.preventDefault(); if (canSave) save(); }}>
        {/* 表单内容可以滚动；测试结果和按钮固定在下面 */}
        <div className="acp-body">
          {!edit && (
            <label className="field">
              <span className="small strong">{t('acp.f.template')}</span>
              <select className="input" value={template} onChange={(e) => pickTemplate(e.target.value)}>
                <option value="">{t('acp.f.templateNone')}</option>
                {ACP_TEMPLATES.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
              </select>
              <span className="small muted">
                {t('acp.f.templateHint')}
                {tpl && <> · <a href={tpl.homepage} target="_blank" rel="noreferrer">{t('acp.f.templateHome', { name: tpl.name })}</a></>}
              </span>
              {tpl?.unverified && <span className="small faint-text">{t('acp.f.templateUnverified')}</span>}
            </label>
          )}
          <label className="field">
            <span className="small strong">{t('acp.f.name')}</span>
            <span className="acp-name-row">
              <span className="badge custom" aria-hidden="true" style={{ background: badgeColor }}>{shortOf(name || '?')}</span>
              <input className="input" autoFocus={!!edit} value={name} maxLength={NAME_MAX} onChange={(e) => setName(e.target.value)} placeholder="Goose" />
            </span>
          </label>
          <label className="field">
            <span className="small strong">{t('acp.f.command')}</span>
            <input className="input mono" value={command} onChange={(e) => { setCommand(e.target.value.replace(/[\r\n]/g, '')); touch(); }} placeholder="goose" spellCheck={false} autoCapitalize="off" />
            <span className="small muted">{t('acp.f.commandHint')}</span>
          </label>
          <label className="field">
            <span className="small strong">{t('acp.f.args')}</span>
            <input className="input mono" value={args} onChange={(e) => { setArgs(e.target.value); touch(); }} placeholder="acp" spellCheck={false} autoCapitalize="off" />
            <span className="small muted">{t('acp.f.argsHint')}</span>
          </label>

          <details className="acp-adv" open={adv} onToggle={(e) => setAdv((e.currentTarget as HTMLDetailsElement).open)}>
            <summary className="small"><Icon name="chevronRight" size={12} className="acp-chev" />{t('acp.f.advanced')}</summary>
            <div className="acp-adv-body">
              <div className="field">
                <span className="small strong">{t('acp.f.env')}</span>
                {env.map((r) => {
                  const issue = issues.find((i) => i.key === r.key);
                  return (
                    <div key={r.key} className="acp-env">
                      <div className="acp-env-row">
                        {r.stored
                          ? <code className="acp-env-name mono small" title={r.name}>{r.name}</code>
                          : <input className="input mono acp-env-name" value={r.name} aria-label={t('acp.f.envName')} placeholder={t('acp.f.envName')} spellCheck={false} autoCapitalize="off"
                              onChange={(e) => setRow(r.key, { name: e.target.value.replace(/\s/g, '') })} />}
                        {r.stored && !r.replace ? (
                          <span className="acp-env-set">
                            <span className="acp-set-badge small"><Icon name="check" size={12} />{t('acp.f.envSet')}</span>
                            <button type="button" className="link-btn" onClick={() => setRow(r.key, { replace: true, value: '' })}>{t('acp.f.envReplace')}</button>
                          </span>
                        ) : (
                          <input className="input mono grow" type="password" autoComplete="off" value={r.value} aria-label={t('acp.f.envValue')} placeholder={t('acp.f.envValue')}
                            onChange={(e) => setRow(r.key, { value: e.target.value })} />
                        )}
                        {r.stored && r.replace && (
                          <button type="button" className="link-btn muted" onClick={() => setRow(r.key, { replace: false, value: '' })}>{t('acp.f.envKeep')}</button>
                        )}
                        <button type="button" className="icon-btn sm" aria-label={t('acp.f.envRemove')} title={t('acp.f.envRemove')}
                          onClick={() => { setEnv((rows) => rows.filter((x) => x.key !== r.key)); touch(); }}>
                          <Icon name="x" size={13} />
                        </button>
                      </div>
                      {issue && <span className={`small ${issue.level === 'error' ? 'err-text' : 'warn-line'}`}>{issue.text}</span>}
                    </div>
                  );
                })}
                {env.length < ENV_MAX && (
                  <button type="button" className="link-btn acp-env-add" onClick={() => { setEnv((rows) => [...rows, newEnvRow()]); touch(); }}>
                    <Icon name="plus" size={12} />{t('acp.f.envAdd')}
                  </button>
                )}
                <span className="small muted">{t('acp.f.envHint')}</span>
              </div>
              <label className="field">
                <span className="small strong">{t('acp.f.notes')}</span>
                <textarea className="input acp-notes" rows={2} value={notes} maxLength={NOTES_MAX} onChange={(e) => setNotes(e.target.value)} />
                <span className="small muted">{t('acp.f.notesHint')}</span>
              </label>
              <div className="field">
                <span className="small strong">{t('acp.f.color')}</span>
                <div className="acp-colors" role="radiogroup" aria-label={t('acp.f.color')}>
                  <button type="button" role="radio" aria-checked={!color} className={`acp-color auto${!color ? ' on' : ''}`} onClick={() => setColor('')}>{t('acp.f.colorAuto')}</button>
                  {USER_AGENT_COLORS.map((c) => (
                    <button key={c} type="button" role="radio" aria-checked={color === c} aria-label={c} className={`acp-color${color === c ? ' on' : ''}`} style={{ background: c }} onClick={() => setColor(c)} />
                  ))}
                </div>
              </div>
            </div>
          </details>
        </div>

        {result && (
          <div className={`acp-result${lines?.ok ? ' ok' : ''}`} role="status">
            {'failed' in result ? <span className="small err-text">{result.failed}</span> : lines && (
              <>
                <span className={`small ${lines.ok ? '' : result.auth === 'required' ? 'warn-line' : 'err-text'} acp-result-head`}>
                  <Icon name={lines.ok ? 'check' : result.auth === 'required' ? 'hand' : 'x'} size={13} className={lines.ok ? 'ok' : undefined} />{lines.head}
                </span>
                {lines.lines.map((l, i) => <span key={i} className="small muted">{l}</span>)}
                {result.auth === 'required' && <span className="small">{t('acp.t.authSaveFirst')}</span>}
              </>
            )}
          </div>
        )}
        {err && <span className="small err-text">{err}</span>}
        <div className="row-btns modal-foot">
          <button type="button" className="btn" disabled={!canTest} onClick={test}>{testing ? t('acp.testing') : t('acp.test')}</button>
          <span className="spacer" />
          <button type="button" className="btn" onClick={onClose}>{t('acp.cancel')}</button>
          <button type="submit" className="btn primary" disabled={!canSave}>{t(edit ? 'acp.save' : 'acp.create')}</button>
        </div>
      </form>
    </Modal>
  );
}
