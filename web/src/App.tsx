import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as RKeyboardEvent } from 'react';
import type { AppState, Flow, Lang, ProjectInfo, RoleColors, RoleKind, Settings as AppSettings, SshConnection, WslDistroInfo } from '../../shared/types.ts';
import { HISTORY_AGENTS } from '../../shared/types.ts';
import { folderName, foldersOf, samePath } from '../../shared/projectFolders.ts';
import { api, ApiError, dataFolderApi, useLive } from './api.ts';
import { lineText } from './SettingsData.tsx';
import { DATA_FOLDER_EVENT, errorLine, unreadableLine } from './dataFolder.ts';
import { Flows } from './Flows.tsx';
import { LangContext, errorText, makeT, useT } from './i18n.ts';
import { Plugins } from './Plugins.tsx';
import { setPluginSettings } from './agaPlugins.ts';
import { Usage } from './Usage.tsx';
import { Settings, type ThemePref } from './Settings.tsx';
import { applyThemeStyle, isThemeStyle, readThemeStyle, saveThemeStyle, type ThemeStyle } from './themes.ts';
import { FONT_SCALES, initZoom, useFontScale } from './zoom.ts';
import { initWco } from './wco.ts';
import { setHostPlatform } from './hostPlatform.ts';
import { LogoMark } from './Logo.tsx';
import { Sidebar, groupTasks, stepTask, type Nav, type SideCommand } from './Sidebar.tsx';
import { SearchDialog, type SearchAction } from './SearchDialog.tsx';
import { ShortcutKbd, installShortcuts, setShortcutOverrides, useShortcut } from './hotkeys.tsx';
import { TaskView } from './TaskView.tsx';
import { patchChoice } from './composerChoice.ts';
import { pillShapeOf, sanitizeFlow } from '../../shared/flow.ts';
import { CustomRolesContext } from './RelayRail.tsx';
import { ModelCatalogsProvider } from './modelNames.tsx';
import { SshDialog } from './SshDialog.tsx';
import { Icon, MenuCheck, agentName, Modal, ResizeHandle, desktop, plural, setLinkTarget, sshHostOf, useMenuNav, useWidth } from './ui.tsx';
import { QUESTION_KEY, hostNotify, notifyKind, notifySoundOf, playSound, shouldNotify } from './notify.ts';
import { applyReduceMotion, motionReduced } from './motion.ts';
import { applyRoleColors, cacheRoleColors, cachedRoleColors } from './rolePalettes.ts';
import { Onboarding } from './Onboarding.tsx';
import { GettingStarted } from './GettingStarted.tsx';
import { reopenPatch, shouldShowWizard } from './onboardingFlow.ts';
import { BranchPicker, useFixedPlace } from './git/BranchPicker.tsx';
import { WorktreeMini } from './WorktreeMini.tsx';
import { WorktreeBase } from './WorktreeBase.tsx';
import { worktreeChoice, worktreeParams } from './worktree.ts';
import { historyText, setHistorySink, watchHistoryJob } from './history.ts';
import { NavArrows, initNav, pushNav } from './NavArrows.tsx';
import { FoldersLine, HistoryLine, ProjectFoldersDialog } from './ProjectFolders.tsx';
import './home.css';
import { ask, embed, embedProject, embedReady, hostCan, notifyInHost, onEmbedEvent, openPageInHost, relayToOther, reportView, setHostColors, useEmbedTheme, useHostColors } from './embed.ts';
import { EmbedHead } from './EmbedHead.tsx';

type View = { kind: 'task'; id: string | null } | { kind: 'settings' } | { kind: 'plugins' } | { kind: 'flows' } | { kind: 'usage' };

function readHash(): View {
  const h = location.hash;
  if (h === '#/settings') return { kind: 'settings' };
  if (h === '#/plugins') return { kind: 'plugins' };
  if (h === '#/flows') return { kind: 'flows' };
  if (h === '#/usage') return { kind: 'usage' };
  const m = /^#\/task\/([\w-]+)$/.exec(h);
  return { kind: 'task', id: m ? m[1] : null };
}

/**
 * 嵌在 VS Code 里时每个界面只管一类页面：侧边栏只有任务（别的页面在标签页里开），
 * 标签页只有流程、设置这些页面（任务在侧边栏里）。没嵌入时就是 readHash。
 */
function readView(): View {
  const v = readHash();
  if (embed === 'sidebar') return v.kind === 'task' ? v : { kind: 'task', id: null };
  if (embed === 'page') return v.kind === 'task' ? { kind: 'flows' } : v;
  return v;
}

// ---------- 主题 ----------
function useTheme() {
  const [pref, setPref] = useState<ThemePref>(() => (localStorage.getItem('aga.theme') as ThemePref) || 'system');
  // 主题（一整套配色）和亮暗分开：每套主题都有自己的亮色和暗色
  const [style, setStyle] = useState<ThemeStyle>(readThemeStyle);
  // 嵌在 VS Code 里：亮暗跟着它走（不改用户自己存的选择）
  const host = useEmbedTheme();
  // 嵌在 VS Code 里、外观选的是“跟随 VS Code”：用它的颜色，AGA 的主题当成默认的（存着的选择不动）。没嵌入时一直是 false
  const hostColors = useHostColors();
  useEffect(() => {
    // 嵌在 VS Code 里亮暗跟着它走，用户自己存的选择不动
    if (!host) localStorage.setItem('aga.theme', pref);
    saveThemeStyle(style);
    const mq = matchMedia('(prefers-color-scheme: light)');
    const apply = () => {
      const theme = host ?? (pref === 'system' ? (mq.matches ? 'light' : 'dark') : pref);
      const shown = hostColors ? 'default' : style;
      applyThemeStyle(shown);
      document.documentElement.dataset.theme = theme;
      desktop?.setTheme(theme, shown);
    };
    apply();
    mq.addEventListener('change', apply);
    return () => mq.removeEventListener('change', apply);
  }, [pref, style, host, hostColors]);
  return [pref, setPref, style, setStyle, hostColors] as const;
}

// 启动时先用上次的角色颜色，设置加载完再按设置来
applyRoleColors(cachedRoleColors());

/** 角色颜色：按设置和当前亮 / 暗主题，在根元素上设 --user-plan 等；切换主题时重算 */
function useRoleColors(rc: RoleColors | undefined, ready: boolean) {
  const key = JSON.stringify(rc ?? null);
  useEffect(() => {
    if (!ready) return;
    const apply = () => applyRoleColors(rc);
    apply();
    cacheRoleColors(rc);
    const mo = new MutationObserver(apply);
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-style', 'data-host-colors', 'data-vscode-kind'] });
    return () => mo.disconnect();
  }, [key, ready]);
}

/**
 * 任务跑完、出错或在等回答时发系统通知（设置 → 通知）：哪些事、什么时候、要不要响。
 * current：正在看的任务；“一直发”时窗口在前台且正看着它就不发。
 */
function useTaskNotifications(state: AppState | null, current: string | null, open: (id: string) => void, mine?: { current: string | null }) {
  // 在这个界面里开过的任务
  const opened = useRef(new Set<string>());
  if (current) opened.current.add(current);
  const prev = useRef<Map<string, { running: boolean; statusKey?: string }> | null>(null);
  const t = makeT(state?.settings.lang ?? 'en');
  useEffect(() => {
    if (!state) return;
    const before = prev.current;
    const now = new Map(state.tasks.map((x) => [x.id, { running: x.running, statusKey: x.statusKey }]));
    prev.current = now;
    const s = state.settings;
    if (embed) {
      // 嵌在 VS Code 里：页面发不了系统通知，报给插件用 VS Code 的通知弹。
      // 只有侧边栏报（标签页也挂着这个界面，都报就重复了），只报这个窗口的项目里的任务（别的窗口各报各的）
      // “这个窗口的”= 在这个侧边栏里开过的（新建的也算），加上这个窗口的文件夹里的。
      // 窗口没开文件夹时侧边栏用的是最近的项目，那多半是别的窗口的，所以只算开过的：
      // 开过哪些插件那边也记着（这一页重新加载后就不记得了），所以都报过去，由它来挑
      if (embed !== 'sidebar' || !before) return;
      for (const x of state.tasks) {
        const ours = opened.current.has(x.id) || (!!mine?.current && x.cwd === mine.current);
        if (!ours && embedProject) continue;
        const kind = notifyKind(before.get(x.id), now.get(x.id)!);
        const how = kind && hostNotify(s, kind, x.id === current);
        if (!kind || !how) continue;
        notifyInHost({ kind, task: x.id, title: x.title || t('task.untitled'), body: plural(t(x.statusKey ?? 'side.done', x.statusVars), x.statusVars?.n), unlessFront: how.unlessFront, ...(ours ? { mine: true } : {}) });
      }
      return;
    }
    if (!before || !s.notify || !('Notification' in window) || Notification.permission !== 'granted') return;
    const hidden = document.hidden;
    const focused = document.hasFocus();
    let rang = false;
    for (const x of state.tasks) {
      const kind = notifyKind(before.get(x.id), now.get(x.id)!);
      if (!kind || !shouldNotify(s, kind, { hidden, focused, viewing: x.id === current })) continue;
      // 一批里只响一次；响了就让系统通知别再出声
      if (!rang) rang = playSound(notifySoundOf(s));
      const n = new Notification(x.title || 'AGA', { body: t(x.statusKey ?? 'side.done', x.statusVars), tag: x.id, silent: rang });
      n.onclick = () => { window.focus(); open(x.id); n.close(); };
    }
  }, [state?.tasks]);
}

/** 任务栏 / Dock 角标：等你回答的任务数（设置里能关） */
function useDockBadge(state: AppState | null) {
  const on = state?.settings.dockBadge !== false;
  const n = on ? (state?.tasks ?? []).filter((x) => x.statusKey === QUESTION_KEY).length : 0;
  useEffect(() => { if (state) desktop?.setBadge?.(n); }, [n, !!state]);
}

// ---------- 项目：首页中间的项目卡片、顶栏面包屑，以及共用的项目菜单 ----------

/** \\wsl.localhost\Ubuntu\... → Ubuntu */
const wslDistroOf = (p: string) => /^[\\/]{2}wsl(?:\.localhost|\$)[\\/]([^\\/]+)/i.exec(p)?.[1] ?? null;

type EnvKind = 'local' | 'wsl' | 'ssh';
interface Env { kind: EnvKind; key: string; name?: string }

