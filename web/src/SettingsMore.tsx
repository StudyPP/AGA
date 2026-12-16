// 设置里第二阶段加的部分：通用一行、通知、项目、浏览器、诊断信息、审查清单、默认模型。
// Row 也放在这里，Settings.tsx 和这里共用（避免互相引用）。
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { AgentId, AppState, LinkTarget, ModelChoice, NotifyOn, NotifySound, NotifyWhen, Onboarding } from '../../shared/types.ts';
import { REVIEW_INSTRUCTIONS_MAX, SETTING_PATH_MAX, modelOptionFor } from '../../shared/types.ts';
import { api, useModels } from './api.ts';
import { modelNameFrom } from './modelNames.tsx';
import { prettyModel } from '../../shared/flow.ts';
import { useT } from './i18n.ts';
import { Icon, Switch, copyText, desktop } from './ui.tsx';
import {
  askNotifyPermission, notifyEnabled, notifyOnOf, notifyPermission, notifySoundOf, notifyWhenOf, playSound, testNotification, type NotifyPermission,
} from './notify.ts';
import { embed, notifyInHost } from './embed.ts';
import { hiddenWhenEmbedded } from './settingsIndex.ts';
import { restartPatch } from './onboardingFlow.ts';

/** 一行设置：左边标题和说明，右边控件；id 渲染成 data-setting-id（搜索、深链接用） */
export function Row({ id, title, hint, children, wrap, className }: { id: string; title: ReactNode; hint?: ReactNode; children?: ReactNode; wrap?: boolean; className?: string }) {
  // 嵌在 VS Code 里用不上的行（见 settingsIndex.ts 里的 embed: 'hide'）
  if (embed && hiddenWhenEmbedded(id)) return null;
  return (
    <div className={`set-row${wrap ? ' wrap' : ''}${className ? ` ${className}` : ''}`} data-setting-id={id}>
      <span className="grow col"><span>{title}</span>{hint && <span className="small muted">{hint}</span>}</span>
      {children}
    </div>
  );
}

const isMac = () => navigator.platform.toLowerCase().includes('mac');
// Windows 任务栏只能叠一个小红点，不显示数字（见 electron/main.ts）
const isWin = () => navigator.platform.toLowerCase().startsWith('win');
// Linux 桌面版：角标在支持的程序坞上显示（Ubuntu Dock、KDE）
const isLinuxDesktop = () => desktop?.platform === 'linux';

/** 绝对路径：/…、C:\…、C:/…、\\server\…（和服务端的检查一致） */
export const looksAbsolute = (p: string) => /^(\/|[a-zA-Z]:[\\/]|\\\\[^\\])/.test(p);

/** 短暂显示“已保存”之类的提示 */
function useFlash(ms = 1600): [boolean, () => void] {
  const [on, setOn] = useState(false);
  const timer = useRef<number>();
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return [on, () => { setOn(true); window.clearTimeout(timer.current); timer.current = window.setTimeout(() => setOn(false), ms); }];
}

/** 路径输入框：回车或离开时保存；外面的值变了且没在编辑时跟着变 */
export function PathInput({ value, onSave, placeholder, label, invalid }: {
  value: string; onSave: (v: string) => void; placeholder?: string; label: string; invalid?: (v: string) => boolean;
}) {
  const [v, setV] = useState(value);
  const editing = useRef(false);
  useEffect(() => { if (!editing.current) setV(value); }, [value]);
  const bad = !!v.trim() && !!invalid?.(v.trim());
  const commit = () => { editing.current = false; if (v.trim() !== value && !bad) onSave(v.trim()); };
  return (
    <input className={`input mono grow set-path-input${bad ? ' bad' : ''}`} value={v} placeholder={placeholder} aria-label={label} aria-invalid={bad || undefined}
      spellCheck={false} maxLength={SETTING_PATH_MAX}
      onChange={(e) => { editing.current = true; setV(e.target.value); }}
      onBlur={commit}
      onKeyDown={(e) => {
        // 只失焦，由 onBlur 保存：两边都 commit 会存两次（外面的值还没更新）
        if (e.key === 'Enter') { e.preventDefault(); (e.target as HTMLInputElement).blur(); }
        if (e.key === 'Escape') { editing.current = false; setV(value); }
      }} />
  );
}

