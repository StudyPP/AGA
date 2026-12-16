// 共用的模型菜单（仿 Claude 的模型菜单）：输入框的模型按钮、流程条上的步骤、画布检查器都用这一个。
// 受控组件：value / onChange 由调用方决定存到哪里（全局设置、某一步、某个节点）。
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { prettyModel } from '../../shared/flow.ts';
import { modelOptionFor, type AgentId, type AppState, type ModelCatalog, type ModelChoice, type ModelOption } from '../../shared/types.ts';
import { api, useModels } from './api.ts';
import { modelNameFrom } from './modelNames.tsx';
import { useT, type T } from './i18n.ts';
import { AgentIcon, Icon, MenuCheck, SubMenu, Switch, agentName, modKey, useMenuNav } from './ui.tsx';
import { useShortcut, useShortcutLabel } from './hotkeys.tsx';
import './menu.css';
import { embed, openPageInHost } from './embed.ts';

// ---------- 小工具（Composer.tsx 等从这里导入） ----------

/** 强度的显示名：effort.high → “高”；没有翻译时用 agent 报的名字（ACP 的 thought level，labels），再没有就原样显示 */
export const effortLabel = (t: T, e: string, labels?: Record<string, string>) => {
  const k = `effort.${e}`;
  const s = t(k);
  return s === k ? labels?.[e] ?? e : s;
};

/** 菜单里固定显示的模型：设置里选了就只显示选中的；没选时显示常用的（不带 more 标记的） */
export function visibleModels(all: ModelOption[], keep?: string[]) {
  return keep?.length ? all.filter((m) => keep.includes(m.id)) : all.filter((m) => !m.more);
}
/** 菜单里显示的强度：设置里选了就只显示选中的 */
export function visibleEfforts(all: string[], keep?: string[]) {
  return keep?.length ? all.filter((e) => keep.includes(e)) : all;
}

/** 全局设置里这个 agent 是否加速：用户选过就用用户的，否则看软件自己的默认 */
export function fastOn(state: AppState, agent: AgentId, catalog: ModelCatalog | null) {
  return state.settings.models[agent]?.fast ?? catalog?.fastDefault ?? false;
}

/** 某个选择是否加速（不支持加速时为 false） */
export function choiceFast(value: ModelChoice, catalog: ModelCatalog | null) {
  if (!catalog?.fast) return false;
  const m = catalog.models.find((x) => x.id === value.model);
  if (m && m.fast === false) return false;
  return value.fast ?? catalog.fastDefault ?? false;
}

/** 某个选择是否开了 Ultracode（只有 Claude Code 能开；默认关） */
export function choiceUltracode(value: ModelChoice, catalog: ModelCatalog | null) {
  return !!catalog?.ultracode && !!value.ultracode;
}

/**
 * 模型名 + 强度，分开给（按钮里两段颜色不同）。选“默认”时显示“默认”实际用的模型（def = true，按钮前面浅浅标“默认 ·”），
 * 不知道默认是哪个时显示“默认”；默认强度不显示。
 * 账号列表里已经没有的模型标上“不可用”（运行时会改用默认模型）；
 * 选的（或“默认”实际用的）模型不支持的强度不显示（运行时也不会带上，菜单里也没法选）。
 * inherit：流程里的一步没选模型时实际用的模型（设置里给这个 agent 选的）；设置里那个按钮自己不传
 */
export function modelParts(t: T, catalog: ModelCatalog | null, value: ModelChoice, inherit?: string): { name: string; effort: string; def: boolean } {
  const m = catalog?.models.find((x) => x.id === value.model);
  const gone = !!value.model && !m && !!catalog?.complete && !catalog.error;
  const resolved = modelNameFrom(catalog, value.model, inherit).name;
  const def = !value.model && !!resolved;
  const name = !value.model ? resolved ?? t('model.default') : gone ? t('model.unavailable', { model: prettyModel(value.model) }) : resolved!;
  const inherited = !value.model && inherit && catalog?.models.some((x) => x.id === inherit) ? inherit : '';
  const option = gone ? modelOptionFor(catalog, '') : modelOptionFor(catalog, value.model || inherited);
  const stale = !!option && !catalog?.error && !option.efforts.includes(value.effort);
  return { name, effort: value.effort && !stale ? effortLabel(t, value.effort) : '', def };
}

