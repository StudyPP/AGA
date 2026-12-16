// 嵌在 VS Code 里跟随它的主题：外壳那一页读主题（readHostTheme）、界面收下前过一遍（sanitizeHostVars）、收到后怎么变（nextHostTheme）
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import {
  EMBED_THEME_KINDS, HOST_TOTAL_MAX, HOST_VALUE_MAX, HOST_VARS_MAX, SEED_COLOR_RE, asThemeKind, isSeedColor, nextHostTheme,
  readHostTheme, sanitizeHostVars, themeOfKind, type HostTheme, type HostThemeDoc,
} from '../shared/embed.ts';

/** 够 readHostTheme 用的假 document：<html> 的行内样式、<body> 的属性和类 */
function fakeDoc(style: Record<string, string>, body: { kind?: string; classes?: string[] } | null): HostThemeDoc {
  const names = Object.keys(style);
  const s: Record<number, string> & { length: number; getPropertyValue(n: string): string } = {
    length: names.length,
    getPropertyValue: (n: string) => style[n] ?? '',
  };
  names.forEach((n, i) => { s[i] = n; });
  return {
    documentElement: { style: s },
    body: body && {
      getAttribute: (n: string) => (n === 'data-vscode-theme-kind' ? body.kind ?? null : null),
      classList: { contains: (c: string) => (body.classes ?? []).includes(c) },
    },
  };
}

describe('sanitizeHostVars', () => {
  it('keeps VS Code colours and font stacks', () => {
    const out = sanitizeHostVars({
      '--vscode-sideBar-background': '#1e1e1e',
      '--vscode-widget-shadow': 'rgba(0, 0, 0, 0.36)',
      '--vscode-font-family': '-apple-system, BlinkMacSystemFont, "Segoe WPC", "Segoe UI", sans-serif',
      '--vscode-editor-font-feature-settings': '"liga" off, "calt" off',
      '--vscode-font-size': ' 13px ',
    });
    assert.ok(out);
    assert.equal(out['--vscode-sideBar-background'], '#1e1e1e');
    assert.equal(out['--vscode-widget-shadow'], 'rgba(0, 0, 0, 0.36)');
    assert.match(out['--vscode-font-family'], /"Segoe UI"/);
    assert.equal(out['--vscode-font-size'], '13px');
    assert.equal(Object.getPrototypeOf(out), null);
  });

  it('drops other names and non-strings', () => {
    const v = JSON.parse('{"__proto__": "x", "--vscode-ok": "#fff"}');
    Object.assign(v, { '--fs': '2', '--user-plan': '#f00', color: 'red', '--vscode-a b': '#fff', '--vscode-': '#fff', '--vscode-n': 3, '--vscode-o': null });
    assert.deepEqual({ ...sanitizeHostVars(v) }, { '--vscode-ok': '#fff' });
  });

  it('drops values that could load things or break out of a declaration', () => {
    const bad = ['url(https://x/y.png)', 'URL(x)', 'expression(alert(1))', 'image-set("a.png" 1x)', 'image(a.png)', 'element(#a)', 'paint(x)',
      'red; background: red', 'a{', '}', '<b>', '\\75 rl(x)', 'red !important', 'red /* x */', '@import', 'x'.repeat(HOST_VALUE_MAX + 1)];
    const v: Record<string, string> = { '--vscode-keep': 'red' };
    bad.forEach((b, i) => { v[`--vscode-bad${i}`] = b; });
    assert.deepEqual(Object.keys(sanitizeHostVars(v) ?? {}), ['--vscode-keep']);
  });

  it('caps the count and the total size', () => {
    const many: Record<string, string> = {};
    for (let i = 0; i < HOST_VARS_MAX + 50; i++) many[`--vscode-c${i}`] = '#000';
    assert.equal(Object.keys(sanitizeHostVars(many) ?? {}).length, HOST_VARS_MAX);
    const big: Record<string, string> = {};
    for (let i = 0; i < 1000; i++) big[`--vscode-b${i}`] = 'a'.repeat(HOST_VALUE_MAX);
    const kept = Object.entries(sanitizeHostVars(big) ?? {});
    assert.ok(kept.length < 1000);
    assert.ok(kept.reduce((n, [k, x]) => n + k.length + x.length, 0) <= HOST_TOTAL_MAX);
  });

  it('only takes non-empty plain objects', () => {
    for (const v of [null, undefined, 'x', 3, [], [['--vscode-a', '#fff']], new Map([['--vscode-a', '#fff']]), Object.create({ '--vscode-a': '#fff' }), {}, { '--fs': '1' }]) {
      assert.equal(sanitizeHostVars(v), null, String(v));
    }
  });
});

