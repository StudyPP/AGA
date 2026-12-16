// 终端的状态：不放在 React 里。xterm 实例和 WebSocket 挂在模块上，
// 切换任务时 TaskView 整个重挂（App 里 key={currentId}），终端不会重建，也不用重放输出。
//
// 给别的模块用的：
// - applyOptions(settings?)：按设置改字体、字号、光标、回滚行数，并按当前亮 / 暗主题换配色，然后重新量大小。
//   传整份设置（设置页实时预览时传 {...state.settings, ...改动}）；不传参数 = 只按当前主题和已有设置重新应用。
//   TaskView 在设置变化时会调用；切换主题由这里自己的 MutationObserver 处理。
// - shells(refresh?)：本机能用的 shell（+ 菜单、设置页共用一份缓存）。
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import type { Settings, ShellKind, TermServerFrame, TerminalShells } from '../../shared/types.ts';
import { TERMINAL_FONT_SIZE, TERMINAL_SCROLLBACK } from '../../shared/types.ts';
import { TermApiError, termApi, termProtocols, terminalToken } from './api.ts';
import { makeT, type T } from './i18n.ts';
import { getShortcutOverrides, isMac } from './hotkeys.tsx';
import { eventToCombo, matchCommands } from './shortcuts.ts';
import { backoffMs, chunkBytes, estimateDims, flowSignal, terminalKeyAction, termLinkOk, validDims } from './terminalKeys.ts';
import { currentTheme, fontStack, isLightTheme } from './terminalTheme.ts';
import { linkOpensInPanel } from './links.ts';
import { previewUrl } from './browserUrl.ts';
import { copyText, desktop, getLinkTarget } from './ui.tsx';

/**
 * connecting：在建 / 在连；live：在跑；exited：进程退出了（Enter 重启）；
 * gone：服务端已经没有这个终端（服务重启、在别的窗口关掉了；Enter 新开一个）；
 * replaced：在另一个窗口里打开了；error：建不起来（error 里是原因）
 */
export type TermStatus = 'connecting' | 'live' | 'exited' | 'gone' | 'replaced' | 'error';

export interface TermError { code: 'pty-unavailable' | 'too-many' | 'failed'; detail?: string }

interface Client {
  /** 本地的 key（标签用）；服务端的 id 建好后才有 */
  key: string;
  id: string | null;
  taskId: string;
  /** 服务端给的名字（bash 1）；osTitle 是程序设的标题 */
  title: string;
  osTitle: string;
  kind: ShellKind;
  /** 新建时选的 shell（会话结束后在同一个标签里重开用） */
  opt: { shell?: ShellKind; distro?: string };
  term: Terminal;
  fit: FitAddon;
  el: HTMLDivElement;
  opened: boolean;
  /** 第一次挂到页面上时调用（新建时等它量大小） */
  onMount: (() => void) | null;
  ws: WebSocket | null;
  /** 已经收到的输出字节数（重连时 ?from=） */
  received: number;
  /** 收到 gap 时从哪重新算 */
  gapStart: number;
  /** 连上时服务端缓存的结尾：补发完了才写“已退出”那行 */
  replayEnd: number;
  status: TermStatus;
  exit?: { code: number; signal?: number };
  error?: TermError;
  bannered: boolean;
  busy: boolean;
  retry: number;
  timer: number;
  /** 写进 xterm 还没处理完的字节；paused = 已经叫服务端暂停 */
  pending: number;
  paused: boolean;
  sent: { cols: number; rows: number } | null;
  restarting: boolean;
  disposed: boolean;
}

interface TaskTerms { keys: string[]; active: string | null; loaded: boolean; loading: Promise<void> | null; creating: number }

/** 给界面的：一个标签 */
export interface TermTab { key: string; title: string; status: TermStatus; exit?: { code: number; signal?: number }; error?: TermError; kind: ShellKind }
export interface TaskTermView { tabs: TermTab[]; active: string | null; loaded: boolean; creating: boolean }

