// 输入框：仿照 Codex 的布局——一条固定的输入框（左边“+”、授权档位、执行者；右边模型和发送），
// 上方一条 32px 的流程条（单个代理 / 识别到的流程 / 选中的流程 / 先设计流程）。控件不会让输入框变高或换行。
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode, type RefObject } from 'react';
import { compileFlow, edgeStyleOf, flowFromSteps, flowName, flowSentence, uid, uniqueFlowName } from '../../shared/flow.ts';
import { routePrompt } from '../../shared/router.ts';
import { isUserAgentId } from '../../shared/agents.ts';
import type { AgentId, AppState, Attachment, FileEntry, Flow, FlowStep, ModelChoice, PermissionMode, Task } from '../../shared/types.ts';
import { api, useAllModels } from './api.ts';
import { cycleMark, rememberChoice, startChoice, type ComposerChoice } from './composerChoice.ts';
import { embed } from './embed.ts';
import { useT } from './i18n.ts';
import { FileTile } from './Files.tsx';
import { ModelChip, ModelMenu, useFitAbove, type CloseReason } from './ModelMenu.tsx';
import { RelayRail, type RailRound, type RailStatus } from './RelayRail.tsx';
import { FlowChain, FlowMini, readMiniOpen, saveMiniOpen } from './FlowMini.tsx';
import { AgentIcon, Icon, MenuCheck, SubMenu, Switch, agentName, sshHostOf, useMenuNav } from './ui.tsx';
import { ShortcutKbd, useShortcutLabel } from './hotkeys.tsx';
import './composer.css';

// 以前从这里导入的小工具，现在在 ModelMenu.tsx
export { effortLabel, fastOn, visibleEfforts, visibleModels } from './ModelMenu.tsx';

// ---------- 通用的弹出菜单（.pop） ----------

type Anchor = 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right';

/** 点外面或按 Esc 关闭；Esc 时把焦点还给触发按钮 */
function PopMenu({ open, onClose, trigger, anchor = 'top-left', width, className, label, fit, children }: {
  open: boolean; onClose: () => void; trigger: RefObject<HTMLElement>; anchor?: Anchor; width?: number;
  className?: string; label: string; children: ReactNode;
  /** 向上打开放不下时，压矮里面这个可滚动的列表（floor 是最小高度） */
  fit?: { sel: string; floor: number };
}) {
  const root = useMenuNav(open);
  useFitAbove(open && anchor.startsWith('top'), root, fit?.sel, fit?.floor ?? 0);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const el = e.target as Node;
      if (root.current?.contains(el) || trigger.current?.contains(el)) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      onClose();
      trigger.current?.focus();
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey); };
  }, [open, onClose]);
  if (!open) return null;
  return (
    <div ref={root} role="menu" aria-label={label} className={`pop ${anchor}${className ? ` ${className}` : ''}`} style={width ? { width } : undefined}>
      {children}
    </div>
  );
}

/** 打开 / 关闭的状态和触发按钮 */
function useToggle<T extends HTMLElement = HTMLButtonElement>() {
  const [open, setOpen] = useState(false);
  const btn = useRef<T>(null);
  const close = useMemo(() => () => setOpen(false), []);
  return { open, setOpen, btn, close };
}

// ---------- 授权档位 ----------

const PERMS: { id: PermissionMode; danger?: boolean }[] = [
  { id: 'ask' },
  { id: 'auto' },
  { id: 'full', danger: true },
];

function PermissionPicker({ value }: { value: PermissionMode }) {
  const { t } = useT();
  const m = useToggle();
  const cur = PERMS.find((p) => p.id === value) ?? PERMS[1];
  const label = t(`perm.${cur.id}`);
  return (
    <span className="pop-anchor">
      <button ref={m.btn} type="button" className={`chip perm-chip${cur.danger ? ' danger' : ''}`} aria-haspopup="menu" aria-expanded={m.open}
        aria-label={`${t('perm.title')} ${label}`} title={label} onClick={() => m.setOpen(!m.open)}>
        <Icon name="shield" size={14} /><span className="chip-label">{label}</span>
      </button>
      <PopMenu open={m.open} onClose={m.close} trigger={m.btn} width={320} label={t('perm.title')} className="perm-pop">
        <div className="section-label">{t('perm.title')}</div>
        {PERMS.map((p) => (
          <button key={p.id} type="button" role="menuitemradio" aria-checked={value === p.id} tabIndex={-1} data-label={t(`perm.${p.id}`)}
            className={`menu-row multi${p.danger ? ' danger' : ''}`} onClick={() => { api.settings({ permission: p.id }); m.close(); }}>
            <span className="mr-text">
              <span className="mr-title">{t(`perm.${p.id}`)}</span>
              <span className="mr-hint">{t(`perm.${p.id}Hint`)}</span>
            </span>
            {value === p.id && <MenuCheck />}
          </button>
        ))}
        <div className="menu-sep" />
        <div className="menu-foot">{t('perm.note')}</div>
      </PopMenu>
    </span>
  );
}

// ---------- 执行者 ----------

/** SSH 项目里用不了的 agent：用户自己添加的 ACP agent 只在本机运行 */
const sshBlocked = (ssh: boolean, a: AgentId) => ssh && isUserAgentId(a);

function AgentPicker({ agent, setAgent, state, ssh }: { agent: AgentId; setAgent: (a: AgentId) => void; state: AppState; ssh: boolean }) {
  const { t } = useT();
  const m = useToggle();
  const name = agentName(agent) ?? agent;
  return (
    <span className="pop-anchor">
      <button ref={m.btn} type="button" className="chip agent-chip" aria-haspopup="menu" aria-expanded={m.open}
        aria-label={`${t('composer.agent')}: ${name}`} title={name} onClick={() => m.setOpen(!m.open)}>
        <AgentIcon agent={agent} size={16} /><span className="chip-label">{name}</span><Icon name="chevronDown" size={12} className="caret" />
      </button>
      <PopMenu open={m.open} onClose={m.close} trigger={m.btn} width={240} label={t('composer.agent')}>
        <div className="section-label">{t('composer.agent')}</div>
        {state.agents.map((a) => (
          <button key={a.id} type="button" role="menuitemradio" aria-checked={agent === a.id} tabIndex={-1} className="menu-row agent-row"
            data-label={a.name} disabled={a.health === 'missing' || sshBlocked(ssh, a.id)} title={sshBlocked(ssh, a.id) ? t('acp.sshOnly') : undefined}
            onClick={() => { setAgent(a.id); m.close(); }}>
            <AgentIcon agent={a.id} size={16} />
            <span className="label">{a.name}</span>
            {a.health === 'missing' && <span className="meta">{t('health.missing')}</span>}
            {a.health !== 'missing' && sshBlocked(ssh, a.id) && <span className="meta">{t('acp.sshShort')}</span>}
            {agent === a.id && <MenuCheck />}
          </button>
        ))}
      </PopMenu>
    </span>
  );
}

// ---------- “+”：上传文件 / 引用项目里的文件 ----------