/** 路径属于哪个环境：本机 / WSL 发行版 / SSH 主机 */
function envOf(p: string): Env {
  const host = sshHostOf(p);
  if (host) return { kind: 'ssh', key: `ssh:${host.toLowerCase()}`, name: host };
  const d = wslDistroOf(p);
  if (d) return { kind: 'wsl', key: `wsl:${d.toLowerCase()}`, name: d };
  return { kind: 'local', key: 'local' };
}

/** 环境里的路径（WSL / SSH 去掉前缀，变成 Linux 路径） */
function innerPath(p: string): string {
  if (sshHostOf(p)) return p.replace(/^ssh:\/\/[^/]+/i, '') || '/';
  if (wslDistroOf(p)) return p.replace(/^[\\/]{2}wsl(?:\.localhost|\$)[\\/][^\\/]+/i, '').replace(/\\/g, '/') || '/';
  return p;
}

const segsOf = (p: string) => p.split(/[\\/]+/).filter(Boolean);

/** 项目名：只要最后一段；SSH 是 主机:名字 */
export function projectName(p: string): string {
  const base = segsOf(innerPath(p)).pop() ?? p;
  const host = sshHostOf(p);
  return host ? `${host}:${base}` : base;
}

/** 家目录缩成 ~ */
function tildify(p: string): string {
  return p
    .replace(/^[a-z]:\\Users\\[^\\]+(?=\\|$)/i, '~')
    .replace(/^\/(?:home|Users)\/[^/]+(?=\/|$)/, '~')
    .replace(/^\/root(?=\/|$)/, '~');
}

/** 第二行：上一级目录（WSL / SSH 前面加环境） */
function projectWhere(p: string): string {
  const env = envOf(p);
  const inner = innerPath(p).replace(/[\\/]+$/, '');
  const cut = Math.max(inner.lastIndexOf('/'), inner.lastIndexOf('\\'));
  let parent = cut > 0 ? inner.slice(0, cut) : inner.slice(0, cut + 1) || '/';
  if (/^[a-z]:$/i.test(parent)) parent += '\\';
  const loc = tildify(parent);
  if (env.kind === 'wsl') return `WSL · ${env.name} · ${loc}`;
  if (env.kind === 'ssh') return `SSH · ${env.name} · ${loc}`;
  return loc;
}

const looksLikePath = (q: string) => /^(\/|~|[a-z]:[\\/]|\\\\|ssh:\/\/)/i.test(q.trim());

/** 打开项目菜单时的选项：预先填好的搜索内容、是否先选中“打开文件夹…”、限定在某个 WSL 发行版里（输入框只放 Linux 路径） */
interface MenuOpen { query?: string; focusOpen?: boolean; wsl?: { distro: string; home: string } }

/** WSL 发行版里的 Linux 路径（~ 是发行版的家目录）→ \\wsl.localhost\发行版\... ；不是绝对路径时返回 null */
function wslScoped(scope: { distro: string; home: string }, q: string): string | null {
  const s = q.trim().replace(/^~(?=$|\/)/, scope.home.replace(/\/+$/, ''));
  if (!s.startsWith('/')) return null;
  return `\\\\wsl.localhost\\${scope.distro}${s.replace(/\/+$/, '').replace(/\//g, '\\') || '\\'}`;
}

/** 家目录 → 输入框里显示的 ~/ */
const homeQuery = (home: string) => `${tildify(home.replace(/\/+$/, '') || '/')}/`.replace(/\/\/$/, '/');

const reducedMotion = motionReduced;

/** 没有自定义角色时用同一个空数组，免得每次渲染都换新值 */
const EMPTY_ROLES: RoleKind[] = [];

/** 项目菜单的打开 / 选择 / 浏览 / SSH；卡片和面包屑共用 */
function useProjectMenu(onChoose: (p: string) => void, notify: (m: string) => void) {
  const { t } = useT();
  const [menu, setMenuRaw] = useState<MenuOpen | null>(null);
  // 关闭时先淡出 100ms 再卸载
  const [leaving, setLeaving] = useState(false);
  const leaveTimer = useRef<number | undefined>(undefined);
  const [ssh, setSsh] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const setMenu = (m: MenuOpen | null) => { window.clearTimeout(leaveTimer.current); setLeaving(false); setMenuRaw(m); };
  const close = (focus = true) => {
    if (focus) trigger.current?.focus();
    window.clearTimeout(leaveTimer.current);
    if (reducedMotion()) { setMenuRaw(null); setLeaving(false); return; }
    setLeaving(true);
    leaveTimer.current = window.setTimeout(() => { setMenuRaw(null); setLeaving(false); }, 100);
  };
  useEffect(() => () => window.clearTimeout(leaveTimer.current), []);
  /** 检查路径，存在就切换过去 */
  const choose = async (p: string): Promise<boolean> => {
    if (!p.trim()) return false;
    const r = await api.project(p.trim()).catch(() => null);
    if (!r?.exists) return false;
    onChoose(r.agentCwd);
    close();
    return true;
  };
  const browse = async () => {
    close(false);
    try {
      // 桌面应用用系统的文件夹对话框；浏览器里由本地服务弹出
      if (!desktop) notify(t('project.picking'));
      const p = desktop ? await desktop.pickFolder() : (await api.pickFolder()).path;
      if (p && !(await choose(p))) notify(t('home.folderMissing'));
    } catch (e) { notify(String(e)); }
  };
  /** 连上 SSH 主机后，在菜单里填好远程家目录，接着补全路径 */
  const openHost = async (host: string) => {
    try {
      const [h] = (await api.ssh(host)).filter((x) => x.host === host);
      if (!h?.ok) { notify(`${errorText(t, h?.error ?? 'ssh-connect')}${h?.detail ? `\n${h.detail.split('\n').slice(-2).join(' ')}` : ''}`); return; }
      setMenu({ query: `ssh://${host}${h.home ?? '/'}` });
    } catch (e) { notify(String(e)); }
  };
  /** 菜单是否开着（淡出中的算关着） */
  const shown = !!menu && !leaving;
  return { menu, setMenu, leaving, shown, ssh, setSsh, trigger, close, choose, browse, openHost };
}
type ProjectMenuApi = ReturnType<typeof useProjectMenu>;

/** 别的页面按了“打开文件夹”：回到首页后马上打开项目菜单 */
let openMenuOnHome = false;

/** 首页上“打开文件夹”（默认 Ctrl/⌘+O）：打开项目菜单；菜单开着时直接“打开文件夹…” */
function useOpenKey(pm: ProjectMenuApi, hasPath: boolean) {
  // 嵌在 VS Code 里不占这个键：Ctrl+O / Ctrl+K Ctrl+O 留给 VS Code 自己的“打开文件 / 文件夹”
  useShortcut('app.open-folder', () => { if (pm.shown) pm.browse(); else pm.setMenu(hasPath ? {} : { focusOpen: true }); }, !embed);
  useEffect(() => {
    if (!openMenuOnHome) return;
    openMenuOnHome = false;
    pm.setMenu(hasPath ? {} : { focusOpen: true });
  }, []);
  // 已经在首页时（搜索对话框里的“打开文件夹…”）：直接打开项目菜单
  useEffect(() => {
    const on = () => pm.setMenu(hasPath ? {} : { focusOpen: true });
    window.addEventListener('aga:open-folder', on);
    return () => window.removeEventListener('aga:open-folder', on);
  }, [hasPath]);
}

