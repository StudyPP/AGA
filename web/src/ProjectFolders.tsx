// 项目的工作文件夹：主文件夹以外，agent 也能读取和修改的文件夹（像 Claude Code 的 --add-dir）。
// 任务仍从主文件夹开始；从侧栏项目的 ⋯ 菜单打开，有额外文件夹时首页卡片下面也有一行入口。
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { HISTORY_CAP, PROJECT_FOLDERS_MAX, type ProjectFolderError } from '../../shared/types.ts';
import { folderName } from '../../shared/projectFolders.ts';
import { api, ApiError } from './api.ts';
import { hostCan, pickFolderInHost } from './embed.ts';
import { errorText, useT, type T } from './i18n.ts';
import { Icon, Modal, desktop, sshHostOf } from './ui.tsx';
import './projfolders.css';

/** 服务端的错误码 → 文案键（写成表：服务端加了新码时 tsc 提醒这里也要加） */
const ERR_KEYS: Record<ProjectFolderError, string> = {
  'bad-path': 'pf.err.bad-path',
  missing: 'pf.err.missing',
  'same-as-project': 'pf.err.same-as-project',
  'inside-project': 'pf.err.inside-project',
  'contains-project': 'pf.err.contains-project',
  duplicate: 'pf.err.duplicate',
  'other-env': 'pf.err.other-env',
  'too-many': 'pf.err.too-many',
  'no-such-project': 'pf.err.no-such-project',
};

/** 工作文件夹接口的错误 → 一句话；folder = 出错的那一个（有时有） */
export function folderErrorText(t: T, code: string, folder?: string): string {
  const key = (ERR_KEYS as Record<string, string>)[code];
  if (!key) return errorText(t, code);
  return t(key, { name: folder ? folderName(folder) : '', n: PROJECT_FOLDERS_MAX }).trim();
}

/** 上一级文件夹（选择器从这里开始：要加的多半是主文件夹旁边的）；C:\x → C:\ */
function parentOf(p: string): string {
  const up = p.replace(/[\\/]+$/, '').replace(/[\\/][^\\/]*$/, '');
  if (/^[A-Za-z]:$/.test(up)) return `${up}\\`;
  return up || p;
}

/** 远程主机上的文件夹列表（点进子文件夹 / ..）：新建项目和工作文件夹共用 */
export function RemoteDirs({ host, browse, onGo, label }: {
  host: string; browse: { path: string; dirs: string[] }; onGo: (path: string) => void; label: string;
}) {
  const { t } = useT();
  return (
    <div className="remote-dirs" role="listbox" aria-label={label}>
      <div className="mono small muted ellipsis">{host}:{browse.path}</div>
      {browse.path !== '/' && (
        <button type="button" className="remote-dir" onClick={() => onGo(browse.path.replace(/\/[^/]+\/?$/, '') || '/')}><Icon name="folder" size={13} />..</button>
      )}
      {browse.dirs.map((d) => (
        <button key={d} type="button" className="remote-dir" onClick={() => onGo(`${browse.path.replace(/\/$/, '')}/${d}`)}><Icon name="folder" size={13} />{d}</button>
      ))}
      {browse.dirs.length === 0 && <span className="small muted">{t('newProject.sshEmpty')}</span>}
    </div>
  );
}

/**
 * 首页卡片下面那一行“还用到 · lib, docs　编辑”：有额外文件夹时才显示，点了打开工作文件夹对话框。
 * 放在 .pc-wrap 里（样式借说明卡片的 .pc-instr）
 */
export function FoldersLine({ folders, onOpen }: { folders: string[]; onOpen: () => void }) {
  const { t } = useT();
  if (!folders.length) return null;
  return (
    <button type="button" className="project-card pc-instr pc-folders" aria-haspopup="dialog" title={folders.join('\n')} onClick={onOpen}>
      <Icon name="folderPlus" size={15} className="pc-icon" />
      <span className="pc-instr-title">{t('pf.alsoUsing')}<span className="pc-instr-file"> · {folders.map(folderName).join(', ')}</span></span>
      <span className="spacer" />
      <span className="pc-instr-note">{t('pf.edit')}</span>
    </button>
  );
}

/**
 * VS Code 侧边栏首页的一行：导入这个项目以前在 Claude Code、Codex、Antigravity 里的会话（还没有任务时才显示，
 * 以后在顶上的任务菜单里）。样子和上面那行一样。agents：后面小字写的软件名（装了的、能导入的，App 里算好）
 */
