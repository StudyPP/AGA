// 模型的显示名：选了模型时用模型列表里的名字（opus → Opus 5.5），选“默认”时显示“默认”实际用的模型。
// 模型列表在 App 里取一次，经 ModelCatalogsContext 给各处用，不在每个组件里再取。
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { prettyModel } from '../../shared/flow.ts';
import type { AgentId, ModelCatalog } from '../../shared/types.ts';
import { useAllModels } from './api.ts';

export type Catalogs = Partial<Record<AgentId, ModelCatalog>>;

export interface ModelName {
  /** 显示名；选“默认”但不知道默认是哪个模型时为 null（调用方显示原来的“默认”/agent 名） */
  name: string | null;
  /** 这一步用的是“默认” */
  isDefault: boolean;
}

/** 列表里有这个 id 用列表的名字，没有就把 id 变好读 */
function labelOf(c: ModelCatalog | null | undefined, id: string) {
  return c?.models.find((m) => m.id === id)?.label ?? prettyModel(id);
}

/**
 * 模型显示名（不依赖 React，方便测试）。
 * inherit：步骤没选模型时实际用的模型（设置里 / 输入框里给这个 agent 选的，和服务端 choice() 一样）；
 * 它也为空（或已经不在完整的列表里，运行时会改用默认）时才是软件自己的默认模型。
 * ran：这一步已经跑过时实际用的模型（运行时记下的）；选“默认”的步骤跑过以后写它，不随后来改的设置变
 */
export function modelNameFrom(c: ModelCatalog | null | undefined, model?: string, inherit?: string, ran?: string): ModelName {
  if (model) return { name: labelOf(c, model), isDefault: false };
  if (ran) return { name: labelOf(c, ran), isDefault: true };
  const gone = !!inherit && !!c?.complete && !c.error && !c.models.some((m) => m.id === inherit);
  if (inherit && !gone) return { name: labelOf(c, inherit), isDefault: true };
  // defaultModel 可能是 id，也可能是认不出 id 时的显示名
  const def = c?.defaultModel;
  return { name: def ? labelOf(c, def) : null, isDefault: true };
}

export const ModelCatalogsContext = createContext<Catalogs>({});
/** 各 agent 在设置里选的模型（步骤没选模型时用它） */
const InheritContext = createContext<Partial<Record<AgentId, string>>>({});

/** 读失败的模型列表隔多久再试一次：每次翻倍，最多 10 分钟（没登录时不会每半分钟启动一次命令行） */
const RETRY_MS = 30_000;
const RETRY_MAX = 600_000;

/**
 * 在 App 里放一次：取这些 agent 的模型列表；内容没变时给同一个对象，免得下面的组件白白重画。
 * 读失败的（引擎刚启动、没登录）过一会儿、窗口回到前台时再取；models 是设置里各 agent 选的模型
 */
export function ModelCatalogsProvider({ ids, models, children }: { ids: AgentId[]; models: Partial<Record<AgentId, { model?: string }>>; children: ReactNode }) {
  const [retry, setRetry] = useState(0);
  // 换一个 key 让 useAllModels 重新取（出错的列表已经从缓存里删掉了，读好的直接用缓存）
  const all = useAllModels(ids, retry);
  const failed = ids.some((a) => all[a]?.error);
  const wait = useRef(RETRY_MS);
  const lastTry = useRef(0);
  useEffect(() => {
    if (!failed) { wait.current = RETRY_MS; return; }
    const again = () => { lastTry.current = Date.now(); setRetry((n) => n + 1); };
    const timer = window.setTimeout(() => { wait.current = Math.min(RETRY_MAX, wait.current * 2); again(); }, wait.current);
    // 窗口回到前台：至少隔 30 秒才再取
    const onFocus = () => { if (Date.now() - lastTry.current >= RETRY_MS) again(); };
    window.addEventListener('focus', onFocus);
    return () => { window.clearTimeout(timer); window.removeEventListener('focus', onFocus); };
  }, [failed, retry]);
  const last = useRef<Catalogs>({});
  const prev = last.current;
  const keys = Object.keys(all);
  const same = keys.length === Object.keys(prev).length && keys.every((k) => prev[k] === all[k]);
  if (!same) last.current = all;
  const key = ids.map((a) => `${a}=${models[a]?.model ?? ''}`).join('\n');
  const inherit = useMemo(() => Object.fromEntries(ids.map((a) => [a, models[a]?.model ?? ''])) as Partial<Record<AgentId, string>>, [key]);
  return (
    <ModelCatalogsContext.Provider value={last.current}>
      <InheritContext.Provider value={inherit}>{children}</InheritContext.Provider>
    </ModelCatalogsContext.Provider>
  );
}

/**
 * (agent, 模型 id, 跑过时实际用的模型) → 显示名；没选模型时：跑过的写当时用的，
 * 没跑过的写实际会用的模型（设置里选的，没选就是软件的默认）
 */
export function useModelName(): (agent: AgentId, model?: string, ran?: string) => ModelName {
  const cats = useContext(ModelCatalogsContext);
  const inherit = useContext(InheritContext);
  return useCallback((agent: AgentId, model?: string, ran?: string) => modelNameFrom(cats[agent], model, inherit[agent], ran), [cats, inherit]);
}
