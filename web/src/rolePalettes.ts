// 角色颜色的几套配色，以及把设置里的颜色算成当前主题下的三个实色。
// 淡色（框、卡片、小标签的底色和边线）都在 CSS 里由这三个实色混出来，这里只管实色。
import type { CSSProperties } from 'react';
import { ROLE_PALETTE_IDS, type RoleColors, type RolePaletteId, type StepRole } from '../../shared/types.ts';
import { sanitizeRoleColors } from '../../shared/roles.ts';
import { STYLE_ROLES, docThemeStyle, type ThemeStyle } from './themes.ts';

export type Theme = 'light' | 'dark';
export type RoleSolids = Record<StepRole, string>;

export interface RolePalette {
  id: RolePaletteId;
  light: RoleSolids;
  dark: RoleSolids;
}

export const ROLE_KEYS: StepRole[] = ['plan', 'work', 'review'];

/** 第一套就是原来的颜色（styles.css 里 --user-* 的默认值要和它一样） */
export const ROLE_PALETTES: RolePalette[] = [
  {
    id: 'default',
    dark: { plan: '#3d63e8', work: '#b8a5e3', review: '#8daab0' },
    light: { plan: '#002fa7', work: '#8f7cc4', review: '#62828a' },
  },
  {
    id: 'ocean',
    dark: { plan: '#4f8cf0', work: '#22c3dd', review: '#4ccb9a' },
    light: { plan: '#1d4ed8', work: '#0891b2', review: '#059669' },
  },
  {
    id: 'warm',
    dark: { plan: '#efb030', work: '#ef6f51', review: '#d77fac' },
    light: { plan: '#b7791f', work: '#c2410c', review: '#a23b72' },
  },
  {
    id: 'forest',
    dark: { plan: '#4cb782', work: '#b5c95a', review: '#b39b74' },
    light: { plan: '#1f7a4d', work: '#6b7f1a', review: '#7a5c3a' },
  },
  {
    id: 'grape',
    dark: { plan: '#9b7bfa', work: '#e07acb', review: '#7da3e8' },
    light: { plan: '#6d3fe0', work: '#b5338f', review: '#3f6bc4' },
  },
  {
    id: 'contrast',
    dark: { plan: '#4d8eff', work: '#ffaa33', review: '#2fd08a' },
    light: { plan: '#0b5cd5', work: '#c25e00', review: '#0a8754' },
  },
];

if (ROLE_PALETTES.map((p) => p.id).join() !== ROLE_PALETTE_IDS.join()) throw new Error('role palettes out of sync');

export function paletteOf(id: string | undefined): RolePalette {
  return ROLE_PALETTES.find((p) => p.id === id) ?? ROLE_PALETTES[0];
}

/**
 * 一套配色在当前亮暗、当前主题下的三个实色。
 * “默认”跟着主题走：孔版印刷等主题有自己的角色颜色（themes.ts 的 STYLE_ROLES），其余配色哪个主题下都一样。
 */
export function paletteColors(p: RolePalette, theme: Theme, style: ThemeStyle = 'default'): RoleSolids {
  return (p.id === 'default' && STYLE_ROLES[style]?.[theme]) || p[theme];
}

/** 当前主题下三个角色的实色：配色打底，单独改过的覆盖 */
export function resolveRoleColors(rc: RoleColors | undefined, theme: Theme, style: ThemeStyle = 'default'): RoleSolids {
  const base = paletteColors(paletteOf(rc?.preset), theme, style);
  return { plan: rc?.plan ?? base.plan, work: rc?.work ?? base.work, review: rc?.review ?? base.review };
}

/** 有没有改过（没改过 = 不在根元素上设变量，全用 CSS 里的默认） */
export function isDefaultRoleColors(rc: RoleColors | undefined): boolean {
  return !rc || ((!rc.preset || rc.preset === 'default') && !rc.plan && !rc.work && !rc.review);
}

/** 把角色颜色写到根元素上（--user-plan 等）；默认时去掉 */
export function applyRoleColors(rc: RoleColors | undefined, root: HTMLElement = document.documentElement) {
  const theme: Theme = root.dataset.theme === 'light' ? 'light' : 'dark';
  // 只改了一个角色时，另外两个用当前主题的默认色（不是默认主题的）
  const c = isDefaultRoleColors(rc) ? null : resolveRoleColors(rc, theme, docThemeStyle(root));
  for (const r of ROLE_KEYS) {
    if (c) root.style.setProperty(`--user-${r}`, c[r]);
    else root.style.removeProperty(`--user-${r}`);
  }
}

/** 自定义分工的颜色：放到节点、小标签、框上（--kc），里面的圆点和淡色都跟着变 */
export function kindStyle(color: string | undefined): CSSProperties | undefined {
  return color ? ({ ['--kc' as any]: color } as CSSProperties) : undefined;
}

// 上次的角色颜色存在本机：启动时先用上，免得等设置加载完之前闪一下默认色
const CACHE = 'aga.roleColors';
export function cachedRoleColors(): RoleColors | undefined {
  try { const v = localStorage.getItem(CACHE); return v ? sanitizeRoleColors(JSON.parse(v)) : undefined; } catch { return undefined; }
}
export function cacheRoleColors(rc: RoleColors | undefined) {
  try { if (isDefaultRoleColors(rc)) localStorage.removeItem(CACHE); else localStorage.setItem(CACHE, JSON.stringify(rc)); } catch { /* 无痕模式 */ }
}
