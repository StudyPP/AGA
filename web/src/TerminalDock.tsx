// 任务页底部的终端区：标签条（+ 选 shell、清屏、收起）和终端。终端实例在 terminals.ts 里，这里只负责摆放。
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent as RKeyboardEvent } from 'react';
import type { TerminalShells } from '../../shared/types.ts';
import { api } from './api.ts';
import { useT } from './i18n.ts';
import { useShortcutLabel } from './hotkeys.tsx';
import { Icon, Modal, Popover, useMenuNav } from './ui.tsx';
import * as store from './terminals.ts';
import type { TermTab } from './terminals.ts';
import './terminal.css';

/** 这个任务的终端标签（随 store 变化重新渲染） */
export function useTaskTerminals(taskId: string) {
  return useSyncExternalStore(store.subscribe, () => store.snapshot(taskId));
}

/** 标签前面的小标记：在跑是终端图标，其余是状态点 */
function TabMark({ tab }: { tab: TermTab }) {
  const { t } = useT();
  if (tab.status === 'live') return <Icon name="terminal" size={13} />;
  const cls = tab.status === 'connecting' ? 'busy'
    : tab.status === 'exited' ? (tab.exit?.code ? 'err' : 'idle')
      : tab.status === 'replaced' ? 'warn'
        : tab.status === 'error' ? 'err' : 'idle';
  return <span className={`term-dot ${cls}`} role="img" aria-label={t(`term.status.${tab.status === 'gone' ? 'exited' : tab.status}`)} />;
}

// 服务端的错误代码 → 说明（认不出的照原样放进 term.failed）
const ERR_KEYS: Record<string, string> = {
  'task-not-found': 'term.err.taskGone',
  'not-found': 'term.err.gone',
  'ssh-bad-host': 'term.err.sshHost',
  forbidden: 'term.err.forbidden',
  'bad-request': 'term.err.badRequest',
};

/** 一个标签的容器：终端的 DOM 由 store 放进 .term-host；出错、被别处打开时盖一层说明 */
function TermPane({ taskId, tab, active }: { taskId: string; tab: TermTab; active: boolean }) {
  const { t } = useT();
  const host = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { if (host.current) store.mount(tab.key, host.current); }, [tab.key]);
  const err = tab.status === 'error' ? tab.error : undefined;
  const known = err?.code === 'failed' && err.detail ? ERR_KEYS[err.detail] : undefined;
  return (
    <div className="term-pane" hidden={!active} role="tabpanel" id={`term-pane-${tab.key}`} aria-labelledby={`term-tab-${tab.key}`}>
      <div ref={host} className="term-host" />
      {err && (
        <div className="term-overlay">
          <Icon name="alert" size={16} />
          <div className="term-overlay-text">
            <div>{err.code === 'pty-unavailable' ? t('term.unavailable', { detail: err.detail ?? '' })
              : err.code === 'too-many' ? t('term.tooMany') : known ? t(known) : t('term.failed', { detail: err.detail ?? '' })}</div>
            {err.code === 'pty-unavailable' && <div className="muted small">{t('term.unavailableHint')}</div>}
            {/* 认出来的代码也留着，方便报问题 */}
            {known && <div className="muted small">{err.detail}</div>}
          </div>
          {err.code !== 'pty-unavailable' && <button type="button" className="btn sm" onClick={() => void store.restart(tab.key)}>{t('term.retry')}</button>}
        </div>
      )}
      {tab.status === 'replaced' && (
        <div className="term-overlay">
          <div className="term-overlay-text">{t('term.replaced')}</div>
          <button type="button" className="btn sm" onClick={() => { store.takeOver(tab.key); store.activate(taskId, tab.key); }}>{t('term.takeOver')}</button>
        </div>
      )}
    </div>
  );
}

