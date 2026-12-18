// 导入历史会话：列会话（Claude Code / Codex / Antigravity）、去重、转换成消息、和编排器连起来。
// 全是合成的记录（SYNTH …），放在临时目录里；不读本机真实的数据目录，也不运行真的 agent。
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { AgentId, AgentMessage, HistoryJob, Task } from '../shared/types.ts';
import type { RunHandle, RunOptions } from '../server/engines.ts';
import { tempDir, waitFor } from './helpers.ts';

process.env.AGA_HOME = tempDir('aga-hist-home-');
const { Orchestrator } = await import('../server/orchestrator.ts');
const store = await import('../server/store.ts');
const h = await import('../server/history.ts');
const { claudeProjectKey } = await import('../server/transcript.ts');
const { PROBE_PROMPT, REVIEW_SCHEMA } = await import('../server/prompts.ts');

// ---------- 合成的记录 ----------

const T0 = Date.parse('2026-11-01T08:00:00Z');
const iso = (t: number) => new Date(t).toISOString();
const ccId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const cxId = (n: number) => `019a0000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const agId = (n: number) => `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, '0')}`;
const jl = (rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';

interface CcOpts { cwd: string; t: number; entry?: string; prompt?: string | null; reply?: string; title?: string; ai?: string; wrap?: boolean; noUser?: boolean }

/** 一个 Claude Code 会话：用户的话、回复和工具、工具结果、一段子 agent（sidechain）、标题 */
function ccSession(o: CcOpts): string {
  const base = { cwd: o.cwd, entrypoint: o.entry ?? 'claude-desktop', sessionId: 'x', version: '0.0.0-test' };
  if (o.noUser) return jl([{ type: 'file-history-snapshot', messageId: 'm', snapshot: {}, isSnapshotUpdate: false }, { type: 'queue-operation', operation: 'x', sessionId: 'x', timestamp: iso(o.t) }]);
  const prompt = o.prompt ?? 'SYNTH prompt';
  return jl([
    { type: 'queue-operation', operation: 'x', sessionId: 'x', timestamp: iso(o.t) },
    { ...base, type: 'user', timestamp: iso(o.t), message: { role: 'user', content: o.wrap ? `<system-reminder>SYNTH reminder</system-reminder>\n${prompt}` : prompt } },
    { ...base, type: 'user', isMeta: true, timestamp: iso(o.t), message: { role: 'user', content: 'SYNTH meta' } },
    { ...base, type: 'assistant', timestamp: iso(o.t + 1000), message: { content: [{ type: 'thinking', thinking: 'SYNTH thinking' }, { type: 'text', text: o.reply ?? 'SYNTH reply' }, { type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'SYNTH ls' } }] } },
    { ...base, type: 'user', timestamp: iso(o.t + 1500), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'SYNTH tool output' }] } },
    { ...base, type: 'user', isSidechain: true, timestamp: iso(o.t + 1600), message: { role: 'user', content: 'SYNTH sidechain prompt' } },
    { ...base, type: 'assistant', isSidechain: true, timestamp: iso(o.t + 1700), message: { content: [{ type: 'text', text: 'SYNTH sidechain reply' }] } },
    { ...base, type: 'user', timestamp: iso(o.t + 1800), message: { role: 'user', content: '<task-notification>SYNTH done</task-notification>' } },
    { ...base, type: 'user', timestamp: iso(o.t + 2000), message: { role: 'user', content: [{ type: 'text', text: 'SYNTH second' }] } },
    { ...base, type: 'assistant', timestamp: iso(o.t + 3000), message: { content: [{ type: 'text', text: 'SYNTH final' }] } },
    { type: 'system', subtype: 'x', content: 'SYNTH system', timestamp: iso(o.t + 3100), cwd: o.cwd },
    ...(o.ai ? [{ type: 'ai-title', aiTitle: o.ai, sessionId: 'x' }] : []),
    ...(o.title ? [{ type: 'custom-title', customTitle: o.title, sessionId: 'x' }] : []),
    { type: 'last-prompt', lastPrompt: 'SYNTH second', sessionId: 'x' },
  ]);
}

function writeCc(home: string, key: string, id: string, body: string, mtime: number) {
  const dir = join(home, 'projects', key);
  mkdirSync(dir, { recursive: true });
  const f = join(dir, `${id}.jsonl`);
  writeFileSync(f, body);
  utimesSync(f, mtime / 1000, mtime / 1000);
  return f;
}

/** Claude Code 的数据目录：35 个桌面版会话 + 各种不该导入的 */
function claudeHome(cwd: string) {
  const home = tempDir('aga-hist-cc-');
  const key = claudeProjectKey(cwd);
  for (let i = 1; i <= 35; i++) {
    const t = T0 + i * 3600_000;
    writeCc(home, key, ccId(i), ccSession({ cwd, t, prompt: `SYNTH prompt ${i}\n  second line`, ...(i % 5 === 0 ? { title: `SYNTH custom ${i}` } : {}), ...(i === 34 ? { wrap: true } : {}), ...(i === 33 ? { ai: 'SYNTH ai title' } : {}) }), t + 3100);
  }
  // AGA 自己用 -p 跑的
  writeCc(home, key, ccId(100), ccSession({ cwd, t: T0 + 200 * 3600_000, entry: 'sdk-cli' }), T0 + 200 * 3600_000);
  // 只有快照，没有用户消息
  writeCc(home, key, ccId(101), ccSession({ cwd, t: T0 + 201 * 3600_000, noUser: true }), T0 + 201 * 3600_000);
  // 第一句是 AGA 的话（带 aga-next 说明）、检查连接的那句
  writeCc(home, key, ccId(102), ccSession({ cwd, t: T0 + 202 * 3600_000, prompt: 'SYNTH task\n\n```aga-next\n…\n```' }), T0 + 202 * 3600_000);
  writeCc(home, key, ccId(103), ccSession({ cwd, t: T0 + 203 * 3600_000, prompt: PROBE_PROMPT }), T0 + 203 * 3600_000);
  // 子文件夹的会话（目录名不同）、目录名一样但 cwd 是别的文件夹的
  writeCc(home, claudeProjectKey(join(cwd, 'sub')), ccId(104), ccSession({ cwd: join(cwd, 'sub'), t: T0 + 204 * 3600_000 }), T0 + 204 * 3600_000);
  writeCc(home, key, ccId(105), ccSession({ cwd: `${cwd}-other`, t: T0 + 205 * 3600_000 }), T0 + 205 * 3600_000);
  // 子 agent 的记录（会话目录下）
  mkdirSync(join(home, 'projects', key, ccId(35), 'subagents'), { recursive: true });
  writeFileSync(join(home, 'projects', key, ccId(35), 'subagents', 'agent-a1.jsonl'), ccSession({ cwd, t: T0 }));
  return { home, key };
}

/** Codex 线程表里的一行 */
const cxRow = (n: number, cwd: string, extra: Record<string, unknown> = {}) => ({
  id: cxId(n), cwd, title: `SYNTH title ${n}`, name: null, first_user_message: `SYNTH codex ${n}`, preview: `SYNTH codex ${n}`,
  created_at: Math.floor((T0 + n * 60_000) / 1000), updated_at: Math.floor((T0 + n * 60_000 + 30_000) / 1000), created_at_ms: T0 + n * 60_000, updated_at_ms: T0 + n * 60_000 + 30_000,
  source: 'vscode', originator: 'codex_vscode', archived: 0, attached_thread_parent_id: null, ...extra,
});

/** Codex 的记录文件 */
function writeRollout(home: string, id: string, cwd: string, t: number, o: { originator?: string; source?: unknown; prompt?: string; name?: string } = {}) {
  const d = new Date(t);
  const dir = join(home, 'sessions', String(d.getUTCFullYear()), String(d.getUTCMonth() + 1).padStart(2, '0'), String(d.getUTCDate()).padStart(2, '0'));
  mkdirSync(dir, { recursive: true });
  const rec = (type: string, payload: unknown, k = 0) => ({ timestamp: iso(t + k * 1000), type, payload });
  const f = join(dir, `rollout-${iso(t).slice(0, 19).replace(/:/g, '-')}-${id}.jsonl`);
  writeFileSync(f, jl([
    rec('session_meta', { session_id: id, id, timestamp: iso(t), cwd, originator: o.originator ?? 'codex_vscode', cli_version: '0.0.0-test', source: o.source ?? 'vscode', base_instructions: { text: 'SYNTH-BASE' } }),
    rec('response_item', { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'SYNTH developer' }] }),
    rec('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions for x\n\nSYNTH agents' }] }),
    rec('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>\n  <cwd>x</cwd>\n</environment_context>' }] }),
    rec('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: o.prompt ?? 'SYNTH codex question' }] }, 1),
    rec('response_item', { type: 'function_call', name: 'shell', arguments: JSON.stringify({ command: ['SYNTH', 'ls'] }), call_id: 'c1' }, 2),
    rec('response_item', { type: 'function_call_output', call_id: 'c1', output: 'SYNTH output' }, 3),
    rec('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'SYNTH codex answer' }] }, 4),
  ]));
  utimesSync(f, (t + 4000) / 1000, (t + 4000) / 1000);
  return f;
}

/** Antigravity 的记录 */
function writeAg(home: string, id: string, t: number, prompt = 'SYNTH ag prompt') {
  const dir = join(home, 'brain', id, '.system_generated', 'logs');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'transcript.jsonl'), jl([
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso(t), content: `<USER_REQUEST>\n${prompt}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nSYNTH metadata\n</ADDITIONAL_METADATA>` },
    { step_index: 1, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: iso(t), content: 'SYNTH system' },
    { step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: iso(t + 1000), content: 'SYNTH ag reply', tool_calls: [{ name: 'run_command', args: { CommandLine: 'SYNTH cmd' } }] },
    { step_index: 3, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: iso(t + 2000), content: 'SYNTH ag output' },
  ]));
}

const agRow = (n: number, uri: string, extra: Record<string, unknown> = {}) => ({
  conversation_id: agId(n), title: `SYNTH ag title ${n}`, preview: 'SYNTH preview', step_count: 4,
  last_modified_time: `2026-11-0${(n % 9) + 1} 10:00:00.${String(n).padStart(7, '0')}+00:00`, workspace_uris: JSON.stringify([uri]),
  app_data_dir: 'antigravity-cli', parent_conversation_id: '', nesting_depth: 0, battle_id: '', winning_conversation_id: '', ...extra,
});

/** 假的 SQLite：按文件名返回那张表；PRAGMA table_info 返回列名 */
function fakeSql(tables: Record<string, Record<string, unknown>[]>) {
  const queries: string[] = [];
  const sql = async (file: string, q: string) => {
    queries.push(q);
    const rows = Object.entries(tables).find(([k]) => file.endsWith(k))?.[1];
    if (!rows) return null;
    if (/^PRAGMA/i.test(q)) return Object.keys(rows[0] ?? { conversation_id: 1, workspace_uris: 1 }).map((name) => ({ name }));
    return rows.map((r) => ({ ...r }));
  };
  return { sql, queries };
}

const opts = (home: string, cwd: string, extra: Partial<import('../server/history.ts').ListOptions> = {}) => ({
  home, same: h.sameProject(cwd, 'linux'), keyPaths: [cwd], own: () => false, cap: 30, sql: null, ...extra,
});

// ---------- 列会话 ----------

describe('history: Claude Code sessions', () => {
  it('lists the newest 30 desktop sessions of this folder and skips AGA runs, helpers, empty ones, subfolders and subagents', async () => {
    const cwd = tempDir('aga-hist-proj-');
    const { home } = claudeHome(cwd);
    const r = await h.listClaude(opts(home, cwd));
    assert.equal(r.found, 35);
    assert.equal(r.cands.length, 30);
    assert.deepEqual(r.cands.map((c) => c.id), Array.from({ length: 30 }, (_, k) => ccId(35 - k)), 'newest first, only the real sessions');
    const c35 = r.cands[0];
    assert.equal(c35.title, 'SYNTH custom 35', 'custom title wins');
    assert.equal(c35.createdAt, T0 + 35 * 3600_000, 'times come from the records');
    assert.equal(c35.updatedAt, T0 + 35 * 3600_000 + 3100);
    assert.equal(r.cands.find((c) => c.id === ccId(33))!.title, 'SYNTH ai title');
    assert.equal(r.cands.find((c) => c.id === ccId(34))!.title, 'SYNTH prompt 34 second line', 'reminder stripped, one line');
    assert.equal(r.cands.find((c) => c.id === ccId(31))!.title, 'SYNTH prompt 31 second line');
    assert.ok(r.cands.every((c) => c.dir === claudeProjectKey(cwd)));
  });

  it('leaves out sessions AGA already has', async () => {
    const cwd = tempDir('aga-hist-proj-');
    const { home } = claudeHome(cwd);
    const r = await h.listClaude(opts(home, cwd, { own: (id) => id === ccId(35) || id === ccId(34) }));
    assert.equal(r.found, 33);
    assert.equal(r.cands[0].id, ccId(33));
  });

  it('counts sessions kept in another data directory without reading AGA runs', async () => {
    const cwd = tempDir('aga-hist-proj-');
    const { home } = claudeHome(cwd);
    const r = await h.listClaude(opts(home, cwd, { countOnly: true }));
    // 和这里一样的规则：35 个会话；-p 跑的、没有用户消息的、AGA 的话、检查连接、cwd 不对的都不算
    assert.equal(r.elsewhere.size, 35);
    for (const n of [100, 101, 102, 103, 105]) assert.ok(!r.elsewhere.has(ccId(n)), String(n));
    // 超了预算没看的：不算，只标“至少”
    const few = await h.listClaude(opts(home, cwd, { countOnly: true, files: 5 }));
    assert.ok(few.elsewhere.size <= 5);
    assert.equal(few.more, true);
  });

  it('a budget cut makes the count a lower bound instead of counting unread files', async () => {
    const cwd = tempDir('aga-hist-proj-');
    const { home } = claudeHome(cwd);
    const all = await h.listClaude(opts(home, cwd));
    assert.equal(all.more, undefined);
    const r = await h.listClaude(opts(home, cwd, { files: 10 }));
    assert.equal(r.more, true);
    assert.ok(r.found <= 10, `found ${r.found}`);
    assert.equal(r.cands[0].id, ccId(35), 'newest first even when cut');
  });

  it('keeps a real session whose first message quotes AGA prompts from the IDE or from the source code', async () => {
    const cwd = tempDir('aga-hist-proj-');
    const home = tempDir('aga-hist-cc-');
    const key = claudeProjectKey(cwd);
    // IDE 附上的选中内容里有 AGA 的格式块；用户贴的源代码里换行是反斜杠加 n
    writeCc(home, key, ccId(1), ccSession({ cwd, t: T0, prompt: '<ide_selection>SYNTH\n```aga-next\n…\n```\n</ide_selection>SYNTH why is this block hidden?' }), T0 + 5000);
    writeCc(home, key, ccId(2), ccSession({ cwd, t: T0 + 10_000, prompt: "SYNTH look: '```aga-question\\n{\"question\":\"…\"}' and ${REVIEW_SCHEMA}" }), T0 + 15_000);
    writeCc(home, key, ccId(3), ccSession({ cwd, t: T0 + 20_000, wrap: true, prompt: PROBE_PROMPT }), T0 + 25_000);
    const r = await h.listClaude(opts(home, cwd));
    assert.deepEqual(r.cands.map((c) => c.id).sort(), [ccId(1), ccId(2)]);
  });

  it('a project at a drive root matches its own records', () => {
    assert.equal(h.sameProject('C:\\', 'windows')('C:\\'), true);
    assert.equal(h.sameProject('C:\\', 'windows')('c:/'), true);
    assert.equal(h.sameProject('C:\\', 'windows')('C:\\x'), false);
    assert.equal(h.sameProject('C:\\x\\', 'windows')('C:\\x'), true);
    assert.equal(h.trimSep('C:\\'), 'C:\\');
    assert.equal(h.trimSep('C:\\x\\'), 'C:\\x');
    assert.equal(h.trimSep('/'), '/');
    assert.equal(claudeProjectKey(h.trimSep('C:\\')), 'C--');
  });
});

