// 命令行 agent 的模型列表和额度：WorkBuddy（CodeBuddy 命令行）的模型从 ACP 的 session/new 读（不发消息），
// 强度只在模型支持时才传；额度它不报告。不运行真的 CodeBuddy：解析用固定的回复，读取用本机的小脚本
import assert from 'node:assert/strict';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { AgentId, ModelCatalog } from '../shared/types.ts';
import { modelOptionFor } from '../shared/types.ts';
import { entryOf, reportsLimits } from '../shared/agents.ts';
import type { RunHandle, RunOptions } from '../server/engines.ts';
import { makeRepo, tempDir } from './helpers.ts';

// 数据目录在 store 模块加载时确定，所以要先设好环境变量再导入
process.env.AGA_HOME = tempDir('aga-home-');
const { Orchestrator } = await import('../server/orchestrator.ts');
const { CLI_MODEL_READERS, CLI_RETRY_MS, codebuddyAcpModels, forgetModels, modelCatalog, parseCodebuddyHelp, parseCodebuddyModels } = await import('../server/models.ts');
const { customArgs } = await import('../server/engines.ts');
const { readLimits } = await import('../server/usage.ts');
const { platform } = await import('../server/platform.ts');

const WB = entryOf('wb')!.cli!;
const root = new URL('..', import.meta.url).pathname;
const src = (p: string) => readFileSync(join(root, p), 'utf8');

/** CodeBuddy 2.189 的 session/new 回复（节选，结构和真的一样） */
const SESSION_NEW = {
  sessionId: '01abc',
  models: {
    currentModelId: 'hy4std',
    availableModels: [
      { modelId: 'hy4std', name: 'Hy4', description: 'x0.29 credits', _meta: { supportsReasoning: true, credits: 'x0.29 credits', effortOptions: [{ value: 'high', name: 'High' }] } },
      { modelId: 'hy4flash-free', name: 'Hy4 flash', description: 'x0.00 credits', _meta: { credits: 'x0.00 credits', effortOptions: [{ value: 'high', name: 'High' }] } },
      { modelId: 'hy4flash', name: 'Hy4 flash', description: 'x0.03 credits', _meta: { credits: 'x0.03 credits', effortOptions: [{ value: 'high', name: 'High' }] } },
      { modelId: 'minimax-m4', name: 'MiniMax-M4', description: 'x0.35 credits', _meta: { credits: 'x0.35 credits', effortOptions: ['low', 'medium', 'high', 'xhigh', 'max'].map((value) => ({ value, name: value })) } },
      { modelId: 'glm-5.4', name: 'GLM-5.4', description: 'x0.69 credits', _meta: { credits: 'x0.69 credits', effortOptions: [{ value: 'low' }, { value: 'high' }, { value: 'max' }] } },
      { modelId: 'old-one', name: 'Old', _meta: { disabled: true, disabledReason: 'retired' } },
      { modelId: 'bad id; rm -rf', name: 'Nope' },
      { modelId: 'mimo-v2.6-pro', name: 'Xiaomi MiMo-V2.6-Pro', description: 'x0.13 credits' },
    ],
  },
  configOptions: [{ id: 'thought_level', options: [{ value: 'high' }] }],
};

const WB_CATALOG: ModelCatalog = { agent: 'wb', fast: false, defaultModel: 'hy4std', ...parseCodebuddyModels(SESSION_NEW) };

