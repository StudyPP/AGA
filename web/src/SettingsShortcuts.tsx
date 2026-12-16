// 设置 → 快捷键：仿 Codex。按命令名搜索，或切到“按组合键查找”；点快捷键录新的，+ 加一个备选，改过的可以单独恢复默认。
import { Fragment, useEffect, useRef, useState, type KeyboardEvent as RKeyboardEvent } from 'react';
import type { AppState } from '../../shared/types.ts';
import { SHORTCUT_MAX } from '../../shared/types.ts';
import { api } from './api.ts';
import { useT } from './i18n.ts';
import { Icon } from './ui.tsx';
import { isLinux, isMac, setRecording } from './hotkeys.tsx';
import {
  SHORTCUTS, SHORTCUT_GROUPS, commandOf, comboMatches, comboSearchText, comboSpoken, comboText, effectiveBindings, eventToCombo, findConflict,
  formatCombo, heldMods, isCustomised, isGlyph, isModifierKey, overrideValue, reservedReason, shortcutInEmbed, type Overrides, type ShortcutCommand,
} from './shortcuts.ts';
import { embed } from './embed.ts';

// 嵌在 VS Code 里只列在那里还管用的命令。冲突照旧在全部命令里查：这份设置和桌面版是共用的，
// 这里存下一组和别的命令重复的键，到了桌面版那个命令就不灵了
const COMMANDS = embed ? SHORTCUTS.filter((c) => shortcutInEmbed(c.id)) : SHORTCUTS;
import { shortcutRowId } from './settingsIndex.ts';
import './shortcuts.css';
import { ask } from './embed.ts';

/** 一组键的小方块：⌘ ⇧ K / Ctrl Shift K */
function Chips({ combo, mac }: { combo: string; mac: boolean }) {
  return (
    <span className="sc-chips" aria-hidden="true">
      {formatCombo(combo, mac).map((k, i) => <kbd key={i} className={`sc-kbd${isGlyph(k) ? ' glyph' : ''}`}>{k}</kbd>)}
    </span>
  );
}

const noMods = (e: RKeyboardEvent) => !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey;

/**
 * 录制框：聚焦后按下组合键。按住修饰键时先显示出来；Esc 取消，退格 / Delete 移除，Tab 照常移动焦点（失去焦点就取消）。
 * 录制时全局快捷键不触发。
 */
function KeyCapture({ label, mac, onCommit, onCancel, onRemove }: {
  label: string; mac: boolean; onCommit: (combo: string) => void; onCancel: (focus: boolean) => void; onRemove: () => void;
}) {
  const { t } = useT();
  const ref = useRef<HTMLButtonElement>(null);
  const [held, setHeld] = useState<string[]>([]);
  useEffect(() => {
    setRecording(true);
    ref.current?.focus();
    return () => setRecording(false);
  }, []);
  const onKeyDown = (e: RKeyboardEvent<HTMLButtonElement>) => {
    // Tab 照常移动焦点，失去焦点时取消
    if (e.key === 'Tab' && !e.ctrlKey && !e.metaKey && !e.altKey) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Escape' && noMods(e)) { onCancel(true); return; }
    if ((e.key === 'Backspace' || e.key === 'Delete') && noMods(e)) { onRemove(); return; }
    if (isModifierKey(e)) { setHeld(heldMods(e.nativeEvent, mac)); return; }
    const c = eventToCombo(e.nativeEvent, mac);
    if (c) onCommit(c);
  };
  return (
    <button ref={ref} type="button" className="sc-capture" aria-label={label} onKeyDown={onKeyDown}
      onKeyUp={(e) => { e.preventDefault(); setHeld(heldMods(e.nativeEvent, mac)); }} onBlur={() => onCancel(false)} onClick={(e) => e.preventDefault()}>
      {held.length ? <Chips combo={`${held.join('+')}+…`} mac={mac} /> : <span className="sc-press">{t('sc.press')}</span>}
    </button>
  );
}

