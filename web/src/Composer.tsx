// 输入框：仿照 Codex 的布局——左边“+”和授权档位，右边模型·强度和发送。
import { useEffect, useMemo, useRef, useState } from 'react';
import { compileFlow, flowFromSteps } from '../../shared/flow.ts';
import { routePrompt } from '../../shared/router.ts';
import type { AgentId, AppState, Attachment, FileEntry, Flow, ModelCatalog, ModelChoice, ModelOption, PermissionMode, Task } from '../../shared/types.ts';
import { AGENT_IDS } from '../../shared/types.ts';
import { api, useAllModels, useModels } from './api.ts';
import { useT } from './i18n.ts';
import { StepPills } from './Messages.tsx';
import { FileTile } from './Files.tsx';
import { AgentIcon, Icon, Popover, Switch, agentName } from './ui.tsx';

// ---------- 授权档位 ----------

const PERMS: { id: PermissionMode; icon: string; danger?: boolean }[] = [
  { id: 'ask', icon: 'hand' },
  { id: 'auto', icon: 'shieldCheck' },
  { id: 'full', icon: 'alert', danger: true },
];

function PermissionPicker({ value }: { value: PermissionMode }) {
  const { t } = useT();
  const [open, setOpen] = useState(false);
  const cur = PERMS.find((p) => p.id === value) ?? PERMS[1];
  return (
    <span className="pop-anchor">
      <button type="button" className={`chip${cur.danger ? ' danger' : ''}`} aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon name={cur.icon} size={14} />{t(`perm.${cur.id}`)}
      </button>
      <Popover open={open} onClose={() => setOpen(false)} anchor="top-left" className="menu-pop wide">
        <div className="pop-title">{t('perm.title')}</div>
        {PERMS.map((p) => (
          <button key={p.id} type="button" className={`menu-item${p.danger ? ' danger' : ''}`} onClick={() => { api.settings({ permission: p.id }); setOpen(false); }}>
            <Icon name={p.icon} size={16} />
            <span className="grow">
              <span className="mi-title">{t(`perm.${p.id}`)}</span>
              <span className="mi-hint">{t(`perm.${p.id}Hint`)}</span>
            </span>
            {value === p.id && <Icon name="check" size={16} />}
          </button>
        ))}
        <div className="pop-note">{t('perm.note')}</div>
      </Popover>
    </span>
  );
}

// ---------- 执行者 ----------

function AgentPicker({ agent, setAgent, state }: { agent: AgentId; setAgent: (a: AgentId) => void; state: AppState }) {
  const { t } = useT();
  const [open, setOpen] = useState(false);
  return (
    <span className="pop-anchor">
      <button type="button" className="chip" aria-expanded={open} aria-label={t('composer.agent')} onClick={() => setOpen(!open)}>
        <AgentIcon agent={agent} size={16} />{agentName(agent)}<Icon name="chevronDown" size={12} />
      </button>
      <Popover open={open} onClose={() => setOpen(false)} anchor="top-left" className="menu-pop">
        <div className="pop-title">{t('composer.agent')}</div>
        {state.agents.map((a) => (
          <button key={a.id} type="button" className="menu-item" disabled={a.health === 'missing'}
            onClick={() => { setAgent(a.id); setOpen(false); }}>
            <AgentIcon agent={a.id} size={18} />
            <span className="grow">{a.name}</span>
            {a.health === 'missing' && <span className="mi-hint">{t('health.missing')}</span>}
            {agent === a.id && <Icon name="check" size={16} />}
          </button>
        ))}
      </Popover>
    </span>
  );
}

// ---------- 审查者 ----------

