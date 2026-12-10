// 新标签页的文件搜索和“本任务改动的文件”（不依赖界面，测试里直接用）。
import type { Message } from '../../shared/types.ts';
import { looksLikeUrl, strongUrl } from './browserUrl.ts';

const baseName = (p: string) => p.slice(p.lastIndexOf('/') + 1);

/**
 * 按匹配程度给文件排序：文件名开头匹配 > 文件名包含 > 路径包含；
 * 同一档里路径短的在前，再按字母排。不分大小写，只取前 limit 个。
 */
export function rankFiles<T extends { path: string }>(files: readonly T[], q: string, limit = 40): T[] {
  const s = q.trim().toLowerCase();
  if (!s) return [];
  const hits: { f: T; tier: number }[] = [];
  for (const f of files) {
    const p = f.path.toLowerCase();
    const name = baseName(p);
    const tier = name.startsWith(s) ? 0 : name.includes(s) ? 1 : p.includes(s) ? 2 : -1;
    if (tier >= 0) hits.push({ f, tier });
  }
  hits.sort((a, b) => a.tier - b.tier || a.f.path.length - b.f.path.length || a.f.path.localeCompare(b.f.path));
  return hits.slice(0, limit).map((h) => h.f);
}

/**
 * 这个任务里 agent 新建 / 改过的文件，最近一次运行的在前：
 * 从后往前看 agent 消息，同一条消息里按 files 的顺序（新建在前），每个文件只留第一次出现。
 */
export function touchedOrder(messages: readonly Message[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.kind !== 'agent') continue;
    for (const f of msg.files ?? []) {
      if (seen.has(f.path)) continue;
      seen.add(f.path);
      out.push(f.path);
    }
  }
  return out;
}

/** 文件所在的文件夹（根目录下的文件是空串） */
export const dirName = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');

export type SearchItem = { kind: 'url' } | { kind: 'file'; path: string };

/**
 * 搜索结果的顺序：匹配到的文件，加上一行网址。
 * 明确是网址的（http://、localhost、IP、带端口）放最前；README.md、example.com 这种也可能是文件名：
 * 有匹配的文件时放最后；一个都没匹配到才放第一行——文件还没查完（pending）时先不给，免得回车打开了网址。
 */
export function searchItems(q: string, matches: readonly { path: string }[], pending: boolean): SearchItem[] {
  if (!q.trim()) return [];
  const files: SearchItem[] = matches.map((f) => ({ kind: 'file', path: f.path }));
  if (!looksLikeUrl(q)) return files;
  if (strongUrl(q)) return [{ kind: 'url' }, ...files];
  if (files.length) return [...files, { kind: 'url' }];
  return pending ? [] : [{ kind: 'url' }];
}
