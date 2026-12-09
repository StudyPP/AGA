// 设置 › Git：AI 起草提交说明（默认关）、用哪个 agent、附加要求；独立副本（git worktree）的默认选择、aga.json 脚本和放在哪里。
// 只管起草；暂存、提交、推送都在 Git 视图里由用户自己点。
import { useEffect, useRef, useState } from 'react';
import type { AppState } from '../../shared/types.ts';
import { GIT_AI_INSTRUCTIONS_MAX } from '../../shared/types.ts';
import { api } from './api.ts';
import { useT } from './i18n.ts';
import { AgentIcon, Icon, Switch, agentName } from './ui.tsx';
import { Row } from './SettingsMore.tsx';

export function GitPanel({ state }: { state: AppState }) {
  const { t } = useT();
  const s = state.settings;
  const on = s.gitAiCommit === true;
  // 和执行者 / 审查者一样只列装好且没停用的；已选的不可用时也留着并标出来，服务端会退回第一个可用的
  const off = new Set(s.disabledAgents ?? []);
  const usable = state.agents.filter((a) => a.health !== 'missing' && !off.has(a.id)).map((a) => a.id);
  const cur = s.gitAiAgent ?? '';
  const curOff = !!cur && !usable.includes(cur);

  return (
    <>
      <div className="set-card">
        <Row id="git.ai-commit" title={t('set2.git.aiCommit')} hint={t('set2.git.aiCommitHint')}>
          <Switch checked={on} label={t('set2.git.aiCommit')} onChange={(v) => api.settings({ gitAiCommit: v }).catch(() => {})} />
        </Row>
        {on && (
          <Row id="git.ai-agent" title={t('set2.git.aiAgent')} hint={t('set2.git.aiAgentHint')}>
            <span className="agent-select">
              {cur && !curOff && <AgentIcon agent={cur} size={16} />}
              <select className="input" aria-label={t('set2.git.aiAgent')} value={cur}
                onChange={(e) => api.settings({ gitAiAgent: e.target.value }).catch(() => {})}>
                <option value="">{t('set2.git.auto')}</option>
                {usable.map((a) => <option key={a} value={a}>{agentName(a)}</option>)}
                {curOff && <option value={cur} disabled>{t('set2.git.agentOff', { name: agentName(cur) ?? cur })}</option>}
              </select>
            </span>
          </Row>
        )}
        {on && <InstructionsRow value={s.gitAiInstructions ?? ''} />}
      </div>
      <p className="muted small">{t('set2.git.note')}</p>
      <h3 className="set-sub">{t('set2.git.wtTitle')}</h3>
      <div className="set-card">
        <Row id="git.wt-default" title={t('set2.git.wtDefault')} hint={t('set2.git.wtDefaultHint')}>
          <Switch checked={s.worktreeDefault === true} label={t('set2.git.wtDefault')} onChange={(v) => api.settings({ worktreeDefault: v }).catch(() => {})} />
        </Row>
        <Row id="git.wt-carry" title={t('set2.git.wtCarry')} hint={t('set2.git.wtCarryHint')}>
          <Switch checked={s.worktreeCarry !== false} label={t('set2.git.wtCarry')} onChange={(v) => api.settings({ worktreeCarry: v }).catch(() => {})} />
        </Row>
        {/* 项目 aga.json 里的 setup / teardown 脚本：没设置 = 开；每份脚本第一次（和改过之后）都会先问 */}
        <Row id="git.wt-scripts" title={t('set2.git.wtScripts')} hint={t('set2.git.wtScriptsHint')}>
          <Switch checked={s.worktreeScripts !== false} label={t('set2.git.wtScripts')} onChange={(v) => api.settings({ worktreeScripts: v }).catch(() => {})} />
        </Row>
        <WorktreeWhere wsl={state.platform === 'wsl'} />
      </div>
    </>
  );
}