/** 按组合键查找：搜索框换成录制框。按下的组合键显示成小方块；Esc 回到文字搜索，退格清掉 */
function KeySearch({ mac, combo, setCombo, onExit }: { mac: boolean; combo: string | null; setCombo: (c: string | null) => void; onExit: () => void }) {
  const { t } = useT();
  const ref = useRef<HTMLButtonElement>(null);
  const [held, setHeld] = useState<string[]>([]);
  const [focused, setFocused] = useState(false);
  useEffect(() => { ref.current?.focus(); }, []);
  // 聚焦时算在录制：全局快捷键不触发（卸载时也会还原）
  useEffect(() => {
    if (!focused) return;
    setRecording(true);
    return () => setRecording(false);
  }, [focused]);
  const onKeyDown = (e: RKeyboardEvent<HTMLButtonElement>) => {
    if (e.key === 'Tab' && !e.ctrlKey && !e.metaKey && !e.altKey) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Escape' && noMods(e)) { onExit(); return; }
    if ((e.key === 'Backspace' || e.key === 'Delete') && noMods(e)) { setCombo(null); setHeld([]); return; }
    if (isModifierKey(e)) { setHeld(heldMods(e.nativeEvent, mac)); return; }
    const c = eventToCombo(e.nativeEvent, mac);
    if (c) { setCombo(c); setHeld([]); }
  };
  return (
    <button ref={ref} type="button" className="sc-keyfield" aria-label={t('sc.searchKeys')} onKeyDown={onKeyDown}
      onKeyUp={(e) => setHeld(heldMods(e.nativeEvent, mac))}
      onFocus={() => setFocused(true)} onBlur={() => { setFocused(false); setHeld([]); }}>
      {held.length ? <Chips combo={`${held.join('+')}+…`} mac={mac} />
        : combo ? <Chips combo={combo} mac={mac} />
          : <span className="sc-press">{t('sc.searchKeys')}</span>}
      <span className="sr-only" aria-live="polite">{combo ? comboSpoken(combo, mac) : ''}</span>
    </button>
  );
}

type Editing = { id: string; index: number | null };
type Changes = Record<string, string[] | null>;
/** 冲突：changes 是“替换”时一起存的（这一行的新值，和从别的命令那里拿走这组键） */
type Notice = { id: string; kind: 'conflict'; combo: string; other: ShortcutCommand; changes: Changes } | { id: string; kind: 'error'; text: string };

/** 把改动合进覆盖值（和服务器的做法一样：null = 这个命令恢复默认） */
function mergeOverrides(o: Overrides, changes: Changes | null): Record<string, string[]> | undefined {
  if (changes === null) return undefined;
  const next: Record<string, string[]> = { ...(o ?? {}) };
  for (const [id, v] of Object.entries(changes)) {
    if (v === null) delete next[id];
    else next[id] = v;
  }
  return Object.keys(next).length ? next : undefined;
}

