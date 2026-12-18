import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { hostNotify, notifyEnabled, notifyKind, notifyOnOf, notifySoundOf, notifyWhenOf, shouldNotify } from '../web/src/notify.ts';
import { isLocalAddress, linkOpensInPanel } from '../web/src/links.ts';
import { wantsReduced } from '../web/src/motion.ts';
import { EMBED_HIDDEN_TABS, SETTINGS_GROUPS, SETTINGS_ROWS, SETTINGS_TABS, agentRows, embedTabs, entryHint, entryTitle, entryVisible, hiddenWhenEmbedded, isSettingsTab, matchSettings, settingsEntries, shortcutRowId, tabLabelKey } from '../web/src/settingsIndex.ts';
import { DICTS, makeT } from '../web/src/i18n.ts';
import { SHORTCUTS, findConflict, shortcutInEmbed } from '../web/src/shortcuts.ts';

const bg = { hidden: true, focused: false, viewing: false };
const front = { hidden: false, focused: true, viewing: false };
const frontViewing = { hidden: false, focused: true, viewing: true };

describe('notify: which event', () => {
  it('finished runs are done or failed', () => {
    assert.equal(notifyKind({ running: true, statusKey: 'side.running' }, { running: false, statusKey: 'side.done' }), 'done');
    assert.equal(notifyKind({ running: true }, { running: false, statusKey: 'side.passed' }), 'done');
    assert.equal(notifyKind({ running: true }, { running: false, statusKey: 'side.reviewItems' }), 'done');
    assert.equal(notifyKind({ running: true }, { running: false, statusKey: 'side.error' }), 'failed');
  });
  it('a new question wins over finishing', () => {
    assert.equal(notifyKind({ running: true }, { running: false, statusKey: 'side.question' }), 'question');
    assert.equal(notifyKind({ running: false, statusKey: 'side.done' }, { running: false, statusKey: 'side.question' }), 'question');
    // 一直在等回答：不再通知
    assert.equal(notifyKind({ running: false, statusKey: 'side.question' }, { running: false, statusKey: 'side.question' }), null);
  });
  it('nothing for new tasks, still running or idle', () => {
    assert.equal(notifyKind(undefined, { running: false, statusKey: 'side.done' }), null);
    assert.equal(notifyKind({ running: true }, { running: true, statusKey: 'side.running' }), null);
    assert.equal(notifyKind({ running: false, statusKey: 'side.done' }, { running: false, statusKey: 'side.error' }), null);
  });
});

describe('notify: shouldNotify', () => {
  it('master switch off = never', () => {
    assert.equal(shouldNotify({ notify: false }, 'done', bg), false);
    assert.equal(shouldNotify({}, 'failed', bg), false);
  });
  it('defaults: all events, only in background', () => {
    for (const k of ['done', 'question', 'failed'] as const) {
      assert.equal(shouldNotify({ notify: true }, k, bg), true, k);
      assert.equal(shouldNotify({ notify: true }, k, front), false, k);
    }
    // 窗口没被遮住但不在前台，也算后台
    assert.equal(shouldNotify({ notify: true }, 'done', { hidden: false, focused: false, viewing: true }), true);
  });
  it('respects notifyOn (partial = rest on)', () => {
    const s = { notify: true, notifyOn: { done: false, question: true, failed: true } };
    assert.equal(shouldNotify(s, 'done', bg), false);
    assert.equal(shouldNotify(s, 'question', bg), true);
    assert.deepEqual(notifyOnOf({ notifyOn: { failed: false } as any }), { done: true, question: true, failed: false });
  });
  it('always: in front too, except the task being viewed', () => {
    const s = { notify: true, notifyWhen: 'always' as const };
    assert.equal(shouldNotify(s, 'done', bg), true);
    assert.equal(shouldNotify(s, 'done', front), true);
    assert.equal(shouldNotify(s, 'done', frontViewing), false);
    // 在看这个任务但窗口在后台：照发
    assert.equal(shouldNotify(s, 'done', { hidden: true, focused: false, viewing: true }), true);
  });
  it('unknown values fall back to defaults', () => {
    assert.equal(notifyWhenOf({ notifyWhen: 'x' as any }), 'background');
    assert.equal(notifySoundOf({}), 'off');
    assert.equal(notifySoundOf({ notifySound: 'chime' }), 'chime');
    assert.equal(notifySoundOf({ notifySound: 'loud' as any }), 'off');
  });
});