describe('history: Codex threads', () => {
  it('filters thread rows: AGA, exec, subagents, archived, empty, other folders', () => {
    const same = h.sameProject('/mnt/c/Users/me/app', 'wsl');
    const ok = (extra: Record<string, unknown>, cwd = 'C:\\Users\\me\\app') => h.codexRowOk(cxRow(1, cwd, extra), same);
    assert.equal(ok({}), true);
    assert.equal(ok({}, '\\\\?\\C:\\Users\\me\\app'), true, 'extended-length path');
    assert.equal(ok({}, '/mnt/c/users/me/app'), true, 'drive paths ignore case');
    assert.equal(ok({}, 'C:\\Users\\me\\app\\sub'), false, 'subfolder');
    assert.equal(ok({ originator: 'aga' }), false);
    assert.equal(ok({ source: 'exec' }), false);
    assert.equal(ok({ source: '{"subagent":{"other":"guardian"}}' }), false);
    assert.equal(ok({ archived: 1 }), false);
    assert.equal(ok({ attached_thread_parent_id: cxId(9) }), false);
    assert.equal(ok({ first_user_message: '', preview: '' }), false);
    assert.equal(ok({ first_user_message: `SYNTH ${REVIEW_SCHEMA}` }), false, 'AGA review prompt');
    assert.equal(ok({ originator: null, source: 'cli' }), true);
  });

  it('reads the thread table, checks old rows without an originator, and keeps the newest 30', async () => {
    const cwd = tempDir('aga-hist-proj-');
    const home = tempDir('aga-hist-cx-');
    writeFileSync(join(home, 'state_5.sqlite'), '');
    const rows = Array.from({ length: 40 }, (_, k) => cxRow(k + 1, cwd));
    rows.push(cxRow(50, cwd, { originator: 'aga' }), cxRow(51, cwd, { source: 'exec' }), cxRow(52, `${cwd}/sub`));
    // 早先的线程没记 originator：看记录文件，AGA 开的不要
    rows.push(cxRow(60, cwd, { originator: null }), cxRow(61, cwd, { originator: null, name: 'SYNTH named' }));
    writeRollout(home, cxId(60), cwd, T0 + 60 * 60_000, { originator: 'aga' });
    writeRollout(home, cxId(61), cwd, T0 + 61 * 60_000, { originator: 'codex_vscode' });
    const { sql } = fakeSql({ 'state_5.sqlite': rows });
    const r = await h.listCodex(opts(home, cwd, { sql }));
    assert.equal(r.found, 41);
    assert.equal(r.more, undefined);
    assert.equal(r.cands.length, 30);
    assert.equal(r.cands[0].id, cxId(61));
    assert.equal(r.cands[0].title, 'SYNTH named');
    assert.equal(r.cands[1].id, cxId(40));
    assert.equal(r.cands[1].title, 'SYNTH title 40');
    assert.equal(r.cands[1].createdAt, T0 + 40 * 60_000);
    assert.equal(r.cands[1].updatedAt, T0 + 40 * 60_000 + 30_000);
  });

  it('rows past the window without an originator make the count a lower bound; only the needed columns are read', async () => {
    const cwd = tempDir('aga-hist-proj-');
    const home = tempDir('aga-hist-cx-');
    writeFileSync(join(home, 'state_5.sqlite'), '');
    const rows = Array.from({ length: 35 }, (_, k) => cxRow(k + 1, cwd, { originator: null }));
    const { sql, queries } = fakeSql({ 'state_5.sqlite': rows });
    const r = await h.listCodex(opts(home, cwd, { sql }));
    assert.equal(r.cands.length, 30);
    assert.equal(r.found, 30);
    assert.equal(r.more, true);
    assert.ok(!queries.some((q) => /SELECT \*/.test(q)), 'no SELECT *');
    assert.ok(queries.some((q) => /substr\(first_user_message, 1, \d+\) AS first_user_message/.test(q)));
  });

  it('falls back to the rollout files and the session index without SQLite', async () => {
    const cwd = tempDir('aga-hist-proj-');
    const home = tempDir('aga-hist-cx-');
    writeRollout(home, cxId(1), cwd, T0 + 60_000);
    writeRollout(home, cxId(2), cwd, T0 + 120_000, { originator: 'aga' });
    writeRollout(home, cxId(3), cwd, T0 + 180_000, { source: 'exec' });
    writeRollout(home, cxId(4), join(cwd, 'sub'), T0 + 240_000);
    writeRollout(home, cxId(5), cwd, T0 + 300_000, { prompt: '<environment_context>x</environment_context>' });
    writeRollout(home, cxId(6), cwd, T0 + 360_000, { source: { subagent: { other: 'guardian' } } });
    writeRollout(home, cxId(7), cwd, T0 + 420_000);
    writeFileSync(join(home, 'session_index.jsonl'), jl([{ id: cxId(7), thread_name: 'SYNTH old name', updated_at: iso(T0) }, { id: cxId(7), thread_name: 'SYNTH new name', updated_at: iso(T0 + 1) }]));
    const r = await h.listCodex(opts(home, cwd));
    assert.deepEqual(r.cands.map((c) => [c.id, c.title]), [[cxId(7), 'SYNTH new name'], [cxId(1), 'SYNTH codex question']]);
    assert.equal(r.found, 2);
  });
});

