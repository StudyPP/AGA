// 流程画布：把三个软件拖进来，用框决定角色（计划 / 执行 / 审查），连线决定顺序，连回前面 = 审查不通过时循环。
// 右键节点选模型、强度、加速；下面的输入框可以用一句话描述流程，先按规则画、再让 AI 细化。
import { useEffect, useMemo, useRef, useState, type PointerEvent as RPointerEvent } from 'react';
import { compileFlow, flowFromSteps, NODE_H, NODE_W, roleOf, uid, flowName } from '../../shared/flow.ts';
import { routePrompt } from '../../shared/router.ts';
import type { AgentId, AppState, Flow, FlowFrame, FlowNode, ModelCatalog, StepRole } from '../../shared/types.ts';
import { AGENT_IDS, STEP_ROLES } from '../../shared/types.ts';
import { api, ApiError, useAllModels } from './api.ts';
import { errorText, useT } from './i18n.ts';
import { StepPills } from './Messages.tsx';
import { AgentIcon, Icon, Popover, agentName } from './ui.tsx';

type Sel = { kind: 'node' | 'frame' | 'edge'; id: string } | null;
type Menu = { x: number; y: number; wx: number; wy: number; target: Sel };
type Drag =
  | { kind: 'pan'; sx: number; sy: number; vx: number; vy: number }
  | { kind: 'node'; id: string; sx: number; sy: number; ox: number; oy: number; moved: boolean }
  | { kind: 'frame'; id: string; sx: number; sy: number; ox: number; oy: number; inside: { id: string; x: number; y: number }[] }
  | { kind: 'resize'; id: string; sx: number; sy: number; ow: number; oh: number }
  | { kind: 'link'; from: string; x: number; y: number };

const emptyFlow = (name: string): Flow => ({ id: uid(), name, nodes: [], frames: [], edges: [], maxLoops: 2, updatedAt: Date.now(), autoName: true });

