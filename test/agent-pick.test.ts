import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { cleanPick, draftPick, mergePick, pickAgent, resolvePick } from '../shared/agentPick.ts';

const known = (a: string) => ['cc', 'cx', 'ag', 'gm'].includes(a);

describe('agent + model for background jobs', () => {
  it('uses the picked agent when it is usable, otherwise the first usable fallback', () => {
    assert.equal(pickAgent({ agent: 'cx' }, ['cc', 'cx'], ['cc']), 'cx');
    assert.equal(pickAgent({ agent: 'ag' }, ['cc', 'cx'], ['ag', 'cx', 'cc']), 'cx');
    assert.equal(pickAgent(undefined, ['cx'], ['cc', 'cx']), 'cx');
    assert.equal(pickAgent({}, [], ['cc']), null);
  });

  it('drops the picked model and effort when another agent is used', () => {
    assert.deepEqual(resolvePick({ agent: 'cx', model: 'gpt-5', effort: 'high' }, ['cc', 'cx'], ['cc']), { agent: 'cx', model: 'gpt-5', effort: 'high', configured: true });
    assert.deepEqual(resolvePick({ agent: 'ag', model: 'gemini', effort: 'high' }, ['cc', 'cx'], ['cx']), { agent: 'cx', configured: false });
    assert.deepEqual(resolvePick({ agent: 'cx' }, ['cx'], []), { agent: 'cx', configured: true });
    assert.equal(resolvePick(undefined, [], ['cc']), null);
  });

  it('draws flows with Claude Haiku by default, otherwise the first usable agent', () => {
    assert.deepEqual(draftPick(undefined, ['cx', 'cc'], ['cx', 'cc']), { agent: 'cc', model: 'haiku', configured: false });
    assert.deepEqual(draftPick(undefined, ['cx'], ['cc', 'cx']), { agent: 'cx', configured: false });
    // 选了的用选的；选的 Claude Code 没选模型时用它的默认，不是 haiku
    assert.deepEqual(draftPick({ agent: 'cx', model: 'gpt-5', effort: 'low' }, ['cc', 'cx'], ['cc', 'cx']), { agent: 'cx', model: 'gpt-5', effort: 'low', configured: true });
    assert.deepEqual(draftPick({ agent: 'cc' }, ['cc'], ['cc']), { agent: 'cc', configured: true });
    // 选的用不了：退回 Claude Code 的 haiku
    assert.deepEqual(draftPick({ agent: 'ag', model: 'x' }, ['cc', 'cx'], ['cc', 'cx']), { agent: 'cc', model: 'haiku', configured: false });
    assert.equal(draftPick(undefined, [], ['cc']), null);
  });

  it('cleans what the settings API receives', () => {
    assert.deepEqual(cleanPick({ agent: 'cx', model: 'gpt-5.1-codex', effort: 'high', extra: 1 }, known), { agent: 'cx', model: 'gpt-5.1-codex', effort: 'high' });
    assert.deepEqual(cleanPick({ agent: 'nope', model: 'x' }, known), {});
    assert.deepEqual(cleanPick({ model: 'opus' }, known), {}, 'no model without an agent');
    assert.deepEqual(cleanPick({ agent: 'cc', model: 'op us', effort: 'high' }, known), { agent: 'cc' }, 'bad model and its effort are dropped');
    assert.deepEqual(cleanPick({ agent: 'cc', model: 'opus', effort: 'x'.repeat(25) }, known), { agent: 'cc', model: 'opus' });
    assert.deepEqual(cleanPick({ agent: 'cc', model: '', effort: '' }, known), { agent: 'cc' });
    assert.deepEqual(cleanPick('cc', known), {});
    assert.deepEqual(cleanPick(['cc'], known), {});
  });

  it('merges partial patches', () => {
    const cur = { agent: 'cc', model: 'opus', effort: 'high' };
    assert.deepEqual(mergePick(cur, {}, known), cur);
    assert.deepEqual(mergePick(cur, { on: true }, known), cur, 'other keys leave it alone');
    assert.deepEqual(mergePick(cur, { model: 'sonnet' }, known), { agent: 'cc', model: 'sonnet', effort: 'high' });
    assert.deepEqual(mergePick(cur, { effort: '' }, known), { agent: 'cc', model: 'opus' });
    assert.deepEqual(mergePick(cur, { model: '' }, known), { agent: 'cc' }, 'no effort without a model');
    assert.deepEqual(mergePick(cur, { agent: '' }, known), {}, 'automatic clears the model too');
    assert.deepEqual(mergePick(cur, { agent: null }, known), {});
    assert.deepEqual(mergePick(cur, { agent: 'cx' }, known), { agent: 'cx' }, 'another agent drops the old model');
    assert.deepEqual(mergePick(cur, { agent: 'cc' }, known), cur, 'the same agent keeps it');
    assert.deepEqual(mergePick(cur, { agent: 'cx', model: 'gpt-5', effort: 'low' }, known), { agent: 'cx', model: 'gpt-5', effort: 'low' });
    assert.deepEqual(mergePick(cur, { agent: 'nope', model: 'x' }, known), cur, 'unknown agent: nothing changes');
    assert.deepEqual(mergePick(cur, { model: 'a b' }, known), cur, 'bad model: nothing changes');
    assert.deepEqual(mergePick(undefined, { model: 'opus' }, known), {}, 'no model without an agent');
    assert.deepEqual(mergePick(undefined, 'x', known), {});
  });
});