const clients = new Map<string, Client>();
const tasks = new Map<string, TaskTerms>();
const enc = new TextEncoder();
let seq = 0;

let settings: Partial<Settings> = {};
let t: T = makeT('en');

// ---------- 订阅（useSyncExternalStore） ----------

let ver = 0;
const subs = new Set<() => void>();
function emit() { ver++; subs.forEach((f) => f()); }
export function subscribe(f: () => void) { subs.add(f); return () => { subs.delete(f); }; }

const views = new Map<string, { ver: number; view: TaskTermView }>();
const EMPTY: TaskTermView = { tabs: [], active: null, loaded: false, creating: false };

/** 这个任务的终端标签（没变时返回同一个对象） */
export function snapshot(taskId: string | undefined): TaskTermView {
  if (!taskId) return EMPTY;
  const hit = views.get(taskId);
  if (hit && hit.ver === ver) return hit.view;
  const tt = tasks.get(taskId);
  const view: TaskTermView = tt ? {
    tabs: tt.keys.map((k) => clients.get(k)).filter((c): c is Client => !!c).map((c) => ({
      key: c.key, title: c.osTitle || c.title, status: c.status, kind: c.kind,
      ...(c.exit ? { exit: c.exit } : {}), ...(c.error ? { error: c.error } : {}),
    })),
    active: tt.active, loaded: tt.loaded, creating: tt.creating > 0,
  } : EMPTY;
  views.set(taskId, { ver, view });
  return view;
}

const taskOf = (taskId: string): TaskTerms => {
  let tt = tasks.get(taskId);
  if (!tt) { tt = { keys: [], active: null, loaded: false, loading: null, creating: 0 }; tasks.set(taskId, tt); }
  return tt;
};

/** 这个任务有几个终端（含在建的） */
export const count = (taskId: string) => (tasks.get(taskId)?.keys.length ?? 0) + (tasks.get(taskId)?.creating ?? 0);

// ---------- 设置、主题、字体 ----------

let cssMono = '';
const monoFont = () => {
  if (!cssMono) cssMono = getComputedStyle(document.documentElement).getPropertyValue('--font-mono');
  return cssMono;
};
const clampNum = (v: unknown, r: { min: number; max: number; def: number }) =>
  (typeof v === 'number' && Number.isFinite(v) ? Math.min(r.max, Math.max(r.min, Math.round(v))) : r.def);

function liveOptions() {
  const s = settings;
  return {
    fontFamily: fontStack(s.terminalFontFamily, monoFont()),
    fontSize: clampNum(s.terminalFontSize, TERMINAL_FONT_SIZE),
    cursorStyle: s.terminalCursorStyle ?? 'block',
    cursorBlink: s.terminalCursorBlink ?? true,
    scrollback: clampNum(s.terminalScrollback, TERMINAL_SCROLLBACK),
    theme: currentTheme(),
    // 亮色时把程序按暗底配的浅色加深一点；暗色也留个底线，不然黑字（SGR 30）在暗底上看不见
    minimumContrastRatio: isLightTheme() ? 3 : 2,
  } as const;
}

/**
 * 按设置（和当前主题）更新所有终端，然后重新量大小。
 * s 传整份设置；不传 = 用上次的设置，只按当前主题重新应用。
 */
export function applyOptions(s?: Partial<Settings>) {
  if (s) {
    settings = s;
    t = makeT(s.lang ?? 'en');
  }
  if (!clients.size) return;
  const o = liveOptions();
  for (const c of clients.values()) {
    const cur = c.term.options;
    if (cur.fontFamily !== o.fontFamily) cur.fontFamily = o.fontFamily;
    if (cur.fontSize !== o.fontSize) cur.fontSize = o.fontSize;
    if (cur.cursorStyle !== o.cursorStyle) cur.cursorStyle = o.cursorStyle;
    if (cur.cursorBlink !== o.cursorBlink) cur.cursorBlink = o.cursorBlink;
    if (cur.scrollback !== o.scrollback) cur.scrollback = o.scrollback;
    cur.theme = o.theme;
    cur.minimumContrastRatio = o.minimumContrastRatio;
  }
  requestAnimationFrame(() => refitAll());
}

