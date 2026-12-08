// agent 地图的“完整记录”：从 Claude Code / Codex 自己的会话记录里读子 agent 的记录（夹具全是合成的）
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, cpSync, mkdirSync, readdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import * as zlib from 'node:zlib';
import { tempDir } from './helpers.ts';

process.env.AGA_HOME = tempDir('aga-home-');
const tr = await import('../server/transcript.ts');
const { engineHomeFor } = await import('../server/engines.ts');
const { q } = await import('../server/ssh.ts');
const { startServer } = await import('../server/app.ts');

const FIX = new URL('./fixtures/', import.meta.url).pathname;
const CLAUDE_HOME = join(FIX, 'claude-home');
const CODEX_HOME = join(FIX, 'codex-home');
/** 打过码的 Antigravity 数据目录（只有第一个子 agent 的记录） */
const AG_HOME = join(FIX, 'antigravity-home');
const AG1 = 'c078e453-89b0-4c72-8c71-798e938ac7ed';
const AG2 = '4f424366-f2e6-47a6-b3ce-225ea7c90ecc';
const agUri = (id: string, dir = 'antigravity-cli') => `file:///C:/Users/me/.gemini/${dir}/brain/${id}/.system_generated/logs/transcript.jsonl`;
const agRel = (id: string) => join('brain', id, '.system_generated', 'logs', 'transcript.jsonl');
const S = '11111111-2222-4333-8444-555555555555';
const S2 = '66666666-7777-4888-8999-aaaaaaaaaaaa';
const C1 = '01a00000-0000-7000-8000-000000000001';
const C2 = '01a00000-0000-7000-8000-000000000002';
const C3 = '01a00000-0000-7000-8000-000000000003';
const C4 = '01a00000-0000-7000-8000-000000000004';
const WIN_CWD = 'C:\\Users\\YANG\\aga-flow-test';
const AT = Date.parse('2026-07-01T10:00:00Z');
const hasBash = spawnSync('bash', ['-c', 'true']).status === 0;
/** 本机 PATH 里的 zstd（WSL / SSH 那边的替身用） */
const zstdBin = hasBash ? spawnSync('bash', ['-c', 'command -v zstd'], { encoding: 'utf8' }).stdout.trim() : '';
const bashBin = hasBash ? spawnSync('bash', ['-c', 'command -v bash'], { encoding: 'utf8' }).stdout.trim() : '';
const zstdNode = typeof (zlib as any).zstdDecompressSync === 'function';

/** 本机读一个 Claude Code 子 agent */
const claude = (o: Partial<Parameters<typeof tr.readTranscript>[0]> = {}) =>
  tr.readTranscript({ source: 'claude', home: CLAUDE_HOME, session: S, cwd: WIN_CWD, ref: { agentId: 'a0000000000000001' }, ...o });
const codex = (threadId: string, o: Partial<Parameters<typeof tr.readTranscript>[0]> = {}) =>
  tr.readTranscript({ source: 'codex', home: CODEX_HOME, cwd: '/x', ref: { threadId }, near: AT, ...o });

/** 在本机的 bash 里跑脚本（WSL / SSH 的替身）：退出码和输出 */
function bash(script: string, env: NodeJS.ProcessEnv = {}): { code: number; out: string } {
  const r = spawnSync('bash', ['-c', script], { encoding: 'utf8', env: { PATH: process.env.PATH, ...env } });
  return { code: r.status ?? -1, out: r.stdout };
}

/** 脚本输出里读到的内容（不是整个传过来的压缩文件时） */
const tail = (out: string) => tr.parseScriptOutput(out) as { head?: string; text: string; cut: boolean } | null;

/**
 * 像 wslBash 那样的干净环境：只有一个放了基本命令的 PATH（没有 zstd），HOME 是新的空目录。
 * 系统目录里装了 zstd 的机器上“那边没有 zstd”测不了（脚本会去那里找）
 */
const SYS_ZSTD = tr.ZSTD_PLACES.filter((p) => !p.includes('$HOME')).some((p) => existsSync(p));
function cleanEnv() {
  const bin = tempDir('aga-bin-');
  for (const c of ['readlink', 'mktemp', 'rm', 'cat', 'head', 'tail', 'wc', 'base64', 'tr']) {
    const w = spawnSync('bash', ['-c', `command -v ${c}`], { encoding: 'utf8' }).stdout.trim();
    if (w) symlinkSync(w, join(bin, c));
  }
  const home = tempDir('aga-clean-home-');
  const run = (script: string) => {
    const r = spawnSync(bashBin, ['-lc', script], { encoding: 'utf8', env: { PATH: bin, HOME: home } });
    return { code: r.status ?? -1, out: r.stdout };
  };
  return { home, run };
}

