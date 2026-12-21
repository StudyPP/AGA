import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { gitignoreMatcher, gitignoreSet } from '../shared/gitignore.ts';
import { touchedFiles } from '../server/files.ts';
import { parseNext, parseQuestion, parseTitle } from '../server/prompts.ts';

describe('.gitignore for the files a run touched', () => {
  it('follows the usual rules', () => {
    const ig = gitignoreMatcher([
      '# build output', '**/bin/', '**/obj/', 'artifacts/', '*.user', '/models', 'docs/*.tmp', 'logs/**', '!logs/keep.txt', 'out/', '!out/kept.txt', 'a?c.txt', 'x[0-9].log', '\\#hash',
    ].join('\n'));
    for (const p of ['tests/Speech.Smoke/bin/Debug/net10.0/System.Speech.dll', 'src/Helper.Core/obj/project.assets.json', 'bin/x', 'artifacts/a.zip',
      'src/App.csproj.user', 'models/m.onnx', 'docs/a.tmp', 'logs/a/b.txt', 'out/kept.txt', 'abc.txt', 'x1.log', '#hash']) assert.equal(ig(p), true, p);
    for (const p of ['src/Helper.Core/Control.cs', 'tests/Speech.Smoke/StoreChecks.cs', 'src/models/m.onnx', 'docs/sub/a.tmp', 'logs/keep.txt', 'binary.txt', 'src/bin.cs', 'abbc.txt', 'xa.log', 'HANDOFF.md'])
      assert.equal(ig(p), false, p);
    // 文件名规则也匹配文件夹（node_modules 这种），dir-only 规则不匹配同名文件
    const ig2 = gitignoreMatcher('node_modules\nbuild/\n');
    assert.equal(ig2('web/node_modules/x/index.js'), true);
    assert.equal(ig2('build'), false);
    assert.equal(ig2('build/a.js'), true);
    assert.equal(gitignoreMatcher('')('anything'), false);
  });

  it('leaves ignored files out before the limit', () => {
    const ig = gitignoreMatcher('**/bin/\n');
    const before = [{ path: 'src/a.cs', size: 1, mtime: 1 }];
    const after = [
      ...Array.from({ length: 40 }, (_, i) => ({ path: `src/bin/f${i}.dll`, size: 1, mtime: 2 })),
      { path: 'src/a.cs', size: 2, mtime: 2 }, { path: 'src/b.cs', size: 1, mtime: 2 },
    ];
    assert.deepEqual(touchedFiles(before, after, 30, ig).map((f) => `${f.status}:${f.path}`), ['new:src/b.cs', 'modified:src/a.cs']);
  });
});

describe('suggestion and title blocks', () => {
  it('takes out every block when a run replied more than once', () => {
    const text = 'First part.\n\n```aga-next\nAre the reviews back?\n```\n\nSecond part.\n\n```aga-next\nHow is it going?\n```';
    const n = parseNext(text)!;
    assert.equal(n.suggestion, 'How is it going?');
    assert.equal(n.text, 'First part.\n\nSecond part.');
    const ti = parseTitle('```aga-title\nSkydive plugin\n```\nHello\n```aga-title\nOther\n```')!;
    assert.equal(ti.title, 'Skydive plugin');
    assert.equal(ti.text, 'Hello');
  });

  it('leaves inline mentions and code blocks alone', () => {
    const text = 'Use the ```aga-next block like this: ```text```.\n\n```js\na\n\n\n\nb\n```\n\n```aga-next\nGo on\n```';
    const n = parseNext(text)!;
    assert.equal(n.suggestion, 'Go on');
    assert.equal(n.text, 'Use the ```aga-next block like this: ```text```.\n\n```js\na\n\n\n\nb\n```');
    const q = parseQuestion('A\n```aga-question\n{"question":"One?"}\n```\nB\n```aga-question\n{"question":"Two?","options":["x"]}\n```')!;
    assert.equal(q.question.question, 'Two?');
    assert.equal(q.text, 'A\n\nB');
  });
});

describe('.gitignore edge cases', () => {
  it('reads a BOM file, keeps tabs, skips rules too slow to match', () => {
    assert.equal(gitignoreMatcher('\uFEFFbin/\n')('a/bin/x.dll'), true);
    const slow = gitignoreMatcher('*a*a*a*a*a*a*a*a*b\nobj/\n');
    const t0 = Date.now();
    assert.equal(slow('src/' + 'a'.repeat(60) + 'c'), false);
    assert.equal(slow('src/obj/x'), true);
    assert.ok(Date.now() - t0 < 200);
    const t1 = Date.now();
    assert.equal(gitignoreMatcher('x' + ' '.repeat(200000) + 'y\n')('x'), false);
    assert.ok(Date.now() - t1 < 500);
  });

  it('a project in a subfolder uses the repository root rules', () => {
    const ig = gitignoreSet([{ prefix: '', text: '' }, { prefix: 'src/App/', text: '**/bin/\n/build-out/\n' }]);
    assert.equal(ig('bin/Debug/App.dll'), true);
    assert.equal(ig('Program.cs'), false);
    // 根目录那份里从根算的规则不会误伤子文件夹里的同名文件夹
    assert.equal(ig('build-out/x'), false);
  });
});

describe('to-do list formats', async () => {
  const { planFromAcp, planFromCodexPlan, MAX_PLAN_ITEMS } = await import('../shared/plan.ts');
  it('Codex app-server plan and ACP plan', () => {
    assert.deepEqual(planFromCodexPlan({ plan: [{ step: 'one', status: 'completed' }, { step: 'two', status: 'inProgress' }, { step: ' ', status: 'pending' }] }),
      [{ text: 'one', status: 'done' }, { text: 'two', status: 'active' }]);
    assert.deepEqual(planFromAcp({ entries: [{ content: 'x', status: 'in_progress', priority: 'high' }] }), [{ text: 'x', status: 'active' }]);
    assert.equal(planFromAcp({}), null);
    assert.equal(planFromCodexPlan({ plan: Array.from({ length: 50 }, (_, i) => ({ step: `s${i}`, status: 'pending' })) })!.length, MAX_PLAN_ITEMS);
  });
});
