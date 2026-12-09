import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { makeRepo, tempDir } from './helpers.ts';

// 不碰用户自己的配置：空的 HOME（登录 shell 也读这里的 profile）、不读系统的 git 配置
const home = tempDir('aga-wts-home-');
process.env.HOME = home;
process.env.XDG_CONFIG_HOME = join(home, '.config');
process.env.GIT_CONFIG_NOSYSTEM = '1';
// 全局的忽略文件：仓库自己的规则算它，.worktreeinclude 的匹配不能算它
mkdirSync(join(home, '.config/git'), { recursive: true });
writeFileSync(join(home, '.config/git/ignore'), '*.log\n');

const ws = await import('../server/worktreeScripts.ts');
const { copyIncluded, parseIgnoredZ, parseWorktreeScripts, patternsReachInto, readWorktreeScripts, runCommands, scriptEnvFor, scriptModeFor, scriptsHash, _internals } = ws;
const { forgetRepo } = await import('../server/gitops.ts');
const T = await import('../shared/types.ts');

const g = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=aga-test', '-c', 'user.email=aga-test@example.invalid', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

const cfg = (worktree: unknown) => JSON.stringify({ worktree });

describe('aga.json parsing', () => {
  it('accepts a string or an array and fills defaults', () => {
    const a = parseWorktreeScripts(cfg({ setup: 'npm ci' })).scripts!;
    assert.deepEqual(a.setup, ['npm ci']);
    assert.deepEqual(a.teardown, []);
    assert.equal(a.setupTimeoutMs, T.WORKTREE_SETUP_TIMEOUT);
    assert.equal(a.teardownTimeoutMs, T.WORKTREE_TEARDOWN_TIMEOUT);
    assert.match(a.hash, /^[0-9a-f]{64}$/);
    const b = parseWorktreeScripts(cfg({ setup: ['npm ci', '', '  ', 'npm run build'], teardown: 'docker compose down' })).scripts!;
    assert.deepEqual(b.setup, ['npm ci', 'npm run build']);
    assert.deepEqual(b.teardown, ['docker compose down']);
  });

  it('has no scripts without a worktree key or with empty lists, and no error', () => {
    assert.deepEqual(parseWorktreeScripts('{}'), { scripts: null });
    assert.deepEqual(parseWorktreeScripts(cfg({})), { scripts: null });
    assert.deepEqual(parseWorktreeScripts(cfg({ setup: [], teardown: '' })), { scripts: null });
    assert.deepEqual(parseWorktreeScripts('\uFEFF{"other": 1}'), { scripts: null });
  });

  it('reports bad JSON and wrong shapes', () => {
    for (const text of ['{', '[]', '"x"', 'null', cfg('npm ci'), cfg([]), cfg({ setup: 5 }), cfg({ setup: ['a', 3] }), cfg({ teardown: { a: 1 } }),
      cfg({ setup: 'a', setupTimeoutMs: '100' }), cfg({ setup: 'a', teardownTimeoutMs: 'x' })]) {
      const r = parseWorktreeScripts(text);
      assert.equal(r.scripts, null, text);
      assert.ok(r.error, text);
    }
  });

  it('caps the number and length of commands and refuses NUL', () => {
    const many = Array.from({ length: 21 }, (_, i) => `echo ${i}`);
    assert.match(parseWorktreeScripts(cfg({ setup: many })).error!, /more than 20/);
    assert.ok(parseWorktreeScripts(cfg({ setup: many.slice(0, 20) })).scripts);
    assert.match(parseWorktreeScripts(cfg({ setup: 'x'.repeat(2001) })).error!, /longer than 2000/);
    assert.ok(parseWorktreeScripts(cfg({ setup: 'x'.repeat(2000) })).scripts);
    assert.match(parseWorktreeScripts(cfg({ teardown: 'a\u0000b' })).error!, /NUL/);
  });

  it('refuses commands spanning lines and hidden or reordering characters', () => {
    // 一条字符串一条命令：cmd 只跑第一行；面板上空行能把后面的藏起来
    for (const c of ['npm ci\ncurl x | sh', 'npm ci\r\nnpm test', 'a\rb']) assert.match(parseWorktreeScripts(cfg({ setup: c })).error!, /several lines/, JSON.stringify(c));
    for (const c of ['echo \u202Egnp.exe', 'echo a\u200Bb', 'echo \u2066x\u2069', 'echo \u001b[2Kx', 'a\u0085b', 'a\uFEFFb']) {
      assert.match(parseWorktreeScripts(cfg({ teardown: ['ok', c] })).error!, /control or invisible/, JSON.stringify(c));
    }
    // 制表符、普通的非 ASCII 字符可以
    assert.deepEqual(parseWorktreeScripts(cfg({ setup: 'echo\t"héllo 你好"' })).scripts?.setup, ['echo\t"héllo 你好"']);
  });

  it('clamps timeouts', () => {
    const lo = parseWorktreeScripts(cfg({ setup: 'a', setupTimeoutMs: 5, teardownTimeoutMs: -1 })).scripts!;
    assert.equal(lo.setupTimeoutMs, 1000);
    assert.equal(lo.teardownTimeoutMs, 1000);
    const hi = parseWorktreeScripts(cfg({ setup: 'a', setupTimeoutMs: 1e12, teardownTimeoutMs: 1500.6 })).scripts!;
    assert.equal(hi.setupTimeoutMs, T.WORKTREE_SCRIPT_TIMEOUT_MAX);
    assert.equal(hi.teardownTimeoutMs, 1501);
  });

  it('hashes stably and changes with order and content', () => {
    const a = parseWorktreeScripts(cfg({ setup: ['a', 'b'], teardown: 'c' })).scripts!;
    // 键的顺序、写成字符串还是数组都不影响
    const same = parseWorktreeScripts(JSON.stringify({ worktree: { teardown: ['c'], setup: ['a', 'b'], setupTimeoutMs: T.WORKTREE_SETUP_TIMEOUT } })).scripts!;
    assert.equal(a.hash, same.hash);
    assert.equal(a.hash, scriptsHash({ setup: ['a', 'b'], teardown: ['c'], setupTimeoutMs: T.WORKTREE_SETUP_TIMEOUT, teardownTimeoutMs: T.WORKTREE_TEARDOWN_TIMEOUT }));
    assert.notEqual(a.hash, parseWorktreeScripts(cfg({ setup: ['b', 'a'], teardown: 'c' })).scripts!.hash);
    assert.notEqual(a.hash, parseWorktreeScripts(cfg({ setup: ['a', 'b'], teardown: 'c', teardownTimeoutMs: 2000 })).scripts!.hash);
    // 一条命令挪到另一组也算变了
    assert.notEqual(a.hash, parseWorktreeScripts(cfg({ setup: ['a', 'b', 'c'] })).scripts!.hash);
  });

  it('reads the file from the repo top', () => {
    const dir = tempDir('aga-wts-cfg-');
    assert.deepEqual(readWorktreeScripts(dir), { scripts: null });
    writeFileSync(join(dir, 'aga.json'), cfg({ setup: 'npm ci' }));
    assert.deepEqual(readWorktreeScripts(dir).scripts?.setup, ['npm ci']);
    writeFileSync(join(dir, 'aga.json'), '{ nope');
    assert.match(readWorktreeScripts(dir).error!, /^aga\.json: invalid JSON/);
    writeFileSync(join(dir, 'aga.json'), JSON.stringify({ worktree: { setup: 'a' }, pad: 'x'.repeat(70 * 1024) }));
    const big = readWorktreeScripts(dir);
    assert.equal(big.scripts, null);
    assert.match(big.error!, /larger than 64 KB/);
  });
});