describe('CodeBuddy model list', () => {
  it('reads names, per-model efforts and the default model from session/new', () => {
    const r = parseCodebuddyModels(SESSION_NEW);
    assert.equal(r.defaultModel, 'hy4std');
    assert.deepEqual(r.models.map((m) => m.id), ['hy4std', 'hy4flash-free', 'hy4flash', 'minimax-m4', 'glm-5.4', 'mimo-v2.6-pro'], 'disabled and unsafe ids are dropped');
    const by = Object.fromEntries(r.models.map((m) => [m.id, m]));
    assert.equal(by.hy4std.label, 'Hy4');
    assert.equal(by.hy4std.hint, 'x0.29 credits');
    // 显示名重复时加上积分倍率区分
    assert.equal(by['hy4flash-free'].label, 'Hy4 flash · x0.00 credits');
    assert.equal(by.hy4flash.label, 'Hy4 flash · x0.03 credits');
    assert.equal(by['mimo-v2.6-pro'].label, 'Xiaomi MiMo-V2.6-Pro');
    // 只有一档的不能调；没写的也不能调
    assert.deepEqual(by.hy4std.efforts, []);
    assert.deepEqual(by['mimo-v2.6-pro'].efforts, []);
    assert.deepEqual(by['minimax-m4'].efforts, ['low', 'medium', 'high', 'xhigh', 'max']);
    assert.deepEqual(by['glm-5.4'].efforts, ['low', 'high', 'max']);
    assert.ok(r.models.every((m) => m.fast === false), 'no fast mode');
  });

  it('falls back to the model config option and ignores an unknown current model', () => {
    const r = parseCodebuddyModels({
      configOptions: [{ id: 'model', currentValue: 'gone', options: [{ value: 'a-1', name: 'A one', description: 'x1 credits' }, { value: 'b-2' }] }],
    });
    assert.deepEqual(r, { models: [{ id: 'a-1', label: 'A one', efforts: [], fast: false, hint: 'x1 credits' }, { id: 'b-2', label: 'b-2', efforts: [], fast: false }] });
    assert.deepEqual(parseCodebuddyModels(null), { models: [] });
  });

  it('reads model ids from --help and skips notice lines', () => {
    const help = 'Note: Git Bash not detected.\nUsage: codebuddy [options] [command] [prompt]\n'
      + '  --model <model>   Model for the current session. Please provide the model ID. Currently supported: (hy4std, hy4flash-free, glm-5.3, mimo-v2.6-pro)\n'
      + '  --effort <level>  Reasoning effort level (minimal, low, medium, high, xhigh, max)\n';
    assert.deepEqual(parseCodebuddyHelp(help).map((m) => m.id), ['hy4std', 'hy4flash-free', 'glm-5.3', 'mimo-v2.6-pro']);
    assert.deepEqual(parseCodebuddyHelp('Usage: codebuddy\n  --model <model> Model for the current session.'), []);
  });

  it('drops the made-up entry CodeBuddy adds for an unknown current model', () => {
    const r = parseCodebuddyModels({
      models: {
        currentModelId: 'gone-1',
        availableModels: [...SESSION_NEW.models.availableModels,
          { modelId: 'gone-1', name: 'gone-1', description: null, _meta: { supportsImages: false, supportsReasoning: false, credits: null, maxInputTokens: null, effortOptions: [] } }],
      },
    });
    assert.ok(!r.models.some((m) => m.id === 'gone-1'));
    assert.equal(r.defaultModel, undefined, 'the unknown model is not “Default” either');
    assert.equal(r.models.length, 6);
  });

  it('caches reads: full lists for good, partial lists and failures for a while; shares concurrent reads', async () => {
    forgetModels('wb');
    let clock = 1_000;
    const now = () => clock;
    let calls = 0;
    const fail = { codebuddy: async () => { calls++; throw new Error('logged-out'); } };
    const bad = await modelCatalog('wb', '/fake/codebuddy', false, fail, now);
    assert.equal(bad.error, 'logged-out');
    assert.deepEqual(bad.models, []);
    // 没登录：一分钟内不再启动命令行
    assert.equal(await modelCatalog('wb', '/fake/codebuddy', false, fail, now), bad);
    assert.equal(calls, 1);
    clock += CLI_RETRY_MS.loggedOut + 1;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const ok = { codebuddy: async () => { calls++; await gate; return { models: WB_CATALOG.models, defaultModel: 'hy4std' }; } };
    const a = modelCatalog('wb', '/fake/codebuddy', false, ok, now);
    const b = modelCatalog('wb', '/fake/codebuddy', false, ok, now);
    release();
    const [ca, cb] = await Promise.all([a, b]);
    assert.equal(calls, 2, 'the failure expired; the two callers shared one read');
    assert.equal(ca, cb);
    assert.equal(ca.defaultModel, 'hy4std');
    assert.equal(ca.fast, false);
    assert.equal(ca.complete, true);
    // 读到了就一直用
    clock += 10 * 60 * 60_000;
    assert.equal(await modelCatalog('wb', '/fake/codebuddy', false, fail, now), ca);
    assert.equal(calls, 2);
    // 换了路径、要求刷新：重新读
    assert.equal((await modelCatalog('wb', '/other/codebuddy', false, fail, now)).error, 'logged-out');
    assert.equal(calls, 3);
    // 只有 id 的列表：不算完整，过一会儿再读
    const partial = { codebuddy: async () => { calls++; return { models: [{ id: 'x-1', label: 'x-1', efforts: [] }], partial: true }; } };
    const p1 = await modelCatalog('wb', '/fake/codebuddy', true, partial, now);
    assert.equal(p1.complete, undefined);
    assert.equal(await modelCatalog('wb', '/fake/codebuddy', false, partial, now), p1);
    assert.equal(calls, 4);
    clock += CLI_RETRY_MS.partial + 1;
    await modelCatalog('wb', '/fake/codebuddy', false, partial, now);
    assert.equal(calls, 5);
    // 其他失败：也过一会儿再读；忘掉（打开登录）后马上重读
    const err = { codebuddy: async () => { calls++; throw new Error('timeout'); } };
    await modelCatalog('wb', '/fake/codebuddy', true, err, now);
    await modelCatalog('wb', '/fake/codebuddy', false, err, now);
    assert.equal(calls, 6);
    forgetModels('wb');
    await modelCatalog('wb', '/fake/codebuddy', false, err, now);
    assert.equal(calls, 7);
    // 没装：不读
    assert.equal((await modelCatalog('wb', null, true, fail, now)).error, 'missing');
    assert.equal(calls, 7);
    forgetModels('wb');
  });

  it('keeps the static list for CLI agents without a reader', async () => {
    const r = await modelCatalog('gm', '/fake/gemini', true, {} as typeof CLI_MODEL_READERS);
    assert.deepEqual(r, { agent: 'gm', models: [], fast: false });
    assert.equal(WB.modelReader, 'codebuddy');
    assert.equal(entryOf('gm')!.cli!.modelReader, undefined);
  });

  it('“Default” uses the efforts of the model behind it', () => {
    assert.equal(modelOptionFor(WB_CATALOG, '')?.id, 'hy4std');
    assert.equal(modelOptionFor({ ...WB_CATALOG, defaultModel: 'glm-5.4' }, undefined)?.id, 'glm-5.4');
    assert.equal(modelOptionFor({ ...WB_CATALOG, defaultModel: undefined }, '')?.id, 'hy4std');
    assert.equal(modelOptionFor(WB_CATALOG, 'minimax-m4')?.id, 'minimax-m4');
    assert.equal(modelOptionFor(WB_CATALOG, 'nope'), undefined);
    assert.equal(modelOptionFor(null, ''), undefined);
  });
});

