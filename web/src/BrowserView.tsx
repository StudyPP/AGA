// 右侧面板的网页标签：地址栏、后退前进、刷新 / 停止、开发者工具、在系统浏览器打开。
// 桌面应用里用 <webview>（与界面隔离，不带本地权限）；浏览器里退回沙箱 iframe（拿不到网页里的跳转，后退前进不可用）。
import { createElement, useEffect, useRef, useState } from 'react';
import { useT } from './i18n.ts';
import { Icon, desktop } from './ui.tsx';
import { addressToUrl } from './browserUrl.ts';

/** 用到的 <webview> 方法（Electron WebviewTag 的一部分） */
interface Webview extends HTMLElement {
  loadURL(url: string): Promise<void>;
  canGoBack(): boolean;
  canGoForward(): boolean;
  goBack(): void;
  goForward(): void;
  reload(): void;
  stop(): void;
  openDevTools(): void;
  closeDevTools(): void;
  isDevToolsOpened(): boolean;
}

interface Fail { code: number; desc: string; url: string }

// webview 还没准备好时调用方法会抛错：忽略
const safe = <T,>(f: () => T, fallback: T): T => { try { return f(); } catch { return fallback; } };

export function BrowserView({ url, active, onUrl, onTitle }: {
  url: string;
  /** 是不是当前标签：不是时隐藏但不卸载，切回来不用重新加载 */
  active: boolean;
  onUrl: (url: string) => void;
  onTitle: (title: string) => void;
}) {
  const { t } = useT();
  const web = !!desktop;
  // webview 只在创建时给 src；之后的跳转用 loadURL，避免改 src 重新加载
  const [first] = useState(url);
  // iframe：地址栏跳转改 src，刷新换 key
  const [src, setSrc] = useState(url);
  const [frameKey, setFrameKey] = useState(0);
  const [addr, setAddr] = useState(url);
  const editing = useRef(false);
  const [loading, setLoading] = useState(true);
  const [nav, setNav] = useState({ back: false, fwd: false });
  const [fail, setFail] = useState<Fail | null>(null);
  const wv = useRef<Webview | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const cb = useRef({ onUrl, onTitle });
  cb.current = { onUrl, onTitle };

  // 网页自己跳转后，地址栏跟着变（正在输入时不打断）
  useEffect(() => { if (!editing.current) setAddr(url); }, [url]);

  useEffect(() => {
    const el = wv.current;
    if (!web || !el) return;
    const sync = () => setNav({ back: safe(() => el.canGoBack(), false), fwd: safe(() => el.canGoForward(), false) });
    const on: Record<string, (e: any) => void> = {
      'did-start-loading': () => { setLoading(true); setFail(null); },
      'did-stop-loading': () => { setLoading(false); sync(); },
      'did-navigate': (e) => { cb.current.onUrl(e.url); sync(); },
      'did-navigate-in-page': (e) => { if (e.isMainFrame) { cb.current.onUrl(e.url); sync(); } },
      'page-title-updated': (e) => { if (typeof e.title === 'string') cb.current.onTitle(e.title); },
      // -3 是被新的跳转打断，不算失败
      'did-fail-load': (e) => {
        if (!e.isMainFrame || e.errorCode === -3) return;
        setFail({ code: e.errorCode, desc: String(e.errorDescription || ''), url: String(e.validatedURL || '') });
        setLoading(false);
      },
    };
    for (const [k, f] of Object.entries(on)) el.addEventListener(k, f);
    return () => { for (const [k, f] of Object.entries(on)) el.removeEventListener(k, f); };
  }, [web]);

  // Ctrl/Cmd+L 跳到地址栏（焦点在网页里时由主进程转过来）
  const focusAddr = () => { input.current?.focus(); input.current?.select(); };
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'l') { e.preventDefault(); focusAddr(); }
    };
    window.addEventListener('keydown', onKey);
    const off = desktop?.onFocusAddress?.(focusAddr);
    return () => { window.removeEventListener('keydown', onKey); off?.(); };
  }, [active]);

  const go = (u: string) => {
    setFail(null);
    setAddr(u);
    if (web) {
      const el = wv.current;
      if (!el) return;
      setLoading(true);
      // 还没准备好时直接改 src
      try { el.loadURL(u).catch(() => { /* 失败由 did-fail-load 显示 */ }); } catch { el.setAttribute('src', u); }
    } else {
      setSrc(u);
      setFrameKey((k) => k + 1);
      setLoading(true);
      cb.current.onUrl(u);
    }
  };
  const reload = () => {
    if (fail) { go(fail.url || url); return; }
    if (web) safe(() => wv.current?.reload(), undefined);
    else { setFrameKey((k) => k + 1); setLoading(true); }
  };
  const stop = () => { safe(() => wv.current?.stop(), undefined); setLoading(false); };
  const devtools = () => {
    const el = wv.current;
    if (el) safe(() => (el.isDevToolsOpened() ? el.closeDevTools() : el.openDevTools()), undefined);
  };
  const submit = () => {
    const u = addressToUrl(addr);
    if (!u) { input.current?.select(); return; }
    editing.current = false;
    input.current?.blur();
    go(u);
  };
  // iframe 里的网页跳转拿不到：在系统浏览器打开的是最后输入的网址
  const here = web ? url : src;

  return (
    <div className={`url-view${active ? '' : ' off'}`} aria-hidden={!active || undefined}>
      <div className="file-bar browser-bar">
        <button type="button" className="icon-btn sm" title={t('browser.back')} aria-label={t('browser.back')} disabled={!nav.back}
          onClick={() => safe(() => wv.current?.goBack(), undefined)}>
          <Icon name="arrowLeft" size={14} />
        </button>
        <button type="button" className="icon-btn sm" title={t('browser.forward')} aria-label={t('browser.forward')} disabled={!nav.fwd}
          onClick={() => safe(() => wv.current?.goForward(), undefined)}>
          <Icon name="arrowRight" size={14} />
        </button>
        {web && loading ? (
          <button type="button" className="icon-btn sm" title={t('browser.stop')} aria-label={t('browser.stop')} onClick={stop}>
            <Icon name="x" size={14} />
          </button>
        ) : (
          <button type="button" className="icon-btn sm" title={t('browser.reload')} aria-label={t('browser.reload')} onClick={reload}>
            <Icon name="refresh" size={14} />
          </button>
        )}
        <form className="browser-addr" onSubmit={(e) => { e.preventDefault(); submit(); }}>
          <input ref={input} value={addr} spellCheck={false} autoComplete="off" aria-label={t('browser.address')} placeholder={t('browser.addressHint')}
            onChange={(e) => setAddr(e.target.value)}
            onFocus={(e) => { editing.current = true; e.currentTarget.select(); }}
            onBlur={() => { editing.current = false; setAddr(here); }}
            onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); setAddr(here); e.currentTarget.blur(); } }} />
        </form>
        {web && (
          <button type="button" className="icon-btn sm" title={t('browser.devtools')} aria-label={t('browser.devtools')} onClick={devtools}>
            <Icon name="code" size={14} />
          </button>
        )}
        <a className="icon-btn sm" href={here} target="_blank" rel="noreferrer" title={t('panel.openExternal')} aria-label={t('panel.openExternal')}>
          <Icon name="external" size={14} />
        </a>
        {loading && <span className="browser-progress" aria-hidden="true" />}
      </div>
      <div className="browser-body">
        {web
          ? createElement('webview', { ref: wv, src: first, className: `webview${fail ? ' is-failed' : ''}`, partition: 'persist:aga-preview', allowpopups: 'true' })
          : <iframe key={frameKey} src={src} className="webview" title={src} sandbox="allow-scripts allow-same-origin allow-forms" onLoad={() => setLoading(false)} />}
        {fail && (
          <div className="browser-fail" role="alert">
            <Icon name="alert" size={22} />
            <div className="browser-fail-title">{t('browser.failed')}</div>
            <div className="muted small mono ellipsis browser-fail-url" title={fail.url}>{fail.url}</div>
            {fail.desc && <div className="muted small mono">{fail.desc}</div>}
            <button type="button" className="btn sm" onClick={reload}><Icon name="refresh" size={13} />{t('browser.retry')}</button>
          </div>
        )}
      </div>
    </div>
  );
}
