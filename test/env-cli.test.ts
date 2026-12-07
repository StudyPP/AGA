// 命令行 agent（WorkBuddy 等）在 WSL / SSH 项目里：在发行版 / 远程主机上找、在那里运行；
// WSL 里没装时退回用 Windows 版（带提示）。不运行任何真的 agent：引擎是假的，或者是本机的小脚本
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { AgentId, AgentMessage, Task } from '../shared/types.ts';
import type { RunHandle, RunOptions } from '../server/engines.ts';
import { entryOf } from '../shared/agents.ts';
import { makeRepo, tempDir } from './helpers.ts';

// 数据目录在 store 模块加载时确定，所以要先设好环境变量再导入
process.env.AGA_HOME = tempDir('aga-home-');
const { Orchestrator } = await import('../server/orchestrator.ts');
const { checkCwdOk, platform } = await import('../server/platform.ts');
const { LOCATE, LOCATE_IDS, parseLocate, wslCommand } = await import('../server/wsl.ts');
const { remoteBash, sshAgentScript } = await import('../server/ssh.ts');
const { customArgs, locateCli, locateCommand, msixNpmDirs, runEngine } = await import('../server/engines.ts');

const WB = entryOf('wb')!.cli!;

interface Call { agent: AgentId; cwd: string; exe?: string; env?: unknown; agentCwd?: string; custom?: unknown }

/** 目录里放一个可执行的小脚本 */
function stub(dir: string, name: string, body = '#!/bin/sh\nexit 0\n') {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), body);
  chmodSync(join(dir, name), 0o755);
  return join(dir, name);
}

/** 假引擎：记下调用，按 respond 的结果结束 */
function fakeRunner(respond: (c: Call) => { ok?: boolean; error?: string; loggedOut?: boolean } = () => ({})) {
  const calls: Call[] = [];
  const run = (agent: AgentId, _prompt: string, o: RunOptions): RunHandle => {
    const call: Call = { agent, cwd: o.cwd, exe: o.exe, env: o.env, agentCwd: o.agentCwd, custom: o.custom };
    calls.push(call);
    const r = respond(call);
    const done = Promise.resolve(r.ok === false
      ? { ok: false, error: r.error ?? 'boom', loggedOut: r.loggedOut, text: '' }
      : { ok: true, text: `${agent} answer` });
    return { done, stop: () => {} };
  };
  return { run, calls };
}

const agentMsgs = (t: Task) => t.messages.filter((m): m is AgentMessage => m.kind === 'agent');
const WSL_ENV = { kind: 'wsl' as const, distro: 'Ubuntu', path: '/home/me/app' };

/** WSL 项目：发行版里找到的 agent 是 inDistro；本机（Windows 版）找到的是 local */
async function wslSetup(o: { inDistro: Partial<Record<AgentId, string>>; local?: (a: AgentId) => string | null; fallback?: boolean; respond?: Parameters<typeof fakeRunner>[0] }) {
  const fake = fakeRunner(o.respond);
  const orch = new Orchestrator({
    run: fake.run, locate: o.local ?? ((a) => `/fake/${a}`), windowsCliOnWsl: o.fallback ?? false,
    wsl: { envOf: () => WSL_ENV, agents: async () => ({ paths: o.inDistro, at: 0 }) },
  });
  orch.updateSettings({ agents: ['cc', 'cx', 'ag', 'wb'] });
  const t = await orch.createTask(makeRepo());
  return { orch, fake, t };
}

