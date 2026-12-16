import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  claudeAuthInfo, claudeAuthProbe, OLD_AGA_VAR, parseProfileVars, parseWindowsVars, PROFILE_VARS_CMD, TOKEN_VAR, usesWindowsClaude, WINDOWS_VARS_CMD,
} from '../server/claudeAuth.ts';
import { readLoginShellEnv } from '../server/platform.ts';
import { tempDir } from './helpers.ts';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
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
    assert.deepEqual(claudeAuthInfo({}, null), { source: 'login' });
    assert.deepEqual(claudeAuthInfo({ [TOKEN_VAR]: TOK2 }, null), { source: 'env-token' });
    assert.deepEqual(claudeAuthInfo({ [TOKEN_VAR]: '' }, null), { source: 'login' }, 'an empty variable counts as not set');
    const info = JSON.stringify(claudeAuthInfo({ [TOKEN_VAR]: TOK2, [OLD_AGA_VAR]: TOK, ANTHROPIC_API_KEY: 'k' }, null));
    assert.ok(!info.includes(TOK) && !info.includes(TOK2) && !info.includes('"k"'));
  });

  it('flags the old AGA variable without using it as a sign-in', () => {
    assert.deepEqual(claudeAuthInfo({ [OLD_AGA_VAR]: TOK }, null), { source: 'login', oldAgaVar: true });
    assert.deepEqual(claudeAuthInfo({ [OLD_AGA_VAR]: TOK, [TOKEN_VAR]: TOK2 }, null), { source: 'env-token', oldAgaVar: true });
  });

  it('reports API variables that would win over the token or the login', () => {
    assert.equal(claudeAuthInfo({ ANTHROPIC_API_KEY: 'k' }, null).overriddenBy, 'ANTHROPIC_API_KEY');
    assert.equal(claudeAuthInfo({ ANTHROPIC_API_KEY: 'k', ANTHROPIC_AUTH_TOKEN: 't' }, null).overriddenBy, 'ANTHROPIC_AUTH_TOKEN');
    assert.equal(claudeAuthInfo({ ANTHROPIC_API_KEY: '' }, null).overriddenBy, undefined, 'empty values do not count');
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
      if (/CLAUDE_CODE_OAUTH_TOKEN|TOKEN_VAR|OLD_AGA_VAR|claudeAuth\.ts/.test(code.replace(/^import \{[^}]*\} from '\.\/claudeAuth\.ts';$/gm, ''))) hits.push(f);
    }
    assert.deepEqual(hits, []);
  });
});

describe('Claude sign-in variables in the login shell profile (Mac, Linux desktop)', () => {
  const sh = process.platform !== 'win32' && existsSync('/bin/sh') && existsSync('/bin/bash');

  it('the shell snippet prints only a fixed flag, never the value', { skip: !sh && 'needs /bin/sh' }, () => {
    const env = { PATH: process.env.PATH, [TOKEN_VAR]: TOK2, [OLD_AGA_VAR]: TOK };
    const r = spawnSync('/bin/bash', ['-c', PROFILE_VARS_CMD], { encoding: 'utf8', env });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, '__AGA_CCVARS__1.1__AGA_CCVARS__');
    assert.ok(!r.stdout.includes(TOK) && !r.stdout.includes(TOK2));
    const none = spawnSync('/bin/bash', ['-c', PROFILE_VARS_CMD], { encoding: 'utf8', env: { PATH: process.env.PATH, [TOKEN_VAR]: '' } });
    assert.equal(none.stdout, '__AGA_CCVARS__.__AGA_CCVARS__', 'empty counts as not set');
    assert.ok(!PROFILE_VARS_CMD.includes('$' + TOKEN_VAR) && !PROFILE_VARS_CMD.includes('${' + TOKEN_VAR + '}'), 'the value is never expanded');
  });

  it('parses only the flags', () => {
    assert.deepEqual(parseProfileVars('junk __AGA_CCVARS__1.__AGA_CCVARS__ more'), { token: true, old: false });
    assert.deepEqual(parseProfileVars('__AGA_CCVARS__.1__AGA_CCVARS__'), { token: false, old: true });
    assert.equal(parseProfileVars('no markers'), null);
    assert.equal(parseProfileVars(`__AGA_CCVARS__${TOK}.1__AGA_CCVARS__`), null, 'anything but 1 or nothing is rejected');
  });

  it('reads the flags from a real login shell together with PATH, without keeping the value', { skip: !sh && 'needs /bin/bash' }, () => {
    const h = join(tempDir('aga-home-'), 'home');
    mkdirSync(h);
    writeFileSync(join(h, '.bash_profile'), `export PATH=/opt/aga-test/bin:$PATH\nexport ${OLD_AGA_VAR}=${TOK}\nexport ${TOKEN_VAR}=${TOK2}\n`);
    const got = readLoginShellEnv('/bin/bash', 8000, { ...withoutTokens(process.env), HOME: h });
    assert.ok(got.path?.startsWith('/opt/aga-test/bin:'), String(got.path));
    assert.deepEqual(got.profile, { token: true, old: true });
    const all = JSON.stringify(got);
    assert.ok(!all.includes(TOK) && !all.includes(TOK2));
    // 配置文件里没有：两个都是 false
    writeFileSync(join(h, '.bash_profile'), 'export PATH=/opt/aga-test/bin:$PATH\n');
    assert.deepEqual(readLoginShellEnv('/bin/bash', 8000, { ...withoutTokens(process.env), HOME: h }).profile, { token: false, old: false });
  });

  it('the old variable set only in the profile still gets the notice', () => {
    assert.deepEqual(claudeAuthInfo({}, { token: false, old: true }), { source: 'login', oldAgaVar: true });
  });

  it('a token set only in the profile is flagged: Claude Code started by AGA can’t see it', () => {
    assert.deepEqual(claudeAuthInfo({}, { token: true, old: false }), { source: 'login', profileOnly: true });
    assert.deepEqual(claudeAuthInfo({ [TOKEN_VAR]: TOK2 }, { token: true, old: false }), { source: 'env-token' }, 'AGA sees it too: nothing to say');
    assert.deepEqual(claudeAuthInfo({}, { token: true, old: true }), { source: 'login', oldAgaVar: true, profileOnly: true });
  });
});

