// 导入历史会话在界面里：做完后的提示（web/src/history.ts）、只提示这个窗口发起的导入、文案齐全、入口都接上了
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import type { HistoryAgentResult, HistoryJob, HistoryProjectResult, Task } from '../shared/types.ts';
import { HISTORY_CAP } from '../shared/types.ts';
import { DICTS, makeT } from '../web/src/i18n.ts';
import { historyJobEvent, historyText, newerTask, setHistorySink, watchHistoryJob } from '../web/src/history.ts';

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const ag = (agent: HistoryAgentResult['agent'], x: Partial<HistoryAgentResult> = {}): HistoryAgentResult =>
  ({ agent, found: 0, window: 0, imported: 0, already: 0, ...x });
const proj = (agents: HistoryAgentResult[], x: Partial<HistoryProjectResult> = {}): HistoryProjectResult =>
  ({ path: '/home/u/app', agents, unsupported: [], ...x });
let n = 0;
const job = (results: HistoryProjectResult[], x: Partial<HistoryJob> = {}): HistoryJob =>
  ({ id: `j${n++}`, paths: results.map((r) => r.path), done: results.length, results, finished: true, cap: HISTORY_CAP, ...x });

describe('history result text', () => {
  const en = makeT('en');
  const zh = makeT('zh');

  it('says how many were imported of how many found, per agent, and that only the latest are taken', () => {
    const j = job([proj([ag('cc', { found: 112, window: 30, imported: 30 }), ag('cx', { found: 12, window: 12, imported: 12 }), ag('ag')])]);
    const s = historyText(en, j, ', ');
    assert.equal(s, [
      'Imported 42 past sessions',
      'Claude Code: imported 30 of 112',
      'Codex: imported 12 of 12',
      `Only the latest ${HISTORY_CAP} per agent in each project`,
    ].join('\n'));
    // 没找到的 agent 不列
    assert.doesNotMatch(s, /Antigravity/);
    const z = historyText(zh, j);
    assert.match(z, /已导入 42 个历史会话/);
    assert.match(z, /Claude Code：导入 30 个（共找到 112 个）/);
    assert.match(z, /只导入最近 30 个/);
  });

  it('no cap line when everything fit; singular in English', () => {
    const s = historyText(en, job([proj([ag('cx', { found: 1, window: 1, imported: 1 })])]));
    assert.equal(s, 'Imported 1 past session\nCodex: imported 1 of 1');
  });

  it('a second import says the sessions are already here', () => {
    const s = historyText(en, job([proj([ag('cc', { found: 35, window: 30, imported: 0, already: 30 })])]));
    assert.match(s, /^No new sessions; 30 already imported/);
    assert.match(s, /Claude Code: imported 0 of 35, 30 already here/);
  });

  it('adds up several projects', () => {
    const j = job([
      proj([ag('cc', { found: 3, window: 3, imported: 3 })], { path: '/a' }),
      proj([ag('cc', { found: 2, window: 2, imported: 1, already: 1 }), ag('ag', { found: 4, window: 4, imported: 4 })], { path: '/b' }),
    ]);
    const s = historyText(en, j);
    assert.match(s, /^Imported 8 past sessions/);
    assert.match(s, /Claude Code: imported 4 of 5, 1 already here/);
    assert.match(s, /Antigravity: imported 4 of 4/);
  });

  it('nothing found; sessions that can’t be continued here; unreadable lists; remote projects; other agents', () => {
    assert.equal(historyText(en, job([proj([ag('cc'), ag('cx'), ag('ag')])])), 'No past sessions found');
    const j = job([
      proj([ag('cc', { found: 2, window: 2, imported: 2, elsewhere: 5 }), ag('cx', { reason: 'unreadable' }), ag('ag', { reason: 'no-sqlite' })],
        { unsupported: ['gm', 'cu'] }),
      // 远程项目：每个 agent 都报 env，只说一句
      proj([ag('cc', { reason: 'env' }), ag('cx', { reason: 'env' }), ag('ag', { reason: 'env' })], { path: 'ssh://h/x' }),
      proj([], { path: '/gone', error: 'folder-not-found' }),
    ]);
    const s = historyText(en, j, ', ');
    assert.match(s, /Claude Code: 5 more in another environment or the desktop app/);
    assert.match(s, /Codex: couldn’t read its sessions/);
    assert.match(s, /Antigravity: couldn’t read the session list/);
    assert.equal(s.split('\n').filter((l) => /remote projects/.test(l)).length, 1);
    assert.match(s, /Sessions from Gemini CLI, Cursor CLI can’t be imported yet/);
    assert.match(s, /1 project couldn’t be read/);
    for (const lang of ['zh', 'en'] as const) assert.doesNotMatch(historyText(makeT(lang), j), /\{|hist\./, lang);
  });
});

describe('history result text: lower bounds, deleted sessions, removed projects', () => {
  const en = makeT('en');
  const zh = makeT('zh');

  it('a count cut by the read budget is shown as “n+”', () => {
    const s = historyText(en, job([proj([ag('cc', { found: 30, window: 30, imported: 30, more: true })])]));
    assert.match(s, /Claude Code: imported 30 of 30\+/);
    assert.match(s, /Only the latest 30 per agent/);
    assert.match(historyText(zh, job([proj([ag('cc', { found: 30, window: 30, imported: 30, more: true })])])), /共找到 30\+ 个/);
  });

  it('sessions deleted before are named, not replaced; a project removed during the import is not reported', () => {
    const s = historyText(en, job([proj([ag('cc', { found: 35, window: 30, imported: 0, already: 27, removed: 3 })]), proj([], { path: '/x', error: 'removed' })]));
    assert.match(s, /^No new sessions; 27 already imported/);
    assert.match(s, /Claude Code: 3 you deleted before weren’t imported again/);
    assert.doesNotMatch(s, /couldn’t be read/);
    assert.equal(historyText(en, job([proj([ag('cx', { found: 2, window: 2, removed: 2 })])])).split('\n')[0], 'No new sessions');
    for (const lang of ['zh', 'en'] as const) assert.doesNotMatch(historyText(makeT(lang), job([proj([ag('cc', { found: 3, window: 3, removed: 1, more: true })])])), /\{|hist\./);
  });
});

describe('history jobs started in this window', () => {
  it('only the jobs this window started are reported, once, even when the event comes first', () => {
    const got: string[] = [];
    const off = setHistorySink((j) => got.push(j.id));
    try {
      // 别的窗口发起的：不提示
      historyJobEvent(job([], { id: 'other' }));
      // 这个窗口发起，做完的事件后到
      watchHistoryJob('a');
      historyJobEvent(job([], { id: 'a', finished: false }));
      assert.deepEqual(got, []);
      historyJobEvent(job([], { id: 'a' }));
      historyJobEvent(job([], { id: 'a' }));
      assert.deepEqual(got, ['a']);
      // 事件比接口的返回先到
      historyJobEvent(job([], { id: 'b' }));
      watchHistoryJob('b');
      assert.deepEqual(got, ['a', 'b']);
    } finally { off(); }
  });

  it('a lead line given when the import started comes back with the result, whichever arrives first', () => {
    const got: [string, string | undefined][] = [];
    const off = setHistorySink((j, lead) => got.push([j.id, lead]));
    try {
      watchHistoryJob('late', undefined, 5000, 60, 'Added 3 projects');
      historyJobEvent(job([], { id: 'late' }));
      historyJobEvent(job([], { id: 'early' }));
      watchHistoryJob('early', undefined, 5000, 60, 'Added 1 project');
      watchHistoryJob('none');
      historyJobEvent(job([], { id: 'none' }));
      assert.deepEqual(got, [['late', 'Added 3 projects'], ['early', 'Added 1 project'], ['none', undefined]]);
    } finally { off(); }
  });

  it('asks for the progress when the push is missed', async () => {
    const got: string[] = [];
    const off = setHistorySink((j) => got.push(j.id));
    try {
      let asked = 0;
      watchHistoryJob('c', async (id) => { asked++; return job([], { id, finished: asked >= 2 }); }, 1, 10);
      for (let i = 0; i < 50 && !got.length; i++) await new Promise((r) => setTimeout(r, 5));
      assert.deepEqual(got, ['c']);
      assert.equal(asked, 2);
    } finally { off(); }
  });
});

describe('history jobs: long imports and restarts', () => {
  it('keeps waiting for the push after the polls run out', async () => {
    const got: string[] = [];
    const off = setHistorySink((j) => got.push(j.id));
    try {
      let asked = 0;
      watchHistoryJob('long', async (id) => { asked++; return job([], { id, finished: false }); }, 1, 3);
      for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 5));
      assert.equal(asked, 3);
      historyJobEvent(job([], { id: 'long' }));
      assert.deepEqual(got, ['long']);
    } finally { off(); }
  });

  it('says so when the server no longer knows the job (restarted)', async () => {
    let lost = 0;
    const off = setHistorySink(() => {}, () => { lost++; });
    try {
      watchHistoryJob('gone', async () => { throw new Error('not-found'); }, 1, 10);
      for (let i = 0; i < 50 && !lost; i++) await new Promise((r) => setTimeout(r, 5));
      assert.equal(lost, 1);
      // 网络错误只是再问
      let asked = 0;
      watchHistoryJob('flaky', async (id) => { if (++asked < 3) throw new Error('network'); return job([], { id }); }, 1, 10);
      for (let i = 0; i < 50 && asked < 3; i++) await new Promise((r) => setTimeout(r, 5));
      assert.equal(lost, 1);
    } finally { off(); }
    assert.ok(DICTS.zh['hist.lost'] && DICTS.en['hist.lost']);
  });
});

