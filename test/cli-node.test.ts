// npm 装的命令行 agent（Gemini CLI、Qwen Code、OpenCode、Copilot、WorkBuddy 的 CodeBuddy Code……）要用 Node.js 运行：
// 找到了命令、却找不到 node 时（例如以前用 WorkBuddy 一键安装、借用了软件自带的 Node），不显示就绪，说要先装 Node.js。
// 另外：WorkBuddy 指向软件里引擎的自定义路径说明原因；旧的软件引擎配置目录（数据目录下 engines/wb）启动时删掉。
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import type { AgentMessage, Task } from '../shared/types.ts';
import { makeRepo, tempDir } from './helpers.ts';

process.env.AGA_HOME = tempDir('aga-home-');
const { Orchestrator } = await import('../server/orchestrator.ts');
const { nodeMissing, nodeShebang } = await import('../server/engines.ts');
const { platform } = await import('../server/platform.ts');
const { dropOldEngineConfig } = await import('../server/store.ts');

const file = (p: string, body = '', mode = 0o644) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, body); chmodSync(p, mode); return p; };
/** npm（cmd-shim）给 node 脚本生成的 .cmd 包装 */
const shim = (target: string) => `@ECHO off\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n)\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${target}" %*\r\n`;
const noNode = () => null;
const hasNode = () => '/usr/bin/node';

describe('npm-installed command lines need Node.js', () => {
  it('a .cmd shim of a node script needs node: missing when no node is found', () => {
    const dir = tempDir('nn-cmd-');
    file(join(dir, 'node_modules/@google/gemini-cli/dist/index.js'), '');
    const cmd = file(join(dir, 'gemini.cmd'), shim('node_modules\\@google\\gemini-cli\\dist\\index.js'));
    assert.equal(nodeMissing(cmd, noNode), true);
    assert.equal(nodeMissing(cmd, hasNode), false);
    // .ps1 看旁边的 .cmd
    assert.equal(nodeMissing(file(join(dir, 'gemini.ps1'), ''), noNode), true);
    // 包装旁边带着 node.exe：用它
    file(join(dir, 'node.exe'), '', 0o755);
    assert.equal(nodeMissing(cmd, noNode), false);
  });

  it('other wrappers and programs do not need node', () => {
    const dir = tempDir('nn-other-');
    // 入口不是 node 脚本、入口不在
    assert.equal(nodeMissing(file(join(dir, 'sh.cmd'), '@ECHO off\r\n"%dp0%\\bin\\tool" %*\r\n'), noNode), false);
    assert.equal(nodeMissing(file(join(dir, 'gone.cmd'), shim('node_modules\\x\\gone.js')), noNode), false);
    assert.equal(nodeMissing(file(join(dir, 'tool.exe'), 'MZ', 0o755), noNode), false);
    assert.equal(nodeMissing(join(dir, 'not-there'), noNode), false);
  });

  it('reads the #! line of a script', () => {
    const dir = tempDir('nn-sheb-');
    assert.equal(nodeShebang(file(join(dir, 'a'), '#!/usr/bin/env node\nconsole.log(1)\n')), 'node');
    assert.equal(nodeShebang(file(join(dir, 'b'), '#!/usr/bin/env -S node --no-warnings=ExperimentalWarning\n')), 'node');
    assert.equal(nodeShebang(file(join(dir, 'c'), '#!/opt/node/bin/node\n')), '/opt/node/bin/node');
    assert.equal(nodeShebang(file(join(dir, 'd'), '#!/bin/sh\nexec node x\n')), null);
    assert.equal(nodeShebang(file(join(dir, 'e'), '#!/usr/bin/env python3\n')), null);
    assert.equal(nodeShebang(file(join(dir, 'f'), '\x7fELF')), null);
    assert.equal(nodeShebang(join(dir, 'none')), null);
  });

  it('a node script (what npm installs on Mac and Linux) needs node on PATH', () => {
    if (platform === 'windows') return;
    const dir = tempDir('nn-script-');
    const cli = file(join(dir, 'codebuddy'), '#!/usr/bin/env node\n', 0o755);
    assert.equal(nodeMissing(cli, noNode), true);
    assert.equal(nodeMissing(cli, hasNode), false);
    // 写死的 node 路径：看它在不在
    assert.equal(nodeMissing(file(join(dir, 'fixed'), `#!${join(dir, 'missing', 'node')}\n`, 0o755), hasNode), true);
    assert.equal(nodeMissing(file(join(dir, 'shell'), '#!/bin/sh\n', 0o755), noNode), false);
  });
});

