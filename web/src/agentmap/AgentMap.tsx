// agent 地图对话框：一步里的 agent 启动的子 agent、工作流、后台命令。
// 上面一张卡片是这一层的上级，下面是它直接启动的；双击有下级的卡片钻进去，Esc / ↑ 退回上一层。
// 单击选中，右边显示详细内容（提示词、结果、工具调用），运行中实时更新。
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as KEv, type MouseEvent as MEv, type ReactNode } from 'react';
import type { AgentMessage, AgentNode, AgentNodeDetail, AgentTranscript, Task, TranscriptEntry } from '../../../shared/types.ts';
import { describeSteps, type StepView } from '../../../shared/steps.ts';
import { api } from '../api.ts';
import { useT } from '../i18n.ts';
import { StepRow, fmtDur } from '../Messages.tsx';
import { useModelName } from '../modelNames.tsx';
import { fmtNum } from '../Usage.tsx';
import { AgentIcon, Icon, Markdown, Modal, agentName, copyText, plural } from '../ui.tsx';
import { flowRuns } from '../flowRuns.ts';
import { levelLayout } from './layout.ts';
import { backgroundGroups, hasTranscript, indexNodes, isOpen, keepPath, lanes, mapState, nodeElapsed, nodesSig, openAt, stepRounds, stickyRef, transcriptText, type NodeIndex } from './model.ts';
import './agentmap.css';

const KIND_ICON: Record<AgentNode['kind'], string> = { agent: 'users', workflow: 'orchestrate', shell: 'terminal', remote: 'remote', other: 'users' };

/** 运行中每秒走一次（用时） */
function useNow(active: boolean) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [active]);
  return now;
}

/**
 * 选中节点的详细内容：换了节点等 150ms 再读（快速点来点去不每个都读）；
 * 同一个节点内容变了（rev）最多每秒重新读一次。undefined = 还没读到，null = 详细内容的文件没了
 */
function useNodeDetail(taskId: string, messageId: string, node: AgentNode | null): AgentNodeDetail | null | undefined | 'failed' {
  // 节点编号每条消息各自从 n1 起：记下是哪条消息的。读失败（网络、服务没响应）不当成“文件没了”，下次选中再读
  const [got, setGot] = useState<{ mid: string; id: string; rev: number; detail: AgentNodeDetail | null; failed?: boolean } | null>(null);
  const last = useRef(0);
  const id = node?.id;
  const rev = node?.rev;
  useEffect(() => {
    if (id == null || rev == null) return;
    if (got && got.mid === messageId && got.id === id && got.rev === rev && !got.failed) return;
    const same = got?.mid === messageId && got.id === id;
    // 读失败了：3 秒后再读（got 换了新的，这个 effect 会再跑）
    const wait = same ? (got?.failed ? 3000 : Math.max(0, 1000 - (Date.now() - last.current))) : 150;
    let gone = false;
    const timer = window.setTimeout(() => {
      last.current = Date.now();
      api.agentNode(taskId, messageId, id)
        .then((r) => { if (!gone) setGot({ mid: messageId, id, rev, detail: r.detail }); })
        .catch(() => { if (!gone) setGot({ mid: messageId, id, rev, detail: null, failed: true }); });
    }, wait);
    return () => { gone = true; window.clearTimeout(timer); };
  }, [taskId, messageId, id, rev, got]);
  if (!got || got.mid !== messageId || got.id !== id) return undefined;
  return got.failed ? 'failed' : got.detail;
}

/** 状态位：在跑的转圈、完成的勾、失败红点、停下灰点、不知道的问号 */
function StatusMark({ status }: { status: AgentNode['status'] }) {
  return (
    <span className="am-stat" aria-hidden="true">
      {status === 'running' && <span className="relay-ring" />}
      {status === 'pending' && <span className="dot stopped am-queued" />}
      {status === 'done' && <Icon name="check" size={11} stroke={2.2} className="fm-done" />}
      {status === 'error' && <span className="dot err" />}
      {status === 'stopped' && <span className="dot stopped" />}
      {status === 'lost' && <span className="am-lost">?</span>}
    </span>
  );
}

/** 卡片第二行：类型 / 模型 · token · 工具 · 用时 */
function nodeMeta(n: AgentNode, model: string | undefined, now: number): string {
  const el = nodeElapsed(n, now);
  return [n.agentType ?? model, n.tokens ? fmtNum(n.tokens) : '', n.toolCount ? `${n.toolCount}×` : '', el != null ? fmtDur(el) : ''].filter(Boolean).join(' · ');
}

