import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { diffStat, fullDiff, gitInfo } from '../server/git.ts';
import { makeRepo, tempDir } from './helpers.ts';

describe('diffStat', () => {
  it('counts added and removed lines per file, ignoring the file headers', () => {
    const diff = [
      'diff --git a/a.js b/a.js',
      'index 1..2 100644',
      '--- a/a.js',
      '+++ b/a.js',
      '@@ -1,2 +1,3 @@',
      '-old',
      '+new',
      '+more',
      ' same',
      'diff --git a/dir/b.txt b/dir/b.txt',
      '--- a/dir/b.txt',
      '+++ b/dir/b.txt',
      '-gone',
    ].join('\n');
    assert.deepEqual(diffStat(diff), [
      { path: 'a.js', added: 2, removed: 1 },
      { path: 'dir/b.txt', added: 0, removed: 1 },
    ]);
  });

  it('returns nothing for an empty diff', () => {
    assert.deepEqual(diffStat(''), []);
  });
});

describe('git', () => {
  it('reports a repository and its branch', async () => {
    const repo = makeRepo();
    const info = await gitInfo(repo);
    assert.equal(info.isGit, true);
    assert.ok(info.branch, 'branch name is known');
  });

  it('reports a plain folder as not a repository', async () => {
    assert.deepEqual(await gitInfo(tempDir()), { isGit: false });
  });

  it('includes both modified tracked files and new untracked files', async () => {
    const repo = makeRepo({ 'refund.js': 'const refunds = [];\n' });
    writeFileSync(join(repo, 'refund.js'), 'const refunds = [];\nconst results = new Map();\n');
    writeFileSync(join(repo, 'new.js'), 'export {};\n');
    const diff = await fullDiff(repo);
    assert.match(diff, /\+const results = new Map\(\);/);
    assert.match(diff, /new\.js/);
    assert.deepEqual(diffStat(diff).map((f) => f.path).sort(), ['new.js', 'refund.js']);
  });

  it('returns an empty diff for a clean working tree', async () => {
    assert.equal((await fullDiff(makeRepo())).trim(), '');
  });
});