/** 右键菜单：复制、粘贴、全选、清屏（固定在指针位置，放不下时往里挪） */
function TermMenu({ at, k, onClose }: { at: { x: number; y: number }; k: string; onClose: () => void }) {
  const { t } = useT();
  const ref = useMenuNav<HTMLDivElement>(true);
  const [pos, setPos] = useState(at);
  useLayoutEffect(() => {
    const r = ref.current?.getBoundingClientRect();
    if (!r) return;
    setPos({ x: Math.max(8, Math.min(at.x, window.innerWidth - r.width - 8)), y: Math.max(8, Math.min(at.y, window.innerHeight - r.height - 8)) });
  }, [at.x, at.y]);
  useEffect(() => {
    const onDown = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) onClose(); };
    document.addEventListener('mousedown', onDown);
    window.addEventListener('blur', onClose);
    return () => { document.removeEventListener('mousedown', onDown); window.removeEventListener('blur', onClose); };
  }, [onClose]);
  const run = (fn: () => void) => () => { onClose(); fn(); store.focus(k); };
  const sel = store.hasSelection(k);
  return (
    <div ref={ref} role="menu" aria-label={t('term.menu')} className="pop term-menu" style={{ left: pos.x, top: pos.y }}
      onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onClose(); store.focus(k); } }}>
      <button type="button" role="menuitem" tabIndex={-1} className="menu-row" disabled={!sel} onClick={run(() => store.copySelection(k))}>
        <Icon name="copy" size={16} /><span className="label">{t('term.copy')}</span>
      </button>
      <button type="button" role="menuitem" tabIndex={-1} className="menu-row" onClick={run(() => store.paste(k))}>
        <Icon name="note" size={16} /><span className="label">{t('term.paste')}</span>
      </button>
      <button type="button" role="menuitem" tabIndex={-1} className="menu-row" onClick={run(() => store.selectAll(k))}>
        <Icon name="frame" size={16} /><span className="label">{t('term.selectAll')}</span>
      </button>
      <div className="menu-sep" />
      <button type="button" role="menuitem" tabIndex={-1} className="menu-row" onClick={run(() => store.clear(k))}>
        <Icon name="tidy" size={16} /><span className="label">{t('term.clear')}</span>
      </button>
    </div>
  );
}

/** + 旁边的菜单：本机能用的 shell 和 WSL 发行版 */
function ShellMenu({ open, onClose, shells, onPick }: {
  open: boolean; onClose: () => void; shells: TerminalShells | null; onPick: (o: { shell?: TerminalShells['shells'][number]['kind']; distro?: string }) => void;
}) {
  const { t } = useT();
  const def = shells?.shells.find((s) => s.kind === 'default');
  const rest = shells?.shells.filter((s) => s.kind !== 'default') ?? [];
  return (
    <Popover open={open} onClose={onClose} menu anchor="top-left" className="term-shells" label={t('term.newWith')}>
      <div className="section-label">{t('term.shellsTitle')}</div>
      {!shells && <div className="pop-note">{t('term.loadingShells')}</div>}
      {def && (
        <button type="button" role="menuitem" tabIndex={-1} className="menu-row" onClick={() => { onClose(); onPick({}); }}>
          <Icon name="terminal" size={16} /><span className="label">{t('term.defaultShell', { name: def.label })}</span>
        </button>
      )}
      {rest.map((s) => (
        <button key={s.kind} type="button" role="menuitem" tabIndex={-1} className="menu-row" disabled={!s.available} title={s.path}
          onClick={() => { onClose(); onPick({ shell: s.kind }); }}>
          <Icon name="terminal" size={16} /><span className="label">{s.label}</span>
          {!s.available && <span className="meta">{t('term.notFound')}</span>}
        </button>
      ))}
      {!!shells?.distros.length && <div className="menu-sep" />}
      {shells?.distros.map((d) => (
        <button key={d} type="button" role="menuitem" tabIndex={-1} className="menu-row" onClick={() => { onClose(); onPick({ shell: 'wsl', distro: d }); }}>
          <Icon name="remote" size={16} /><span className="label">{t('term.wslDistro', { name: d })}</span>
        </button>
      ))}
    </Popover>
  );
}