const NodeCard = memo(function NodeCard({ n, kids, model, now, selected, tab, x, y, w, h }: {
  n: AgentNode; kids: number; model: string | undefined; now: number; selected: boolean; tab: boolean; x: number; y: number; w: number; h: number;
}) {
  // 位置用数字传进来（memo 比较时新建的 style 对象每次都不一样）
  const style: CSSProperties = { left: x, top: y, width: w, height: h };
  const { t } = useT();
  const label = t('amap.cardLabel', { title: n.title, kind: t(`amap.kind.${n.kind}`), status: t(`amap.status.${n.status}`) });
  return (
    <button type="button" data-id={n.id} className={`am-card k-${n.kind} is-${n.status}${selected ? ' is-selected' : ''}${kids ? ' has-kids' : ''}`} style={style}
      tabIndex={tab ? 0 : -1} aria-label={label} aria-pressed={selected} title={n.status === 'lost' ? t('amap.lostTip') : n.title}>
      <span className="am-icon" aria-hidden="true"><Icon name={KIND_ICON[n.kind]} size={15} /></span>
      <span className="am-text" aria-hidden="true">
        <span className="am-title ellipsis">{n.title}</span>
        <span className="am-meta ellipsis num">{nodeMeta(n, model, now)}</span>
      </span>
      <StatusMark status={n.status} />
      {kids > 0 && (
        <span className="am-kids num" title={plural(t('amap.kids', { n: kids }), kids)}>
          <Icon name="branch" size={10} stroke={2} />{kids}
        </span>
      )}
      {n.phase && <span className="am-phase ellipsis" aria-hidden="true">{n.phase}</span>}
    </button>
  );
});

