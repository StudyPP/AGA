// 后台小活（每轮的总结、画流程）用哪个 agent 和模型：agent 下拉（自动 + 能用的 agent），选了 agent 后再选模型和强度。
// 设置里的几行共用；保存由调用方做（onChange 给出整份新的选择，空字符串 = 自动 / 默认）。
import type { AgentId, AgentModelPick, AppState } from '../../shared/types.ts';
import { modelOptionFor } from '../../shared/types.ts';
import { prettyModel } from '../../shared/flow.ts';
import { useModels } from './api.ts';
import { modelNameFrom, type Catalogs } from './modelNames.tsx';
import { effortLabel } from './ModelMenu.tsx';
import { useT } from './i18n.ts';
import { AgentIcon, agentName } from './ui.tsx';

/** 能用的 agent：装好了、没停用的（和执行者、审查者的下拉一样），按设置里的顺序 */
export function usableAgents(state: AppState): AgentId[] {
  const off = new Set(state.settings.disabledAgents ?? []);
  return state.agents.filter((a) => a.health !== 'missing' && !off.has(a.id)).map((a) => a.id);
}

/** 实际会按“自动”来：没选 agent，或选的 agent 现在用不了（停用了、没装：服务端退回自动，选的模型也不用）。行的说明据此显示“自动”是什么 */
export function pickIsAuto(state: AppState, value: AgentModelPick | undefined): boolean {
  return !value?.agent || !usableAgents(state).includes(value.agent);
}

/** “Claude Code · Haiku 4.5”：agent 名，选了模型时加上模型的显示名 */
export function pickLabel(agent: AgentId, model: string | undefined, catalogs?: Catalogs): string {
  return model ? `${agentName(agent)} · ${modelNameFrom(catalogs?.[agent], model).name ?? prettyModel(model)}` : agentName(agent);
}

/** 写回去的整份选择：'' = 自动 / 默认（服务端按 '' 清掉） */
export type PickPatch = { agent: string; model: string; effort: string };

export function AgentModelPicker({ state, value, onChange, label }: {
  state: AppState; value: AgentModelPick | undefined; onChange: (next: PickPatch) => void; label: string;
}) {
  const { t } = useT();
  const usable = usableAgents(state);
  const cur = value?.agent ?? '';
  const curOff = !!cur && !usable.includes(cur);
  return (
    <span className="amp">
      <span className="agent-select">
        {cur && !curOff && <AgentIcon agent={cur} size={16} />}
        <select className="input" aria-label={label} value={cur}
          // 换了 agent：之前的模型、强度是另一个 agent 的，清掉
          onChange={(e) => onChange({ agent: e.target.value, model: '', effort: '' })}>
          <option value="">{t('set2.git.auto')}</option>
          {usable.map((a) => <option key={a} value={a}>{agentName(a)}</option>)}
          {curOff && <option value={cur} disabled>{t('set2.git.agentOff', { name: agentName(cur) })}</option>}
        </select>
      </span>
      {cur && !curOff && <ModelSelects agent={cur} state={state} model={value?.model ?? ''} effort={value?.effort ?? ''} label={label}
        onChange={(model, effort) => onChange({ agent: cur, model, effort })} />}
    </span>
  );
}

/** 模型和强度：“默认 · 实际用的模型”；选过的模型不在列表里时也留着（标“不可用”）；模型有强度时才显示强度 */
function ModelSelects({ agent, state, model, effort, label, onChange }: {
  agent: AgentId; state: AppState; model: string; effort: string; label: string; onChange: (model: string, effort: string) => void;
}) {
  const { t } = useT();
  const cat = useModels(agent);
  if (!cat || !cat.models.length) return null;
  // 没选模型时用设置里这个 agent 的默认模型（和服务端 choice() 一样），它也没选时是软件自己的默认
  const inherit = state.settings.models[agent]?.model || undefined;
  const m = cat.models.find((x) => x.id === model);
  const efforts = modelOptionFor(cat, model || inherit)?.efforts ?? [];
  const defName = modelNameFrom(cat, '', inherit).name;
  const pickModel = (id: string) => {
    const effs = modelOptionFor(cat, id || inherit)?.efforts ?? [];
    onChange(id, id && effs.includes(effort) ? effort : '');
  };
  return (
    <>
      <span className="agent-select">
        <select className="input" aria-label={`${label} · ${t('flows.ctx.model')}`} value={model} onChange={(e) => pickModel(e.target.value)}>
          <option value="">{defName ? `${t('model.default')} · ${defName}` : t('model.default')}</option>
          {model && !m && <option value={model}>{cat.complete ? t('model.unavailable', { model: prettyModel(model) }) : modelNameFrom(cat, model).name}</option>}
          {cat.models.map((x) => <option key={x.id} value={x.id}>{x.label}</option>)}
        </select>
      </span>
      {/* 强度只跟着选了的模型走（服务端没选模型时不收强度） */}
      {model && efforts.length > 0 && (
        <span className="agent-select">
          <select className="input" aria-label={`${label} · ${t('set2.defaultEffort')}`} value={efforts.includes(effort) ? effort : ''} onChange={(e) => onChange(model, e.target.value)}>
            <option value="">{t('model.default')}</option>
            {efforts.map((e) => <option key={e} value={e}>{effortLabel(t, e)}</option>)}
          </select>
        </span>
      )}
    </>
  );
}
