// 对话里的各种消息：agent 回复（含“工作了 N 秒”折叠记录）、授权请求、审查意见、并行对比。
import { useContext, useEffect, useMemo, useState } from 'react';
import type { AgentId, AgentMessage, AgentQuestion, ApprovalRequest, CompareMessage, FlowMessage, FlowStep, Message, PlanItem, ReviewItem, Task } from '../../shared/types.ts';
import { isRoundSummary } from '../../shared/types.ts';
import { api, ApiError } from './api.ts';
import { approvalTitleKey } from './acpForm.ts';
import { errorText, useT } from './i18n.ts';
import { AgentIcon, Icon, Markdown, PreviewContext, agentName, copyText, plural } from './ui.tsx';
import { useModelName } from './modelNames.tsx';
import { FileCard } from './Files.tsx';
import { hostPlatform, onPosixHost } from './hostPlatform.ts';
import { flowSentence, maxLoopOf, stagesOf } from '../../shared/flow.ts';
import { entryOf, installHint, isUserAgentId, LOGGED_OUT_RE, userAgentOf } from '../../shared/agents.ts';
import { StepArrow, StepPill, type RailStatus } from './RelayRail.tsx';
import { describeSteps, type StepView } from '../../shared/steps.ts';
import { AgentMapContext } from './agentmap/context.ts';
import { mapCount } from './agentmap/model.ts';
import { pathRoots } from './worktree.ts';
import { signInInHost } from './embed.ts';
import './messages.css';

export type Notify = (msg: string) => void;

export function useErr(notify: Notify) {
  const { t } = useT();
  return (e: unknown) => notify(errorText(t, e instanceof ApiError ? e.message : String(e)));
}

function useNow(active: boolean) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!active) return;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [active]);
  return now;
}

export const fmtDur = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
};

// ---------- agent 回复 ----------

/** 能不能“继续”：这是任务里最后一条 agent 消息、被用户停下了，而且现在没有在跑的 */
function canResume(task: Task, m: AgentMessage): boolean {
  // 停在两步之间时：最后一条是做完的上一步，任务上记着停在它后面
  // 每轮结束后的总结不能继续（停下就停下了）
  if ((m.status !== 'stopped' && task.stopped?.messageId !== m.id) || m.compareId || m.role === 'answer' || isRoundSummary(m)) return false;
  // 最后一条 agent 消息（每轮结束后的总结不算，和服务端 lastAgentMsg 一样）
  for (let i = task.messages.length - 1; i >= 0; i--) {
    const x = task.messages[i];
    if (x.kind === 'agent' && !isRoundSummary(x)) { if (x.id !== m.id) return false; break; }
  }
  return !task.messages.some((x) => (x.kind === 'agent' && x.status === 'running') || (x.kind === 'flow' && x.live));
}

/**
 * 操作记录的一行：做了什么 + 对象；对象太长或有完整内容时点开看。
 * 启动了 agent 地图节点的（子 agent、工作流、后台命令）给了 onNode 时：点这一行在地图里打开那个节点
 */
export function StepRow({ v, onNode }: { v: StepView; onNode?: (node: string) => void }) {
  const { t } = useT();
  const [open, setOpen] = useState(false);
  // 有说明时显示说明（“查看 git 状态”），命令在展开里
  const more = !!v.desc || v.full !== v.target || v.target.length > 72;
  const body = (
    <>
      <span className="tstep-kind">{t(`tstep.${v.kind}`)}</span>
      {v.desc ? <span className="tstep-desc">{v.desc}</span> : <span className="tstep-target">{v.target}</span>}
      {v.n > 1 && <span className="tstep-n">×{v.n}</span>}
    </>
  );
  const node = v.node;
  if (node && onNode) {
    return (
      <li className="tstep">
        <button type="button" className="tstep-line" title={`${v.full}\n${t('amap.openNode')}`} onClick={() => onNode(node)}>
          {body}
          <span className="sr-only">{t('amap.openNode')}</span>
          <Icon name="users" size={12} className="tstep-map" />
        </button>
      </li>
    );
  }
  return (
    <li className={`tstep${open ? ' open' : ''}`}>
      {more
        ? <button type="button" className="tstep-line" title={open ? undefined : v.full} aria-expanded={open} onClick={() => setOpen(!open)}>{body}</button>
        : <div className="tstep-line" title={v.full}>{body}</div>}
      {open && <pre className="tstep-full">{v.full}</pre>}
    </li>
  );
}

