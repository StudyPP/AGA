import { useT } from './i18n.ts';
import { useDocTheme } from './SettingsRoleColors.tsx';
import { STYLE_SWATCH, THEME_STYLES, type ThemeStyle } from './themes.ts';
import { hostCan, setHostColors, useHostColors } from './embed.ts';

/** “VS Code”那一项的色块：直接用它的主题变量（嵌入时写在根元素上），还没收到时是灰的 */
const HOST_SWATCH = ['var(--vscode-editor-background, var(--host-seed-bg, #808080))', 'var(--vscode-button-background, #808080)', 'var(--vscode-textLink-foreground, #808080)'];

/**
 * 主题选择（设置 → 外观、引导的“外观”一步）：每个按钮前面一个三色小色块，颜色跟着当前亮暗。
 * 嵌在新版 VS Code 插件里时最前面多一项“VS Code”（跟随它的颜色，默认就是它）：选了它，AGA 自己的主题先不用（存着的不改）；
 * 选回 AGA 的哪一套就不再跟随
 */
export function StylePicker({ value, onChange, labelledBy }: { value: ThemeStyle; onChange: (v: ThemeStyle) => void; labelledBy?: string }) {
  const { t } = useT();
  const doc = useDocTheme();
  const host = useHostColors();
  const canHost = hostCan('theme-vars');
  return (
    <div className="seg keep" role="group" aria-labelledby={labelledBy}>
      {canHost && (
        <button type="button" aria-pressed={host} onClick={() => setHostColors(true)}>
          <span className="style-sw" aria-hidden="true">{HOST_SWATCH.map((c, i) => <i key={i} style={{ background: c }} />)}</span>
          {t('style.vscode')}
        </button>
      )}
      {THEME_STYLES.map((x) => (
        <button key={x} type="button" aria-pressed={!host && value === x} onClick={() => { if (canHost) setHostColors(false); onChange(x); }}>
          <span className="style-sw" aria-hidden="true">{STYLE_SWATCH[x][doc].map((c, i) => <i key={i} style={{ background: c }} />)}</span>
          {t(`style.${x}`)}
        </button>
      ))}
    </div>
  );
}