export function HistoryLine({ busy, onImport, agents }: { busy: boolean; onImport: () => void; agents: string }) {
  const { t } = useT();
  return (
    <button type="button" className="project-card pc-instr pc-history" aria-disabled={busy || undefined}
      title={busy ? t('side.importingHistory') : t('side.importHistoryHint', { cap: HISTORY_CAP })} onClick={() => { if (!busy) onImport(); }}>
      <Icon name="clock" size={15} className="pc-icon" />
      <span className="pc-instr-title">{busy ? t('side.importingHistory') : t('hist.embedLine')}</span>
      <span className="spacer" />
      {!busy && <span className="pc-instr-note">{agents}</span>}
    </button>
  );
}

/** 一行文件夹：图标、名字、完整路径 */
function FolderRow({ path, children }: { path: string; children?: ReactNode }) {
  return (
    <div className="pf-row">
      <Icon name="folder" size={16} className="pf-icon" />
      <span className="pf-text">
        <span className="pf-name ellipsis">{folderName(path)}</span>
        <span className="pf-path mono small muted ellipsis" title={path}>{path}</span>
      </span>
      {children}
    </div>
  );
}

/**
 * 工作文件夹对话框。project = 主文件夹（agentCwd，和 settings.projects 里一样）；folders = 现在存着的额外文件夹。
 * 每次添加 / 移除马上存（列表先变，失败了退回去并在下面说原因）。
 */
