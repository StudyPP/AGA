import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { AGA_TOKEN_VAR, claudeAuth, claudeEnv, cleanToken, localTarget, parseRegValue, publicAuth, resolveClaudeAuth, setRegistryReader, setStartupToken, TOKEN_VAR } from '../server/claudeAuth.ts';
import { noteRunStart, probe, resetProbes, warmupLeft, RUN_WARMUP_MS, PROBE_WAIT_MAX_MS } from '../server/probes.ts';
import { parseShellVars, platform } from '../server/platform.ts';
import { ADAPTERS } from '../server/engines.ts';
import { LOGGED_OUT_RE } from '../shared/agents.ts';

// 假的令牌（格式像，不是真的）
const TOK = 'sk-ant-oat01-FAKEfakeFAKEfake0123456789abcdefABCDEF_-xyz';
const TOK2 = 'sk-ant-oat01-OTHERotherOTHERother0123456789';

describe('logged-out detection', () => {
  // Claude Code 等引擎的真实报错
  const yes = [
    'Failed to authenticate: OAuth session expired and could not be refreshed',
    'Failed to authenticate. API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"OAuth token has expired. Please obtain a new token or refresh your existing token."}}',
    'OAuth token revoked · Please run /login',
    'Invalid API key · Please run /login',
    'Invalid bearer token',
    'Not logged in · Please run /login',
    'Your login has expired. Please log in again.',
    'Your login has reached its time limit. Please run /login.',
    'Authentication required',
    'unexpected status 401 Unauthorized',
  ];
  const no = ['exit 1', 'The command reached its time limit', 'Build step reached its time limit', 'Rate limit reached for requests', "You've hit your usage limit · resets 5pm", 'Overloaded', 'Request timed out', 'denied'];
  it('recognises expired / refused logins', () => { for (const s of yes) assert.ok(LOGGED_OUT_RE.test(s), s); });
  it('does not flag other errors', () => { for (const s of no) assert.ok(!LOGGED_OUT_RE.test(s), s); });

  it('an Antigravity failure is judged by its error, not the answer text', () => {
    const fail = (r: object) => ADAPTERS.ag.parse({ event: 'result', result: { status: 'ERROR', ...r } }).find((e) => e.kind === 'done') as { loggedOut?: boolean };
    assert.equal(fail({ error: 'tool failed', response: 'I fixed the Invalid API key error in app.ts; unauthorized calls now return 401.' }).loggedOut, false);
    assert.equal(fail({ error: 'Not logged in' }).loggedOut, true);
  });

  it('a Claude result with a refresh failure ends as logged out', () => {
    const ev = { type: 'result', subtype: 'success', is_error: true, result: 'Failed to authenticate: OAuth session expired and could not be refreshed' };
    const done = ADAPTERS.cc.parse(ev).find((e) => e.kind === 'done');
    assert.deepEqual(done, { kind: 'done', ok: false, error: ev.result, loggedOut: true });
  });
});

