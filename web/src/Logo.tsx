import { useId } from 'react';

/*
 * AGA mark: three rounded bars chase each other round a triangle. Each one emerges from under
 * the previous bar and passes over the next (an impossible, Penrose-style cycle), and together
 * they read as an "A". Klein blue, lavender and Morandi blue-cyan stand for the three agents reviewing each other.
 * Geometry matches build/icon.svg (same coordinates and rotation, cropped viewBox, no ground / glow / shadow),
 * so it sits on a transparent background in both light and dark themes. The Klein blue bar follows the
 * theme (.aga-k* in styles.css): pure Klein on light, the lifted shade of the navy app icon on dark.
 * The lavender (.aga-l*) and blue-cyan (.aga-c*) bars are classes too, so a theme (themes/*.css) can recolour all three.
 */
/** draw：三条依次画出来（开场动画用，样式在 styles.css 的 .logo-draw） */
export function LogoMark({ size = 22, title, draw = false, flat = false }: { size?: number; title?: string; draw?: boolean; flat?: boolean }) {
  const p = 'aga' + useId().replace(/[^a-zA-Z0-9_-]/g, '');
  if (flat) return <FlatMark size={size} />;
  return (
    <svg
      width={size}
      height={size}
      viewBox="203.9 185.7 644.7 644.7"
      role={title ? 'img' : undefined}
      aria-label={title}
      aria-hidden={title ? undefined : true}
      focusable="false"
      className={draw ? 'logo-draw' : undefined}
      style={{ display: 'block', flex: 'none', overflow: 'visible' }}
    >
      <defs>
        <linearGradient id={`${p}g0`} gradientUnits="userSpaceOnUse" x1="526.3" y1="331.2" x2="757.6" y2="731.8"><stop offset="0" className="aga-l0"/><stop offset=".5" className="aga-l1"/><stop offset="1" className="aga-l2"/></linearGradient>
        <linearGradient id={`${p}g1`} gradientUnits="userSpaceOnUse" x1="711.6" y1="652.2" x2="248.9" y2="652.2"><stop offset="0" className="aga-c0"/><stop offset=".5" className="aga-c1"/><stop offset="1" className="aga-c2"/></linearGradient>
        <linearGradient id={`${p}g2`} gradientUnits="userSpaceOnUse" x1="340.9" y1="652.2" x2="572.3" y2="251.5"><stop offset="0" className="aga-k0"/><stop offset=".5" className="aga-k1"/><stop offset="1" className="aga-k2"/></linearGradient>
        <linearGradient id={`${p}s0`} gradientUnits="userSpaceOnUse" x1="574.8" y1="359.2" x2="634.9" y2="393.9"><stop offset="0" stopColor="#1A1830" stopOpacity=".28"/><stop offset=".3" stopColor="#1A1830" stopOpacity=".09"/><stop offset="1" stopColor="#05040F" stopOpacity="0"/></linearGradient>
        <linearGradient id={`${p}h0`} gradientUnits="userSpaceOnUse" x1="574.8" y1="303.2" x2="477.8" y2="359.2"><stop offset="0" stopColor="#fff" stopOpacity=".30"/><stop offset=".16" stopColor="#fff" stopOpacity=".1"/><stop offset=".5" stopColor="#fff" stopOpacity="0"/><stop offset="1" stopColor="#0A0820" stopOpacity=".16"/></linearGradient>
        <linearGradient id={`${p}s1`} gradientUnits="userSpaceOnUse" x1="663.1" y1="680.2" x2="603" y2="714.9"><stop offset="0" stopColor="#1A1830" stopOpacity=".28"/><stop offset=".3" stopColor="#1A1830" stopOpacity=".09"/><stop offset="1" stopColor="#05040F" stopOpacity="0"/></linearGradient>
        <linearGradient id={`${p}h1`} gradientUnits="userSpaceOnUse" x1="711.6" y1="596.2" x2="711.6" y2="708.2"><stop offset="0" stopColor="#fff" stopOpacity=".30"/><stop offset=".16" stopColor="#fff" stopOpacity=".1"/><stop offset=".5" stopColor="#fff" stopOpacity="0"/><stop offset="1" stopColor="#0A0820" stopOpacity=".16"/></linearGradient>
        <linearGradient id={`${p}s2`} gradientUnits="userSpaceOnUse" x1="340.9" y1="596.2" x2="340.9" y2="526.7"><stop offset="0" stopColor="#1A1830" stopOpacity=".28"/><stop offset=".3" stopColor="#1A1830" stopOpacity=".09"/><stop offset="1" stopColor="#05040F" stopOpacity="0"/></linearGradient>
        <linearGradient id={`${p}h2`} gradientUnits="userSpaceOnUse" x1="292.4" y1="624.2" x2="389.4" y2="680.2"><stop offset="0" stopColor="#fff" stopOpacity=".30"/><stop offset=".16" stopColor="#fff" stopOpacity=".1"/><stop offset=".5" stopColor="#fff" stopOpacity="0"/><stop offset="1" stopColor="#0A0820" stopOpacity=".16"/></linearGradient>
        <clipPath id={`${p}cyc`}>
          <circle cx="526.3" cy="331.2" r="140" />
        </clipPath>
      </defs>
      {/* rotated so the three outer bar tips point to 0°, 120° and 240° */}
      <g fill="none" strokeLinecap="round" strokeWidth="112" transform="rotate(-8.9 526.3 545.2)">
        <path d="M340.9 652.2L572.3 251.5" pathLength={1} className="bar2 base" stroke={`url(#${p}g2)`} />
        <path d="M340.9 652.2L430.5 497" pathLength={1} className="bar2" stroke={`url(#${p}s2)`} />
        <path d="M340.9 652.2L572.3 251.5" pathLength={1} className="bar2" stroke={`url(#${p}h2)`} />
        <path d="M711.6 652.2L248.9 652.2" pathLength={1} className="bar1 base" stroke={`url(#${p}g1)`} />
        <path d="M711.6 652.2L532.4 652.2" pathLength={1} className="bar1" stroke={`url(#${p}s1)`} />
        <path d="M711.6 652.2L248.9 652.2" pathLength={1} className="bar1" stroke={`url(#${p}h1)`} />
        <path d="M526.3 331.2L757.6 731.8" pathLength={1} className="bar0 base" stroke={`url(#${p}g0)`} />
        <path d="M526.3 331.2L615.9 486.4" pathLength={1} className="bar0" stroke={`url(#${p}s0)`} />
        <path d="M526.3 331.2L757.6 731.8" pathLength={1} className="bar0" stroke={`url(#${p}h0)`} />
        <g clipPath={`url(#${p}cyc)`}>
        <path d="M340.9 652.2L572.3 251.5" pathLength={1} className="bar2 base" stroke={`url(#${p}g2)`} />
        <path d="M340.9 652.2L430.5 497" pathLength={1} className="bar2" stroke={`url(#${p}s2)`} />
        <path d="M340.9 652.2L572.3 251.5" pathLength={1} className="bar2" stroke={`url(#${p}h2)`} />
        </g>
      </g>
    </svg>
  );
}

