import { useId } from 'react';

/*
 * AGA mark: three rounded bars chase each other round a triangle. Each one emerges from under
 * the previous bar and passes over the next (an impossible, Penrose-style cycle), and together
 * they read as an "A". Klein blue, lavender and Morandi blue-cyan stand for the three agents reviewing each other.
 * Geometry matches build/icon.svg (same coordinates and rotation, cropped viewBox, no ground / glow / shadow),
 * so it sits on a transparent background in both light and dark themes. The Klein blue bar follows the
 * theme (.aga-k* in styles.css): pure Klein on light, the lifted shade of the navy app icon on dark.
 */
export function LogoMark({ size = 22, title }: { size?: number; title?: string }) {
  const p = 'aga' + useId().replace(/[^a-zA-Z0-9_-]/g, '');
  return (
    <svg
      width={size}
      height={size}
      viewBox="203.9 185.7 644.7 644.7"
      role={title ? 'img' : undefined}
      aria-label={title}
      aria-hidden={title ? undefined : true}
      focusable="false"
      style={{ display: 'block', flex: 'none', overflow: 'visible' }}
    >
      <defs>
        <linearGradient id={`${p}g0`} gradientUnits="userSpaceOnUse" x1="526.3" y1="331.2" x2="757.6" y2="731.8"><stop offset="0" stopColor="#8F7CC4"/><stop offset=".5" stopColor="#B8A5E3"/><stop offset="1" stopColor="#D9CCF2"/></linearGradient>
        <linearGradient id={`${p}g1`} gradientUnits="userSpaceOnUse" x1="711.6" y1="652.2" x2="248.9" y2="652.2"><stop offset="0" stopColor="#62828A"/><stop offset=".5" stopColor="#8DAAB0"/><stop offset="1" stopColor="#BFD2D6"/></linearGradient>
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
        <path d="M340.9 652.2L572.3 251.5" stroke={`url(#${p}g2)`} />
        <path d="M340.9 652.2L430.5 497" stroke={`url(#${p}s2)`} />
        <path d="M340.9 652.2L572.3 251.5" stroke={`url(#${p}h2)`} />
        <path d="M711.6 652.2L248.9 652.2" stroke={`url(#${p}g1)`} />
        <path d="M711.6 652.2L532.4 652.2" stroke={`url(#${p}s1)`} />
        <path d="M711.6 652.2L248.9 652.2" stroke={`url(#${p}h1)`} />
        <path d="M526.3 331.2L757.6 731.8" stroke={`url(#${p}g0)`} />
        <path d="M526.3 331.2L615.9 486.4" stroke={`url(#${p}s0)`} />
        <path d="M526.3 331.2L757.6 731.8" stroke={`url(#${p}h0)`} />
        <g clipPath={`url(#${p}cyc)`}>
        <path d="M340.9 652.2L572.3 251.5" stroke={`url(#${p}g2)`} />
        <path d="M340.9 652.2L430.5 497" stroke={`url(#${p}s2)`} />
        <path d="M340.9 652.2L572.3 251.5" stroke={`url(#${p}h2)`} />
        </g>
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
