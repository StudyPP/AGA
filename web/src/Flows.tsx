// 流程画布：左边是可以拖进来的东西（软件、常用模型、分工框），右边是选中内容的设置。
// 框决定角色和分工，连线决定顺序：连回前面 = 循环；从一个节点分出几条线 = 并行。
// 下面的输入框可以用一句话描述流程，先按规则画、再让模型细化。
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as RPointerEvent } from 'react';
import { compileFlow, dropFrameKinds, edgeStyleOf, elbowPath, flowFromSteps, flowSentence, frameOf, kindOf, MAX_LOOPS, maxLoopOf, NODE_H, NODE_W, roleOf, roundedPolyline, stagesOf, uid, uniqueFlowName } from '../../shared/flow.ts';
import { findKind, isSummaryStep, kindColor, kindsFor } from '../../shared/roles.ts';
import { kindStyle } from './rolePalettes.ts';
import { routePrompt } from '../../shared/router.ts';
import type { AgentId, AppState, Flow, FlowFrame, FlowNode, FlowStep, ModelCatalog, RoleKind, StepRole } from '../../shared/types.ts';
import { STEP_ROLES } from '../../shared/types.ts';
import { api, ApiError, useAllModels } from './api.ts';
import { modelNameFrom } from './modelNames.tsx';
import { FlowInspector, flowWarnings, stepLabels, type LintFix } from './FlowInspector.tsx';
import { errorText, useT } from './i18n.ts';
import { StepPills } from './Messages.tsx';
import { effortLabel } from './ModelMenu.tsx';
import { motionReduced } from './motion.ts';
import { RelayRail, type RailStatus } from './RelayRail.tsx';
import { RoleDialog, useCommonModels } from './SettingsCanvas.tsx';
import { AgentIcon, Icon, MenuCheck, ResizeHandle, agentName, useMenuNav, useWidth } from './ui.tsx';
import './canvas.css';
import { ask } from './embed.ts';
import { draftPick } from '../../shared/agentPick.ts';
import { pickLabel, usableAgents } from './AgentModelPicker.tsx';

type Sel = { kind: 'node' | 'frame' | 'edge'; id: string } | null;
type Menu = { x: number; y: number; wx: number; wy: number; target: Sel };
type Drag =
  | { kind: 'pan'; sx: number; sy: number; vx: number; vy: number }
  | { kind: 'node'; id: string; sx: number; sy: number; ox: number; oy: number; moved: boolean; group?: { id: string; x: number; y: number }[] }
  | { kind: 'frame'; id: string; sx: number; sy: number; ox: number; oy: number; inside: { id: string; x: number; y: number }[] }
  // 改大小：dir 是按住的边或角（n / s / e / w 的组合），o 是开始时的框
  | { kind: 'resize'; id: string; sx: number; sy: number; dir: string; o: Box }
  | { kind: 'link'; from: string; x: number; y: number }
  // 框选：画布内的屏幕坐标
  | { kind: 'marquee'; sx: number; sy: number; x: number; y: number };

type Box = { x: number; y: number; w: number; h: number };
/** 框的八个把手：四条边、四个角 */
const RZ_DIRS = ['n', 's', 'e', 'w', 'nw', 'ne', 'sw', 'se'] as const;
/** 框最小的尺寸 */
const FRAME_MIN_W = 160;
const FRAME_MIN_H = 110;

const emptyFlow = (name: string): Flow => ({ id: uid(), name, nodes: [], frames: [], edges: [], maxLoops: 2, updatedAt: Date.now(), autoName: true });

// 对齐网格：背景点阵 20px，吸附 10px（两格一个点）
const SNAP = 10;
const DOT = 20;
/** 画布至少留这么宽，放不下时两侧面板改成浮层 */
const MIN_STAGE = 400;
// 跟设置里的“减少动画”走（开 / 关能覆盖系统）
const reducedMotion = motionReduced;
type Template = { id: string; icon: string; steps: Omit<FlowStep, 'nodeId'>[] };

/** 快速开始的模板：用已经添加、能用的 agent 填 */
function templates(agents: AgentId[], executor: AgentId, reviewer: AgentId | null): Template[] {
  const a = agents.includes(executor) ? executor : agents[0];
  if (!a) return [];
  const b = (reviewer && reviewer !== a && agents.includes(reviewer) ? reviewer : agents.find((x) => x !== a)) ?? a;
  const st = (agent: AgentId, role: StepRole, extra: Partial<FlowStep> = {}): Omit<FlowStep, 'nodeId'> => ({ agent, role, model: '', effort: '', fast: false, ...extra });
  return [
    { id: 'build-review', icon: 'loop', steps: [st(a, 'work'), st(b, 'review', { loopTo: 0 })] },
    { id: 'plan-build-review', icon: 'list', steps: [st(b, 'plan'), st(a, 'work'), st(b, 'review', { loopTo: 1 })] },
    { id: 'parallel', icon: 'parallel', steps: [st(b, 'plan'), st(a, 'work', { group: 1 }), st(b, 'work', { group: 1 }), st(a, 'review', { loopTo: 1 })] },
    { id: 'solo', icon: 'bolt', steps: [st(a, 'work')] },
  ];
}

/** 本地记住的开关 */
function useStored(key: string, initial: boolean) {
  const [v, setV] = useState(() => { try { const x = localStorage.getItem(key); return x == null ? initial : x === '1'; } catch { return initial; } });
  useEffect(() => { try { localStorage.setItem(key, v ? '1' : '0'); } catch { /* 无痕模式 */ } }, [key, v]);
  return [v, setV] as const;
}

/** 拖动时的影子：复制一份这一行，半透明 + 弹出层阴影 */
function dragGhost(e: React.DragEvent) {
  const src = e.currentTarget as HTMLElement;
  const g = src.cloneNode(true) as HTMLElement;
  g.classList.add('drag-ghost');
  g.style.width = `${src.offsetWidth}px`;
  // 放在画布页里，样式才对得上
  (src.closest('.flows-page') ?? document.body).appendChild(g);
  e.dataTransfer.setDragImage(g, 16, 16);
  window.setTimeout(() => g.remove(), 0);
}