describe('catalog CLI agents in WSL projects', () => {
  it('runs WorkBuddy found in the distro (nvm install) through the task env', async () => {
    const exe = '/home/me/.nvm/versions/node/v20.1.0/bin/codebuddy';
    const { orch, fake, t } = await wslSetup({ inDistro: { wb: exe } });
    await orch.compare(t.id, 'hi', ['wb']);
    assert.equal(fake.calls.length, 1);
    const [c] = fake.calls;
    assert.deepEqual(c.env, WSL_ENV);
    assert.equal(c.exe, exe);
    assert.deepEqual(c.custom, WB);
    assert.equal(c.agentCwd, '/home/me/app');
    const m = agentMsgs(orch.task(t.id)!).at(-1)!;
    assert.equal(m.status, 'done');
    assert.notEqual(m.error, 'custom-env');
    assert.deepEqual(m.warnings, []);
  });

  it('falls back to the Windows CLI on the \\\\wsl.localhost path, with a warning', async () => {
    const win = '/mnt/c/Users/me/AppData/Roaming/npm/codebuddy.cmd';
    const { orch, fake, t } = await wslSetup({ inDistro: { cc: '/x/claude' }, local: (a) => (a === 'wb' ? win : `/fake/${a}`), fallback: true });
    await orch.compare(t.id, 'hi', ['wb']);
    const [c] = fake.calls;
    assert.equal(c.env, undefined);
    assert.equal(c.exe, win);
    const task = orch.task(t.id)!;
    assert.equal(c.cwd, task.cwd);
    assert.equal(c.agentCwd, task.agentCwd);
    const m = agentMsgs(task).at(-1)!;
    assert.equal(m.status, 'done');
    assert.ok(m.warnings.includes('wsl-windows-cli'));
    // 本机的 Windows 版跑通了：连接状态记成可用
    assert.equal(orch.state().agents.find((a) => a.id === 'wb')?.health, 'ready');
  });

  it('does not remap a sign-in error of the Windows fallback to wsl-login', async () => {
    const { orch, t } = await wslSetup({ inDistro: {}, fallback: true, respond: () => ({ ok: false, error: 'Please log in first', loggedOut: true }) });
    await orch.compare(t.id, 'hi', ['wb']);
    const m = agentMsgs(orch.task(t.id)!).at(-1)!;
    assert.equal(m.error, 'Please log in first');
    assert.equal(orch.state().agents.find((a) => a.id === 'wb')?.health, 'logged-out');
  });

  it('maps a sign-in error inside the distro to wsl-login', async () => {
    const { orch, t } = await wslSetup({ inDistro: { wb: '/usr/bin/codebuddy' }, respond: () => ({ ok: false, error: 'not logged in', loggedOut: true }) });
    await orch.compare(t.id, 'hi', ['wb']);
    assert.equal(agentMsgs(orch.task(t.id)!).at(-1)!.error, 'wsl-login');
  });

  it('reports wsl-missing when the fallback is off or there is no Windows CLI either', async () => {
    const off = await wslSetup({ inDistro: {}, fallback: false });
    await off.orch.compare(off.t.id, 'hi', ['wb']);
    assert.equal(agentMsgs(off.orch.task(off.t.id)!).at(-1)!.error, 'wsl-missing');
    assert.equal(off.fake.calls.length, 0);
    // 本机也没有：compare 只问本机找得到的 agent，所以用 send
    const none = await wslSetup({ inDistro: {}, fallback: true, local: (a) => (a === 'wb' ? null : `/fake/${a}`) });
    await none.orch.send(none.t.id, 'hi', 'wb', null);
    assert.equal(agentMsgs(none.orch.task(none.t.id)!).at(-1)!.error, 'wsl-missing');
    assert.equal(none.fake.calls.length, 0);
  });

  it('never falls back to Windows for Claude Code, Codex or Antigravity', async () => {
    const { orch, fake, t } = await wslSetup({ inDistro: {}, fallback: true });
    await orch.compare(t.id, 'hi', ['cc', 'cx', 'ag']);
    assert.equal(fake.calls.length, 0);
    assert.deepEqual(agentMsgs(orch.task(t.id)!).map((m) => m.error), ['wsl-missing', 'wsl-missing', 'wsl-missing']);
  });
});

