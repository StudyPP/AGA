// Office 编辑插件的入口（单独的 chunk，只由 agaPlugins.ts 的 import() 引用）：
// 读服务端给的可编辑模型，按格式交给 DocEditor / SlidesEditor / SheetEditor；公共的编辑栏只有一个主按钮“保存”。
import { useEffect, useRef, useState, type KeyboardEvent as RKeyboardEvent } from 'react';
import type { CellEdit, OfficeApp, OfficeModelResponse, OfficeSaveResult, TextPara, XlsxModel } from '../../../../shared/officeEdit.ts';
import type { FileEditorProps } from '../../agaPlugins.ts';
import { ApiError, api } from '../../api.ts';
import { errorText, useT } from '../../i18n.ts';
import { Icon, plural } from '../../ui.tsx';
import { DocEditor } from './DocEditor.tsx';
import { SheetEditor } from './SheetEditor.tsx';
import { SlidesEditor } from './SlidesEditor.tsx';
import { draftCount, draftEdits, emptyDraft, getDraft, putDraft, type OfficeDraft } from './drafts.ts';
import { cellCtx, keepCell, keepPara, paraCtx, parasOf } from './rebase.ts';
import './office.css';

const APP_NAME: Record<OfficeApp, string> = { word: 'Word', excel: 'Excel', powerpoint: 'PowerPoint', libreoffice: 'LibreOffice', office: 'Office' };

