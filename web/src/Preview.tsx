// 文件预览：PDF（pdf.js，可选中文字批注）、Office（Word / PowerPoint 转成 PDF；没装 Office 时 Word 用 docx-preview）、表格（SheetJS）。
// 批注：选中文字 → “批注” → 写意见；批注随下一条消息交给 agent 修改（与 Codex 的行内评论类似）。
import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import * as pdfjs from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import 'pdfjs-dist/web/pdf_viewer.css';
import type { Annotation, Task } from '../../shared/types.ts';
import { api, ApiError } from './api.ts';
import { errorText, useT } from './i18n.ts';
import { Icon } from './ui.tsx';
import { onPosixHost } from './hostPlatform.ts';

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

type Rect = { x: number; y: number; w: number; h: number };
interface Draft { quote: string; page?: number; line?: number; rects?: Rect[]; range: Range }

// ---------- 选中文字 → 批注 ----------

/** 在容器里选中文字时，在选区旁边显示“批注”按钮；点开后写意见 */
function useSelectionDraft(container: RefObject<HTMLElement>, extra: (range: Range) => Partial<Draft> | null) {
  const [draft, setDraft] = useState<Draft | null>(null);
  useEffect(() => {
    const el = container.current;
    if (!el) return;
    const onUp = () => {
      // 等浏览器更新选区
      window.setTimeout(() => {
        const sel = window.getSelection();
        if (!sel || sel.isCollapsed || !sel.rangeCount) return;
        const range = sel.getRangeAt(0);
        if (!el.contains(range.commonAncestorContainer)) return;
        const quote = sel.toString().replace(/\s+/g, ' ').trim();
        if (!quote) return;
        const more = extra(range);
        if (!more) return;
        setDraft({ quote: quote.slice(0, 1000), range: range.cloneRange(), ...more });
      }, 0);
    };
    el.addEventListener('mouseup', onUp);
    return () => el.removeEventListener('mouseup', onUp);
  }, [container, extra]);
  return [draft, setDraft] as const;
}

/** 把选区的每个矩形按行合并（同一行的多个片段连成一段） */
function lineRects(range: Range): DOMRect[] {
  const out: DOMRect[] = [];
  for (const r of [...range.getClientRects()].filter((x) => x.width > 1 && x.height > 1)) {
    const last = out[out.length - 1];
    if (last && Math.abs(last.top - r.top) < r.height / 2) {
      const left = Math.min(last.left, r.left); const right = Math.max(last.right, r.right);
      const top = Math.min(last.top, r.top); const bottom = Math.max(last.bottom, r.bottom);
      out[out.length - 1] = new DOMRect(left, top, right - left, bottom - top);
    } else out.push(r);
  }
  return out.slice(0, 30);
}

/**
 * 仿 Codex 的行内批注：选中的文字用虚线框标出、末尾一个蓝点，正下方一个圆角输入框。
 * 输入框获得焦点后浏览器的选区高亮会消失，所以自己画框；滚动时跟着文字走。
 */
