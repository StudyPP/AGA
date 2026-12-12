import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ADAPTERS } from '../server/engines.ts';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseAppxPackageNames, parseAppxRoot } from '../server/engines.ts';
import { BUILTIN_MODELS_TTL_MS, forgetModels, modelCatalog, agyModelId, claudeDefaultEffort, codexDisplayName, claudeDefaultModel, claudeModels, codexDefaults, codexFastDefault, parseAgyModels, parseClaudeModels, parseCodexModels } from '../server/models.ts';

describe('model lists', () => {
  it('reads the Codex catalog and hides hidden models', () => {
    const json = JSON.stringify({
      models: [
        { slug: 'gpt-a', display_name: 'GPT-A', visibility: 'list', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }], service_tiers: [{ id: 'priority' }] },
        { slug: 'gpt-internal', display_name: 'Internal', visibility: 'hide', supported_reasoning_levels: [] },
        { slug: 'gpt-b', visibility: 'list' },
      ],
    });
    assert.deepEqual(parseCodexModels(json), [
      { id: 'gpt-a', label: 'GPT-A', efforts: ['low', 'high'], fast: true },
      { id: 'gpt-b', label: 'GPT-B', efforts: [], fast: false },
    ]);
  });

  it('formats Codex display names the way the Codex app does (a rule, not a per-model list)', () => {
    const cases: [string, string][] = [
      ['GPT-6.2-Astra', 'GPT-6.2 Astra'], ['GPT-6.2-Sol', 'GPT-6.2 Sol'], ['GPT-6.1 Terra', 'GPT-6.1 Terra'],
      ['GPT-6-Astra', 'GPT-6 Astra'], ['GPT-5.6-Luna', 'GPT-5.6 Luna'], ['gpt-7-nova', 'GPT-7 Nova'],
      ['GPT-7.3-Nova-Mini', 'GPT-7.3 Nova Mini'], ['GPT-Reserve', 'GPT-Reserve'], ['gpt-oss-120b', 'GPT-Oss-120b'],
      ['Codex Auto Review', 'Codex Auto Review'], ['o9-mini', 'o9-mini'],
    ];
    for (const [raw, shown] of cases) assert.equal(codexDisplayName(raw), shown, raw);
    const json = JSON.stringify({ models: [{ slug: 'gpt-6.2-astra', display_name: 'GPT-6.2-Astra', visibility: 'list' }] });
    assert.equal(parseCodexModels(json)[0].label, 'GPT-6.2 Astra');
  });

  it('reads the Antigravity list and skips the header line', () => {
    const text = 'Fetching available models...\r\ngemini-4-neon-high\tGemini 4 Neon (High)\r\ngemini-4-neon-low\tGemini 4 Neon (Low)\r\nclaude-opus-5-5-low\tClaude Opus 5.5 (Low)\r\norchestrator-neon\tOrchestrator (Neon)\r\n';
    const list = parseAgyModels(text);
    assert.deepEqual(list.map((m) => [m.id, m.label, m.efforts]), [
      ['gemini-4-neon', 'Gemini 4 Neon', ['low', 'high']],
      ['claude-opus-5-5', 'Claude Opus 5.5', ['low']],
      ['orchestrator-neon', 'Orchestrator (Neon)', []],
    ]);
    // 选了模型和强度，运行时拼回完整的模型名
    assert.equal(agyModelId(list[0], 'gemini-4-neon', 'high'), 'gemini-4-neon-high');
    assert.equal(agyModelId(list[0], 'gemini-4-neon', ''), 'gemini-4-neon-high', 'falls back to a level it has');
    assert.equal(agyModelId(list[2], 'orchestrator-neon', 'high'), 'orchestrator-neon');
    assert.equal(agyModelId(undefined, 'gemini-4-neon-high', ''), 'gemini-4-neon-high', 'old saved full names still work');
  });

  it('reads the Codex fast-mode default from config.toml', () => {
    assert.equal(codexFastDefault('model = "x"\nservice_tier = "priority"\n[plugins."a"]\nenabled = true'), true);
    assert.equal(codexFastDefault('model = "x"\n[profiles.fast]\nservice_tier = "priority"'), false, 'only top-level settings count');
  });

  it('reads the Codex default model and effort from config.toml', () => {
    assert.deepEqual(codexDefaults('model = "gpt-a"\nmodel_reasoning_effort = "high"\nservice_tier = "priority"\n'), { model: 'gpt-a', effort: 'high' });
    assert.deepEqual(codexDefaults("model_provider = 'x'\nmodel = 'gpt-b'\n[profiles.p]\nmodel_reasoning_effort = \"low\""), { model: 'gpt-b' }, 'only top-level settings count');
    assert.deepEqual(codexDefaults('[profiles.p]\nmodel = "gpt-c"'), {});
    assert.deepEqual(codexDefaults(''), {});
  });

  it('finds the model behind Claude Code’s “default” entry and its effort setting', () => {
    const init = { models: [
      { value: 'default', displayName: 'Default (recommended)', description: 'Opus 5.5 · Best for everyday, complex tasks' },
      { value: 'opus', displayName: 'Opus 5.5' },
    ] };
    const models = parseClaudeModels(init);
    assert.equal(claudeDefaultModel(init, models), 'opus', 'matched to the listed model id');
    assert.equal(claudeDefaultModel({ models: [{ value: 'default', description: 'Sonnet 9 · Fast' }] }, models), 'Sonnet 9', 'unknown: keep the name');
    assert.equal(claudeDefaultModel({ models: [{ value: 'opus', displayName: 'Opus' }] }, models), undefined);
    assert.equal(claudeDefaultModel({}, []), undefined);
    assert.equal(claudeDefaultEffort('{"effortLevel":"high","model":"opus"}'), 'high');
    assert.equal(claudeDefaultEffort('{"model":"opus"}'), undefined);
    assert.equal(claudeDefaultEffort('not json'), undefined);
  });

  it('offers Claude Code model aliases with effort levels', () => {
    const m = claudeModels();
    assert.deepEqual(m.map((x) => x.id), ['fable', 'opus', 'sonnet', 'haiku']);
    assert.ok(m.every((x) => x.efforts.includes('high')));
  });

  it('reads Claude Code models with versions from its initialize reply', () => {
    const m = parseClaudeModels({ models: [
      { value: 'default', displayName: 'Default (recommended)', description: 'Opus 5.5 · Best for everyday, complex tasks' },
      { value: 'opus', displayName: 'Opus 5.5', description: 'Best for everyday, complex tasks', supportedEffortLevels: ['low', 'high'], supportsFastMode: true },
      { value: 'haiku', displayName: 'Haiku 5.5' },
      { value: 'claude-opus-4-8', displayName: 'Opus 4.8', overflow: true, supportedEffortLevels: ['low'] },
      { value: 'bad value; rm', displayName: 'x' },
    ] });
    assert.deepEqual(m.map((x) => [x.id, x.label, !!x.more]), [['opus', 'Opus 5.5', false], ['haiku', 'Haiku 5.5', false], ['claude-opus-4-8', 'Opus 4.8', true]]);
    assert.deepEqual(m[0].efforts, ['low', 'high']);
    assert.equal(m[0].fast, true);
    assert.equal(m[0].hint, 'Best for everyday, complex tasks');
    assert.deepEqual(m[1].efforts, []);
  });
});

