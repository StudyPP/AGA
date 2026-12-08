// 流程缩略图：输入框上方展开的整张流程图（一段一列、并行上下排、循环虚线弧），运行时高亮当前步；
// 以及菜单里用的一串小 logo（FlowChain）。纯展示，状态由调用方传进来。
import { Fragment, useContext, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { flowSentence, loopLimit, maxLoopOf, miniLayout, modelVendor, stagesOf } from '../../shared/flow.ts';
import { findKind, kindColor } from '../../shared/roles.ts';
import { kindStyle } from './rolePalettes.ts';
import type { EdgeStyle, FlowStep } from '../../shared/types.ts';
import { useT } from './i18n.ts';
import { CustomRolesContext, roundAt, type RailRound, type RailStatus } from './RelayRail.tsx';
import { AgentIcon, Icon, agentName } from './ui.tsx';
import { useModelName } from './modelNames.tsx';
import { effortLabel } from './ModelMenu.tsx';
import './flowmini.css';

/** 展开 / 收起记在本机 */
const KEY = 'aga.flowMini';
export function readMiniOpen(): boolean {
  try { return localStorage.getItem(KEY) === '1'; } catch { return false; }
}
export function saveMiniOpen(v: boolean) {
  try { localStorage.setItem(KEY, v ? '1' : '0'); } catch { /* 无痕模式等 */ }
}

/** 菜单里的一串 logo：段与段之间一个小箭头，并行的叠在一起再标 ×N，最后是循环次数（几条循环次数不同时取最大的） */
export function FlowChain({ steps, maxLoops }: { steps: FlowStep[]; maxLoops: number }) {
  const stages = useMemo(() => stagesOf(steps), [steps]);
  const most = maxLoopOf(steps, maxLoops);
  return (
    <span className="fchain" aria-hidden="true">
      {stages.map((g, k) => (
        <Fragment key={g.start}>
          {k > 0 && (
            <svg className="fchain-arrow" width="10" height="8" viewBox="0 0 10 8"><path d="M1 4h7M6 1.8L8.2 4 6 6.2" fill="none" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" strokeLinejoin="round" /></svg>
          )}
          {g.steps.length > 1 ? (
            <span className="fchain-par">
              {g.steps.slice(0, 3).map((s, j) => <span key={j} className="fchain-logo"><AgentIcon agent={s.agent} size={14} /></span>)}
              <span className="fchain-n">×{g.steps.length}</span>
            </span>
          ) : (
            <span className="fchain-logo"><AgentIcon agent={g.steps[0].agent} size={14} /></span>
          )}
        </Fragment>
      ))}
      {most > 0 && <span className="fchain-loop"><Icon name="loop" size={10} stroke={1.6} />{most}</span>}
    </span>
  );
}

/** 一步的状态 → 连线是否亮起 */
function linkClass(status: Record<number, RailStatus> | undefined, from: number[], to: number | null): string {
  if (!status) return '';
  const done = from.every((i) => status[i] === 'done');
  if (to == null) return done ? ' on' : '';
  if (done && (status[to] === 'running' || status[to] === 'waiting')) return ' live';
  return done ? ' on' : '';
}

const MIN_W = 112;
const MAX_W = 164;
const GAP = 52;
/** .fmini-scroll 左右内边距之和（运行中的光晕不被裁掉） */
const PAD = 8;

export interface FlowMiniProps {
  steps: FlowStep[];
  maxLoops: number;
  /** 运行中每一步的状态；不传 = 静态 */
  status?: Record<number, RailStatus>;
  /** 跑过的步骤实际用的模型（按下标）：选“默认”的步骤写当时用的，不随后来改的设置变 */
  ran?: Record<number, string>;
  round?: RailRound;
  /** 运行已结束：循环弧变淡 */
  ended?: boolean;
  /** 分叉 / 汇合连线的样式（设置里的连线样式）；默认方弧线 */
  edge?: EdgeStyle;
  /** 顶上的一行（输入框上方展开时：流程名和收起、编辑等按钮） */
  head?: ReactNode;
  /** 点某一步（改这一步的模型）：传了才能点，节点变成按钮 */
  onStep?: (i: number, el: HTMLElement) => void;
  /** 正在改模型的那一步 */
  current?: number;
  /** 叠在面板上的一层（某一步的模型菜单），不在横向滚动区里，不被裁切 */
  overlay?: ReactNode;
}

/** 整张流程的缩略图：节点宽度随容器变（112–168px），放不下时横向滚动 */
export function FlowMini({ steps, maxLoops, status, ran, round, ended, edge = 'elbow', head, onStep, current, overlay }: FlowMiniProps) {
  const { t, lang } = useT();
  const custom = useContext(CustomRolesContext);
  const modelName = useModelName();
  const box = useRef<HTMLDivElement>(null);
  const [avail, setAvail] = useState(0);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const on = () => setAvail(Math.max(0, el.clientWidth - PAD));
    on();
    const ro = new ResizeObserver(on);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  // 不许回头的循环（它自己的次数是 0，或没设而流程默认是 0）不画
  const shown = useMemo(() => steps.map((s) => (s.loopTo == null || loopLimit(s, maxLoops) > 0 ? s : (({ loopTo: _, ...x }) => x)(s))), [steps, maxLoops]);
  const n = stagesOf(shown).length;
  const nodeW = Math.max(MIN_W, Math.min(MAX_W, Math.floor((avail - (n - 1) * GAP) / Math.max(1, n))));
  const m = useMemo(() => miniLayout(shown, { nodeW, colGap: GAP, edge }), [shown, nodeW, edge]);
  const stages = useMemo(() => stagesOf(shown), [shown]);
  const offset = Math.max(0, Math.floor((avail - m.width) / 2));
  const live = !!status;
  const sentence = flowSentence(steps, maxLoops, lang);

  return (
    <div className={`fmini${live ? ' is-live' : ''}${head ? ' has-head' : ''}`}>
      {head}
      <div ref={box} className="fmini-scroll">
        <div className="fmini-canvas" role="list" aria-label={t('rail.label')} style={{ width: m.width, height: m.height, marginLeft: offset }}>
          {m.groups.map((g) => (
            <div key={g.stage} className="fm-group" aria-hidden="true" style={{ left: g.x, top: g.y, width: g.w, height: g.h }} title={t('flows.parallelN', { n: g.n })}>
              <span className="fm-par">×{g.n}</span>
            </div>
          ))}
          <svg className="fm-svg" width={m.width} height={m.height} aria-hidden="true">
            {m.links.map((l) => {
              const from = l.side === 'out' ? [l.step] : stages[l.gap].steps.map((_, j) => stages[l.gap].start + j);
              const cls = linkClass(status, from, l.side === 'in' ? l.step : null);
              return (
                <g key={`${l.side}${l.gap}-${l.step}`} className={`fm-link${cls}`}>
                  <path d={l.d} />
                  {l.head && <path className="fm-head" d={l.head} />}
                </g>
              );
            })}
            {m.loops.map((l) => (
              <g key={`loop${l.from}`} className={`fm-loop${ended ? ' ended' : ''}`}>
                <path d={l.d} />
                <path className="fm-head" d={l.head} />
              </g>
            ))}
          </svg>
          {m.loops.map((l) => (
            <span key={`ll${l.from}`} className="fm-loop-label" style={{ left: l.lx, top: l.ly }}
              title={t('loop.tip', { n: l.to + 1, max: loopLimit(steps[l.from], maxLoops) })}>
              <Icon name="loop" size={11} stroke={1.6} />
              {live && roundAt(round, l.from) ? <span className="num">{roundAt(round, l.from)!.current}/{roundAt(round, l.from)!.max}</span> : <span>{t('mini.max', { n: loopLimit(steps[l.from], maxLoops) })}</span>}
            </span>
          ))}
          {m.nodes.map((nd) => {
            const s = shown[nd.i];
            const st = status ? status[nd.i] ?? 'pending' : undefined;
            const role = findKind(s.kind, lang, custom)?.name ?? t(`step.${s.role}`);
            const who = agentName(s.agent) ?? s.agent;
            const mn = modelName(s.agent, s.model, ran?.[nd.i]);
            const model = mn.name ?? who;
            const label = t('rail.stop', { n: nd.i + 1, agent: who, role, state: st ? t(`rail.state.${st}`) : '' }).replace(/[,，]\s*$/, '');
            const kc = kindStyle(kindColor(s.kind, s.role, custom));
            const cls = `fm-node r-${s.role}${st ? ` is-${st}` : ''}${current === nd.i ? ' current' : ''}`;
            const body = (
              <>
                <span className="fm-logo"><AgentIcon agent={s.agent} size={18} /></span>
                <span className="fm-text">
                  <span className="fm-role"><span className={`dot ${s.role}`} aria-hidden="true" /><span className="ellipsis">{role}</span></span>
                  {/* 模型名按厂家上色（努力程度不上色） */}
                  <span className="fm-model ellipsis"><span className={`fm-model-name vendor-${modelVendor(s.agent, s.model || ran?.[nd.i])}`}>{model}</span>{s.effort ? <span className="fm-effort"> · {effortLabel(t, s.effort)}</span> : null}</span>
                </span>
                {(st === 'running' || st === 'done') && (
                  <span className="fm-stat" aria-hidden="true">
                    {st === 'running' ? <span className="relay-ring" /> : <Icon name="check" size={11} stroke={2.2} className="fm-done" />}
                  </span>
                )}
                {(st === 'failed' || st === 'waiting' || st === 'stopped') && (
                  <span className="fm-stat" aria-hidden="true"><span className={`dot ${st === 'failed' ? 'err' : st === 'waiting' ? 'warn' : 'stopped'}`} /></span>
                )}
              </>
            );
            const style = { left: nd.x, top: nd.y, width: nd.w, height: nd.h, ['--i' as any]: nd.row };
            const tip = `${who}${mn.name ? ` · ${mn.name}` : ''}${mn.isDefault ? ` · ${t('model.default')}` : ''}`;
            // 能改模型时是按钮（在列表项里），和流程条上的小标签一样点开模型菜单
            if (onStep) return (
              <div key={nd.i} role="listitem" className="fm-item" style={style}>
                <button type="button" className={cls} style={kc} data-step={nd.i} aria-label={label} aria-haspopup="menu" aria-expanded={current === nd.i}
                  title={tip} onClick={(e) => onStep(nd.i, e.currentTarget)}>{body}</button>
              </div>
            );
            return <div key={nd.i} role="listitem" className={cls} data-step={nd.i} style={{ ...style, ...kc }} aria-label={label} title={tip}>{body}</div>;
          })}
        </div>
      </div>
      <div className="fmini-foot ellipsis" title={sentence}>{sentence}</div>
      {overlay}
    </div>
  );
}