export function Flows({ state, draft, onDraftTaken, onUse, notify }: {
  state: AppState;
  /** 从输入框“在流程画布中打开”带来的流程 */
  draft: Flow | null;
  onDraftTaken: () => void;
  onUse: (flow: Flow) => void;
  notify: (m: string) => void;
}) {
  const { t } = useT();
  const catalogs = useAllModels();
  const [flow, setFlowState] = useState<Flow>(() => draft ?? state.flows[0] ?? emptyFlow(t('flows.untitled')));
  const [sel, setSel] = useState<Sel>(null);
  const [view, setView] = useState({ x: 40, y: 40, k: 1 });
  const [menu, setMenu] = useState<Menu | null>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const [listOpen, setListOpen] = useState(false);
  const canvasRef = useRef<HTMLDivElement>(null);
  const dirty = useRef(false);

  // 从输入框带来的草稿：存下来并打开
  useEffect(() => {
    if (!draft) return;
    setFlowState(draft);
    dirty.current = true;
    onDraftTaken();
    requestAnimationFrame(() => fit(draft));
  }, [draft]);

  // 改动后自动保存
  useEffect(() => {
    if (!dirty.current) return;
    const id = window.setTimeout(() => {
      dirty.current = false;
      api.saveFlow(flow).catch((e) => notify(errorText(t, e instanceof ApiError ? e.message : String(e))));
    }, 500);
    return () => window.clearTimeout(id);
  }, [flow]);

  // 自动起名的流程：节点、连线、模型变了，名字跟着变；用户自己改过名字就不再动
  const update = (fn: (f: Flow) => Flow) => {
    dirty.current = true;
    setFlowState((f) => {
      const next = fn(f);
      const named = next.autoName && next.nodes.length ? { name: flowName(compileFlow(next), next.maxLoops, state.settings.lang) } : {};
      return { ...next, ...named, updatedAt: Date.now() };
    });
  };
  const steps = useMemo(() => compileFlow(flow), [flow]);
  const order = useMemo(() => new Map(steps.map((s, i) => [s.nodeId, i])), [steps]);

  // ---------- 坐标 ----------
  const toWorld = (cx: number, cy: number) => {
    const r = canvasRef.current!.getBoundingClientRect();
    return { x: (cx - r.left - view.x) / view.k, y: (cy - r.top - view.y) / view.k };
  };
  const fit = (f: Flow = flow) => {
    const el = canvasRef.current;
    if (!el) return;
    const boxes = [...f.nodes.map((n) => ({ x: n.x, y: n.y, w: NODE_W, h: NODE_H })), ...f.frames];
    if (!boxes.length) { setView({ x: 40, y: 40, k: 1 }); return; }
    const minX = Math.min(...boxes.map((b) => b.x)) - 40;
    const minY = Math.min(...boxes.map((b) => b.y)) - 40;
    const maxX = Math.max(...boxes.map((b) => b.x + b.w)) + 40;
    const maxY = Math.max(...boxes.map((b) => b.y + b.h)) + 120;
    const k = Math.min(1.2, Math.max(0.3, Math.min(el.clientWidth / (maxX - minX), el.clientHeight / (maxY - minY))));
    setView({ k, x: (el.clientWidth - (maxX - minX) * k) / 2 - minX * k, y: (el.clientHeight - (maxY - minY) * k) / 2 - minY * k });
  };
  useEffect(() => { fit(); }, [flow.id]);

  // ---------- 增删 ----------
  const addNode = (agent: AgentId, x: number, y: number) => {
    const n: FlowNode = { id: uid(), agent, model: '', effort: '', fast: false, x: Math.round(x - NODE_W / 2), y: Math.round(y - NODE_H / 2) };
    update((f) => {
      // 自动接在最后一个节点后面
      const last = steps.length ? steps[steps.length - 1].nodeId : null;
      return { ...f, nodes: [...f.nodes, n], edges: last ? [...f.edges, { id: uid(), from: last, to: n.id }] : f.edges };
    });
    setSel({ kind: 'node', id: n.id });
  };
  const addFrame = (role: StepRole, x: number, y: number) => {
    const fr: FlowFrame = { id: uid(), role, x: Math.round(x - 150), y: Math.round(y - 30), w: 300, h: 180 };
    update((f) => ({ ...f, frames: [...f.frames, fr] }));
    setSel({ kind: 'frame', id: fr.id });
  };
  const remove = (s: Sel) => {
    if (!s) return;
    update((f) => s.kind === 'node'
      ? { ...f, nodes: f.nodes.filter((n) => n.id !== s.id), edges: f.edges.filter((e) => e.from !== s.id && e.to !== s.id) }
      : s.kind === 'frame' ? { ...f, frames: f.frames.filter((x) => x.id !== s.id) }
        : { ...f, edges: f.edges.filter((e) => e.id !== s.id) });
    setSel(null);
  };
  const patchNode = (id: string, p: Partial<FlowNode>) => update((f) => ({ ...f, nodes: f.nodes.map((n) => (n.id === id ? { ...n, ...p } : n)) }));

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.key === 'Delete' || e.key === 'Backspace') && sel && !(e.target as HTMLElement).closest('input, textarea, select')) { e.preventDefault(); remove(sel); }
      if (e.key === 'Escape') { setMenu(null); setSel(null); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [sel]);

  // ---------- 指针 ----------
  const onPointerMove = (e: RPointerEvent) => {
    if (!drag) return;
    const dx = (e.clientX - (drag as any).sx) / view.k;
    const dy = (e.clientY - (drag as any).sy) / view.k;
    if (drag.kind === 'pan') setView((v) => ({ ...v, x: drag.vx + (e.clientX - drag.sx), y: drag.vy + (e.clientY - drag.sy) }));
    else if (drag.kind === 'node') {
      if (Math.abs(dx) + Math.abs(dy) > 2) drag.moved = true;
      patchNode(drag.id, { x: Math.round(drag.ox + dx), y: Math.round(drag.oy + dy) });
    } else if (drag.kind === 'frame') {
      update((f) => ({
        ...f,
        frames: f.frames.map((x) => (x.id === drag.id ? { ...x, x: Math.round(drag.ox + dx), y: Math.round(drag.oy + dy) } : x)),
        nodes: f.nodes.map((n) => { const o = drag.inside.find((i) => i.id === n.id); return o ? { ...n, x: Math.round(o.x + dx), y: Math.round(o.y + dy) } : n; }),
      }));
    } else if (drag.kind === 'resize') {
      update((f) => ({ ...f, frames: f.frames.map((x) => (x.id === drag.id ? { ...x, w: Math.max(160, Math.round(drag.ow + dx)), h: Math.max(110, Math.round(drag.oh + dy)) } : x)) }));
    } else if (drag.kind === 'link') {
      const w = toWorld(e.clientX, e.clientY);
      setDrag({ ...drag, x: w.x, y: w.y });
    }
  };
  const onPointerUp = (e: RPointerEvent) => {
    if (drag?.kind === 'link') {
      const hit = (document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null)?.closest('[data-node]') as HTMLElement | null;
      const to = hit?.dataset.node;
      if (to && to !== drag.from && !flow.edges.some((x) => x.from === drag.from && x.to === to)) {
        update((f) => ({ ...f, edges: [...f.edges, { id: uid(), from: drag.from, to }] }));
      }
    }
    setDrag(null);
  };
  const startPan = (e: RPointerEvent) => {
    if (e.button === 2) return;
    setMenu(null);
    setSel(null);
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    setDrag({ kind: 'pan', sx: e.clientX, sy: e.clientY, vx: view.x, vy: view.y });
  };
  const onWheel = (e: React.WheelEvent) => {
    const r = canvasRef.current!.getBoundingClientRect();
    const mx = e.clientX - r.left;
    const my = e.clientY - r.top;
    setView((v) => {
      const k = Math.min(2, Math.max(0.3, v.k * (e.deltaY < 0 ? 1.1 : 1 / 1.1)));
      return { k, x: mx - ((mx - v.x) * k) / v.k, y: my - ((my - v.y) * k) / v.k };
    });
  };
  const openMenu = (e: React.MouseEvent, target: Sel) => {
    e.preventDefault();
    e.stopPropagation();
    const r = canvasRef.current!.getBoundingClientRect();
    const w = toWorld(e.clientX, e.clientY);
    setSel(target);
    setMenu({ x: e.clientX - r.left, y: e.clientY - r.top, wx: w.x, wy: w.y, target });
  };

  // ---------- 拖入 ----------
  const onDrop = (e: React.DragEvent) => {
    e.preventDefault();
    const raw = e.dataTransfer.getData('application/x-aga');
    if (!raw) return;
    const d = JSON.parse(raw);
    const w = toWorld(e.clientX, e.clientY);
    if (d.type === 'node') addNode(d.agent, w.x, w.y);
    else if (d.type === 'frame') addFrame(d.role, w.x, w.y);
  };

  // ---------- 流程列表 ----------
  const switchTo = (f: Flow) => { setFlowState(f); setSel(null); setMenu(null); setListOpen(false); };
  const newFlow = () => { const f = emptyFlow(t('flows.untitled')); dirty.current = true; setFlowState(f); setListOpen(false); };
  const del = async () => {
    if (!confirm(t('flows.deleteConfirm', { name: flow.name }))) return;
    await api.deleteFlow(flow.id).catch(() => {});
    const rest = state.flows.filter((f) => f.id !== flow.id);
    setFlowState(rest[0] ?? emptyFlow(t('flows.untitled')));
  };

  const nodeById = new Map(flow.nodes.map((n) => [n.id, n]));
  const backEdge = (from: string, to: string) => (order.get(to) ?? 0) < (order.get(from) ?? 0);

  return (
    <div className="page flows-page">
      <div className="page-head drag">
        <Icon name="flow" size={16} className="muted" />
        <input className="flow-name no-drag" value={flow.name} aria-label={t('flows.name')}
          onChange={(e) => { const name = e.target.value; update((f) => ({ ...f, name, autoName: false })); }} />
        <span className="pop-anchor no-drag">
          <button type="button" className="icon-btn" aria-expanded={listOpen} aria-label={t('route.savedFlows')} title={t('route.savedFlows')} onClick={() => setListOpen(!listOpen)}>
            <Icon name="chevronDown" size={14} />
          </button>
          <Popover open={listOpen} onClose={() => setListOpen(false)} anchor="bottom-left" className="menu-pop wide">
            <div className="pop-title">{t('route.savedFlows')}</div>
            {state.flows.map((f) => (
              <button key={f.id} type="button" className="menu-item" onClick={() => switchTo(f)}>
                <span className="grow col"><span className="mi-title">{f.name}</span><StepPills steps={compileFlow(f)} compact /></span>
                {f.id === flow.id && <Icon name="check" size={16} />}
              </button>
            ))}
            <div className="menu-sep" />
            <button type="button" className="menu-item" onClick={newFlow}><Icon name="plus" size={14} /><span className="grow">{t('flows.new')}</span></button>
          </Popover>
        </span>
        <span className="spacer" />
        <button type="button" className="btn no-drag" onClick={newFlow}><Icon name="plus" size={14} />{t('flows.new')}</button>
        <button type="button" className="icon-btn no-drag" title={t('flows.delete')} aria-label={t('flows.delete')} onClick={del}><Icon name="trash" size={15} /></button>
        <button type="button" className="btn primary no-drag" disabled={!steps.length}
          onClick={() => { api.saveFlow(flow).then((f) => onUse(f)).catch((e) => notify(errorText(t, e instanceof ApiError ? e.message : String(e)))); }}>
          <Icon name="arrow" size={14} />{t('flows.use')}
        </button>
        <span className="titlebar-space" />
      </div>

      <div className="flows-body">
        <aside className="flow-palette">
          <div className="palette-label">{t('flows.apps')}</div>
          {AGENT_IDS.map((a) => (
            <div key={a} className="palette-item" draggable role="button" tabIndex={0}
              onDragStart={(e) => { e.dataTransfer.setData('application/x-aga', JSON.stringify({ type: 'node', agent: a })); e.dataTransfer.effectAllowed = 'copy'; }}
              onKeyDown={(e) => { if (e.key === 'Enter') { const el = canvasRef.current!; const w = toWorld(el.getBoundingClientRect().left + el.clientWidth / 2, el.getBoundingClientRect().top + el.clientHeight / 2); addNode(a, w.x, w.y); } }}>
              <AgentIcon agent={a} size={26} />
              <span>{agentName(a)}</span>
            </div>
          ))}
          <div className="palette-label">{t('flows.frames')}</div>
          {STEP_ROLES.map((r) => (
            <div key={r} className={`palette-frame ${r}`} draggable role="button" tabIndex={0}
              onDragStart={(e) => { e.dataTransfer.setData('application/x-aga', JSON.stringify({ type: 'frame', role: r })); e.dataTransfer.effectAllowed = 'copy'; }}>
              <Icon name="frame" size={14} />{t(`step.${r}`)}
            </div>
          ))}
          <div className="palette-label">{t('flows.steps')}</div>
          {steps.length ? (
            <ol className="order-list">
              {steps.map((s, i) => (
                <li key={s.nodeId}>
                  <button type="button" className={sel?.id === s.nodeId ? 'on' : ''} onClick={() => setSel({ kind: 'node', id: s.nodeId })}>
                    <span className="order-n">{i + 1}</span><AgentIcon agent={s.agent} size={14} />
                    <span className="ellipsis grow">{s.model || agentName(s.agent)}</span>
                    <span className={`role-dot ${s.role}`}>{t(`step.${s.role}`)}</span>
                    {s.loopTo != null && <span className="muted small"><Icon name="loop" size={11} />{s.loopTo + 1}</span>}
                  </button>
                </li>
              ))}
            </ol>
          ) : <div className="muted small">{t('flows.noSteps')}</div>}
          <div className="palette-row">
            <span className="grow small">{t('flows.maxLoops')}</span>
            <div className="stepper">
              <button type="button" aria-label="-" onClick={() => update((f) => ({ ...f, maxLoops: Math.max(0, f.maxLoops - 1) }))}>−</button>
              <span>{flow.maxLoops}</span>
              <button type="button" aria-label="+" onClick={() => update((f) => ({ ...f, maxLoops: Math.min(5, f.maxLoops + 1) }))}>+</button>
            </div>
          </div>
          {flow.edges.length === 0 && <p className="muted small palette-hint">{t('flows.hint')}</p>}
        </aside>

        <div className="flow-stage">
          <div ref={canvasRef} className={`flow-canvas${drag?.kind === 'pan' ? ' panning' : ''}`}
            style={{ backgroundPosition: `${view.x}px ${view.y}px`, backgroundSize: `${24 * view.k}px ${24 * view.k}px` }}
            onPointerDown={startPan} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onWheel={onWheel}
            onContextMenu={(e) => openMenu(e, null)} onDragOver={(e) => e.preventDefault()} onDrop={onDrop}>
            <div className="flow-world" style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.k})` }}>
              {flow.frames.map((fr) => (
                <div key={fr.id} className={`flow-frame ${fr.role}${sel?.id === fr.id ? ' sel' : ''}`} style={{ left: fr.x, top: fr.y, width: fr.w, height: fr.h }}
                  onContextMenu={(e) => openMenu(e, { kind: 'frame', id: fr.id })}>
                  <div className="frame-head" onPointerDown={(e) => {
                    if (e.button !== 0) return;
                    e.stopPropagation();
                    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
                    setSel({ kind: 'frame', id: fr.id });
                    setMenu(null);
                    const inside = flow.nodes.filter((n) => { const cx = n.x + NODE_W / 2; const cy = n.y + NODE_H / 2; return cx >= fr.x && cx <= fr.x + fr.w && cy >= fr.y && cy <= fr.y + fr.h; })
                      .map((n) => ({ id: n.id, x: n.x, y: n.y }));
                    setDrag({ kind: 'frame', id: fr.id, sx: e.clientX, sy: e.clientY, ox: fr.x, oy: fr.y, inside });
                  }}>
                    <Icon name="frame" size={12} />{t(`step.${fr.role}`)}
                  </div>
                  <div className="frame-resize" onPointerDown={(e) => {
                    e.stopPropagation();
                    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
                    setDrag({ kind: 'resize', id: fr.id, sx: e.clientX, sy: e.clientY, ow: fr.w, oh: fr.h });
                  }} />
                </div>
              ))}

              <svg className="flow-edges" width="1" height="1">
                <defs>
                  <marker id="aga-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                    <path d="M0 0L10 5L0 10z" fill="currentColor" />
                  </marker>
                </defs>
                {flow.edges.map((ed) => {
                  const a = nodeById.get(ed.from);
                  const b = nodeById.get(ed.to);
                  if (!a || !b) return null;
                  const back = backEdge(ed.from, ed.to);
                  let d: string;
                  let lx: number;
                  let ly: number;
                  if (back) {
                    const sx = a.x + NODE_W / 2; const sy = a.y + NODE_H;
                    const tx = b.x + NODE_W / 2; const ty = b.y + NODE_H;
                    const drop = Math.max(sy, ty) + 70;
                    d = `M${sx},${sy} C${sx},${drop} ${tx},${drop} ${tx},${ty + 4}`;
                    lx = (sx + tx) / 2; ly = drop - 16;
                  } else {
                    const sx = a.x + NODE_W; const sy = a.y + NODE_H / 2;
                    const tx = b.x; const ty = b.y + NODE_H / 2;
                    const c = Math.max(40, Math.abs(tx - sx) / 2);
                    d = `M${sx},${sy} C${sx + c},${sy} ${tx - c},${ty} ${tx - 4},${ty}`;
                    lx = (sx + tx) / 2; ly = (sy + ty) / 2;
                  }
                  return (
                    <g key={ed.id} className={`edge${back ? ' back' : ''}${sel?.id === ed.id ? ' sel' : ''}`}
                      onPointerDown={(e) => { e.stopPropagation(); setSel({ kind: 'edge', id: ed.id }); setMenu(null); }}
                      onContextMenu={(e) => openMenu(e, { kind: 'edge', id: ed.id })}>
                      <path d={d} className="edge-hit" />
                      <path d={d} className="edge-line" markerEnd="url(#aga-arrow)" />
                      {back && <text x={lx} y={ly} textAnchor="middle" className="edge-label">↺ {t('flows.loopEdge')}</text>}
                    </g>
                  );
                })}
                {drag?.kind === 'link' && (() => {
                  const a = nodeById.get(drag.from);
                  if (!a) return null;
                  const sx = a.x + NODE_W; const sy = a.y + NODE_H / 2;
                  return <path d={`M${sx},${sy} C${sx + 60},${sy} ${drag.x - 60},${drag.y} ${drag.x},${drag.y}`} className="edge-line temp" />;
                })()}
              </svg>

              {flow.nodes.map((n) => {
                const role = roleOf(n, flow.frames);
                const cat = catalogs[n.agent];
                const model = cat?.models.find((m) => m.id === n.model);
                return (
                  <div key={n.id} data-node={n.id} className={`flow-node ${role}${sel?.id === n.id ? ' sel' : ''}`} style={{ left: n.x, top: n.y, width: NODE_W, height: NODE_H }}
                    onPointerDown={(e) => {
                      if (e.button !== 0) return;
                      e.stopPropagation();
                      (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
                      setSel({ kind: 'node', id: n.id });
                      setMenu(null);
                      setDrag({ kind: 'node', id: n.id, sx: e.clientX, sy: e.clientY, ox: n.x, oy: n.y, moved: false });
                    }}
                    onContextMenu={(e) => openMenu(e, { kind: 'node', id: n.id })}>
                    <span className="node-order">{(order.get(n.id) ?? 0) + 1}</span>
                    <div className="node-top">
                      <AgentIcon agent={n.agent} size={22} />
                      <b className="ellipsis">{agentName(n.agent)}</b>
                      <span className={`node-role ${role}`}>{t(`step.${role}`)}</span>
                    </div>
                    <div className="node-sub">
                      <span className="ellipsis">{model?.label ?? (n.model || t('model.default'))}</span>
                      {n.effort && <span className="effort-tag">{t(`effort.${n.effort}`) === `effort.${n.effort}` ? n.effort : t(`effort.${n.effort}`)}</span>}
                      {n.fast && <Icon name="boltFill" size={12} className="accent" />}
                    </div>
                    <span className="node-in" />
                    <span className="node-out" title="→" onPointerDown={(e) => {
                      e.stopPropagation();
                      canvasRef.current?.setPointerCapture(e.pointerId);
                      const w = toWorld(e.clientX, e.clientY);
                      setDrag({ kind: 'link', from: n.id, x: w.x, y: w.y });
                    }} />
                  </div>
                );
              })}
            </div>

            {!flow.nodes.length && !flow.frames.length && <div className="canvas-empty">{t('flows.empty')}</div>}

            {menu && (
              <ContextMenu menu={menu} flow={flow} catalogs={catalogs} onClose={() => setMenu(null)}
                patchNode={patchNode} remove={remove}
                setFrameRole={(id, role) => update((f) => ({ ...f, frames: f.frames.map((x) => (x.id === id ? { ...x, role } : x)) }))}
                duplicate={(id) => { const n = nodeById.get(id); if (n) update((f) => ({ ...f, nodes: [...f.nodes, { ...n, id: uid(), x: n.x + 24, y: n.y + NODE_H + 24 }] })); }}
                addNode={(a) => addNode(a, menu.wx, menu.wy)} addFrame={(r) => addFrame(r, menu.wx, menu.wy)} />
            )}
          </div>

          <div className="canvas-tools">
            <button type="button" className="icon-btn" aria-label="−" onClick={() => setView((v) => ({ ...v, k: Math.max(0.3, v.k / 1.2) }))}>−</button>
            <span className="small muted">{Math.round(view.k * 100)}%</span>
            <button type="button" className="icon-btn" aria-label="+" onClick={() => setView((v) => ({ ...v, k: Math.min(2, v.k * 1.2) }))}>+</button>
            <button type="button" className="icon-btn" title={t('flows.fit')} aria-label={t('flows.fit')} onClick={() => fit()}><Icon name="zoomFit" size={15} /></button>
          </div>

          <FlowChat state={state} catalogs={catalogs} onFlow={(f) => {
            // 用户自己起过名字就保留，否则用新画出来的流程的名字
            update((cur) => (cur.autoName === false ? { ...f, id: cur.id, name: cur.name, autoName: false } : { ...f, id: cur.id, autoName: true }));
            requestAnimationFrame(() => fit(f));
          }} />
        </div>
      </div>
    </div>
  );
}

// ---------- 右键菜单 ----------

function ContextMenu({ menu, flow, catalogs, onClose, patchNode, remove, setFrameRole, duplicate, addNode, addFrame }: {
  menu: Menu; flow: Flow; catalogs: Partial<Record<AgentId, ModelCatalog>>; onClose: () => void;
  patchNode: (id: string, p: Partial<FlowNode>) => void; remove: (s: Sel) => void;
  setFrameRole: (id: string, r: StepRole) => void; duplicate: (id: string) => void;
  addNode: (a: AgentId) => void; addFrame: (r: StepRole) => void;
}) {
  const { t } = useT();
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ x: menu.x, y: menu.y });
  useEffect(() => {
    // 贴着画布边缘时往里收
    const el = ref.current;
    const parent = el?.parentElement;
    if (!el || !parent) return;
    setPos({ x: Math.min(menu.x, parent.clientWidth - el.offsetWidth - 8), y: Math.min(menu.y, parent.clientHeight - el.offsetHeight - 8) });
  }, [menu]);
  const tg = menu.target;
  const node = tg?.kind === 'node' ? flow.nodes.find((n) => n.id === tg.id) : null;
  const frame = tg?.kind === 'frame' ? flow.frames.find((f) => f.id === tg.id) : null;
  const cat = node ? catalogs[node.agent] : null;
  const model = node && cat ? cat.models.find((m) => m.id === node.model) : null;
  const efforts = node ? (model ?? (node.model ? null : cat?.models[0]))?.efforts ?? [] : [];
  const insideFrame = node ? flow.frames.some((f) => { const cx = node.x + NODE_W / 2; const cy = node.y + NODE_H / 2; return cx >= f.x && cx <= f.x + f.w && cy >= f.y && cy <= f.y + f.h; }) : false;
  const canFast = !!cat?.fast && (model ? model.fast !== false : true);
  const effortLabel = (e: string) => (t(`effort.${e}`) === `effort.${e}` ? e : t(`effort.${e}`));

  return (
    <div ref={ref} className="ctx-menu" style={{ left: pos.x, top: pos.y }} onPointerDown={(e) => e.stopPropagation()} onContextMenu={(e) => e.preventDefault()}>
      {node && (
        <>
          <div className="ctx-head"><AgentIcon agent={node.agent} size={16} />{agentName(node.agent)}</div>
          <div className="pop-title">{t('flows.ctx.model')}</div>
          <div className="ctx-scroll">
            <button type="button" className="menu-item" onClick={() => patchNode(node.id, { model: '', effort: '' })}>
              <span className="grow">{t('model.default')}</span>{!node.model && <Icon name="check" size={14} />}
            </button>
            {(cat?.models ?? []).filter((m) => !m.more || node.model === m.id).map((m) => (
              <button key={m.id} type="button" className="menu-item" onClick={() => patchNode(node.id, { model: m.id, effort: m.efforts.includes(node.effort) ? node.effort : '' })}>
                <span className="grow">{m.label}</span>{node.model === m.id && <Icon name="check" size={14} />}
              </button>
            ))}
          </div>
          {efforts.length > 0 && (
            <>
              <div className="pop-title">{t('flows.ctx.effort')}</div>
              <div className="effort-seg small">
                <button type="button" role="radio" aria-checked={!node.effort} onClick={() => patchNode(node.id, { effort: '' })}>{t('model.default')}</button>
                {efforts.map((e) => <button key={e} type="button" role="radio" aria-checked={node.effort === e} onClick={() => patchNode(node.id, { effort: e })}>{effortLabel(e)}</button>)}
              </div>
            </>
          )}
          <button type="button" className="menu-item" disabled={!canFast} onClick={() => patchNode(node.id, { fast: !node.fast })} title={t(`model.fastHint.${node.agent}`)}>
            <Icon name={node.fast ? 'boltFill' : 'bolt'} size={14} className={node.fast ? 'accent' : ''} /><span className="grow">{t('flows.ctx.fast')}</span>
            {node.fast && <Icon name="check" size={14} />}
          </button>
          {!insideFrame && (
            <>
              <div className="pop-title">{t('flows.ctx.role')}</div>
              <div className="effort-seg small">
                {STEP_ROLES.map((r) => <button key={r} type="button" role="radio" aria-checked={(node.role ?? 'work') === r} onClick={() => patchNode(node.id, { role: r })}>{t(`step.${r}`)}</button>)}
              </div>
            </>
          )}
          <div className="menu-sep" />
          <button type="button" className="menu-item" onClick={() => { duplicate(node.id); onClose(); }}><Icon name="copy" size={14} /><span className="grow">{t('flows.ctx.duplicate')}</span></button>
          <button type="button" className="menu-item danger" onClick={() => { remove(tg); onClose(); }}><Icon name="trash" size={14} /><span className="grow">{t('flows.ctx.delete')}</span></button>
        </>
      )}
      {frame && (
        <>
          <div className="pop-title">{t('flows.ctx.frameRole')}</div>
          {STEP_ROLES.map((r) => (
            <button key={r} type="button" className="menu-item" onClick={() => { setFrameRole(frame.id, r); onClose(); }}>
              <span className={`role-dot ${r}`} /><span className="grow">{t(`step.${r}`)}</span>{frame.role === r && <Icon name="check" size={14} />}
            </button>
          ))}
          <div className="menu-sep" />
          <button type="button" className="menu-item danger" onClick={() => { remove(tg); onClose(); }}><Icon name="trash" size={14} /><span className="grow">{t('flows.ctx.delete')}</span></button>
        </>
      )}
      {tg?.kind === 'edge' && (
        <button type="button" className="menu-item danger" onClick={() => { remove(tg); onClose(); }}><Icon name="trash" size={14} /><span className="grow">{t('flows.ctx.deleteEdge')}</span></button>
      )}
      {!tg && (
        <>
          <div className="pop-title">{t('flows.ctx.addNode')}</div>
          {AGENT_IDS.map((a) => (
            <button key={a} type="button" className="menu-item" onClick={() => { addNode(a); onClose(); }}><AgentIcon agent={a} size={16} /><span className="grow">{agentName(a)}</span></button>
          ))}
          <div className="pop-title">{t('flows.ctx.addFrame')}</div>
          {STEP_ROLES.map((r) => (
            <button key={r} type="button" className="menu-item" onClick={() => { addFrame(r); onClose(); }}><span className={`role-dot ${r}`} /><span className="grow">{t(`step.${r}`)}</span></button>
          ))}
        </>
      )}
    </div>
  );
}

// ---------- 用一句话描述流程 ----------

function FlowChat({ state, catalogs, onFlow }: { state: AppState; catalogs: Partial<Record<AgentId, ModelCatalog>>; onFlow: (f: Flow) => void }) {
  const { t } = useT();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const ccReady = state.agents.some((a) => a.id === 'cc' && a.health !== 'missing');
  const [useAi, setUseAi] = useState(ccReady);

  const draw = async () => {
    const desc = text.trim();
    if (!desc || busy) return;
    // 先按规则立刻画一版
    const r = routePrompt(desc, {
      executor: state.settings.executor, reviewer: state.settings.reviewer,
      catalogs: Object.fromEntries(Object.entries(catalogs).map(([a, c]) => [a, c!.models])),
    });
    if (r.matched) {
      onFlow(flowFromSteps(r.steps, '', state.settings.maxLoops, state.settings.lang));
      setStatus(useAi ? t('flows.quickDone', { n: r.steps.length }) : t('flows.drew', { n: r.steps.length }));
    }
    if (!useAi) {
      if (!r.matched) setStatus(t('flows.failed', { msg: '—' }));
      return;
    }
    setBusy(true);
    if (!r.matched) setStatus(t('flows.drafting', { agent: 'Claude Haiku' }));
    try {
      const f = await api.draftFlow(desc, ccReady ? 'cc' : undefined);
      onFlow(f);
      setStatus(t('flows.drew', { n: f.nodes.length }));
    } catch (e) {
      setStatus(t('flows.failed', { msg: errorText(t, e instanceof ApiError ? e.message : String(e)) }));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flow-chat">
      {status && <div className="flow-chat-status">{busy && <span className="spinner" />}{status}</div>}
      <form className="flow-chat-box" onSubmit={(e) => { e.preventDefault(); draw(); }}>
        <span className="flow-chat-icon" aria-hidden="true"><Icon name="flow" size={15} /></span>
        <input value={text} onChange={(e) => setText(e.target.value)} placeholder={t('flows.chatPlaceholder')} aria-label={t('flows.chatPlaceholder')} />
        {/* AI 理解：开着时识别不了的描述交给 Claude Haiku 画；关着只用本地规则 */}
        <button type="button" className={`ai-chip${useAi && ccReady ? ' on' : ''}`} aria-pressed={useAi && ccReady} disabled={!ccReady}
          title={t('flows.useAi')} onClick={() => setUseAi(!useAi)}>
          <Icon name="sparkle" size={13} />AI
        </button>
        <button type="submit" className="send-btn" aria-label={t('flows.draft')} title={t('flows.draft')} disabled={!text.trim() || busy}>
          {busy ? <span className="spinner" /> : <Icon name="arrow" size={16} />}
        </button>
      </form>
    </div>
  );
}