/** 打开的地图：哪条消息 */
export function AgentMapDialog({ task, messageId, initialNode, onClose, onJumpMessage }: {
  task: Task; messageId: string; onClose: () => void;
  /** 打开时选中这个节点（钻到它的上级那一层）：操作记录里点了启动它的那一行 */
  initialNode?: string;
  /** 跳到这条消息（关掉对话框后滚过去） */
  onJumpMessage: (messageId: string) => void;
}) {
  const { t } = useT();
  const modelName = useModelName();
  // 看的是哪条消息：一步跑了好几次时可以换着看（第几次）
  const [mid, setMid] = useState(messageId);
  const m = task.messages.find((x): x is AgentMessage => x.kind === 'agent' && x.id === mid);
  const runs = useMemo(() => flowRuns(task), [task.messages, task.paused]);
  const rounds = useMemo(() => stepRounds(runs, task.messages, mid), [runs, task.messages, mid]);
  const sig = nodesSig(m?.agents);
  const index = useMemo(() => indexNodes(m?.agents ?? []), [sig]);
  // 打开时要选中的节点（不认识时从最上层开始）
  const [start] = useState(() => openAt(index, initialNode));
  const [rawPath, setPath] = useState<string[]>(() => start?.path ?? []);
  const path = useMemo(() => keepPath(index, rawPath), [index, rawPath]);
  const level = path.length ? path[path.length - 1] : null;
  const [rawSel, setSel] = useState<string | null>(() => start?.sel ?? null);
  const sel = rawSel && index.byId.has(rawSel) ? rawSel : null;
  const live = !!m && (m.status === 'running' || index.total.running > 0);
  const now = useNow(live);

  // 消息没了（任务删了、换了任务）：关掉
  useEffect(() => { if (!m) onClose(); }, [!m]);
  // 打开时焦点放到最上面那张卡片，指定了节点时放到它上面（Modal 先记下了打开它的按钮，关掉时还回去）
  useEffect(() => { wrap.current?.querySelector<HTMLElement>(`[data-id="${CSS.escape(start?.sel ?? '@root')}"]`)?.focus({ preventScroll: false }); }, []);

  const levelNode = level ? index.byId.get(level) ?? null : null;
  const { main, background: bgRaw } = useMemo(() => lanes(index.kids.get(level)), [index, level]);
  // 后台那一条：按阶段分组，在跑的在前
  const bgGroups = useMemo(() => backgroundGroups(bgRaw), [bgRaw]);
  const background = useMemo(() => bgGroups.flatMap((g) => g.nodes), [bgGroups]);
  const shown = sel ? index.byId.get(sel) ?? null : levelNode;

  // 画布的宽：跟着对话框变
  const wrap = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(720);
  useLayoutEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const on = () => setWidth(el.clientWidth);
    on();
    const ro = new ResizeObserver(on);
    ro.observe(el);
    return () => ro.disconnect();
  }, [!!m]);
  const lay = useMemo(() => levelLayout(main.map((n) => n.id), width), [main, width]);

  // 键盘：方向键在卡片之间走，Enter 钻进去，Backspace / Alt+↑ 退回上一层
  const order = useMemo(() => ['@root', ...main.map((n) => n.id), ...background.map((n) => n.id)], [main, background]);
  const [focusId, setFocusId] = useState<string>(() => start?.sel ?? '@root');
  const focusCard = (id: string) => {
    setFocusId(id);
    wrap.current?.querySelector<HTMLElement>(`[data-id="${CSS.escape(id)}"]`)?.focus();
  };
  const up = () => {
    if (!path.length) return false;
    const back = path[path.length - 1];
    setPath(path.slice(0, -1));
    setSel(back);
    window.setTimeout(() => focusCard(back), 0);
    return true;
  };
  const drill = (id: string) => {
    // 已经在它里面了（右边“看它启动的”按钮、Enter 在上面那张卡片上）
    if (id === level || path.includes(id)) return;
    if (!index.kids.get(id)?.length) { setSel(id); return; }
    setPath([...path, id]);
    setSel(null);
    window.setTimeout(() => focusCard('@root'), 0);
  };
  const select = (id: string) => setSel(id === '@root' ? null : id);
  // 到某个节点：钻到它的上级那一层并选中它（详细内容里点了启动它的那一行）
  const goTo = (id: string) => {
    const at = openAt(index, id);
    if (!at) return;
    setPath(at.path);
    setSel(at.sel);
    window.setTimeout(() => focusCard(at.sel), 0);
  };
  // 换到这一步的另一次：从最上层看
  const goRound = (id: string) => {
    if (id === mid) return;
    setMid(id);
    setPath([]);
    setSel(null);
    setFocusId('@root');
  };
  const onKey = (e: KEv<HTMLDivElement>) => {
    const id = (e.target as HTMLElement).closest<HTMLElement>('[data-id]')?.dataset.id;
    if (!id) return;
    const k = order.indexOf(id);
    const go = (to: number) => { e.preventDefault(); focusCard(order[Math.max(0, Math.min(order.length - 1, to))]); };
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') go(k + 1);
    else if (e.key === 'ArrowLeft' || (e.key === 'ArrowUp' && !e.altKey)) go(k - 1);
    else if (e.key === 'Home') go(0);
    else if (e.key === 'End') go(order.length - 1);
    else if (e.key === 'Enter') { e.preventDefault(); if (id !== '@root') drill(id); else select(id); }
    else if (e.key === ' ') { e.preventDefault(); select(id); }
    else if (e.key === 'Backspace' || (e.key === 'ArrowUp' && e.altKey)) { e.preventDefault(); up(); }
  };
  const onClick = (e: MEv) => {
    const id = (e.target as HTMLElement).closest<HTMLElement>('[data-id]')?.dataset.id;
    if (!id) return;
    setFocusId(id);
    select(id);
  };
  const onDouble = (e: MEv) => {
    const id = (e.target as HTMLElement).closest<HTMLElement>('[data-id]')?.dataset.id;
    if (id && id !== '@root') drill(id);
  };

  if (!m) return null;
  const who = agentName(m.agent) ?? m.agent;
  const role = t(`role.${m.role}`);
  const state = mapState(m);
  const tab = (id: string) => (order.includes(focusId) ? focusId === id : id === '@root');
  const mn = (n: AgentNode) => (n.model ? modelName(m.agent, n.model).name ?? n.model : undefined);

  const roundIx = rounds.findIndex((r) => r.id === mid);
  const roundBtn = (to: number, label: string, icon: string) => {
    const ok = to >= 0 && to < rounds.length;
    // 到头了不用 disabled：焦点在它上面时会丢到页面上
    return (
      <button type="button" className="icon-btn sm" aria-disabled={!ok} aria-label={label} title={label} onClick={() => { if (ok) goRound(rounds[to].id); }}>
        <Icon name={icon} size={13} />
      </button>
    );
  };
  // 一步跑了几次（循环回来重做、又发了一次）：换着看每一次
  const roundCtl = rounds.length > 1 && roundIx >= 0 && (
    <span className="am-rounds" role="group" aria-label={t('amap.rounds')} title={t('amap.roundTip', { n: rounds.length })}>
      {roundBtn(roundIx - 1, t('amap.roundPrev'), 'arrowLeft')}
      <span className="am-round num" aria-live="polite">{t('amap.round', { k: roundIx + 1, n: rounds.length })}</span>
      {roundBtn(roundIx + 1, t('amap.roundNext'), 'arrowRight')}
    </span>
  );

  const stats = (
    <span className="am-stats">
      {index.total.descendants > 0 && <span>{plural(t('amap.statNodes', { n: index.total.descendants }), index.total.descendants)}</span>}
      {index.total.running > 0 && <span>{t('amap.statRunning', { n: index.total.running })}</span>}
      {index.total.tokens > 0 && <span>{t('amap.statTokens', { n: fmtNum(index.total.tokens) })}</span>}
      {live && <span className="am-live"><span className="dot ok" aria-hidden="true" />{t('amap.live')}</span>}
    </span>
  );

  // 上面那张卡片：最上层是这一步的 agent，钻进去后是那个节点
  const rootBox = { left: lay.root.x, top: lay.root.y, width: lay.root.w, height: lay.root.h };
  const rootCard = levelNode
    ? (
      <button type="button" data-id="@root" className={`am-card am-root k-${levelNode.kind} is-${levelNode.status}${sel == null ? ' is-selected' : ''}`} style={rootBox}
        tabIndex={tab('@root') ? 0 : -1} aria-pressed={sel == null} title={levelNode.title}>
        <span className="am-icon" aria-hidden="true"><Icon name={KIND_ICON[levelNode.kind]} size={16} /></span>
        <span className="am-text">
          <span className="am-title ellipsis">{levelNode.title}</span>
          <span className="am-meta ellipsis num">{[t(`amap.kind.${levelNode.kind}`), nodeMeta(levelNode, mn(levelNode), now)].filter(Boolean).join(' · ')}</span>
        </span>
        <StatusMark status={levelNode.status} />
      </button>
    )
    : (
      <button type="button" data-id="@root" className={`am-card am-root am-step r-${m.role}${m.status === 'running' ? ' is-running' : ''}${sel == null ? ' is-selected' : ''}`} style={rootBox}
        tabIndex={tab('@root') ? 0 : -1} aria-pressed={sel == null}>
        <span className="am-icon am-agent" aria-hidden="true"><AgentIcon agent={m.agent} size={20} /></span>
        <span className="am-text">
          <span className="am-title ellipsis">{t('amap.rootTitle', { agent: who, role })}</span>
          <span className="am-meta ellipsis num">{[m.model ? modelName(m.agent, m.model).name : '', fmtDur((m.endedAt ?? now) - m.at)].filter(Boolean).join(' · ')}</span>
        </span>
        {m.status === 'running' ? <StatusMark status="running" /> : m.status === 'done' ? <StatusMark status="done" /> : m.status === 'error' ? <StatusMark status="error" /> : <StatusMark status="stopped" />}
      </button>
    );

  let empty: ReactNode = null;
  if (!level && index.total.descendants === 0) {
    empty = state === 'unsupported' ? t('amap.empty.unsupported', { agent: who })
      : state === 'legacy' ? t('amap.empty.legacy')
        : state === 'empty-running' ? t('amap.empty.running') : t('amap.empty.done');
  } else if (level && !main.length && !background.length) empty = t('amap.empty.level');

  return (
    <Modal open onClose={onClose} title={t('amap.title')} className="amap" onEscape={up} head={<>{roundCtl}{stats}</>}>
      {m.agentsDropped ? <div className="am-banner">{t('amap.capped', { n: m.agents?.length ?? 0, more: m.agentsDropped })}</div> : null}
      <nav className="am-crumbs" aria-label={t('amap.crumbs')}>
        <button type="button" className="icon-btn sm" disabled={!path.length} title={t('amap.up')} aria-label={t('amap.up')} onClick={() => up()}>
          <Icon name="arrowUp" size={14} />
        </button>
        <button type="button" className="am-crumb" aria-current={!path.length ? 'location' : undefined} onClick={() => { setPath([]); setSel(null); }}>
          <AgentIcon agent={m.agent} size={14} />{t('amap.rootTitle', { agent: who, role })}
        </button>
        {path.map((id, k) => (
          <span key={id} className="am-crumb-wrap">
            <Icon name="chevronRight" size={12} className="am-sep" />
            <button type="button" className="am-crumb ellipsis" aria-current={k === path.length - 1 ? 'location' : undefined}
              onClick={() => { setPath(path.slice(0, k + 1)); setSel(null); }}>
              {index.byId.get(id)?.title}
            </button>
          </span>
        ))}
      </nav>
      <div className="am-body">
        <div className="am-main">
          <div ref={wrap} className="am-scroll">
            {/* 进了另一层（或换了一次）就重新挂载：淡入一下 */}
            <div key={`${mid}:${level ?? '@top'}`} className="am-canvas" role="group" style={{ width: lay.width, height: lay.height }}
              onKeyDown={onKey} onClick={onClick} onDoubleClick={onDouble}>
              <svg className="am-links" width={lay.width} height={lay.height} aria-hidden="true">
                {lay.links.map((d, k) => <path key={main[k]?.id ?? k} d={d} className={isOpen(main[k]) ? 'is-live' : ''} />)}
              </svg>
              {rootCard}
              {main.map((n, k) => {
                const b = lay.cards[k];
                return (
                  <NodeCard key={n.id} n={n} kids={index.kids.get(n.id)?.length ?? 0} model={mn(n)} now={isOpen(n) ? now : 0}
                    selected={sel === n.id} tab={tab(n.id)} x={b.x} y={b.y} w={b.w} h={b.h} />
                );
              })}
              {empty && <p className="am-empty" style={{ top: lay.root.y + lay.root.h + 28 }}>{empty}</p>}
            </div>
            {background.length > 0 && (
              <div className="am-bg" role="group" aria-label={t('amap.background')} onKeyDown={onKey} onClick={onClick} onDoubleClick={onDouble}>
                <span className="am-bg-label">{t('amap.background')}</span>
                {bgGroups.map((g) => (
                  <span key={g.phase ?? ''} className="am-bg-group" role={g.phase ? 'group' : undefined} aria-label={g.phase ? t('amap.bgPhase', { phase: g.phase }) : undefined}>
                    {g.phase && <span className="am-bg-phase ellipsis" aria-hidden="true" title={g.phase}>{g.phase}</span>}
                    {g.nodes.map((n) => (
                      <button key={n.id} type="button" data-id={n.id} className={`am-chip is-${n.status}${sel === n.id ? ' is-selected' : ''}`}
                        tabIndex={tab(n.id) ? 0 : -1} aria-pressed={sel === n.id} title={n.title}>
                        <Icon name={KIND_ICON[n.kind]} size={13} />
                        <span className="ellipsis">{n.title}</span>
                        <span className="num muted">{(() => { const el = nodeElapsed(n, now); return el != null ? fmtDur(el) : ''; })()}</span>
                        <StatusMark status={n.status} />
                      </button>
                    ))}
                  </span>
                ))}
              </div>
            )}
          </div>
        </div>
        <aside className="am-side" aria-live="polite">
          {shown
            ? <NodeDetails task={task} m={m} n={shown} index={index} now={now} modelName={mn(shown)} onDrill={shown.id !== level ? () => drill(shown.id) : undefined} onNode={goTo} />
            : <StepDetails task={task} m={m} now={now} onJump={() => { onClose(); onJumpMessage(m.id); }} />}
        </aside>
      </div>
    </Modal>
  );
}

