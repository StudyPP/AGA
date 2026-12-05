import DOMPurify from 'dompurify';
import { Marked } from 'marked';
import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { AgentId } from '../../shared/types.ts';
import { AGENT_NAMES, AGENT_SHORT } from '../../shared/types.ts';
import { useT } from './i18n.ts';

export const agentName = (a: AgentId) => AGENT_NAMES[a];

/** 桌面应用里由 preload 注入；浏览器里为 undefined */
export const desktop: undefined | {
  desktop: true;
  /** 'win32' | 'darwin'（旧版本的桌面外壳没有） */
  platform?: string;
  pickFolder: (start?: string) => Promise<string | null>;
  setTheme: (t: 'dark' | 'light') => void;
  openPath: (p: string) => Promise<string>;
  /** 旧版本的桌面外壳没有 */
  showInFolder?: (p: string) => Promise<void>;
  onFullscreen?: (cb: (on: boolean) => void) => void;
  setZoom?: (factor: number) => void;
  onZoom?: (cb: (dir: number) => void) => void;
} = (window as any).aga;

// ---------- agent 图标：取自本机安装的软件，取不到时显示文字徽标 ----------

const iconFailed = new Set<AgentId>();

export function AgentIcon({ agent, size = 20 }: { agent: AgentId; size?: number }) {
  const [failed, setFailed] = useState(iconFailed.has(agent));
  if (failed) {
    return (
      <span className={`badge ${agent}`} style={{ width: size, height: size, fontSize: Math.max(8, size * 0.42) }} aria-hidden="true">
        {AGENT_SHORT[agent]}
      </span>
    );
  }
  return (
    <span className={`agent-icon ${agent}`} aria-hidden="true"
      // Codex 的图标是白色线条，垫一块黑底并留一点边（百分比内边距是按父元素宽度算的，所以用像素）
      style={{ width: size, height: size, padding: agent === 'cx' ? Math.round(size * 0.16) : 0 }}>
      <img src={`/api/agents/${agent}/icon`} alt="" draggable={false}
        onError={() => { iconFailed.add(agent); setFailed(true); }} />
    </span>
  );
}

// ---------- 线条图标 ----------