describe('Claude sign-in variables on the Windows side (AGA in WSL with the Windows claude.exe)', () => {
  const EXE = '/mnt/c/Users/me/AppData/Local/Claude-Data/pkg/claude-code/2.1.0/abc/claude.exe';
  const flush = () => new Promise((r) => setTimeout(r, 0));

  it('the cmd.exe line only echoes fixed markers and never expands a variable', () => {
    assert.ok(!WINDOWS_VARS_CMD.includes('%'), 'no %NAME% expansion');
    for (const k of [TOKEN_VAR, OLD_AGA_VAR, 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']) assert.match(WINDOWS_VARS_CMD, new RegExp(`if defined ${k} echo __AGA_V\\d__`));
  });

  it('parses only the markers', () => {
    assert.deepEqual([...parseWindowsVars('__AGA_V0__\r\n__AGA_V3__\r\n')].sort(), ['ANTHROPIC_API_KEY', TOKEN_VAR].sort());
    assert.deepEqual([...parseWindowsVars(`${TOK}\r\nx __AGA_V1__\r\n`)], [], 'other text, even next to a marker, counts for nothing');
  });

  it('decides which side to look at from where Claude Code is', () => {
    assert.equal(usesWindowsClaude('wsl', EXE), true);
    assert.equal(usesWindowsClaude('wsl', null), true, 'AGA in WSL only finds the Windows claude by itself');
    assert.equal(usesWindowsClaude('wsl', '/home/me/.local/bin/claude'), false, 'a Linux claude in WSL uses the WSL environment');
    assert.equal(usesWindowsClaude('windows', 'C:\\x\\claude.exe'), false);
    assert.equal(usesWindowsClaude('linux', null), false);
  });

  it('checks the Windows side in the background, caches it and refreshes on detection', async () => {
    const lines: string[] = [];
    let out = '__AGA_V0__\r\n__AGA_V1__\r\n';
    let changed = 0;
    let t = 1000;
    const probe = claudeAuthProbe({
      platform: 'wsl', env: { ANTHROPIC_API_KEY: 'wsl-only' }, now: () => t, maxAgeMs: 60_000,
      run: async (line) => { lines.push(line); return out; }, onChange: () => { changed++; },
    });
    // 第一次：还没结果，先按 WSL 的环境，后台去看 Windows 那边
    assert.deepEqual(probe.info(EXE), { source: 'login', overriddenBy: 'ANTHROPIC_API_KEY', windowsSide: true });
    await flush();
    assert.deepEqual(lines, [WINDOWS_VARS_CMD]);
    assert.equal(changed, 1);
    assert.deepEqual(probe.info(EXE), { source: 'env-token', oldAgaVar: true, windowsSide: true }, 'the WSL variable does not reach claude.exe');
    // 没过期：不再启动 cmd.exe
    probe.info(EXE); probe.info(EXE);
    await flush();
    assert.equal(lines.length, 1);
    // 检测 agent 时重新看；结果一样就不通知
    probe.refresh(EXE);
    await flush();
    assert.equal(lines.length, 2);
    assert.equal(changed, 1);
    // 过期后下次 info() 再看；用户在 Windows 删了变量
    out = '';
    t += 61_000;
    probe.info(EXE);
    await flush();
    assert.equal(lines.length, 3);
    assert.equal(changed, 2);
    assert.deepEqual(probe.info(EXE), { source: 'login', windowsSide: true });
  });

  it('keeps checking the WSL environment for a Linux claude, and never runs cmd.exe elsewhere', async () => {
    let runs = 0;
    const run = async () => { runs++; return '__AGA_V0__'; };
    const wsl = claudeAuthProbe({ platform: 'wsl', env: { [TOKEN_VAR]: TOK2 }, run });
    assert.deepEqual(wsl.info('/home/me/.local/bin/claude'), { source: 'env-token' });
    wsl.refresh('/home/me/.local/bin/claude');
    const mac = claudeAuthProbe({ platform: 'mac', env: {}, run });
    mac.info(null); mac.refresh(null);
    await flush();
    assert.equal(runs, 0);
  });

  it('never keeps what cmd.exe printed besides the markers', async () => {
    const probe = claudeAuthProbe({ platform: 'wsl', env: {}, run: async () => `${TOK}\r\n__AGA_V0__\r\n${TOK2}\r\n` });
    probe.refresh(EXE);
    await flush();
    const info = JSON.stringify(probe.info(EXE));
    assert.equal(info, JSON.stringify({ source: 'env-token', windowsSide: true }));
    assert.ok(!info.includes(TOK) && !info.includes(TOK2));
  });

  it('a failed check falls back to the WSL environment and is not retried on every call', async () => {
    let runs = 0;
    const probe = claudeAuthProbe({ platform: 'wsl', env: {}, now: () => 5000, run: async () => { runs++; throw new Error('no interop'); } });
    assert.deepEqual(probe.info(EXE), { source: 'login', windowsSide: true });
    await flush(); await flush();
    probe.info(EXE); probe.info(EXE);
    await flush();
    assert.equal(runs, 1);
    probe.refresh(EXE);
    await flush();
    assert.equal(runs, 2, 'detection retries it');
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

  it('restart wording has a VS Code version for the extension, where AGA inherits VS Code’s environment', () => {
    const { zh, en } = DICTS;
    for (const k of ['cctoken.win.4', 'cctoken.unix.3', 'cctoken.stop.win', 'cctoken.stop.unix', 'cctoken.stop.mac', 'cctoken.oldVar'] as const) {
      const v = `${k}.vscode` as keyof typeof en;
      assert.match(en[v], /VS Code/, v);
      assert.match(zh[v], /VS Code/, v);
      assert.match(en[v], /close all of its windows/, v);
      assert.ok(!/quit AGA/i.test(en[v]), v);
    }
    const src = readFileSync(join(import.meta.dirname, '..', 'web', 'src', 'ClaudeTokenGuide.tsx'), 'utf8');
    assert.match(src, /import \{ embed \} from '\.\/embed\.ts'/);
    for (const k of ['cctoken.win.4', 'cctoken.unix.3', 'cctoken.oldVar']) assert.ok(src.includes(`restartKey('${k}')`), k);
  });

  it('per-host texts: WSL scope, Windows steps for claude.exe from WSL, Linux login-shell note, profile-only notice', () => {
    const { zh, en } = DICTS;
    for (const d of [zh, en]) {
      assert.match(d['cctoken.scope.wsl'], /claude\.exe/);
      assert.match(d['cctoken.scope.wsl'], /WSL/);
      assert.match(d['cctoken.scope'], /WSL/);
      assert.match(d['cctoken.linux.note'], /bash -l/);
      assert.match(d['cctoken.linux.note'], /source ~\/\.bash_profile/);
      assert.match(d['cctoken.profileOnly.mac'], /launchctl/);
      assert.match(d['cctoken.profileOnly.linux'], /bash -l/);
    }
    assert.ok(!/or start AGA from a terminal\./.test(en['cctoken.linux.note']), 'a plain terminal does not read the login profile');
    const src = readFileSync(join(import.meta.dirname, '..', 'web', 'src', 'ClaudeTokenGuide.tsx'), 'utf8');
    assert.match(src, /platform === 'wsl' && !!auth\?\.windowsSide/);
    assert.match(src, /'cctoken\.scope\.wsl'/);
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
