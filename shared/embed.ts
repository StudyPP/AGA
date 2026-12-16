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
/** pick-folder：认识 aga:pick-folder */
export type EmbedCap = 'pick-folder';

export type EmbedTheme = 'dark' | 'light';

/** 两个界面（侧边栏和标签页）之间经外壳转交的事：它们不在同一个页面里，浏览器的存储也可能是分开的 */
export type EmbedRelay =
  /** 标签页的画布里点了“用这个流程”：侧边栏的输入框选上它 */
  | { kind: 'use-flow'; flowId: string }
  /** 侧边栏里点了“在画布里打开”：标签页打开这个流程（可能还没存过，所以带着整个流程） */
  | { kind: 'open-flow'; flowId: string; flow: unknown }
  /** 侧边栏里点了“模型设置…”：标签页的设置页切到这一组（两个界面不共用 sessionStorage，页面内的事件也传不过去） */
  | { kind: 'settings-tab'; tab: string; row?: string }
  /** 标签页的设置里改了配色、字号：侧边栏跟着改（这两项存在各自页面的浏览器存储里，不经过服务） */
  | { kind: 'look'; style?: string; fontScale?: number };

/** 外壳让侧边栏做的事（aga:command） */
export type EmbedCommand = 'new-task' | 'project-folders';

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
  | { type: 'aga:view'; hash: string };

/** 外壳 → 界面 */
export type EmbedEvent =
  | { type: 'aga:theme'; theme: EmbedTheme }
  | { type: 'aga:confirm-result'; id: number; ok: boolean }
  /** 选好的文件夹（完整路径）；取消了是 null */
  | { type: 'aga:pick-folder-result'; id: number; path: string | null }
  /** 外壳标题栏上的按钮、命令面板里的命令：new-task = 新任务；project-folders = 打开这个项目的工作文件夹 */
  | { type: 'aga:command'; command: EmbedCommand }
  | { type: 'aga:relay'; relay: EmbedRelay };

export const EMBED_PREFIX = 'aga:';

/** 界面能直接打开的页面（web/src/App.tsx 的 readHash） */
export const EMBED_HASH_RE = /^(#\/(settings|plugins|flows|usage|task\/[\w-]+))?$/;