export function TerminalDock({ taskId, height, onHide }: {
  taskId: string;
  height: number;
  /** 收起终端区；focusComposer = 用户点了收起（焦点回到输入框） */
  onHide: (focusComposer: boolean) => void;
}) {
  const { t } = useT();
  const view = useTaskTerminals(taskId);
  const body = useRef<HTMLDivElement>(null);
  const [menu, setMenu] = useState(false);
  const [shells, setShells] = useState<TerminalShells | null>(null);
  const [ctx, setCtx] = useState<{ x: number; y: number; k: string } | null>(null);
  const [confirm, setConfirm] = useState<TermTab | null>(null);
  const [dontAsk, setDontAsk] = useState(false);
  const newKey = useShortcutLabel('terminal.new');
  const toggleKey = useShortcutLabel('panel.terminal');
  const keyTip = (label: string, key: string) => (key ? `${label} (${key})` : label);

  useEffect(() => { void store.ensureTask(taskId); }, [taskId]);
  // 本机的 shell（只有一个时不显示选择菜单）
  useEffect(() => {
    let live = true;
    store.shells().then((s) => { if (live) setShells(s); }).catch(() => {});
    return () => { live = false; };
  }, []);
  // 一个终端都没有了（关掉了最后一个，或重启应用后服务端没有）：收起
  useEffect(() => {
    if (view.loaded && !view.creating && view.tabs.length === 0) onHide(false);
  }, [view.loaded, view.creating, view.tabs.length]);
  // 换了当前标签（或刚挂上）：量一下大小，不抢焦点
  useEffect(() => { if (view.active) store.activate(taskId, view.active, false); }, [view.active, taskId]);
  // 终端区大小变了（拖动把手、窗口缩放、面板开关）：等一帧再加 80ms 防抖后重新量
  useEffect(() => {
    const el = body.current;
    if (!el) return;
    let raf = 0;
    let timer = 0;
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(raf);
      window.clearTimeout(timer);
      raf = requestAnimationFrame(() => { timer = window.setTimeout(() => store.refit(taskId), 80); });
    });
    ro.observe(el);
    return () => { ro.disconnect(); cancelAnimationFrame(raf); window.clearTimeout(timer); };
  }, [taskId]);

  const doClose = (tab: TermTab) => {
    const wasActive = view.active === tab.key;
    store.close(tab.key);
    const next = store.snapshot(taskId).active;
    // 关掉的是最后一个：收起，焦点回到输入框
    if (!next) onHide(true);
    else if (wasActive) store.activate(taskId, next);
  };
  const requestClose = async (tab: TermTab) => {
    if (await store.needsConfirm(tab.key)) { setDontAsk(false); setConfirm(tab); } else doClose(tab);
  };
  // 标签条的键盘：左右 / Home / End 换标签（焦点跟着走），Delete 关掉当前标签
  const onTabsKey = (e: RKeyboardEvent) => {
    const tabs = view.tabs;
    const i = tabs.findIndex((x) => x.key === view.active);
    if (!tabs.length || i < 0) return;
    let j = -1;
    if (e.key === 'ArrowRight') j = (i + 1) % tabs.length;
    else if (e.key === 'ArrowLeft') j = (i - 1 + tabs.length) % tabs.length;
    else if (e.key === 'Home') j = 0;
    else if (e.key === 'End') j = tabs.length - 1;
    else if (e.key === 'Delete') { e.preventDefault(); void requestClose(tabs[i]); return; }
    if (j < 0) return;
    e.preventDefault();
    const k = tabs[j].key;
    store.activate(taskId, k, false);
    requestAnimationFrame(() => document.getElementById(`term-tab-${k}`)?.focus());
  };
  const shellMenu = !!shells && (shells.shells.length > 1 || shells.distros.length > 0);
  const active = view.tabs.find((x) => x.key === view.active);

  return (
    <div className="term-dock" style={{ height }} aria-label={t('term.title')} role="region">
      <div className="term-bar">
        <div className="term-tabs" role="tablist" aria-label={t('term.tabs')} onKeyDown={onTabsKey}>
          {view.tabs.map((tab) => {
            const on = tab.key === view.active;
            const name = tab.title || t('term.title');
            return (
              <div key={tab.key} className={`term-tab${on ? ' active' : ''}`} role="presentation">
                <button type="button" role="tab" aria-selected={on} className="term-tab-main" title={name}
                  id={`term-tab-${tab.key}`} aria-controls={`term-pane-${tab.key}`}
                  // 只有当前标签进 Tab 顺序，其余用方向键
                  tabIndex={on ? 0 : -1}
                  onClick={() => store.activate(taskId, tab.key)}
                  // 中键关闭（和浏览器标签一样）
                  onMouseDown={(e) => { if (e.button === 1) e.preventDefault(); }}
                  onAuxClick={(e) => { if (e.button === 1) void requestClose(tab); }}>
                  <TabMark tab={tab} />
                  <span className="ellipsis">{name}</span>
                </button>
                {/* 不进 Tab 顺序（tablist 里只放标签）：键盘用 Delete 关当前标签 */}
                <button type="button" className="term-tab-x" tabIndex={-1} aria-hidden="true" title={t('term.close')} onClick={() => void requestClose(tab)}>
                  <Icon name="x" size={12} />
                </button>
              </div>
            );
          })}
        </div>
        <span className="pop-anchor term-new">
          <button type="button" className="icon-btn sm" aria-label={t('term.new')} title={keyTip(t('term.new'), newKey)}
            onClick={() => void store.create(taskId)}>
            <Icon name="plus" size={14} />
          </button>
          {shellMenu && (
            <button type="button" className="icon-btn sm term-new-more" aria-label={t('term.newWith')} title={t('term.newWith')}
              aria-haspopup="menu" aria-expanded={menu} onClick={() => setMenu(!menu)}>
              <Icon name="chevronDown" size={12} />
            </button>
          )}
          <ShellMenu open={menu} onClose={() => setMenu(false)} shells={shells} onPick={(o) => void store.create(taskId, o)} />
        </span>
        <span className="spacer" />
        <button type="button" className="icon-btn sm" aria-label={t('term.clear')} title={t('term.clear')} disabled={!active}
          onClick={() => { if (active) { store.clear(active.key); store.focus(active.key); } }}>
          <Icon name="tidy" size={14} />
        </button>
        <button type="button" className="icon-btn sm" aria-label={t('term.hide')} title={keyTip(t('term.hide'), toggleKey)} onClick={() => onHide(true)}>
          <Icon name="chevronDown" size={15} />
        </button>
      </div>
      <div ref={body} className="term-body"
        onContextMenu={(e) => {
          if (!view.active) return;
          e.preventDefault();
          setCtx({ x: e.clientX, y: e.clientY, k: view.active });
        }}>
        {view.tabs.map((tab) => <TermPane key={tab.key} taskId={taskId} tab={tab} active={tab.key === view.active} />)}
      </div>
      {ctx && <TermMenu at={ctx} k={ctx.k} onClose={() => setCtx(null)} />}
      <Modal open={!!confirm} onClose={() => setConfirm(null)} title={t('term.confirmTitle')}>
        <div className="small muted">{t('term.confirmBody', { name: confirm?.title || t('term.title') })}</div>
        <label className="check-row"><input type="checkbox" checked={dontAsk} onChange={(e) => setDontAsk(e.target.checked)} />{t('term.confirmDontAsk')}</label>
        <div className="row-btns modal-foot">
          <span className="spacer" />
          {/* 默认焦点放在取消上（和退出确认一样）：顺手按 Enter 不会结束程序 */}
          <button type="button" className="btn" autoFocus onClick={() => setConfirm(null)}>{t('term.cancel')}</button>
          <button type="button" className="btn primary" onClick={() => {
            const tab = confirm;
            setConfirm(null);
            if (!tab) return;
            if (dontAsk) void api.settings({ terminalConfirmClose: false }).catch(() => {});
            doClose(tab);
          }}>{t('term.confirmClose')}</button>
        </div>
      </Modal>
    </div>
  );
}
