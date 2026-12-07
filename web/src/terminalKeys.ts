// 终端里按键归谁：xterm（shell）、应用快捷键，还是复制 / 粘贴。纯函数，不碰 DOM（测试直接用）。
// Windows / Linux 上普通的 Ctrl+字母是 shell 的（Ctrl+B 是 readline / tmux、Ctrl+J、Ctrl+N…），
// 只有 Ctrl+Shift 组合、标了 inTerminal 的命令和缩放键交给应用；Mac 上 ⌘ 组合都给应用。
import { canonicalCombo, parseCombo, type KeyLike, type ShortcutCommand } from './shortcuts.ts';

export type TermKeyAction = 'copy' | 'paste-native' | 'bypass' | 'xterm';

export interface TermKeyCtx {
  isMac: boolean;
  /** 终端里有选中的文字 */
  hasSelection: boolean;
  /** eventToCombo 的结果（认不出时为 null） */
  combo: string | null;
  /** 这组键对应的应用命令（matchCommands 的结果） */
  matched: ShortcutCommand[];
}

// 缩放键：zoom.ts / Mac 菜单自己处理，不进 matchCommands
const ZOOM = ['Mod+=', 'Mod+Shift+=', 'Mod+-', 'Mod+0'];

/**
 * 这次按键怎么处理：
 * copy = 复制选中的文字（调用方拦下按键；Ctrl+C 复制后清掉选区）；
 * paste-native = 交给浏览器的原生粘贴（xterm 从 paste 事件里拿，带 bracketed paste）；
 * bypass = xterm 不管，冒泡给全局快捷键；xterm = 照常给 shell。
 */
export function terminalKeyAction(e: KeyLike, ctx: TermKeyCtx): TermKeyAction {
  const { isMac, hasSelection, combo, matched } = ctx;
  if (!combo) return 'xterm';
  const c = canonicalCombo(combo, isMac);
  if (!isMac) {
    // 复制：Ctrl+Shift+C 总是；Ctrl+C 有选区时复制，没有时是中断（^C）
    if (c === 'Mod+Shift+C') return 'copy';
    if (c === 'Mod+C' && hasSelection) return 'copy';
    // 粘贴：不拦，让浏览器触发 paste 事件
    if (c === 'Mod+V' || c === 'Mod+Shift+V' || c === 'Shift+Insert') return 'paste-native';
  }
  if (ZOOM.includes(c)) return 'bypass';
  for (const cmd of matched) {
    if (cmd.inTerminal) return 'bypass';
    const { mods } = parseCombo(c);
    if (isMac ? mods.has('Mod') : mods.has('Mod') && mods.has('Shift')) return 'bypass';
  }
  // ⌘C / ⌘V 走 Mac 编辑菜单，xterm 自己听 copy / paste
  return 'xterm';
}

/**
 * 粘贴、大段输入按 64 KB 切开发（服务端一帧最多 1 MiB）。
 * 只在 UTF-8 字符边界切：Windows 上服务端每帧单独解码，切在字符中间会变成乱码
 */
export function chunkBytes(b: Uint8Array, size = 64 * 1024): Uint8Array[] {
  if (b.length <= size) return [b];
  const out: Uint8Array[] = [];
  let i = 0;
  while (i < b.length) {
    let end = Math.min(b.length, i + size);
    // 往回退到不是续字节（10xxxxxx）的位置；一个字符最多 4 字节，退不到就照原样切
    let e = end;
    while (e < b.length && e > i && (b[e] & 0xc0) === 0x80) e--;
    if (e > i) end = e;
    out.push(b.subarray(i, end));
    i = end;
  }
  return out;
}

/** 断线重连的等待：0.5、1、2、4、8 秒，最多 10 秒 */
export const backoffMs = (attempt: number) => Math.min(10_000, 500 * 2 ** Math.max(0, attempt));

/** 渲染端的流控：写进 xterm 还没处理完的字节超过 2 MiB 叫服务端暂停，降到 256 KiB 以下再继续 */
export const FLOW_HIGH = 2 * 1024 * 1024;
export const FLOW_LOW = 256 * 1024;
export function flowSignal(pending: number, paused: boolean): 'pause' | 'resume' | null {
  if (!paused && pending > FLOW_HIGH) return 'pause';
  if (paused && pending < FLOW_LOW) return 'resume';
  return null;
}

/** 合法的终端大小（fit 量出来可能是 NaN / 0） */
export function validDims(d: { cols: number; rows: number } | undefined | null): d is { cols: number; rows: number } {
  return !!d && Number.isFinite(d.cols) && Number.isFinite(d.rows) && d.cols >= 2 && d.rows >= 1;
}

/** 量不出来时按像素估：字宽约 0.6 个字号、行高约 1.2 个字号 */
export function estimateDims(w: number, h: number, fontSize: number): { cols: number; rows: number } {
  const cols = Math.floor(Math.max(0, w - 16) / (fontSize * 0.6));
  const rows = Math.floor(Math.max(0, h - 8) / (fontSize * 1.2));
  return { cols: Math.min(500, Math.max(20, cols || 80)), rows: Math.min(300, Math.max(5, rows || 24)) };
}

/** 只跟 http(s) 链接，而且要按着 Ctrl / ⌘ 点 */
export function termLinkOk(uri: string, e: { ctrlKey: boolean; metaKey: boolean }, isMac: boolean): boolean {
  if (!/^https?:\/\//i.test(uri)) return false;
  return isMac ? e.metaKey : e.ctrlKey;
}