// ---------- 通用：重新运行设置向导 ----------

export function RunSetupRow({ onboarding }: { onboarding: Onboarding | undefined }) {
  const { t } = useT();
  const run = () => {
    api.settings({ onboarding: restartPatch(onboarding) }).catch(() => {});
    // 向导在首页；App 和向导都听这个事件
    window.dispatchEvent(new Event('aga:go-home'));
    location.hash = '';
  };
  return (
    <Row id="general.run-setup" title={t('set2.runSetup')} hint={t('set2.runSetupHint')}>
      <button type="button" className="btn sm" onClick={run}>{t('set2.runSetupBtn')}</button>
    </Row>
  );
}

// ---------- 通知 ----------

export function NotificationsPanel({ state }: { state: AppState }) {
  const { t } = useT();
  const s = state.settings;
  const on = notifyOnOf(s);
  const when = notifyWhenOf(s);
  const sound = notifySoundOf(s);
  const badgeKey = isMac() ? 'set2.badgeMac' : isLinuxDesktop() ? 'set2.badgeLinux' : 'set2.badge';
  const [perm, setPerm] = useState<NotifyPermission>(notifyPermission);
  // 从系统设置里改了权限再回来时刷新
  useEffect(() => {
    const f = () => setPerm(notifyPermission());
    window.addEventListener('focus', f);
    return () => window.removeEventListener('focus', f);
  }, []);
  const setMaster = (v: boolean) => {
    // 嵌在 VS Code 里用它自己的通知，不用问系统权限
    if (embed) { api.settings({ notifyHost: v }).catch(() => {}); return; }
    if (v) askNotifyPermission().then(setPerm);
    api.settings({ notify: v }).catch(() => {});
  };
  const toggle = (k: keyof NotifyOn) => api.settings({ notifyOn: { ...on, [k]: !on[k] } }).catch(() => {});
  const master = notifyEnabled(s, !!embed);
  const permCls = perm === 'granted' ? 'ok' : perm === 'denied' ? 'error' : 'untested';
  return (
    <>
      <div className="set-card">
        <Row id="notifications.enabled" title={t(embed ? 'set2.vsc.notify' : 'settings.notify')} hint={t(embed ? 'set2.vsc.notifyHint' : 'set2.notifyHint')}>
          <Switch checked={master} label={t(embed ? 'set2.vsc.notify' : 'settings.notify')} onChange={setMaster} />
        </Row>
        <Row id="notifications.events" title={t('set2.notifyOn')} wrap>
          <div className="chip-set" role="group" aria-label={t('set2.notifyOn')}>
            {(['done', 'question', 'failed'] as const).map((k) => (
              <button key={k} type="button" className="tchip check-chip" aria-pressed={on[k]} disabled={!master} onClick={() => toggle(k)}>
                <span className="cc-box" aria-hidden="true">{on[k] && <Icon name="check" size={11} />}</span>{t(`set2.notifyOn.${k}`)}
              </button>
            ))}
          </div>
        </Row>
        <Row id="notifications.when" title={t('set2.notifyWhen')} hint={t(embed ? 'set2.vsc.notifyWhenHint' : 'set2.notifyWhenHint')}>
          <div className="seg keep" role="group" aria-label={t('set2.notifyWhen')}>
            {(['background', 'always'] as NotifyWhen[]).map((v) => (
              <button key={v} type="button" aria-pressed={when === v} disabled={!master} onClick={() => api.settings({ notifyWhen: v }).catch(() => {})}>{t(embed && v === 'background' ? 'set2.vsc.notifyWhen.background' : `set2.notifyWhen.${v}`)}</button>
            ))}
          </div>
        </Row>
        <Row id="notifications.sound" title={t('set2.sound')} hint={t('set2.soundHint')}>
          <span className="row nowrap set-inline">
            <select className="input set-select" aria-label={t('set2.sound')} value={sound} disabled={!master}
              onChange={(e) => { const v = e.target.value as NotifySound; api.settings({ notifySound: v }).catch(() => {}); playSound(v); }}>
              {(['off', 'soft', 'chime'] as NotifySound[]).map((v) => <option key={v} value={v}>{t(`set2.sound.${v}`)}</option>)}
            </select>
            <button type="button" className="icon-btn" aria-label={t('set2.soundPreview')} title={t('set2.soundPreview')} disabled={sound === 'off'} onClick={() => playSound(sound)}>
              <Icon name="play" size={14} />
            </button>
          </span>
        </Row>
        <Row id="notifications.test" title={t('set2.test')}
          hint={embed ? t('set2.vsc.testHint') : <>
            <span className="perm-line"><span className={`dot ${permCls}`} />{t('set2.permLabel', { s: t(`set2.perm.${perm}`) })}</span>
            {perm === 'denied' && <span className="perm-hint">{t('set2.perm.deniedHint')}</span>}
          </>}>
          <button type="button" className="btn sm" disabled={!embed && perm === 'unsupported'}
            onClick={() => (embed ? notifyInHost({ kind: 'test', title: 'AGA', body: t('set2.testBody') }) : testNotification('AGA', t('set2.testBody'), sound).then(setPerm))}>
            <Icon name="bell" size={13} />{t('set2.testBtn')}
          </button>
        </Row>
      </div>
      {desktop && (
        <div className="set-card">
          <Row id="notifications.badge" title={t(badgeKey)} hint={t(isWin() ? 'set2.badgeHintWin' : isLinuxDesktop() ? 'set2.badgeHintLinux' : 'set2.badgeHint')}>
            <Switch checked={s.dockBadge !== false} label={t(badgeKey)} onChange={(v) => api.settings({ dockBadge: v }).catch(() => {})} />
          </Row>
        </div>
      )}
    </>
  );
}