describe('history: Antigravity conversations', () => {
  it('reads the summaries table: top-level CLI conversations of this folder; desktop ones count as elsewhere', async () => {
    const cwd = tempDir('aga-hist-proj-');
    const home = tempDir('aga-hist-ag-');
    writeFileSync(join(home, 'conversation_summaries.db'), '');
    const uri = `file://${cwd}`;
    const rows = [
      agRow(1, uri), agRow(2, uri),
      agRow(3, uri, { nesting_depth: 1, parent_conversation_id: agId(1) }),
      agRow(4, uri, { battle_id: 'b', winning_conversation_id: agId(5) }),
      agRow(5, uri, { app_data_dir: 'antigravity' }),
      agRow(6, uri, { workspace_uris: '' }),
      agRow(7, uri, { workspace_uris: '[not json' }),
      agRow(8, uri, { step_count: 0 }),
      agRow(9, `file://${cwd}/sub`),
      agRow(10, uri),
      agRow(11, uri),
    ];
    writeAg(home, agId(1), T0 + 1000);
    writeAg(home, agId(2), T0 + 2000);
    // AGA 交给 agy 的话（说明放在任务前面）
    writeAg(home, agId(10), T0 + 3000, 'SYNTH note\n```aga-question\n{}\n```\n\n---\n\nSYNTH task');
    // agId(11) 的记录文件不在：接不上
    const { sql } = fakeSql({ 'conversation_summaries.db': rows });
    const r = await h.listAntigravity(opts(home, cwd, { sql }));
    assert.deepEqual(r.cands.map((c) => c.id).sort(), [agId(1), agId(2)]);
    assert.equal(r.found, 2);
    assert.deepEqual([...r.elsewhere].sort(), [agId(11), agId(5)].sort());
    const c2 = r.cands.find((c) => c.id === agId(2))!;
    assert.equal(c2.title, 'SYNTH ag title 2');
    assert.equal(c2.updatedAt, Date.parse('2026-11-03T10:00:00.000Z'), '7 fractional digits');
    assert.equal(c2.createdAt, T0 + 2000);
  });

  it('leaves out AGA connection checks and AGA runs wrapped in the request block', async () => {
    const cwd = tempDir('aga-hist-proj-');
    const home = tempDir('aga-hist-ag-');
    writeFileSync(join(home, 'conversation_summaries.db'), '');
    const uri = `file://${cwd}`;
    writeAg(home, agId(1), T0 + 1000);
    writeAg(home, agId(2), T0 + 2000, PROBE_PROMPT);
    writeAg(home, agId(3), T0 + 3000, `SYNTH note\n\n---\n\n${PROBE_PROMPT}`);
    writeAg(home, agId(4), T0 + 4000, `SYNTH review this\n\n(Reply shaped like ${REVIEW_SCHEMA}.)`);
    // 第一句话很长（开头一段读不完一行）：用读到的开头认
    writeAg(home, agId(5), T0 + 5000, `Write a git commit message for the staged changes below.\n${'SYNTH '.repeat(20000)}`);
    const { sql } = fakeSql({ 'conversation_summaries.db': [1, 2, 3, 4, 5].map((k) => agRow(k, uri)) });
    const r = await h.listAntigravity(opts(home, cwd, { sql }));
    assert.deepEqual(r.cands.map((c) => c.id), [agId(1)]);
    assert.equal(r.found, 1);
  });

  it('decodes the start of a cut JSON line', () => {
    const line = JSON.stringify({ source: 'USER_EXPLICIT', content: 'SYNTH a\nb \u00e9 \\ end' }).slice(0, -6);
    assert.equal(h.partialContent(line), 'SYNTH a\nb é \\');
    assert.equal(h.partialContent('{"content":"SYNTH \\u00'), 'SYNTH ');
    assert.equal(h.partialContent('{"x":1'), undefined);
  });

  it('needs SQLite', async () => {
    const r = await h.listAntigravity(opts(tempDir(), '/x'));
    assert.equal(r.reason, 'no-sqlite');
  });
});

