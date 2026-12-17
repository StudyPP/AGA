// 画布右侧的属性栏：选中节点 / 框 / 连线时显示它的设置；什么都没选时显示整个流程（顺序、循环次数、提醒）。
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { frameOf, kindOf, loopLimit, MAX_LOOPS, roleOf, stagesOf } from '../../shared/flow.ts';
import { defaultGoal, findKind, isSummaryStep, kindColor, kindsFor, LEVEL_ACTIONS, recommend, SUMMARY_KIND } from '../../shared/roles.ts';
import { kindStyle } from './rolePalettes.ts';
import type { AgentId, AppState, Flow, FlowFrame, FlowNode, FlowStep, LevelAction, ModelCatalog, ModelOption, ReviewGoal, StepRole } from '../../shared/types.ts';
import { STEP_ROLES } from '../../shared/types.ts';
import { useT } from './i18n.ts';
import { effortLabel, ModelSelectRow } from './ModelMenu.tsx';
import { modelNameFrom } from './modelNames.tsx';
import { RoleDialog } from './SettingsCanvas.tsx';
import { AgentIcon, Icon, MenuCheck, Switch, agentName, useMenuNav } from './ui.tsx';

type Sel = { kind: 'node' | 'frame' | 'edge'; id: string } | null;

/** 提醒的一键修复：给并行的执行者后面加一个审查者；把指向计划的回边改到执行者 */
export type LintFix =
  | { kind: 'addReviewer'; group: string[] }
  | { kind: 'pointTo'; from: string; target: string; to: string; n: string };

export interface Warning { level: 'warn' | 'info'; key: string; vars?: Record<string, string | number>; fix?: LintFix }

/** 画布上要提醒的情况：并行的执行者、和执行者同时跑的审查者、回到计划步骤的循环 */
export function flowWarnings(steps: FlowStep[]): Warning[] {
  const out: Warning[] = [];
  const stages = stagesOf(steps);
  const labels = stepLabels(steps);
  stages.forEach((g, k) => {
    if (g.steps.length < 2) return;
    const works = g.steps.filter((s) => s.role === 'work').length;
    const n = String(g.start + 1);
    if (works && g.steps.some((s) => s.role === 'review')) out.push({ level: 'warn', key: 'flows.warn.reviewWithWork', vars: { n } });
    if (works >= 2) {
      const next = stages[k + 1]?.steps[0];
      // 后面是“总结”时没人挑选（服务端直接用第一个做成的分支）：和后面没有审查者一样提醒
      out.push(next?.role === 'review' && !isSummaryStep(next)
        ? { level: 'info', key: 'flows.warn.parallelBuild', vars: { n, m: works } }
        : { level: 'warn', key: 'flows.warn.noPicker', vars: { n, m: works }, fix: { kind: 'addReviewer', group: g.steps.map((s) => s.nodeId) } });
    }
  });
  // 审查不通过回到计划：通常应该回到计划后面的执行者
  steps.forEach((s, i) => {
    if (s.loopTo == null) return;
    const target = steps[s.loopTo];
    if (!target || target.role !== 'plan') return;
    const w = steps.slice(s.loopTo + 1, i).find((x) => x.role === 'work');
    if (!w) return;
    const lb = (x: FlowStep) => labels.get(x.nodeId) ?? String(steps.indexOf(x) + 1);
    out.push({ level: 'info', key: 'flows.warn.loopToPlan', vars: { n: lb(s), m: lb(target) },
      fix: { kind: 'pointTo', from: s.nodeId, target: target.nodeId, to: w.nodeId, n: lb(w) } });
  });
  return out;
}

/** 步骤的显示编号：单独一步是 3；并行的一组是 2a、2b */
export function stepLabels(steps: FlowStep[]): Map<string, string> {
  const m = new Map<string, string>();
  stagesOf(steps).forEach((g, k) => g.steps.forEach((s, j) => m.set(s.nodeId, g.steps.length > 1 ? `${k + 1}${String.fromCharCode(97 + j)}` : String(k + 1))));
  return m;
}

