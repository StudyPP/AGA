import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ShellOption } from '../shared/types.ts';
import { TERMINAL_FONT_SIZE, TERMINAL_SCROLLBACK } from '../shared/types.ts';
import { SCROLLBACK_STEPS, badFontFamily, shellChoices, stepFontSize } from '../web/src/terminalSettings.ts';
import { SETTINGS_ROWS, matchSettings, tabLabelKey } from '../web/src/settingsIndex.ts';
import { DICTS, makeT } from '../web/src/i18n.ts';

const zh = makeT('zh');
const en = makeT('en');
const ids = (q: string, platform?: 'mac' | 'win' | 'linux') => matchSettings(q, zh, en, { desktop: true, platform }).map((r) => r.entry.id);

const WIN: ShellOption[] = [
  { kind: 'default', label: 'pwsh', path: 'C:\\pwsh.exe', available: true },
  { kind: 'pwsh', label: 'PowerShell 7', path: 'C:\\pwsh.exe', available: true },
  { kind: 'powershell', label: 'Windows PowerShell', available: true },
  { kind: 'cmd', label: 'Command Prompt', available: true },
  { kind: 'gitbash', label: 'Git Bash', available: false },
  { kind: 'wsl', label: 'WSL', available: true },
];

describe('terminal settings: shell choices', () => {
  it('lists server shells, marks missing ones, and ends with custom', () => {
    const c = shellChoices(WIN, 'default');
    assert.deepEqual(c.map((x) => x.kind), ['default', 'pwsh', 'powershell', 'cmd', 'gitbash', 'wsl', 'custom']);
    assert.equal(c.find((x) => x.kind === 'gitbash')!.missing, true);
    assert.equal(c.find((x) => x.kind === 'pwsh')!.missing, false);
  });
  it('mac/linux: default and custom only', () => {
    const c = shellChoices([{ kind: 'default', label: 'zsh', path: '/bin/zsh', available: true }], 'custom');
    assert.deepEqual(c.map((x) => x.kind), ['default', 'custom']);
  });
  it('keeps a saved shell this machine does not have, marked missing, before custom', () => {
    const c = shellChoices([{ kind: 'default', label: 'bash', available: true }], 'pwsh');
    assert.deepEqual(c.map((x) => x.kind), ['default', 'pwsh', 'custom']);
    assert.equal(c[1].missing, true);
  });
  it('still offers default and custom before the list arrives', () => {
    assert.deepEqual(shellChoices(null, 'default').map((x) => x.kind), ['default', 'custom']);
  });
});

describe('terminal settings: font and scrollback', () => {
  it('font family: same rule as the server', () => {
    assert.equal(badFontFamily(''), false);
    assert.equal(badFontFamily('JetBrains Mono, "Sarasa Mono SC"'), false);
    for (const bad of ['a;b', 'x{', '}', '<script>', 'a\nb', 'x'.repeat(201)]) assert.equal(badFontFamily(bad), true, bad);
  });
  it('font size steps stay in range', () => {
    assert.equal(stepFontSize(undefined, 1), TERMINAL_FONT_SIZE.def + 1);
    assert.equal(stepFontSize(TERMINAL_FONT_SIZE.max, 1), TERMINAL_FONT_SIZE.max);
    assert.equal(stepFontSize(TERMINAL_FONT_SIZE.min, -1), TERMINAL_FONT_SIZE.min);
  });
  it('scrollback steps are inside the server range and include the default', () => {
    for (const n of SCROLLBACK_STEPS) assert.ok(n >= TERMINAL_SCROLLBACK.min && n <= TERMINAL_SCROLLBACK.max, String(n));
    assert.ok((SCROLLBACK_STEPS as readonly number[]).includes(TERMINAL_SCROLLBACK.def));
  });
});

describe('terminal settings: search index', () => {
  it('has the terminal tab with labels in both languages', () => {
    assert.equal(tabLabelKey('terminal'), 'set2.tab.terminal');
    assert.equal(en('set2.tab.terminal'), 'Terminal');
    assert.equal(zh('set2.tab.terminal'), '终端');
  });
  it('every set2.term key exists in both languages', () => {
    const zk = Object.keys(DICTS.zh).filter((k) => k.startsWith('set2.term.')).sort();
    const ek = Object.keys(DICTS.en).filter((k) => k.startsWith('set2.term.')).sort();
    assert.ok(zk.length > 10);
    assert.deepEqual(zk, ek);
  });
  it('finds terminal rows by shell names and words in either language', () => {
    assert.equal(ids('pwsh')[0], 'terminal.shell');
    assert.ok(ids('git bash').includes('terminal.shell'));
    assert.ok(ids('scrollback').includes('terminal.scrollback'));
    assert.ok(ids('回滚').includes('terminal.scrollback'));
    assert.ok(ids('光标').includes('terminal.cursor'));
    assert.ok(ids('终端 字体').includes('terminal.font'));
    assert.ok(ids('terminal font size').includes('terminal.font-size'));
  });
  it('the WSL distro row only shows on Windows', () => {
    assert.ok(ids('distro', 'win').includes('terminal.wsl-distro'));
    assert.ok(!ids('distro', 'mac').includes('terminal.wsl-distro'));
    assert.ok(!ids('distro', 'linux').includes('terminal.wsl-distro'));
  });
  it('terminal rows sit together after the browser rows', () => {
    const order = SETTINGS_ROWS.map((r) => r.tab);
    const first = order.indexOf('terminal');
    const last = order.lastIndexOf('terminal');
    assert.ok(first > order.lastIndexOf('browser'));
    assert.ok(order.slice(first, last + 1).every((x) => x === 'terminal'));
  });
});