export function ProjectFoldersDialog({ project, folders, onClose, notify, ensureProject, pickFrom }: {
  project: string; folders: string[]; onClose: () => void; notify: (m: string) => void;
  /** 选文件夹从哪儿的上一级开始（VS Code 里给它自己的写法：远程 WSL 窗口里 agentCwd 是 \\wsl.localhost\…，它认不得） */
  pickFrom?: string;
  /** 存之前先做的事（VS Code 侧边栏：文件夹还不在项目列表里时先加进去，不然服务回 no-such-project） */
  ensureProject?: () => Promise<unknown>;
}) {
  const { t } = useT();
  const [list, setList] = useState(folders);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<{ text: string; folder?: string } | null>(null);
  const [browse, setBrowse] = useState<{ path: string; dirs: string[] } | null>(null);
  /** 正在选文件夹（浏览器里系统的对话框由本地服务弹出，页面还能点）：这时不能移除，也不再开第二个 */
  const [picking, setPicking] = useState(false);
  const host = sshHostOf(project);
  // 选文件夹要等一会儿：回来时按那时的列表加（不用点按钮时的旧列表）
  const listRef = useRef(list);
  listRef.current = list;
  const root = useRef<HTMLDivElement>(null);
  const addBtn = useRef<HTMLButtonElement>(null);
  /** 存完后焦点放到哪：数字 = 第几行的 ×（没有了就放到“添加文件夹”），'add' = “添加文件夹”，'this' = 远程浏览里的“添加这个文件夹” */
  const [refocus, setRefocus] = useState<number | 'add' | 'this' | null>(null);
  // 别处（另一个窗口）改了：跟上（自己正在存时不跟，免得闪回旧列表）
  const key = folders.join('\n');
  useEffect(() => { if (!busy) setList(folders); }, [key]);
  // 打开时焦点放在“添加文件夹”上（满了时放在“完成”上）
  useEffect(() => { (addBtn.current?.disabled ? root.current?.querySelector<HTMLElement>('.modal-foot .primary') : addBtn.current)?.focus(); }, []);
  // 移除后按钮没了、浏览远程时“添加文件夹”变灰：焦点挪到旁边，不掉到对话框后面
  useEffect(() => {
    if (refocus === null || busy) return;
    setRefocus(null);
    const xs = [...(root.current?.querySelectorAll<HTMLButtonElement>('.pf-row .icon-btn') ?? [])];
    const to = refocus === 'this' ? root.current?.querySelector<HTMLButtonElement>('.pf-browse .primary')
      : typeof refocus === 'number' && xs.length ? xs[Math.min(refocus, xs.length - 1)] : addBtn.current;
    if (to && !to.disabled) to.focus();
  }, [refocus, busy]);
  useEffect(() => { if (browse) root.current?.querySelector<HTMLElement>('.remote-dir, .pf-browse .btn')?.focus(); }, [browse?.path]);

  const fail = (e: unknown) => {
    const code = e instanceof ApiError ? e.message : String(e);
    const folder = e instanceof ApiError && typeof e.body?.folder === 'string' ? e.body.folder : undefined;
    setErr({ text: folderErrorText(t, code, folder), folder });
  };
  const save = async (next: string[]) => {
    const prev = listRef.current;
    setBusy(true); setErr(null); setList(next);
    try {
      if (ensureProject) await ensureProject();
      const r = await api.projectFolders(project, next);
      setList(Array.isArray(r.folders) ? r.folders : next);
      return true;
    } catch (e) { setList(prev); fail(e); return false; } finally { setBusy(false); }
  };
  // 存的时候按钮变灰、焦点会掉：存完（不管成没成）放回合适的地方
  const add = async (p: string) => {
    const ok = await save([...listRef.current, p]);
    if (ok) setBrowse(null);
    setRefocus(ok || !browse ? 'add' : 'this');
  };
  const remove = async (p: string) => {
    const i = listRef.current.indexOf(p);
    await save(listRef.current.filter((x) => x !== p));
    setRefocus(i);
  };

  /** 远程项目：在同一台主机上浏览 */
  const browseRemote = async (path: string) => {
    if (!host) return;
    try { setBrowse(await api.sshDirs(host, path)); } catch (e) { fail(e); }
  };
  const pick = async () => {
    if (picking) return;
    setErr(null);
    if (host) { browseRemote(parentOf(project.replace(/^ssh:\/\/[^/]+/i, '') || '/')); return; }
    setPicking(true);
    try {
      // 桌面应用用系统的文件夹对话框；VS Code 里用它自己的（远程窗口里浏览的是远程那台机器）；浏览器里由本地服务弹出
      // 旧版插件不认识 aga:pick-folder（多个窗口共用一个服务时会加载到新版界面）：照浏览器的办法，由本地服务弹
      const inHost = hostCan('pick-folder');
      if (!desktop && !inHost) notify(t('project.picking'));
      const p = desktop ? await desktop.pickFolder(parentOf(project))
        : inHost ? await pickFolderInHost(parentOf(pickFrom ?? project))
          : (await api.pickFolder()).path;
      if (p) await add(p);
      // VS Code 的文件夹对话框关掉后焦点回到页面本身：放回“添加文件夹”（桌面版的系统对话框自己会还回来）
      else if (inHost) setRefocus('add');
    } catch (e) { fail(e); } finally { setPicking(false); }
  };
  const full = list.length >= PROJECT_FOLDERS_MAX;

  return (
    <Modal open onClose={onClose} title={t('pf.title')} describedBy="pf-hint">
      <div className="pf-dialog" ref={root}>
        <div className="pf-section">
          <span className="pf-label">{t('pf.main')}</span>
          <FolderRow path={project} />
        </div>
        <div className="pf-section">
          <span className="pf-label">{t('pf.extra')}</span>
          {list.length === 0 && !browse && <span className="pf-empty small muted">{t('pf.empty')}</span>}
          {list.map((p) => (
            <FolderRow key={p} path={p}>
              <button type="button" className="icon-btn sm" disabled={busy || picking} aria-label={t('pf.remove', { name: folderName(p) })} title={t('pf.remove', { name: folderName(p) })}
                onClick={() => remove(p)}>
                <Icon name="x" size={13} />
              </button>
            </FolderRow>
          ))}
          {host && browse && (
            <div className="pf-browse">
              <RemoteDirs host={host} browse={browse} onGo={browseRemote} label={t('pf.add')} />
              <div className="row-btns">
                <span className="spacer" />
                <button type="button" className="btn sm" onClick={() => { setBrowse(null); setRefocus('add'); }}>{t('newProject.cancel')}</button>
                <button type="button" className="btn sm primary" disabled={busy} onClick={() => add(`ssh://${host}${browse.path}`)}>{t('pf.addThis')}</button>
              </div>
            </div>
          )}
        </div>
        {err && <span className="small err-text" role="alert" title={err.folder}>{err.text}</span>}
        <span id="pf-hint" className="small muted">{t('pf.hint', { main: folderName(project) })}</span>
        <div className="row-btns modal-foot">
          {/* 选文件夹时不变灰（焦点留在这里），只是点了没反应 */}
          <button ref={addBtn} type="button" className="btn" disabled={busy || full || !!browse} aria-disabled={picking || undefined} title={full ? folderErrorText(t, 'too-many') : undefined} onClick={pick}>
            <Icon name="plus" size={14} />{t('pf.add')}
          </button>
          <span className="spacer" />
          <button type="button" className="btn primary" onClick={onClose}>{t('pf.done')}</button>
        </div>
      </div>
    </Modal>
  );
}