/** 键值一行 */
const Row = ({ k, children }: { k: string; children: ReactNode }) => (
  <div className="am-row"><dt>{k}</dt><dd>{children}</dd></div>
);

/** 一段很长的文字：先显示几行，可以展开 */
function Clamp({ label, text, md, copy }: { label: string; text: string; md?: boolean; copy?: string }) {
  const { t } = useT();
  const [all, setAll] = useState(false);
  const [copied, setCopied] = useState(false);
  const long = text.length > 400 || text.split('\n').length > 6;
  return (
    <section className="am-sec">
      <div className="am-sec-head">
        <b>{label}</b>
        <span className="grow" />
        {copy && (
          <button type="button" className="btn xs ghost" onClick={() => { copyText(text); setCopied(true); window.setTimeout(() => setCopied(false), 1500); }}>
            <Icon name={copied ? 'check' : 'copy'} size={12} />{copied ? t('amap.copied') : copy}
          </button>
        )}
      </div>
      <div className={`am-sec-body${long && !all ? ' is-clamped' : ''}`}>
        {md ? <Markdown text={text} /> : <pre className="am-pre">{text}</pre>}
      </div>
      {long && <button type="button" className="am-more" onClick={() => setAll(!all)}>{all ? t('amap.showLess') : t('amap.showAll')}</button>}
    </section>
  );
}

