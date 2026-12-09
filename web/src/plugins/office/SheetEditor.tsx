// Excel：像 Excel 一样点格子、在上面的编辑框里改。直接打字替换（中文输入法也行），Enter 下移，Tab 右移，Esc 取消，Delete 清空。
// 显示值用 SheetJS 的 SSF 按数字格式格式化（和表格预览共用同一个已拆出的 xlsx chunk）；锁定的格子灰字，选中时说明原因。
import { useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import {
  colName, makeRef, parseCellInput, parseRange, type CellEdit, type LockReason, type XlsxCell, type XlsxModel,
} from '../../../../shared/officeEdit.ts';
import { useT } from '../../i18n.ts';

type SSF = { format: (fmt: string, v: number, o?: { date1904?: boolean }) => string };
let ssfCache: SSF | null = null;

function show(ssf: SSF | null, fmt: string | undefined, v: unknown, date1904: boolean): string {
  if (v === undefined || v === null) return '';
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  if (typeof v === 'number') {
    if (ssf && fmt && fmt !== 'General') { try { return ssf.format(fmt, v, { date1904 }); } catch { /* 格式认不出就显示原值 */ } }
    return ssf ? (() => { try { return ssf.format('General', v); } catch { return String(v); } })() : String(v);
  }
  return String(v);
}

export function SheetEditor({ model, cells, onCell, onSheet, onTyping, flushRef }: {
  model: XlsxModel;
  /** 草稿里改过的格子（键 “工作表!格子”） */
  cells: Record<string, CellEdit>;
  onCell: (sheet: number, ref: string, old: string, input: string | null) => void;
  onSheet: (idx: number) => void;
  /** 有没有正在输入、还没提交的格子（编辑栏据此显示“未保存”） */
  onTyping: (typing: boolean) => void;
  /** 编辑栏保存前调用：把正在输入的格子提交进草稿 */
  flushRef: MutableRefObject<(() => void) | null>;
}) {
  const { t } = useT();
  const sh = model.sheet;
  const [ssf, setSsf] = useState<SSF | null>(ssfCache);
  const [sel, setSel] = useState({ r: 0, c: 0 });
  // 编辑框里的文字和是否在改：同时放在 ref 里，失焦等事件处理里读到的总是最新的（Esc 取消后失焦不会再提交）
  const [editing, setEditingState] = useState(false);
  const [buf, setBufState] = useState<string | null>(null);
  const editingRef = useRef(false);
  const bufRef = useRef<string | null>(null);
  const setEditing = (v: boolean) => { editingRef.current = v; setEditingState(v); };
  const setBuf = (v: string | null) => { bufRef.current = v; setBufState(v); };
  const bar = useRef<HTMLInputElement>(null);
  const grid = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (ssfCache) return;
    import('xlsx').then((X) => { ssfCache = X.SSF as unknown as SSF; setSsf(ssfCache); }).catch(() => {});
  }, []);
  useEffect(() => { setSel({ r: 0, c: 0 }); setEditing(false); setBuf(null); }, [sh.idx]);

  // 合并区域：左上角跨几行几列；其他格子不画
  const { spans, covered } = useMemo(() => {
    const spans = new Map<string, { rs: number; cs: number }>();
    const covered = new Set<string>();
    for (const m of sh.merges) {
      const g = parseRange(m);
      if (!g) continue;
      spans.set(makeRef(g.r1, g.c1), { rs: g.r2 - g.r1 + 1, cs: g.c2 - g.c1 + 1 });
      for (let r = g.r1; r <= g.r2; r++) for (let c = g.c1; c <= g.c2; c++) if (r !== g.r1 || c !== g.c1) covered.add(makeRef(r, c));
    }
    return { spans, covered };
  }, [sh.merges]);
  const ranges = useMemo(() => sh.lockedRanges.map((l) => ({ g: parseRange(l.ref), reason: l.reason })), [sh.lockedRanges]);

  const rows = Math.min(2000, Math.max(sh.rows + (sh.canAdd ? 1 : 0), sel.r + 2, 10));
  const cols = Math.min(100, Math.max(sh.cols + (sh.canAdd ? 1 : 0), sel.c + 2, 5));
  const keyOf = (ref: string) => `${sh.idx}!${ref}`;
  const cellAt = (ref: string): XlsxCell | undefined => sh.cells[ref];
  const lockAt = (r: number, c: number): LockReason | 'cant-add' | undefined => {
    const ref = makeRef(r, c);
    const cell = cellAt(ref);
    if (cell?.lock) return cell.lock;
    if (covered.has(ref)) return 'merged';
    for (const x of ranges) if (x.g && r >= x.g.r1 && r <= x.g.r2 && c >= x.g.c1 && c <= x.g.c2) return x.reason;
    if (!cell && sh.protect) return 'protected';
    if (!cell && !sh.canAdd) return 'cant-add';
    return undefined;
  };
  const fmtAt = (ref: string, c: number) => cellAt(ref)?.fmt ?? (cellAt(ref) ? undefined : sh.colFmt?.[c]);
  const editText = (ref: string) => cells[keyOf(ref)]?.input ?? cellAt(ref)?.edit ?? '';

  const selRef = makeRef(sel.r, sel.c);
  const selLock = lockAt(sel.r, sel.c);
  const barText = buf ?? editText(selRef);
  const commit = () => {
    const b = bufRef.current;
    if (b === null) return;
    const old = cellAt(selRef)?.edit ?? '';
    onCell(sh.idx, selRef, old, b === old ? null : b);
    setBuf(null); setEditing(false);
  };
  // 保存前（Ctrl+S、点保存）先提交正在输入的格子
  flushRef.current = () => { if (editingRef.current) commit(); };
  useEffect(() => () => { flushRef.current = null; onTyping(false); }, []);
  useEffect(() => { onTyping(editing && buf !== null); }, [editing, buf]);
  const move = (dr: number, dc: number) => {
    setSel((s) => ({ r: Math.max(0, Math.min(1999, s.r + dr)), c: Math.max(0, Math.min(99, s.c + dc)) }));
    grid.current?.focus();
  };
  const cancel = () => { setBuf(null); setEditing(false); grid.current?.focus(); };
  // 马上把焦点交给编辑框（不等下一帧）：打字快时第二个键也要落进编辑框，不能又从格子开始、把第一个字顶掉
  const startTyping = (s: string) => {
    if (selLock) return;
    setBuf(s); setEditing(true);
    const el = bar.current;
    if (!el) return;
    el.value = s; el.focus(); el.setSelectionRange(s.length, s.length);
  };
  // 输入法开始组字（keydown 是 Process / 229）：立刻把焦点交给编辑框，让输入法在编辑框里组字
  const startComposing = () => {
    if (selLock || !bar.current) return;
    setBuf(''); setEditing(true);
    bar.current.value = '';
    bar.current.focus();
  };
  useEffect(() => { document.querySelector(`[data-cell="${selRef}"]`)?.scrollIntoView({ block: 'nearest', inline: 'nearest' }); }, [selRef]);

  const preview = (ref: string, c: number): { text: string; cls: string } => {
    const d = cells[keyOf(ref)];
    if (d) {
      const v = parseCellInput(d.input, fmtAt(ref, c), model.date1904);
      if ('error' in v) return { text: d.input, cls: 'bad' };
      if (v.t === 'f') return { text: `=${v.f}`, cls: 'formula' };
      if (v.t === 'empty') return { text: '', cls: '' };
      return { text: v.t === 'n' ? show(ssf, fmtAt(ref, c), v.v, model.date1904) : v.t === 'b' ? (v.v ? 'TRUE' : 'FALSE') : v.v, cls: v.t === 'n' ? 'num' : '' };
    }
    const cell = cellAt(ref);
    if (!cell) return { text: '', cls: '' };
    // 公式还没有算出的值（刚改过，或文件里本来就没存结果）：显示公式本身
    if (cell.f != null && (cell.v === undefined || cell.v === '')) return { text: `=${cell.f}`, cls: 'formula' };
    const num = typeof cell.v === 'number';
    return { text: show(ssf, cell.fmt, cell.v, model.date1904), cls: num ? 'num' : '' };
  };
  const badInput = buf !== null ? parseCellInput(buf, fmtAt(selRef, sel.c), model.date1904) : null;

  return (
    <div className="oe-sheet">
      <div className="oe-formula">
        <span className="oe-ref mono">{selRef}</span>
        <input ref={bar} className="mono" value={barText} readOnly={!!selLock} aria-label={`${t('oe.cell')} ${selRef}`}
          onChange={(e) => { setBuf(e.target.value); setEditing(true); }}
          onFocus={() => { if (!selLock && bufRef.current === null) setBuf(editText(selRef)); }}
          onBlur={() => { if (editingRef.current) commit(); else setBuf(null); }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === 'Enter') { e.preventDefault(); commit(); move(e.shiftKey ? -1 : 1, 0); }
            else if (e.key === 'Tab') { e.preventDefault(); commit(); move(0, e.shiftKey ? -1 : 1); }
            else if (e.key === 'Escape') { e.preventDefault(); cancel(); }
          }} />
      </div>
      {selLock && <div className="oe-note">{t(selLock === 'cant-add' ? 'oe.onlyExisting' : `oe.lock.${selLock}`)}</div>}
      {badInput && 'error' in badInput && <div className="oe-note warn">{t(badInput.error === 'newFunc' ? 'oe.newFunc' : badInput.error === 'bad-formula' ? 'oe.badFormula' : 'err.too-long')}</div>}
      <div className="oe-grid csv-view" ref={grid} tabIndex={0}
        onKeyDown={(e) => {
          if (e.target !== grid.current) return;
          const k = e.key;
          if (k === 'Process' || e.nativeEvent.isComposing || e.keyCode === 229) { startComposing(); return; }
          if (k === 'ArrowDown' || k === 'Enter') { e.preventDefault(); move(1, 0); }
          else if (k === 'ArrowUp') { e.preventDefault(); move(-1, 0); }
          else if (k === 'ArrowRight' || k === 'Tab') { e.preventDefault(); move(0, e.shiftKey && k === 'Tab' ? -1 : 1); }
          else if (k === 'ArrowLeft') { e.preventDefault(); move(0, -1); }
          else if (k === 'F2') { e.preventDefault(); startTyping(editText(selRef)); }
          else if ((k === 'Delete' || k === 'Backspace') && !selLock) {
            e.preventDefault();
            const old = cellAt(selRef)?.edit ?? '';
            onCell(sh.idx, selRef, old, old === '' ? null : '');
          } else if (k.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) { e.preventDefault(); startTyping(k); }
        }}>
        <table>
          <thead><tr><th className="ln" />{Array.from({ length: cols }, (_, c) => <th key={c} className={c === sel.c ? 'sel' : ''}>{colName(c)}</th>)}</tr></thead>
          <tbody>
            {Array.from({ length: rows }, (_, r) => (
              <tr key={r}>
                <td className={`ln${r === sel.r ? ' sel' : ''}`}>{r + 1}</td>
                {Array.from({ length: cols }, (_, c) => {
                  const ref = makeRef(r, c);
                  if (covered.has(ref)) return null;
                  const sp = spans.get(ref);
                  const p = preview(ref, c);
                  const lock = lockAt(r, c);
                  const changed = !!cells[keyOf(ref)];
                  return (
                    <td key={c} data-cell={ref} rowSpan={sp?.rs} colSpan={sp?.cs}
                      className={`${p.cls}${changed ? ' changed' : ''}${lock && lock !== 'cant-add' ? ' locked' : ''}${r === sel.r && c === sel.c ? ' sel' : ''}`}
                      onMouseDown={() => { if (editingRef.current) commit(); setSel({ r, c }); requestAnimationFrame(() => grid.current?.focus()); }}
                      onDoubleClick={() => startTyping(editText(ref))}>
                      {p.text}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {sh.truncated && <div className="oe-note">{t('oe.truncated')}</div>}
      {model.sheets.length > 1 && (
        <div className="sheet-tabs">
          {model.sheets.map((s, i) => (
            <button key={i} type="button" aria-pressed={i === sh.idx} disabled={!s.editable} className={s.hidden ? 'hidden-sheet' : ''}
              title={!s.editable ? t('oe.sheetLocked') : s.hidden ? t('oe.hidden') : undefined}
              onClick={() => { if (editingRef.current) commit(); onSheet(i); }}>{s.name}</button>
          ))}
        </div>
      )}
    </div>
  );
}

