// 用户自己添加的 ACP agent 在界面里：文案齐全（zh / en）、授权卡片的各种类、表单的纯逻辑（参数、环境变量、测试结果）、
// 登记后名字和颜色到处都认得、向导不丢用户 agent、环境变量的值从不预填，以及几处接线（源码级检查）
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, describe, it } from 'node:test';
import { AGENT_NAMES, AGENT_SHORT, CATALOG, entryOf, isUserAgentId, reportsLimits, setUserAgents, userAgentOf, userColorOf } from '../shared/agents.ts';
import { APPROVAL_KINDS, type CustomAgent } from '../shared/types.ts';
import { splitArgs as serverSplitArgs } from '../server/engines.ts';
import * as AC from '../web/src/strings/acp.ts';
import { DICTS, makeT } from '../web/src/i18n.ts';
import {
  approvalTitleKey, commandLine, envIssues, envPayload, envRowsOf, healthDetailText, joinArgs, newEnvRow, probeErrText, splitArgs, testLines, customErrText,
} from '../web/src/acpForm.ts';
import { agentsPatch } from '../web/src/onboardingFlow.ts';
import { settingsEntries } from '../web/src/settingsIndex.ts';
import type { AcpTestResult } from '../web/src/api.ts';

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const src = (p: string) => readFileSync(join(root, p), 'utf8');
const en = makeT('en');
const zh = makeT('zh');
const has = (k: string) => (DICTS.zh as Record<string, string>)[k] !== undefined && (DICTS.en as Record<string, string>)[k] !== undefined;

const agent = (x: Partial<CustomAgent> = {}): CustomAgent => ({ id: 'u-abc123', name: 'Goose', command: 'goose', args: ['acp'], at: 1, ...x });

describe('acp strings', () => {
  it('zh and en have the same keys and placeholders', () => {
    assert.deepEqual(Object.keys(AC.en).sort(), Object.keys(AC.zh).sort());
    const ph = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join();
    for (const k of Object.keys(AC.zh) as (keyof typeof AC.zh)[]) assert.equal(ph(AC.en[k]), ph(AC.zh[k]), k);
  });
  it('are merged into the main dictionary', () => {
    assert.equal(en('acp.add'), 'Other ACP agent…');
    assert.equal(zh('acp.add'), '其他 ACP agent…');
  });
  it('every approval kind has a title, in both languages, and the step label exists', () => {
    for (const kind of APPROVAL_KINDS) {
      for (const scope of [undefined, 'step'] as const) {
        const k = approvalTitleKey({ kind, scope });
        assert.ok(has(k), `${kind}/${scope} → ${k}`);
        assert.match(en(k, { agent: 'Goose' }), /Goose/);
      }
    }
    // Codex 的 edit 是项目以外的文件；ACP 的 edit 可能是任何文件
    assert.equal(approvalTitleKey({ kind: 'edit' }), 'approval.edit');
    assert.equal(approvalTitleKey({ kind: 'edit', scope: 'step' }), 'approval.editAcp');
    // 不认识的种类当作 other
    assert.equal(approvalTitleKey({ kind: 'teleport' as never }), 'approval.other');
    assert.ok(has('approval.acceptStep') && has('approval.acceptedStep'));
  });
  it('every run error and warning the ACP server side produces has text', () => {
    for (const c of ['ssh-custom', 'acp-init-timeout', 'acp-timeout', 'acp-protocol', 'acp-no-session', 'cancelled']) assert.ok(has(`err.${c}`), c);
    for (const w of ['acp-fallback', 'acp-session-new', 'acp-config:model', 'acp-config:thought_level', 'acp-config:mode',
      'acp-stop:max_tokens', 'acp-stop:max_turn_requests', 'acp-stop:refusal', 'acp-image-skipped', 'acp-line-too-long']) assert.ok(has(`warn.${w}`), w);
    // 测试连接、接口的错误码
    for (const c of ['not-found', 'exited', 'not-acp', 'timeout', 'acp-protocol', 'session-failed', 'acp-error']) assert.ok(has(`acp.err.${c}`), c);
    for (const c of ['bad-request', 'bad-name', 'bad-command', 'bad-args', 'bad-env', 'bad-notes', 'too-many-agents', 'not-found', 'no-such-method', 'no-terminal-login', 'forbidden']) {
      assert.ok(has(`acp.e.${c}`), c);
    }
    // bad-name 有自己的说法（不是文件名的那句）
    assert.match(customErrText(en, 'bad-name'), /40/);
    assert.equal(customErrText(en, 'agent-busy'), en('err.agent-busy'));
  });
});