describe('history: recognising AGA prompts and wrappers', () => {
  it('knows AGA prompts', () => {
    assert.ok(h.isAgaPrompt(PROBE_PROMPT));
    assert.ok(h.isAgaPrompt('x\n```aga-title\n…\n```'));
    assert.ok(h.isAgaPrompt('Write a git commit message for the staged changes below.\n…'));
    assert.ok(h.isAgaPrompt(`SYNTH note\n\n---\n\n${PROBE_PROMPT}`), 'after instructions put before the task');
    assert.ok(!h.isAgaPrompt('SYNTH fix the login page'));
    // 源代码里的写法（反斜杠加 n、没展开的 ${REVIEW_SCHEMA}）不算
    assert.ok(!h.isAgaPrompt("SYNTH '```aga-next\\n…' in prompts.ts"));
    assert.ok(!h.isAgaPrompt('SYNTH shaped like ${REVIEW_SCHEMA}'));
    assert.ok(!h.isAgaPrompt(`SYNTH why does ${PROBE_PROMPT} fail?`));
  });

  it('strips what the agent apps put into user messages', () => {
    assert.equal(h.cleanUserText('cc', '<system-reminder>SYNTH</system-reminder>\nSYNTH real'), 'SYNTH real');
    assert.equal(h.cleanUserText('cc', '<command-name>/review</command-name>\n<command-args>SYNTH a</command-args>'), '/review SYNTH a');
    assert.equal(h.cleanUserText('cc', '<local-command-stdout>SYNTH</local-command-stdout>'), '');
    assert.equal(h.cleanUserText('cc', 'Caveat: SYNTH'), '');
    assert.equal(h.cleanUserText('cx', '<environment_context>\nSYNTH\n</environment_context>'), '');
    assert.equal(h.cleanUserText('cx', '# AGENTS.md instructions for x\nSYNTH'), '');
    assert.equal(h.cleanUserText('cx', 'SYNTH <b>bold</b>'), 'SYNTH <b>bold</b>');
    assert.equal(h.cleanUserText('cx', '<environment_context>a</environment_context>\n<recommended_plugins>b</recommended_plugins>'), '');
    assert.equal(h.cleanUserText('cx', '<image>\n\n</image>\n\nSYNTH look'), 'SYNTH look');
    // Codex 桌面版子 agent 之间的消息
    assert.equal(h.cleanUserText('cx', 'Message Type: FINAL_ANSWER\nTask name: /root\nSender: /root/x\nPayload:\nSYNTH'), '');
    assert.equal(h.cleanUserText('cx', 'Message Type: MESSAGE\r\nSender: /root/x\nPayload:'), '');
    assert.equal(h.cleanUserText('cx', 'SYNTH what does Message Type: MESSAGE mean?'), 'SYNTH what does Message Type: MESSAGE mean?');
  });

  it('turns Codex desktop directives in replies into plain text', () => {
    const r = h.cleanCodexReply([
      ':::writing{variant="standard" id="a1"}',
      'SYNTH body see :codex-file-citation{path="C:\\Users\\x\\out.pdf" purpose="output"} now',
      ':::',
      '::code-comment{title="SYNTH" body="a } b"}',
      '::browser-complete{title="SYNTH"}\r',
      '```md',
      '::code-comment{title="kept in code"}',
      '```',
      'SYNTH tail',
    ].join('\n'));
    assert.equal(r, ['SYNTH body see `C:\\Users\\x\\out.pdf` now', '```md', '::code-comment{title="kept in code"}', '```', 'SYNTH tail'].join('\n'));
    assert.equal(h.cleanCodexReply('SYNTH a::b and :: c'), 'SYNTH a::b and :: c');
    assert.equal(h.cleanCodexReply('SYNTH plain'), 'SYNTH plain');
    assert.equal(h.cleanUserText('cc', '<ide_opened_file>SYNTH</ide_opened_file>SYNTH ask'), 'SYNTH ask');
    assert.equal(h.cleanUserText('ag', '<USER_REQUEST>\nSYNTH ask\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nSYNTH\n</ADDITIONAL_METADATA>'), 'SYNTH ask');
    assert.equal(h.parseTime('2026-11-23 10:23:04.7396984+00:00'), Date.parse('2026-11-23T10:23:04.739Z'));
  });

  it('keeps Windows paths, code blocks and stray ::: lines intact when cleaning Codex replies', () => {
    const bs = '\\';
    // 结尾是反斜杠的文件夹路径
    assert.equal(h.cleanCodexReply(`SYNTH see :codex-file-citation{path="C:${bs}proj${bs}out${bs}"} now`), `SYNTH see \`C:${bs}proj${bs}out${bs}\` now`);
    assert.equal(h.cleanCodexReply(`:::writing{path="C:${bs}proj${bs}"}\nSYNTH body\n:::`), 'SYNTH body');
    // ``` 里的 ~~~ 不算结束
    const code = '```md\n~~~\n::code-comment{title="kept"}\n:codex-file-citation{path="x"}\n~~~\n```';
    assert.equal(h.cleanCodexReply(code), code);
    // 行首的行内代码不是代码块
    assert.equal(h.cleanCodexReply('```x``` then :codex-file-citation{path="y"}\nnext :codex-file-citation{path="z"}'), '```x``` then `y`\nnext `z`');
    // 没有开头的 ::: 留着（可能是用户自己的 Markdown）
    assert.equal(h.cleanCodexReply('SYNTH a\n:::\nSYNTH b ::x'), 'SYNTH a\n:::\nSYNTH b ::x');
    // 属性名以 path 结尾的不当成 path
    assert.equal(h.cleanCodexReply(':codex-file-citation{subpath="no" path="yes"}'), '`yes`');
  });

  it('counts Codex threads in the import dialog with the same rule as importing', async () => {
    const { codexUserThread, codexSourceOk } = await import('../server/project-import.ts');
    assert.equal(h.codexSourceOk, codexSourceOk);
    assert.ok(codexUserThread({ source: 'vscode', archived: 0, originator: 'codex_work_desktop' }));
    assert.ok(codexUserThread({}), 'old tables without these columns');
    for (const r of [
      { source: '{"subagent":{"other":"guardian"}}' }, { source: '"{\\"subagent\\":1}"' }, { source: ' exec' }, { source: 'mcp' },
      { archived: 1 }, { originator: 'aga' }, { attached_thread_parent_id: 'x' }, { thread_source: 'subagent' },
    ]) assert.ok(!codexUserThread(r), JSON.stringify(r));
  });
});

