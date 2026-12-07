import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { AgentId } from '../shared/types.ts';
import type { RunHandle, RunOptions } from '../server/engines.ts';
import { makeRepo, tempDir, waitFor } from './helpers.ts';

// 数据目录在 store 模块加载时确定：先设好环境变量再导入
process.env.AGA_HOME = tempDir('aga-home-');
const { Orchestrator } = await import('../server/orchestrator.ts');
const { launchCmd, resolveCustomPath } = await import('../server/engines.ts');
const { cleanVersion, diagnosticsText, redactHome } = await import('../server/diagnostics.ts');
const { reviewChecklist, reviewPrompt, reviewRequestPrompt, reviewTextPrompt, pickPrompt } = await import('../server/prompts.ts');

const same = (p: string) => p;

function bins() {
  const dir = tempDir('aga-bin-');
  const exec = join(dir, 'claude');
  writeFileSync(exec, '#!/bin/sh\necho 1.0\n');
  chmodSync(exec, 0o755);
  const plain = join(dir, 'notes.txt');
  writeFileSync(plain, 'x');
  chmodSync(plain, 0o644);
  // npm（cmd-shim）生成的包装：能改用 node 直接跑入口
  mkdirSync(join(dir, 'node_modules/codex/bin'), { recursive: true });
  writeFileSync(join(dir, 'node_modules/codex/bin/codex.js'), 'console.log(1)');
  const cmd = join(dir, 'codex.cmd');
  writeFileSync(cmd, '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\codex\\bin\\codex.js" %*\r\n');
  // 普通批处理：不经 cmd.exe 启动不了
  const bat = join(dir, 'run.bat');
  writeFileSync(bat, '@echo off\r\nnode x.js %*\r\n');
  // 旁边有 npm 的 .cmd 的 .ps1，和没有的
  const ps1 = join(dir, 'codex.ps1');
  writeFileSync(ps1, 'Write-Output 1');
  const lonePs1 = join(dir, 'agy.ps1');
  writeFileSync(lonePs1, 'Write-Output 1');
  const bare = join(dir, 'tool');
  writeFileSync(join(dir, 'tool.exe'), 'MZ');
  const sub = join(dir, 'folder');
  mkdirSync(sub);
  return { dir, exec, plain, cmd, bat, ps1, lonePs1, bare, sub };
}