describe('user agent registry', () => {
  after(() => setUserAgents([]));
  it('names, short names and colours work everywhere entryOf / AGENT_NAMES are used', () => {
    setUserAgents([agent(), agent({ id: 'u-zzz999', name: 'kimi code', color: '#0ea5e9' }), agent({ id: 'u-old000', name: 'Old', removed: true, command: '', args: [] })]);
    assert.equal(AGENT_NAMES['u-abc123'], 'Goose');
    assert.equal(AGENT_SHORT['u-abc123'], 'GO');
    assert.equal(AGENT_SHORT['u-zzz999'], 'KC');
    assert.equal(entryOf('u-zzz999')?.color, '#0ea5e9');
    assert.equal(entryOf('u-abc123')?.color, userColorOf('u-abc123'));
    // 删掉的照样有名字（旧消息）
    assert.equal(AGENT_NAMES['u-old000'], 'Old');
    assert.equal(userAgentOf('u-old000')?.removed, true);
    // 不报告额度；不是支持列表里的
    assert.equal(reportsLimits('u-abc123'), false);
    assert.ok(isUserAgentId('u-abc123'));
    assert.ok(!CATALOG.some((e) => e.id === 'u-abc123'));
    // 换一份名单：旧的登记清掉
    setUserAgents([agent({ name: 'Goose 2' })]);
    assert.equal(AGENT_NAMES['u-abc123'], 'Goose 2');
    assert.equal(AGENT_NAMES['u-zzz999'], undefined);
  });
  it('the web registers user agents before every state update', () => {
    const api = src('web/src/api.ts');
    assert.match(api, /setUserAgents\(ev\.state\.settings\.customAgents\);\s*setState\(ev\.state\)/);
  });
});