// ---------- 转换成消息 ----------

describe('history: converting a transcript', () => {
  const ids = () => { let n = 0; return () => `m${++n}`; };

  it('Claude Code: user prompts and grouped replies, without sidechains, tool output, notifications or system lines', async () => {
    const cwd = tempDir('aga-hist-proj-');
    const { home, key } = claudeHome(cwd);
    const msgs = await h.historyMessages({ agent: 'cc', session: ccId(34), at: 1, home, dir: key }, T0, ids());
    assert.deepEqual(msgs.map((m) => m.kind), ['note', 'user', 'agent', 'user', 'agent']);
    assert.equal((msgs[0] as any).key, 'hist.from');
    assert.equal((msgs[1] as any).text, 'SYNTH prompt 34\n  second line');
    const a = msgs[2] as AgentMessage;
    assert.equal(a.hist, true);
    assert.equal(a.agent, 'cc');
    assert.equal(a.status, 'done');
    assert.equal(a.text, 'SYNTH reply');
    assert.deepEqual(a.tools, [{ name: 'Bash', detail: 'SYNTH ls' }]);
    assert.equal(a.at, T0 + 34 * 3600_000 + 1000);
    assert.equal((msgs[3] as any).text, 'SYNTH second');
    assert.equal((msgs[4] as AgentMessage).text, 'SYNTH final');
    assert.ok(!JSON.stringify(msgs).includes('sidechain'));
    assert.ok(!JSON.stringify(msgs).includes('SYNTH tool output'));
  });

  it('Codex: drops injected context; Antigravity: unwraps the request', async () => {
    const cwd = tempDir('aga-hist-proj-');
    const home = tempDir('aga-hist-cx-');
    writeRollout(home, cxId(1), cwd, T0);
    const cx = await h.historyMessages({ agent: 'cx', session: cxId(1), at: 1, home }, T0, ids());
    assert.deepEqual(cx.map((m) => m.kind), ['note', 'user', 'agent']);
    assert.equal((cx[1] as any).text, 'SYNTH codex question');
    assert.equal((cx[2] as AgentMessage).text, 'SYNTH codex answer');
    assert.deepEqual((cx[2] as AgentMessage).tools.map((x) => x.name), ['shell']);

    const ah = tempDir('aga-hist-ag-');
    writeAg(ah, agId(1), T0);
    const ag = await h.historyMessages({ agent: 'ag', session: agId(1), at: 1, home: ah }, T0, ids());
    assert.deepEqual(ag.map((m) => m.kind), ['note', 'user', 'agent']);
    assert.equal((ag[1] as any).text, 'SYNTH ag prompt');
    assert.equal((ag[2] as AgentMessage).text, 'SYNTH ag reply');
  });

  it('only takes records before a given time (the rest was continued in AGA)', async () => {
    const cwd = tempDir('aga-hist-proj-');
    const { home, key } = claudeHome(cwd);
    const msgs = await h.historyMessages({ agent: 'cc', session: ccId(34), at: 1, home, dir: key }, T0, ids(), T0 + 34 * 3600_000 + 1800);
    assert.deepEqual(msgs.map((m) => m.kind), ['note', 'user', 'agent']);
  });

  it('keeps the latest part of a long session and says so; a missing file is explained', async () => {
    const cwd = tempDir('aga-hist-proj-');
    const home = tempDir('aga-hist-cc-');
    const key = claudeProjectKey(cwd);
    const rows: unknown[] = [];
    for (let i = 0; i < 400; i++) {
      rows.push({ type: 'user', cwd, entrypoint: 'claude-desktop', timestamp: iso(T0 + i * 2000), message: { role: 'user', content: `SYNTH q${i}` } });
      rows.push({ type: 'assistant', cwd, entrypoint: 'claude-desktop', timestamp: iso(T0 + i * 2000 + 1000), message: { content: [{ type: 'text', text: `SYNTH a${i}` }] } });
    }
    writeCc(home, key, ccId(1), jl(rows), T0);
    const msgs = await h.historyMessages({ agent: 'cc', session: ccId(1), at: 1, home, dir: key }, T0, ids());
    assert.deepEqual(msgs.slice(0, 2).map((m) => (m as any).key), ['hist.from', 'hist.earlier']);
    assert.equal(msgs.length, 2 + h.HISTORY_LIMITS.entries);
    assert.equal((msgs.at(-1) as AgentMessage).text, 'SYNTH a399');

    const gone = await h.historyMessages({ agent: 'cc', session: ccId(2), at: 1, home, dir: key }, T0, ids());
    assert.deepEqual(gone.map((m) => (m as any).key), ['hist.from', 'hist.missing']);
    // 目录名、编号的格式不对：不拼路径
    const bad = await h.historyMessages({ agent: 'cc', session: ccId(1), at: 1, home, dir: '../x' }, T0, ids());
    assert.deepEqual(bad.map((m) => (m as any).key), ['hist.from', 'hist.missing']);
  });
});

