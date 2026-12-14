// 项目的额外文件夹：共用的检查、每次运行时的路径写法、提示、各引擎怎么带上、设置和运行的串联
import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, it } from 'node:test';
import type { AgentId, Settings } from '../shared/types.ts';
import { PROJECT_FOLDERS_MAX } from '../shared/types.ts';
import { foldersOf, folderPathOk, pathInside, pathKey, samePath } from '../shared/projectFolders.ts';
import { entryOf } from '../shared/agents.ts';
import type { EngineEvent, RunHandle, RunOptions } from '../server/engines.ts';
import { execFileSync } from 'node:child_process';
import { tempDir, makeRepo } from './helpers.ts';

process.env.AGA_HOME = tempDir('aga-pf-home-');
const { Orchestrator, ProjectFolderErr } = await import('../server/orchestrator.ts');
const { inWorktree, runDirs } = await import('../server/projectFolders.ts');
const { foldersNote, worktreeNote } = await import('../server/prompts.ts');
const { ADAPTERS, runEngine, cliAddDirArgs } = await import('../server/engines.ts');
const { codexWritableRoots } = await import('../server/codex-appserver.ts');
const { setRegistryReader } = await import('../server/claudeAuth.ts');
const { toLocalPath } = await import('../server/platform.ts');
setRegistryReader(async () => null);

const S = (projectFolders: unknown) => ({ projectFolders } as Pick<Settings, 'projectFolders'>);

describe('foldersOf / path helpers', () => {
  it('keeps only absolute strings, drops bad values, duplicates and the project itself, caps the list', () => {
    const p = 'C:\\work\\app';
    const list = [
      'C:\\work\\api', 'c:/WORK/api/', 7, null, '', 'relative/dir', 'C:\\x\u0001y', 'x'.repeat(2000), 'C:\\WORK\\APP',
      '\\\\wsl.localhost\\Ubuntu\\home\\me\\lib', '\\\\wsl$\\ubuntu\\home\\me\\lib', 'ssh://Box/srv/a', 'ssh://box/srv/a', 'ssh://box/srv/A', '/opt/x', '/opt/x/',
    ];
    assert.deepEqual(foldersOf(S({ [p]: list }), p), ['C:\\work\\api', '\\\\wsl.localhost\\Ubuntu\\home\\me\\lib', 'ssh://Box/srv/a', 'ssh://box/srv/A', '/opt/x']);
    assert.deepEqual(foldersOf(S({ [p]: 'C:\\a' }), p), []);
    assert.deepEqual(foldersOf(S(['C:\\a']), '0'), []);
    assert.deepEqual(foldersOf(S({}), p), []);
    assert.deepEqual(foldersOf(null, p), []);
    assert.deepEqual(foldersOf(S({ ['__proto__']: ['C:\\a'] }), 'toString'), []);
    const many = Array.from({ length: 30 }, (_, i) => `/data/d${i}`);
    assert.equal(foldersOf(S({ '/p': many }), '/p').length, PROJECT_FOLDERS_MAX);
  });

  it('compares Windows and UNC paths case-insensitively, posix and ssh paths case-sensitively', () => {
    assert.ok(samePath('C:\\Work\\App', 'c:/work/app/'));
    assert.ok(samePath('\\\\wsl$\\Ubuntu\\home', '\\\\WSL.LOCALHOST\\ubuntu\\home\\'));
    assert.ok(!samePath('/home/A', '/home/a'));
    assert.ok(samePath('ssh://Me@Box/srv', 'ssh://me@box/srv/'));
    assert.ok(!samePath('ssh://box/srv/A', 'ssh://box/srv/a'));
    assert.ok(pathInside('C:\\work', 'c:\\WORK\\app\\src'));
    assert.ok(!pathInside('C:\\work', 'C:\\workshop'));
    assert.ok(!pathInside('C:\\work', 'C:\\work'));
    assert.ok(pathInside('/', '/x'));
    assert.ok(pathInside('/a/b', '/a/b/../b/c'));
    assert.equal(pathKey('C:\\a\\.\\b\\..\\c'), 'c:/a/c');
    assert.ok(folderPathOk('ssh://host/x') && folderPathOk('\\\\srv\\share') && !folderPathOk('ssh://') && !folderPathOk('x/y'));
  });

  it('treats Windows aliases of a folder as the same folder or refuses them', () => {
    // 末尾的 . 和空格 Windows 会去掉
    assert.ok(samePath('C:\\work.', 'C:\\work'));
    assert.ok(pathInside('C:\\work. \\', 'C:\\work\\app'));
    assert.ok(samePath('\\\\srv\\share.\\x', '\\\\srv\\share\\x'));
    assert.ok(!samePath('/work.', '/work'), 'posix names keep their dots');
    // 设备路径、盘符的管理共享不收
    for (const x of ['\\\\?\\C:\\work', '\\\\.\\C:\\work', '//?/C:/work', '\\\\localhost\\C$\\work', '\\\\pc\\d$']) assert.ok(!folderPathOk(x), x);
    assert.ok(folderPathOk('\\\\srv\\share$\\x'), 'other hidden shares are fine');
  });
});

