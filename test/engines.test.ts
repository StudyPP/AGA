import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, it } from 'node:test';
import { ADAPTERS, linuxAgyApp, nodeDirIn, posixAgentPath, resolveShim, runEngine, type EngineEvent } from '../server/engines.ts';
import { cliSetupScript } from '../server/orchestrator.ts';
import { winArg } from '../server/platform.ts';
import { AGA_TOKEN_VAR, setRegistryReader, setStartupToken, TOKEN_VAR } from '../server/claudeAuth.ts';
import { entryOf } from '../shared/agents.ts';
import { tempDir } from './helpers.ts';

const FAKE = fileURLToPath(new URL('./fixtures/fake-engine.mjs', import.meta.url));
chmodSync(FAKE, 0o755);
// 测试里不去读真的 Windows 注册表
setRegistryReader(async () => null);

// 以下事件取自三个引擎的真实输出（只保留用到的字段）
describe('Claude Code adapter', () => {
  const a = ADAPTERS.cc;

  it('builds arguments for doing, reviewing and resuming', () => {
    assert.deepEqual(a.args({ write: true, prompt: 'x' }), ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'auto', '--disallowedTools', 'AskUserQuestion']);
    assert.deepEqual(a.args({ write: false, prompt: 'x', resume: 's1' }).slice(-6, -2), ['--permission-mode', 'plan', '--resume', 's1']);
    assert.equal(a.promptVia, 'stdin');
  });

  it('puts fast mode and ultracode into one --settings', () => {
    const settings = (o: { fast?: boolean; ultracode?: boolean }) => {
      const args = a.args({ write: true, prompt: 'x', ...o });
      assert.ok(args.filter((x) => x === '--settings').length <= 1, 'at most one --settings');
      const i = args.indexOf('--settings');
      return i < 0 ? null : JSON.parse(args[i + 1]);
    };
    assert.deepEqual(settings({ fast: true, ultracode: true }), { fastMode: true, ultracode: true });
    assert.deepEqual(settings({ ultracode: true }), { ultracode: true });
    assert.deepEqual(settings({ fast: false }), { fastMode: false });
    assert.equal(settings({}), null);
    assert.equal(settings({ ultracode: false }), null);
  });

  it('parses session, text, tool use and the result', () => {
    assert.deepEqual(a.parse({ type: 'system', subtype: 'init', session_id: 's1' }), [{ kind: 'session', id: 's1', map: true }]);
    assert.deepEqual(a.parse({
      type: 'assistant',
      message: { content: [{ type: 'text', text: 'Done.' }, { type: 'tool_use', name: 'Bash', input: { command: 'npm test' } }] },
    }), [{ kind: 'text', text: 'Done.' }, { kind: 'tool', name: 'Bash', detail: 'npm test' }]);
    assert.deepEqual(a.parse({ type: 'result', subtype: 'success', is_error: false, result: 'Done.', total_cost_usd: 0.01, usage: { input_tokens: 3, output_tokens: 4 } }),
      [{ kind: 'usage', usage: { inputTokens: 3, outputTokens: 4, cachedTokens: 0, costUsd: 0.01 } }, { kind: 'done', ok: true }]);
  });

  it('leaves subagent output (parent_tool_use_id) out of the step', () => {
    assert.deepEqual(a.parse({
      type: 'assistant', parent_tool_use_id: 'toolu_1',
      message: { content: [{ type: 'text', text: 'sub says' }, { type: 'tool_use', name: 'Bash', input: { command: 'pytest' } },
        { type: 'tool_use', name: 'AskUserQuestion', input: { questions: [{ question: 'q?', options: [{ label: 'a' }] }] } }] },
    }), [
      // 进 agent 地图里那个子 agent；子 agent 的提问不算这一步的
      { kind: 'node-text', ref: 'toolu_1', text: 'sub says' },
      { kind: 'node-tool', ref: 'toolu_1', tool: { name: 'Bash', detail: 'pytest' } },
    ]);
    // 主线程的 parent_tool_use_id 是 null：照常
    assert.deepEqual(a.parse({ type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'text', text: 'main' }] } }), [{ kind: 'text', text: 'main' }]);
  });

  it('recognises a signed-out engine', () => {
    const done = a.parse({ type: 'result', subtype: 'success', is_error: true, result: 'Not logged in · Please run /login' }).at(-1) as Extract<EngineEvent, { kind: 'done' }>;
    assert.equal(done.ok, false);
    assert.equal(done.loggedOut, true);
  });

  it('reports denied permissions as warnings', () => {
    const ev = a.parse({ type: 'result', is_error: false, permission_denials: [{ tool_name: 'Bash', tool_input: { command: 'rm -rf x' } }] });
    assert.deepEqual(ev[0], { kind: 'warn', text: 'denied:Bash rm -rf x' });
  });
});