function Section({ title, children, aside }: { title: string; children: ReactNode; aside?: ReactNode }) {
  return (
    <section className="insp-sec">
      {(title || aside) && <div className="insp-title"><span className="grow">{title}</span>{aside}</div>}
      {children}
    </section>
  );
}

/**
 * 小下拉：按钮 + .pop 菜单。属性栏会滚动，菜单用 fixed 定位，免得被裁掉。
 */
function Picker<V extends string>({ items, value, onPick, children, className, btnClass, align = 'left', width = 220, label }: {
  items: { value: V; label: string; lead?: ReactNode }[]; value: V | undefined; onPick: (v: V) => void; children: ReactNode;
  className?: string; btnClass: string; align?: 'left' | 'right'; width?: number; label: string;
}) {
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
  const open = !!pos;
  const btn = useRef<HTMLButtonElement>(null);
  const menu = useMenuNav(open);
  const toggle = () => {
    if (open) { setPos(null); return; }
    const r = btn.current!.getBoundingClientRect();
    const x = align === 'right' ? r.right - width : r.left;
    setPos({ x: Math.max(8, Math.min(x, window.innerWidth - width - 8)), y: r.bottom + 6 });
  };
  useEffect(() => {
    if (!open) return;
    const close = () => setPos(null);
    const onDown = (e: MouseEvent) => { const tg = e.target as Node; if (!menu.current?.contains(tg) && !btn.current?.contains(tg)) close(); };
    // 捕获阶段处理 Esc：只关菜单，不让画布取消选中
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); close(); btn.current?.focus(); } };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('scroll', close, true);
    window.addEventListener('resize', close);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey, true);
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('resize', close);
    };
  }, [open]);
  return (
    <span className={`insp-picker${className ? ` ${className}` : ''}`}>
      <button ref={btn} type="button" className={btnClass} aria-haspopup="menu" aria-expanded={open} aria-label={label} onClick={toggle}>{children}</button>
      {pos && (
        <div ref={menu} role="menu" aria-label={label} className="pop bottom-left insp-pop" style={{ position: 'fixed', top: pos.y, left: pos.x, width }}>
          {items.map((it) => (
            <button key={it.value} type="button" role="menuitemradio" aria-checked={it.value === value} tabIndex={-1} className="menu-row" data-label={it.label}
              onClick={() => { onPick(it.value); setPos(null); btn.current?.focus(); }}>
              {it.lead}<span className="label">{it.label}</span>{it.value === value && <MenuCheck />}
            </button>
          ))}
        </div>
      )}
    </span>
  );
}

/** 角色下拉行（36px）：● 名字 ⌄ */
function RolePicker({ value, onChange }: { value: StepRole; onChange: (r: StepRole) => void }) {
  const { t } = useT();
  return (
    <Picker btnClass="select-row" className="full" label={t('flows.role')} value={value} onPick={onChange}
      items={STEP_ROLES.map((r) => ({ value: r, label: t(`step.${r}`), lead: <span className={`dot ${r}`} /> }))}>
      <span className={`dot ${value}`} /><span className="grow ellipsis">{t(`step.${value}`)}</span><Icon name="chevronDown" size={12} className="caret" />
    </Picker>
  );
}

/** 分工：基本角色下的细分 + 新建。inherit：第一个选项改成“跟随框”（框里的卡片用） */
function KindPicker({ base, value, onChange, state, inherit }: {
  base: StepRole; value: string | undefined; onChange: (k: string | undefined) => void; state: AppState;
  inherit?: { label: string; title?: string };
}) {
  const { t, lang } = useT();
  const [dialog, setDialog] = useState(false);
  const custom = state.settings.customRoles ?? [];
  return (
    <>
      <div className="chip-set">
        <button type="button" className="kchip" aria-pressed={!value} title={inherit?.title} onClick={() => onChange(undefined)}>{inherit?.label ?? t('flows.kindGeneral')}</button>
        {kindsFor(base, lang, custom).map((k) => (
          <button key={k.id} type="button" className="kchip" aria-pressed={value === k.id} title={k.instructions} onClick={() => onChange(k.id)}>{k.name}</button>
        ))}
        <button type="button" className="kchip add" onClick={() => setDialog(true)} title={t('roles.new')} aria-label={t('roles.new')}><Icon name="plus" size={12} /></button>
      </div>
      <RoleDialog open={dialog} edit={null} base={base} list={custom} onClose={() => setDialog(false)} onSaved={(k) => { if (k.base === base) onChange(k.id); }} />
    </>
  );
}