function ReviewPicker({ agent, reviewer, setReviewer, state }: {
  agent: AgentId; reviewer: AgentId | null; setReviewer: (a: AgentId | null) => void; state: AppState;
}) {
  const { t } = useT();
  const [open, setOpen] = useState(false);
  const options = state.agents.filter((a) => a.id !== agent && a.health !== 'missing');
  // 点一下开关审查；箭头选由谁审查。开着时用上次选的审查者
  const fallback = (state.settings.reviewer && state.settings.reviewer !== agent ? state.settings.reviewer : options[0]?.id) ?? null;
  return (
    <span className="pop-anchor split-chip">
      <button type="button" className={`chip${reviewer ? ' on' : ' off'}`} aria-pressed={!!reviewer}
        title={reviewer ? t('composer.reviewBy', { agent: agentName(reviewer) }) : t('composer.reviewOffHint')}
        onClick={() => setReviewer(reviewer ? null : fallback)}>
        <Icon name="review" size={14} />
        {reviewer ? <><AgentIcon agent={reviewer} size={14} />{t('composer.review')}</> : t('composer.reviewOff')}
      </button>
      <button type="button" className="chip caret" aria-expanded={open} aria-label={t('composer.reviewTitle')} onClick={() => setOpen(!open)}>
        <Icon name="chevronDown" size={12} />
      </button>
      <Popover open={open} onClose={() => setOpen(false)} anchor="top-left" className="menu-pop">
        <div className="pop-title">{t('composer.reviewTitle')}</div>
        {options.map((a) => (
          <button key={a.id} type="button" className="menu-item" onClick={() => { setReviewer(a.id); setOpen(false); }}>
            <AgentIcon agent={a.id} size={18} /><span className="grow">{a.name}</span>
            {reviewer === a.id && <Icon name="check" size={16} />}
          </button>
        ))}
        <button type="button" className="menu-item" onClick={() => { setReviewer(null); setOpen(false); }}>
          <span className="mi-spacer" /><span className="grow col"><span>{t('composer.reviewOff')}</span><span className="mi-hint">{t('composer.reviewOffHint')}</span></span>
          {!reviewer && <Icon name="check" size={16} />}
        </button>
      </Popover>
    </span>
  );
}

// ---------- 模型 · 强度 · 加速 ----------

const effortLabel = (t: ReturnType<typeof useT>['t'], e: string) => {
  const k = `effort.${e}`;
  const s = t(k);
  return s === k ? e : s;
};

/** 选择器里显示的模型和强度：设置里选了就只显示选中的 */
export function visibleModels(all: ModelOption[], keep?: string[]) {
  // 没选时显示常用的（旧版本要在设置里勾选）
  return keep?.length ? all.filter((m) => keep.includes(m.id)) : all.filter((m) => !m.more);
}
export function visibleEfforts(all: string[], keep?: string[]) {
  return keep?.length ? all.filter((e) => keep.includes(e)) : all;
}

/** 当前是否加速：用户选过就用用户的，否则看软件自己的默认 */
export function fastOn(state: AppState, agent: AgentId, catalog: ModelCatalog | null) {
  return state.settings.models[agent]?.fast ?? catalog?.fastDefault ?? false;
}