/** 项目菜单（.pop.project-menu）：搜索或粘贴路径、最近的项目（两行，数字键选）、打开文件夹、SSH */
function ProjectMenu({ pm, current, recent }: { pm: ProjectMenuApi; current: string | null; recent: string[] }) {
  const { t } = useT();
  const open = pm.menu!;
  // 限定在 WSL 发行版里：输入框前面显示“WSL · 发行版”，输入框里只有 Linux 路径（不显示 \\wsl.localhost\...）
  const [scope, setScope] = useState(open.wsl ?? null);
  const [q, setQ] = useState(open.wsl ? (open.query ?? homeQuery(open.wsl.home)) : (open.query ?? ''));
  const [err, setErr] = useState(false);
  const [busy, setBusy] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const isPath = scope ? !!wslScoped(scope, q) : looksLikePath(q);
  const inScope = (p: string) => !scope || envOf(p).key === `wsl:${scope.distro.toLowerCase()}`;
  const rows = (isPath ? recent : recent.filter((p) => !q.trim() || projectName(p).toLowerCase().includes(q.trim().toLowerCase()))).filter(inScope);
  type Item = { kind: 'path' } | { kind: 'recent'; path: string } | { kind: 'browse' } | { kind: 'ssh' };
  const items: Item[] = [
    ...(isPath ? [{ kind: 'path' } as const] : []),
    ...rows.map((path) => ({ kind: 'recent', path }) as const),
    // 嵌在 VS Code 里不提供 SSH（远程的项目用 VS Code 的 Remote-SSH 打开，设置里也没有管理 SSH 连接的那一行）
    { kind: 'browse' }, ...(embed ? [] : [{ kind: 'ssh' } as const]),
  ];
  const browseAt = items.findIndex((x) => x.kind === 'browse');
  const [active, setActive] = useState(() => (open.focusOpen ? browseAt : 0));
  useEffect(() => { setActive(open.focusOpen && !q ? browseAt : 0); setErr(false); }, [q]);
  // 选中的行滚进视野
  useEffect(() => { root.current?.querySelector<HTMLElement>(`[data-i="${active}"]`)?.scrollIntoView({ block: 'nearest' }); }, [active]);
  // 用固定定位贴在触发处下面（不被对话区的滚动裁掉、浮在输入框上面）；下面放不下而上面更宽时翻到上面
  const [pos, setPos] = useState<CSSProperties>({ visibility: 'hidden' });
  useLayoutEffect(() => {
    const place = () => {
      const a = root.current?.parentElement?.getBoundingClientRect();
      if (!a) return;
      const below = window.innerHeight - a.bottom - 18;
      const above = a.top - 18;
      const left = Math.max(8, Math.min(a.left + (root.current!.parentElement!.classList.contains('crumb-anchor') ? -6 : 0), window.innerWidth - 388));
      setPos(below < 260 && above > below
        ? { left, bottom: window.innerHeight - a.top + 6, maxHeight: Math.min(400, above) }
        : { left, top: a.bottom + 6, maxHeight: Math.min(400, below) });
    };
    place();
    window.addEventListener('resize', place);
    document.addEventListener('scroll', place, true);
    return () => { window.removeEventListener('resize', place); document.removeEventListener('scroll', place, true); };
  }, []);
  // 点外面关闭（菜单本身和触发按钮算里面；卡片上的环境小菜单等其它地方算外面）
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const x = e.target as Node;
      if (root.current?.contains(x) || pm.trigger.current?.contains(x)) return;
      pm.close(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, []);

  const pick = async (it: Item | undefined) => {
    if (!it || busy) return;
    if (it.kind === 'browse') { pm.browse(); return; }
    if (it.kind === 'ssh') { pm.close(false); pm.setSsh(true); return; }
    const p = it.kind === 'path' ? (scope ? wslScoped(scope, q) ?? '' : q.trim()) : it.path;
    if (it.kind === 'recent' && p === current) { pm.close(); return; }
    setBusy(true);
    const ok = await pm.choose(p);
    setBusy(false);
    if (!ok) setErr(true);
  };
  const onKey = (e: RKeyboardEvent) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const d = e.key === 'ArrowDown' ? 1 : -1;
      setActive((a) => (a + d + items.length) % items.length);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      pick(items[active]);
    } else if (e.key === 'Escape') {
      e.preventDefault(); e.stopPropagation();
      pm.close();
    } else if (e.key === 'Backspace' && scope && !q) {
      // 输入框空了再退格：去掉 WSL 限定
      e.preventDefault();
      setScope(null);
    } else if (/^[1-9]$/.test(e.key) && !q && !e.ctrlKey && !e.metaKey && !e.altKey) {
      // 搜索框空着时，数字键直接选最近的第几个
      const p = rows[Number(e.key) - 1];
      if (p) { e.preventDefault(); pick({ kind: 'recent', path: p }); }
    }
  };
  const segs = segsOf(innerPath(q.trim()));
  const short = `…/${segs.slice(-2).join('/')}`;
  let n = 0;
  const idx = () => n++;
  return (
    <div ref={root} className={`pop project-menu ${pos.bottom != null ? 'up' : 'down'}${pm.leaving ? ' leaving' : ''}`} style={pos} role="dialog" aria-label={t('project.title')} onKeyDown={onKey}>
      <div className="pm-search">
        <Icon name="search" size={14} />
        {scope && <span className="pm-scope">WSL · {scope.distro}</span>}
        <input autoFocus value={q} placeholder={t('project.search')} aria-label={t('project.search')} spellCheck={false}
          role="combobox" aria-expanded="true" aria-controls="aga-project-list" aria-activedescendant={`aga-pm-${active}`}
          onChange={(e) => setQ(e.target.value)} />
      </div>
      <div className="pm-body" id="aga-project-list" role="listbox">
        {isPath && (() => {
          const i = idx();
          return (
            <>
              <button type="button" id={`aga-pm-${i}`} data-i={i} role="option" aria-selected={active === i} className="menu-row" data-active={active === i}
                title={q.trim()} onMouseEnter={() => setActive(i)} onClick={() => pick({ kind: 'path' })}>
                <Icon name="folder" size={16} />
                <span className="label"><span className="pm-open">{t('panel.open')}</span>{short}</span>
                {busy && <span className="pc-spin" aria-hidden="true" />}
              </button>
              {err && <div className="pm-err" role="alert">{t('home.folderMissing')}</div>}
            </>
          );
        })()}
        {rows.length > 0 && <div className="section-label">{t('project.recent')}</div>}
        {!isPath && err && <div className="pm-err" role="alert">{t('home.folderMissing')}</div>}
        {rows.length > 0 && (
          <div ref={list} className="pm-recent">
            {rows.map((p, k) => {
              const i = idx();
              const cur = p === current;
              return (
                <button key={p} type="button" id={`aga-pm-${i}`} data-i={i} role="option" aria-selected={active === i}
                  className="menu-row two pm-row" data-active={active === i} title={p}
                  onMouseEnter={() => setActive(i)} onClick={() => pick({ kind: 'recent', path: p })}>
                  <span className="pm-text">
                    <span className="pm-name">{projectName(p)}</span>
                    <span className="pm-where"><bdi>{projectWhere(p)}</bdi></span>
                  </span>
                  {cur ? <MenuCheck /> : k < 9 ? <span className="menu-digit">{k + 1}</span> : null}
                </button>
              );
            })}
          </div>
        )}
        <div className="menu-sep" />
        {(() => {
          const i = idx();
          return (
            <button type="button" id={`aga-pm-${i}`} data-i={i} role="option" aria-selected={active === i} className="menu-row" data-active={active === i}
              onMouseEnter={() => setActive(i)} onClick={() => pick({ kind: 'browse' })}>
              <Icon name="folder" size={16} /><span className="label">{t('project.open')}</span>{!embed && <ShortcutKbd id="app.open-folder" />}
            </button>
          );
        })()}
        {!embed && (() => {
          const i = idx();
          return (
            <button type="button" id={`aga-pm-${i}`} data-i={i} role="option" aria-selected={active === i} className="menu-row" data-active={active === i}
              onMouseEnter={() => setActive(i)} onClick={() => pick({ kind: 'ssh' })}>
              <Icon name="terminal" size={16} /><span className="label">{t('project.ssh')}</span>
            </button>
          );
        })()}
      </div>
    </div>
  );
}

/** 已保存的 SSH 连接 → 路径里用的主机（host 或 host:端口） */
const sshTarget = (c: SshConnection) => (c.port ? `${c.host}:${c.port}` : c.host);

/** 发行版列表：失败或空的结果不留着，下次打开菜单再问（WSL 可能还在启动） */
let wslCache: Promise<WslDistroInfo[]> | null = null;

/** 环境小菜单：本机、WSL 发行版、保存的 SSH 主机；选了就切到这个环境里最近的项目 */
function EnvMini({ path, info, recent, ssh, pm }: {
  path: string; info: ProjectInfo | null; recent: string[]; ssh: SshConnection[]; pm: ProjectMenuApi;
}) {
  const { t } = useT();
  const [open, setOpen] = useState(false);
  const [distros, setDistros] = useState<WslDistroInfo[]>([]);
  const menu = useMenuNav(open);
  const wrap = useRef<HTMLSpanElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const env = envOf(path);
  const saved = ssh.find((c) => sshTarget(c).toLowerCase() === env.name?.toLowerCase());
  const label = env.kind === 'local' ? t('env.local') : env.kind === 'wsl' ? `WSL · ${env.name}` : `SSH · ${saved?.name || env.name}`;
  const icon = env.kind === 'local' ? 'monitor' : env.kind === 'wsl' ? 'box' : 'terminal';
  useEffect(() => {
    if (!open) return;
    wslCache ??= api.wsl().then((l) => { if (!l.length) wslCache = null; return l; }, () => { wslCache = null; return []; });
    wslCache.then(setDistros);
    const onDown = (e: MouseEvent) => { if (!wrap.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);
  const pos = useFixedPlace(open, btn, menu, [distros.length, ssh.length]);
  const go = (to: Env, root: () => void) => {
    setOpen(false);
    if (to.key === env.key) return;
    const hit = recent.find((p) => envOf(p).key === to.key);
    if (hit) pm.choose(hit); else root();
  };
  const row = (key: string, ic: string, text: string, onClick: () => void) => (
    <button key={key} type="button" role="menuitemradio" aria-checked={env.key === key} className="menu-row" tabIndex={-1} onClick={onClick}>
      <Icon name={ic} size={16} /><span className="label">{text}</span>{env.key === key && <MenuCheck />}
    </button>
  );
  return (
    <span ref={wrap} className="pop-anchor pc-anchor">
      <button ref={btn} type="button" className="pc-mini" aria-haspopup="menu" aria-expanded={open}
        title={info?.warnNotWindowsDrive ? t('project.notWindows') : undefined} onClick={() => setOpen(!open)}>
        <Icon name={icon} size={14} /><span className="pc-env">{label}</span><Icon name="chevronDown" size={10} className="pc-chev" />
      </button>
      {open && (
        <div ref={menu} role="menu" style={pos} className={`pop pc-pop pc-fixed ${pos.bottom != null ? 'up' : 'down'}`}
          onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setOpen(false); btn.current?.focus(); } }}>
          {row('local', 'monitor', t('env.local'), () => go({ kind: 'local', key: 'local' }, () => pm.browse()))}
          {distros.map((d) => row(`wsl:${d.name.toLowerCase()}`, 'box', `WSL · ${d.name}`,
            () => go({ kind: 'wsl', key: `wsl:${d.name.toLowerCase()}` }, () => pm.setMenu({ wsl: { distro: d.name, home: d.home ?? '/' } }))))}
          {/* 嵌在 VS Code 里不列 SSH（设置里也没有那一行）：远程的项目用 VS Code 的 Remote-SSH 打开 */}
          {!embed && ssh.map((c) => {
            const host = sshTarget(c);
            return row(`ssh:${host.toLowerCase()}`, 'terminal', `SSH · ${c.name || c.host}`, () => go({ kind: 'ssh', key: `ssh:${host.toLowerCase()}` }, () => pm.openHost(host)));
          })}
          {!embed && <div className="menu-sep" />}
          {!embed && <button type="button" role="menuitem" className="menu-row" tabIndex={-1} onClick={() => { setOpen(false); pm.setSsh(true); }}>
            <Icon name="plus" size={16} /><span className="label">{t('project.ssh')}</span>
          </button>}
        </div>
      )}
    </span>
  );
}

/** SSH 对话框：保存后连上主机，在项目菜单里填好远程家目录 */
function SshAfter({ pm }: { pm: ProjectMenuApi }) {
  return <SshDialog open={pm.ssh} onClose={() => pm.setSsh(false)} onSaved={(c) => pm.openHost(sshTarget(c))} />;
}

/** 分支小菜单：本地分支（当前的打勾）、分隔线、“新建分支…”（就地输入）；工作区有改动时服务端拒绝切换。和 Git 视图共用 BranchPicker */
function BranchMini({ path, branch, notify, onChanged }: {
  path: string; branch?: string; notify: (m: string) => void; onChanged: () => void;
}) {
  const { t } = useT();
  return (
    <BranchPicker variant="home" label={branch || 'HEAD'} ariaLabel={`${t('home.branchMenu')}: ${branch || 'HEAD'}`} title={branch}
      load={() => api.branches(path)} switchTo={(b) => api.switchBranch(path, b)} create={(n) => api.newBranch(path, n)}
      onChanged={onChanged} onLoadError={(code) => notify(errorText(t, code))} />
  );
}

