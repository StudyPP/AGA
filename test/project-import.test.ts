import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import * as zlib from 'node:zlib';
import { describe, it } from 'node:test';
import { tempDir } from './helpers.ts';

// 数据目录在 store 模块加载时确定，所以要先设好环境变量再导入
process.env.AGA_HOME = tempDir('aga-home-');
const { Orchestrator } = await import('../server/orchestrator.ts');
const m = await import('../server/project-import.ts');

const put = (file: string, body: string, mtime?: number) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, body);
  if (mtime) utimesSync(file, mtime / 1000, mtime / 1000);
};
const DAY = 86400_000;
const NOW = Date.UTC(2026, 11, 6);

/** 假的用户目录：几个 agent 软件的记录，路径写法各不相同 */
function fakeHome(): string {
  const h = mkdtempSync(join(tmpdir(), 'aga-import-'));
  put(join(h, '.claude.json'), JSON.stringify({ projects: { 'C:/Users/me/app': {}, '/home/me/proj': {}, 'wsl:ubuntu:/home/me/wslproj': {}, '/home/me/gone': {}, '/home/me': {} }, secret: 'x' }));
  const line = (cwd: string) => `${JSON.stringify({ type: 'session-owner' })}\n${JSON.stringify({ type: 'user', cwd, message: 'hi' })}\n`;
  put(join(h, '.claude/projects/-home-me-proj/a.jsonl'), line('/home/me/proj'), NOW - 3 * DAY);
  put(join(h, '.claude/projects/-home-me-proj/b.jsonl'), line('/home/me/proj'), NOW - 1 * DAY);
  put(join(h, '.claude/projects/-home-me-proj/notes.txt'), 'x');
  put(join(h, '.claude/projects/ssh-1234/c.jsonl'), line('/home/me/remote'), NOW);
  put(join(h, '.claude/projects/C--Users-me-AppData-Local-Temp-x/d.jsonl'), line('C:\\Users\\me\\AppData\\Local\\Temp\\x'), NOW);
  put(join(h, '.codex/config.toml'), [
    'model = "gpt"',
    '[projects."/mnt/c/Users/me/app"]', 'trust_level = "trusted"',
    "[projects.'c:\\users\\me\\app']", 'trust_level = "trusted"',
    '[projects."C:\\\\Users\\\\me\\\\.codex\\\\.chatgpt-projects\\\\g-p-1"]', 'trust_level = "trusted"',
    '[projects."C:\\\\Users\\\\me\\\\Documents\\\\Codex\\\\2026-06-30\\\\chat"]', 'trust_level = "trusted"',
    '',
  ].join('\n'));
  // 第一行很长（带着整段说明）：只看开头一段
  const meta = (cwd: string) => `${JSON.stringify({ type: 'session_meta', payload: { id: 'x', cwd, base_instructions: 'y'.repeat(20000) } })}\n`;
  put(join(h, '.codex/sessions/2026/12/05/rollout-2026-12-05T01-00-00-a.jsonl'), meta('C:\\Users\\me\\app'), NOW - 2 * DAY);
  put(join(h, '.codex/sessions/2026/12/04/rollout-2026-12-04T01-00-00-b.jsonl'), meta('/home/me/proj'), NOW - 5 * DAY);
  put(join(h, '.gemini/config/projects/p1.json'), JSON.stringify({ id: 'p1', projectResources: { resources: [{ folderUri: 'file:///c%3A/Users/me/My%20App' }, { folderUri: 'file:///home/me/proj' }] } }), NOW - 10 * DAY);
  put(join(h, '.copilot/config.json'), '{\n  // 信任的文件夹\n  "trusted_folders": ["/home/me/cp", ],\n  /* x */ "theme": "dark",\n}\n');
  return h;
}

/** 测试里的 WSL：Windows 盘上的路径大小写不敏感，存成 C:\ 写法；WSL 里的存成 \\wsl.localhost\Ubuntu\ 写法 */
const toAgent = (l: string) => {
  const w = /^\/mnt\/([a-z])(\/.*)?$/.exec(l);
  return w ? `${w[1].toUpperCase()}:${(w[2] ?? '\\').replace(/\//g, '\\')}` : `\\\\wsl.localhost\\Ubuntu${l.replace(/\//g, '\\')}`;
};
const present = new Set(['/mnt/c/Users/me/app', '/home/me/proj', '/home/me/wslproj', '/mnt/c/Users/me/My App', '/home/me/cp', '/home/me', '/mnt/c/Users/me/AppData/Local/Temp/x']);
const base = { plat: 'wsl' as const, distro: 'Ubuntu', toAgent, isDir: (l: string) => present.has(l), sqlite: false, tmp: '' };

