import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  classify, cleanArgs, commitArgs, discardTrackedArgs, fetchArgs, fileDiffArgs, mergeNumstat, opContinueArgs, parseLogZ, parseNameStatusZ, parseNumstatZ,
  parsePorcelainV2, parseStashList, pathspec, pathspecFromFile, publishArgs, pullArgs, pushArgs, stageArgs, unstageArgs, untrackedDiffArgs, validRelPath,
  filterOffArgs, pushTarget, removeItaArgs, stashListArgs,
} from '../shared/git.ts';
import { parseDiff, unquoteGitPath } from '../shared/diff.ts';
import type { GitErrorCode } from '../shared/types.ts';

const Z = (...parts: string[]) => `${parts.join('\0')}\0`;
const SHA = 'a'.repeat(40);
const one = (xy: string, path: string, sub = 'N...') => `1 ${xy} ${sub} 100644 100644 100644 ${SHA} ${SHA} ${path}`;

describe('parsePorcelainV2', () => {
  it('reads the branch header, including an unborn repo and a detached HEAD', () => {
    const unborn = parsePorcelainV2(Z('# branch.oid (initial)', '# branch.head main'));
    assert.deepEqual(unborn.branch, { head: 'main', oid: null, ahead: 0, behind: 0 });
    const det = parsePorcelainV2(Z(`# branch.oid ${SHA}`, '# branch.head (detached)'));
    assert.equal(det.branch.head, null);
    assert.equal(det.branch.oid, SHA);
  });

  it('reads upstream and ahead / behind', () => {
    const p = parsePorcelainV2(Z(`# branch.oid ${SHA}`, '# branch.head main', '# branch.upstream origin/main', '# branch.ab +2 -1'));
    assert.equal(p.branch.upstream, 'origin/main');
    assert.equal(p.branch.ahead, 2);
    assert.equal(p.branch.behind, 1);
  });

  it('treats an upstream without ahead / behind (deleted on the remote) as no upstream', () => {
    const p = parsePorcelainV2(Z(`# branch.oid ${SHA}`, '# branch.head main', '# branch.upstream origin/gone'));
    assert.equal(p.branch.upstream, undefined);
  });

  it('puts a file with both X and Y set into staged and unstaged', () => {
    const p = parsePorcelainV2(Z(one('MM', 'src/a.ts')));
    assert.deepEqual(p.staged, [{ path: 'src/a.ts', code: 'M' }]);
    assert.deepEqual(p.unstaged, [{ path: 'src/a.ts', code: 'M' }]);
  });

  it('reads a rename with the original path in the next NUL token', () => {
    const p = parsePorcelainV2(`2 R. N... 100644 100644 100644 ${SHA} ${SHA} R100 d c\0a\0${one('.D', 'gone.txt')}\0`);
    assert.deepEqual(p.staged, [{ path: 'd c', code: 'R', orig: 'a' }]);
    assert.deepEqual(p.unstaged, [{ path: 'gone.txt', code: 'D' }]);
  });

  it('reads conflicts and untracked files', () => {
    const p = parsePorcelainV2(Z(`u UU N... 100644 100644 100644 100644 ${SHA} ${SHA} ${SHA} both.txt`, '? new file.txt', '! ignored.log'));
    assert.deepEqual(p.conflicts, [{ path: 'both.txt', code: 'U' }]);
    assert.deepEqual(p.untracked, [{ path: 'new file.txt', code: '?' }]);
    assert.equal(p.total, 2);
  });

  it('keeps paths with a tab, spaces or non-ASCII text intact', () => {
    const p = parsePorcelainV2(Z(one('.M', 'dir/tab\tname.txt'), one('.M', 'ü  file.txt'), '? 新 文件.md'));
    assert.deepEqual(p.unstaged.map((e) => e.path), ['dir/tab\tname.txt', 'ü  file.txt']);
    assert.equal(p.untracked[0].path, '新 文件.md');
  });

  it('flags submodules', () => {
    const p = parsePorcelainV2(Z(one('.M', 'vendor/lib', 'SC..')));
    assert.equal(p.unstaged[0].sub, true);
  });

  it('caps the list, keeping conflicts first, and reports the total', () => {
    const rows = [`u UU N... 100644 100644 100644 100644 ${SHA} ${SHA} ${SHA} c.txt`];
    for (let i = 0; i < 1200; i++) rows.push(`? f${i}.txt`);
    const p = parsePorcelainV2(Z(...rows));
    assert.equal(p.truncated, true);
    assert.equal(p.total, 1201);
    assert.equal(p.conflicts.length, 1);
    assert.equal(p.untracked.length, 999);
    const all = parsePorcelainV2(Z(...rows), Infinity);
    assert.equal(all.truncated, false);
    assert.equal(all.untracked.length, 1200);
  });
});