let watching = false;
/** 第一个终端建好时装上：切换主题、缩放、字体加载完时更新 */
function watch() {
  if (watching) return;
  watching = true;
  // 等宽字体也可能跟着变（嵌在 VS Code 里跟随它的编辑器字体时）：重新读
  new MutationObserver(() => { cssMono = ''; applyOptions(); }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-style', 'data-host-colors', 'data-vscode-kind'] });
  // zoom.ts 缩放后发的事件
  window.addEventListener('aga-zoom', () => window.setTimeout(refitAll, 60));
  document.fonts?.ready.then(() => refitAll()).catch(() => {});
}

// ---------- 链接 ----------

let linkOpener: ((url: string) => void) | null = null;
/** 挂着的任务页登记“在右侧面板打开网页”；返回取消登记 */
export function setLinkOpener(fn: (url: string) => void) {
  linkOpener = fn;
  return () => { if (linkOpener === fn) linkOpener = null; };
}

/** 按着 Ctrl / ⌘ 点 http(s) 链接：本机地址（按设置）在右侧面板，否则系统浏览器 */
function openLink(e: MouseEvent, uri: string) {
  if (!termLinkOk(uri, e, isMac())) return;
  if (desktop && linkOpener && linkOpensInPanel(uri, getLinkTarget())) { linkOpener(previewUrl(uri)); return; }
  window.open(uri, '_blank', 'noreferrer');
}

// ---------- 终端实例 ----------

function newClient(taskId: string, o: { title: string; kind: ShellKind; opt?: Client['opt'] }): Client {
  watch();
  const el = document.createElement('div');
  el.className = 'term-surface';
  const term = new Terminal({
    allowProposedApi: true,
    ...liveOptions(),
    lineHeight: 1,
    cursorInactiveStyle: 'outline',
    macOptionIsMeta: false,
    scrollSensitivity: 1,
    smoothScrollDuration: 0,
    linkHandler: {
      activate: (e, uri) => openLink(e, uri),
      hover: () => { el.title = t('term.linkHint', { key: isMac() ? '⌘' : 'Ctrl' }); },
      leave: () => { el.title = ''; },
    },
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  const uni = new Unicode11Addon();
  term.loadAddon(uni);
  term.unicode.activeVersion = '11';
  term.loadAddon(new WebLinksAddon((e, uri) => openLink(e, uri), {
    hover: () => { el.title = t('term.linkHint', { key: isMac() ? '⌘' : 'Ctrl' }); },
    leave: () => { el.title = ''; },
  }));
  const c: Client = {
    key: `t${++seq}`, id: null, taskId, title: o.title, osTitle: '', kind: o.kind, opt: o.opt ?? {},
    term, fit, el, opened: false, onMount: null, ws: null, received: 0, gapStart: 0, replayEnd: 0,
    status: 'connecting', bannered: false, busy: false, retry: 0, timer: 0, pending: 0, paused: false, sent: null,
    restarting: false, disposed: false,
  };
  // 应用快捷键、复制粘贴（规则见 terminalKeys.ts）
  term.attachCustomKeyEventHandler((e) => {
    if (e.type === 'keyup' || e.isComposing) return true;
    const mac = isMac();
    const combo = eventToCombo(e, mac);
    const matched = combo ? matchCommands(combo, getShortcutOverrides(), mac).map((x) => x.cmd) : [];
    const a = terminalKeyAction(e, { isMac: mac, hasSelection: term.hasSelection(), combo, matched });
    if (a === 'xterm') return true;
    if (a === 'copy' && e.type === 'keydown') {
      e.preventDefault();
      const sel = term.getSelection();
      if (sel) copyText(sel);
      // Ctrl+C 复制后清掉选区（下一次 Ctrl+C 就是中断）；Ctrl+Shift+C 留着
      if (!e.shiftKey) term.clearSelection();
    }
    // bypass：冒泡给全局快捷键；paste-native：浏览器触发 paste 事件，xterm 自己粘贴
    return false;
  });
  term.onData((d) => onInput(c, d));
  // 鼠标上报之类的原始字节
  term.onBinary((d) => sendBytes(c, Uint8Array.from(d, (ch) => ch.charCodeAt(0) & 255)));
  term.onTitleChange((s) => { c.osTitle = s.trim().slice(0, 80); emit(); });
  clients.set(c.key, c);
  return c;
}

function onInput(c: Client, d: string) {
  // 退出了（或没建起来）：只认 Enter（重启），别的键不管
  if (c.status === 'exited' || c.status === 'gone' || c.status === 'error') { if (d === '\r') void restart(c.key); return; }
  if (c.status !== 'live') return;
  sendBytes(c, enc.encode(d));
}

function sendBytes(c: Client, b: Uint8Array) {
  const ws = c.ws;
  if (!ws || ws.readyState !== WebSocket.OPEN || c.status !== 'live') return;
  for (const part of chunkBytes(b)) ws.send(part);
}

function sendCtl(c: Client, m: { t: 'resize'; cols: number; rows: number } | { t: 'pause' } | { t: 'resume' }) {
  const ws = c.ws;
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m));
}

/** 看得见（标签是当前的、终端区开着）时才量 */
const visible = (c: Client) => c.opened && c.el.isConnected && c.el.offsetParent !== null && c.el.clientWidth > 0;

/** 按终端区的大小改 cols / rows，变了就告诉服务端；force = 连上时总是发一次 */
function fitClient(c: Client, force = false) {
  if (!visible(c)) {
    if (force) sendSize(c, { cols: c.term.cols, rows: c.term.rows }, true);
    return;
  }
  const d = c.fit.proposeDimensions();
  if (validDims(d) && (d.cols !== c.term.cols || d.rows !== c.term.rows)) c.term.resize(d.cols, d.rows);
  sendSize(c, { cols: c.term.cols, rows: c.term.rows }, force);
}

function sendSize(c: Client, d: { cols: number; rows: number }, force: boolean) {
  if (!force && c.sent && c.sent.cols === d.cols && c.sent.rows === d.rows) return;
  if (!c.ws || c.ws.readyState !== WebSocket.OPEN) return;
  c.sent = { ...d };
  sendCtl(c, { t: 'resize', ...d });
}

/** 所有看得见的终端重新量一次 */
export function refitAll() { for (const c of clients.values()) fitClient(c); }

/** 终端区大小变了：这个任务当前的终端重新量 */
export function refit(taskId: string) {
  const a = tasks.get(taskId)?.active;
  const c = a ? clients.get(a) : undefined;
  if (c) fitClient(c);
}

// ---------- 挂到页面上 ----------

/** 把终端放进标签的容器里（第一次时打开 xterm）；TerminalDock 在 layout 阶段调用 */
export function mount(key: string, host: HTMLElement) {
  const c = clients.get(key);
  if (!c || c.disposed) return;
  if (c.el.parentElement !== host) host.appendChild(c.el);
  if (!c.opened) { c.term.open(c.el); c.opened = true; } else c.term.refresh(0, c.term.rows - 1);
  const f = c.onMount;
  c.onMount = null;
  f?.();
}

/** 当前标签：量大小、聚焦 */
export function activate(taskId: string, key: string, focus = true) {
  const tt = tasks.get(taskId);
  const c = clients.get(key);
  if (!tt || !c || !tt.keys.includes(key)) return;
  if (tt.active !== key) { tt.active = key; emit(); }
  requestAnimationFrame(() => {
    fitClient(c);
    if (focus) c.term.focus();
  });
}

/** 聚焦当前标签（打开终端区时） */
export function focusActive(taskId: string) {
  const a = tasks.get(taskId)?.active;
  if (a) activate(taskId, a, true);
}

// ---------- 连接 ----------

function writeOut(c: Client, b: Uint8Array) {
  const n = b.length;
  c.pending += n;
  c.term.write(b, () => { c.pending -= n; flow(c); });
  flow(c);
}

function flow(c: Client) {
  const s = flowSignal(c.pending, c.paused);
  if (!s) return;
  c.paused = s === 'pause';
  sendCtl(c, { t: s });
}

/** 退出那一行（灰色）：补发完旧输出后写 */
function banner(c: Client) {
  if (c.bannered) return;
  c.bannered = true;
  const text = c.status === 'gone' ? t('term.ended') : t('term.exited', { code: c.exit?.code ?? 0 });
  c.term.write(`\x1b[0m\r\n\x1b[2m${text}\x1b[0m`);
}

function onFrame(c: Client, m: TermServerFrame) {
  if (m.t === 'hello') {
    // 看不见时先按服务端的大小排版（补发的输出按原来的宽度显示），看得见时下面会重新量
    if (!visible(c) && validDims(m) && (m.cols !== c.term.cols || m.rows !== c.term.rows)) c.term.resize(m.cols, m.rows);
    c.gapStart = m.start;
    c.replayEnd = m.end;
    const wasDown = c.status === 'exited' || c.status === 'gone';
    if (m.alive) {
      c.status = 'live';
      c.exit = undefined;
      // 重启（同一个连接上再发 hello）：从退出那行下面接着写
      if (wasDown && c.bannered) c.term.write('\r\n');
      c.bannered = false;
    } else {
      c.status = 'exited';
      c.exit = m.exit;
      if (c.received >= m.end && c.received >= m.start) banner(c);
    }
    c.retry = 0;
    fitClient(c, true);
    emit();
  } else if (m.t === 'gap') {
    // 要的那段已经被丢掉了：清屏，从缓存开头重放
    // 写进同一个队列（RIS），不直接 reset()：还没处理完的旧字节会排在 reset 后面又显示出来
    c.term.write('\x1bc');
    c.received = c.gapStart;
    c.bannered = false;
    // 缓存是空的：不会再有字节来，直接写退出那行
    if (c.status === 'exited' && c.received >= c.replayEnd) banner(c);
  } else if (m.t === 'exit') {
    c.status = 'exited';
    c.exit = { code: m.code, ...(m.signal != null ? { signal: m.signal } : {}) };
    c.busy = false;
    banner(c);
    emit();
  } else if (m.t === 'replaced') {
    c.status = 'replaced';
    emit();
  }
}

async function connect(c: Client) {
  window.clearTimeout(c.timer);
  if (c.disposed || !c.id) return;
  let token: string;
  try { token = await terminalToken(); } catch { return retryLater(c); }
  if (c.disposed || !c.id) return;
  c.ws?.close();
  const ws = new WebSocket(termApi.wsUrl(c.id, c.received), termProtocols(token));
  ws.binaryType = 'arraybuffer';
  c.ws = ws;
  c.sent = null;
  c.paused = false;
  let opened = false;
  ws.onopen = () => { opened = true; };
  ws.onmessage = (ev) => {
    if (c.ws !== ws) return;
    if (typeof ev.data === 'string') {
      let m: TermServerFrame;
      try { m = JSON.parse(ev.data); } catch { return; }
      onFrame(c, m);
      return;
    }
    const b = new Uint8Array(ev.data as ArrayBuffer);
    c.received += b.length;
    writeOut(c, b);
    if (c.status === 'exited' && !c.bannered && c.received >= c.replayEnd) banner(c);
  };
  ws.onclose = (ev) => {
    if (c.ws !== ws) return;
    c.ws = null;
    if (c.disposed) return;
    // 在另一个窗口里打开了：等用户点“在这里继续”
    if (ev.code === 4001 || c.status === 'replaced') { c.status = 'replaced'; emit(); return; }
    // 服务端关的（标签在别处关了、任务删了）或握手被拒（令牌过期、终端没了）：问一下服务端还有没有它
    if (ev.code === 1000 || ev.code === 4004 || !opened) { void recheck(c); return; }
    retryLater(c);
  };
}

/** 断线重连（0.5 → 10 秒） */
function retryLater(c: Client) {
  if (c.disposed) return;
  window.clearTimeout(c.timer);
  if (c.status === 'live') { c.status = 'connecting'; emit(); }
  c.timer = window.setTimeout(() => { void connect(c); }, backoffMs(c.retry++));
}

/** 服务端还有这个终端吗：有就重连（令牌已经顺便换新），没有就标成已结束 */
async function recheck(c: Client) {
  try {
    const list = await termApi.list(c.taskId);
    if (c.disposed) return;
    const info = list.find((x) => x.id === c.id);
    if (!info) { markGone(c); return; }
    retryLater(c);
  } catch { retryLater(c); }
}

function markGone(c: Client) {
  window.clearTimeout(c.timer);
  c.status = 'gone';
  c.busy = false;
  c.bannered = false;
  banner(c);
  emit();
}

// ---------- 对外的操作 ----------

/** 第一次用到这个任务时：问服务端已有的终端（刷新页面后重新连上） */
export function ensureTask(taskId: string): Promise<void> {
  const tt = taskOf(taskId);
  if (tt.loaded) return Promise.resolve();
  tt.loading ??= (async () => {
    try {
      const list = await termApi.list(taskId);
      const known = new Set([...clients.values()].map((c) => c.id));
      for (const info of list) {
        if (known.has(info.id)) continue;
        const c = newClient(taskId, { title: info.title, kind: info.shellKind });
        c.id = info.id;
        c.busy = info.busy;
        // 先用服务端现在的大小：还没挂到页面上时连上，不会把 shell 改成 80×24
        if (validDims(info)) c.term.resize(info.cols, info.rows);
        if (!info.alive) { c.status = 'exited'; c.exit = info.exit; }
        tt.keys.push(c.key);
        void connect(c);
      }
      if (!tt.active && tt.keys.length) tt.active = tt.keys[0];
    } catch { /* 连不上服务：当作没有，新建时再试 */ }
    tt.loaded = true;
    tt.loading = null;
    emit();
  })();
  return tt.loading;
}

/** 等第一次挂到页面上（最多 1.5 秒），量出建终端时的大小 */
function dimsFor(c: Client): Promise<{ cols: number; rows: number }> {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      requestAnimationFrame(() => {
        const d = c.opened && c.el.isConnected ? c.fit.proposeDimensions() : undefined;
        if (validDims(d)) { c.term.resize(d.cols, d.rows); resolve(d); return; }
        const box = c.el.parentElement?.getBoundingClientRect();
        const est = box && box.width > 0 ? estimateDims(box.width, box.height, clampNum(settings.terminalFontSize, TERMINAL_FONT_SIZE)) : { cols: 80, rows: 24 };
        c.term.resize(est.cols, est.rows);
        resolve(est);
      });
    };
    if (c.opened) finish();
    else { c.onMount = finish; window.setTimeout(finish, 1500); }
  });
}

