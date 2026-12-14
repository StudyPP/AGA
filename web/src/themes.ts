// 主题（一整套配色，和亮 / 暗无关）：每套主题都有自己的亮色和暗色。
// 根元素上的 data-style 选主题，data-theme 选亮暗；样式在 styles.css（默认）和 themes/*.css 里。
// 以后加主题（星夜、瑞士……）：在这里加一项、写一个 themes/<id>.css、在 electron/main.ts 的 TITLEBAR 里补标题栏颜色。

export const THEME_STYLES = ['default', 'riso'] as const;
export type ThemeStyle = (typeof THEME_STYLES)[number];

/** 设置里色块显示的三种颜色（底色、主色、点缀色），亮 / 暗各一组 */
export const STYLE_SWATCH: Record<ThemeStyle, { light: [string, string, string]; dark: [string, string, string] }> = {
  default: { light: ['#ffffff', '#002fa7', '#8f7cc4'], dark: ['#171717', '#5b7ff5', '#b8a5e3'] },
  riso: { light: ['#e2f1ec', '#0b3dff', '#ff2e88'], dark: ['#0a1b55', '#6a8cff', '#ff2e88'] },
};

type Solids = { plan: string; work: string; review: string };
/**
 * 主题自己的角色颜色：角色颜色选“默认”时用的就是它（themes/<id>.css 里 --plan-solid 等的兜底值要和它一样，有测试对）。
 * 没列的主题（默认主题）用 rolePalettes.ts 里 default 那一套。
 */
export const STYLE_ROLES: Partial<Record<ThemeStyle, { light: Solids; dark: Solids }>> = {
  riso: {
    light: { plan: '#0b3dff', work: '#ff2e88', review: '#00838a' },
    dark: { plan: '#6a8cff', work: '#ff5ca3', review: '#3cc2b3' },
  },
};

/** 根元素上现在的主题（没设 data-style 或认不出 = 默认） */
export function docThemeStyle(root: HTMLElement = document.documentElement): ThemeStyle {
  const v = root.dataset.style;
  return isThemeStyle(v) ? v : 'default';
}

const KEY = 'aga.style';

export function isThemeStyle(v: unknown): v is ThemeStyle {
  return typeof v === 'string' && (THEME_STYLES as readonly string[]).includes(v);
}

export function readThemeStyle(): ThemeStyle {
  try {
    const v = localStorage.getItem(KEY);
    return isThemeStyle(v) ? v : 'default';
  } catch {
    return 'default';
  }
}

export function saveThemeStyle(v: ThemeStyle) {
  try { localStorage.setItem(KEY, v); } catch { /* 无痕模式 */ }
}

/** 默认主题不设 data-style（样式表里的默认令牌直接生效） */
export function applyThemeStyle(v: ThemeStyle, root: HTMLElement = document.documentElement) {
  if (v === 'default') delete root.dataset.style;
  else root.dataset.style = v;
}