describe('an agent whose command line needs Node.js that is not installed', () => {
  const agentMsgs = (t: Task) => t.messages.filter((m): m is AgentMessage => m.kind === 'agent');

  it('is not Ready: shows no-node, does not start checks, runs, model reads or sign-in', async () => {
    const cli = file(join(tempDir('nn-orch-'), 'gemini'), '#!/usr/bin/env node\n', 0o755);
    let missing = false;
    const calls: string[] = [];
    const orch = new Orchestrator({
      run: (agent, prompt) => { calls.push(`${agent}:${prompt.slice(0, 10)}`); return { done: Promise.resolve({ ok: true, text: 'OK' }), stop: () => {} }; },
      locate: (a) => (a === 'gm' ? cli : null),
      nodeMissing: (p) => missing && p === cli,
      modelCatalog: async (agent) => ({ agent, models: [], fast: false }),
    });
    orch.updateSettings({ agents: ['cc', 'gm'] });
    await orch.check('gm');
    const gm = () => orch.state().agents.find((a) => a.id === 'gm')!;
    assert.equal(gm().health, 'ready');
    // 以前就绪（借用软件的 Node 时），现在找不到 node
    missing = true;
    orch.detect();
    assert.equal(gm().health, 'error');
    assert.equal(gm().healthDetail, 'no-node');
    assert.equal(gm().checkedAt, undefined);
    assert.equal(gm().path !== null, true, 'the command itself was found');
    const n = calls.length;
    await orch.check('gm');
    assert.equal(calls.length, n, 'the check does not start it');
    assert.equal(gm().healthDetail, 'no-node');
    assert.equal((await orch.models('gm')).error, 'no-node');
    await assert.rejects(orch.openLogin('gm'), /no-node/);
    const t = await orch.createTask(makeRepo());
    await orch.send(t.id, 'task', 'gm', null);
    assert.equal(calls.length, n, 'the run does not start it');
    assert.equal(agentMsgs(t)[0].error, 'no-node');
    // 装好 Node.js、重新检测：不再报错；以前的“就绪”已经不算数，是未测试（没点“测试”也一样）
    missing = false;
    orch.detect();
    assert.equal(gm().health, 'untested');
    assert.equal(gm().healthDetail, undefined);
  });
});

describe('WorkBuddy custom path inside the app', () => {
  it('is refused with its own error, and the settings stay as they were', () => {
    const orch = new Orchestrator({ run: () => ({ done: Promise.resolve({ ok: true, text: '' }), stop: () => {} }), locate: () => null });
    orch.updateSettings({ agents: ['cc', 'wb'], agentPaths: { wb: '/home/me/.local/bin/codebuddy' } });
    const engine = 'C:\\Users\\me\\AppData\\Local\\Programs\\WorkBuddyAI\\resources\\app.asar.unpacked\\cli\\bin\\codebuddy';
    const lang = orch.state().settings.lang;
    assert.throws(() => orch.updateSettings({ agentPaths: { wb: engine }, lang: lang === 'zh' ? 'en' : 'zh' }), /wb-app-engine/);
    assert.deepEqual(orch.state().settings.agentPaths, { wb: '/home/me/.local/bin/codebuddy' });
    assert.equal(orch.state().settings.lang, lang, 'nothing else in the same change is applied');
    // 其他 agent 不管
    orch.updateSettings({ agentPaths: { cc: '/opt/app.asar.unpacked/cli/bin/codebuddy' } });
    assert.equal(orch.state().settings.agentPaths?.cc, '/opt/app.asar.unpacked/cli/bin/codebuddy');
  });
});

describe('old WorkBuddy app engine config folder', () => {
  it('engines/wb in the data folder is removed; other things stay', () => {
    const root = tempDir('nn-data-');
    file(join(root, 'engines/wb/settings.json'), '{}');
    file(join(root, 'engines/wb/sub/x'), 'x');
    dropOldEngineConfig(root);
    assert.equal(existsSync(join(root, 'engines')), false, 'empty engines folder removed too');
    file(join(root, 'engines/wb/a'), 'a');
    file(join(root, 'engines/other/b'), 'b');
    dropOldEngineConfig(root);
    assert.equal(existsSync(join(root, 'engines/wb')), false);
    assert.equal(existsSync(join(root, 'engines/other/b')), true);
    // 没有时什么也不做
    dropOldEngineConfig(root);
    dropOldEngineConfig(join(root, 'nothing-here'));
  });
});
