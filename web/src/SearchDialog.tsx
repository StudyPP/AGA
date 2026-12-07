// 搜索对话框：仿照 Claude 的搜索——上面一个大输入框和分类，空着时列出最近的任务和操作，输入后按类型分组；
// ↑↓ 选择、Enter 打开、Tab 切换分类、Esc 关闭。挂在 document.body 上，盖住整个窗口。
// “设置”一类用 settingsIndex.ts 的匹配，选中后跳到设置页的那一行。
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as RKeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { AgentId, AppState, Flow, Task, TaskSummary } from '../../shared/types.ts';
import { makeT, useT } from './i18n.ts';
import { ShortcutKbd, isMac } from './hotkeys.tsx';
import { AgentIcon, Icon, desktop, plural, useRel } from './ui.tsx';
import { AGENT_IDS } from '../../shared/types.ts';
import { SETTINGS_TABS, entryLabel, matchSettings, settingsEntries, tabIcon, tabLabelKey, type SettingsTab } from './settingsIndex.ts';
import './search.css';

/** 操作（新建任务、打开某个页面……）：App 给出 */
export interface SearchAction { id: string; icon: string; label: string; shortcut?: string; run: () => void }

type Filter = 'all' | 'tasks' | 'projects' | 'flows' | 'settings';
const FILTERS: Filter[] = ['all', 'tasks', 'projects', 'flows', 'settings'];
// 分类名：前四个是老的 search.*，“设置”在 ssearch.*
const filterKey = (f: Filter) => (f === 'settings' ? 'ssearch.tab' : `search.${f}`);

interface Item { key: string; run: () => void; node: ReactNode }
interface Section { id: string; label: string; items: Item[] }

/** 每组最多几条：“全部”里少一些，单看某一类时多一些 */
const CAP = { all: { tasks: 6, projects: 4, flows: 4, settings: 4 }, one: 50 };
// 设置搜索中英文都看
const TZH = makeT('zh');
const TEN = makeT('en');
const RECENT = 6;

const terms = (q: string) => q.toLowerCase().split(/\s+/).filter(Boolean);
const hasAll = (text: string, ts: string[]) => { const s = text.toLowerCase(); return ts.every((x) => s.includes(x)); };

