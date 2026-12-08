// WorkBuddy（CodeBuddy Code）用 stream-json 运行：回复、工具、agent 地图、用量、会话编号、未登录、不认这个参数的旧版本。
// 不运行真的 agent：引擎是 fixtures/fake-engine.mjs，输出的是合成的帧（fixtures/codebuddy-stream.jsonl）。
// 合成帧的样子照 CodeBuddy 程序包里写帧的代码：StreamJsonView 的 createMinimalSystemMessage / emitTaskEvent /
// startKeepalive、StreamJsonMessageTransformers.transformToAssistantMessage / transformToUserMessageFromFunctionResult、
// createResultMessage、CliExecutor.writeError。
// AGA 用 -p、文字输入运行它，这时没有后台运行（isBackgroundExecutionBlocked）：要求后台的 Agent 前台跑完、
// 要求后台的 Bash 被拒绝，所以端到端的样本里没有 task_* 帧；task_* 帧（交互 / stream-json 输入时才有）单独测
import assert from 'node:assert/strict';
import { chmodSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, it } from 'node:test';
import type { AgentId, AgentMessage } from '../shared/types.ts';
import { entryOf, LOGGED_OUT_RE } from '../shared/agents.ts';
import type { EngineEvent, RunHandle, RunOptions } from '../server/engines.ts';
import { makeRepo, tempDir } from './helpers.ts';

// 数据目录在 store 模块加载时确定，所以要先设好环境变量再导入
process.env.AGA_HOME = tempDir('aga-home-');
const { Orchestrator } = await import('../server/orchestrator.ts');
const { codebuddyParser, codebuddyResultUsage, codebuddyUsage, customArgs, frameSplitter, plainFilter, runEngine } = await import('../server/engines.ts');
const { AgentMapFold } = await import('../server/agentmap.ts');
const { mapState } = await import('../web/src/agentmap/model.ts');

const FAKE = fileURLToPath(new URL('./fixtures/fake-engine.mjs', import.meta.url));
chmodSync(FAKE, 0o755);
const STREAM = readFileSync(new URL('./fixtures/codebuddy-stream.jsonl', import.meta.url), 'utf8').trim().split('\n');
const SESSION = 'cb-0b7e2f4a-1c3d-4e5f-8a9b-0c1d2e3f4a5b';
const WB = entryOf('wb')!.cli!;
const INIT = `{"type":"system","subtype":"init","session_id":"${SESSION}"}`;
const DONE = '{"type":"result","subtype":"success","is_error":false,"result":""}';

afterEach(() => {
  for (const k of ['FAKE_LINES', 'FAKE_HOLD', 'FAKE_EXIT', 'FAKE_STDERR']) delete process.env[k];
});

const run = (lines: string[], extra: Partial<RunOptions> = {}) => {
  process.env.FAKE_LINES = JSON.stringify(lines);
  const events: EngineEvent[] = [];
  const h = runEngine('wb', 'check the tests', { cwd: tempDir(), write: false, exe: FAKE, custom: WB, onEvent: (e) => events.push(e), ...extra });
  return { h, events };
};

describe('WorkBuddy templates', () => {
  it('asks for stream-json without --verbose and keeps -y / --permission-mode as before', () => {
    assert.equal(WB.format, 'claude-stream');
    assert.equal(entryOf('wb')!.mapSupport, 'live');
    const w = customArgs(WB.write, 'hi', 'm', '').args;
    const r = customArgs(WB.read, 'hi', 'm', '').args;
    assert.deepEqual(w, ['-p', '-y', '--output-format', 'stream-json', '--model', 'm', 'hi']);
    assert.deepEqual(r, ['-p', '--permission-mode', 'plan', '--output-format', 'stream-json', '--model', 'm', 'hi']);
    assert.ok(!r.includes('-y'), '-y would override plan mode');
    assert.ok(![...w, ...r].includes('--verbose'), 'CodeBuddy does not need --verbose for stream-json');
  });

  it('the args reach the CLI unchanged', async () => {
    const { h } = run([INIT, '{"type":"assistant","message":{"content":[{"type":"text","text":"__ARGV__"}]}}', DONE]);
    const r = await h.done;
    assert.equal(r.ok, true, r.error);
    assert.deepEqual(JSON.parse(r.text), customArgs(WB.read, 'check the tests', undefined, undefined).args);
  });
});

