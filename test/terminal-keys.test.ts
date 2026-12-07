import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { commandOf, eventToCombo, matchCommands, type KeyLike } from '../web/src/shortcuts.ts';
import {
  FLOW_HIGH, FLOW_LOW, backoffMs, chunkBytes, estimateDims, flowSignal, terminalKeyAction, termLinkOk, validDims,
} from '../web/src/terminalKeys.ts';
import { ANSI_KEYS, fontStack, themeFromCss } from '../web/src/terminalTheme.ts';

const ev = (key: string, code: string, mods: Partial<Pick<KeyLike, 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'>> = {}): KeyLike =>
  ({ key, code, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...mods });

/** 和 terminals.ts 里一样：按键 → 组合键 → 命令 → 归谁 */
function action(e: KeyLike, isMac: boolean, hasSelection = false) {
  const combo = eventToCombo(e, isMac);
  const matched = combo ? matchCommands(combo, undefined, isMac).map((x) => x.cmd) : [];
  return terminalKeyAction(e, { isMac, hasSelection, combo, matched });
}

describe('terminal key policy (Windows / Linux)', () => {
  const win = false;
  it('Ctrl+C copies only with a selection, otherwise interrupts', () => {
    assert.equal(action(ev('c', 'KeyC', { ctrlKey: true }), win, true), 'copy');
    assert.equal(action(ev('c', 'KeyC', { ctrlKey: true }), win, false), 'xterm');
  });
  it('Ctrl+Shift+C copies', () => {
    assert.equal(action(ev('C', 'KeyC', { ctrlKey: true, shiftKey: true }), win, true), 'copy');
    assert.equal(action(ev('C', 'KeyC', { ctrlKey: true, shiftKey: true }), win, false), 'copy');
  });
  it('Ctrl+V, Ctrl+Shift+V and Shift+Insert use the native paste event', () => {
    assert.equal(action(ev('v', 'KeyV', { ctrlKey: true }), win), 'paste-native');
    assert.equal(action(ev('V', 'KeyV', { ctrlKey: true, shiftKey: true }), win), 'paste-native');
    assert.equal(action(ev('Insert', 'Insert', { shiftKey: true }), win), 'paste-native');
  });
  it('Ctrl+` and Ctrl+Shift+` go to the app', () => {
    assert.equal(action(ev('`', 'Backquote', { ctrlKey: true }), win), 'bypass');
    assert.equal(action(ev('~', 'Backquote', { ctrlKey: true, shiftKey: true }), win), 'bypass');
  });
  it('plain Ctrl+letter stays with the shell', () => {
    // Ctrl+B 是 nav.sidebar，Ctrl+J 是 panel.toggle，Ctrl+N 是 task.new：在终端里都给 shell
    assert.equal(action(ev('b', 'KeyB', { ctrlKey: true }), win), 'xterm');
    assert.equal(action(ev('j', 'KeyJ', { ctrlKey: true }), win), 'xterm');
    assert.equal(action(ev('n', 'KeyN', { ctrlKey: true }), win), 'xterm');
    assert.equal(action(ev('r', 'KeyR', { ctrlKey: true }), win), 'xterm');
    assert.equal(action(ev('a', 'KeyA'), win), 'xterm');
  });
  it('Ctrl+Shift commands go to the app', () => {
    assert.equal(action(ev('M', 'KeyM', { ctrlKey: true, shiftKey: true }), win), 'bypass');
    assert.equal(action(ev('G', 'KeyG', { ctrlKey: true, shiftKey: true }), win), 'bypass');
    // 没分配给命令的 Ctrl+Shift 组合照样给 shell
    assert.equal(action(ev('Q', 'KeyQ', { ctrlKey: true, shiftKey: true }), win), 'xterm');
  });
  it('zoom keys go to the app', () => {
    assert.equal(action(ev('=', 'Equal', { ctrlKey: true }), win), 'bypass');
    assert.equal(action(ev('-', 'Minus', { ctrlKey: true }), win), 'bypass');
    assert.equal(action(ev('0', 'Digit0', { ctrlKey: true }), win), 'bypass');
  });
});

describe('terminal key policy (Mac)', () => {
  const mac = true;
  it('⌘ commands go to the app', () => {
    assert.equal(action(ev('b', 'KeyB', { metaKey: true }), mac), 'bypass');
    assert.equal(action(ev('j', 'KeyJ', { metaKey: true }), mac), 'bypass');
    assert.equal(action(ev(',', 'Comma', { metaKey: true }), mac), 'bypass');
  });
  it('⌘C / ⌘V go through the Edit menu, ⌃C is an interrupt', () => {
    assert.equal(action(ev('c', 'KeyC', { metaKey: true }), mac, true), 'xterm');
    assert.equal(action(ev('v', 'KeyV', { metaKey: true }), mac), 'xterm');
    assert.equal(action(ev('c', 'KeyC', { ctrlKey: true }), mac, true), 'xterm');
  });
  it('⌃` toggles the terminal, other ⌃ keys stay with the shell', () => {
    assert.equal(action(ev('`', 'Backquote', { ctrlKey: true }), mac), 'bypass');
    assert.equal(action(ev('b', 'KeyB', { ctrlKey: true }), mac), 'xterm');
    // ⌃⇧M（模型选择）不是 ⌘ 组合：留给 shell
    assert.equal(action(ev('M', 'KeyM', { ctrlKey: true, shiftKey: true }), mac), 'xterm');
  });
  it('zoom keys go to the app', () => {
    assert.equal(action(ev('=', 'Equal', { metaKey: true }), mac), 'bypass');
    assert.equal(action(ev('0', 'Digit0', { metaKey: true }), mac), 'bypass');
  });
});

describe('terminal shortcuts', () => {
  it('are flagged for the terminal and do not clash', () => {
    assert.deepEqual(commandOf('panel.terminal')!.defaults, ['Ctrl+`']);
    assert.deepEqual(commandOf('terminal.new')!.defaults, ['Ctrl+Shift+`']);
    assert.equal(commandOf('panel.terminal')!.inTerminal, true);
    assert.equal(commandOf('terminal.new')!.inTerminal, true);
    for (const mac of [true, false]) {
      assert.deepEqual(matchCommands('Ctrl+`', undefined, mac).map((x) => x.cmd.id), ['panel.terminal']);
      assert.deepEqual(matchCommands('Ctrl+Shift+`', undefined, mac).map((x) => x.cmd.id), ['terminal.new']);
    }
  });
  it('unrecognised keys stay with xterm', () => {
    assert.equal(terminalKeyAction(ev('Unidentified', ''), { isMac: false, hasSelection: false, combo: null, matched: [] }), 'xterm');
  });
});

describe('terminal helpers', () => {
  it('chunks input at 64 KB', () => {
    assert.equal(chunkBytes(new Uint8Array(10)).length, 1);
    const parts = chunkBytes(new Uint8Array(150 * 1024));
    assert.deepEqual(parts.map((p) => p.length), [65536, 65536, 22528]);
  });
  it('never cuts a UTF-8 character in half', () => {
    const text = 'a' + '中文😀'.repeat(20000);
    const bytes = new TextEncoder().encode(text);
    const parts = chunkBytes(bytes, 1000);
    assert.ok(parts.length > 1 && parts.every((p) => p.length <= 1000 && p.length > 0));
    const dec = parts.map((p) => new TextDecoder('utf-8', { fatal: true }).decode(p));
    assert.equal(dec.join(''), text);
  });
  it('backs off 0.5 → 10 s', () => {
    assert.deepEqual([0, 1, 2, 3, 4, 5, 9].map(backoffMs), [500, 1000, 2000, 4000, 8000, 10000, 10000]);
  });
  it('flow control has hysteresis', () => {
    assert.equal(flowSignal(FLOW_HIGH + 1, false), 'pause');
    assert.equal(flowSignal(FLOW_HIGH + 1, true), null);
    assert.equal(flowSignal(FLOW_LOW + 1, true), null);
    assert.equal(flowSignal(FLOW_LOW - 1, true), 'resume');
    assert.equal(flowSignal(0, false), null);
  });
  it('validates and estimates sizes', () => {
    assert.equal(validDims({ cols: NaN, rows: 10 }), false);
    assert.equal(validDims({ cols: 1, rows: 10 }), false);
    assert.equal(validDims(undefined), false);
    assert.equal(validDims({ cols: 80, rows: 24 }), true);
    const d = estimateDims(800, 300, 13);
    assert.ok(d.cols > 80 && d.cols < 120, String(d.cols));
    assert.ok(d.rows > 10 && d.rows < 25, String(d.rows));
    assert.deepEqual(estimateDims(0, 0, 13), { cols: 80, rows: 24 });
  });
  it('follows only http(s) links with Ctrl / ⌘ held', () => {
    assert.equal(termLinkOk('http://localhost:5173', { ctrlKey: true, metaKey: false }, false), true);
    assert.equal(termLinkOk('http://localhost:5173', { ctrlKey: false, metaKey: false }, false), false);
    assert.equal(termLinkOk('https://x.dev', { ctrlKey: false, metaKey: true }, true), true);
    assert.equal(termLinkOk('https://x.dev', { ctrlKey: true, metaKey: false }, true), false);
    assert.equal(termLinkOk('file:///etc/passwd', { ctrlKey: true, metaKey: true }, false), false);
    assert.equal(termLinkOk('javascript:alert(1)', { ctrlKey: true, metaKey: true }, false), false);
  });
});

describe('terminal theme', () => {
  it('maps tokens to an xterm theme', () => {
    const css: Record<string, string> = {
      '--term-bg': ' #141414 ', '--term-fg': '#d6d6d6', '--term-cursor': '#eee', '--term-selection': '#5b7ff54d',
      ...Object.fromEntries(ANSI_KEYS.map((_, i) => [`--ansi-${i}`, `#0000${i.toString(16).padStart(2, '0')}`])),
    };
    const th = themeFromCss((n) => css[n] ?? '');
    assert.equal(th.background, '#141414');
    assert.equal(th.cursorAccent, '#141414');
    assert.equal(th.foreground, '#d6d6d6');
    assert.equal(th.selectionInactiveBackground, '#5b7ff54d');
    assert.equal(th.black, '#000000');
    assert.equal(th.brightWhite, '#00000f');
    assert.equal(th.red, '#000001');
    // 没给的不传
    assert.equal('scrollbarSliderBackground' in th, false);
  });
  it('falls back when tokens are missing', () => {
    const th = themeFromCss(() => '');
    assert.ok(th.background && th.foreground && th.cursor);
    assert.equal('black' in th, false);
  });
  it('builds a font stack with CJK and monospace fallbacks', () => {
    const f = fontStack(undefined, "'Cascadia Mono','Cascadia Code',Consolas,ui-monospace,monospace");
    assert.ok(f.startsWith('"Cascadia Mono", "Cascadia Code", Consolas'), f);
    assert.ok(f.includes('"Noto Sans Mono CJK SC"'));
    assert.ok(f.endsWith('monospace'));
    // 去重，不分大小写
    assert.equal(f.split(', ').filter((x) => /cascadia mono/i.test(x)).length, 1);
    const g = fontStack('JetBrains Mono;}<>', 'Consolas');
    assert.ok(g.startsWith('"JetBrains Mono"'), g);
    assert.ok(!/[;{}]/.test(g));
  });
});
