// Git 视图的确认框：和终端的关闭确认同一种样子（Modal + 取消 / 确认），默认焦点在取消上，顺手按 Enter 不会删东西。
import { useEffect, useId, useRef, type ReactNode } from 'react';
import { useT } from '../i18n.ts';
import { Modal } from '../ui.tsx';
import { CONFIRM_LIST_MAX } from './model.ts';

export interface ConfirmSpec {
  title: string;
  body: string;
  /** 要列出来的名字（多个文件时；最多列 CONFIRM_LIST_MAX 个） */
  names?: string[];
  ok: string;
  danger?: boolean;
  run: () => void;
}

export function ConfirmDialog({ spec, onClose, children }: { spec: ConfirmSpec | null; onClose: () => void; children?: ReactNode }) {
  const { t } = useT();
  const names = spec?.names ?? [];
  const more = names.length - CONFIRM_LIST_MAX;
  const bodyId = useId();
  // 关掉后焦点回到打开前的地方（文件行、菜单按钮、输入框），不掉到 body 上，键盘还能接着用。
  // 在渲染时记：等到 effect 里，取消按钮已经 autoFocus 拿走了焦点
  const open = !!spec;
  const wasOpen = useRef(false);
  const back = useRef<HTMLElement | null>(null);
  if (open && !wasOpen.current) back.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  wasOpen.current = open;
  useEffect(() => {
    if (open) return;
    const el = back.current;
    back.current = null;
    if (el?.isConnected) el.focus();
  }, [open]);
  return (
    <Modal open={open} onClose={onClose} title={spec?.title ?? ''} describedBy={bodyId}>
      <div id={bodyId} className="small muted git-confirm-body">{spec?.body}</div>
      {names.length > 0 && (
        <ul className="git-confirm-list">
          {names.slice(0, CONFIRM_LIST_MAX).map((n) => <li key={n} className="mono ellipsis" title={n}>{n}</li>)}
          {more > 0 && <li className="muted">{t('git.confirm.andMore', { n: more })}</li>}
        </ul>
      )}
      {children}
      <div className="row-btns modal-foot">
        <span className="spacer" />
        <button type="button" className="btn" autoFocus onClick={onClose}>{t('git.confirm.cancel')}</button>
        <button type="button" className={`btn primary${spec?.danger ? ' git-danger' : ''}`}
          onClick={() => { const s = spec; onClose(); s?.run(); }}>{spec?.ok}</button>
      </div>
    </Modal>
  );
}