function DraftBox({ draft, onSave, onCancel }: { draft: Draft; onSave: (comment: string) => Promise<void>; onCancel: () => void }) {
  const { t } = useT();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [rects, setRects] = useState<DOMRect[]>(() => lineRects(draft.range));
  const box = useRef<HTMLFormElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { setText(''); setRects(lineRects(draft.range)); input.current?.focus(); }, [draft]);
  useEffect(() => {
    const update = () => setRects(lineRects(draft.range));
    window.addEventListener('scroll', update, true);
    window.addEventListener('resize', update);
    // 点到别处：没写东西就关掉
    const onDown = (e: MouseEvent) => { if (!box.current?.contains(e.target as Node) && !text.trim()) onCancel(); };
    document.addEventListener('mousedown', onDown, true);
    return () => { window.removeEventListener('scroll', update, true); window.removeEventListener('resize', update); document.removeEventListener('mousedown', onDown, true); };
  }, [draft, text]);
  // 输入框随内容长高
  useEffect(() => { const el = input.current; if (el) { el.style.height = 'auto'; el.style.height = `${Math.min(el.scrollHeight, 140)}px`; } }, [text]);

  if (!rects.length) return null;
  const first = rects[0]; const last = rects[rects.length - 1];
  const W = 360;
  const left = Math.max(8, Math.min(first.left, window.innerWidth - W - 12));
  const below = last.bottom + 10;
  const top = below + 60 > window.innerHeight ? Math.max(8, first.top - 62) : below;
  const submit = async () => { if (!text.trim() || busy) return; setBusy(true); await onSave(text.trim()); setBusy(false); };
  return (
    <>
      {rects.map((r, i) => (
        <div key={i} className="annot-mark" style={{ left: r.left - 3, top: r.top - 2, width: r.width + 6, height: r.height + 4 }} />
      ))}
      <span className="annot-dot" style={{ left: last.right - 2, top: last.top + last.height / 2 - 11 }} />
      <form ref={box} className="annot-compose" style={{ left, top, width: W }} onSubmit={(e) => { e.preventDefault(); submit(); }}>
        <textarea ref={input} rows={1} value={text} onChange={(e) => setText(e.target.value)} placeholder={t('annot.placeholder')}
          aria-label={t('annot.placeholder')}
          onKeyDown={(e) => {
            if (e.key === 'Escape') { e.preventDefault(); onCancel(); }
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); submit(); }
          }} />
        <button type="submit" className="annot-send" disabled={!text.trim() || busy} aria-label={t('annot.save')} title={t('annot.save')}>
          <Icon name="check" size={15} />
        </button>
      </form>
    </>
  );
}

