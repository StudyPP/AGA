// 设置 › 终端里用到的小函数（不依赖界面和 xterm，测试直接用）
import type { ShellOption, TerminalShellSetting } from '../../shared/types.ts';
import { TERMINAL_FONT_FAMILY_MAX, TERMINAL_FONT_SIZE } from '../../shared/types.ts';

/** 回滚行数的几个档（服务端会夹到 1000–50000） */
export const SCROLLBACK_STEPS = [1000, 5000, 10000, 20000, 50000] as const;

/** 字体名：和服务端一样，不能有 ; { } < > 和控制字符，不超过 200 字 */
// eslint-disable-next-line no-control-regex
export const badFontFamily = (v: string) => v.length > TERMINAL_FONT_FAMILY_MAX || /[;{}<>\u0000-\u001f\u007f]/.test(v);

/** 字号加减一档，夹在范围里 */
export const stepFontSize = (cur: number | undefined, d: number) =>
  Math.min(TERMINAL_FONT_SIZE.max, Math.max(TERMINAL_FONT_SIZE.min, (cur ?? TERMINAL_FONT_SIZE.def) + d));

export interface ShellChoice { kind: TerminalShellSetting; opt?: ShellOption; missing: boolean }

/**
 * 下拉框里的 shell：服务端列的（没装的也列，界面上禁用）+ 自定义；
 * 存着的选项这台机器上没有（比如从 Windows 拷来的设置）时也留着，免得下拉框显示成别的。
 */
export function shellChoices(list: ShellOption[] | null, cur: TerminalShellSetting): ShellChoice[] {
  const out: ShellChoice[] = (list ?? []).map((o) => ({ kind: o.kind, opt: o, missing: !o.available }));
  if (!out.some((x) => x.kind === 'default')) out.unshift({ kind: 'default', missing: false });
  out.push({ kind: 'custom', missing: false });
  if (!out.some((x) => x.kind === cur)) out.splice(out.length - 1, 0, { kind: cur, missing: true });
  return out;
}