/** 不是 git 仓库：“不是 git 仓库 · 初始化” */
function GitInitMini({ path, notify, onChanged }: { path: string; notify: (m: string) => void; onChanged: () => void }) {
  const { t } = useT();
  const [busy, setBusy] = useState(false);
  const init = () => {
    if (busy) return;
    setBusy(true);
    api.gitInit(path).then(() => onChanged()).catch((e) => notify(errorText(t, e.message))).finally(() => setBusy(false));
  };
  return (
    <span className="pc-mini static pc-nogit">
      {t('home.notGit')}
      <span className="pc-dot" aria-hidden="true">·</span>
      <button type="button" className="link-btn pc-init" disabled={busy} onClick={init}>{t('home.initGit')}</button>
      {busy && <span className="pc-spin" aria-hidden="true" />}
    </span>
  );
}

/**
 * 首页的说明卡片：没有 AGENTS.md / CLAUDE.md 时点一下按模板新建 AGENTS.md 并打开编辑；
 * 有了以后卡片一直在，显示文件名，点了打开同一个编辑框。
 */
function InstructionsCard({ path, notify }: { path: string; notify: (m: string) => void }) {
  const { t } = useT();
  const [st, setSt] = useState<'unknown' | 'missing' | 'busy' | 'has' | 'error'>('unknown');
  const [name, setName] = useState('');
  const [editing, setEditing] = useState(false);
  useEffect(() => {
    let alive = true;
    setSt('unknown');
    api.hasInstructions(path).then((r) => {
      if (!alive) return;
      if (r.has) { setName(r.name || 'AGENTS.md'); setSt('has'); } else setSt('missing');
    }).catch(() => { if (alive) setSt('error'); });
    return () => { alive = false; };
  }, [path]);
  if (st === 'unknown' || st === 'error') return null;
  const open = () => {
    if (st === 'has') { setEditing(true); return; }
    if (st !== 'missing') return;
    setSt('busy');
    api.createAgents(path).then((r) => { setName(r.path || 'AGENTS.md'); setSt('has'); setEditing(true); }).catch((e) => {
      // 别处刚建好了说明文件：直接打开现有的
      if (e.message === 'instructions-exist') {
        api.hasInstructions(path).then((r) => { setName(r.name || 'AGENTS.md'); setSt('has'); setEditing(true); }).catch(() => setSt('missing'));
        return;
      }
      setSt('missing');
      notify(errorText(t, e.message));
    });
  };
  return (
    <>
      <button type="button" className="project-card pc-instr" aria-disabled={st === 'busy'} aria-haspopup="dialog" onClick={open}>
        <Icon name="note" size={15} className="pc-icon" />
        <span className="pc-instr-title">
          {st === 'has' ? <>{t('home.instructions')}<span className="pc-instr-file"> · {name}</span></> : t('home.addInstructions')}
        </span>
        <span className="spacer" />
        {st === 'busy' ? <span className="pc-spin" aria-hidden="true" />
          : <span className="pc-instr-note">{st === 'has' ? t('home.editInstructions') : t('home.createsAgents')}</span>}
      </button>
      {editing && <InstructionsEditor path={path} name={name} notify={notify} onClose={() => setEditing(false)} />}
    </>
  );
}

/** 编辑 AGENTS.md / CLAUDE.md 的对话框：等宽文本框，保存 / 取消；有改动时关掉前确认 */
function InstructionsEditor({ path, name, notify, onClose }: { path: string; name: string; notify: (m: string) => void; onClose: () => void }) {
  const { t } = useT();
  const [file, setFile] = useState<{ content: string; mtime: number } | null>(null);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const area = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    let alive = true;
    api.readInstructions(path, name).then((r) => {
      if (!alive) return;
      setFile({ content: r.content, mtime: r.mtime });
      setText(r.content);
    }).catch((e) => { if (alive) { notify(errorText(t, e.message)); onClose(); } });
    return () => { alive = false; };
  }, [path, name]);
  // 内容到了再聚焦，光标放在开头
  useEffect(() => { if (file) { area.current?.focus(); area.current?.setSelectionRange(0, 0); } }, [file]);
  const dirty = !!file && text !== file.content;
  const close = () => { if (!dirty) onClose(); else void ask(t('home.instructionsDiscard')).then((ok) => { if (ok) onClose(); }); };
  const save = () => {
    if (!file || busy) return;
    if (!dirty) { onClose(); return; }
    setBusy(true);
    setErr('');
    api.saveInstructions(path, name, text, file.mtime)
      .then(() => { notify(t('home.instructionsSaved', { file: name })); onClose(); })
      .catch((e) => setErr(errorText(t, e.message)))
      .finally(() => setBusy(false));
  };
  return (
    <Modal open onClose={close} title={name}>
      <form className="instr-edit" onSubmit={(e) => { e.preventDefault(); save(); }}>
        {file ? (
          <textarea ref={area} className="input instr-text" spellCheck={false} value={text} aria-label={name}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => { if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') { e.preventDefault(); save(); } }} />
        ) : <div className="instr-text instr-loading"><span className="pc-spin" aria-hidden="true" /></div>}
        {err && <span className="small err-text">{err}</span>}
        <div className="row-btns modal-foot">
          <span className="instr-hint">{t('home.instructionsHint')}</span>
          <span className="spacer" />
          <button type="button" className="btn" onClick={close}>{t('newProject.cancel')}</button>
          <button type="submit" className="btn primary" disabled={!file || busy}>{t('home.instructionsSave')}</button>
        </div>
      </form>
    </Modal>
  );
}

/** 换项目时名字先淡出（120ms）再换成新的；从“没有项目”到有项目时直接换 */
function useSwap(value: string | null, ms = 120): [string | null, boolean] {
  const [shown, setShown] = useState(value);
  const [out, setOut] = useState(false);
  useEffect(() => {
    if (value === shown || shown == null || value == null || reducedMotion()) { setShown(value); setOut(false); return; }
    setOut(true);
    const id = window.setTimeout(() => { setShown(value); setOut(false); }, ms);
    return () => window.clearTimeout(id);
  }, [value]);
  return [shown, out];
}

/** 首页卡片上“项目文件夹 / 独立副本”的选择（App 里按项目和设置算好）；base = 新副本从哪个分支开始（null = 当前分支） */
interface WtPick { on: boolean; carry: boolean; set: (on: boolean) => void; setCarry: (v: boolean) => void; base: string | null; setBase: (b: string | null) => void }

/** 首页中间的项目卡片：名字（只显示文件夹名）+ 状态；下面一行是分支、项目文件夹 / 独立副本、环境 */
function ProjectCard({ path, info, recent, ssh, notify, onChoose, onRefresh, wt, projectFolders }: {
  path: string | null; info: ProjectInfo | null; recent: string[]; ssh: SshConnection[];
  notify: (m: string) => void; onChoose: (p: string) => void; onRefresh: () => void; wt: WtPick;
  /** 各项目的工作文件夹（settings.projectFolders） */
  projectFolders?: AppSettings['projectFolders'];
}) {
  const { t } = useT();
  const pm = useProjectMenu(onChoose, notify);
  useOpenKey(pm, !!path);
  const checked = !!path && !!info && (info.input === path || info.agentCwd === path);
  const validating = !!path && !checked;
  const missing = checked && !info!.exists;
  const [namePath, nameOut] = useSwap(path);
  const shownPath = namePath ?? path;
  const env = shownPath ? envOf(shownPath) : null;
  const toggle = () => (pm.shown ? pm.close() : pm.setMenu(path ? {} : { focusOpen: true }));
  const extras = checked && info!.exists ? foldersOf({ projectFolders }, info!.agentCwd) : [];
  const [foldersOpen, setFoldersOpen] = useState(false);
  return (
    <div className="pc-wrap">
      <div className="project-card">
        <button ref={pm.trigger} type="button" className="pc-main" aria-haspopup="dialog" aria-expanded={pm.shown}
          title={path ?? undefined} onClick={toggle}>
          {path ? (
            <>
              <Icon name={env?.kind === 'ssh' ? 'terminal' : 'folder'} size={16} className="pc-icon" />
              <span key={shownPath} className={`pc-name${nameOut ? ' out' : ''}`}>{projectName(shownPath!)}</span>
              <span className="spacer" />
              {missing && <span className="pc-missing">{t('home.folderMissing')}</span>}
              <span className="pc-status" aria-hidden="true">
                {validating ? <span className="pc-spin" />
                  : missing ? <Icon name="alert" size={14} className="pc-warn" />
                    : <Icon key={path} name="check" size={14} stroke={1.75} className="pc-check" />}
              </span>
            </>
          ) : (
            <>
              <Icon name="folderPlus" size={16} className="pc-icon" />
              <span className="pc-name pc-none">{t('home.chooseFolder')}</span>
              <span className="spacer" />
              <span className="pc-status" aria-hidden="true"><Icon name="chevronDown" size={12} className="pc-chev" /></span>
            </>
          )}
        </button>
        {path && !missing && (
          <div className="pc-meta">
            {/* 选了独立副本（且能用）时，分支这一格换成“新副本从哪个分支开始”（不切换项目的分支） */}
            {checked && (!info!.isGit
              ? <GitInitMini path={path} notify={notify} onChanged={onRefresh} />
              : wt.on && info!.worktree === 'ok'
                ? <WorktreeBase path={path} current={info!.branch} value={wt.base} onChange={wt.setBase} notify={notify} />
                : <BranchMini path={path} branch={info!.branch} notify={notify} onChanged={onRefresh} />)}
            {checked && <span className="pc-div" aria-hidden="true" />}
            {/* 不是 git 仓库时不显示（左边已经是“初始化”） */}
            {checked && info!.isGit && info!.worktree && info!.worktree !== 'not-git' && (
              <>
                <WorktreeMini support={info!.worktree} on={wt.on} carry={wt.carry} carryOff={wt.base && wt.base !== info!.branch ? 'wt.base.carryOff' : null}
                  onChange={wt.set} onCarry={wt.setCarry} />
                <span className="pc-div" aria-hidden="true" />
              </>
            )}
            <EnvMini path={path} info={info} recent={recent} ssh={ssh} pm={pm} />
          </div>
        )}
      </div>
      {/* 工作文件夹：有额外文件夹时才有这一行（没有时从侧栏项目的 ⋯ 菜单添加） */}
      <FoldersLine folders={extras} onOpen={() => setFoldersOpen(true)} />
      {foldersOpen && checked && <ProjectFoldersDialog project={info!.agentCwd} folders={foldersOf({ projectFolders }, info!.agentCwd)} notify={notify} onClose={() => setFoldersOpen(false)} />}
      {path && checked && info!.exists && <InstructionsCard key={path} path={path} notify={notify} />}
      {pm.menu && <ProjectMenu key={JSON.stringify(pm.menu)} pm={pm} current={path} recent={recent} />}
      <SshAfter pm={pm} />
    </div>
  );
}