describe('CodeBuddy stream parser', () => {
  it('maps task_type tool names to node kinds and ignores keepalive / status / ai-title / topic frames', () => {
    const p = codebuddyParser();
    const kind = (task_type: string) => {
      const [e] = p({ type: 'system', subtype: 'task_started', task_id: `t-${task_type}`, task_type, description: 'd' });
      return e?.kind === 'node' ? [e.create?.kind, e.create?.background] : null;
    };
    assert.deepEqual(kind('Agent'), ['agent', true]);
    assert.deepEqual(kind('Bash'), ['shell', true]);
    assert.deepEqual(kind('PowerShell'), ['shell', true]);
    assert.deepEqual(kind('local_workflow'), ['workflow', true]);
    assert.deepEqual(kind('Mystery'), ['other', true]);
    for (const f of [
      { type: 'system', subtype: 'keepalive', uuid: 'k', session_id: 's' },
      { type: 'system', subtype: 'status', status: 'compacting', session_id: 's' },
      { type: 'system', subtype: 'mcp_status', event: 'start', servers: [] },
      { type: 'ai-title', id: 'x', aiTitle: 'T', session_id: 's' },
      { type: 'topic', id: 'y', topic: 'T', session_id: 's' },
      { type: 'stream_event', event: { type: 'content_block_delta' }, session_id: 's', parent_tool_use_id: null },
    ]) assert.deepEqual(p(f), [], JSON.stringify(f));
  });

  it('reads usage from the result without the always-zero cost; error results use errors[]', () => {
    const p = codebuddyParser();
    // input_tokens 是 prompt_tokens，已经包含读缓存的 6 个
    const ok = p({ type: 'result', subtype: 'success', is_error: false, result: 'x', total_cost_usd: 0, usage: { input_tokens: 10, output_tokens: 4, cache_creation_input_tokens: null, cache_read_input_tokens: 6 } });
    assert.deepEqual(ok, [{ kind: 'usage', usage: { inputTokens: 4, outputTokens: 4, cachedTokens: 6 } }, { kind: 'done', ok: true }]);
    const bad = p({ type: 'result', subtype: 'error_during_execution', is_error: true, total_cost_usd: 0, usage: {}, errors: ['Authentication failed. Please use /login command to sign in to your account'] });
    assert.deepEqual(bad.at(-1), { kind: 'done', ok: false, error: 'Authentication failed. Please use /login command to sign in to your account', loggedOut: true });
    const other = p({ type: 'result', subtype: 'error_during_execution', is_error: true, usage: {}, errors: ['Stream timeout: no data received for 1000ms'] });
    assert.deepEqual(other.at(-1), { kind: 'done', ok: false, error: 'Stream timeout: no data received for 1000ms', loggedOut: false });
  });

  it('does not count cached tokens twice', () => {
    // OpenAI 的算法（CodeBuddy 的模型接口）：80k 输入里 70k 读缓存、2k 写缓存 → 输入 10k（写缓存在里面），缓存 70k
    assert.deepEqual(codebuddyUsage({ input_tokens: 80000, output_tokens: 500, cache_read_input_tokens: 70000, cache_creation_input_tokens: 2000 }), { inputTokens: 10000, outputTokens: 500, cachedTokens: 70000 });
    assert.deepEqual(codebuddyUsage({ input_tokens: 80000, output_tokens: 500, cache_read_input_tokens: 0 }), { inputTokens: 80000, outputTokens: 500, cachedTokens: 0 });
    // Anthropic 的算法（input 不含缓存）：照 Claude Code 的算
    assert.deepEqual(codebuddyUsage({ input_tokens: 5, output_tokens: 1, cache_read_input_tokens: 70000, cache_creation_input_tokens: 300 }), { inputTokens: 305, outputTokens: 1, cachedTokens: 70000 });
    assert.deepEqual(codebuddyUsage(undefined), { inputTokens: 0, outputTokens: 0, cachedTokens: 0 });
  });

  it('Claude Code itself is unchanged: its cost still counts and its task_type names are its own', async () => {
    const { ADAPTERS } = await import('../server/engines.ts');
    const r = ADAPTERS.cc.parse({ type: 'result', is_error: false, total_cost_usd: 0.5, usage: { input_tokens: 1, output_tokens: 1 } });
    assert.equal((r[0] as any).usage.costUsd, 0.5);
    const [e] = ADAPTERS.cc.parse({ type: 'system', subtype: 'task_started', task_id: 't', task_type: 'Agent' });
    assert.equal(e.kind === 'node' && e.create?.kind, 'other');
    assert.deepEqual(ADAPTERS.cc.parse({ type: 'error', error: 'x' }), [], 'only CodeBuddy writes {type:"error"} frames');
  });
});

