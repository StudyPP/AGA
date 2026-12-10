// 新标签页里的“最近打开”：右侧面板里开过、关过的文件和网页，每个项目一份，新的在前。
// 只是历史记录，存在 localStorage 里（丢了也不要紧）；“已固定”是用户自己整理的，存在服务器的设置里（shared/panelPins.ts）。
import type { PanelPin } from '../../shared/types.ts';
import { cleanPin, pinId } from '../../shared/panelPins.ts';
import { listable } from '../../shared/fileList.ts';
import type { PanelTab } from './SidePanel.tsx';
import { canonUrl } from './browserUrl.ts';

export type RecentItem =
  | { kind: 'file'; path: string; at: number; tab?: string; closedIn?: string }
  | { kind: 'url'; url: string; title?: string; at: number; tab?: string; closedIn?: string };
/** 要记下的东西：一个文件，或一个网页（带当时的标题） */
export type RecentLink = { kind: 'file'; path: string } | { kind: 'url'; url: string; title?: string };
type RecentAll = Record<string, { at: number; items: RecentItem[] }>;

const RECENT_KEY = 'aga.recent';
/** 每个项目记几个 */
export const RECENT_MAX = 20;
/** 最多记几个项目（按最近用过的留） */
export const RECENT_PROJECTS_MAX = 50;
/** 新标签页里先列几行，多的点“全部显示” */
export const RECENT_SHOWN = 6;
export const PINS_SHOWN = 8;

/** 同一个文件按路径、同一个网页按标准写法的网址算 */
const keyOf = (x: RecentLink) => (x.kind === 'file' ? `f:${x.path}` : `u:${canonUrl(x.url)}`);
const tabLink = (x: PanelTab): RecentLink | null => (x.kind === 'file' ? { kind: 'file', path: x.path } : x.kind === 'url' ? { kind: 'url', url: x.url, title: x.title } : null);

function entry(link: RecentLink, now: number, tab: string, old: RecentItem | undefined, closedIn?: string): RecentItem {
  const extra = { at: now, tab, ...(closedIn ? { closedIn } : {}) };
  if (link.kind === 'file') return { kind: 'file', path: link.path, ...extra };
  // 新标题是空的就留着原来的
  const title = link.title?.trim() ? link.title : old?.kind === 'url' ? old.title : undefined;
  return { kind: 'url', url: link.url, ...(title ? { title } : {}), ...extra };
}

/** 打开了：排到最前面（已有的挪上来，不重复），不再算“在这里关掉的” */
export function recordOpen(items: RecentItem[], link: RecentLink, tabId: string, now: number, max = RECENT_MAX): RecentItem[] {
  const k = keyOf(link);
  const old = items.find((x) => keyOf(x) === k);
  return [entry(link, now, tabId, old), ...items.filter((x) => x !== old)].slice(0, max);
}

/**
 * 关掉了：用标签最后的网址和标题排到最前面，记下是在哪个任务里关的（taskId 不给时不记）。
 * 这个标签打开时记的那一条先去掉（在 / 打开、跳到 /about 后关掉，只留一条）
 */
export function recordClose(items: RecentItem[], link: RecentLink, tabId: string, taskId: string | undefined, now: number, max = RECENT_MAX): RecentItem[] {
  const k = keyOf(link);
  const old = items.find((x) => keyOf(x) === k);
  const rest = items.filter((x) => x !== old && x.tab !== tabId);
  return [entry(link, now, tabId, old, taskId), ...rest].slice(0, max);
}

/** 标签列表前后比一下：按 id 看哪些文件 / 网页标签是新开的、哪些关掉了（标签里跳转 id 不变，不算） */
export function diffTabs(prev: PanelTab[], next: PanelTab[]): { opened: PanelTab[]; closed: PanelTab[] } {
  const was = new Set(prev.map((x) => x.id));
  const now = new Set(next.map((x) => x.id));
  const counts = (x: PanelTab) => x.kind === 'file' || x.kind === 'url';
  return { opened: next.filter((x) => counts(x) && !was.has(x.id)), closed: prev.filter((x) => counts(x) && !now.has(x.id)) };
}

/** 一条记录固定后的 id（和固定时一样先检查一遍：网址里的 user:pass@ 去掉）；固定不了的返回 null */
export const recentPinId = (x: RecentLink): string | null => {
  const p = cleanPin(x.kind === 'file' ? { kind: 'file', path: x.path } : { kind: 'url', url: x.url });
  return p ? pinId(p) : null;
};

/**
 * 文件是不是确定不在了：existing 是读完整的项目文件列表（没读完时 null，什么都不算不在）。
 * 隐藏文件、依赖和构建目录里的文件本来就不在列表里，不算
 */
export const fileMissing = (path: string, existing: Set<string> | null) => !!existing && listable(path) && !existing.has(path);

/** 新标签页要列的：这个任务里开着的、已固定的、（列表完整时）已经不在的文件都不列 */
export function visibleRecent(items: RecentItem[], openTabs: PanelTab[], pins: PanelPin[], existing: Set<string> | null): RecentItem[] {
  const open = new Set(openTabs.map(tabLink).filter((x): x is RecentLink => !!x).map(keyOf));
  const pinned = new Set(pins.map(pinId));
  return items.filter((x) => {
    const id = recentPinId(x);
    return !open.has(keyOf(x)) && !(id && pinned.has(id)) && (x.kind === 'url' || !fileMissing(x.path, existing));
  });
}

