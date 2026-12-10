// 右侧面板的状态（不含 React）：每个会话各记一份，新任务页按项目记一份（只有网页和终端）。
// 第一次发送建好任务时，新任务页开着的网页、终端带进这个任务（carryHomePanel）。

export type PanelTab =
  | { id: string; kind: 'new' }
  | { id: string; kind: 'changes' }
  | { id: string; kind: 'file'; path: string }
  /** 网址和标题跟着网页里的跳转更新 */
  | { id: string; kind: 'url'; url: string; title?: string }
  /** 终端停在右侧面板时：整个终端区（里面还有自己的终端标签）作为一个标签，只有一个 */
  | { id: string; kind: 'terminal' };

const uid = () => Math.random().toString(36).slice(2, 9);
export const newTab = (): PanelTab => ({ id: uid(), kind: 'new' });
export const changesTab = (): PanelTab => ({ id: 'changes', kind: 'changes' });
export const TERMINAL_TAB_ID = 'terminal';
export const terminalTab = (): PanelTab => ({ id: TERMINAL_TAB_ID, kind: 'terminal' });
export const fileTab = (path: string): PanelTab => ({ id: uid(), kind: 'file', path });
export const urlTab = (url: string, title?: string): PanelTab => ({ id: uid(), kind: 'url', url, ...(title ? { title } : {}) });

/** 右侧面板的状态：开没开、有哪些标签、看的是哪个、文件树、底部终端开没开 */
export interface PanelState { open: boolean; tabs: PanelTab[]; active: string; tree: boolean; term?: boolean; at?: number }

const PANELS_KEY = 'aga.panels';
/** 最多记这么多份（按最近用过的留） */
const PANELS_MAX = 100;
const HOME_PREFIX = 'home:';

/** 新任务页的面板按项目记：home:<项目路径> */
export const homeKey = (projectPath: string | null | undefined) => `${HOME_PREFIX}${projectPath ?? ''}`;
export const isHomeKey = (key: string | undefined): boolean => !!key && key.startsWith(HOME_PREFIX);

/** 会话的默认：关着，只有“源代码管理” */
export const panelDefault = (): PanelState => ({ open: false, tabs: [changesTab()], active: 'changes', tree: false, term: false });
/** 新任务页的默认：关着，什么标签都没有 */
export const homeDefault = (): PanelState => ({ open: false, tabs: [], active: '', tree: false, term: false });

export const isTab = (x: any): x is PanelTab => !!x && typeof x.id === 'string' && (x.kind === 'new' || x.kind === 'changes' || (x.kind === 'terminal' && x.id === TERMINAL_TAB_ID)
  || (x.kind === 'file' && typeof x.path === 'string')
  || (x.kind === 'url' && typeof x.url === 'string' && /^https?:\/\//i.test(x.url) && (x.title === undefined || typeof x.title === 'string')));
/** 新任务页的面板里能有的标签：没有任务，文件、源代码管理都用不了 */
const homeTab = (x: PanelTab) => x.kind === 'new' || x.kind === 'url' || x.kind === 'terminal';

function readPanels(): Record<string, PanelState> {
  try {
    const v = JSON.parse(localStorage.getItem(PANELS_KEY) ?? '{}');
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch { return {}; }
}

/** 读一份面板状态（key = 任务 id 或 home:<项目>）；没记过、读不了时是默认 */
export function loadPanel(key: string | undefined): PanelState {
  const home = isHomeKey(key);
  const v = key ? readPanels()[key] : undefined;
  if (!v || typeof v !== 'object') return home ? homeDefault() : panelDefault();
  let tabs = Array.isArray(v.tabs) ? v.tabs.filter(isTab) : [];
  if (home) tabs = tabs.filter(homeTab);
  const active = tabs.some((x) => x.id === v.active) ? v.active : tabs[0]?.id ?? '';
  return { open: v.open === true, tabs, active, tree: !home && v.tree === true, term: v.term === true };
}

export function savePanel(key: string, st: PanelState) {
  try {
    const all = readPanels();
    all[key] = { open: st.open, tabs: st.tabs, active: st.active, tree: st.tree, term: st.term === true, at: Date.now() };
    const ids = Object.keys(all);
    if (ids.length > PANELS_MAX) ids.sort((x, y) => (all[y].at ?? 0) - (all[x].at ?? 0)).slice(PANELS_MAX).forEach((k) => delete all[k]);
    localStorage.setItem(PANELS_KEY, JSON.stringify(all));
  } catch { /* 存不了就只在这次有效 */ }
}

export function dropPanel(key: string) {
  try {
    const all = readPanels();
    if (!(key in all)) return;
    delete all[key];
    localStorage.setItem(PANELS_KEY, JSON.stringify(all));
  } catch { /* 无所谓 */ }
}

/**
 * 第一次发送建好任务时：新任务页的面板带进任务。网页标签都带上；终端交给了任务（term）才带上终端标签、底部终端。
 * 什么都没带上时就是会话的默认
 */
export function carryHomePanel(home: PanelState, o: { term: boolean }): PanelState {
  const urls = home.tabs.filter((x) => x.kind === 'url');
  const termTab = o.term && home.tabs.some((x) => x.kind === 'terminal');
  const bottom = o.term && home.term === true;
  if (!urls.length && !termTab && !bottom) return panelDefault();
  const tabs = [changesTab(), ...urls, ...(termTab ? [terminalTab()] : [])];
  const active = tabs.some((x) => x.id === home.active) ? home.active : 'changes';
  return { open: home.open && (urls.length > 0 || termTab), tabs, active, tree: false, term: bottom };
}

/**
 * 面板现在显示没有：shown = 按状态该显示（会话里有标签或文件树；新任务页要有标签），
 * visible = 还要窗口够宽（窄窗口里样式把面板藏起来了）
 */
export function visiblePanel(p: Pick<PanelState, 'open' | 'tabs' | 'tree'>, inTask: boolean, narrow: boolean): { shown: boolean; visible: boolean } {
  const shown = p.open && (inTask ? p.tabs.length > 0 || p.tree : p.tabs.length > 0);
  return { shown, visible: shown && !narrow };
}