export default function OfficeEditor({ task, path, onSaved, onExit }: FileEditorProps) {
  const { t } = useT();
  const [resp, setResp] = useState<OfficeModelResponse | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [draft, setDraftState] = useState<OfficeDraft>(() => getDraft(task.id, path) ?? emptyDraft(''));
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [changed, setChanged] = useState(false);
  const [lockApp, setLockApp] = useState<OfficeApp | null>(null);
  const [notKept, setNotKept] = useState(0);
  const [last, setLast] = useState<{ save: OfficeSaveResult; undone?: boolean } | null>(null);
  const [sheet, setSheet] = useState(0);
  // Excel：格子正在输入、还没按 Enter（也算没保存）；保存前先把它提交进草稿
  const [typing, setTyping] = useState(false);
  const flushRef = useRef<(() => void) | null>(null);
  const respRef = useRef(resp);
  respRef.current = resp;
  // 草稿的最新值（同步更新：保存前提交正在输入的格子，紧接着就要读）
  const draftRef = useRef(draft);

  const setDraft = (d: OfficeDraft) => { draftRef.current = d; setDraftState(d); putDraft(task.id, path, d); };
  const setDraftLocal = (d: OfficeDraft) => { draftRef.current = d; setDraftState(d); };
  const n = draftCount(draft);

  /** 取模型；草稿基于别的版本时尽量把修改重新套上（段落文字 / 格子内容仍等于修改前的才保留） */
  const load = async (idx = sheet, rebase = false) => {
    const r = await api.officeModel(task.id, path, idx);
    setResp(r); setLoadErr(null); setSheet(r.model.kind === 'xlsx' ? r.model.sheet.idx : 0);
    setLockApp(r.openIn ?? null);
    const d = getDraft(task.id, path) ?? emptyDraft(r.base.sha256);
    if (d.base === r.base.sha256 || !draftCount(d)) { setDraft({ ...d, base: r.base.sha256 }); setChanged(false); return r; }
    if (!rebase) { setDraftLocal(d); setChanged(true); return r; }
    // 重新套上：段落按 id、格子按位置找；原文一样、周围也一样才保留（agent 插了一段 / 一行时位置会错开）
    const paras = parasOf(r.model);
    const next = emptyDraft(r.base.sha256);
    let lost = 0;
    for (const [id, texts] of Object.entries(d.paras)) {
      if (keepPara(d, id, r.model, paras)) { next.paras[id] = texts; next.olds[id] = d.olds[id]; next.ctx[id] = d.ctx[id]; } else lost++;
    }
    // 格子：按工作表取一次现在的内容
    const bySheet = new Map<number, CellEdit[]>();
    for (const c of Object.values(d.cells)) bySheet.set(c.sheet, [...(bySheet.get(c.sheet) ?? []), c]);
    for (const [si, list] of bySheet) {
      let m: XlsxModel | null = r.model.kind === 'xlsx' && r.model.sheet.idx === si ? r.model : null;
      if (!m) { try { const x = await api.officeModel(task.id, path, si); m = x.base.sha256 === r.base.sha256 && x.model.kind === 'xlsx' ? x.model : null; } catch { m = null; } }
      for (const c of list) {
        const k = `${si}!${c.ref}`;
        if (m && m.sheet.idx === si && keepCell(d, c, m.sheet)) { next.cells[k] = c; next.ctx[k] = d.ctx[k]; } else lost++;
      }
    }
    setDraft(next); setChanged(false); setNotKept(lost);
    return r;
  };

  useEffect(() => {
    load(0).catch((e) => setLoadErr(e instanceof ApiError ? e.message : String(e)));
  }, [task.id, path]);

  // 回到窗口时看看文件有没有被别处改过（agent、Word）：只比较修改时间和大小，不替换正在改的内容
  useEffect(() => {
    const onFocus = () => {
      const r = respRef.current;
      if (!r) return;
      api.file(task.id, path).then((f) => {
        if (f.mtime !== r.base.mtime || f.size !== r.base.size) {
          if (draftCount(getDraft(task.id, path) ?? emptyDraft(''))) setChanged(true);
          else load(sheet).catch(() => {});
        }
      }).catch(() => {});
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [task.id, path, sheet]);

  const save = async (ignoreLock = false) => {
    // 正在输入的格子先提交（Ctrl+S 时还没按 Enter）
    flushRef.current?.();
    const d = draftRef.current;
    if (!resp || saving || !draftCount(d) || changed) return;
    setSaving(true); setErr(null);
    try {
      const r = await api.officeSave(task.id, { path, base: d.base, edits: draftEdits(d), ...(ignoreLock ? { ignoreLock: true } : {}) });
      setLast({ save: r }); setLockApp(null); setNotKept(0);
      putDraft(task.id, path, null);
      setDraftLocal(emptyDraft(r.sha256));
      onSaved({ mtime: r.mtime, size: r.size });
      await load(sheet);
    } catch (e) {
      const code = e instanceof ApiError ? e.message : String(e);
      if (code === 'changed-on-disk' || code === 'edit-mismatch') setChanged(true);
      else if (code === 'open-in-office') setLockApp(((e as ApiError).body?.app as OfficeApp) ?? 'office');
      else setErr(code);
    } finally { setSaving(false); }
  };

  const undo = async () => {
    if (!last || saving) return;
    setSaving(true); setErr(null);
    try {
      const r = await api.officeUndo(task.id, path, last.save.backup, last.save.sha256);
      setLast({ ...last, undone: true });
      onSaved({ mtime: r.mtime, size: r.size });
      await load(sheet);
    } catch (e) { setErr(e instanceof ApiError ? e.message : String(e)); } finally { setSaving(false); }
  };

  const discard = () => {
    if (n && !confirm(t('oe.discardConfirm'))) return;
    setDraft(emptyDraft(resp?.base.sha256 ?? ''));
    setChanged(false); setNotKept(0);
  };

  // Ctrl/⌘+S 保存：只在焦点在编辑器里时（聊天框、终端里按不会写文件）
  const onKeyDown = (e: RKeyboardEvent) => {
    if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 's') { e.preventDefault(); void save(); }
  };

  const onParas = (patch: Record<string, string[] | null>) => {
    const paras = resp ? parasOf(resp.model) : new Map<string, TextPara>();
    const cur = draftRef.current;
    const next: OfficeDraft = { ...cur, paras: { ...cur.paras }, olds: { ...cur.olds }, ctx: { ...cur.ctx } };
    for (const [id, texts] of Object.entries(patch)) {
      if (texts === null) { delete next.paras[id]; delete next.olds[id]; delete next.ctx[id]; } else {
        next.paras[id] = texts; next.olds[id] = paras.get(id)?.text ?? '';
        if (resp && !(id in cur.ctx)) next.ctx[id] = paraCtx(resp.model, id);
      }
    }
    setDraft(next);
    if (last) setLast(null);
    setErr(null);
  };
  const onCell = (si: number, ref: string, old: string, input: string | null) => {
    const cur = draftRef.current;
    const k = `${si}!${ref}`;
    const next: OfficeDraft = { ...cur, cells: { ...cur.cells }, ctx: { ...cur.ctx } };
    if (input === null) { delete next.cells[k]; delete next.ctx[k]; } else {
      next.cells[k] = { sheet: si, ref, old, input };
      if (resp?.model.kind === 'xlsx' && resp.model.sheet.idx === si && !(k in cur.ctx)) next.ctx[k] = cellCtx(resp.model.sheet, ref);
    }
    setDraft(next);
    if (last) setLast(null);
    setErr(null);
  };

  if (loadErr) return <div className="pane-msg">{errorText(t, loadErr)}</div>;
  if (!resp) return <div className="pane-msg muted"><span className="spinner" /> {t('oe.loading')}</div>;
  const m = resp.model;
  // 整个文件不能在这里改（签名、保护、开着修订）：说明原因，回到预览
  if (m.readOnly) {
    return (
      <div className="pane-msg oe-readonly">
        <span>{t(`oe.ro.${m.readOnly}`)}</span>
        <button type="button" className="btn sm" onClick={onExit}>{t('oe.back')}</button>
      </div>
    );
  }
  const mac = /Mac|iPhone|iPad/.test(navigator.platform);
  const dirty = n > 0 || typing;
  return (
    <div className="oe editor" onKeyDown={onKeyDown}>
      <div className="editor-bar">
        <span className={`editor-state${dirty ? ' dirty' : ''}`}>
          {saving ? t('edit.saving') : n ? `${t('edit.unsaved')} · ${plural(t('oe.changes', { n }), n)}` : typing ? t('edit.unsaved') : last && !last.undone ? t('oe.saved') : last?.undone ? t('oe.undone') : t('oe.noChanges')}
        </span>
        {!dirty && last && !last.undone && !saving && <button type="button" className="btn ghost sm" onClick={undo}><Icon name="undo" size={13} />{t('oe.undo')}</button>}
        <span className="spacer" />
        {n > 0 && <button type="button" className="btn ghost sm" onClick={discard}>{t('oe.discard')}</button>}
        <button type="button" className="btn primary sm" disabled={!dirty || saving || changed} onClick={() => save()}>
          <Icon name="check" size={13} />{t('edit.save')}<kbd>{mac ? '⌘S' : 'Ctrl S'}</kbd>
        </button>
      </div>
      {lockApp && (
        <div className="editor-conflict">
          <Icon name="alert" size={14} /><span className="grow">{t('oe.openIn', { app: APP_NAME[lockApp] })}</span>
          {n > 0 && <button type="button" className="btn sm" onClick={() => save(true)}>{t('oe.saveAnyway')}</button>}
        </div>
      )}
      {changed && (
        <div className="editor-conflict">
          <Icon name="alert" size={14} /><span className="grow">{t('oe.changed')}</span>
          <button type="button" className="btn sm" onClick={() => load(sheet, true).catch((e) => setErr(String(e?.message ?? e)))}>{t('oe.reload')}</button>
        </div>
      )}
      {notKept > 0 && <div className="oe-note warn">{plural(t('oe.notKept', { n: notKept }), notKept)}</div>}
      {last?.save.warnings.includes('recalc') && !last.undone && <div className="oe-note">{t('oe.recalc')}</div>}
      {err && <div className="err-box">{errorText(t, err)}</div>}
      <div className="oe-body">
        {m.kind === 'docx' && <DocEditor model={m} draft={draft.paras} onChange={onParas} />}
        {m.kind === 'pptx' && <SlidesEditor model={m} draft={draft.paras} onChange={onParas} />}
        {m.kind === 'xlsx' && (
          <SheetEditor model={m} cells={draft.cells} onCell={onCell} onTyping={setTyping} flushRef={flushRef}
            onSheet={(i) => { load(i).catch((e) => setErr(e instanceof ApiError ? e.message : String(e))); }} />
        )}
      </div>
    </div>
  );
}