describe('transcript: paths', () => {
  it('Claude Code project folder names', () => {
    assert.equal(tr.claudeProjectKey('C:\\Users\\YANG\\aga-flow-test'), 'C--Users-YANG-aga-flow-test');
    assert.equal(tr.claudeProjectKey('\\\\wsl.localhost\\Ubuntu\\home\\x'), '--wsl-localhost-Ubuntu-home-x');
    assert.equal(tr.claudeProjectKey('/home/me/my app.v2'), '-home-me-my-app-v2');
  });

  it('engine data folders: config env vars, Windows home, WSL running a Windows program', () => {
    const base = { winHome: null, home: '/home/me', env: {} };
    assert.equal(engineHomeFor('cc', { ...base, plat: 'linux' }), '/home/me/.claude');
    assert.equal(engineHomeFor('cc', { ...base, plat: 'mac', env: { CLAUDE_CONFIG_DIR: '/cfg/claude' } }), '/cfg/claude');
    assert.equal(engineHomeFor('cx', { ...base, plat: 'linux', env: { CODEX_HOME: '/cfg/codex' } }), '/cfg/codex');
    assert.equal(engineHomeFor('cx', { ...base, plat: 'linux' }), '/home/me/.codex');
    // WSL 下运行 Windows 程序：环境变量传不过去，用 Windows 用户目录
    const wsl = { plat: 'wsl', winHome: '/mnt/c/Users/me', home: '/home/me', env: { CLAUDE_CONFIG_DIR: '/ignored' } };
    assert.equal(engineHomeFor('cc', { ...wsl, exe: '/mnt/c/Users/me/AppData/Local/Claude-Data/p/claude-code/1/h/claude.exe' }), '/mnt/c/Users/me/.claude');
    assert.equal(engineHomeFor('cx', { ...wsl }), '/mnt/c/Users/me/.codex');
    // WSL 里的 Linux 版
    assert.equal(engineHomeFor('cc', { ...wsl, exe: '/home/me/.local/bin/claude' }), '/ignored');
    // Antigravity 命令行：~/.gemini/antigravity-cli；WSL 下运行 Windows 的 agy.exe 时是 Windows 用户目录下的
    assert.equal(engineHomeFor('ag', { ...base, plat: 'linux' }), '/home/me/.gemini/antigravity-cli');
    assert.equal(engineHomeFor('ag', { ...wsl, exe: '/mnt/c/Users/me/.gemini/bin/agy.exe' }), '/mnt/c/Users/me/.gemini/antigravity-cli');
    assert.equal(engineHomeFor('ag', { ...wsl, exe: '/home/me/.gemini/bin/agy' }), '/home/me/.gemini/antigravity-cli');
    assert.equal(engineHomeFor('wb', { ...base, plat: 'linux' }), undefined);
  });

  it('rejects bad ids before building any path', async () => {
    for (const r of [
      await claude({ session: '../../etc' }),
      await claude({ session: 'cc-session' }),
      await claude({ ref: { agentId: '../x' } }),
      await codex('../../../../etc/passwd'),
      await codex('01a00000-0000-7000-8000-00000000000g'),
    ]) assert.equal(r.missing, 'bad-id');
    // runId 只是提示：格式不对的不拼进路径，照样在 workflows/* 里找到
    for (const runId of ['wf_../x', '../../x', '0mxeeexvh-bcfdcec7']) {
      assert.deepEqual((await claude({ ref: { agentId: 'a0000000000000002', runId } })).entries.map((e) => e.text), ['SYNTH workflow step prompt', 'SYNTH workflow step reply']);
    }
    assert.equal((await claude({ ref: {} })).missing, 'no-ref');
    assert.equal((await claude({ session: undefined })).missing, 'no-session');
    assert.equal((await codex('')).missing, 'no-ref');
  });
});

describe('transcript: Claude Code', () => {
  it('reads a subagent: user / assistant / tool / result / system only, no thinking, meta or request records', async () => {
    const r = await claude();
    assert.equal(r.source, 'claude');
    assert.equal(r.missing, undefined);
    assert.equal(r.truncated, false);
    assert.deepEqual(r.entries.map((e) => e.role), ['user', 'assistant', 'tool', 'result', 'tool', 'result', 'system', 'assistant']);
    assert.equal(r.entries[0].text, 'SYNTH prompt: list the files');
    assert.deepEqual(r.entries[2].tool, { name: 'Bash', detail: 'ls -la' });
    assert.deepEqual(r.entries[3].tool, { name: 'Bash', detail: '' });
    assert.equal(r.entries[3].text, 'SYNTH a.txt\nb.txt');
    assert.equal(r.entries[5].error, true);
    assert.equal(r.entries[5].text, 'SYNTH not found');
    assert.equal(r.entries[7].at, Date.parse('2026-07-01T10:00:09.000Z'));
    const all = JSON.stringify(r);
    for (const hidden of ['THINKING-NOT-SHOWN', 'META-NOT-SHOWN', 'BLOB-NOT-SHOWN', 'synthetic-model', 'uuid', 'sessionId']) assert.ok(!all.includes(hidden), hidden);
  });

  it('workflow agents: by runId, or found in workflows/* without it', async () => {
    const a = await claude({ ref: { agentId: 'a0000000000000002', runId: 'wf_abcd1234-xyz' } });
    assert.deepEqual(a.entries.map((e) => e.text), ['SYNTH workflow step prompt', 'SYNTH workflow step reply']);
    const b = await claude({ ref: { agentId: 'a0000000000000002' } });
    assert.deepEqual(b.entries, a.entries);
  });

  it('a project in WSL run by the Windows program (\\\\wsl.localhost\\… folder name)', async () => {
    const r = await claude({ session: S2, cwd: '\\\\wsl.localhost\\Ubuntu\\home\\x', ref: { agentId: 'a0000000000000003' } });
    assert.deepEqual(r.entries.map((e) => e.text), ['SYNTH wsl prompt', 'SYNTH wsl reply']);
  });

  it('missing files and sessions', async () => {
    assert.equal((await claude({ ref: { agentId: 'a0000000000000009' } })).missing, 'not-found');
    assert.equal((await claude({ session: '99999999-0000-4000-8000-000000000000' })).missing, 'not-found');
    assert.equal((await claude({ home: '/nonexistent-aga-home' })).missing, 'not-found');
    assert.equal((await claude({ home: undefined })).missing, 'not-found');
  });

  it('a long project path (folder name cut and hashed by Claude Code) is found by scanning projects/*', async () => {
    const home = tempDir('aga-cc-home-');
    const cwd = `/home/me/${'deep-folder/'.repeat(25)}app`;
    assert.ok(tr.claudeProjectKey(cwd).length > 200);
    const dir = join(home, 'projects', `${tr.claudeProjectKey(cwd).slice(0, 200)}-1a2b3c`, S, 'subagents');
    mkdirSync(dir, { recursive: true });
    // 别的项目里没有这个会话：跳过
    mkdirSync(join(home, 'projects', '-other'), { recursive: true });
    cpSync(join(CLAUDE_HOME, 'projects', 'C--Users-YANG-aga-flow-test', S, 'subagents', 'agent-a0000000000000001.jsonl'), join(dir, 'agent-a0000000000000001.jsonl'));
    const r = await claude({ home, cwd });
    assert.equal(r.missing, undefined);
    assert.equal(r.entries[0].text, 'SYNTH prompt: list the files');
  });

  it('a symlink that points out of the data folder is not read', async () => {
    const home = tempDir('aga-cc-home-');
    const outside = tempDir('aga-outside-');
    writeFileSync(join(outside, 'secret.jsonl'), `${JSON.stringify({ type: 'user', message: { content: 'OUTSIDE-SECRET' } })}\n`);
    const dir = join(home, 'projects', tr.claudeProjectKey(WIN_CWD), S, 'subagents');
    mkdirSync(dir, { recursive: true });
    symlinkSync(join(outside, 'secret.jsonl'), join(dir, 'agent-a0000000000000001.jsonl'));
    const r = await claude({ home });
    assert.equal(r.missing, 'outside');
    assert.ok(!JSON.stringify(r).includes('OUTSIDE-SECRET'));
    // 整个 projects 目录是链接（指到别处）也照样认：比较的是解开以后的路径
    const home2 = tempDir('aga-cc-home-');
    symlinkSync(join(CLAUDE_HOME, 'projects'), join(home2, 'projects'));
    assert.equal((await claude({ home: home2 })).entries.length, 8);
  });

  it('confined(): inside / missing / the root itself', () => {
    const root = tempDir('aga-root-');
    writeFileSync(join(root, 'f.jsonl'), '');
    assert.ok(tr.confined(join(root, 'f.jsonl'), root));
    assert.equal(tr.confined(join(root, 'nope.jsonl'), root), null);
    assert.equal(tr.confined(root, root), null, 'the root itself is not inside');
  });

  it('case-insensitive compare only on Windows drives (/mnt/<letter>) or on Windows', () => {
    for (const p of ['/mnt/c/Users/x', '/mnt/D', '/mnt/c', '/MNT/c/x']) assert.equal(tr.caseless(p, 'linux'), true, p);
    for (const p of ['/home/x', '/mnt/cc/x', '/mnt', '/mnt/', '/tmp/mnt/c/x', '/mnt/1/x']) assert.equal(tr.caseless(p, 'linux'), false, p);
    assert.equal(tr.caseless('/home/x', 'win32'), true);
    assert.equal(tr.caseless('/home/x', 'darwin'), false);
  });

  it('confined(): a sibling that differs only in case is outside on a case-sensitive disk', { skip: process.platform === 'win32' || process.platform === 'darwin' }, (t) => {
    const base = tempDir('aga-case-');
    if (tr.caseless(base)) return t.skip('temp folder is on a Windows drive');
    mkdirSync(join(base, 'Root'));
    mkdirSync(join(base, 'root'));
    writeFileSync(join(base, 'root', 'x.jsonl'), '');
    writeFileSync(join(base, 'Root', 'y.jsonl'), '');
    assert.equal(tr.confined(join(base, 'root', 'x.jsonl'), join(base, 'Root')), null);
    assert.ok(tr.confined(join(base, 'Root', 'y.jsonl'), join(base, 'Root')));
  });
});