const paths: Record<string, string> = {
  plus: 'M12 5v14M5 12h14',
  paperclip: 'M21 11.5l-8.6 8.6a5.5 5.5 0 0 1-7.8-7.8l8.9-8.9a3.7 3.7 0 0 1 5.2 5.2l-8.9 8.9a1.8 1.8 0 0 1-2.6-2.6l8.2-8.2',
  image: 'M4 4h16v16H4zM4 16l5-5 4 4 2-2 5 5M15.5 9.5a1.5 1.5 0 1 0 0-.01',
  at: 'M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0zM16 12v1.5a2.5 2.5 0 0 0 5 0V12a9 9 0 1 0-3.5 7.1',
  eye: 'M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12zM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z',
  code: 'M9 7l-5 5 5 5M15 7l5 5-5 5',
  collapseAll: 'M12 3v6M9 6l3 3 3-3M12 21v-6M9 18l3-3 3 3M4 12h16',
  expandAll: 'M12 9V3M9 6l3-3 3 3M12 15v6M9 18l3 3 3-3M4 12h16',
  list: 'M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01',
  folderOpen: 'M3 7a2 2 0 0 1 2-2h4l2 2h7a2 2 0 0 1 2 2v1M3 7v10a2 2 0 0 0 2 2h12.5a2 2 0 0 0 1.9-1.4L21.5 12a1.5 1.5 0 0 0-1.4-2H7.4a2 2 0 0 0-1.9 1.4L3 19',
  arrow: 'M5 12h14M13 6l6 6-6 6',
  up: 'M12 19V5M6 11l6-6 6 6',
  folder: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
  gear: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z',
  external: 'M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5',
  stop: 'M7 7h10v10H7z',
  trash: 'M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3',
  refresh: 'M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7',
  check: 'M5 12l5 5 9-10',
  sun: 'M12 17a5 5 0 1 0 0-10 5 5 0 0 0 0 10zM12 1v2M12 21v2M4.2 4.2l1.4 1.4M18.4 18.4l1.4 1.4M1 12h2M21 12h2M4.2 19.8l1.4-1.4M18.4 5.6l1.4-1.4',
  moon: 'M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z',
  monitor: 'M3 4h18v12H3zM8 20h8M12 16v4',
  globe: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM2 12h20M12 2a15 15 0 0 1 0 20M12 2a15 15 0 0 0 0 20',
  search: 'M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14zM21 21l-4.3-4.3',
  panel: 'M3 5h18v14H3zM15 5v14',
  sidebar: 'M3 5h18v14H3zM9 5v14',
  chevronDown: 'M6 9l6 6 6-6',
  chevronRight: 'M9 6l6 6-6 6',
  bolt: 'M13 2L4 14h7l-1 8 9-12h-7z',
  hand: 'M8 13V5.5a1.5 1.5 0 0 1 3 0V12M11 11V4.5a1.5 1.5 0 0 1 3 0V12M14 11.5V6.5a1.5 1.5 0 0 1 3 0V15a6 6 0 0 1-6 6h-1a6 6 0 0 1-5-2.7L3 15.5a1.5 1.5 0 0 1 2.5-1.7L8 16',
  shield: 'M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z',
  shieldCheck: 'M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6zM9 12l2 2 4-4',
  alert: 'M12 3l10 18H2zM12 10v5M12 18h.01',
  more: 'M5 12h.01M12 12h.01M19 12h.01',
  copy: 'M9 9h11v11H9zM5 15H4V4h11v1',
  pin: 'M9 4h6l-1 6 4 4H6l4-4zM12 14v6',
  duplicate: 'M9 9h11v11H9zM5 15H4V4h11v1M14.5 12v5M12 14.5h5',
  file: 'M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8zM14 3v5h5',
  x: 'M6 6l12 12M18 6L6 18',
  plug: 'M9 2v5M15 2v5M6 7h12v4a6 6 0 0 1-12 0zM12 17v5',
  diff: 'M12 3v18M5 8h4M7 6v4M15 16h4',
  review: 'M4 5h16v11H8l-4 4zM8 9h8M8 12h5',
  users: 'M16 19v-1a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v1M9 10a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM22 19v-1a4 4 0 0 0-3-3.9M16 4.1a3 3 0 0 1 0 5.8',
  clock: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 7v5l3 2',
  reset: 'M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5',
  sparkle: 'M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z',
  terminal: 'M4 5h16v14H4zM7 9l3 3-3 3M12 15h5',
  flow: 'M5 6h4v4H5zM15 14h4v4h-4zM9 8h3a2 2 0 0 1 2 2v4a2 2 0 0 0 2 2M5 14h4v4H5z',
  gauge: 'M12 14l4-4M3.5 17a9 9 0 1 1 17 0',
  question: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM9.5 9a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .9-1 1.6V14M12 17.5h.01',
  route: 'M6 19a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM18 9a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM6 15V9a4 4 0 0 1 4-4h6M18 9v6a4 4 0 0 1-4 4H8',
  loop: 'M17 2l3 3-3 3M3 11V9a4 4 0 0 1 4-4h13M7 22l-3-3 3-3M21 13v2a4 4 0 0 1-4 4H4',
  edit: 'M4 20h4L19 9l-4-4L4 16zM14 6l4 4',
  folderPlus: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2zM12 11v5M9.5 13.5h5',
  zoomFit: 'M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5',
  frame: 'M4 4h16v16H4zM4 9h16',
  boltFill: 'M13 2L4 14h7l-1 8 9-12h-7z',
};

export function Icon({ name, size = 16, className }: { name: keyof typeof paths | string; size?: number; className?: string }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" className={className}
      strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d={paths[name]} /></svg>
  );
}

// ---------- 弹出层：点外面或按 Esc 关闭 ----------