// ---------- 和编排器连起来 ----------

interface Call { agent: AgentId; prompt: string; resume?: string; projectId?: string; cwd: string }

function fakeRun() {
  const calls: Call[] = [];
  const run = (agent: AgentId, prompt: string, o: RunOptions): RunHandle => {
    calls.push({ agent, prompt, resume: o.resume, projectId: o.projectId, cwd: o.cwd });
    const session = o.resume ?? `${agent}-new`;
    const done = (async () => {
      o.onEvent({ kind: 'session', id: session });
      o.onEvent({ kind: 'text', text: 'SYNTH continued' });
      return { ok: true, session, text: 'SYNTH continued' };
    })();
    return { done, stop: () => {} };
  };
  return { run, calls };
}

function setupHistory() {
  const cwd = tempDir('aga-hist-proj-');
  const cc = claudeHome(cwd);
  const cxHome = tempDir('aga-hist-cx-');
  writeFileSync(join(cxHome, 'state_5.sqlite'), '');
  for (let k = 1; k <= 3; k++) writeRollout(cxHome, cxId(k), cwd, T0 + k * 60_000);
  const agHome = tempDir('aga-hist-ag-');
  writeFileSync(join(agHome, 'conversation_summaries.db'), '');
  writeAg(agHome, agId(1), T0);
  const { sql, queries } = fakeSql({ 'state_5.sqlite': [1, 2, 3].map((k) => cxRow(k, cwd)), 'conversation_summaries.db': [agRow(1, `file://${cwd}`)] });
  const homes: Record<string, string> = { cc: cc.home, cx: cxHome, ag: agHome };
  const fake = fakeRun();
  const moves: string[][] = [];
  const projects: { id: string; name: string; roots: string[]; linked: boolean }[] = [];
  const orch = new Orchestrator({
    run: fake.run, locate: (a) => `/fake/${a}`, syncApps: false,
    codex: { list: async () => projects, move: async (threads) => { moves.push(threads); return threads.length; } },
    history: { home: (agent) => homes[agent], others: () => [], sql, unsupported: async () => ['gm'] },
  });
  // 每个测试从空的任务列表开始（同一个 AGA_HOME 里前面的测试存下的任务会算成“已导入”）
  (orch as any).data.tasks = [];
  (orch as any).data.forgottenSessions = [];
  (orch as any).data.removedImports = [];
  return { orch, fake, cwd, cc, moves, projects, queries };
}

async function finished(orch: InstanceType<typeof Orchestrator>, job: string): Promise<HistoryJob> {
  await waitFor(() => !!orch.historyJob(job)?.finished, 10000);
  return orch.historyJob(job)!;
}

const imported = (orch: InstanceType<typeof Orchestrator>, cwd: string) => orch.state().tasks.filter((s) => s.imported && s.cwd === cwd);

