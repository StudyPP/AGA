import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import {
  SETTINGS_ROWS, SETTINGS_TABS, entryLabel, entryTitle, groupBySection, matchSettings, settingsEntries, shortcutRowId, tabLabelKey,
  type SettingsMatchOpts,
} from '../web/src/settingsIndex.ts';
import { SHORTCUTS } from '../web/src/shortcuts.ts';
import { DICTS, makeT } from '../web/src/i18n.ts';
import * as SS from '../web/src/strings/search2.ts';

const zh = makeT('zh');
const en = makeT('en');
const desk: SettingsMatchOpts = { desktop: true };
const web: SettingsMatchOpts = { desktop: false };
const ids = (q: string, o: SettingsMatchOpts = desk) => matchSettings(q, zh, en, o).map((r) => r.entry.id);
const first = (q: string, o: SettingsMatchOpts = desk) => ids(q, o)[0];

describe('matchSettings', () => {
  it('empty or blank query gives nothing', () => {
    assert.deepEqual(ids(''), []);
    assert.deepEqual(ids('   '), []);
  });
  it('finds by title in either language, whatever the UI language', () => {
    assert.equal(first('theme'), 'appearance.style');
    assert.equal(first('主题'), 'appearance.style');
    assert.equal(first('THEME'), 'appearance.style');
    assert.equal(first('亮暗'), 'appearance.theme');
    assert.ok(ids('theme').includes('appearance.theme'));
    assert.equal(first('提示音'), 'notifications.sound');
  });
  it('finds by keywords (synonyms) in both languages', () => {
    assert.ok(ids('dark mode').includes('appearance.theme'));
    assert.ok(ids('深色').includes('appearance.theme'));
    assert.ok(ids('cookies').includes('browser.clear-data'));
    assert.ok(ids('缓存').includes('browser.clear-data'));
    assert.ok(ids('wizard').includes('general.run-setup'));
  });
  it('all terms must match (AND)', () => {
    assert.equal(first('notification sound'), 'notifications.sound');
    assert.deepEqual(ids('theme cookies'), []);
    assert.deepEqual(ids('zzqqxx'), []);
  });
  it('title prefix beats a match only in the hint or section name', () => {
    // “sound” 在标题里的那条排第一；只是分组名里有 Notifications 的排后面
    const r = ids('sou');
    assert.equal(r[0], 'notifications.sound');
    const n = matchSettings('notifications', zh, en, desk);
    assert.ok(n.length > 3, 'section name matches its rows');
    assert.ok(n.every((x) => x.entry.tab === 'notifications' || x.score > 0));
  });
  it('ranks word starts above mid-word hits', () => {
    const r = matchSettings('git', zh, en, desk);
    const top = r[0].entry.id;
    assert.ok(['about.git', 'projects.new-git'].includes(top), top);
  });
  it('hides desktop-only rows outside the desktop app', () => {
    assert.ok(ids('quit').includes('general.confirm-quit'));
    assert.ok(!ids('quit', web).includes('general.confirm-quit'));
    assert.ok(!ids('cookies', web).includes('browser.clear-data'));
    assert.ok(!ids('Dock', web).includes('notifications.badge'));
  });
  it('platform-limited rows only show on their system', () => {
    const entries = [{ id: 'general.only-mac', tab: 'general' as const, title: 'app.style', platform: ['mac' as const] }];
    assert.equal(matchSettings('theme', zh, en, { desktop: true, entries, platform: 'win' }).length, 0);
    assert.equal(matchSettings('theme', zh, en, { desktop: true, entries, platform: 'mac' }).length, 1);
  });
  it('host-limited rows: no WSL row when the server runs on native Linux', () => {
    assert.ok(!ids('wsl', { desktop: true, host: 'linux' }).includes('connections.wsl'));
    assert.ok(!ids('wsl', { desktop: true, host: 'other' }).includes('connections.wsl'));
    assert.ok(ids('wsl', { desktop: true, host: 'windows' }).includes('connections.wsl'));
    // Mac 照旧显示（F5 不在这一阶段改）
    assert.ok(ids('wsl', { desktop: true, host: 'mac' }).includes('connections.wsl'));
    // 不传 host：和以前一样
    assert.deepEqual(ids('wsl', { desktop: true }), ids('wsl', { desktop: true, host: 'windows' }));
    // Linux 桌面上 WSL 发行版那行也不出现
    const lx = ids('wsl', { desktop: true, host: 'linux', platform: 'linux' });
    assert.ok(!lx.includes('terminal.wsl-distro') && !lx.includes('connections.wsl'), lx.join());
  });
  it('finds keyboard shortcut commands by name and maps them to the shortcuts tab', () => {
    const r = matchSettings('new task', zh, en, desk);
    assert.equal(r[0].entry.id, shortcutRowId('task.new'));
    assert.equal(r[0].entry.tab, 'shortcuts');
    assert.equal(first('新建任务'), shortcutRowId('task.new'));
    assert.ok(ids('sidebar').includes(shortcutRowId('nav.sidebar')));
  });
  it('finds generated rows by agent name and role', () => {
    const r = ids('claude');
    assert.ok(r.includes('agents.cc') && r.includes('models.cc'), r.join());
    assert.ok(ids('codex model').includes('models.cx'));
    assert.ok(ids('审查 分工').includes('canvas.roles-review'));
    // 没装的 agent 不出现模型行
    const entries = settingsEntries({ added: ['cc', 'cx'], installed: ['cc'] });
    const r2 = matchSettings('codex', zh, en, { desktop: true, entries }).map((x) => x.entry.id);
    assert.ok(r2.includes('agents.cx') && !r2.includes('models.cx') && !r2.includes('canvas.common-cx'), r2.join());
  });
  it('limit caps the results', () => {
    assert.equal(matchSettings('a', zh, en, { desktop: true, limit: 4 }).length, 4);
  });
  it('ignores {placeholders} in hints', () => {
    // app.zoomHint 里有 {key}；搜 key 不该因为占位符命中
    assert.ok(!ids('{key}').includes('appearance.zoom'));
  });
});

