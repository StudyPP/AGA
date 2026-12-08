import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SHORTCUT_COMBO_RE, SHORTCUT_ID_RE } from '../shared/types.ts';
import { DICTS } from '../web/src/i18n.ts';
import {
  SHORTCUTS, canonicalCombo, comboMatches, comboSearchText, comboSpoken, comboText, commandOf, effectiveBindings, eventToCombo, findConflict,
  formatCombo, hasCommandModifier, isCustomised, isGlyph, matchCommands, overrideValue, reservedReason, resolveBindings, type KeyLike,
} from '../web/src/shortcuts.ts';

const ev = (key: string, code: string, mods: Partial<Pick<KeyLike, 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'>> = {}): KeyLike =>
  ({ key, code, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...mods });

describe('shortcut registry', () => {
  it('has valid, unique ids and defaults, with names in both languages', () => {
    const ids = SHORTCUTS.map((c) => c.id);
    assert.equal(new Set(ids).size, ids.length);
    for (const c of SHORTCUTS) {
      assert.ok(SHORTCUT_ID_RE.test(c.id), c.id);
      for (const b of c.defaults) assert.ok(SHORTCUT_COMBO_RE.test(b), `${c.id}: ${b}`);
      for (const lang of ['zh', 'en'] as const) {
        assert.ok(`sc.cmd.${c.id}` in DICTS[lang], `${lang}: sc.cmd.${c.id}`);
        if (c.contextNote) assert.ok(`sc.ctx.${c.contextNote}` in DICTS[lang], `${lang}: sc.ctx.${c.contextNote}`);
        assert.ok(`sc.group.${c.group}` in DICTS[lang]);
      }
    }
  });

  it('has no clashing defaults on either platform', () => {
    for (const mac of [true, false]) {
      const seen = new Map<string, string>();
      for (const c of SHORTCUTS) {
        for (const b of c.defaults) {
          const k = canonicalCombo(b, mac);
          assert.equal(seen.get(k), undefined, `${mac ? 'mac' : 'win'}: ${b} used by ${seen.get(k)} and ${c.id}`);
          seen.set(k, c.id);
        }
      }
    }
  });

  it('mirrors the Codex defaults', () => {
    assert.deepEqual(commandOf('app.settings')!.defaults, ['Mod+,']);
    assert.deepEqual(commandOf('app.shortcuts')!.defaults, ['Mod+/']);
    assert.deepEqual(commandOf('nav.sidebar')!.defaults, ['Mod+B', 'Mod+Shift+S']);
    assert.deepEqual(commandOf('task.new')!.defaults, ['Mod+N', 'Mod+Shift+O']);
    assert.deepEqual(commandOf('composer.model')!.defaults, ['Ctrl+Shift+M']);
    assert.deepEqual(commandOf('task.search')!.defaults, []);
    assert.equal(commandOf('task.goto')!.defaults.length, 9);
  });

  it('opens the agent map with Mod+Shift+A, a combo nothing else (or the system) uses', () => {
    const c = commandOf('agentmap.open')!;
    assert.deepEqual(c.defaults, ['Mod+Shift+A']);
    for (const mac of [true, false]) {
      assert.equal(reservedReason('Mod+Shift+A', mac, !mac), null);
      assert.equal(findConflict('Mod+Shift+A', 'agentmap.open', {}, mac), null);
      assert.deepEqual(matchCommands(eventToCombo(ev('A', 'KeyA', mac ? { metaKey: true, shiftKey: true } : { ctrlKey: true, shiftKey: true }), mac)!, {}, mac).map((m) => m.cmd.id), ['agentmap.open']);
    }
  });
});

describe('eventToCombo', () => {
  it('maps modifiers per platform', () => {
    assert.equal(eventToCombo(ev('k', 'KeyK', { metaKey: true, shiftKey: true }), true), 'Mod+Shift+K');
    assert.equal(eventToCombo(ev('k', 'KeyK', { ctrlKey: true, shiftKey: true }), false), 'Mod+Shift+K');
    // Mac 上 Control 是单独的 Ctrl
    assert.equal(eventToCombo(ev('M', 'KeyM', { ctrlKey: true, shiftKey: true }), true), 'Ctrl+Shift+M');
    assert.equal(eventToCombo(ev('Tab', 'Tab', { ctrlKey: true }), true), 'Ctrl+Tab');
    // Windows 上的 Win 键不算
    assert.equal(eventToCombo(ev('k', 'KeyK', { metaKey: true }), false), null);
  });

  it('uses the physical key for digits and punctuation', () => {
    // Shift+[ 的 e.key 是 {，⌥P 是 π，Shift+1 是 !
    assert.equal(eventToCombo(ev('{', 'BracketLeft', { metaKey: true, shiftKey: true }), true), 'Mod+Shift+[');
    assert.equal(eventToCombo(ev('π', 'KeyP', { metaKey: true, altKey: true }), true), 'Mod+Alt+P');
    assert.equal(eventToCombo(ev('!', 'Digit1', { ctrlKey: true, shiftKey: true }), false), 'Mod+Shift+1');
    assert.equal(eventToCombo(ev(',', 'Comma', { ctrlKey: true }), false), 'Mod+,');
    assert.equal(eventToCombo(ev('/', 'Slash', { metaKey: true }), true), 'Mod+/');
    assert.equal(eventToCombo(ev('+', 'NumpadAdd', { ctrlKey: true }), false), 'Mod+=');
    assert.equal(eventToCombo(ev(']', 'BracketRight'), false), ']');
  });

  it('follows the printed character on other Latin layouts', () => {
    // 德文 Mac：- 在 Slash 的位置，/ 要按 ⇧7；+ 单独一个键
    assert.equal(eventToCombo(ev('-', 'Slash', { metaKey: true }), true), 'Mod+-');
    assert.equal(eventToCombo(ev('/', 'Digit7', { metaKey: true, shiftKey: true }), true), 'Mod+/');
    assert.equal(eventToCombo(ev('+', 'BracketRight', { metaKey: true }), true), 'Mod+Shift+=');
    // 法文 AZERTY：= 在 Slash，, 在 KeyM，- 在 6；数字行不按 Shift 是 & é " ' 这些
    assert.equal(eventToCombo(ev('=', 'Slash', { metaKey: true }), true), 'Mod+=');
    assert.equal(eventToCombo(ev(',', 'KeyM', { metaKey: true }), true), 'Mod+,');
    assert.equal(eventToCombo(ev('-', 'Digit6', { ctrlKey: true }), false), 'Mod+-');
    assert.equal(eventToCombo(ev('&', 'Digit1', { ctrlKey: true }), false), 'Mod+1');
    assert.equal(eventToCombo(ev('"', 'Digit3', { ctrlKey: true }), false), 'Mod+3');
    assert.equal(eventToCombo(ev("'", 'Digit4', { ctrlKey: true }), false), 'Mod+4');
    assert.equal(eventToCombo(ev('é', 'Digit2', { ctrlKey: true }), false), 'Mod+2');
    // 德文 ü 在 BracketLeft：单独按是打字，不是 [
    assert.equal(eventToCombo(ev('ü', 'BracketLeft'), false), null);
    assert.equal(eventToCombo(ev('Ü', 'BracketLeft', { shiftKey: true }), false), null);
    // 没有键名的符号
    assert.equal(eventToCombo(ev('#', 'Backslash', { ctrlKey: true }), false), null);
    // 美式键盘上 Shift 不会被去掉
    assert.equal(eventToCombo(ev('[', 'BracketLeft', { metaKey: true, shiftKey: true }), true), 'Mod+Shift+[');
    assert.equal(eventToCombo(ev('}', 'BracketRight', { metaKey: true, shiftKey: true }), true), 'Mod+Shift+]');
  });

  it('follows the layout for letters and falls back to the key code', () => {
    // AZERTY：按 A 的位置是 KeyQ，按字母本身算
    assert.equal(eventToCombo(ev('a', 'KeyQ', { ctrlKey: true }), false), 'Mod+A');
    // 俄文布局：不是拉丁字母，按位置算
    assert.equal(eventToCombo(ev('и', 'KeyB', { ctrlKey: true }), false), 'Mod+B');
  });

  it('ignores lone modifiers and unknown keys', () => {
    assert.equal(eventToCombo(ev('Shift', 'ShiftLeft', { shiftKey: true }), false), null);
    assert.equal(eventToCombo(ev('Meta', 'MetaLeft', { metaKey: true }), true), null);
    assert.equal(eventToCombo(ev('Unidentified', ''), false), null);
    assert.equal(eventToCombo(ev('ArrowUp', 'ArrowUp', { altKey: true }), false), 'Alt+ArrowUp');
    assert.equal(eventToCombo(ev('F5', 'F5'), false), 'F5');
  });
});

describe('formatCombo', () => {
  it('uses glyphs in mac order and words elsewhere', () => {
    assert.deepEqual(formatCombo('Mod+Shift+K', true), ['⇧', '⌘', 'K']);
    assert.deepEqual(formatCombo('Mod+Alt+P', true), ['⌥', '⌘', 'P']);
    assert.deepEqual(formatCombo('Ctrl+Shift+Tab', true), ['⌃', '⇧', 'Tab']);
    assert.deepEqual(formatCombo('Mod+Shift+K', false), ['Ctrl', 'Shift', 'K']);
    assert.deepEqual(formatCombo('Ctrl+Shift+M', false), ['Ctrl', 'Shift', 'M']);
    assert.deepEqual(formatCombo('Alt+ArrowUp', false), ['Alt', '↑']);
    assert.equal(comboText('Mod+Shift+[', true), '⇧⌘[');
    assert.equal(comboText('Mod+Shift+[', false), 'Ctrl+Shift+[');
    // 读屏用的说法、搜索用的简写
    assert.equal(comboSpoken('Ctrl+Alt+Shift+Mod+ArrowUp', true), 'Control Option Shift Command Up Arrow');
    assert.equal(comboSpoken('Mod+Shift+K', false), 'Ctrl Shift K');
    assert.ok(comboSearchText('Mod+Shift+K', true).toLowerCase().includes('cmd'));
    assert.ok(!comboSearchText('Mod+K', true).toLowerCase().includes('ctrl'));
    // 等宽字体只给符号
    assert.ok(isGlyph('⌘') && isGlyph('↑'));
    assert.ok(!isGlyph('K') && !isGlyph('Ctrl') && !isGlyph('['));
  });
});

describe('matching and overrides', () => {
  it('treats Ctrl and Mod as the same key outside mac', () => {
    assert.ok(comboMatches('Ctrl+Tab', 'Mod+Tab', false));
    assert.ok(!comboMatches('Ctrl+Tab', 'Mod+Tab', true));
    assert.equal(canonicalCombo('Ctrl+Shift+M', false), 'Mod+Shift+M');
    assert.ok(hasCommandModifier('Alt+K'));
    assert.ok(!hasCommandModifier('Shift+['));
    // Mac 上 ⌥ 是打字用的
    assert.ok(!hasCommandModifier('Alt+K', true));
    assert.ok(hasCommandModifier('Mod+Alt+K', true));
  });

  it('merges overrides over defaults', () => {
    const sidebar = commandOf('nav.sidebar')!;
    assert.deepEqual(effectiveBindings(sidebar, undefined), ['Mod+B', 'Mod+Shift+S']);
    assert.deepEqual(effectiveBindings(sidebar, { 'nav.sidebar': ['Mod+\\'] }), ['Mod+\\']);
    // 空数组 = 不分配；坏的值丢掉
    assert.deepEqual(effectiveBindings(sidebar, { 'nav.sidebar': [] }), []);
    assert.deepEqual(effectiveBindings(sidebar, { 'nav.sidebar': ['Mod+B', 'nope', 3 as any] }), ['Mod+B']);
    assert.ok(isCustomised(sidebar, { 'nav.sidebar': [] }));
    assert.ok(!isCustomised(sidebar, {}));
    // 不能改的总是默认值
    const zoom = commandOf('view.zoom-in')!;
    assert.deepEqual(effectiveBindings(zoom, { 'view.zoom-in': [] }), ['Mod+=', 'Mod+Shift+=']);
    // 原型链上的东西不算覆盖
    assert.deepEqual(effectiveBindings(commandOf('task.new')!, JSON.parse('{"constructor": 1}')), ['Mod+N', 'Mod+Shift+O']);
    assert.equal(resolveBindings({ 'task.search': ['Mod+K'] })['task.search'][0], 'Mod+K');
  });

  it('finds conflicts and matching commands', () => {
    assert.equal(findConflict('Mod+B', 'task.new', undefined, true)?.id, 'nav.sidebar');
    assert.equal(findConflict('Mod+B', 'nav.sidebar', undefined, true), null);
    // Windows 上 Ctrl+Shift+M 和 Mod+Shift+M 一样
    assert.equal(findConflict('Mod+Shift+M', 'task.new', undefined, false)?.id, 'composer.model');
    assert.equal(findConflict('Mod+Shift+M', 'task.new', undefined, true), null);
    assert.equal(findConflict('Mod+0', 'task.new', undefined, true)?.id, 'view.zoom-reset');
    assert.deepEqual(matchCommands('Mod+3', undefined, true).map((x) => [x.cmd.id, x.binding]), [['task.goto', 'Mod+3']]);
    // 缩放由菜单 / zoom.ts 处理
    assert.deepEqual(matchCommands('Mod+=', undefined, true), []);
    assert.equal(findConflict('Mod+Shift+=', 'task.search', undefined, false)?.id, 'view.zoom-in');
    assert.deepEqual(matchCommands('Mod+B', { 'nav.sidebar': [] }, true), []);
    assert.equal(matchCommands('Mod+K', { 'task.search': ['Mod+K'] }, false)[0].cmd.id, 'task.search');
  });

  it('stores defaults as no override', () => {
    const c = commandOf('task.new')!;
    assert.equal(overrideValue(c, ['Mod+N', 'Mod+Shift+O'], true), null);
    assert.deepEqual(overrideValue(c, ['Mod+N'], true), ['Mod+N']);
    assert.deepEqual(overrideValue(commandOf('task.search')!, [], false), null);
    // Windows 上录回 Ctrl+Shift+M（得到 Mod+Shift+M）还是默认；Mac 上 ⌘⇧M 不是 ⌃⇧M
    assert.equal(overrideValue(commandOf('composer.model')!, ['Mod+Shift+M'], false), null);
    assert.deepEqual(overrideValue(commandOf('composer.model')!, ['Mod+Shift+M'], true), ['Mod+Shift+M']);
  });

  it('refuses reserved and typing keys', () => {
    assert.equal(reservedReason('Mod+C', true), 'system');
    assert.equal(reservedReason('Ctrl+V', false), 'system');
    assert.equal(reservedReason('Mod+H', true), 'system');
    assert.equal(reservedReason('Mod+H', false), null);
    assert.equal(reservedReason('Tab', false), 'typing');
    assert.equal(reservedReason('Shift+K', true), 'typing');
    assert.equal(reservedReason('[', true), null);
    assert.equal(reservedReason('Mod+Shift+K', true), null);
    // Mac 上 ⌥ 加字符是打字；其他系统上 Alt+K 可以
    assert.equal(reservedReason('Alt+E', true), 'typing');
    assert.equal(reservedReason('Alt+Shift+P', true), 'typing');
    assert.equal(reservedReason('Alt+K', false), null);
    assert.equal(reservedReason('Mod+Alt+P', true), null);
    // Ctrl+Shift+- 被 zoom.ts 拿去缩小
    assert.equal(reservedReason('Mod+Shift+-', false), 'system');
  });
});