describe('links: local addresses', () => {
  it('local and private hosts', () => {
    for (const u of ['http://localhost:5173/', 'http://LOCALHOST', 'http://127.0.0.1:8080', 'http://127.4.5.6', 'http://0.0.0.0:3000', 'http://[::1]:3000/x',
      'http://app.localhost', 'http://printer.local', 'https://my-mac.local:8443', 'http://10.0.0.5', 'http://172.16.1.1', 'http://172.31.255.255', 'http://192.168.1.20:8000']) {
      assert.ok(isLocalAddress(u), u);
    }
  });
  it('public hosts and other schemes', () => {
    for (const u of ['https://example.com', 'http://172.15.0.1', 'http://172.32.0.1', 'http://192.169.0.1', 'http://11.0.0.1', 'http://localhost.example.com',
      'http://local', 'http://example.localdomain', 'ftp://localhost/', 'file:///etc/hosts', 'javascript:alert(1)', 'not a url', 'http://999.168.1.1']) {
      assert.ok(!isLocalAddress(u), u);
    }
  });
  it('linkOpensInPanel follows the setting and Ctrl/Cmd inverts', () => {
    const local = 'http://localhost:5173';
    const pub = 'https://example.com';
    assert.equal(linkOpensInPanel(local, undefined), true);
    assert.equal(linkOpensInPanel(pub, undefined), false);
    assert.equal(linkOpensInPanel(local, 'local-panel', true), false);
    assert.equal(linkOpensInPanel(pub, 'local-panel', true), true);
    assert.equal(linkOpensInPanel(pub, 'panel'), true);
    assert.equal(linkOpensInPanel(pub, 'panel', true), false);
    assert.equal(linkOpensInPanel(local, 'system'), false);
    assert.equal(linkOpensInPanel(local, 'system', true), true);
    // 不是 http(s) 的永远不进面板
    assert.equal(linkOpensInPanel('mailto:a@b.c', 'panel'), false);
    assert.equal(linkOpensInPanel('file:///x', 'system', true), false);
  });
});

describe('reduce motion', () => {
  it('system follows the OS; on / off override', () => {
    assert.equal(wantsReduced(undefined, true), true);
    assert.equal(wantsReduced('system', false), false);
    assert.equal(wantsReduced('on', false), true);
    assert.equal(wantsReduced('off', true), false);
  });
});

describe('settings index', () => {
  const all = [...SETTINGS_ROWS, ...agentRows()];
  it('ids are unique, kebab-case and start with their tab', () => {
    const ids = all.map((r) => r.id);
    assert.equal(new Set(ids).size, ids.length);
    for (const r of all) {
      assert.match(r.id, /^[a-z]+(\.[a-z0-9-]+)+$/, r.id);
      assert.ok(r.id.startsWith(`${r.tab}.`), r.id);
    }
    assert.equal(shortcutRowId('task.new'), 'shortcuts.task-new');
  });
  it('four nav groups cover every tab once', () => {
    assert.equal(SETTINGS_GROUPS.length, 4);
    assert.equal(new Set(SETTINGS_TABS).size, SETTINGS_TABS.length);
    assert.deepEqual([...SETTINGS_TABS].sort(), ['about', 'agents', 'appearance', 'browser', 'canvas', 'connections', 'general', 'git', 'models', 'notifications', 'permissions', 'projects', 'shortcuts', 'terminal', 'workflow']);
    assert.equal(SETTINGS_GROUPS[3][1].id, 'git');
    assert.ok(isSettingsTab('browser') && !isSettingsTab('flow') && !isSettingsTab(null));
  });
  it('title / hint / tab label keys exist in both languages', () => {
    const missing: string[] = [];
    for (const r of all) for (const k of [r.title, r.hint]) if (k && !(k in DICTS.zh && k in DICTS.en)) missing.push(`${r.id}: ${k}`);
    for (const tab of SETTINGS_TABS) if (!(tabLabelKey(tab) in DICTS.en)) missing.push(`tab ${tab}`);
    assert.deepEqual(missing, []);
  });
  it('every fixed id is rendered by a settings component', () => {
    const dir = fileURLToPath(new URL('../web/src/', import.meta.url));
    const src = readdirSync(dir).filter((f) => /^Settings.*\.tsx$/.test(f)).map((f) => readFileSync(join(dir, f), 'utf8')).join('\n');
    // 权限三行由 `permissions.${p.id}` 生成
    const dynamic = new Set(['permissions.ask', 'permissions.auto', 'permissions.full']);
    const missing = SETTINGS_ROWS.filter((r) => !dynamic.has(r.id) && !src.includes(`"${r.id}"`)).map((r) => r.id);
    assert.deepEqual(missing, []);
    assert.ok(src.includes('`permissions.${p.id}`'));
  });
});

