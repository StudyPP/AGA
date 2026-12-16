// 快捷键：命令表、组合键的写法和显示。纯函数，不碰 DOM（测试直接用）。
// 组合键存成和系统无关的写法：Mod = Mac 上 ⌘、其他系统 Ctrl；Ctrl = Mac 上 ⌃（Control）；Alt = ⌥；Shift = ⇧。
// 修饰键按 Mod、Ctrl、Alt、Shift 的顺序，最后是键名，如 Mod+Shift+K、Ctrl+Tab、Mod+[。
import { SHORTCUT_COMBO_RE, SHORTCUT_MAX } from '../../shared/types.ts';

export type ShortcutGroup = 'general' | 'tasks' | 'input' | 'workspace';
export const SHORTCUT_GROUPS: ShortcutGroup[] = ['general', 'tasks', 'input', 'workspace'];

export interface ShortcutCommand {
  id: string;
  group: ShortcutGroup;
  /** 默认的组合键（空 = 默认不分配） */
  defaults: string[];
  /** 什么时候能用（i18n 键 sc.ctx.*） */
  contextNote?: string;
  /** 不能改的（数字键跳转、缩放） */
  fixed?: true;
  /** 由别处处理（Electron 菜单 / zoom.ts），这里只列出来、参与冲突检查 */
  native?: true;
  /** 按住不放时重复触发（上一个 / 下一个之类）；其余的只认第一下 */
  repeat?: true;
  /** 设置里显示成这样（Mod+1…9 合成一行） */
  display?: string;
  /** 焦点在终端里也归应用（Windows / Linux 上普通的 Ctrl+字母留给 shell，见 terminalKeys.ts） */
  inTerminal?: true;
}

const digits = Array.from({ length: 9 }, (_, i) => `Mod+${i + 1}`);

/** 名字是 i18n 的 sc.cmd.<id> */
export const SHORTCUTS: ShortcutCommand[] = [
  // 通用
  { id: 'app.settings', group: 'general', defaults: ['Mod+,'] },
  { id: 'app.shortcuts', group: 'general', defaults: ['Mod+/'] },
  { id: 'app.open-folder', group: 'general', defaults: ['Mod+O'] },
  { id: 'nav.back', group: 'general', defaults: ['Mod+['], repeat: true },
  { id: 'nav.forward', group: 'general', defaults: ['Mod+]'], repeat: true },
  { id: 'nav.sidebar', group: 'general', defaults: ['Mod+B', 'Mod+Shift+S'] },
  // ⌘⇧= / Ctrl+Shift+=（就是 ⌘+）：Mac 菜单里有个隐藏的 CmdOrCtrl+Plus，Windows 上 zoom.ts 也认 +
  { id: 'view.zoom-in', group: 'general', defaults: ['Mod+=', 'Mod+Shift+='], fixed: true, native: true },
  { id: 'view.zoom-out', group: 'general', defaults: ['Mod+-'], fixed: true, native: true },
  { id: 'view.zoom-reset', group: 'general', defaults: ['Mod+0'], fixed: true, native: true },
  // 任务（Codex 里的“对话”）
  { id: 'task.new', group: 'tasks', defaults: ['Mod+N', 'Mod+Shift+O'] },
  { id: 'task.search', group: 'tasks', defaults: [] },
  { id: 'task.prev', group: 'tasks', defaults: ['Ctrl+Shift+Tab', 'Mod+Shift+['], repeat: true },
  { id: 'task.next', group: 'tasks', defaults: ['Ctrl+Tab', 'Mod+Shift+]'], repeat: true },
  { id: 'task.goto', group: 'tasks', defaults: digits, fixed: true, display: 'Mod+1–9' },
  { id: 'task.pin', group: 'tasks', defaults: ['Mod+Alt+P'] },
  { id: 'task.rename', group: 'tasks', defaults: ['Mod+Alt+R'] },
  { id: 'task.stop', group: 'tasks', defaults: [], contextNote: 'running' },
  // 输入和流程
  { id: 'composer.model', group: 'input', defaults: ['Ctrl+Shift+M'] },
  { id: 'nav.flows', group: 'input', defaults: ['Mod+Shift+F'] },
  { id: 'flow.prev-step', group: 'input', defaults: ['['], contextNote: 'flow', repeat: true },
  { id: 'flow.next-step', group: 'input', defaults: [']'], contextNote: 'flow', repeat: true },
  // agent 地图：正在跑的（或正在看的、焦点所在的）那一步启动的子 agent
  { id: 'agentmap.open', group: 'input', defaults: ['Mod+Shift+A'], contextNote: 'task' },
  // 工作区（右侧面板）
  { id: 'panel.toggle', group: 'workspace', defaults: ['Mod+J'], contextNote: 'taskOrNew' },
  { id: 'panel.tree', group: 'workspace', defaults: ['Mod+Shift+E'], contextNote: 'task' },
  { id: 'panel.changes', group: 'workspace', defaults: ['Ctrl+Shift+G'], contextNote: 'task' },
  // 重新打开刚关掉的面板标签（和浏览器一样）；终端里的 Ctrl+Shift+T 留给终端
  { id: 'panel.reopen', group: 'workspace', defaults: ['Mod+Shift+T'], contextNote: 'task' },
  // 终端：Mac 上也是 ⌃`（⌘` 是系统切换窗口）
  { id: 'panel.terminal', group: 'workspace', defaults: ['Ctrl+`'], contextNote: 'taskOrNew', inTerminal: true },
  { id: 'terminal.new', group: 'workspace', defaults: ['Ctrl+Shift+`'], contextNote: 'taskOrNew', inTerminal: true },
  // 源代码管理：提交只在提交说明输入框里由 CommitBox 自己处理（这里列出来显示、参与冲突检查），不和输入框的发送键抢
  { id: 'git.commit', group: 'workspace', defaults: ['Mod+Enter'], fixed: true, contextNote: 'git' },
  { id: 'git.refresh', group: 'workspace', defaults: [], contextNote: 'gitView' },
];