/*
 * 扁平版：每条只有一种颜色（.base，颜色由 CSS 决定），没有高光和阴影。
 * 每条下面垫一条更宽的背景色描边，交叉的地方留出一道缝，三条互相穿过的样子还在。
 */
const BAR = { 0: 'M526.3 331.2L757.6 731.8', 1: 'M711.6 652.2L248.9 652.2', 2: 'M340.9 652.2L572.3 251.5' } as const;
function FlatMark({ size }: { size: number }) {
  const bar = (k: 0 | 1 | 2) => (
    <>
      <path d={BAR[k]} className="gap" strokeWidth="150" />
      <path d={BAR[k]} className={`bar${k} base`} />
    </>
  );
  return (
    <svg width={size} height={size} viewBox="203.9 185.7 644.7 644.7" aria-hidden="true" focusable="false" className="logo-flat"
      style={{ display: 'block', flex: 'none', overflow: 'visible' }}>
      <g fill="none" strokeLinecap="round" strokeWidth="112" transform="rotate(-8.9 526.3 545.2)">
        {bar(2)}{bar(1)}{bar(0)}
        {/*
          顶上 bar2 压过 bar0：不用圆形裁剪（裁剪边落在 bar0 留的缝上，边缘抗锯齿会露出一道白线），
          而是从远离交叉处的地方再画一段 bar2 盖上去，段的起点下面就是 bar2 自己，接缝看不见。
          缝（背景色描边）从靠近交叉处开始，只在交叉处把 bar0 隔开。
        */}
        <path d="M466.3 435.1L572.3 251.5" className="gap" strokeWidth="150" />
        <path d="M436.3 487.1L572.3 251.5" className="bar2 base" />
      </g>
    </svg>
  );
}

export function Logo({ size = 22, withWordmark = false }: { size?: number; withWordmark?: boolean }) {
  if (!withWordmark) return <LogoMark size={size} title="AGA" />;
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
      <LogoMark size={size} />
      <span
        style={{
          fontWeight: 650,
          letterSpacing: '0.08em',
          color: 'currentColor',
          fontFamily: 'inherit',
          lineHeight: 1,
        }}
      >
        AGA
      </span>
    </span>
  );
}