describe('settings search: grouping and labels', () => {
  it('groupBySection keeps sections together, ordered by their best hit', () => {
    const rs = matchSettings('review', zh, en, desk);
    const g = groupBySection(rs);
    assert.equal(g.length, rs.length);
    assert.equal(g[0].entry.tab, rs[0].entry.tab);
    const tabs = g.map((r) => r.entry.tab);
    // 同一分组的连在一起
    const seen = new Set<string>();
    for (let i = 0; i < tabs.length; i++) {
      if (i && tabs[i] !== tabs[i - 1]) assert.ok(!seen.has(tabs[i]), `section ${tabs[i]} split`);
      seen.add(tabs[i]);
    }
  });
  it('labels read "Section › Setting"', () => {
    const sound = SETTINGS_ROWS.find((r) => r.id === 'notifications.sound')!;
    assert.equal(entryLabel(sound, en), 'Notifications › Sound');
    const badge = SETTINGS_ROWS.find((r) => r.id === 'notifications.badge')!;
    assert.equal(entryTitle(badge, en, true), en('set2.badgeMac'));
    assert.equal(entryTitle(badge, en, false), en('set2.badge'));
    assert.equal(entryTitle(badge, en, false, true), en('set2.badgeLinux'));
    assert.equal(entryTitle(badge, en, true, true), en('set2.badgeMac'));
    assert.equal(entryLabel(badge, en, false, true), `${en('set2.tab.notifications')} › ${en('set2.badgeLinux')}`);
    // Linux 的标题也能搜到
    assert.ok(ids('程序坞').includes('notifications.badge'));
    const role = settingsEntries().find((r) => r.id === 'canvas.roles-plan')!;
    assert.equal(entryTitle(role, en), `${en('roles.title')} · ${en('step.plan')}`);
    const agent = settingsEntries().find((r) => r.id === 'agents.cc')!;
    assert.equal(entryTitle(agent, en), 'Claude Code');
  });
  it('every title, hint and tab key exists in both languages', () => {
    const missing: string[] = [];
    for (const e of settingsEntries()) {
      for (const k of [e.title, e.hint, e.titleMac, e.group]) if (k && !(k in DICTS.zh && k in DICTS.en)) missing.push(`${e.id}: ${k}`);
    }
    for (const tab of SETTINGS_TABS) if (!(tabLabelKey(tab) in DICTS.zh)) missing.push(tab);
    assert.deepEqual(missing, []);
  });
  it('search strings: same keys in zh and en, all ssearch.*', () => {
    assert.deepEqual(Object.keys(SS.en).sort(), Object.keys(SS.zh).sort());
    for (const k of Object.keys(SS.zh)) assert.ok(k.startsWith('ssearch.'), k);
  });
});

describe('settings index matches the source', () => {
  const dir = fileURLToPath(new URL('../web/src/', import.meta.url));
  const src = readdirSync(dir).filter((f) => f.endsWith('.tsx')).map((f) => readFileSync(join(dir, f), 'utf8')).join('\n');
  // 按列表生成 id 的函数，以及它们在源码里的调用
  const GENERATORS: [RegExp, string][] = [
    [/^agents\.(cc|cx|ag)$/, 'agentRowId('],
    [/^models\./, 'modelRowId('],
    [/^canvas\.common-/, 'canvasModelsRowId('],
    [/^canvas\.roles-/, 'canvasRoleRowId('],
    [/^permissions\.(ask|auto|full)$/, '`permissions.${p.id}`'],
  ];
  const shortcutIds = new Set(SHORTCUTS.map((c) => shortcutRowId(c.id)));

  it('every indexed id is rendered somewhere in web/src', () => {
    const missing: string[] = [];
    for (const e of settingsEntries()) {
      if (src.includes(`"${e.id}"`)) continue;
      if (shortcutIds.has(e.id)) { if (!src.includes('data-setting-id={shortcutRowId(')) missing.push(e.id); continue; }
      const gen = GENERATORS.find(([re]) => re.test(e.id));
      if (!gen || !src.includes(gen[1])) missing.push(e.id);
    }
    assert.deepEqual(missing, []);
  });
  it('every data-setting-id in the source is indexed', () => {
    const known = new Set(settingsEntries().map((e) => e.id));
    const literal = [...src.matchAll(/data-setting-id="([^"$]+)"/g), ...src.matchAll(/<Row\s+id="([^"]+)"/g)].map((m) => m[1]);
    assert.ok(literal.length > 30, `found ${literal.length}`);
    assert.deepEqual(literal.filter((id) => !known.has(id)), []);
    // 用表达式生成的：只能是已知的生成函数
    const exprs = [...src.matchAll(/data-setting-id=\{(.*?)\}(?=\s|>)/g)].map((m) => m[1].trim());
    assert.ok(exprs.length >= 6, exprs.join());
    const allowed = /^(agentRowId|modelRowId|canvasModelsRowId|canvasRoleRowId|shortcutRowId)\(|^`permissions\.\$\{p\.id\}`$|^id$/;
    assert.deepEqual(exprs.filter((x) => !allowed.test(x)), []);
  });
});