describe('project import scan', () => {
  it('reads every agent, merges the same folder written different ways, and drops temp / remote / existing folders', async () => {
    const home = fakeHome();
    // /home/me 当作第二个用户目录（不存在，读不到东西）：用户目录本身没有会话，不列出
    const list = await m.scanAgentProjects({ ...base, homes: [home, '/home/me'], existing: ['\\\\wsl.localhost\\Ubuntu\\home\\me\\wslproj'] });
    const byPath = Object.fromEntries(list.map((c) => [c.path, c]));
    assert.deepEqual(Object.keys(byPath).sort(), [
      'C:\\Users\\me\\My App',
      'C:\\Users\\me\\app',
      '\\\\wsl.localhost\\Ubuntu\\home\\me\\cp',
      '\\\\wsl.localhost\\Ubuntu\\home\\me\\proj',
    ]);
    // C:/Users/me/app、/mnt/c/Users/me/app、c:\users\me\app、C:\Users\me\app 是同一个文件夹；保留有大写的写法
    const app = byPath['C:\\Users\\me\\app'];
    assert.equal(app.kind, 'local');
    assert.deepEqual(app.sources.map((s) => s.agent).sort(), ['cc', 'cx']);
    assert.equal(app.sources.find((s) => s.agent === 'cx')?.sessions, 1);
    const proj = byPath['\\\\wsl.localhost\\Ubuntu\\home\\me\\proj'];
    assert.equal(proj.kind, 'wsl');
    assert.equal(proj.name, 'proj');
    assert.equal(proj.sources.find((s) => s.agent === 'cc')?.sessions, 2);
    assert.equal(proj.sources.find((s) => s.agent === 'cc')?.lastUsed, NOW - DAY);
    assert.equal(proj.sources.find((s) => s.agent === 'cx')?.sessions, 1);
    assert.ok(proj.sources.some((s) => s.agent === 'ag'));
    assert.equal(proj.lastUsed, NOW - DAY);
    assert.deepEqual(byPath['\\\\wsl.localhost\\Ubuntu\\home\\me\\cp'].sources, [{ agent: 'cp' }]);
    // 最近用过的在前，没有时间的在最后
    assert.equal(list[0].path, '\\\\wsl.localhost\\Ubuntu\\home\\me\\proj');
    assert.equal(list.at(-1)!.lastUsed, undefined);
  });

  it('keeps missing folders only when asked, marked as not existing', async () => {
    const home = fakeHome();
    const list = await m.scanAgentProjects({ ...base, homes: [home], keepMissing: true });
    const gone = list.find((c) => c.path.endsWith('\\gone'));
    assert.equal(gone?.exists, false);
    assert.ok(list.find((c) => c.path.endsWith('\\wslproj'))?.exists);
  });

  it('fails soft when a home has nothing or broken files', async () => {
    const h = mkdtempSync(join(tmpdir(), 'aga-import-'));
    put(join(h, '.claude.json'), '{ not json');
    put(join(h, '.codex/config.toml'), '[projects."unterminated');
    put(join(h, '.gemini/config/projects/x.json'), 'nope');
    assert.deepEqual(await m.scanAgentProjects({ ...base, homes: [h, join(h, 'missing')] }), []);
  });

  it('lists the home folder only when sessions were opened there', () => {
    const opts = { ...base, homes: ['/home/me'] };
    assert.equal(m.mergeHits([{ raw: '/home/me', agent: 'cc' }], opts).length, 0);
    assert.equal(m.mergeHits([{ raw: '/home/me', agent: 'cc', sessions: 3 }], opts).length, 1);
  });

  it('dedupes Linux paths case-sensitively and Windows paths case-insensitively', () => {
    const linux = m.mergeHits([{ raw: '/a/b/Proj', agent: 'cc' }, { raw: '/a/b/proj', agent: 'cx' }], { plat: 'other', homes: [], isDir: () => true, tmp: '' });
    assert.equal(linux.length, 2);
    const win = m.mergeHits([{ raw: 'c:\\work\\app', agent: 'cx', sessions: 2, lastUsed: 5 }, { raw: 'C:/Work/App', agent: 'cx', sessions: 1, lastUsed: 9 }], { plat: 'windows', homes: [], isDir: () => true, tmp: '' });
    assert.equal(win.length, 1);
    assert.equal(win[0].path, 'C:\\Work\\App');
    assert.deepEqual(win[0].sources, [{ agent: 'cx', sessions: 3, lastUsed: 9 }]);
  });
});