function ModelPicker({ agent, state }: { agent: AgentId; state: AppState }) {
  const { t } = useT();
  const catalog = useModels(agent);
  const [open, setOpen] = useState(false);
  const choice = state.settings.models[agent] ?? { model: '', effort: '' };
  const all: ModelOption[] = catalog?.models ?? [];
  const models = visibleModels(all, state.settings.visibleModels[agent]);
  const current = all.find((m) => m.id === choice.model);
  const efforts = visibleEfforts((current ?? (choice.model ? undefined : all[0]))?.efforts ?? [], state.settings.visibleEfforts[agent]);
  const label = current?.label ?? (choice.model || t('model.default'));
  const set = (next: Partial<ModelChoice>) => api.settings({ models: { [agent]: { ...choice, ...next } } });
  const canFast = !!catalog?.fast && (current ? current.fast !== false : true);
  const fast = canFast && fastOn(state, agent, catalog);

  return (
    <span className="pop-anchor model-group">
      <button type="button" className={`fast-btn${fast ? ' on' : ''}`} aria-pressed={fast} disabled={!canFast}
        title={`${t('model.fast')} · ${t(`model.fastHint.${agent}`)}`} aria-label={t('model.fast')}
        onClick={() => set({ fast: !fast })}>
        <Icon name={fast ? 'boltFill' : 'bolt'} size={14} />
      </button>
      <button type="button" className="chip model-chip" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span>{label}</span>
        {choice.effort && <span className="effort-tag">{effortLabel(t, choice.effort)}</span>}
        <Icon name="chevronDown" size={12} />
      </button>
      <Popover open={open} onClose={() => setOpen(false)} anchor="top-right" className="model-pop">
        <div className="model-head">
          <AgentIcon agent={agent} size={18} />
          <b className="grow">{agentName(agent)}</b>
          <button type="button" className="icon-btn" title={t('model.reset')} aria-label={t('model.reset')}
            onClick={() => set({ model: '', effort: '', fast: undefined })}>
            <Icon name="reset" size={14} />
          </button>
        </div>
        {!catalog && <div className="pop-note">{t('model.loading')}</div>}
        {catalog?.error && <div className="pop-note">{t('model.error')}</div>}

        <div className="pop-title">{t('model.modelTitle')}</div>
        <div className="model-list">
          <button type="button" className="menu-item" onClick={() => set({ model: '', effort: '' })}>
            <span className="grow"><span className="mi-title">{t('model.default')}</span><span className="mi-hint">{t('model.defaultHint')}</span></span>
            {!choice.model && <Icon name="check" size={16} />}
          </button>
          {models.map((m) => (
            <button key={m.id} type="button" className="menu-item" onClick={() => set({ model: m.id, effort: m.efforts.includes(choice.effort) ? choice.effort : '' })}>
              <span className="grow">{m.hint ? <><span className="mi-title">{m.label}</span><span className="mi-hint">{m.hint}</span></> : m.label}</span>
              {m.fast && catalog?.fast && <Icon name="bolt" size={12} className="muted" />}
              {choice.model === m.id && <Icon name="check" size={16} />}
            </button>
          ))}
        </div>

        {efforts.length > 0 && (
          <>
            <div className="pop-title">{t('model.effortTitle')}</div>
            <div className="effort-seg" role="radiogroup" aria-label={t('model.effortTitle')}>
              <button type="button" role="radio" aria-checked={!choice.effort} onClick={() => set({ effort: '' })}>{t('model.default')}</button>
              {efforts.map((e, i) => (
                <button key={e} type="button" role="radio" aria-checked={choice.effort === e} onClick={() => set({ effort: e })}
                  style={{ ['--lvl' as any]: (i + 1) / efforts.length }}>
                  <span className="lvl-bar" />{effortLabel(t, e)}
                </button>
              ))}
            </div>
          </>
        )}
        {catalog && !catalog.error && current && current.efforts.length === 0 && <div className="pop-note">{t('model.noEffort')}</div>}

        <div className="menu-sep" />
        <div className={`fast-row${canFast ? '' : ' disabled'}`}>
          <Icon name={fast ? 'boltFill' : 'bolt'} size={18} className={`fast-icon ${fast ? 'accent' : 'muted'}`} />
          <span className="grow col">
            <span>{t('model.fast')}</span>
            <span className="small muted">{t(`model.fastHint.${agent}`)}{catalog?.fastDefault && choice.fast === undefined ? ` · ${t('model.fastDefaultOn')}` : ''}</span>
          </span>
          <Switch checked={fast} disabled={!canFast} label={t('model.fast')} onChange={(v) => set({ fast: v })} />
        </div>
        <button type="button" className="pop-link" onClick={() => { setOpen(false); location.hash = '#/settings'; }}>
          <Icon name="gear" size={13} />{t('model.manage')}
        </button>
      </Popover>
    </span>
  );
}

// ---------- 流程：识别出的分工 / 选中的流程 ----------

export type SendPlan =
  | { kind: 'simple'; agent: AgentId; reviewer: AgentId | null }
  | { kind: 'flow'; flow: Flow; source: 'auto' | 'manual' };