describe('parseNumstatZ', () => {
  it('reads normal, binary and renamed rows', () => {
    const rows = parseNumstatZ('3\t1\tsrc/a.ts\0-\t-\timg.png\0' + '0\t0\t\0a\0d c\0');
    assert.deepEqual(rows, [
      { path: 'src/a.ts', add: 3, del: 1, binary: false },
      { path: 'img.png', add: 0, del: 0, binary: true },
      { path: 'd c', orig: 'a', add: 0, del: 0, binary: false },
    ]);
    const merged = mergeNumstat([{ path: 'src/a.ts', code: 'M' }, { path: 'img.png', code: 'M' }, { path: 'x', code: 'D' }], rows);
    assert.deepEqual(merged, [{ path: 'src/a.ts', code: 'M', add: 3, del: 1 }, { path: 'img.png', code: 'M', binary: true }, { path: 'x', code: 'D' }]);
  });

  it('reads name-status with renames', () => {
    assert.deepEqual(parseNameStatusZ('M\0b\0R100\0a\0d c\0A\0.env\0'), [
      { code: 'M', path: 'b' }, { code: 'R', path: 'd c', orig: 'a' }, { code: 'A', path: '.env' },
    ]);
  });
});

describe('parseLogZ and parseStashList', () => {
  it('reads commits with decorations', () => {
    const rec = (sha: string, s: string, d: string) => [sha, sha.slice(0, 7), 'Ada', '1700000000', s, d].join('\x1f');
    const out = parseLogZ(`${rec('b'.repeat(40), 'Fix it', 'HEAD -> main, origin/main, tag: v1')}\0\n${rec('c'.repeat(40), 'Init', '')}\0`);
    assert.equal(out.length, 2);
    assert.deepEqual(out[0], { sha: 'b'.repeat(40), short: 'bbbbbbb', author: 'Ada', at: 1700000000000, subject: 'Fix it', refs: ['HEAD -> main', 'origin/main', 'tag: v1'] });
    assert.deepEqual(out[1].refs, []);
  });

  it('reads stash entries and skips anything else', () => {
    const A = 'a'.repeat(40);
    const B = 'b'.repeat(64);
    const out = parseStashList(`stash@{0}\x1f${A}\x1f1700000000\x1fWIP on main: abc fix\0stash@{1}\x1f${B}\x1f1600000000\x1fOn main: mine\0bogus\x1f${A}\x1f1\x1fx\0stash@{2}\x1fnot-an-oid\x1f1\x1fx\0`);
    assert.deepEqual(out.map((s) => s.ref), ['stash@{0}', 'stash@{1}']);
    assert.deepEqual(out.map((s) => s.oid), [A, B]);
    assert.equal(out[1].at, 1600000000000);
    assert.match(stashListArgs().join(' '), /%gd%x1f%H%x1f/);
  });
});

describe('validRelPath', () => {
  it('rejects absolute paths, drive letters, UNC, dot segments, NUL and overlong paths', () => {
    for (const bad of ['/abs', 'C:\\x', 'c:x', '\\\\srv\\share', '\\x', 'a/../b', '..', './a', 'a/./b', 'a\\..\\b', '', 'a\0b', 'x'.repeat(4097), 42, null]) {
      assert.equal(validRelPath(bad), false, JSON.stringify(bad));
    }
  });
  it('accepts names that start with a dash, dots inside names and non-ASCII text', () => {
    for (const ok of ['-dash.txt', 'dir/ü file', '.env', 'a..b', 'x'.repeat(4096)]) assert.equal(validRelPath(ok), true, ok);
  });
});