/** 这个文件的批注列表（面板底部）：待发送的可以删除，已发送的显示状态 */
export function AnnotationList({ task, path, onJump }: { task: Task; path: string; onJump?: (a: Annotation) => void }) {
  const { t } = useT();
  const [open, setOpen] = useState(true);
  const list = (task.annotations ?? []).filter((a) => a.path === path);
  if (!list.length) return null;
  const pending = list.filter((a) => !a.sentIn).length;
  return (
    <div className="annot-list">
      <button type="button" className="annot-list-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon name="edit" size={13} />
        <span className="grow">{t('annot.count', { n: list.length })}{pending ? ` · ${t('annot.pending', { n: pending })}` : ''}</span>
        <Icon name={open ? 'chevronDown' : 'chevronRight'} size={12} />
      </button>
      {open && (
        <ol>
          {list.map((a, i) => (
            <li key={a.id} className={a.sentIn ? 'sent' : ''}>
              <button type="button" className="annot-item" onClick={() => onJump?.(a)}>
                <span className="annot-n">{i + 1}</span>
                <span className="grow col">
                  <span className="small muted">{a.page ? t('annot.page', { n: a.page }) : a.line ? t('annot.line', { n: a.line }) : ''}{a.quote ? ` “${a.quote.slice(0, 60)}${a.quote.length > 60 ? '…' : ''}”` : ''}</span>
                  <span>{a.comment}</span>
                </span>
                {a.sentIn && <span className="small muted">{t('annot.sent')}</span>}
              </button>
              {!a.sentIn && (
                <button type="button" className="icon-btn sm" aria-label={t('annot.delete')} title={t('annot.delete')}
                  onClick={() => api.deleteAnnotation(task.id, a.id).catch(() => {})}><Icon name="x" size={12} /></button>
              )}
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

/** 给 HTML 内容（Markdown、Word、表格、代码）加上“选中文字批注” */
export function Annotatable({ task, path, children, className, lineOf }: {
  task: Task; path: string; children: ReactNode; className?: string;
  /** 代码视图：从选区算出行号 */
  lineOf?: (range: Range) => number | undefined;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const extra = useMemo(() => (range: Range) => ({ line: lineOf?.(range) }), [lineOf]);
  const [draft, setDraft] = useSelectionDraft(ref, extra);
  return (
    <div ref={ref} className={className}>
      {children}
      {draft && (
        <DraftBox draft={draft} onCancel={() => setDraft(null)} onSave={async (comment) => {
          await api.addAnnotation(task.id, { path, quote: draft.quote, line: draft.line, comment }).catch(() => {});
          window.getSelection()?.removeAllRanges();
          setDraft(null);
        }} />
      )}
    </div>
  );
}

// ---------- PDF ----------

export function PdfView({ task, path, url }: { task: Task; path: string; url: string }) {
  const { t } = useT();
  const [doc, setDoc] = useState<pdfjs.PDFDocumentProxy | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [zoom, setZoom] = useState<number | 'fit'>('fit');
  const [base, setBase] = useState<{ w: number; h: number } | null>(null);
  const [width, setWidth] = useState(0);
  const [current, setCurrent] = useState(1);
  const scroller = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setDoc(null); setErr(null);
    const loading = pdfjs.getDocument({ url, isEvalSupported: false });
    let alive = true;
    loading.promise.then(async (d) => {
      if (!alive) return;
      const p1 = await d.getPage(1);
      const v = p1.getViewport({ scale: 1 });
      setBase({ w: v.width, h: v.height });
      setDoc(d);
    }).catch(async (e) => {
      if (!alive) return;
      // Office 转换失败时服务端返回 JSON 错误
      try { const r = await fetch(url); const j = await r.json(); setErr(j.error ?? String(e)); } catch { setErr(String(e?.message ?? e)); }
    });
    return () => { alive = false; loading.destroy(); };
  }, [url]);

  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, [doc]);

  const scale = zoom === 'fit' ? (base && width ? Math.max(0.3, (width - 40) / base.w) : 1) : zoom;
  const setScale = (s: number) => setZoom(Math.min(4, Math.max(0.3, Math.round(s * 100) / 100)));

  const extra = useMemo(() => (range: Range) => {
    const pageEl = (range.startContainer.parentElement ?? null)?.closest('[data-page]') as HTMLElement | null;
    if (!pageEl) return null;
    const pr = pageEl.getBoundingClientRect();
    const rects = [...range.getClientRects()].filter((r) => r.width > 1 && r.height > 1).slice(0, 40)
      .map((r) => ({ x: (r.left - pr.left) / pr.width, y: (r.top - pr.top) / pr.height, w: r.width / pr.width, h: r.height / pr.height }));
    return { page: Number(pageEl.dataset.page), rects };
  }, []);
  const [draft, setDraft] = useSelectionDraft(scroller, extra);
  const annots = (task.annotations ?? []).filter((a) => a.path === path);

  const jump = (a: Annotation) => {
    const el = scroller.current?.querySelector(`[data-page="${a.page}"]`) as HTMLElement | null;
    if (el && scroller.current) scroller.current.scrollTo({ top: el.offsetTop + (a.rects?.[0]?.y ?? 0) * el.offsetHeight - 80, behavior: 'smooth' });
  };

  if (err) return <div className="pane-msg">{errorText(t, err)}</div>;
  return (
    <div className="pdf-wrap">
      <div className="pdf-bar">
        <span className="small muted">{doc ? t('annot.pageOf', { n: current, total: doc.numPages }) : '…'}</span>
        <span className="spacer" />
        <button type="button" className="icon-btn sm" aria-label="−" onClick={() => setScale(scale / 1.15)}>−</button>
        <span className="small pdf-zoom">{Math.round(scale * 100)}%</span>
        <button type="button" className="icon-btn sm" aria-label="+" onClick={() => setScale(scale * 1.15)}>+</button>
        <button type="button" className={`icon-btn sm${zoom === 'fit' ? ' on' : ''}`} title={t('annot.fitWidth')} aria-label={t('annot.fitWidth')} onClick={() => setZoom('fit')}>
          <Icon name="zoomFit" size={13} />
        </button>
      </div>
      <div ref={scroller} className="pdf-scroll"
        onScroll={(e) => {
          const el = e.currentTarget;
          const pages = [...el.querySelectorAll('[data-page]')] as HTMLElement[];
          const mid = el.scrollTop + el.clientHeight / 3;
          const hit = pages.find((p) => p.offsetTop + p.offsetHeight > mid);
          if (hit) setCurrent(Number(hit.dataset.page));
        }}>
        {!doc && <div className="pane-msg muted">{t('annot.loading')}</div>}
        {doc && base && Array.from({ length: doc.numPages }, (_, i) => (
          <PdfPage key={i} doc={doc} n={i + 1} scale={scale} base={base} root={scroller}
            annots={annots.filter((a) => a.page === i + 1)} allAnnots={annots} />
        ))}
      </div>
      <AnnotationList task={task} path={path} onJump={jump} />
      {draft && (
        <DraftBox draft={draft} onCancel={() => setDraft(null)} onSave={async (comment) => {
          await api.addAnnotation(task.id, { path, quote: draft.quote, page: draft.page, rects: draft.rects, comment })
            .catch((e) => alert(errorText(t, e instanceof ApiError ? e.message : String(e))));
          window.getSelection()?.removeAllRanges();
          setDraft(null);
        }} />
      )}
    </div>
  );
}

function PdfPage({ doc, n, scale, base, root, annots, allAnnots }: {
  doc: pdfjs.PDFDocumentProxy; n: number; scale: number; base: { w: number; h: number };
  root: RefObject<HTMLDivElement>; annots: Annotation[]; allAnnots: Annotation[];
}) {
  const ref = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const textRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: base.w, h: base.h });
  const [visible, setVisible] = useState(n <= 2);

  // 只渲染看得到（或快看到）的页
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const io = new IntersectionObserver(([e]) => { if (e.isIntersecting) setVisible(true); }, { root: root.current, rootMargin: '600px 0px' });
    io.observe(el);
    return () => io.disconnect();
  }, [root]);

  useEffect(() => {
    if (!visible) return;
    let cancelled = false;
    let task: pdfjs.RenderTask | null = null;
    let textLayer: pdfjs.TextLayer | null = null;
    (async () => {
      const page = await doc.getPage(n);
      if (cancelled) return;
      const vp = page.getViewport({ scale });
      setSize({ w: vp.width / scale, h: vp.height / scale });
      const c = canvas.current!;
      const dpr = window.devicePixelRatio || 1;
      c.width = Math.floor(vp.width * dpr);
      c.height = Math.floor(vp.height * dpr);
      c.style.width = `${Math.floor(vp.width)}px`;
      c.style.height = `${Math.floor(vp.height)}px`;
      task = page.render({ canvasContext: c.getContext('2d')!, viewport: vp, transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined });
      await task.promise.catch(() => {});
      if (cancelled || !textRef.current) return;
      textRef.current.replaceChildren();
      textLayer = new pdfjs.TextLayer({ textContentSource: page.streamTextContent(), container: textRef.current, viewport: vp });
      await textLayer.render().catch(() => {});
    })();
    return () => { cancelled = true; task?.cancel(); textLayer?.cancel(); };
  }, [visible, scale, doc, n]);

  const w = Math.floor(size.w * scale);
  const h = Math.floor(size.h * scale);
  return (
    <div ref={ref} className="pdf-page" data-page={n} style={{ width: w, height: h, ['--scale-factor' as any]: scale }}>
      <canvas ref={canvas} />
      <div ref={textRef} className="textLayer" />
      {annots.map((a) => {
        const idx = allAnnots.indexOf(a) + 1;
        return (
          <div key={a.id} className={`pdf-annot${a.sentIn ? ' sent' : ''}`} title={a.comment}>
            {(a.rects ?? []).map((r, i) => (
              <span key={i} className="pdf-hl" style={{ left: `${r.x * 100}%`, top: `${r.y * 100}%`, width: `${r.w * 100}%`, height: `${r.h * 100}%` }} />
            ))}
            {a.rects?.[0] && <span className="pdf-annot-n" style={{ left: `${Math.min(97, (a.rects[0].x + a.rects[0].w) * 100)}%`, top: `${a.rects[0].y * 100}%` }}>{idx}</span>}
          </div>
        );
      })}
    </div>
  );
}

// ---------- Office ----------

export function OfficeView({ task, path }: { task: Task; path: string }) {
  const { t } = useT();
  const ext = (/\.([^.]+)$/.exec(path)?.[1] ?? '').toLowerCase();
  const [fallback, setFallback] = useState(false);
  const [state, setState] = useState<'converting' | 'ready' | 'error'>('converting');
  const [err, setErr] = useState<string | null>(null);
  const url = `/api/tasks/${task.id}/office?path=${encodeURIComponent(path)}`;

  // 先让服务端转换（可能要几秒），转好了再交给 PDF 阅读器
  useEffect(() => {
    let alive = true;
    setState('converting'); setFallback(false);
    fetch(url).then(async (r) => {
      if (!alive) return;
      if (r.ok) { setState('ready'); return; }
      const j = await r.json().catch(() => ({}));
      // 没装 Office（原生 Linux 上是没装 LibreOffice）：docx 改用 docx-preview
      if ((j.error === 'no-office' || j.error === 'no-libreoffice') && (ext === 'docx')) setFallback(true);
      else { setErr(j.error ?? `HTTP ${r.status}`); setState('error'); }
    }).catch((e) => { if (alive) { setErr(String(e)); setState('error'); } });
    return () => { alive = false; };
  }, [url]);

  if (fallback) return <DocxView task={task} path={path} />;
  if (state === 'error') return <div className="pane-msg">{err === 'no-office' ? t('office.noOffice') : err === 'no-libreoffice' ? t('office.noLibreOffice') : errorText(t, err ?? '')}</div>;
  if (state === 'converting') return <div className="pane-msg muted"><span className="spinner" /> {t('office.converting', { app: onPosixHost() ? 'LibreOffice' : /^(pptx?|odp)$/.test(ext) ? 'PowerPoint' : 'Word' })}</div>;
  return <PdfView task={task} path={path} url={url} />;
}

/** 没装 Office 时的 Word 预览 */
function DocxView({ task, path }: { task: Task; path: string }) {
  const { t } = useT();
  const ref = useRef<HTMLDivElement>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const [{ renderAsync }, buf] = await Promise.all([import('docx-preview'), fetch(api.rawUrl(task.id, path)).then((r) => r.arrayBuffer())]);
        if (alive && ref.current) await renderAsync(buf, ref.current, undefined, { inWrapper: true, ignoreLastRenderedPageBreak: true });
      } catch (e) { if (alive) setErr(String(e)); }
    })();
    return () => { alive = false; };
  }, [task.id, path]);
  if (err) return <div className="pane-msg">{t(onPosixHost() ? 'office.noLibreOffice' : 'office.noOffice')}</div>;
  return (
    <div className="docx-wrap">
      <Annotatable task={task} path={path} className="docx-scroll"><div ref={ref} /></Annotatable>
      <AnnotationList task={task} path={path} />
    </div>
  );
}