function errorOf(e: unknown): TermError {
  if (e instanceof TermApiError) {
    if (e.status === 503) return { code: 'pty-unavailable', detail: e.detail ?? e.message };
    if (e.status === 429) return { code: 'too-many' };
    return { code: 'failed', detail: e.detail ?? e.message };
  }
  return { code: 'failed', detail: e instanceof Error ? e.message : String(e) };
}

/**
 * 新开一个终端（shell 不传 = 设置里的默认）。马上出现一个标签，量好大小再向服务端要；
 * 建不起来时标签显示原因（node-pty 没加载、终端太多）。返回标签的 key
 */
export async function create(taskId: string, opt: { shell?: ShellKind; distro?: string } = {}, ifEmpty = false): Promise<string | null> {
  const tt = taskOf(taskId);
  // 先记上“在建”（同步）：终端区不会因为暂时一个都没有而收起
  tt.creating++;
  emit();
  let c: Client | null = null;
  try {
    await ensureTask(taskId);
    // ifEmpty：打开终端区时，已经有终端就只聚焦当前的
    if (ifEmpty && tt.keys.length) {
      tt.creating--;
      emit();
      focusActive(taskId);
      return tt.active;
    }
    c = newClient(taskId, { title: '', kind: opt.shell ?? 'default', opt });
    tt.keys.push(c.key);
    tt.active = c.key;
    tt.creating--;
    emit();
    const dims = await dimsFor(c);
    const r = await termApi.create(taskId, { ...opt, ...dims });
    if (c.disposed) { termApi.close(r.id).catch(() => {}); return null; }
    c.id = r.id;
    c.title = r.title;
    emit();
    void connect(c);
    requestAnimationFrame(() => { if (c && !c.disposed) c.term.focus(); });
    return c.key;
  } catch (e) {
    if (!c) { tt.creating--; emit(); return null; }
    c.status = 'error';
    c.error = errorOf(e);
    emit();
    return c.key;
  }
}