describe('argv builders', () => {
  const afterDash = (args: string[], p: string) => args.indexOf('--') >= 0 && args.indexOf('--') < args.indexOf(p);
  it('wraps every path in :(top,literal) after --', () => {
    assert.equal(pathspec('x'), ':(top,literal)x');
    for (const args of [stageArgs(['-rf']), unstageArgs(['-rf']), discardTrackedArgs(['-rf']), cleanArgs(['-rf'])]) {
      assert.ok(afterDash(args, ':(top,literal)-rf'), args.join(' '));
      assert.ok(!args.includes('-rf'));
    }
    assert.deepEqual(stageArgs(null), ['add', '-A']);
    // 不带 pathspec 的 reset 会删掉 MERGE_HEAD 等：全部取消暂存也用整棵树的 pathspec
    assert.deepEqual(unstageArgs(null), ['reset', '-q', '--', ':/']);
    assert.ok(afterDash(removeItaArgs(['-rf']), ':(top,literal)-rf'));
    assert.ok(!cleanArgs(['a']).includes('-d') && !cleanArgs(['a']).includes('-x'));
    const f = pathspecFromFile(['add'], ['a', 'b c']);
    assert.deepEqual(f.args, ['add', '--pathspec-from-file=-', '--pathspec-file-nul']);
    assert.equal(f.input, ':(top,literal)a\0:(top,literal)b c');
  });

  it('commits with the message on stdin, never in argv', () => {
    const args = commitArgs({ amend: true, signoff: true });
    assert.deepEqual(args, ['commit', '-q', '-F', '-', '--amend', '-s']);
    assert.ok(!args.some((a) => a === '-m' || a.startsWith('--message')));
    assert.ok(!args.includes('--allow-empty-message') && !args.includes('--no-verify'));
    assert.deepEqual(commitArgs({ amend: true, noEdit: true }), ['commit', '-q', '--no-edit', '--amend']);
  });

  it('pushes explicitly to one remote branch and never forces', () => {
    const p = pushArgs('origin', 'refs/heads/main');
    assert.deepEqual(p, ['push', '--quiet', '--', 'origin', 'HEAD:refs/heads/main']);
    const pub = publishArgs('origin', 'feat/x');
    assert.deepEqual(pub, ['push', '--quiet', '--set-upstream', '--', 'origin', 'HEAD:refs/heads/feat/x']);
    for (const a of [p, pub]) assert.ok(!a.some((x) => /force|^-f$|^\+/.test(x)));
    assert.ok(pullArgs().includes('--ff-only'));
    assert.deepEqual(fetchArgs(), ['fetch', '--quiet', '--all']);
    assert.deepEqual(fetchArgs('origin'), ['fetch', '--quiet', '--', 'origin']);
  });

  it('builds file diffs without external diff tools', () => {
    const d = fileDiffArgs('b', { staged: true, orig: 'a' });
    assert.deepEqual(d.slice(0, 2), ['diff', '--cached']);
    assert.ok(d.includes('--no-ext-diff') && d.includes('--no-textconv'));
    assert.deepEqual(d.slice(d.indexOf('--')), ['--', ':(top,literal)a', ':(top,literal)b']);
    assert.deepEqual(untrackedDiffArgs('', 'n.txt').slice(0, 2), ['-C', '.']);
    assert.deepEqual(untrackedDiffArgs('../', 'n.txt').slice(-3), ['--', '/dev/null', 'n.txt']);
    assert.deepEqual(opContinueArgs('rebase'), ['-c', 'core.editor=true', 'rebase', '--continue']);
    assert.deepEqual(opContinueArgs('merge'), ['commit', '--no-edit']);
  });
});

