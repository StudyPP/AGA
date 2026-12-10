import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';

// 面板状态存在 localStorage：Node 里换成一个内存里的
const store = new Map<string, string>();
(globalThis as any).localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => { store.set(k, String(v)); },
  removeItem: (k: string) => { store.delete(k); },
};
const { carryHomePanel, dropPanel, homeDefault, homeKey, isHomeKey, loadPanel, panelDefault, savePanel, visiblePanel, TERMINAL_TAB_ID } = await import('../web/src/homePanel.ts');
type PanelState = import('../web/src/homePanel.ts').PanelState;

const url = (id: string, u = `http://localhost:3000/${id}`) => ({ id, kind: 'url' as const, url: u });
const home = (x: Partial<PanelState> = {}): PanelState => ({ ...homeDefault(), ...x });

describe('panel state per task and per project home', () => {
  beforeEach(() => store.clear());

  it('defaults: a task starts closed with Source control, the new task screen with nothing', () => {
    assert.deepEqual(loadPanel('task1'), panelDefault());
    assert.deepEqual(panelDefault().tabs.map((x) => x.kind), ['changes']);
    assert.deepEqual(loadPanel(homeKey('/p')), { open: false, tabs: [], active: '', tree: false, term: false });
    assert.equal(isHomeKey(homeKey('/p')), true);
    assert.equal(isHomeKey('task1'), false);
    assert.equal(isHomeKey(undefined), false);
  });

  it('a home key keeps only new, url and terminal tabs and never the tree', () => {
    const k = homeKey('/proj');
    savePanel(k, { open: true, tabs: [{ id: 'changes', kind: 'changes' }, { id: 'f', kind: 'file', path: 'a.ts' }, url('u'), { id: TERMINAL_TAB_ID, kind: 'terminal' }, { id: 'n', kind: 'new' }], active: 'f', tree: true, term: true });
    const st = loadPanel(k);
    assert.deepEqual(st.tabs.map((x) => x.kind), ['url', 'terminal', 'new']);
    assert.equal(st.tree, false);
    assert.equal(st.active, 'u', 'the active tab was dropped: falls back to the first');
    assert.equal(st.open, true);
    assert.equal(st.term, true);
    // 任务的 key 原样留着
    savePanel('t', { open: true, tabs: [{ id: 'changes', kind: 'changes' }, { id: 'f', kind: 'file', path: 'a.ts' }], active: 'f', tree: true });
    assert.deepEqual(loadPanel('t').tabs.map((x) => x.kind), ['changes', 'file']);
    assert.equal(loadPanel('t').tree, true);
  });

  it('dropPanel forgets one key', () => {
    savePanel(homeKey('/a'), home({ open: true, tabs: [url('u')], active: 'u' }));
    savePanel('t', panelDefault());
    dropPanel(homeKey('/a'));
    assert.deepEqual(loadPanel(homeKey('/a')), homeDefault());
    assert.ok(JSON.parse(store.get('aga.panels')!).t);
  });

  it('visibility: a task shows with tabs or the tree, home only with tabs, and nothing in a narrow window', () => {
    assert.deepEqual(visiblePanel({ open: true, tabs: [], tree: true }, true, false), { shown: true, visible: true });
    assert.deepEqual(visiblePanel({ open: true, tabs: [], tree: true }, false, false), { shown: false, visible: false });
    assert.deepEqual(visiblePanel({ open: true, tabs: [url('u')], tree: false }, false, false), { shown: true, visible: true });
    assert.deepEqual(visiblePanel({ open: true, tabs: [url('u')], tree: false }, true, true), { shown: true, visible: false });
    assert.deepEqual(visiblePanel({ open: false, tabs: [url('u')], tree: false }, true, false), { shown: false, visible: false });
  });
});

describe('carrying the new task screen’s panel into the task', () => {
  it('url tabs only: Source control first, then the pages, still open on the page that was showing', () => {
    const st = carryHomePanel(home({ open: true, tabs: [{ id: 'n', kind: 'new' }, url('a'), url('b')], active: 'b' }), { term: false });
    assert.deepEqual(st.tabs.map((x) => x.id), ['changes', 'a', 'b']);
    assert.deepEqual([st.open, st.active, st.tree, st.term], [true, 'b', false, false]);
  });

  it('with an adopted terminal tab', () => {
    const st = carryHomePanel(home({ open: true, tabs: [url('a'), { id: TERMINAL_TAB_ID, kind: 'terminal' }], active: TERMINAL_TAB_ID }), { term: true });
    assert.deepEqual(st.tabs.map((x) => x.kind), ['changes', 'url', 'terminal']);
    assert.equal(st.active, TERMINAL_TAB_ID);
    assert.equal(st.open, true);
  });

  it('terminal not adopted (worktree task, adopt failed): the terminal tab and bottom dock are dropped', () => {
    const st = carryHomePanel(home({ open: true, tabs: [url('a'), { id: TERMINAL_TAB_ID, kind: 'terminal' }], active: TERMINAL_TAB_ID, term: true }), { term: false });
    assert.deepEqual(st.tabs.map((x) => x.kind), ['changes', 'url']);
    assert.equal(st.term, false);
    assert.equal(st.active, 'changes', 'the active tab did not survive');
  });

  it('a bottom terminal that was adopted stays open at the bottom', () => {
    const st = carryHomePanel(home({ term: true }), { term: true });
    assert.equal(st.term, true);
    assert.equal(st.open, false);
    assert.deepEqual(st.tabs.map((x) => x.kind), ['changes']);
  });

  it('nothing to carry gives the task default', () => {
    assert.deepEqual(carryHomePanel(home(), { term: false }), panelDefault());
    assert.deepEqual(carryHomePanel(home({ open: true, tabs: [{ id: 'n', kind: 'new' }], active: 'n' }), { term: true }), panelDefault());
    assert.deepEqual(carryHomePanel(home({ open: true, tabs: [{ id: TERMINAL_TAB_ID, kind: 'terminal' }], active: TERMINAL_TAB_ID, term: true }), { term: false }), panelDefault());
  });

  it('a closed panel stays closed and the active tab falls back to Source control', () => {
    const st = carryHomePanel(home({ open: false, tabs: [{ id: 'n', kind: 'new' }, url('a')], active: 'n' }), { term: false });
    assert.equal(st.open, false);
    assert.equal(st.active, 'changes');
  });
});