describe('transcript: Codex', () => {
  it('a forked child: skips the replayed parent history and other threads; maps agent messages by author', async () => {
    const r = await codex(C1);
    assert.equal(r.source, 'codex');
    assert.equal(r.missing, undefined);
    assert.deepEqual(r.entries.map((e) => [e.role, e.text ?? e.tool?.detail]), [
      ['user', 'SYNTH child task: count files'],
      ['tool', 'ls src'],
      ['result', 'SYNTH a.ts\nb.ts'],
      ['tool', 'src/a.ts'],
      ['result', 'SYNTH patched'],
      ['assistant', 'SYNTH there are **2** files'],
      ['assistant', 'SYNTH reply to parent'],
    ]);
    assert.deepEqual(r.entries[1].tool, { name: 'exec_command', detail: 'ls src' });
    assert.equal(r.entries[3].tool?.name, 'apply_patch');
    const all = JSON.stringify(r);
    for (const hidden of ['PARENT-HISTORY-NOT-SHOWN', 'PARENT-CMD', 'PARENT-OUT', 'DEVELOPER-NOT-SHOWN', 'ENCRYPTED-NOT-SHOWN', 'OTHER-THREAD-NOT-SHOWN', 'SYNTH-BASE']) assert.ok(!all.includes(hidden), hidden);
  });

  it('start ordinal at the end of the file (own work before it, parent history compacted): nothing is dropped', async () => {
    const r = await codex(C4);
    assert.equal(r.missing, undefined);
    assert.deepEqual(r.entries.map((e) => [e.role, e.text ?? e.tool?.detail]), [
      ['system', 'compacted'],
      ['user', 'SYNTH c4 task'],
      ['tool', 'ls c4'],
      ['result', 'SYNTH c4 out'],
      ['tool', 'c4.txt'],
      ['assistant', 'SYNTH c4 reply'],
    ]);
    // 新开的子 agent：只有自己的 session_meta，序号也等于条数
    const meta = { id: C1, subagent_history_start_ordinal: 3 };
    const lines = [
      JSON.stringify({ ordinal: 0, type: 'session_meta', payload: meta }),
      JSON.stringify({ ordinal: 1, type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'fresh task' }] } }),
      JSON.stringify({ ordinal: 2, type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'fresh reply' }] } }),
    ];
    assert.deepEqual(tr.codexEntries(lines, C1, meta).map((e) => e.text), ['fresh task', 'fresh reply']);
    // 读到的范围里有上级的 session_meta（刚分出来、自己还没做事）：照样按序号跳过上级的历史
    const forked = [lines[0], JSON.stringify({ ordinal: 1, type: 'session_meta', payload: { id: 'parent' } }), lines[1].replace('"ordinal":1', '"ordinal":2')];
    assert.deepEqual(tr.codexEntries(forked, C1, meta), []);
  });

  it('without the session line, records tagged with another thread are still skipped', () => {
    const lines = [
      JSON.stringify({ type: 'event_msg', payload: { type: 'error', thread_id: 'other', message: 'X' } }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'error', thread_id: C1, message: 'mine' } }),
    ];
    assert.deepEqual(tr.codexEntries(lines, C1).map((e) => e.text), ['mine']);
  });

  it('finds the file outside the start day too, and takes the newest page', async () => {
    assert.equal((await codex(C1, { near: Date.parse('2025-01-01T00:00:00Z') })).entries.length, 7);
    assert.equal((await codex(C1, { near: undefined })).entries.length, 7);
    const p = await codex(C3);
    assert.deepEqual(p.entries.map((e) => e.text), ['SYNTH new page']);
    assert.equal(p.truncated, true, 'older pages were not read');
    assert.equal((await codex('01a00000-0000-7000-8000-00000000dead')).missing, 'not-found');
  });

  it('a compressed rollout (.jsonl.zst): read when this Node can decompress zstd, otherwise reported', async (t) => {
    tr.clearTranscriptCache();
    tr.setZstdAvailable(() => false);
    try { assert.equal((await codex(C2)).missing, 'zstd'); } finally { tr.setZstdAvailable(null); }
    if (!zstdNode) return t.skip('zlib.zstdDecompressSync is not in this Node');
    const r = await codex(C2);
    assert.deepEqual(r.entries.map((e) => [e.role, e.text]), [['user', 'SYNTH zst prompt'], ['assistant', 'SYNTH zst reply']]);
    // 边解边丢：只留第一行和结尾一段
    const zfile = join(CODEX_HOME, 'sessions', '2026', '07', '01', `rollout-2026-07-01T11-00-00-${C2}.jsonl.zst`);
    const small = await tr.readZstdLocal(zfile, 200, true);
    assert.equal(small.cut, true);
    assert.equal(JSON.parse(small.head!).type, 'session_meta');
    assert.ok(small.text.length < 200);
    assert.ok(small.text.split('\n').filter(Boolean).every((l) => JSON.parse(l)), 'only whole lines are left');
    // 截断的 .zst：读失败，不留打开的文件
    const bad = join(tempDir('aga-zst-'), 'cut.jsonl.zst');
    const zbytes = readFileSync(zfile);
    writeFileSync(bad, zbytes.subarray(0, zbytes.length - 20));
    await assert.rejects(tr.readZstdLocal(bad, 1000, true));
  });

  it('a decoder error closes the file it was reading (no leaked fd)', { skip: !existsSync('/proc/self/fd') }, async () => {
    const file = join(tempDir('aga-dec-'), 'junk.gz');
    writeFileSync(file, Buffer.from(Array.from({ length: 300 * 1024 }, (_, i) => (i * 7919 + 13) & 0xff)));
    const fds = () => readdirSync('/proc/self/fd').length;
    const settle = () => new Promise((r) => setTimeout(r, 30));
    await assert.rejects(tr.decodeFile(file, zlib.createGunzip(), () => {}));
    await settle();
    const n0 = fds();
    for (let i = 0; i < 20; i++) await assert.rejects(tr.decodeFile(file, zlib.createGunzip(), () => {}));
    await settle();
    assert.ok(fds() <= n0 + 2, `fds ${n0} → ${fds()}`);
    // 好的压缩数据：一块块收到
    const ok = join(tempDir('aga-dec-'), 'ok.gz');
    writeFileSync(ok, zlib.gzipSync('hello\nworld\n'));
    const got: Buffer[] = [];
    await tr.decodeFile(ok, zlib.createGunzip(), (c) => got.push(c));
    assert.equal(Buffer.concat(got).toString(), 'hello\nworld\n');
  });
});