// ---------- 模型：默认模型和强度 ----------

export function ModelDefaults({ agent, state }: { agent: AgentId; state: AppState }) {
  const { t } = useT();
  const cat = useModels(agent);
  const cur: ModelChoice = state.settings.models[agent] ?? { model: '', effort: '' };
  if (!cat || !cat.models.length) return null;
  const m = cat.models.find((x) => x.id === cur.model);
  // 默认模型时按“默认”实际用的模型（不知道时第一个）的强度列（和模型菜单一样）
  const efforts = modelOptionFor(cat, cur.model)?.efforts ?? [];
  const defName = modelNameFrom(cat, '').name;
  const label = (e: string) => (t(`effort.${e}`) === `effort.${e}` ? e : t(`effort.${e}`));
  const save = (next: ModelChoice) => api.settings({ models: { [agent]: next } }).catch(() => {});
  const pickModel = (id: string) => {
    const effs = modelOptionFor(cat, id)?.efforts ?? [];
    save({ ...cur, model: id, effort: effs.includes(cur.effort) ? cur.effort : '' });
  };
  return (
    <div className="model-defaults">
      <label className="col md-field">
        <span className="small muted">{t('set2.defaultModel')}</span>
        <select className="input" value={cur.model} onChange={(e) => pickModel(e.target.value)}>
          {/* “默认”也写出实际用的模型：“默认 · Opus 5.5” */}
          <option value="">{defName ? `${t('model.default')} · ${defName}` : t('model.default')}</option>
          {/* 选过的旧模型不在列表里时也留着，免得显示成别的 */}
          {/* 账号列表里已经没有的（命令行 agent 读到完整列表时）标上“不可用”，运行时会改用默认模型 */}
          {cur.model && !m && <option value={cur.model}>{cat.complete ? t('model.unavailable', { model: prettyModel(cur.model) }) : modelNameFrom(cat, cur.model).name}</option>}
          {cat.models.map((x) => <option key={x.id} value={x.id}>{x.label}</option>)}
        </select>
      </label>
      {efforts.length > 0 && (
        <label className="col md-field">
          <span className="small muted">{t('set2.defaultEffort')}</span>
          <select className="input" value={efforts.includes(cur.effort) ? cur.effort : ''} onChange={(e) => save({ ...cur, effort: e.target.value })}>
            <option value="">{t('model.default')}</option>
            {efforts.map((e) => <option key={e} value={e}>{label(e)}</option>)}
          </select>
        </label>
      )}
    </div>
  );
}