/**
 * 假的 codebuddy：--help 打印说明；--acp 按 ACP 回 initialize / session/new，之后不退出（和真的一样）。
 * 记下收到的参数和每个请求的方法名，好确认没有发消息
 */
function fakeCodebuddy(dir: string, opts: { help?: string; auth?: boolean; reply?: object } = {}) {
  const log = join(dir, 'calls.log');
  const help = opts.help ?? 'Usage: codebuddy [options]\n  --model <model> Currently supported: (hy4std, hy4flash-free, hy4flash, minimax-m4, glm-5.4, mimo-v2.6-pro)\n  --effort <level> x\n  --no-session-persistence  x\n  --acp  Start in ACP mode\n';
  const body = `#!/usr/bin/env node
const fs = require('fs');
const log = (o) => fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(o) + '\\n');
log({ argv: process.argv.slice(2), skip: process.env.CODEBUDDY_SKIP_GIT_BASH_CHECK, noUpdate: process.env.DISABLE_AUTOUPDATER });
if (process.argv.includes('--help')) { process.stdout.write(${JSON.stringify(help)}); process.exit(0); }
if (!process.argv.includes('--acp')) process.exit(3);
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
let buf = '';
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
    log({ method: m.method });
    if (m.method === 'initialize') out({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, authMethods: [{ id: 'iOA' }] } });
    else if (m.method === 'session/new') {
      ${opts.auth
    ? "out({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'Authentication required', data: { category: 'auth' } } });"
    : `out({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'usage_update', used: 0, size: 1 } } });
      out({ jsonrpc: '2.0', id: m.id, result: ${JSON.stringify(opts.reply ?? SESSION_NEW)} });`}
    }
  }
});
setInterval(() => {}, 1000);
`;
  const p = join(dir, 'codebuddy');
  writeFileSync(p, body);
  chmodSync(p, 0o755);
  const calls = () => readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  return { path: p, calls };
}

