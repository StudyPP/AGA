import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { claudeAuthInfo, OLD_AGA_VAR, TOKEN_VAR } from '../server/claudeAuth.ts';
import { noteRunStart, probe, resetProbes, warmupLeft, RUN_WARMUP_MS, PROBE_WAIT_MAX_MS } from '../server/probes.ts';
import { DICTS } from '../web/src/i18n.ts';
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

describe('Claude sign-in variables (presence only)', () => {
  it('says whether CLAUDE_CODE_OAUTH_TOKEN is set, never what it is', () => {
    assert.deepEqual(claudeAuthInfo({}), { source: 'login' });
    assert.deepEqual(claudeAuthInfo({ [TOKEN_VAR]: TOK2 }), { source: 'env-token' });
    assert.deepEqual(claudeAuthInfo({ [TOKEN_VAR]: '' }), { source: 'login' }, 'an empty variable counts as not set');
    const info = JSON.stringify(claudeAuthInfo({ [TOKEN_VAR]: TOK2, [OLD_AGA_VAR]: TOK, ANTHROPIC_API_KEY: 'k' }));
    assert.ok(!info.includes(TOK) && !info.includes(TOK2) && !info.includes('"k"'));
  });

  it('flags the old AGA variable without using it as a sign-in', () => {
    assert.deepEqual(claudeAuthInfo({ [OLD_AGA_VAR]: TOK }), { source: 'login', oldAgaVar: true });
    assert.deepEqual(claudeAuthInfo({ [OLD_AGA_VAR]: TOK, [TOKEN_VAR]: TOK2 }), { source: 'env-token', oldAgaVar: true });
  });

  it('reports API variables that would win over the token or the login', () => {
    assert.equal(claudeAuthInfo({ ANTHROPIC_API_KEY: 'k' }).overriddenBy, 'ANTHROPIC_API_KEY');
    assert.equal(claudeAuthInfo({ ANTHROPIC_API_KEY: 'k', ANTHROPIC_AUTH_TOKEN: 't' }).overriddenBy, 'ANTHROPIC_AUTH_TOKEN');
    assert.equal(claudeAuthInfo({ ANTHROPIC_API_KEY: '' }).overriddenBy, undefined, 'empty values do not count');
  });

  it('leaves the old AGA variable in its own environment untouched at start (it no longer takes it out to pass on)', () => {
    const r = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e',
      "await import('./server/claudeAuth.ts'); await import('./server/engines.ts'); process.stdout.write(JSON.stringify([process.env.AGA_CLAUDE_CODE_OAUTH_TOKEN === undefined, process.env.CLAUDE_CODE_OAUTH_TOKEN === undefined]));"],
    { cwd: join(import.meta.dirname, '..'), encoding: 'utf8', env: { ...withoutTokens(process.env), [OLD_AGA_VAR]: TOK }, timeout: 60_000 });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), '[false,true]', 'the old variable is still there and CLAUDE_CODE_OAUTH_TOKEN was not set');
    assert.ok(!r.stdout.includes(TOK) && !r.stderr.includes(TOK));
  });

  it('no server code reads or sets the token variables any more, apart from the presence check', () => {
    const dir = join(import.meta.dirname, '..', 'server');
    const hits: string[] = [];
    for (const f of readdirSync(dir)) {
      if (!f.endsWith('.ts') || f === 'claudeAuth.ts') continue;
      // 去掉注释和给人看的句子（终端里的说明），剩下的代码里不该再提这两个变量
      const code = readFileSync(join(dir, f), 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '').replace(/'[^'\n]* [^'\n]*'/g, "''");
      if (/CLAUDE_CODE_OAUTH_TOKEN|TOKEN_VAR|OLD_AGA_VAR|claudeAuth\.ts/.test(code.replace(/import \{ claudeAuthInfo \} from '\.\/claudeAuth\.ts';/, ''))) hits.push(f);
    }
    assert.deepEqual(hits, []);
  });
});

/** 去掉真实环境里可能有的令牌变量，测试不受开发者自己的设置影响 */
function withoutTokens(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = { ...env };
  for (const k of Object.keys(out)) if (/^(AGA_)?CLAUDE_CODE_OAUTH_TOKEN$/i.test(k)) delete out[k];
  return out;
}

describe('long-lived token texts', () => {
  const { zh, en } = DICTS;
  it('the guide, its warnings and the migration notice exist in both languages', () => {
    for (const k of ['cctoken.intro', 'cctoken.step1', 'cctoken.warn.power', 'cctoken.warn.global', 'cctoken.oldVar', 'cctoken.oldVarDone', 'cctoken.scope', 'cctoken.stop.win', 'cctoken.stop.unix', 'cctoken.stop.mac', 'cctoken.stop.note'] as const) {
      assert.ok(zh[k]?.trim(), `zh ${k}`);
      assert.ok(en[k]?.trim(), `en ${k}`);
    }
    for (const d of [zh, en]) {
      // 引导让用户自己设 CLAUDE_CODE_OAUTH_TOKEN；旧变量的提示说怎么换过去
      assert.match(d['cctoken.intro'], /CLAUDE_CODE_OAUTH_TOKEN/);
      assert.match(d['cctoken.step1'], /claude setup-token/);
      assert.match(d['cctoken.warn.global'], /CLAUDE_CODE_OAUTH_TOKEN/);
      assert.match(d['cctoken.warn.global'], /VS Code/);
      assert.match(d['cctoken.oldVar'], /AGA_CLAUDE_CODE_OAUTH_TOKEN/);
      assert.match(d['cctoken.oldVar'], /(?<!AGA_)CLAUDE_CODE_OAUTH_TOKEN/);
      assert.match(d['cctoken.oldVarDone'], /AGA_CLAUDE_CODE_OAUTH_TOKEN/);
    }
    // 不再教用户设 AGA 自己的变量
    for (const [k, v] of [...Object.entries(zh), ...Object.entries(en)]) {
      if (k.startsWith('cctoken.') && !k.startsWith('cctoken.oldVar')) assert.ok(!v.includes('AGA_CLAUDE_CODE_OAUTH_TOKEN'), k);
    }
  });

  it('the guide shows the new variable and the old-variable notice', () => {
    const src = readFileSync(join(import.meta.dirname, '..', 'web', 'src', 'ClaudeTokenGuide.tsx'), 'utf8');
    assert.match(src, /'CLAUDE_CODE_OAUTH_TOKEN'/);
    assert.match(src, /cctoken\.oldVar/);
    assert.ok(!/['`]AGA_CLAUDE_CODE_OAUTH_TOKEN/.test(src), 'no longer tells the user to set the AGA variable');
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