describe('theme kinds', () => {
  it('knows the four kinds and maps them to light or dark', () => {
    assert.deepEqual(EMBED_THEME_KINDS.map(themeOfKind), ['dark', 'light', 'dark', 'light']);
    for (const k of EMBED_THEME_KINDS) assert.equal(asThemeKind(k), k);
    for (const v of ['', 'vscode-dark', 'high-contrast', 'HC-DARK', null, 1, {}]) assert.equal(asThemeKind(v), null);
    assert.equal(themeOfKind('hc-light'), 'light');
  });
});

describe('isSeedColor', () => {
  it('takes hex, rgb() and rgba() only', () => {
    for (const c of ['#fff', '#ffff', '#1e1e1e', '#1e1e1e80', 'rgb(30, 30, 30)', 'rgba(0,0,0,.5)', 'rgb(0 0 0 / 50%)', '#ABCDEF']) assert.ok(isSeedColor(c), c);
    for (const c of ['', 'red', '#ff', '#fffff', '#1e1e1e8', 'url(x)', 'rgb(0,0,0);x', 'var(--x)', 'hsl(0 0% 0%)', 'rgb(' + '1,'.repeat(40) + ')', 3, null]) {
      assert.ok(!isSeedColor(c), String(c));
    }
  });

  it('is the same rule as the pre-paint script in index.html', () => {
    const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
    assert.ok(html.includes(`var ok = ${SEED_COLOR_RE.toString()};`));
  });
});

