import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { notifyKind, notifyOnOf, notifySoundOf, notifyWhenOf, shouldNotify } from '../web/src/notify.ts';
import { isLocalAddress, linkOpensInPanel } from '../web/src/links.ts';
import { wantsReduced } from '../web/src/motion.ts';
import { SETTINGS_GROUPS, SETTINGS_ROWS, SETTINGS_TABS, agentRows, isSettingsTab, shortcutRowId, tabLabelKey } from '../web/src/settingsIndex.ts';
import { DICTS } from '../web/src/i18n.ts';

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
