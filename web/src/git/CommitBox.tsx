// 提交框：说明输入框（Ctrl/⌘+Enter 只在这里提交）、✦ 起草（设置里打开才有）、修改上一次提交、签名、提交按钮和“提交到新分支…”。
// 什么都没暂存时按钮是“提交已跟踪的改动（n）”：服务端在同一把锁里先 add -u 再提交，未跟踪的新文件不会被顺手带上。
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { GitStatus } from '../../../shared/types.ts';
import { gitApi } from '../api.ts';
import { useT } from '../i18n.ts';
import { comboMatches, comboText, eventToCombo } from '../shortcuts.ts';
import { isMac } from '../hotkeys.tsx';
import { Icon } from '../ui.tsx';
import { ActBtn, GitMenu, MenuItem } from './GitHeader.tsx';
import { ConfirmDialog, type ConfirmSpec } from './Confirm.tsx';
import { canCreateBranch, commitBlock, commitMode, isDefaultBranch, normBranch } from './model.ts';

/** 每个任务没提交的说明：切到别的标签再回来还在 */
const drafts = new Map<string, string>();

export interface CommitOpts { message: string; amend: boolean; signoff: boolean; trackedOnly: boolean; confirmPushed: boolean }

export function CommitBox({ taskId, s, aiOn, pending, onCommit, onError, noNewBranch }: {
  taskId: string;
  /** 不能提交到新分支的原因（独立副本任务固定在自己的分支上） */
  noNewBranch?: string | null;
  s: GitStatus;
  /** 设置里打开了“用 AI 起草提交说明” */
  aiOn: boolean;
  pending: string | null;
  /** newBranch：先新建分支再提交；返回是否成功（成功后清空输入框） */
  onCommit: (o: CommitOpts, newBranch?: string) => Promise<boolean>;
  onError: (code: string, detail?: string) => void;
}) {
  const { t } = useT();
  const [msg, setMsgRaw] = useState(() => drafts.get(taskId) ?? '');
  // 起草回来时按那一刻输入框里的内容判断（起草期间用户可能又打了字）
  const msgRef = useRef(msg);
  msgRef.current = msg;
  const setMsg = (v: string) => { msgRef.current = v; setMsgRaw(v); if (v) drafts.set(taskId, v); else drafts.delete(taskId); };
  const [amend, setAmend] = useState(false);
  const [signoff, setSignoff] = useState(false);
  const [newBranch, setNewBranch] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<ConfirmSpec | null>(null);
  // ✦ 起草：token 变了就是取消了（服务端那次还会跑完，结果丢掉）
  const [ai, setAi] = useState(false);
  const token = useRef(0);
  const box = useRef<HTMLTextAreaElement>(null);
  // 在输入框里按 Ctrl/⌘+Enter 却提交不了：原因只在按钮的提示里，键盘用户看不到，在输入框下面念出来几秒
  const [keyHint, setKeyHint] = useState<string | null>(null);
  const amendOffId = useId();
  useEffect(() => {
    if (!keyHint) return;
    const id = window.setTimeout(() => setKeyHint(null), 4000);
    return () => window.clearTimeout(id);
  }, [keyHint]);

  // 输入框自动长高：2 到 8 行
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const cs = getComputedStyle(el);
    const lh = parseFloat(cs.lineHeight) || 18;
    const padY = parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom);
    const border = el.offsetHeight - el.clientHeight;
    // 先放回 rows=2 的高度再量，删字时也能缩回去
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 8 * lh + padY) + border}px`;
  }, [msg]);

  const mode = commitMode(s);
  const block = commitBlock(s, { message: msg, amend });
  const why = pending ? t('git.working') : block ? t(block) : null;
  const branch = s.branch.head;
  const key = comboText('Mod+Enter', isMac());
  const placeholder = amend ? t('git.commit.amendHint') : s.op === 'merge' ? t('git.commit.mergeHint')
    : branch ? t('git.commit.placeholder', { key, branch }) : t('git.commit.placeholderPlain', { key });

  const go = (nb?: string) => {
    if (block || pending) return;
    const run = (confirmPushed: boolean) => {
      void onCommit({ message: msg, amend, signoff, trackedOnly: mode.kind === 'tracked' && !amend, confirmPushed }, nb).then((ok) => {
        if (!ok) return;
        setMsg(''); setAmend(false); setNewBranch(null);
      });
    };
    // 修改已经推送的提交：先说清楚之后要强制推送才行，而 AGA 不做强制推送
    if (amend && s.headPushed) {
      setConfirm({
        title: t('git.confirm.amendTitle'), body: t('git.confirm.amendBody', { upstream: s.branch.upstream ?? '' }),
        ok: t('git.confirm.amend'), danger: true, run: () => run(true),
      });
      return;
    }
    run(false);
  };

  const draft = () => {
    if (ai) { token.current++; setAi(false); return; }
    const my = ++token.current;
    setAi(true);
    gitApi.commitMessage(taskId).then((r) => {
      if (token.current !== my) return;
      // 输入框空着就直接填；已经写了东西先问一下，不悄悄覆盖
      if (!msgRef.current.trim()) setMsg(r.message);
      else setConfirm({ title: t('git.ai.replaceTitle'), body: t('git.ai.replaceBody'), ok: t('git.ai.replace'), run: () => setMsg(r.message) });
    }).catch((e) => { if (token.current === my) onError(e?.message ?? String(e), e?.detail); })
      .finally(() => { if (token.current === my) setAi(false); });
  };

  const label = mode.kind === 'tracked' && !amend ? t('git.commit.tracked', { n: mode.n }) : t('git.commit.button');
  const nbName = newBranch !== null ? canCreateBranch([], newBranch) : null;
  return (
    <div className="git-commit">
      <div className="git-msg">
        <textarea ref={box} className="git-msg-input" rows={2} value={msg} placeholder={placeholder} aria-label={t('git.commit.message')} spellCheck={false}
          onChange={(e) => setMsg(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            // Ctrl/⌘+Enter 只在这个输入框里提交（不是全局快捷键，不和对话输入框抢）
            const c = eventToCombo(e.nativeEvent, isMac());
            if (c && comboMatches(c, 'Mod+Enter', isMac())) { e.preventDefault(); e.stopPropagation(); if (why) setKeyHint(why); else go(); }
          }} />
        {aiOn && (
          <ActBtn className={`icon-btn sm git-ai${ai ? ' on' : ''}`} label={ai ? t('git.ai.cancel') : t('git.ai.generate')}
            why={!ai && !s.staged.length ? t('git.ai.needStaged') : null} title={ai ? t('git.ai.cancel') : `${t('git.ai.generate')} · ${t('git.ai.hint')}`}
            onClick={draft}>
            {ai ? <span className="spinner" aria-hidden="true" /> : <span className="git-sparkle" aria-hidden="true">✦</span>}
          </ActBtn>
        )}
        {ai && <span className="sr-only" role="status">{t('git.ai.working')}</span>}
      </div>
      <span className="small muted git-key-hint" role="status">{keyHint ?? ''}</span>
      <div className="git-commit-opts">
        {/* 还没有提交时不能修改上一次提交：原因写在提示和读屏文字里 */}
        <label className="check-row small" title={!s.branch.oid ? t('git.commit.amendOff') : undefined}>
          <input type="checkbox" checked={amend} disabled={!s.branch.oid} aria-describedby={!s.branch.oid ? amendOffId : undefined} onChange={(e) => setAmend(e.target.checked)} />{t('git.commit.amend')}
          {!s.branch.oid && <span id={amendOffId} className="sr-only">{t('git.commit.amendOff')}</span>}
        </label>
        <label className="check-row small" title={t('git.commit.signoffHint')}><input type="checkbox" checked={signoff} onChange={(e) => setSignoff(e.target.checked)} />{t('git.commit.signoff')}</label>
        {branch && (
          <span className="git-chip" title={isDefaultBranch(branch) ? t('git.commit.defaultBranchHint', { branch }) : t('git.commit.onBranch', { branch })}>
            <Icon name="branch" size={12} /><span className="mono ellipsis">{branch}</span>
            {isDefaultBranch(branch) && <span className="git-chip-tag">{t('git.commit.defaultBranch')}</span>}
          </span>
        )}
      </div>
      <div className="git-commit-row">
        <ActBtn className="btn sm primary git-commit-btn" why={why} title={mode.kind === 'tracked' && !amend ? t('git.commit.trackedHint') : undefined} onClick={() => go()}>
          {pending === 'commit' ? <span className="spinner" aria-hidden="true" /> : <Icon name="check" size={13} />}<span className="ellipsis">{label}</span>
        </ActBtn>
        <GitMenu label={t('git.commit.moreOptions')} icon="chevronDown" btnClass="btn sm git-commit-more" width={232}>
          {(close) => (
            <MenuItem icon="branch" label={t('git.commit.toNewBranch')} why={noNewBranch ?? why} onPick={() => { close(); setNewBranch(''); }} />
          )}
        </GitMenu>
      </div>
      {newBranch !== null && (
        <form className="git-newbranch" onSubmit={(e) => { e.preventDefault(); if (nbName) go(nbName); }}>
          <Icon name="branch" size={14} />
          <input autoFocus className="mono" value={newBranch} placeholder={t('git.commit.newBranchName')} aria-label={t('git.commit.newBranchName')} spellCheck={false}
            onChange={(e) => setNewBranch(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setNewBranch(null); } }} />
          <ActBtn className="btn sm" why={!nbName ? (newBranch.trim() ? t('git.err.bad-branch') : t('git.commit.newBranchName')) : why}
            onClick={() => { if (nbName) go(normBranch(nbName)); }}>{t('git.commit.newBranchGo')}</ActBtn>
          <button type="button" className="icon-btn sm" aria-label={t('git.confirm.cancel')} title={t('git.confirm.cancel')} onClick={() => setNewBranch(null)}><Icon name="x" size={13} /></button>
        </form>
      )}
      {s.busy && <div className="git-warn small" role="note"><Icon name="alert" size={13} />{t('git.commit.busyWarn')}</div>}
      <ConfirmDialog spec={confirm} onClose={() => setConfirm(null)} />
    </div>
  );
}
