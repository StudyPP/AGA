// 界面嵌在别的程序里（VS Code 插件的侧边栏、编辑区标签页）时，界面和外壳之间的约定。界面和插件共用。
// 界面在 iframe 里，外壳是包着它的那一页：两边用 postMessage 传下面这些消息。

/**
 * 嵌入方式（网址参数 embed）：
 * - sidebar：窄栏，只有一个任务的对话、输入框和流程进度
 * - page：只显示一页（流程画布、设置、用量、插件），没有 AGA 自己的侧栏
 */
export type EmbedMode = 'sidebar' | 'page';
export const EMBED_MODES: readonly EmbedMode[] = ['sidebar', 'page'];

/** 网址参数名 */
export const EMBED_PARAM = 'embed';
/** 项目文件夹（外壳打开的那个；没有时界面让用户自己选） */
export const EMBED_PROJECT_PARAM = 'project';
/** 外壳现在是亮色还是暗色 */
export const EMBED_THEME_PARAM = 'theme';
/**
 * 外壳会做的事（逗号分开）。界面要用新加的消息前先看这里：多个窗口共用一个服务，
 * 还没重新加载的旧版插件也会加载到新版界面，它不认识的消息不会有回音
 */
export const EMBED_CAPS_PARAM = 'caps';
/**
 * pick-folder：认识 aga:pick-folder。
 * sign-in：认识 aga:sign-in（在外壳自己的终端里运行 agent 的登录命令）。
 * theme-vars：外壳会把 VS Code 的整套主题变量（--vscode-*）、主题种类、减少动画发过来（aga:theme 带 vars），
 * 也认识 aga:theme-request；网址上还带着 kind、bg、fg（第一次画出来时用的底色和字色）
 */
export type EmbedCap = 'pick-folder' | 'theme-vars' | 'sign-in' | 'scm';

export type EmbedTheme = 'dark' | 'light';
/** VS Code 的主题种类：hc = 高对比度 */
export type EmbedThemeKind = 'dark' | 'light' | 'hc-dark' | 'hc-light';
export const EMBED_THEME_KINDS: readonly EmbedThemeKind[] = ['dark', 'light', 'hc-dark', 'hc-light'];
/** 网址参数：主题种类、底色（侧边栏用侧边栏的底色，标签页用编辑器的）、字色。只在外壳有 theme-vars 时带 */
export const EMBED_KIND_PARAM = 'kind';
export const EMBED_BG_PARAM = 'bg';
export const EMBED_FG_PARAM = 'fg';

/** 两个界面（侧边栏和标签页）之间经外壳转交的事：它们不在同一个页面里，浏览器的存储也可能是分开的 */
export type EmbedRelay =
  /** 标签页的画布里点了“用这个流程”：侧边栏的输入框选上它 */
  | { kind: 'use-flow'; flowId: string }
  /** 侧边栏里点了“在画布里打开”：标签页打开这个流程（可能还没存过，所以带着整个流程） */
  | { kind: 'open-flow'; flowId: string; flow: unknown }
  /** 侧边栏里点了“模型设置…”：标签页的设置页切到这一组（两个界面不共用 sessionStorage，页面内的事件也传不过去） */
  | { kind: 'settings-tab'; tab: string; row?: string }
  /** 标签页的设置里改了配色、字号：侧边栏跟着改（这两项存在各自页面的浏览器存储里，不经过服务） */
  | { kind: 'look'; style?: string; fontScale?: number; hostColors?: boolean };

/** 外壳让侧边栏做的事（aga:command） */
export type EmbedCommand = 'new-task' | 'project-folders' | 'import-history';

/** 一次按键里外壳认快捷键要用的那几项 */
export interface EmbedKey {
  key: string; code: string; keyCode: number;
  ctrlKey: boolean; shiftKey: boolean; altKey: boolean; metaKey: boolean; repeat: boolean;
}