describe('custom agent paths', () => {
  const b = bins();

  it('accepts executable files on Mac / Linux and rejects everything else', () => {
    assert.equal(resolveCustomPath(b.exec, 'other', same), b.exec);
    assert.equal(resolveCustomPath(`  "${b.exec}" `, 'mac', same), b.exec);
    assert.equal(resolveCustomPath(b.plain, 'other', same), null);
    assert.equal(resolveCustomPath(b.sub, 'other', same), null);
    assert.equal(resolveCustomPath(join(b.dir, 'missing'), 'other', same), null);
    assert.equal(resolveCustomPath('', 'other', same), null);
    assert.equal(resolveCustomPath(undefined, 'other', same), null);
    // .cmd 在 Mac / Linux 上没有执行权限：不算
    assert.equal(resolveCustomPath(b.cmd, 'other', same), null);
  });

  it('accepts .exe and npm wrappers on Windows and tries .exe when no extension is given', () => {
    assert.equal(resolveCustomPath(b.cmd, 'windows', same), b.cmd);
    // .ps1 换成旁边 npm 的 .cmd；没有的不收（不经 PowerShell 启动）
    assert.equal(resolveCustomPath(b.ps1, 'windows', same), b.cmd);
    assert.equal(resolveCustomPath(b.lonePs1, 'windows', same), null);
    // 普通批处理不经 cmd.exe 启动不了：不收，照常自动查找
    assert.equal(resolveCustomPath(b.bat, 'windows', same), null);
    assert.equal(resolveCustomPath(b.bare, 'windows', same), `${b.bare}.exe`);
    assert.equal(resolveCustomPath(b.plain, 'windows', same), null);
    assert.equal(resolveCustomPath(b.sub, 'windows', same), null);
    // WSL：Windows 的程序按扩展名，Linux 的按执行权限
    assert.equal(resolveCustomPath(b.ps1, 'wsl', same), b.cmd);
    assert.equal(resolveCustomPath(b.exec, 'wsl', same), b.exec);
  });

  it('converts the path to the local form first', () => {
    const seen: string[] = [];
    const r = resolveCustomPath('C:\\tools\\claude.exe', 'windows', (p) => { seen.push(p); return b.cmd; });
    assert.deepEqual(seen, ['C:\\tools\\claude.exe']);
    assert.equal(r, b.cmd);
  });

  it('launches plain files as is and npm wrappers through node, never through PowerShell', () => {
    assert.deepEqual(launchCmd(b.exec), [b.exec, []]);
    const [cmd, args] = launchCmd(b.cmd);
    assert.notEqual(cmd, b.cmd);
    assert.match(args[0], /codex\.js$/);
    assert.deepEqual(launchCmd(b.ps1), [cmd, args]);
    assert.deepEqual(launchCmd(b.lonePs1), [b.lonePs1, []]);
  });

  it('uses the custom path in detection, runs and health checks, and falls back when it is unusable', async () => {
    const calls: { agent: AgentId; exe?: string }[] = [];
    const run = (agent: AgentId, _p: string, o: RunOptions): RunHandle => {
      calls.push({ agent, exe: o.exe });
      return { done: Promise.resolve({ ok: true, text: 'OK' }), stop: () => {} };
    };
    const orch = new Orchestrator({ run: run as never, locate: (a) => `/auto/${a}` });
    const info = (a: AgentId) => orch.agents().find((x) => x.id === a)!;
    assert.equal(orch.enginePaths().cc, '/auto/cc');
    assert.equal(info('cc').customPath, undefined);

    orch.updateSettings({ agentPaths: { cc: b.exec } });
    assert.equal(orch.enginePaths().cc, b.exec);
    assert.equal(info('cc').customPath, true);
    // 其他 agent 不受影响
    assert.equal(orch.enginePaths().cx, '/auto/cx');

    await orch.check('cc');
    await orch.check('cx');
    assert.deepEqual(calls.map((c) => [c.agent, c.exe]), [['cc', b.exec], ['cx', undefined]]);
    assert.equal(orch.state().agents.find((a) => a.id === 'cc')?.health, 'ready');

    // 路径不能用：退回自动查找，之前的检查结果作废
    orch.updateSettings({ agentPaths: { cc: b.plain } });
    assert.equal(orch.enginePaths().cc, '/auto/cc');
    assert.equal(info('cc').customPath, undefined);
    assert.equal(info('cc').health, 'untested');

    orch.updateSettings({ agentPaths: { cc: '' } });
    assert.equal(orch.state().settings.agentPaths, undefined);
    assert.equal(orch.enginePaths().cc, '/auto/cc');
  });
});