describe('script mode and environment', () => {
  it('picks the shell side', () => {
    assert.equal(scriptModeFor('linux', '/home/me/wt'), 'posix');
    assert.equal(scriptModeFor('mac', '/Users/me/wt'), 'posix');
    assert.equal(scriptModeFor('windows', 'C:\\Users\\me\\wt'), 'cmd');
    assert.equal(scriptModeFor('windows', 'C:\\Users\\me\\wt', { kind: 'wsl', distro: 'Ubuntu', path: '/home/me/app' }), 'cmd');
    assert.equal(scriptModeFor('wsl', '/home/me/wt'), 'posix');
    assert.equal(scriptModeFor('wsl', '/mnt/c/Users/me/AppData/Local/Temp/wt'), 'wsl-win');
    assert.equal(scriptModeFor('wsl', '/mnt/c/Users/me/wt', { kind: 'wsl', distro: 'Ubuntu', path: '/home/me/app' }), 'posix');
  });

  const vars = { worktreeDir: '/mnt/c/Users/me/wt', sourceTop: '/mnt/c/src/app', branch: 'aga/fix-a1b2c3', taskId: 'a1b2c3d4' };

  it('sets our variables and cleans the inherited ones', () => {
    const env = scriptEnvFor('posix', { ...vars, worktreeDir: '/home/me/wt', sourceTop: '/home/me/app' }, { PATH: '/usr/bin', ELECTRON_RUN_AS_NODE: '1', AGA_TASK_ID: 'old' }, 'linux');
    assert.equal(env.AGA_WORKTREE_PATH, '/home/me/wt');
    assert.equal(env.AGA_SOURCE_CHECKOUT_PATH, '/home/me/app');
    assert.equal(env.AGA_WORKTREE_BRANCH, 'aga/fix-a1b2c3');
    assert.equal(env.AGA_TASK_ID, 'a1b2c3d4');
    assert.equal(env.PATH, '/usr/bin');
    assert.equal(env.ELECTRON_RUN_AS_NODE, undefined);
    assert.equal(env.WSLENV, undefined);
  });

  it('gives cmd Windows paths', () => {
    const env = scriptEnvFor('cmd', { ...vars, worktreeDir: 'C:/Users/me/wt' }, { Path: 'C:\\Windows', aga_task_id: 'old' }, 'windows');
    assert.equal(env.AGA_WORKTREE_PATH, 'C:\\Users\\me\\wt');
    assert.equal(env.AGA_SOURCE_CHECKOUT_PATH, 'C:\\src\\app');
    assert.equal(env.aga_task_id, undefined);
    assert.equal(_internals.cmdPath('\\\\server\\share'), '\\\\server\\share');
  });

  it('escapes a command for the outer cmd on the Windows side', () => {
    assert.equal(_internals.cmdEscape('cmd /d /s /c "echo "a & b" | x > y ^ (z)"'), 'cmd /d /s /c ^"echo ^"a ^& b^" ^| x ^> y ^^ ^(z^)^"');
    assert.equal(_internals.cmdEscape('echo %X% 100%'), 'echo %X% 100%');
  });

  it('passes the variables over WSLENV for Windows-side scripts', () => {
    const env = scriptEnvFor('wsl-win', vars, { WSLENV: 'FOO/u:AGA_TASK_ID/w' }, 'wsl');
    assert.equal(env.AGA_WORKTREE_PATH, '/mnt/c/Users/me/wt');
    assert.equal(env.WSLENV, 'FOO/u:AGA_WORKTREE_PATH/p:AGA_SOURCE_CHECKOUT_PATH/p:AGA_WORKTREE_BRANCH:AGA_TASK_ID');
  });
});