/** 等级的圆点：最低一级未达到 = 红；中间要重做 / 问我 = 黄；继续 = 绿 */
function levelTone(action: LevelAction, i: number) {
  if (action === 'stop') return 'err';
  if (action === 'continue') return 'ok';
  if (action === 'loop' && i === 0) return 'err';
  return 'warn';
}

/** 审查目标：目标 + 几个等级，每个等级达到后做什么 */
function GoalEditor({ goal, onChange }: { goal: ReviewGoal | undefined; onChange: (g: ReviewGoal | undefined) => void }) {
  const { t, lang } = useT();
  const on = !!goal;
  const set = (p: Partial<ReviewGoal>) => onChange({ ...goal!, ...p });
  const setLevel = (i: number, p: Partial<ReviewGoal['levels'][number]>) => set({ levels: goal!.levels.map((l, j) => (j === i ? { ...l, ...p } : l)) });
  return (
    <Section title={t('flows.goal')} aside={<Switch checked={on} label={t('flows.goal')} onChange={(v) => onChange(v ? defaultGoal(lang) : undefined)} />}>
      {!on && <p className="insp-hint">{t('flows.goalOff')}</p>}
      {on && (
        <>
          <textarea className="goal-text" rows={3} value={goal!.goal} placeholder={t('flows.goalPh')} onChange={(e) => set({ goal: e.target.value })} />
          <div className="verdicts">
            {goal!.levels.map((l, i) => (
              <div key={i} className="verdict">
                <div className="verdict-row">
                  <span className={`dot ${levelTone(l.action, i)}`} aria-hidden="true" />
                  <input className="verdict-name" value={l.name} maxLength={40} aria-label={t('flows.levelName')} onChange={(e) => setLevel(i, { name: e.target.value })} />
                  <Picker btnClass="chip verdict-chip" align="right" width={180} label={t('flows.levelAction')} value={l.action}
                    items={LEVEL_ACTIONS.map((a) => ({ value: a, label: t(`goal.action.${a}`) }))} onPick={(a) => setLevel(i, { action: a })}>
                    <span>{t(`goal.action.${l.action}`)}</span><Icon name="chevronDown" size={12} className="caret" />
                  </Picker>
                  {goal!.levels.length > 2 && (
                    <button type="button" className="icon-btn sm verdict-x" aria-label={t('flows.ctx.delete')} title={t('flows.ctx.delete')}
                      onClick={() => set({ levels: goal!.levels.filter((_, j) => j !== i) })}><Icon name="x" size={12} /></button>
                  )}
                </div>
                <input className="verdict-desc" value={l.desc} maxLength={300} placeholder={t('flows.levelDescPh')} aria-label={t('flows.levelDescPh')} onChange={(e) => setLevel(i, { desc: e.target.value })} />
              </div>
            ))}
          </div>
          {goal!.levels.length < 6 && (
            <button type="button" className="link-btn insp-add" onClick={() => set({ levels: [...goal!.levels, { name: t('flows.levelNew'), desc: '', action: 'continue' }] })}>
              {t('flows.levelAdd')}
            </button>
          )}
          <p className="insp-hint">{t('flows.goalHint')}</p>
        </>
      )}
    </Section>
  );
}

/** “第 2a 步”：编号用等宽字 */
function StepNo({ n }: { n: string }) {
  const { t } = useT();
  const [pre, post = ''] = t('flows.stepN', { n: '\u0000' }).split('\u0000');
  return <>{pre}<span className="num">{n}</span>{post}</>;
}