/** 界面 → 外壳 */
export type EmbedRequest =
  /** 界面加载好了，可以收消息了 */
  | { type: 'aga:ready' }
  /** 在外壳的编辑器里打开文件（path 是完整路径） */
  | { type: 'aga:open-file'; path: string; line?: number }
  /** 用系统浏览器打开网址 */
  | { type: 'aga:open-external'; url: string }
  /** 在标签页里打开一页（hash 是界面的页面地址，例如 #/flows） */
  | { type: 'aga:open-page'; hash: string; relay?: EmbedRelay }
  /** 复制到剪贴板（嵌入的页面自己写不了剪贴板） */
  | { type: 'aga:copy'; text: string }
  /** 界面没用上的组合键：交给外壳（焦点在界面里时外壳收不到按键，它的快捷键就都不管用了） */
  | { type: 'aga:key'; key: EmbedKey }
  /** 要用户确认（嵌入的页面里浏览器自己的确认框弹不出来） */
  | { type: 'aga:confirm'; id: number; text: string }
  /**
   * 选一个文件夹（项目的工作文件夹）：用外壳自己的文件夹对话框，远程窗口里浏览的是远程那台机器。
   * near = 从哪个文件夹开始（完整路径）；结果是 aga:pick-folder-result
   */
  | { type: 'aga:pick-folder'; id: number; near?: string }
  /**
   * 在外壳自己的终端里运行 agent 的登录命令（Antigravity 要在终端里粘贴浏览器给的验证码）。
   * file、args 是服务给的（在服务所在的机器上运行；VS Code 的终端和服务在同一台机器上）；外壳只认 agy login
   */
  /** 打开 VS Code 的源代码管理（回复里改动文件卡片的“查看改动”） */
  | { type: 'aga:open-changes' }
  | { type: 'aga:sign-in'; file: string; args: string[] }
  /** 转交给另一个界面 */
  | { type: 'aga:relay'; relay: EmbedRelay; focus?: boolean }
  /**
   * 任务完成、出错或在等回答：外壳用它自己的通知弹出来（嵌入的页面发不了系统通知）。
   * kind 'test' = 设置里的“发送测试”，没有 task。unlessFront：外壳的窗口在前台、AGA 的视图也看得见时不弹。
   * mine：界面认得这是这个窗口的任务（窗口的文件夹里的，或者在这个侧边栏里开过）；没带的话由外壳按它记着的
   * “这个窗口开过哪些任务”来定（窗口没开文件夹时界面会把所有任务的事都报过来，它自己重新加载后就不记得开过哪些了）。
   */
  | { type: 'aga:notify'; kind: 'done' | 'question' | 'failed' | 'test'; title: string; body: string; task?: string; unlessFront?: boolean; mine?: boolean }
  /** 打开外壳自己的设置（AGA 这个插件的那几项）、数据位置那一项，或者快捷键设置 */
  | { type: 'aga:host-settings'; what: 'settings' | 'data-folder' | 'keys' }
  /** 侧边栏现在开着哪个任务（hash 是 #/task/<id>，没开任务时是空的）：外壳重新加载界面时回到这里 */
  | { type: 'aga:view'; hash: string }
  /**
   * 要一次主题（theme-vars）：外壳那一页的脚本自己回 aga:theme，不转给插件（主题变量只在那一页上有）。
   * 界面一加载就要，不等 React 挂好：越早拿到，用 AGA 自己的颜色画出来的那一下越短
   */
  | { type: 'aga:theme-request' };

/** 外壳 → 界面 */
export type EmbedEvent =
  /**
   * 外壳的主题。theme 一直有（旧版界面只看它）；外壳有 theme-vars 时还带 kind、vars（VS Code 写在那一页 <html> 上的
   * 全部 --vscode-* 变量，名字不变）、reduceMotion。没带 vars 的消息不清掉已经用上的变量
   */
  | { type: 'aga:theme'; theme: EmbedTheme; kind?: EmbedThemeKind; vars?: Record<string, string>; reduceMotion?: boolean }
  | { type: 'aga:confirm-result'; id: number; ok: boolean }
  /** 选好的文件夹（完整路径）；取消了是 null */
  | { type: 'aga:pick-folder-result'; id: number; path: string | null }
  /** 外壳标题栏上的按钮、命令面板里的命令：new-task = 新任务；project-folders = 打开这个项目的工作文件夹；import-history = 导入这个项目的历史会话 */
  | { type: 'aga:command'; command: EmbedCommand }
  | { type: 'aga:relay'; relay: EmbedRelay };