function NodeDetails({ task, m, n, index, now, modelName, onDrill, onNode }: {
  task: Task; m: AgentMessage; n: AgentNode; index: NodeIndex; now: number; modelName: string | undefined;
  /** 钻进它里面；它就是现在这一层的上级时不传 */
  onDrill?: () => void;
  /** 工具调用里点了启动别的节点的那一行：到那个节点 */
  onNode: (id: string) => void;
}) {
  const { t } = useT();
  const detail = useNodeDetail(task.id, m.id, n);
  const det = detail && detail !== 'failed' ? detail : undefined;
  // 重新读失败时完整记录一节不消失：沿用这个节点上次读到的 ref
  const nodeKey = `${m.id}:${n.id}`;
  const lastRef = useRef<{ key: string; ref: NonNullable<AgentNodeDetail['ref']> } | null>(null);
  lastRef.current = stickyRef(lastRef.current, nodeKey, det?.ref ?? undefined);
  const trRef = lastRef.current?.ref;
  const tools = useMemo(() => describeSteps(det?.tools ?? [], [task.agentCwd, task.cwd, task.env?.path ?? ''].filter(Boolean)), [det?.tools, task.agentCwd, task.cwd, task.env?.path]);
  const kids = index.kids.get(n.id)?.length ?? 0;
  const el = nodeElapsed(n, now);
  return (
    <div className="am-detail">
      <div className="am-d-head">
        <span className="am-icon" aria-hidden="true"><Icon name={KIND_ICON[n.kind]} size={16} /></span>
        <div className="am-d-title">
          <b>{n.title}</b>
          <span className="muted small">{[t(`amap.kind.${n.kind}`), n.agentType, t(`amap.status.${n.status}`)].filter(Boolean).join(' · ')}</span>
        </div>
        <StatusMark status={n.status} />
      </div>
      {n.status === 'lost' && <p className="am-note">{t('amap.lostTip')}</p>}
      <dl className="am-rows">
        {modelName && <Row k={t('amap.d.model')}>{modelName}{n.effort ? ` · ${n.effort}` : ''}</Row>}
        {n.phase && <Row k={t('amap.d.phase')}>{n.phase}</Row>}
        {n.tokens != null && <Row k={t('amap.d.tokens')}><span className="num">{fmtNum(n.tokens)}</span></Row>}
        {n.toolCount != null && <Row k={t('amap.d.tools')}><span className="num">{n.toolCount}</span>{n.lastTool ? <span className="muted"> · {t('amap.d.last', { name: n.lastTool })}</span> : null}</Row>}
        {el != null && <Row k={t('amap.d.duration')}><span className="num">{fmtDur(el)}</span>{isOpen(n) ? <span className="muted">{t('amap.d.liveSuffix')}</span> : null}</Row>}
        <Row k={t('amap.d.started')}><span className="num">{new Date(n.startedAt).toLocaleTimeString()}</span></Row>
      </dl>
      {kids > 0 && onDrill && (
        <button type="button" className="btn sm am-drill" onClick={onDrill}>
          <Icon name="arrowRight" size={13} />{t('amap.drill', { n: kids })}
        </button>
      )}
      {detail === undefined && <p className="muted small">{t('amap.loading')}</p>}
      {detail === null && <p className="am-note">{t('amap.noDetail')}</p>}
      {detail === 'failed' && <p className="am-note">{t('amap.loadFailed')}</p>}
      {det?.error && <section className="am-sec"><div className="am-sec-head"><b>{t('amap.error')}</b></div><pre className="am-pre am-err">{det.error}</pre></section>}
      {det?.prompt && <Clamp label={t('amap.prompt')} text={det.prompt} copy={t('amap.copyPrompt')} />}
      {det?.result && <Clamp label={t('amap.result')} text={det.result} md copy={t('amap.copyResult')} />}
      {det?.text && !det.result && <Clamp label={t('amap.text')} text={det.text} md />}
      {tools.length > 0 && (
        <section className="am-sec">
          <div className="am-sec-head"><b>{t('amap.toolList', { n: (det?.toolsDropped ?? 0) + (det?.tools.length ?? 0) })}</b></div>
          {det?.toolsDropped ? <p className="muted small">{t('amap.toolsDropped', { n: det.toolsDropped })}</p> : null}
          <ul className="tsteps am-tools">{tools.map((v, i) => <StepRow key={i} v={v} onNode={v.node && index.byId.has(v.node) ? onNode : undefined} />)}</ul>
        </section>
      )}
      {hasTranscript(m, n, trRef) && <TranscriptSection key={nodeKey} task={task} m={m} n={n} />}
    </div>
  );
}