describe('readHostTheme', () => {
  it('collects only the inline --vscode-* variables', () => {
    const t = readHostTheme(fakeDoc({ '--vscode-foreground': ' #ccc ', '--vscode-sideBar-background': '#181818', '--fs': '1', color: 'red', '--vscode-empty': '' }, { kind: 'vscode-dark', classes: ['vscode-dark'] }));
    assert.deepEqual(t.vars, { '--vscode-foreground': '#ccc', '--vscode-sideBar-background': '#181818' });
    assert.equal(t.kind, 'dark');
    assert.equal(t.theme, 'dark');
    assert.equal(t.reduceMotion, false);
  });

  it('prefers data-vscode-theme-kind over the classes', () => {
    assert.equal(readHostTheme(fakeDoc({}, { kind: 'vscode-light', classes: ['vscode-dark'] })).kind, 'light');
    assert.equal(readHostTheme(fakeDoc({}, { kind: 'vscode-high-contrast', classes: ['vscode-light'] })).kind, 'hc-dark');
    const hcl = readHostTheme(fakeDoc({}, { kind: 'vscode-high-contrast-light' }));
    assert.equal(hcl.kind, 'hc-light');
    assert.equal(hcl.theme, 'light');
  });

  it('falls back to the classes (high-contrast light carries both high-contrast classes)', () => {
    assert.equal(readHostTheme(fakeDoc({}, { classes: ['vscode-high-contrast', 'vscode-high-contrast-light'] })).kind, 'hc-light');
    assert.equal(readHostTheme(fakeDoc({}, { classes: ['vscode-high-contrast'] })).kind, 'hc-dark');
    assert.equal(readHostTheme(fakeDoc({}, { classes: ['vscode-light'] })).kind, 'light');
    assert.equal(readHostTheme(fakeDoc({}, { classes: [] })).kind, 'dark');
    assert.equal(readHostTheme(fakeDoc({}, null)).kind, 'dark');
  });

  it('reads reduced motion', () => {
    assert.equal(readHostTheme(fakeDoc({}, { classes: ['vscode-dark', 'vscode-reduce-motion'] })).reduceMotion, true);
  });

  it('runs on its own from its source (the extension inlines readHostTheme.toString())', () => {
    const src = readHostTheme.toString();
    assert.doesNotMatch(src, /__name|require\(|import\b/);
    const standalone = new Function(`"use strict"; return (${src});`)() as typeof readHostTheme;
    const t = standalone(fakeDoc({ '--vscode-foreground': '#000' }, { kind: 'vscode-high-contrast-light', classes: ['vscode-reduce-motion'] }));
    assert.deepEqual(JSON.parse(JSON.stringify(t)), { theme: 'light', kind: 'hc-light', vars: { '--vscode-foreground': '#000' }, reduceMotion: true });
  });
});

describe('nextHostTheme', () => {
  const full = { type: 'aga:theme', theme: 'dark', kind: 'hc-dark', vars: { '--vscode-foreground': '#fff' }, reduceMotion: true };

  it('takes a full message and lets the kind decide light or dark', () => {
    const t = nextHostTheme(null, { ...full, theme: 'light' }, true);
    assert.equal(t?.theme, 'dark');
    assert.equal(t?.kind, 'hc-dark');
    assert.equal(t?.reduceMotion, true);
    assert.deepEqual({ ...t?.vars }, { '--vscode-foreground': '#fff' });
  });

  it('ignores junk', () => {
    const prev: HostTheme = { theme: 'dark', kind: 'dark', vars: null, reduceMotion: false };
    for (const m of [null, 'x', {}, { theme: 'blue' }, { kind: 'nope' }]) assert.equal(nextHostTheme(prev, m, true), prev);
  });

  it('never clears applied variables with a message that has none', () => {
    const prev = nextHostTheme(null, full, false)!;
    const next = nextHostTheme(prev, { type: 'aga:theme', theme: 'light' }, false)!;
    assert.equal(next.theme, 'light');
    assert.equal(next.vars, prev.vars);
    // 外壳会发变量时，没带变量的整条不算
    assert.equal(nextHostTheme(prev, { type: 'aga:theme', theme: 'light' }, true), prev);
    // 变量全被筛掉了也一样
    assert.equal(nextHostTheme(prev, { ...full, vars: { '--vscode-x': 'url(x)' } }, true), prev);
  });

  it('works with an old extension (light or dark only)', () => {
    const t = nextHostTheme(null, { type: 'aga:theme', theme: 'light' }, false);
    assert.deepEqual(t, { theme: 'light', kind: 'light', vars: null, reduceMotion: false });
  });
});

describe('embed-native.css', () => {
  // 桌面版和浏览器里不能有任何变化：每条规则都只在嵌入时生效，跟随 VS Code 的样子只在 data-host-colors='on' 时生效
  it('scopes every rule to the VS Code views', () => {
    const css = readFileSync(new URL('../web/src/embed-native.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    assert.doesNotMatch(css, /@(media|supports|layer|import)\b/, 'no at-rules: they would hide selectors from this check');
    const selectors = [...css.matchAll(/([^{}]+)\{[^{}]*\}/g)].flatMap((m) => splitTop(m[1]));
    assert.ok(selectors.length > 100);
    for (const sel of selectors) {
      assert.match(sel, /^:root\[data-embed(='(sidebar|page)')?\]/, sel);
      assert.match(sel, /\[data-host-colors='on'\]|\[data-host-pending\]/, sel);
    }
  });
});

/** 按顶层逗号拆选择器（:is()、:not() 里的逗号不拆） */
function splitTop(list: string): string[] {
  const out: string[] = [];
  let depth = 0, cur = '';
  for (const ch of list) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ',' && depth === 0) { out.push(cur.trim()); cur = ''; } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}