describe('CodeBuddy model reader (stub CLI)', { skip: platform === 'windows' && 'needs a POSIX shebang script' }, () => {
  it('reads the list over ACP without sending a prompt', async () => {
    const dir = tempDir('aga-cb-');
    const cb = fakeCodebuddy(dir);
    const r = await CLI_MODEL_READERS.codebuddy(cb.path);
    assert.equal(r.defaultModel, 'hy4std');
    assert.equal(r.models.find((m) => m.id === 'minimax-m4')?.label, 'MiniMax-M4');
    const calls = cb.calls();
    const argvs = calls.filter((c) => c.argv).map((c) => c.argv);
    assert.deepEqual(argvs, [['--help'], ['--acp', '--no-session-persistence']]);
    assert.ok(calls.filter((c) => c.argv).every((c) => c.skip === '1'), 'Git Bash notice is turned off');
    assert.ok(calls.filter((c) => c.argv).every((c) => c.noUpdate === '1'), 'no self-update while AGA reads the list');
    assert.equal(r.partial, undefined);
    assert.deepEqual(r.models.find((m) => m.id === 'minimax-m4')?.efforts, ['low', 'medium', 'high', 'xhigh', 'max']);
    // 只有 initialize 和 session/new：没有 session/prompt，没有 -p
    assert.deepEqual(calls.filter((c) => c.method).map((c) => c.method), ['initialize', 'session/new']);
  });

  it('reports logged-out instead of the bundled --help list', async () => {
    const cb = fakeCodebuddy(tempDir('aga-cb-'), { auth: true });
    await assert.rejects(CLI_MODEL_READERS.codebuddy(cb.path), /logged-out/);
    await assert.rejects(codebuddyAcpModels(cb.path), /logged-out/);
  });

  it('hides a current model that is not in the account list', async () => {
    // 一个有名字、看起来像真的，但 --help（账号列表）里没有的“当前模型”：不显示，也不当“默认”
    const reply = { models: { currentModelId: 'gone-2', availableModels: [...SESSION_NEW.models.availableModels, { modelId: 'gone-2', name: 'gone-2', _meta: { supportsReasoning: true } }] } };
    const r = await CLI_MODEL_READERS.codebuddy(fakeCodebuddy(tempDir('aga-cb-'), { reply }).path);
    assert.ok(!r.models.some((m) => m.id === 'gone-2'));
    assert.equal(r.defaultModel, undefined);
  });

  it('no efforts when this version has no --effort flag', async () => {
    const help = 'Usage: codebuddy\n  --model <model> Currently supported: (minimax-m4)\n  --acp  x\n';
    const r = await CLI_MODEL_READERS.codebuddy(fakeCodebuddy(tempDir('aga-cb-'), { help }).path);
    assert.ok(r.models.length > 0);
    assert.ok(r.models.every((m) => m.efforts.length === 0));
  });

  it('never starts a version without --acp in ACP mode; uses the --help ids', async () => {
    const cb = fakeCodebuddy(tempDir('aga-cb-'), { help: 'Usage: codebuddy\n  --model <model> Currently supported: (x-1, y-2)\n' });
    const r = await CLI_MODEL_READERS.codebuddy(cb.path);
    assert.deepEqual(r.models.map((m) => [m.id, m.label, m.efforts.length]), [['x-1', 'x-1', 0], ['y-2', 'y-2', 0]]);
    assert.equal(r.partial, true, 'only ids: retried later');
    assert.deepEqual(cb.calls().map((c) => c.argv), [['--help']]);
  });
});

