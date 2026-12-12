import { useT } from './i18n.ts';
import { useDocTheme } from './SettingsRoleColors.tsx';
import { STYLE_SWATCH, THEME_STYLES, type ThemeStyle } from './themes.ts';

/** 主题选择（设置 → 外观、引导的“外观”一步）：每个按钮前面一个三色小色块，颜色跟着当前亮暗 */
export function StylePicker({ value, onChange, labelledBy }: { value: ThemeStyle; onChange: (v: ThemeStyle) => void; labelledBy?: string }) {
  const { t } = useT();
  const doc = useDocTheme();
  return (
    <div className="seg keep" role="group" aria-labelledby={labelledBy}>
      {THEME_STYLES.map((x) => (
        <button key={x} type="button" aria-pressed={value === x} onClick={() => onChange(x)}>
          <span className="style-sw" aria-hidden="true">{STYLE_SWATCH[x][doc].map((c, i) => <i key={i} style={{ background: c }} />)}</span>
          {t(`style.${x}`)}
        </button>
      ))}
    </div>
  );
}