describe('catalog CLI agents in SSH projects', () => {
  const SSH_ENV = { kind: 'ssh' as const, host: 'me@box', path: '/srv/app' };
  async function sshSetup(paths: Partial<Record<AgentId, string>>) {
    const fake = fakeRunner();
    const orch = new Orchestrator({ run: fake.run, locate: (a) => `/fake/${a}`, windowsCliOnWsl: true, ssh: { agents: async () => ({ paths, at: 0 }) } });
    orch.updateSettings({ agents: ['cc', 'cx', 'ag', 'wb'] });
    const t = await orch.createTask(makeRepo());
    // 远程项目要连上主机才建得出来：这里直接把任务改成远程的（只读运行，不碰远程文件）
    orch.task(t.id)!.env = SSH_ENV;
    return { orch, fake, t };
  }

  it('runs WorkBuddy found on the remote host', async () => {
    const { orch, fake, t } = await sshSetup({ wb: '/usr/local/bin/codebuddy' });
    await orch.compare(t.id, 'hi', ['wb']);
    assert.deepEqual(fake.calls[0].env, SSH_ENV);
    assert.equal(fake.calls[0].exe, '/usr/local/bin/codebuddy');
    assert.equal(fake.calls[0].agentCwd, '/srv/app');
  });

  it('reports ssh-missing (no local fallback) when the host has no WorkBuddy', async () => {
    const { orch, fake, t } = await sshSetup({});
    await orch.compare(t.id, 'hi', ['wb']);
    assert.equal(fake.calls.length, 0);
    assert.equal(agentMsgs(orch.task(t.id)!).at(-1)!.error, 'ssh-missing');
  });
});