/** 退出了 / 会话结束了：在同一个标签里重开（旧输出留着） */
export async function restart(key: string) {
  const c = clients.get(key);
  if (!c || c.restarting || c.disposed) return;
  c.restarting = true;
  try {
    if (c.status === 'gone' || c.status === 'error' || !c.id) {
      // 服务端没有了：用同样的 shell 新建一个，接在旧输出后面
      const d = { cols: c.term.cols, rows: c.term.rows };
      const r = await termApi.create(c.taskId, { ...c.opt, ...d });
      if (c.disposed) { termApi.close(r.id).catch(() => {}); return; }
      c.ws?.close();
      c.ws = null;
      c.id = r.id;
      c.title = r.title;
      c.received = 0;
      c.status = 'connecting';
      c.error = undefined;
      c.exit = undefined;
      // 接在“已结束”那行下面
      if (c.bannered) c.term.write('\r\n');
      c.bannered = false;
      emit();
      void connect(c);
      return;
    }
    const r = await termApi.restart(c.id);
    c.title = r.title;
    if (r.id !== c.id) { c.id = r.id; c.received = 0; void connect(c); }
    // 服务端在同一个连接上再发 hello（alive），状态在那里改；断着时重连
    else if (!c.ws) void connect(c);
    emit();
  } catch (e) {
    if (e instanceof TermApiError && e.status === 404) markGone(c);
    else { c.status = 'error'; c.error = errorOf(e); emit(); }
  } finally {
    c.restarting = false;
  }
}

