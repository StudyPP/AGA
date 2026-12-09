import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { applySplices, attr, cleanText, find, is, NS, scan, textOf, XmlError } from '../server/officeEdit/xml.ts';
import {
  cellEditText, dateToSerial, formulaFromFile, formulaToFile, isDateFmt, parseCellInput, serialToText, textHunks, tokens,
} from '../shared/officeEdit.ts';

describe('office edit: XML scanner', () => {
  it('records offsets so a slice gives back the element', () => {
    const x = '<?xml version="1.0"?><!-- c --><a x="1>2" y=\'q\'><b/><c>t&amp;&lt;&#x41;&#66;</c></a>';
    const r = scan(x);
    const a = r.kids[0];
    assert.equal(a.name, 'a');
    assert.equal(x.slice(a.start, a.stop), '<a x="1>2" y=\'q\'><b/><c>t&amp;&lt;&#x41;&#66;</c></a>');
    assert.equal(attr(a, 'x'), '1>2');
    assert.equal(a.kids[0].selfClosing, true);
    assert.equal(textOf(x, a.kids[1]), 't&<AB');
  });

  it('marks CDATA, skips comments and processing instructions', () => {
    const r = scan('<a><?pi x?><!-- <b> --><t><![CDATA[x<y]]></t></a>');
    assert.equal(r.kids[0].kids.length, 1);
    assert.equal(r.kids[0].kids[0].cdata, true);
  });

  it('rejects DOCTYPE, mismatched and unclosed tags, non-UTF-8 encodings', () => {
    assert.throws(() => scan('<!DOCTYPE x [<!ENTITY a "b">]><a/>'), XmlError);
    assert.throws(() => scan('<a><b></a></b>'), XmlError);
    assert.throws(() => scan('<a><b>'), XmlError);
    assert.throws(() => scan('<a x=1/>'), XmlError);
    assert.throws(() => scan('<?xml version="1.0" encoding="UTF-16"?><a/>'), XmlError);
  });

  it('finds elements by namespace URI, not by prefix', () => {
    const x = `<q:document xmlns:q="${NS.W}"><q:body><q:p><q:r><q:t>hi</q:t></q:r></q:p></q:body></q:document>`;
    const r = scan(x);
    const p = find(r, (e) => is(e, NS.W, 'p'));
    assert.ok(p);
    assert.equal(p!.prefix, 'q');
  });

  it('keeps a BOM in place', () => {
    const x = '﻿<a><b/></a>';
    const r = scan(x);
    assert.equal(r.kids[0].start, 1);
    assert.equal(applySplices(x, [[r.kids[0].kids[0].start, r.kids[0].kids[0].stop, '<c/>']]), '﻿<a><c/></a>');
  });

  it('cleans text: control characters, lone surrogates, CRLF', () => {
    assert.equal(cleanText('a\u0001b\r\nc\rd\uD800e\uDE00f😀'), 'ab\nc\ndef😀');
  });

  it('refuses overlapping splices', () => {
    assert.throws(() => applySplices('abcdef', [[1, 4, 'x'], [3, 5, 'y']]), XmlError);
    assert.equal(applySplices('abcdef', [[1, 1, 'X'], [1, 3, 'Y'], [5, 6, '']]), 'aXYde');
  });
});

describe('office edit: word-level diff', () => {
  it('touches only the words that changed (English and Chinese)', () => {
    assert.deepEqual(textHunks('Hello worldlink & co', 'Hello brave worldlink & me'), [{ from: 6, to: 6, text: 'brave ' }, { from: 18, to: 20, text: 'me' }]);
    assert.deepEqual(textHunks('今天天气很好，我们去公园。', '今天天气不错，我们去学校吧。'), [{ from: 4, to: 6, text: '不错' }, { from: 10, to: 12, text: '学校吧' }]);
    assert.deepEqual(tokens('ab 中文'), ['ab', ' ', '中', '文']);
  });

  it('counts code points (emoji are one), handles empty and completely different text', () => {
    assert.deepEqual(textHunks('a😀b', 'a😀c'), [{ from: 2, to: 3, text: 'c' }]);
    assert.deepEqual(textHunks('', 'new'), [{ from: 0, to: 0, text: 'new' }]);
    assert.deepEqual(textHunks('old', ''), [{ from: 0, to: 3, text: '' }]);
    assert.deepEqual(textHunks('same', 'same'), []);
    const h = textHunks('one two', 'three four');
    assert.equal(h.length >= 1, true);
  });
});

