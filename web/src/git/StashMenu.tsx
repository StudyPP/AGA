// 储藏：把改动存起来（可以连未跟踪的一起）、列出已有的、恢复（pop）或删除（drop，先确认）。
import { useEffect, useState } from 'react';
import type { GitStash, GitStatus } from '../../../shared/types.ts';
import { gitApi, type GitExpect } from '../api.ts';
import { useT } from '../i18n.ts';
import { Icon, Modal, useRel } from '../ui.tsx';
import { ActBtn } from './GitHeader.tsx';
import { ConfirmDialog, type ConfirmSpec } from './Confirm.tsx';
import { gitErrorText } from './model.ts';

type StashCall = { action: 'push'; untracked?: boolean; message?: string } | { action: 'pop' | 'drop'; ref: string; oid: string };

export function StashMenu({ open, onClose, taskId, s, run }: {
  open: boolean;
  onClose: () => void;
  taskId: string;
  s: GitStatus;
  /** 走 GitView 的统一写操作（锁按钮、用返回的状态）；失败时返回错误码，在这个对话框里显示 */
  run: (key: string, call: (x: GitExpect) => Promise<{ status: GitStatus }>) => Promise<{ code: string; detail?: string } | null>;
}) {
  const { t } = useT();
  const rel = useRel();
  const [list, setList] = useState<GitStash[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [detail, setDetail] = useState<string | null>(null);
  const [message, setMessage] = useState('');
  const [untracked, setUntracked] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<ConfirmSpec | null>(null);
  const load = () => gitApi.stashes(taskId).then((r) => { setList(r.stashes); setErr(null); }).catch((e) => setErr(gitErrorText(t, e?.message ?? String(e))));
  useEffect(() => { if (open) { setList(null); void load(); } }, [open, taskId]);

  const call = (key: string, o: StashCall) => {
    setBusy(key);
    setErr(null);
    void run(`stash-${key}`, (x) => gitApi.stash(taskId, x, o)).then((fail) => {
      setBusy(null);
      if (fail) {
        setErr(gitErrorText(t, fail.code)); setDetail(fail.detail ?? null);
        // 列表在别处变了（编号移动）：重新列一次，让用户看清再点
        if (fail.code === 'git-stale') void load();
        return;
      }
      setDetail(null);
      if (o.action === 'push') setMessage('');
      void load();
    });
  };
  const dirty = s.staged.length + s.unstaged.length + (untracked ? s.untracked.length : 0) > 0;
  // 恢复会改工作区：有 agent 在写时服务端会拒绝，这里先说明原因；有进行中的合并 / 变基时也不行
  const whyWrite = s.op ? t('git.sync.opHint', { op: t(`git.op.${s.op}`) }) : s.busy ? t('git.err.task-running') : busy ? t('git.working') : null;
  return (
    <Modal open={open} onClose={onClose} title={t('git.stash.title')}>
      <form className="git-stash-new" onSubmit={(e) => { e.preventDefault(); if (!whyWrite && dirty) call('push', { action: 'push', untracked, ...(message.trim() ? { message: message.trim() } : {}) }); }}>
        <input className="input" value={message} maxLength={200} placeholder={t('git.stash.message')} aria-label={t('git.stash.message')} onChange={(e) => setMessage(e.target.value)} />
        <div className="row-btns">
          <label className="check-row small"><input type="checkbox" checked={untracked} onChange={(e) => setUntracked(e.target.checked)} />{t('git.stash.untracked')}</label>
          <span className="spacer" />
          <ActBtn className="btn sm primary" why={whyWrite ?? (!dirty ? t('git.empty') : null)}
            onClick={() => call('push', { action: 'push', untracked, ...(message.trim() ? { message: message.trim() } : {}) })}>
            {busy === 'push' ? <span className="spinner" aria-hidden="true" /> : <Icon name="box" size={13} />}{t('git.stash.save')}
          </ActBtn>
        </div>
      </form>
      <div className="section-label">{t('git.stash.list')}</div>
      {err && <div className="small git-err-text" role="alert">{err}</div>}
      {detail && <pre className="approval-detail">{detail}</pre>}
      {!list && !err && <div className="small muted">…</div>}
      {list && !list.length && <div className="small muted">{t('git.stash.empty')}</div>}
      {list && list.length > 0 && (
        <div className="git-stash-list">
          {list.map((x) => (
            <div key={x.oid} className="git-stash-row">
              <span className="mono small muted">{x.ref}</span>
              <span className="grow ellipsis" title={x.subject}>{x.subject}</span>
              <span className="small muted">{t('git.history.ago', { t: rel(x.at) })}</span>
              <ActBtn className="btn sm" why={whyWrite} title={t('git.stash.popHint')} onClick={() => call(x.ref, { action: 'pop', ref: x.ref, oid: x.oid })}>
                {busy === x.ref && <span className="spinner" aria-hidden="true" />}{t('git.stash.pop')}
              </ActBtn>
              <ActBtn className="btn sm ghost" why={busy ? t('git.working') : null} onClick={() => setConfirm({
                title: t('git.confirm.dropTitle', { name: x.subject || x.ref }), body: t('git.confirm.dropBody'), ok: t('git.confirm.drop'), danger: true,
                run: () => call(x.ref, { action: 'drop', ref: x.ref, oid: x.oid }),
              })}>{t('git.stash.drop')}</ActBtn>
            </div>
          ))}
        </div>
      )}
      <ConfirmDialog spec={confirm} onClose={() => setConfirm(null)} />
    </Modal>
  );
}