/** 在另一个窗口里打开了：拿回来 */
export function takeOver(key: string) {
  const c = clients.get(key);
  if (!c || c.status !== 'replaced') return;
  c.status = 'connecting';
  c.retry = 0;
  emit();
  void connect(c);
}

/** 关闭前要不要确认：设置里开着、程序还在跑（判断不了时活着就算） */
export async function needsConfirm(key: string): Promise<boolean> {
  const c = clients.get(key);
  if (!c || settings.terminalConfirmClose === false || !c.id) return false;
  if (c.status !== 'live' && c.status !== 'connecting') return false;
  try {
    const info = (await termApi.list(c.taskId)).find((x) => x.id === c.id);
    return !!info && info.alive && info.busy;
  } catch { return c.status === 'live'; }
}

/** 关掉标签：服务端结束进程 */
export function close(key: string) {
  const c = clients.get(key);
  if (!c) return;
  dispose(c, true);
  const tt = tasks.get(c.taskId);
  if (tt) {
    const i = tt.keys.indexOf(key);
    if (i >= 0) tt.keys.splice(i, 1);
    if (tt.active === key) tt.active = tt.keys[Math.min(i, tt.keys.length - 1)] ?? null;
  }
  emit();
}

function dispose(c: Client, kill: boolean) {
  c.disposed = true;
  window.clearTimeout(c.timer);
  if (kill && c.id) termApi.close(c.id).catch(() => {});
  try { c.ws?.close(1000); } catch { /* 已经断了 */ }
  c.ws = null;
  c.term.dispose();
  c.el.remove();
  clients.delete(c.key);
}