describe('Codex adapter', () => {
  const a = ADAPTERS.cx;

  it('uses a sandbox matching the role, and resumes through "exec resume"', () => {
    assert.deepEqual(a.args({ write: true, prompt: 'x' }), ['exec', '--json', '--skip-git-repo-check', '-s', 'workspace-write', '-']);
    assert.deepEqual(a.args({ write: false, prompt: 'x', resume: 't1' }),
      ['exec', 'resume', '--json', '--skip-git-repo-check', '-c', 'sandbox_mode="read-only"', 't1', '-']);
  });

  it('parses thread, commands, file changes, messages and the end of the turn', () => {
    assert.deepEqual(a.parse({ type: 'thread.started', thread_id: 't1' }), [{ kind: 'session', id: 't1' }]);
    assert.deepEqual(a.parse({ type: 'item.started', item: { type: 'command_execution', command: 'node -v' } }), [{ kind: 'tool', name: 'shell', detail: 'node -v' }]);
    assert.deepEqual(a.parse({ type: 'item.completed', item: { type: 'file_change', changes: [{ path: 'a.js' }, { path: 'b.js' }] } }),
      [{ kind: 'tool', name: 'edit', detail: 'a.js, b.js' }]);
    assert.deepEqual(a.parse({ type: 'item.completed', item: { type: 'agent_message', text: 'READY' } }), [{ kind: 'text', text: 'READY' }]);
    assert.deepEqual(a.parse({ type: 'item.completed', item: { type: 'error', message: 'Code Mode is unavailable' } }),
      [{ kind: 'warn', text: 'Code Mode is unavailable' }]);
    assert.deepEqual(a.parse({ type: 'turn.completed', usage: {} }), [{ kind: 'done', ok: true }]);
    assert.equal((a.parse({ type: 'turn.failed', error: { message: 'boom' } })[0] as any).ok, false);
  });
});

describe('Antigravity adapter', () => {
  const a = ADAPTERS.ag;

  it('passes the prompt as an argument, uses plan mode only when read-only', () => {
    assert.deepEqual(a.args({ write: true, prompt: 'do it' }), ['-p', 'do it', '--output-format', 'stream-json']);
    assert.deepEqual(a.args({ write: false, prompt: 'q', resume: 'c1' }),
      ['-p', 'q', '--output-format', 'stream-json', '--mode', 'plan', '--conversation', 'c1']);
    assert.equal(a.promptVia, 'argv');
  });

  it('parses streamed text and tool steps', () => {
    assert.deepEqual(a.parse({ event: 'step_update', step_update: { conversation_id: 'c1', step_type: 'agent_response', state: 'ACTIVE', text_delta: 'REA' } }),
      [{ kind: 'session', id: 'c1' }, { kind: 'text', text: 'REA', delta: true }]);
    assert.deepEqual(a.parse({ event: 'step_update', step_update: { step_type: 'tool', state: 'ACTIVE', tool_name: 'run_command', tool_info: { parameters: { CommandLine: 'Get-ChildItem' } } } }),
      [{ kind: 'tool', name: 'run_command', detail: 'Get-ChildItem' }]);
    assert.deepEqual(a.parse({ event: 'step_update', step_update: { step_type: 'tool', state: 'DONE', tool_name: 'run_command' } }), [],
      'finished tool steps are not reported twice');
  });

  it('treats a "successful" run with denied actions and no answer as a failure', () => {
    const ev = a.parse({ event: 'result', result: { status: 'SUCCESS', response: '', denied_actions: [{ action: 'command', display_name: 'Bash' }] } });
    assert.deepEqual(ev, [{ kind: 'warn', text: 'denied:Bash' }, { kind: 'done', ok: false, error: 'denied' }]);
  });

  it('keeps a run with denied actions that still produced an answer', () => {
    const ev = a.parse({ event: 'result', result: { status: 'SUCCESS', response: 'Here is my review', denied_actions: [{ display_name: 'Bash' }] } });
    assert.deepEqual(ev.at(-1), { kind: 'done', ok: true });
  });
});