export function Popover({ open, onClose, children, className, anchor = 'bottom-left' }: {
  open: boolean; onClose: () => void; children: ReactNode; className?: string;
  anchor?: 'bottom-left' | 'bottom-right' | 'top-left' | 'top-right';
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const parent = ref.current?.parentElement;
      if (parent && !parent.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey); };
  }, [open, onClose]);
  if (!open) return null;
  return <div ref={ref} className={`popover ${anchor}${className ? ` ${className}` : ''}`} role="dialog">{children}</div>;
}

/** 拖动改宽度；宽度存在 localStorage。side = 被拖的面板在把手的哪一边 */
export function useWidth(key: string, initial: number, min: number, max: number) {
  const [w, setW] = useState(() => {
    const v = Number(localStorage.getItem(key));
    return Number.isFinite(v) && v >= min && v <= max ? v : initial;
  });
  useEffect(() => { localStorage.setItem(key, String(Math.round(w))); }, [key, w]);
  return [w, (v: number) => setW(Math.min(max, Math.max(min, v)))] as const;
}

export function ResizeHandle({ width, setWidth, side, label }: { width: number; setWidth: (w: number) => void; side: 'left' | 'right'; label: string }) {
  const start = useRef<{ x: number; w: number } | null>(null);
  return (
    <div className="resize-handle" role="separator" aria-orientation="vertical" aria-label={label} tabIndex={0}
      onPointerDown={(e) => { (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId); start.current = { x: e.clientX, w: width }; document.body.classList.add('resizing'); }}
      onPointerMove={(e) => { if (!start.current) return; const d = e.clientX - start.current.x; setWidth(start.current.w + (side === 'left' ? d : -d)); }}
      onPointerUp={() => { start.current = null; document.body.classList.remove('resizing'); }}
      onKeyDown={(e) => {
        if (e.key === 'ArrowLeft') setWidth(width + (side === 'left' ? -16 : 16));
        if (e.key === 'ArrowRight') setWidth(width + (side === 'left' ? 16 : -16));
      }} />
  );
}

/** 居中的对话框：点背景或按 Esc 关闭 */
export function Modal({ open, onClose, title, children }: { open: boolean; onClose: () => void; title: string; children: ReactNode }) {
  const back = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    // 叠了两层对话框时，Esc 只关最上面那个
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      const all = document.querySelectorAll('.modal-back');
      if (back.current && all[all.length - 1] !== back.current) return;
      onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, onClose]);
  if (!open) return null;
  return (
    <div ref={back} className="modal-back" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="modal" role="dialog" aria-modal="true" aria-label={title}>
        <div className="modal-head"><b className="grow">{title}</b><button type="button" className="icon-btn sm" aria-label="×" onClick={onClose}><Icon name="x" size={14} /></button></div>
        {children}
      </div>
    </div>
  );
}

/** 开关（替代复选框，样式接近 Codex 的设置页） */
export function Switch({ checked, onChange, label, disabled }: { checked: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <button type="button" role="switch" aria-checked={checked} aria-label={label} className="switch-btn" disabled={disabled}
      onClick={() => onChange(!checked)}>
      <span className="knob" />
    </button>
  );
}

// ---------- Markdown：marked 渲染 + DOMPurify 清理；文件路径可以点开预览 ----------

/** 任务页提供：把回复里提到的文件路径换成项目里的相对路径，并在右侧打开 */
export const PreviewContext = createContext<{
  openFile?: (path: string) => void;
  /** 能在项目里找到时返回相对路径，否则 null */
  resolve?: (p: string) => string | null;
  rawUrl?: (p: string) => string;
}>({});

const chatMd = new Marked({ gfm: true, breaks: true });
const docMd = new Marked({ gfm: true, breaks: false });

const svgIcon = (name: string) =>
  `<svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="${paths[name]}"/></svg>`;