/** 回复下面做成卡片的新文件：直接打开看的成果（文档、图片、表格、网页、音视频），代码和构建输出不算 */
const KEY_EXT = /\.(md|markdown|pdf|docx?|pptx?|xlsx?|csv|tsv|png|jpe?g|gif|webp|svg|html?|mp4|webm|mov|mp3|wav)$/i;
const isKeyFile = (path: string) => KEY_EXT.test(path);
const MAX_KEY_FILES = 3;
/** 改动文件卡片里先列这么多个，其余的点“再显示”才列 */
const SHOW_FILES = 3;

type ChangedFile = { path: string; added: number; removed: number; new?: boolean };

/** 这次运行改动的文件：一张卡片（像 Claude 那样）。标题是数量和增删的行数、“查看改动”；下面每行一个文件 */
function FilesCard({ files, running }: { files: ChangedFile[]; running: boolean }) {
  const { t } = useT();
  const preview = useContext(PreviewContext);
  const [all, setAll] = useState(false);
  const added = files.reduce((n, f) => n + f.added, 0);
  const removed = files.reduce((n, f) => n + f.removed, 0);
  const shown = all ? files : files.slice(0, SHOW_FILES);
  return (
    <div className="files-card">
      <div className="files-card-head">
        <span className="files-card-title">{plural(t('msg.filesChanged', { n: files.length }), files.length)}</span>
        {added > 0 && <span className="add">+{added}</span>}
        {removed > 0 && <span className="del">−{removed}</span>}
        {/* 运行中改动还在变：等结束了再看 */}
        {preview.showChanges && !running && (
          <button type="button" className="link-btn files-card-view" onClick={preview.showChanges}>{t('msg.viewChanges')}</button>
        )}
      </div>
      <ul className="files-card-list">
        {shown.map((f) => {
          const cut = f.path.lastIndexOf('/');
          return (
            <li key={f.path}>
              <button type="button" className="files-card-row" title={`${f.path}\n${t('msg.openFile')}`} disabled={!preview.openFile} onClick={() => preview.openFile?.(f.path)}>
                <Icon name={isKeyFile(f.path) ? 'file' : 'code'} size={13} className="files-card-icon" />
                <span className="files-card-name">{f.path.slice(cut + 1)}</span>
                {/* 文件夹太长时从开头省略：外层 rtl 让省略号在左边，里面的 bdi 保持从左到右（.github、@types 的符号不跑到另一头） */}
                {cut > 0 && <span className="files-card-dir"><bdi dir="ltr">{f.path.slice(0, cut)}</bdi></span>}
                <span className="files-card-stat">
                  {f.new && <span className="files-card-new">{t('msg.fileNew')}</span>}
                  {f.added > 0 && <span className="add">+{f.added}</span>}
                  {f.removed > 0 && <span className="del">−{f.removed}</span>}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      {files.length > SHOW_FILES && (
        <button type="button" className="link-btn files-card-more" aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? t('msg.showFewerFiles') : t('msg.showMoreFiles', { n: files.length - SHOW_FILES })}
        </button>
      )}
    </div>
  );
}

/** agent 的待办列表：做完的打勾，正在做的转圈（运行中）或实心点，没开始的空心圈 */
function PlanList({ items, running }: { items: PlanItem[]; running: boolean }) {
  const { t } = useT();
  const done = items.filter((i) => i.status === 'done').length;
  return (
    <div className="plan-list" role="group" aria-label={t('msg.plan', { done, n: items.length })}>
      <ul>
        {items.map((it, i) => (
          <li key={i} className={`plan-item is-${it.status}`}>
            <span className="plan-mark" aria-hidden="true">
              {it.status === 'done' ? <Icon name="check" size={10} /> : it.status === 'active' && running ? <span className="spinner" /> : null}
            </span>
            <span className="plan-text">{it.text}</span>
            <span className="sr-only">{t(`msg.planStatus.${it.status}`)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** 运行中还没取出来的 aga-question / aga-next 代码块不显示 */
const hideBlocks = (s: string) => s.replace(/```aga-(?:question|next|title)[\s\S]*?(?:```|$)/g, '').trimEnd();
/** 结束了的回复里，aga-next / aga-title 也不显示（旧版本只去掉了第一个，回复了几轮时会留下后面的） */
const DONE_BLOCKS = /\n*^ {0,3}```aga-(?:next|title)[^\n]*\n[\s\S]*?^ {0,3}```[ \t]*$\n*/gm;
const hideDoneBlocks = (s: string) => (s.includes('```aga-') ? s.replace(DONE_BLOCKS, '\n\n').trim() : s);

/**
 * WSL / SSH 项目里的错误码（wsl-missing、ssh-login 等）翻译成一句话；
 * 命令行 agent 没找到时带上在 Linux 里的安装命令和登录命令。不是已知的错误码时返回 null
 */
function envErrorText(t: ReturnType<typeof useT>['t'], m: Pick<AgentMessage, 'agent' | 'error'>): string | null {
  const code = m.error ?? '';
  if (!/^(wsl|ssh)-[\w-]+$/.test(code)) return null;
  const cli = entryOf(m.agent);
  if ((code === 'wsl-missing' || code === 'ssh-missing') && cli?.cli) {
    // 登录命令带上登录参数（cursor-agent login、opencode auth login）
    return t(`err.${code}-cli`, { install: installHint(cli, 'linux'), cmd: [cli.cli.commands[0], ...cli.cli.login].join(' ') });
  }
  const msg = t(`err.${code}`);
  return msg === `err.${code}` ? null : msg;
}

/**
 * 运行前发现 Antigravity 没登录：登录命令（可以复制），和一个“打开终端登录”的按钮。
 * VS Code 里在它自己的终端里运行（能粘贴验证码）；桌面版、浏览器里由 AGA 开一个终端窗口。SSH 项目只给命令
 */
function SignInBox({ task, m, notify }: { task: Task; m: AgentMessage; notify: Notify }) {
  const { t } = useT();
  const [copied, setCopied] = useState(false);
  const onErr = useErr(notify);
  const s = m.signIn!;
  const open = () => {
    if (!s.run) return;
    if (signInInHost(s.run.file, s.run.args)) return;
    api.signIn(task.id, m.id).catch(onErr);
  };
  return (
    <div className="signin-box">
      <div className="login-cmd">
        <code className="mono small grow">{s.text}</code>
        <button type="button" className="btn sm" onClick={() => { copyText(s.text); setCopied(true); setTimeout(() => setCopied(false), 1500); }}>
          <Icon name={copied ? 'check' : 'copy'} size={13} />{copied ? t('settings.copied') : t('settings.copy')}
        </button>
      </div>
      <div className="signin-row">
        {s.run && <button type="button" className="btn sm primary" onClick={open}><Icon name="terminal" size={13} />{t('msg.signin.open')}</button>}
        <span className="small muted">{t('msg.signin.then')}</span>
      </div>
    </div>
  );
}

export function AgentBlock({ task, m, notify, compact }: { task: Task; m: AgentMessage; notify: Notify; compact?: boolean }) {
  const { t } = useT();
  const running = m.status === 'running';
  const now = useNow(running);
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [resuming, setResuming] = useState(false);
  const onErr = useErr(notify);
  const modelName = useModelName();
  // 操作记录：剥掉 shell 外壳、按种类起名字、路径显示成项目里的相对路径
  const steps = useMemo(() => describeSteps(m.tools, pathRoots(task)), [m.tools, m.tools.length, task.agentCwd, task.cwd, task.env?.path, task.worktree?.dir]);
  const resumable = !compact && canResume(task, m);
  const resume = () => {
    setResuming(true);
    api.resume(task.id).catch(onErr).finally(() => setResuming(false));
  };
  const preview = useContext(PreviewContext);
  // agent 地图：这条消息启动了子 agent 时，“工作了多久”旁边一个小标签
  const openMap = useContext(AgentMapContext);
  const sub = mapCount(m);
  const denied = m.warnings.filter((w) => w.startsWith('denied:')).map((w) => w.slice(7).trim()).filter(Boolean);
  const fastOff = m.warnings.find((w) => w.startsWith('fast-unavailable:'))?.slice(17);
  // 已知的提示（例如 wsl-windows-cli）显示成一句话，其他原样显示
  const otherWarnings = m.warnings.filter((w) => !w.startsWith('denied:') && !w.startsWith('fast-unavailable:'))
    // Codex 没找到系统的 bubblewrap（Linux）：换成一句短的，指到设置
    .map((w) => (/could not find bubblewrap/i.test(w) ? t('warn.cxBwrap')
      : w.startsWith('model-unavailable:') ? t('warn.modelUnavailable', { model: w.slice(18) })
      // ACP 的提示带冒号（acp-config:model、acp-stop:refusal）
      : /^[\w:-]+$/.test(w) && t(`warn.${w}`) !== `warn.${w}` ? t(`warn.${w}`) : w));
  const showText = !(m.role === 'review' && m.review && m.review.verdict !== 'unparsed');
  const dur = fmtDur((m.endedAt ?? now) - m.at);

  let errText: string | null = null;
  if (m.status === 'error') {
    // 用户自己添加的 ACP agent：删掉了就说删掉了；找不到命令说去设置里检查（不说装桌面软件、命令行工具）
    if (m.error === 'missing' && isUserAgentId(m.agent)) errText = t(!userAgentOf(m.agent) || userAgentOf(m.agent)?.removed ? 'acp.e.not-found' : 'acp.err.notFoundRun');
    // 安装方法是命令（命令行 agent；原生 Linux 上的 Claude Code、Codex）：说装命令行工具，不说装桌面软件（和设置里一样）
    else if (m.error === 'missing') {
      const e = entryOf(m.agent);
      errText = t((e ? !/^https?:/.test(installHint(e, hostPlatform())) : onPosixHost()) ? 'msg.err.missingCli' : 'msg.err.missing');
    }
    else if (m.error === 'no-node') errText = t('err.no-node');
    else if (m.error === 'denied') errText = t('msg.err.denied');
    else if (m.error === 'wsl-path') errText = t('msg.err.wslPath');
    else if (m.error === 'ag-signin') errText = t(`msg.err.agSignin.${m.signIn?.where ?? 'local'}`, { place: m.signIn?.place ?? '' });
    else if (LOGGED_OUT_RE.test(m.error ?? '') || /\/login/i.test(m.error ?? '')) errText = t('msg.err.loggedOut');
    // ACP agent 的错误码（acp-init-timeout、cancelled 等）
    else if (/^(acp-[\w-]+|cancelled)$/.test(m.error ?? '') && t(`err.${m.error}`) !== `err.${m.error}`) errText = t(`err.${m.error}`);
    else errText = envErrorText(t, m) ?? m.error ?? t('status.error');
  }
  // 模型写列表里的名字（sonnet → Sonnet 4.6）；没记模型（当时用默认）时不写，默认后来可能变了
  // 导入的历史会话（hist）：没有角色、模型、用时可说（是从 agent 软件的记录转换来的），只留回复和操作记录
  const hist = !!m.hist;
  const meta = hist ? '' : [t(`role.${m.role}`), m.model ? modelName(m.agent, m.model).name : '', m.effort].filter(Boolean).join(' · ');
  const nOps = steps.reduce((n, s) => n + s.n, 0);
  // 只把关键的放出来：新建的文档、图片、表格这类成果（最多 3 个）显示成卡片；
  // 其他改动都在下面的改动文件卡片里（FilesCard：数量、增删行数、每个文件一行）
  const newFiles = (m.files ?? []).filter((f) => f.status === 'new');
  const keyFiles = newFiles.filter((f) => isKeyFile(f.path)).slice(0, MAX_KEY_FILES);
  const isKey = new Set(keyFiles.map((f) => f.path));
  const isNew = new Set(newFiles.map((f) => f.path));
  // 有 files 时（新版本记录的）只显示这次运行动过的文件；diff 是相对 HEAD 的，会带上之前没提交的改动
  const touchedSet = m.files ? new Set(m.files.map((f) => f.path)) : null;
  // 新文件的行数（diff 里带着没跟踪的文件）
  const stat = new Map((m.diffStat ?? []).map((f) => [f.path, f]));
  const changed: { path: string; added: number; removed: number; new?: boolean }[] = [
    ...newFiles.filter((f) => !isKey.has(f.path)).map((f) => ({ path: f.path, added: stat.get(f.path)?.added ?? 0, removed: 0, new: true })),
    ...(m.diffStat?.length
      ? m.diffStat.filter((f) => !isNew.has(f.path) && (!touchedSet || touchedSet.has(f.path)))
      : (m.files ?? []).filter((f) => f.status === 'modified').map((f) => ({ path: f.path, added: 0, removed: 0 }))),
  ];

  return (
    <div className="agent-msg" data-msg={m.id}>
      {!compact && (
        <div className="who">
          <AgentIcon agent={m.agent} size={20} />
          <b>{agentName(m.agent)}</b>
          <span className="muted small">{meta}</span>
          {m.fast && <span className="msg-fast" title={t('msg.fast')}><Icon name="boltFill" size={11} />{t('msg.fast')}</span>}
          {m.ultracode && <span className="msg-fast" title={t('msg.ultracode')}><Icon name="orchestrate" size={11} />{t('msg.ultracode')}</span>}
          {m.step != null && <span className="step-tag">{m.step + 1}</span>}
          {m.branch && <span className="branch-tag" title={t('msg.branchHint')}><Icon name="branch" size={12} />{t('msg.branch', { letter: String.fromCharCode(65 + m.branch.index), n: m.branch.of })}</span>}
        </div>
      )}
      {(!hist || steps.length > 0) && <div className="worked-row">
        <button type="button" className="worked" aria-expanded={open} onClick={() => setOpen(!open)}>
          {running && <span className="spinner" aria-hidden="true" />}
          {hist ? t('msg.ops', { n: nOps })
            : running ? t('msg.working', { t: dur }) : m.status === 'stopped' ? `${t('status.stopped')} · ${dur}` : t('msg.worked', { t: dur })}
          {!hist && steps.length > 0 && <span className="muted"> · {t('msg.ops', { n: nOps })}</span>}
          <Icon name={open ? 'chevronDown' : 'chevronRight'} size={12} />
        </button>
        {openMap && sub.total > 0 && (
          <button type="button" className={`resume-btn map-chip${sub.running ? ' is-live' : ''}`} title={t('amap.open')} onClick={() => openMap(m.id)}>
            <Icon name="users" size={12} />
            <span>{plural(sub.running ? t('amap.countRunning', { n: sub.total, r: sub.running }) : t('amap.count', { n: sub.total }), sub.total)}</span>
          </button>
        )}
        {resumable && !hist && (
          <button type="button" className="resume-btn" title={t('msg.resumeHint')} disabled={resuming} onClick={resume}>
            <Icon name="play" size={10} />{t('msg.resume')}
          </button>
        )}
      </div>}
      {open && (
        <ul className="tsteps">
          {steps.length === 0 && <li className="tstep muted">—</li>}
          {steps.map((v, i) => <StepRow key={i} v={v} onNode={openMap && v.node && m.agents?.some((n) => n.id === v.node) ? (node) => openMap(m.id, node) : undefined} />)}
        </ul>
      )}
      {(m.approvals ?? []).map((a) => <ApprovalCard key={a.id} task={task} agent={m.agent} a={a} onErr={onErr} />)}
      {showText && m.text && <Markdown text={running ? hideBlocks(m.text) : hideDoneBlocks(m.text)} />}
      {running && !m.text && <span className="muted">{t('msg.thinking')}</span>}
      {m.plan && m.plan.length > 0 && <PlanList items={m.plan} running={running} />}
      {m.question && <QuestionCard task={task} m={m} q={m.question} onErr={onErr} />}
      {fastOff && <div className="warn-line">{t('msg.fastUnavailable', { why: fastOff })}</div>}
      {denied.length > 0 && <div className="warn-line">{t('msg.denied', { what: denied.join(', ') })}</div>}
      {otherWarnings.slice(0, 2).map((w, i) => <div key={i} className="warn-line">{w}</div>)}
      {errText && <div className="err-box">{errText}</div>}
      {m.status === 'error' && m.error === 'ag-signin' && m.signIn && <SignInBox task={task} m={m} notify={notify} />}
      {keyFiles.length > 0 && (
        <div className="file-cards">
          {keyFiles.map((f) => <FileCard key={f.path} task={task} file={f} onPreview={preview.openFile} />)}
        </div>
      )}
      {changed.length > 0 && <FilesCard files={changed} running={running} />}
      {m.role === 'review' && m.review && <ReviewCard task={task} m={m} onErr={onErr} />}
      {!running && m.text && showText && (
        <div className="msg-actions">
          <button type="button" className="icon-btn" title={copied ? t('msg.copied') : t('msg.copy')} aria-label={t('msg.copy')}
            onClick={() => { copyText(hideDoneBlocks(m.text)); setCopied(true); window.setTimeout(() => setCopied(false), 1500); }}>
            <Icon name={copied ? 'check' : 'copy'} size={14} />
          </button>
        </div>
      )}
    </div>
  );
}

// ---------- 授权请求 ----------

function ApprovalCard({ task, agent, a, onErr }: { task: Task; agent: AgentId; a: ApprovalRequest; onErr: (e: unknown) => void }) {
  const { t } = useT();
  const decide = (d: 'accept' | 'acceptForSession' | 'decline') => api.approve(task.id, a.id, d).catch(onErr);
  // scope step（ACP agent）：“都允许”只管这一步剩下的
  const step = a.scope === 'step';
  const doneLabel = a.state === 'accept' ? t('approval.accepted') : a.state === 'acceptForSession' ? t(step ? 'approval.acceptedStep' : 'approval.acceptedSession') : t('approval.declined');
  return (
    <div className={`approval${a.state === 'pending' ? ' pending' : ''}`}>
      <div className="approval-title"><Icon name="hand" size={15} />{t(approvalTitleKey(a), { agent: agentName(agent) })}</div>
      {/* agent 自己写的标题：纯文字，和下面的内容一样时不重复 */}
      {a.title && a.title !== a.detail && <div className="muted small approval-sub">{a.title}</div>}
      {a.detail && <pre className="approval-detail">{a.detail}</pre>}
      {a.reason && <div className="muted small">{a.reason}</div>}
      {a.state === 'pending' ? (
        <div className="row-btns">
          <button type="button" className="btn primary" onClick={() => decide('accept')}>{t('approval.accept')}</button>
          <button type="button" className="btn soft" onClick={() => decide('acceptForSession')}>{t(step ? 'approval.acceptStep' : 'approval.acceptSession')}</button>
          <button type="button" className="btn" onClick={() => decide('decline')}>{t('approval.decline')}</button>
        </div>
      ) : <div className="muted small">{doneLabel}</div>}
    </div>
  );
}

// ---------- agent 的提问 ----------

function QuestionCard({ task, m, q, onErr }: { task: Task; m: AgentMessage; q: AgentQuestion; onErr: (e: unknown) => void }) {
  const { t } = useT();
  const [picked, setPicked] = useState<string[]>([]);
  const [other, setOther] = useState('');
  const [otherOpen, setOtherOpen] = useState(false);
  const [sending, setSending] = useState(false);
  const send = async (answer: string) => {
    if (!answer.trim() || sending) return;
    setSending(true);
    await api.answer(task.id, m.id, answer.trim()).catch(onErr);
    setSending(false);
  };
  if (q.answer) {
    return (
      <div className="question done">
        <div className="question-q"><Icon name="question" size={15} />{q.question}</div>
        <div className="muted small">{t('question.answered', { a: q.answer })}</div>
      </div>
    );
  }
  return (
    <div className="question">
      <div className="question-q"><Icon name="question" size={15} />{q.question}</div>
      <div className="question-opts">
        {q.options.map((o) => {
          const on = picked.includes(o.label);
          return (
            <button key={o.label} type="button" className={`q-opt${on ? ' on' : ''}`} disabled={sending} aria-pressed={q.multi ? on : undefined}
              onClick={() => (q.multi ? setPicked(on ? picked.filter((x) => x !== o.label) : [...picked, o.label]) : send(o.label))}>
              <span className="q-label">{o.label}</span>
              {o.description && <span className="q-desc">{o.description}</span>}
            </button>
          );
        })}
        {!otherOpen && <button type="button" className="q-opt ghost" onClick={() => setOtherOpen(true)}><span className="q-label">{t('question.other')}</span></button>}
      </div>
      {otherOpen && (
        <form className="row" onSubmit={(e) => { e.preventDefault(); send(other); }}>
          <input className="input grow" autoFocus value={other} onChange={(e) => setOther(e.target.value)} placeholder={t('question.placeholder')} />
          <button type="submit" className="btn primary" disabled={!other.trim() || sending}>{t('question.send')}</button>
        </form>
      )}
      {q.multi && picked.length > 0 && (
        <div><button type="button" className="btn primary" disabled={sending} onClick={() => send(picked.join(', '))}>{t('question.confirm')}</button></div>
      )}
    </div>
  );
}

// ---------- 流程概览 ----------

/**
 * 步骤小标签（静态的一排）：[图标] 模型 · 角色，段之间用小箭头，并行的几步放在一组里（×N）。
 * compact：只显示图标和角色。可选：onStep 点某一步；current 高亮；dots 角色圆点；status 每一步的运行状态。
 * 需要连线和接力棒动画时用 RelayRail。
 */
export function StepPills({ steps, compact, onStep, current, dots, status, ran }: {
  steps: FlowStep[]; compact?: boolean; onStep?: (i: number) => void; current?: number; dots?: boolean;
  status?: Record<number, RailStatus>;
  /** 跑过的步骤实际用的模型（按下标） */
  ran?: Record<number, string>;
}) {
  const { t } = useT();
  const pill = (s: FlowStep, i: number) => (
    <StepPill key={i} step={s} index={i} compact={compact} dot={dots} current={current === i} ran={ran?.[i]}
      status={status ? status[i] ?? 'pending' : undefined} onClick={onStep ? () => onStep(i) : undefined} />
  );
  return (
    <span className={`step-pills${compact ? ' compact' : ''}`}>
      {stagesOf(steps).map((g, k) => (
        <span key={g.start} className="relay-stage">
          {k > 0 && <StepArrow />}
          {g.steps.length > 1
            ? <span className="step-par" title={t('flows.parallel')}>{g.steps.map((s, j) => pill(s, g.start + j))}<span className="par-n">×{g.steps.length}</span></span>
            : pill(g.steps[0], g.start)}
        </span>
      ))}
    </span>
  );
}

/** ran：这次运行里跑过的步骤实际用的模型（按下标） */
export function FlowBlock({ f, ran }: { f: FlowMessage; ran?: Record<number, string> }) {
  const { t, lang } = useT();
  const loops = f.steps.some((s) => s.loopTo != null);
  return (
    <div className="flow-msg">
      <div className="flow-msg-head" title={flowSentence(f.steps, f.maxLoops, lang)}>
        <Icon name="route" size={14} />
        <span>{f.name ? `${t('flowmsg.manual')} · ${f.name}` : f.source === 'auto' ? t('flowmsg.auto') : t('flowmsg.manual')}</span>
        {/* 几条循环次数不同时说最多的那条 */}
        {loops && <span className="muted">· {t('flowmsg.loops', { n: maxLoopOf(f.steps, f.maxLoops) })}</span>}
      </div>
      <StepPills steps={f.steps} ran={ran} />
    </div>
  );
}

// ---------- 审查意见 ----------

function executorBefore(task: Task, m: Message): AgentId | undefined {
  const idx = task.messages.indexOf(m);
  for (let i = idx - 1; i >= 0; i--) {
    const x = task.messages[i];
    if (x.kind === 'agent' && x.role === 'exec') return x.agent;
  }
  return undefined;
}

/** 评审等级的小圆点：继续 = ok，返工 / 问你 = warn，停止 = err */
const verdictDot = (a?: string) => (a === 'stop' ? 'err' : a === 'loop' || a === 'ask' ? 'warn' : 'ok');

function ReviewCard({ task, m, onErr }: { task: Task; m: AgentMessage; onErr: (e: unknown) => void }) {
  const { t } = useT();
  const r = m.review!;
  const executor = executorBefore(task, m);
  const open = r.items.filter((i) => i.state === 'open');
  const act = (itemId: string | null, action: 'fix' | 'ignore' | 'rereview') => api.reviewAction(task.id, m.id, itemId, action).catch(onErr);

  if (r.verdict === 'unparsed') return <div className="muted small">{t('review.unparsed')}</div>;
  return (
    <div className="card">
      {(r.levelName || r.pick != null) && (
        <div className="review-verdict">
          {r.pick != null && <span className="verdict-pick"><Icon name="check" size={14} className="menu-check" />{t('review.picked', { letter: String.fromCharCode(65 + r.pick) })}</span>}
          {r.levelName && <span className="verdict-level"><span className={`dot ${verdictDot(r.action)}`} />{r.levelName}</span>}
          {r.action && r.levelName && <span className="muted small">→ {t(`goal.action.${r.action}`)}</span>}
        </div>
      )}
      {r.summary && (
        <div className="review-item review-summary">
          <div className="row review-summary-head"><Icon name="review" size={14} /><span className="small">{t('review.summary')}</span></div>
          <Markdown text={r.summary} />
        </div>
      )}
      {r.items.length === 0 && (
        <div className="review-item"><div className="row"><span className="dot ok" /><span>{t('review.pass')}</span></div></div>
      )}
      {r.items.map((it) => <ReviewRow key={it.id} it={it} executor={executor} act={act} />)}
      {(open.length > 1 || r.items.some((i) => i.state === 'sent')) && (
        <div className="card-foot">
          {open.length > 1 && executor && (
            <button type="button" className="btn soft" onClick={() => act(null, 'fix')}>
              <AgentIcon agent={executor} size={14} />{t('review.fixAll', { agent: agentName(executor) })}
            </button>
          )}
          {open.length === 0 && r.items.some((i) => i.state === 'sent') && (
            <button type="button" className="btn" onClick={() => act(null, 'rereview')}>{t('review.rereview', { agent: agentName(m.agent) })}</button>
          )}
        </div>
      )}
    </div>
  );
}

function ReviewRow({ it, executor, act }: { it: ReviewItem; executor?: AgentId; act: (id: string | null, a: 'fix' | 'ignore') => void }) {
  const { t } = useT();
  return (
    <div className={`review-item${it.state !== 'open' ? ' done' : ''}`}>
      <div className="row">
        <span className={`pill ${it.severity}`}>{t(`review.${it.severity}`)}</span>
        <span className="strong">{it.title}</span>
        {it.file && <span className="mono muted small">{it.file}{it.line ? `:${it.line}` : ''}</span>}
      </div>
      {it.detail && <Markdown text={it.detail} />}
      <div className="row">
        {it.state === 'open' && executor && (
          <>
            <button type="button" className="btn soft" onClick={() => act(it.id, 'fix')}>
              <AgentIcon agent={executor} size={14} />{t('review.fix', { agent: agentName(executor) })}
            </button>
            <button type="button" className="btn" onClick={() => act(it.id, 'ignore')}>{t('review.ignore')}</button>
          </>
        )}
        {it.state === 'sent' && <span className="muted small">{t('review.sent')}</span>}
        {it.state === 'ignored' && <span className="muted small">{t('review.ignored')}</span>}
      </div>
    </div>
  );
}

// ---------- 并行对比 ----------

export function CompareBlock({ task, c, reviewer, notify }: { task: Task; c: CompareMessage; reviewer: AgentId | null; notify: Notify }) {
  const { t } = useT();
  const onErr = useErr(notify);
  const byAgent = new Map<AgentId, AgentMessage[]>();
  for (const m of task.messages) {
    if (m.kind === 'agent' && m.compareId === c.id) byAgent.set(m.agent, [...(byAgent.get(m.agent) ?? []), m]);
  }
  const latest = c.agents.map((a) => byAgent.get(a)?.at(-1));
  const doneCount = latest.filter((m) => m?.status === 'done').length;
  const anyRunning = latest.some((m) => m?.status === 'running');

  return (
    <div className="compare">
      <div className="muted small compare-title">{t('compare.title', { n: c.agents.length })}</div>
      <div className="compare-grid">
        {c.agents.map((a) => {
          const list = byAgent.get(a) ?? [];
          const last = list.at(-1);
          return (
            <section key={a} className={`compare-col${c.chosen === a ? ' chosen' : ''}`}>
              <div className="head">
                <AgentIcon agent={a} size={20} />
                <b className="grow">{agentName(a)}</b>
                {c.chosen === a && <span className="chosen-mark"><Icon name="check" size={14} className="menu-check" />{t('compare.chosen')}</span>}
              </div>
              <div className="bodytxt">
                {list.map((m, i) => (
                  <div key={m.id}>
                    {list.length > 1 && <div className="muted small round-label">{t('compare.round', { n: i + 1 })}</div>}
                    <AgentBlock task={task} m={m} notify={notify} compact />
                  </div>
                ))}
              </div>
              {!c.chosen && last?.status === 'done' && (
                <div className="foot">
                  <button type="button" className="btn primary" onClick={() => api.adopt(task.id, c.id, a, reviewer).catch(onErr)}>{t('compare.adopt')}</button>
                </div>
              )}
            </section>
          );
        })}
      </div>
      {!c.chosen && doneCount >= 2 && !anyRunning && (
        <div><button type="button" className="btn soft" onClick={() => api.crossReview(task.id, c.id).catch(onErr)}>{t('compare.cross')}</button></div>
      )}
    </div>
  );
}
