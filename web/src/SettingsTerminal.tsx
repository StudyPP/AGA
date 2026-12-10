// 设置 › 终端：shell、字体、光标、回滚行数、关闭确认。
// 字体和光标这些改了马上用到已经开着的终端（applyOptions）；shell 只影响新开的终端。
import { useEffect, useRef, useState } from 'react';
import type { AppState, Settings, TerminalCursorStyle, TerminalShells, TerminalShellSetting } from '../../shared/types.ts';
import { TERMINAL_CURSOR_STYLES, TERMINAL_DOCKS, TERMINAL_FONT_FAMILY_MAX, TERMINAL_FONT_SIZE, TERMINAL_SCROLLBACK, TERMINAL_SHELL_PATH_MAX } from '../../shared/types.ts';
import { api } from './api.ts';
import { useT } from './i18n.ts';
import { Switch } from './ui.tsx';
import { PathInput, Row, looksAbsolute } from './SettingsMore.tsx';
import * as terminals from './terminals.ts';
import { SCROLLBACK_STEPS, badFontFamily, shellChoices, stepFontSize, type ShellChoice } from './terminalSettings.ts';

// 字体输入框：回车或离开时保存，不合法时不存
function FontInput({ value, placeholder, label, onSave, onBad }: {
  value: string; placeholder: string; label: string; onSave: (v: string) => void; onBad: (bad: boolean) => void;
}) {
  const [v, setV] = useState(value);
  const editing = useRef(false);
  useEffect(() => { if (!editing.current) setV(value); }, [value]);
  const bad = badFontFamily(v.trim());
  useEffect(() => { onBad(bad); }, [bad]);
  const commit = () => { editing.current = false; if (v.trim() !== value && !bad) onSave(v.trim()); };
  return (
    <input className={`input mono set-path-input${bad ? ' bad' : ''}`} size={22} value={v} placeholder={placeholder} aria-label={label} aria-invalid={bad || undefined}
      spellCheck={false} autoComplete="off" maxLength={TERMINAL_FONT_FAMILY_MAX + 20}
      onChange={(e) => { editing.current = true; setV(e.target.value); }}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') { e.preventDefault(); (e.target as HTMLInputElement).blur(); }
        if (e.key === 'Escape') { editing.current = false; setV(value); }
      }} />
  );
}

