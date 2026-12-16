// 系统通知：判断要不要发（纯函数，测试里直接用）、提示音（WebAudio 合成，不带音频文件）、测试通知。
import type { NotifyOn, NotifySound, NotifyWhen, Settings } from '../../shared/types.ts';

export type NotifyKind = 'done' | 'question' | 'failed';

/** 侧栏状态里表示“出错”的 statusKey（见 server/orchestrator.ts 的 summary） */
export const FAILED_KEYS = new Set(['side.error']);
/** 等用户回答 */
export const QUESTION_KEY = 'side.question';

interface Snap { running: boolean; statusKey?: string }

/** 任务状态从 prev 变成 now 时是哪种事件；不需要通知时返回 null */
export function notifyKind(prev: Snap | undefined, now: Snap): NotifyKind | null {
  if (!prev) return null;
  // 刚开始等回答（不管之前在不在跑）
  if (now.statusKey === QUESTION_KEY && prev.statusKey !== QUESTION_KEY) return 'question';
  if (prev.running && !now.running) return now.statusKey && FAILED_KEYS.has(now.statusKey) ? 'failed' : 'done';
  return null;
}

/** 设置里的默认值：没设置 = 三种都发、窗口在后台时才发、不响 */
export const notifyOnOf = (s: Pick<Settings, 'notifyOn'>): NotifyOn => ({ done: true, question: true, failed: true, ...(s.notifyOn ?? {}) });
export const notifyWhenOf = (s: Pick<Settings, 'notifyWhen'>): NotifyWhen => (s.notifyWhen === 'always' ? 'always' : 'background');
export const notifySoundOf = (s: Pick<Settings, 'notifySound'>): NotifySound => (s.notifySound === 'soft' || s.notifySound === 'chime' ? s.notifySound : 'off');

/**
 * 这次要不要弹通知。
 * hidden / focused：窗口是否被遮住、是否在前台；viewing：用户正在看这个任务。
 * “一直发”时，窗口在前台且正看着这个任务也不发（他已经看到了）。
 */
export function shouldNotify(s: Pick<Settings, 'notify' | 'notifyOn' | 'notifyWhen'>, kind: NotifyKind, w: { hidden: boolean; focused: boolean; viewing: boolean }): boolean {
  if (!s.notify) return false;
  if (!notifyOnOf(s)[kind]) return false;
  const front = !w.hidden && w.focused;
  if (notifyWhenOf(s) === 'background') return !front;
  return !(front && w.viewing);
}

/**
 * 通知的总开关。桌面版 / 浏览器里是 notify，没设置 = 关（要先问系统权限）；嵌在 VS Code 里是 notifyHost，
 * 没设置 = 开（用的是 VS Code 自己的通知，不用权限，默认只在没看着 AGA 时弹）。
 * 分开记：两边常常共用一个数据文件夹，在 VS Code 里开关一下不该把桌面版的系统通知也打开。
 */
export const notifyEnabled = (s: Pick<Settings, 'notify' | 'notifyHost'>, embedded: boolean): boolean => (embedded ? s.notifyHost ?? true : !!s.notify);

/**
 * 嵌在 VS Code 里：这件事要不要报给外壳去弹通知。窗口在不在前台、视图看不看得见只有外壳知道，
 * 所以这里只说“前台看得见时别弹”（unlessFront），和 shouldNotify 是同一套规则：
 * “仅在后台时” = 看得见就不弹；“总是” = 看得见、而且正看着这个任务才不弹。
 */
export function hostNotify(s: Pick<Settings, 'notifyHost' | 'notifyOn' | 'notifyWhen'>, kind: NotifyKind, viewing: boolean): { unlessFront: boolean } | null {
  if (!notifyEnabled(s, true) || !notifyOnOf(s)[kind]) return null;
  return { unlessFront: notifyWhenOf(s) === 'background' || viewing };
}

// ---------- 提示音 ----------

let ctx: AudioContext | null = null;
const audio = () => {
  const A = (window as any).AudioContext ?? (window as any).webkitAudioContext;
  if (!A) return null;
  ctx ??= new A() as AudioContext;
  if (ctx.state === 'suspended') ctx.resume().catch(() => {});
  return ctx;
};

/** 一个音：起音快、慢慢衰减，听起来不刺耳 */
function tone(c: AudioContext, freq: number, at: number, len: number, type: OscillatorType, vol: number) {
  const o = c.createOscillator();
  const g = c.createGain();
  o.type = type;
  o.frequency.value = freq;
  g.gain.setValueAtTime(0.0001, at);
  g.gain.exponentialRampToValueAtTime(vol, at + 0.015);
  g.gain.exponentialRampToValueAtTime(0.0001, at + len);
  o.connect(g).connect(c.destination);
  o.start(at);
  o.stop(at + len + 0.05);
}

/** 放提示音；off 或浏览器不支持时什么也不做。返回是否真的响了 */
export function playSound(kind: NotifySound): boolean {
  if (kind === 'off') return false;
  try {
    const c = audio();
    if (!c) return false;
    const t0 = c.currentTime + 0.01;
    if (kind === 'soft') tone(c, 660, t0, 0.35, 'sine', 0.12);
    else { tone(c, 880, t0, 0.5, 'triangle', 0.1); tone(c, 1320, t0 + 0.12, 0.6, 'triangle', 0.08); }
    return true;
  } catch { return false; }
}

// ---------- 权限和测试通知 ----------

export type NotifyPermission = 'granted' | 'default' | 'denied' | 'unsupported';

export const notifyPermission = (): NotifyPermission => ('Notification' in window ? Notification.permission : 'unsupported');

/** 需要时先请求权限；返回请求之后的状态 */
export async function askNotifyPermission(): Promise<NotifyPermission> {
  if (!('Notification' in window)) return 'unsupported';
  if (Notification.permission === 'default') {
    try { await Notification.requestPermission(); } catch { /* 旧浏览器 */ }
  }
  return Notification.permission;
}

/** 发一条测试通知（带上设置里的提示音）；返回权限状态，让设置页更新那一行 */
export async function testNotification(title: string, body: string, sound: NotifySound): Promise<NotifyPermission> {
  const p = await askNotifyPermission();
  if (p !== 'granted') return p;
  const played = playSound(sound);
  try { new Notification(title, { body, silent: played, tag: 'aga-test' }); } catch { /* 某些环境只能在 service worker 里发 */ }
  return p;
}
