import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ModelCatalog } from '../shared/types.ts';
import { modelNameFrom } from '../web/src/modelNames.tsx';

const cc: ModelCatalog = {
  agent: 'cc', fast: true, defaultModel: 'opus',
  models: [
    { id: 'opus', label: 'Opus 5.5', efforts: ['high'] },
    { id: 'sonnet', label: 'Sonnet 4.6', efforts: ['high'] },
  ],
};

describe('model display names', () => {
  it('uses the catalog label for a chosen model (opus → Opus 5.5, not Opus)', () => {
    assert.deepEqual(modelNameFrom(cc, 'opus'), { name: 'Opus 5.5', isDefault: false });
    assert.deepEqual(modelNameFrom(cc, 'sonnet'), { name: 'Sonnet 4.6', isDefault: false });
  });

  it('falls back to a readable id when the catalog does not have the model', () => {
    assert.deepEqual(modelNameFrom(cc, 'claude-haiku-4-5'), { name: 'Haiku 4.5', isDefault: false });
    assert.deepEqual(modelNameFrom(null, 'gpt-6-luna'), { name: 'GPT-6 Luna', isDefault: false });
    assert.deepEqual(modelNameFrom(undefined, 'opus'), { name: 'Opus', isDefault: false });
  });

  it('shows what Default resolves to when the catalog knows it', () => {
    assert.deepEqual(modelNameFrom(cc, ''), { name: 'Opus 5.5', isDefault: true });
    assert.deepEqual(modelNameFrom(cc, undefined), { name: 'Opus 5.5', isDefault: true });
    // defaultModel 是认不出 id 时的显示名
    assert.deepEqual(modelNameFrom({ ...cc, defaultModel: 'claude-opus-5-5' }, ''), { name: 'Opus 5.5', isDefault: true });
    assert.deepEqual(modelNameFrom({ agent: 'cx', fast: false, models: [], defaultModel: 'GPT-6.2 Astra' }, ''), { name: 'GPT-6.2 Astra', isDefault: true });
  });

  it('gives no name for Default when the default model is unknown (no first-model guess)', () => {
    assert.deepEqual(modelNameFrom({ ...cc, defaultModel: undefined }, ''), { name: null, isDefault: true });
    assert.deepEqual(modelNameFrom(null, ''), { name: null, isDefault: true });
    assert.deepEqual(modelNameFrom({ agent: 'cc', fast: false, models: [], error: 'logged-out' }, undefined), { name: null, isDefault: true });
  });

  it('a step left on Default uses the model picked in settings, like the server', () => {
    assert.deepEqual(modelNameFrom(cc, '', 'sonnet'), { name: 'Sonnet 4.6', isDefault: true });
    assert.deepEqual(modelNameFrom(cc, 'opus', 'sonnet'), { name: 'Opus 5.5', isDefault: false });
    assert.deepEqual(modelNameFrom(null, '', 'sonnet'), { name: 'Sonnet', isDefault: true });
    // 设置里的模型已经不在完整列表里：运行时改用软件的默认
    assert.deepEqual(modelNameFrom({ ...cc, complete: true }, '', 'x-old'), { name: 'Opus 5.5', isDefault: true });
    assert.deepEqual(modelNameFrom(cc, '', 'x-old'), { name: 'X Old', isDefault: true });
  });

  it('a Default step that already ran shows the model it ran with, not the setting changed since', () => {
    const cx: ModelCatalog = { agent: 'cx', fast: true, defaultModel: 'gpt-6-astra', models: [
      { id: 'gpt-6.2-astra', label: 'GPT-6.2-Astra', efforts: ['medium'] },
      { id: 'gpt-6-astra', label: 'GPT-6-Astra', efforts: ['medium'] },
    ] };
    // 跑的时候设置是 6.2，后来改成了 6：跑过的那一步还写 6.2，没跑的写现在的设置
    assert.deepEqual(modelNameFrom(cx, '', 'gpt-6-astra', 'gpt-6.2-astra'), { name: 'GPT-6.2-Astra', isDefault: true });
    assert.deepEqual(modelNameFrom(cx, '', 'gpt-6-astra'), { name: 'GPT-6-Astra', isDefault: true });
    // 不在列表里的也写当时用的
    assert.deepEqual(modelNameFrom({ ...cx, complete: true }, '', 'gpt-6-astra', 'gpt-5.5'), { name: 'GPT-5.5', isDefault: true });
    // 步骤选了模型时还是写步骤的
    assert.deepEqual(modelNameFrom(cx, 'gpt-6-astra', '', 'gpt-6.2-astra'), { name: 'GPT-6-Astra', isDefault: false });
  });
});
