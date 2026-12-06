import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { adoptPrompt, answerPrompt, crossReviewPrompt, fixPrompt, parseReview, reviewPrompt } from '../server/prompts.ts';

describe('parseReview', () => {
  it('reads a fenced json block', () => {
    const r = parseReview([
      'Here is my review:',
      '```json',
      '{"verdict":"changes","items":[{"severity":"must","file":"refund.js","line":6,"title":"null key","detail":"null is cached"}]}',
      '```',
    ].join('\n'));
    assert.deepEqual(r, {
      verdict: 'changes',
      items: [{ severity: 'must', file: 'refund.js', line: 6, title: 'null key', detail: 'null is cached' }],
    });
  });

  it('reads bare json without a code fence', () => {
    const r = parseReview('{"verdict":"pass","items":[]}');
    assert.deepEqual(r, { verdict: 'pass', items: [] });
  });

  it('returns null when there is no usable json', () => {
    assert.equal(parseReview('Looks good to me.'), null);
    assert.equal(parseReview('```json\n{not json}\n```'), null);
    assert.equal(parseReview('{"verdict":"pass"}'), null, 'items must be an array');
  });

  it('does not trust "pass" when a must-fix item is present', () => {
    const r = parseReview('{"verdict":"pass","items":[{"severity":"must","title":"bug"}]}');
    assert.equal(r?.verdict, 'changes');
  });

  it('treats an empty item list as pass even if the verdict says changes', () => {
    assert.equal(parseReview('{"verdict":"changes","items":[]}')?.verdict, 'pass');
  });

  it('normalises odd fields', () => {
    const r = parseReview('{"verdict":"changes","items":[{"severity":"high","title":"","detail":"long detail text","line":"abc"},{"severity":"must"}]}');
    assert.equal(r?.items.length, 1, 'items without title and detail are dropped');
    const [it0] = r!.items;
    assert.equal(it0.severity, 'suggest', 'unknown severity becomes suggest');
    assert.equal(it0.title, 'long detail text', 'missing title falls back to the detail');
    assert.equal(it0.line, undefined, 'non-numeric line is dropped');
    assert.equal(it0.file, undefined);
  });

  it('skips a non-review code block and uses the next one', () => {
    const r = parseReview('```diff\n+ a\n```\n```json\n{"verdict":"pass","items":[]}\n```');
    assert.equal(r?.verdict, 'pass');
  });
});

describe('prompts', () => {
  const diff = 'diff --git a/x b/x\n+hello';

  it('review prompt carries the task, the executor and the diff, in the chosen language', () => {
    const zh = reviewPrompt('zh', '加幂等键', 'cx', diff);
    assert.match(zh, /原始任务：加幂等键/);
    assert.match(zh, /Codex/);
    assert.match(zh, /\+hello/);
    assert.match(zh, /不要修改任何文件/);
    const en = reviewPrompt('en', 'add a key', 'cc', diff);
    assert.match(en, /Original task: add a key/);
    assert.match(en, /Claude Code/);
    assert.match(en, /Do not modify any files/);
  });

  it('review prompt truncates very large diffs', () => {
    const big = `diff --git a/x b/x\n${'+x\n'.repeat(40000)}`;
    const p = reviewPrompt('en', 't', 'cc', big);
    assert.ok(p.length < big.length);
    assert.match(p, /\[\.\.\.\]/);
  });

  it('fix prompt lists each item with severity and location', () => {
    const p = fixPrompt('zh', 'cc', [
      { id: '1', severity: 'must', title: 'null 键', detail: '会被缓存', file: 'refund.js', line: 6, state: 'open' },
      { id: '2', severity: 'suggest', title: '加过期时间', detail: '', state: 'open' },
    ]);
    assert.match(p, /Claude Code 审查了你的改动/);
    assert.match(p, /- \[必须修\] refund\.js:6 null 键: 会被缓存/);
    assert.match(p, /- \[建议\] 加过期时间$/m);
    assert.match(fixPrompt('en', 'ag', [{ id: '1', severity: 'must', title: 'x', detail: '', state: 'open' }]), /\[must fix\] x/);
  });

  it('read-only prompts forbid edits and shell commands', () => {
    assert.match(answerPrompt('zh', 'Q'), /^Q\n\n（只回答。不要修改任何文件，也不要运行命令/);
    assert.match(answerPrompt('en', 'Q'), /do not run shell commands/);
    const c = crossReviewPrompt('en', 'Q', [{ agent: 'cx', text: 'answer A' }]);
    assert.match(c, /### Codex\nanswer A/);
    assert.match(c, /do not run shell commands/);
  });

  it('adopt prompt asks the agent to implement its own plan', () => {
    assert.match(adoptPrompt('zh'), /按你上面提出的方案执行/);
    assert.match(adoptPrompt('en'), /implement the plan you proposed/);
  });
});

describe('goal levels and picks', () => {
  it('reads the level and the picked version', () => {
    const r = parseReview('```json\n{"verdict":"pass","level":2,"pick":"b","items":[]}\n```');
    assert.equal(r?.level, 2);
    assert.equal(r?.pick, 1);
  });
});