/** 一行文字：“Opus 5.5 高”/“默认 · Opus 5.5”/“默认” */
export function modelLabel(t: T, catalog: ModelCatalog | null, value: ModelChoice, inherit?: string): string {
  const p = modelParts(t, catalog, value, inherit);
  const name = p.def ? `${t('model.default')} · ${p.name}` : p.name;
  return p.effort ? `${name} ${p.effort}` : name;
}

/** 强度条：4 格，低 1 / 中 2 / 高 3 / 很高、最高、极限 4（极限的第 4 格更深）；默认 0 */
const LEVEL: Record<string, number> = { none: 0, minimal: 1, low: 1, medium: 2, high: 3, xhigh: 4, max: 4, ultra: 4 };
function Meter({ effort }: { effort: string }) {
  const n = effort ? LEVEL[effort] ?? 2 : 0;
  return (
    <span className="lvl" aria-hidden="true">
      {[1, 2, 3, 4].map((i) => <i key={i} className={i <= n ? (i === 4 && effort === 'ultra' ? 'on top' : 'on') : ''} />)}
    </span>
  );
}

/**
 * 向上打开的菜单：上面放不下时，只压矮里面那个可滚动的列表（.pop 自己不能滚，否则子菜单会被裁掉）。
 * 打开、每次渲染和窗口变化（Electron 缩放也会触发）时都重新量。
 */
export function useFitAbove(open: boolean, root: RefObject<HTMLElement>, listSel: string | undefined, floor: number) {
  useLayoutEffect(() => {
    if (!open || !listSel) return;
    const fit = () => {
      const pop = root.current;
      const list = pop?.querySelector<HTMLElement>(listSel);
      if (!pop || !list) return;
      list.style.maxHeight = ''; // 先回到 CSS 的高度再量
      const over = 8 - pop.getBoundingClientRect().top;
      if (over > 0) list.style.maxHeight = `${Math.max(floor, list.getBoundingClientRect().height - over)}px`;
    };
    fit();
    window.addEventListener('resize', fit);
    return () => window.removeEventListener('resize', fit);
  });
}

/** “更多模型”的搜索框：用键盘或点击打开子菜单时由 useMenuNav 聚焦（data-autofocus）；悬停打开时不抢焦点 */
function MoreSearch({ value, onChange, placeholder }: { value: string; onChange: (v: string) => void; placeholder: string }) {
  return (
    <div className="mm-search">
      <Icon name="search" size={14} />
      <input data-autofocus value={value} placeholder={placeholder} aria-label={placeholder} onChange={(e) => onChange(e.target.value)} />
    </div>
  );
}

type Anchor = 'top-right' | 'top-left' | 'bottom-left' | 'bottom-right';
export type CloseReason = 'escape' | 'outside' | 'pick';

export interface ModelMenuProps {
  agent: AgentId;
  state: AppState;
  value: ModelChoice;
  onChange: (next: ModelChoice) => void;
  open: boolean;
  /** 关闭原因：escape 时调用方应把焦点还给触发按钮 */
  onClose: (reason?: CloseReason) => void;
  /** 相对外层 .pop-anchor 的位置，默认 top-right（向上打开、右边对齐） */
  anchor?: Anchor;
  /** 宽度，默认 288（流程条上的步骤用 260） */
  width?: number;
  /** 流程里的一步：“默认”实际用设置里给这个 agent 选的模型 */
  inherit?: string;
}

/**
 * 模型菜单本体（只有弹出层）。放在 position:relative 的 .pop-anchor 里，跟 ui.tsx 的 Popover 一样。
 * 结构：标题（agent）→ 固定模型（1–9 数字键直接选）→ 推理强度 › → 更多模型 › → 快速模式 → 模型设置…
 */