describe('transcript: Antigravity', () => {
  const ag = (o: Partial<Parameters<typeof tr.readTranscript>[0]> = {}) =>
    tr.readTranscript({ source: 'antigravity', home: AG_HOME, cwd: '/x', ref: { conversationId: AG1, file: agUri(AG1) }, ...o });

  it('node details from the subagent\'s own transcript: tokens, tools, result, model', () => {
    const s = tr.readAgChild(AG_HOME, AG1, agUri(AG1));
    assert.ok(typeof s === 'object');
    // 五次模型回复的 input + cache_read + output：13717 + 9908 + 822
    assert.equal(s.tokens, 24447);
    assert.equal(s.toolCount, 5);
    assert.deepEqual(s.tools, [
      { name: 'run_command', detail: 'x' }, { name: 'read_file', detail: 'x' }, { name: 'read_file', detail: 'x' },
      { name: 'run_command', detail: 'x' }, { name: 'send_message', detail: 'x' },
    ]);
    assert.equal(s.result, 'x');
    assert.equal(s.model, 'gemini-4-neon-medium');
    // 最后一条是不再调工具的回复：结束了；用时是第一条到最后一条记录（不是主 agent 里启动它的那一步）
    assert.deepEqual([s.end, s.partial, s.lastAt! - s.firstAt!], ['done', undefined, 19000]);
    assert.equal(tr.readAgChild(AG_HOME, AG1), s, 'without a log_uri (not ended yet): the CLI folder; read once per file version');
    assert.equal(tr.readAgChild(AG_HOME, AG2, agUri(AG2)), 'not-found');
  });

  it('only a log_uri in an Antigravity brain/ folder, for that same conversation, is accepted', () => {
    assert.equal(tr.agLogDir(agUri(AG1), AG1), 'antigravity-cli');
    assert.equal(tr.agLogDir(agUri(AG1, 'antigravity'), AG1), 'antigravity', 'the IDE folder');
    assert.equal(tr.agLogDir(`file:///home/me/.gemini/antigravity-ide/brain/${AG1}/.system_generated/logs/transcript.jsonl`, AG1), 'antigravity-ide');
    assert.equal(tr.agLogDir(`file://wsl.localhost/Ubuntu/home/me/.gemini/antigravity-cli/brain/${AG1}/.system_generated/logs/transcript.jsonl`, AG1), 'antigravity-cli');
    assert.equal(tr.agLogDir(`file:///C:/Users/me/.gemini/antigravity-cli/brain/${AG1.toUpperCase()}/.system_generated/logs/transcript.jsonl`, AG1), 'antigravity-cli');
    assert.equal(tr.agLogDir(undefined, AG1), 'antigravity-cli');
    for (const bad of [
      'file:///etc/passwd',
      agUri(AG2),
      `file:///C:/Users/me/.gemini/other/brain/${AG1}/.system_generated/logs/transcript.jsonl`,
      `file:///C:/Users/me/.gemini/antigravity-cli/brain/${AG1}/../${AG1}/.system_generated/logs/transcript.jsonl`,
      `file:///C:/Users/me/.gemini/antigravity-cli/brain/x/..%2F${AG1}/.system_generated/logs/transcript.jsonl`,
      `file:///C:/Users/me/.gemini/antigravity-cli/brain/${AG1}/.system_generated/logs/transcript_full.jsonl`,
      `https://example.com/.gemini/antigravity-cli/brain/${AG1}/.system_generated/logs/transcript.jsonl`,
      'file:///%E0%A4%A',
    ]) assert.equal(tr.agLogDir(bad, AG1), null, bad);
  });

  it('rejects bad ids, a log_uri elsewhere, and symlinks that leave brain/ or point at another file', async () => {
    for (const id of ['../../etc', 'C078E453-89B0-4C72-8C71-798E938AC7ED', '', 'c078e453-89b0-4c72-8c71-798e938ac7e']) {
      assert.equal((await ag({ ref: { conversationId: id } })).missing, id ? 'bad-id' : 'no-ref', id);
      assert.equal(tr.readAgChild(AG_HOME, id), 'bad-id');
    }
    assert.equal((await ag({ ref: { conversationId: AG1, file: 'file:///etc/passwd' } })).missing, 'outside');
    assert.equal(tr.readAgChild(AG_HOME, AG1, 'file:///C:/Users/me/secret.jsonl'), 'outside');
    const home = tempDir('aga-ag-home-');
    const outside = tempDir('aga-outside-');
    writeFileSync(join(outside, 'secret.jsonl'), `${JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'OUTSIDE-SECRET', input_tokens: 1 })}\n`);
    mkdirSync(join(home, agRel(AG1), '..'), { recursive: true });
    symlinkSync(join(outside, 'secret.jsonl'), join(home, agRel(AG1)));
    const r = await ag({ home });
    assert.equal(r.missing, 'outside');
    assert.ok(!JSON.stringify(r).includes('OUTSIDE-SECRET'));
    assert.equal(tr.readAgChild(home, AG1, agUri(AG1)), 'outside');
    // 链接到 brain 里另一个会话的记录：也不读
    mkdirSync(join(home, agRel(AG2), '..'), { recursive: true });
    cpSync(join(AG_HOME, agRel(AG1)), join(home, 'brain', 'other.jsonl'));
    symlinkSync(join(home, 'brain', 'other.jsonl'), join(home, agRel(AG2)));
    assert.equal(tr.readAgChild(home, AG2, agUri(AG2)), 'outside');
    // 整个会话目录是链接（指到 brain 外面）
    const home2 = tempDir('aga-ag-home-');
    mkdirSync(join(home2, 'brain'));
    symlinkSync(join(AG_HOME, 'brain', AG1), join(home2, 'brain', AG1));
    assert.equal((await ag({ home: home2 })).missing, 'outside');
    // brain 本身是链接：比较的是解开以后的路径，照样读
    const home3 = tempDir('aga-ag-home-');
    symlinkSync(join(AG_HOME, 'brain'), join(home3, 'brain'));
    assert.equal((await ag({ home: home3 })).entries.length, 12);
  });

  it('a standard ~/.gemini layout: a log_uri in the IDE folder is read from that sibling folder', async () => {
    const gemini = join(tempDir('aga-gemini-'), '.gemini');
    cpSync(AG_HOME, join(gemini, 'antigravity'), { recursive: true });
    mkdirSync(join(gemini, 'antigravity-cli'));
    const home = join(gemini, 'antigravity-cli');
    assert.equal(tr.readAgChild(home, AG1, agUri(AG1)), 'not-found', 'the CLI folder has none');
    const s = tr.readAgChild(home, AG1, agUri(AG1, 'antigravity'));
    assert.equal(typeof s === 'object' && s.tokens, 24447);
  });

  it('the full transcript: system, tool calls with their results in order, the final reply; no thinking', async () => {
    const r = await ag();
    assert.equal(r.source, 'antigravity');
    assert.equal(r.missing, undefined);
    assert.equal(r.truncated, false);
    assert.deepEqual(r.entries.map((e) => [e.role, e.tool?.name ?? '', e.text ?? '']), [
      ['system', '', 'x'],
      ['tool', 'run_command', ''], ['result', 'run_command', 'x'],
      ['tool', 'read_file', ''], ['tool', 'read_file', ''], ['result', 'read_file', 'x'], ['result', 'read_file', 'x'],
      ['tool', 'run_command', ''], ['result', 'run_command', 'x'],
      ['tool', 'send_message', ''], ['result', 'send_message', 'x'],
      ['assistant', '', 'x'],
    ]);
    assert.equal(r.entries[0].at, Date.parse('2026-12-08T18:17:01Z'));
    assert.equal((await ag({ limit: 2 })).entries.length, 2);
    assert.equal((await ag({ home: undefined })).missing, 'not-found');
  });

  it('records the synthesized states: user input, failed and canceled tools, thinking dropped', () => {
    const rec = (o: any) => JSON.stringify({ step_index: 0, status: 'DONE', created_at: '2026-12-08T18:17:01Z', ...o });
    const e = tr.antigravityEntries([
      rec({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'do it' }),
      rec({ source: 'MODEL', type: 'PLANNER_RESPONSE', thinking: 'SECRET-THOUGHT', tool_calls: [{ name: 'run_command', args: { CommandLine: 'ls' } }, { name: 'edit_file', args: { Path: 'a.ts', Replacement: 'BODY' } }] }),
      rec({ source: 'MODEL', type: 'GENERIC', status: 'ERROR', error: 'exit 1' }),
      rec({ source: 'MODEL', type: 'GENERIC', status: 'CANCELED' }),
      rec({ source: 'SYSTEM', type: 'CHECKPOINT' }),
      rec({ source: 'SYSTEM', type: 'SYSTEM_MESSAGE' }),
      'not json',
    ]);
    assert.deepEqual(e.map((x) => [x.role, x.tool?.name ?? '', x.tool?.detail ?? '', x.text ?? '', !!x.error]), [
      ['user', '', '', 'do it', false],
      ['tool', 'run_command', 'ls', '', false], ['tool', 'edit_file', 'a.ts', '', false],
      ['result', 'run_command', '', 'exit 1', true], ['result', 'edit_file', '', 'canceled', true],
      ['system', '', '', 'checkpoint', false],
    ]);
    assert.ok(!JSON.stringify(e).includes('SECRET-THOUGHT') && !JSON.stringify(e).includes('BODY'));
  });

  it('WSL / SSH: read through the script under that $HOME/.gemini/<folder>/brain', { skip: !hasBash }, async () => {
    const home = tempDir('aga-env-home-');
    cpSync(AG_HOME, join(home, '.gemini', 'antigravity-cli'), { recursive: true });
    const env = { kind: 'ssh' as const, host: 'box', path: '/home/x' };
    const scripts: string[] = [];
    const run: typeof tr.runEnvScript = async (_e, script) => { scripts.push(script); return bash(script, { HOME: home }); };
    const r = await tr.readTranscript({ source: 'antigravity', env, cwd: '/x', ref: { conversationId: AG1, file: agUri(AG1) } }, run);
    assert.equal(r.missing, undefined);
    assert.deepEqual(r.entries, (await ag()).entries);
    assert.ok(scripts[0].includes(`"$HOME/.gemini"/'antigravity-cli'/'brain'`));
    assert.equal((await tr.readTranscript({ source: 'antigravity', env, cwd: '/x', ref: { conversationId: AG1, file: agUri(AG1, 'antigravity') } }, run)).missing, 'not-found');
    assert.equal((await tr.readTranscript({ source: 'antigravity', env, cwd: '/x', ref: { conversationId: AG1, file: 'file:///etc/passwd' } }, run)).missing, 'outside');
    // 链接到 brain 里别的文件：exact 不认
    const cli = join(home, '.gemini', 'antigravity-cli');
    mkdirSync(join(cli, agRel(AG2), '..'), { recursive: true });
    symlinkSync(join(cli, agRel(AG1)), join(cli, agRel(AG2)));
    assert.equal((await tr.readTranscript({ source: 'antigravity', env, cwd: '/x', ref: { conversationId: AG2 } }, run)).missing, 'outside');
  });
});

