import assert from 'node:assert/strict';
import { chmodSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, it } from 'node:test';
import { ADAPTERS, runEngine, type EngineEvent } from '../server/engines.ts';
import { tempDir } from './helpers.ts';

const FAKE = fileURLToPath(new URL('./fixtures/fake-engine.mjs', import.meta.url));
chmodSync(FAKE, 0o755);

// 以下事件取自三个引擎的真实输出（只保留用到的字段）
describe('Claude Code adapter', () => {
  const a = ADAPTERS.cc;

  it('builds arguments for doing, reviewing and resuming', () => {
    assert.deepEqual(a.args({ write: true, prompt: 'x' }), ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'auto', '--disallowedTools', 'AskUserQuestion']);
    assert.deepEqual(a.args({ write: false, prompt: 'x', resume: 's1' }).slice(-6, -2), ['--permission-mode', 'plan', '--resume', 's1']);
    assert.equal(a.promptVia, 'stdin');
  });

  it('parses session, text, tool use and the result', () => {
    assert.deepEqual(a.parse({ type: 'system', subtype: 'init', session_id: 's1' }), [{ kind: 'session', id: 's1' }]);
    assert.deepEqual(a.parse({
      type: 'assistant',
      message: { content: [{ type: 'text', text: 'Done.' }, { type: 'tool_use', name: 'Bash', input: { command: 'npm test' } }] },
    }), [{ kind: 'text', text: 'Done.' }, { kind: 'tool', name: 'Bash', detail: 'npm test' }]);
    assert.deepEqual(a.parse({ type: 'result', subtype: 'success', is_error: false, result: 'Done.', total_cost_usd: 0.01, usage: { input_tokens: 3, output_tokens: 4 } }),
      [{ kind: 'usage', usage: { inputTokens: 3, outputTokens: 4, cachedTokens: 0, costUsd: 0.01 } }, { kind: 'done', ok: true }]);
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

  it('reports a missing engine without spawning anything', async () => {
    const r = await runEngine('cc', 'x', { cwd: tempDir(), write: false, exe: '', onEvent: () => {} }).done;
    assert.deepEqual(r, { ok: false, error: 'missing', text: '' });
  });
});

describe('registered agents', () => {
  it('fills {prompt} and {model}, dropping the model flag when no model is chosen', async () => {
    const { customArgs } = await import('../server/engines.ts');
    assert.deepEqual(customArgs('-p {prompt} --model {model}', 'hi there', 'pro'), { args: ['-p', 'hi there', '--model', 'pro'], viaStdin: false });
    assert.deepEqual(customArgs('-p {prompt} --model {model}', 'hi', ''), { args: ['-p', 'hi'], viaStdin: false });
    assert.deepEqual(customArgs('run --quiet', 'hi'), { args: ['run', '--quiet'], viaStdin: true });
  });
});
