import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AgentMessage, GitEntry, GitStatus, Message } from '../shared/types.ts';
import { changeTotals, fmtCount, lastDiffStat } from '../web/src/git/changeTotals.ts';

const e = (path: string, x: Partial<GitEntry> = {}): GitEntry => ({ path, code: 'M', ...x } as GitEntry);
const status = (x: Partial<GitStatus> = {}): GitStatus => ({
  isGit: true, top: '/repo', prefix: '', branch: { head: 'main', oid: 'abc' } as GitStatus['branch'],
  staged: [], unstaged: [], untracked: [], conflicts: [], truncated: false, total: 0,
  hasRemote: false, headPushed: false, canUndo: false, busy: false, ...x,
});
const agent = (id: string, diffStat?: { path: string; added: number; removed: number }[]): Message =>
  ({ kind: 'agent', id, agent: 'cc', status: 'done', text: '', at: 1, ...(diffStat ? { diffStat } : {}) } as unknown as AgentMessage);

describe('header change totals', () => {
  it('sums staged and unstaged lines, counting a path in both lists twice for lines but once for files', () => {
    const t = changeTotals(status({
      staged: [e('a.ts', { add: 3, del: 1 }), e('b.ts', { add: 2 })],
      unstaged: [e('a.ts', { add: 4, del: 2 })],
    }));
    assert.deepEqual(t, { files: 2, add: 9, del: 3, conflicts: 0, more: false });
  });

  it('skips binary files in the line counts but still counts them as files', () => {
    const t = changeTotals(status({ unstaged: [e('logo.png', { binary: true, add: 99, del: 99 }), e('x.ts', { add: 1 })] }));
    assert.deepEqual([t?.files, t?.add, t?.del], [2, 1, 0]);
  });

  it('counts each path once across staged, unstaged, untracked and conflicts', () => {
    const t = changeTotals(status({
      staged: [e('a')], unstaged: [e('a'), e('b')], untracked: [e('c')], conflicts: [e('b'), e('d')],
    }));
    assert.equal(t?.files, 4);
    assert.equal(t?.conflicts, 2);
  });

  it('new files only: 0/0 with the file count, filled from the last run’s diffStat with or without a prefix', () => {
    const only = changeTotals(status({ untracked: [e('new1.ts'), e('new2.ts')] }));
    assert.deepEqual(only, { files: 2, add: 0, del: 0, conflicts: 0, more: false });
    const stat = [{ path: 'new1.ts', added: 10, removed: 0 }, { path: 'other.ts', added: 5, removed: 5 }];
    assert.equal(changeTotals(status({ untracked: [e('new1.ts'), e('new2.ts')] }), stat)?.add, 10);
    // 项目是仓库里的子目录：git 给的路径带着 prefix，diffStat 的不带
    const sub = changeTotals(status({ prefix: 'app/', untracked: [e('app/new1.ts')] }), stat);
    assert.deepEqual([sub?.add, sub?.del], [10, 0]);
    // 只给未跟踪的补行数，改过的文件用 git 自己的
    assert.equal(changeTotals(status({ unstaged: [e('other.ts', { add: 1, del: 1 })] }), stat)?.add, 1);
  });

  it('truncated status sets more', () => {
    assert.equal(changeTotals(status({ truncated: true, unstaged: [e('a')] }))?.more, true);
  });

  it('is null when not a repo or not read yet', () => {
    assert.equal(changeTotals(null), null);
    assert.equal(changeTotals(undefined), null);
    assert.equal(changeTotals({ isGit: false }), null);
  });

  it('a clean repo has no files', () => {
    assert.deepEqual(changeTotals(status()), { files: 0, add: 0, del: 0, conflicts: 0, more: false });
  });

  it('lastDiffStat takes the newest agent message with diffStat and never sums', () => {
    const msgs: Message[] = [
      agent('1', [{ path: 'a', added: 5, removed: 0 }]),
      agent('2', [{ path: 'b', added: 1, removed: 1 }]),
      agent('3'),
      { kind: 'user', id: 'u', text: 'hi', at: 2 } as Message,
    ];
    assert.deepEqual(lastDiffStat(msgs), [{ path: 'b', added: 1, removed: 1 }]);
    assert.equal(lastDiffStat([]), undefined);
    assert.equal(lastDiffStat([agent('x')]), undefined);
  });

  it('formats counts compactly', () => {
    assert.equal(fmtCount(0), '0');
    assert.equal(fmtCount(999), '999');
    assert.equal(fmtCount(1000), '1k');
    assert.equal(fmtCount(1234), '1.2k');
    assert.equal(fmtCount(9999), '9.9k');
    assert.equal(fmtCount(10000), '10k');
    assert.equal(fmtCount(12345), '12k');
  });
});
