// agent 消息里的链接在哪打开（不依赖界面，测试里直接用）。
import type { LinkTarget } from '../../shared/types.ts';

/** 172.16.0.0 – 172.31.255.255、10.x、192.168.x 这些内网地址 */
const privateV4 = (h: string) => {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  if (m.slice(1).some((x) => Number(x) > 255)) return false;
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || h === '0.0.0.0';
};

/** 本机或局域网的 http(s) 地址：localhost、127.*、0.0.0.0、[::1]、*.localhost、*.local、内网 IPv4 */
export function isLocalAddress(url: string): boolean {
  try {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol)) return false;
    const h = u.hostname.toLowerCase();
    return h === 'localhost' || h === '[::1]' || h === '::1' || h.endsWith('.localhost') || h.endsWith('.local') || privateV4(h);
  } catch { return false; }
}

/**
 * 这个链接要不要在右侧面板里打开（否则交给系统浏览器）。
 * invert：按着 Ctrl / Cmd 点的，面板和系统浏览器对调。非 http(s) 的一律不进面板。
 */
export function linkOpensInPanel(url: string, target: LinkTarget | undefined, invert = false): boolean {
  if (!/^https?:\/\//i.test(url)) return false;
  const t = target ?? 'local-panel';
  const panel = t === 'panel' ? true : t === 'system' ? false : isLocalAddress(url);
  return invert ? !panel : panel;
}