describe('transcript: bounds', () => {
  const bigHome = () => {
    const home = tempDir('aga-cc-home-');
    const dir = join(home, 'projects', tr.claudeProjectKey(WIN_CWD), S, 'subagents');
    mkdirSync(dir, { recursive: true });
    return { home, file: join(dir, 'agent-a0000000000000001.jsonl') };
  };

  it('reads only the last 2 MB, keeps the newest entries, clips long text, stays under 256 KB', async () => {
    const { home, file } = bigHome();
    const row = (i: number) => JSON.stringify({ type: 'assistant', timestamp: new Date(AT + i).toISOString(), message: { content: [{ type: 'text', text: `entry-${i} ${'x'.repeat(6000)}` }] } });
    const n = 600;
    writeFileSync(file, `${Array.from({ length: n }, (_, i) => row(i)).join('\n')}\n`);
    const r = await claude({ home });
    assert.equal(r.truncated, true);
    assert.ok(r.entries.length <= 200);
    assert.ok(Buffer.byteLength(JSON.stringify(r)) <= tr.TRANSCRIPT_LIMITS.response, `response ${Buffer.byteLength(JSON.stringify(r))}`);
    assert.match(r.entries.at(-1)!.text!, new RegExp(`^entry-${n - 1} `), 'the newest entry is kept');
    assert.ok(r.entries.every((e) => (e.text ?? '').length <= tr.TRANSCRIPT_LIMITS.text + 1));
    // 条数上限
    const few = await claude({ home, limit: 3 });
    assert.equal(few.entries.length, 3);
    assert.match(few.entries[2].text!, new RegExp(`^entry-${n - 1} `));
  });

  it('the 256 KB bound is in UTF-8 bytes (Chinese text is 3 bytes a character)', async () => {
    const list = Array.from({ length: 300 }, () => ({ role: 'assistant' as const, text: '汉'.repeat(3999) }));
    const b = tr.boundEntries(list, 200);
    assert.equal(b.cut, true);
    const bytes = Buffer.byteLength(JSON.stringify({ source: 'claude', entries: b.entries, truncated: true }));
    assert.ok(bytes <= tr.TRANSCRIPT_LIMITS.response, `response ${bytes} bytes`);
    assert.ok(b.entries.length >= 15 && b.entries.length < 64, `kept ${b.entries.length}`);
    // 读整个文件再整理也一样
    const { home, file } = bigHome();
    const row = (i: number) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: `第${i}条 ${'中文内容'.repeat(1200)}` }] } });
    writeFileSync(file, `${Array.from({ length: 150 }, (_, i) => row(i)).join('\n')}\n`);
    const r = await claude({ home });
    assert.equal(r.truncated, true);
    assert.ok(Buffer.byteLength(JSON.stringify(r)) <= tr.TRANSCRIPT_LIMITS.response, `response ${Buffer.byteLength(JSON.stringify(r))} bytes`);
    assert.match(r.entries.at(-1)!.text!, /^第149条 /);
  });

  it('readTailLocal drops the cut first line; boundEntries keeps order', () => {
    const { file } = bigHome();
    writeFileSync(file, 'aaaa\nbbbb\ncccc\n');
    assert.deepEqual(tr.readTailLocal(file, 7), { text: 'cccc\n', cut: true });
    assert.deepEqual(tr.readTailLocal(file, 100, true), { head: 'aaaa', text: 'aaaa\nbbbb\ncccc\n', cut: false });
    const b = tr.boundEntries([{ role: 'user', text: '1' }, { role: 'user', text: '2' }, { role: 'user', text: '3' }], 2);
    assert.deepEqual(b, { entries: [{ role: 'user', text: '2' }, { role: 'user', text: '3' }], cut: true });
  });

  it('caches by (path, size, mtime): a changed file is read again', async () => {
    const { home, file } = bigHome();
    const line = (s: string) => `${JSON.stringify({ type: 'user', message: { content: s } })}\n`;
    writeFileSync(file, line('first'));
    const a = await claude({ home });
    assert.equal(await claude({ home }), a, 'same object from the cache');
    writeFileSync(file, line('first') + line('second'));
    utimesSync(file, new Date(), new Date(Date.now() + 5000));
    assert.deepEqual((await claude({ home })).entries.map((e) => e.text), ['first', 'second']);
  });
});