describe('review checklist', () => {
  it('is empty without instructions and is added to every reviewer prompt', () => {
    assert.equal(reviewChecklist('en', undefined), '');
    assert.equal(reviewChecklist('en', '   \n'), '');
    const list = '- check i18n\n- no console.log';
    assert.match(reviewChecklist('en', list), /^Review checklist from the user/);
    assert.match(reviewChecklist('zh', list), /^用户的审查清单/);
    const prompts = [
      reviewPrompt('en', 'task', 'cc', 'diff --git a/x b/x', undefined, list),
      reviewPrompt('zh', 'task', null, 'diff --git a/x b/x', undefined, list),
      reviewTextPrompt('en', 'task', 'cc', 'plan', 'the plan', undefined, list),
      reviewRequestPrompt('en', 'task', undefined, list),
      pickPrompt('en', 'task', [{ agent: 'cc', diff: 'd1', text: '' }, { agent: 'cx', diff: 'd2', text: '' }], undefined, list),
    ];
    for (const p of prompts) assert.ok(p.includes('no console.log'), p);
    // 放在 diff 之前：走命令行参数、长度受限的引擎截断时先截掉的是 diff
    const p = prompts[0];
    assert.ok(p.indexOf('no console.log') < p.indexOf('```diff'));
    assert.ok(!reviewPrompt('en', 'task', 'cc', 'diff').includes('checklist'));
  });

  it('caps very long instructions', () => {
    const out = reviewChecklist('en', 'x'.repeat(9000));
    assert.ok(out.length < 4100);
  });

  it('reaches the reviewer in a real review run', async () => {
    const prompts: { agent: AgentId; prompt: string }[] = [];
    const run = (agent: AgentId, prompt: string, o: RunOptions): RunHandle => {
      prompts.push({ agent, prompt });
      // 执行者改一个文件，审查者才有 diff 可看
      if (o.write) writeFileSync(join(o.cwd, 'refund.js'), 'const refunds = [1];\n');
      return { done: Promise.resolve({ ok: true, text: agent === 'cx' ? '```json\n{"verdict":"pass","summary":"ok","items":[]}\n```' : 'did it' }), stop: () => {} };
    };
    const orch = new Orchestrator({ run: run as never, locate: (a) => `/auto/${a}` });
    orch.updateSettings({ reviewInstructions: 'Always check the README' });
    const repo = makeRepo();
    const t = await orch.createTask(repo);
    await orch.send(t.id, 'change something', 'cc', 'cx');
    await waitFor(() => prompts.some((p) => p.agent === 'cx'));
    assert.ok(prompts.find((p) => p.agent === 'cx')!.prompt.includes('Always check the README'));
    assert.ok(!prompts.find((p) => p.agent === 'cc')!.prompt.includes('Always check the README'));
  });
});

describe('running task count', () => {
  it('counts tasks while an agent runs', async () => {
    let release = () => {};
    const run = (_a: AgentId, _p: string, _o: RunOptions): RunHandle => ({
      done: new Promise((r) => { release = () => r({ ok: true, text: 'done' }); }),
      stop: () => release(),
    });
    const orch = new Orchestrator({ run: run as never, locate: (a) => `/auto/${a}` });
    const t = await orch.createTask(makeRepo());
    assert.equal(orch.runningTasks(), 0);
    const p = orch.send(t.id, 'hi', 'cc', null);
    await waitFor(() => orch.runningTasks() === 1);
    release();
    await p;
    await waitFor(() => orch.runningTasks() === 0);
  });
});

