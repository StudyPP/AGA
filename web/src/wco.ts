// Linux 桌面版的标题栏按钮（window controls overlay）：可能在左边、右边或两边，宽度也和 Windows 的 132px 不同。
// 按实际位置设 --wco-left / --wco-right，styles.css 里只有 .desktop.linux 用它们；拿不到时用 Windows 的数值。

export interface WcoRect { x: number; y?: number; width: number; height?: number }

/** 按钮区左右各占多宽（CSS px）；没有标题栏区域（全屏、不支持）时为 null */
export function wcoInsets(rect: WcoRect | null | undefined, innerWidth: number): { left: number; right: number } | null {
  if (!rect || !rect.width) return null;
  return {
    left: Math.max(0, Math.round(rect.x)),
    right: Math.max(0, Math.round(innerWidth - rect.x - rect.width)),
  };
}

export function initWco() {
  const o = (navigator as any).windowControlsOverlay;
  const apply = () => {
    // getTitlebarAreaRect 是页面的 CSS px，已经算上缩放
    const r = wcoInsets(o?.visible ? o.getTitlebarAreaRect() : null, window.innerWidth);
    const root = document.documentElement.style;
    if (!r) { root.removeProperty('--wco-left'); root.removeProperty('--wco-right'); return; }
    root.setProperty('--wco-left', `${r.left}px`);
    root.setProperty('--wco-right', `${r.right}px`);
  };
  o?.addEventListener?.('geometrychange', apply);
  window.addEventListener('resize', apply);
  apply();
}