// 嵌在 VS Code 里：通知由插件用 VS Code 的通知弹，设置页只留用得上的
describe('embedded in VS Code: notifications', () => {
  it('is on until switched off; the desktop app stays off until switched on', () => {
    assert.equal(notifyEnabled({}, true), true);
    assert.equal(notifyEnabled({}, false), false);
    assert.equal(notifyEnabled({ notifyHost: false }, true), false);
    assert.equal(notifyEnabled({ notify: true }, false), true);
    // 两边各记各的：在 VS Code 里关掉再打开，桌面版的系统通知不跟着变，反过来也一样
    assert.equal(notifyEnabled({ notifyHost: true }, false), false);
    assert.equal(notifyEnabled({ notifyHost: false, notify: true }, false), true);
    assert.equal(notifyEnabled({ notify: false }, true), true);
  });
  it('reports the event with "not when in front" for background mode, or when viewing the task', () => {
    assert.deepEqual(hostNotify({}, 'done', false), { unlessFront: true });
    assert.deepEqual(hostNotify({ notifyWhen: 'always' }, 'done', false), { unlessFront: false });
    assert.deepEqual(hostNotify({ notifyWhen: 'always' }, 'done', true), { unlessFront: true });
    assert.deepEqual(hostNotify({ notifyWhen: 'background' }, 'failed', true), { unlessFront: true });
  });
  it('reports nothing when off or when that event is unticked', () => {
    assert.equal(hostNotify({ notifyHost: false }, 'done', false), null);
    assert.equal(hostNotify({ notifyOn: { done: false, question: true, failed: true } }, 'done', false), null);
    assert.deepEqual(hostNotify({ notifyOn: { done: false, question: true, failed: true } }, 'question', false), { unlessFront: true });
  });
  it('agrees with shouldNotify when "front" means window focused and AGA view visible', () => {
    for (const notifyWhen of ['background', 'always'] as const) for (const viewing of [true, false]) for (const isFront of [true, false]) {
      const s = { notify: true, notifyHost: true, notifyWhen };
      const how = hostNotify(s, 'done', viewing)!;
      const shown = !(how.unlessFront && isFront);
      assert.equal(shown, shouldNotify(s, 'done', { hidden: !isFront, focused: isFront, viewing }), `${notifyWhen} viewing=${viewing} front=${isFront}`);
    }
  });
});

