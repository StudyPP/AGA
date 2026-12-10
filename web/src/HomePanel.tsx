// 新任务页的右侧面板：还没有任务，只有网页和终端（文件、源代码管理要等任务建好）。
// 和会话的面板用同一套样式和标签条；第一次发送后开着的网页、终端带进任务（homePanel.ts 的 carryHomePanel）
import { useState, type ReactNode } from 'react';
import { useT } from './i18n.ts';
import { Icon } from './ui.tsx';
import { BrowserView } from './BrowserView.tsx';
import { canonUrl, normalizeUrl, sameUrl, urlTabLabel } from './browserUrl.ts';
import { searchItems } from './fileSearch.ts';
import { PanelTabStrip } from './SidePanel.tsx';
import { newTab, terminalTab, urlTab, type PanelTab } from './homePanel.ts';

export function HomePanel({ tabs, active, setTabs, updateTab, setActive, onClose, terminal, openTerminal }: {
  tabs: PanelTab[];
  active: string;
  setTabs: (t: PanelTab[]) => void;
  updateTab: (id: string, patch: { url?: string; title?: string }) => void;
  setActive: (id: string) => void;
  /** 隐藏面板 */
  onClose: () => void;
  /** 终端标签的内容（终端停在右侧面板时） */
  terminal?: ReactNode;
  /** 打开项目终端；没有项目终端（没选项目、还没登记好）时不传 */
  openTerminal?: () => void;
}) {
  const { t } = useT();
  // 项目终端还没登记好（或这个文件夹现在开不了终端）时不显示终端标签，免得是一片空白
  const shown = terminal ? tabs : tabs.filter((x) => x.kind !== 'terminal');
  const cur = shown.find((x) => x.id === active) ?? shown[0];

  const open = (tab: PanelTab) => {
    // 同一个网址、终端只开一个标签
    const same = tabs.find((x) => (x.kind === 'url' && tab.kind === 'url' && sameUrl(x.url, tab.url)) || (x.kind === 'terminal' && tab.kind === 'terminal'));
    if (same) { setActive(same.id); return; }
    // 新标签页被内容替换
    const next = cur?.kind === 'new' ? tabs.map((x) => (x.id === cur.id ? tab : x)) : [...tabs, tab];
    setTabs(next);
    setActive(tab.id);
  };
  // 新标签页里的“终端”：终端停在面板里、还没有终端标签时，终端标签在原位顶替这个新标签页
  const openTerm = openTerminal && (() => {
    if (terminal && cur?.kind === 'new' && !tabs.some((x) => x.kind === 'terminal')) setTabs(tabs.map((x) => (x.id === cur.id ? terminalTab() : x)));
    openTerminal();
  });
  const close = (id: string) => {
    const idx = shown.findIndex((x) => x.id === id);
    setTabs(tabs.filter((x) => x.id !== id));
    const left = shown.filter((x) => x.id !== id);
    // 关掉最后一个：面板收起，下次打开是空的新标签页（不把刚关的网页再加载出来）
    if (!left.length) { onClose(); return; }
    if (cur?.id === id) setActive(left[Math.max(0, idx - 1)].id);
  };

  const title = (x: PanelTab) => (x.kind === 'terminal' ? t('term.title') : x.kind === 'url' ? urlTabLabel(x.url, x.title) : t('panel.newTab'));
  const icon = (x: PanelTab) => (x.kind === 'terminal' ? 'terminal' : x.kind === 'url' ? 'globe' : 'plus');

  return (
    <aside className="side-panel" aria-label={t('home.browser')}>
      <PanelTabStrip tabs={shown} cur={cur} title={title} icon={icon} onPick={setActive} onClose={close}
        onNew={() => { const n = newTab(); setTabs([...tabs, n]); setActive(n.id); }}
        trailing={(
          <button type="button" className="icon-btn" aria-label={t('panel.hide')} title={t('panel.hide')} onClick={onClose}>
            <Icon name="x" size={15} />
          </button>
        )} />
      <div className="panel-row">
        <div className="tab-body">
          {(!cur || cur.kind === 'new') && <HomeNewTab onUrl={(u) => open(urlTab(u))} openTerminal={openTerm} />}
          {cur?.kind === 'terminal' && terminal}
          {/* 网页标签一直挂着（不是当前的就藏起来），切换标签时不会重新加载 */}
          {tabs.map((x) => x.kind === 'url' && (
            <BrowserView key={x.id} url={x.url} active={x.id === cur?.id}
              onUrl={(url) => updateTab(x.id, { url })} onTitle={(title) => updateTab(x.id, { title })} />
          ))}
        </div>
      </div>
    </aside>
  );
}

/** 新任务页的新标签页：输入网址；有项目终端时还能开终端 */
function HomeNewTab({ onUrl, openTerminal }: { onUrl: (url: string) => void; openTerminal?: () => void }) {
  const { t } = useT();
  const [q, setQ] = useState('');
  // 按了回车但不像网址：在输入框下面说一句要输入网址
  const [bad, setBad] = useState(false);
  const submit = () => {
    const qt = q.trim();
    if (!qt) return;
    // 和会话里的新标签页一样判断像不像网址（这里没有文件可搜）
    if (searchItems(qt, [], false).some((it) => it.kind === 'url')) onUrl(canonUrl(normalizeUrl(qt)));
    else setBad(true);
  };
  return (
    <div className="newtab">
      <form className="newtab-search" onSubmit={(e) => { e.preventDefault(); submit(); }}>
        <Icon name="globe" size={15} />
        <input autoFocus value={q} onChange={(e) => { setQ(e.target.value); setBad(false); }}
          placeholder={t('panel.urlPlaceholder')} aria-label={t('panel.urlPlaceholder')} />
      </form>
      {bad && <div className="pop-note" role="status">{t('panel.notUrl')}</div>}
      {openTerminal && (
        <>
          <div className="newtab-label">{t('panel.open')}</div>
          <div className="newtab-cards">
            <button type="button" className="newtab-card" onClick={openTerminal}><Icon name="terminal" size={18} />{t('term.title')}</button>
          </div>
        </>
      )}
    </div>
  );
}