describe('custom agent form', () => {
  it('arguments round-trip through the input box the same way the server splits them', () => {
    const cases: string[][] = [['acp'], ['--acp=true'], ['exec', '--output-format', 'acp-daemon'], ['--name', 'two words'], ['it\'s'], ['say "hi"'], ['both \' and "'], ['']];
    for (const args of cases) {
      const s = joinArgs(args);
      assert.deepEqual(splitArgs(s), args, s);
      assert.deepEqual(serverSplitArgs(s), args, s);
    }
    assert.equal(commandLine('goose', ['acp']), 'goose acp');
    assert.equal(commandLine('C:\\Program Files\\x.exe', []), '"C:\\Program Files\\x.exe"');
  });
  it('stored env values are never pre-filled and are only resent by name', () => {
    const rows = envRowsOf(agent({ env: [{ name: 'API_KEY', set: true }, { name: 'OTHER', set: true }] }));
    assert.ok(rows.every((r) => r.stored && r.value === '' && !r.replace));
    // 一个保持、一个替换、一个新加、一个空的新行；删掉的行不在表里 → 服务端删掉它
    const fresh = { ...newEnvRow(), name: 'NEW_ONE', value: 'v1' };
    const out = envPayload([rows[0], { ...rows[1], replace: true, value: 'secret2' }, fresh, newEnvRow()]);
    assert.deepEqual(out, [{ name: 'API_KEY' }, { name: 'OTHER', value: 'secret2' }, { name: 'NEW_ONE', value: 'v1' }]);
    // 点了“替换”又没填：还是留着原来的
    assert.deepEqual(envPayload([{ ...rows[0], replace: true, value: '' }]), [{ name: 'API_KEY' }]);
  });
  it('flags bad, reserved, duplicate and empty env rows, and warns about risky names', () => {
    const r = (name: string, value = 'x') => ({ ...newEnvRow(), name, value });
    const rows = [r('1BAD'), r('WSLENV'), r('A_KEY'), r('A_KEY'), r('EMPTY', ''), r('PATH'), r('LD_PRELOAD'), r('FINE'), newEnvRow()];
    const issues = envIssues(en, rows);
    const of = (i: number) => issues.find((x) => x.key === rows[i].key);
    assert.equal(of(0)?.level, 'error');
    assert.match(of(1)!.text, /WSLENV/);
    assert.equal(of(2), undefined);
    assert.match(of(3)!.text, /twice/);
    assert.match(of(4)!.text, /no value/);
    assert.equal(of(5)?.level, 'warn');
    assert.equal(of(6)?.level, 'warn');
    assert.equal(of(7), undefined);
    assert.equal(of(8), undefined);
  });
  it('describes test results in one line each', () => {
    const base: AcpTestResult = { ok: true, auth: 'ok', authMethods: [], models: { labels: [], count: 0 } };
    const ok = testLines(en, { ...base, agent: { name: 'goose', title: 'Goose', version: '1.12.0' }, protocolVersion: 1, caps: { resume: false, load: true, image: true, systemPrompt: false },
      models: { labels: ['Sonnet 4.6', 'GPT-5.2', 'Kimi', 'Other'], count: 12 } }, 'x');
    assert.equal(ok.ok, true);
    assert.equal(ok.head, 'Connected: Goose 1.12.0 · ACP v1');
    assert.deepEqual(ok.lines, ['Sign-in: Signed in', 'Models: Sonnet 4.6, GPT-5.2, Kimi… (12)', 'Can resume sessions · Accepts images']);
    const auth = testLines(en, { ...base, ok: false, auth: 'required', protocolVersion: 1, error: 'session-failed', detail: 'login please' }, 'Kiro');
    assert.equal(auth.ok, false);
    assert.equal(auth.head, 'Connected: Kiro · ACP v1');
    assert.equal(auth.lines[0], 'Sign-in: Needed');
    // 要登录：没读到模型，不说“用它自己的默认”
    assert.ok(!auth.lines.some((l) => l.startsWith('Models')));
    // 开不了会话：标题就说失败，不说“已连接”；最后一行只写原因
    const sess = testLines(en, { ...base, ok: false, auth: 'unknown', protocolVersion: 1, error: 'session-failed', detail: 'bad config' }, 'Goose');
    assert.equal(sess.ok, false);
    assert.equal(sess.head, 'Started Goose · ACP v1, but it couldn’t open a session');
    assert.ok(!sess.lines.some((l) => l.startsWith('Models')));
    assert.equal(sess.lines.at(-1), 'bad config');
    const def = testLines(en, { ...base, protocolVersion: 1 }, 'Goose');
    assert.ok(def.lines.includes('Models: uses its own default'));
    const missing = testLines(en, { ...base, ok: false, auth: 'unknown', error: 'not-found' }, 'x');
    assert.equal(missing.head, 'Command not found. Check the name or use a full path');
    assert.equal(probeErrText(en, 'exited', 'line1\nboom'), 'The program exited right away: boom');
    assert.equal(probeErrText(zh, 'exited'), '程序启动后马上退出了');
    assert.equal(healthDetailText(en, 'timeout'), en('acp.err.timeout'));
    assert.equal(healthDetailText(en, 'exited: bad flag'), 'The program exited right away: bad flag');
    assert.equal(healthDetailText(en, 'something else'), 'something else');
  });
});

