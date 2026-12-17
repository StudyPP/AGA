// 设置 → 画布：按分工推荐模型的开关、画布左侧的常用模型、自定义分工。
// RoleDialog 也在画布里用（“新建分工”）。
import { useEffect, useState } from 'react';
import type { AgentId, AppState, ModelOption, RoleKind, StepRole } from '../../shared/types.ts';
import { defaultCommonModels, kindsFor } from '../../shared/roles.ts';
import { edgeStyleOf, pillShapeOf } from '../../shared/flow.ts';
import { api, useAllModels, useModels } from './api.ts';
import { useT } from './i18n.ts';
import { AgentIcon, Icon, Modal, Switch, agentName } from './ui.tsx';
import { kindStyle } from './rolePalettes.ts';
import { ColorSwatch, roleSolid } from './SettingsRoleColors.tsx';
import { canvasModelsRowId, canvasRoleRowId } from './settingsIndex.ts';
import { ask } from './embed.ts';
import { AgentModelPicker, pickIsAuto } from './AgentModelPicker.tsx';
import { Row } from './SettingsMore.tsx';

const BASES: StepRole[] = ['plan', 'work', 'review'];
/** 常用模型上限，和服务端保存时的截断（orchestrator 的 slice(0, 16)）一致 */
const MAX_COMMON_MODELS = 16;

/** 新建 / 修改自定义分工；保存到设置里 */
export function RoleDialog({ open, edit, base: base0, list, onClose, onSaved }: {
  open: boolean;
  edit: RoleKind | null;
  base?: StepRole;
  list: RoleKind[];
  onClose: () => void;
  onSaved?: (k: RoleKind) => void;
}) {
  const { t } = useT();
  const [name, setName] = useState('');
  const [base, setBase] = useState<StepRole>('work');
  const [text, setText] = useState('');
  // 自己的颜色；没设 = 跟基本角色
  const [color, setColor] = useState<string | undefined>(undefined);
  useEffect(() => {
    if (!open) return;
    setName(edit?.name ?? ''); setBase(edit?.base ?? base0 ?? 'work'); setText(edit?.instructions ?? ''); setColor(edit?.color);
  }, [open, edit, base0]);
  const save = async () => {
    const id = edit?.id ?? `c-${Math.random().toString(36).slice(2, 8).replace(/[^a-z0-9]/g, 'x').padEnd(6, '0')}`;
    const k: RoleKind = { id, base, name: name.trim(), instructions: text.trim(), ...(color ? { color } : {}) };
    const next = edit ? list.map((x) => (x.id === edit.id ? k : x)) : [...list, k];
    await api.settings({ customRoles: next }).catch(() => {});
    onSaved?.(k);
    onClose();
  };
  const remove = async () => {
    if (!edit || !(await ask(t('roles.removeConfirm', { name: edit.name })))) return;
    await api.settings({ customRoles: list.filter((x) => x.id !== edit.id) }).catch(() => {});
    onClose();
  };
  return (
    <Modal open={open} onClose={onClose} title={t(edit ? 'roles.edit' : 'roles.new')}>
      <form className="new-project ssh-form role-form" onSubmit={(e) => { e.preventDefault(); if (name.trim()) save(); }}>
        <label className="field">
          <span className="small strong">{t('roles.name')}</span>
          <input className="input" autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder={t('roles.namePh')} maxLength={40} />
        </label>
        <div className="field">
          <span className="small strong">{t('roles.base')}</span>
          <div className="seg">
            {BASES.map((b) => (
              <button key={b} type="button" aria-pressed={base === b} onClick={() => setBase(b)}>
                <span className={`role-dot ${b}`} />{t(`step.${b}`)}
              </button>
            ))}
          </div>
          <span className="small muted">{t('roles.baseHint')}</span>
        </div>
        <div className="field">
          <span className="small strong">{t('roles.color')}</span>
          <div className="role-color">
            <ColorSwatch value={color ?? roleSolid(base)} label={t('roles.colorPick')} onChange={setColor} size={24} />
            <span className={`small muted${color ? ' mono' : ''}`}>{color ?? t(`step.${base}`)}</span>
            {color && <button type="button" className="btn sm ghost" onClick={() => setColor(undefined)}>{t('roles.colorBase')}</button>}
          </div>
          <span className="small muted">{t('roles.colorHint')}</span>
        </div>
        <label className="field">
          <span className="small strong">{t('roles.instructions')}</span>
          <textarea className="input" rows={5} value={text} onChange={(e) => setText(e.target.value)} placeholder={t('roles.instructionsPh')} maxLength={1500} />
        </label>
        <div className="row-btns modal-foot">
          {edit && <button type="button" className="btn danger-text" onClick={remove}><Icon name="trash" size={13} />{t('ssh.remove')}</button>}
          <span className="spacer" />
          <button type="button" className="btn" onClick={onClose}>{t('newProject.cancel')}</button>
          <button type="submit" className="btn primary" disabled={!name.trim()}>{t('ssh.save')}</button>
        </div>
      </form>
    </Modal>
  );
}

