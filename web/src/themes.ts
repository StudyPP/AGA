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