/** 完整记录一次最多读几条 */
const TRANSCRIPT_LIMIT = 200;

/** 完整记录的一组条目：连着的工具调用合成一个列表（和工具调用一节一样的样子），别的各占一段 */
type TrBlock = { tools: StepView[] } | { e: TranscriptEntry };

function trBlocks(entries: TranscriptEntry[], roots: string[]): TrBlock[] {
  const out: TrBlock[] = [];
  let run: TranscriptEntry[] = [];
  const flush = () => {
    if (!run.length) return;
    const tools = describeSteps(run.map((e) => ({ name: e.tool!.name, detail: e.tool!.detail })), roots);
    if (tools.length) out.push({ tools });
    run = [];
  };
  for (const e of entries) {
    if (e.role === 'tool' && e.tool) { run.push(e); continue; }
    flush();
    out.push({ e });
  }
  flush();
  return out;
}

/** 一条记录：收到的、回复、工具结果、系统消息 */
function TrEntry({ e }: { e: TranscriptEntry }) {
  const { t } = useT();
  const [all, setAll] = useState(false);
  const text = e.text ?? '';
  const long = text.length > 600 || text.split('\n').length > 8;
  return (
    <li className={`am-tr-e is-${e.role}${e.error ? ' is-err' : ''}`}>
      <div className="am-tr-who">
        <b>{t(`amap.tr.role.${e.role}`)}</b>
        {e.tool?.name ? <span className="muted"> · {e.tool.name}</span> : null}
        {e.at ? <span className="muted am-tr-at">{new Date(e.at).toLocaleTimeString()}</span> : null}
      </div>
      {text && (
        <div className={`am-sec-body${long && !all ? ' is-clamped' : ''}`}>
          {e.role === 'assistant' ? <Markdown text={text} /> : <pre className={`am-pre${e.error ? ' am-err' : ''}`}>{text}</pre>}
        </div>
      )}
      {long && <button type="button" className="am-more" onClick={() => setAll(!all)}>{all ? t('amap.showLess') : t('amap.showAll')}</button>}
    </li>
  );
}

