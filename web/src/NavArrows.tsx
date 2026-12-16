import { useSyncExternalStore } from 'react';
import { useT } from './i18n.ts';
import { useShortcutLabel } from './hotkeys.tsx';
import { embed } from './embed.ts';
import { Icon } from './ui.tsx';

// ---------- 历史位置：history.state 里记第几条，最远走到第几条记在 sessionStorage（刷新后还在） ----------

const MAX_KEY = 'aga.navMax';
let ready = false;
let idx = 0;
let max = 0;
let snap = { back: false, forward: false };
const subs = new Set<() => void>();

const readIdx = (): number | null => {
  const s = history.state as { agaIdx?: unknown } | null;
  return s && typeof s.agaIdx === 'number' ? s.agaIdx : null;
};
const stamp = (i: number) => history.replaceState({ ...(history.state ?? {}), agaIdx: i }, '');
function saveMax() { try { sessionStorage.setItem(MAX_KEY, String(max)); } catch { /* 存不了就算了 */ } }

function changed() {
  const next = { back: idx > 0, forward: idx < max };
  if (next.back === snap.back && next.forward === snap.forward) return;
  snap = next;
  subs.forEach((f) => f());
}

// 前进 / 后退之后读出当前是第几条；别的代码直接改 hash 生成的新条目没有编号，按新走一步算
function onPop() {
  const i = readIdx();
  if (i == null) { idx += 1; max = idx; stamp(idx); saveMax(); }
  else { idx = i; if (idx > max) { max = idx; saveMax(); } }
  changed();
}

// 鼠标侧键：3 后退、4 前进；有对话框开着时不管
function onMouse(e: MouseEvent) {
  if (e.button !== 3 && e.button !== 4) return;
  e.preventDefault();
  if (e.type !== 'mouseup' || document.querySelector('[aria-modal="true"]')) return;
  if (e.button === 3) history.back(); else history.forward();
}

function ensure() {
  if (ready) return;
  ready = true;
  let saved = 0;
  try { saved = Number(sessionStorage.getItem(MAX_KEY)) || 0; } catch { /* 读不了从 0 开始 */ }
  const i = readIdx();
  // 当前条目没有编号（刚打开）：从 0 开始，地址不动
  if (i == null) { idx = 0; max = 0; stamp(0); } else { idx = i; max = Math.max(saved, i); }
  saveMax();
  snap = { back: idx > 0, forward: idx < max };
  window.addEventListener('popstate', onPop);
  window.addEventListener('hashchange', onPop);
  // 嵌在 VS Code 里：鼠标侧键的后退 / 前进走的是整个窗口的历史，会把另一个界面也带着走
  if (embed) return;
  window.addEventListener('mousedown', onMouse);
  window.addEventListener('mouseup', onMouse);
}

/** 切到新的界面：在历史里加一条，后面的前进记录作废 */
export function pushNav(hash: string) {
  ensure();
  // 嵌在 VS Code 里没有后退 / 前进：只换地址，不往窗口的历史里加条目
  if (embed) { history.replaceState({ agaIdx: idx }, '', hash); return; }
  idx += 1;
  max = idx;
  history.pushState({ agaIdx: idx }, '', hash);
  saveMax();
  changed();
}

const subscribe = (f: () => void) => { ensure(); subs.add(f); return () => { subs.delete(f); }; };
const getSnap = () => snap;

/** 启动时调一次：记下当前位置、装上鼠标侧键 */
export const initNav = ensure;

const keyTip = (label: string, key: string) => (key ? `${label} (${key})` : label);

/** 左上角的后退 / 前进 */
export function NavArrows() {
  const { t } = useT();
  const can = useSyncExternalStore(subscribe, getSnap);
  const backKey = useShortcutLabel('nav.back');
  const fwdKey = useShortcutLabel('nav.forward');
  return (
    <span className="nav-arrows no-drag">
      <button type="button" className="icon-btn no-drag" aria-label={t('nav.back')} title={keyTip(t('nav.back'), backKey)}
        disabled={!can.back} onClick={() => history.back()}>
        <Icon name="arrowLeft" size={16} />
      </button>
      <button type="button" className="icon-btn no-drag" aria-label={t('nav.forward')} title={keyTip(t('nav.forward'), fwdKey)}
        disabled={!can.forward} onClick={() => history.forward()}>
        <Icon name="arrowRight" size={16} />
      </button>
    </span>
  );
}