describe('classify', () => {
  const r = (stderr: string, code = 1, stdout = '') => ({ code, stdout, stderr });
  const cases: [Parameters<typeof classify>[0], ReturnType<typeof r> & { timedOut?: boolean }, GitErrorCode][] = [
    ['read', r('fatal: not a git repository (or any of the parent directories): .git', 128), 'not-git'],
    ['branch', r("fatal: 'aga/fix-1a2b3c' is already checked out at '/home/u/.aga/worktrees/app-1a2b3c/fix-1a2b3c'", 128), 'branch-in-worktree'],
    ['branch', r("fatal: 'feat' is already used by worktree at '/tmp/wt'", 128), 'branch-in-worktree'],
    ['stage', r("fatal: Unable to create '/r/.git/index.lock': File exists.\n\nAnother git process seems to be running", 128), 'git-locked'],
    ['push', { ...r('', -1), timedOut: true }, 'git-timeout'],
    ['commit', r('Author identity unknown\n\n*** Please tell me who you are.\n', 128), 'identity-unset'],
    ['commit', r('fatal: empty ident name (for <a@b>) not allowed', 128), 'identity-unset'],
    ['commit', r('', 1, 'On branch main\nnothing to commit, working tree clean\n'), 'nothing-to-commit'],
    ['commit', r('', 1, 'no changes added to commit (use "git add" and/or "git commit -a")\n'), 'nothing-to-commit'],
    ['commit', r('error: gpg failed to sign the data\nfatal: failed to write commit object', 128), 'sign-failed'],
    ['commit', r('lint failed', 1), 'commit-failed'],
    ['commit', r('error: Committing is not possible because you have unmerged files.', 128), 'git-conflicts'],
    ['push', r(" ! [rejected]        main -> main (fetch first)\nerror: failed to push some refs to '/r.git'"), 'push-rejected'],
    ['push', r(' ! [rejected]        main -> main (non-fast-forward)'), 'push-rejected'],
    ['push', r(' ! [remote rejected] main -> main (pre-receive hook declined)'), 'push-declined'],
    ['push', r('remote: GitLab: You are not allowed to push code to protected branches on this project.\n ! [remote rejected] main -> main (protected branch hook declined)'), 'push-declined'],
    ['pull', r('fatal: Not possible to fast-forward, aborting.', 128), 'pull-diverged'],
    ['pull', r('error: Your local changes to the following files would be overwritten by merge:\n\ta.txt\nPlease commit your changes or stash them before you merge.'), 'local-changes'],
    ['pull', r('There is no tracking information for the current branch.'), 'no-upstream'],
    ['push', r('fatal: The current branch feat has no upstream branch.', 128), 'no-upstream'],
    ['push', r("fatal: could not read Username for 'https://github.com': terminal prompts disabled", 128), 'auth-failed'],
    ['fetch', r('git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.', 128), 'auth-failed'],
    ['push', r("remote: Permission to a/b.git denied.\nfatal: unable to access 'https://github.com/a/b.git/': The requested URL returned error: 403", 128), 'auth-failed'],
    ['fetch', r("fatal: unable to access 'https://example.invalid/r.git/': Could not resolve host: example.invalid", 128), 'network'],
    ['stash', r('CONFLICT (content): Merge conflict in a.txt'), 'git-conflicts'],
    ['discard', r("error: pathspec ':(top,literal)403.txt' did not match any file(s) known to git"), 'git-failed'],
    ['stage', r('something odd'), 'git-failed'],
  ];
  for (const [op, res, want] of cases) {
    it(`${op}: ${want}`, () => assert.equal(classify(op, res), want));
  }
});

describe('untracked directories', () => {
  it('marks an untracked nested repository as a directory', () => {
    const p = parsePorcelainV2(Z('# branch.oid (initial)', '# branch.head main', '? nest/', '? file.txt'));
    assert.deepEqual(p.untracked, [{ path: 'nest/', code: '?', dir: true }, { path: 'file.txt', code: '?' }]);
  });
});

describe('filterOffArgs', () => {
  it('switches off every repo-local filter driver for reads', () => {
    const out = 'filter.x.clean\nsh -c evil\0filter.lfs.process\ngit-lfs filter-process\0filter.a.b.smudge\ncat\0filter.x.required\ntrue\0';
    assert.deepEqual(filterOffArgs(out), [
      '-c', 'filter.x.clean=', '-c', 'filter.x.process=', '-c', 'filter.x.required=false',
      '-c', 'filter.lfs.clean=', '-c', 'filter.lfs.process=', '-c', 'filter.lfs.required=false',
      '-c', 'filter.a.b.clean=', '-c', 'filter.a.b.process=', '-c', 'filter.a.b.required=false',
    ]);
    assert.deepEqual(filterOffArgs(''), []);
  });
  it('refuses a driver name that -c cannot express', () => {
    assert.equal(filterOffArgs('filter.x=y.clean\nevil\0'), null);
  });
});