describe('finding CLI agents in a distro or on a remote host', () => {
  it('parses every known agent from the locate output', () => {
    assert.deepEqual(parseLocate('wb=/x\ncc=\nhome=/h\nzz=/nope\ngm=/a=b'), { paths: { wb: '/x', gm: '/a=b' }, home: '/h' });
    assert.deepEqual(parseLocate(''), { paths: {}, home: undefined });
    for (const id of ['cc', 'cx', 'ag', 'gm', 'cu', 'cp', 'oc', 'qw', 'wb']) assert.ok(LOCATE_IDS.includes(id as AgentId), id);
  });

  it('finds an nvm-installed codebuddy that is not on the PATH (real bash)', { skip: process.platform === 'win32' && 'needs bash' }, () => {
    const home = tempDir('aga-locate-');
    const bin = join(home, '.nvm/versions/node/v20.1.0/bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'codebuddy'), '#!/bin/sh\nexit 0\n');
    chmodSync(join(bin, 'codebuddy'), 0o755);
    // 旧版本里的不选
    const old = join(home, '.nvm/versions/node/v18.0.0/bin');
    mkdirSync(old, { recursive: true });
    writeFileSync(join(old, 'codebuddy'), '#!/bin/sh\nexit 0\n');
    chmodSync(join(old, 'codebuddy'), 0o755);
    const out = execFileSync('/bin/bash', ['-c', LOCATE], { encoding: 'utf8', env: { HOME: home, PATH: '/usr/bin:/bin' } });
    const r = parseLocate(out);
    assert.equal(r.paths.wb, join(bin, 'codebuddy'));
    assert.equal(r.home, home);
    assert.equal(r.paths.gm, undefined);
  });

  it('finds the second command name (cbc) when the first is missing', { skip: process.platform === 'win32' && 'needs bash' }, () => {
    const home = tempDir('aga-locate-');
    mkdirSync(join(home, '.local/bin'), { recursive: true });
    writeFileSync(join(home, '.local/bin/cbc'), '#!/bin/sh\n');
    chmodSync(join(home, '.local/bin/cbc'), 0o755);
    const out = execFileSync('/bin/bash', ['-c', LOCATE], { encoding: 'utf8', env: { HOME: home, PATH: '/usr/bin:/bin' } });
    assert.equal(parseLocate(out).paths.wb, join(home, '.local/bin/cbc'));
  });

  it('skips Windows-drive copies (npm shims on /mnt/c) for CLI agents only', () => {
    const lines = LOCATE.split('\n');
    // 命令行 agent 用 pickl；Claude Code、Codex、Antigravity 不变
    for (const id of ['gm', 'cu', 'cp', 'oc', 'qw', 'wb']) assert.ok(lines.some((l) => l.startsWith(`${id}=$(pickl `)), id);
    for (const id of ['cc', 'cx', 'ag']) assert.ok(lines.some((l) => l.startsWith(`${id}=$(pick `)), id);
  });

  it('pickl passes over /mnt/<drive> paths and takes the next one (real bash)', { skip: process.platform === 'win32' && 'needs bash' }, () => {
    const dir = tempDir('aga-pickl-');
    const linux = stub(join(dir, 'bin'), 'codebuddy');
    const defs = LOCATE.split('\n').filter((l) => /^pickl?\(\)/.test(l)).join('\n');
    const run = (fn: string, ...args: string[]) => execFileSync('/bin/bash', ['-c', `${defs}\n${fn} "$@"`, 'x', ...args], { encoding: 'utf8' }).trim();
    assert.equal(run('pickl', '/mnt/c/Users/me/AppData/Roaming/npm/codebuddy', linux), linux);
    assert.equal(run('pickl', '/mnt/D/npm/codebuddy'), '');
    assert.equal(run('pickl', '', linux), linux);
    // 真的 Windows 盘上的可执行文件（drvfs 上都是 0777）：pick 会选它，pickl 不选
    const win = ['/mnt/c/Windows/System32/cmd.exe', '/mnt/c/Windows/explorer.exe'].find((p) => existsSync(p));
    if (win) {
      assert.equal(run('pick', win, linux), win);
      assert.equal(run('pickl', win, linux), linux);
    }
  });
});

describe('starting a CLI agent in the env', () => {
  const other = { kind: 'wsl' as const, distro: 'Other-Distro', path: '/home/me/app' };

  it('wraps wsl.exe with a PATH prefix only when asked', () => {
    const plain = wslCommand(other, '/usr/bin/codex', ['app-server']);
    assert.deepEqual(plain.args, ['-d', 'Other-Distro', '--cd', '/home/me/app', '--exec', '/bin/bash', '-lc', 'exec "$@"', 'aga', '/usr/bin/codex', 'app-server']);
    const exe = '/home/me/.nvm/versions/node/v20.1.0/bin/codebuddy';
    const withPath = wslCommand(other, exe, ['-p', 'two\nlines'], other.path, { prependPath: '/home/me/.nvm/versions/node/v20.1.0/bin' });
    assert.deepEqual(withPath.args, ['-d', 'Other-Distro', '--cd', '/home/me/app', '--exec', '/bin/bash', '-lc',
      '[ -x "$1/node" ] && PATH="$1:$PATH"; shift; exec "$@"', 'aga', '/home/me/.nvm/versions/node/v20.1.0/bin', exe, '-p', 'two\nlines']);
  });

  it('the wsl.exe script puts the dir first on PATH only when it has a node, and keeps the arguments (real bash)', { skip: process.platform === 'win32' && 'needs bash' }, () => {
    const base = tempDir('aga-wslcmd-');
    const withNode = join(base, 'my bin');
    stub(withNode, 'node');
    const plainDir = join(base, 'no node');
    mkdirSync(plainDir);
    const run = (dir: string) => {
      const c = wslCommand(other, '/bin/sh', ['-c', 'printf "%s|%s" "${PATH%%:*}" "$1"', 'x', 'a "b"\nc'], other.path, { prependPath: dir });
      const i = c.args.indexOf('-lc');
      return execFileSync('/bin/bash', ['--noprofile', '--norc', '-c', ...c.args.slice(i + 1)], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } });
    };
    assert.equal(run(withNode), `${withNode}|a "b"\nc`);
    // 目录里没有 node（例如 /usr/bin）：PATH 不动，不盖过用户自己排好的顺序
    assert.equal(run(plainDir), '/usr/bin|a "b"\nc');
  });

  it('the ssh command is a base64 bash script any login shell reads the same way', () => {
    const remote = sshAgentScript('/srv/app', '/usr/bin/codex', ['x', "\\'(touch p)\\'", 'two\nlines'], '/tmp/p.pid');
    // 远程登录 shell 看到的只有固定的字符和 base64：没有参数里的引号、反斜杠、换行
    const m = /^exec bash -lc 'eval "\$\(printf %s ([A-Za-z0-9+/=]+) \| base64 -d\)"'$/.exec(remote);
    assert.ok(m, remote);
    const script = Buffer.from(m[1], 'base64').toString('utf8');
    assert.equal(script, `set -- '/srv/app' '/usr/bin/codex' 'x' '\\'\\''(touch p)\\'\\''' 'two\nlines'\ncd "$1" || exit 97; shift; echo $$ > '/tmp/p.pid'; exec "$@"`);
    assert.equal(remoteBash('echo hi'), `exec bash -lc 'eval "$(printf %s ${Buffer.from('echo hi').toString('base64')} | base64 -d)"'`);
  });

  it('the ssh script changes into the project, prefixes PATH and keeps the arguments (real bash)', { skip: process.platform === 'win32' && 'needs bash' }, () => {
    const dir = tempDir('aga-ssh-');
    const pid = join(dir, 'pid');
    const nodeDir = join(dir, 'n');
    stub(nodeDir, 'node');
    const nasty = "it's\nfine \\'(touch pwned)\\' $(touch pwned2) `touch pwned3`";
    const run = (prependPath: string, shell: string) => {
      const script = sshAgentScript(dir, '/bin/sh', ['-c', 'printf "%s|%s|%s" "$PWD" "${PATH%%:*}" "$1"', 'x', nasty], pid, { prependPath });
      // 远程用的是登录 shell：本机测试换成不读配置的 bash
      const local = script.replace(/^exec bash -lc /, 'exec bash --noprofile --norc -c ');
      return execFileSync(shell, ['-c', local], { encoding: 'utf8', cwd: dir, env: { PATH: '/usr/bin:/bin', HOME: dir } });
    };
    for (const shell of ['/bin/sh', '/bin/bash', ...['/usr/bin/fish', '/bin/zsh', '/usr/bin/zsh'].filter((p) => existsSync(p))]) {
      assert.equal(run(nodeDir, shell), `${dir}|${nodeDir}|${nasty}`, shell);
    }
    // 目录里没有 node：PATH 不动
    assert.equal(run(join(dir, 'nothing'), '/bin/sh'), `${dir}|/usr/bin|${nasty}`);
    for (const f of ['pwned', 'pwned2', 'pwned3']) assert.equal(existsSync(join(dir, f)), false, f);
  });

  it('runs a catalog CLI in the env with its prompt intact (stub CLI in this distro)', {
    skip: (platform !== 'wsl' || !process.env.WSL_DISTRO_NAME) && 'needs to run inside WSL',
  }, async () => {
    const dir = tempDir('aga-envcli-');
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    const stub = join(bin, 'codebuddy');
    // 假的命令行：输出 PATH 的第一个目录、工作目录和收到的参数
    writeFileSync(stub, '#!/bin/sh\nprintf "%s\\n" "${PATH%%:*}" "$PWD"\nfor a in "$@"; do printf "[%s]\\n" "$a"; done\n');
    chmodSync(stub, 0o755);
    // nvm 的目录里有 node：才会放到 PATH 最前面
    writeFileSync(join(bin, 'node'), '#!/bin/sh\n');
    chmodSync(join(bin, 'node'), 0o755);
    const env = { kind: 'wsl' as const, distro: process.env.WSL_DISTRO_NAME!, path: dir };
    const h = runEngine('wb', 'line one\nline "two"', { cwd: dir, write: false, onEvent: () => {}, custom: WB, env, exe: stub, model: 'm1', effort: 'high' });
    const r = await h.done;
    assert.equal(r.ok, true, r.error);
    const lines = r.text.split('\n');
    assert.equal(lines[0], bin);
    assert.equal(lines[1], dir);
    const { args } = customArgs(WB.read, 'line one\nline "two"', 'm1', 'high');
    assert.ok(args.includes('--effort') && args.includes('high'), 'the effort reaches the CLI');
    assert.equal(r.text.slice(r.text.indexOf('\n', lines[0].length + 1) + 1), args.map((a) => `[${a}]\n`).join(''));
  });

  it('reports a missing CLI in the env instead of the old custom-env error', async () => {
    const r = await runEngine('wb', 'x', { cwd: '/', write: false, onEvent: () => {}, custom: WB, env: other }).done;
    assert.equal(r.error, 'wsl-missing');
    const s = await runEngine('wb', 'x', { cwd: '/', write: false, onEvent: () => {}, custom: WB, env: { kind: 'ssh', host: 'h', path: '/' } }).done;
    assert.equal(s.error, 'ssh-missing');
  });
});