describe('runEngine', () => {
  afterEach(() => {
    for (const k of ['FAKE_LINES', 'FAKE_HOLD', 'FAKE_EXIT', 'FAKE_STDERR']) delete process.env[k];
  });

  const run = (agent: 'cc' | 'cx' | 'ag', prompt: string, extra: Partial<Parameters<typeof runEngine>[2]> = {}) => {
    const events: EngineEvent[] = [];
    const h = runEngine(agent, prompt, { cwd: tempDir(), write: false, exe: FAKE, onEvent: (e) => events.push(e), ...extra });
    return { h, events };
  };

  it('sends the prompt on stdin and collects session and text', async () => {
    process.env.FAKE_LINES = JSON.stringify([
      '{"type":"system","subtype":"init","session_id":"s1"}',
      '{"type":"assistant","message":{"content":[{"type":"text","text":"got: __STDIN__"}]}}',
      'not json, ignored',
      '{"type":"result","is_error":false}',
    ]);
    const { h, events } = run('cc', '多行\n任务');
    const r = await h.done;
    assert.equal(r.ok, true);
    assert.equal(r.session, 's1');
    assert.equal(r.text, 'got: 多行\n任务');
    assert.deepEqual(events.map((e) => e.kind), ['session', 'text', 'usage'], 'done is returned, not emitted');
  });

  it('Claude Code: subagent frames do not reach the step text or tools', async () => {
    process.env.FAKE_LINES = JSON.stringify([
      '{"type":"system","subtype":"init","session_id":"s1"}',
      '{"type":"assistant","parent_tool_use_id":null,"message":{"content":[{"type":"text","text":"main start"},{"type":"tool_use","id":"toolu_1","name":"Agent","input":{"description":"find tests","prompt":"p"}}]}}',
      '{"type":"assistant","parent_tool_use_id":"toolu_1","message":{"content":[{"type":"text","text":"sub text"},{"type":"tool_use","id":"toolu_2","name":"Bash","input":{"command":"pytest"}}]}}',
      '{"type":"assistant","message":{"content":[{"type":"text","text":"main end"}]}}',
      '{"type":"result","is_error":false}',
    ]);
    const { h, events } = run('cc', 'x');
    const r = await h.done;
    assert.equal(r.ok, true);
    assert.equal(r.text, 'main start\n\nmain end');
    assert.deepEqual(events.flatMap((e) => (e.kind === 'tool' ? [e.name] : [])), ['Agent']);
  });

  it('Claude Code: adds up the usage of every result in the process, not the resumed session\'s running total', async () => {
    // 真实录下的三个 result（一次 --resume 的运行，工作流结束后又开了一轮）：modelUsage 含以前几次运行的
    const results = readFileSync(new URL('./fixtures/claude-subagents.jsonl', import.meta.url), 'utf8').split('\n').filter((l) => l.includes('"type":"result"'));
    assert.equal(results.length, 3);
    process.env.FAKE_LINES = JSON.stringify(['{"type":"system","subtype":"init","session_id":"s1"}', ...results]);
    const r = await run('cc', 'x').h.done;
    const since = results.map((l) => Object.values<any>(JSON.parse(l).model_usage_since_last_result)[0]).filter(Boolean);
    const sum = (k: string) => since.reduce((n, m) => n + m[k], 0);
    assert.equal(r.usage?.outputTokens, sum('outputTokens'));
    assert.equal(r.usage?.cachedTokens, sum('cacheReadInputTokens'));
    assert.equal(r.usage?.inputTokens, sum('inputTokens') + sum('cacheCreationInputTokens'));
    assert.ok(Math.abs(r.usage!.costUsd! - sum('costUSD')) < 1e-9);
    assert.ok(r.usage!.costUsd! < JSON.parse(results[2]).total_cost_usd, 'less than the running total that includes earlier runs');
  });

  it('records raw engine lines only when AGA_ENGINE_TEE is set', async () => {
    const dir = join(tempDir(), 'tee');
    process.env.FAKE_LINES = JSON.stringify(['{"type":"system","subtype":"init","session_id":"s1"}', 'not json', '{"type":"result","is_error":false}']);
    await run('cc', 'x').h.done;
    assert.equal(existsSync(dir), false, 'off by default');
    process.env.AGA_ENGINE_TEE = dir;
    try { await run('cc', 'x').h.done; } finally { delete process.env.AGA_ENGINE_TEE; }
    const files = readdirSync(dir);
    assert.equal(files.length, 1);
    assert.match(files[0], /^cc-\d+-\d+\.jsonl$/);
    assert.equal(readFileSync(join(dir, files[0]), 'utf8'), '{"type":"system","subtype":"init","session_id":"s1"}\nnot json\n{"type":"result","is_error":false}\n');
  });

  it('passes the prompt as an argument for Antigravity and closes stdin', async () => {
    process.env.FAKE_LINES = JSON.stringify([
      '{"event":"step_update","step_update":{"conversation_id":"c1","step_type":"agent_response","text_delta":"__ARGV__"}}',
      '{"event":"result","result":{"status":"SUCCESS","response":"x","conversation_id":"c1"}}',
    ]);
    const { h } = run('ag', 'hello world');
    const r = await h.done;
    assert.equal(r.ok, true);
    assert.deepEqual(JSON.parse(r.text).slice(0, 2), ['-p', 'hello world']);
  });

  it('truncates very long prompts passed as arguments', async () => {
    process.env.FAKE_LINES = JSON.stringify([
      '{"event":"step_update","step_update":{"step_type":"agent_response","text_delta":"__ARGV__"}}',
      '{"event":"result","result":{"status":"SUCCESS","response":"x"}}',
    ]);
    const { h } = run('ag', 'x'.repeat(50000));
    const sent = JSON.parse((await h.done).text)[1] as string;
    assert.ok(sent.length < 30000);
    assert.match(sent, /truncated/);
  });

  it('reports a failure with the last lines of stderr when the engine gives no result', async () => {
    process.env.FAKE_STDERR = 'line 1\nline 2\nfatal: something broke\n';
    process.env.FAKE_EXIT = '3';
    const r = await run('cx', 'x', { protocol: 'exec' }).h.done;
    assert.equal(r.ok, false);
    assert.match(r.error!, /fatal: something broke/);
  });

  it('recognises a signed-out engine from stderr', async () => {
    process.env.FAKE_STDERR = 'Error: Authentication required\n';
    process.env.FAKE_EXIT = '1';
    const r = await run('ag', 'x').h.done;
    assert.equal(r.loggedOut, true);
  });

  it('can be stopped', async () => {
    process.env.FAKE_LINES = JSON.stringify(['{"type":"thread.started","thread_id":"t9"}']);
    process.env.FAKE_HOLD = '1';
    const { h, events } = run('cx', 'x', { protocol: 'exec' });
    const start = Date.now();
    while (!events.length && Date.now() - start < 5000) await new Promise((r) => setTimeout(r, 10));
    h.stop();
    const r = await h.done;
    assert.equal(r.ok, false);
    assert.equal(r.error, 'stopped');
    assert.equal(r.session, 't9');
  });

  it('passes the AGA token to Claude Code as CLAUDE_CODE_OAUTH_TOKEN, not the AGA variable itself', async () => {
    const fakeToken = 'sk-ant-oat01-FAKEfakeFAKEfake0123456789';
    // 启动时拿到的值（真的 process.env 里的已在启动时删掉）；注册表读不出时用它
    setStartupToken(fakeToken);
    setRegistryReader(async () => undefined);
    try {
      process.env.FAKE_LINES = JSON.stringify([
        `{"type":"assistant","message":{"content":[{"type":"text","text":"__ENV{${TOKEN_VAR}}__|__ENV{${AGA_TOKEN_VAR}}__"}]}}`,
        '{"type":"result","is_error":false}',
      ]);
      const r = await run('cc', 'x').h.done;
      assert.equal(r.text, `${fakeToken}|<unset>`);
      // 别的 agent 不给
      const cx = await run('ag', 'x').h.done;
      assert.ok(!cx.text.includes(`${fakeToken}|`));
    } finally {
      setStartupToken(undefined);
      setRegistryReader(async () => null);
    }
  });

  it('marks a Claude Code refresh failure on stderr as logged out', async () => {
    process.env.FAKE_STDERR = 'Failed to authenticate: OAuth session expired and could not be refreshed\n';
    process.env.FAKE_EXIT = '1';
    const r = await run('cc', 'x').h.done;
    assert.equal(r.ok, false);
    assert.equal(r.loggedOut, true);
  });

  it('reports a missing engine without spawning anything', async () => {
    const r = await runEngine('cc', 'x', { cwd: tempDir(), write: false, exe: '', onEvent: () => {} }).done;
    assert.deepEqual(r, { ok: false, error: 'missing', text: '' });
  });
});