export function ShortcutsPanel({ state }: { state: AppState }) {
  const { t } = useT();
  const mac = isMac();
  const server: Overrides = state.settings.shortcuts;
  // 本地先改上（服务器推回来之前连着改两次，第二次要在第一次的基础上改）；服务器的值变了就以服务器为准
  const [local, setLocal] = useState<{ base: Overrides; value: Overrides } | null>(null);
  const o: Overrides = local && local.base === server ? local.value : server;
  const oRef = useRef(o);
  oRef.current = o;
  const [q, setQ] = useState('');
  const [keyMode, setKeyMode] = useState(false);
  const [keyCombo, setKeyCombo] = useState<string | null>(null);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const anyCustom = COMMANDS.some((c) => isCustomised(c, o));
  const name = (c: ShortcutCommand) => t(`sc.cmd.${c.id}`);

  // 改完后焦点回到这一行的第几个快捷键。保存后服务器推回来的新状态会换掉按钮，所以每次渲染后都再看一下，
  // 直到过了一会儿、或者用户已经把焦点移到别处
  const want = useRef<{ id: string; index: number; until: number } | null>(null);
  const tryFocus = () => requestAnimationFrame(() => {
    const w = want.current;
    if (!w) return;
    if (Date.now() > w.until) { want.current = null; return; }
    const row = root.current?.querySelector<HTMLElement>(`[data-sc-id="${w.id}"]`);
    if (!row) return;
    const targets = row.querySelectorAll<HTMLElement>('[data-sc-focus]');
    const el = targets[Math.min(w.index, targets.length - 1)];
    const active = document.activeElement;
    // 焦点在别的地方（用户自己移走了、冲突提示里的按钮、录制框）：不抢
    if (active && active !== document.body) { if (active !== el) want.current = null; return; }
    el?.focus();
  });
  const focusRow = (id: string, index = 0) => { want.current = { id, index, until: Date.now() + 2000 }; tryFocus(); };
  useEffect(() => { tryFocus(); });

  const save = (changes: Changes) => {
    const patch: Changes = {};
    for (const [id, list] of Object.entries(changes)) {
      const c = commandOf(id);
      if (c && !c.fixed) patch[id] = list === null ? null : overrideValue(c, list, mac);
    }
    const value = mergeOverrides(oRef.current, patch);
    oRef.current = value;
    setLocal({ base: server, value });
    api.settings({ shortcuts: patch }).catch(() => {});
  };

  const stop = (id: string, focus = true) => {
    setEditing((cur) => (cur?.id === id ? null : cur));
    if (focus) focusRow(id, editing?.id === id ? editing.index ?? 0 : 0);
  };

  /** 这些键（这一行的新值）和别的命令有没有冲突；有就显示提示，“替换”时从别的命令那里拿走 */
  const checkConflicts = (c: ShortcutCommand, combos: string[], changes: Changes): boolean => {
    const cur = oRef.current;
    let first: { combo: string; other: ShortcutCommand } | null = null;
    const all: Changes = { ...changes };
    for (const combo of combos) {
      const other = findConflict(combo, c.id, cur, mac);
      if (!other) continue;
      first ??= { combo, other };
      if (other.fixed) { first = { combo, other }; break; }
      const prev = all[other.id] ?? effectiveBindings(other, cur);
      all[other.id] = prev.filter((b) => !comboMatches(b, combo, mac));
    }
    if (!first) return false;
    setNotice({ id: c.id, kind: 'conflict', combo: first.combo, other: first.other, changes: all });
    return true;
  };

  const commit = (c: ShortcutCommand, index: number | null, combo: string) => {
    const list = effectiveBindings(c, oRef.current);
    setEditing(null);
    const why = reservedReason(combo, mac, isLinux());
    if (why) {
      setNotice({ id: c.id, kind: 'error', text: why === 'system' ? t('sc.reserved') : t('sc.typing', { mods: mac ? '⌘ / ⌃' : 'Ctrl / Alt' }) });
      focusRow(c.id, index ?? 0);
      return;
    }
    // 这一行已经有这组键：不用改
    const at = list.findIndex((b) => comboMatches(b, combo, mac));
    if (at >= 0) { setNotice(null); focusRow(c.id, at); return; }
    const next = index == null ? [...list, combo] : list.map((b, i) => (i === index ? combo : b));
    const changes = { [c.id]: next };
    if (checkConflicts(c, [combo], changes)) return;
    setNotice(null);
    save(changes);
    focusRow(c.id, index ?? next.length - 1);
  };

  const remove = (c: ShortcutCommand, index: number | null) => {
    setEditing(null);
    setNotice(null);
    if (index != null) save({ [c.id]: effectiveBindings(c, oRef.current).filter((_, i) => i !== index) });
    focusRow(c.id, Math.max(0, (index ?? 0) - 1));
  };

  /** 这一行恢复默认：默认的键如果已经给了别的命令，先问一下 */
  const reset = (c: ShortcutCommand) => {
    setEditing(null);
    const changes: Changes = { [c.id]: null };
    if (checkConflicts(c, c.defaults, changes)) return;
    setNotice(null);
    save(changes);
    focusRow(c.id);
  };

  const resetAll = async () => {
    if (!(await ask(t('sc.resetAllConfirm')))) return;
    setNotice(null);
    setEditing(null);
    if (embed) {
      // 只恢复这里列出来的：别的命令的键是在桌面版里改的，这里看不到，不能顺手清掉。
      // 默认的键里要是有哪组已经被没列出来的命令拿走了，就不拿回来（不然两个命令占同一组键）
      const listed = COMMANDS.filter((c) => !c.fixed && isCustomised(c, oRef.current));
      const cleared = mergeOverrides(oRef.current, Object.fromEntries(listed.map((c) => [c.id, null])));
      const patch: Changes = {};
      for (const c of listed) {
        const free = c.defaults.filter((d) => !findConflict(d, c.id, cleared, mac));
        patch[c.id] = free.length === c.defaults.length ? null : overrideValue(c, free, mac);
      }
      const value = mergeOverrides(oRef.current, patch);
      oRef.current = value;
      setLocal({ base: server, value });
      api.settings({ shortcuts: patch }).catch(() => {});
    } else {
      oRef.current = undefined;
      setLocal({ base: server, value: undefined });
      api.settings({ shortcuts: null }).catch(() => {});
    }
    // 按钮马上变成不能点，焦点放到搜索框
    requestAnimationFrame(() => searchRef.current?.focus());
  };

  const dismiss = (id: string) => { setNotice(null); focusRow(id); };

  const terms = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const shown = COMMANDS.filter((c) => {
    const list = effectiveBindings(c, o);
    if (keyMode) return !keyCombo || list.some((b) => comboMatches(b, keyCombo, mac));
    if (!terms.length) return true;
    const hay = [
      name(c), t(`sc.group.${c.group}`), c.contextNote ? t(`sc.ctx.${c.contextNote}`) : '',
      list.length ? '' : t('sc.none'), isCustomised(c, o) ? t('sc.custom') : '',
      ...(c.display ? [c.display] : list).map((b) => comboSearchText(b, mac)),
    ].join(' ').toLowerCase();
    return terms.every((w) => hay.includes(w));
  });

  const row = (c: ShortcutCommand) => {
    const list = effectiveBindings(c, o);
    const custom = isCustomised(c, o);
    const ed = editing?.id === c.id ? editing : null;
    const n = notice?.id === c.id ? notice : null;
    const label = name(c);
    const capture = (index: number | null) => (
      <KeyCapture key={`cap-${index}`} label={t('sc.recording', { name: label })} mac={mac}
        onCommit={(combo) => commit(c, index, combo)} onCancel={(focus) => stop(c.id, focus)} onRemove={() => remove(c, index)} />
    );
    let keys: React.ReactNode;
    if (c.fixed) {
      const shownKeys = c.display ? [c.display] : list;
      keys = shownKeys.map((b, i) => (
        <Fragment key={b}>
          {i > 0 && <span className="sc-or">{t('sc.or')}</span>}
          <span className="sc-binding fixed" title={t('sc.fixed')} aria-label={`${comboSpoken(b, mac)} · ${t('sc.fixed')}`} role="img"><Chips combo={b} mac={mac} /></span>
        </Fragment>
      ));
    } else {
      // key 用位置：改了组合键后还是同一个按钮，焦点不会丢
      const items: React.ReactNode[] = list.map((b, i) => (
        <Fragment key={i}>
          {i > 0 && <span className="sc-or">{t('sc.or')}</span>}
          {ed?.index === i ? capture(i) : (
            <button type="button" className="sc-binding" data-sc-focus=""
              aria-label={t('sc.edit', { name: label, keys: comboSpoken(b, mac) })} title={comboText(b, mac)}
              onClick={() => { setNotice(null); setEditing({ id: c.id, index: i }); }}>
              <Chips combo={b} mac={mac} />
            </button>
          )}
        </Fragment>
      ));
      if (ed && ed.index == null) {
        items.push(<Fragment key="add">{list.length > 0 && <span className="sc-or">{t('sc.or')}</span>}{capture(null)}</Fragment>);
      } else if (!list.length) {
        items.push(
          <button key="none" type="button" className="sc-binding none" data-sc-focus="" aria-label={t('sc.assign', { name: label })}
            onClick={() => { setNotice(null); setEditing({ id: c.id, index: null }); }}>{t('sc.none')}</button>,
        );
      }
      keys = items;
    }
    return (
      <div key={c.id} className={`set-row sc-row${n ? ' wrap' : ''}${ed ? ' editing' : ''}`} data-sc-id={c.id} data-setting-id={shortcutRowId(c.id)}>
        <span className="grow col sc-name">
          <span>{label}{custom && <span className="sc-custom">{t('sc.custom')}</span>}</span>
          {c.contextNote && <span className="small muted">{t(`sc.ctx.${c.contextNote}`)}</span>}
        </span>
        <span className="sc-keys">{keys}</span>
        <span className="sc-acts">
          {!c.fixed && list.length > 0 && list.length < SHORTCUT_MAX && !ed && (
            <button type="button" className="icon-btn sm sc-add" aria-label={`${t('sc.add')}: ${label}`} title={t('sc.add')}
              onClick={() => { setNotice(null); setEditing({ id: c.id, index: null }); }}>
              <Icon name="plus" size={13} />
            </button>
          )}
          {custom && (
            <button type="button" className="icon-btn sm sc-reset" aria-label={`${t('sc.reset')}: ${label}`} title={t('sc.reset')}
              onClick={() => reset(c)}>
              <Icon name="reset" size={13} />
            </button>
          )}
        </span>
        {n && (
          <div className="sc-notice" role="alert"
            onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); dismiss(c.id); } }}>
            <Icon name="alert" size={14} />
            {n.kind === 'error' ? <span className="grow">{n.text}</span> : (
              <>
                <span className="grow">
                  <Chips combo={n.combo} mac={mac} />
                  <span className="sr-only">{comboSpoken(n.combo, mac)}</span>
                  {' '}{t(n.other.fixed ? 'sc.conflictFixed' : 'sc.conflict', { name: name(n.other) })}
                </span>
                {!n.other.fixed && (
                  <button type="button" className="btn sm" autoFocus
                    onClick={() => { setNotice(null); save(n.changes); focusRow(c.id); }}>{t('sc.replace')}</button>
                )}
              </>
            )}
            <button type="button" className="btn sm ghost" autoFocus={n.kind === 'error' || n.other.fixed}
              onClick={() => dismiss(c.id)}>{t('sc.cancel')}</button>
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="sc-panel" ref={root}>
      <div className="sc-head">
        <h2 className="set-h">{t('settings.tab.shortcuts')}</h2>
        <span className="spacer" />
        <button type="button" className="btn sm ghost" disabled={!anyCustom} onClick={resetAll}>
          <Icon name="reset" size={13} />{t('sc.resetAll')}
        </button>
      </div>
      <p className="muted small sc-intro">{t('sc.intro')}</p>
      <div className={`sc-search${keyMode ? ' keys' : ''}`} data-setting-id="shortcuts.search">
        <Icon name="search" size={14} />
        {keyMode ? (
          <KeySearch mac={mac} combo={keyCombo} setCombo={setKeyCombo} onExit={() => { setKeyMode(false); setKeyCombo(null); requestAnimationFrame(() => searchRef.current?.focus()); }} />
        ) : (
          <input ref={searchRef} type="search" value={q} placeholder={t('sc.search')} aria-label={t('sc.search')} spellCheck={false}
            onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => { if (e.key === 'Escape' && q) { e.preventDefault(); e.stopPropagation(); setQ(''); } }} />
        )}
        <button type="button" className="icon-btn sm sc-mode" aria-pressed={keyMode} aria-label={t('sc.keystroke')} title={t('sc.keystroke')}
          onClick={() => { if (keyMode) setKeyCombo(null); setKeyMode(!keyMode); }}>
          <Icon name="keyboard" size={15} />
        </button>
      </div>
      {shown.length === 0 && <p className="muted small sc-empty">{t('sc.noMatch')}</p>}
      {SHORTCUT_GROUPS.map((g) => {
        const rows = shown.filter((c) => c.group === g);
        if (!rows.length) return null;
        return (
          <section key={g} className="sc-group" aria-label={t(`sc.group.${g}`)}>
            <h3 className="set-sub">{t(`sc.group.${g}`)}</h3>
            <div className="set-card">{rows.map(row)}</div>
          </section>
        );
      })}
    </div>
  );
}