/** 任务删掉了：丢掉它的终端（服务端已经结束了进程） */
export function dropTask(taskId: string) {
  const tt = tasks.get(taskId);
  if (!tt) return;
  for (const k of tt.keys) { const c = clients.get(k); if (c) dispose(c, false); }
  tasks.delete(taskId);
  views.delete(taskId);
  emit();
}

let seenTasks = new Set<string>();
/**
 * 应用状态里的任务列表变了：上次还在、这次没了的任务（从哪里删的都一样）丢掉它的终端。
 * 只比上一次，不按“不在列表里”删：刚建的任务可能还没出现在旧状态里
 */
export function syncTasks(ids: Iterable<string>) {
  const now = new Set(ids);
  for (const id of seenTasks) if (!now.has(id)) dropTask(id);
  seenTasks = now;
}

// ---------- 新任务页的项目终端 ----------

const projectKeys = new Map<string, Promise<string>>();
/** 项目终端的 key（每个项目只问一次服务端；失败了下次再问） */
export function projectKey(path: string): Promise<string> {
  let p = projectKeys.get(path);
  if (!p) {
    const job = termApi.projectKey(path).then((r) => r.key);
    projectKeys.set(path, job);
    job.catch(() => { if (projectKeys.get(path) === job) projectKeys.delete(path); });
    p = job;
  }
  return p;
}