export const EMBED_PREFIX = 'aga:';

/** 界面能直接打开的页面（web/src/App.tsx 的 readHash） */
export const EMBED_HASH_RE = /^(#\/(settings|plugins|flows|usage|task\/[\w-]+))?$/;

// ---------- 外壳的主题（theme-vars） ----------

export const asThemeKind = (v: unknown): EmbedThemeKind | null =>
  typeof v === 'string' && (EMBED_THEME_KINDS as readonly string[]).includes(v) ? (v as EmbedThemeKind) : null;

/** 主题种类 → 亮暗：高对比度的亮色算亮，其余算暗 */
export const themeOfKind = (k: EmbedThemeKind): EmbedTheme => (k === 'light' || k === 'hc-light' ? 'light' : 'dark');

/**
 * 网址上带的底色、字色：只认 #rgb / #rgba / #rrggbb / #rrggbbaa 和 rgb()、rgba()。
 * web/index.html 的预先脚本里有一份一样的（它在打包之外，引不了这里）
 */
export const SEED_COLOR_RE = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$|^rgba?\([\d.,\s%/]+\)$/i;
export const isSeedColor = (v: unknown): v is string => typeof v === 'string' && v.length <= 64 && SEED_COLOR_RE.test(v);

/** 外壳的主题变量：名字只能是 --vscode-…；别的（--fs、--user-plan、color……）不收 */
export const HOST_VAR_NAME_RE = /^--vscode-[\w-]{1,120}$/;
/**
 * 值里不能有的东西：能去加载东西的（url(、image(、image-set(、element(、paint(）、老 IE 的 expression、
 * 能结束一条声明或一段规则的（; { } < >）、反斜杠（CSS 转义能拼出 url(）、@、!（!important）、注释。
 * 引号和逗号要留着：字体列表里有（"Segoe UI", sans-serif）
 */
const HOST_BAD_VALUE_RE = /url\(|expression|image(-set)?\(|element\(|paint\(|[;{}<>\\@!]|\/\*/i;
export const HOST_VARS_MAX = 2000;
export const HOST_VALUE_MAX = 400;
export const HOST_TOTAL_MAX = 256 * 1024;

/**
 * 收下外壳发来的主题变量前过一遍：只要普通对象里名字、值都合规的那些，超过数量、总长就不再收。
 * 结果没有原型（不会碰到 __proto__ 这些），一个都没有时是 null。用的地方只能拿 style.setProperty 一个个设，不能拼成 CSS
 */
export function sanitizeHostVars(v: unknown): Record<string, string> | null {
  if (!v || typeof v !== 'object' || Array.isArray(v) || Object.getPrototypeOf(v) !== Object.prototype) return null;
  const out: Record<string, string> = Object.create(null);
  let count = 0, total = 0, seen = 0;
  for (const [name, value] of Object.entries(v as Record<string, unknown>)) {
    // 不合规的也数着：一个塞满了垃圾的对象不能让这里一直走下去
    if (++seen > HOST_VARS_MAX * 5) break;
    if (typeof value !== 'string' || !HOST_VAR_NAME_RE.test(name)) continue;
    const val = value.trim();
    if (val.length > HOST_VALUE_MAX || HOST_BAD_VALUE_RE.test(val)) continue;
    if (count >= HOST_VARS_MAX || total + name.length + val.length > HOST_TOTAL_MAX) break;
    out[name] = val;
    count++;
    total += name.length + val.length;
  }
  return count ? out : null;
}

/** 界面这边记着的外壳主题 */
export interface HostTheme {
  theme: EmbedTheme;
  kind: EmbedThemeKind;
  /** 过过 sanitizeHostVars 的变量；还没收到过是 null */
  vars: Record<string, string> | null;
  reduceMotion: boolean;
}

/**
 * 收到一条 aga:theme 后外壳主题变成什么样；消息不对时原样返回 prev。
 * 没带 vars 的消息不清掉已有的变量。authoritative（外壳有 theme-vars）且已经有变量时，没带 vars 的消息整条不算：
 * 带变量的那些才是准的（亮暗、种类和变量一起变，不会一半新一半旧）
 */
export function nextHostTheme(prev: HostTheme | null, msg: unknown, authoritative: boolean): HostTheme | null {
  if (!msg || typeof msg !== 'object') return prev;
  const m = msg as { theme?: unknown; kind?: unknown; vars?: unknown; reduceMotion?: unknown };
  const kind = asThemeKind(m.kind);
  const theme: EmbedTheme | null = kind ? themeOfKind(kind) : m.theme === 'dark' || m.theme === 'light' ? m.theme : null;
  if (!theme) return prev;
  const vars = m.vars === undefined ? null : sanitizeHostVars(m.vars);
  if (!vars && authoritative && prev?.vars) return prev;
  return {
    theme,
    kind: kind ?? (prev && themeOfKind(prev.kind) === theme ? prev.kind : theme),
    vars: vars ?? prev?.vars ?? null,
    reduceMotion: vars ? m.reduceMotion === true : typeof m.reduceMotion === 'boolean' ? m.reduceMotion : prev?.reduceMotion ?? false,
  };
}

/** readHostTheme 读得到的那几样（真的 document 当然也行） */
export interface HostThemeDoc {
  documentElement: { style: { readonly length: number; readonly [i: number]: string; getPropertyValue(name: string): string } };
  body: { getAttribute(name: string): string | null; classList: { contains(c: string): boolean } } | null;
}

/** 外壳那一页上现在的主题 */
export interface HostThemeSnapshot { theme: EmbedTheme; kind: EmbedThemeKind; vars: Record<string, string>; reduceMotion: boolean }

/**
 * 读外壳那一页（VS Code 的 Webview）上的主题：VS Code 把每个主题颜色和字体写成 <html> 的行内 --vscode-* 变量，
 * 主题种类写在 <body> 的 data-vscode-theme-kind 和类名上（高对比度亮色是 vscode-high-contrast 加 vscode-high-contrast-light），
 * 减少动画是 <body> 的 vscode-reduce-motion 类。
 *
 * 插件把这个函数的源码（toString()）原样放进那一页的脚本里：所以里面不能用到函数外面的任何东西（别的常量、引进来的函数），
 * 测试会单独 new Function 跑一遍。这里只先筛名字和长度，界面收到后还会过 sanitizeHostVars
 */
export function readHostTheme(doc: HostThemeDoc): HostThemeSnapshot {
  const vars: Record<string, string> = {};
  const s = doc.documentElement.style;
  for (let i = 0; i < s.length; i++) {
    const n = s[i];
    if (typeof n !== 'string' || !/^--vscode-[\w-]{1,120}$/.test(n)) continue;
    const v = s.getPropertyValue(n).trim();
    if (v && v.length <= 400) vars[n] = v;
  }
  // 这里面不定义带名字的函数（const f = () => …）：tsx 测试时会给它包上 __name(…)，toString() 出来就不能单独跑了
  const b = doc.body;
  const attr = ((b && b.getAttribute('data-vscode-theme-kind')) || '').replace(/^vscode-/, '');
  const cl = b ? b.classList : null;
  let kind: EmbedThemeKind;
  if (attr === 'light' || attr === 'dark') kind = attr;
  else if (attr === 'high-contrast-light') kind = 'hc-light';
  else if (attr === 'high-contrast') kind = 'hc-dark';
  else if (cl && cl.contains('vscode-high-contrast-light')) kind = 'hc-light';
  else if (cl && cl.contains('vscode-high-contrast')) kind = 'hc-dark';
  else if (cl && cl.contains('vscode-light')) kind = 'light';
  else kind = 'dark';
  return { theme: kind === 'light' || kind === 'hc-light' ? 'light' : 'dark', kind, vars, reduceMotion: !!cl && cl.contains('vscode-reduce-motion') };
}