/** 把匹配到的词标出来（设置页的搜索结果也用） */
export function Hl({ text, ts }: { text: string; ts: string[] }) {
  if (!ts.length || !text) return <>{text}</>;
  const re = new RegExp(`(${ts.map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'gi');
  const parts = text.split(re);
  return <>{parts.map((p, i) => (i % 2 ? <mark key={i} className="sd-mark">{p}</mark> : <Fragment key={i}>{p}</Fragment>))}</>;
}

/** 消息里第一处匹配附近的一小段（只看已经加载过的任务） */
function snippetOf(task: Task | undefined, ts: string[]): string | null {
  if (!task || !ts.length) return null;
  for (const m of task.messages) {
    if (m.kind !== 'user' && m.kind !== 'agent') continue;
    const text = m.text.replace(/\s+/g, ' ');
    if (!hasAll(text, ts)) continue;
    const at = text.toLowerCase().indexOf(ts[0]);
    const from = Math.max(0, at - 24);
    return `${from > 0 ? '…' : ''}${text.slice(from, from + 110)}${from + 110 < text.length ? '…' : ''}`;
  }
  return null;
}

export function SearchDialog({ tasks, loaded, projects, flows, actions, nameOf, whereOf, onTask, onProject, onFlow, onSetting, agents, host, onClose }: {
  tasks: TaskSummary[];
  /** 已经加载过的完整任务：顺便搜一下消息内容 */
  loaded: Record<string, Task>;
  projects: string[];
  flows: Flow[];
  actions: SearchAction[];
  nameOf: (path: string) => string;
  whereOf: (path: string) => string;
  onTask: (id: string) => void;
  onProject: (path: string) => void;
  onFlow: (flow: Flow) => void;
  /** 打开设置页的某个分组，row 有时跳到那一行 */
  onSetting: (tab: SettingsTab, row?: string) => void;
  /** Agent 页列出的（added）和找到了的（installed）agent：模型、画布那些行只算后者 */
  agents?: { added?: AgentId[]; installed: AgentId[] };
  /** 服务端所在的系统：原生 Linux 上不出 WSL 这些行 */
  host?: AppState['platform'];
  /** restore：取消时把焦点还给原来的地方；选了东西时不还（新页面自己决定焦点） */
  onClose: (restore: boolean) => void;
}) {
  const { t, lang } = useT();
  const rel = useRel();
  const [q, setQ] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const [active, setActive] = useState(0);
  const body = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const ts = terms(q);

  // 打开前的焦点：取消时还回去
  const before = useRef<Element | null>(document.activeElement);
  const close = (restore: boolean) => {
    onClose(restore);
    if (restore) requestAnimationFrame(() => (before.current as HTMLElement | null)?.focus?.());
  };
  const choose = (run: () => void) => () => { close(false); run(); };
  const closeRef = useRef(close);
  closeRef.current = close;
  // 焦点万一离开了输入框（落到 body 上），Esc 也要能关掉
  useEffect(() => {
    const on = (e: KeyboardEvent) => { if (e.key === 'Escape' && !e.isComposing) { e.preventDefault(); closeRef.current(true); } };
    document.addEventListener('keydown', on);
    return () => document.removeEventListener('keydown', on);
  }, []);
  // 回调和操作每次渲染都是新的：放进 ref，列表不用跟着重算
  const cb = useRef({ onTask, onProject, onFlow, onSetting, actions });
  cb.current = { onTask, onProject, onFlow, onSetting, actions };

  const byRecent = useMemo(() => [...tasks].sort((a, b) => b.updatedAt - a.updatedAt), [tasks]);
  const settingRows = useMemo(() => settingsEntries({ added: agents?.added ?? AGENT_IDS, installed: agents?.installed }), [agents?.added?.join(), agents?.installed.join()]);
  const allProjects = useMemo(() => [...new Set([...projects, ...byRecent.map((x) => x.cwd)])], [projects.join('\n'), byRecent]);

  const sections = useMemo((): Section[] => {
    const one = filter !== 'all';
    const want = (f: Filter) => filter === 'all' || filter === f;
    const out: Section[] = [];

    // 任务：标题匹配的在前，然后是消息里匹配的
    const taskRow = (x: TaskSummary, snip: string | null): Item => ({
      key: `t:${x.id}`,
      run: () => cb.current.onTask(x.id),
      node: (
        <>
          <span className="sd-ic">{x.running ? <span className="dot busy" /> : x.agents[0] ? <AgentIcon agent={x.agents[0]} size={15} /> : <Icon name="note" size={15} />}</span>
          <span className="sd-text">
            <span className="sd-title"><Hl text={x.title || t('task.untitled')} ts={ts} /></span>
            {snip && <span className="sd-sub"><Hl text={snip} ts={ts} /></span>}
          </span>
          <span className="sd-meta">{nameOf(x.cwd)}<span className="sd-sep">·</span>{rel(x.updatedAt)}</span>
        </>
      ),
    });
    if (want('tasks')) {
      let rows: Item[];
      if (!ts.length) rows = byRecent.slice(0, one ? CAP.one : RECENT).map((x) => taskRow(x, null));
      else {
        const inTitle = byRecent.filter((x) => hasAll(x.title || '', ts));
        const inText: Item[] = [];
        for (const x of byRecent) {
          if (inTitle.includes(x)) continue;
          const s = snippetOf(loaded[x.id], ts);
          if (s) inText.push(taskRow(x, s));
        }
        rows = [...inTitle.map((x) => taskRow(x, null)), ...inText].slice(0, one ? CAP.one : CAP.all.tasks);
      }
      if (rows.length) out.push({ id: 'tasks', label: t(!ts.length && !one ? 'search.recent' : 'search.tasks'), items: rows });
    }

    // 项目：空查询时只在“项目”里列出全部
    if (want('projects') && (ts.length || one)) {
      const rows = allProjects.filter((p) => !ts.length || hasAll(`${nameOf(p)} ${p}`, ts)).slice(0, one ? CAP.one : CAP.all.projects)
        .map((p): Item => ({
          key: `p:${p}`,
          run: () => cb.current.onProject(p),
          node: (
            <>
              <span className="sd-ic"><Icon name="folder" size={15} /></span>
              <span className="sd-text"><span className="sd-title"><Hl text={nameOf(p)} ts={ts} /></span></span>
              <span className="sd-meta" title={p}><bdi>{whereOf(p)}</bdi></span>
            </>
          ),
        }));
      if (rows.length) out.push({ id: 'projects', label: t('search.projects'), items: rows });
    }

    // 流程
    if (want('flows') && (ts.length || one)) {
      const rows = [...flows].sort((a, b) => b.updatedAt - a.updatedAt).filter((f) => !ts.length || hasAll(f.name, ts)).slice(0, one ? CAP.one : CAP.all.flows)
        .map((f): Item => {
          const agents = [...new Set(f.nodes.map((n) => n.agent))].slice(0, 4) as AgentId[];
          return {
            key: `f:${f.id}`,
            run: () => cb.current.onFlow(f),
            node: (
              <>
                <span className="sd-ic"><Icon name="flow" size={15} /></span>
                <span className="sd-text"><span className="sd-title"><Hl text={f.name || t('flows.untitled')} ts={ts} /></span></span>
                <span className="sd-meta">
                  <span className="sd-agents">{agents.map((a) => <AgentIcon key={a} agent={a} size={13} />)}</span>
                  {plural(t('search.steps', { n: String(f.nodes.length) }), f.nodes.length)}
                </span>
              </>
            ),
          };
        });
      if (rows.length) out.push({ id: 'flows', label: t('search.flows'), items: rows });
    }

    // 设置：有字时按 settingsIndex 匹配；单看“设置”又没输入时列出各个分组
    if (want('settings') && (ts.length || one)) {
      const mac = isMac();
      const linux = desktop?.platform === 'linux';
      const row = (key: string, icon: string, label: string, run: () => void, sub?: string): Item => ({
        key,
        run,
        node: (
          <>
            <span className="sd-ic"><Icon name={icon} size={15} /></span>
            <span className="sd-text">
              <span className="sd-title"><Hl text={label} ts={ts} /></span>
              {sub && <span className="sd-sub"><Hl text={sub} ts={ts} /></span>}
            </span>
          </>
        ),
      });
      const rows = ts.length
        ? matchSettings(q, TZH, TEN, { desktop: !!desktop, platform: mac ? 'mac' : linux ? 'linux' : undefined, host, entries: settingRows, limit: one ? CAP.one : CAP.all.settings })
          .map(({ entry: e }) => row(`s:${e.id}`, tabIcon(e.tab), entryLabel(e, t, mac, linux), () => cb.current.onSetting(e.tab, e.id),
            one && e.hint ? t(e.hint, { key: mac ? '⌘' : 'Ctrl' }) : undefined))
        : SETTINGS_TABS.map((tab) => row(`s:${tab}`, tabIcon(tab), `${t('ssearch.tab')} › ${t(tabLabelKey(tab))}`, () => cb.current.onSetting(tab)));
      if (rows.length) out.push({ id: 'settings', label: t('ssearch.tab'), items: rows });
    }

    // 操作：只在“全部”里
    if (filter === 'all') {
      const rows = actions.filter((a) => !ts.length || hasAll(a.label, ts)).map((a): Item => ({
        key: `a:${a.id}`,
        run: () => cb.current.actions.find((x) => x.id === a.id)?.run(),
        node: (
          <>
            <span className="sd-ic"><Icon name={a.icon} size={15} /></span>
            <span className="sd-text"><span className="sd-title"><Hl text={a.label} ts={ts} /></span></span>
            {a.shortcut && <ShortcutKbd id={a.shortcut} />}
          </>
        ),
      }));
      if (rows.length) out.push({ id: 'actions', label: t('search.actions'), items: rows });
    }
    return out;
  }, [q, filter, byRecent, allProjects, flows, actions.map((a) => a.id).join(), loaded, lang, settingRows, host]);

  const flat = sections.flatMap((s) => s.items);
  // 列表在打开期间也会变（任务被删、重新排序）：选中的位置别越界
  const cur = Math.min(active, Math.max(0, flat.length - 1));
  useEffect(() => { setActive(0); }, [q, filter]);
  // 选中的行滚进视野
  useLayoutEffect(() => { body.current?.querySelector<HTMLElement>(`[data-i="${cur}"]`)?.scrollIntoView({ block: 'nearest' }); }, [cur]);

  const onKey = (e: RKeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!flat.length) return;
      const d = e.key === 'ArrowDown' ? 1 : -1;
      setActive((a) => (Math.min(a, flat.length - 1) + d + flat.length) % flat.length);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const it = flat[cur];
      if (it) choose(it.run)();
    } else if (e.key === 'Escape') {
      e.preventDefault(); e.stopPropagation();
      close(true);
    } else if (e.key === 'Tab') {
      // 焦点一直在输入框里：Tab 用来切换分类
      e.preventDefault();
      const i = FILTERS.indexOf(filter);
      setFilter(FILTERS[(i + (e.shiftKey ? -1 : 1) + FILTERS.length) % FILTERS.length]);
    }
  };

  let n = 0;
  return createPortal(
    <div className="sd-back" onMouseDown={(e) => { if (e.target === e.currentTarget) close(true); }}>
      <div className="sd" role="dialog" aria-modal="true" aria-label={t('nav.search')} onKeyDown={onKey}
        onMouseDown={(e) => {
          // 焦点一直留在输入框里：点到标题、空白、页脚也不让它跑掉
          const el = e.target as HTMLElement;
          if (el !== input.current && !el.closest('button')) e.preventDefault();
        }}>
        <div className="sd-head">
          <Icon name="search" size={18} />
          <input ref={input} autoFocus value={q} placeholder={t('ssearch.dialogPlaceholder')} aria-label={t('ssearch.dialogPlaceholder')} spellCheck={false}
            role="combobox" aria-expanded="true" aria-controls="aga-sd-list" aria-activedescendant={flat.length ? `aga-sd-${cur}` : undefined}
            onChange={(e) => setQ(e.target.value)} />
          {q && (
            <button type="button" className="icon-btn sm" aria-label={t('search.clear')} title={t('search.clear')}
              onClick={() => { setQ(''); input.current?.focus(); }}>
              <Icon name="x" size={14} />
            </button>
          )}
        </div>
        <div className="sd-tabs" role="tablist" aria-label={t('search.filter')}>
          {FILTERS.map((f) => (
            <button key={f} type="button" role="tab" tabIndex={-1} aria-selected={filter === f} className="sd-tab"
              onMouseDown={(e) => e.preventDefault()} onClick={() => setFilter(f)}>
              {t(filterKey(f))}
            </button>
          ))}
        </div>
        <div ref={body} className="sd-body" tabIndex={-1} id="aga-sd-list" role="listbox" aria-label={t('nav.search')}>
          {sections.map((s) => (
            <div key={s.id} className="sd-group" role="group" aria-label={s.label}>
              <div className="sd-label">{s.label}</div>
              {s.items.map((it) => {
                const i = n++;
                return (
                  <div key={it.key} id={`aga-sd-${i}`} data-i={i} role="option" aria-selected={cur === i}
                    className="sd-row" data-active={cur === i}
                    onMouseMove={() => { if (cur !== i) setActive(i); }} onMouseDown={(e) => e.preventDefault()} onClick={choose(it.run)}>
                    {it.node}
                  </div>
                );
              })}
            </div>
          ))}
          {!flat.length && <div className="sd-empty">{t('search.none')}</div>}
        </div>
        <div className="sd-foot" aria-hidden="true">
          <span className="sd-hint"><kbd className="kbd">↑</kbd><kbd className="kbd">↓</kbd>{t('search.select')}</span>
          <span className="sd-hint"><kbd className="kbd">Tab</kbd>{t('search.filter')}</span>
          <span className="spacer" />
          <span className="sd-hint">{t('search.open')}<kbd className="kbd">↵</kbd></span>
          <span className="sd-hint">{t('search.close')}<kbd className="kbd">Esc</kbd></span>
        </div>
      </div>
    </div>,
    document.body,
  );
}