/** 顶栏面包屑里的项目名：点开同一个项目菜单；选了就在那个项目里新建任务 */
function ProjectCrumb({ path, recent, notify, onChoose }: {
  path: string; recent: string[]; notify: (m: string) => void; onChoose: (p: string) => void;
}) {
  const pm = useProjectMenu(onChoose, notify);
  return (
    <span className="pop-anchor crumb-anchor no-drag">
      <button ref={pm.trigger} type="button" className="crumb-project" aria-haspopup="dialog" aria-expanded={pm.shown} title={path}
        onClick={() => (pm.shown ? pm.close() : pm.setMenu({}))}>
        {projectName(path)}
      </button>
      {pm.menu && <ProjectMenu key={JSON.stringify(pm.menu)} pm={pm} current={path} recent={recent} />}
      <SshAfter pm={pm} />
    </span>
  );
}

// ---------- 开场动画 ----------
/**
 * 打开应用时：三条依次画出来组成 logo，名字淡入，然后整层淡出。每次启动只放一次（刷新页面不再放），
 * 系统设了“减少动态效果”时不放。数据还没加载完时一直显示，加载完再淡出。
 */
function Intro({ ready, onGone }: { ready: boolean; onGone?: () => void }) {
  const [phase, setPhase] = useState<'show' | 'out' | 'gone'>(() =>
    sessionStorage.getItem('aga.intro') || motionReduced() ? 'gone' : 'show');
  const [minDone, setMinDone] = useState(false);
  // 放完了：首次使用向导等它放完再出来
  useEffect(() => { if (phase === 'gone') onGone?.(); }, [phase]);
  useEffect(() => {
    if (phase === 'gone') return;
    const timer = window.setTimeout(() => setMinDone(true), 1500);
    return () => window.clearTimeout(timer);
  }, []);
  useEffect(() => {
    if (phase !== 'show' || !minDone || !ready) return;
    sessionStorage.setItem('aga.intro', '1');
    setPhase('out');
  }, [minDone, ready, phase]);
  // 淡出计时单独放：放在上面会被 phase 变化的清理取消，永远到不了 gone
  useEffect(() => {
    if (phase !== 'out') return;
    const timer = window.setTimeout(() => setPhase('gone'), 450);
    return () => window.clearTimeout(timer);
  }, [phase]);
  if (phase === 'gone') return null;
  return (
    <div className={`intro${phase === 'out' ? ' out' : ''}`} aria-hidden="true">
      <LogoMark size={104} draw />
    </div>
  );
}

