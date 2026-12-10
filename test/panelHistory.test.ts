import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { PanelTab } from '../web/src/SidePanel.tsx';
import { applyTabs, diffTabs, fileMissing, parseRecent, pruneProjects, recordClose, recordOpen, reopenTarget, visibleRecent, type RecentItem } from '../web/src/panelHistory.ts';
import { listable } from '../shared/fileList.ts';

const f = (path: string): { kind: 'file'; path: string } => ({ kind: 'file', path });
const u = (url: string, title?: string): { kind: 'url'; url: string; title?: string } => ({ kind: 'url', url, ...(title ? { title } : {}) });
const keys = (items: RecentItem[]) => items.map((x) => (x.kind === 'file' ? x.path : x.url));

describe('panel recent history', () => {
  it('puts what was opened first and does not duplicate it', () => {
    let items = recordOpen([], f('a.ts'), 't1', 1);
    items = recordOpen(items, f('b.ts'), 't2', 2);
    assert.deepEqual(keys(items), ['b.ts', 'a.ts']);
    items = recordOpen(items, f('a.ts'), 't3', 3);
    assert.deepEqual(keys(items), ['a.ts', 'b.ts']);
    items = recordOpen(items, u('http://localhost:5173'), 't4', 4);
    items = recordOpen(items, u('http://localhost:5173/'), 't5', 5);
    assert.equal(items.filter((x) => x.kind === 'url').length, 1, 'same url written two ways');
    assert.equal(items[0].tab, 't5');
  });

  it('records a close with the final url and title and drops the entry from the open', () => {
    let items = recordOpen([], u('http://localhost:3000/', 'Home'), 'tab', 1);
    items = recordClose(items, u('http://localhost:3000/about', 'About'), 'tab', 'task1', 2);
    assert.equal(items.length, 1);
    assert.deepEqual(items[0], { kind: 'url', url: 'http://localhost:3000/about', title: 'About', at: 2, tab: 'tab', closedIn: 'task1' });
    // 空标题留着原来的
    items = recordOpen(items, u('http://localhost:3000/about'), 'tab2', 3);
    assert.equal(items[0].kind === 'url' && items[0].title, 'About');
    assert.equal(items[0].closedIn, undefined, 'opening again clears closedIn');
    items = recordClose(items, u('http://localhost:3000/about', '  '), 'tab2', 'task1', 4);
    assert.equal(items[0].kind === 'url' && items[0].title, 'About');
  });

  it('keeps at most 20 items and 50 projects', () => {
    let items: RecentItem[] = [];
    for (let i = 0; i < 25; i++) items = recordOpen(items, f(`f${i}`), `t${i}`, i);
    assert.equal(items.length, 20);
    assert.equal(items[0].kind === 'file' && items[0].path, 'f24');
    assert.ok(!keys(items).includes('f4'), 'the oldest went first');
    const all: Record<string, { at: number; items: RecentItem[] }> = {};
    for (let i = 0; i < 55; i++) all[`/p${i}`] = { at: i, items: [] };
    const kept = pruneProjects(all);
    assert.equal(Object.keys(kept).length, 50);
    assert.ok(!kept['/p4'] && kept['/p5'] && kept['/p54']);
  });

  it('hides open tabs, pins and (with a complete list) missing files', () => {
    const items: RecentItem[] = [
      { kind: 'file', path: 'open.ts', at: 5 },
      { kind: 'url', url: 'http://localhost:5173', at: 4 },
      { kind: 'file', path: 'pinned.ts', at: 3 },
      { kind: 'file', path: 'gone.ts', at: 2 },
      { kind: 'url', url: 'https://example.com/x', at: 1 },
    ];
    const tabs: PanelTab[] = [{ id: 'a', kind: 'file', path: 'open.ts' }, { id: 'b', kind: 'url', url: 'http://localhost:5173/' }, { id: 'c', kind: 'new' }];
    const pins = [{ kind: 'file' as const, path: 'pinned.ts' }];
    assert.deepEqual(keys(visibleRecent(items, tabs, pins, null)), ['gone.ts', 'https://example.com/x']);
    assert.deepEqual(keys(visibleRecent(items, tabs, pins, new Set(['open.ts', 'pinned.ts']))), ['https://example.com/x']);
    assert.deepEqual(keys(visibleRecent(items, [], [{ kind: 'url', url: 'https://example.com/x' }], new Set())), ['http://localhost:5173']);
  });

  it('reopens the newest tab closed in this task', () => {
    const items: RecentItem[] = [
      { kind: 'file', path: 'other.ts', at: 6, closedIn: 'task2' },
      { kind: 'file', path: 'opened.ts', at: 5 },
      { kind: 'file', path: 'open-now.ts', at: 4, closedIn: 'task1' },
      { kind: 'url', url: 'http://localhost:3000/', at: 3, closedIn: 'task1' },
      { kind: 'file', path: 'older.ts', at: 2, closedIn: 'task1' },
    ];
    const tabs: PanelTab[] = [{ id: 'x', kind: 'file', path: 'open-now.ts' }];
    assert.equal(reopenTarget(items, 'task1', tabs)?.at, 3);
    assert.equal(reopenTarget(items, 'task3', tabs), null);
    assert.equal(reopenTarget([], 'task1', []), null);
  });

  it('survives bad stored data', () => {
    for (const s of [null, '', '{', '[]', '"x"', '42', 'null']) assert.deepEqual(parseRecent(s), {}, String(s));
    const all = parseRecent(JSON.stringify({
      '/p': { at: 7, items: [
        { kind: 'url', url: 'javascript:alert(1)', at: 1 },
        { kind: 'file', path: 5, at: 1 },
        { kind: 'file', path: '', at: 1 },
        { kind: 'url', url: 'http://x/', title: 3, at: 1 },
        { kind: 'nope' },
        null,
        { kind: 'file', path: 'ok.ts', at: 2, tab: 't', closedIn: 'k' },
        { kind: 'url', url: 'https://ok/', title: 'Ok', at: 3 },
      ] },
      '/q': { at: 1, items: 'nope' },
      '/r': 'nope',
    }));
    assert.deepEqual(Object.keys(all), ['/p']);
    assert.equal(all['/p'].at, 7);
    assert.deepEqual(all['/p'].items, [
      { kind: 'file', path: 'ok.ts', at: 2, tab: 't', closedIn: 'k' },
      { kind: 'url', url: 'https://ok/', title: 'Ok', at: 3 },
    ]);
  });

  it('does not call hidden or skipped files missing just because the file list leaves them out', () => {
    for (const p of ['.gitignore', '.env.example', '.aga/attachments/1-x.png', 'dist/index.html', 'a/node_modules/b.js', `${'d/'.repeat(13)}x.ts`]) assert.equal(listable(p), false, p);
    for (const p of ['src/a.ts', '.github/workflows/ci.yml', `${'d/'.repeat(12)}x.ts`]) assert.equal(listable(p), true, p);
    const have = new Set(['src/a.ts']);
    assert.equal(fileMissing('src/gone.ts', have), true);
    assert.equal(fileMissing('.gitignore', have), false);
    assert.equal(fileMissing('src/gone.ts', null), false);
    const items: RecentItem[] = [{ kind: 'file', path: '.env.example', at: 3 }, { kind: 'file', path: 'dist/index.html', at: 2 }, { kind: 'file', path: 'src/gone.ts', at: 1 }];
    assert.deepEqual(keys(visibleRecent(items, [], [], have)), ['.env.example', 'dist/index.html']);
  });

  it('treats a recent page with user:pass@ as pinned once its clean url is pinned', () => {
    const items: RecentItem[] = [{ kind: 'url', url: 'http://u:p@localhost:8080/', at: 1 }];
    assert.deepEqual(visibleRecent(items, [], [{ kind: 'url', url: 'http://localhost:8080/' }], null), []);
  });

  it('records tab changes only within one task, closes before opens', () => {
    const a: PanelTab = { id: 'a', kind: 'file', path: 'a.ts' };
    const b: PanelTab = { id: 'b', kind: 'file', path: 'b.ts' };
    const read = () => [] as RecentItem[];
    // 第一次和换任务：只换基准，什么都不记
    assert.equal(applyTabs(read, null, { task: 't1', tabs: [a] }, 1), null);
    assert.equal(applyTabs(read, { task: 't1', tabs: [a] }, { task: 't2', tabs: [b] }, 1), null);
    // 没有增减：不读也不存
    assert.equal(applyTabs(() => { throw new Error('read'); }, { task: 't1', tabs: [a] }, { task: 't1', tabs: [a] }, 1), null);
    // 关掉 a、打开 b：新开的在最前
    const items = applyTabs(read, { task: 't1', tabs: [a] }, { task: 't1', tabs: [b] }, 1)!;
    assert.deepEqual(keys(items), ['b.ts', 'a.ts']);
    assert.equal(items[1].closedIn, 't1');
    assert.equal(items[0].closedIn, undefined);
  });

  it('does not let tabs squeezed out by the web tab limit take over reopen', () => {
    const tab = (id: string): PanelTab => ({ id, kind: 'url', url: `http://localhost:3000/${id}` });
    let tabs = Array.from({ length: 12 }, (_, i) => tab(`u${i + 1}`));
    let items: RecentItem[] = [];
    const step = (next: PanelTab[], evicted: string[] = []) => {
      items = applyTabs(() => items, { task: 't', tabs }, { task: 't', tabs: next }, 1, new Set(evicted)) ?? items;
      tabs = next;
    };
    // 关掉 u12、u11，再开 v1、v2（回到 12 个）
    step(tabs.filter((x) => x.id !== 'u12'));
    step(tabs.filter((x) => x.id !== 'u11'));
    step([...tabs, tab('v1')]);
    step([...tabs, tab('v2')]);
    // Mod+Shift+T：开回来的挤掉最早的，被挤掉的不算“在这里关掉的”
    const reopen = () => {
      const it = reopenTarget(items, 't', tabs);
      if (!it || it.kind !== 'url') return null;
      const gone = tabs.find((x) => x.kind === 'url')!;
      step([...tabs.filter((x) => x !== gone), { id: `r${it.url}`, kind: 'url', url: it.url }], [gone.id]);
      return it.url.split('/').pop();
    };
    assert.deepEqual([reopen(), reopen(), reopen()], ['u11', 'u12', null]);
  });

  it('diffs tab lists by id and only counts files and pages', () => {
    const a: PanelTab = { id: 'a', kind: 'url', url: 'http://localhost:3000/' };
    const prev: PanelTab[] = [{ id: 'changes', kind: 'changes' }, { id: 'n', kind: 'new' }, a, { id: 'f', kind: 'file', path: 'x.ts' }];
    // 网页里跳转：同一个 id，网址变了——不算
    assert.deepEqual(diffTabs(prev, prev.map((x) => (x === a ? { ...a, url: 'http://localhost:3000/b', title: 'B' } : x))), { opened: [], closed: [] });
    // 新标签页、终端、源代码管理来来去去：不算
    assert.deepEqual(diffTabs(prev, [{ id: 'terminal', kind: 'terminal' }, a, { id: 'f', kind: 'file', path: 'x.ts' }]), { opened: [], closed: [] });
    // 网页标签满了，最早的被挤掉、新的加上
    const c: PanelTab = { id: 'c', kind: 'url', url: 'http://localhost:4000/' };
    const d = diffTabs(prev, [prev[0], prev[3], c]);
    assert.deepEqual(d.closed, [a]);
    assert.deepEqual(d.opened, [c]);
  });
});