function AttachMenu({ task, disabled, onUpload, onPick }: { task: Task | null; disabled: boolean; onUpload: (files: File[]) => void; onPick: (path: string) => void }) {
  const { t } = useT();
  const m = useToggle();
  const [mode, setMode] = useState<'menu' | 'mention'>('menu');
  const [q, setQ] = useState('');
  const [files, setFiles] = useState<FileEntry[]>([]);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!m.open || mode !== 'mention' || !task) return;
    const id = window.setTimeout(() => api.files(task.id, q).then(setFiles).catch(() => setFiles([])), 120);
    return () => window.clearTimeout(id);
  }, [m.open, mode, q, task?.id]);
  useEffect(() => { if (!m.open) { setMode('menu'); setQ(''); } }, [m.open]);
  return (
    <span className="pop-anchor">
      <button ref={m.btn} type="button" className="bar-plus" aria-label={t('composer.attach')} title={t('composer.attach')} disabled={disabled}
        aria-haspopup="menu" aria-expanded={m.open} onClick={() => m.setOpen(!m.open)}>
        <Icon name="plus" size={16} />
      </button>
      <input ref={input} type="file" multiple hidden onChange={(e) => {
        const list = [...(e.target.files ?? [])];
        e.target.value = '';
        if (list.length) onUpload(list);
      }} />
      <PopMenu key={mode} open={m.open} onClose={m.close} trigger={m.btn} width={mode === 'mention' ? 340 : 240} label={t('composer.attach')}>
        {mode === 'menu' ? (
          <>
            <button type="button" role="menuitem" tabIndex={-1} className="menu-row" onClick={() => { m.close(); input.current?.click(); }}>
              <Icon name="paperclip" size={16} /><span className="label">{t('composer.upload')}</span>
            </button>
            <button type="button" role="menuitem" tabIndex={-1} className="menu-row" disabled={!task} onClick={() => setMode('mention')}>
              <Icon name="at" size={16} /><span className="label">{t('composer.mention')}</span><span className="meta">@</span>
            </button>
          </>
        ) : (
          <>
            <div className="mention-search">
              <Icon name="search" size={14} />
              <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('panel.search')} aria-label={t('composer.mention')} />
            </div>
            <div className="mention-list">
              {files.slice(0, 50).map((f) => (
                <button key={f.path} type="button" role="menuitem" tabIndex={-1} className="menu-row" title={f.path} onClick={() => { onPick(f.path); m.close(); }}>
                  <Icon name="file" size={14} /><span className="label mono">{f.path}</span>
                </button>
              ))}
              {files.length === 0 && <div className="menu-foot">{t('composer.noFiles')}</div>}
            </div>
          </>
        )}
      </PopMenu>
    </span>
  );
}

/** 输入框上方的一行（28px，不换行，横向滚动）：附件、正在上传、还没发出的批注 */
function AttachStrip({ task, items, uploading, notes, onOpen }: {
  task: Task | null; items: Attachment[]; uploading: string[]; notes: NonNullable<Task['annotations']>; onOpen?: (path: string) => void;
}) {
  const { t } = useT();
  return (
    <div className="att-strip">
      {task && items.map((a) => (
        <span key={a.id} className="att-chip" title={a.name}>
          <button type="button" className="att-open" onClick={() => onOpen?.(a.path)}>
            {a.image ? <img src={api.rawUrl(task.id, a.path)} alt="" /> : <FileTile path={a.name} size={18} />}
            <span className="att-name">{a.name}</span>
          </button>
          <button type="button" className="att-x" aria-label={`${t('composer.removeAttachment')}: ${a.name}`}
            onClick={() => api.deleteAttachment(task.id, a.id).catch(() => {})}><Icon name="x" size={11} /></button>
        </span>
      ))}
      {uploading.map((name, i) => (
        <span key={`u${i}`} className="att-chip uploading" title={name}>
          <span className="spinner" aria-hidden="true" /><span className="att-name">{t('composer.uploading')}</span>
        </span>
      ))}
      {task && notes.map((a) => (
        <span key={a.id} className="att-chip note" title={`${a.path}${a.quote ? ` · “${a.quote}”` : ''}\n${a.comment}`}>
          <Icon name="edit" size={12} />
          <span className="mono att-file">{a.path.split('/').pop()}{a.page ? ` p${a.page}` : a.line ? `:${a.line}` : ''}</span>
          <span className="att-name">{a.comment}</span>
          <button type="button" className="att-x" aria-label={t('annot.delete')} onClick={() => api.deleteAnnotation(task.id, a.id).catch(() => {})}><Icon name="x" size={11} /></button>
        </span>
      ))}
    </div>
  );
}

// ---------- 发送计划 ----------

export type SendPlan =
  | { kind: 'simple'; agent: AgentId; reviewer: AgentId | null }
  | { kind: 'flow'; flow: Flow; source: 'auto' | 'manual' };

// ---------- 流程菜单 ----------

type Mode = 'single' | 'all' | 'design' | 'flow';

/** 流程条上某一步的模型菜单宽度 */
const STEP_MENU_W = 260;