/** 代码块加一条标题栏：语言 + 复制按钮（点击在 Markdown 的 onClick 里处理） */
function decorateCode(el: HTMLElement, plain: string, copyLabel: string) {
  for (const pre of el.querySelectorAll('pre')) {
    if (pre.parentElement?.classList.contains('code-block')) continue;
    const code = pre.querySelector('code');
    const lang = /language-([\w+#.-]+)/.exec(code?.className ?? '')?.[1];
    const box = document.createElement('div');
    box.className = 'code-block';
    const head = document.createElement('div');
    head.className = 'code-head';
    const label = document.createElement('span');
    label.className = 'code-lang';
    label.innerHTML = svgIcon('code');
    label.append(lang && lang !== 'text' && lang !== 'plaintext' ? lang : plain);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'icon-btn code-copy';
    btn.title = copyLabel;
    btn.setAttribute('aria-label', copyLabel);
    btn.innerHTML = svgIcon('copy');
    head.append(label, btn);
    pre.replaceWith(box);
    box.append(head, pre);
  }
}

export function Markdown({ text, doc, base = '' }: { text: string; doc?: boolean; base?: string }) {
  const ctx = useContext(PreviewContext);
  const { t } = useT();
  const ref = useRef<HTMLDivElement>(null);
  const html = useMemo(() => {
    const raw = (doc ? docMd : chatMd).parse(text, { async: false }) as string;
    return DOMPurify.sanitize(raw, { ADD_ATTR: ['target'], FORBID_TAGS: ['style', 'form', 'input', 'button', 'iframe'] });
  }, [text, doc]);

  // 渲染后处理：外部链接在浏览器打开；项目里的文件路径变成可点的链接；相对路径的图片从项目里加载
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    for (const a of el.querySelectorAll('a')) {
      const href = a.getAttribute('href') ?? '';
      if (/^https?:\/\//i.test(href)) { a.target = '_blank'; a.rel = 'noreferrer'; continue; }
      const rel = ctx.resolve?.(decodeURIComponent(href.replace(/^file:\/\/\/?/i, '')).replace(/#.*$/, ''));
      if (rel) { a.dataset.path = rel; a.classList.add('file-link'); a.removeAttribute('href'); } else a.removeAttribute('href');
    }
    for (const c of el.querySelectorAll('code')) {
      if (c.closest('pre')) continue;
      const rel = ctx.resolve?.(c.textContent ?? '');
      if (rel) { c.dataset.path = rel; c.classList.add('file-link'); c.title = rel; }
    }
    for (const img of el.querySelectorAll('img')) {
      const src = img.getAttribute('src') ?? '';
      if (/^(https?:|data:)/i.test(src) || !ctx.rawUrl) continue;
      const joined = `${base ? `${base}/` : ''}${src.replace(/^\.\//, '')}`;
      img.src = ctx.rawUrl(joined);
    }
    decorateCode(el, t('code.plain'), t('msg.copy'));
  }, [html, ctx, base, t]);

  return (
    <div ref={ref} className={`md${doc ? ' doc' : ''}`}
      onClick={(e) => {
        const copy = (e.target as HTMLElement).closest('.code-copy') as HTMLElement | null;
        if (copy) {
          copyText(copy.closest('.code-block')?.querySelector('pre')?.textContent?.replace(/\n$/, '') ?? '');
          copy.innerHTML = svgIcon('check');
          copy.classList.add('done');
          window.setTimeout(() => { copy.innerHTML = svgIcon('copy'); copy.classList.remove('done'); }, 1500);
          return;
        }
        const target = (e.target as HTMLElement).closest('[data-path]') as HTMLElement | null;
        if (target?.dataset.path && ctx.openFile) { e.preventDefault(); ctx.openFile(target.dataset.path); }
      }}
      dangerouslySetInnerHTML={{ __html: html }} />
  );
}

export function copyText(text: string) {
  navigator.clipboard?.writeText(text).catch(() => {});
}

/** 远程（SSH）项目的路径：ssh://主机/路径。本机程序打不开 */
export const sshHostOf = (p: string): string | null => /^ssh:\/\/([^/\s\\]+)/i.exec(p)?.[1] ?? null;