describe('transcript: WSL / SSH script', () => {
  it('quotes every path part; only * is left for the shell', () => {
    const s = tr.transcriptScript(["it's/a b/*/agent-x.jsonl"], "/r o'ot", 100);
    assert.ok(s.includes(`readlink -f -- ${q("/r o'ot")}`));
    assert.ok(s.includes(`"$r"/${q("it's")}/${q('a b')}/*/${q('agent-x.jsonl')}`));
    assert.ok(s.includes('tail -c 101'));
    assert.throws(() => tr.transcriptScript(['../x'], '/r', 1));
    assert.throws(() => tr.transcriptScript(['a/./x'], '/r', 1));
    // 数据目录写成 ENV_HOME：变量由那边的 shell 展开
    const e = tr.transcriptScript(['x'], `${tr.ENV_HOME.claude}/projects`, 10);
    assert.ok(e.includes(`readlink -f -- "\${CLAUDE_CONFIG_DIR:-$HOME/.claude}"/'projects'`));
  });

  it('runs: finds the file, confines it, trims the cut first line (paths with quotes and spaces)', { skip: !hasBash }, () => {
    const base = tempDir('aga-script-');
    const root = join(base, "it's a root");
    mkdirSync(join(root, "pro'j x", 'sub'), { recursive: true });
    writeFileSync(join(root, "pro'j x", 'sub', 'agent-1.jsonl'), 'line-one\nline-two\nline-three\n');
    const ok = bash(tr.transcriptScript(["pro'j x/sub/agent-1.jsonl"], root, 1000));
    assert.equal(ok.code, 0);
    assert.deepEqual(tr.parseScriptOutput(ok.out), { text: 'line-one\nline-two\nline-three\n', cut: false });
    const cut = bash(tr.transcriptScript(['*/sub/agent-1.jsonl'], root, 13));
    assert.deepEqual(tr.parseScriptOutput(cut.out), { text: 'line-three\n', cut: true });
    const head = bash(tr.transcriptScript(['*/sub/agent-1.jsonl'], root, 13, { head: true }));
    assert.deepEqual(tr.parseScriptOutput(head.out), { head: 'line-one', text: 'line-three\n', cut: true });
    // 第一个候选不在：用第二个；last：用最后一个
    writeFileSync(join(root, "pro'j x", 'sub', 'agent-2.jsonl'), 'two\n');
    assert.equal(tail(bash(tr.transcriptScript(['nope/a.jsonl', '*/sub/agent-*.jsonl'], root, 100)).out)?.text, 'line-one\nline-two\nline-three\n');
    assert.equal(tail(bash(tr.transcriptScript(['*/sub/agent-*.jsonl'], root, 100, { last: true })).out)?.text, 'two\n');
    // 不在：96；链接到外面：97；数据目录不在：96
    assert.equal(bash(tr.transcriptScript(['*/sub/agent-9.jsonl'], root, 100)).code, tr.SCRIPT_EXIT.missing);
    writeFileSync(join(base, 'outside.jsonl'), 'OUTSIDE\n');
    symlinkSync(join(base, 'outside.jsonl'), join(root, "pro'j x", 'sub', 'agent-3.jsonl'));
    const out = bash(tr.transcriptScript(['*/sub/agent-3.jsonl'], root, 100));
    assert.equal(out.code, tr.SCRIPT_EXIT.outside);
    assert.ok(!out.out.includes('OUTSIDE'));
    assert.equal(bash(tr.transcriptScript(['x'], join(base, 'missing root'), 100)).code, tr.SCRIPT_EXIT.missing);
    assert.equal(tr.scriptMissing(97), 'outside');
    assert.equal(tr.scriptMissing(96), 'not-found');
    assert.equal(tr.scriptMissing(95), 'zstd-remote', 'zstd is missing over there, not in this build');
    assert.equal(tr.scriptMissing(1), 'unreadable');
    assert.equal(tr.parseScriptOutput('garbage'), null);
    // 登录 shell 先打印了别的
    assert.deepEqual(tr.parseScriptOutput('welcome!\n@@AGA-HEAD\nh\n\n@@AGA-TAIL 0\nx\n'), { head: 'h', text: 'x\n', cut: false });
    assert.deepEqual(tr.parseScriptOutput('motd\n@@AGA-TAIL 1\nx\n'), { text: 'x\n', cut: true });
  });

  it('readTranscript through the script with the env data folder ($HOME / CLAUDE_CONFIG_DIR / CODEX_HOME)', { skip: !hasBash }, async () => {
    const home = tempDir('aga-env-home-');
    cpSync(CLAUDE_HOME, join(home, ".cla'ude cfg"), { recursive: true });
    cpSync(CODEX_HOME, join(home, '.codex'), { recursive: true });
    const env = { kind: 'wsl' as const, distro: 'Fake', path: '/home/x' };
    const run = (vars: NodeJS.ProcessEnv): typeof tr.runEnvScript => async (e, script) => {
      assert.equal(e, env);
      return bash(script, { HOME: home, ...vars });
    };
    const viaCfg = run({ CLAUDE_CONFIG_DIR: join(home, ".cla'ude cfg") });
    const a = await tr.readTranscript({ source: 'claude', env, session: S, cwd: WIN_CWD, ref: { agentId: 'a0000000000000001' } }, viaCfg);
    assert.equal(a.missing, undefined);
    assert.deepEqual(a.entries, (await claude()).entries);
    // 不知道 runId 的工作流 agent、目录名对不上（扫 */<会话>）
    const w = await tr.readTranscript({ source: 'claude', env, session: S, cwd: '/somewhere/else', ref: { agentId: 'a0000000000000002' } }, viaCfg);
    assert.deepEqual(w.entries.map((e) => e.text), ['SYNTH workflow step prompt', 'SYNTH workflow step reply']);
    assert.equal((await tr.readTranscript({ source: 'claude', env, session: S, cwd: WIN_CWD, ref: { agentId: 'a0000000000000009' } }, viaCfg)).missing, 'not-found');
    // Codex：$HOME/.codex；分了页的取最新一页
    const c = await tr.readTranscript({ source: 'codex', env, cwd: '/x', ref: { threadId: C1 } }, run({}));
    assert.equal(c.entries.length, 7);
    assert.ok(!JSON.stringify(c).includes('PARENT-HISTORY-NOT-SHOWN'), 'the session line comes along, so the replayed history is skipped');
    assert.deepEqual((await tr.readTranscript({ source: 'codex', env, cwd: '/x', ref: { threadId: C3 } }, run({}))).entries.map((e) => e.text), ['SYNTH new page']);
    // .zst：那边有 zstd 就解开；没有时这边能解就整个传过来，否则报那边没有 zstd
    const z = await tr.readTranscript({ source: 'codex', env, cwd: '/x', ref: { threadId: C2 } }, run({}));
    if (zstdBin || zstdNode) assert.deepEqual(z.entries.map((e) => e.text), ['SYNTH zst prompt', 'SYNTH zst reply']);
    else assert.equal(z.missing, 'zstd-remote');
    // 序号等于条数的子线程：照样都留下
    assert.equal((await tr.readTranscript({ source: 'codex', env, cwd: '/x', ref: { threadId: C4 } }, run({}))).entries.length, 6);
    // 连不上
    const down: typeof tr.runEnvScript = async () => { throw new Error('ssh-connect'); };
    assert.equal((await tr.readTranscript({ source: 'codex', env, cwd: '/x', ref: { threadId: C1 } }, down)).missing, 'env');
  });
});

