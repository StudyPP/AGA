// 重新生成 agent 地图“完整记录”测试用的夹具（全是合成的内容，不来自真实记录）：node test/fixtures/make-transcript-fixtures.mjs（要有 zstd 命令）
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
const F = new URL('.', import.meta.url).pathname.replace(/\/$/, '');
const jl = (rows) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';

// ---------- Claude Code ----------
const CH = join(F, 'claude-home');
rmSync(CH, { recursive: true, force: true });
const S = '11111111-2222-4333-8444-555555555555';
const S2 = '66666666-7777-4888-8999-aaaaaaaaaaaa';
const base = (o) => ({ isSidechain: true, sessionId: S, version: '0.0.0-test', cwd: 'C:\\synthetic', gitBranch: 'main', userType: 'external', entrypoint: 'sdk-cli', ...o });
const t = (s) => `2026-07-01T10:00:${String(s).padStart(2, '0')}.000Z`;
const agent1 = [
  base({ parentUuid: null, type: 'user', agentId: 'a0000000000000001', message: { role: 'user', content: 'SYNTH prompt: list the files' }, uuid: 'u1', timestamp: t(0) }),
  base({ parentUuid: 'u1', type: 'attachment', agentId: 'a0000000000000001', attachment: { type: 'synthetic', addedNames: ['x'] }, uuid: 'u2', timestamp: t(1) }),
  { type: 'api-request-blob', sessionId: S, agentId: 'a0000000000000001', hash: 'h1', message: { role: 'user', content: [{ type: 'text', text: 'BLOB-NOT-SHOWN' }] } },
  { type: 'api-request', sessionId: S, agentId: 'a0000000000000001', id: 'r1', timestamp: t(1), params: { model: 'synthetic-model' } },
  base({ parentUuid: 'u2', type: 'user', isMeta: true, agentId: 'a0000000000000001', message: { role: 'user', content: 'META-NOT-SHOWN' }, uuid: 'u3', timestamp: t(1) }),
  base({ parentUuid: 'u3', type: 'assistant', agentId: 'a0000000000000001', message: { model: 'synthetic-model', id: 'm1', type: 'message', role: 'assistant', content: [{ type: 'thinking', thinking: 'THINKING-NOT-SHOWN', signature: 'sig' }] }, uuid: 'u4', timestamp: t(2) }),
  base({ parentUuid: 'u4', type: 'assistant', agentId: 'a0000000000000001', message: { model: 'synthetic-model', id: 'm1', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'SYNTH I will look.' }] }, uuid: 'u5', timestamp: t(3) }),
  base({ parentUuid: 'u5', type: 'assistant', agentId: 'a0000000000000001', message: { model: 'synthetic-model', id: 'm1', type: 'message', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_synth_1', name: 'Bash', input: { command: 'ls -la', description: 'list' }, caller: { type: 'direct' } }] }, uuid: 'u6', timestamp: t(4) }),
  base({ parentUuid: 'u6', type: 'user', agentId: 'a0000000000000001', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_synth_1', content: 'SYNTH a.txt\nb.txt', is_error: false }] }, uuid: 'u7', timestamp: t(5) }),
  base({ parentUuid: 'u7', type: 'assistant', agentId: 'a0000000000000001', message: { model: 'synthetic-model', id: 'm2', type: 'message', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_synth_2', name: 'Read', input: { file_path: 'C:\\synthetic\\missing.txt' }, caller: { type: 'direct' } }] }, uuid: 'u8', timestamp: t(6) }),
  base({ parentUuid: 'u8', type: 'user', agentId: 'a0000000000000001', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_synth_2', content: [{ type: 'text', text: 'SYNTH not found' }], is_error: true }] }, uuid: 'u9', timestamp: t(7) }),
  base({ parentUuid: 'u9', type: 'system', subtype: 'informational', content: 'SYNTH notice', level: 'info', uuid: 'u10', timestamp: t(8) }),
  base({ parentUuid: 'u10', type: 'assistant', agentId: 'a0000000000000001', message: { model: 'synthetic-model', id: 'm3', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'SYNTH **done**: two files' }] }, uuid: 'u11', timestamp: t(9) }),
];
const proj = join(CH, 'projects', 'C--Users-YANG-aga-flow-test');
mkdirSync(join(proj, S, 'subagents', 'workflows', 'wf_abcd1234-xyz'), { recursive: true });
writeFileSync(join(proj, `${S}.jsonl`), jl([{ type: 'user', sessionId: S, message: { role: 'user', content: 'SYNTH main prompt' }, uuid: 'm0', timestamp: t(0) }]));
writeFileSync(join(proj, S, 'subagents', 'agent-a0000000000000001.jsonl'), jl(agent1));
writeFileSync(join(proj, S, 'subagents', 'agent-a0000000000000001.meta.json'), JSON.stringify({ agentType: 'Explore' }) + '\n');
writeFileSync(join(proj, S, 'subagents', 'workflows', 'wf_abcd1234-xyz', 'agent-a0000000000000002.jsonl'), jl([
  base({ parentUuid: null, type: 'user', agentId: 'a0000000000000002', message: { role: 'user', content: 'SYNTH workflow step prompt' }, uuid: 'w1', timestamp: t(10) }),
  base({ parentUuid: 'w1', type: 'assistant', agentId: 'a0000000000000002', message: { role: 'assistant', content: [{ type: 'text', text: 'SYNTH workflow step reply' }] }, uuid: 'w2', timestamp: t(11) }),
]));
writeFileSync(join(proj, S, 'subagents', 'workflows', 'wf_abcd1234-xyz', 'journal.jsonl'), jl([{ type: 'synthetic' }]));
// \\wsl.localhost\Ubuntu\home\x 的项目
const wsl = join(CH, 'projects', '--wsl-localhost-Ubuntu-home-x');
mkdirSync(join(wsl, S2, 'subagents'), { recursive: true });
writeFileSync(join(wsl, `${S2}.jsonl`), jl([{ type: 'user', sessionId: S2, message: { role: 'user', content: 'SYNTH' }, uuid: 'x0', timestamp: t(0) }]));
writeFileSync(join(wsl, S2, 'subagents', 'agent-a0000000000000003.jsonl'), jl([
  base({ sessionId: S2, parentUuid: null, type: 'user', agentId: 'a0000000000000003', message: { role: 'user', content: 'SYNTH wsl prompt' }, uuid: 'y1', timestamp: t(12) }),
  base({ sessionId: S2, parentUuid: 'y1', type: 'assistant', agentId: 'a0000000000000003', message: { role: 'assistant', content: [{ type: 'text', text: 'SYNTH wsl reply' }] }, uuid: 'y2', timestamp: t(13) }),
]));

// ---------- Codex ----------
const XH = join(F, 'codex-home');
rmSync(XH, { recursive: true, force: true });
const ROOT = '01a00000-0000-7000-8000-000000000000';
const C1 = '01a00000-0000-7000-8000-000000000001';
const C2 = '01a00000-0000-7000-8000-000000000002';
const C3 = '01a00000-0000-7000-8000-000000000003';
const day = join(XH, 'sessions', '2026', '07', '01');
mkdirSync(day, { recursive: true });
let ord = 0;
const rec = (type, payload, s = ord) => ({ timestamp: t(s % 60), ordinal: ord++, type, payload });
const im = (turn) => ({ internal_chat_message_metadata_passthrough: { turn_id: turn, create_time: 0 } });
const metaOf = (id, start) => ({ session_id: ROOT, id, timestamp: t(0), cwd: '/synthetic', originator: 'synthetic', cli_version: '0.0.0-test', source: { subagent: { thread_spawn: { parent_thread_id: ROOT, depth: 1, agent_path: '/root/agent-1', agent_nickname: 'Synth', agent_role: 'explorer' } } }, thread_source: 'subagent', model_provider: 'synthetic', base_instructions: { text: 'SYNTH-BASE' }, history_mode: 'paginated', forked_from_id: ROOT, parent_thread_id: ROOT, subagent_history_start_ordinal: start });
// 子线程 1：开头抄了一遍上级的历史（序号 < 6），然后才是自己的
ord = 0;
const c1 = [
  rec('session_meta', metaOf(C1, 6)),
  rec('session_meta', { ...metaOf(ROOT, 0), id: ROOT, source: 'vscode' }),
  rec('response_item', { type: 'message', id: 'p1', role: 'user', content: [{ type: 'input_text', text: 'PARENT-HISTORY-NOT-SHOWN' }], ...im('pt') }),
  rec('response_item', { type: 'function_call', id: 'p2', name: 'exec_command', namespace: '', arguments: JSON.stringify({ cmd: 'PARENT-CMD' }), call_id: 'pc1', ...im('pt') }),
  rec('response_item', { type: 'function_call_output', id: 'p3', call_id: 'pc1', output: 'PARENT-OUT', ...im('pt') }),
  rec('event_msg', { type: 'turn_aborted', turn_id: 'pt', reason: 'parent', started_at: 0, completed_at: 0, duration_ms: 0 }),
  // 自己的（序号 6 起）
  rec('event_msg', { type: 'task_started', turn_id: 't1', started_at: 1, model_context_window: 1, collaboration_mode_kind: 'default' }),
  rec('response_item', { type: 'message', id: 'd1', role: 'developer', content: [{ type: 'input_text', text: 'DEVELOPER-NOT-SHOWN' }], ...im('t1') }),
  rec('inter_agent_communication_metadata', { trigger_turn: true }),
  rec('response_item', { type: 'agent_message', id: 'a1', author: '/root', recipient: '/root/agent-1', content: [{ type: 'input_text', text: 'SYNTH child task: count files' }], ...im('t1') }),
  rec('response_item', { type: 'reasoning', id: 'r1', summary: [], encrypted_content: 'ENCRYPTED-NOT-SHOWN', ...im('t1') }),
  rec('response_item', { type: 'function_call', id: 'f1', name: 'exec_command', namespace: '', arguments: JSON.stringify({ cmd: 'ls src' }), call_id: 'c1', ...im('t1') }),
  rec('event_msg', { type: 'item_completed', thread_id: C1, turn_id: 't1', item: { type: 'synthetic', id: 'i1' } }),
  rec('response_item', { type: 'function_call_output', id: 'f2', call_id: 'c1', output: 'SYNTH a.ts\nb.ts', ...im('t1') }),
  rec('event_msg', { type: 'error', thread_id: ROOT, message: 'OTHER-THREAD-NOT-SHOWN' }),
  rec('response_item', { type: 'custom_tool_call', id: 'f3', status: 'completed', call_id: 'c2', name: 'apply_patch', input: '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-x\n+y\n*** End Patch\n', ...im('t1') }),
  rec('response_item', { type: 'custom_tool_call_output', id: 'f4', call_id: 'c2', output: [{ type: 'input_text', text: 'SYNTH patched' }], ...im('t1') }),
  rec('response_item', { type: 'message', id: 'm1', role: 'assistant', content: [{ type: 'output_text', text: 'SYNTH there are **2** files' }], phase: 'final', ...im('t1') }),
  rec('response_item', { type: 'agent_message', id: 'a2', author: '/root/agent-1', recipient: '/root', content: [{ type: 'input_text', text: 'SYNTH reply to parent' }], ...im('t1') }),
  rec('event_msg', { type: 'task_complete', turn_id: 't1', last_agent_message: 'SYNTH', started_at: 1, completed_at: 2, duration_ms: 1000 }),
];
writeFileSync(join(day, `rollout-2026-07-01T10-00-00-${C1}.jsonl`), jl(c1));
// 子线程 2：压缩的（.jsonl.zst）
ord = 0;
const c2 = [
  rec('session_meta', { ...metaOf(C2, 1) }),
  rec('response_item', { type: 'message', id: 'u1', role: 'user', content: [{ type: 'input_text', text: 'SYNTH zst prompt' }] }),
  rec('response_item', { type: 'message', id: 'm1', role: 'assistant', content: [{ type: 'output_text', text: 'SYNTH zst reply' }] }),
];
const plain2 = join(day, `rollout-2026-07-01T11-00-00-${C2}.jsonl`);
writeFileSync(plain2, jl(c2));
execFileSync('zstd', ['-q', '-f', '--rm', plain2, '-o', `${plain2}.zst`]);
// 子线程 3：分了两页，取最新一页
ord = 0;
writeFileSync(join(day, `rollout-2026-07-01T12-00-00-${C3}.jsonl`), jl([rec('session_meta', metaOf(C3, 1)), rec('response_item', { type: 'message', id: 'o', role: 'assistant', content: [{ type: 'output_text', text: 'SYNTH old page' }] })]));
ord = 10;
writeFileSync(join(day, `rollout-2026-07-01T12-30-00-${C3}_01a00000-0000-7000-8000-0000000000ff.jsonl`), jl([rec('session_meta', { ...metaOf(C3, 1), history_base: { thread_id: C3, end_ordinal_exclusive: 10, end_byte_offset: 0 } }), rec('response_item', { type: 'message', id: 'n', role: 'assistant', content: [{ type: 'output_text', text: 'SYNTH new page' }] })]));
// 子线程 4：subagent_history_start_ordinal 等于记录的条数（上级的历史压缩成一条 compacted，自己做的事都在这个序号前面）
const C4 = '01a00000-0000-7000-8000-000000000004';
ord = 0;
const c4 = [
  rec('session_meta', metaOf(C4, 9)),
  rec('compacted', { message: 'SYNTH-COMPACTED', replacement_history: [] }),
  rec('event_msg', { type: 'task_started', turn_id: 't1', started_at: 1, model_context_window: 1, collaboration_mode_kind: 'default' }),
  rec('response_item', { type: 'message', id: 'u1', role: 'user', content: [{ type: 'input_text', text: 'SYNTH c4 task' }], ...im('t1') }),
  rec('response_item', { type: 'function_call', id: 'f1', name: 'exec_command', namespace: '', arguments: JSON.stringify({ cmd: 'ls c4' }), call_id: 'c1', ...im('t1') }),
  rec('response_item', { type: 'function_call_output', id: 'f2', call_id: 'c1', output: 'SYNTH c4 out', ...im('t1') }),
  rec('response_item', { type: 'custom_tool_call', id: 'f3', status: 'completed', call_id: 'c2', name: 'apply_patch', input: '*** Begin Patch\n*** Add File: c4.txt\n+x\n*** End Patch\n', ...im('t1') }),
  rec('response_item', { type: 'message', id: 'm1', role: 'assistant', content: [{ type: 'output_text', text: 'SYNTH c4 reply' }], ...im('t1') }),
  rec('event_msg', { type: 'task_complete', turn_id: 't1', last_agent_message: 'SYNTH', started_at: 1, completed_at: 2, duration_ms: 1000 }),
];
if (c4.length !== 9) throw new Error('c4 length');
writeFileSync(join(day, `rollout-2026-07-01T13-00-00-${C4}.jsonl`), jl(c4));
console.log('ok');