/** 连线样式按钮里的小图：方弧线 / 曲线 */
function EdgeGlyph({ style }: { style: 'elbow' | 'curve' }) {
  return (
    <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <path d={style === 'elbow' ? 'M1 2.5H5.5Q8 2.5 8 5V7Q8 9.5 10.5 9.5H15' : 'M1 2.5C8 2.5 8 9.5 15 9.5'} />
    </svg>
  );
}

function PillGlyph({ shape }: { shape: 'pill' | 'rounded' }) {
  return (
    <svg width="18" height="12" viewBox="0 0 18 12" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.4">
      <rect x="1" y="1.5" width="16" height="9" rx={shape === 'pill' ? 4.5 : 2} />
    </svg>
  );
}

/** 一个 agent 的模型：点一下加入或移出常用 */
function CommonModelsRow({ agent, selected, full, onToggle }: { agent: AgentId; selected: Set<string>; full: boolean; onToggle: (key: string) => void }) {
  const { t } = useT();
  const cat = useModels(agent);
  const list = (cat?.models ?? []).filter((m) => !m.more);
  if (!list.length) return null;
  return (
    <div className="common-row" data-setting-id={canvasModelsRowId(agent)}>
      <span className="common-agent"><AgentIcon agent={agent} size={16} />{agentName(agent)}</span>
      <div className="chip-set">
        {list.map((m) => {
          const key = `${agent}:${m.id}`;
          const on = selected.has(key);
          // 满了以后没选的不能再加，免得服务端悄悄丢掉
          return (
            <button key={m.id} type="button" className="tchip" aria-pressed={on} disabled={full && !on}
              title={full && !on ? t('canvas.commonFull', { n: MAX_COMMON_MODELS }) : undefined} onClick={() => onToggle(key)}>{m.label}</button>
          );
        })}
      </div>
    </div>
  );
}

/** 当前的常用模型（没设置时按模型列表自动挑） */
export function useCommonModels(state: AppState): { agent: AgentId; model: string }[] {
  const ids = state.agents.filter((a) => a.health !== 'missing').map((a) => a.id);
  const cats = useAllModels(ids);
  const saved = state.settings.canvas?.commonModels;
  {
    if (saved) {
      return saved.map((k) => { const i = k.indexOf(':'); return { agent: k.slice(0, i), model: k.slice(i + 1) }; })
        .filter((p) => ids.includes(p.agent));
    }
    const catalogs: Partial<Record<AgentId, ModelOption[]>> = {};
    for (const a of ids) if (cats[a]) catalogs[a] = cats[a]!.models;
    return defaultCommonModels(catalogs);
  }
}