// ---------- 应用 ----------
export function App() {
  const { state, tasks, connected, loadTask } = useLive();
  // 没有 state 的组件（消息、预览）按它判断是不是原生 Linux
  if (state) setHostPlatform(state.platform);
  const [themePref, setThemePref, themeStyle, setThemeStyle, hostColors] = useTheme();
  const [fontScale, setFontScale] = useFontScale();
  // 标签页的设置里改了配色、字号：告诉侧边栏（刚打开时不用说，两边读的是同一份记下来的值）
  const lookSent = useRef(false);
  useEffect(() => {
    if (embed !== 'page') return;
    if (!lookSent.current) { lookSent.current = true; return; }
    relayToOther({ kind: 'look', style: themeStyle, fontScale, ...(hostCan('theme-vars') ? { hostColors } : {}) });
  }, [themeStyle, fontScale, hostColors]);
  // 别的 VS Code 窗口里改了（共用一份浏览器存储的页面会收到 storage 事件）：也跟着改
  useEffect(() => {
    if (!embed) return;
    const on = (e: StorageEvent) => {
      if (e.key === 'aga.style' && isThemeStyle(e.newValue)) setThemeStyle(e.newValue);
      const n = Number(e.newValue);
      if (e.key === 'aga.fontScale' && (FONT_SCALES as readonly number[]).includes(n)) setFontScale(n);
    };
    window.addEventListener('storage', on);
    return () => window.removeEventListener('storage', on);
  }, []);
  const [view, setViewState] = useState<View>(readView);
  // 侧边栏：开着哪个任务告诉外壳，界面被重新加载（视图换边、服务换了地址）后回到这个任务
  const viewTask = view.kind === 'task' ? view.id : null;
  useEffect(() => { reportView(viewTask ? `#/task/${viewTask}` : ''); }, [viewTask]);
  // 侧边栏的项目是 VS Code 打开的文件夹（不读也不写记住的那个：它是给完整界面用的）
  const fixedProject = embed === 'sidebar' ? embedProject : null;
  const [project, setProject] = useState<string | null>(() => fixedProject ?? localStorage.getItem('aga.project'));
  const [projectInfo, setProjectInfo] = useState<ProjectInfo | null>(null);
  /** 读不到项目信息的项目（这时新任务按项目文件夹建，不再等） */
  const [infoFailed, setInfoFailed] = useState<string | null>(null);
  // 首页卡片上刚点的“项目文件夹 / 独立副本”：设置推回来之前先用它（键是 agentCwd）
  const [wtLocal, setWtLocal] = useState<Record<string, boolean>>({});
  const [carryLocal, setCarryLocal] = useState<boolean | null>(null);
  // 首页卡片上选的新副本起点（键是 agentCwd）：只在这一页记住，不存进设置
  const [wtBase, setWtBase] = useState<Record<string, string>>({});
  const [toast, setToast] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem('aga.sidebar') === '0');
  const [sideW, setSideW] = useWidth('aga.sideWidth', 268, 200, 480);
  const langInit = useRef(false);
  const [activeFlowId, setActiveFlowId] = useState<string | null>(null);
  // 用户自己选的流程（输入框的流程菜单、流程页）：新任务、空任务用它。打开任务时按任务上一次的选择换掉 activeFlowId，不改它
  const userFlowId = useRef<string | null>(null);
  const pickFlowId = (id: string | null) => { userFlowId.current = id; setActiveFlowId(id); };
  const followFlow = (id: string | null | undefined) => setActiveFlowId(id === undefined ? userFlowId.current : id);
  const [flowDraft, setFlowDraft] = useState<Flow | null>(null);
  // 先设计流程：要设计流程的任务（回到哪个任务、原话）；设计好后自动发送
  const [design, setDesign] = useState<{ text: string; taskId: string | null } | null>(null);
  const [autoSend, setAutoSend] = useState<{ text: string; n: number; flow: Flow } | null>(null);
  // 最近打开的任务：从画布回来时回到它
  const lastTask = useRef<string | null>(null);
  // 开场动画放完了（首次使用向导在这之后才出来）
  const [introDone, setIntroDone] = useState(false);
  // 侧边栏：现在的任务页地址（有地方把网址改到别的页面时改回来）
  const lastHash = useRef(embed === 'sidebar' && readHash().kind === 'task' ? location.hash : '');

  const setView = (v: View) => {
    // 侧边栏里要去流程、设置这些页面：在 VS Code 的标签页里打开，侧边栏留在对话上
    if (embed === 'sidebar' && v.kind !== 'task') { openPageInHost(`#/${v.kind}`); return; }
    // 标签页里没有任务页
    if (embed === 'page' && v.kind === 'task') return;
    setViewState(v);
    const h = v.kind === 'task' ? (v.id ? `#/task/${v.id}` : '#/') : `#/${v.kind}`;
    if (location.hash !== h) pushNav(h);
    lastHash.current = h;
  };
  useEffect(() => {
    // 先记下历史位置，后退 / 前进按钮才知道能不能点
    initNav();
    const on = () => {
      // 侧边栏里有的地方直接改网址去别的页面（输入框菜单里的“打开流程”）：交给标签页，网址改回来
      if (embed === 'sidebar') {
        const want = readHash();
        if (want.kind !== 'task') { openPageInHost(`#/${want.kind}`); history.replaceState(history.state, '', lastHash.current || '#/'); return; }
        lastHash.current = location.hash;
      }
      setViewState(readView());
    };
    window.addEventListener('popstate', on);
    window.addEventListener('hashchange', on);
    return () => { window.removeEventListener('popstate', on); window.removeEventListener('hashchange', on); };
  }, []);
  // 设置里的“重新运行设置向导”：回到首页，向导在那里出来
  useEffect(() => {
    const on = () => setView({ kind: 'task', id: null });
    window.addEventListener('aga:go-home', on);
    return () => window.removeEventListener('aga:go-home', on);
  }, []);
  useEffect(() => { localStorage.setItem('aga.sidebar', collapsed ? '0' : '1'); }, [collapsed]);
  useEffect(() => {
    if (desktop) document.documentElement.classList.add('desktop');
    if (desktop?.platform === 'darwin') document.documentElement.classList.add('mac');
    // Linux：标题栏按钮的位置和宽度按实际的算
    if (desktop?.platform === 'linux') { document.documentElement.classList.add('linux'); initWco(); }
    desktop?.onFullscreen?.((on) => document.documentElement.classList.toggle('fullscreen', on));
    // 缩放后短暂显示比例
    // 嵌在 VS Code 里缩放用它自己的，这里存过的不套用（设置里也没有这一行）
    if (!embed) initZoom((z) => notify(`${Math.round(z * 100)}%`));
  }, []);

  const lang: Lang = state?.settings.lang ?? ((localStorage.getItem('aga.lang') as Lang) || 'zh');
  const ctx = useMemo(() => ({ lang, t: makeT(lang) }), [lang]);
  useEffect(() => {
    localStorage.setItem('aga.lang', lang);
    document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
  }, [lang]);

  // 第一次运行：按系统语言选界面语言
  useEffect(() => {
    if (!state || langInit.current) return;
    langInit.current = true;
    if (!localStorage.getItem('aga.langChosen')) {
      localStorage.setItem('aga.langChosen', '1');
      const want: Lang = navigator.language.toLowerCase().startsWith('zh') ? 'zh' : 'en';
      if (want !== state.settings.lang && state.tasks.length === 0) api.settings({ lang: want });
    }
    if (!project && !fixedProject && state.settings.recentProjects[0]) setProject(state.settings.recentProjects[0]);
  }, [state]);

  useEffect(() => {
    if (project && !embed) localStorage.setItem('aga.project', project);
    if (!project) { setProjectInfo(null); return; }
    // 快速换项目时丢掉旧项目晚到的结果，免得卡片一直转圈
    let alive = true;
    let again: ReturnType<typeof setTimeout> | undefined;
    const read = (tries: number) => api.project(project).then((r) => { if (alive) { setProjectInfo(r); setInfoFailed(null); } })
      .catch(() => {
        if (!alive) return;
        setProjectInfo(null); setInfoFailed(project);
        // 嵌在 VS Code 里项目是定死的，没有项目卡片可以再点一次：自己隔一会儿再读几次
        // （任务列表、通知都按服务给的路径认这个项目，WSL 里它和 VS Code 给的写法不一样）
        if (fixedProject && tries < 5) again = setTimeout(() => read(tries + 1), 1500 * (tries + 1));
      });
    void read(0);
    return () => { alive = false; clearTimeout(again); };
  }, [project]);
  // 切换分支 / git init 之后重新读一次项目信息（期间不清空，卡片不闪）
  const refreshProject = () => {
    const p = project;
    if (p) api.project(p).then((r) => setProjectInfo((cur) => (cur && (cur.input === p || cur.agentCwd === p) ? r : cur))).catch(() => {});
  };

  const notify = (m: string) => {
    setToast(m);
    // 长的提示（导入历史会话的结果有好几行）多留一会儿
    window.setTimeout(() => setToast((cur) => (cur === m ? null : cur)), Math.min(12000, Math.max(4000, m.length * 70)));
  };
  // 这个窗口发起的“导入历史会话”做完了：说导入了多少（见 history.ts）
  const notifyRef = useRef(notify);
  notifyRef.current = notify;
  const tRef = useRef(ctx.t);
  tRef.current = ctx.t;
  useEffect(() => setHistorySink((job, lead) => notifyRef.current([lead, historyText(tRef.current, job, lang === 'zh' ? '、' : ', ')].filter(Boolean).join('\n')), () => notifyRef.current(tRef.current(embed ? 'hist.lostEmbed' : 'hist.lost'))), [lang]);
  // 启动时没搬成数据 / 找不到数据位置 / 数据文件读不了：提示一次（设置 → 通用里一直显示到用户点“知道了”）。服务重启后（重新连上）再看一次
  const haveState = !!state;
  useEffect(() => {
    if (!haveState) return;
    const check = () => dataFolderApi.get().then((info) => {
      const u = info.unreadable;
      const e = info.lastError && !info.lastError.seen ? info.lastError : null;
      const line = u ? unreadableLine(u) : e ? errorLine(e) : null;
      if (!line) return;
      // 同一件事只提示一次：按出错的时间（另存的文件名）记
      const key = u ? `u:${u.backup ?? 'kept'}` : String(e!.at);
      let seen: string | null = null;
      try { seen = localStorage.getItem('aga.dataFolderNotice'); localStorage.setItem('aga.dataFolderNotice', key); } catch { /* 无痕模式 */ }
      if (seen === key) return;
      notifyRef.current(lineText(tRef.current, line));
    }).catch(() => {});
    void check();
    const again = () => { void check(); };
    window.addEventListener(DATA_FOLDER_EVENT, again);
    return () => window.removeEventListener(DATA_FOLDER_EVENT, again);
  }, [haveState]);

  const currentId = view.kind === 'task' ? view.id : null;
  useEffect(() => { if (view.kind === 'task') lastTask.current = view.id; }, [view]);
  // 打开设置前的页面：再点一次设置时回到这里
  const beforeSettings = useRef<View>({ kind: 'task', id: null });
  useEffect(() => { if (view.kind !== 'settings') beforeSettings.current = view; }, [view]);
  // 侧边栏所在的项目（下面算出来后写进去；通知只报这个项目的任务）
  const sideProjectRef = useRef<string | null>(null);
  useTaskNotifications(state, currentId, (id) => setView({ kind: 'task', id }), sideProjectRef);
  useDockBadge(state);
  // 减少动画：<html> 上的类（开场动画在设置到之前用记下的值）
  useEffect(() => (state ? applyReduceMotion(state.settings.reduceMotion) : undefined), [state?.settings.reduceMotion, !!state]);
  // 步骤小标签的形状（设置 → 画布）：根元素上的 data-pill-shape，CSS 按它换圆角
  const pillShape = state ? pillShapeOf(state.settings) : 'pill';
  useEffect(() => { document.documentElement.dataset.pillShape = pillShape; }, [pillShape]);
  useEffect(() => { setLinkTarget(state?.settings.linkTarget); }, [state?.settings.linkTarget]);
  // AGA 自带插件的开关（预览里的 ✎ 等地方读它）
  useEffect(() => { setPluginSettings(state?.settings.plugins); }, [state?.settings.plugins]);
  useRoleColors(state?.settings.roleColors, !!state);
  useEffect(() => { if (currentId && !tasks[currentId]) loadTask(currentId).catch(() => setView({ kind: 'task', id: null })); }, [currentId]);
  const task = currentId ? tasks[currentId] ?? null : null;
  // 回到新任务：选中的流程回到用户自己选的（不带上刚看过的任务上一次用的流程）
  useEffect(() => { if (view.kind === 'task' && !currentId) setActiveFlowId(userFlowId.current); }, [view.kind, currentId]);
  useEffect(() => { if (task && !fixedProject && task.agentCwd !== project) setProject(task.agentCwd); }, [task?.id]);

  // ---------- 嵌在 VS Code 里：外壳和另一个界面发来的事 ----------
  const flowsRef = useRef<Flow[]>([]);
  flowsRef.current = state?.flows ?? [];
  const currentRef = useRef<string | null>(null);
  currentRef.current = currentId;
  // 侧边栏里的工作文件夹对话框：VS Code 里没有 AGA 自己的侧栏（项目的 ⋯ 菜单）和项目卡片，
  // 从顶上的任务菜单、首页那一行、VS Code 的 ⋯ 菜单和命令面板打开
  const [sideFolders, setSideFolders] = useState(false);
  /**
   * 命令面板 / ⋯ 菜单要做的事（打开工作文件夹、导入历史会话）：项目还在读时先等着，读完了再定是做还是说为什么做不了。
   * n 每次加一，同一件事连点两次也会再做；null = 没有
   */
  const [asked, setAsked] = useState<{ what: 'folders' | 'history'; n: number } | null>(null);
  const askSide = (what: 'folders' | 'history') => setAsked((a) => ({ what, n: (a?.n ?? 0) + 1 }));
  /** 导入这个项目的历史会话（项目读到之后才能做，见下面 sideHistory） */
  const sideHistoryRef = useRef(() => {});
  // 现在这个项目读到的信息（还没读到、或者读的是上一个项目时是 null）
  const infoHere = project && projectInfo && (projectInfo.input === project || projectInfo.agentCwd === project) ? projectInfo : null;
  const sideCwd = embed === 'sidebar' && infoHere?.exists ? infoHere.agentCwd : null;
  // 项目没了（换了项目、文件夹找不到）：对话框跟着关
  useEffect(() => { if (!sideCwd) setSideFolders(false); }, [sideCwd]);
  // 只看用得到的几项：state 每来一个事件都会换，跟着它重跑的话下面的计时一直重来
  const stateLoaded = !!state;
  const hasRecent = !!state?.settings.recentProjects[0];
  const folderMissing = !!infoHere && !infoHere.exists;
  useEffect(() => {
    if (!asked) return;
    const done = (m?: string) => { setAsked(null); if (m) notifyRef.current(m); };
    // 导入要等 state（项目信息可能比它先到）：sideHistoryRef 在 state 到了之后才换成真的
    if (sideCwd && (asked.what === 'folders' || stateLoaded)) { if (asked.what === 'folders') setSideFolders(true); else sideHistoryRef.current(); done(); return; }
    if (folderMissing && project) { done(tRef.current('pf.err.missing', { name: folderName(project) })); return; }
    if (!stateLoaded) return;
    // 没开文件夹的窗口：马上会用最近的项目（见上面），等它
    if (!project) { if (fixedProject || !hasRecent) done(tRef.current(asked.what === 'folders' ? 'pf.needProject' : 'hist.needProject')); return; }
    // 还在读（读不到时会再试几次）：等着，太久就算了，免得过一会儿自己弹出来
    const k = setTimeout(() => done(tRef.current('pf.notReady')), 10_000);
    return () => clearTimeout(k);
  }, [asked, sideCwd, folderMissing, project, stateLoaded, hasRecent]);
  useEffect(() => {
    if (!embed) return;
    const off = onEmbedEvent((e) => {
      if (e.type === 'aga:command') {
        if (e.command === 'new-task') { setView({ kind: 'task', id: null }); requestAnimationFrame(() => document.getElementById('aga-prompt')?.focus()); }
        else if (e.command === 'project-folders') askSide('folders');
        else if (e.command === 'import-history') askSide('history');
        return;
      }
      if (e.type !== 'aga:relay') return;
      const r = e.relay;
      if (!r || typeof r !== 'object') return;
      if (r.kind === 'settings-tab' && embed === 'page') {
        // 侧边栏里点了“模型设置…”：设置页自己会核对分组名（不认识的不理）
        if (typeof r.tab !== 'string') return;
        const row = typeof r.row === 'string' ? r.row : null;
        try {
          sessionStorage.setItem('aga.settingsTab', r.tab);
          if (row) sessionStorage.setItem('aga.settingsRow', row); else sessionStorage.removeItem('aga.settingsRow');
        } catch { /* 无痕模式 */ }
        setView({ kind: 'settings' });
        window.dispatchEvent(new CustomEvent('aga:settings-tab', { detail: row ? { tab: r.tab, row } : r.tab }));
      } else if (r.kind === 'look' && embed === 'sidebar') {
        // 标签页的设置里改了配色、字号：这边跟着改（各自记在自己的浏览器存储里）
        if (isThemeStyle(r.style)) setThemeStyle(r.style);
        if ((FONT_SCALES as readonly unknown[]).includes(r.fontScale)) setFontScale(r.fontScale as number);
        if (typeof r.hostColors === 'boolean') setHostColors(r.hostColors);
      } else if (r.kind === 'use-flow' && embed === 'sidebar') {
        if (typeof r.flowId !== 'string') return;
        // 标签页的画布里点了“用这个流程”：输入框选上它（流程本身随服务推来的状态到）
        pickFlowId(r.flowId);
        if (currentRef.current) patchChoice(currentRef.current, { mode: 'flow', flowId: r.flowId });
        requestAnimationFrame(() => document.getElementById('aga-prompt')?.focus());
      } else if (r.kind === 'open-flow' && embed === 'page') {
        if (typeof r.flowId !== 'string') return;
        // 侧边栏里点了“在画布里打开”：没存过的流程带着整个流程来
        const f = sanitizeFlow(r.flow) ?? flowsRef.current.find((x) => x.id === r.flowId) ?? null;
        setDesign(null);
        if (f) setFlowDraft(f);
        setView({ kind: 'flows' });
      }
    });
    embedReady();
    return off;
  }, []);

  // ---------- 快捷键（命令表在 shortcuts.ts，设置里可以改） ----------
  useEffect(() => { installShortcuts(); }, []);
  useEffect(() => { setShortcutOverrides(state?.settings.shortcuts); }, [state?.settings.shortcuts]);
  // 侧栏要做的事（重命名）：侧栏收起时先展开
  const [sideCmd, setSideCmd] = useState<SideCommand | null>(null);
  /** 打开设置：可以指定分组，或 { tab, row } 跳到某一行并高亮。
   *  设置页开着时由事件处理；还没打开时它挂载后从 sessionStorage 读（行只读一次） */
  const openSettings = (to?: string | { tab: string; row?: string }) => {
    const req = typeof to === 'string' ? { tab: to } : to;
    if (req?.tab) {
      try {
        sessionStorage.setItem('aga.settingsTab', req.tab);
        if (req.row) sessionStorage.setItem('aga.settingsRow', req.row); else sessionStorage.removeItem('aga.settingsRow');
      } catch { /* 无痕模式 */ }
      window.dispatchEvent(new CustomEvent('aga:settings-tab', { detail: req.row ? { tab: req.tab, row: req.row } : req.tab }));
    }
    setView({ kind: 'settings' });
  };
  /** 设置开着时再点 / 再按一次：关掉，回到原来的页面 */
  const toggleSettings = () => (view.kind === 'settings' ? setView(beforeSettings.current) : openSettings());
  const [searchOpen, setSearchOpen] = useState(false);
  const atHome = view.kind === 'task' && !currentId;
  useShortcut('app.settings', toggleSettings, !embed);
  useShortcut('app.shortcuts', () => openSettings('shortcuts'), !embed);
  // 首页上由项目卡片处理；别的页面先回到首页再打开项目菜单
  useShortcut('app.open-folder', () => { openMenuOnHome = true; setView({ kind: 'task', id: null }); }, !atHome && !embed);
  useShortcut('nav.back', () => history.back(), !embed);
  useShortcut('nav.forward', () => history.forward(), !embed);
  useShortcut('nav.sidebar', () => setCollapsed((c) => !c), !embed);
  useShortcut('nav.flows', () => setView({ kind: 'flows' }), embed !== 'page');
  useShortcut('task.new', () => setView({ kind: 'task', id: null }), embed !== 'page');
  useShortcut('task.search', () => setSearchOpen(true), !embed);
  useShortcut('task.rename', () => {
    if (!currentId || !state?.tasks.some((x) => x.id === currentId)) return false;
    setCollapsed(false);
    setSideCmd({ kind: 'rename', n: Date.now() });
  }, !embed);
  useShortcut('task.pin', () => {
    const sum = currentId ? state?.tasks.find((x) => x.id === currentId) : undefined;
    if (!sum) return false;
    api.updateTask(sum.id, { pinned: !sum.pinned }).then(() => notify(ctx.t(sum.pinned ? 'sc.unpinned' : 'sc.pinned'))).catch(() => {});
  });
  // 侧栏收起时的上一个 / 下一个 / 第几个任务：按侧栏的顺序（展开时由侧栏处理，只算看得见的）
  const sideOrder = () => groupTasks(state?.tasks ?? []).flatMap(([, l]) => l.map((x) => x.id));
  useShortcut('task.prev', () => { const id = stepTask(sideOrder(), currentId, -1); if (!id) return false; setView({ kind: 'task', id }); }, collapsed && !embed);
  useShortcut('task.next', () => { const id = stepTask(sideOrder(), currentId, 1); if (!id) return false; setView({ kind: 'task', id }); }, collapsed && !embed);
  useShortcut('task.goto', (_e, b) => { const id = sideOrder()[Number(b.slice(-1)) - 1]; if (!id) return false; setView({ kind: 'task', id }); }, collapsed && !embed);

  // 设置推回来了（这里或别的窗口改的）：以设置为准
  const wtSettingsKey = JSON.stringify([state?.settings.worktreeByProject ?? null, state?.settings.worktreeDefault ?? null, state?.settings.worktreeCarry ?? null]);
  useEffect(() => { setWtLocal({}); setCarryLocal(null); }, [wtSettingsKey]);

  if (!state) return <LangContext.Provider value={ctx}><div className="boot">AGA</div>{!embed && <Intro ready={false} />}</LangContext.Provider>;
  const t = ctx.t;
  const nav: Nav = view.kind === 'task' ? 'task' : view.kind;
  const activeFlow = state.flows.find((f) => f.id === activeFlowId) ?? null;
  const newInProject = (p: string) => { setProject(p); setView({ kind: 'task', id: null }); };
  // 菜单里的“最近”：最近用过的在前，再补上侧栏里的项目
  const recent = [...new Set([...state.settings.recentProjects, ...state.settings.projects])];
  // ---------- 首次使用向导、“开始使用”清单 ----------
  const focusComposer = () => requestAnimationFrame(() => document.getElementById('aga-prompt')?.focus());
  /** 重新打开向导（清单里的“完成设置”、搜索里的“设置向导”）：回到首页，向导在那里出来 */
  const reopenSetup = () => {
    api.settings({ onboarding: reopenPatch(state.settings.onboarding) }).catch(() => {});
    setView({ kind: 'task', id: null });
  };
  // 嵌在 VS Code 里不出向导（窄栏里放不下；设置在标签页里）
  const showWizard = !embed && shouldShowWizard(state.settings.onboarding, { home: atHome, introDone });
  // 搜索对话框里的“操作”
  const searchActions: SearchAction[] = [
    { id: 'new', icon: 'plus', label: t('nav.newTask'), shortcut: 'task.new', run: () => setView({ kind: 'task', id: null }) },
    { id: 'open-folder', icon: 'folder', label: t('project.open'), shortcut: 'app.open-folder', run: () => {
      if (atHome) { window.dispatchEvent(new Event('aga:open-folder')); return; }
      openMenuOnHome = true; setView({ kind: 'task', id: null });
    } },
    { id: 'flows', icon: 'flow', label: t('nav.flows'), shortcut: 'nav.flows', run: () => setView({ kind: 'flows' }) },
    { id: 'plugins', icon: 'plug', label: t('nav.plugins'), run: () => setView({ kind: 'plugins' }) },
    { id: 'usage', icon: 'gauge', label: t('nav.usage'), run: () => setView({ kind: 'usage' }) },
    { id: 'settings', icon: 'gear', label: t('nav.settings'), shortcut: 'app.settings', run: () => openSettings() },
    { id: 'setup', icon: 'book', label: t('onb.action'), run: () => reopenSetup() },
  ];

  // ---------- 新任务在哪里改：项目文件夹 / 独立副本 ----------
  // 卡片上的信息是当前这个项目的（换项目时旧的结果不算）
  const wtKey = infoHere?.agentCwd ?? project ?? '';
  const wtOn = wtLocal[wtKey] ?? worktreeChoice(state.settings, wtKey);
  const wtCarry = carryLocal ?? state.settings.worktreeCarry !== false;
  const wtBaseHere = wtBase[wtKey] ?? null;
  const wt: WtPick = {
    on: wtOn, carry: wtCarry, base: wtBaseHere,
    setBase: (b) => {
      if (!wtKey) return;
      setWtBase((m) => { const n = { ...m }; if (b) n[wtKey] = b; else delete n[wtKey]; return n; });
    },
    set: (v) => {
      if (!wtKey) return;
      setWtLocal((m) => ({ ...m, [wtKey]: v }));
      api.settings({ worktreeByProject: { [wtKey]: v } }).catch((e) => { setWtLocal((m) => { const n = { ...m }; delete n[wtKey]; return n; }); notify(errorText(t, e.message)); });
    },
    setCarry: (v) => {
      setCarryLocal(v);
      api.settings({ worktreeCarry: v }).catch((e) => { setCarryLocal(null); notify(errorText(t, e.message)); });
    },
  };
  // 项目信息还没读到：发送时先等它（不然记住的“独立副本”会被悄悄当成项目文件夹）
  // 侧边栏里的任务都在 VS Code 打开的那个文件夹里改（选“独立副本”的那张卡片不在这里，不能悄悄按记住的选择另建副本）
  const newWorktree = fixedProject ? null
    : project && !infoHere && infoFailed !== project ? 'loading' as const : wtOn && infoHere?.worktree === 'ok' ? worktreeParams(wtCarry, wtBaseHere, infoHere.branch) : null;

  // 侧边栏的任务切换只列这个项目的任务（任务记的是 agent 看到的路径）
  const sideProject = infoHere?.agentCwd ?? project;
  // 侧边栏的工作文件夹（项目找到了才能改）。按服务的办法找这个项目记在哪个写法下（先找一模一样的，再找同一个文件夹的，
  // 比如大小写不同）：工作文件夹存在那个写法下，按 VS Code 给的写法查会查不到，再存一次就把原来的冲掉了
  const sideKnownAs = sideCwd ? (() => {
    const known = [...state.settings.projects, ...state.tasks.map((x) => x.cwd)];
    return known.find((p) => p === sideCwd) ?? known.find((p) => samePath(p, sideCwd)) ?? null;
  })() : null;
  const sideKey = sideKnownAs ?? sideCwd;
  const sideExtras = sideKey ? foldersOf(state.settings, sideKey) : [];
  // 侧边栏的历史会话：导入这个项目以前在 Claude Code、Codex、Antigravity 里的会话（后台做，做完 App 提示导入了多少）
  const sideHistBusy = !!sideKey && (state.historyBusy ?? []).includes(sideKey);
  const sideHistory = () => {
    if (!sideKey) return;
    // 命令面板 / ⋯ 菜单来的：菜单行和首页那行会显示“正在导入”，从这里来的看不到，说一句
    if (sideHistBusy) { notify(t('side.importingHistory')); return; }
    // 先说“正在导入”再等结果：很快做完时结果马上就来，顺序反了会被这句盖掉
    api.importHistory(sideKey).then((r) => { notify(t('hist.running')); watchHistoryJob(r.job, api.historyJob); })
      .catch((e) => notify(errorText(t, e instanceof ApiError ? e.message : String(e))));
  };
  sideHistoryRef.current = sideHistory;
  // 同一个文件夹的不同写法（比如盘符大小写）也算：导入用的是 AGA 记着的写法（sideKey），VS Code 给的可能不一样
  const sideTasks = state.tasks.filter((x) => !!sideProject && (x.cwd === sideProject || samePath(x.cwd, sideProject)));
  // 首页那行写上能导入的 agent：AGA 能读历史会话的那几个里，装了的（一个都没装就不显示这行）
  const histAgents = HISTORY_AGENTS.filter((a) => { const h = state.agents.find((x) => x.id === a)?.health; return !!h && h !== 'missing'; });
  const showHistLine = !!sideKey && !sideTasks.length && histAgents.length > 0;
  // 窗口开着文件夹时才按项目算（见 useTaskNotifications）
  sideProjectRef.current = embedProject ? sideProject ?? null : null;
  // 各处模型显示名用的模型列表（装了的 agent）
  const modelIds = state.agents.filter((a) => a.health !== 'missing').map((a) => a.id);

  return (
    <LangContext.Provider value={ctx}>
    <CustomRolesContext.Provider value={state.settings.customRoles ?? EMPTY_ROLES}>
    <ModelCatalogsProvider ids={modelIds} models={state.settings.models}>
      <div className="app" style={{ ['--side-w' as any]: `${sideW}px` }}>
        {!connected && <div className="banner">{t('conn.lost')}</div>}
        <div className="body">
          {!collapsed && !embed && (
            <Sidebar tasks={state.tasks} agents={state.agents} current={currentId} nav={nav} agentIcons={state.settings.sideAgentIcons !== false}
              update={state.updater?.available && state.settings.updateCheck !== false && state.settings.updateSkip !== state.updater.available.version ? state.updater.available : undefined} ringSize={state.settings.agentRingSize ?? 'medium'} showStatus={state.settings.showTaskStatus !== false}
              projects={state.settings.projects} recent={state.settings.recentProjects} usage={state.usage} currentProject={project}
              perProject={state.settings.sideTasksPerProject ?? 5} newProjectDir={state.settings.newProjectDir} newProjectGit={state.settings.newProjectGit !== false}
              onNewInProject={newInProject} notify={notify} historyBusy={state.historyBusy} projectFolders={state.settings.projectFolders}
              codexLinked={state.codexLinked ?? []} codexLinkedMode={state.settings.codexLinkedProjects ?? true} platform={state.platform}
              onNew={() => setView({ kind: 'task', id: null })}
              onOpen={(id) => setView({ kind: 'task', id })}
              onNav={(n) => (n === 'settings' ? toggleSettings() : setView(n === 'task' ? { kind: 'task', id: null } : { kind: n }))}
              onSearch={() => setSearchOpen(true)}
              onCollapse={() => setCollapsed(true)} command={sideCmd} onCommandDone={() => setSideCmd(null)} />
          )}
          {!collapsed && !embed && <ResizeHandle width={sideW} setWidth={setSideW} side="left" label={t('nav.resize')} />}
          <div className={`content${collapsed && !embed ? ' side-collapsed' : ''}`}>
            {view.kind === 'settings' && <Settings state={state} theme={themePref} setTheme={setThemePref} themeStyle={themeStyle} setThemeStyle={setThemeStyle} fontScale={fontScale} setFontScale={setFontScale} setLang={(l) => api.settings({ lang: l })} />}
            {view.kind === 'plugins' && <Plugins notify={notify} settings={state.settings} />}
            {view.kind === 'usage' && <Usage state={state} notify={notify} />}
            {view.kind === 'flows' && (
              <Flows state={state} draft={flowDraft} onDraftTaken={() => setFlowDraft(null)} notify={notify}
                design={design}
                onDesignCancel={() => { const d = design; setDesign(null); setView({ kind: 'task', id: d?.taskId ?? lastTask.current }); }}
                // 标签页里的画布：任务在侧边栏里，选好的流程交给它
                onUse={embed === 'page' ? (f) => relayToOther({ kind: 'use-flow', flowId: f.id }, true) : (f) => {
                  pickFlowId(f.id);
                  if (lastTask.current) patchChoice(lastTask.current, { mode: 'flow', flowId: f.id });
                  setView({ kind: 'task', id: lastTask.current });
                }}
                onDesignRun={(f) => {
                  const d = design!;
                  setDesign(null);
                  pickFlowId(f.id);
                  // 回到任务时输入框选着这个流程（不按任务上一次的选择改掉）
                  if (d.taskId) patchChoice(d.taskId, { mode: 'flow', flowId: f.id });
                  setAutoSend({ text: d.text, n: Date.now(), flow: f });
                  setView({ kind: 'task', id: d.taskId });
                }}
                />
            )}
            {view.kind === 'task' && (
              <TaskView key={currentId ?? 'new'} state={state} task={task} opening={!!currentId && !task} projectPath={project} isGit={projectInfo?.isGit ?? null} newWorktree={newWorktree}
                notify={notify} onCreated={(id) => setView({ kind: 'task', id: id || null })}
                activeFlow={activeFlow} setActiveFlow={pickFlowId} followFlow={followFlow}
                // 侧边栏：画布在标签页里（流程可能还没存过，整个带过去）；“先设计流程”要两个界面来回传，这里不提供
                onOpenCanvas={embed === 'sidebar' ? (f) => openPageInHost('#/flows', { kind: 'open-flow', flowId: f.id, flow: f }) : (f) => { setFlowDraft(f); setView({ kind: 'flows' }); }}
                onDesign={embed === 'sidebar' ? undefined : (text) => { setDesign({ text, taskId: currentId }); setFlowDraft(null); setView({ kind: 'flows' }); }}
                headStart={embed === 'sidebar' ? (
                  <EmbedHead tasks={sideTasks} current={currentId} title={task?.title} agentIcons={state.settings.sideAgentIcons !== false}
                    onNew={() => setView({ kind: 'task', id: null })} onOpen={(id) => setView({ kind: 'task', id })}
                    folders={sideKey ? { n: sideExtras.length, onOpen: () => setSideFolders(true) } : undefined}
                    history={sideKey ? { busy: sideHistBusy, onImport: sideHistory } : undefined} />
                ) : undefined}
                autoSend={autoSend} onAutoSent={() => setAutoSend(null)}
                // 侧边栏的首页：有工作文件夹时一行；这个项目还没有任务时再一行“导入以前的会话”（之前在别的 agent 里做过的，接着在这里做）
                hero={fixedProject ? (sideExtras.length || showHistLine ? <div className="pc-wrap">
                  <FoldersLine folders={sideExtras} onOpen={() => setSideFolders(true)} />
                  {showHistLine && <HistoryLine busy={sideHistBusy} onImport={sideHistory} agents={histAgents.map(agentName).join(lang === 'zh' ? '、' : ', ')} />}
                </div> : null) : <>
                  <ProjectCard path={project} info={projectInfo} recent={recent} ssh={state.settings.sshConnections ?? []} notify={notify} projectFolders={state.settings.projectFolders}
                    onChoose={(p) => setProject(p)} onRefresh={refreshProject} wt={wt} />
                  {!embed && <GettingStarted state={state} onFinishSetup={reopenSetup} actions={{
                    agent: () => openSettings({ tab: 'agents' }),
                    project: () => window.dispatchEvent(new Event('aga:open-folder')),
                    task: focusComposer,
                    review: () => setView({ kind: 'flows' }),
                  }} />}
                </>}
                crumb={task && !embed ? <ProjectCrumb path={task.agentCwd} recent={recent} notify={notify} onChoose={newInProject} /> : null} />
            )}
          </div>
          {/* 放在内容后面：Electron 按页面顺序合并拖动区域，后面的标题栏（可拖动）会盖掉前面按钮的 no-drag */}
          {collapsed && !embed && (
            <div className="expand-side no-drag">
              <button type="button" className="icon-btn no-drag" aria-label={t('nav.expand')} title={t('nav.expand')} onClick={() => setCollapsed(false)}>
                <Icon name="sidebar" size={16} />
              </button>
              <NavArrows />
            </div>
          )}
        </div>
        {toast && <div className="toast" role="status">{toast}</div>}
        {sideFolders && sideKey && (
          // 还没在这个文件夹里建过任务时，它不在 AGA 的项目列表里，服务不让存：第一次存之前先加进去
          <ProjectFoldersDialog project={sideKey} folders={sideExtras} notify={notify} onClose={() => setSideFolders(false)} pickFrom={embedProject ?? undefined}
            ensureProject={sideKnownAs ? undefined : () => api.addProject(sideKey)} />
        )}
      </div>
      {searchOpen && !embed && (
        <SearchDialog tasks={state.tasks} loaded={tasks} projects={recent} flows={state.flows} nameOf={projectName} whereOf={projectWhere}
          actions={searchActions} onClose={() => setSearchOpen(false)}
          onTask={(id) => setView({ kind: 'task', id })} onProject={newInProject}
          onFlow={(f) => { setFlowDraft(f); setView({ kind: 'flows' }); }}
          onSetting={(tab, row) => openSettings({ tab, row })}
          agents={{ added: state.settings.agents, installed: state.agents.filter((a) => a.health !== 'missing').map((a) => a.id) }} host={state.platform} />
      )}
      {showWizard && (
        <Onboarding state={state} theme={themePref} setTheme={setThemePref} themeStyle={themeStyle} setThemeStyle={setThemeStyle} notify={notify}
          onProject={(p) => setProject(p)} openSettings={openSettings} onFinish={focusComposer} />
      )}
      {/* 和加载中那一屏的位置相同，加载完不会重新开始播放 */}
      {!embed && <Intro ready onGone={() => setIntroDone(true)} />}
    </ModelCatalogsProvider>
    </CustomRolesContext.Provider>
    </LangContext.Provider>
  );
}