describe('office edit: cell input', () => {
  it('parses numbers, but keeps leading zeros and long digit strings as text', () => {
    assert.deepEqual(parseCellInput('42'), { t: 'n', v: 42 });
    assert.deepEqual(parseCellInput('-1.5e3'), { t: 'n', v: -1500 });
    assert.deepEqual(parseCellInput('1,234.5'), { t: 'n', v: 1234.5 });
    assert.deepEqual(parseCellInput('12%'), { t: 'n', v: 0.12 });
    assert.deepEqual(parseCellInput('007'), { t: 's', v: '007' });
    assert.deepEqual(parseCellInput('1234567890123456'), { t: 's', v: '1234567890123456' });
    assert.deepEqual(parseCellInput('0.5'), { t: 'n', v: 0.5 });
  });

  it("handles ' prefix, @ format, booleans, formulas and empty", () => {
    assert.deepEqual(parseCellInput("'123"), { t: 's', v: '123' });
    assert.deepEqual(parseCellInput('123', '@'), { t: 's', v: '123' });
    assert.deepEqual(parseCellInput('true'), { t: 'b', v: true });
    assert.deepEqual(parseCellInput('=SUM(A1:A2)'), { t: 'f', f: 'SUM(A1:A2)' });
    assert.deepEqual(parseCellInput('=FILTER(A1:A9,B1:B9>1)'), { error: 'newFunc' });
    assert.deepEqual(parseCellInput('='), { t: 's', v: '=' });
    assert.deepEqual(parseCellInput(''), { t: 'empty' });
  });

  it('parses dates only in date-formatted cells (1900 and 1904 systems)', () => {
    assert.equal(isDateFmt('yyyy\\-mm\\-dd'), true);
    assert.equal(isDateFmt('0.00'), false);
    assert.equal(isDateFmt('[Red]#,##0'), false);
    assert.deepEqual(parseCellInput('2024-01-05', 'yyyy-mm-dd'), { t: 'n', v: 45296 });
    assert.deepEqual(parseCellInput('2024-01-05', 'General'), { t: 's', v: '2024-01-05' });
    assert.equal(dateToSerial(1900, 2, 28), 59);
    assert.equal(dateToSerial(1900, 3, 1), 61);
    assert.equal(dateToSerial(1904, 1, 2, 0, 0, 0, true), 1);
    assert.equal(serialToText(45296), '2024-01-05');
    assert.equal(serialToText(45296.5), '2024-01-05 12:00');
    assert.equal(serialToText(1, true), '1904-01-02');
  });

  it('adds and removes the _xlfn. prefix for newer functions', () => {
    assert.equal(formulaToFile('XLOOKUP(A1,B:B,C:C)+sum(1)'), '_xlfn.XLOOKUP(A1,B:B,C:C)+sum(1)');
    assert.equal(formulaToFile('"XLOOKUP(" & IFS(A1,1)'), '"XLOOKUP(" & _xlfn.IFS(A1,1)');
    assert.equal(formulaFromFile('_xlfn.IFS(A1,1)'), 'IFS(A1,1)');
  });

  it('puts a quote before text that would parse as something else', () => {
    assert.equal(cellEditText({ t: 's', v: '123' }), "'123");
    assert.equal(cellEditText({ t: 's', v: 'abc' }), 'abc');
    assert.equal(cellEditText({ t: 'f', f: 'A1*2' }), '=A1*2');
    assert.equal(cellEditText({ t: 'n', v: 45296, fmt: 'yyyy-mm-dd' }), '2024-01-05');
  });
});