export function CanvasPanel({ state }: { state: AppState }) {
  const { t, lang } = useT();
  const s = state.settings;
  const recommend = s.canvas?.recommend !== false;
  const common = useCommonModels(state);
  const selected = new Set(common.map((p) => `${p.agent}:${p.model}`));
  const roles = s.customRoles ?? [];
  const [dialog, setDialog] = useState<{ edit: RoleKind | null; base?: StepRole } | null>(null);
  const full = selected.size >= MAX_COMMON_MODELS;
  const toggle = (key: string) => {
    if (!selected.has(key) && full) return;
    const next = selected.has(key) ? [...selected].filter((k) => k !== key) : [...selected, key];
    api.settings({ canvas: { recommend, commonModels: next } }).catch(() => {});
  };
  const agents = state.agents.filter((a) => a.health !== 'missing');
  return (
    <>
      <section className="set-section">
        <div className="set-card">
          <div className="set-row" data-setting-id="canvas.recommend">
            <span className="grow col"><span>{t('canvas.recommend')}</span><span className="small muted">{t('canvas.recommendHint')}</span></span>
            <Switch checked={recommend} label={t('canvas.recommend')} onChange={(v) => api.settings({ canvas: { recommend: v } as any })} />
          </div>
          <Row id="canvas.draft-model" title={t('set2.canvas.draft')} hint={pickIsAuto(state, s.canvas?.draft) ? t('set2.canvas.draftAuto') : undefined} wrap>
            <AgentModelPicker state={state} value={s.canvas?.draft} label={t('set2.canvas.draft')}
              onChange={(p) => api.settings({ canvas: { draft: p } as any }).catch(() => {})} />
          </Row>
          <div className="set-row" data-setting-id="canvas.edge-style">
            <span className="grow col"><span>{t('canvas.edgeStyle')}</span><span className="small muted">{t('canvas.edgeStyleHint')}</span></span>
            <div className="seg" role="group" aria-label={t('canvas.edgeStyle')}>
              {(['elbow', 'curve'] as const).map((x) => (
                <button key={x} type="button" aria-pressed={edgeStyleOf(s) === x} onClick={() => api.settings({ canvas: { edgeStyle: x } as any })}>
                  <EdgeGlyph style={x} />{t(`canvas.edge.${x}`)}
                </button>
              ))}
            </div>
          </div>
          <div className="set-row" data-setting-id="canvas.pill-shape">
            <span className="grow col"><span>{t('canvas.pillShape')}</span><span className="small muted">{t('canvas.pillShapeHint')}</span></span>
            <div className="seg" role="group" aria-label={t('canvas.pillShape')}>
              {(['pill', 'rounded'] as const).map((x) => (
                <button key={x} type="button" aria-pressed={pillShapeOf(s) === x} onClick={() => api.settings({ canvas: { pillShape: x } as any })}>
                  <PillGlyph shape={x} />{t(`canvas.pill.${x}`)}
                </button>
              ))}
            </div>
          </div>
        </div>
      </section>

      <section className="set-section">
        <div className="row">
          <h2 className="grow">{t('canvas.common')}</h2>
          <span className="muted small">{selected.size}/{MAX_COMMON_MODELS}</span>
          {s.canvas?.commonModels && (
            <button type="button" className="btn sm ghost" onClick={() => api.settings({ canvas: { recommend, commonModels: null } as any })}>{t('canvas.commonAuto')}</button>
          )}
        </div>
        <p className="muted small">{t('canvas.commonHint')}</p>
        {full && <p className="muted small">{t('canvas.commonFull', { n: MAX_COMMON_MODELS })}</p>}
        <div className="set-card common-card">
          {agents.map((a) => <CommonModelsRow key={a.id} agent={a.id} selected={selected} full={full} onToggle={toggle} />)}
        </div>
      </section>

      <section className="set-section">
        <div className="row">
          <h2 className="grow">{t('roles.title')}</h2>
          <button type="button" className="btn sm" onClick={() => setDialog({ edit: null })}><Icon name="plus" size={13} />{t('roles.new')}</button>
        </div>
        <p className="muted small">{t('roles.intro')}</p>
        <div className="set-card">
          {BASES.map((b) => (
            <div key={b} className="set-row roles-row" data-setting-id={canvasRoleRowId(b)}>
              <span className="role-base"><span className={`role-dot ${b}`} />{t(`step.${b}`)}</span>
              <div className="chip-set grow">
                {kindsFor(b, lang, roles).map((k) => {
                  const mine = k.id.startsWith('c-');
                  return (
                    <span key={k.id} className={`kind-chip ${b}${mine ? ' mine' : ''}`} title={k.instructions}>
                      {k.color && <span className={`dot ${b}`} style={kindStyle(k.color)} />}
                      {k.name}
                      {mine && <button type="button" className="kind-edit" aria-label={t('roles.edit')} onClick={() => setDialog({ edit: k })}><Icon name="edit" size={11} /></button>}
                    </span>
                  );
                })}
                {/* 行尾的加号：新建这一类下的分工 */}
                <button type="button" className="kind-chip kind-add" title={t('roles.new')} aria-label={`${t('roles.new')} · ${t(`step.${b}`)}`}
                  onClick={() => setDialog({ edit: null, base: b })}><Icon name="plus" size={12} /></button>
              </div>
            </div>
          ))}
        </div>
      </section>
      <RoleDialog open={!!dialog} edit={dialog?.edit ?? null} base={dialog?.base} list={roles} onClose={() => setDialog(null)} />
    </>
  );
}
