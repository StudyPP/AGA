import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ADAPTERS } from '../server/engines.ts';
import { claudeModels, codexFastDefault, parseAgyModels, parseCodexModels } from '../server/models.ts';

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
      { id: 'gpt-b', label: 'gpt-b', efforts: [], fast: false },
    ]);
  });

  it('reads the Antigravity list and skips the header line', () => {
    const text = 'Fetching available models...\r\ngemini-4-neon-high\tGemini 4 Neon (High)\r\nclaude-opus-5-5-low\tClaude Opus 5.5 (Low)\r\n';
    assert.deepEqual(parseAgyModels(text), [
      { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)', efforts: [] },
      { id: 'claude-opus-5-5-low', label: 'Claude Opus 5.5 (Low)', efforts: [] },
    ]);
  });

  it('reads the Codex fast-mode default from config.toml', () => {
    assert.equal(codexFastDefault('model = "x"\nservice_tier = "priority"\n[plugins."a"]\nenabled = true'), true);
    assert.equal(codexFastDefault('model = "x"\n[profiles.fast]\nservice_tier = "priority"'), false, 'only top-level settings count');
  });

  it('offers Claude Code model aliases with effort levels', () => {
    const m = claudeModels();
    assert.deepEqual(m.map((x) => x.id), ['fable', 'opus', 'sonnet', 'haiku']);
    assert.ok(m.every((x) => x.efforts.includes('high')));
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