describe('extra folders in the run\'s path form', () => {
  const ident = (p: string) => p;
  const base = { cwd: '/work/app', windowsForm: false, toLocal: ident, toWin: ident };

  it('SSH: only folders on the same host, as remote paths', () => {
    const env = { kind: 'ssh' as const, host: 'me@box', path: '/srv/app' };
    assert.deepEqual(runDirs(['ssh://ME@box/srv/lib', 'ssh://other/srv/x', 'C:\\x', '/local'], { ...base, env, cwd: '/srv/app' }), ['/srv/lib']);
  });

  it('WSL: same distro → Linux path, Windows drive → /mnt, other distro skipped; AGA in the same distro uses its own paths', () => {
    const env = { kind: 'wsl' as const, distro: 'Ubuntu', path: '/home/me/app' };
    const dirs = ['\\\\wsl.localhost\\ubuntu\\home\\me\\lib', '\\\\wsl$\\Debian\\srv\\x', 'D:\\Shared\\Assets', 'ssh://box/x', '/opt/tools'];
    assert.deepEqual(runDirs(dirs, { ...base, env, cwd: env.path }), ['/home/me/lib', '/mnt/d/Shared/Assets']);
    assert.deepEqual(runDirs(dirs, { ...base, env, cwd: env.path, selfDistro: 'Ubuntu' }), ['/home/me/lib', '/mnt/d/Shared/Assets', '/opt/tools']);
  });

  it('Windows program: Windows form as stored; AGA-in-WSL local paths go through toWin', () => {
    const toWin = (p: string) => `W:${p}`;
    assert.deepEqual(runDirs(['C:\\lib', '\\\\wsl.localhost\\Ubuntu\\home\\x', 'ssh://box/x', '/home/y'], { ...base, cwd: 'C:\\app', windowsForm: true, toWin }),
      ['C:\\lib', '\\\\wsl.localhost\\Ubuntu\\home\\x', 'W:/home/y']);
  });

  it('native posix: local paths; AGA in WSL: UNC of its own distro and drives via toLocal, other distros skipped', () => {
    assert.deepEqual(runDirs(['/opt/lib', 'C:\\x', '\\\\wsl.localhost\\Ubuntu\\y'], base), ['/opt/lib']);
    const toLocal = (p: string) => (p.startsWith('C:') ? '/mnt/c/x' : p.startsWith('\\\\') ? '/y' : p);
    assert.deepEqual(runDirs(['/opt/lib', 'C:\\x', '\\\\wsl.localhost\\Ubuntu\\y', '\\\\wsl.localhost\\Debian\\z'], { ...base, selfDistro: 'Ubuntu', toLocal }),
      ['/opt/lib', '/mnt/c/x', '/y']);
  });

  it('skips folders that are the working folder, inside it, around it, or repeat each other', () => {
    assert.deepEqual(runDirs(['/work/app', '/work/app/sub', '/work', '/lib', '/lib/x', '/lib'], base), ['/lib']);
    assert.deepEqual(runDirs(['C:\\APP', 'C:\\lib'], { ...base, cwd: 'c:\\app', windowsForm: true }), ['C:\\lib']);
  });
});