export const commandOf = (id: string) => SHORTCUTS.find((c) => c.id === id);

export type Overrides = Record<string, string[]> | undefined | null;

// ---------- 组合键 ----------

const MOD_ORDER = ['Mod', 'Ctrl', 'Alt', 'Shift'] as const;
type ModName = (typeof MOD_ORDER)[number];

export interface ParsedCombo { mods: Set<ModName>; key: string }

export function parseCombo(combo: string): ParsedCombo {
  const parts = combo.split('+');
  const key = parts.pop() ?? '';
  const mods = new Set(parts.filter((p): p is ModName => (MOD_ORDER as readonly string[]).includes(p)));
  return { mods, key };
}

const build = (mods: Set<ModName>, key: string) => [...MOD_ORDER.filter((m) => mods.has(m)), key].join('+');

/** 这个系统上实际按的键：Windows / Linux 上 Ctrl 和 Mod 是同一个键，都写成 Mod */
export function canonicalCombo(combo: string, isMac: boolean): string {
  const { mods, key } = parseCombo(combo);
  if (!isMac && mods.delete('Ctrl')) mods.add('Mod');
  return build(mods, key);
}

/** 两个组合键在这个系统上是不是同一组键 */
export const comboMatches = (a: string, b: string, isMac: boolean) => canonicalCombo(a, isMac) === canonicalCombo(b, isMac);

export const isValidCombo = (combo: string) => combo.length <= 40 && SHORTCUT_COMBO_RE.test(combo);

/**
 * 有没有 Mod / Ctrl / Alt（在输入框里只认这种，单独的 [ 照样能打字）。
 * Mac 上 ⌥ 不算：⌥ 加字母打出 é ø 这些字符，⌥ 加方向键 / 退格按词移动、删除
 */