export function FlowInspector({ state, flow, steps, sel, setSel, catalogs, agents, patchNode, patchFrame, remove, duplicate, duplicateFrame, addParallel, setMaxLoops, setLoopMax, onFix }: {
  state: AppState;
  flow: Flow;
  steps: FlowStep[];
  sel: Sel;
  setSel: (s: Sel) => void;
  catalogs: Partial<Record<AgentId, ModelCatalog>>;
  agents: AgentId[];
  patchNode: (id: string, p: Partial<FlowNode>) => void;
  patchFrame: (id: string, p: Partial<FlowFrame>) => void;
  remove: (s: Sel) => void;
  duplicate: (id: string) => void;
  /** 复制框（连同里面的节点） */
  duplicateFrame?: (id: string) => void;
  addParallel: (id: string) => void;
  setMaxLoops: (n: number) => void;
  /** 一条循环自己的次数；undefined = 跟随流程默认 */
  setLoopMax?: (edgeId: string, n: number | undefined) => void;
  /** 提醒里的一键修复 */
  onFix?: (f: LintFix) => void;
}) {
  const { t, lang } = useT();
  const node = sel?.kind === 'node' ? flow.nodes.find((n) => n.id === sel.id) : undefined;
  const frame = sel?.kind === 'frame' ? flow.frames.find((f) => f.id === sel.id) : undefined;
  const edge = sel?.kind === 'edge' ? flow.edges.find((e) => e.id === sel.id) : undefined;
  const labels = stepLabels(steps);
  const custom = state.settings.customRoles ?? [];
  const kindName = (base: StepRole, k?: string) => findKind(k, lang, custom)?.name ?? t(`step.${base}`);
  // 没选模型时是实际会用的模型（设置里给这个 agent 选的，没选就是软件的默认）；不知道时写 agent 名
  const inherit = (agent: AgentId) => state.settings.models[agent]?.model || undefined;
  const modelName = (agent: AgentId, id: string) => modelNameFrom(catalogs[agent], id, inherit(agent)).name ?? agentName(agent);
  if (node) {
    const role = roleOf(node, flow.frames);
    const inFrame = frameOf(node, flow.frames);
    const kind = kindOf(node, flow.frames, custom);
    // 卡片自己的小分工：在框里且属于框的大分工时才用（不属于时不删，只是不用）
    const ownKind = node.kind && kind === node.kind ? node.kind : undefined;
    const ignored = node.kind && !ownKind ? findKind(node.kind, lang, custom)?.name : undefined;
    const cat = catalogs[node.agent];
    const model = cat?.models.find((m) => m.id === node.model);
    const canFast = !!cat?.fast && (model ? model.fast !== false : true);
    const canUltra = !!cat?.ultracode;
    const recs = state.settings.canvas?.recommend !== false
      ? recommend(role, kind, Object.fromEntries(Object.entries(catalogs).map(([a, c]) => [a, c!.models])) as Partial<Record<AgentId, ModelOption[]>>)
      : [];
    const step = steps.find((s) => s.nodeId === node.id);
    const parallel = step?.group != null;
    return (
      <aside className="flow-inspector">
        <div className="insp-head">
          <AgentIcon agent={node.agent} size={28} />
          <div className="grow col insp-names">
            <b className="ellipsis">{modelName(node.agent, node.model)}</b>
            <span className="ellipsis">{!node.model ? `${modelNameFrom(cat, '', inherit(node.agent)).name ? `${agentName(node.agent)} · ` : ''}${t('model.default')}` : agentName(node.agent)} · <StepNo n={labels.get(node.id) ?? '–'} /></span>
          </div>
          <button type="button" className="icon-btn" title={t('flows.ctx.duplicate')} aria-label={t('flows.ctx.duplicate')} onClick={() => duplicate(node.id)}><Icon name="copy" size={14} /></button>
          <button type="button" className="icon-btn" title={t('flows.ctx.delete')} aria-label={t('flows.ctx.delete')} onClick={() => remove(sel)}><Icon name="trash" size={14} /></button>
        </div>

        <Section title={t('flows.role')}>
          {inFrame ? (
            <>
              {/* 大分工由框决定（点一下选中框）；小分工卡片自己可以设，比框的优先 */}
              <button type="button" className="select-row" onClick={() => setSel({ kind: 'frame', id: inFrame.id })}>
                <span className={`dot ${role}`} /><span className="ellipsis">{t(`step.${role}`)}</span>
                <span className="grow ellipsis sr-meta">{t('flows.setByFrame')}</span><Icon name="chevronRight" size={12} className="caret" />
              </button>
              <KindPicker base={role} value={ownKind} state={state}
                inherit={{ label: t('flows.kindSameAsFrame'), title: kindName(inFrame.role, inFrame.kind) }}
                onChange={(k) => patchNode(node.id, k ? { kind: k, role } : { kind: undefined })} />
              {ignored && <p className="insp-hint">{t('flows.kindIgnored', { name: ignored, role: t(`step.${role}`) })}</p>}
            </>
          ) : (
            <>
              <RolePicker value={role} onChange={(r) => patchNode(node.id, { role: r, kind: undefined, ...(r !== 'review' ? { goal: undefined } : {}) })} />
              <KindPicker base={role} value={kind} state={state} onChange={(k) => patchNode(node.id, k ? { kind: k, role } : { kind: undefined })} />
            </>
          )}
        </Section>

        <Section title={t('flows.ctx.model')}>
          {agents.length > 1 && (
            <div className="agent-seg" role="radiogroup" aria-label={t('flows.ctx.model')}>
              {agents.map((a) => (
                <button key={a} type="button" role="radio" aria-checked={node.agent === a} title={agentName(a)}
                  onClick={() => a !== node.agent && patchNode(node.id, { agent: a, model: '', effort: '', fast: false, ultracode: undefined })}>
                  <AgentIcon agent={a} size={16} /><span className="ellipsis">{agentName(a)}</span>
                </button>
              ))}
            </div>
          )}
          {/* 模型菜单在会滚动的属性栏里用 fixed 定位，位置由 ModelSelectRow 自己量 */}
          <div className="insp-model">
            <ModelSelectRow agent={node.agent} state={state} value={{ model: node.model, effort: node.effort, fast: node.fast, ultracode: node.ultracode }} inherit={inherit(node.agent)}
              onChange={(v) => patchNode(node.id, { model: v.model, effort: v.effort, fast: canFast && !!v.fast, ultracode: canUltra && v.ultracode ? true : undefined })} />
          </div>
          {canFast && (
            <label className="insp-row switch-row">
              <span className="grow">{t('flows.ctx.fast')}</span>
              <Switch checked={node.fast} label={t('flows.ctx.fast')} onChange={(v) => patchNode(node.id, { fast: v })} />
            </label>
          )}
          {canUltra && (
            <label className="insp-row switch-row">
              <span className="grow">{t('flows.ctx.ultracode')}</span>
              <Switch checked={!!node.ultracode} label={t('flows.ctx.ultracode')} onChange={(v) => patchNode(node.id, { ultracode: v || undefined })} />
            </label>
          )}
          {recs.length > 0 && (
            <div className="recs">
              <span className="recs-label">{t('flows.recommended', { role: kindName(role, kind) })}</span>
              <div className="chip-set">
                {recs.map((r) => {
                  const on = node.agent === r.agent && node.model === r.model;
                  return (
                    <button key={`${r.agent}:${r.model}`} type="button" className="rec-pill" aria-pressed={on}
                      onClick={() => patchNode(node.id, { agent: r.agent, model: r.model, effort: r.effort ?? '', fast: node.agent === r.agent ? node.fast : false, ...(node.agent === r.agent ? {} : { ultracode: undefined }) })}>
                      <AgentIcon agent={r.agent} size={16} /><span>{modelName(r.agent, r.model)}</span>
                      {r.effort && <span className="rec-effort">{effortLabel(t, r.effort)}</span>}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </Section>

        {/* 总结不打分：没有目标和等级 */}
        {role === 'review' && kind !== SUMMARY_KIND && <GoalEditor goal={node.goal} onChange={(g) => patchNode(node.id, { goal: g })} />}

        <Section title={t('flows.parallel')}>
          {parallel && <p className="insp-hint">{t('flows.inParallel', { n: labels.get(node.id) ?? '' })}</p>}
          <button type="button" className="btn sm insp-btn" onClick={() => addParallel(node.id)}><Icon name="parallel" size={13} />{t('flows.addParallel')}</button>
          <p className="insp-hint">{t(role === 'work' ? 'flows.parallelWorkHint' : 'flows.parallelHint')}</p>
        </Section>
      </aside>
    );
  }

  if (frame) {
    const inside = flow.nodes.filter((n) => frameOf(n, flow.frames)?.id === frame.id);
    return (
      <aside className="flow-inspector">
        <div className="insp-head">
          <span className="frame-swatch"><span className={`dot ${frame.role}`} style={kindStyle(kindColor(frame.kind, frame.role, custom))} /></span>
          <div className="grow col insp-names">
            <b className="ellipsis">{kindName(frame.role, frame.kind)}</b>
            <span>{t('flows.frameCount', { n: inside.length })}</span>
          </div>
          {duplicateFrame && (
            <button type="button" className="icon-btn" title={t('flows.ctx.duplicateFrame')} aria-label={t('flows.ctx.duplicateFrame')} onClick={() => duplicateFrame(frame.id)}><Icon name="copy" size={14} /></button>
          )}
          <button type="button" className="icon-btn" title={t('flows.ctx.deleteFrame')} aria-label={t('flows.ctx.deleteFrame')} onClick={() => remove(sel)}><Icon name="trash" size={14} /></button>
        </div>
        <Section title={t('flows.role')}>
          <RolePicker value={frame.role} onChange={(r) => patchFrame(frame.id, { role: r, kind: undefined })} />
          <KindPicker base={frame.role} value={frame.kind} state={state} onChange={(k) => patchFrame(frame.id, { kind: k })} />
          {frame.kind && <p className="insp-hint">{findKind(frame.kind, lang, custom)?.instructions}</p>}
        </Section>
        {inside.length > 0 && (
          <Section title={t('flows.inFrame')}>
            <div className="insp-list">
              {inside.map((n) => (
                <button key={n.id} type="button" className="list-row" onClick={() => setSel({ kind: 'node', id: n.id })}>
                  <AgentIcon agent={n.agent} size={16} />
                  <span className="grow ellipsis">{modelName(n.agent, n.model)}</span>
                  {n.goal && <Icon name="target" size={12} className="caret" />}
                  <Icon name="chevronRight" size={12} className="caret" />
                </button>
              ))}
            </div>
          </Section>
        )}
      </aside>
    );
  }

  if (edge) {
    const from = flow.nodes.find((n) => n.id === edge.from);
    const to = flow.nodes.find((n) => n.id === edge.to);
    const fi = steps.findIndex((s) => s.nodeId === edge.from);
    const ti = steps.findIndex((s) => s.nodeId === edge.to);
    const back = ti >= 0 && fi >= 0 && ti < fi;
    // 从总结一步画回去的线：总结不回去重做（流程里没有这条循环），不显示次数，说明这条线不起作用
    const dead = back && isSummaryStep(steps[fi]);
    return (
      <aside className="flow-inspector">
        <div className="insp-head">
          <Icon name={back && !dead ? 'loop' : 'arrowRight'} size={16} className="caret" />
          <b className="grow">{t(dead ? 'flows.edgeUnused' : back ? 'flows.edgeLoop' : 'flows.edgeNext')}</b>
          <button type="button" className="icon-btn" title={t('flows.ctx.deleteEdge')} aria-label={t('flows.ctx.deleteEdge')} onClick={() => remove(sel)}><Icon name="trash" size={14} /></button>
        </div>
        <Section title="">
          <div className="edge-ends">
            {from && <AgentIcon agent={from.agent} size={16} />}<span className="num">{labels.get(edge.from)}</span>
            <Icon name="arrowRight" size={12} className="caret" />
            {to && <AgentIcon agent={to.agent} size={16} />}<span className="num">{labels.get(edge.to)}</span>
          </div>
          <p className="insp-hint">{t(dead ? 'flows.edgeSummaryHint' : back ? 'flows.edgeLoopHint' : 'flows.edgeNextHint')}</p>
        </Section>
        {back && setLoopMax && !dead && (() => {
          // 这条循环最多几次：没单独设时显示流程默认值，加减一下就变成单独设置
          const own = edge.max != null;
          const n = edge.max ?? flow.maxLoops;
          return (
            <Section title={t('flows.loopMax')}>
              <div className="insp-row">
                <span className="grow insp-hint">{t('flows.loopMaxHint', { max: MAX_LOOPS })}</span>
                <div className="stepper" role="group" aria-label={t('flows.loopMax')}>
                  <button type="button" aria-label={t('loop.fewer')} disabled={n <= 0} onClick={() => setLoopMax(edge.id, n - 1)}>−</button>
                  <span className="num" aria-live="polite">{n}</span>
                  <button type="button" aria-label={t('loop.more')} disabled={n >= MAX_LOOPS} onClick={() => setLoopMax(edge.id, n + 1)}>+</button>
                </div>
              </div>
              {own ? (
                <p className="insp-hint">
                  {t('flows.loopOwn')}{' '}
                  <button type="button" className="link-btn" onClick={() => setLoopMax(edge.id, undefined)}>{t('flows.loopFollow')}</button>
                </p>
              ) : <p className="insp-hint">{t('flows.loopFollowing', { n: flow.maxLoops })}</p>}
            </Section>
          );
        })()}
      </aside>
    );
  }

  // 什么都没选：整个流程
  const warnings = flowWarnings(steps);
  const stages = stagesOf(steps);
  return (
    <aside className="flow-inspector">
      <Section title={t('flows.steps')}>
        {steps.length ? (
          <ol className="order-list">
            {stages.map((g) => (
              <li key={g.start} className={g.steps.length > 1 ? 'par' : ''}>
                {g.steps.map((s) => (
                  <button key={s.nodeId} type="button" onClick={() => setSel({ kind: 'node', id: s.nodeId })}>
                    <span className="order-n num">{labels.get(s.nodeId)}</span><AgentIcon agent={s.agent} size={16} />
                    <span className="ellipsis grow">{modelName(s.agent, s.model)}</span>
                    {s.goal && <Icon name="target" size={12} className="caret" />}
                    <span className="order-role"><span className={`dot ${s.role}`} style={kindStyle(kindColor(s.kind, s.role, custom))} /><span className="ellipsis">{kindName(s.role, s.kind)}</span></span>
                    {s.loopTo != null && (
                      <span className="loop-to num" title={t('loop.tip', { n: labels.get(steps[s.loopTo].nodeId) ?? '', max: loopLimit(s, flow.maxLoops) })}>
                        <Icon name="loop" size={12} stroke={1.5} />{labels.get(steps[s.loopTo].nodeId)}
                      </span>
                    )}
                  </button>
                ))}
              </li>
            ))}
          </ol>
        ) : <p className="insp-hint">{t('flows.noSteps')}</p>}
      </Section>
      {warnings.length > 0 && (
        <Section title={t('flows.notes')}>
          {warnings.map((w, i) => (
            <div key={i} className={`lint-row ${w.level}`}>
              <span className={`dot${w.level === 'warn' ? ' warn' : ''}`} aria-hidden="true" />
              <span className="grow">
                {t(w.key, w.vars)}
                {w.fix && onFix && (
                  <>
                    {' '}
                    <button type="button" className="link-btn" onClick={() => onFix(w.fix!)}>
                      {w.fix.kind === 'addReviewer' ? t('lint.addReviewer') : t('lint.pointTo', { n: w.fix.n })}
                    </button>
                  </>
                )}
              </span>
            </div>
          ))}
        </Section>
      )}
      <Section title={t('flows.maxLoops')}>
        <div className="insp-row">
          <span className="grow insp-hint">{t('flows.maxLoopsHint')}</span>
          <div className="stepper">
            <button type="button" aria-label={t('loop.fewer')} disabled={flow.maxLoops <= 0} onClick={() => setMaxLoops(Math.max(0, flow.maxLoops - 1))}>−</button>
            <span className="num">{flow.maxLoops}</span>
            <button type="button" aria-label={t('loop.more')} disabled={flow.maxLoops >= MAX_LOOPS} onClick={() => setMaxLoops(Math.min(MAX_LOOPS, flow.maxLoops + 1))}>+</button>
          </div>
        </div>
      </Section>
      <p className="insp-hint insp-foot">{t('flows.hint')}</p>
    </aside>
  );
}