function FlowMenu({ state, open, onClose, trigger, mode, agent, reviewer, activeId, canDesign, onSingle, onReviewer, onAskAll, onDesignFirst, onPickFlow, onNewFlow, ssh }: {
  state: AppState; open: boolean; ssh: boolean; onClose: () => void; trigger: RefObject<HTMLElement>; mode: Mode; agent: AgentId;
  reviewer: AgentId | null; activeId: string | null; canDesign: boolean;
  onSingle: () => void; onReviewer: (a: AgentId | null) => void; onAskAll: () => void; onDesignFirst: (v: boolean) => void;
  onPickFlow: (id: string) => void; onNewFlow: () => void;
}) {
  const { t } = useT();
  const lang = state.settings.lang;
  const options = state.agents.filter((a) => a.id !== agent && a.health !== 'missing' && !sshBlocked(ssh, a.id));
  const saved = state.flows.filter((f) => f.nodes.length > 0);
  const pick = (fn: () => void) => { fn(); onClose(); };
  const design = mode === 'design';
  return (
    <PopMenu open={open} onClose={onClose} trigger={trigger} width={340} label={t('flowmenu.mode')} className="flow-menu" fit={{ sel: '.fm-saved', floor: 52 }}>
      <div className="section-label">{t('flowmenu.mode')}</div>
      <button type="button" role="menuitemradio" aria-checked={mode === 'single'} tabIndex={-1} className="menu-row" data-label={t('strip.single')}
        onClick={() => pick(onSingle)}>
        <span className="label">{t('strip.single')}</span>{mode === 'single' && <MenuCheck />}
      </button>
      <SubMenu label={t('composer.review')} width={220} meta={reviewer ? agentName(reviewer) : t('composer.reviewOff')}>
        {(closeSub) => (
          <>
            {options.map((a) => (
              <button key={a.id} type="button" role="menuitemradio" aria-checked={reviewer === a.id} tabIndex={-1} className="menu-row agent-row" data-label={a.name}
                onClick={() => { closeSub(); pick(() => onReviewer(a.id)); }}>
                <AgentIcon agent={a.id} size={16} /><span className="label">{a.name}</span>{reviewer === a.id && <MenuCheck />}
              </button>
            ))}
            {options.length > 0 && <div className="menu-sep" />}
            <button type="button" role="menuitemradio" aria-checked={!reviewer} tabIndex={-1} className="menu-row" data-label={t('composer.reviewOff')}
              title={t('composer.reviewOffHint')} onClick={() => { closeSub(); pick(() => onReviewer(null)); }}>
              <span className="label">{t('composer.reviewOff')}</span>{!reviewer && <MenuCheck />}
            </button>
          </>
        )}
      </SubMenu>
      <button type="button" role="menuitemradio" aria-checked={mode === 'all'} tabIndex={-1} className="menu-row" data-label={t('flowmenu.askAll')}
        onClick={() => pick(onAskAll)}>
        <span className="label">{t('flowmenu.askAll')}</span>{mode === 'all' && <MenuCheck />}
      </button>
      {canDesign && (
        <div role="menuitemcheckbox" aria-checked={design} tabIndex={-1} className="menu-row switch-row" data-label={t('composer.designFirst')}
          title={t('composer.designFirstHint')}
          onClick={() => onDesignFirst(!design)}
          onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onDesignFirst(!design); } }}>
          <span className="label">{t('composer.designFirst')}</span>
          {/* 开关只是显示；整行点击切换 */}
          <span className="row-switch" aria-hidden="true" onClick={(e) => e.stopPropagation()}>
            <Switch checked={design} label={t('composer.designFirst')} onChange={onDesignFirst} />
          </span>
        </div>
      )}
      {saved.length > 0 && (
        <>
          <div className="menu-sep" />
          <div className="section-label">{t('flowmenu.saved')}</div>
          <div className="fm-saved">
            {saved.map((f) => {
              const on = activeId === f.id;
              const fs = compileFlow(f, state.settings.customRoles);
              return (
                <button key={f.id} type="button" role="menuitemradio" aria-checked={on} tabIndex={-1} className="menu-row multi flow-row" data-label={f.name}
                  title={flowSentence(fs, f.maxLoops, lang)} onClick={() => pick(() => onPickFlow(f.id))}>
                  <span className="mr-text">
                    <span className="mr-title">{f.name}</span>
                    {/* 第二行：按顺序的一串 logo（并行叠在一起 ×N，最后是循环次数）；一句话说明放在悬停提示里 */}
                    <span className="mr-hint fm-chain-line"><FlowChain steps={fs} maxLoops={f.maxLoops} /></span>
                  </span>
                  {on && <MenuCheck />}
                </button>
              );
            })}
          </div>
        </>
      )}
      <div className="menu-sep" />
      <button type="button" role="menuitem" tabIndex={-1} className="menu-row" onClick={() => pick(onNewFlow)}>
        <Icon name="plus" size={16} /><span className="label">{t('flowmenu.new')}</span>
      </button>
      <button type="button" role="menuitem" tabIndex={-1} className="menu-row" onClick={() => pick(() => { location.hash = '#/flows'; })}>
        <Icon name="route" size={16} /><span className="label">{t('flowmenu.open')}</span><ShortcutKbd id="nav.flows" />
      </button>
    </PopMenu>
  );
}

// ---------- 流程条上的步骤 ----------

/** 放不下的步骤整段收起，换成一个淡的“+N”（不露出半个步骤，也不留指向空处的箭头） */
function StripPills({ deps, onMore, onClickCapture, children }: {
  deps: unknown; onMore: () => void; onClickCapture?: (e: ReactMouseEvent<HTMLDivElement>) => void; children: ReactNode;
}) {
  const { t } = useT();
  const box = useRef<HTMLDivElement>(null);
  const [cut, setCut] = useState({ n: 0, names: '' });
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const measure = () => {
      // 先全部放出来量，再把超出右边的那几段收起（箭头在段里，一起收起）
      const stages = [...el.querySelectorAll<HTMLElement>('.relay-stage')];
      stages.forEach((st) => st.classList.remove('is-cut'));
      const right = el.getBoundingClientRect().right + 0.5;
      const first = stages.findIndex((st) => st.getBoundingClientRect().right > right);
      const hidden = first < 0 ? [] : stages.slice(first);
      hidden.forEach((st) => st.classList.add('is-cut'));
      const names = hidden.map((st) => [...st.querySelectorAll('.role-name')].map((r) => r.textContent ?? '').join(' + ')).join(' → ');
      setCut((c) => (c.n === hidden.length && c.names === names ? c : { n: hidden.length, names }));
    };
    measure();
    // 收起后自己会变窄，所以也看外层：外层变宽时把收起的放回来
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    if (el.parentElement) ro.observe(el.parentElement);
    return () => ro.disconnect();
  }, [deps]);
  return (
    <>
      <div ref={box} className="strip-pills" onClickCapture={onClickCapture}>{children}</div>
      {cut.n > 0 && (
        <button type="button" className="strip-more" title={cut.names} aria-label={t('strip.more', { n: cut.n })} onClick={onMore}>+{cut.n}</button>
      )}
    </>
  );
}

// ---------- 运行中的流程条 ----------

/**
 * 运行中的流程条：和对话顶部的接力条一样（模型名、实时连线、勾、转圈、×N、轮数），流程名收起（在展开按钮的悬停提示里）。点不了。
 * 放不下时逐级退让：① 紧凑小标签（不显示模型名）② 还放不下就横向裁切、边缘淡出，在跑的那一步留在视野里。
 * 记下完整小标签要多宽，够了再换回来
 */