describe('extra folders of a worktree task', () => {
  const m = (over: Partial<Parameters<typeof inWorktree>[1]> = {}) => ({
    top: '/repo', dir: '/wt/t1', toLocal: (p: string) => p, toStored: (p: string) => `S:${p}`, real: () => null, isDir: () => true, ...over,
  });

  it('maps folders inside the source repo to the copy, keeps the rest, drops what the copy lacks', () => {
    assert.deepEqual(inWorktree(['/repo/packages/shared', '/libs/x', 'ssh://box/srv', '/repository'], m()),
      ['S:/wt/t1/packages/shared', '/libs/x', 'ssh://box/srv', '/repository']);
    assert.deepEqual(inWorktree(['/repo/untracked', '/libs/x'], m({ isDir: (p) => !p.includes('untracked') })), ['/libs/x']);
  });

  it('follows symlinks on either side', () => {
    const real = (p: string) => (p === '/alias/shared' ? '/repo/shared' : p === '/repo' ? '/data/repo' : null);
    assert.deepEqual(inWorktree(['/alias/shared', '/data/repo/docs'], m({ real })), ['S:/wt/t1/shared', 'S:/wt/t1/docs']);
  });
});

describe('prompt notes', () => {
  it('lists the folders, says whether they may be edited, in both languages', () => {
    assert.equal(foldersNote('en', [], true), '');
    const w = foldersNote('en', ['/srv/lib', 'C:\\shared'], true);
    assert.match(w, /`\/srv\/lib`/);
    assert.match(w, /`C:\\shared`/);
    assert.match(w, /read and edit/);
    assert.match(foldersNote('en', ['/a'], false), /do not edit/);
    assert.match(foldersNote('zh', ['/a'], true), /可以直接读、改/);
    assert.match(foldersNote('zh', ['/a'], false), /不要改/);
  });

  it('the worktree note allows the extra folders only when there are some', () => {
    assert.doesNotMatch(worktreeNote('en', { branch: 'b', dir: '/wt' }), /extra folders/);
    assert.match(worktreeNote('en', { branch: 'b', dir: '/wt', extra: true }), /the extra folders listed below are fine/);
    assert.match(worktreeNote('zh', { branch: 'b', dir: '/wt', extra: true }), /额外文件夹可以/);
  });
});

describe('engine arguments', () => {
  it('Claude: one --add-dir per folder just before --disallowedTools; unchanged without folders', () => {
    const plain = ADAPTERS.cc.args({ write: true, prompt: 'x' });
    assert.deepEqual(ADAPTERS.cc.args({ write: true, prompt: 'x', addDirs: [] }), plain);
    const a = ADAPTERS.cc.args({ write: false, prompt: 'x', instructions: 'I', addDirs: ['/a b', 'C:\\c'] });
    assert.deepEqual(a.slice(-6), ['--add-dir', '/a b', '--add-dir', 'C:\\c', '--disallowedTools', 'AskUserQuestion']);
  });

  it('Codex exec: --add-dir on a new writing run, a writable_roots override on resume, nothing when read-only', () => {
    assert.deepEqual(ADAPTERS.cx.args({ write: true, prompt: 'x', addDirs: ['/a'] }), ['exec', '--json', '--skip-git-repo-check', '-s', 'workspace-write', '--add-dir', '/a', '-']);
    assert.deepEqual(ADAPTERS.cx.args({ write: true, prompt: 'x', resume: 't', addDirs: ['C:\\a'] }),
      ['exec', 'resume', '--json', '--skip-git-repo-check', '-c', 'sandbox_mode="workspace-write"', '-c', 'sandbox_workspace_write.writable_roots=["C:\\\\a"]', 't', '-']);
    assert.deepEqual(ADAPTERS.cx.args({ write: false, prompt: 'x', addDirs: ['/a'] }), ADAPTERS.cx.args({ write: false, prompt: 'x' }));
    assert.deepEqual(codexWritableRoots(true, 'full', ['/a']), []);
    assert.deepEqual(codexWritableRoots(false, 'auto', ['/a']), []);
    assert.deepEqual(codexWritableRoots(true, 'ask', []), []);
  });

  it('Antigravity: --add-dir only when the help probe said yes', () => {
    assert.ok(!ADAPTERS.ag.args({ write: true, prompt: 'x', addDirs: ['/a'] }).includes('--add-dir'));
    assert.deepEqual(ADAPTERS.ag.args({ write: true, prompt: 'x', addDirs: ['/a', '/b'], addDirOk: true }).slice(4, 8), ['--add-dir', '/a', '--add-dir', '/b']);
  });

  it('catalog CLI flags: repeated or one comma-joined token (paths with commas left out)', () => {
    assert.deepEqual(cliAddDirArgs({ flag: '--add-dir' }, ['/a', '/b']), ['--add-dir', '/a', '--add-dir', '/b']);
    assert.deepEqual(cliAddDirArgs({ flag: '--include-directories', join: 'comma' }, ['/a', '/b,c', '/d']), ['--include-directories=/a,/d']);
    assert.deepEqual(cliAddDirArgs({ flag: '--include-directories', join: 'comma' }, ['/b,c']), []);
    assert.deepEqual(cliAddDirArgs(undefined, ['/a']), []);
    assert.deepEqual(cliAddDirArgs({ flag: '--add-dir' }, []), []);
  });
});