describe('diagnostics', () => {
  const homes = ['/home/alice', 'C:\\Users\\Alice', '/mnt/c/Users/Alice'];

  it('replaces home folders with ~ only at path boundaries', () => {
    assert.equal(redactHome('/home/alice/.local/bin/claude', homes), '~/.local/bin/claude');
    assert.equal(redactHome('/home/alice', homes), '~');
    // 不是这个用户目录的不当成它，但兜底规则照样去掉用户名
    assert.equal(redactHome('/home/alicex/bin', homes), '~/bin');
    assert.equal(redactHome('c:\\users\\alice\\AppData\\x.exe', homes), '~\\AppData\\x.exe');
    assert.equal(redactHome('C:/Users/Alice/bin/a', homes), '~/bin/a');
    assert.equal(redactHome('/mnt/c/Users/Alice/.codex/codex.exe', homes), '~/.codex/codex.exe');
    assert.equal(redactHome('x', ['', '/', null, undefined]), 'x');
  });

  it('removes user names even when the home folder was not detected', () => {
    // WSL 下 winHome 猜成了别的用户，路径在另一个盘或另一个用户下
    assert.equal(redactHome('/mnt/c/Users/alice/AppData/Roaming/npm/codex.cmd', ['/mnt/c/Users/Default']), '/mnt/c/Users/<user>/AppData/Roaming/npm/codex.cmd');
    assert.equal(redactHome('D:\\Users\\alice.work\\bin\\claude.exe', []), 'D:\\Users\\<user>\\bin\\claude.exe');
    assert.equal(redactHome('c:/users/bob/x', []), 'c:/Users/<user>/x');
    assert.equal(redactHome('path /home/carol/.local/bin/claude', []), 'path ~/.local/bin/claude');
    assert.equal(redactHome('/Users/dave/bin/codex', []), '~/bin/codex');
    assert.equal(redactHome('\\\\wsl.localhost\\Ubuntu\\home\\erin\\bin', []), '\\\\wsl.localhost\\Ubuntu\\home\\<user>\\bin');
    // 不是用户目录的路径不动
    assert.equal(redactHome('/usr/local/bin/claude · 1.0', []), '/usr/local/bin/claude · 1.0');
  });

  it('keeps the first line of --version output', () => {
    assert.equal(cleanVersion('\n2.0.1 (Claude Code)\nmore'), '2.0.1 (Claude Code)');
    assert.equal(cleanVersion('\u001b[1mcodex-cli 0.5\u001b[0m'), '[1mcodex-cli 0.5[0m');
    assert.equal(cleanVersion('   '), null);
    assert.equal(cleanVersion('y'.repeat(300))?.length, 80);
  });

  it('writes only versions, environment and agent status', () => {
    const text = diagnosticsText({
      version: '0.9.0', os: 'Linux 6.1', arch: 'x64', platform: 'wsl', node: '20.1.0', electron: '33.0.0', git: 'native',
      dataDir: '/home/alice/.aga/',
      agents: [
        { id: 'cc', name: 'Claude Code', path: 'C:\\Users\\Alice\\.local\\bin\\claude.exe', health: 'ready', version: '2.0.1 (Claude Code)', customPath: true },
        { id: 'cx', name: 'Codex', path: null, health: 'missing', version: null },
      ],
      wsl: [{ agents: ['cc', 'cx'] }, { agents: [] }],
      ssh: 2,
    }, homes);
    assert.match(text, /^AGA 0\.9\.0/);
    assert.match(text, /Electron 33\.0\.0/);
    assert.match(text, /Data folder: \.aga$/m);
    assert.match(text, /cc Claude Code: ready · 2\.0\.1 \(Claude Code\) · ~\\\.local\\bin\\claude\.exe \(custom path\)/);
    assert.match(text, /cx Codex: missing · not found/);
    assert.match(text, /WSL distros: 2\n {2}distro 1: cc, cx\n {2}distro 2: no agents/);
    assert.match(text, /SSH connections: 2$/);
    assert.ok(!/alice/i.test(text), text);
  });

  it('says when WSL was not checked and leaves it out where there is none', () => {
    const base = { version: '1', os: 'Darwin', arch: 'arm64', platform: 'mac', node: '20', git: 'missing', dataDir: '.aga', agents: [], ssh: 0 };
    assert.match(diagnosticsText({ ...base, wsl: undefined }, []), /WSL: not checked/);
    assert.ok(!diagnosticsText({ ...base, wsl: null }, []).includes('WSL'));
    assert.match(diagnosticsText(base as never, []), /browser mode/);
  });

  it('adds the terminal backend row, without the home folder', () => {
    const base = { version: '1', os: 'Linux', arch: 'x64', platform: 'other', node: '20', git: 'native', dataDir: '.aga', agents: [], ssh: 0 };
    assert.match(diagnosticsText({ ...base, terminal: { ok: true, version: '1.2.0-beta.18', error: null } }, []), /Terminal backend: node-pty 1\.2\.0-beta\.18$/);
    const bad = diagnosticsText({ ...base, terminal: { ok: false, version: null, error: 'Cannot find /home/alice/app/pty.node' } }, ['/home/alice']);
    assert.match(bad, /Terminal backend: unavailable \(Cannot find ~\/app\/pty\.node\)$/);
    assert.ok(!diagnosticsText(base, []).includes('Terminal'));
  });
});