describe('transcript: zstd over WSL / SSH (clean login shell like wslBash)', () => {
  const zfile = join(CODEX_HOME, 'sessions', '2026', '07', '01', `rollout-2026-07-01T11-00-00-${C2}.jsonl.zst`);
  const env = { kind: 'wsl' as const, distro: 'Fake', path: '/home/x' };
  /** 把 codex-home 放到干净环境的 $HOME/.codex 下 */
  const setup = () => {
    const c = cleanEnv();
    cpSync(CODEX_HOME, join(c.home, '.codex'), { recursive: true });
    return { ...c, runner: (async (_e: unknown, script: string) => c.run(script)) as typeof tr.runEnvScript };
  };
  const read = (runner: typeof tr.runEnvScript) => tr.readTranscript({ source: 'codex', env, cwd: '/x', ref: { threadId: C2 } }, runner);

  it('no zstd over there: exit 95 (zstd-remote), or the whole file as base64 when asked', { skip: !bashBin || SYS_ZSTD }, async () => {
    const { home, run, runner } = setup();
    const root = join(home, '.codex', 'sessions');
    const rel = `*/*/*/rollout-*-${C2}.jsonl*`;
    assert.equal(run(tr.transcriptScript([rel], root, 1000, { head: true })).code, tr.SCRIPT_EXIT.zstd);
    const raw = run(tr.transcriptScript([rel], root, 1000, { head: true, raw: 1 << 20 }));
    assert.equal(raw.code, 0);
    const got = tr.parseScriptOutput(`motd\n${raw.out}`);
    assert.ok(got && 'raw' in got);
    assert.deepEqual(got.raw, readFileSync(zfile), 'the exact compressed bytes');
    // 太大：不传，报 95
    assert.equal(run(tr.transcriptScript([rel], root, 1000, { raw: 10 })).code, tr.SCRIPT_EXIT.zstd);
    // 整个过程：这边解不开时报 zstd-remote；能解时（桌面版）读出来
    tr.setZstdAvailable(() => false);
    try { assert.equal((await read(runner)).missing, 'zstd-remote'); } finally { tr.setZstdAvailable(null); }
    const r = await read(runner);
    if (zstdNode) assert.deepEqual(r.entries.map((e) => e.text), ['SYNTH zst prompt', 'SYNTH zst reply']);
    else assert.equal(r.missing, 'zstd-remote');
  });

  it('zstd only in ~/.local/bin (not on the login PATH) is still found', { skip: !bashBin || !zstdBin }, async () => {
    const { home, runner } = setup();
    mkdirSync(join(home, '.local', 'bin'), { recursive: true });
    symlinkSync(zstdBin, join(home, '.local', 'bin', 'zstd'));
    tr.setZstdAvailable(() => false);
    try {
      const r = await read(runner);
      assert.equal(r.missing, undefined);
      assert.deepEqual(r.entries.map((e) => e.text), ['SYNTH zst prompt', 'SYNTH zst reply']);
    } finally { tr.setZstdAvailable(null); }
  });

  it('the script quotes $HOME places and the raw size', () => {
    const s = tr.transcriptScript(['x.jsonl.zst'], '/r', 100, { raw: 4096.7 });
    assert.ok(s.includes('"$HOME/.local/bin/zstd"'));
    assert.ok(s.includes('-le 4096 ]'));
    assert.ok(s.includes('"$zs" -dcq'));
    assert.ok(!tr.transcriptScript(['x'], '/r', 100).includes('@@AGA-RAW'));
    assert.equal(tr.parseScriptOutput('@@AGA-RAW\nnot base64!\n'), null);
  });
});

describe('transcript: route', () => {
  let handle: Awaited<ReturnType<typeof startServer>>;
  let port = 0;
  before(async () => {
    handle = await startServer({ port: 0, webDir: tempDir('aga-web-') });
    port = Number(new URL(handle.url).port);
  });
  after(() => handle.close());

  const get = (path: string) => new Promise<{ status: number; body: any }>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method: 'GET', path, headers: { host: `localhost:${port}` } }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: data ? JSON.parse(data) : null }));
    });
    req.on('error', reject);
    req.end();
  });

  it('unknown task / message / node: 404', async () => {
    assert.equal((await get('/api/tasks/nope/messages/m1/agent-node?id=n1&view=transcript&limit=200')).status, 404);
    assert.equal((await get('/api/tasks/nope/messages/m1/agent-node?id=..%2F..%2Fstate&view=transcript')).status, 404);
  });
});