const FAKE = fileURLToPath(new URL('./fixtures/fake-engine.mjs', import.meta.url));
const FAKE_CODEX = fileURLToPath(new URL('./fixtures/fake-codex-appserver.mjs', import.meta.url));
const FAKE_ACP = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url));
for (const f of [FAKE, FAKE_CODEX, FAKE_ACP]) chmodSync(f, 0o755);
const fakeCopy = (name: string) => { const p = join(tempDir(), name); copyFileSync(FAKE, p); chmodSync(p, 0o755); return p; };
const argvLines = (ag: boolean) => JSON.stringify(ag
  ? ['{"event":"step_update","step_update":{"conversation_id":"c1","step_type":"agent_response","state":"ACTIVE","text_delta":"__ARGV__"}}', '{"event":"result","result":{"status":"SUCCESS"}}']
  : ['{"type":"system","subtype":"init","session_id":"s1"}', '{"type":"assistant","message":{"content":[{"type":"text","text":"__ARGV__"}]}}', '{"type":"result","is_error":false}']);

describe('engines receive the folders', () => {
  afterEach(() => { for (const k of ['FAKE_LINES', 'FAKE_HELP', 'FAKE_SCENARIO']) delete process.env[k]; });
  const run = (agent: AgentId, extra: Partial<RunOptions>) => {
    const events: EngineEvent[] = [];
    const h = runEngine(agent, 'x', { cwd: tempDir(), write: true, onEvent: (e) => events.push(e), ...extra } as RunOptions);
    return { h, events };
  };

  it('Antigravity: asks --help once and adds --add-dir only when listed', async () => {
    process.env.FAKE_LINES = argvLines(true);
    process.env.FAKE_HELP = 'Flags:\n  --add-dir string   Add a directory to the workspace (repeatable)';
    const yes = JSON.parse((await run('ag', { exe: fakeCopy('agy'), addDirs: ['/srv/lib'] }).h.done).text);
    assert.deepEqual(yes.slice(yes.indexOf('--add-dir'), yes.indexOf('--add-dir') + 2), ['--add-dir', '/srv/lib']);
    process.env.FAKE_HELP = 'Flags:\n  --add-directory string   not it';
    const no = JSON.parse((await run('ag', { exe: fakeCopy('agy'), addDirs: ['/srv/lib'] }).h.done).text);
    assert.ok(!no.includes('--add-dir'));
  });

  it('WorkBuddy text mode: --add-dir before the template when its --help lists it', async () => {
    process.env.FAKE_LINES = argvLines(false);
    process.env.FAKE_HELP = 'Options:\n  --add-dir <directories...>  Extra directories that tools may access';
    const custom = entryOf('wb')!.cli!;
    const a = JSON.parse((await run('wb', { exe: fakeCopy('codebuddy'), custom, addDirs: ['/a', '/b'] }).h.done).text);
    assert.deepEqual(a.slice(0, 5), ['--add-dir', '/a', '--add-dir', '/b', '-p']);
    process.env.FAKE_HELP = 'Options:\n  -p  print';
    const b = JSON.parse((await run('wb', { exe: fakeCopy('codebuddy'), custom }).h.done).text);
    assert.equal(b[0], '-p');
    const c = JSON.parse((await run('wb', { exe: fakeCopy('codebuddy'), custom, addDirs: ['/a'] }).h.done).text);
    assert.ok(!c.includes('--add-dir'), 'not listed in --help');
  });

  it('Codex app-server: the writable_roots override only for workspace-write', async () => {
    process.env.FAKE_SCENARIO = 'argv';
    const argv = (t: string) => JSON.parse(t.slice(t.indexOf('argv=') + 5));
    const w = await run('cx', { exe: FAKE_CODEX, addDirs: ['/srv/lib', 'C:\\x'], permission: 'auto' }).h.done;
    assert.equal(w.ok, true);
    assert.deepEqual(argv(w.text), ['app-server', '-c', 'sandbox_workspace_write.writable_roots=["/srv/lib","C:\\\\x"]']);
    assert.deepEqual(argv((await run('cx', { exe: FAKE_CODEX, addDirs: ['/srv/lib'], write: false }).h.done).text), ['app-server']);
    assert.deepEqual(argv((await run('cx', { exe: FAKE_CODEX, addDirs: ['/srv/lib'], permission: 'full' }).h.done).text), ['app-server']);
    assert.deepEqual(argv((await run('cx', { exe: FAKE_CODEX }).h.done).text), ['app-server']);
  });

  const acpRun = (cfg: object, o: Partial<RunOptions>) => {
    const dir = tempDir('pf-acp-');
    const logf = join(dir, 'log.jsonl');
    const h = runEngine('u-test01', 'x', {
      cwd: dir, write: true, permission: 'auto', exe: process.execPath,
      acp: { args: [FAKE_ACP], env: { FAKE_ACP: JSON.stringify(cfg), FAKE_ACP_LOG: logf } }, onEvent: () => {}, ...o,
    } as RunOptions);
    const log = () => (existsSync(logf) ? readFileSync(logf, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
    return { h, log, dir };
  };
  const sent = (log: any[], method: string) => log.filter((x) => x.in?.method === method).map((x) => x.in.params);

  it('ACP: additionalDirectories on session/new and resume only when advertised', async () => {
    const on = acpRun({ addDirs: true, resume: true, knownSessions: ['s-old'] }, { addDirs: ['/srv/lib'] });
    await on.h.done;
    assert.deepEqual(sent(on.log(), 'session/new')[0].additionalDirectories, ['/srv/lib']);
    const off = acpRun({}, { addDirs: ['/srv/lib'] });
    await off.h.done;
    assert.equal(sent(off.log(), 'session/new')[0].additionalDirectories, undefined);
    const res = acpRun({ addDirs: true, resume: true, knownSessions: ['s-old'] }, { addDirs: ['/srv/lib'], resume: 's-old' });
    await res.h.done;
    assert.deepEqual(sent(res.log(), 'session/resume')[0]?.additionalDirectories, ['/srv/lib']);
    const none = acpRun({ addDirs: true }, {});
    await none.h.done;
    assert.equal(sent(none.log(), 'session/new')[0].additionalDirectories, undefined);
  });

  it('ACP "auto": edits inside an extra folder are allowed without asking', async () => {
    const extra = tempDir('pf-extra-');
    const opts = [{ optionId: 'ao', name: 'Allow once', kind: 'allow_once' }, { optionId: 'ro', name: 'Reject once', kind: 'reject_once' }];
    const perm = (id: string, path: string) => ({ perm: { toolCall: { toolCallId: id, kind: 'edit', title: 'Edit', locations: [{ path }] }, options: opts } });
    const asked: string[] = [];
    const r = acpRun({ turn: [perm('t1', join(extra, 'a.ts')), perm('t2', join(tempDir(), 'b.ts'))] },
      { addDirs: [extra], onApproval: async (q) => { asked.push(q.detail); return 'decline'; } });
    await r.h.done;
    assert.equal(asked.length, 1, 'only the edit outside both folders asks');
    assert.match(asked[0], /b\.ts$/);
  });
});

describe('Orchestrator: project folders', () => {
  interface Call { agent: AgentId; write: boolean; addDirs?: string[]; instructions?: string }
  const setup = () => {
    const calls: Call[] = [];
    const run = (agent: AgentId, _p: string, o: RunOptions): RunHandle => {
      calls.push({ agent, write: o.write, addDirs: o.addDirs, instructions: o.instructions });
      // 执行时改一个文件：之后才有审查
      if (o.write) writeFileSync(join(o.cwd, 'refund.js'), `// ${calls.length}\n`);
      o.onEvent({ kind: 'session', id: `${agent}-s` });
      o.onEvent({ kind: 'text', text: 'ok' });
      return { done: Promise.resolve({ ok: true, session: `${agent}-s`, text: 'ok' }), stop: () => {} };
    };
    const orch = new Orchestrator({ run, locate: (a: AgentId) => `/fake/${a}` });
    return { orch, calls };
  };
  const addProject = async (orch: InstanceType<typeof Orchestrator>, dir: string) => {
    const p = await orch.project(dir);
    (orch as any).remember(p.agentCwd);
    return p.agentCwd;
  };
  const fails = async (p: Promise<unknown>, code: string, folder?: string) => {
    await assert.rejects(p, (e: any) => e instanceof ProjectFolderErr && e.code === code && (folder === undefined || e.folder === folder));
  };

  it('validates each folder and stores the agentCwd forms; an empty list deletes the entry', async () => {
    const { orch } = setup();
    const base = tempDir('pf-base-');
    const main = join(base, 'app');
    const lib = join(base, 'lib');
    const docs = join(base, 'docs');
    for (const d of [main, join(main, 'sub'), lib, join(lib, 'inner'), docs]) mkdirSync(d, { recursive: true });
    const key = await addProject(orch, main);
    await fails(orch.setProjectFolders(join(base, 'nope'), [lib]), 'no-such-project');
    await fails(orch.setProjectFolders(key, 'x'), 'bad-request');
    await fails(orch.setProjectFolders(key, ['relative']), 'bad-path', 'relative');
    await fails(orch.setProjectFolders(key, [5]), 'bad-path', '5');
    await fails(orch.setProjectFolders(key, [join(base, 'missing')]), 'missing');
    await fails(orch.setProjectFolders(key, [main]), 'same-as-project');
    await fails(orch.setProjectFolders(key, [join(main, 'sub')]), 'inside-project');
    await fails(orch.setProjectFolders(key, [base]), 'contains-project', base);
    await fails(orch.setProjectFolders(key, [lib, join(lib, 'inner')]), 'duplicate', join(lib, 'inner'));
    await fails(orch.setProjectFolders(key, [lib, `${lib}/`]), 'duplicate');
    await fails(orch.setProjectFolders(key, ['ssh://box/srv/x']), 'other-env');
    await fails(orch.setProjectFolders(key, Array.from({ length: PROJECT_FOLDERS_MAX + 1 }, () => lib)), 'too-many');
    assert.equal(orch.currentSettings().projectFolders, undefined, 'nothing stored after failures');

    const saved = await orch.setProjectFolders(key, [lib, docs]);
    assert.equal(saved.length, 2);
    assert.deepEqual(saved.map(toLocalPath), [lib, docs]);
    assert.deepEqual(foldersOf(orch.currentSettings(), key), saved);
    assert.deepEqual(orch.state().settings.projectFolders?.[key], saved);
    // PUT /api/settings 不收
    orch.updateSettings({ projectFolders: { [key]: ['/etc'] } } as Partial<Settings>);
    assert.deepEqual(foldersOf(orch.currentSettings(), key), saved);
    // 移除项目时留着，再加回来还在
    orch.removeProject(key);
    await fails(orch.setProjectFolders(key, []), 'no-such-project');
    assert.deepEqual(foldersOf(orch.currentSettings(), key), saved);
    // 移除了但还有任务（侧栏里还有这组）：还能改
    const t = await orch.createTask(main);
    orch.removeProject(key);
    assert.deepEqual(await orch.setProjectFolders(key, [lib]), saved.slice(0, 1));
    await orch.setProjectFolders(key, saved);
    orch.deleteTask(t.id);
    orch.removeProject(key);
    assert.deepEqual(foldersOf(orch.currentSettings(), key), saved);
    await addProject(orch, main);
    assert.deepEqual(await orch.setProjectFolders(key, []), []);
    assert.equal(orch.currentSettings().projectFolders, undefined);
  });

  it('compares real paths too: a symlink to a folder around the project is refused', async () => {
    const { orch } = setup();
    const base = tempDir('pf-real-');
    const main = join(base, 'work', 'app');
    const lib = join(base, 'lib');
    mkdirSync(main, { recursive: true });
    mkdirSync(lib);
    symlinkSync(join(base, 'work'), join(base, 'alias'));
    symlinkSync(lib, join(base, 'lib-alias'));
    const key = await addProject(orch, main);
    await fails(orch.setProjectFolders(key, [join(base, 'alias')]), 'contains-project');
    await fails(orch.setProjectFolders(key, [join(base, 'alias', 'app')]), 'same-as-project');
    await fails(orch.setProjectFolders(key, [lib, join(base, 'lib-alias')]), 'duplicate');
    assert.equal((await orch.setProjectFolders(key, [join(base, 'lib-alias')])).length, 1);
  });

  it('a worktree task of a repo subfolder gets the copy\'s sibling folder, not the original', async () => {
    const { orch, calls } = setup();
    const repo = makeRepo({ 'refund.js': 'x\n' });
    mkdirSync(join(repo, 'app'));
    mkdirSync(join(repo, 'shared'));
    writeFileSync(join(repo, 'app', 'a.js'), 'a\n');
    writeFileSync(join(repo, 'shared', 's.js'), 's\n');
    const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=aga-test', '-c', 'user.email=aga-test@example.invalid', ...a], { cwd: repo });
    git('add', '-A');
    git('commit', '-qm', 'two');
    const outside = tempDir('pf-out-');
    const key = await addProject(orch, join(repo, 'app'));
    await orch.setProjectFolders(key, [join(repo, 'shared'), outside]);
    const t = await orch.createTask(join(repo, 'app'), { worktree: true });
    await orch.send(t.id, 'go', 'cc', null);
    const dirs = calls[calls.length - 1].addDirs!;
    assert.deepEqual(dirs.map(toLocalPath), [join(t.worktree!.dir, 'shared'), outside]);
    orch.deleteTask(t.id);
  });

  it('passes the folders (converted) and the prompt note to every step, looked up live by the task\'s project', async () => {
    const { orch, calls } = setup();
    const repo = makeRepo();
    const lib = tempDir('pf-lib-');
    const key = await addProject(orch, repo);
    const t = await orch.createTask(repo);
    await orch.send(t.id, 'first', 'cc', null);
    assert.equal(calls[0].addDirs, undefined, 'no folders yet');
    assert.doesNotMatch(calls[0].instructions ?? '', new RegExp(lib.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')));
    await orch.setProjectFolders(key, [lib]);
    await orch.send(t.id, 'second', 'cc', 'cx');
    const exec = calls.find((c, i) => i > 0 && c.write)!;
    const review = calls.find((c, i) => i > 0 && !c.write)!;
    assert.deepEqual(exec.addDirs, [lib]);
    assert.ok(exec.instructions?.includes(`\`${lib}\``));
    assert.deepEqual(review?.addDirs, [lib], 'review steps get them too');
    assert.match(review.instructions ?? '', /do not edit|不要改/);
  });
});