describe('history: importing into AGA', () => {
  it('imports projects first, then registers past sessions as tasks in the background', async () => {
    const { orch, cwd } = setupHistory();
    const logs: string[] = [];
    const log = console.log;
    const err = console.error;
    console.log = (...a: unknown[]) => { logs.push(a.map(String).join(' ')); };
    console.error = (...a: unknown[]) => { logs.push(a.map(String).join(' ')); };
    let job: HistoryJob;
    let agentCwd: string;
    try {
      const r = await orch.importProjects([cwd], { history: true });
      assert.equal(r.added.length, 1);
      agentCwd = r.added[0];
      assert.ok(r.history?.job);
      assert.ok(orch.state().historyBusy?.includes(agentCwd), 'busy while the job runs');
      job = await finished(orch, r.history!.job);
    } finally {
      console.log = log;
      console.error = err;
    }
    assert.ok(!logs.some((l) => l.includes('SYNTH')), 'no transcript text in the logs');
    assert.equal(orch.state().historyBusy, undefined);
    const res = job.results[0];
    assert.equal(res.path, agentCwd);
    assert.deepEqual(res.unsupported, ['gm']);
    assert.deepEqual(res.agents.map((a) => [a.agent, a.found, a.window, a.imported, a.already]), [['cc', 35, 30, 30, 0], ['cx', 3, 3, 3, 0], ['ag', 1, 1, 1, 0]]);

    const list = imported(orch, agentCwd);
    assert.equal(list.length, 34);
    assert.ok(list.every((s) => s.statusKey === 'side.imported'));
    const t = orch.task(list.find((s) => s.imported === 'cc' && s.title === 'SYNTH custom 35')!.id)!;
    assert.equal(t.cwd, cwd);
    assert.equal(t.titled, true);
    assert.deepEqual(t.sessions, { cc: ccId(35) });
    assert.equal(t.updatedAt, T0 + 35 * 3600_000 + 3100, 'sorted by the session\'s own time');
    assert.equal(t.imported?.pending, true);
    assert.equal(t.messages.length, 0, 'messages are converted on first open');
    // 不算“最近打开”
    assert.ok(!orch.state().settings.recentProjects.includes(agentCwd));

    // 再导入一次：都已经在了
    const again = await finished(orch, orch.importHistory([agentCwd]).job);
    assert.deepEqual(again.results[0].agents.map((a) => [a.agent, a.imported, a.already]), [['cc', 0, 30], ['cx', 0, 3], ['ag', 0, 1]]);
    assert.equal(imported(orch, agentCwd).length, 34);
  });

  it('opens an imported task: converts the history without moving it in the sidebar, then continues the same session', async () => {
    const { orch, fake, cwd } = setupHistory();
    const r = await orch.importProjects([cwd], { history: true });
    await finished(orch, r.history!.job);
    const s = imported(orch, r.added[0]).find((x) => x.imported === 'cx')!;
    const before = orch.task(s.id)!.updatedAt;
    const [t1, t2] = await Promise.all([orch.openTask(s.id, 10_000), orch.openTask(s.id, 10_000)]);
    assert.equal(t1, t2);
    const t = t1!;
    assert.equal(t.imported?.pending, undefined);
    assert.equal(t.updatedAt, before);
    assert.deepEqual(t.messages.map((m) => m.kind), ['note', 'user', 'agent']);
    // 关联了 Codex 项目也不把用户自己的线程挪过去
    (orch as any).data.appProjects[t.agentCwd] = { cx: 'cloud-1', cxLinked: true };
    orch.updateSettings({ codexLinkedProjects: true });
    await orch.send(t.id, 'SYNTH next', 'cx', null);
    const call = fake.calls.at(-1)!;
    assert.equal(call.agent, 'cx');
    assert.equal(call.resume, t.imported!.session);
    assert.equal(call.projectId, undefined);
    assert.equal(t.sessions.cx, t.imported!.session);
    assert.deepEqual(t.messages.map((m) => m.kind), ['note', 'user', 'agent', 'user', 'agent']);
    assert.equal(orch.state().tasks.find((x) => x.id === t.id)!.statusKey, 'side.done');
  });

  it('another agent joining an imported Claude Code task gets the imported conversation and the transcript path', async () => {
    const { orch, fake, cwd } = setupHistory();
    const r = await orch.importProjects([cwd], { history: true });
    await finished(orch, r.history!.job);
    const s = imported(orch, r.added[0]).find((x) => x.imported === 'cc' && x.title === 'SYNTH custom 35')!;
    await orch.send(s.id, 'SYNTH can you see the earlier talk?', 'cx', null);
    const call = fake.calls.at(-1)!;
    assert.equal(call.agent, 'cx');
    assert.equal(call.resume, undefined, 'Codex has no session in this task');
    assert.match(call.prompt, /SYNTH prompt 35/, 'the imported user prompt');
    assert.match(call.prompt, /Claude Code/, 'says where the conversation came from');
    assert.match(call.prompt, new RegExp(`${ccId(35)}\\.jsonl`), 'points at the full transcript');
    assert.ok(call.prompt.trimEnd().endsWith('SYNTH can you see the earlier talk?'));
    // Claude Code 自己续接原来的会话：不放
    await orch.send(s.id, 'SYNTH and you?', 'cc', null);
    const cc = fake.calls.at(-1)!;
    assert.equal(cc.resume, ccId(35));
    assert.match(cc.prompt, /Since your last reply|你上次回复之后/, 'Codex worked in between');
    assert.doesNotMatch(cc.prompt, /SYNTH prompt 35/, 'its own imported session already has that');
  });

  it('sending to a task that was never opened puts the history first', async () => {
    const { orch, cwd } = setupHistory();
    const r = await orch.importProjects([cwd], { history: true });
    await finished(orch, r.history!.job);
    const s = imported(orch, r.added[0]).find((x) => x.imported === 'cc')!;
    await orch.send(s.id, 'SYNTH more', 'cc', null);
    const t = orch.task(s.id)!;
    assert.deepEqual(t.messages.map((m) => m.kind), ['note', 'user', 'agent', 'user', 'agent', 'user', 'agent']);
    assert.equal((t.messages[5] as any).text, 'SYNTH more');
  });

  it('never imports a session AGA used, and does not bring back deleted tasks', async () => {
    const { orch, cwd } = setupHistory();
    // AGA 自己的任务用过 cc 的 ccId(35)、cx 的 cxId(3)（记在一步运行上）
    const mine = await orch.createTask(cwd);
    mine.sessions.cc = ccId(35);
    mine.messages.push({ kind: 'agent', id: 'x1', at: 1, agent: 'cx', role: 'exec', status: 'done', text: '', tools: [], warnings: [], trace: { session: cxId(3), cwd } });
    const job = await finished(orch, orch.importHistory([mine.agentCwd]).job);
    const [cc, cx] = job.results[0].agents;
    assert.deepEqual([cc.found, cc.imported], [34, 30]);
    assert.deepEqual([cx.found, cx.imported], [2, 2]);
    assert.ok(!orch.state().tasks.some((s) => s.imported && orch.task(s.id)!.sessions.cc === ccId(35)));

    // 删掉一个导入的任务：再导入时不再出现
    const gone = imported(orch, mine.agentCwd).find((s) => s.imported === 'cx')!;
    const goneId = orch.task(gone.id)!.imported!.session;
    orch.deleteTask(gone.id);
    const again = await finished(orch, orch.importHistory([mine.agentCwd]).job);
    assert.deepEqual(again.results[0].agents[1].imported, 0);
    assert.deepEqual(again.results[0].agents[1].removed, 1);
    assert.ok(!orch.state().tasks.some((s) => orch.task(s.id)?.imported?.session === goneId));
  });

  it('deleting imported tasks does not pull older sessions in on the next import', async () => {
    const { orch, cwd } = setupHistory();
    const r = await orch.importProjects([cwd], { history: true });
    await finished(orch, r.history!.job);
    const cc = () => imported(orch, r.added[0]).filter((s) => s.imported === 'cc');
    for (const s of cc().slice(0, 3)) orch.deleteTask(s.id);
    assert.equal(cc().length, 27);
    const again = await finished(orch, orch.importHistory([r.added[0]]).job);
    const a = again.results[0].agents[0];
    assert.deepEqual([a.found, a.window, a.imported, a.already, a.removed], [35, 30, 0, 27, 3]);
    assert.equal(cc().length, 27);
    // 最早的 5 个（窗口外）没有补进来
    const sessions = new Set(cc().map((s) => orch.task(s.id)!.sessions.cc));
    for (let i = 1; i <= 5; i++) assert.ok(!sessions.has(ccId(i)));
  });

  it('keeps converted history out of state.json and reads it back after a restart', async () => {
    const { orch, cwd } = setupHistory();
    const r = await orch.importProjects([cwd], { history: true });
    await finished(orch, r.history!.job);
    const s = imported(orch, r.added[0]).find((x) => x.imported === 'cc')!;
    const t = (await orch.openTask(s.id, 10_000))!;
    const n = t.messages.length;
    assert.equal(t.imported?.msgs, n);
    const file = join(store.dataDir, 'history', `${t.id}.json`);
    assert.ok(existsSync(file));
    await orch.send(t.id, 'SYNTH after', 'cc', null);
    const saved = (store.persisted((orch as any).data) as any).tasks.find((x: Task) => x.id === t.id) as Task;
    assert.deepEqual(saved.messages.map((m) => m.kind), ['user', 'agent'], 'only what was done in AGA goes into state.json');
    assert.ok(!JSON.stringify(store.persisted((orch as any).data)).includes('SYNTH final'), 'no history text in state.json');
    // 重启：读回来的任务里没有历史消息，打开时从单独的文件读回来
    const ids = t.messages.map((m) => m.id);
    t.messages = saved.messages;
    t.imported!.pending = true;
    await orch.openTask(t.id, 10_000);
    assert.deepEqual(t.messages.map((m) => m.id), ids);
    assert.equal(t.imported?.pending, undefined);
    // 单独的文件没了：再转换一次，只要在 AGA 里接着做之前的记录
    t.messages = saved.messages;
    t.imported!.pending = true;
    rmSync(file);
    await orch.openTask(t.id, 10_000);
    assert.deepEqual(t.messages.map((m) => m.kind), ['note', 'user', 'agent', 'user', 'agent', 'user', 'agent']);
    assert.ok(existsSync(file));
    // 删任务时一起删
    orch.deleteTask(t.id);
    assert.ok(!existsSync(file));
  });

  it('returns an imported task right away and pushes the converted one', async () => {
    const { orch, cwd } = setupHistory();
    const r = await orch.importProjects([cwd], { history: true });
    await finished(orch, r.history!.job);
    const s = imported(orch, r.added[0]).find((x) => x.imported === 'ag')!;
    const pushed: Task[] = [];
    orch.on('task', (t: Task) => { if (t.id === s.id) pushed.push(t); });
    const t = await orch.openTask(s.id, 0);
    assert.equal(t?.id, s.id);
    await waitFor(() => pushed.some((x) => !x.imported?.pending && x.messages.length > 0), 5000);
  });

  it('a copy of an imported task is a normal task with the history, and says it is a copy', async () => {
    const { orch, cwd, moves, projects } = setupHistory();
    const r = await orch.importProjects([cwd], { history: true });
    await finished(orch, r.history!.job);
    const s = imported(orch, r.added[0]).find((x) => x.imported === 'cx')!;
    const copy = await orch.duplicate(s.id);
    assert.equal(copy.imported, undefined);
    assert.equal((copy.messages[0] as any).key, 'hist.copied');
    assert.deepEqual((copy.messages[0] as any).vars, { agent: 'cx' });
    assert.ok(copy.messages.length > 1);
    assert.equal((orch.task(s.id)!.messages[0] as any).key, 'hist.from', 'the original keeps its note');
    assert.notEqual(orch.state().tasks.find((x) => x.id === copy.id)!.statusKey, 'side.imported');
    // 复制出来的还没运行（会话还是原来那个）：关联 Codex 项目时也不挪原来的线程
    assert.equal(copy.sessions.cx, orch.task(s.id)!.imported!.session);
    projects.push({ id: 'cloud-1', name: 'x', roots: [copy.agentCwd], linked: true });
    const link = await orch.codexLink(copy.agentCwd, true);
    assert.equal(link.linked, true);
    assert.ok(!moves.flat().includes(copy.sessions.cx!));
  });

  it('does not add a project back when it was removed while its sessions were being imported', async () => {
    const { orch, cwd } = setupHistory();
    const r = await orch.importProjects([cwd], { history: true });
    orch.removeProject(r.added[0]);
    const job = await finished(orch, r.history!.job);
    assert.equal(job.results[0].error, 'removed');
    assert.ok(!orch.state().settings.projects.includes(r.added[0]));
    assert.equal(imported(orch, r.added[0]).length, 0);
  });

  it('reads each session table once per import, however many projects', async () => {
    const { orch, cwd, queries } = setupHistory();
    const other = tempDir('aga-hist-proj-');
    const before = queries.length;
    const r = await orch.importProjects([cwd, other], { history: true });
    await finished(orch, r.history!.job);
    const run = queries.slice(before);
    assert.equal(run.filter((q) => /FROM threads/.test(q)).length, 1);
    assert.equal(run.filter((q) => /PRAGMA table_info\(threads\)/.test(q)).length, 1);
  });

  it('keeps imported Codex threads out of the move into a linked Codex project', async () => {
    const { orch, cwd, moves, projects } = setupHistory();
    const r = await orch.importProjects([cwd], { history: true });
    await finished(orch, r.history!.job);
    const own = await orch.createTask(cwd);
    await orch.send(own.id, 'SYNTH task', 'cx', null);
    projects.push({ id: 'cloud-1', name: 'x', roots: [own.agentCwd], linked: true });
    const link = await orch.codexLink(own.agentCwd, true);
    assert.equal(link.linked, true);
    assert.deepEqual(moves, [['cx-new']]);
  });

  it('reports remote projects as unsupported and a missing folder as an error', async () => {
    const { orch } = setupHistory();
    const job = await finished(orch, orch.importHistory(['/nope/aga-missing-folder']).job);
    assert.equal(job.results[0].error, 'folder-not-found');
    const o2 = new Orchestrator({ run: fakeRun().run, locate: () => null, syncApps: false, history: { home: () => null, sql: null } });
    const cwd = tempDir('aga-hist-proj-');
    const j2 = await finished(o2, o2.importHistory([cwd]).job);
    assert.deepEqual(j2.results[0].agents.map((a) => a.reason), ['env', 'env', 'env']);
    // 只看这个项目（同一个数据目录里前面的测试存下的任务也会读进来）
    assert.equal(o2.state().tasks.filter((t: { imported?: string; cwd: string }) => t.imported && t.cwd === cwd).length, 0);
  });

  it('in tests without history deps, never reads the real data directories', async () => {
    const o = new Orchestrator({ run: fakeRun().run, locate: () => null });
    const j = await finished(o, o.importHistory([tempDir('aga-hist-proj-')]).job);
    assert.deepEqual(j.results[0].agents.map((a) => a.reason), ['env', 'env', 'env']);
  });
});

// Task 类型只在这里用到
export type { Task };