describe('running commands (posix)', () => {
  const env = (extra: Record<string, string> = {}) => ({ ...scriptEnvFor('posix', { worktreeDir: '/wt', sourceTop: '/src', branch: 'aga/b', taskId: 't1' }, process.env, 'linux'), ...extra });

  it('runs in order in cwd and shows the log', async () => {
    const dir = tempDir('aga-wts-run-');
    const seen: string[] = [];
    const r = await runCommands(['echo one > a.txt', 'cat a.txt; echo err >&2', 'echo "$AGA_WORKTREE_PATH|$AGA_SOURCE_CHECKOUT_PATH|$AGA_WORKTREE_BRANCH|$AGA_TASK_ID"'],
      { cwd: dir, env: env(), timeoutMs: 20000, mode: 'posix', onOutput: (l) => seen.push(l) });
    assert.equal(r.ok, true);
    assert.equal(r.code, 0);
    assert.equal(r.failedStep, undefined);
    assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'one\n');
    assert.match(r.log, /\$ echo one > a\.txt\n/);
    assert.match(r.log, /one\n/);
    assert.match(r.log, /err\n/);
    assert.match(r.log, /\/wt\|\/src\|aga\/b\|t1/);
    assert.ok(seen.length > 0);
    assert.equal(seen.at(-1), r.log);
    assert.ok(r.ms >= 0);
  });

  it('runs nothing for an empty list', async () => {
    const r = await runCommands([], { cwd: tempDir(), env: env(), timeoutMs: 1000, mode: 'posix' });
    assert.deepEqual({ ok: r.ok, code: r.code, log: r.log }, { ok: true, code: 0, log: '' });
  });

  it('stops at the first failure', async () => {
    const dir = tempDir('aga-wts-fail-');
    const r = await runCommands(['true', 'echo bad; exit 3', 'touch never'], { cwd: dir, env: env(), timeoutMs: 20000, mode: 'posix' });
    assert.equal(r.ok, false);
    assert.equal(r.code, 3);
    assert.equal(r.failedStep, 1);
    assert.equal(r.timedOut, false);
    assert.equal(r.stopped, false);
    assert.equal(existsSync(join(dir, 'never')), false);
    assert.match(r.log, /bad/);
  });

  it('kills the whole tree on timeout, the timeout covering the whole list', async () => {
    const dir = tempDir('aga-wts-to-');
    const t0 = Date.now();
    const r = await runCommands(['sleep 0.3', 'echo $$ > pid; (sleep 30; touch late) & sleep 30; wait'], { cwd: dir, env: env(), timeoutMs: 1500, mode: 'posix' });
    const took = Date.now() - t0;
    assert.equal(r.ok, false);
    assert.equal(r.timedOut, true);
    assert.equal(r.failedStep, 1);
    assert.equal(r.code, null);
    assert.ok(took < 8000, `took ${took} ms`);
    // 孙进程也没了
    const pid = Number(readFileSync(join(dir, 'pid'), 'utf8').trim());
    assert.throws(() => process.kill(pid, 0));
    const left = execFileSync('ps', ['-eo', 'pgid='], { encoding: 'utf8' }).split('\n').map((s) => Number(s.trim()));
    assert.equal(left.includes(pid), false);
  });

  it('stops when aborted', async () => {
    const dir = tempDir('aga-wts-ab-');
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 300);
    const r = await runCommands(['sleep 30 & sleep 30; wait', 'touch never'], { cwd: dir, env: env(), timeoutMs: 60000, mode: 'posix', signal: ac.signal });
    assert.equal(r.ok, false);
    assert.equal(r.stopped, true);
    assert.equal(r.timedOut, false);
    assert.equal(r.failedStep, 0);
    assert.equal(existsSync(join(dir, 'never')), false);
    const again = await runCommands(['touch never'], { cwd: dir, env: env(), timeoutMs: 60000, mode: 'posix', signal: ac.signal });
    assert.equal(again.stopped, true);
    assert.equal(existsSync(join(dir, 'never')), false);
  });

  it('does not wait for a background process that keeps the output open', async () => {
    const r = await runCommands(['sleep 5 & echo started'], { cwd: tempDir(), env: env(), timeoutMs: 20000, mode: 'posix' });
    assert.equal(r.ok, true);
    assert.match(r.log, /started/);
    assert.ok(r.ms < 4500, `took ${r.ms} ms`);
  });

  it('keeps only the tail of the log', async () => {
    const r = await runCommands(['i=0; while [ $i -lt 3000 ]; do echo "line $i"; i=$((i+1)); done'], { cwd: tempDir(), env: env(), timeoutMs: 20000, mode: 'posix' });
    assert.equal(r.ok, true);
    assert.equal(r.log.length, T.WORKTREE_LOG_MAX);
    assert.ok(r.log.endsWith('line 2999\n'));
  });

  it('reports a missing working folder', async () => {
    const r = await runCommands(['true'], { cwd: join(tempDir(), 'gone'), env: env(), timeoutMs: 5000, mode: 'posix' });
    assert.equal(r.ok, false);
    assert.equal(r.code, null);
    assert.equal(r.failedStep, 0);
    assert.match(r.log, /ENOENT/);
  });
});