describe('opening a task', () => {
  const task = (n: number, pending?: boolean) => ({ id: 't', messages: Array.from({ length: n }, (_, i) => ({ id: `m${i}` })), ...(pending != null ? { imported: { pending: pending || undefined } } : {}) }) as unknown as Task;

  it('an older read never replaces a newer pushed task', () => {
    assert.equal(newerTask(task(3, false), task(0, true)), true, 'converted history beats the pending copy');
    assert.equal(newerTask(task(5), task(4)), true);
    assert.equal(newerTask(task(4), task(4)), false);
    assert.equal(newerTask(task(0, true), task(3, false)), false);
  });

  it('shows “opening” instead of the new-task page until the task is read, and does not create a task from it', () => {
    const read = (f: string) => readFileSync(join(root, 'web/src', f), 'utf8');
    assert.match(read('App.tsx'), /opening=\{!!currentId && !task\}/);
    const tv = read('TaskView.tsx');
    assert.match(tv, /if \(opening\) return Promise\.resolve\(null\)/);
    assert.match(tv, /!task && opening[\s\S]{0,200}'hist\.opening'/);
    assert.match(read('api.ts'), /newerTask\(m\[id\], t\)/);
  });
});

describe('history strings and wiring', () => {
  it('every history key exists in both languages with the same placeholders', () => {
    const keys = Object.keys(DICTS.zh).filter((k) => /^(hist\.|import\.withHistory|import\.noHistory|side\.import(?:ing)?History|side\.imported)/.test(k));
    assert.ok(keys.length >= 25, `${keys.length}`);
    for (const k of keys) for (const lang of ['zh', 'en'] as const) assert.ok((DICTS[lang] as Record<string, string>)[k], `${lang} ${k}`);
    // 服务端写进消息、状态里的键
    for (const k of ['hist.from', 'hist.copied', 'hist.earlier', 'hist.missing', 'hist.zstd', 'side.imported', 'hist.reason.env', 'hist.reason.no-sqlite', 'hist.reason.unreadable']) {
      assert.ok(k in DICTS.zh && k in DICTS.en, k);
    }
    const srv = readFileSync(join(root, 'server/history.ts'), 'utf8') + readFileSync(join(root, 'server/orchestrator.ts'), 'utf8');
    for (const m of srv.matchAll(/'((?:hist|side)\.[\w.-]+)'/g)) assert.ok(m[1] in DICTS.zh, m[1]);
    // 一行能放下的短文字
    assert.ok([...DICTS.zh['side.importHistory']].length <= 8);
    assert.ok(DICTS.en['side.importHistory'].length <= 26);
  });

  it('the import dialog, onboarding, sidebar, task view and composer use it', () => {
    const read = (f: string) => readFileSync(join(root, 'web/src', f), 'utf8');
    const imp = read('ImportProjects.tsx');
    assert.match(imp, /api\.importProjects\(paths, history\)/);
    assert.match(imp, /watchHistoryJob\(r\.history\.job/);
    assert.match(imp, /'import\.withHistory'/);
    assert.match(read('Onboarding.tsx'), /importChosen\(t, paths, notify, true\)/);
    const side = read('Sidebar.tsx');
    assert.match(side, /'side\.importHistory'/);
    assert.match(side, /api\.importHistory\(cwd\)/);
    assert.match(side, /historyBusy/);
    assert.match(read('TaskView.tsx'), /imported\?\.pending[\s\S]{0,200}'hist\.loading'/);
    assert.match(read('Messages.tsx'), /m\.hist/);
    assert.match(read('api.ts'), /ev\.type === 'history'/);
    assert.match(read('App.tsx'), /setHistorySink/);
  });
});
