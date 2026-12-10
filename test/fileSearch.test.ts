import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Message } from '../shared/types.ts';
import { dirName, rankFiles, searchItems, touchedOrder } from '../web/src/fileSearch.ts';

const f = (...paths: string[]) => paths.map((path) => ({ path }));
const names = (xs: { path: string }[]) => xs.map((x) => x.path);

describe('new tab file search', () => {
  it('ranks name prefix, then name contains, then path contains', () => {
    const files = f('docs/readme-old/notes.txt', 'src/side/panel.ts', 'web/src/SidePanel.tsx', 'a/MySidePanel.tsx', 'SidePanel.md', 'side.txt');
    assert.deepEqual(names(rankFiles(files, 'side')), [
      // 文件名开头匹配：路径短的在前
      'side.txt', 'SidePanel.md', 'web/src/SidePanel.tsx',
      // 文件名包含
      'a/MySidePanel.tsx',
      // 只有路径包含
      'src/side/panel.ts',
    ]);
  });

  it('is case-insensitive, trims the query and breaks ties alphabetically', () => {
    assert.deepEqual(names(rankFiles(f('b/Readme.md', 'a/README.md'), '  readme ')), ['a/README.md', 'b/Readme.md']);
    assert.deepEqual(rankFiles(f('a.ts'), '   '), []);
    assert.deepEqual(rankFiles(f('a.ts'), 'zzz'), []);
  });

  it('keeps only the top results', () => {
    const many = Array.from({ length: 100 }, (_, i) => ({ path: `f${String(i).padStart(3, '0')}.ts` }));
    assert.equal(rankFiles(many, 'f').length, 40);
    assert.equal(rankFiles(many, 'f', 5).length, 5);
    assert.equal(rankFiles(many, 'f')[0].path, 'f000.ts');
  });

  it('lists touched files newest run first, each once', () => {
    const agent = (files: { path: string; status: 'new' | 'modified' }[]) => ({ kind: 'agent', files }) as unknown as Message;
    const msgs = [
      agent([{ path: 'a.ts', status: 'new' }, { path: 'b.ts', status: 'modified' }]),
      { kind: 'user', text: 'hi' } as unknown as Message,
      agent([{ path: 'c.ts', status: 'new' }, { path: 'a.ts', status: 'modified' }]),
      { kind: 'agent' } as unknown as Message,
    ];
    assert.deepEqual(touchedOrder(msgs), ['c.ts', 'a.ts', 'b.ts']);
    assert.deepEqual(touchedOrder([]), []);
  });

  it('gives the parent folder', () => {
    assert.equal(dirName('web/src/SidePanel.tsx'), 'web/src');
    assert.equal(dirName('README.md'), '');
  });

  it('puts file matches before a name that only might be a url', () => {
    const readme = f('README.md');
    assert.deepEqual(searchItems('README.md', readme, false), [{ kind: 'file', path: 'README.md' }, { kind: 'url' }]);
    // 文件还没查完：先不给网址，回车不会打开 http://README.md
    assert.deepEqual(searchItems('README.md', [], true), []);
    assert.deepEqual(searchItems('example.com', [], false), [{ kind: 'url' }]);
    // 明确是网址的放最前
    assert.deepEqual(searchItems('localhost:5173', readme, true), [{ kind: 'url' }, { kind: 'file', path: 'README.md' }]);
    assert.deepEqual(searchItems('localhost.pem', f('localhost.pem'), false), [{ kind: 'file', path: 'localhost.pem' }, { kind: 'url' }]);
    // 不像网址：只有文件
    assert.deepEqual(searchItems('side', f('side.txt'), false), [{ kind: 'file', path: 'side.txt' }]);
    assert.deepEqual(searchItems('  ', readme, false), []);
  });
});