/** 新任务页的终端交给刚建好的任务（服务端已经改好归属）：标签、当前标签、连接都不变 */
export function adopt(from: string, to: string) {
  const tt = tasks.get(from);
  if (!tt) return;
  tasks.delete(from);
  const old = tasks.get(to);
  if (old) {
    old.keys.push(...tt.keys.filter((k) => !old.keys.includes(k)));
    old.active ??= tt.active;
  } else tasks.set(to, tt);
  for (const k of tt.keys) { const c = clients.get(k); if (c) c.taskId = to; }
  views.delete(from);
  views.delete(to);
  emit();
}

export function clear(key: string) { clients.get(key)?.term.clear(); }
export function selectAll(key: string) { clients.get(key)?.term.selectAll(); }
export const hasSelection = (key: string) => !!clients.get(key)?.term.hasSelection();
export function copySelection(key: string) {
  const sel = clients.get(key)?.term.getSelection();
  if (sel) copyText(sel);
}
export function paste(key: string) {
  const c = clients.get(key);
  if (!c) return;
  navigator.clipboard?.readText().then((txt) => { if (txt && !c.disposed) { c.term.paste(txt); c.term.focus(); } }).catch(() => {});
}
export function focus(key: string) { clients.get(key)?.term.focus(); }

// ---------- 本机的 shell ----------

let shellsP: Promise<TerminalShells> | null = null;
/** 本机能用的 shell 和 WSL 发行版（缓存；refresh 重新问） */
export function shells(refresh = false): Promise<TerminalShells> {
  if (refresh) shellsP = null;
  shellsP ??= termApi.shells();
  shellsP.catch(() => { shellsP = null; });
  return shellsP;
}