export function ModelMenu({ agent, state, value, onChange, open, onClose, anchor = 'top-right', width = 288, inherit }: ModelMenuProps) {
  const { t } = useT();
  const catalog = useModels(agent);
  // 等模型列表到了再聚焦，好落在打勾的那一行上
  const root = useMenuNav(open && !!catalog);
  useFitAbove(open && anchor.startsWith('top'), root, '.mm-list', 96);
  const [query, setQuery] = useState('');
  const [pinning, setPinning] = useState<string | null>(null);
  const all: ModelOption[] = catalog?.models ?? [];
  const keep = state.settings.visibleModels[agent];
  const pinned = visibleModels(all, keep);
  const pinnedIds = new Set(pinned.map((m) => m.id));
  // 从“更多模型”里临时选的模型也列出来，好看到勾
  const extra = value.model && !pinnedIds.has(value.model) ? all.find((m) => m.id === value.model) : undefined;
  const rows: (ModelOption | null)[] = [null, ...pinned, ...(extra ? [extra] : [])];
  const more = all.filter((m) => !pinnedIds.has(m.id));
  const current = all.find((m) => m.id === value.model);
  // 默认模型的强度：按“默认”实际用的模型算，不知道时按列表第一个
  // （选的模型已经不在账号列表里时，运行时用默认模型：也按它算）
  const gone = !!value.model && !current && !!catalog?.complete && !catalog.error;
  const base = modelOptionFor(catalog, gone ? '' : value.model);
  const efforts = visibleEfforts(base?.efforts ?? [], state.settings.visibleEfforts[agent]);
  const canFast = !!catalog?.fast && (current ? current.fast !== false : true);
  const fast = canFast && choiceFast(value, catalog);
  const fastHintKey = `model.fastHint.${agent}`;
  const fastHint = t(fastHintKey) === fastHintKey ? '' : t(fastHintKey);
  // 行里放短的说明，完整的放在悬停提示里
  const fastNoteKey = `model.fastNote.${agent}`;
  const fastNote = t(fastNoteKey) === fastNoteKey ? fastHint : t(fastNoteKey);
  const fastDefault = catalog?.fastDefault && value.fast === undefined ? t('model.onByDefault') : '';
  const withDefault = (x: string) => (fastDefault ? `${x}${x ? ' · ' : ''}${fastDefault}` : x);
  // Ultracode：只有支持的软件（Claude Code）才显示这一行，其他的不显示（不放一行灰掉的）
  const canUltra = !!catalog?.ultracode;
  const ultra = choiceUltracode(value, catalog);
  const ultraHintKey = `model.ultracodeHint.${agent}`;
  const ultraHint = t(ultraHintKey) === ultraHintKey ? '' : t(ultraHintKey);
  const ultraNoteKey = `model.ultracodeNote.${agent}`;
  const ultraNote = t(ultraNoteKey) === ultraNoteKey ? ultraHint : t(ultraNoteKey);
  // “默认”实际是哪个模型 / 哪档强度（服务端读软件自己的设置；读不到时不显示）
  const defName = modelNameFrom(catalog, '', inherit).name ?? '';
  const defEffort = catalog?.defaultEffort ? effortLabel(t, catalog.defaultEffort, catalog.effortLabels) : '';

  useEffect(() => { if (!open) { setQuery(''); setPinning(null); } }, [open]);

  // 点外面或按 Esc 关闭（子菜单里的 Esc 只关子菜单，不会传到这里）
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const parent = root.current?.parentElement;
      if (parent && !parent.contains(e.target as Node)) onClose('outside');
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); onClose('escape'); } };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey); };
  }, [open, onClose]);

  if (!open) return null;

  const pick = (m: ModelOption | null) => {
    const effs = modelOptionFor(catalog, m?.id)?.efforts ?? [];
    onChange({ ...value, model: m?.id ?? '', effort: effs.includes(value.effort) ? value.effort : '' });
    onClose('pick');
  };
  const pickEffort = (e: string) => { onChange({ ...value, effort: e }); onClose('pick'); };
  const pin = (id: string) => {
    setPinning(id);
    // 设置里没选（= 显示常用的）时，先把现在显示的写进去，免得只剩这一个
    const now = keep?.length ? keep : all.filter((m) => !m.more).map((m) => m.id);
    window.setTimeout(() => { api.settings({ visibleModels: { [agent]: [...now.filter((x) => x !== id), id] } } as any); }, 180);
  };
  const shown = query ? more.filter((m) => `${m.label} ${m.id}`.toLowerCase().includes(query.toLowerCase())) : more;

  return (
    <div ref={root} role="menu" aria-label={t('model.select')} className={`pop model-pop ${anchor}`} style={{ width }}
      onKeyDown={(e) => {
        // 1–9：直接选固定的那几行（焦点在子菜单或输入框里时不算）
        const el = e.target as HTMLElement;
        if (!/^[1-9]$/.test(e.key) || el.tagName === 'INPUT' || el.closest('[role="menu"]') !== root.current || e.ctrlKey || e.metaKey || e.altKey) return;
        const r = rows[Number(e.key) - 1];
        if (r !== undefined) { e.preventDefault(); pick(r); }
      }}>
      <div className="mm-head"><AgentIcon agent={agent} size={16} /><span className="ellipsis">{agentName(agent)}</span></div>
      {!catalog && <div className="mm-note">{t('model.loading')}</div>}
      {catalog?.error && <div className="mm-note">{catalog.error === 'logged-out' ? t('model.loggedOut', { agent: agentName(agent) }) : catalog.error === 'no-node' ? t('err.no-node') : t('model.error')}</div>}

      <div className="mm-list">
        {rows.map((m, i) => {
          const on = (m?.id ?? '') === value.model;
          const label = m ? m.label : t('model.default');
          return (
            <button key={m?.id ?? ''} type="button" role="menuitemradio" aria-checked={on} tabIndex={-1} className="menu-row" data-label={label}
              title={m ? m.hint ?? m.id : t('model.defaultHint')} onClick={() => pick(m)}>
              <span className="label">{label}{!m && defName && <span className="mm-default-hint"> · {defName}</span>}</span>
              {on ? <MenuCheck /> : i < 9 ? <span className="menu-digit">{i + 1}</span> : null}
            </button>
          );
        })}
      </div>

      {/* 不能调的、没有的都不放（不放灰掉的行）；分隔线只在后面有东西时才画 */}
      {(efforts.length > 0 || more.length > 0) && <div className="menu-sep" />}
      {efforts.length > 0 && <SubMenu label={t('model.effort')} width={200}
        meta={value.effort ? effortLabel(t, value.effort, catalog?.effortLabels) : t('model.default')}>
        <button type="button" role="menuitemradio" aria-checked={!value.effort} tabIndex={-1} className="menu-row" data-label={t('model.default')} onClick={() => pickEffort('')}>
          <Meter effort="" />
          <span className="label">{t('model.default')}{defEffort && <span className="mm-default-hint"> · {defEffort}</span>}</span>
          {!value.effort && <MenuCheck />}
        </button>
        {efforts.map((e) => (
          <button key={e} type="button" role="menuitemradio" aria-checked={value.effort === e} tabIndex={-1} className="menu-row" data-label={effortLabel(t, e, catalog?.effortLabels)} onClick={() => pickEffort(e)}>
            <Meter effort={e} /><span className="label">{effortLabel(t, e, catalog?.effortLabels)}</span>{value.effort === e && <MenuCheck />}
          </button>
        ))}
        <div className="mm-effort-note">{t('model.effortNote')}</div>
      </SubMenu>}
      {more.length > 0 && (
        <SubMenu label={t('model.more')} width={240} className="mm-more-trigger">
          {more.length > 8 && <MoreSearch value={query} onChange={setQuery} placeholder={t('model.search')} />}
          <div className="mm-more-list">
            {shown.map((m) => (
              <div key={m.id} className={`mm-more-row${pinning === m.id ? ' gone' : ''}`}>
                <button type="button" role="menuitemradio" aria-checked={value.model === m.id} tabIndex={-1} className="menu-row" data-label={m.label}
                  title={m.id} aria-keyshortcuts="Control+Enter Meta+Enter" onClick={() => pick(m)}
                  onKeyDown={(e) => {
                    // Ctrl/⌘+Enter：添加到菜单（键盘用的“图钉”）
                    if (e.key !== 'Enter' || !(e.ctrlKey || e.metaKey)) return;
                    e.preventDefault(); e.stopPropagation();
                    // 这一行要收起：先把焦点挪到下一行（没有就上一行，再没有就回到“更多模型”）
                    const row = e.currentTarget.closest('.mm-more-row');
                    const next = (row?.nextElementSibling ?? row?.previousElementSibling)?.querySelector<HTMLElement>('.menu-row');
                    const back = e.currentTarget.closest('.submenu-anchor')?.querySelector<HTMLElement>(':scope > .menu-row');
                    pin(m.id);
                    (next ?? back)?.focus();
                  }}>
                  <span className="label">{m.label}</span>
                  {m.hint && <span className="mm-row-hint">{m.hint}</span>}
                  {value.model === m.id && <MenuCheck />}
                </button>
                <button type="button" className="mm-pin" tabIndex={-1} aria-hidden="true" title={`${t('model.pin')} · ${modKey()} Enter`}
                  onClick={(e) => { e.stopPropagation(); pin(m.id); }}>
                  <Icon name="pin" size={14} />
                </button>
              </div>
            ))}
            {!shown.length && <div className="mm-note">{t('model.noMatch')}</div>}
          </div>
        </SubMenu>
      )}

      {(canFast || canUltra) && <div className="menu-sep" />}
      {/* 快速模式：只有这个软件、这个模型能加速时才显示 */}
      {canFast && (
        <div role="menuitemcheckbox" aria-checked={fast} tabIndex={-1} className="menu-row two mm-fast"
          data-label={t('model.fastSection')} title={withDefault(fastHint) || undefined}
          onClick={() => onChange({ ...value, fast: !fast })}
          onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onChange({ ...value, fast: !fast }); } }}>
          <span className="mm-fast-text">
            <span className="l1">{t('model.fastSection')}</span>
            <span className="l2">{withDefault(fastNote)}</span>
          </span>
          {/* 开关只是显示；整行点击切换 */}
          <span className="mm-switch" aria-hidden="true" onClick={(e) => e.stopPropagation()}>
            <Switch checked={fast} label={t('model.fastSection')} onChange={(v) => onChange({ ...value, fast: v })} />
          </span>
        </div>
      )}
      {canUltra && (
        <div role="menuitemcheckbox" aria-checked={ultra} tabIndex={-1} className="menu-row two mm-fast mm-ultra"
          data-label={t('model.ultracodeSection')} title={ultraHint || undefined}
          onClick={() => onChange({ ...value, ultracode: !ultra })}
          onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onChange({ ...value, ultracode: !ultra }); } }}>
          <span className="mm-fast-text">
            <span className="l1">{t('model.ultracodeSection')}</span>
            <span className="l2">{ultraNote}</span>
          </span>
          <span className="mm-switch" aria-hidden="true" onClick={(e) => e.stopPropagation()}>
            <Switch checked={ultra} label={t('model.ultracodeSection')} onChange={(v) => onChange({ ...value, ultracode: v })} />
          </span>
        </div>
      )}

      <div className="menu-sep" />
      <button type="button" role="menuitem" tabIndex={-1} className="menu-row muted-row" data-label={t('model.settings')}
        onClick={() => {
          onClose('pick');
          // 嵌在 VS Code 侧边栏里：设置页在另一个界面（标签页）里，分组跟着消息带过去
          if (embed === 'sidebar') { openPageInHost('#/settings', { kind: 'settings-tab', tab: 'models' }); return; }
          // 设置页按 sessionStorage 记的分组打开；App 只认 #/settings
          try { sessionStorage.setItem('aga.settingsTab', 'models'); } catch { /* 无痕模式 */ }
          location.hash = '#/settings';
          // 设置页已经开着时 hash 不变，用事件通知它切换分组
          window.dispatchEvent(new CustomEvent('aga:settings-tab', { detail: 'models' }));
        }}>
        <span className="label">{t('model.settings')}</span>
      </button>
    </div>
  );
}