export const hasCommandModifier = (combo: string, isMac = false) => {
  const { mods } = parseCombo(combo);
  return mods.has('Mod') || mods.has('Ctrl') || (!isMac && mods.has('Alt'));
};

// 不是 ASCII 字符时（⌥ 打出的符号、俄文、死键）按键的位置
const CODE_KEYS: Record<string, string> = {
  BracketLeft: '[', BracketRight: ']', Comma: ',', Period: '.', Slash: '/', Backslash: '\\', IntlBackslash: '\\',
  Semicolon: ';', Quote: "'", Backquote: '`', Minus: '-', Equal: '=',
  NumpadAdd: '=', NumpadSubtract: '-', NumpadDecimal: '.', NumpadDivide: '/', NumpadEnter: 'Enter',
  Space: 'Space', Tab: 'Tab', Enter: 'Enter', Escape: 'Escape', Backspace: 'Backspace', Delete: 'Delete', Insert: 'Insert',
  Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown',
  ArrowUp: 'ArrowUp', ArrowDown: 'ArrowDown', ArrowLeft: 'ArrowLeft', ArrowRight: 'ArrowRight',
};
// 有名字的键（e.key）
const NAMED_KEYS: Record<string, string> = {
  ' ': 'Space', Spacebar: 'Space', Esc: 'Escape', Del: 'Delete', Up: 'ArrowUp', Down: 'ArrowDown', Left: 'ArrowLeft', Right: 'ArrowRight',
  Tab: 'Tab', Enter: 'Enter', Escape: 'Escape', Backspace: 'Backspace', Delete: 'Delete', Insert: 'Insert',
  Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown',
  ArrowUp: 'ArrowUp', ArrowDown: 'ArrowDown', ArrowLeft: 'ArrowLeft', ArrowRight: 'ArrowRight',
};
// 美式键盘上按 Shift 打出来的标点 → 那个键本身
const SHIFTED: Record<string, string> = {
  '{': '[', '}': ']', '<': ',', '>': '.', '?': '/', '|': '\\', ':': ';', '"': "'", '~': '`', '_': '-', '+': '=',
};
// 能用的标点，和它在美式键盘上的位置
const PUNCT_CODE: Record<string, string> = {
  '[': 'BracketLeft', ']': 'BracketRight', ',': 'Comma', '.': 'Period', '/': 'Slash', '\\': 'Backslash',
  ';': 'Semicolon', "'": 'Quote', '`': 'Backquote', '-': 'Minus', '=': 'Equal',
};
const MODIFIER_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'AltGraph', 'CapsLock', 'OS', 'Fn', 'Hyper', 'Super']);

/** 键盘事件里用到的字段（测试里可以直接传对象） */
export interface KeyLike { key: string; code?: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean }

/** 按下的是不是只有修饰键 */
export const isModifierKey = (e: Pick<KeyLike, 'key'>) => MODIFIER_KEYS.has(e.key);

/** 按住的修饰键（录制时预览用） */
export function heldMods(e: KeyLike, isMac: boolean): string[] {
  const m = new Set<ModName>();
  if (isMac ? e.metaKey : e.ctrlKey) m.add('Mod');
  if (isMac && e.ctrlKey) m.add('Ctrl');
  if (e.altKey) m.add('Alt');
  if (e.shiftKey) m.add('Shift');
  return MOD_ORDER.filter((x) => m.has(x));
}