function RunStrip({ run, chev }: { run: ComposerRun; chev: ReactNode }) {
  const track = useRef<HTMLDivElement>(null);
  const [compact, setCompact] = useState(false);
  const [over, setOver] = useState(false);
  const [shift, setShift] = useState(0);
  const [atEnd, setAtEnd] = useState(false);
  const need = useRef(0);
  const liveKey = run.steps.map((_, i) => run.status[i] ?? '').join(',');
  useLayoutEffect(() => {
    const tr = track.current;
    const body = tr?.parentElement;
    if (!tr || !body) return;
    const fit = () => {
      const relay = tr.querySelector<HTMLElement>('.relay');
      if (!relay) return;
      // 轨道能用多宽：去掉右边的按钮和一个 8px 间距（读屏用的名字不占地方）
      let side = 8;
      for (const el of body.children) if (el !== tr && !el.classList.contains('sr-only')) side += (el as HTMLElement).offsetWidth;
      const room = body.clientWidth - side;
      const w = relay.offsetWidth;
      if (!compact) {
        need.current = w;
        if (w > room) { setCompact(true); return; }
      } else if (need.current && need.current <= room) { setCompact(false); return; }
      // 第二级：横向裁切
      const tw = tr.clientWidth;
      const isOver = w > tw + 1;
      setOver(isOver);
      if (!isOver) { setShift(0); setAtEnd(false); return; }
      const box = relay.getBoundingClientRect();
      const pills = [...relay.querySelectorAll<HTMLElement>('.step-pill')];
      const liveEl = pills.find((x) => x.classList.contains('is-running') || x.classList.contains('is-waiting'))
        ?? pills.filter((x) => x.classList.contains('is-done')).pop();
      // 并行段整组（连同 ×N）都要留在视野里
      const unit = liveEl?.closest<HTMLElement>('.step-par') ?? liveEl;
      const right = unit ? unit.getBoundingClientRect().right - box.left + 24 : 0;
      const max = Math.round(w - tw);
      const s = Math.min(Math.max(0, Math.round(right - tw)), max);
      setShift(s);
      setAtEnd(s >= max);
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(body);
    ro.observe(tr);
    const relay = tr.querySelector<HTMLElement>('.relay');
    if (relay) ro.observe(relay);
    return () => ro.disconnect();
  }, [compact, run.steps, liveKey]);
  return (
    <>
      {/* 运行中流程名收起（和对话顶部一样）；名字在右边展开按钮的悬停提示里，一句话说明在展开的流程图底下 */}
      <span className="sr-only">{run.name}</span>
      <div ref={track}
        className={`strip-track run-track${over ? ' over' : ''}${shift > 0 ? ' shifted' : ''}${over && atEnd ? ' at-end' : ''}`} style={{ ['--shift' as any]: `${shift}px` }}>
        <RelayRail steps={run.steps} mode={compact ? 'strip' : 'transcript'} status={run.status} ran={run.ran} round={run.round} maxLoops={run.maxLoops} />
      </div>
      <span className="strip-right">{chev}</span>
    </>
  );
}

// ---------- 输入框 ----------

/** 正在运行的流程（任务页传进来）：流程条显示这次运行的流程和每一步的状态 */
export interface ComposerRun {
  id: string;
  name: string;
  steps: FlowStep[];
  maxLoops: number;
  status: Record<number, RailStatus>;
  /** 跑过的步骤实际用的模型（按下标） */
  ran?: Record<number, string>;
  round?: RailRound;
}

export function Composer({ state, task, projectPath, busyAgents, onSend, onCompare, activeFlow, setActiveFlow, onOpenCanvas, ensureTask, canAttach, onErr, onOpenFile, draft, onDesign, autoSend, onAutoSent, run, onChoice, followFlow }: {
  /** 按任务上一次的选择换选中的流程（不算用户自己选的）；undefined = 回到用户自己选的流程 */
  followFlow?: (id: string | null | undefined) => void;
  /** 当前的选择变了（还没有任务时也报）：新建任务时交给新任务的输入框 */
  onChoice?: (c: ComposerChoice) => void;
  /** 正在运行的流程：有它时流程条和展开的流程图显示它（可能和当前选中的流程不同） */
  run?: ComposerRun | null;
  /** “先设计流程”开着时：把任务交给画布设计流程 */
  onDesign?: (text: string) => void;
  /** 在画布里设计好流程后回来：直接用这段话发送（n 每次加一） */
  autoSend?: { text: string; n: number; flow: Flow } | null;
  onAutoSent?: () => void;
  state: AppState;
  task: Task | null;
  /** 还没有任务时选中的项目（看是不是 SSH 项目） */
  projectPath?: string | null;
  /** 还没有任务时先建一个（上传附件要用）；hint = 输入框里的话（独立副本的分支名从它起） */
  ensureTask: (hint?: string) => Promise<string | null>;
  canAttach: boolean;
  onErr: (e: unknown) => void;
  onOpenFile?: (path: string) => void;
  busyAgents: AgentId[];
  onSend: (text: string, plan: SendPlan) => Promise<boolean>;
  onCompare: (text: string) => Promise<boolean>;
  activeFlow: Flow | null;
  setActiveFlow: (id: string | null) => void;
  onOpenCanvas: (flow: Flow) => void;
  /** 编辑以前发过的消息：把文字放回输入框（n 每次加一，同样的文字也会再放一次） */
  draft?: { text: string; n: number } | null;
}) {
  const { t } = useT();
  const s = state.settings;
  const stopKey = useShortcutLabel('task.stop');
  const [text, setText] = useState('');
  // SSH 项目：用户自己添加的 ACP agent 只在本机运行，不能选（还没有任务时看选中的项目）
  const ssh = task ? task.env?.kind === 'ssh' : !!(projectPath && sshHostOf(projectPath));
  const available = useMemo(() => new Set(state.agents.filter((a) => a.health !== 'missing' && !sshBlocked(ssh, a.id)).map((a) => a.id)), [state.agents, ssh]);
  // 设置里的默认执行者、审查者在这里用不了（SSH 项目里的自定义 agent）：换成第一个能用的 / 不审查，免得发送按钮灰着又不知道为什么
  const executorHere = (a: AgentId): AgentId => (sshBlocked(ssh, a) ? [...available][0] ?? a : a);
  const reviewerHere = (a: AgentId | null): AgentId | null => (a && sshBlocked(ssh, a) ? null : a);
  // 打开任务时从这个任务上一次的选择开始（单个代理 / 同时问所有代理 / 已保存的流程），见 composerChoice.ts
  const [start] = useState(() => (task ? startChoice(task, state.flows, available, executorHere(s.executor)) : null));
  const [agent, setAgent] = useState<AgentId>(start?.agent ?? executorHere(s.executor));
  const [reviewer, setReviewerState] = useState<AgentId | null>(start?.reviewer !== undefined ? start.reviewer : s.autoReview ? reviewerHere(s.reviewer) : null);
  // 审查者是不是这个任务自己的（用户在这里选的，或按任务上一次的选择设的）；不是时只是设置里的，不记进任务的选择
  const reviewerPicked = useRef(start?.reviewer !== undefined);
  // 用户自己改过选择（执行者、审查、同时问所有代理、流程）：之后才把选择记给这个任务
  const touched = useRef(false);
  // 审查开关会记住：下次新建任务时还是这个选择
  const setReviewer = (a: AgentId | null) => {
    touched.current = true;
    reviewerPicked.current = true;
    setReviewerState(a);
    api.settings(a ? { autoReview: true, reviewer: a } : { autoReview: false });
  };
  // 所有代理同时回答（并排比较）：只在这个输入框里有效
  const [askAll, setAskAll] = useState(start?.mode === 'all');
  // 点了“使用”的识别结果：当作这条草稿的流程（不存进已保存的流程）
  const [usedFlow, setUsedFlow] = useState<Flow | null>(null);
  const [sending, setSending] = useState(false);
  const [ignoreRoute, setIgnoreRoute] = useState(false);
  const [settledText, setSettledText] = useState('');
  const ref = useRef<HTMLTextAreaElement>(null);
  const catalogs = useAllModels();

  // 设置里改了默认执行者 / 审查才跟着改（挂载时不改，免得盖掉这个任务上一次的选择）
  const execWas = useRef(s.executor);
  useEffect(() => { if (execWas.current === s.executor) return; execWas.current = s.executor; setAgent(executorHere(s.executor)); }, [s.executor]);
  useEffect(() => {
    if (!draft) return;
    setText(draft.text);
    const el = ref.current;
    if (el) { el.focus(); requestAnimationFrame(() => { el.setSelectionRange(el.value.length, el.value.length); }); }
  }, [draft]);
  const reviewWas = useRef(`${s.autoReview}:${s.reviewer}`);
  useEffect(() => {
    const k = `${s.autoReview}:${s.reviewer}`;
    if (reviewWas.current === k) return;
    reviewWas.current = k;
    const v = s.autoReview ? reviewerHere(s.reviewer) : null;
    // 是别处改的设置（不是这里刚选的）：审查又跟着设置走
    if (v !== reviewer) reviewerPicked.current = false;
    setReviewerState(v);
  }, [s.autoReview, s.reviewer]);
  useEffect(() => {
    if (reviewer === agent) setReviewerState([...available].find((a) => a !== agent) ?? null);
  }, [agent]);
  // 嵌在 VS Code 里：界面是自己加载出来的（窗口刚开、视图换边、服务重连），焦点不在这里时不去抢，不然正在编辑器里打的字会跑到这儿来
  useEffect(() => { if (!embed || document.hasFocus()) ref.current?.focus(); }, [task?.id]);
  useEffect(() => { if (!text.trim()) setIgnoreRoute(false); }, [text]);
  // 停止输入 600ms 后才显示识别结果，打字时流程条不闪
  useEffect(() => { const id = window.setTimeout(() => setSettledText(text), 600); return () => window.clearTimeout(id); }, [text]);
  // 打开流程页（默认 Ctrl/⌘ + Shift + F）由 App 的快捷键处理

  // 任务（第一次）拿到时：按它上一次的选择设好，App 里选中的流程也跟着它（不是流程时清掉，免得别的任务选的流程带过来）；
  // 任务还没有选择（空任务）时回到用户自己选的流程。每次挂载只做一次，之后用户自己改的一直保留
  const seeded = useRef(false);
  useEffect(() => {
    if (seeded.current || !task) return;
    seeded.current = true;
    const c = startChoice(task, state.flows, available, executorHere(s.executor));
    if (!c) {
      // 空任务：挂载时还不知道是 SSH 项目的话，这里把用不了的执行者、审查者换掉
      if (sshBlocked(ssh, agent)) setAgent(executorHere(agent));
      if (reviewer && sshBlocked(ssh, reviewer)) setReviewerState(null);
      followFlow?.(undefined);
      return;
    }
    setAskAll(c.mode === 'all');
    if (c.agent) setAgent(c.agent);
    if (c.reviewer !== undefined) { setReviewerState(c.reviewer); reviewerPicked.current = true; }
    const fid = c.mode === 'flow' ? c.flowId ?? null : null;
    if ((activeFlow?.id ?? null) !== fid) (followFlow ?? setActiveFlow)(fid);
  }, [task?.id]);
  // 当前的选择（审查者只在是这个任务自己的时候带上，否则用设置里的）
  const choiceNow = (): ComposerChoice => {
    const rev = reviewerPicked.current ? { reviewer } : {};
    return activeFlow ? { mode: 'flow', flowId: activeFlow.id, agent, ...rev } : { mode: askAll ? 'all' : 'single', agent, ...rev };
  };
  // 用户改过之后记下来（连同最后一次运行的 mark）：切换任务再回来时还是它，之后又运行了就按运行。
  // 新任务也报给 TaskView：第一次发送新建任务后输入框重新挂载时用它
  useEffect(() => {
    const c = choiceNow();
    onChoice?.(c);
    if (task && seeded.current && touched.current) rememberChoice(task.id, c, cycleMark(task));
  }, [task?.id, activeFlow?.id, askAll, agent, reviewer, s.autoReview, s.reviewer]);

  const flow = activeFlow ?? usedFlow;
  const steps = useMemo(() => (flow ? compileFlow(flow, s.customRoles) : []), [flow, s.customRoles]);
  const designing = !!s.designFirst && !flow && !askAll && !!onDesign;
  const mode: Mode = flow ? 'flow' : askAll ? 'all' : designing ? 'design' : 'single';

  // 理解层：从描述里识别“谁做什么”
  const route = useMemo(() => {
    if (!s.routing || flow || askAll || designing || !text.trim()) return null;
    const r = routePrompt(text, {
      executor: agent, reviewer,
      catalogs: Object.fromEntries(Object.entries(catalogs).map(([a, c]) => [a, c!.models])),
    });
    // 描述里点名了 agent 就显示识别结果（即使和选择器一样），让人知道它被正确理解了
    return r.matched ? r : null;
  }, [text, agent, reviewer, s.routing, flow, askAll, designing, catalogs]);
  // 发送的内容只跟流程条上看得到的一致：停顿 600ms、显示出“识别到”之后才按流程发
  const showRoute = !!route && settledText === text;
  const routed = route && showRoute && !ignoreRoute ? route : null;

  const resize = () => {
    const el = ref.current;
    if (!el) return;
    // 高度只随文字变（2–9 行，CSS 里限制），之后在框里滚动
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  };
  useEffect(resize, [text]);
  // 宽度变了（开关侧栏、窗口缩放）也重新算高度；只看宽度，免得和 resize() 自己改的高度互相触发
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    let w = el.clientWidth;
    const ro = new ResizeObserver(() => {
      if (el.clientWidth === w) return;
      w = el.clientWidth;
      resize();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const firstAgent = flow ? steps[0]?.agent : routed ? routed.steps[0].agent : agent;
  // 任务在跑：有 agent 在运行，或流程还没走完（两步之间服务端在算改动、开工作区）；在等回答时不算
  const waiting = !!run && Object.values(run.status).includes('waiting');
  const running = !!task && (busyAgents.length > 0 || (!!run && !waiting));
  const busy = running || (!!firstAgent && busyAgents.includes(firstAgent));
  // 还没发出的文件批注：随这条消息一起交给 agent（只发批注时可以不写文字）
  const pendingNotes = (task?.annotations ?? []).filter((a) => !a.sentIn);
  const pendingFiles = (task?.attachments ?? []).filter((a) => !a.sentIn);
  const [uploading, setUploading] = useState<string[]>([]);
  const [dragging, setDragging] = useState(false);
  const upload = async (files: File[]) => {
    if (!files.length) return;
    const id = await ensureTask(text).catch((e) => { onErr(e); return null; });
    if (!id) return;
    for (const f of files) {
      // 剪贴板里的截图都叫 image.png：换成带时间的名字
      const name = !f.name || /^image\.\w+$/i.test(f.name) ? `pasted-${new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '')}.${(f.type.split('/')[1] || 'png').replace('jpeg', 'jpg')}` : f.name;
      setUploading((u) => [...u, name]);
      try { await api.uploadAttachment(id, f, name); }
      catch (e) { onErr(e); }
      finally { setUploading((u) => { const i = u.indexOf(name); return i < 0 ? u : [...u.slice(0, i), ...u.slice(i + 1)]; }); }
    }
    // 上传要一会儿：嵌在 VS Code 里时人可能已经回编辑器打字了，焦点不在这儿就不去抢
    if (!embed || document.hasFocus()) ref.current?.focus();
  };
  // 最后一条 agent 回复里的下一步建议（还在运行、在等回答、有待发批注时不显示）
  const suggestion = useMemo(() => {
    if (!task || busy || pendingNotes.length || pendingFiles.length) return null;
    // 从最后往前找到上一条用户消息为止（审查跟在执行后面时，用执行者的建议）
    for (const m of [...task.messages].reverse()) {
      if (m.kind === 'user') return null;
      if (m.kind !== 'agent') continue;
      if (m.status === 'running' || (m.question && !m.question.answer)) return null;
      if (m.suggestion) return m.suggestion;
    }
    return null;
  }, [task?.messages, busy, pendingNotes.length, pendingFiles.length]);
  const canSend = askAll
    ? !!text.trim() && !uploading.length && !sending
    : (!!text.trim() || pendingNotes.length > 0 || pendingFiles.length > 0) && !uploading.length && !sending && !busy && !!firstAgent && available.has(firstAgent);

  const plan = (): SendPlan => {
    if (flow) return { kind: 'flow', flow, source: activeFlow ? 'manual' : 'auto' };
    if (routed) return { kind: 'flow', flow: flowFromSteps(routed.steps, '', s.maxLoops, s.lang, s.customRoles), source: 'auto' };
    return { kind: 'simple', agent, reviewer };
  };

  const submit = async (kind: 'send' | 'compare', override?: string, withFlow?: Flow) => {
    const body = (override ?? text).trim();
    if ((!body && !(kind === 'send' && (pendingNotes.length || pendingFiles.length))) || sending || uploading.length) return;
    // 先设计流程：把任务带到画布，设计好后回来再发送
    if (kind === 'send' && designing && override == null && body) { onDesign!(body); return; }
    // 刚打完字就按发送、识别结果还没显示：先把它显示出来，再按一次才发
    if (kind === 'send' && override == null && route && !showRoute && !ignoreRoute) { setSettledText(text); return; }
    setSending(true);
    const ok = kind === 'send' ? await onSend(body, withFlow ? { kind: 'flow', flow: withFlow, source: 'manual' } : plan()) : await onCompare(body);
    setSending(false);
    if (ok) { setText(''); setUsedFlow(null); }
  };
  const send = () => submit(askAll ? 'compare' : 'send');
  useEffect(() => {
    if (!autoSend) return;
    onAutoSent?.();
    setText(autoSend.text);
    submit('send', autoSend.text, autoSend.flow);
  }, [autoSend?.n]);

  const insert = (snippet: string) => {
    const el = ref.current;
    const pos = el?.selectionStart ?? text.length;
    const next = `${text.slice(0, pos)}${text && !/\s$/.test(text.slice(0, pos)) ? ' ' : ''}${snippet} ${text.slice(pos)}`;
    setText(next);
    requestAnimationFrame(() => el?.focus());
  };

  // ---------- 模式切换（流程菜单） ----------
  const clearFlow = () => { touched.current = true; setActiveFlow(null); setUsedFlow(null); };
  const designOff = () => { if (s.designFirst) api.settings({ designFirst: false }); };
  const goSingle = () => { clearFlow(); setAskAll(false); designOff(); };
  const pickReviewer = (a: AgentId | null) => { goSingle(); setReviewer(a); };
  const goAskAll = () => { clearFlow(); setAskAll(true); designOff(); };
  const setDesignFirst = (v: boolean) => {
    if (v) { clearFlow(); setAskAll(false); }
    api.settings({ designFirst: v });
  };
  const pickFlow = (id: string) => { touched.current = true; setUsedFlow(null); setAskAll(false); setActiveFlow(id); };
  const pickAgent = (a: AgentId) => { touched.current = true; setAgent(a); };
  const newFlow = () => onOpenCanvas({ id: uid(), name: t('flows.untitled'), nodes: [], frames: [], edges: [], maxLoops: s.maxLoops ?? 2, updatedAt: Date.now(), autoName: true });

  // ---------- 流程条上某一步的模型 ----------
  const strip = useRef<HTMLDivElement>(null);
  const wrap = useRef<HTMLDivElement>(null);
  // 模型菜单开在哪：流程条上的小标签（in: 'strip'），或展开的流程图里的卡片（in: 'mini'，相对 .fmini 定位）
  const [stepMenu, setStepMenu] = useState<{ i: number; in: 'strip' | 'mini'; left: number; top?: number; width: number; height?: number; anchor: 'top-left' | 'top-right' } | null>(null);
  const pillAt = useRef<{ left: number; width: number } | null>(null);
  const closedAt = useRef<{ i: number; at: number } | null>(null);
  useEffect(() => { setStepMenu(null); }, [flow?.id]);
  const openStep = (i: number) => {
    // 点同一个小标签：mousedown 已经把菜单关了，这次 click 不要再打开
    const c = closedAt.current;
    if (c && c.i === i && Date.now() - c.at < 400) return;
    const at = pillAt.current;
    const box = strip.current?.getBoundingClientRect();
    if (!at || !box) return;
    // 右边放不下就和小标签右边对齐（向左上打开）
    const overflowRight = box.left + at.left + STEP_MENU_W + 8 > window.innerWidth;
    setStepMenu({ i, in: 'strip', ...at, anchor: overflowRight ? 'top-right' : 'top-left' });
  };
  /** 展开的流程图里点某一步的卡片：菜单开在卡片上方 */
  const openMiniStep = (i: number, el: HTMLElement) => {
    const c = closedAt.current;
    if (c && c.i === i && Date.now() - c.at < 400) return;
    const panel = el.closest<HTMLElement>('.fmini');
    if (!panel) return;
    const box = panel.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    const overflowRight = r.left + STEP_MENU_W + 8 > window.innerWidth;
    setStepMenu({ i, in: 'mini', left: r.left - box.left, top: r.top - box.top, width: r.width, height: r.height, anchor: overflowRight ? 'top-right' : 'top-left' });
  };
  const closeStep = (reason?: CloseReason) => {
    if (stepMenu) closedAt.current = { i: stepMenu.i, at: Date.now() };
    const pill = () => (!stepMenu ? undefined
      : stepMenu.in === 'mini' ? wrap.current?.querySelector<HTMLElement>(`.fmini button.fm-node[data-step="${stepMenu.i}"]`) ?? undefined
        : strip.current?.querySelectorAll<HTMLElement>('.step-pill')?.[stepMenu.i]);
    if (reason === 'escape') pill()?.focus();
    // 选了一项：菜单卸掉后焦点落在 body 上时还给这一步的按钮
    else if (reason === 'pick') requestAnimationFrame(() => {
      const a = document.activeElement;
      if (!a || a === document.body) pill()?.focus();
    });
    setStepMenu(null);
  };
  const setStepModel = (i: number, v: ModelChoice) => {
    const st = steps[i];
    if (!flow || !st) return;
    const next: Flow = {
      ...flow, updatedAt: Date.now(),
      nodes: flow.nodes.map((n) => (n.id === st.nodeId ? { ...n, model: v.model, effort: v.effort, fast: !!v.fast, ultracode: v.ultracode ? true : undefined } : n)),
    };
    // 流程库里的流程和别的流程错开；没保存的（识别出来直接用的）只用基础名字，和运行时显示的一样
    if (next.autoName && next.nodes.length) {
      next.name = activeFlow ? uniqueFlowName(next, state.flows, s.lang, s.customRoles) : flowName(compileFlow(next, s.customRoles), next.maxLoops, s.lang, s.customRoles);
    }
    if (activeFlow) api.saveFlow(next).catch(onErr);
    else setUsedFlow(next);
  };

  // ---------- 流程条 ----------
  const fm = useToggle<HTMLButtonElement>();
  const lang = s.lang;
  const reviewParts = t('strip.reviewBy', { agent: '\u0000' }).split('\u0000');
  // 展开的流程图：画哪一份步骤（运行中的流程优先，其次选中的流程、识别到的流程）
  const [miniOpen, setMiniOpenState] = useState(readMiniOpen);
  const setMiniOpen = (v: boolean) => { setMiniOpenState(v); saveMiniOpen(v); };
  const detected = !!route && showRoute && !ignoreRoute;
  const mini = run ? { steps: run.steps, maxLoops: run.maxLoops }
    : flow ? { steps, maxLoops: flow.maxLoops }
      : detected ? { steps: route!.steps, maxLoops: s.maxLoops ?? 2 } : null;
  const hasMini = !!mini && mini.steps.length > 0;
  // 展开时只留流程图（下面的条收起），条上的按钮搬到流程图的右上角
  const expanded = hasMini && miniOpen;
  // 展开动画走完后才让流程图不裁切（顶上那行的流程菜单向上弹出，不被切掉）
  const [settled, setSettled] = useState(false);
  useEffect(() => {
    // 换了位置（条 ↔ 流程图）：开着的模型菜单关掉
    setStepMenu(null);
    if (!expanded) { setSettled(false); return; }
    const id = window.setTimeout(() => setSettled(true), 220);
    return () => window.clearTimeout(id);
  }, [expanded]);
  // 展开 / 收起后箭头换了位置（条上 ↔ 流程图顶上）：用键盘点的，焦点跟到新的箭头上
  const chevFocus = useRef(false);
  useEffect(() => {
    if (!chevFocus.current) return;
    chevFocus.current = false;
    requestAnimationFrame(() => wrap.current?.querySelector<HTMLElement>(expanded ? '.fmini-head .strip-chev' : '.flow-strip .strip-chev')?.focus());
  }, [expanded]);
  const chevLabel = miniOpen ? t('mini.collapse') : t('mini.expand');
  const chev = hasMini ? (
    // 运行中条上不显示流程名：名字放在这个按钮的悬停提示里
    <button type="button" className="strip-x strip-chev" aria-expanded={miniOpen} aria-label={chevLabel}
      title={run ? `${run.name}\n${chevLabel}` : chevLabel}
      onClick={(e) => { chevFocus.current = document.activeElement === e.currentTarget; setMiniOpen(!miniOpen); }}>
      <Icon name="chevronDown" size={12} />
    </button>
  ) : null;
  let stripKey: string;
  let body: ReactNode;
  /** 展开时流程图顶上的一行：左边名字（运行中收起），右边和条上一样的按钮 */
  let head: ReactNode = null;
  if (run) {
    // 运行中：和对话顶部的接力条一样显示这次运行的每一步（不能在这里改，点不了）；换了一次运行就重新挂载
    stripKey = `run:${run.id}`;
    body = <RunStrip key={run.id} run={run} chev={chev} />;
    head = <><span className="sr-only">{run.name}</span><span className="strip-right">{chev}</span></>;
  } else if (flow) {
    stripKey = `flow:${flow.id}`;
    const name = (
      <button ref={fm.btn} type="button" className="strip-btn strip-name" aria-haspopup="menu" aria-expanded={fm.open}
        title={flowSentence(steps, flow.maxLoops, lang)} onClick={() => fm.setOpen(!fm.open)}>
        <Icon name="route" size={14} /><span className="ellipsis">{flow.name}</span>
      </button>
    );
    const right = (
      <span className="strip-right">
        {chev}
        <button type="button" className="strip-btn strip-edit" onClick={() => onOpenCanvas(flow)}>{t('strip.edit')}</button>
        <button type="button" className="strip-x" aria-label={t('route.clearFlow')} title={t('route.clearFlow')} onClick={clearFlow}><Icon name="x" size={12} /></button>
      </span>
    );
    head = <>{name}{right}</>;
    body = (
      <>
        {name}
        <span className="strip-div" aria-hidden="true" />
        <StripPills deps={steps} onMore={() => onOpenCanvas(flow)}
          onClickCapture={(e) => {
            const pill = (e.target as HTMLElement).closest<HTMLElement>('.step-pill');
            const box = strip.current?.getBoundingClientRect();
            if (!pill || !box) return;
            const r = pill.getBoundingClientRect();
            pillAt.current = { left: r.left - box.left, width: r.width };
          }}>
          <RelayRail steps={steps} mode="strip" maxLoops={flow.maxLoops} current={stepMenu?.i} onStep={openStep} />
        </StripPills>
        {right}
      </>
    );
  } else if (designing) {
    stripKey = 'design';
    body = (
      <>
        <button ref={fm.btn} type="button" className="strip-btn strip-design" aria-haspopup="menu" aria-expanded={fm.open}
          title={t('composer.designFirstHint')} onClick={() => fm.setOpen(!fm.open)}>
          <Icon name="route" size={14} /><span className="strip-strong">{t('strip.designFirst')}</span>
        </button>
        <span className="strip-hint ellipsis">· {t('strip.designHint')}</span>
        <span className="strip-right">
          <Switch checked label={t('composer.designFirst')} onChange={(v) => setDesignFirst(v)} />
        </span>
      </>
    );
  } else if (route && detected) {
    stripKey = 'detected';
    const label = <span className="strip-label">{t('strip.detected')}</span>;
    const right = (
      <span className="strip-right">
        {chev}
        <button type="button" className="strip-btn strong" onClick={() => setUsedFlow(flowFromSteps(route.steps, '', s.maxLoops, s.lang, s.customRoles))}>{t('strip.use')}</button>
        <button type="button" className="strip-btn strip-canvas" onClick={() => onOpenCanvas(flowFromSteps(route.steps, '', s.maxLoops, s.lang, s.customRoles))}>{t('strip.editCanvas')}</button>
        <button type="button" className="strip-btn" onClick={() => setIgnoreRoute(true)}>{t('strip.ignore')}</button>
      </span>
    );
    head = <>{label}{right}</>;
    body = (
      <>
        {label}
        <StripPills deps={route.steps} onMore={() => onOpenCanvas(flowFromSteps(route.steps, '', s.maxLoops, s.lang, s.customRoles))}>
          <RelayRail steps={route.steps} mode="strip" maxLoops={s.maxLoops} />
        </StripPills>
        {right}
      </>
    );
  } else if (route && showRoute && ignoreRoute) {
    stripKey = 'ignored';
    body = (
      <>
        <span className="strip-faint ellipsis">{t('strip.ignored')} ·</span>
        <button type="button" className="strip-btn" onClick={() => setIgnoreRoute(false)}>{t('strip.use')}</button>
      </>
    );
  } else {
    stripKey = askAll ? 'all' : reviewer ? `review:${reviewer}` : 'idle';
    const quiet = !askAll && !reviewer;
    body = (
      <>
        <button ref={fm.btn} type="button" className={`strip-btn strip-mode${quiet ? ' quiet' : ''}`} aria-haspopup="menu" aria-expanded={fm.open}
          onClick={() => fm.setOpen(!fm.open)}>
          {askAll ? (
            <><Icon name="users" size={14} /><span className="ellipsis">{t('strip.everyAgent')}</span></>
          ) : (
            <>
              <Icon name="route" size={14} />
              <span className="strip-mode-text">
                {t('strip.single')}
                {reviewer && (
                  <>
                    <span className="strip-sep" aria-hidden="true">·</span>
                    {reviewParts[0]}<AgentIcon agent={reviewer} size={14} />{agentName(reviewer)}{reviewParts[1] ?? ''}
                  </>
                )}
              </span>
            </>
          )}
          <Icon name="chevronDown" size={10} className="strip-caret" />
        </button>
        {!quiet && (
          <button type="button" className="strip-x" aria-label={askAll ? t('strip.single') : t('composer.reviewOff')} title={askAll ? t('strip.single') : t('composer.reviewOff')}
            onClick={() => { if (askAll) { touched.current = true; setAskAll(false); } else setReviewer(null); }}>
            <Icon name="x" size={12} />
          </button>
        )}
      </>
    );
  }

  // 流程菜单跟着流程名走：展开时在流程图顶上那一行，否则在条上
  const flowMenu = (
    <FlowMenu state={state} open={fm.open} onClose={fm.close} trigger={fm.btn} mode={mode} agent={agent} reviewer={reviewer}
      activeId={activeFlow?.id ?? null} canDesign={!!onDesign} ssh={ssh}
      onSingle={goSingle} onReviewer={pickReviewer} onAskAll={goAskAll} onDesignFirst={setDesignFirst} onPickFlow={pickFlow} onNewFlow={newFlow} />
  );
  const stepNow = stepMenu ? steps[stepMenu.i] : undefined;
  // 某一步的模型菜单：开在条上的小标签上方，或展开的流程图里那张卡片上方（选中的流程、没在跑时才能点；运行中只看）
  const stepMenuEl = stepMenu && stepNow ? (
    <span className="pill-menu-at" style={{ left: stepMenu.left, width: stepMenu.width, ...(stepMenu.top != null ? { top: stepMenu.top, height: stepMenu.height } : {}) }}>
      <ModelMenu agent={stepNow.agent} state={state} open width={STEP_MENU_W} anchor={stepMenu.anchor}
        value={{ model: stepNow.model, effort: stepNow.effort, fast: stepNow.fast, ultracode: stepNow.ultracode }}
        inherit={state.settings.models[stepNow.agent]?.model || undefined} onChange={(v) => setStepModel(stepMenu.i, v)} onClose={closeStep} />
    </span>
  ) : null;
  const placeholder = suggestion ? suggestion
    : pendingNotes.length ? t('annot.composerHint', { n: pendingNotes.length })
    : flow ? t('composer.flowPlaceholder')
    : t('composer.placeholder', { agent: agentName(agent) });
  const hasAttach = pendingFiles.length > 0 || uploading.length > 0 || (!!task && pendingNotes.length > 0);
  // 运行中发送键变成停止键（同时问所有代理时打了字仍可以发送：它们并排回答，不打断这次运行）
  const showStop = running && !(askAll && canSend);
  // 两步之间没有 agent 在跑时也能停：服务端在下一步开始前停下
  const stopWho = busyAgents[0];
  const sendLabel = designing ? t('composer.designSend') : askAll ? t('composer.askAll') : t('composer.send');
  // 展开时条收起（它的按钮在流程图顶上那一行）
  const folded = expanded && !!head;

  return (
    <div className="composer-wrap" ref={wrap}>
      {hasMini && (
        // 向上展开，不改变输入框的高度
        <div className={`fmini-wrap${miniOpen ? ' open' : ''}${settled ? ' settled' : ''}`} aria-hidden={!miniOpen}>
          <div className="fmini-clip">
            <FlowMini steps={mini!.steps} maxLoops={mini!.maxLoops} status={run?.status} ran={run?.ran} round={run?.round} edge={edgeStyleOf(s)}
              head={head ? <div className="fmini-head" key={stripKey}>{head}{expanded && flowMenu}</div> : null}
              onStep={expanded && !run && flow ? openMiniStep : undefined}
              current={stepMenu?.in === 'mini' ? stepMenu.i : undefined}
              overlay={stepMenu?.in === 'mini' && stepNow ? stepMenuEl : null} />
          </div>
        </div>
      )}
      {/* 展开 / 收起时条和流程图顶上那行都一直挂着，只做淡入淡出和高度过渡：不重新挂载，切换时不会弹一下 */}
      <div className={`flow-strip${folded ? ' is-folded' : ''}`} ref={strip} aria-hidden={folded ? true : undefined}>
        <div className="strip-body" key={stripKey} {...{ inert: folded ? '' : undefined }}>{body}</div>
        {stepMenu?.in === 'strip' && stepNow && stepMenuEl}
        {!folded && flowMenu}
      </div>
      <div className={`composer${dragging ? ' dragging' : ''}`}
        onDragOver={(e) => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); setDragging(true); } }}
        onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragging(false); }}
        onDrop={(e) => {
          if (!e.dataTransfer.files.length) return;
          e.preventDefault(); setDragging(false);
          upload([...e.dataTransfer.files]);
        }}>
        {dragging && <div className="drop-hint" aria-hidden="true"><Icon name="paperclip" size={14} />{t('composer.drop')}</div>}
        {hasAttach && <AttachStrip task={task} items={pendingFiles} uploading={uploading} notes={pendingNotes} onOpen={onOpenFile} />}
        <label htmlFor="aga-prompt" className="sr-only">{t('composer.label')}</label>
        <div className="prompt-wrap">
          <textarea
            id="aga-prompt" ref={ref} rows={2} value={text}
            placeholder={placeholder}
            className={suggestion && !text ? 'has-suggestion' : undefined}
            onChange={(e) => setText(e.target.value)}
            onPaste={(e) => {
              // 粘贴图片或文件：作为附件；纯文字照常粘贴
              const files = [...e.clipboardData.files];
              if (!files.length) return;
              e.preventDefault();
              upload(files);
            }}
            onKeyDown={(e) => {
              // 输入框是空的、有下一步建议时：Tab 填入建议
              if (e.key === 'Tab' && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey && !text && suggestion) {
                e.preventDefault();
                setText(suggestion);
                return;
              }
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                // Ctrl/⌘+Enter 发送时，单独的 Enter 是换行
                const mod = e.ctrlKey || e.metaKey;
                if (s.sendKey === 'mod-enter' && !mod) return;
                e.preventDefault();
                if (canSend) send();
              }
            }}
          />
          {suggestion && !text && <kbd className="tab-hint" aria-hidden="true">Tab</kbd>}
        </div>
        <div className="bar">
          {/* 一行，不换行：窄时先收起文字（见 composer.css 的容器查询） */}
          <div className="bar-left">
            <AttachMenu task={task} disabled={!task && !canAttach} onUpload={upload} onPick={(p) => insert(`@${p}`)} />
            <PermissionPicker value={s.permission} />
            {mode !== 'flow' && mode !== 'all' && <AgentPicker agent={agent} setAgent={pickAgent} state={state} ssh={ssh} />}
          </div>
          <div className="bar-right">
            {/* 模型按钮跟着旁边的执行者走（识别到的每一步的模型在流程条上） */}
            {mode !== 'flow' && mode !== 'all' && (
              <ModelChip agent={agent} state={state} hotkey
                value={s.models[agent] ?? { model: '', effort: '' }}
                onChange={(v) => api.settings({ models: { [agent]: v } })} />
            )}
            {showStop ? (
              <button type="button" className="send-btn stop" aria-label={t('task.stop')}
                title={`${stopWho ? `${t('composer.busy', { agent: agentName(stopWho) })} · ` : ''}${t('task.stop')}${stopKey ? ` (${stopKey})` : ''}`}
                onClick={() => api.stop(task!.id).catch(onErr)}>
                <span className="stop-sq" aria-hidden="true" />
              </button>
            ) : (
              <button type="button" className={`send-btn${canSend ? ' ready' : ''}`} aria-label={sendLabel} title={sendLabel}
                disabled={!canSend} onClick={send}>
                <Icon name={designing ? 'route' : 'arrowUp'} size={16} />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