describe('model arguments', () => {
  it('Claude Code: --model and --effort', () => {
    assert.deepEqual(ADAPTERS.cc.args({ write: true, prompt: 'x', model: 'opus', effort: 'high' }).slice(-6, -2), ['--model', 'opus', '--effort', 'high']);
    assert.ok(!ADAPTERS.cc.args({ write: true, prompt: 'x' }).includes('--model'), 'nothing added for the default');
  });

  it('Codex: -m and a reasoning-effort override, also when resuming', () => {
    assert.deepEqual(ADAPTERS.cx.args({ write: false, prompt: 'x', model: 'gpt-a', effort: 'low' }),
      ['exec', '--json', '--skip-git-repo-check', '-s', 'read-only', '-m', 'gpt-a', '-c', 'model_reasoning_effort="low"', '-']);
    const resumed = ADAPTERS.cx.args({ write: true, prompt: 'x', resume: 't1', model: 'gpt-a' });
    assert.deepEqual(resumed.slice(-4), ['-m', 'gpt-a', 't1', '-'], 'options come before the session id');
  });

  it('Antigravity: --model', () => {
    assert.deepEqual(ADAPTERS.ag.args({ write: true, prompt: 'x', model: 'gemini-4-neon-high' }).slice(-2), ['--model', 'gemini-4-neon-high']);
  });
});