/**
 * “完整记录”一节：点了才读（从 Claude Code / Codex 自己的会话记录里读最近的若干条），
 * 读的时候、读失败、读不到（说明原因）、截短了都有提示；可以复制、重新读
 */
function TranscriptSection({ task, m, n }: { task: Task; m: AgentMessage; n: AgentNode }) {
  const { t } = useT();
  const [state, setState] = useState<{ k: 'idle' } | { k: 'loading' } | { k: 'failed' } | { k: 'ok'; r: AgentTranscript }>({ k: 'idle' });
  const [copied, setCopied] = useState(false);
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);
  const load = () => {
    setState({ k: 'loading' });
    api.agentTranscript(task.id, m.id, n.id, TRANSCRIPT_LIMIT)
      .then((r) => { if (alive.current) setState({ k: 'ok', r }); })
      .catch(() => { if (alive.current) setState({ k: 'failed' }); });
  };
  const roots = useMemo(() => [task.agentCwd, task.cwd, task.env?.path ?? ''].filter(Boolean), [task.agentCwd, task.cwd, task.env?.path]);
  const r = state.k === 'ok' ? state.r : null;
  const blocks = useMemo(() => (r ? trBlocks(r.entries, roots) : []), [r, roots]);
  const copy = () => {
    if (!r) return;
    const roles = ['user', 'assistant', 'tool', 'result', 'system'] as const;
    copyText(transcriptText(r.entries, Object.fromEntries(roles.map((x) => [x, t(`amap.tr.role.${x}`)])) as Record<TranscriptEntry['role'], string>));
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  };
  return (
    <section className="am-sec am-tr" aria-busy={state.k === 'loading'}>
      <div className="am-sec-head">
        <b>{t('amap.tr.title')}</b>
        <span className="grow" />
        {r && r.entries.length > 0 && (
          <button type="button" className="btn xs ghost" onClick={copy}>
            <Icon name={copied ? 'check' : 'copy'} size={12} />{copied ? t('amap.copied') : t('amap.tr.copy')}
          </button>
        )}
        {r && <button type="button" className="btn xs ghost" onClick={load}>{t('amap.tr.refresh')}</button>}
      </div>
      {state.k === 'idle' && (
        <>
          <button type="button" className="btn sm am-drill" onClick={load}><Icon name="file" size={13} />{t('amap.tr.load')}</button>
          <p className="muted small">{t('amap.tr.hint', { agent: agentName(m.agent) ?? m.agent, n: TRANSCRIPT_LIMIT })}</p>
        </>
      )}
      {state.k === 'loading' && <p className="muted small" role="status">{t('amap.tr.loading')}</p>}
      {state.k === 'failed' && (
        <p className="am-note">{t('amap.tr.failed')} <button type="button" className="am-more" onClick={load}>{t('amap.tr.retry')}</button></p>
      )}
      {r?.missing && <p className="am-note">{t(`amap.tr.missing.${r.missing}`)}</p>}
      {r && !r.missing && !r.entries.length && <p className="muted small">{t('amap.tr.empty')}</p>}
      {r?.truncated && <p className="muted small">{t('amap.tr.truncated')}</p>}
      {blocks.length > 0 && (
        <ol className="am-tr-list">
          {blocks.map((b, i) => ('tools' in b
            ? <li key={i} className="am-tr-e is-tool"><ul className="tsteps am-tools">{b.tools.map((v, j) => <StepRow key={j} v={v} />)}</ul></li>
            : <TrEntry key={i} e={b.e} />))}
        </ol>
      )}
    </section>
  );
}

