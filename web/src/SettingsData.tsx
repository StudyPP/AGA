// 设置 → 通用 → 数据位置：显示在哪、打开、更改（搬过去 / 改用已有的 AGA 数据，重启时做）
import { useEffect, useRef, useState } from 'react';
import { api, dataFolderApi } from './api.ts';
import { DATA_FOLDER_EVENT, dataFolderDialog, dataFolderRow, examplePath, formatBytes, type DataFolderInfo, type FolderCheck, type Line } from './dataFolder.ts';
import { useT, type T } from './i18n.ts';
import { Modal, desktop, plural } from './ui.tsx';
import { Row } from './SettingsMore.tsx';
import { embed, openHostSettings } from './embed.ts';

/** 错误码 → 一句话（没写的显示码本身） */
export function dataFolderReason(t: T, code: string): string {
  const key = `datafolder.err.${code}`;
  const s = t(key);
  return s === key ? t('datafolder.err.unknown', { code }) : s;
}

export function lineText(t: T, l: Line): string {
  const s = t(l.key, { ...(l.vars ?? {}), ...(l.reason ? { reason: dataFolderReason(t, l.reason) } : {}) });
  if (s === l.key && l.key.startsWith('datafolder.err.')) return dataFolderReason(t, l.key.slice('datafolder.err.'.length));
  return typeof l.vars?.n === 'number' ? plural(s, l.vars.n) : s;
}

const toneClass = (l: Line) => (l.tone === 'err' ? 'err-text' : l.tone === 'warn' ? 'warn-line' : 'muted');

export function DataFolderRow() {
  const { t } = useT();
  const [info, setInfo] = useState<DataFolderInfo | null>(null);
  /** 打开着对话框（值是要预先填好的路径，'' = 空着） */
  const [open, setOpen] = useState<string | null>(null);
  const load = () => dataFolderApi.get().then(setInfo).catch(() => {});
  useEffect(() => {
    void load();
    // 服务重启了（命令行版、浏览器开着）：重新读，不然还显示重启前的位置和“重新启动后会搬到…”
    const again = () => { void load(); };
    window.addEventListener(DATA_FOLDER_EVENT, again);
    return () => window.removeEventListener(DATA_FOLDER_EVENT, again);
  }, []);
  // 对话框开着、有任务在跑：过一会儿再看（任务跑完了按钮就能点）
  useEffect(() => {
    if (open === null || !info?.busy) return;
    const id = window.setInterval(() => { void load(); }, 3000);
    return () => window.clearInterval(id);
  }, [open, info?.busy]);
  const v = info ? dataFolderRow(info) : null;
  const cancel = () => { dataFolderApi.cancel().catch(() => {}).finally(load); };
  const dismiss = () => { dataFolderApi.dismiss().catch(() => {}).finally(load); };
  // 打开对话框时重新读一次（有没有任务在跑、有没有等着的更改）
  const show = (prefill: string) => { setOpen(prefill); void load(); };
  // 嵌在 VS Code 里：位置由 VS Code 的设置 aga.dataFolder 定。这里的“更改”是给桌面版做的（要它重启后搬数据），
  // 在插件里点了，下次启动就起不来了，所以只显示位置，改的话去 VS Code 的设置
  if (embed) {
    return (
      <div className="set-card">
        <Row id="general.data" title={t('settings.data')} hint={t('set2.vsc.dataHint')} className="df-row">
          <span className="df-side">
            {info && <span className="mono small muted df-path" title={info.dir}><bdi>{info.dir}</bdi></span>}
            <button type="button" className="btn sm" onClick={() => openHostSettings('data-folder')}>{t('set2.vsc.dataChange')}</button>
          </span>
        </Row>
      </div>
    );
  }
  const hint = (
    <>
      {v ? lineText(t, v.hint) : t('datafolder.hint')}
      {v?.notice && (
        <span className={`df-notice ${toneClass(v.notice)}`}>
          <span>{lineText(t, v.notice)}</span>
          {v.switchBack && <button type="button" className="link-btn" onClick={() => show(v.switchBack!)}>{t('datafolder.switchBack')}</button>}
          {v.dismiss && <button type="button" className="link-btn" onClick={dismiss}>{t('datafolder.ok')}</button>}
        </span>
      )}
    </>
  );
  return (
    <div className="set-card">
      <Row id="general.data" title={t('settings.data')} hint={hint} className="df-row">
        <span className="df-side">
          {info && <span className="mono small muted df-path" title={info.dir}><bdi>{info.dir}</bdi></span>}
          {info && desktop && <button type="button" className="btn sm" onClick={() => { void desktop!.openPath(info.dir); }}>{t('datafolder.open')}</button>}
          {v?.change && <button type="button" className="btn sm" onClick={() => show('')}>{t('datafolder.change')}</button>}
          {v?.cancel && <button type="button" className="btn sm" onClick={cancel}>{t('datafolder.cancel')}</button>}
        </span>
      </Row>
      {open !== null && info && <DataFolderDialog info={info} initial={open} onClose={() => { setOpen(null); void load(); }} />}
    </div>
  );
}