describe('Codex from the Windows Store (MSIX)', () => {
  it('finds the installed package names, newest version first', () => {
    const out = [
      '',
      'HKEY_CURRENT_USER\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages\\OpenAI.Codex_26.1110.5.0_x64__2p2nqsd0c76g0',
      'HKEY_CURRENT_USER\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages\\OpenAI.Codex_26.1209.2770.0_x64__2p2nqsd0c76g0\r',
      'HKEY_CURRENT_USER\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages\\OpenAI.CodexPrimaryRuntime.v26-1210-742-0_26.1210.742.0_x64__3k8sg7r9htsxt',
      '搜索结束: 找到 2 匹配。',
    ].join('\n');
    assert.deepEqual(parseAppxPackageNames(out, 'OpenAI.Codex'), [
      'OpenAI.Codex_26.1209.2770.0_x64__2p2nqsd0c76g0',
      'OpenAI.Codex_26.1110.5.0_x64__2p2nqsd0c76g0',
    ]);
    assert.deepEqual(parseAppxPackageNames('ERROR: nothing', 'OpenAI.Codex'), []);
  });

  it('reads the package install folder', () => {
    const out = '\r\nHKEY_CURRENT_USER\\...\\OpenAI.Codex_26.1209.2770.0_x64__2p2nqsd0c76g0\r\n    PackageRootFolder    REG_SZ    C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1209.2770.0_x64__2p2nqsd0c76g0\r\n\r\n';
    assert.equal(parseAppxRoot(out), 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1209.2770.0_x64__2p2nqsd0c76g0');
    assert.equal(parseAppxRoot(''), null);
  });
});

describe('built-in model list cache', () => {
  const write = (p: string, lines: string[]) => { writeFileSync(p, `#!/bin/sh\nprintf '${lines.join('\\n')}\\n'\n`); chmodSync(p, 0o755); return p; };
  const ids = (c: { models: { id: string }[] }) => c.models.map((m) => m.id);

  it('re-reads after the engine moves, and in the background once the list is old', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aga-models-'));
    try {
      const v1 = write(join(dir, 'agy1'), ['gemini-a\tGemini A']);
      const v2 = write(join(dir, 'agy2'), ['gemini-a\tGemini A', 'gemini-b\tGemini B']);
      let t = 1_000_000;
      const now = () => t;
      forgetModels('ag');
      assert.deepEqual(ids(await modelCatalog('ag', v1, false, undefined, now)), ['gemini-a']);
      // 同一个引擎、还没旧：用记下的
      write(v1, ['gemini-a\tGemini A', 'gemini-c\tGemini C']);
      assert.deepEqual(ids(await modelCatalog('ag', v1, false, undefined, now)), ['gemini-a']);
      // 旧了：先给旧的，后台重读，之后就是新的
      t += BUILTIN_MODELS_TTL_MS;
      assert.deepEqual(ids(await modelCatalog('ag', v1, false, undefined, now)), ['gemini-a']);
      let got: string[] = [];
      for (let i = 0; i < 100 && got.length < 2; i++) {
        await new Promise((r) => setTimeout(r, 50));
        got = ids(await modelCatalog('ag', v1, false, undefined, now));
      }
      assert.deepEqual(got, ['gemini-a', 'gemini-c']);
      // 换了引擎（应用更新后换了目录）：马上重读
      assert.deepEqual(ids(await modelCatalog('ag', v2, false, undefined, now)), ['gemini-a', 'gemini-b']);
    } finally {
      forgetModels('ag');
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