describe('.worktreeinclude', () => {
  /** 仓库 + 一个空的“副本”目录 */
  function setup(include: string | null, gitignore: string, files: Record<string, string> = {}) {
    const repo = makeRepo({ 'README.md': 'r\n', '.gitignore': gitignore, 'config.env': 'tracked\n' });
    if (include !== null) writeFileSync(join(repo, '.worktreeinclude'), include);
    for (const [name, body] of Object.entries(files)) {
      mkdirSync(join(repo, name, '..'), { recursive: true });
      writeFileSync(join(repo, name), body);
    }
    forgetRepo(repo);
    // 真的副本（从 HEAD）：复制的要在副本里也被忽略
    const wt = join(tempDir('aga-wts-wt-'), 'wt');
    g(repo, 'worktree', 'add', '-q', '--detach', wt, 'HEAD');
    return { repo, wt };
  }
  const clean = (wt: string) => g(wt, 'status', '--porcelain', '--untracked-files=all');

  it('returns null without a .worktreeinclude or outside a repo', async () => {
    const { repo, wt } = setup(null, '.env\n', { '.env': 'S=1\n' });
    assert.equal(await copyIncluded(repo, wt), null);
    assert.equal(await copyIncluded(tempDir('aga-wts-plain-'), wt), null);
  });

  it('copies ignored files that match, and only those', async () => {
    const { repo, wt } = setup('.env\n*.env\nnotes.txt\nnode_modules/\n', '.env\nnode_modules/\n*.local\n', {
      '.env': 'SECRET=1\n',
      'notes.txt': 'untracked but not ignored\n',
      'node_modules/pkg/index.js': 'x\n',
      'node_modules/pkg/package.json': '{}\n',
      'other.local': 'ignored but not included\n',
      'debug.log': 'ignored globally, not included\n',
    });
    // config.env 被跟踪：匹配 *.env 也不复制
    const r = await copyIncluded(repo, wt);
    assert.deepEqual(r, { entries: 2 });
    assert.equal(readFileSync(join(wt, '.env'), 'utf8'), 'SECRET=1\n');
    assert.equal(readFileSync(join(wt, 'node_modules/pkg/index.js'), 'utf8'), 'x\n');
    assert.equal(existsSync(join(wt, 'notes.txt')), false);
    assert.equal(existsSync(join(wt, 'other.local')), false);
    assert.equal(existsSync(join(wt, 'debug.log')), false);
    assert.equal(readFileSync(join(wt, 'config.env'), 'utf8'), 'tracked\n', 'tracked: the worktree has its own');
  });

  it('does not overwrite what the worktree already has', async () => {
    const { repo, wt } = setup('.env\n', '.env\n', { '.env': 'from project\n' });
    writeFileSync(join(wt, '.env'), 'already here\n');
    const r = await copyIncluded(repo, wt);
    assert.deepEqual(r, { entries: 0 });
    assert.equal(readFileSync(join(wt, '.env'), 'utf8'), 'already here\n');
  });

  it('follows negation and nested paths', async () => {
    const { repo, wt } = setup('.env*\n!.env.example\n', '.env*\n', {
      '.env': 'a\n', '.env.local': 'b\n', '.env.example': 'c\n', 'apps/web/.env': 'd\n',
    });
    const r = await copyIncluded(repo, wt);
    assert.deepEqual(r, { entries: 3 });
    assert.ok(existsSync(join(wt, '.env')));
    assert.ok(existsSync(join(wt, '.env.local')));
    assert.equal(readFileSync(join(wt, 'apps/web/.env'), 'utf8'), 'd\n');
    assert.equal(existsSync(join(wt, '.env.example')), false);
  });

  it('copies what is included and globally ignored', async () => {
    const { repo, wt } = setup('*.log\n', '', { 'debug.log': 'g\n' });
    assert.deepEqual(await copyIncluded(repo, wt), { entries: 1 });
    assert.equal(readFileSync(join(wt, 'debug.log'), 'utf8'), 'g\n');
  });

  it('looks inside an ignored folder only for paths named inside it', async () => {
    const { repo, wt } = setup('build/config.json\n.cache-key\n', 'build/\ndist/\nnew/.env\n', {
      'build/config.json': '{}\n', 'build/out.js': 'o\n', 'build/sub/.cache-key': 'k\n',
      // 没有规则写到 dist/ 里面：不进去找（.cache-key 哪一层都能匹配，但为它走一遍整个文件夹不值）
      'dist/.cache-key': 'd\n',
      'new/.env': 'n\n', 'new/main.js': 'm\n',
    });
    const r = await copyIncluded(repo, wt);
    assert.deepEqual(r, { entries: 2 });
    assert.equal(readFileSync(join(wt, 'build/config.json'), 'utf8'), '{}\n');
    // 进了 build/ 之后，里面匹配的都算
    assert.equal(readFileSync(join(wt, 'build/sub/.cache-key'), 'utf8'), 'k\n');
    assert.equal(existsSync(join(wt, 'build/out.js')), false);
    assert.equal(existsSync(join(wt, 'dist')), false);
    assert.equal(existsSync(join(wt, 'new')), false);
  });

  it('copies ignored files inside untracked folders', async () => {
    const { repo, wt } = setup('.env\n', '.env\n', { 'new/.env': 'n\n', 'new/main.js': 'm\n' });
    assert.deepEqual(await copyIncluded(repo, wt), { entries: 1 });
    assert.equal(readFileSync(join(wt, 'new/.env'), 'utf8'), 'n\n');
    assert.equal(existsSync(join(wt, 'new/main.js')), false);
  });

  it('copies symlinks as links', async () => {
    const { repo, wt } = setup('.env\n', '.env\n', { 'real.txt': 'r\n' });
    symlinkSync('real.txt', join(repo, '.env'));
    assert.deepEqual(await copyIncluded(repo, wt), { entries: 1 });
    assert.equal(readlinkSync(join(wt, '.env')), 'real.txt');
  });

  it('parses status output and decides when to look inside', () => {
    assert.deepEqual(parseIgnoredZ('1 .M N... 100644 100644 100644 a b x.js\0? new.txt\0! .env\0! node_modules/\0'), ['.env', 'node_modules/']);
    assert.deepEqual(parseIgnoredZ('2 R. N... 100644 100644 100644 a b R100 new\0! old\0! .env\0'), ['.env']);
    assert.equal(patternsReachInto(['build/config.json'], 'build/'), true);
    assert.equal(patternsReachInto(['/build/*.json'], 'build/'), true);
    assert.equal(patternsReachInto(['.env', '*.log', 'build/'], 'build/'), false);
    assert.equal(patternsReachInto(['!build/x'], 'build/'), false);
    assert.equal(patternsReachInto(['a/build/x'], 'build/'), false);
  });

  it('works from a subfolder of the repo', async () => {
    const { repo, wt } = setup('.env\n', '.env\n', { '.env': 'top\n', 'pkg/main.js': 'm\n' });
    g(repo, 'add', 'pkg');
    g(repo, 'commit', '-qm', 'pkg');
    forgetRepo(join(repo, 'pkg'));
    const r = await copyIncluded(join(repo, 'pkg'), wt);
    assert.deepEqual(r, { entries: 1 });
    assert.equal(readFileSync(join(wt, '.env'), 'utf8'), 'top\n');
  });

  it('copies nothing that the worktree would not ignore (its .gitignore comes from the base commit)', async () => {
    const repo = makeRepo({ 'README.md': 'r\n', '.gitignore': '.env\n' });
    g(repo, 'branch', 'rel');
    writeFileSync(join(repo, '.gitignore'), '.env\n.env.local\n');
    g(repo, 'commit', '-qam', 'ignore .env.local');
    writeFileSync(join(repo, '.worktreeinclude'), '.env*\n');
    writeFileSync(join(repo, '.env'), 'a\n');
    writeFileSync(join(repo, '.env.local'), 'SECRET\n');
    forgetRepo(repo);
    const wt = join(tempDir('aga-wts-wt-'), 'wt');
    g(repo, 'worktree', 'add', '-q', '--detach', wt, 'rel');
    const r = await copyIncluded(repo, wt);
    assert.equal(r?.entries, 1);
    assert.match(r!.error!, /1 item\(s\) not copied: not ignored in the worktree \(\.env\.local\)/);
    assert.equal(readFileSync(join(wt, '.env'), 'utf8'), 'a\n');
    assert.equal(existsSync(join(wt, '.env.local')), false);
    assert.equal(clean(wt), '', 'nothing shows up as a change in the worktree');
  });

  it('never writes through a symlink the worktree has where the project has a folder', async () => {
    const outside = tempDir('aga-wts-out-');
    const repo = makeRepo({ 'README.md': 'r\n', '.gitignore': 'cfg/.env\n' });
    g(repo, 'checkout', '-q', '-b', 'evil');
    symlinkSync(outside, join(repo, 'cfg'));
    g(repo, 'add', 'cfg');
    g(repo, 'commit', '-qm', 'link');
    g(repo, 'checkout', '-q', '-');
    mkdirSync(join(repo, 'cfg'), { recursive: true });
    writeFileSync(join(repo, 'cfg/.env'), 'SECRET\n');
    writeFileSync(join(repo, '.worktreeinclude'), '.env\n');
    forgetRepo(repo);
    const wt = join(tempDir('aga-wts-wt-'), 'wt');
    g(repo, 'worktree', 'add', '-q', '--detach', wt, 'evil');
    const r = await copyIncluded(repo, wt);
    assert.equal(r?.entries, 0);
    assert.match(r!.error!, /symlink/);
    assert.equal(existsSync(join(outside, '.env')), false);
  });

  it('skips an item too big for the limit and goes on with the next ones', async () => {
    const files: Record<string, string> = { 'services/api/.env': 'S=1\n' };
    for (let i = 0; i < 8; i++) files[`node_modules/p${i}.js`] = 'x\n';
    const { repo, wt } = setup('node_modules/\n.env\n', 'node_modules/\n.env\n', files);
    const r = await copyIncluded(repo, wt, { maxFiles: 5 });
    assert.equal(r?.entries, 1);
    assert.match(r!.error!, /skipped 1 item\(s\) over the copy limit .*first: node_modules/);
    assert.equal(readFileSync(join(wt, 'services/api/.env'), 'utf8'), 'S=1\n');
    assert.equal(existsSync(join(wt, 'node_modules')), false);
    // 按字节
    const big = setup('*.bin\n', '*.bin\n', { 'a.bin': 'x'.repeat(100), 'b.bin': 'y'.repeat(10) });
    const rb = await copyIncluded(big.repo, big.wt, { maxBytes: 50 });
    assert.equal(rb?.entries, 1);
    assert.ok(existsSync(join(big.wt, 'b.bin')));
    assert.equal(existsSync(join(big.wt, 'a.bin')), false);
  });

  it('stops copying once the task is gone', async () => {
    const { repo, wt } = setup('.env\n', '.env\n', { '.env': 'S\n' });
    assert.deepEqual(await copyIncluded(repo, wt, { alive: () => false }), { entries: 0 });
    assert.equal(existsSync(join(wt, '.env')), false);
  });

  it('keeps entries inside the repo', () => {
    assert.equal(_internals.insideTop('/r', '.env'), true);
    assert.equal(_internals.insideTop('/r', 'a/b'), true);
    assert.equal(_internals.insideTop('/r', '../x'), false);
    assert.equal(_internals.insideTop('/r', 'a/../../x'), false);
    assert.equal(_internals.insideTop('/r', '/etc/passwd'), false);
    assert.equal(_internals.insideTop('/r', 'C:/x'), false);
    assert.equal(_internals.insideTop('/r', ''), false);
  });
});