// ---------- 工作方式：审查清单 ----------

export function ReviewChecklistRow({ value }: { value: string }) {
  const { t } = useT();
  const [v, setV] = useState(value);
  const [saved, flash] = useFlash();
  const [state, setState] = useState<'idle' | 'saving' | 'error'>('idle');
  const dirty = useRef(false);
  const timer = useRef<number>();
  // 别人（另一个窗口）改了且这里没在改时，跟着变
  useEffect(() => { if (!dirty.current) setV(value); }, [value]);
  const save = (text: string) => {
    setState('saving');
    api.settings({ reviewInstructions: text }).then(() => {
      // 保存期间又改了：还算没保存，免得推送回来的旧内容盖掉正在打的字
      if (latest.current === text && timer.current === undefined) dirty.current = false;
      setState('idle'); flash();
    }).catch(() => setState('error'));
  };
  const latest = useRef(v);
  latest.current = v;
  useEffect(() => () => {
    // 离开页面时把还没保存的存掉
    if (timer.current !== undefined) { window.clearTimeout(timer.current); if (dirty.current) api.settings({ reviewInstructions: latest.current }).catch(() => {}); }
  }, []);
  const onChange = (text: string) => {
    const cut = text.slice(0, REVIEW_INSTRUCTIONS_MAX);
    setV(cut);
    dirty.current = true;
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => { timer.current = undefined; save(cut); }, 600);
  };
  return (
    <div className="set-row wrap review-list-row" data-setting-id="workflow.review-instructions">
      <span className="grow col"><span>{t('set2.reviewList')}</span><span className="small muted">{t('set2.reviewListHint')}</span></span>
      <span className={`small save-state${saved || state !== 'idle' ? ' show' : ''}${state === 'error' ? ' err-text' : ''}`} aria-live="polite">
        {state === 'saving' ? t('set2.saving') : state === 'error' ? t('set2.saveFailed') : saved ? <><Icon name="check" size={12} />{t('set2.saved')}</> : ''}
      </span>
      <div className="review-list-box">
        <textarea className="input" rows={4} value={v} maxLength={REVIEW_INSTRUCTIONS_MAX} placeholder={t('set2.reviewListPlaceholder')} aria-label={t('set2.reviewList')}
          onChange={(e) => onChange(e.target.value)} />
        <span className={`small count${v.length >= REVIEW_INSTRUCTIONS_MAX ? ' warn-line' : ' faint-text'}`}>{v.length}/{REVIEW_INSTRUCTIONS_MAX}</span>
      </div>
    </div>
  );
}

// ---------- 项目 ----------