describe('registered agents', () => {
  it('fills {prompt}, {model} and {effort}, dropping a flag when its value is not chosen', async () => {
    const { customArgs } = await import('../server/engines.ts');
    assert.deepEqual(customArgs('-p {prompt} --model {model}', 'hi there', 'pro'), { args: ['-p', 'hi there', '--model', 'pro'], viaStdin: false });
    assert.deepEqual(customArgs('-p {prompt} --model {model}', 'hi', ''), { args: ['-p', 'hi'], viaStdin: false });
    assert.deepEqual(customArgs('run --quiet', 'hi'), { args: ['run', '--quiet'], viaStdin: true });
    // {effort} 和 {model} 一样：没选时连同前面的选项一起去掉
    assert.deepEqual(customArgs('-p {prompt} --model {model} --effort {effort}', 'hi', 'pro', 'max').args, ['-p', 'hi', '--model', 'pro', '--effort', 'max']);
    assert.deepEqual(customArgs('-p {prompt} --model {model} --effort {effort}', 'hi', 'pro').args, ['-p', 'hi', '--model', 'pro']);
    assert.deepEqual(customArgs('-p {prompt} --effort={effort}', 'hi', '', 'low').args, ['-p', 'hi', '--effort=low']);
  });
});

// npm（cmd-shim）在 Windows 上生成的 .cmd 包装（只保留最后一行的结构）
const shim = (target: string) => `@ECHO off\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n)\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${target}" %*\r\n`;