/** 键名；可能改动 mods（这个布局上要 Shift 才打得出的标点去掉 Shift，美式的 Shift 标点补上 Shift） */
function keyName(e: KeyLike, mods: Set<ModName>): string | null {
  const k = e.key;
  const code = e.code ?? '';
  if (NAMED_KEYS[k]) return NAMED_KEYS[k];
  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(k)) return k;
  // 字母按字符本身（AZERTY / Dvorak 上按印着的字母算）
  if (/^[a-z]$/i.test(k)) return k.toUpperCase();
  if (/^[0-9]$/.test(k)) return k;
  if (k.length === 1 && k >= '!' && k <= '~') {
    const digit = /^Digit([0-9])$/.exec(code)?.[1];
    if (digit !== undefined) {
      // 数字键上的标点：- = 是缩放键（AZERTY 的 - 在 6 上）；要 Shift 才打得出的标点按字符（德文 ⇧7 是 /）；
      // 其余按数字（⇧1 是 !，AZERTY 不按 Shift 时是 & é " ' 这些）
      if (PUNCT_CODE[k] && (k === '-' || k === '=' || mods.has('Shift'))) { mods.delete('Shift'); return k; }
      return digit;
    }
    if (PUNCT_CODE[k]) {
      // 不在美式键盘的位置上、又按着 Shift：这个布局要 Shift 才打得出来，算成不带 Shift 的
      if (code && code !== PUNCT_CODE[k] && !code.startsWith('Numpad') && code !== 'IntlBackslash') mods.delete('Shift');
      return k;
    }
    // 小键盘的 + 不用 Shift，和 = 算一个（放大）
    if (SHIFTED[k]) { if (!code.startsWith('Numpad')) mods.add('Shift'); return SHIFTED[k]; }
    // 别的符号（德文 #、法文 ! $ 之类）没有对应的键名
    return null;
  }
  // 不是 ASCII（⌥ 打出的符号、俄文、德文 ü、死键）：带 Mod / Ctrl / Alt 时按键的位置；不带就是在打字
  if (!mods.has('Mod') && !mods.has('Ctrl') && !mods.has('Alt')) return null;
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^(Digit|Numpad)[0-9]$/.test(code)) return code.slice(-1);
  return CODE_KEYS[code] ?? null;
}

/**
 * 键盘事件 → 组合键。按印在键上的字符算（e.key）：这样德文键盘上的 ⌘- 还是缩小、法文键盘上的 ⌘, 还是设置；
 * Shift 打出的 { ! 这些换回原来的键（Shift+[、Shift+1）。字符不是 ASCII 时（⌥ 组合、俄文布局）才看键的位置（e.code）。
 * 只按了修饰键、或者认不出的键返回 null；Windows / Linux 上的 Win 键不算。
 */
export function eventToCombo(e: KeyLike, isMac: boolean): string | null {
  if (isModifierKey(e)) return null;
  if (!isMac && e.metaKey) return null;
  const mods = new Set(heldMods(e, isMac) as ModName[]);
  const key = keyName(e, mods);
  if (!key) return null;
  const combo = build(mods, key);
  return isValidCombo(combo) ? combo : null;
}

const MAC_MODS: Record<ModName, string> = { Ctrl: '⌃', Alt: '⌥', Shift: '⇧', Mod: '⌘' };
const MAC_ORDER: ModName[] = ['Ctrl', 'Alt', 'Shift', 'Mod'];
const MAC_KEYS: Record<string, string> = {
  ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→', Enter: '↩', Backspace: '⌫', Delete: '⌦', Escape: 'Esc',
  Tab: 'Tab', Space: 'Space', PageUp: 'PgUp', PageDown: 'PgDn',
};
const WIN_KEYS: Record<string, string> = {
  ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→', Escape: 'Esc', Delete: 'Del', Insert: 'Ins',
  PageUp: 'PgUp', PageDown: 'PgDn',
};

/** 显示用的每个键：Mac 上修饰键是符号（⌃ ⌥ ⇧ ⌘ 的顺序），其他系统是 Ctrl Alt Shift */
export function formatCombo(combo: string, isMac: boolean): string[] {
  const { mods, key } = parseCombo(combo);
  if (isMac) return [...MAC_ORDER.filter((m) => mods.has(m)).map((m) => MAC_MODS[m]), MAC_KEYS[key] ?? key];
  const out: string[] = [];
  if (mods.has('Mod') || mods.has('Ctrl')) out.push('Ctrl');
  if (mods.has('Alt')) out.push('Alt');
  if (mods.has('Shift')) out.push('Shift');
  return [...out, WIN_KEYS[key] ?? key];
}