function FlowMenu({ state, activeFlow, setActiveFlow }: { state: AppState; activeFlow: Flow | null; setActiveFlow: (id: string | null) => void }) {
  const { t } = useT();
  const [open, setOpen] = useState(false);
  return (
    <span className="pop-anchor">
      <button type="button" className={`chip${activeFlow ? '' : ' off'}`} aria-expanded={open} onClick={() => setOpen(!open)} title={t('route.savedFlows')}>
        <Icon name="flow" size={14} />{activeFlow ? activeFlow.name : t('nav.flows')}
      </button>
      <Popover open={open} onClose={() => setOpen(false)} anchor="top-left" className="menu-pop wide">
        <div className="pop-title">{t('route.savedFlows')}</div>
        {state.flows.map((f) => (
          <button key={f.id} type="button" className="menu-item" onClick={() => { setActiveFlow(f.id); setOpen(false); }}>
            <span className="grow col"><span className="mi-title">{f.name}</span><StepPills steps={compileFlow(f)} compact /></span>
            {activeFlow?.id === f.id && <Icon name="check" size={16} />}
          </button>
        ))}
        {activeFlow && (
          <button type="button" className="menu-item" onClick={() => { setActiveFlow(null); setOpen(false); }}>
            <Icon name="x" size={14} /><span className="grow">{t('route.clearFlow')}</span>
          </button>
        )}
        <div className="menu-sep" />
        <button type="button" className="menu-item" onClick={() => { setOpen(false); location.hash = '#/flows'; }}>
          <Icon name="plus" size={14} /><span className="grow">{t('flows.new')}</span>
        </button>
      </Popover>
    </span>
  );
}

// ---------- 引用文件 ----------

/** “+”：上传文件 / 图片，或引用项目里的文件 */
function AttachMenu({ task, disabled, onUpload, onPick }: { task: Task | null; disabled: boolean; onUpload: (files: File[]) => void; onPick: (path: string) => void }) {
  const { t } = useT();
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<'menu' | 'mention'>('menu');
  const [q, setQ] = useState('');
  const [files, setFiles] = useState<FileEntry[]>([]);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!open || mode !== 'mention' || !task) return;
    const id = window.setTimeout(() => api.files(task.id, q).then(setFiles).catch(() => setFiles([])), 120);
    return () => window.clearTimeout(id);
  }, [open, mode, q, task?.id]);
  const close = () => { setOpen(false); setMode('menu'); setQ(''); };
  return (
    <span className="pop-anchor">
      <button type="button" className="icon-btn round" aria-label={t('composer.attach')} title={t('composer.attach')} disabled={disabled}
        aria-expanded={open} onClick={() => (open ? close() : setOpen(true))}>
        <Icon name="plus" size={16} />
      </button>
      <input ref={input} type="file" multiple hidden onChange={(e) => {
        const list = [...(e.target.files ?? [])];
        e.target.value = '';
        if (list.length) onUpload(list);
      }} />
      <Popover open={open} onClose={close} anchor="top-left" className={`menu-pop${mode === 'mention' ? ' wide' : ''}`}>
        {mode === 'menu' ? (
          <>
            <button type="button" className="menu-item" onClick={() => { close(); input.current?.click(); }}>
              <Icon name="paperclip" size={14} /><span className="grow">{t('composer.upload')}</span>
            </button>
            <button type="button" className="menu-item" disabled={!task} onClick={() => setMode('mention')}>
              <Icon name="at" size={14} /><span className="grow">{t('composer.mention')}</span>
            </button>
          </>
        ) : (
          <>
            <div className="search-row">
              <Icon name="search" size={14} />
              <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('panel.search')} aria-label={t('composer.mention')} />
            </div>
            <div className="file-list">
              {files.slice(0, 50).map((f) => (
                <button key={f.path} type="button" className="menu-item" onClick={() => { onPick(f.path); close(); }}>
                  <Icon name="file" size={14} /><span className="grow mono ellipsis">{f.path}</span>
                </button>
              ))}
              {files.length === 0 && <div className="pop-note">{t('composer.noFiles')}</div>}
            </div>
          </>
        )}
      </Popover>
    </span>
  );
}