describe('CodeBuddy effort', () => {
  it('fills {effort} and drops --effort when no effort is passed', () => {
    assert.deepEqual(customArgs(WB.write, 'hi', 'minimax-m4', 'max').args, ['-p', '-y', '--output-format', 'stream-json', '--model', 'minimax-m4', '--effort', 'max', 'hi']);
    assert.deepEqual(customArgs(WB.read, 'hi', '', '').args, ['-p', '--permission-mode', 'plan', '--output-format', 'stream-json', 'hi']);
    assert.deepEqual(customArgs('-p {prompt} --model {model}', 'hi', 'm', 'high').args, ['-p', 'hi', '--model', 'm'], 'templates without {effort} ignore it');
  });

  it('passes the effort only when the chosen (or default) model supports it', async () => {
    const seen: { agent: AgentId; model?: string; effort?: string }[] = [];
    const run = (agent: AgentId, _p: string, o: RunOptions): RunHandle => {
      seen.push({ agent, model: o.model, effort: o.effort });
      return { done: Promise.resolve({ ok: true, text: 'ok' }), stop: () => {} };
    };
    const orch = new Orchestrator({
      run, locate: (a) => `/fake/${a}`,
      modelCatalog: async (agent) => (agent === 'wb' ? WB_CATALOG : { agent, models: [], fast: false }),
    });
    orch.updateSettings({ agents: ['cc', 'wb'] });
    const go = async (model: string, effort: string) => {
      orch.updateSettings({ models: { wb: { model, effort } } });
      const t = await orch.createTask(makeRepo());
      await orch.send(t.id, 'task', 'wb', null);
      const m = orch.task(t.id)!.messages.filter((x) => x.kind === 'agent').at(-1) as any;
      return { sent: seen.at(-1)!, recorded: m.effort };
    };
    assert.deepEqual(await go('minimax-m4', 'max'), { sent: { agent: 'wb', model: 'minimax-m4', effort: 'max' }, recorded: 'max' });
    // Hy4 只有一档：不传，消息上也不记
    assert.deepEqual(await go('hy4std', 'high'), { sent: { agent: 'wb', model: 'hy4std', effort: undefined }, recorded: undefined });
    // glm-5.4 没有 medium
    assert.equal((await go('glm-5.4', 'medium')).sent.effort, undefined);
    // 默认模型（hy4std）不能调
    assert.deepEqual((await go('', 'high')).sent, { agent: 'wb', model: undefined, effort: undefined });
    // 列表里没有的模型：不传强度；列表不完整时模型照传
    assert.deepEqual((await go('custom-x', 'high')).sent, { agent: 'wb', model: 'custom-x', effort: undefined });
    orch.updateSettings({ models: { wb: { model: '', effort: '' } } });
  });

  it('a model that is no longer in the full account list falls back to the default, with a notice', async () => {
    const seen: RunOptions[] = [];
    const run = (_a: AgentId, _p: string, o: RunOptions): RunHandle => { seen.push(o); return { done: Promise.resolve({ ok: true, text: 'ok' }), stop: () => {} }; };
    const cat: ModelCatalog = { ...WB_CATALOG, defaultModel: 'minimax-m4', complete: true };
    const orch = new Orchestrator({ run, locate: (a) => `/fake/${a}`, modelCatalog: async (agent) => (agent === 'wb' ? cat : { agent, models: [], fast: false }) });
    orch.updateSettings({ agents: ['cc', 'wb'], models: { wb: { model: 'gone-3', effort: 'max' } } });
    const t = await orch.createTask(makeRepo());
    await orch.send(t.id, 'task', 'wb', null);
    const m = orch.task(t.id)!.messages.filter((x) => x.kind === 'agent').at(-1) as any;
    assert.equal(seen.at(-1)!.model, undefined);
    // 默认模型（MiniMax-M4）支持 max：强度照传
    assert.equal(seen.at(-1)!.effort, 'max');
    assert.equal(m.model, undefined);
    assert.ok(m.warnings.includes('model-unavailable:gone-3'));
    orch.updateSettings({ models: { wb: { model: '', effort: '' } } });
  });
});

describe('limits for CLI agents', () => {
  it('only the built-in agents report limits; WorkBuddy is never started for them', async () => {
    assert.deepEqual(['cc', 'cx', 'ag', 'wb', 'gm'].map((a) => reportsLimits(a as AgentId)), [true, true, true, false, false]);
    const l = await readLimits('wb', '/fake/codebuddy');
    assert.equal(l.error, 'unsupported');
    assert.deepEqual(l.windows, []);
  });

  it('the sidebar and usage page say so instead of “not read yet”', () => {
    const side = src('web/src/Sidebar.tsx');
    assert.match(side, /if \(!reports \|\| agent\.health === 'missing'/, 'no refresh for agents without limits');
    assert.match(side, /\{!reports && <div className="small muted">\{t\('limits\.unsupported'/);
    assert.match(side, /\{reports && !loading && !l && <div className="small muted">\{t\('usage\.notRead'\)\}/);
    const usage = src('web/src/Usage.tsx');
    assert.match(usage, /\{!reports && <div className="muted small">\{t\('limits\.unsupported'/);
    assert.match(usage, /const l = reports \? u\.limits : undefined;/);
  });
});

describe('model menu hides what is not available', () => {
  it('no greyed Effort / Fast rows and no dangling separators', () => {
    const menu = src('web/src/ModelMenu.tsx');
    for (const gone of ['model.notAdjustable', 'model.fastUnavailable', 'aria-disabled={!canFast']) assert.ok(!menu.includes(gone), gone);
    assert.match(menu, /\{efforts\.length > 0 && <SubMenu label=\{t\('model\.effort'\)\}/);
    assert.match(menu, /\{canFast && \(\s*<div role="menuitemcheckbox"/);
    assert.match(menu, /\{canUltra && \(/);
    assert.match(menu, /\{\(efforts\.length > 0 \|\| more\.length > 0\) && <div className="menu-sep" \/>\}/);
    assert.match(menu, /\{\(canFast \|\| canUltra\) && <div className="menu-sep" \/>\}/);
    assert.ok(!src('web/src/Settings.tsx').includes('model.noEffort'));
  });
});