describe('Claude Code token passthrough', () => {
  afterEach(() => setRegistryReader(null));

  it('prefers the AGA variable, then the registry, then the login shell, then CLAUDE_CODE_OAUTH_TOKEN', () => {
    assert.deepEqual(resolveClaudeAuth({ env: {} }), { source: 'login' });
    assert.deepEqual(resolveClaudeAuth({ env: { [TOKEN_VAR]: TOK2 } }), { source: 'env-token', token: TOK2 });
    assert.deepEqual(resolveClaudeAuth({ env: { [TOKEN_VAR]: TOK2 }, registry: TOK }), { source: 'aga-token', token: TOK });
    assert.deepEqual(resolveClaudeAuth({ env: {}, startup: TOK, registry: TOK2 }), { source: 'aga-token', token: TOK });
    // AGA 的变量只看启动时拿出来的值，不看 Claude Code 会拿到的环境
    assert.deepEqual(resolveClaudeAuth({ env: { [AGA_TOKEN_VAR]: TOK } }), { source: 'login' });
    assert.deepEqual(resolveClaudeAuth({ env: {}, shell: { [AGA_TOKEN_VAR]: TOK } }), { source: 'aga-token', token: TOK });
    assert.deepEqual(resolveClaudeAuth({ env: {}, shell: { [TOKEN_VAR]: TOK2 } }), { source: 'env-token', token: TOK2 });
  });

  it('on Windows the registry wins over the value AGA started with, including when the variable was deleted', () => {
    const win = { registryWins: true } as const;
    assert.deepEqual(resolveClaudeAuth({ env: {}, startup: TOK, registry: null, ...win }), { source: 'login' });
    assert.deepEqual(resolveClaudeAuth({ env: {}, startup: TOK, registry: TOK2, ...win }), { source: 'aga-token', token: TOK2 });
    // 读不出注册表：退回启动时的值
    assert.deepEqual(resolveClaudeAuth({ env: {}, startup: TOK, registry: undefined, ...win }), { source: 'aga-token', token: TOK });
  });

  it('removes the AGA variable from its own environment at start, so other child processes never get it', () => {
    const r = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e',
      "await import('./server/claudeAuth.ts'); process.stdout.write(JSON.stringify(Object.keys(process.env).filter((k) => /^AGA_CLAUDE_CODE_OAUTH_TOKEN$/i.test(k))));"],
    { cwd: join(import.meta.dirname, '..'), encoding: 'utf8', env: { ...process.env, [AGA_TOKEN_VAR]: TOK }, timeout: 60_000 });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), '[]');
    assert.ok(!r.stdout.includes(TOK) && !r.stderr.includes(TOK));
  });

  it('reports API variables that would win over the token, without removing them', () => {
    assert.equal(resolveClaudeAuth({ env: { ANTHROPIC_API_KEY: 'k' }, registry: TOK }).overriddenBy, 'ANTHROPIC_API_KEY');
    assert.equal(resolveClaudeAuth({ env: { ANTHROPIC_API_KEY: 'k', ANTHROPIC_AUTH_TOKEN: 't' } }).overriddenBy, 'ANTHROPIC_AUTH_TOKEN');
    assert.equal(resolveClaudeAuth({ env: { ANTHROPIC_API_KEY: '  ' } }).overriddenBy, undefined, 'empty values do not count');
    const env = claudeEnv({ ANTHROPIC_API_KEY: 'k' }, resolveClaudeAuth({ env: {}, registry: TOK }));
    assert.equal(env.ANTHROPIC_API_KEY, 'k');
  });

  it('ignores values that do not look like a token', () => {
    assert.equal(cleanToken(''), undefined);
    assert.equal(cleanToken('short'), undefined);
    assert.equal(cleanToken(`${TOK}\nmore`), undefined);
    assert.equal(cleanToken(` "${TOK}" `), TOK, 'surrounding quotes and spaces are trimmed');
    assert.deepEqual(resolveClaudeAuth({ env: {}, startup: 'not a token' }), { source: 'login' });
  });

  it('never puts the token in what goes to the web', () => {
    const a = resolveClaudeAuth({ env: { ANTHROPIC_API_KEY: 'k' }, registry: TOK });
    const pub = JSON.stringify(publicAuth(a));
    assert.ok(!pub.includes(TOK));
    assert.deepEqual(publicAuth(a), { source: 'aga-token', overriddenBy: 'ANTHROPIC_API_KEY' });
  });

  it('maps the AGA variable to CLAUDE_CODE_OAUTH_TOKEN and drops the AGA variable', () => {
    const auth = resolveClaudeAuth({ env: {}, startup: TOK });
    const env = claudeEnv({ [AGA_TOKEN_VAR]: TOK, PATH: '/bin' }, auth);
    assert.equal(env[TOKEN_VAR], TOK);
    assert.equal(env[AGA_TOKEN_VAR], undefined);
    assert.equal(env.PATH, '/bin');
    assert.equal(env.WSLENV, undefined);
    // 没有令牌：只去掉 AGA 的变量，其他不动
    const plain = claudeEnv({ [AGA_TOKEN_VAR]: 'x', [TOKEN_VAR]: 'keep-as-is' }, { source: 'login' });
    assert.equal(plain[AGA_TOKEN_VAR], undefined);
    assert.equal(plain[TOKEN_VAR], 'keep-as-is');
  });

  it('lists the token in WSLENV with the right direction when crossing WSL', () => {
    const auth = resolveClaudeAuth({ env: {}, registry: TOK });
    assert.equal(claudeEnv({ WSLENV: 'FOO/u' }, auth, 'win-from-wsl').WSLENV, 'FOO/u:CLAUDE_CODE_OAUTH_TOKEN/w');
    assert.equal(claudeEnv({}, auth, 'wsl-from-win').WSLENV, 'CLAUDE_CODE_OAUTH_TOKEN/u');
    assert.equal(claudeEnv({}, auth, 'wsl-from-wsl').WSLENV, 'CLAUDE_CODE_OAUTH_TOKEN');
    // 用户自己的 WSLENV 里列着 AGA 的变量：去掉，不把它带过去
    assert.equal(claudeEnv({ WSLENV: 'AGA_CLAUDE_CODE_OAUTH_TOKEN/u:BAR' }, { source: 'login' }, 'wsl-from-win').WSLENV, 'BAR');
    assert.equal(localTarget('/mnt/c/Users/me/AppData/Local/x/claude.exe', 'wsl'), 'win-from-wsl');
    assert.equal(localTarget('/home/me/.local/bin/claude', 'wsl'), 'local');
    assert.equal(localTarget('C:\\x\\claude.exe', 'windows'), 'local');
  });

  it('reads the user variable from reg query output', () => {
    const out = `\r\nHKEY_CURRENT_USER\\Environment\r\n    ${AGA_TOKEN_VAR}    REG_SZ    ${TOK}\r\n\r\n`;
    assert.equal(parseRegValue(out, AGA_TOKEN_VAR), TOK);
    assert.equal(parseRegValue(out.replace('REG_SZ', 'REG_EXPAND_SZ'), AGA_TOKEN_VAR), TOK);
    assert.equal(parseRegValue('ERROR: The system was unable to find the specified registry key or value.', AGA_TOKEN_VAR), null);
  });

  it('uses the registry reader on Windows / WSL and caches it', { skip: platform !== 'windows' && platform !== 'wsl' }, async () => {
    setStartupToken(undefined);
    let calls = 0;
    setRegistryReader(async () => { calls++; return TOK; });
    const a = await claudeAuth(true);
    assert.equal(a.source, process.env.ANTHROPIC_AUTH_TOKEN || process.env.ANTHROPIC_API_KEY ? a.source : 'aga-token');
    assert.equal(a.token, TOK);
    await claudeAuth();
    assert.equal(calls, 1, 'cached');
    setRegistryReader(async () => { throw new Error(`secret ${TOK}`); });
    const b = await claudeAuth(true);
    assert.notEqual(b.source, 'aga-token');
  });

  it('reads the variables printed by the login shell', () => {
    const out = `__AGA_PATH__/usr/bin__AGA_PATH__\n__AGA_V_AGA_CLAUDE_CODE_OAUTH_TOKEN__${TOK}__AGA_V_AGA_CLAUDE_CODE_OAUTH_TOKEN__\n__AGA_V_CLAUDE_CODE_OAUTH_TOKEN____AGA_V_CLAUDE_CODE_OAUTH_TOKEN__`;
    assert.deepEqual(parseShellVars(out), { [AGA_TOKEN_VAR]: TOK });
  });
});