/** 输入框上方的附件：图片显示缩略图，其他文件显示类型和文件名 */
function AttachmentChips({ task, items, uploading, onOpen }: { task: Task; items: Attachment[]; uploading: string[]; onOpen?: (path: string) => void }) {
  const { t } = useT();
  return (
    <div className="attach-row">
      {items.map((a) => (
        <span key={a.id} className={`attach-chip${a.image ? ' img' : ''}`} title={a.name}>
          <button type="button" className="attach-open" onClick={() => onOpen?.(a.path)}>
            {a.image
              ? <img src={api.rawUrl(task.id, a.path)} alt={a.name} />
              : <><FileTile path={a.name} size={30} /><span className="attach-name ellipsis">{a.name}</span></>}
          </button>
          <button type="button" className="attach-x" aria-label={`${t('composer.removeAttachment')}: ${a.name}`}
            onClick={() => api.deleteAttachment(task.id, a.id).catch(() => {})}><Icon name="x" size={11} /></button>
        </span>
      ))}
      {uploading.map((name, i) => (
        <span key={`u${i}`} className="attach-chip uploading" title={name}>
          <span className="spinner" aria-hidden="true" /><span className="attach-name ellipsis">{t('composer.uploading')}</span>
        </span>
      ))}
    </div>
  );
}

// ---------- 输入框 ----------