export function ProjectsPanel({ state }: { state: AppState }) {
  const { t } = useT();
  const s = state.settings;
  const dir = s.newProjectDir ?? '';
  const browse = async () => {
    try {
      const p = desktop ? await desktop.pickFolder(dir || undefined) : (await api.pickFolder()).path;
      if (p) api.settings({ newProjectDir: p }).catch(() => {});
    } catch { /* 取消了 */ }
  };
  return (
    <div className="set-card">
      <Row id="projects.new-dir" title={t('set2.newDir')} hint={t('set2.newDirHint')} wrap>
        <div className="path-field">
          <PathInput value={dir} label={t('set2.newDir')} placeholder={t('set2.newDirPlaceholder')} onSave={(v) => api.settings({ newProjectDir: v }).catch(() => {})} />
          <button type="button" className="btn sm" onClick={browse}><Icon name="folderOpen" size={13} />{t('set2.browse')}</button>
          {dir && <button type="button" className="btn sm ghost" onClick={() => api.settings({ newProjectDir: '' }).catch(() => {})}>{t('set2.clear')}</button>}
        </div>
      </Row>
      <Row id="projects.new-git" title={t('set2.newGit')} hint={t('set2.newGitHint')}>
        <Switch checked={s.newProjectGit !== false} label={t('set2.newGit')} onChange={(v) => api.settings({ newProjectGit: v }).catch(() => {})} />
      </Row>
      <Row id="projects.codex-linked" title={t('settings.codexLinked')} hint={t('settings.codexLinkedHint')}>
        <Switch checked={s.codexLinkedProjects ?? true} label={t('settings.codexLinked')} onChange={(v) => api.settings({ codexLinkedProjects: v })} />
      </Row>
    </div>
  );
}

// ---------- 浏览器 ----------

export function BrowserPanel({ state }: { state: AppState }) {
  const { t } = useT();
  const target: LinkTarget = state.settings.linkTarget ?? 'local-panel';
  const [cleared, flash] = useFlash(2000);
  const [busy, setBusy] = useState(false);
  if (!desktop) return <p className="muted small">{t('set2.desktopOnly')}</p>;
  const clear = async () => {
    if (!confirm(t('set2.clearConfirm'))) return;
    setBusy(true);
    try { await desktop?.clearPreviewData?.(); flash(); } catch { /* 旧版本的桌面外壳没有 */ } finally { setBusy(false); }
  };
  return (
    <div className="set-card">
      <Row id="browser.link-target" title={t('set2.linkTarget')} hint={t('set2.linkTargetHint', { key: isMac() ? '⌘' : 'Ctrl' })} wrap>
        <div className="seg" role="group" aria-label={t('set2.linkTarget')}>
          {(['local-panel', 'panel', 'system'] as LinkTarget[]).map((v) => (
            <button key={v} type="button" aria-pressed={target === v} onClick={() => api.settings({ linkTarget: v }).catch(() => {})}>{t(`set2.link.${v}`)}</button>
          ))}
        </div>
      </Row>
      <Row id="browser.clear-data" title={t('set2.clearData')} hint={t('set2.clearDataHint')}>
        {cleared && <span className="small muted save-state show"><Icon name="check" size={12} />{t('set2.cleared')}</span>}
        <button type="button" className="btn sm" disabled={busy || !desktop.clearPreviewData} onClick={clear}>{t('set2.clearBtn')}</button>
      </Row>
    </div>
  );
}

// ---------- 关于：诊断信息 ----------

export function DiagnosticsRow() {
  const { t } = useT();
  const [text, setText] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(false);
  const [copied, flash] = useFlash(1500);
  const load = () => {
    setBusy(true); setErr(false);
    api.diagnostics().then((r) => setText(r.text)).catch(() => setErr(true)).finally(() => setBusy(false));
  };
  return (
    <div className="set-row wrap" data-setting-id="about.diagnostics">
      <span className="grow col"><span>{t('set2.diag')}</span><span className="small muted">{t('set2.diagHint')}</span></span>
      {text === null
        ? <button type="button" className="btn sm" disabled={busy} onClick={load}>{busy ? '…' : t('set2.diagShow')}</button>
        : (
          <button type="button" className="btn sm" onClick={() => { copyText(text); flash(); }}>
            <Icon name={copied ? 'check' : 'copy'} size={13} />{copied ? t('settings.copied') : t('settings.copy')}
          </button>
        )}
      {err && <span className="small err-text diag-err">{t('set2.diagFailed')}</span>}
      {text !== null && <textarea className="input mono diag-text" readOnly rows={10} value={text} aria-label={t('set2.diag')} onFocus={(e) => e.currentTarget.select()} />}
    </div>
  );
}