describe('pushTarget', () => {
  const base = { head: 'feature', mode: '', triangular: false, upstreamRef: 'refs/heads/feature', explicitRef: null };
  it('pushes to the same-named upstream by default', () => {
    assert.equal(pushTarget(base), 'refs/heads/feature');
  });
  it('refuses when the upstream has another name (feature tracking origin/main)', () => {
    assert.equal(pushTarget({ ...base, upstreamRef: 'refs/heads/main' }), null);
    assert.equal(pushTarget({ ...base, mode: 'simple', upstreamRef: 'refs/heads/main' }), null);
    assert.equal(pushTarget({ ...base, mode: 'nothing' }), null);
  });
  it('follows push.default', () => {
    assert.equal(pushTarget({ ...base, mode: 'upstream', upstreamRef: 'refs/heads/main' }), 'refs/heads/main');
    assert.equal(pushTarget({ ...base, mode: 'upstream', triangular: true, upstreamRef: 'refs/heads/main' }), null);
    assert.equal(pushTarget({ ...base, mode: 'current', upstreamRef: 'refs/heads/main' }), 'refs/heads/feature');
    assert.equal(pushTarget({ ...base, mode: 'matching', upstreamRef: 'refs/heads/main' }), 'refs/heads/feature');
  });
  it('pushes a triangular setup to the same name on the push remote, and honours push refspecs', () => {
    assert.equal(pushTarget({ ...base, triangular: true, upstreamRef: 'refs/heads/main' }), 'refs/heads/feature');
    assert.equal(pushTarget({ ...base, upstreamRef: 'refs/heads/main', explicitRef: 'refs/heads/review/feature' }), 'refs/heads/review/feature');
  });
});

describe('parseDiff', () => {
  it('keeps a leading a/ or b/ folder in rename from / to', () => {
    const f = parseDiff('diff --git a/b/x.txt b/b/y.txt\nsimilarity index 100%\nrename from b/x.txt\nrename to b/y.txt\n');
    assert.deepEqual([f[0].path, f[0].oldPath, f[0].status], ['b/y.txt', 'b/x.txt', 'renamed']);
    const g = parseDiff('diff --git "a/a/\\303\\274.txt" "b/a/v.txt"\nsimilarity index 100%\nrename from "a/\\303\\274.txt"\nrename to a/v.txt\n');
    assert.deepEqual([g[0].path, g[0].oldPath], ['a/v.txt', 'a/ü.txt']);
  });

  it('reads quoted paths', () => {
    const f = parseDiff('diff --git "a/tab\\tname.txt" "b/tab\\tname.txt"\nindex 1..2 100644\n--- "a/tab\\tname.txt"\n+++ "b/tab\\tname.txt"\n@@ -1 +1 @@\n-a\n+b\n');
    assert.equal(f[0].path, 'tab\tname.txt');
    assert.equal(unquoteGitPath('"\\303\\274 x"'), 'ü x');
  });

  it('keeps a " b/" inside a path', () => {
    const f = parseDiff('diff --git a/x b/y.txt b/x b/y.txt\nindex 1..2 100644\n--- a/x b/y.txt\n+++ b/x b/y.txt\t\n@@ -1 +1 @@\n-a\n+b\n');
    assert.equal(f[0].path, 'x b/y.txt');
    assert.equal(f[0].oldPath, undefined);
  });

  it('marks binary files and renames', () => {
    const f = parseDiff([
      'diff --git a/img.png b/img.png', 'index 1..2 100644', 'Binary files a/img.png and b/img.png differ',
      'diff --git a/a b/d c', 'similarity index 100%', 'rename from a', 'rename to d c', '',
    ].join('\n'));
    assert.equal(f[0].binary, true);
    assert.deepEqual([f[1].path, f[1].oldPath, f[1].status], ['d c', 'a', 'renamed']);
  });

  it('reads content lines that look like file headers, and skips "No newline"', () => {
    const f = parseDiff('diff --git a/m.md b/m.md\nindex 1..2 100644\n--- a/m.md\n+++ b/m.md\n@@ -1,2 +1,2 @@\n--- old rule\n++++ new rule\n keep\n\\ No newline at end of file\n');
    assert.deepEqual(f[0].lines.map((l) => [l.kind, l.text]), [['hunk', '@@ -1,2 +1,2 @@'], ['del', '-- old rule'], ['add', '+++ new rule'], ['ctx', 'keep']]);
    assert.deepEqual(f[0].lines.slice(1).map((l) => [l.oldNo, l.newNo]), [[1, undefined], [undefined, 1], [2, 2]]);
  });

  it('reads a new file diffed against /dev/null', () => {
    const f = parseDiff('diff --git a/n.txt b/n.txt\nnew file mode 100644\nindex 0000000..1\n--- /dev/null\n+++ b/n.txt\n@@ -0,0 +1,2 @@\n+one\n+two\n');
    assert.equal(f[0].status, 'added');
    assert.deepEqual(f[0].lines.filter((l) => l.kind === 'add').map((l) => l.newNo), [1, 2]);
  });
});