describe('npm command shims', () => {
  it('runs the entry script with node, whether it is a .js file or an extensionless node script', () => {
    const dir = tempDir();
    for (const [name, target] of [['js', 'node_modules\\pkg\\cli.js'], ['bare', 'node_modules\\@tencent-ai\\codebuddy-code\\bin\\codebuddy']]) {
      const file = join(dir, ...target.split('\\'));
      mkdirSync(join(file, '..'), { recursive: true });
      writeFileSync(file, '#!/usr/bin/env node\n');
      writeFileSync(join(dir, `${name}.cmd`), shim(target));
      const [cmd, args] = resolveShim(join(dir, `${name}.cmd`));
      assert.match(cmd, /node/, name);
      assert.deepEqual(args, [file], name);
    }
  });

  it('leaves a shim alone when its entry is missing or it does not run node', () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'gone.cmd'), shim('node_modules\\gone\\cli.js'));
    assert.deepEqual(resolveShim(join(dir, 'gone.cmd')), [join(dir, 'gone.cmd'), []]);
    mkdirSync(join(dir, 'bin'));
    writeFileSync(join(dir, 'bin', 'tool'), '#!/bin/sh\n');
    writeFileSync(join(dir, 'sh.cmd'), '@ECHO off\r\n"%dp0%\\bin\\tool" %*\r\n');
    assert.deepEqual(resolveShim(join(dir, 'sh.cmd')), [join(dir, 'sh.cmd'), []]);
  });

  it('finds a desktop app\'s bundled Node through its current-version file', () => {
    const root = join(tempDir(), 'versions');
    for (const v of ['22.1.0', '20.0.0']) {
      mkdirSync(join(root, v, 'bin'), { recursive: true });
      for (const n of ['node', 'node.exe']) writeFileSync(join(root, v, 'bin', n), '');
    }
    writeFileSync(join(root, 'current'), '20.0.0\n');
    assert.equal(nodeDirIn(root), join(root, '20.0.0', 'bin'));
    // current 写的不是版本名：退回到版本目录里的一个
    writeFileSync(join(root, 'current'), '../evil\n');
    assert.ok(nodeDirIn(root)?.startsWith(root));
    assert.equal(nodeDirIn(join(root, 'none')), null);
  });

  it('does not run a non-node shim with node just because a path mentions node', () => {
    const dir = tempDir();
    mkdirSync(join(dir, 'node_modules', 'node-tool', 'bin'), { recursive: true });
    writeFileSync(join(dir, 'node_modules', 'node-tool', 'bin', 'tool'), '#!/bin/sh\n');
    writeFileSync(join(dir, 't.cmd'), '@ECHO off\r\nSET "_prog=sh"\r\n"%_prog%"  "%dp0%\\node_modules\\node-tool\\bin\\tool" %*\r\n');
    assert.deepEqual(resolveShim(join(dir, 't.cmd')), [join(dir, 't.cmd'), []]);
  });
});