/** 一行文字：⌘⇧K / Ctrl+Shift+K（提示） */
export const comboText = (combo: string, isMac: boolean) => formatCombo(combo, isMac).join(isMac ? '' : '+');

/** 只给 Mac 的修饰键和方向键这些符号用等宽字体（字母、Ctrl、Tab 用界面字体，一组键里不混两种字体） */
export const isGlyph = (label: string) => /^[⌘⌥⇧⌃↑↓←→↩⌫⌦]$/.test(label);

const SPOKEN_MAC: Record<ModName, string> = { Ctrl: 'Control', Alt: 'Option', Shift: 'Shift', Mod: 'Command' };
const SPOKEN_KEYS: Record<string, string> = {
  ArrowUp: 'Up Arrow', ArrowDown: 'Down Arrow', ArrowLeft: 'Left Arrow', ArrowRight: 'Right Arrow', PageUp: 'Page Up', PageDown: 'Page Down',
};

/** 读屏用的说法：Command Shift K / Ctrl Shift K（⌃ ↩ ⌫ 这些符号读屏不一定念得出来） */
export function comboSpoken(combo: string, isMac: boolean): string {
  const { mods, key } = parseCombo(combo);
  const k = SPOKEN_KEYS[key] ?? (isMac && key === 'Enter' ? 'Return' : isMac && key === 'Backspace' ? 'Delete' : key);
  if (isMac) return [...MAC_ORDER.filter((m) => mods.has(m)).map((m) => SPOKEN_MAC[m]), k].join(' ');
  return [...formatCombo(combo, false).slice(0, -1), k].join(' ');
}

/** 搜索用：符号、读法和常见简写（Mac 上搜 cmd / opt / ctrl 也找得到） */
export function comboSearchText(combo: string, isMac: boolean): string {
  const out = [comboText(combo, isMac), comboSpoken(combo, isMac)];
  if (isMac) {
    const { mods } = parseCombo(combo);
    if (mods.has('Mod')) out.push('cmd');
    if (mods.has('Ctrl')) out.push('ctrl');
    if (mods.has('Alt')) out.push('opt alt');
  }
  return out.join(' ');
}

// ---------- 生效的组合键 ----------

/** 设置里存的覆盖值是不是这个命令的（防原型链上的同名属性） */
function overrideOf(o: Overrides, id: string): string[] | undefined {
  if (!o || typeof o !== 'object' || !Object.prototype.hasOwnProperty.call(o, id)) return undefined;
  const v = o[id];
  return Array.isArray(v) ? v.filter((x) => typeof x === 'string' && isValidCombo(x)).slice(0, SHORTCUT_MAX) : undefined;
}

/** 生效的组合键：默认值，被设置里的覆盖（空数组 = 不分配）；不能改的总是默认值 */
export function effectiveBindings(cmd: ShortcutCommand, o: Overrides): string[] {
  if (cmd.fixed) return cmd.defaults;
  return overrideOf(o, cmd.id) ?? cmd.defaults;
}

export const isCustomised = (cmd: ShortcutCommand, o: Overrides) => !cmd.fixed && overrideOf(o, cmd.id) !== undefined;

/** 所有命令生效的组合键 */
export function resolveBindings(o: Overrides): Record<string, string[]> {
  return Object.fromEntries(SHORTCUTS.map((c) => [c.id, effectiveBindings(c, o)]));
}

/** 这组键已经给了哪个命令（不算 except） */
export function findConflict(combo: string, except: string, o: Overrides, isMac: boolean): ShortcutCommand | null {
  const k = canonicalCombo(combo, isMac);
  return SHORTCUTS.find((c) => c.id !== except && effectiveBindings(c, o).some((b) => canonicalCombo(b, isMac) === k)) ?? null;
}

