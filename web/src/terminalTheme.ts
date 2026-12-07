// 终端配色和字体：从 styles.css 里的 --term-* / --ansi-* 令牌读出来给 xterm（xterm 要具体的颜色值，不认 var()）。
// 读取函数由调用方传入，测试里直接给一张表。
import type { ITheme } from '@xterm/xterm';

/** --ansi-0 … --ansi-15 对应的 xterm 名字 */
export const ANSI_KEYS = [
  'black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white',
  'brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite',
] as const;

// 令牌缺了（样式还没加载）时的兜底：暗色
const FALLBACK = {
  bg: '#161616', fg: '#d4d4d4', cursor: '#ececec', selection: '#5b7ff54d',
};

/** 令牌 → xterm 主题；get 返回 CSS 变量的值（没有时空字符串） */
export function themeFromCss(get: (name: string) => string): ITheme {
  const v = (name: string, def?: string) => get(name).trim() || def;
  const theme: ITheme = {
    background: v('--term-bg', FALLBACK.bg),
    foreground: v('--term-fg', FALLBACK.fg),
    cursor: v('--term-cursor', FALLBACK.cursor),
    cursorAccent: v('--term-bg', FALLBACK.bg),
    selectionBackground: v('--term-selection', FALLBACK.selection),
    selectionInactiveBackground: v('--term-selection-inactive') ?? v('--term-selection', FALLBACK.selection),
    scrollbarSliderBackground: v('--term-scroll'),
    scrollbarSliderHoverBackground: v('--term-scroll-hover'),
    scrollbarSliderActiveBackground: v('--term-scroll-hover'),
  };
  ANSI_KEYS.forEach((k, i) => {
    const c = v(`--ansi-${i}`);
    if (c) theme[k] = c;
  });
  // 没给的不传（xterm 用自己的默认）
  for (const k of Object.keys(theme) as (keyof ITheme)[]) if (theme[k] === undefined) delete theme[k];
  return theme;
}

/** 当前页面的主题（读 <html> 上的计算样式） */
export function currentTheme(): ITheme {
  const cs = getComputedStyle(document.documentElement);
  return themeFromCss((n) => cs.getPropertyValue(n));
}

/** 亮色主题：xterm 自动把太浅的前景色加深（程序按暗底配的颜色在白底上看得清） */
export const isLightTheme = () => document.documentElement.dataset.theme === 'light';

// 等宽字体之后补上中文和通用的等宽字体（界面的 --font-mono 没有中文）
const TAIL = ['Cascadia Mono', 'SF Mono', 'Menlo', 'Consolas', 'Noto Sans Mono CJK SC', 'monospace'];

/**
 * 终端字体：设置里填的优先，否则用界面的 --font-mono；后面补上常见的等宽字体和中文字体（去掉重复的）。
 * custom 只许字母数字、空格、引号、逗号、点、横线（设置里已经拦过一次）。
 */
export function fontStack(custom: string | undefined, cssMono: string): string {
  const split = (s: string) => s.split(',').map((x) => x.trim()).filter(Boolean);
  const clean = (custom ?? '').replace(/[;{}<>]/g, '').trim();
  const list = [...split(clean), ...split(cssMono), ...TAIL];
  const seen = new Set<string>();
  const out: string[] = [];
  const generic: string[] = [];
  for (const f of list) {
    const bare = f.replace(/^['"]|['"]$/g, '');
    const key = bare.toLowerCase();
    if (!bare || seen.has(key)) continue;
    seen.add(key);
    // 通用字体名不加引号、放到最后（在它后面的字体不会被用到）；带空格的加引号
    if (/^(monospace|ui-monospace|sans-serif|serif)$/i.test(bare)) generic.push(bare);
    else out.push(/\s/.test(bare) ? `"${bare}"` : bare);
  }
  return [...out, ...generic].join(', ');
}