// 界面等宽字体的第一个名字，当字体框的占位
function uiMonoName() {
  try {
    const css = getComputedStyle(document.documentElement).getPropertyValue('--font-mono');
    return css.split(',')[0]?.trim().replace(/^['"]|['"]$/g, '') || 'monospace';
  } catch { return 'monospace'; }
}

export function TerminalPanel({ state }: { state: AppState }) {
  const { t } = useT();
  const s = state.settings;
  const [sh, setSh] = useState<TerminalShells | null>(null);
  const [fontBad, setFontBad] = useState(false);
  useEffect(() => {
    let live = true;
    // 和 + 菜单共用一份缓存；进设置时刷新一下（可能刚装了 pwsh）
    terminals.shells(true).then((r) => { if (live) setSh(r); }).catch(() => {});
    return () => { live = false; };
  }, []);

  // 先让已经开着的终端马上用上，再存；存失败时由服务端推回来的设置纠正
  const save = (patch: Omit<Partial<Settings>, 'panelPins'>) => {
    terminals.applyOptions({ ...s, ...patch });
    api.settings(patch).catch(() => {});
  };

  const shell: TerminalShellSetting = s.terminalShell ?? 'default';
  const choices = shellChoices(sh?.shells ?? null, shell);
  // 服务端在原生 Windows 上才列出 pwsh、cmd 这些，WSL 发行版也只在那里有意义
  const winHost = !!sh?.shells.some((x) => x.kind !== 'default');
  const wslOk = winHost && (!!sh?.shells.some((x) => x.kind === 'wsl' && x.available) || !!sh?.distros.length);
  const distro = s.terminalWslDistro ?? '';
  const distros = sh?.distros ?? [];
  const size = s.terminalFontSize ?? TERMINAL_FONT_SIZE.def;
  const cursor: TerminalCursorStyle = s.terminalCursorStyle ?? 'block';
  const scrollback = s.terminalScrollback ?? TERMINAL_SCROLLBACK.def;

  const optLabel = (c: ShellChoice) => {
    if (c.kind === 'custom') return t('set2.term.custom');
    const name = c.opt?.label ?? (c.kind === 'default' ? '' : c.kind);
    const text = c.kind === 'default' ? (name ? t('term.defaultShell', { name }) : t('set2.term.default')) : name;
    return c.missing ? t('set2.term.optMissing', { name: text }) : text;
  };

  return (
    <div className="set-card">
      <Row id="terminal.dock" title={t('set2.term.dock')} hint={t('set2.term.dockHint')}>
        <div className="seg keep" role="group" aria-label={t('set2.term.dock')}>
          {TERMINAL_DOCKS.map((v) => (
            <button key={v} type="button" aria-pressed={(s.terminalDock === 'panel' ? 'panel' : 'bottom') === v} onClick={() => save({ terminalDock: v })}>{t(`set2.term.dock.${v}`)}</button>
          ))}
        </div>
      </Row>
      <Row id="terminal.shell" title={t('set2.term.shell')} hint={t('set2.term.shellHint')}>
        <select className="input set-select" aria-label={t('set2.term.shell')} value={shell}
          onChange={(e) => save({ terminalShell: e.target.value as TerminalShellSetting })}>
          {choices.map((c) => <option key={c.kind} value={c.kind} disabled={c.missing}>{optLabel(c)}</option>)}
        </select>
      </Row>
      {shell === 'custom' && (
        <Row id="terminal.shell-path" title={t('set2.term.shellPath')} hint={t('set2.term.shellPathHint')} wrap>
          <div className="path-field">
            <PathInput value={s.terminalShellPath ?? ''} label={t('set2.term.shellPath')}
              placeholder={winHost ? 'C:\\Program Files\\Git\\bin\\bash.exe' : '/usr/bin/fish'}
              invalid={(v) => !looksAbsolute(v) || v.length > TERMINAL_SHELL_PATH_MAX}
              onSave={(v) => save({ terminalShellPath: v })} />
          </div>
        </Row>
      )}
      {wslOk && (
        <Row id="terminal.wsl-distro" title={t('set2.term.wslDistro')} hint={t('set2.term.wslDistroHint')}>
          <select className="input set-select" aria-label={t('set2.term.wslDistro')} value={distro}
            onChange={(e) => save({ terminalWslDistro: e.target.value })}>
            <option value="">{t('set2.term.wslDefault')}</option>
            {distros.map((d) => <option key={d} value={d}>{d}</option>)}
            {distro && !distros.includes(distro) && <option value={distro} disabled>{t('set2.term.optMissing', { name: distro })}</option>}
          </select>
        </Row>
      )}
      <Row id="terminal.font" title={t('set2.term.font')}
        hint={fontBad ? <span className="warn-line">{t('set2.term.fontBad')}</span> : t('set2.term.fontHint')}>
        <FontInput value={s.terminalFontFamily ?? ''} placeholder={uiMonoName()} label={t('set2.term.font')} onBad={setFontBad}
          onSave={(v) => save({ terminalFontFamily: v })} />
      </Row>
      <Row id="terminal.font-size" title={t('set2.term.fontSize')}>
        <div className="seg keep" role="group" aria-label={t('set2.term.fontSize')}>
          <button type="button" aria-label={t('set2.term.smaller')} title={t('set2.term.smaller')} disabled={size <= TERMINAL_FONT_SIZE.min}
            onClick={() => save({ terminalFontSize: stepFontSize(size, -1) })}>−</button>
          <button type="button" aria-label={t('set2.term.resetSize')} title={t('set2.term.resetSize')} aria-pressed={false}
            onClick={() => save({ terminalFontSize: TERMINAL_FONT_SIZE.def })}><span className="mono">{size}px</span></button>
          <button type="button" aria-label={t('set2.term.larger')} title={t('set2.term.larger')} disabled={size >= TERMINAL_FONT_SIZE.max}
            onClick={() => save({ terminalFontSize: stepFontSize(size, 1) })}>+</button>
        </div>
      </Row>
      <Row id="terminal.cursor" title={t('set2.term.cursor')}>
        <span className="row nowrap set-inline">
          <div className="seg keep" role="group" aria-label={t('set2.term.cursor')}>
            {TERMINAL_CURSOR_STYLES.map((v) => (
              <button key={v} type="button" aria-pressed={cursor === v} onClick={() => save({ terminalCursorStyle: v })}>{t(`set2.term.cursor.${v}`)}</button>
            ))}
          </div>
          <span className="small muted">{t('set2.term.blink')}</span>
          <Switch checked={s.terminalCursorBlink !== false} label={t('set2.term.blink')} onChange={(v) => save({ terminalCursorBlink: v })} />
        </span>
      </Row>
      <Row id="terminal.scrollback" title={t('set2.term.scrollback')} hint={t('set2.term.scrollbackHint')}>
        <div className="seg keep" role="group" aria-label={t('set2.term.scrollback')}>
          {SCROLLBACK_STEPS.map((n) => (
            <button key={n} type="button" aria-pressed={scrollback === n} onClick={() => save({ terminalScrollback: n })}>{`${n / 1000}k`}</button>
          ))}
        </div>
      </Row>
      <Row id="terminal.confirm-close" title={t('set2.term.confirmClose')} hint={t('set2.term.confirmCloseHint')}>
        <Switch checked={s.terminalConfirmClose !== false} label={t('set2.term.confirmClose')} onChange={(v) => save({ terminalConfirmClose: v })} />
      </Row>
    </div>
  );
}