describe('project import session logs', () => {
  it('counts every Claude session even when the file budget is small', async () => {
    const h = mkdtempSync(join(tmpdir(), 'aga-import-'));
    const line = (cwd: string) => `${JSON.stringify({ type: 'user', cwd })}\n`;
    // 排在前面的目录有很多会话，不能把后面目录的额度用光
    for (let i = 0; i < 60; i++) put(join(h, `.claude/projects/-a-bot/${String(i).padStart(3, '0')}.jsonl`), line('/a/bot'), NOW - 10 * DAY);
    put(join(h, '.claude/projects/-z-app/x.jsonl'), line('/z/app'), NOW - DAY);
    const hits = await m.readClaude(h, new m.Budget(5000, 30));
    const bot = hits.find((x) => x.raw === '/a/bot');
    const app = hits.find((x) => x.raw === '/z/app');
    assert.equal(bot?.sessions, 60);
    assert.deepEqual([app?.sessions, app?.lastUsed], [1, NOW - DAY]);
  });

  it('reads compressed Codex rollouts when zstd is available, and counts them toward the limit otherwise', async () => {
    const h = mkdtempSync(join(tmpdir(), 'aga-import-'));
    const meta = (cwd: string) => `${JSON.stringify({ type: 'session_meta', payload: { cwd } })}\n`;
    put(join(h, '.codex/sessions/2026/12/05/rollout-2026-12-05T01-00-00-a.jsonl'), meta('/new'), NOW - DAY);
    const zc = (zlib as any).zstdCompressSync as ((b: Buffer) => Buffer) | undefined;
    for (const [d, cwd] of [['04', '/old'], ['03', '/old'], ['02', '/older']]) {
      const f = join(h, `.codex/sessions/2026/12/${d}/rollout-2026-12-${d}T01-00-00-z.jsonl.zst`);
      mkdirSync(dirname(f), { recursive: true });
      writeFileSync(f, zc ? zc(Buffer.from(meta(cwd))) : 'not zstd');
    }
    const hits = await m.readCodex(h, new m.Budget(5000, 100), { sqlite: false, maxRollouts: 3 });
    const got = Object.fromEntries(hits.map((x) => [x.raw, x.sessions]));
    // 只看最新的 3 个：/older 在额度之外
    assert.deepEqual(got, m.canZstd ? { '/new': 1, '/old': 2 } : { '/new': 1 });
  });
});