/**
 * 嵌在 VS Code 里（侧边栏那个对话）还管用的命令：焦点在 AGA 里时它们先于 VS Code 的快捷键生效，
 * 所以设置里留着这几条，能看、能改、能清掉。其余的在那里没有对应的东西（AGA 的侧栏、面板、终端、Git）。
 */
const EMBED_SHORTCUT_IDS = new Set(['task.new', 'task.pin', 'task.stop', 'composer.model', 'nav.flows', 'flow.prev-step', 'flow.next-step']);
export const shortcutInEmbed = (id: string) => EMBED_SHORTCUT_IDS.has(id);

/** 按下的组合键对应的命令（native 的不算：菜单 / zoom.ts 自己处理） */
export function matchCommands(combo: string, o: Overrides, isMac: boolean): { cmd: ShortcutCommand; binding: string }[] {
  const k = canonicalCombo(combo, isMac);
  const out: { cmd: ShortcutCommand; binding: string }[] = [];
  for (const c of SHORTCUTS) {
    if (c.native) continue;
    const b = effectiveBindings(c, o).find((x) => canonicalCombo(x, isMac) === k);
    if (b) out.push({ cmd: c, binding: b });
  }
  return out;
}

/** 存回设置的值：和默认一样（在这个系统上是同一组键）时返回 null（去掉覆盖） */
export function overrideValue(cmd: ShortcutCommand, list: string[], isMac: boolean): string[] | null {
  const same = list.length === cmd.defaults.length && list.every((x, i) => comboMatches(x, cmd.defaults[i], isMac));
  return same ? null : list;
}

/** Linux 桌面自己占用的键：开终端、锁屏、注销、切工作区、运行命令、切窗口 */
const LINUX_RESERVED = [
  'Mod+Alt+T', 'Mod+Alt+Delete', 'Mod+Alt+L',
  'Mod+Alt+ArrowUp', 'Mod+Alt+ArrowDown', 'Mod+Alt+ArrowLeft', 'Mod+Alt+ArrowRight',
  'Alt+F2', 'Alt+Tab',
];

/** 系统或编辑要用的键：复制粘贴、撤销、退出、关窗口等。不允许分配；linux 时再加上 Linux 桌面占用的键 */
export function reservedReason(combo: string, isMac: boolean, linux = false): 'system' | 'typing' | null {
  const c = canonicalCombo(combo, isMac);
  const sys = ['Mod+C', 'Mod+V', 'Mod+X', 'Mod+A', 'Mod+Z', 'Mod+Shift+Z', 'Mod+Y', 'Mod+W', 'Mod+Q', 'Mod+R'];
  const mac = ['Mod+H', 'Mod+M', 'Mod+Alt+H', 'Mod+Alt+I', 'Ctrl+Mod+F', 'Mod+Shift+/'];
  // Ctrl+Shift+-（Ctrl+_）：zoom.ts 当缩小处理，在这之前就拿走了
  const win = ['Mod+Shift+I', 'Alt+F4', 'Mod+Shift+-'];
  const own = isMac ? mac : linux ? [...win, ...LINUX_RESERVED] : win;
  if ([...sys, ...own].some((x) => canonicalCombo(x, isMac) === c)) return 'system';
  // 单独按 Tab / Enter / 空格 / Esc / 退格这些：要留给焦点移动、打字和录制
  if (/^(Shift\+)?(Tab|Enter|Space|Escape|Backspace|Delete)$/.test(c)) return 'typing';
  // 只有 Shift 加一个字符：就是打字
  if (/^Shift\+([A-Z0-9]|[[\];',./\\`=-])$/.test(c)) return 'typing';
  // Mac 上 ⌥ / ⌥⇧ 加字符是打 é ø π 这些字符，⌥ 加方向键、退格是按词移动和删除
  if (isMac && /^(Alt\+)(Shift\+)?([A-Z0-9]|[[\];',./\\`=-]|Arrow(Up|Down|Left|Right)|Backspace|Delete)$/.test(c)) return 'typing';
  return null;
}