// ---------- 触发按钮 ----------

export interface ModelTriggerProps {
  agent: AgentId;
  state: AppState;
  value: ModelChoice;
  onChange: (next: ModelChoice) => void;
  className?: string;
  disabled?: boolean;
  /** 流程里的一步：“默认”实际用设置里给这个 agent 选的模型 */
  inherit?: string;
}

/** 打开 / 关闭和 Esc 后把焦点还给按钮 */
function useMenuOpen() {
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  const onClose = useMemo(() => (reason?: CloseReason) => {
    setOpen(false);
    if (reason === 'escape') btn.current?.focus();
    // 选了一项：菜单卸掉后焦点落在 body 上时还给按钮（点到别处关掉的不动焦点）
    else if (reason === 'pick') requestAnimationFrame(() => {
      const a = document.activeElement;
      if (!a || a === document.body) btn.current?.focus();
    });
  }, []);
  return { open, setOpen, btn, onClose };
}

/**
 * 输入框里的模型按钮（.chip.model-chip）：[⚡] 模型名 强度 ⌄，点开是 ModelMenu（向上、右对齐）。
 * hotkey：“打开模型选择器”快捷键打开（页面上只给一个按钮开）。
 */
export function ModelChip({ agent, state, value, onChange, className, disabled, hotkey }: ModelTriggerProps & { hotkey?: boolean }) {
  const { t } = useT();
  const catalog = useModels(agent);
  const { open, setOpen, btn, onClose } = useMenuOpen();
  const p = modelParts(t, catalog, value);
  const fast = choiceFast(value, catalog);
  const ultra = choiceUltracode(value, catalog);
  const full = `${fast ? `${t('model.fast')} · ` : ''}${ultra ? `${t('model.ultracodeSection')} · ` : ''}${modelLabel(t, catalog, value)}`;
  // “打开模型选择器”（默认 Ctrl+Shift+M，Mac 上 ⌃⇧M）
  useShortcut('composer.model', () => setOpen((o) => !o), !!hotkey && !disabled);
  const key = useShortcutLabel('composer.model');
  return (
    <span className="pop-anchor">
      <button ref={btn} type="button" className={`chip model-chip${className ? ` ${className}` : ''}`} aria-haspopup="menu" aria-expanded={open}
        disabled={disabled} aria-label={full} title={`${full}${hotkey && key ? ` · ${key}` : ''}`} onClick={() => setOpen(!open)}>
        {fast && <Icon name="boltFill" size={12} className="mc-bolt" />}
        {ultra && <Icon name="orchestrate" size={12} className="mc-bolt" />}
        {p.def && <span className="mc-default">{t('model.default')} ·</span>}
        <span className="model-name">{p.name}</span>
        {p.effort && <span className="effort">{p.effort}</span>}
        <Icon name="chevronDown" size={12} className="caret" />
      </button>
      <ModelMenu agent={agent} state={state} value={value} onChange={onChange} open={open} onClose={onClose} anchor="top-right" />
    </span>
  );
}

