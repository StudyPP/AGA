import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { cleanPin, pinId, pinsOf, samePin } from '../shared/panelPins.ts';

describe('panel pins', () => {
  it('gives the same id to the same page written two ways', () => {
    assert.equal(pinId({ kind: 'url', url: 'http://localhost:5173' }), pinId({ kind: 'url', url: 'http://localhost:5173/' }));
    assert.equal(pinId({ kind: 'url', url: 'HTTP://LOCALHOST:5173/a' }), 'u:http://localhost:5173/a');
    assert.equal(pinId({ kind: 'file', path: 'docs/a.md' }), 'f:docs/a.md');
    assert.ok(samePin({ kind: 'url', url: 'http://x', title: 'A' }, { kind: 'url', url: 'http://x/' }));
    assert.ok(!samePin({ kind: 'file', path: 'a' }, { kind: 'file', path: 'b' }));
  });

  it('rejects unsafe or unknown pins', () => {
    for (const path of ['/x', 'C:\\x', 'c:x', '\\\\srv\\x', '\\x', '../x', 'a/../b', 'a\\..\\b', 'a\nb', 'a\u0000', '', 'x'.repeat(1025)]) {
      assert.equal(cleanPin({ kind: 'file', path }), null, JSON.stringify(path));
    }
    assert.equal(cleanPin({ kind: 'file', path: 5 }), null);
    for (const url of ['file:///etc/passwd', 'javascript:alert(1)', 'data:text/html,hi', 'not a url', `http://x/${'a'.repeat(2048)}`]) {
      assert.equal(cleanPin({ kind: 'url', url }), null, url.slice(0, 40));
    }
    for (const x of [null, 'x', [], { kind: 'folder', path: 'a' }, { path: 'a' }]) assert.equal(cleanPin(x), null);
  });

  it('cleans what it keeps', () => {
    assert.deepEqual(cleanPin({ kind: 'file', path: 'src/a.ts', extra: 1 }), { kind: 'file', path: 'src/a.ts' });
    assert.deepEqual(cleanPin({ kind: 'url', url: 'http://user:pass@localhost:8888/tree?token=abc' }), { kind: 'url', url: 'http://localhost:8888/tree?token=abc' });
    assert.deepEqual(cleanPin({ kind: 'url', url: 'https://example.com', title: '  Hello  ' }), { kind: 'url', url: 'https://example.com/', title: 'Hello' });
    const long = cleanPin({ kind: 'url', url: 'https://example.com/', title: 'x'.repeat(300) });
    assert.equal(long?.kind === 'url' && long.title?.length, 120);
    assert.deepEqual(cleanPin({ kind: 'url', url: 'https://example.com/', title: '   ' }), { kind: 'url', url: 'https://example.com/' });
  });

  it('reads a project list defensively', () => {
    const settings = { panelPins: { '/p': [{ kind: 'file', path: 'a' }, { kind: 'file', path: '/abs' }, { kind: 'file', path: 'a' }, { kind: 'url', url: 'http://x' }] } } as any;
    assert.deepEqual(pinsOf(settings, '/p'), [{ kind: 'file', path: 'a' }, { kind: 'url', url: 'http://x/' }]);
    assert.deepEqual(pinsOf(settings, '/q'), []);
    assert.deepEqual(pinsOf({ panelPins: { '/p': 'x' } } as any, '/p'), []);
    assert.deepEqual(pinsOf({}, 'toString'), []);
    assert.deepEqual(pinsOf(undefined, '/p'), []);
  });
});