/** 副本放在哪里（只读）：数据文件夹下的 worktrees；WSL 里 Windows 盘上的项目另有规则 */
function WorktreeWhere({ wsl }: { wsl: boolean }) {
  const { t } = useT();
  const [dir, setDir] = useState<string | null>(null);
  // 原生 Windows 经 WSL 用 git：别的盘上的项目副本放在那个盘上
  const [winWsl, setWinWsl] = useState(false);
  useEffect(() => {
    let alive = true;
    api.system().then((r) => {
      if (!alive) return;
      setDir(`${r.dataDir.replace(/[\\/]+$/, '')}${r.dataDir.includes('\\') ? '\\' : '/'}worktrees`);
      setWinWsl(r.platform === 'windows' && r.git === 'wsl');
    }).catch(() => {});
    return () => { alive = false; };
  }, []);
  return (
    <Row id="git.wt-where" title={t('set2.git.wtWhere')} wrap
      hint={<>{t('set2.git.wtWhereHint')}{wsl && <> {t('set2.git.wtWhereWsl')}</>}{winWsl && <> {t('set2.git.wtWhereWinWsl')}</>}</>}>
      {dir && <code className="wt-where mono small" title={dir}>{dir}</code>}
    </Row>
  );
}

/** 附加要求：停手 600ms 后自动保存，和审查清单一样 */
function InstructionsRow({ value }: { value: string }) {
  const { t } = useT();
  const [v, setV] = useState(value);
  const [st, setSt] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const dirty = useRef(false);
  const timer = useRef<number>();
  const flashT = useRef<number>();
  const latest = useRef(v);
  latest.current = v;
  // 别的窗口改了且这里没在打字时跟着变
  useEffect(() => { if (!dirty.current) setV(value); }, [value]);
  const save = (text: string) => {
    setSt('saving');
    api.settings({ gitAiInstructions: text }).then(() => {
      // 保存期间又改了就还算没存，免得推回来的旧内容盖掉正在打的字
      if (latest.current === text && timer.current === undefined) dirty.current = false;
      setSt('saved');
      window.clearTimeout(flashT.current);
      flashT.current = window.setTimeout(() => setSt('idle'), 1600);
    }).catch(() => setSt('error'));
  };
  useEffect(() => () => {
    window.clearTimeout(flashT.current);
    // 离开页面时把还没存的存掉
    if (timer.current !== undefined) { window.clearTimeout(timer.current); if (dirty.current) api.settings({ gitAiInstructions: latest.current }).catch(() => {}); }
  }, []);
  const onChange = (text: string) => {
    // 服务端拒收控制字符（换行和 Tab 除外），这里先去掉，免得整段存不上
    const cut = text.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').slice(0, GIT_AI_INSTRUCTIONS_MAX);
    setV(cut);
    dirty.current = true;
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => { timer.current = undefined; save(cut); }, 600);
  };
  return (
    <Row id="git.ai-instructions" title={t('set2.git.aiInstructions')} hint={t('set2.git.aiInstructionsHint')} wrap className="review-list-row">
      <span className={`small save-state${st !== 'idle' ? ' show' : ''}${st === 'error' ? ' err-text' : ''}`} aria-live="polite">
        {st === 'saving' ? t('set2.saving') : st === 'error' ? t('set2.saveFailed') : st === 'saved' ? <><Icon name="check" size={12} />{t('set2.saved')}</> : ''}
      </span>
      <div className="review-list-box">
        <textarea className="input" rows={3} value={v} maxLength={GIT_AI_INSTRUCTIONS_MAX} placeholder={t('set2.git.aiInstructionsPlaceholder')} aria-label={t('set2.git.aiInstructions')}
          onChange={(e) => onChange(e.target.value)} />
        <span className={`small count${v.length >= GIT_AI_INSTRUCTIONS_MAX ? ' warn-line' : ' faint-text'}`}>{v.length}/{GIT_AI_INSTRUCTIONS_MAX}</span>
      </div>
    </Row>
  );
}