describe('probe queue', () => {
  afterEach(() => resetProbes());

  it('runs one check process per agent at a time, waiting for the process to exit', async () => {
    const log: string[] = [];
    let exit1!: () => void;
    const first = probe('cc', 'limits', async (hold) => {
      log.push('start1');
      hold(new Promise<void>((r) => { exit1 = () => { log.push('exit1'); r(); }; }));
      return 1;
    });
    const second = probe('cc', 'models', async () => { log.push('start2'); return 2; });
    assert.equal(await first, 1);
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(log, ['start1'], 'the second waits until the first process has exited');
    exit1();
    assert.equal(await second, 2);
    assert.deepEqual(log, ['start1', 'exit1', 'start2']);
  });

  it('shares one process between callers asking for the same check', async () => {
    let n = 0;
    const f = async () => { n++; await new Promise((r) => setTimeout(r, 10)); return n; };
    const [a, b] = await Promise.all([probe('cc', 'limits', f), probe('cc', 'limits', f)]);
    assert.equal(n, 1);
    assert.equal(a, b);
    await probe('cc', 'limits', f);
    assert.equal(n, 2, 'a later call starts a new one');
  });

  it('a failed check does not block the next', async () => {
    await assert.rejects(probe('cc', 'x', async () => { throw new Error('boom'); }));
    assert.equal(await probe('cc', 'y', async () => 'ok'), 'ok');
  });

  it('waits until a Claude Code run that just started is past its first seconds, within a bound', async () => {
    let t = 1_000_000;
    const slept: number[] = [];
    const d = { now: () => t, sleep: async (ms: number) => { slept.push(ms); t += ms; } };
    noteRunStart('cc', t - 5000);
    assert.equal(warmupLeft('cc', t), RUN_WARMUP_MS - 5000);
    await probe('cc', 'limits', async () => 'ok', d);
    assert.deepEqual(slept, [RUN_WARMUP_MS - 5000]);
    // 一直有新运行启动：最多等 PROBE_WAIT_MAX_MS
    slept.length = 0;
    const busy = { now: () => t, sleep: async (ms: number) => { t += ms; slept.push(ms); noteRunStart('cc', t); } };
    noteRunStart('cc', t);
    await probe('cc', 'limits', async () => 'ok', busy);
    assert.equal(slept.reduce((x, y) => x + y, 0), PROBE_WAIT_MAX_MS);
    // 别的 agent 不等
    slept.length = 0;
    noteRunStart('cx', t);
    await probe('cx', 'limits', async () => 'ok', d);
    assert.deepEqual(slept, []);
  });
});