export function Composer({ state, task, busyAgents, onSend, onCompare, activeFlow, setActiveFlow, onOpenCanvas, ensureTask, canAttach, onErr, onOpenFile, draft }: {
  state: AppState;
  task: Task | null;
  /** 还没有任务时先建一个（上传附件要用） */
  ensureTask: () => Promise<string | null>;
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
  const [text, setText] = useState('');
  const [agent, setAgent] = useState<AgentId>(s.executor);
  const [reviewer, setReviewerState] = useState<AgentId | null>(s.autoReview ? s.reviewer : null);
  // 审查开关会记住：下次新建任务时还是这个选择
  const setReviewer = (a: AgentId | null) => {
    setReviewerState(a);
    api.settings(a ? { autoReview: true, reviewer: a } : { autoReview: false });
  };
  const [sending, setSending] = useState(false);
  const [ignoreRoute, setIgnoreRoute] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  const available = useMemo(() => new Set(state.agents.filter((a) => a.health !== 'missing').map((a) => a.id)), [state.agents]);
  const catalogs = useAllModels();

  useEffect(() => { setAgent(s.executor); }, [s.executor]);
  useEffect(() => {
    if (!draft) return;
    setText(draft.text);
    const el = ref.current;
    if (el) { el.focus(); requestAnimationFrame(() => { el.setSelectionRange(el.value.length, el.value.length); }); }
  }, [draft]);
  useEffect(() => { setReviewerState(s.autoReview ? s.reviewer : null); }, [s.autoReview, s.reviewer]);
  useEffect(() => {
    if (reviewer === agent) setReviewerState(AGENT_IDS.find((a) => a !== agent && available.has(a)) ?? null);
  }, [agent]);
  useEffect(() => { ref.current?.focus(); }, [task?.id]);
  useEffect(() => { if (!text.trim()) setIgnoreRoute(false); }, [text]);

  // 理解层：从描述里识别“谁做什么”
  const route = useMemo(() => {
    if (!s.routing || activeFlow || !text.trim()) return null;
    const r = routePrompt(text, {
      executor: agent, reviewer,
      catalogs: Object.fromEntries(Object.entries(catalogs).map(([a, c]) => [a, c!.models])),
    });
    // 描述里点名了 agent 就显示识别结果（即使和选择器一样），让人知道它被正确理解了
    return r.matched ? r : null;
  }, [text, agent, reviewer, s.routing, activeFlow, catalogs]);
  const routed = route && !ignoreRoute ? route : null;

  const resize = () => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(260, el.scrollHeight)}px`;
  };
  useEffect(resize, [text]);

  const firstAgent = activeFlow ? compileFlow(activeFlow)[0]?.agent : routed ? routed.steps[0].agent : agent;
  const busy = !!firstAgent && busyAgents.includes(firstAgent);
  // 还没发出的文件批注：随这条消息一起交给 agent（只发批注时可以不写文字）
  const pendingNotes = (task?.annotations ?? []).filter((a) => !a.sentIn);
  const pendingFiles = (task?.attachments ?? []).filter((a) => !a.sentIn);
  const [uploading, setUploading] = useState<string[]>([]);
  const [dragging, setDragging] = useState(false);
  const upload = async (files: File[]) => {
    if (!files.length) return;
    const id = await ensureTask().catch((e) => { onErr(e); return null; });
    if (!id) return;
    for (const f of files) {
      // 剪贴板里的截图都叫 image.png：换成带时间的名字
      const name = !f.name || /^image\.\w+$/i.test(f.name) ? `pasted-${new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '')}.${(f.type.split('/')[1] || 'png').replace('jpeg', 'jpg')}` : f.name;
      setUploading((u) => [...u, name]);
      try { await api.uploadAttachment(id, f, name); }
      catch (e) { onErr(e); }
      finally { setUploading((u) => { const i = u.indexOf(name); return i < 0 ? u : [...u.slice(0, i), ...u.slice(i + 1)]; }); }
    }
    ref.current?.focus();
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
  const canSend = (!!text.trim() || pendingNotes.length > 0 || pendingFiles.length > 0) && !uploading.length && !sending && !busy && !!firstAgent && available.has(firstAgent);

  const plan = (): SendPlan => {
    if (activeFlow) return { kind: 'flow', flow: activeFlow, source: 'manual' };
    if (routed) return { kind: 'flow', flow: flowFromSteps(routed.steps, '', s.maxLoops, s.lang), source: 'auto' };
    return { kind: 'simple', agent, reviewer };
  };

  const submit = async (kind: 'send' | 'compare') => {
    if ((!text.trim() && !(kind === 'send' && (pendingNotes.length || pendingFiles.length))) || sending || uploading.length) return;
    setSending(true);
    const ok = kind === 'send' ? await onSend(text.trim(), plan()) : await onCompare(text.trim());
    setSending(false);
    if (ok) setText('');
  };

  const insert = (snippet: string) => {
    const el = ref.current;
    const pos = el?.selectionStart ?? text.length;
    const next = `${text.slice(0, pos)}${text && !/\s$/.test(text.slice(0, pos)) ? ' ' : ''}${snippet} ${text.slice(pos)}`;
    setText(next);
    requestAnimationFrame(() => el?.focus());
  };

  return (
    <div className="composer-wrap">
      {(routed || route || activeFlow) && (
        <div className="route-strip" role="status">
          {activeFlow ? (
            <>
              <Icon name="flow" size={14} className="accent" />
              <span className="route-label">{t('route.flowChip', { name: activeFlow.name })}</span>
              <StepPills steps={compileFlow(activeFlow)} compact />
              <span className="spacer" />
              <button type="button" className="link-btn" onClick={() => onOpenCanvas(activeFlow)}>{t('route.editInCanvas')}</button>
              <button type="button" className="icon-btn sm" aria-label={t('route.clearFlow')} title={t('route.clearFlow')} onClick={() => setActiveFlow(null)}><Icon name="x" size={13} /></button>
            </>
          ) : routed ? (
            <>
              <Icon name="route" size={14} className="accent" />
              <span className="route-label">{t('route.detected')}</span>
              <StepPills steps={routed.steps} />
              <span className="spacer" />
              <button type="button" className="link-btn" onClick={() => onOpenCanvas(flowFromSteps(routed.steps, '', s.maxLoops, s.lang))}>{t('route.editInCanvas')}</button>
              <button type="button" className="link-btn muted" onClick={() => setIgnoreRoute(true)}>{t('route.ignore', { agent: agentName(agent) })}</button>
            </>
          ) : (
            <>
              <Icon name="route" size={14} className="muted" />
              <span className="muted small">{t('route.detected')}</span>
              <StepPills steps={route!.steps} compact />
              <span className="spacer" />
              <button type="button" className="link-btn" onClick={() => setIgnoreRoute(false)}>{t('route.useDetected')}</button>
            </>
          )}
        </div>
      )}
      <div className={`composer${dragging ? ' dragging' : ''}`}
        onDragOver={(e) => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); setDragging(true); } }}
        onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragging(false); }}
        onDrop={(e) => {
          if (!e.dataTransfer.files.length) return;
          e.preventDefault(); setDragging(false);
          upload([...e.dataTransfer.files]);
        }}>
        {dragging && <div className="drop-hint" aria-hidden="true"><Icon name="paperclip" size={16} />{t('composer.dropHere')}</div>}
        {task && (pendingFiles.length > 0 || uploading.length > 0) && <AttachmentChips task={task} items={pendingFiles} uploading={uploading} onOpen={onOpenFile} />}
        {!task && uploading.length > 0 && <div className="attach-row"><span className="attach-chip uploading"><span className="spinner" aria-hidden="true" /><span className="attach-name">{t('composer.uploading')}</span></span></div>}
        {pendingNotes.length > 0 && task && (
          <div className="pending-notes">
            {pendingNotes.map((a) => (
              <span key={a.id} className="note-chip" title={`${a.path}${a.quote ? ` · “${a.quote}”` : ''}\n${a.comment}`}>
                <Icon name="edit" size={12} />
                <span className="mono">{a.path.split('/').pop()}{a.page ? ` p${a.page}` : a.line ? `:${a.line}` : ''}</span>
                <span className="ellipsis note-text">{a.comment}</span>
                <button type="button" aria-label={t('annot.delete')} onClick={() => api.deleteAnnotation(task.id, a.id).catch(() => {})}><Icon name="x" size={11} /></button>
              </span>
            ))}
          </div>
        )}
        <label htmlFor="aga-prompt" className="sr-only">{t('composer.label')}</label>
        <div className="prompt-wrap">
        <textarea
          id="aga-prompt" ref={ref} rows={1} value={text}
          placeholder={suggestion ? suggestion : pendingNotes.length ? t('annot.composerHint', { n: pendingNotes.length }) : t('composer.placeholder', { agent: agentName(agent) })}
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
            if (e.key === 'Tab' && !e.shiftKey && !text && suggestion) {
              e.preventDefault();
              setText(suggestion);
              return;
            }
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              if (canSend) submit('send');
            }
          }}
        />
        {suggestion && !text && <kbd className="tab-hint" aria-hidden="true">Tab</kbd>}
        </div>
        {busy && firstAgent && <span className="muted small busy-note">{t('composer.busy', { agent: agentName(firstAgent) })}</span>}
        <div className="bar">
          {/* 左边的选项窄时可以换行；右边的模型和发送按钮始终在同一行 */}
          <div className="bar-left">
            <AttachMenu task={task} disabled={!task && !canAttach} onUpload={upload} onPick={(p) => insert(`@${p}`)} />
            <PermissionPicker value={s.permission} />
            {!activeFlow && <AgentPicker agent={agent} setAgent={setAgent} state={state} />}
            {!activeFlow && <ReviewPicker agent={agent} reviewer={reviewer} setReviewer={setReviewer} state={state} />}
            <FlowMenu state={state} activeFlow={activeFlow} setActiveFlow={setActiveFlow} />
          </div>
          <div className="bar-right">
            {/* 固定在右边，不随左边换行而移动 */}
            <button type="button" className="icon-btn ask-all" title={t('composer.askAll')} aria-label={t('composer.askAll')}
              disabled={!text.trim() || sending} onClick={() => submit('compare')}>
              <Icon name="users" size={16} />
            </button>
            <ModelPicker agent={firstAgent ?? agent} state={state} />
            <button type="button" className="send-btn" aria-label={t('composer.send')} disabled={!canSend} onClick={() => submit('send')}>
              <Icon name="up" size={16} />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