/** 最上层的卡片（这一步的 agent 自己）：从消息里拿 */
function StepDetails({ task, m, now, onJump }: { task: Task; m: AgentMessage; now: number; onJump: () => void }) {
  const { t } = useT();
  const modelName = useModelName();
  const tools = useMemo(() => describeSteps(m.tools, [task.agentCwd, task.cwd, task.env?.path ?? ''].filter(Boolean)), [m.tools, m.tools.length, task.agentCwd, task.cwd, task.env?.path]);
  const tok = (u: AgentMessage['usage']) => (u ? (u.inputTokens ?? 0) + (u.outputTokens ?? 0) + (u.cachedTokens ?? 0) : 0);
  const who = agentName(m.agent) ?? m.agent;
  const status = m.status === 'running' ? 'running' : m.status === 'done' ? 'done' : m.status === 'error' ? 'error' : 'stopped';
  const excerpt = m.text.length > 1500 ? `…${m.text.slice(-1500)}` : m.text;
  return (
    <div className="am-detail">
      <div className="am-d-head">
        <span className="am-icon am-agent" aria-hidden="true"><AgentIcon agent={m.agent} size={20} /></span>
        <div className="am-d-title">
          <b>{t('amap.rootTitle', { agent: who, role: t(`role.${m.role}`) })}</b>
          <span className="muted small">{t(`amap.status.${status}`)}</span>
        </div>
        <StatusMark status={status} />
      </div>
      <dl className="am-rows">
        {m.model && <Row k={t('amap.d.model')}>{modelName(m.agent, m.model).name}{m.effort ? ` · ${m.effort}` : ''}</Row>}
        <Row k={t('amap.d.duration')}><span className="num">{fmtDur((m.endedAt ?? now) - m.at)}</span>{m.status === 'running' ? <span className="muted">{t('amap.d.liveSuffix')}</span> : null}</Row>
        {m.usage && (
          <Row k={t('amap.d.usage')}>
            <span className="num">{fmtNum(tok(m.usage))}</span>
            {m.usageSub ? <span className="muted"> · {t('amap.d.usageSub', { n: fmtNum(tok(m.usageSub)) })}</span> : null}
          </Row>
        )}
        <Row k={t('amap.d.tools')}><span className="num">{tools.reduce((n, s) => n + s.n, 0)}</span></Row>
      </dl>
      <button type="button" className="btn sm am-drill" onClick={onJump}><Icon name="arrowDown" size={13} />{t('amap.jumpMsg')}</button>
      {excerpt && <Clamp label={t('amap.text')} text={excerpt} md />}
    </div>
  );
}
