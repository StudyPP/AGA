import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { HEX_COLOR_RE, ROLE_PALETTE_IDS } from '../shared/types.ts';
import { kindColor, sanitizeKind, sanitizeRoleColors } from '../shared/roles.ts';
import { ROLE_PALETTES, isDefaultRoleColors, kindStyle, paletteColors, paletteOf, resolveRoleColors } from '../web/src/rolePalettes.ts';
import { STYLE_ROLES, THEME_STYLES } from '../web/src/themes.ts';

const webDir = fileURLToPath(new URL('../web/src/', import.meta.url));
const css = (f: string) => readFileSync(join(webDir, f), 'utf8');

describe('role colours', () => {
  it('sanitizes the setting', () => {
    assert.equal(sanitizeRoleColors(undefined), undefined);
    assert.equal(sanitizeRoleColors([]), undefined);
    assert.equal(sanitizeRoleColors({}), undefined);
    assert.equal(sanitizeRoleColors({ preset: 'default' }), undefined);
    assert.deepEqual(sanitizeRoleColors({ preset: 'grape', plan: '#AbCdEf', work: '#fff', review: 'blue' }), { preset: 'grape', plan: '#abcdef' });
    assert.deepEqual(sanitizeRoleColors({ preset: '__proto__', review: '#000000' }), { review: '#000000' });
  });

  it('keeps a valid colour on custom roles', () => {
    const k = sanitizeKind({ id: 'c-abcdef', base: 'review', name: 'Docs', instructions: '', color: '#A1B2C3' });
    assert.equal(k?.color, '#a1b2c3');
    const bad = sanitizeKind({ id: 'c-abcdef', base: 'review', name: 'Docs', instructions: '', color: 'red;x' });
    assert.equal(bad && 'color' in bad, false);
  });

  it('uses a custom role colour only under its own base role', () => {
    const custom = [{ id: 'c-aaaa', base: 'work' as const, name: 'A', instructions: '', color: '#123456' }, { id: 'c-bbbb', base: 'work' as const, name: 'B', instructions: '' }];
    assert.equal(kindColor('c-aaaa', 'work', custom), '#123456');
    assert.equal(kindColor('c-aaaa', 'plan', custom), undefined);
    assert.equal(kindColor('c-bbbb', 'work', custom), undefined);
    assert.equal(kindColor('coding', 'work', custom), undefined);
    assert.equal(kindColor(undefined, 'work', custom), undefined);
    assert.deepEqual(kindStyle('#123456'), { '--kc': '#123456' });
    assert.equal(kindStyle(undefined), undefined);
  });

  it('has one palette per known id, all valid hex', () => {
    assert.deepEqual(ROLE_PALETTES.map((p) => p.id), [...ROLE_PALETTE_IDS]);
    for (const p of ROLE_PALETTES) {
      for (const th of ['light', 'dark'] as const) {
        const v = Object.values(p[th]);
        assert.equal(v.length, 3);
        assert.ok(v.every((c) => HEX_COLOR_RE.test(c) && c === c.toLowerCase()), `${p.id}.${th}`);
        assert.equal(new Set(v).size, 3, `${p.id}.${th} colours are distinct`);
      }
    }
  });

  it('resolves presets and per-role overrides for each theme', () => {
    assert.deepEqual(resolveRoleColors(undefined, 'dark'), paletteOf('default').dark);
    assert.deepEqual(resolveRoleColors({ preset: 'ocean' }, 'light'), paletteOf('ocean').light);
    assert.deepEqual(resolveRoleColors({ preset: 'warm', work: '#010203' }, 'dark'), { ...paletteOf('warm').dark, work: '#010203' });
    assert.equal(paletteOf('nope').id, 'default');
    assert.equal(isDefaultRoleColors(undefined), true);
    assert.equal(isDefaultRoleColors({ preset: 'default' }), true);
    assert.equal(isDefaultRoleColors({ preset: 'forest' }), false);
    assert.equal(isDefaultRoleColors({ plan: '#000000' }), false);
  });

  it('default palette matches the CSS fallbacks', () => {
    const src = css('styles.css');
    const found = [...src.matchAll(/--(plan|work|review)-solid: var\(--user-\1, (#[0-9a-f]{6})\)/g)].map((m) => [m[1], m[2]]);
    // 先暗色、后亮色
    assert.equal(found.length, 6);
    const dark = Object.fromEntries(found.slice(0, 3));
    const light = Object.fromEntries(found.slice(3));
    assert.deepEqual(dark, paletteOf('default').dark);
    assert.deepEqual(light, paletteOf('default').light);
  });

  it('each theme\'s own role colours match its CSS fallbacks', () => {
    for (const style of THEME_STYLES) {
      if (style === 'default') continue;
      const own = STYLE_ROLES[style];
      const src = css(`themes/${style}.css`);
      const found = [...src.matchAll(/--(plan|work|review)-solid: var\(--user-\1, (#[0-9a-f]{6})\)/g)].map((m) => [m[1], m[2]]);
      if (!own) { assert.equal(found.length, 0, `${style}.css sets role colours but STYLE_ROLES has none`); continue; }
      // 先亮色、后暗色（和 themes/*.css 的顺序一样）
      assert.equal(found.length, 6, style);
      assert.deepEqual(Object.fromEntries(found.slice(0, 3)), own.light, `${style} light`);
      assert.deepEqual(Object.fromEntries(found.slice(3)), own.dark, `${style} dark`);
    }
  });

  it('"Default" follows the theme; other palettes and overrides do not', () => {
    const riso = STYLE_ROLES.riso!;
    assert.deepEqual(paletteColors(paletteOf('default'), 'light', 'riso'), riso.light);
    assert.deepEqual(paletteColors(paletteOf('default'), 'dark', 'default'), paletteOf('default').dark);
    assert.deepEqual(paletteColors(paletteOf('ocean'), 'dark', 'riso'), paletteOf('ocean').dark);
    // 只改了一个角色：另外两个是孔版印刷自己的颜色，不是默认主题的
    assert.deepEqual(resolveRoleColors({ plan: '#010203' }, 'dark', 'riso'), { ...riso.dark, plan: '#010203' });
    assert.deepEqual(resolveRoleColors({ preset: 'grape', work: '#010203' }, 'light', 'riso'), { ...paletteOf('grape').light, work: '#010203' });
  });

  it('no CSS hard-codes role tints any more', () => {
    // 原来写死的角色颜色（克莱因蓝 0 47 167 还用在焦点色上，所以只查角色变量）
    const old = /rgb\((61 99 232|184 165 227|141 170 176|143 124 196|98 130 138)\b/;
    for (const f of readdirSync(webDir).filter((x) => x.endsWith('.css'))) {
      const src = css(f);
      assert.ok(!old.test(src), `${f} has an old role rgb`);
      for (const line of src.split('\n')) {
        if (/--(frame|card)-(plan|work|review)/.test(line) && /:\s*rgb\(/.test(line)) assert.fail(`${f}: ${line.trim()}`);
        // 角色实色只从 --*-solid / --kc 来，不再借 logo 的 --mk*
        if (/--(plan|work|review)-solid:/.test(line)) assert.ok(!/--mk\d/.test(line), `${f}: ${line.trim()}`);
      }
    }
  });
});