describe('one-click CLI setup script', () => {
  const wb = entryOf('wb')!;

  it('installs into the per-user npm folder, then runs the CLI to sign in', () => {
    const { ps, sh } = cliSetupScript(wb, "C:\\Users\\o'neil\\node");
    assert.match(ps, /\$env:Path = 'C:\\Users\\o''neil\\node' \+ ';'/);
    assert.match(ps, /& npm\.cmd install -g --prefix \$prefix '@tencent-ai\/codebuddy-code'/);
    assert.match(ps, /if \(\$LASTEXITCODE -ne 0\)/);
    assert.match(ps, /& \(Join-Path \$prefix 'codebuddy\.cmd'\)$/);
    assert.match(sh, /npm install -g --prefix "\$HOME\/\.local" '@tencent-ai\/codebuddy-code' && .* && 'codebuddy'$/);
    assert.ok(!cliSetupScript(wb, null).ps.includes('$env:Path = \''));
  });

  it('refuses agents without a setup entry', () => {
    assert.throws(() => cliSetupScript(entryOf('gm')!, null), /not-found/);
  });
});

describe('Windows terminal arguments', () => {
  it('quotes arguments with spaces or quotes and leaves plain ones alone', () => {
    assert.equal(winArg('login'), 'login');
    assert.equal(winArg('C:\\Users\\John Smith\\x.js'), '"C:\\Users\\John Smith\\x.js"');
    assert.equal(winArg('a "b"'), '"a \\"b\\""');
    assert.equal(winArg('C:\\dir with space\\'), '"C:\\dir with space\\\\"');
    assert.equal(winArg(''), '""');
  });
});

describe('finding agents on native Linux', { skip: process.platform === 'win32' && 'POSIX paths' }, () => {
  /** 在临时用户目录里放一个假的可执行文件 */
  const fake = (home: string, rel: string, mode = 0o755) => {
    const p = join(home, rel);
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(p, '#!/bin/sh\n');
    chmodSync(p, mode);
    return p;
  };
  /** PATH 换成一个空的（或给定的）文件夹 */
  const withPath = <T,>(dir: string, fn: () => T): T => {
    const saved = process.env.PATH;
    process.env.PATH = dir;
    try { return fn(); } finally { process.env.PATH = saved; }
  };

  it('finds claude in ~/.claude/local and ~/.local/bin', () => {
    const home = tempDir();
    const empty = tempDir();
    const local = fake(home, '.claude/local/claude');
    assert.equal(withPath(empty, () => posixAgentPath('cc', home)), local);
    assert.equal(withPath(empty, () => posixAgentPath('cx', home)), null);
  });

  it('finds codex inside a VS Code / Cursor extension', () => {
    const home = tempDir();
    const p = fake(home, '.cursor/extensions/openai.chatgpt-1.2.3/bin/linux-x86_64/codex');
    fake(home, '.cursor/extensions/other.ext-1.0.0/bin/linux-x86_64/codex');
    assert.equal(withPath(tempDir(), () => posixAgentPath('cx', home)), p);
  });

  it('prefers PATH over the fallbacks', () => {
    const home = tempDir();
    const bin = tempDir();
    fake(home, '.local/bin/claude');
    const onPath = fake(bin, 'claude');
    assert.equal(withPath(bin, () => posixAgentPath('cc', home)), onPath);
  });

  it('looks for agy in ~/.gemini/bin first', () => {
    const home = tempDir();
    const bin = tempDir();
    fake(bin, 'agy');
    const own = fake(home, '.gemini/bin/agy');
    assert.equal(withPath(bin, () => posixAgentPath('ag', home)), own);
  });

  it('ignores files that are not executable', () => {
    const home = tempDir();
    fake(home, '.local/bin/claude', 0o644);
    assert.equal(withPath(tempDir(), () => posixAgentPath('cc', home)), null);
  });

  it('finds the Antigravity desktop app', () => {
    assert.equal(linuxAgyApp((p) => p === '/usr/share/antigravity/antigravity', () => '/x/antigravity'), '/usr/share/antigravity/antigravity');
    assert.equal(linuxAgyApp(() => false, (n) => (n === 'antigravity' ? '/home/me/bin/antigravity' : null)), '/home/me/bin/antigravity');
    assert.equal(linuxAgyApp(() => false, () => null), null);
  });
});
