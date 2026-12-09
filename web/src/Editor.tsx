// 文本文件编辑：Markdown、LaTeX、代码、CSV 等。草稿按“任务 + 路径”存在内存里，切换标签页不会丢。
import { useEffect, useRef, useState } from 'react';
import { ApiError, api } from './api.ts';
import { errorText, useT } from './i18n.ts';
import { Icon } from './ui.tsx';
import { DROP_DRAFT_EVENT, external } from './pluginDrafts.ts';

interface Draft { text: string; base: string; mtime?: number }
const drafts = new Map<string, Draft>();
const key = (taskId: string, path: string) => `${taskId}|${path}`;

// 编辑器插件（例如 Office 编辑）的草稿登记在 pluginDrafts.ts（不依赖界面组件，agaPlugins.ts 也用）
export { DROP_DRAFT_EVENT, dropExternalDrafts, externalUnsavedCount, setExternalUnsaved } from './pluginDrafts.ts';

/** 这个文件有没有没保存的修改（关标签页前用来提醒） */
export function hasUnsaved(taskId: string, path: string) {
  const d = drafts.get(key(taskId, path));
  return (!!d && d.text !== d.base) || external.has(key(taskId, path));
}
export function dropDraft(taskId: string, path: string) {
  const k = key(taskId, path);
  drafts.delete(k);
  if (external.delete(k)) window.dispatchEvent(new CustomEvent(DROP_DRAFT_EVENT, { detail: k }));
}

/** 文字多为自然语言的文件自动换行；代码不换行 */
const WRAP = new Set(['md', 'markdown', 'tex', 'txt', 'rst', 'org', 'adoc', 'bib']);

export function TextEditor({ taskId, path, content, mtime, onSaved, onDirty, onText }: {
  taskId: string;
  path: string;
  /** 磁盘上当前的内容和修改时间 */
  content: string;
  mtime?: number;
  onSaved: (text: string, mtime: number) => void;
  onDirty?: (dirty: boolean) => void;
  /** 草稿内容变了（给旁边的实时预览用） */
  onText?: (text: string) => void;
}) {
  const { t } = useT();
  const k = key(taskId, path);
  const [draft, setDraft] = useState<Draft>(() => drafts.get(k) ?? { text: content, base: content, mtime });
  const [saving, setSaving] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const ref = useRef<HTMLTextAreaElement>(null);
  const gutter = useRef<HTMLDivElement>(null);
  const dirty = draft.text !== draft.base;
  const ext = (/\.([^./]+)$/.exec(path)?.[1] ?? '').toLowerCase();
  const wrap = WRAP.has(ext);

  useEffect(() => { drafts.set(k, draft); onDirty?.(dirty); onText?.(draft.text); }, [draft]);
  // 标签页上的“未保存”圆点
  useEffect(() => { window.dispatchEvent(new Event('aga-draft')); }, [dirty]);
  // 磁盘上的文件变了（例如 agent 改了它）：没改过就跟着更新；改过就保留草稿，保存时会提示冲突
  useEffect(() => {
    setDraft((d) => (d.text === d.base ? { text: content, base: content, mtime } : d));
  }, [content, mtime]);

  const save = async (force = false) => {
    if (saving) return;
    setSaving(true); setErr(null);
    try {
      const r = await api.saveFile(taskId, path, draft.text, force ? undefined : draft.mtime);
      setDraft({ text: draft.text, base: draft.text, mtime: r.mtime });
      setConflict(false);
      onSaved(draft.text, r.mtime);
    } catch (e) {
      const code = e instanceof ApiError ? e.message : String(e);
      if (code === 'changed-on-disk') setConflict(true); else setErr(code);
    } finally { setSaving(false); }
  };
  const discard = () => { setDraft({ text: content, base: content, mtime }); setConflict(false); };

  const lines = draft.text.split('\n').length;
  return (
    <div className="editor">
      <div className="editor-bar">
        <span className={`editor-state${dirty ? ' dirty' : ''}`}>{saving ? t('edit.saving') : dirty ? t('edit.unsaved') : t('edit.saved')}</span>
        <span className="spacer" />
        {dirty && <button type="button" className="btn ghost sm" onClick={discard}>{t('edit.discard')}</button>}
        <button type="button" className="btn primary sm" disabled={!dirty || saving} onClick={() => save()}>
          <Icon name="check" size={13} />{t('edit.save')}<kbd>{/Mac|iPhone|iPad/.test(navigator.platform) ? '⌘S' : 'Ctrl S'}</kbd>
        </button>
      </div>
      {conflict && (
        <div className="editor-conflict">
          <Icon name="alert" size={14} /><span className="grow">{t('edit.conflict')}</span>
          <button type="button" className="btn sm" onClick={discard}>{t('edit.useDisk')}</button>
          <button type="button" className="btn sm danger" onClick={() => save(true)}>{t('edit.overwrite')}</button>
        </div>
      )}
      {err && <div className="err-box">{errorText(t, err)}</div>}
      <div className="editor-body">
        {!wrap && (
          <div className="editor-gutter" ref={gutter} aria-hidden="true">
            {Array.from({ length: lines }, (_, i) => <div key={i}>{i + 1}</div>)}
          </div>
        )}
        <textarea ref={ref} className={`editor-text${wrap ? ' wrap' : ''}`} value={draft.text} spellCheck={false}
          aria-label={t('edit.label', { file: path })}
          onScroll={(e) => { if (gutter.current) gutter.current.scrollTop = e.currentTarget.scrollTop; }}
          onChange={(e) => setDraft({ ...draft, text: e.target.value })}
          onKeyDown={(e) => {
            if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); if (dirty) save(); return; }
            // Tab 缩进（文件里用制表符的就插制表符）
            if (e.key === 'Tab' && !e.ctrlKey && !e.altKey) {
              e.preventDefault();
              const el = e.currentTarget;
              const ins = /^\t/m.test(draft.text) ? '\t' : '  ';
              const { selectionStart: a, selectionEnd: b } = el;
              const next = draft.text.slice(0, a) + ins + draft.text.slice(b);
              setDraft({ ...draft, text: next });
              requestAnimationFrame(() => { el.selectionStart = el.selectionEnd = a + ins.length; });
            }
          }} />
      </div>
    </div>
  );
}