describe('project import paths', () => {
  it('understands the ways agents write folders', () => {
    const p = (raw: string, plat: 'wsl' | 'windows' | 'mac' = 'wsl') => {
      const x = m.parseAgentPath(raw, plat);
      return x && m.toLocal(x, plat, 'Ubuntu');
    };
    assert.deepEqual(p('file:///c%3A/Users/me/My%20App'), { local: '/mnt/c/Users/me/My App', kind: 'local' });
    assert.deepEqual(p('C:/Users/me/app/'), { local: '/mnt/c/Users/me/app', kind: 'local' });
    assert.deepEqual(p('\\\\wsl.localhost\\Ubuntu\\home\\me\\x'), { local: '/home/me/x', kind: 'wsl' });
    assert.deepEqual(p('\\\\wsl$\\Ubuntu\\home\\me\\x'), { local: '/home/me/x', kind: 'wsl' });
    assert.deepEqual(p('wsl:ubuntu:/home/me/x'), { local: '/home/me/x', kind: 'wsl' });
    assert.deepEqual(p('vscode-remote://wsl%2Bubuntu/home/me/x'), { local: '/home/me/x', kind: 'wsl' });
    assert.equal(p('\\\\wsl.localhost\\Debian\\home\\me\\x'), null, 'another distro is not visible here');
    assert.equal(p('vscode-remote://ssh-remote%2Bbox/home/me'), null);
    assert.equal(p('relative/dir'), null);
    assert.deepEqual(p('/mnt/c/Users/me/x', 'windows'), { local: 'C:\\Users\\me\\x', kind: 'local' });
    assert.deepEqual(p('C:/Users/me/x', 'windows'), { local: 'C:\\Users\\me\\x', kind: 'local' });
    assert.deepEqual(p('wsl:Ubuntu:/home/me/x', 'windows'), { local: '\\\\wsl.localhost\\Ubuntu\\home\\me\\x', kind: 'wsl' });
    assert.equal(p('/home/me/x', 'windows'), null);
    assert.deepEqual(p('file:///Users/me/x', 'mac'), { local: '/Users/me/x', kind: 'local' });
    assert.equal(p('C:\\x', 'mac'), null);
    // Codex 的长路径写法：\\?\UNC\wsl.localhost\... 和 \\?\C:\...（config.toml 里还会是全小写）
    assert.deepEqual(p('\\\\?\\UNC\\wsl.localhost\\Ubuntu\\home\\x'), { local: '/home/x', kind: 'wsl' });
    assert.deepEqual(p('\\\\?\\unc\\wsl.localhost\\ubuntu\\home\\x'), { local: '/home/x', kind: 'wsl' });
    assert.deepEqual(p('\\\\?\\UNC\\wsl.localhost\\Ubuntu\\home\\x', 'windows'), { local: '\\\\wsl.localhost\\Ubuntu\\home\\x', kind: 'wsl' });
    assert.deepEqual(p('\\\\?\\C:\\Users\\me\\x', 'windows'), { local: 'C:\\Users\\me\\x', kind: 'local' });
  });

  it('spots temp and scratch folders', () => {
    assert.ok(m.isTempPath('/tmp/claude-1000/x/scratchpad'));
    assert.ok(m.isTempPath('C:\\Users\\me\\AppData\\Local\\Temp\\demo'));
    assert.ok(m.isTempPath('/mnt/c/Users/me/AppData/Local/Temp'));
    assert.ok(m.isTempPath('\\\\wsl.localhost\\Ubuntu\\tmp\\x'));
    assert.ok(m.isTempPath('/private/var/folders/ab/T/x'));
    assert.ok(m.isTempPath('/home/me/.codex/.chatgpt-projects/g-p-1'));
    assert.ok(m.isTempPath('/opt/scratch/x', '/opt/scratch'));
    assert.ok(!m.isTempPath('/home/me/temp-project'));
    assert.ok(!m.isTempPath('C:\\Users\\me\\code\\app'));
    // 用户自己叫 scratchpad 的项目不算临时目录
    assert.ok(!m.isTempPath('C:\\Users\\me\\code\\scratchpad'));
    assert.ok(!m.isTempPath('/home/me/work/scratchpad/app'));
  });

  it('shares the file budget so one huge folder cannot starve the rest', () => {
    assert.deepEqual(m.fairShares([5000, 3, 10], 100), [87, 3, 10]);
    assert.deepEqual(m.fairShares([5000, 4000], 100), [50, 50]);
    // 额度用完后每个目录仍至少看 20 个
    assert.deepEqual(m.fairShares([5000, 50, 50], 10), [20, 20, 20]);
    assert.deepEqual(m.fairShares([], 100), []);
  });

  it('parses Codex trust entries and lenient JSON', () => {
    assert.deepEqual(m.tomlProjectKeys('[projects."C:\\\\a\\\\b"]\nx=1\n[projects.\'c:\\d\']\n[other]\n'), ['C:\\a\\b', 'c:\\d']);
    assert.deepEqual(m.parseJsonc('{ "a": "http://x", // c\n "b": [1,], /* d */ }'), { a: 'http://x', b: [1] });
  });
});

describe('project import into the sidebar', () => {
  it('adds existing folders in order without touching recent projects or other apps', async () => {
    const orch = new Orchestrator({ run: () => { throw new Error('no runs'); } });
    const a = tempDir('aga-imp-a-');
    const b = tempDir('aga-imp-b-');
    const before = orch.state().settings.recentProjects;
    const r = await orch.importProjects([a, b, join(a, 'nope'), 'ssh://box/x', 42]);
    assert.equal(r.added.length, 2);
    assert.deepEqual(r.failed.map((f) => f.error), ['folder-not-found', 'folder-not-found']);
    assert.deepEqual(orch.state().settings.projects.slice(0, 2), r.added);
    assert.deepEqual(orch.state().settings.recentProjects, before);
    // 再导入一次不会重复
    await orch.importProjects([a]);
    assert.equal(orch.state().settings.projects.filter((p) => p === r.added[0]).length, 1);
  });
});
