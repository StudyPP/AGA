import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { addressToUrl, canonUrl, isLocalUrl, looksLikeUrl, normalizeUrl, previewUrl, sameUrl, strongUrl, urlTabLabel } from '../web/src/browserUrl.ts';

describe('browser url helpers', () => {
  it('recognises urls and bare hosts', () => {
    for (const s of ['https://example.com', 'localhost', 'localhost:5173', 'localhost:5173/a?b=1', '127.0.0.1:8080', '[::1]:3000', 'example.com', 'a.b.c/path', ' example.com ']) {
      assert.ok(looksLikeUrl(s), s);
    }
    for (const s of ['', 'hello', 'two words.com', 'localhostfoo', 'npm run dev']) assert.ok(!looksLikeUrl(s), s);
  });

  it('tells sure urls from names that could be files', () => {
    for (const s of ['https://example.com', 'http://x', 'localhost', 'localhost:5173', 'example.com:8080', 'example.com:8080/a', '127.0.0.1', '127.0.0.1/a', 'localhost/x?y', '[::1]:3000']) {
      assert.equal(strongUrl(s), true, s);
    }
    for (const s of ['README.md', 'SidePanel.tsx', 'package.json', 'example.com', 'a.b.c/path', 'hello', '', 'localhost.pem', 'localhost-key.pem', 'localhostfoo.md', '127.0.0.1.log']) {
      assert.equal(strongUrl(s), false, s);
    }
  });

  it('adds http:// when missing', () => {
    assert.equal(normalizeUrl('localhost:5173'), 'http://localhost:5173');
    assert.equal(normalizeUrl(' https://x.dev/a '), 'https://x.dev/a');
    assert.equal(normalizeUrl('HTTP://X.dev'), 'HTTP://X.dev');
  });

  it('turns address bar input into a url or null', () => {
    assert.equal(addressToUrl('localhost:5173'), 'http://localhost:5173');
    assert.equal(addressToUrl('https://example.com/x'), 'https://example.com/x');
    assert.equal(addressToUrl('not a url'), null);
    assert.equal(addressToUrl('file:///etc/passwd'), null);
    assert.equal(addressToUrl('javascript:alert(1)'), null);
  });

  it('detects local dev server links', () => {
    for (const u of ['http://localhost:5173/', 'https://127.0.0.1:8443/x', 'http://0.0.0.0:3000', 'http://[::1]:4000/', 'http://app.localhost:3000', 'http://127.0.1.1']) {
      assert.ok(isLocalUrl(u), u);
    }
    for (const u of ['https://example.com', 'http://localhost.example.com', 'ftp://localhost', 'localhost:5173', 'http://192.168.1.2:3000']) {
      assert.ok(!isLocalUrl(u), u);
    }
  });

  it('rewrites 0.0.0.0 to localhost', () => {
    assert.equal(previewUrl('http://0.0.0.0:3000/a?b'), 'http://localhost:3000/a?b');
    assert.equal(previewUrl('http://127.0.0.1:3000/'), 'http://127.0.0.1:3000/');
    assert.equal(previewUrl('nonsense'), 'nonsense');
    // 和网页加载后报回来的写法一致
    assert.equal(previewUrl('http://localhost:5173'), 'http://localhost:5173/');
  });

  it('treats the same page written two ways as one tab', () => {
    assert.ok(sameUrl('http://localhost:5173', 'http://localhost:5173/'));
    assert.ok(sameUrl('HTTP://LocalHost:5173/a', 'http://localhost:5173/a'));
    assert.ok(!sameUrl('http://localhost:5173/a', 'http://localhost:5173/b'));
    assert.equal(canonUrl(normalizeUrl('localhost:5173')), 'http://localhost:5173/');
    assert.equal(canonUrl('nonsense'), 'nonsense');
  });

  it('labels tabs by title, else by url', () => {
    assert.equal(urlTabLabel('http://localhost:5173/', 'My App'), 'My App');
    assert.equal(urlTabLabel('http://localhost:5173/', '  '), 'localhost:5173');
    assert.equal(urlTabLabel('https://example.com/docs'), 'example.com/docs');
  });
});