describe('Windows lookups', () => {
  it('finds npm dirs inside MSIX package containers', () => {
    const root = tempDir('aga-pkgs-');
    mkdirSync(join(root, 'AnthropicPBC.Claude_x/LocalCache/Roaming/npm'), { recursive: true });
    mkdirSync(join(root, 'Other.App_y/LocalCache/Local'), { recursive: true });
    // 别的包（沙盒里的商店应用能往自己的 LocalCache 里写）不看
    mkdirSync(join(root, 'Evil.Store.App_8wekyb3d8bbwe/LocalCache/Roaming/npm'), { recursive: true });
    mkdirSync(join(root, 'AnthropicPBC.Claude_x.evil/LocalCache/Roaming/npm'), { recursive: true });
    assert.deepEqual(msixNpmDirs(root), [join(root, 'AnthropicPBC.Claude_x/LocalCache/Roaming/npm')]);
    assert.deepEqual(msixNpmDirs(join(root, 'nope')), []);
    assert.deepEqual(msixNpmDirs(null), []);
  });

  it('looks in MSIX npm dirs only for CLI agent commands, not for node or npm', () => {
    const npm = tempDir('aga-msixnpm-');
    stub(npm, 'aga-no-such-cli-zz.cmd', '@echo off\r\n');
    stub(npm, 'node.exe');
    const dirs = () => [npm];
    assert.equal(locateCli(['aga-no-such-cli-yy', 'aga-no-such-cli-zz'], dirs), join(npm, 'aga-no-such-cli-zz.cmd'));
    assert.equal(locateCli(['../aga-no-such-cli-zz'], dirs), null);
    // 通用的查找（node、npm 也用它）不看 MSIX 目录
    assert.equal(locateCommand('aga-no-such-cli-zz'), null);
  });

  it('never tests agents from a \\\\wsl.localhost or ssh:// folder', () => {
    assert.equal(checkCwdOk('\\\\wsl.localhost\\Ubuntu\\home\\me', 'windows'), false);
    assert.equal(checkCwdOk('\\\\wsl$\\Ubuntu\\home', 'windows'), false);
    assert.equal(checkCwdOk('//wsl.localhost/Ubuntu/home', 'windows'), false);
    assert.equal(checkCwdOk('ssh://box/srv', 'windows'), false);
    assert.equal(checkCwdOk('C:\\Users\\me\\app', 'windows'), true);
    assert.equal(checkCwdOk('/mnt/c/Users/me/app', 'wsl'), true);
    assert.equal(checkCwdOk('/home/me/app', 'wsl'), false);
    assert.equal(checkCwdOk('', 'windows'), false);
  });
});

describe('env error texts', () => {
  it('has the new texts in both languages and drops custom-env', async () => {
    const { DICTS } = await import('../web/src/i18n.ts');
    for (const d of [DICTS.zh, DICTS.en] as Record<string, string>[]) {
      for (const k of ['warn.wsl-windows-cli', 'err.wsl-missing-cli', 'err.ssh-missing-cli']) assert.ok(d[k], k);
      assert.equal(d['err.custom-env'], undefined);
      assert.ok(d['err.wsl-missing-cli'].includes('{install}') && d['err.wsl-missing-cli'].includes('{cmd}'));
      assert.ok(!/claude, codex login/.test(d['err.wsl-login']));
      assert.ok(d['warn.wsl-windows-cli'].includes('\\\\wsl.localhost'));
    }
  });
});
