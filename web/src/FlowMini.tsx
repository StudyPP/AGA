// 流程缩略图：输入框上方展开的整张流程图（一段一列、并行上下排、循环虚线弧），运行时高亮当前步；
// 以及菜单里用的一串小 logo（FlowChain）。纯展示，状态由调用方传进来。
import { Fragment, useContext, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { flowSentence, miniLayout, prettyModel, stagesOf } from '../../shared/flow.ts';
import { findKind } from '../../shared/roles.ts';
import type { FlowStep } from '../../shared/types.ts';
import { useT } from './i18n.ts';
import { CustomRolesContext, type RailRound, type RailStatus } from './RelayRail.tsx';
import { AgentIcon, Icon, agentName } from './ui.tsx';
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

/** 菜单里的一串 logo：段与段之间一个小箭头，并行的叠在一起再标 ×N，最后是循环次数 */
export function FlowChain({ steps, maxLoops }: { steps: FlowStep[]; maxLoops: number }) {
  const stages = useMemo(() => stagesOf(steps), [steps]);
  const loop = maxLoops > 0 && steps.some((s) => s.loopTo != null);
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
      {loop && <span className="fchain-loop"><Icon name="loop" size={10} stroke={1.6} />{maxLoops}</span>}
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
  round?: RailRound;
  /** 运行已结束：循环弧变淡 */
  ended?: boolean;
}

/** 整张流程的缩略图：节点宽度随容器变（112–168px），放不下时横向滚动 */
export function FlowMini({ steps, maxLoops, status, round, ended }: FlowMiniProps) {
  const { t, lang } = useT();
  const custom = useContext(CustomRolesContext);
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
  // 不许回头时不画循环
  const shown = useMemo(() => (maxLoops > 0 ? steps : steps.map(({ loopTo: _, ...s }) => s)), [steps, maxLoops]);
  const n = stagesOf(shown).length;
  const nodeW = Math.max(MIN_W, Math.min(MAX_W, Math.floor((avail - (n - 1) * GAP) / Math.max(1, n))));
  const m = useMemo(() => miniLayout(shown, { nodeW, colGap: GAP }), [shown, nodeW]);
  const stages = useMemo(() => stagesOf(shown), [shown]);
  const offset = Math.max(0, Math.floor((avail - m.width) / 2));
  const live = !!status;
  const sentence = flowSentence(steps, maxLoops, lang);

  return (
    <div className={`fmini${live ? ' is-live' : ''}`}>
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
              title={t('loop.tip', { n: l.to + 1, max: maxLoops })}>
              <Icon name="loop" size={11} stroke={1.6} />
              {live && round ? <span className="num">{round.current}/{round.max}</span> : <span>{t('mini.max', { n: maxLoops })}</span>}
            </span>
          ))}
          {m.nodes.map((nd) => {
            const s = shown[nd.i];
            const st = status ? status[nd.i] ?? 'pending' : undefined;
            const role = findKind(s.kind, lang, custom)?.name ?? t(`step.${s.role}`);
            const who = agentName(s.agent) ?? s.agent;
            const model = s.model ? prettyModel(s.model) : who;
            const label = t('rail.stop', { n: nd.i + 1, agent: who, role, state: st ? t(`rail.state.${st}`) : '' }).replace(/[,，]\s*$/, '');
            const cls = `fm-node${st ? ` is-${st}` : ''}`;
            const body = (
              <>
                <span className="fm-logo"><AgentIcon agent={s.agent} size={18} /></span>
                <span className="fm-text">
                  <span className="fm-role"><span className={`dot ${s.role}`} aria-hidden="true" /><span className="ellipsis">{role}</span></span>
                  <span className="fm-model ellipsis">{model}{s.effort ? <span className="fm-effort"> · {effortLabel(t, s.effort)}</span> : null}</span>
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
            return <div key={nd.i} role="listitem" className={cls} style={style} aria-label={label} title={`${who}${s.model ? ` · ${s.model}` : ''}`}>{body}</div>;
          })}
        </div>
      </div>
      <div className="fmini-foot ellipsis" title={sentence}>{sentence}</div>
    </div>
  );
}