/** 画布检查器里的下拉行（36px，带边框）：[logo] 模型名 强度 [⚡] ⌄，向下打开同一个菜单 */
export function ModelSelectRow({ agent, state, value, onChange, className, disabled, inherit }: ModelTriggerProps) {
  const { t } = useT();
  const catalog = useModels(agent);
  const { open, setOpen, btn, onClose } = useMenuOpen();
  const p = modelParts(t, catalog, value, inherit);
  const fast = choiceFast(value, catalog);
  const ultra = choiceUltracode(value, catalog);
  const wrap = useRef<HTMLSpanElement>(null);
  const [up, setUp] = useState(false);
  // 打开时按按钮的位置量出菜单的位置（检查器里菜单是 fixed 的，见 canvas.css 的 --mm-x / --mm-y）；
  // 不靠 pointerdown，所以 element.click()、读屏软件的“激活”也对；下面放不下就翻到上面
  useLayoutEffect(() => {
    if (!open) { setUp(false); return; }
    const a = wrap.current;
    const pop = a?.querySelector<HTMLElement>('.model-pop');
    const place = () => {
      const b = btn.current;
      if (!a || !b || !pop) return;
      const r = b.getBoundingClientRect();
      const w = pop.offsetWidth || 288;
      const h = pop.offsetHeight;
      const below = r.bottom + 6;
      const flip = below + h > window.innerHeight - 8 && r.top - 6 - h >= 8;
      const y = flip ? r.top - 6 - h : Math.max(8, Math.min(below, window.innerHeight - h - 8));
      a.style.setProperty('--mm-x', `${Math.max(8, Math.min(r.left, window.innerWidth - w - 8))}px`);
      a.style.setProperty('--mm-y', `${y}px`);
      setUp(flip);
    };
    place();
    // 模型列表加载完菜单会变高，也要重新量
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(place);
    if (pop) ro?.observe(pop);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => { ro?.disconnect(); window.removeEventListener('resize', place); window.removeEventListener('scroll', place, true); };
  }, [open]);
  return (
    <span ref={wrap} className={`pop-anchor model-select-anchor${className ? ` ${className}` : ''}`}>
      <button ref={btn} type="button" className="model-select-row" aria-haspopup="menu" aria-expanded={open} disabled={disabled}
        aria-label={`${ultra ? `${t('model.ultracodeSection')} · ` : ''}${modelLabel(t, catalog, value, inherit)}`} onClick={() => setOpen(!open)}>
        <AgentIcon agent={agent} size={16} />
        {p.def && <span className="mc-default">{t('model.default')} ·</span>}
        <span className="model-name">{p.name}</span>
        {p.effort && <span className="effort">{p.effort}</span>}
        {fast && <Icon name="boltFill" size={12} className="mc-bolt" />}
        {ultra && <Icon name="orchestrate" size={12} className="mc-bolt" />}
        <Icon name="chevronDown" size={12} className="caret" />
      </button>
      <ModelMenu agent={agent} state={state} value={value} onChange={onChange} open={open} onClose={onClose} anchor={up ? 'top-left' : 'bottom-left'} inherit={inherit} />
    </span>
  );
}
