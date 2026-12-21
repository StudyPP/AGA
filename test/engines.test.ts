import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, it } from 'node:test';
import { ADAPTERS, CLAUDE_TODO_ENV, linuxAgyApp, posixAgentPath, resolveShim, runEngine, type EngineEvent } from '../server/engines.ts';
import { AgentMapFold } from '../server/agentmap.ts';
import * as flags from '../server/claudeFlags.ts';
import { winArg } from '../server/platform.ts';
import { OLD_AGA_VAR, TOKEN_VAR } from '../server/claudeAuth.ts';
import { entryOf } from '../shared/agents.ts';
import { tempDir } from './helpers.ts';

const FAKE = fileURLToPath(new URL('./fixtures/fake-engine.mjs', import.meta.url));
chmodSync(FAKE, 0o755);

// 以下事件取自三个引擎的真实输出（只保留用到的字段）
describe('Claude Code adapter', () => {
  const a = ADAPTERS.cc;

  // 每次都用 --settings 打开 TodoWrite（待办列表）
  const TODO_SETTINGS = JSON.stringify({ env: CLAUDE_TODO_ENV });
  it('builds arguments for doing, reviewing and resuming', () => {
    assert.deepEqual(a.args({ write: true, prompt: 'x' }), ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'auto', '--settings', TODO_SETTINGS, '--disallowedTools', 'AskUserQuestion']);
    assert.deepEqual(a.args({ write: false, prompt: 'x', resume: 's1' }).slice(-8, -4), ['--permission-mode', 'plan', '--resume', 's1']);
    assert.equal(a.promptVia, 'stdin');
    // 这个版本认 --forward-subagent-text 时：紧跟在 --verbose 后面，--disallowedTools 还在最后
    assert.deepEqual(a.args({ write: true, prompt: 'x', forwardText: true }),
      ['-p', '--output-format', 'stream-json', '--verbose', '--forward-subagent-text', '--permission-mode', 'auto', '--settings', TODO_SETTINGS, '--disallowedTools', 'AskUserQuestion']);
    assert.ok(!a.args({ write: true, prompt: 'x', forwardText: false }).includes('--forward-subagent-text'));
  });

  it('puts fast mode and ultracode into one --settings', () => {
    const settings = (o: { fast?: boolean; ultracode?: boolean }) => {
      const args = a.args({ write: true, prompt: 'x', ...o });
      assert.ok(args.filter((x) => x === '--settings').length <= 1, 'at most one --settings');
      const i = args.indexOf('--settings');
      return i < 0 ? null : JSON.parse(args[i + 1]);
    };
    const env = CLAUDE_TODO_ENV;
    assert.deepEqual(settings({ fast: true, ultracode: true }), { fastMode: true, ultracode: true, env });
    assert.deepEqual(settings({ ultracode: true }), { ultracode: true, env });
    assert.deepEqual(settings({ fast: false }), { fastMode: false, env });
    assert.deepEqual(settings({}), { env });
    assert.deepEqual(settings({ ultracode: false }), { env });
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

  it('forwarded subagent text (--forward-subagent-text): thinking is dropped, text and grandchild tools go to the right node', () => {
    // 子 agent（toolu_1）又启动了一个 agent（toolu_g）：孙辈的帧 parent_tool_use_id = toolu_g
    const lines = [
      { type: 'assistant', parent_tool_use_id: 'toolu_1', message: { content: [
        { type: 'thinking', thinking: 'sub thinks', signature: 'sig' },
        { type: 'text', text: 'sub says\n```aga-next\nnot the step\'s\n```' },
        { type: 'tool_use', id: 'toolu_g', name: 'Agent', input: { description: 'dig deeper', prompt: 'p2', subagent_type: 'Explore' } },
      ] } },
      // 转发的子 agent 的 user 消息（它收到的提示词、思考）：不是工具结果，什么都不出
      { type: 'user', parent_tool_use_id: 'toolu_1', message: { role: 'user', content: [{ type: 'text', text: 'the prompt' }, { type: 'thinking', thinking: 'x' }] } },
      { type: 'assistant', parent_tool_use_id: 'toolu_g', message: { content: [
        { type: 'redacted_thinking', data: 'zzz' },
        { type: 'text', text: 'grandchild says' },
        { type: 'tool_use', id: 'toolu_h', name: 'Grep', input: { pattern: 'needle' } },
      ] } },
      { type: 'user', parent_tool_use_id: 'toolu_1', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_g', content: [{ type: 'text', text: 'found it' }] }] },
        tool_use_result: { status: 'completed', agentId: 'ag2', totalTokens: 42, totalToolUseCount: 1, totalDurationMs: 900, content: [{ type: 'text', text: 'found it' }] } },
    ];
    const ev = lines.flatMap((l) => a.parse(l));
    assert.ok(!ev.some((e) => e.kind === 'text' || e.kind === 'tool' || e.kind === 'question'), 'nothing reaches the step');
    assert.ok(!JSON.stringify(ev).includes('thinks') && !JSON.stringify(ev).includes('zzz'), 'thinking is dropped');
    assert.deepEqual(ev.map((e) => [e.kind, (e as any).ref]), [
      ['node-text', 'toolu_1'], ['node', 'toolu_g'], ['node-tool', 'toolu_1'],
      ['node-text', 'toolu_g'], ['node-tool', 'toolu_g'],
      ['node', 'toolu_g'],
    ]);
    const spawn = ev[1] as Extract<EngineEvent, { kind: 'node' }>;
    assert.equal(spawn.create?.parent, 'toolu_1');
    assert.equal(spawn.create?.title, 'dig deeper');
    assert.deepEqual((ev[4] as any).tool, { name: 'Grep', detail: 'needle' });
    const end = ev[5] as Extract<EngineEvent, { kind: 'node' }>;
    assert.equal(end.patch?.status, 'done');
    assert.equal(end.patch?.result, 'found it');
    // 进了地图：孙辈挂在子 agent 下面，它的文字和工具记在它自己身上
    const fold = new AgentMapFold('m1');
    fold.apply({ kind: 'node', ref: 'toolu_1', create: { kind: 'agent', title: 'child' } });
    for (const e of ev) if (e.kind === 'node' || e.kind === 'node-tool' || e.kind === 'node-text') fold.apply(e);
    const [child, grand] = fold.nodes;
    assert.equal(fold.nodes.length, 2);
    assert.equal(grand.parentId, child.id);
    assert.equal(grand.status, 'done');
    assert.deepEqual(fold.detail(grand.id)?.tools.map((x) => x.name), ['Grep']);
    assert.match(fold.detail(grand.id)?.text ?? '', /grandchild says/);
    // 子 agent 启动孙辈的那一行指向孙辈（本地编号）
    assert.deepEqual(fold.detail(child.id)?.tools, [{ name: 'Agent', detail: 'dig deeper', node: grand.id }]);
    assert.match(fold.detail(child.id)?.text ?? '', /sub says/);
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
      [{ kind: 'session', id: 'c1', map: true }, { kind: 'text', text: 'REA', delta: true }]);
    assert.deepEqual(a.parse({ event: 'step_update', step_update: { step_type: 'tool', state: 'ACTIVE', tool_name: 'run_command', tool_info: { parameters: { CommandLine: 'Get-ChildItem' } } } }),
      [{ kind: 'tool', name: 'run_command', detail: 'Get-ChildItem' }]);
    assert.deepEqual(a.parse({ event: 'step_update', step_update: { step_type: 'tool', state: 'DONE', tool_name: 'run_command' } }), [],
      'finished tool steps are not reported twice');
  });

  it('reports subagents from a real run (redacted recording): one node each, the session stays the main conversation', () => {
    const MAIN = '31fa4e77-7493-4a9f-822b-2641a27578fb';
    const KIDS = ['c078e453-89b0-4c72-8c71-798e938ac7ed', '4f424366-f2e6-47a6-b3ce-225ea7c90ecc', '7af2365d-7c64-40c9-bc38-cf3fa40220e1'];
    const lines = readFileSync(new URL('./fixtures/antigravity-subagents.jsonl', import.meta.url), 'utf8').split('\n').filter((l) => l.trim());
    const ev = lines.flatMap((l) => a.parse(JSON.parse(l)));
    const sessions = ev.filter((e): e is Extract<EngineEvent, { kind: 'session' }> => e.kind === 'session');
    assert.deepEqual([...new Set(sessions.map((e) => e.id))], [MAIN], 'a child conversation never becomes the session');
    assert.ok(sessions.every((e) => e.map === true), 'agy reports its subagents');
    const fold = new AgentMapFold('m1');
    for (const e of ev) if (e.kind === 'node' || e.kind === 'node-tool' || e.kind === 'node-text') fold.apply(e, 1000);
    // invoke_subagent 的 DONE 只是启动好了（子 agent 在那之后才开始写记录）：输出里看不出子 agent 结束，节点还在跑，也没有用时
    assert.deepEqual(fold.nodes.map((n) => [n.id, n.kind, n.parentId, n.title, n.agentType, n.status, n.durationMs]), [
      ['n1', 'agent', null, 'Role 1', 'research', 'running', undefined],
      ['n2', 'agent', null, 'Role 2', 'research', 'running', undefined],
      ['n3', 'agent', null, 'Role 3', 'research', 'running', undefined],
    ]);
    KIDS.forEach((k, i) => {
      const id = `n${i + 1}`;
      assert.equal(fold.resolve(k), id, 'the child conversation is an alias of its node');
      const d = fold.detail(id)!;
      assert.equal(d.prompt, 'x');
      assert.equal(d.ref?.conversationId, k);
      assert.equal(d.ref?.file, `file:///C:/Users/me/.gemini/antigravity-cli/brain/${k}/.system_generated/logs/transcript.jsonl`);
    });
    // 这一步的工具里：三次 invoke_subagent（点了打开对应的节点）和一次 run_command
    const tools = ev.filter((e): e is Extract<EngineEvent, { kind: 'tool' }> => e.kind === 'tool');
    assert.deepEqual(tools.map((e) => [e.name, e.detail, e.node && fold.resolve(e.node)]), [
      ['invoke_subagent', 'Role 1', 'n1'], ['invoke_subagent', 'Role 2', 'n2'], ['invoke_subagent', 'Role 3', 'n3'], ['run_command', 'x', undefined],
    ]);
    assert.deepEqual(ev.at(-1), { kind: 'done', ok: true });
  });

  it('subagent steps: several in one step, states, no step index, bad conversation ids', () => {
    const step = (o: any) => a.parse({ event: 'step_update', step_update: { step_type: 'subagent', tool_name: 'invoke_subagent', ...o } })
      .filter((e): e is Extract<EngineEvent, { kind: 'node' }> => e.kind === 'node');
    const two = step({ step_index: 7, state: 'ACTIVE', subagent_info: { subagents: [{ type_name: 'research', role: 'A', initial_prompt: 'p1' }, { type_name: 'browser', initial_prompt: 'p2' }] } });
    assert.deepEqual(two.map((e) => [e.ref, e.create?.title, e.create?.agentType, e.patch?.status, e.patch?.prompt]), [
      ['ag-step:7:0', 'A', 'research', 'running', 'p1'], ['ag-step:7:1', 'browser', 'browser', 'running', 'p2'],
    ], 'one node each, keyed by step and position; no role → the type');
    const kid = '0a81bdea-573e-4530-80f2-022175ce8aad';
    const states = (state: string, extra: any = {}) => step({ step_index: 9, state, duration_seconds: 1.5, subagent_info: { subagents: [{ role: 'r', conversation_id: kid }] }, ...extra })[0].patch;
    assert.deepEqual([states('DONE')?.status, states('DONE')?.durationMs], [undefined, undefined], 'the spawn step is done, the subagent has just started');
    assert.deepEqual([states('STATE_DONE')?.status, states('DONE', { step_type: 'other', tool_name: 'invoke_subagent' })?.status], [undefined, undefined]);
    // 不是 invoke_subagent 的一步带着子 agent（没见过，按一步的状态算）：DONE 就是结束了
    assert.deepEqual([states('DONE', { step_type: 'browser', tool_name: 'browser_subagent' })?.status, states('DONE', { step_type: 'browser', tool_name: 'browser_subagent' })?.durationMs], ['done', 1500]);
    assert.deepEqual([states('ERROR', { error_message: 'quota' })?.status, states('ERROR', { error_message: 'quota' })?.error, states('ERROR')?.durationMs], ['error', 'quota', 1500],
      'a spawn that failed ends the node');
    assert.equal(states('WAITING_FOR_USER')?.status, 'running');
    assert.equal(states('WAITING_FOR_USER')?.durationMs, undefined, 'no duration until it ends');
    assert.equal(states('CANCELED')?.status, 'stopped');
    assert.equal(states('SOMETHING_NEW')?.status, 'error', 'an unknown state that looks final');
    assert.equal(states('')?.status, undefined);
    // 没有步骤序号：按子 agent 的会话认；会话编号格式不对的不当别名也不记
    assert.equal(step({ state: 'DONE', subagent_info: { subagents: [{ role: 'r', conversation_id: kid }] } })[0].ref, kid);
    assert.deepEqual(step({ state: 'DONE', subagent_info: { subagents: [{ role: 'r', conversation_id: '../../etc' }] } }), []);
    const bad = step({ step_index: 3, state: 'DONE', subagent_info: { subagents: [{ role: 'r', conversation_id: 'ABC/../x', log_uri: 'file:///x' }] } })[0];
    assert.equal(bad.alias, undefined);
    assert.equal(bad.patch?.ref?.conversationId, undefined);
    assert.deepEqual(step({ step_index: 4, state: 'ACTIVE' }), [], 'a subagent step without subagent_info');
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
    for (const k of ['FAKE_LINES', 'FAKE_HOLD', 'FAKE_EXIT', 'FAKE_STDERR', 'FAKE_HELP']) delete process.env[k];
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

  /** 假引擎的一份拷贝：问没问过按可执行文件记，每个测试用自己的 */
  const fakeCopy = () => { const p = join(tempDir(), 'claude'); copyFileSync(FAKE, p); chmodSync(p, 0o755); return p; };
  const argvLines = () => JSON.stringify(['{"type":"assistant","message":{"content":[{"type":"text","text":"__ARGV__"}]}}', '{"type":"result","is_error":false}']);

  it('Claude Code: passes --forward-subagent-text only when its --help lists it, asking once per executable', async () => {
    process.env.FAKE_LINES = argvLines();
    const exe = fakeCopy();
    process.env.FAKE_HELP = 'Options:\n  --verbose                Override verbose mode\n  --forward-subagent-text  Forward subagent text and thinking blocks';
    const before = flags.helpProbeRuns;
    const a1: string[] = JSON.parse((await run('cc', 'x', { exe }).h.done).text);
    assert.equal(a1[a1.indexOf('--verbose') + 1], '--forward-subagent-text');
    assert.ok(a1.indexOf('--forward-subagent-text') < a1.indexOf('--disallowedTools'));
    const a2: string[] = JSON.parse((await run('cc', 'x', { exe }).h.done).text);
    assert.ok(a2.includes('--forward-subagent-text'));
    assert.equal(flags.helpProbeRuns - before, 1, 'the second run uses the cached answer');
    // 旧版本：说明里没有（只有名字相近的）
    const old = fakeCopy();
    process.env.FAKE_HELP = 'Options:\n  --verbose  Override verbose mode\n  --forward-subagent-textual  not the same flag';
    const a3: string[] = JSON.parse((await run('cc', 'x', { exe: old }).h.done).text);
    assert.ok(!a3.includes('--forward-subagent-text'));
    assert.equal(flags.helpProbeRuns - before, 2);
    // 别的 agent 不问
    process.env.FAKE_LINES = JSON.stringify(['{"event":"result","result":{"status":"SUCCESS","response":"x"}}']);
    await run('ag', 'x', { exe: fakeCopy() }).h.done;
    assert.equal(flags.helpProbeRuns - before, 2);
  });

  it('Claude Code: a --help that hangs times out quickly and the flag is left out', async () => {
    const exe = join(tempDir(), 'claude.mjs');
    writeFileSync(exe, `#!/usr/bin/env node\nif (process.argv[2] === '--help') setInterval(() => {}, 1000);\nelse import(${JSON.stringify(pathToFileURL(FAKE).href)});\n`);
    chmodSync(exe, 0o755);
    flags.setHelpProbeLimits({ local: 300 });
    try {
      process.env.FAKE_LINES = argvLines();
      process.env.FAKE_HELP = '--forward-subagent-text';
      const start = Date.now();
      const r = await run('cc', 'x', { exe }).h.done;
      assert.equal(r.ok, true);
      assert.ok(Date.now() - start < 3000, 'did not wait long');
      assert.ok(!JSON.parse(r.text).includes('--forward-subagent-text'));
    } finally {
      flags.setHelpProbeLimits({ local: 4000 });
    }
  });

  /** 一个包装脚本：--help 时跑 help 里的代码，其余交给假引擎 */
  const wrapper = (help: string, run = '') => {
    const exe = join(tempDir(), 'claude.mjs');
    writeFileSync(exe, `#!/usr/bin/env node\nimport { existsSync } from 'node:fs';\nif (process.argv[2] === '--help') { ${help} }\nelse { ${run} import(${JSON.stringify(pathToFileURL(FAKE).href)}); }\n`);
    chmodSync(exe, 0o755);
    return exe;
  };

  it('Claude Code: a --help that fails (non-zero exit) is not taken as an answer and is asked again later', async () => {
    const marker = join(tempDir(), 'ok');
    // 登录 shell 打印了一行，命令本身没找到（127）；环境好了以后才打印真正的说明
    const exe = wrapper(`if (existsSync(${JSON.stringify(marker)})) { console.log('  --forward-subagent-text  x'); } else { console.log('profile noise'); process.exit(127); }`);
    flags.setHelpProbeLimits({ retry: 50 });
    try {
      process.env.FAKE_LINES = argvLines();
      const before = flags.helpProbeRuns;
      assert.ok(!JSON.parse((await run('cc', 'x', { exe }).h.done).text).includes('--forward-subagent-text'));
      writeFileSync(marker, '');
      await new Promise((r) => setTimeout(r, 120));
      assert.ok(JSON.parse((await run('cc', 'x', { exe }).h.done).text).includes('--forward-subagent-text'));
      assert.equal(flags.helpProbeRuns - before, 2);
    } finally {
      flags.setHelpProbeLimits({ retry: 10 * 60_000 });
    }
  });

  it('Claude Code: a CLI that rejects the cached flag is re-asked and the step runs again without it', async () => {
    const marker = join(tempDir(), 'downgraded');
    // 先认；之后同一路径换成了旧版本：说明里没有，带上就报 unknown option
    const exe = wrapper(
      `console.log(existsSync(${JSON.stringify(marker)}) ? '  --verbose' : '  --forward-subagent-text  x');`,
      `if (process.argv.includes('--forward-subagent-text')) { process.stderr.write("error: unknown option '--forward-subagent-text'\\n"); process.exit(1); }`,
    );
    process.env.FAKE_LINES = argvLines();
    // 先记成“认”，再换成旧版本（路径、修改时间都没变）
    assert.equal(await flags.claudeHasFlag('--forward-subagent-text', exe), true);
    writeFileSync(marker, '');
    const pre = flags.helpProbeRuns;
    const r = await run('cc', 'x', { exe }).h.done;
    assert.equal(r.ok, true, r.error);
    assert.ok(!JSON.parse(r.text).includes('--forward-subagent-text'));
    assert.equal(flags.helpProbeRuns, pre, 'cached answer used for the first launch, the retry does not ask');
    // 下一步重新问，问出来不认：一次就跑成，不再带参数
    const r2 = await run('cc', 'x', { exe }).h.done;
    assert.equal(r2.ok, true);
    assert.ok(!JSON.parse(r2.text).includes('--forward-subagent-text'));
    assert.equal(flags.helpProbeRuns - pre, 1, 'asked again after the rejection');
  });

  it('Claude Code flag probe: re-asks when the launched script (not just node) changes, and after the ttl', async () => {
    const script = join(tempDir(), 'cli.js');
    writeFileSync(script, `console.log('  --verbose');\n`);
    // .cmd 包装解析后：cmd 是 node，脚本在 pre 里
    const node = process.execPath;
    assert.equal(await flags.claudeHasFlag('--forward-subagent-text', node, [script]), false);
    const before = flags.helpProbeRuns;
    assert.equal(await flags.claudeHasFlag('--forward-subagent-text', node, [script]), false);
    assert.equal(flags.helpProbeRuns, before, 'cached');
    writeFileSync(script, `console.log('  --forward-subagent-text  x');\n`);
    const { utimesSync } = await import('node:fs');
    const t = new Date(Date.now() + 60_000);
    utimesSync(script, t, t);
    // 问出来的答案过了 ttl 也重新问（WSL / SSH 那边看不到修改时间）
    flags.setHelpProbeLimits({ ttl: 30 });
    try {
      assert.equal(await flags.claudeHasFlag('--forward-subagent-text', node, [script]), true, 'script changed: asked again');
      assert.equal(flags.helpProbeRuns - before, 1);
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(await flags.claudeHasFlag('--forward-subagent-text', node, [script]), true);
      assert.equal(flags.helpProbeRuns - before, 2, 'expired answer re-asked');
    } finally {
      flags.setHelpProbeLimits({ ttl: 60 * 60_000 });
    }
  });

  it('Claude Code: forwarded subagent text, thinking and aga blocks stay out of the step text', async () => {
    process.env.FAKE_LINES = JSON.stringify([
      '{"type":"system","subtype":"init","session_id":"s1"}',
      '{"type":"assistant","parent_tool_use_id":null,"message":{"content":[{"type":"thinking","thinking":"main thinks"},{"type":"text","text":"main start"},{"type":"tool_use","id":"toolu_1","name":"Agent","input":{"description":"child","prompt":"p"}}]}}',
      '{"type":"assistant","parent_tool_use_id":"toolu_1","message":{"content":[{"type":"thinking","thinking":"sub thinks"},{"type":"text","text":"```aga-title\\nSub title\\n```\\n```aga-next\\nsub next\\n```"}]}}',
      '{"type":"user","parent_tool_use_id":"toolu_1","message":{"role":"user","content":[{"type":"text","text":"sub prompt"}]}}',
      '{"type":"assistant","message":{"content":[{"type":"text","text":"main end"}]}}',
      '{"type":"result","is_error":false}',
    ]);
    const { h, events } = run('cc', 'x');
    const r = await h.done;
    assert.equal(r.text, 'main start\n\nmain end');
    assert.ok(!events.some((e) => e.kind === 'question'));
    assert.deepEqual(events.filter((e) => e.kind === 'node-text').map((e) => (e as any).ref), ['toolu_1']);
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

  // 只改这次测试用的变量，结束后恢复原样
  const withEnv = async (vars: Record<string, string | undefined>, f: () => Promise<void>) => {
    const old = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
    const set = (v: Record<string, string | undefined>) => { for (const [k, x] of Object.entries(v)) { if (x === undefined) delete process.env[k]; else process.env[k] = x; } };
    set(vars);
    try { await f(); } finally { set(old); }
  };
  const echoTokens = () => {
    process.env.FAKE_LINES = JSON.stringify([
      `{"type":"assistant","message":{"content":[{"type":"text","text":"__ENV{${TOKEN_VAR}}__|__ENV{${OLD_AGA_VAR}}__"}]}}`,
      '{"type":"result","is_error":false}',
    ]);
  };

  it('never turns AGA_CLAUDE_CODE_OAUTH_TOKEN into CLAUDE_CODE_OAUTH_TOKEN for Claude Code or any other agent', async () => {
    const fakeToken = 'sk-ant-oat01-FAKEfakeFAKEfake0123456789';
    await withEnv({ [OLD_AGA_VAR]: fakeToken, [TOKEN_VAR]: undefined }, async () => {
      echoTokens();
      const r = await run('cc', 'x').h.done;
      // CLAUDE_CODE_OAUTH_TOKEN 没有设；旧变量和别的环境变量一样原样留着（AGA 不碰它）
      assert.equal(r.text, `<unset>|${fakeToken}`);
      // Antigravity 也一样：用它自己的输出格式把两个变量原样报回来
      process.env.FAKE_LINES = JSON.stringify([
        `{"event":"step_update","step_update":{"conversation_id":"c1","step_type":"agent_response","text_delta":"__ENV{${TOKEN_VAR}}__|__ENV{${OLD_AGA_VAR}}__"}}`,
        '{"event":"result","result":{"status":"SUCCESS","response":"x","conversation_id":"c1"}}',
      ]);
      const ag = await run('ag', 'x').h.done;
      assert.equal(ag.ok, true);
      assert.equal(ag.text, `<unset>|${fakeToken}`);
    });
  });

  it('leaves a CLAUDE_CODE_OAUTH_TOKEN the user set themselves exactly as it is', async () => {
    const own = 'sk-ant-oat01-OWNownOWNown0123456789';
    await withEnv({ [TOKEN_VAR]: own, [OLD_AGA_VAR]: 'sk-ant-oat01-OLDoldOLDold0123456789' }, async () => {
      echoTokens();
      const r = await run('cc', 'x').h.done;
      assert.equal(r.text, `${own}|sk-ant-oat01-OLDoldOLDold0123456789`);
    });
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

  it('does not run a non-node shim with node just because a path mentions node', () => {
    const dir = tempDir();
    mkdirSync(join(dir, 'node_modules', 'node-tool', 'bin'), { recursive: true });
    writeFileSync(join(dir, 'node_modules', 'node-tool', 'bin', 'tool'), '#!/bin/sh\n');
    writeFileSync(join(dir, 't.cmd'), '@ECHO off\r\nSET "_prog=sh"\r\n"%_prog%"  "%dp0%\\node_modules\\node-tool\\bin\\tool" %*\r\n');
    assert.deepEqual(resolveShim(join(dir, 't.cmd')), [join(dir, 't.cmd'), []]);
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

describe('to-do lists from agents', () => {
  it('Claude Code TodoWrite becomes the list, not a step; commands keep their description', () => {
    const out = ADAPTERS.cc.parse({ type: 'assistant', message: { content: [
      { type: 'tool_use', id: 't1', name: 'TodoWrite', input: { todos: [
        { content: 'Read the handoff', status: 'completed', activeForm: 'Reading the handoff' },
        { content: 'Fix the speech store', status: 'in_progress', activeForm: 'Fixing' },
        { content: 'Package', status: 'pending', activeForm: 'Packaging' },
      ] } },
      { type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'git status --short', description: 'Show git state' } },
    ] } });
    assert.deepEqual(out, [
      { kind: 'plan', items: [{ text: 'Read the handoff', status: 'done' }, { text: 'Fix the speech store', status: 'active' }, { text: 'Package', status: 'pending' }] },
      { kind: 'tool', name: 'Bash', detail: 'git status --short', desc: 'Show git state' },
    ]);
  });

  it('codex exec todo_list: the first open item is in progress while running', () => {
    const it = { id: 'i1', type: 'todo_list', items: [{ text: 'a', completed: true }, { text: 'b', completed: false }, { text: 'c', completed: false }] };
    assert.deepEqual(ADAPTERS.cx.parse({ type: 'item.updated', item: it }), [{ kind: 'plan', items: [{ text: 'a', status: 'done' }, { text: 'b', status: 'active' }, { text: 'c', status: 'pending' }] }]);
    assert.deepEqual(ADAPTERS.cx.parse({ type: 'item.completed', item: it }), [{ kind: 'plan', items: [{ text: 'a', status: 'done' }, { text: 'b', status: 'pending' }, { text: 'c', status: 'pending' }] }]);
  });
});