describe('frameSplitter', () => {
  const split = (chunks: string[]) => {
    const out: (string | object)[] = [];
    const s = frameSplitter((ev) => out.push(ev), (t) => out.push(t));
    for (const c of chunks) s.push(c);
    s.end();
    return out;
  };

  it('joins frames split across chunks and keeps plain text byte for byte', () => {
    assert.deepEqual(split(['{"type":"system",', '"x":1}\n{"ty', 'pe":"b"}\r\n']), [{ type: 'system', x: 1 }, { type: 'b' }]);
    const text = split(['hello wo', 'rld\n\nsecond line']);
    assert.equal(text.join(''), 'hello world\n\nsecond line');
    // 不是 { 开头的行不等行尾，先交出去
    assert.equal(text[0], 'hello wo');
  });

  it('treats JSON that is not a frame as text', () => {
    assert.deepEqual(split(['{"type":"system"}\n', '{not json}\n', '[1,2]\n', '{"no_type":1}\n', '{"type":"ok"}']), [{ type: 'system' }, '{not json}\n', '[1,2]\n', '{"no_type":1}\n', { type: 'ok' }]);
  });

  it('JSON lines in plain output are text until a stream-json opening frame has been seen', () => {
    // 不认这个参数的命令行：回复里单独一行的 package.json 片段不是帧
    const plain = split(['Here is package.json:\n{"type":"module"}\n', '{ "type": "object" }\n\nDone.\n']);
    assert.equal(plain.join(''), 'Here is package.json:\n{"type":"module"}\n{ "type": "object" }\n\nDone.\n');
    assert.ok(plain.every((x) => typeof x === 'string'));
    // 开头的帧：system，或者一开始就失败时的 result / error
    assert.deepEqual(split(['{"type":"system","subtype":"init"}\n{"type":"assistant"}\n']), [{ type: 'system', subtype: 'init' }, { type: 'assistant' }]);
    assert.deepEqual(split(['{"type":"error","error":"x"}\n']), [{ type: 'error', error: 'x' }]);
    assert.deepEqual(split(['{"type":"result","is_error":true}\n']), [{ type: 'result', is_error: true }]);
    assert.deepEqual(split(['{"type":"assistant"}\n']), ['{"type":"assistant"}\n']);
  });

  it('plain text after frames keeps its line breaks even when the newline comes on its own', () => {
    const run = (chunks: string[]) => {
      let text = '';
      const f = plainFilter();
      const s = frameSplitter(() => f.frame(), (t) => { if (f.keep(t)) text += t; });
      for (const c of chunks) s.push(c);
      s.end();
      return text;
    };
    assert.equal(run(['{"type":"system"}\n', 'warn one', '\n', 'warn two\n']), 'warn one\nwarn two\n');
    // 帧之间只有空白的整行不要
    assert.equal(run(['{"type":"system"}\n', '\n', '  \n', '{"type":"result","is_error":false}\n', 'tail', '\n']), 'tail\n');
    // 还没看到帧时什么都不丢
    assert.equal(run(['a\n', '\n', 'b']), 'a\n\nb');
  });
});