// ---------- 表格 ----------

export function SheetView({ task, path }: { task: Task; path: string }) {
  const { t } = useT();
  const [book, setBook] = useState<{ names: string[]; sheets: Record<string, string[][]> } | null>(null);
  const [active, setActive] = useState(0);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const [XLSX, buf] = await Promise.all([import('xlsx'), fetch(api.rawUrl(task.id, path)).then((r) => r.arrayBuffer())]);
        const wb = XLSX.read(buf, { type: 'array', cellDates: true, sheetRows: 2001 });
        const sheets: Record<string, string[][]> = {};
        for (const name of wb.SheetNames) {
          sheets[name] = (XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, raw: false, defval: '' }) as string[][]).map((r) => r.slice(0, 100));
        }
        if (alive) { setBook({ names: wb.SheetNames, sheets }); setActive(0); }
      } catch (e) { if (alive) setErr(String(e)); }
    })();
    return () => { alive = false; };
  }, [task.id, path]);
  if (err) return <div className="pane-msg">{errorText(t, err)}</div>;
  if (!book) return <div className="pane-msg muted">…</div>;
  const rows = book.sheets[book.names[active]] ?? [];
  const cols = Math.max(0, ...rows.map((r) => r.length));
  const colName = (i: number) => { let s = ''; i++; while (i > 0) { const m = (i - 1) % 26; s = String.fromCharCode(65 + m) + s; i = Math.floor((i - 1) / 26); } return s; };
  return (
    <div className="sheet-wrap">
      <Annotatable task={task} path={path} className="csv-view sheet-view">
        <table>
          <thead><tr><th className="ln" />{Array.from({ length: cols }, (_, i) => <th key={i}>{colName(i)}</th>)}</tr></thead>
          <tbody>{rows.map((r, i) => <tr key={i}><td className="ln">{i + 1}</td>{Array.from({ length: cols }, (_, j) => <td key={j}>{r[j] ?? ''}</td>)}</tr>)}</tbody>
        </table>
      </Annotatable>
      {book.names.length > 1 && (
        <div className="sheet-tabs">
          {book.names.map((n, i) => <button key={n} type="button" aria-pressed={i === active} onClick={() => setActive(i)}>{n}</button>)}
        </div>
      )}
      <AnnotationList task={task} path={path} />
    </div>
  );
}
