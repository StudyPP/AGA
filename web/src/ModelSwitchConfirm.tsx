// 发送前检查：这次运行会让某个 agent 的会话换模型（提示缓存用不上）时先确认；可以勾“以后不再提醒”
import { useContext, useId, useRef, useState, type ReactNode } from 'react';
import { compileFlow, simpleSteps } from '../../shared/flow.ts';
import { modelSwitches, planFlow, type ModelSwitch, type PlannedStep } from '../../shared/modelSwitch.ts';
import type { AgentId, AppState, ModelCatalog, Task } from '../../shared/types.ts';
import { api, catalogOf } from './api.ts';
import type { SendPlan } from './Composer.tsx';
import { useT } from './i18n.ts';
import { ModelCatalogsContext, modelNameFrom } from './modelNames.tsx';
import { Modal, agentName } from './ui.tsx';

/** “默认”实际用的模型：只认列表里有的 id（显示名对不上 id，没法比较） */
const defaultOf = (c: ModelCatalog | null) => (c?.defaultModel && c.models.some((m) => m.id === c.defaultModel) ? c.defaultModel : undefined);
const labelOf = (c: ModelCatalog | null | undefined, id: string) => modelNameFrom(c, id).name ?? id;
/** 先比较时代表“默认”（还不知道是哪个模型） */
const DEFAULT = '\u0000default';
/** 完整列表里已经没有的模型：运行时改用默认（和服务端 run() 一样） */
const usable = (c: ModelCatalog | null | undefined, id?: string) => (id && c?.complete && !c.error && !c.models.some((m) => m.id === id) ? undefined : id || undefined);

interface Pending { list: ModelSwitch[]; cats: Partial<Record<AgentId, ModelCatalog | null>>; resolve: (ok: boolean) => void }

/** 返回 confirm(任务, 发送方式)：不用提醒或用户点了“仍然运行”时为 true；dialog 放进页面里 */
export function useModelSwitchGuard(state: AppState, isGit?: boolean | null): { confirm: (task: Task | null | undefined, plan: SendPlan | 'compare') => Promise<boolean>; dialog: ReactNode } {
  const { t } = useT();
  const [pending, setPending] = useState<Pending | null>(null);
  const [dontAsk, setDontAsk] = useState(false);
  const back = useRef<HTMLElement | null>(null);
  const bodyId = useId();
  const s = state.settings;
  // App 里已经取好的模型列表；这里先用它，没有时才去取
  const known = useContext(ModelCatalogsContext);

  const confirm = async (task: Task | null | undefined, plan: SendPlan | 'compare'): Promise<boolean> => {
    if (s.warnModelSwitch === false) return true;
    const chosen = (a: AgentId) => usable(known[a], s.models[a]?.model);
    let planned: PlannedStep[];
    if (plan === 'compare') {
      // 并行对比：每个能用的 agent 各续接自己的会话（用设置里选的模型）
      const off = new Set(s.disabledAgents ?? []);
      planned = state.agents.filter((a) => a.health !== 'missing' && !off.has(a.id)).map((a) => ({ agent: a.id, model: chosen(a.id) }));
    } else {
      const steps = plan.kind === 'flow' ? compileFlow(plan.flow, s.customRoles ?? []) : simpleSteps(plan.agent, plan.reviewer);
      // 两个以上执行者：本机 git 项目能隔开（各自开新会话）；WSL / 远程 / 不是 git 的项目一个接一个在同一个会话里做
      planned = planFlow(steps, { isolate: !task?.env && isGit !== false, model: chosen })
        .map((p) => ({ ...p, model: usable(known[p.agent], p.model), ...(plan.kind === 'flow' ? {} : { step: undefined }) }));
    }
    // 先把“默认”当成一个单独的模型比较：这样都不换模型就不用等模型列表
    const rough = modelSwitches(task, planned, Object.fromEntries(planned.map((p) => [p.agent, DEFAULT])));
    if (!rough.length) return true;
    // 只有换模型的一边是“默认”时才要知道默认是哪个模型；App 里取好的先用，上次读失败的只等一会儿
    const agents = [...new Set(rough.filter((x) => x.from === DEFAULT || x.to === DEFAULT).map((x) => x.agent))];
    const cats: Partial<Record<AgentId, ModelCatalog | null>> = { ...known };
    await Promise.all(agents.filter((a) => !known[a] || known[a]!.error).map(async (a) => {
      cats[a] = await catalogOf(a, known[a]?.error ? 800 : 3000).catch(() => null);
    }));
    const defaults: Partial<Record<AgentId, string | undefined>> = {};
    for (const a of agents) defaults[a] = defaultOf(cats[a] ?? null);
    const list = modelSwitches(task, planned, defaults);
    if (!list.length) return true;
    back.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setDontAsk(false);
    return new Promise<boolean>((resolve) => setPending({ list, cats, resolve }));
  };

  const close = (ok: boolean) => {
    const p = pending;
    if (!p) return;
    setPending(null);
    if (dontAsk) void api.settings({ warnModelSwitch: false }).catch(() => {});
    p.resolve(ok);
    // 焦点回到输入框（或打开前的地方）
    const el = back.current;
    back.current = null;
    if (el?.isConnected) requestAnimationFrame(() => el.focus());
  };

  const dialog = (
    <Modal open={!!pending} onClose={() => close(false)} title={t('modelSwitch.title')} describedBy={bodyId}>
      <ul style={{ margin: 0, paddingLeft: 18, display: 'flex', flexDirection: 'column', gap: 4 }}>
        {pending?.list.map((x) => (
          <li key={`${x.agent}:${x.from}:${x.to}`}>
            <b>{agentName(x.agent)}</b>: {labelOf(pending.cats[x.agent], x.from)} → {labelOf(pending.cats[x.agent], x.to)}
            {x.step != null && <span className="muted"> · {t('modelSwitch.step', { n: x.step + 1 })}</span>}
          </li>
        ))}
      </ul>
      <div id={bodyId} className="small muted">{t('modelSwitch.body')}</div>
      <label className="check-row"><input type="checkbox" checked={dontAsk} onChange={(e) => setDontAsk(e.target.checked)} />{t('modelSwitch.dontAsk')}</label>
      <div className="row-btns modal-foot">
        <span className="spacer" />
        <button type="button" className="btn" onClick={() => close(false)}>{t('modelSwitch.cancel')}</button>
        <button type="button" className="btn primary" autoFocus onClick={() => close(true)}>{t('modelSwitch.run')}</button>
      </div>
    </Modal>
  );
  return { confirm, dialog };
}