describe('WorkBuddy runs with stream-json', () => {
  it('a real recording: the main agent\'s usage is the step\'s, the subagents\' is kept apart, and the map has them all', async () => {
    // 真实录制脱敏后的（3 个子 agent，3 次后台 PowerShell 被拒绝）
    const real = readFileSync(new URL('./fixtures/codebuddy-real.jsonl', import.meta.url), 'utf8').trim().split('\n');
    const { h, events } = run(real);
    const r = await h.done;
    assert.equal(r.ok, true, r.error);
    assert.ok(r.text.trim().length > 0);
    // sessionCost：main 33861 / 11177 / 读缓存 119552；三个子 agent 加起来 63669 / 4057 / 203136
    assert.deepEqual(r.usage, { inputTokens: 33861, outputTokens: 11177, cachedTokens: 119552 });
    assert.deepEqual(r.subUsage, { inputTokens: 63669, outputTokens: 4057, cachedTokens: 203136 });
    // 子 agent 自己的 init 帧不算会话
    assert.equal(events.filter((e) => e.kind === 'session').length, 1);
    const map = new AgentMapFold('m1');
    for (const e of events) if (e.kind === 'node' || e.kind === 'node-tool' || e.kind === 'node-text') map.apply(e);
    map.finish();
    assert.deepEqual(map.nodes.map((n) => [n.kind, n.status, n.agentType ?? '']), [
      ['agent', 'done', 'general-purpose'], ['agent', 'done', 'general-purpose'], ['agent', 'done', 'general-purpose'],
      ['shell', 'error', ''], ['shell', 'error', ''], ['shell', 'error', ''],
    ].sort((a, b) => 0));
    for (const n of map.nodes.filter((x) => x.kind === 'agent')) {
      const d = map.detail(n.id)!;
      assert.ok(d.prompt && d.result && d.tools.length > 0, `${n.id} has its prompt, result and tools`);
    }
  });

  it('reads usage from sessionCost, else modelUsage, else the result usage', () => {
    const member = (name: string, input: number, out: number, read: number, sessionId?: string) => ({ name, ...(sessionId ? { sessionId } : {}), usage: { inputTokens: input, outputTokens: out, cacheReadTokens: read, cacheWriteTokens: 0 } });
    const cost = (members: unknown[]) => ({ _meta: { 'codebuddy.ai/sessionCost': { members } } });
    assert.deepEqual(codebuddyResultUsage(cost([member('main', 10, 2, 100)])), { usage: { inputTokens: 10, outputTokens: 2, cachedTokens: 100 } });
    assert.deepEqual(codebuddyResultUsage(cost([member('main', 10, 2, 100), member('general-purpose', 5, 1, 50, 'agent-a'), member('main', 1, 1, 1, 'agent-b')])),
      { usage: { inputTokens: 10, outputTokens: 2, cachedTokens: 100 }, sub: { inputTokens: 6, outputTokens: 2, cachedTokens: 51 } }, 'a subagent named main is still a subagent');
    assert.deepEqual(codebuddyResultUsage({ modelUsage: { a: { inputTokens: 7, outputTokens: 3, cacheReadInputTokens: 20, cacheCreationInputTokens: 1 } }, usage: { input_tokens: 999 } }),
      { usage: { inputTokens: 8, outputTokens: 3, cachedTokens: 20 } });
    assert.deepEqual(codebuddyResultUsage({ usage: { input_tokens: 80000, output_tokens: 500, cache_read_input_tokens: 70000 } }), { usage: { inputTokens: 10000, outputTokens: 500, cachedTokens: 70000 } });
  });

  it('step text is the main agent text; tools, usage, session and map come from the frames', async () => {
    const { h, events } = run(STREAM);
    const r = await h.done;
    assert.equal(r.ok, true, r.error);
    assert.equal(r.text, "I'll check the tests first.\n\nAll three test files pass.\n\n```aga-next\nAdd a test for the empty input\n```");
    assert.ok(!r.text.includes('Looking at the test folder'), 'subagent text stays out of the step');
    assert.equal(r.session, undefined, 'no session is handed back for resuming');
    // 1200 里已经包含读缓存的 800
    assert.deepEqual(r.usage, { inputTokens: 400, outputTokens: 300, cachedTokens: 800 });
    const sessions = events.filter((e) => e.kind === 'session');
    assert.deepEqual(sessions, [{ kind: 'session', id: SESSION, map: true, resumable: false }]);
    assert.deepEqual(events.filter((e) => e.kind === 'tool').map((e) => (e as any).name), ['Agent', 'Bash', 'Agent'], 'the subagent Read / Grep are not step tools');
    assert.ok(!events.some((e) => e.kind === 'text' && (e.text === 'Check the tests' || e.text === 'tests')), 'ai-title / topic are not text');

    const map = new AgentMapFold('m1');
    for (const e of events) if (e.kind === 'node' || e.kind === 'node-tool' || e.kind === 'node-text') map.apply(e);
    map.finish();
    const nodes = map.nodes.map((n) => [n.kind, n.title, n.status, !!n.background]);
    // -p 下：后台命令被拒绝（失败）；要求后台的 Agent 前台跑完，结果在它的 tool_result 里
    assert.deepEqual(nodes, [
      ['agent', 'Scan tests', 'done', false],
      ['shell', 'Watch build', 'error', true],
      ['agent', 'Review diff', 'done', false],
    ]);
    const [scan, watch, review] = map.nodes;
    assert.equal(map.detail(scan.id)?.result, 'Found 3 test files covering the parser.');
    assert.equal(map.detail(scan.id)?.prompt, 'List the test files and what they cover');
    assert.deepEqual(map.detail(scan.id)?.tools.map((x) => x.name), ['Read']);
    assert.match(map.detail(scan.id)?.text ?? '', /Looking at the test folder/);
    assert.match(map.detail(watch.id)?.error ?? '', /not supported in print mode/);
    assert.equal(map.detail(review.id)?.result, 'No problems in the diff.');
    assert.deepEqual(map.detail(review.id)?.tools.map((x) => x.name), ['Grep']);
    assert.match(map.detail(review.id)?.text ?? '', /The diff looks clean/);
  });

  it('an Agent asked to run in the background runs in the foreground under -p and ends with its tool_result', () => {
    const p = codebuddyParser();
    const map = new AgentMapFold('m1');
    const feed = (ev: any) => { for (const e of p(ev)) if (e.kind === 'node' || e.kind === 'node-tool' || e.kind === 'node-text') map.apply(e); };
    feed({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'bg1', name: 'Agent', input: { description: 'Review', prompt: 'p', run_in_background: true } }] } });
    feed({ type: 'assistant', parent_tool_use_id: 'bg1', message: { content: [{ type: 'text', text: 'working' }] } });
    feed({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'bg1', content: [{ type: 'text', text: 'Review result' }], is_error: false }] } });
    map.finish();
    assert.deepEqual(map.nodes.map((n) => [n.kind, n.status, !!n.background]), [['agent', 'done', false]]);
    assert.equal(map.detail(map.nodes[0].id)?.result, 'Review result');
  });

  it('a real background task (interactive / stream-json input) is finished by its task frames', () => {
    const p = codebuddyParser();
    const map = new AgentMapFold('m1');
    const feed = (ev: any) => { for (const e of p(ev)) if (e.kind === 'node' || e.kind === 'node-tool' || e.kind === 'node-text') map.apply(e); };
    feed({ type: 'assistant', message: { content: [
      { type: 'tool_use', id: 'ag', name: 'Agent', input: { description: 'Review', prompt: 'p', run_in_background: true } },
      { type: 'tool_use', id: 'sh', name: 'Bash', input: { command: 'npm run watch', description: 'Watch', run_in_background: true } },
    ] } });
    feed({ type: 'system', subtype: 'task_started', task_id: 'agent_1', tool_use_id: 'ag', task_type: 'Agent', description: 'Review' });
    feed({ type: 'system', subtype: 'task_started', task_id: 'bash_1', tool_use_id: 'sh', task_type: 'Bash', description: 'Watch' });
    feed({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'ag', content: 'Agent launched in background', is_error: false }] } });
    feed({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'sh', content: 'Command running in background', is_error: false }] } });
    assert.deepEqual(map.nodes.map((n) => [n.kind, n.status, !!n.background]), [['agent', 'running', true], ['shell', 'running', true]]);
    feed({ type: 'system', subtype: 'task_notification', task_id: 'agent_1', tool_use_id: 'ag', status: 'completed', summary: 'done', usage: { total_tokens: 1500, tool_uses: 4, duration_ms: 5000 } });
    feed({ type: 'system', subtype: 'task_notification', task_id: 'bash_1', tool_use_id: 'sh', status: 'stopped', summary: 'stopped', output_file: '/tmp/cb/bash_1.out' });
    assert.deepEqual(map.nodes.map((n) => [n.kind, n.status]), [['agent', 'done'], ['shell', 'stopped']]);
    assert.equal(map.nodes[0].tokens, 1500);
    assert.equal(map.nodes[0].toolCount, 4);
  });

  it('a foreground subagent that fails is an error node, whichever way CodeBuddy reports it', async () => {
    const status = (block: Record<string, unknown>) => {
      const p = codebuddyParser();
      p({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'c1', name: 'Agent', input: { description: 'd', prompt: 'p' } }] } });
      const out = p({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'c1', ...block }] } });
      const last = out.filter((e) => e.kind === 'node' && e.ref === 'c1').at(-1) as any;
      // 同一个结果再来一次：已经结束的不再处理
      const again = p({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'c1', content: 'x', is_error: false }] } });
      assert.ok(!again.some((e) => e.kind === 'node' && e.patch?.status === 'done'));
      return last && [last.patch.status, last.patch.error ?? last.patch.result];
    };
    // AgentTool 抛错 → errorFunction 的结果带 error：状态 incomplete，is_error 是 true
    assert.deepEqual(status({ content: [{ type: 'text', text: 'Error: Failed to execute task "d" after subagent was created: boom' }], is_error: true }), ['error', 'Error: Failed to execute task "d" after subagent was created: boom']);
    // 内置工具的 errorResult：is_error 是 false，失败只在 _meta.rawResponse 里
    assert.deepEqual(status({ content: [{ type: 'text', text: 'Session is required' }], is_error: false, _meta: { rawResponse: { is_error: true, tool_error_code: 'X' }, renderer: { type: 'text' } } }), ['error', 'Session is required']);
    // 没整理过的 errorFunction 结果：JSON 文字
    assert.deepEqual(status({ content: [{ type: 'text', text: '{"content":"Error: boom","error":"boom"}' }], is_error: false }), ['error', 'Error: boom']);
    // 普通的结果（哪怕是 JSON）是完成
    assert.deepEqual(status({ content: [{ type: 'text', text: '{"files":3}' }], is_error: false }), ['done', '{"files":3}']);
  });

  it('a background command rejected under -p is an error node; one that really runs is left to its task frames', () => {
    const p = codebuddyParser();
    const tool = (id: string) => p({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'npm run watch', run_in_background: true } }] } });
    tool('b1');
    const rej = p({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'b1', content: [{ type: 'text', text: 'Background command execution is not supported in print mode (-p).' }], is_error: false, _meta: { rawResponse: { is_error: true } } }] } });
    assert.ok(rej.some((e) => e.kind === 'node' && e.ref === 'b1' && e.patch?.status === 'error'));
    tool('b2');
    const ok = p({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'b2', content: 'Command running in background with ID: bash_2', is_error: false }] } });
    assert.ok(!ok.some((e) => e.kind === 'node' && e.patch?.status), 'not done: the task frames finish it');
  });

  it('a foreground subagent moved to the background is finished by its task frames, not its tool_result', () => {
    const p = codebuddyParser();
    p({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'c2', name: 'Agent', input: { description: 'd', prompt: 'p' } }] } });
    p({ type: 'system', subtype: 'task_started', task_id: 'k2', tool_use_id: 'c2', task_type: 'Agent' });
    const out = p({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'c2', content: 'moved to background' }] } });
    assert.deepEqual(out, []);
  });

  it('only the first init counts as the session', async () => {
    const { h, events } = run([
      '{"type":"system","subtype":"init","session_id":"first"}',
      '{"type":"system","subtype":"init","session_id":"second"}',
      DONE,
    ]);
    await h.done;
    assert.deepEqual(events.filter((e) => e.kind === 'session').map((e) => (e as any).id), ['first']);
  });

  it('uses the result text as the reply when no main-agent text could be read from the frames', async () => {
    const { h, events } = run([
      `{"type":"system","subtype":"init","session_id":"${SESSION}"}`,
      '{"type":"assistant","message":{"content":[{"type":"output_text","value":"unknown shape"}]},"parent_tool_use_id":null}',
      '{"type":"result","subtype":"success","is_error":false,"result":"final answer","total_cost_usd":0,"usage":{"input_tokens":1,"output_tokens":1}}',
    ]);
    const r = await h.done;
    assert.equal(r.ok, true, r.error);
    assert.equal(r.text, 'final answer');
    assert.ok(events.some((e) => e.kind === 'text' && (e as any).text === 'final answer'), 'shown live too');
  });

  it('reports logged-out from result.errors', async () => {
    const { h } = run([
      `{"type":"system","subtype":"init","session_id":"${SESSION}"}`,
      '{"type":"result","subtype":"error_during_execution","is_error":true,"total_cost_usd":0,"usage":{"input_tokens":0,"output_tokens":0},"errors":["Authentication required. Please use /login command to sign in to your account"]}',
    ]);
    const r = await h.done;
    assert.equal(r.ok, false);
    assert.equal(r.loggedOut, true);
    assert.match(r.error!, /Authentication required/);
  });

  it('reports logged-out from an error frame and from stderr', async () => {
    process.env.FAKE_EXIT = '1';
    const a = await run(['{"type":"error","error":"Authentication required. Please login first."}']).h.done;
    assert.deepEqual([a.ok, a.loggedOut, a.error], [false, true, 'Authentication required. Please login first.']);
    process.env.FAKE_STDERR = 'Error: Authentication failed. Please use /login command to sign in to your account\n';
    const b = await run([]).h.done;
    assert.deepEqual([b.ok, b.loggedOut], [false, true]);
    assert.match(b.error!, /Authentication failed/);
    // 别的失败不算未登录
    process.env.FAKE_STDERR = 'Error: Base endpoint not configured.\n';
    const c = await run([]).h.done;
    assert.deepEqual([c.ok, c.loggedOut], [false, false]);
    assert.ok(LOGGED_OUT_RE.test('Authentication failed. Please use /login command to sign in to your account'));
  });

  it('a CLI that ignores the flag still works: its plain output is the reply', async () => {
    const { h, events } = run(['plain answer', '', '{not a frame', 'last line']);
    const r = await h.done;
    assert.equal(r.ok, true, r.error);
    assert.equal(r.text, 'plain answer\n\n{not a frame\nlast line\n');
    assert.equal(r.usage, undefined);
    assert.ok(!events.some((e) => e.kind === 'session'));
    assert.equal(events.filter((e) => e.kind === 'text').map((e) => (e as any).text).join(''), r.text, 'streamed as it came');
  });

  it('a non-zero exit with no result frame is an error even with text', async () => {
    process.env.FAKE_EXIT = '2';
    process.env.FAKE_STDERR = 'crashed\n';
    const r = await run(['partial']).h.done;
    assert.deepEqual([r.ok, r.error, r.text], [false, 'crashed', 'partial\n']);
  });
});