describe('embedded in VS Code: settings page', () => {
  const win = { platform: 'win' as const, host: 'wsl' as const };
  it('drops the groups VS Code already covers', () => {
    const tabs = embedTabs(win);
    for (const t of EMBED_HIDDEN_TABS) assert.ok(!tabs.includes(t), t);
    assert.deepEqual(tabs, SETTINGS_TABS.filter((t) => !['git', 'browser', 'terminal'].includes(t)));
    assert.ok(tabs.includes('shortcuts') && tabs.includes('notifications') && tabs.includes('connections'));
  });
  it('drops a group whose rows are all gone (Connections on a native Linux host)', () => {
    assert.ok(!embedTabs({ platform: 'linux', host: 'linux' }).includes('connections'));
    assert.ok(embedTabs({ platform: 'mac', host: 'mac' }).includes('connections'));
  });
  it('hides rows with nothing to act on, and shows the VS Code rows only there', () => {
    const vis = (id: string, embedded: boolean) => entryVisible(SETTINGS_ROWS.find((e) => e.id === id)!, { desktop: false, embedded, ...win });
    for (const id of ['appearance.zoom', 'appearance.theme', 'appearance.side-tasks', 'notifications.sound', 'workflow.design-first', 'projects.new-dir', 'connections.ssh', 'general.office-edit']) {
      assert.equal(vis(id, true), false, id);
      assert.equal(vis(id, false), true, id);
      assert.ok(hiddenWhenEmbedded(id), id);
    }
    for (const id of ['general.vscode', 'general.vscode-keys']) {
      assert.equal(vis(id, true), true, id);
      assert.equal(vis(id, false), false, id);
    }
    for (const id of ['general.lang', 'general.data', 'notifications.enabled', 'notifications.test', 'workflow.reviewer', 'permissions.ask', 'about.version']) {
      assert.equal(vis(id, true), true, id);
      assert.ok(!hiddenWhenEmbedded(id), id);
    }
  });
  it('keeps only the shortcuts that still fire inside the AGA view', () => {
    const left = settingsEntries().filter((e) => e.tab === 'shortcuts' && entryVisible(e, { desktop: false, embedded: true, ...win })).map((e) => e.id);
    assert.deepEqual(left, ['shortcuts.search', ...['task.new', 'task.pin', 'task.stop', 'composer.model', 'nav.flows', 'flow.prev-step', 'flow.next-step'].map(shortcutRowId)]);
    for (const id of ['nav.sidebar', 'panel.terminal', 'git.commit', 'app.settings', 'view.zoom-in']) assert.ok(!shortcutInEmbed(id), id);
    // “打开文件夹”在那里不占键（Ctrl+O 留给 VS Code），所以也不列
    assert.ok(!shortcutInEmbed('app.open-folder'));
    // 冲突照旧在全部命令里查（设置和桌面版共用，不能存下和没列出来的命令重复的键）
    assert.equal(findConflict('Mod+B', 'task.new', {}, false)?.id, 'nav.sidebar');
    assert.equal(SHORTCUTS.filter((c) => shortcutInEmbed(c.id)).length, 7);
  });
  it('search shows the VS Code wording for rows that mean something else there', () => {
    const find = (q: string, embedded: boolean) => matchSettings(q, makeT('zh'), makeT('en'), { desktop: false, embedded, ...win });
    const en = makeT('en');
    const row = find('notifications', true).find((m) => m.entry.id === 'notifications.enabled')!.entry;
    assert.equal(entryTitle(row, en, false, false, true), 'Notifications');
    assert.equal(entryTitle(row, en), 'Desktop notifications');
    assert.match(en(entryHint(row, true)!), /VS Code notification/);
    assert.equal(entryHint(row), 'set2.notifyHint');
    // 那套说法只在嵌入时参与搜索：桌面版里搜 “VS Code” 找不到通知这几行
    assert.ok(find('VS Code', true).some((m) => m.entry.id === 'notifications.enabled'));
    assert.ok(!find('VS Code', false).some((m) => m.entry.tab === 'notifications'));
    const missing: string[] = [];
    for (const e of SETTINGS_ROWS) for (const k of [e.embedTitle, e.embedHint]) if (k && !(k in DICTS.zh && k in DICTS.en)) missing.push(`${e.id}: ${k}`);
    assert.deepEqual(missing, []);
  });
  it('no git, browser or terminal row is searchable when embedded', () => {
    const all = settingsEntries();
    const left = all.filter((e) => entryVisible(e, { desktop: false, embedded: true, ...win }));
    assert.ok(left.length > 20);
    assert.ok(!left.some((e) => EMBED_HIDDEN_TABS.includes(e.tab)));
    // 桌面版 / 浏览器里一行都没少（除了只在 VS Code 里有的那几行）
    const normal = all.filter((e) => entryVisible(e, { desktop: true, ...win }));
    assert.deepEqual(all.filter((e) => !normal.includes(e)).map((e) => e.id), ['general.vscode', 'general.vscode-keys', 'appearance.task-menu-agent-icons']);
    // 任务菜单里的 agent 图标：VS Code 里能搜到（侧栏那一行在 VS Code 里没有）
    assert.ok(left.some((e) => e.id === 'appearance.task-menu-agent-icons'));
    assert.ok(!left.some((e) => e.id === 'appearance.side-agent-icons'));
  });
});