describe('onboarding keeps user agents', () => {
  it('agentsPatch leaves user ids at the end of the list', () => {
    const CAT = CATALOG.map((e) => e.id);
    const r = agentsPatch(CAT, ['cc', 'cx'], ['cc'], ['cc', 'u-abc123', 'ag'], ['u-abc123']);
    assert.deepEqual(r.agents, ['cc', 'cx', 'ag', 'u-abc123']);
    assert.deepEqual(r.disabledAgents, ['cx', 'u-abc123']);
  });
  it('the wizard test button keeps them too', () => {
    assert.match(src('web/src/Onboarding.tsx'), /\.\.\.added\.filter\(isUserAgentId\)/);
  });
});

describe('wiring', () => {
  const dialog = src('web/src/CustomAgentDialog.tsx');
  const settings = src('web/src/SettingsAgents.tsx');
  const api = src('web/src/api.ts');
  it('the dialog shows stored env values only as “Set” and types new ones as passwords', () => {
    assert.match(dialog, /envRowsOf\(edit\)/);
    assert.match(dialog, /type="password"/);
    assert.match(dialog, /acp\.f\.envSet/);
    // 不从任何地方读回值
    assert.doesNotMatch(dialog, /env\?\.\w+\.value|\.env\.map\(\(e\) => e\.value/);
  });
  it('custom-agent calls use the token-guarded wrapper', () => {
    const block = api.slice(api.indexOf('export const acpApi'), api.indexOf('};', api.indexOf('export const acpApi')));
    assert.ok(block.length > 100);
    assert.doesNotMatch(block, /\bcall</);
    for (const p of ["'/api/custom-agents'", '/api/custom-agents/${id}', "'/api/custom-agents/test'", '/authenticate']) assert.ok(block.includes(p), p);
  });
  it('settings: add menu item, user rows, removal through the custom-agent route, sign-in only on click', () => {
    assert.match(settings, /t\('acp\.add'\)/);
    assert.match(settings, /isUserAgentId\(id\) \? \(\s*<UserAgentRow/);
    assert.match(settings, /if \(isUserAgentId\(id\)\) acpApi\.remove\(id\)/);
    // agent 自己的登录只在点按钮时调用
    const calls = [...settings.matchAll(/acpApi\.authenticate\(/g)];
    assert.equal(calls.length, 1);
    assert.match(settings, /const signIn = \(m: AcpAuthMethodInfo\) => \{[\s\S]*?acpApi\.authenticate/);
    // 终端登录先给用户看命令
    assert.match(settings, /<CopyLine text=\{m\.command\} \/>[\s\S]*?openTerm\(m\)/);
  });
  it('the search index has the custom agent entry and it is rendered', () => {
    const e = settingsEntries().find((x) => x.id === 'agents.custom');
    assert.ok(e);
    assert.match(settings, /data-setting-id="agents\.custom"/);
  });
  it('SSH tasks grey out user agents in the composer; WSL/SSH env lists skip them', () => {
    const c = src('web/src/Composer.tsx');
    assert.match(c, /const sshBlocked = \(ssh: boolean, a: AgentId\) => ssh && isUserAgentId\(a\)/);
    assert.match(c, /t\('acp\.sshOnly'\)/);
    assert.match(src('web/src/Settings.tsx'), /!isBuiltinAgent\(a\) && !isUserAgentId\(a\)/);
  });
  it('approval cards use the kind title, the agent title line and the step label', () => {
    const m = src('web/src/Messages.tsx');
    assert.match(m, /approvalTitleKey\(a\)/);
    assert.match(m, /a\.title && a\.title !== a\.detail/);
    assert.match(m, /approval\.acceptStep/);
    // 带冒号的 ACP 提示能翻译
    assert.match(m, /\/\^\[\\w:-\]\+\$\/\.test\(w\)/);
  });
});
