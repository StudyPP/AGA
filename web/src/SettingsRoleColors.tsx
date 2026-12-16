// 设置 → 外观 → 角色颜色：选一套配色、单独改某个角色、恢复默认，下面是用真实样式画的小预览。
// 也导出 ColorSwatch（自定义分工的对话框里用）。
import { useEffect, useRef, useState } from 'react';
import type { AgentId, AppState, RoleColors, StepRole } from '../../shared/types.ts';
import { sanitizeRoleColors } from '../../shared/roles.ts';
import { api } from './api.ts';
import { useT } from './i18n.ts';
import { ROLE_KEYS, ROLE_PALETTES, applyRoleColors, isDefaultRoleColors, paletteColors, resolveRoleColors, type Theme } from './rolePalettes.ts';
import { docThemeStyle, type ThemeStyle } from './themes.ts';
import { AgentIcon, agentName } from './ui.tsx';
import './relay.css';
import './flowmini.css';
import './rolecolors.css';

/** 根元素上的主题（亮 / 暗），跟着切换 */
export function useDocTheme(): Theme {
  const read = (): Theme => (document.documentElement.dataset.theme === 'light' ? 'light' : 'dark');
  const [theme, setTheme] = useState<Theme>(read);
  useEffect(() => {
    const mo = new MutationObserver(() => setTheme(read()));
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-host-colors', 'data-vscode-kind'] });
    return () => mo.disconnect();
  }, []);
  return theme;
}

/** 根元素上的主题（一整套配色，data-style），跟着切换 */
export function useDocStyle(): ThemeStyle {
  const [style, setStyle] = useState<ThemeStyle>(() => docThemeStyle());
  useEffect(() => {
    const mo = new MutationObserver(() => setStyle(docThemeStyle()));
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-style', 'data-host-colors', 'data-vscode-kind'] });
    return () => mo.disconnect();
  }, []);
  return style;
}

/** 当前主题下某个角色的实色（从 CSS 里读，含用户改过的） */
export function roleSolid(role: StepRole): string {
  const v = getComputedStyle(document.documentElement).getPropertyValue(`--${role}-solid`).trim();
  return /^#[0-9a-f]{6}$/i.test(v) ? v.toLowerCase() : '#888888';
}

/** 一个圆形色块，点开系统的取色器 */
export function ColorSwatch({ value, onChange, label, size = 22 }: { value: string; onChange: (hex: string) => void; label: string; size?: number }) {
  return (
    <label className="color-swatch" title={label} style={{ ['--sw' as any]: value, width: size, height: size }}>
      <input type="color" value={value} aria-label={label} onChange={(e) => onChange(e.target.value.toLowerCase())} />
    </label>
  );
}

export function RoleColorsSection({ state }: { state: AppState }) {
  const { t } = useT();
  const theme = useDocTheme();
  const style = useDocStyle();
  const saved = state.settings.roleColors;
  // 拖取色器时先在本地改、马上生效，停一下再存
  const [draft, setDraft] = useState<RoleColors | undefined>(saved);
  const timer = useRef<number | null>(null);
  const pending = useRef<RoleColors | undefined>(undefined);
  const save = () => {
    timer.current = null;
    api.settings({ roleColors: pending.current ?? {} }).catch(() => {});
  };
  const savedKey = JSON.stringify(saved ?? null);
  useEffect(() => { if (timer.current == null) setDraft(saved); }, [savedKey]);
  // 离开页面时还没存的马上存
  useEffect(() => () => { if (timer.current != null) { window.clearTimeout(timer.current); save(); } }, []);
  // 切换亮暗或主题时把草稿按新的重新写一遍
  useEffect(() => { applyRoleColors(draft); }, [theme, style]);

  const commit = (next: RoleColors | undefined, delay = 0) => {
    const clean = sanitizeRoleColors(next);
    setDraft(clean);
    applyRoleColors(clean);
    pending.current = clean;
    if (timer.current != null) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(save, delay);
  };

  const preset = draft?.preset ?? 'default';
  const solids = resolveRoleColors(draft, theme, style);
  const agents: AgentId[] = state.agents.map((a) => a.id);
  const agentFor = (i: number): AgentId => agents[i % Math.max(1, agents.length)] ?? 'cc';

  return (
    <section className="set-section">
      <div className="row">
        <h2 className="grow">{t('roleColors.title')}</h2>
        <button type="button" className="btn sm ghost" disabled={isDefaultRoleColors(draft)} onClick={() => commit(undefined)}>{t('roleColors.reset')}</button>
      </div>
      <p className="muted small">{t('roleColors.hint')}</p>
      <div className="set-card">
        <div className="set-row wrap rc-row" data-setting-id="appearance.role-presets">
          <span className="rc-label">{t('roleColors.presets')}</span>
          <div className="chip-set grow" role="group" aria-label={t('roleColors.presets')}>
            {ROLE_PALETTES.map((p) => (
              // 选一套配色 = 清掉单独改过的
              <button key={p.id} type="button" className="tchip rc-preset" aria-pressed={preset === p.id}
                onClick={() => commit({ preset: p.id })}>
                <span className="rc-swatches" aria-hidden="true">
                  {ROLE_KEYS.map((r) => <span key={r} style={{ background: paletteColors(p, theme, style)[r] }} />)}
                </span>
                {t(`roleColors.preset.${p.id}`)}
              </button>
            ))}
          </div>
        </div>
        <div className="set-row wrap rc-row" data-setting-id="appearance.role-colors">
          <span className="rc-label">{t('roleColors.perRole')}</span>
          <div className="grow col rc-roles-col">
          <div className="rc-roles">
            {ROLE_KEYS.map((r) => {
              const name = t(`step.${r}`);
              return (
                <span key={r} className={`rc-role${draft?.[r] ? ' edited' : ''}`}>
                  <ColorSwatch value={solids[r]} label={t('roleColors.pick', { role: name })} onChange={(hex) => commit({ ...draft, [r]: hex }, 300)} />
                  {name}
                </span>
              );
            })}
          </div>
          <span className="small muted">{t('roleColors.perRoleHint')}</span>
          </div>
        </div>
        <div className="set-row wrap rc-row" data-setting-id="appearance.role-preview">
          <span className="rc-label">{t('roleColors.preview')}</span>
          <div className="rc-preview grow" aria-hidden="true">
            {ROLE_KEYS.map((r, i) => {
              const name = t(`step.${r}`);
              const agent = agentFor(i);
              return (
                <div key={r} className="rc-preview-col">
                  <span className={`step-pill ${r}`}>
                    <span className="logo"><AgentIcon agent={agent} size={16} /></span>
                    <span className={`dot ${r}`} />
                    <span className="role-name">{name}</span>
                  </span>
                  <div className={`fm-node r-${r}`}>
                    <span className="fm-logo"><AgentIcon agent={agent} size={18} /></span>
                    <span className="fm-text">
                      <span className="fm-role"><span className={`dot ${r}`} /><span className="ellipsis">{name}</span></span>
                      <span className="fm-model ellipsis">{agentName(agent) ?? agent}</span>
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </section>
  );
}