function DataFolderDialog({ info, initial, onClose }: { info: DataFolderInfo; initial: string; onClose: () => void }) {
  const { t } = useT();
  const [path, setPath] = useState(initial);
  const [check, setCheck] = useState<FolderCheck | null>(null);
  const [checking, setChecking] = useState(false);
  const [phase, setPhase] = useState<'edit' | 'sending' | 'restarting' | 'manual'>('edit');
  const [mode, setMode] = useState<'move' | 'switch'>('move');
  const [err, setErr] = useState<string | null>(null);
  const seq = useRef(0);
  // 选的、点的马上查；打字时停一下再查
  const now = useRef(!!initial);
  useEffect(() => {
    const n = ++seq.current;
    setCheck(null);
    setErr(null);
    if (!path.trim()) { setChecking(false); return; }
    setChecking(true);
    const run = () => dataFolderApi.check(path)
      .then((r) => { if (n === seq.current) setCheck(r); })
      .catch((e) => { if (n === seq.current) setCheck({ ok: false, error: (e as Error)?.message || 'error' }); })
      .finally(() => { if (n === seq.current) setChecking(false); });
    const delay = now.current ? 0 : 450;
    now.current = false;
    const id = window.setTimeout(run, delay);
    return () => window.clearTimeout(id);
  }, [path]);
  const pick = (p: string) => { now.current = true; setPath(p); };
  const choose = async () => {
    const p = desktop ? await desktop.pickFolder(path.trim() || undefined) : (await api.pickFolder().catch(() => ({ path: null }))).path;
    if (p) pick(p);
  };
  const view = dataFolderDialog(info, check, checking);
  const submit = async () => {
    if (!check?.ok || view.primary.disabled) return;
    setPhase('sending');
    setErr(null);
    try {
      const r = await dataFolderApi.change(check.path);
      setMode(r.mode);
      setPhase(r.restart === 'auto' ? 'restarting' : 'manual');
    } catch (e) {
      setPhase('edit');
      setErr(dataFolderReason(t, (e as Error)?.message || 'error'));
    }
  };
  // 正在重启时不让关（马上就退出了）
  const close = phase === 'restarting' || phase === 'sending' ? () => {} : onClose;

  return (
    <Modal open onClose={close} title={t('datafolder.dialogTitle')}>
      {phase === 'restarting' ? (
        <p className="small" role="status">{t('datafolder.restarting')}</p>
      ) : phase === 'manual' ? (
        <>
          <p className="small" role="status">{t(mode === 'switch' ? 'datafolder.manualSwitch' : 'datafolder.manual')}</p>
          <div className="row-btns modal-foot">
            <span className="spacer" />
            <button type="button" className="btn primary" autoFocus onClick={onClose}>{t('datafolder.ok')}</button>
          </div>
        </>
      ) : (
        <form className="new-project df-form" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
          <label className="field">
            <span className="small strong">{t('datafolder.newFolder')}</span>
            <span className="path-field">
              <input className="input mono" value={path} autoFocus spellCheck={false} autoCapitalize="off" autoComplete="off"
                placeholder={t('datafolder.example', { path: examplePath(info) })} onChange={(e) => setPath(e.target.value)} />
              <button type="button" className="btn sm" onClick={() => { void choose(); }}>{t('datafolder.choose')}</button>
            </span>
          </label>
          {view.switchBack && !path && (
            <button type="button" className="link-btn df-link" onClick={() => pick(view.switchBack!)}>{t('datafolder.useSuggest', { path: view.switchBack })}</button>
          )}
          {info.source === 'custom' && !path && (
            <button type="button" className="link-btn muted df-link" onClick={() => pick(info.defaultDir)}>{t('datafolder.useDefault')}</button>
          )}
          {view.line && <span className={`small ${toneClass(view.line)}`} role={view.line.tone === 'err' ? 'alert' : undefined}>{lineText(t, view.line)}</span>}
          {view.suggest && (
            <button type="button" className="link-btn df-link" onClick={() => pick(view.suggest!)}>{t('datafolder.useSuggest', { path: view.suggest })}</button>
          )}
          {err && <span className="small err-text" role="alert">{err}</span>}
          <details className="df-more">
            <summary className="small muted">{t('datafolder.more')}</summary>
            <ul className="small muted">
              <li>{t('datafolder.current', { dir: info.dir })}</li>
              {view.space && <li>{view.space.free !== undefined
                ? t('datafolder.space', { need: formatBytes(view.space.need), free: formatBytes(view.space.free) })
                : t('datafolder.spaceNeed', { need: formatBytes(view.space.need) })}</li>}
              <li>{t('datafolder.terminals')}</li>
              {info.hasWorktrees && <li>{t('datafolder.worktrees')}</li>}
            </ul>
          </details>
          <div className="row-btns modal-foot">
            <span className="spacer" />
            <button type="button" className="btn" onClick={onClose}>{t('datafolder.cancel')}</button>
            <button type="submit" className="btn primary" disabled={view.primary.disabled || phase === 'sending'}>{t(view.primary.key)}</button>
          </div>
        </form>
      )}
    </Modal>
  );
}