export function Flows({ state, draft, onDraftTaken, onUse, notify, design, onDesignRun, onDesignCancel }: {
  state: AppState;
  /** 从输入框“在流程画布中打开”带来的流程 */
  draft: Flow | null;
  onDraftTaken: () => void;
  onUse: (flow: Flow) => void;
  notify: (m: string) => void;
  /** 先设计流程：为这段任务设计流程，设计好后“运行这个任务” */
  design?: { text: string } | null;
  onDesignRun?: (flow: Flow) => void;
  onDesignCancel?: () => void;
}) {
  const { t, lang } = useT();
  const agents = state.agents.filter((a) => a.health !== 'missing').map((a) => a.id);
  const catalogs = useAllModels(state.agents.map((a) => a.id));
  const common = useCommonModels(state);
  const customRoles = state.settings.customRoles ?? [];
  const [openKinds, setOpenKinds] = useState<StepRole | null>(null);
  const [roleDialog, setRoleDialog] = useState<StepRole | null>(null);
  const [flow, setFlowState] = useState<Flow>(() => (design ? emptyFlow(t('flows.untitled')) : draft ?? state.flows[0] ?? emptyFlow(t('flows.untitled'))));
  const [sel, setSel] = useState<Sel>(null);
  // 框选出来的几个节点（两个以上时；一个时就是普通选中）
  const [multi, setMulti] = useState<string[]>([]);
  const [view, setView] = useState({ x: 40, y: 40, k: 1 });
  const [glide, setGlide] = useState(false);
  const [menu, setMenu] = useState<Menu | null>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const [hoverEdge, setHoverEdge] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [seed, setSeed] = useState<{ text: string; n: number } | null>(null);
  const [size, setSize] = useState({ w: 800, h: 600 });
  // 预演：接力条按真实节奏走一遍，正在“跑”的节点高亮
  const [preview, setPreview] = useState(false);
  const [live, setLive] = useState<Set<string>>(new Set());
  // 两侧面板：可以拖宽、可以收起
  const [palW, setPalW] = useWidth('aga.paletteWidth', 260, 200, 380);
  const [inspW, setInspW] = useWidth('aga.inspectorWidth', 320, 260, 520);
  const [palOpen, setPalOpen] = useStored('aga.paletteOpen', true);
  const [inspOpen, setInspOpen] = useStored('aga.inspectorOpen', true);
  const [snap, setSnap] = useStored('aga.canvasSnap', true);
  const [mapOn, setMapOn] = useStored('aga.canvasMap', true);
  // 窄窗口：放不下的面板改成浮层，按需打开（不改存下来的开关）
  const [bodyW, setBodyW] = useState(Infinity);
  const [palPeek, setPalPeek] = useState(false);
  const [palDragging, setPalDragging] = useState(false);
  const [inspPeek, setInspPeek] = useState(false);
  const canvasRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  // 鼠标在画布上时按住空格：左键拖动 = 平移（框铺满画布时也能平移）
  const overCanvas = useRef(false);
  const spaceHeld = useRef(false);
  const [spacePan, setSpacePan] = useState(false);
  const dirty = useRef(false);
  const glideTimer = useRef<number>();
  useEffect(() => () => window.clearTimeout(glideTimer.current), []);

  // ---------- 撤销 / 重做 ----------
  const flowRef = useRef(flow);
  flowRef.current = flow;
  const past = useRef<Flow[]>([]);
  const future = useRef<Flow[]>([]);
  const lastTag = useRef<{ tag: string; at: number } | null>(null);
  const [, bump] = useState(0);
  /** 记一步（tag 相同且间隔很短的连续改动合成一步，比如打字） */
  const record = (tag?: string) => {
    const now = Date.now();
    if (tag && lastTag.current?.tag === tag && now - lastTag.current.at < 1200) { lastTag.current.at = now; return; }
    lastTag.current = tag ? { tag, at: now } : null;
    past.current.push(flowRef.current);
    if (past.current.length > 100) past.current.shift();
    future.current = [];
    bump((x) => x + 1);
  };
  const resetHistory = () => { past.current = []; future.current = []; lastTag.current = null; bump((x) => x + 1); };
  const travel = (back: boolean) => {
    const from = back ? past.current : future.current;
    const to = back ? future.current : past.current;
    const f = from.pop();
    if (!f) return;
    to.push(flowRef.current);
    lastTag.current = null;
    dirty.current = true;
    setFlowState({ ...f, updatedAt: Date.now() });
    setSel(null);
    setMulti([]);
    bump((x) => x + 1);
  };

  const replaceFlow = (f: Flow, save = false) => {
    resetHistory();
    if (save) dirty.current = true;
    setFlowState(f);
    setSel(null);
    setMulti([]);
    setMenu(null);
  };

  // 从输入框带来的草稿：存下来并打开
  useEffect(() => {
    if (!draft) return;
    // 自动起名的草稿：和流程库里的名字错开
    const named = draft.autoName && draft.nodes.length ? { ...draft, name: uniqueFlowName(draft, state.flows, state.settings.lang, customRoles) } : draft;
    replaceFlow(named, true);
    onDraftTaken();
    requestAnimationFrame(() => fit(draft));
  }, [draft]);

  // 先设计流程：新开一张画布，用任务描述先画一版
  useEffect(() => {
    if (!design) return;
    replaceFlow(emptyFlow(t('flows.untitled')));
    setSeed({ text: design.text, n: Date.now() });
  }, [design?.text]);

  // 改动后自动保存
  useEffect(() => {
    if (!dirty.current) return;
    const id = window.setTimeout(() => {
      dirty.current = false;
      api.saveFlow(flow).catch((e) => notify(errorText(t, e instanceof ApiError ? e.message : String(e))));
    }, 500);
    return () => window.clearTimeout(id);
  }, [flow]);

  // 画布大小（小地图要用）
  useEffect(() => {
    const el = canvasRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  // 面板区的宽度：决定两侧面板是并排还是浮起来
  useLayoutEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    setBodyW(el.clientWidth);
    const ro = new ResizeObserver(() => setBodyW(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // 换了流程就停掉预演
  useEffect(() => { setPreview(false); }, [flow.id]);
  useEffect(() => { if (!preview) setLive(new Set()); }, [preview]);

  // 自动起名的流程：节点、连线、模型变了，名字跟着变；用户自己改过名字就不再动
  // tag === false：不记撤销（拖动时在开始拖的那一下已经记过）
  const update = (fn: (f: Flow) => Flow, tag?: string | false) => {
    if (tag !== false) record(tag);
    dirty.current = true;
    setFlowState((f) => {
      const next = fn(f);
      // 和流程库里别的流程重名时加上区分的人或编号
      const named = next.autoName && next.nodes.length ? { name: uniqueFlowName(next, state.flows, state.settings.lang, customRoles) } : {};
      return { ...next, ...named, updatedAt: Date.now() };
    });
  };
  const steps = useMemo(() => compileFlow(flow, customRoles), [flow, state.settings.customRoles]);
  const stages = useMemo(() => stagesOf(steps), [steps]);
  const order = useMemo(() => new Map(steps.map((s, i) => [s.nodeId, i])), [steps]);
  const labels = useMemo(() => stepLabels(steps), [steps]);
  const warnCount = useMemo(() => flowWarnings(steps).filter((w) => w.level === 'warn').length, [steps]);
  const loopCount = steps.filter((s) => s.loopTo != null).length;
  // 并行的一组：左边一道括号，下面居中一个标签
  const groups = useMemo(() => stages.filter((g) => g.steps.length > 1).map((g) => {
    const ns = g.steps.map((s) => flow.nodes.find((n) => n.id === s.nodeId)!).filter(Boolean);
    const x = Math.min(...ns.map((n) => n.x)); const y = Math.min(...ns.map((n) => n.y));
    return { key: g.start, x, y, w: Math.max(...ns.map((n) => n.x + NODE_W)) - x, h: Math.max(...ns.map((n) => n.y + NODE_H)) - y, n: ns.length };
  }), [stages, flow.nodes]);
  const frameCount = useMemo(() => {
    const m = new Map<string, number>();
    for (const n of flow.nodes) { const f = frameOf(n, flow.frames); if (f) m.set(f.id, (m.get(f.id) ?? 0) + 1); }
    return m;
  }, [flow.nodes, flow.frames]);

  // ---------- 坐标 ----------
  const sn = (v: number) => (snap ? Math.round(v / SNAP) * SNAP : Math.round(v));
  /** 拖框的边或角改大小：按住的边吸附到网格，对边不动；到了最小尺寸就停住，不会漂 */
  const resized = (o: Box, dir: string, dx: number, dy: number): Box => {
    let { x, y, w, h } = o;
    if (dir.includes('e')) w = Math.max(FRAME_MIN_W, sn(o.x + o.w + dx) - o.x);
    if (dir.includes('w')) { x = Math.min(sn(o.x + dx), o.x + o.w - FRAME_MIN_W); w = o.x + o.w - x; }
    if (dir.includes('s')) h = Math.max(FRAME_MIN_H, sn(o.y + o.h + dy) - o.y);
    if (dir.includes('n')) { y = Math.min(sn(o.y + dy), o.y + o.h - FRAME_MIN_H); h = o.y + o.h - y; }
    return { x, y, w, h };
  };
  const toWorld = (cx: number, cy: number) => {
    const r = canvasRef.current!.getBoundingClientRect();
    return { x: (cx - r.left - view.x) / view.k, y: (cy - r.top - view.y) / view.k };
  };
  /** 平移画布：带 280ms 的过渡 */
  const glideTo = (v: { x: number; y: number; k: number }) => {
    if (!reducedMotion()) {
      setGlide(true);
      window.clearTimeout(glideTimer.current);
      glideTimer.current = window.setTimeout(() => setGlide(false), 300);
    }
    setView(v);
  };
  const fit = (f: Flow = flow) => {
    const el = canvasRef.current;
    if (!el) return;
    const boxes = [...f.nodes.map((n) => ({ x: n.x, y: n.y, w: NODE_W, h: NODE_H })), ...f.frames];
    if (!boxes.length) { setView({ x: 40, y: 40, k: 1 }); return; }
    const minX = Math.min(...boxes.map((b) => b.x)) - 60;
    const minY = Math.min(...boxes.map((b) => b.y)) - 90;
    const maxX = Math.max(...boxes.map((b) => b.x + b.w)) + 60;
    const maxY = Math.max(...boxes.map((b) => b.y + b.h)) + 130;
    const k = Math.min(1.15, Math.max(0.3, Math.min(el.clientWidth / (maxX - minX), el.clientHeight / (maxY - minY))));
    setView({ k, x: (el.clientWidth - (maxX - minX) * k) / 2 - minX * k, y: (el.clientHeight - (maxY - minY) * k) / 2 - minY * k });
  };
  useEffect(() => { fit(); }, [flow.id]);
  const zoomBy = (m: number) => setView((v) => {
    const k = Math.min(2, Math.max(0.3, v.k * m));
    const cx = size.w / 2; const cy = size.h / 2;
    return { k, x: cx - ((cx - v.x) * k) / v.k, y: cy - ((cy - v.y) * k) / v.k };
  });
  /** 选中节点；只在它不在可见区域里时才平移，并且只移需要的那么多（接力条上点一下） */
  const focusNode = (id: string) => {
    const n = flow.nodes.find((x) => x.id === id);
    if (!n) return;
    setSel({ kind: 'node', id });
    setMulti([]);
    // 可见区域：让开上面的接力条、右边的工具栏、下面的输入框
    const pad = { l: 48, t: 48 + 56, r: 48 + 48, b: 48 + 72 };
    const sx = n.x * view.k + view.x; const sy = n.y * view.k + view.y;
    const sw = NODE_W * view.k; const sh = NODE_H * view.k;
    const minX = pad.l; const maxX = size.w - pad.r - sw;
    const minY = pad.t; const maxY = size.h - pad.b - sh;
    if (sx >= minX && sx <= maxX && sy >= minY && sy <= maxY) return;
    // 区域放不下节点就居中，否则刚好推进边缘以内
    const nx = maxX < minX ? size.w / 2 - sw / 2 : Math.min(maxX, Math.max(minX, sx));
    const ny = maxY < minY ? size.h / 2 - sh / 2 : Math.min(maxY, Math.max(minY, sy));
    glideTo({ ...view, x: view.x + (nx - sx), y: view.y + (ny - sy) });
  };

  // ---------- 增删 ----------
  const addNode = (agent: AgentId, x: number, y: number, model = '', effort = '') => {
    const n: FlowNode = { id: uid(), agent, model, effort, fast: false, x: sn(x - NODE_W / 2), y: sn(y - NODE_H / 2) };
    update((f) => {
      // 自动接在最后一个节点后面
      const last = steps.length ? steps[steps.length - 1].nodeId : null;
      return { ...f, nodes: [...f.nodes, n], edges: last ? [...f.edges, { id: uid(), from: last, to: n.id }] : f.edges };
    });
    setSel({ kind: 'node', id: n.id });
    setMulti([]);
    setPalPeek(false);
  };
  const addFrame = (role: StepRole, x: number, y: number, kind?: string) => {
    const fr: FlowFrame = { id: uid(), role, ...(kind ? { kind } : {}), x: sn(x - 150), y: sn(y - 30), w: 300, h: 180 };
    update((f) => ({ ...f, frames: [...f.frames, fr] }));
    setSel({ kind: 'frame', id: fr.id });
    setMulti([]);
    setPalPeek(false);
  };
  const remove = (s: Sel) => {
    if (!s) return;
    update((f) => s.kind === 'node'
      ? { ...f, nodes: f.nodes.filter((n) => n.id !== s.id), edges: f.edges.filter((e) => e.from !== s.id && e.to !== s.id) }
      : s.kind === 'frame' ? {
        ...f, frames: f.frames.filter((x) => x.id !== s.id),
        // 删框留卡片：框给的分工记到卡片自己身上，删完看起来、跑起来都和原来一样
        nodes: f.nodes.map((n) => {
          if (frameOf(n, f.frames)?.id !== s.id) return n;
          const { kind: _k, ...rest } = n;
          const kind = kindOf(n, f.frames, customRoles);
          return { ...rest, role: roleOf(n, f.frames), ...(kind ? { kind } : {}) };
        }),
      }
        : { ...f, edges: f.edges.filter((e) => e.id !== s.id) });
    setSel(null);
  };
  const removeMany = (ids: string[]) => {
    const set = new Set(ids);
    update((f) => ({ ...f, nodes: f.nodes.filter((n) => !set.has(n.id)), edges: f.edges.filter((e) => !set.has(e.from) && !set.has(e.to)) }));
    setMulti([]);
    setSel(null);
  };
  const patchNode = (id: string, p: Partial<FlowNode>, tag?: string | false) => update((f) => ({ ...f, nodes: f.nodes.map((n) => (n.id === id ? { ...n, ...p } : n)) }), tag);
  // 先去掉节点上和框一样的分工（旧流程、模板里抄过去的），框改分工时才能带到这些节点上
  const patchFrame = (id: string, p: Partial<FlowFrame>) => update((f) => ({
    ...f, nodes: dropFrameKinds(f.nodes, f.frames), frames: f.frames.map((x) => (x.id === id ? { ...x, ...p } : x)),
  }));
  const duplicate = (id: string) => {
    const n = flow.nodes.find((x) => x.id === id);
    if (!n) return;
    const c = { ...n, id: uid(), x: n.x + 24, y: n.y + NODE_H + 24 };
    update((f) => ({ ...f, nodes: [...f.nodes, c] }));
    setSel({ kind: 'node', id: c.id });
  };
  /** 中心落在框里的节点（和拖框时跟着走的是同一批） */
  const nodesIn = (fr: Box, nodes: FlowNode[] = flow.nodes) => nodes.filter((n) => {
    const cx = n.x + NODE_W / 2; const cy = n.y + NODE_H / 2;
    return cx >= fr.x && cx <= fr.x + fr.w && cy >= fr.y && cy <= fr.y + fr.h;
  });
  /** 复制框：连同框里的节点和它们之间的连线，放在原框下面 */
  const duplicateFrame = (id: string) => {
    const fr = flow.frames.find((x) => x.id === id);
    if (!fr) return;
    const dy = sn(fr.h + 40);
    const c: FlowFrame = { ...fr, id: uid(), y: fr.y + dy };
    const inside = nodesIn(fr);
    const ids = new Map(inside.map((n) => [n.id, uid()]));
    update((f) => ({
      ...f,
      frames: [...f.frames, c],
      nodes: [...f.nodes, ...inside.map((n) => ({ ...n, id: ids.get(n.id)!, y: n.y + dy }))],
      edges: [...f.edges, ...f.edges.filter((e) => ids.has(e.from) && ids.has(e.to)).map((e) => ({ ...e, id: uid(), from: ids.get(e.from)!, to: ids.get(e.to)! }))],
    }));
    setSel({ kind: 'frame', id: c.id });
    setMulti([]);
  };
  /** 删掉框和框里的节点（连着这些节点的线也删） */
  const removeFrameAll = (id: string) => {
    const fr = flow.frames.find((x) => x.id === id);
    if (!fr) return;
    const set = new Set(nodesIn(fr).map((n) => n.id));
    update((f) => ({ ...f, frames: f.frames.filter((x) => x.id !== id), nodes: f.nodes.filter((n) => !set.has(n.id)), edges: f.edges.filter((e) => !set.has(e.from) && !set.has(e.to)) }));
    setSel(null);
    setMulti([]);
  };
  /** 并行分支：复制这个节点，接上同样的前后连线，放在下面；所在的框放不下就加高 */
  const addParallel = (id: string) => {
    const n = flow.nodes.find((x) => x.id === id);
    if (!n) return;
    const below = flow.nodes.filter((m) => m.id !== n.id && Math.abs(m.x - n.x) < NODE_W && m.y > n.y);
    const y = Math.max(n.y, ...below.map((m) => m.y)) + NODE_H + 34;
    const c: FlowNode = { ...n, id: uid(), y };
    const fr = frameOf(n, flow.frames);
    // 只复制向前的连线（回边是循环，留给原来的节点）
    const at = (x: string) => order.get(x) ?? 0;
    update((f) => ({
      ...f,
      nodes: [...f.nodes, c],
      frames: fr ? f.frames.map((x) => (x.id === fr.id ? { ...x, h: Math.max(x.h, y + NODE_H + 28 - x.y) } : x)) : f.frames,
      edges: [
        ...f.edges,
        ...f.edges.filter((e) => e.to === n.id && at(e.from) < at(n.id)).map((e) => ({ id: uid(), from: e.from, to: c.id })),
        ...f.edges.filter((e) => e.from === n.id && at(e.to) > at(n.id)).map((e) => ({ id: uid(), from: c.id, to: e.to })),
      ],
    }));
    setSel({ kind: 'node', id: c.id });
  };
  /** 按运行顺序重新排版（一段一列，并行上下排），框重新围好 */
  const laidOut = (f: Flow): Flow => {
    const ss = compileFlow(f, customRoles);
    if (!ss.length) return f;
    const laid = flowFromSteps(ss, f.name, f.maxLoops, lang, customRoles);
    const at = new Map(ss.map((s, i) => [s.nodeId, i]));
    // 节点自己的分工尽量保留（进了不同角色的框时只是不用）；只有留着会改变运行结果时才换成排版前的分工
    const place = (n: FlowNode): FlowNode => {
      const i = at.get(n.id);
      if (i == null) return n;
      const p = laid.nodes[i];
      const want = ss[i].kind;
      const keep: FlowNode = { ...n, x: p.x, y: p.y, role: p.role };
      if (kindOf(keep, laid.frames, customRoles) === want) return keep;
      const { kind: _k, ...rest } = keep;
      return want && kindOf(rest, laid.frames, customRoles) !== want ? { ...rest, kind: want } : rest;
    };
    return { ...f, nodes: f.nodes.map(place), frames: laid.frames };
  };
  const tidy = () => {
    if (!steps.length) return;
    const next = laidOut(flow);
    update(() => next);
    requestAnimationFrame(() => fit(next));
  };
  /** 换成一整张新流程：用户自己起过名字就保留，否则用新流程的名字 */
  const adoptFlow = (f: Flow) => {
    update((cur) => (cur.autoName === false ? { ...f, id: cur.id, name: cur.name, autoName: false } : { ...f, id: cur.id, autoName: true }));
    requestAnimationFrame(() => fit(f));
  };
  const useTemplate = async (tp: Template) => {
    // 画布上已经有东西：先问一下
    if (flow.nodes.length && !(await ask(t('flows.tplReplaceConfirm', { name: flow.name })))) return;
    setPalPeek(false);
    adoptFlow(flowFromSteps(tp.steps, '', state.settings.maxLoops, lang, customRoles));
  };
  /** 提醒里的一键修复 */
  const applyFix = (fx: LintFix) => {
    if (fx.kind === 'pointTo') {
      update((f) => ({ ...f, edges: f.edges.map((e) => (e.from === fx.from && e.to === fx.target ? { ...e, to: fx.to } : e)) }));
      return;
    }
    // 并行的执行者后面加一个审查者：原来从这组出去的向前连线改成从审查者出去
    const ns = fx.group.map((id) => flow.nodes.find((n) => n.id === id)).filter((n): n is FlowNode => !!n);
    if (!ns.length) return;
    const builders = new Set(ns.map((n) => n.agent));
    const rv = state.settings.reviewer;
    const agent = (rv && agents.includes(rv) ? rv : agents.find((a) => !builders.has(a)) ?? agents[0]) ?? ns[0].agent;
    const ids = new Set(fx.group);
    const node: FlowNode = {
      id: uid(), agent, model: '', effort: '', fast: false, role: 'review',
      x: sn(Math.max(...ns.map((n) => n.x)) + NODE_W + 80), y: sn(ns.reduce((s, n) => s + n.y, 0) / ns.length),
    };
    const after = flow.edges.filter((e) => ids.has(e.from) && !ids.has(e.to) && (order.get(e.to) ?? 0) > (order.get(e.from) ?? 0));
    const nextIds = [...new Set(after.map((e) => e.to))];
    let next: Flow = {
      ...flow,
      nodes: [...flow.nodes, node],
      edges: [
        ...flow.edges.filter((e) => !after.includes(e)),
        ...fx.group.map((id) => ({ id: uid(), from: id, to: node.id })),
        ...nextIds.map((to) => ({ id: uid(), from: node.id, to })),
      ],
    };
    // 插在中间时重新排版，免得和后面的节点叠在一起
    if (nextIds.length) next = laidOut(next);
    update(() => next);
    setSel({ kind: 'node', id: node.id });
    if (nextIds.length) requestAnimationFrame(() => fit(next));
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target instanceof Element ? e.target : null;
      const typing = !!el?.closest('input, textarea, select, [contenteditable]');
      const inMenu = !!el?.closest('[role="menu"], .pop');
      const mod = e.ctrlKey || e.metaKey;
      if (mod && !typing && e.key.toLowerCase() === 'z') { e.preventDefault(); travel(!e.shiftKey); return; }
      if (mod && !typing && e.key.toLowerCase() === 'y') { e.preventDefault(); travel(false); return; }
      // Ctrl / ⌘ + D：复制选中的节点或框
      if (mod && !typing && !inMenu && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'd' && (sel?.kind === 'node' || sel?.kind === 'frame')) {
        e.preventDefault();
        if (!e.repeat) { if (sel.kind === 'node') duplicate(sel.id); else duplicateFrame(sel.id); }
        return;
      }
      if ((e.key === 'Delete' || e.key === 'Backspace') && !typing && !inMenu) {
        if (multi.length > 1) { e.preventDefault(); removeMany(multi); }
        else if (sel) { e.preventDefault(); remove(sel); }
      }
      if (e.key === 'Escape') {
        // 菜单开着时 Esc 只关菜单
        if (inMenu || document.querySelector('.flows-page .pop')) return;
        setMenu(null); setSel(null); setMulti([]); setPalPeek(false); setInspPeek(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [sel, multi, flow]);
  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      if (e.code !== 'Space' || !overCanvas.current) return;
      const el = e.target instanceof Element ? e.target : null;
      // 正在输入或焦点在按钮上时，空格照常用
      if (el?.closest('input, textarea, select, button, a, [contenteditable], [role="button"], [role="menu"]')) return;
      e.preventDefault();
      if (!spaceHeld.current) { spaceHeld.current = true; setSpacePan(true); }
    };
    const up = (e: KeyboardEvent) => { if (e.code === 'Space' && spaceHeld.current) { spaceHeld.current = false; setSpacePan(false); } };
    const blur = () => { spaceHeld.current = false; setSpacePan(false); };
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    window.addEventListener('blur', blur);
    return () => { window.removeEventListener('keydown', down); window.removeEventListener('keyup', up); window.removeEventListener('blur', blur); };
  }, []);

  // ---------- 指针 ----------
  const onPointerMove = (e: RPointerEvent) => {
    if (!drag) return;
    if (drag.kind === 'marquee') {
      const r = canvasRef.current!.getBoundingClientRect();
      setDrag({ ...drag, x: e.clientX - r.left, y: e.clientY - r.top });
      return;
    }
    const dx = (e.clientX - (drag as any).sx) / view.k;
    const dy = (e.clientY - (drag as any).sy) / view.k;
    // 开始拖的那一下记一步撤销
    const first = (drag.kind === 'node' || drag.kind === 'frame' || drag.kind === 'resize') && !(drag as any).rec && Math.abs(dx) + Math.abs(dy) > 2;
    if (first) { (drag as any).rec = true; record(); }
    const moving = (drag as any).rec;
    if (drag.kind === 'pan') setView((v) => ({ ...v, x: drag.vx + (e.clientX - drag.sx), y: drag.vy + (e.clientY - drag.sy) }));
    else if (drag.kind === 'node') {
      if (!moving) return;
      drag.moved = true;
      if (drag.group) {
        const g = drag.group;
        update((f) => ({ ...f, nodes: f.nodes.map((n) => { const o = g.find((x) => x.id === n.id); return o ? { ...n, x: sn(o.x + dx), y: sn(o.y + dy) } : n; }) }), false);
      } else patchNode(drag.id, { x: sn(drag.ox + dx), y: sn(drag.oy + dy) }, false);
    } else if (drag.kind === 'frame') {
      if (!moving) return;
      const ddx = sn(drag.ox + dx) - drag.ox; const ddy = sn(drag.oy + dy) - drag.oy;
      update((f) => ({
        ...f,
        frames: f.frames.map((x) => (x.id === drag.id ? { ...x, x: drag.ox + ddx, y: drag.oy + ddy } : x)),
        nodes: f.nodes.map((n) => { const o = drag.inside.find((i) => i.id === n.id); return o ? { ...n, x: o.x + ddx, y: o.y + ddy } : n; }),
      }), false);
    } else if (drag.kind === 'resize') {
      if (!moving) return;
      const b = resized(drag.o, drag.dir, dx, dy);
      update((f) => ({ ...f, frames: f.frames.map((x) => (x.id === drag.id ? { ...x, ...b } : x)) }), false);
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
    if (drag?.kind === 'marquee') {
      // 框到的节点（碰到就算）
      const x0 = (Math.min(drag.sx, drag.x) - view.x) / view.k; const x1 = (Math.max(drag.sx, drag.x) - view.x) / view.k;
      const y0 = (Math.min(drag.sy, drag.y) - view.y) / view.k; const y1 = (Math.max(drag.sy, drag.y) - view.y) / view.k;
      const ids = flow.nodes.filter((n) => n.x < x1 && n.x + NODE_W > x0 && n.y < y1 && n.y + NODE_H > y0).map((n) => n.id);
      if (ids.length === 1) { setSel({ kind: 'node', id: ids[0] }); setMulti([]); }
      else setMulti(ids);
    }
    setDrag(null);
  };
  /** 按住框（名字或空白处）：选中这个框，拖动时框里中心落在框内的节点跟着走 */
  const startFrameDrag = (e: RPointerEvent, fr: FlowFrame) => {
    if (e.button !== 0) return;
    const onHead = !!(e.target as Element).closest('.frame-head');
    // Shift + 拖 从框里开始也是框选：交给画布
    if (e.shiftKey && !onHead) return;
    e.stopPropagation();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    setMenu(null);
    setPalPeek(false);
    setSel({ kind: 'frame', id: fr.id });
    setMulti([]);
    const inside = nodesIn(fr).map((n) => ({ id: n.id, x: n.x, y: n.y }));
    setDrag({ kind: 'frame', id: fr.id, sx: e.clientX, sy: e.clientY, ox: fr.x, oy: fr.y, inside });
  };
  const startResize = (e: RPointerEvent, fr: FlowFrame, dir: string) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    setMenu(null);
    setDrag({ kind: 'resize', id: fr.id, sx: e.clientX, sy: e.clientY, dir, o: { x: fr.x, y: fr.y, w: fr.w, h: fr.h } });
  };
  const startPan = (e: RPointerEvent) => {
    if (e.button === 2) return;
    setMenu(null);
    setSel(null);
    setMulti([]);
    // 点空白处收起浮起来的面板
    setPalPeek(false);
    setInspPeek(false);
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    // 按住 Shift 拖 = 框选；直接拖 = 平移
    if (e.shiftKey) {
      const r = canvasRef.current!.getBoundingClientRect();
      const x = e.clientX - r.left; const y = e.clientY - r.top;
      setDrag({ kind: 'marquee', sx: x, sy: y, x, y });
      return;
    }
    setDrag({ kind: 'pan', sx: e.clientX, sy: e.clientY, vx: view.x, vy: view.y });
  };
  /** 捕获阶段：空格 + 左键、或中键，在哪儿按下都是平移，不改选中 */
  const panFirst = (e: RPointerEvent) => {
    if (!(e.button === 1 || (e.button === 0 && spaceHeld.current))) return;
    if ((e.target as Element).closest('.canvas-empty, .pop, [role="menu"]')) return;
    e.stopPropagation();
    e.preventDefault();
    canvasRef.current?.setPointerCapture(e.pointerId);
    setMenu(null);
    setDrag({ kind: 'pan', sx: e.clientX, sy: e.clientY, vx: view.x, vy: view.y });
  };
  const onWheel = (e: React.WheelEvent) => {
    const r = canvasRef.current!.getBoundingClientRect();
    // 触控板双指滑动 = 平移；Ctrl + 滚轮 / 捏合 = 缩放；普通鼠标滚轮 = 缩放
    const pan = !e.ctrlKey && e.deltaMode === 0 && Math.abs(e.deltaX) > 0;
    if (pan) { setView((v) => ({ ...v, x: v.x - e.deltaX, y: v.y - e.deltaY })); return; }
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
    setMulti([]);
    setMenu({ x: e.clientX - r.left, y: e.clientY - r.top, wx: w.x, wy: w.y, target });
  };

  // ---------- 拖入 ----------
  const onDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setPalDragging(false);
    setPalPeek(false);
    const raw = e.dataTransfer.getData('application/x-aga');
    if (!raw) return;
    const d = JSON.parse(raw);
    const w = toWorld(e.clientX, e.clientY);
    if (d.type === 'node') addNode(d.agent, w.x, w.y, d.model ?? '', d.effort ?? '');
    else if (d.type === 'frame') addFrame(d.role, w.x, w.y, d.kind);
  };

  // ---------- 流程列表 ----------
  const switchTo = (f: Flow) => { replaceFlow(f); };
  const newFlow = () => { replaceFlow(emptyFlow(t('flows.untitled')), true); };
  const del = async () => {
    if (!(await ask(t('flows.deleteConfirm', { name: flow.name })))) return;
    await api.deleteFlow(flow.id).catch(() => {});
    const rest = state.flows.filter((f) => f.id !== flow.id);
    replaceFlow(rest[0] ?? emptyFlow(t('flows.untitled')));
  };
  const saveThen = (fn: (f: Flow) => void) => {
    api.saveFlow(flow).then(fn).catch((e) => notify(errorText(t, e instanceof ApiError ? e.message : String(e))));
  };

  const nodeById = new Map(flow.nodes.map((n) => [n.id, n]));
  const backEdge = (from: string, to: string) => (order.get(to) ?? 0) < (order.get(from) ?? 0);
  // 连线的形状：向前的线从右边出、左边进；回边绕开中间的节点
  // 方弧线（默认）：横平竖直、拐角圆滑；曲线：原来的贝塞尔
  const elbow = edgeStyleOf(state.settings) === 'elbow';
  // dead：从“总结”一步画回去的线。总结不回去重做（compileFlow 去掉了这条循环）：不画成循环、不显示次数
  type EdgeGeo = { id: string; from: string; to: string; back: boolean; dead?: boolean; d: string; lx: number; ly: number };
  const fromSummary = (id: string) => { const i = order.get(id); return i != null && isSummaryStep(steps[i]); };
  const edgeGeo = flow.edges.flatMap((ed): EdgeGeo[] => {
    const a = nodeById.get(ed.from);
    const b = nodeById.get(ed.to);
    if (!a || !b) return [];
    const back = backEdge(ed.from, ed.to);
    if (back && fromSummary(ed.from)) return edgeShape(ed, a, b, true).map((g) => ({ ...g, dead: true }));
    return edgeShape(ed, a, b, back);
  });
  function edgeShape(ed: { id: string; from: string; to: string }, a: FlowNode, b: FlowNode, back: boolean): EdgeGeo[] {
    if (back) {
      const lo = Math.min(a.x, b.x) - 20; const hi = Math.max(a.x, b.x) + NODE_W + 20;
      const span = flow.nodes.filter((n) => n.x + NODE_W > lo && n.x < hi);
      const over = !span.some((n) => n.id !== b.id && n.y < b.y && Math.abs(n.x - b.x) < NODE_W);
      const sx = a.x + NODE_W / 2; const tx = b.x + NODE_W / 2;
      if (over) {
        // 从所有框的上面绕过去，免得压住框的名字
        const frs = flow.frames.filter((f) => f.x + f.w > lo && f.x < hi);
        const top = Math.min(...span.map((n) => n.y - 60), ...frs.map((f) => f.y - 34));
        if (elbow) {
          // 横段放在原来弧顶标签的高度，标签就压在横段中间
          const lv = top + 15;
          return [{ id: ed.id, from: ed.from, to: ed.to, back, d: roundedPolyline([[sx, a.y], [sx, lv], [tx, lv], [tx, b.y - 4]], 12), lx: (sx + tx) / 2, ly: lv }];
        }
        return [{ id: ed.id, from: ed.from, to: ed.to, back, d: `M${sx},${a.y} C${sx},${top} ${tx},${top} ${tx},${b.y - 4}`, lx: (sx + tx) / 2, ly: top + 15 }];
      }
      const drop = Math.max(...span.map((n) => n.y + NODE_H + 64), ...flow.frames.filter((f) => f.x + f.w > lo && f.x < hi).map((f) => f.y + f.h + 34));
      if (elbow) {
        const lv = drop - 15;
        return [{ id: ed.id, from: ed.from, to: ed.to, back, d: roundedPolyline([[sx, a.y + NODE_H], [sx, lv], [tx, lv], [tx, b.y + NODE_H + 4]], 12), lx: (sx + tx) / 2, ly: lv }];
      }
      return [{ id: ed.id, from: ed.from, to: ed.to, back, d: `M${sx},${a.y + NODE_H} C${sx},${drop} ${tx},${drop} ${tx},${b.y + NODE_H + 4}`, lx: (sx + tx) / 2, ly: drop - 15 }];
    }
    const sx = a.x + NODE_W; const sy = a.y + NODE_H / 2;
    const tx = b.x; const ty = b.y + NODE_H / 2;
    if (elbow) {
      // × 放在竖段中间（绕路时是中间那段横线的中点）
      const x1 = sx + 2; const x2 = tx - 3;
      return [{ id: ed.id, from: ed.from, to: ed.to, back, d: elbowPath(x1, sy, x2, ty), lx: (x1 + x2) / 2, ly: (sy + ty) / 2 }];
    }
    const c = Math.max(40, Math.abs(tx - sx) / 2);
    return [{ id: ed.id, from: ed.from, to: ed.to, back, d: `M${sx + 2},${sy} C${sx + c},${sy} ${tx - c},${ty} ${tx - 3},${ty}`, lx: (sx + tx) / 2, ly: (sy + ty) / 2 }];
  }
  // 画的顺序：选中 > 悬停 > 和选中节点相连 > 其余；方弧线分叉时几条线共用一段，加深的要压在最上面
  const edgeLayer = edgeGeo.map((g) => {
    const on = sel?.id === g.id;
    const hov = hoverEdge === g.id;
    // 选中节点时，和它相连的线加深
    const act = !on && sel?.kind === 'node' && (g.from === sel.id || g.to === sel.id);
    return { g, on, hov, act, z: on ? 3 : hov ? 2 : act ? 1 : 0 };
  }).sort((a, b) => a.z - b.z);
  const drag0 = (e: React.DragEvent, d: object) => {
    e.dataTransfer.setData('application/x-aga', JSON.stringify(d)); e.dataTransfer.effectAllowed = 'copy'; dragGhost(e);
    // 浮起来的素材栏：拖起来后变透明、不挡落点（下一帧再改，不打断拖动）
    if (palFloat) requestAnimationFrame(() => setPalDragging(true));
  };
  const center = () => { const el = canvasRef.current!; const r = el.getBoundingClientRect(); return toWorld(r.left + el.clientWidth / 2, r.top + el.clientHeight / 2); };
  const kindLabel = (role: StepRole, k?: string) => findKind(k, lang, customRoles)?.name ?? t(`step.${role}`);
  const tpls = templates(agents, state.settings.executor, state.settings.reviewer);
  const q = query.trim().toLowerCase();
  const hit = (...xs: string[]) => !q || xs.some((x) => x.toLowerCase().includes(q));
  const empty = !flow.nodes.length && !flow.frames.length;
  const mapFits = size.w >= 480;              // 184px 的小地图 + 输入框的位置
  const showMap = mapOn && !empty && mapFits;
  const mapBeside = size.w >= 1056;           // 输入框最宽 640 + 两边各 208
  // 两侧面板放不下时先让出素材栏，再让出属性栏；让出的面板浮在画布上
  const palShown = palOpen && bodyW - palW - (inspOpen ? inspW : 0) >= MIN_STAGE;
  const inspShown = inspOpen && bodyW - (palShown ? palW : 0) - inspW >= MIN_STAGE;
  const palFloat = palOpen && !palShown;
  const inspFloat = inspOpen && !inspShown;
  const palFloatOn = palFloat && palPeek;
  const inspFloatOn = inspFloat && inspPeek;
  // 面板重新放得下了就忘掉浮层状态
  useEffect(() => { if (!palFloat && (palPeek || palDragging)) { setPalPeek(false); setPalDragging(false); } }, [palFloat, palPeek, palDragging]);
  useEffect(() => { if (!inspFloat && inspPeek) setInspPeek(false); }, [inspFloat, inspPeek]);
  // 属性栏浮起来时：选中东西就打开
  useEffect(() => { if (inspFloat && (sel || multi.length)) setInspPeek(true); }, [sel, multi, inspFloat]);
  const togglePal = () => {
    if (palFloat) { setPalPeek(!palPeek); return; }
    if (!palOpen) setPalPeek(true);
    setPalOpen(!palOpen);
  };
  const toggleInsp = () => {
    if (inspFloat) { setInspPeek(!inspPeek); return; }
    if (!inspOpen) setInspPeek(true);
    setInspOpen(!inspOpen);
  };
  const selIndex = sel?.kind === 'node' ? order.get(sel.id) : undefined;
  const isSel = (id: string) => sel?.id === id || multi.includes(id);
  const one = steps.length === 1;
  const meta = t(loopCount > 1 ? 'canvas.meta' : loopCount ? (one ? 'canvas.stepOneLoop' : 'canvas.metaOne') : (one ? 'canvas.stepOne' : 'canvas.steps'), { n: steps.length, l: loopCount });
  // 连线时：能连的节点放大连接点，不能连的变淡
  const linkFrom = drag?.kind === 'link' ? drag.from : null;
  const linkCls = (id: string) => (!linkFrom || id === linkFrom ? ''
    : flow.edges.some((x) => x.from === linkFrom && x.to === id) ? ' link-no' : ' link-ok');
  // 回边的标签：“未达标 → 第 2 步 | 最多 2 次”
  const loopMain = (to: string) => {
    const s = t('loop.tip', { n: labels.get(to) ?? '', max: '' });
    const i = s.lastIndexOf(' · ');
    return i < 0 ? s : s.slice(0, i);
  };
  // 次数可以直接在标签上加减；回边没单独设时用流程的默认值
  const setLoopMax = (id: string, max: number | undefined) => update((f) => ({
    ...f,
    edges: f.edges.map((e) => {
      if (e.id !== id) return e;
      const { max: _, ...rest } = e;
      return max == null ? rest : { ...rest, max: Math.min(MAX_LOOPS, Math.max(0, max)) };
    }),
  }), `loopMax:${id}`);
  const readThrough = (
    <button type="button" className="btn ghost no-drag" aria-pressed={preview} disabled={!steps.length} onClick={() => setPreview(!preview)}>
      <Icon name="book" size={14} />{t('canvas.readThrough')}
    </button>
  );

  return (
    <div className={`page flows-page${design ? ' designing' : ''}`}>
      <div className="page-head drag flows-head">
        <button type="button" className="icon-btn no-drag" aria-pressed={palShown || palFloatOn} title={t('flows.togglePalette')} aria-label={t('flows.togglePalette')} onClick={togglePal}>
          <Icon name="sidebar" size={15} />
        </button>
        <span className="flows-title no-drag">
          <Icon name="route" size={14} className="fh-icon" />
          <span className="flow-name-wrap" data-value={flow.name}>
            <input className="flow-name" size={1} value={flow.name} aria-label={t('flows.name')} spellCheck={false}
              onChange={(e) => { const name = e.target.value; update((f) => ({ ...f, name, autoName: false }), 'name'); }} />
          </span>
          {steps.length > 0 && <span className="flow-meta num">{meta}</span>}
          <FlowSwitcher flows={state.flows} customRoles={customRoles} current={flow.id} onPick={switchTo} onNew={newFlow} />
        </span>
        <span className="head-group no-drag">
          <button type="button" className="icon-btn" disabled={!past.current.length} title={`${t('flows.undo')} (Ctrl+Z)`} aria-label={t('flows.undo')} onClick={() => travel(true)}><Icon name="undo" size={15} /></button>
          <button type="button" className="icon-btn" disabled={!future.current.length} title={`${t('flows.redo')} (Ctrl+Shift+Z)`} aria-label={t('flows.redo')} onClick={() => travel(false)}><Icon name="redo" size={15} /></button>
        </span>
        <span className="spacer" />
        {readThrough}
        {!design && (
          <>
            <button type="button" className="btn ghost no-drag fh-new" onClick={newFlow}>{t('flows.new')}</button>
            <button type="button" className="icon-btn no-drag" title={t('flows.delete')} aria-label={t('flows.delete')} onClick={del}><Icon name="trash" size={15} /></button>
            <button type="button" className="btn primary no-drag" disabled={!steps.length} onClick={() => saveThen(onUse)}>
              {t('flows.use')}<Icon name="arrowRight" size={14} />
            </button>
          </>
        )}
        {design && (
          <>
            <button type="button" className="btn ghost no-drag" onClick={onDesignCancel}>{t('flows.designBack')}</button>
            <button type="button" className="btn primary no-drag" disabled={!steps.length} onClick={() => saveThen((f) => onDesignRun?.(f))}>
              {t('flows.designRun')}<Icon name="arrowRight" size={14} />
            </button>
          </>
        )}
        {warnCount > 0 && (
          <button type="button" className="warn-count num no-drag" title={t('flows.notes')} aria-label={`${t('flows.notes')} ${warnCount}`}
            onClick={() => { setSel(null); setMulti([]); setInspOpen(true); setInspPeek(true); }}>{warnCount}</button>
        )}
        <button type="button" className="icon-btn no-drag flip" aria-pressed={inspShown || inspFloatOn} title={t('flows.toggleInspector')} aria-label={t('flows.toggleInspector')} onClick={toggleInsp}>
          <Icon name="sidebar" size={15} />
        </button>
        <span className="titlebar-space" />
      </div>

      {design && (
        <div className="design-banner">
          <Icon name="route" size={14} />
          <span className="design-label">{t('flows.designFor')}</span>
          <span className="design-text" title={design.text}>{design.text}</span>
          <span className="design-hint">{t('flows.designHint')}</span>
        </div>
      )}

      <div ref={bodyRef} className="flows-body">
        {(palShown || palFloatOn) && (
          <aside className={`flow-palette${palShown ? '' : ' float'}${palDragging ? ' dragging' : ''}`} style={palShown ? { width: palW } : undefined}
            onDragEnd={() => { if (palFloat) { setPalDragging(false); setPalPeek(false); } }}>
            <label className="palette-search">
              <Icon name="search" size={14} />
              <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t('flows.search')} aria-label={t('flows.search')} />
              {query && <button type="button" className="icon-btn sm" aria-label={t('flows.clearSearch')} title={t('flows.clearSearch')} onClick={() => setQuery('')}><Icon name="x" size={12} /></button>}
            </label>
            <div className="palette-scroll">
              {agents.some((a) => hit(agentName(a))) && <div className="palette-label">{t('flows.apps')}</div>}
              {agents.filter((a) => hit(agentName(a))).map((a) => (
                <div key={a} className="palette-row" draggable role="button" tabIndex={0} title={agentName(a)}
                  onDragStart={(e) => drag0(e, { type: 'node', agent: a })}
                  onDoubleClick={() => { const c = center(); addNode(a, c.x, c.y); }}
                  onKeyDown={(e) => { if (e.key === 'Enter') { const c = center(); addNode(a, c.x, c.y); } }}>
                  <span className="pr-slot"><AgentIcon agent={a} size={18} /></span>
                  <span className="ellipsis grow">{agentName(a)}</span>
                  <Icon name="grip" size={14} className="pr-grip" />
                </div>
              ))}
              {(() => {
                const list = common.map((p) => ({ ...p, label: modelNameFrom(catalogs[p.agent], p.model).name ?? p.model }))
                  .filter((p) => hit(p.label, agentName(p.agent)));
                if (!list.length) return null;
                return (
                  <>
                    <div className="palette-label">{t('canvas.common')}</div>
                    {list.map((p) => (
                      <div key={`${p.agent}:${p.model}`} className="palette-row" draggable role="button" tabIndex={0} title={`${agentName(p.agent)} · ${p.label}`}
                        onDragStart={(e) => drag0(e, { type: 'node', agent: p.agent, model: p.model })}
                        onDoubleClick={() => { const c = center(); addNode(p.agent, c.x, c.y, p.model); }}
                        onKeyDown={(e) => { if (e.key === 'Enter') { const c = center(); addNode(p.agent, c.x, c.y, p.model); } }}>
                        <span className="pr-slot"><AgentIcon agent={p.agent} size={16} /></span>
                        <span className="ellipsis grow">{p.label}</span>
                        <Icon name="grip" size={14} className="pr-grip" />
                      </div>
                    ))}
                  </>
                );
              })()}
              <div className="palette-label">{t('flows.frames')}</div>
              {STEP_ROLES.map((r) => {
                const all = kindsFor(r, lang, customRoles);
                const kinds = all.filter((k) => hit(k.name, t(`step.${r}`)));
                if (q && !kinds.length && !hit(t(`step.${r}`))) return null;
                const open = openKinds === r || (!!q && kinds.length > 0);
                return (
                  <div key={r} className="palette-role">
                    <div className="palette-row frame-row" draggable role="button" tabIndex={0}
                      onDragStart={(e) => drag0(e, { type: 'frame', role: r })}
                      onDoubleClick={() => { const c = center(); addFrame(r, c.x, c.y); }}
                      onKeyDown={(e) => { if (e.key === 'Enter') { const c = center(); addFrame(r, c.x, c.y); } }}>
                      <span className="pr-slot"><span className={`dot ${r}`} /></span>
                      <span className="grow ellipsis">{t(`step.${r}`)}</span>
                      <button type="button" className="kinds-toggle" aria-expanded={open} aria-label={t('flows.kinds')}
                        onClick={() => setOpenKinds(openKinds === r ? null : r)} onPointerDown={(e) => e.stopPropagation()}>
                        <span className="num">{all.length}</span><Icon name={open ? 'chevronDown' : 'chevronRight'} size={12} />
                      </button>
                    </div>
                    {open && (
                      <div className="palette-kinds">
                        {kinds.map((k) => (
                          <div key={k.id} className="palette-kind" draggable role="button" tabIndex={0} title={k.instructions}
                            onDragStart={(e) => drag0(e, { type: 'frame', role: r, kind: k.id })}
                            onDoubleClick={() => { const c = center(); addFrame(r, c.x, c.y, k.id); }}
                            onKeyDown={(e) => { if (e.key === 'Enter') { const c = center(); addFrame(r, c.x, c.y, k.id); } }}>
                            {k.name}
                          </div>
                        ))}
                        <button type="button" className="palette-kind add" onClick={() => setRoleDialog(r)}><Icon name="plus" size={11} />{t('roles.new')}</button>
                      </div>
                    )}
                  </div>
                );
              })}
              {!q && tpls.length > 0 && (
                <>
                  <div className="palette-label">{t('flows.templates')}</div>
                  {tpls.map((tp) => (
                    <button key={tp.id} type="button" className="palette-row tpl-row" onClick={() => useTemplate(tp)} title={t('flows.tplUse')}>
                      <span className="pr-slot"><Icon name={tp.icon} size={16} /></span><span className="grow ellipsis">{t(`flows.tpl.${tp.id}`)}</span>
                    </button>
                  ))}
                </>
              )}
            </div>
            <p className="palette-hint">{t('flows.paletteHint')}</p>
            <RoleDialog open={!!roleDialog} edit={null} base={roleDialog ?? 'work'} list={customRoles} onClose={() => setRoleDialog(null)} />
          </aside>
        )}
        {palShown && <ResizeHandle width={palW} setWidth={setPalW} side="left" label={t('flows.resizePalette')} />}

        <div className={`flow-stage${showMap ? (mapBeside ? ' has-map' : ' has-map map-stacked') : ''}${inspFloatOn ? ' insp-float' : ''}`}>
          <div ref={canvasRef}
            className={`flow-canvas${drag?.kind === 'pan' ? ' panning' : ''}${spacePan ? ' space-pan' : ''}${linkFrom ? ' linking' : ''}${snap ? ' snapping' : ''}${glide ? ' gliding' : ''}`}
            style={{ ['--cv-x' as any]: `${view.x}px`, ['--cv-y' as any]: `${view.y}px`, ['--cv-s' as any]: `${DOT * view.k}px`, ['--cv-dot-a' as any]: view.k < 0.5 ? 0 : 1 }}
            onPointerDownCapture={panFirst} onPointerDown={startPan} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onWheel={onWheel}
            onPointerEnter={() => { overCanvas.current = true; }} onPointerLeave={() => { overCanvas.current = false; }}
            onContextMenu={(e) => openMenu(e, null)} onDragOver={(e) => e.preventDefault()} onDrop={onDrop}>
            <div className="flow-world" style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.k})` }}>
              {/* 大框先画、小框后画：套在大框里的小框在上面，点得到 */}
              {[...flow.frames].sort((a, b) => b.w * b.h - a.w * a.h).map((fr) => (
                <div key={fr.id} className={`flow-frame fr-${fr.role}${sel?.id === fr.id ? ' sel' : ''}${drag?.kind === 'frame' && drag.id === fr.id ? ' moving' : ''}`}
                  style={{ left: fr.x, top: fr.y, width: fr.w, height: fr.h, ...kindStyle(kindColor(fr.kind, fr.role, customRoles)) }}
                  onPointerDown={(e) => startFrameDrag(e, fr)}
                  onContextMenu={(e) => openMenu(e, { kind: 'frame', id: fr.id })}>
                  <div className="frame-head">
                    <span className={`dot ${fr.role}`} /><span className="frame-name">{kindLabel(fr.role, fr.kind)}</span>
                    {(frameCount.get(fr.id) ?? 0) > 0 && <span className="frame-count num">{frameCount.get(fr.id)}</span>}
                  </div>
                  {/* 右下角的小折角只是提示；四边四角都能拖 */}
                  <span className="frame-resize" />
                  {RZ_DIRS.map((d) => <span key={d} className={`frame-rz rz-${d}`} onPointerDown={(e) => startResize(e, fr, d)} />)}
                </div>
              ))}

              {groups.map((g) => (
                <Fragment key={g.key}>
                  <span className="par-bracket" style={{ left: g.x - 10, top: g.y, height: g.h }} />
                  <span className="par-label" style={{ left: g.x + g.w / 2, top: g.y + g.h + 8 }}>{t('flows.parallelN', { n: g.n })}</span>
                </Fragment>
              ))}

              <svg className="flow-edges" width="1" height="1">
                <defs>
                  {(['def', 'hi', 'loop'] as const).map((k) => (
                    <marker key={k} id={`aga-arr-${k}`} viewBox="0 0 10 10" refX="8" refY="5" markerUnits="userSpaceOnUse" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                      <path d="M0 1 L10 5 L0 9 Z" className={`arr arr-${k}`} />
                    </marker>
                  ))}
                </defs>
                {edgeLayer.map(({ g, on, hov, act }) => {
                  const hi = on || act || hov;
                  return (
                    <g key={g.id} className={`edge${g.back ? ' back' : ''}${g.dead ? ' dead' : ''}${on ? ' sel' : ''}${act ? ' act' : ''}${hov ? ' hover' : ''}`}
                      onPointerEnter={() => setHoverEdge(g.id)} onPointerLeave={() => setHoverEdge((h) => (h === g.id ? null : h))}
                      onPointerDown={(e) => { e.stopPropagation(); setSel({ kind: 'edge', id: g.id }); setMulti([]); setMenu(null); }}
                      onContextMenu={(e) => openMenu(e, { kind: 'edge', id: g.id })}>
                      {g.dead && <title>{t('flows.edgeSummaryHint')}</title>}
                      <path d={g.d} className="edge-hit" />
                      <path d={g.d} className="edge-line" markerEnd={`url(#aga-arr-${hi ? 'hi' : g.back && !g.dead ? 'loop' : 'def'})`} />
                      {(!g.back || g.dead) && (
                        <g className="edge-x" transform={`translate(${g.lx} ${g.ly})`} role="button" aria-label={t('flows.ctx.deleteEdge')}
                          onPointerDown={(e) => e.stopPropagation()}
                          onClick={(e) => { e.stopPropagation(); remove({ kind: 'edge', id: g.id }); setHoverEdge(null); }}>
                          <title>{t('flows.ctx.deleteEdge')}</title>
                          <circle r="8" />
                          <path d="M-2.5 -2.5 L2.5 2.5 M2.5 -2.5 L-2.5 2.5" />
                        </g>
                      )}
                    </g>
                  );
                })}
                {linkFrom && drag?.kind === 'link' && (() => {
                  const a = nodeById.get(linkFrom);
                  if (!a) return null;
                  const sx = a.x + NODE_W; const sy = a.y + NODE_H / 2;
                  const d = elbow ? elbowPath(sx, sy, drag.x, drag.y) : `M${sx},${sy} C${sx + 60},${sy} ${drag.x - 60},${drag.y} ${drag.x},${drag.y}`;
                  return <path d={d} className="edge-line temp" />;
                })()}
              </svg>
              {edgeGeo.filter((g) => g.back && !g.dead).map((g) => {
                const own = flow.edges.find((e) => e.id === g.id)?.max;
                const max = own ?? flow.maxLoops;
                return (
                  <span key={g.id} className={`edge-pill${sel?.id === g.id ? ' sel' : ''}${hoverEdge === g.id ? ' hover' : ''}`} style={{ left: g.lx, top: g.ly }}
                    onPointerEnter={() => setHoverEdge(g.id)} onPointerLeave={() => setHoverEdge((h) => (h === g.id ? null : h))}
                    onPointerDown={(e) => { e.stopPropagation(); setSel({ kind: 'edge', id: g.id }); setMulti([]); setMenu(null); }}
                    onContextMenu={(e) => openMenu(e, { kind: 'edge', id: g.id })}>
                    <Icon name="loop" size={12} stroke={1.5} />
                    <span>{loopMain(g.to)}</span>
                    <span className="ep-sep" />
                    {/* 这条循环最多几次：悬停 / 选中 / 键盘聚焦时露出 − +；跟随默认时字是灰的 */}
                    <span className={`ep-max${own != null ? ' own' : ''}`} title={own != null ? t('flows.loopOwn') : t('flows.loopFollowing', { n: flow.maxLoops })}>
                      <button type="button" className="ep-step" aria-label={t('loop.fewer')} title={t('loop.fewer')} disabled={max <= 0}
                        onPointerDown={(e) => e.stopPropagation()}
                        onClick={(e) => { e.stopPropagation(); setLoopMax(g.id, max - 1); }}>−</button>
                      <span className="num" aria-live="polite">{max > 0 ? t('loop.max', { n: max }) : t('loop.none')}</span>
                      <button type="button" className="ep-step" aria-label={t('loop.more')} title={t('loop.more')} disabled={max >= MAX_LOOPS}
                        onPointerDown={(e) => e.stopPropagation()}
                        onClick={(e) => { e.stopPropagation(); setLoopMax(g.id, max + 1); }}>+</button>
                    </span>
                    <button type="button" className="edge-x-btn" aria-label={t('flows.ctx.deleteEdge')} title={t('flows.ctx.deleteEdge')}
                      onPointerDown={(e) => e.stopPropagation()}
                      onClick={(e) => { e.stopPropagation(); remove({ kind: 'edge', id: g.id }); setHoverEdge(null); }}>
                      <Icon name="x" size={10} />
                    </button>
                  </span>
                );
              })}

              {flow.nodes.map((n) => {
                const role = roleOf(n, flow.frames);
                const kind = kindOf(n, flow.frames, customRoles);
                // 选“默认”时标题也写实际用的模型，副标题“Agent · 默认”；不知道默认是哪个时照旧
                const mn = modelNameFrom(catalogs[n.agent], n.model, state.settings.models[n.agent]?.model || undefined);
                const lifting = drag?.kind === 'node' && drag.moved && (drag.id === n.id || !!drag.group?.some((x) => x.id === n.id));
                const isLive = live.has(n.id);
                return (
                  <div key={n.id} data-node={n.id}
                    className={`flow-node r-${role}${isSel(n.id) ? ' sel' : ''}${lifting ? ' lifting' : ''}${isLive ? ' live' : ''}${linkCls(n.id)}`}
                    style={{ left: n.x, top: n.y, width: NODE_W, height: NODE_H, ...kindStyle(kindColor(kind, role, customRoles)) }}
                    onPointerDown={(e) => {
                      if (e.button !== 0) return;
                      e.stopPropagation();
                      (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
                      setMenu(null);
                      // 框选了几个时，拖其中一个 = 一起拖
                      if (multi.length > 1 && multi.includes(n.id)) {
                        const group = flow.nodes.filter((m) => multi.includes(m.id)).map((m) => ({ id: m.id, x: m.x, y: m.y }));
                        setDrag({ kind: 'node', id: n.id, sx: e.clientX, sy: e.clientY, ox: n.x, oy: n.y, moved: false, group });
                        return;
                      }
                      setMulti([]);
                      setSel({ kind: 'node', id: n.id });
                      setDrag({ kind: 'node', id: n.id, sx: e.clientX, sy: e.clientY, ox: n.x, oy: n.y, moved: false });
                    }}
                    onContextMenu={(e) => openMenu(e, { kind: 'node', id: n.id })}>
                    <div className="node-top">
                      <span className="node-logo">
                        {isLive && <span className="relay-ring" />}
                        <AgentIcon agent={n.agent} size={22} />
                      </span>
                      <div className="node-names">
                        <span className="nm ellipsis">{mn.name ?? agentName(n.agent)}</span>
                        <span className="ag ellipsis">{!mn.isDefault ? agentName(n.agent) : mn.name ? `${agentName(n.agent)} · ${t('model.default')}` : t('model.default')}</span>
                      </div>
                      <span className="node-id num">{labels.get(n.id) ?? '·'}</span>
                    </div>
                    <div className="node-sub">
                      <span className={`dot ${role}`} />
                      <span className="node-role ellipsis">{kindLabel(role, kind)}</span>
                      <span className="spacer" />
                      {n.effort && <span className="node-effort">{effortLabel(t, n.effort)}</span>}
                      {n.goal && role === 'review' && <span className="node-flag" title={t('flows.goal')}><Icon name="target" size={12} /></span>}
                      {n.fast && <span className="node-flag" title={t('flows.ctx.fast')}><Icon name="boltFill" size={12} /></span>}
                      {n.ultracode && <span className="node-flag" title={t('flows.ctx.ultracode')}><Icon name="orchestrate" size={12} /></span>}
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

            {drag?.kind === 'marquee' && (
              <div className="marquee" style={{ left: Math.min(drag.sx, drag.x), top: Math.min(drag.sy, drag.y), width: Math.abs(drag.x - drag.sx), height: Math.abs(drag.y - drag.sy) }} />
            )}

            {empty && (
              <div className="canvas-empty" onPointerDown={(e) => e.stopPropagation()}>
                <div className="empty-card">
                  <Icon name="route" size={20} className="empty-ico" />
                  <b>{t(design ? 'flows.emptyDesign' : 'flows.emptyTitle')}</b>
                  <span className="empty-sub">{t('flows.empty')}</span>
                  {tpls.length > 0 && (
                    <div className="tpl-grid">
                      {tpls.map((tp) => (
                        <button key={tp.id} type="button" className="tpl-card" onClick={() => useTemplate(tp)}>
                          <span className="tpl-name"><Icon name={tp.icon} size={16} />{t(`flows.tpl.${tp.id}`)}</span>
                          <StepPills steps={tp.steps.map((s, i) => ({ ...s, nodeId: String(i) }))} compact />
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}

            {menu && (
              <ContextMenu menu={menu} agents={agents} onClose={() => setMenu(null)} remove={remove}
                duplicate={duplicate} addParallel={addParallel}
                frame={menu.target?.kind === 'frame' ? flow.frames.find((x) => x.id === menu.target!.id) : undefined}
                kinds={(r) => kindsFor(r, lang, customRoles)} patchFrame={patchFrame} duplicateFrame={duplicateFrame} removeFrameAll={removeFrameAll}
                addNode={(a) => addNode(a, menu.wx, menu.wy)} addFrame={(r) => addFrame(r, menu.wx, menu.wy)} />
            )}
          </div>

          {/* 左上：接力条，点一下选中节点，不在视野内时才平移 */}
          {steps.length > 0 && (
            <div className={`cv-float cv-rail${preview && maxLoopOf(steps, flow.maxLoops) > 0 ? ' loop-room' : ''}`} onPointerDown={(e) => e.stopPropagation()}>
              <RelayRail steps={steps} mode="canvas" current={selIndex} maxLoops={flow.maxLoops} preview={preview}
                onStep={(i) => focusNode(steps[i].nodeId)}
                onPreviewStatus={(s: Record<number, RailStatus> | null) => setLive(new Set(s ? steps.filter((_, i) => s[i] === 'running').map((x) => x.nodeId) : []))}
                onPreviewEnd={() => setPreview(false)} />
            </div>
          )}

          <div className="cv-float canvas-tools">
            <button type="button" className="icon-btn" title={t('flows.tidy')} aria-label={t('flows.tidy')} disabled={!steps.length} onClick={tidy}><Icon name="tidy" size={15} /></button>
            <button type="button" className={`icon-btn${snap ? ' on' : ''}`} aria-pressed={snap} title={t('flows.snap')} aria-label={t('flows.snap')} onClick={() => setSnap(!snap)}><Icon name="grid" size={14} /></button>
            <button type="button" className={`icon-btn${mapOn && mapFits ? ' on' : ''}`} aria-pressed={mapOn && mapFits} disabled={!mapFits}
              title={mapFits ? t('flows.minimap') : t('flows.minimapNarrow')} aria-label={t('flows.minimap')} onClick={() => setMapOn(!mapOn)}><Icon name="map" size={14} /></button>
            <span className="tools-sep" />
            <button type="button" className="icon-btn" aria-label={t('app.zoomIn')} title={t('app.zoomIn')} onClick={() => zoomBy(1.2)}><Icon name="plus" size={15} /></button>
            <button type="button" className="zoom-label num" title={t('flows.zoomReset')} aria-label={`${t('flows.zoomReset')} (${Math.round(view.k * 100)}%)`}
              onClick={() => zoomBy(1 / view.k)}>{Math.round(view.k * 100)}%</button>
            <button type="button" className="icon-btn" aria-label={t('app.zoomOut')} title={t('app.zoomOut')} onClick={() => zoomBy(1 / 1.2)}><Icon name="minus" size={15} /></button>
            <span className="tools-sep" />
            <button type="button" className="icon-btn" title={t('flows.fit')} aria-label={t('flows.fit')} onClick={() => fit()}><Icon name="zoomFit" size={15} /></button>
          </div>

          {showMap && <MiniMap flow={flow} view={view} size={size} setView={setView} sel={sel} multi={multi} custom={customRoles} />}

          <FlowChat state={state} catalogs={catalogs} seed={seed} onFlow={adoptFlow} />
        </div>

        {inspShown && <ResizeHandle width={inspW} setWidth={setInspW} side="right" label={t('flows.resizeInspector')} />}
        {(inspShown || inspFloatOn) && (
          <div className={`insp-wrap${inspShown ? '' : ' float'}`} style={inspShown ? { width: inspW } : undefined}>
            <FlowInspector state={state} flow={flow} steps={steps} sel={sel} setSel={(s) => { setSel(s); setMulti([]); }} catalogs={catalogs} agents={agents}
              patchNode={patchNode} patchFrame={patchFrame} remove={remove} duplicate={duplicate} duplicateFrame={duplicateFrame} addParallel={addParallel}
              setMaxLoops={(n) => update((f) => ({ ...f, maxLoops: n }))} setLoopMax={setLoopMax} onFix={applyFix} />
          </div>
        )}
      </div>
    </div>
  );
}

// ---------- 流程切换：名字旁边的 ⌄ ----------

function FlowSwitcher({ flows, customRoles, current, onPick, onNew }: { flows: Flow[]; customRoles: RoleKind[]; current: string; onPick: (f: Flow) => void; onNew: () => void }) {
  const { t, lang } = useT();
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  const menu = useMenuNav(open);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { const p = menu.current?.parentElement; if (p && !p.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); setOpen(false); btn.current?.focus(); } };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey, true);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey, true); };
  }, [open]);
  const pick = (fn: () => void) => { setOpen(false); fn(); };
  return (
    <span className="pop-anchor">
      <button ref={btn} type="button" className="icon-btn sm fh-switch" aria-haspopup="menu" aria-expanded={open} aria-label={t('route.savedFlows')} title={t('route.savedFlows')}
        onClick={() => setOpen(!open)}>
        <Icon name="chevronDown" size={12} />
      </button>
      {open && (
        <div ref={menu} role="menu" aria-label={t('route.savedFlows')} className="pop bottom-left flow-switch">
          <div className="section-label">{t('route.savedFlows')}</div>
          <div className="fs-list">
            {flows.map((f) => (
              <button key={f.id} type="button" role="menuitemradio" aria-checked={f.id === current} tabIndex={-1} className="menu-row" data-label={f.name}
                title={flowSentence(compileFlow(f, customRoles), f.maxLoops, lang)} onClick={() => pick(() => onPick(f))}>
                <span className="label">{f.name}</span>
                {f.id === current ? <MenuCheck /> : <span className="meta num">{f.nodes.length}</span>}
              </button>
            ))}
          </div>
          <div className="menu-sep" />
          <button type="button" role="menuitem" tabIndex={-1} className="menu-row" data-label={t('flows.new')} onClick={() => pick(onNew)}>
            <Icon name="plus" size={14} /><span className="label">{t('flows.new')}</span>
          </button>
        </div>
      )}
    </span>
  );
}

// ---------- 小地图：整张流程的缩略图，点或拖动跳到那里 ----------

function MiniMap({ flow, view, size, setView, sel, multi, custom }: {
  flow: Flow; view: { x: number; y: number; k: number }; size: { w: number; h: number };
  setView: (v: { x: number; y: number; k: number }) => void; sel: Sel; multi: string[]; custom: RoleKind[];
}) {
  const W = 176; const H = 112;
  const vp = { x: -view.x / view.k, y: -view.y / view.k, w: size.w / view.k, h: size.h / view.k };
  const boxes = [...flow.nodes.map((n) => ({ x: n.x, y: n.y, w: NODE_W, h: NODE_H })), ...flow.frames];
  const minX = Math.min(vp.x, ...boxes.map((b) => b.x)) - 40;
  const minY = Math.min(vp.y, ...boxes.map((b) => b.y)) - 40;
  const maxX = Math.max(vp.x + vp.w, ...boxes.map((b) => b.x + b.w)) + 40;
  const maxY = Math.max(vp.y + vp.h, ...boxes.map((b) => b.y + b.h)) + 40;
  const s = Math.min(W / (maxX - minX), H / (maxY - minY));
  const ox = (W - (maxX - minX) * s) / 2; const oy = (H - (maxY - minY) * s) / 2;
  const X = (x: number) => ox + (x - minX) * s; const Y = (y: number) => oy + (y - minY) * s;
  const moving = useRef(false);
  const go = (e: RPointerEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const wx = (e.clientX - r.left - ox) / s + minX;
    const wy = (e.clientY - r.top - oy) / s + minY;
    setView({ k: view.k, x: size.w / 2 - wx * view.k, y: size.h / 2 - wy * view.k });
  };
  return (
    <div className="cv-float minimap" onPointerDown={(e) => e.stopPropagation()}>
      <svg width={W} height={H}
        onPointerDown={(e) => { moving.current = true; e.currentTarget.setPointerCapture(e.pointerId); go(e); }}
        onPointerMove={(e) => { if (moving.current) go(e); }}
        onPointerUp={() => { moving.current = false; }}>
        {[...flow.frames].sort((a, b) => b.w * b.h - a.w * a.h).map((f) => <rect key={f.id} x={X(f.x)} y={Y(f.y)} width={f.w * s} height={f.h * s} rx={3} className={`mm-frame fr-${f.role}`} style={kindStyle(kindColor(f.kind, f.role, custom))} />)}
        {flow.nodes.map((n) => <rect key={n.id} x={X(n.x)} y={Y(n.y)} width={NODE_W * s} height={NODE_H * s} rx={2} className={`mm-node${sel?.id === n.id || multi.includes(n.id) ? ' sel' : ''}`} />)}
        <rect x={X(vp.x)} y={Y(vp.y)} width={vp.w * s} height={vp.h * s} rx={3} className="mm-view" />
      </svg>
    </div>
  );
}

// ---------- 右键菜单：只放快捷操作，设置都在右边的属性栏 ----------

function ContextMenu({ menu, agents, onClose, remove, duplicate, addParallel, addNode, addFrame, frame, kinds, patchFrame, duplicateFrame, removeFrameAll }: {
  menu: Menu; agents: AgentId[]; onClose: () => void; remove: (s: Sel) => void;
  duplicate: (id: string) => void; addParallel: (id: string) => void;
  addNode: (a: AgentId) => void; addFrame: (r: StepRole) => void;
  /** 右键的是框：改大分工 / 小分工、复制、删除 */
  frame?: FlowFrame; kinds: (r: StepRole) => RoleKind[];
  patchFrame: (id: string, p: Partial<FlowFrame>) => void; duplicateFrame: (id: string) => void; removeFrameAll: (id: string) => void;
}) {
  const { t } = useT();
  const ref = useMenuNav(true);
  // Esc 只关菜单：捕获阶段处理，先于画布的 Esc（那个会取消选中）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [onClose]);
  const [pos, setPos] = useState({ x: menu.x, y: menu.y });
  useEffect(() => {
    // 贴着画布边缘时往里收
    const el = ref.current;
    const parent = el?.parentElement;
    if (!el || !parent) return;
    setPos({ x: Math.max(8, Math.min(menu.x, parent.clientWidth - el.offsetWidth - 8)), y: Math.max(8, Math.min(menu.y, parent.clientHeight - el.offsetHeight - 8)) });
  }, [menu]);
  const tg = menu.target;
  const act = (fn: () => void) => () => { fn(); onClose(); };
  const row = (key: string, icon: React.ReactNode, label: string, fn: () => void, danger = false) => (
    <button key={key} type="button" role="menuitem" tabIndex={-1} className={`menu-row${danger ? ' danger' : ''}`} data-label={label} onClick={act(fn)}>
      {icon}<span className="label">{label}</span>
    </button>
  );
  const radio = (key: string, icon: React.ReactNode, label: string, on: boolean, fn: () => void) => (
    <button key={key} type="button" role="menuitemradio" aria-checked={on} tabIndex={-1} className="menu-row" data-label={label} onClick={act(fn)}>
      {icon}<span className="label">{label}</span>{on && <MenuCheck />}
    </button>
  );
  return (
    <div ref={ref} role="menu" className="pop ctx-menu" style={{ left: pos.x, top: pos.y }} onPointerDown={(e) => e.stopPropagation()} onContextMenu={(e) => e.preventDefault()}>
      {tg?.kind === 'node' && (
        <>
          {row('par', <Icon name="parallel" size={14} />, t('flows.addParallel'), () => addParallel(tg.id))}
          {row('dup', <Icon name="copy" size={14} />, t('flows.ctx.duplicate'), () => duplicate(tg.id))}
          <div className="menu-sep" />
          {row('del', <Icon name="trash" size={14} />, t('flows.ctx.delete'), () => remove(tg), true)}
        </>
      )}
      {tg?.kind === 'frame' && frame && (
        <>
          <div className="section-label">{t('flows.role')}</div>
          {STEP_ROLES.map((r) => radio(`r-${r}`, <span className="ctx-slot"><span className={`dot ${r}`} /></span>, t(`step.${r}`), frame.role === r,
            () => { if (r !== frame.role) patchFrame(frame.id, { role: r, kind: undefined }); }))}
          <div className="section-label">{t('flows.subRole')}</div>
          <div className="ctx-kinds">
            {radio('k-', <span className="ctx-slot" />, t('flows.kindGeneral'), !frame.kind, () => patchFrame(frame.id, { kind: undefined }))}
            {kinds(frame.role).map((k) => radio(`k-${k.id}`, <span className="ctx-slot" />, k.name, frame.kind === k.id, () => patchFrame(frame.id, { kind: k.id })))}
          </div>
          <div className="menu-sep" />
          {row('dup', <Icon name="copy" size={14} />, t('flows.ctx.duplicateFrame'), () => duplicateFrame(frame.id))}
          <div className="menu-sep" />
          {row('del', <Icon name="trash" size={14} />, t('flows.ctx.deleteFrame'), () => remove(tg), true)}
          {row('delAll', <Icon name="trash" size={14} />, t('flows.ctx.deleteFrameAll'), () => removeFrameAll(frame.id), true)}
        </>
      )}
      {tg?.kind === 'edge' && row('del', <Icon name="trash" size={14} />, t('flows.ctx.deleteEdge'), () => remove(tg), true)}
      {!tg && (
        <>
          <div className="section-label">{t('flows.ctx.addNode')}</div>
          {agents.map((a) => row(a, <AgentIcon agent={a} size={16} />, agentName(a), () => addNode(a)))}
          <div className="section-label">{t('flows.ctx.addFrame')}</div>
          {STEP_ROLES.map((r) => row(r, <span className="ctx-slot"><span className={`dot ${r}`} /></span>, t(`step.${r}`), () => addFrame(r)))}
        </>
      )}
    </div>
  );
}

// ---------- 用一句话描述流程 ----------

function FlowChat({ state, catalogs, onFlow, seed }: { state: AppState; catalogs: Partial<Record<AgentId, ModelCatalog>>; onFlow: (f: Flow) => void; seed?: { text: string; n: number } | null }) {
  const { t } = useT();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  // 让 AI 画用哪个 agent 和模型：设置 › 画布里选的（和服务端同一套判断）；一个能用的都没有时不用 AI
  const usable = usableAgents(state);
  const pick = draftPick(state.settings.canvas?.draft, usable, usable);
  const aiName = pick ? pickLabel(pick.agent, pick.model, catalogs) : '';

  /**
   * 画流程。refine = 生成：先按规则立刻画一版，再让 AI 细化；
   * 否则（发送 / Enter）只用本地规则，规则看不懂时才交给 AI。
   */
  const draw = async (given?: string, refine = false) => {
    const desc = (given ?? text).trim();
    if (!desc || busy) return;
    const r = routePrompt(desc, {
      executor: state.settings.executor, reviewer: state.settings.reviewer,
      catalogs: Object.fromEntries(Object.entries(catalogs).map(([a, c]) => [a, c!.models])),
    });
    const useModel = !!pick && (refine || !r.matched);
    if (r.matched) {
      onFlow(flowFromSteps(r.steps, '', state.settings.maxLoops, state.settings.lang, state.settings.customRoles));
      setStatus(useModel ? t('flows.quickDone', { n: r.steps.length }) : t('flows.drew', { n: r.steps.length }));
    }
    if (!useModel) {
      if (!r.matched) setStatus(t('flows.failed', { msg: '—' }));
      return;
    }
    setBusy(true);
    if (!r.matched) setStatus(t('flows.drafting', { agent: aiName }));
    try {
      const f = await api.draftFlow(desc);
      onFlow(f);
      setStatus(t('flows.drew', { n: f.nodes.length }));
    } catch (e) {
      // 规则已经画出来了：细化失败就保留规则画的那版；AI 太久没回应不是描述的问题，直接说超时
      const code = e instanceof ApiError ? e.message : String(e);
      setStatus(r.matched ? t('flows.drew', { n: r.steps.length }) : code === 'draft-timeout' ? errorText(t, code) : t('flows.failed', { msg: errorText(t, code) }));
    } finally {
      setBusy(false);
    }
  };

  // 先设计流程：带着任务描述进来，立刻画一版（和以前一样会细化）
  useEffect(() => { if (!seed) return; setText(seed.text); draw(seed.text, true); }, [seed?.n]);

  return (
    <div className="flow-chat">
      {status && <div className="flow-chat-status" role="status">{busy && <span className="spinner" />}{status}</div>}
      <form className="flow-chat-box" onSubmit={(e) => { e.preventDefault(); draw(); }}>
        <Icon name="route" size={15} className="fc-icon" />
        <input value={text} onChange={(e) => setText(e.target.value)} placeholder={t('flows.chatHint')} aria-label={t('flows.chatLabel')} />
        {pick && (
          <button type="button" className="fc-generate" title={t('flows.useAi', { agent: aiName })} disabled={!text.trim() || busy} onClick={() => draw(undefined, true)}>
            {t('canvas.generate')}
          </button>
        )}
        <button type="submit" className="send-btn fc-send" aria-label={t('flows.draft')} title={t('flows.draft')} disabled={!text.trim() || busy}>
          {busy ? <span className="spinner" /> : <Icon name="arrowUp" size={15} />}
        </button>
      </form>
    </div>
  );
}