describe('WorkBuddy in a task', () => {
  const setup = async () => {
    const seen: RunOptions[] = [];
    const runFn = (a: AgentId, p: string, o: RunOptions): RunHandle => { seen.push(o); return runEngine(a, p, o); };
    const orch = new Orchestrator({
      run: runFn, locate: (a) => (a === 'wb' ? FAKE : `/fake/${a}`),
      modelCatalog: async (agent) => ({ agent, models: [], fast: false }),
    });
    orch.updateSettings({ agents: ['cc', 'wb'] });
    const t = await orch.createTask(makeRepo());
    const last = () => orch.task(t.id)!.messages.filter((x): x is AgentMessage => x.kind === 'agent').at(-1)!;
    return { orch, t, seen, last };
  };

  it('keeps the session in the message trace only, never as the task session', async () => {
    const { orch, t, seen, last } = await setup();
    process.env.FAKE_LINES = JSON.stringify(STREAM);
    await orch.send(t.id, 'check the tests', 'wb', null);
    const m = last();
    assert.equal(m.status, 'done', m.error);
    assert.equal(m.trace?.session, SESSION);
    assert.equal(m.trace?.map, 1);
    assert.equal(orch.task(t.id)!.sessions.wb, undefined, 'never a resumable task session');
    assert.equal(m.text, "I'll check the tests first.\n\nAll three test files pass.", 'aga-next is still taken out');
    assert.equal(m.suggestion, 'Add a test for the empty input');
    assert.deepEqual(m.usage, { inputTokens: 400, outputTokens: 300, cachedTokens: 800 });
    assert.deepEqual(m.tools.map((x) => x.name), ['Agent', 'Bash', 'Agent']);
    assert.equal(m.agents?.length, 3);
    assert.ok(m.tools[0].node && m.tools[0].node === m.agents![0].id, 'the Agent call points at its node');
    assert.equal(mapState(m), 'ok');
    // 下一次运行：没有续接
    await orch.send(t.id, 'again', 'wb', null);
    assert.equal(seen.at(-1)!.resume, undefined);
    assert.equal(orch.task(t.id)!.sessions.wb, undefined);
  });

  it('a CLI that ignores the flag records a map-less trace', async () => {
    const { orch, t, last } = await setup();
    process.env.FAKE_LINES = JSON.stringify(['plain answer']);
    await orch.send(t.id, 'hi', 'wb', null);
    const m = last();
    assert.equal(m.status, 'done', m.error);
    assert.equal(m.text, 'plain answer\n', 'the output as it came, like the text format');
    assert.deepEqual(m.trace && { session: m.trace.session, map: m.trace.map }, { session: undefined, map: 0 });
    assert.equal(mapState(m), 'unsupported');
  });

  it('marks the agent logged out from result.errors', async () => {
    const { orch, t, last } = await setup();
    process.env.FAKE_LINES = JSON.stringify([
      `{"type":"system","subtype":"init","session_id":"${SESSION}"}`,
      '{"type":"result","subtype":"error_during_execution","is_error":true,"usage":{},"errors":["Authentication required. Please login first."]}',
    ]);
    await orch.send(t.id, 'hi', 'wb', null);
    assert.equal(last().status, 'error');
    assert.equal(orch.state().agents.find((a) => a.id === 'wb')?.health, 'logged-out');
    assert.equal(orch.task(t.id)!.sessions.wb, undefined);
  });
});