/** Mod+Shift+T 重新打开哪个：在这个任务里最近关掉的、现在没开着的；没有时 null */
export function reopenTarget(items: RecentItem[], taskId: string, openTabs: PanelTab[]): RecentItem | null {
  const open = new Set(openTabs.map(tabLink).filter((x): x is RecentLink => !!x).map(keyOf));
  return items.find((x) => x.closedIn === taskId && !open.has(keyOf(x))) ?? null;
}

const str = (v: unknown) => typeof v === 'string';
function cleanItem(v: unknown): RecentItem | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  const extra = {
    at: typeof o.at === 'number' && Number.isFinite(o.at) ? o.at : 0,
    ...(str(o.tab) ? { tab: o.tab as string } : {}),
    ...(str(o.closedIn) ? { closedIn: o.closedIn as string } : {}),
  };
  if (o.kind === 'file') return str(o.path) && o.path ? { kind: 'file', path: o.path as string, ...extra } : null;
  if (o.kind === 'url') {
    if (!str(o.url) || !/^https?:\/\//i.test(o.url as string) || (o.title !== undefined && !str(o.title))) return null;
    return { kind: 'url', url: o.url as string, ...(o.title ? { title: o.title as string } : {}), ...extra };
  }
  return null;
}

/** 读 localStorage 里的记录：坏的 JSON、形状不对的项目和条目都丢掉 */
export function parseRecent(json: string | null): RecentAll {
  let v: unknown;
  try { v = JSON.parse(json ?? '{}'); } catch { return {}; }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
  const out: RecentAll = {};
  for (const [k, p] of Object.entries(v as Record<string, unknown>)) {
    if (!p || typeof p !== 'object' || !Array.isArray((p as any).items) || k === '__proto__') continue;
    const at = (p as any).at;
    const items = ((p as any).items as unknown[]).map(cleanItem).filter((x): x is RecentItem => !!x).slice(0, RECENT_MAX);
    out[k] = { at: typeof at === 'number' && Number.isFinite(at) ? at : 0, items };
  }
  return out;
}

/** 项目太多时留最近用过的 max 个 */
export function pruneProjects(all: RecentAll, max = RECENT_PROJECTS_MAX): RecentAll {
  const keys = Object.keys(all);
  if (keys.length <= max) return all;
  const keep = new Set(keys.sort((a, b) => all[b].at - all[a].at).slice(0, max));
  return Object.fromEntries(Object.entries(all).filter(([k]) => keep.has(k)));
}

const readAll = (): RecentAll => {
  try { return parseRecent(localStorage.getItem(RECENT_KEY)); } catch { return {}; }
};

/** 某个项目的最近打开 */
export function readRecent(project: string): RecentItem[] {
  const all = readAll();
  return Object.prototype.hasOwnProperty.call(all, project) ? all[project].items : [];
}

/** 存下某个项目的最近打开，并通知已经显示着的新标签页 */
export function writeRecent(project: string, items: RecentItem[]) {
  try {
    const all = readAll();
    all[project] = { at: Date.now(), items };
    localStorage.setItem(RECENT_KEY, JSON.stringify(pruneProjects(all)));
  } catch { /* 存不了就算了 */ }
  try { window.dispatchEvent(new Event('aga-recent')); } catch { /* 没有 window（测试） */ }
}

/** 面板标签列表的一个快照：属于哪个任务 */
export type SeenTabs = { task: string; tabs: PanelTab[] };

/**
 * 面板标签变了以后的最近打开；没什么要记时返回 null（不用读也不用存）。
 * 换了任务只换基准，不记（否则会把另一个任务的整个面板当成新开的）。先记关掉的，再记新开的（新开的排在最前）。
 * evicted：网页标签太多被挤掉的标签 id，记成关掉了，但不算“在这里关掉的”（Mod+Shift+T 不会去开它，免得开一个挤掉一个地打转）
 */
export function applyTabs(read: () => RecentItem[], prev: SeenTabs | null, next: SeenTabs, now: number, evicted: ReadonlySet<string> = new Set()): RecentItem[] | null {
  if (!prev || prev.task !== next.task) return null;
  const { opened, closed } = diffTabs(prev.tabs, next.tabs);
  if (!opened.length && !closed.length) return null;
  let items = read();
  for (const x of closed) { const l = tabLink(x); if (l) items = recordClose(items, l, x.id, evicted.has(x.id) ? undefined : next.task, now); }
  for (const x of opened) { const l = tabLink(x); if (l) items = recordOpen(items, l, x.id, now); }
  return items;
}

/** 面板标签的增减记进这个项目的最近打开（见 applyTabs） */
export function noteTabs(project: string, prev: SeenTabs | null, next: SeenTabs, evicted?: ReadonlySet<string>) {
  const items = applyTabs(() => readRecent(project), prev, next, Date.now(), evicted);
  if (items) writeRecent(project, items);
}
