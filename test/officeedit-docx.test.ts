import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { after, describe, it } from 'node:test';
import { rmSync } from 'node:fs';
import JSZip from 'jszip';
import { tempDir } from './helpers.ts';
import { DOCX_BODY, docxXml, drawing, makeDocx, partText, rawEntries } from './officeFixtures.ts';
import type { DocxModel, TextPara } from '../shared/officeEdit.ts';

const home = tempDir('aga-oe-home-');
process.env.AGA_HOME = home;
const oe = await import('../server/officeEdit/index.ts');
after(() => rmSync(home, { recursive: true, force: true }));

const paras = (m: DocxModel): TextPara[] => m.blocks.flatMap((b) => (b.t === 'p' ? [b.p] : b.t === 'table' ? b.rows.flatMap((r) => r.cells.flatMap((c) => ('paras' in c ? c.paras : []))) : []));
const model = async (buf: Buffer) => (await oe.modelOf(buf, 'docx')) as DocxModel;
const edit = async (buf: Buffer, edits: unknown) => (await oe.applyEdits(buf, 'docx', edits)).out;
const docOf = (buf: Buffer) => partText(buf, 'word/document.xml');
const one = (...body: string[]) => makeDocx(docxXml(body.join('')));
async function err(p: Promise<unknown>): Promise<string> {
  try { await p; } catch (e: any) { return e.message; }
  return 'no error';
}

/** docx-preview 能不能打开（要 @xmldom/xmldom 当 DOMParser；没有时跳过） */
async function docxPreviewParse(buf: Buffer): Promise<string[] | null> {
  let xd: any;
  try { xd = createRequire(import.meta.url)('@xmldom/xmldom'); } catch { return null; }
  const doc0 = new xd.DOMParser().parseFromString('<a/>', 'application/xml');
  for (const P of [Object.getPrototypeOf(doc0), Object.getPrototypeOf(doc0.documentElement)]) {
    if (!('firstElementChild' in P)) Object.defineProperty(P, 'firstElementChild', { get() { for (let c = this.firstChild; c; c = c.nextSibling) if (c.nodeType === 1) return c; return null; } });
  }
  (globalThis as any).Node ??= { ELEMENT_NODE: 1, TEXT_NODE: 3 };
  (globalThis as any).DOMParser ??= xd.DOMParser;
  (globalThis as any).XMLSerializer ??= xd.XMLSerializer;
  const dp: any = await import('docx-preview');
  const d = await dp.parseAsync(buf);
  const text = (n: any): string => (n.text ?? '') + (n.children ?? []).map(text).join('');
  return d.documentPart.body.children.filter((c: any) => c.type === 'paragraph').map(text);
}

describe('office edit: Word', () => {
  it('reads paragraphs, styles (by name, also Chinese ids), tables, objects and locks', async () => {
    const m = await model(await makeDocx());
    const ps = paras(m);
    assert.equal(ps[0].look, 'title');
    assert.equal(ps[1].text, 'Hello world and link & co');
    assert.equal(ps[2].text, 'See ￼ here');
    assert.ok(m.blocks.some((b) => b.t === 'object' && b.what === 'image'));
    assert.equal(ps.find((p) => p.text === 'Tracked insert')?.lock, 'tracked');
    assert.equal(ps.find((p) => p.text.startsWith('Page'))?.text, 'Page ￼ of doc');
    assert.equal(ps.find((p) => p.text === 'Chapter')?.look, 'h1');
    assert.equal(ps.find((p) => p.text === 'item one')?.look, 'list');
    const tbl = m.blocks.find((b) => b.t === 'table');
    assert.ok(tbl && tbl.t === 'table');
    assert.ok('merged' in tbl.rows[1].cells[0]);
    assert.equal(m.hasAtoms, true);
  });

  it('changes one letter inside a word split across runs: only that run changes', async () => {
    const buf = await one('<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Hel</w:t></w:r><w:r><w:rPr><w:i/></w:rPr><w:t>lo</w:t></w:r></w:p>');
    const out = await edit(buf, [{ id: 'p0', old: 'Hello', texts: ['Helpo'] }]);
    const doc = await docOf(out);
    assert.ok(doc.includes('<w:r><w:rPr><w:b/></w:rPr><w:t>Hel</w:t></w:r><w:r><w:rPr><w:i/></w:rPr><w:t>po</w:t></w:r>'));
  });

  it('keeps bookmarks, spell marks and the hyperlink; two separate edits leave the bold run untouched', async () => {
    const buf = await makeDocx();
    const before = await docOf(buf);
    const out = await edit(buf, [{ id: 'p1', old: 'Hello world and link & co', texts: ['Hi world and linked & me'] }]);
    const doc = await docOf(out);
    assert.ok(doc.includes('<w:bookmarkStart w:id="0" w:name="bm"/><w:r><w:rPr><w:b/></w:rPr><w:t>wor</w:t></w:r><w:proofErr w:type="spellStart"/><w:r><w:t>ld</w:t></w:r><w:proofErr w:type="spellEnd"/><w:bookmarkEnd w:id="0"/>'));
    assert.ok(doc.includes('<w:hyperlink r:id="rId5"><w:r><w:rPr><w:rStyle w:val="Hyperlink"/></w:rPr><w:t>linked</w:t></w:r></w:hyperlink>'));
    assert.ok(doc.includes('<w:t xml:space="preserve"> &amp; me</w:t>'));
    // 改动之外的部分原样
    const i = before.indexOf('<w:p><w:r><w:t xml:space="preserve">See');
    assert.equal(doc.slice(doc.indexOf('<w:p><w:r><w:t xml:space="preserve">See')), before.slice(i));
    assert.equal(doc.slice(0, doc.indexOf('<w:body>')), before.slice(0, before.indexOf('<w:body>')));
  });

  it('maps tab and line break, escapes & < >, preserves edge spaces', async () => {
    const buf = await one('<w:p><w:r><w:t>a</w:t><w:tab/><w:t>b</w:t><w:cr/><w:t>c</w:t></w:r></w:p>');
    assert.equal(paras(await model(buf))[0].text, 'a\tb\nc');
    const out = await edit(buf, [{ id: 'p0', old: 'a\tb\nc', texts: [' x & <y>\tz\nw '] }]);
    const doc = await docOf(out);
    assert.ok(doc.includes('<w:t xml:space="preserve"> x &amp; &lt;y&gt;</w:t><w:tab/><w:t>z</w:t><w:br/><w:t xml:space="preserve">w </w:t>'), doc);
  });

  it('refuses to delete a picture or a field, and to add an atom', async () => {
    const buf = await makeDocx();
    assert.equal(await err(edit(buf, [{ id: 'p2', old: 'See ￼ here', texts: ['See here'] }])), 'atom-changed');
    assert.equal(await err(edit(buf, [{ id: 'p5', old: 'Page ￼ of doc', texts: ['Page of doc'] }])), 'atom-changed');
    assert.equal(await err(edit(buf, [{ id: 'p1', old: 'Hello world and link & co', texts: ['x￼'] }])), 'atom-changed');
    // 原子旁边的文字照样能改，原子的字节不变
    const out = await edit(buf, [{ id: 'p5', old: 'Page ￼ of doc', texts: ['Seite ￼ von doc'] }]);
    const doc = await docOf(out);
    assert.ok(doc.includes('<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> PAGE </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>1</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r>'));
    assert.ok(doc.includes('<w:t xml:space="preserve">Seite </w:t>'));
  });

  it('locks tracked changes, fields across paragraphs and bound content controls; plain content controls stay editable', async () => {
    const buf = await one(
      '<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> TOC </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>Entry 1</w:t></w:r></w:p>',
      '<w:p><w:r><w:t>Entry 2</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>',
      '<w:sdt><w:sdtPr><w:dataBinding w:xpath="/a"/></w:sdtPr><w:sdtContent><w:p><w:r><w:t>bound</w:t></w:r></w:p></w:sdtContent></w:sdt>',
      '<w:sdt><w:sdtPr><w:alias w:val="x"/></w:sdtPr><w:sdtContent><w:p><w:r><w:t>plain</w:t></w:r></w:p></w:sdtContent></w:sdt>',
      '<w:p><w:r><w:t xml:space="preserve">x = </w:t></w:r><m:oMath><m:r><m:t>y</m:t></m:r></m:oMath><w:fldSimple w:instr=" DATE "><w:r><w:t>today</w:t></w:r></w:fldSimple></w:p>',
      '<w:p><w:r><w:t>after</w:t></w:r></w:p>',
    );
    const ps = paras(await model(buf));
    assert.equal(ps[0].lock, 'field');
    assert.equal(ps[1].lock, 'field');
    assert.equal(ps[0].text, 'Entry 1');
    assert.equal(ps[2].lock, 'content-control');
    assert.equal(ps[3].lock, undefined);
    assert.equal(ps[4].text, 'x = ￼￼');
    assert.equal(ps[5].lock, undefined);
    assert.equal(await err(edit(buf, [{ id: 'p0', old: 'Entry 1', texts: ['E'] }])), 'locked');
    const out = await edit(buf, [{ id: 'p3', old: 'plain', texts: ['plainer'] }, { id: 'p4', old: 'x = ￼￼', texts: ['z = ￼￼'] }]);
    const ps2 = paras(await model(out));
    assert.equal(ps2[3].text, 'plainer');
    assert.equal(ps2[4].text, 'z = ￼￼');
  });

  it('types into an empty paragraph with the paragraph mark formatting', async () => {
    const buf = await one('<w:p><w:pPr><w:jc w:val="center"/><w:rPr><w:b/><w:rPrChange w:id="3" w:author="a"><w:rPr/></w:rPrChange></w:rPr></w:pPr></w:p>', '<w:p/>');
    const out = await edit(buf, [{ id: 'p0', old: '', texts: ['bold'] }, { id: 'p1', old: '', texts: ['plain'] }]);
    const doc = await docOf(out);
    assert.ok(doc.includes('</w:pPr><w:r><w:rPr><w:b/></w:rPr><w:t>bold</w:t></w:r></w:p>'), doc);
    assert.ok(doc.includes('<w:p><w:r><w:t>plain</w:t></w:r></w:p>'), doc);
  });

  it('splits a paragraph keeping the formatting of the second half; new paragraphs lose bookmarks and paraId; the section break moves to the last part', async () => {
    const buf = await one('<w:p w14:paraId="1A2B3C4D" w14:textId="77777777"><w:pPr><w:sectPr/></w:pPr><w:bookmarkStart w:id="1" w:name="b"/><w:r><w:t xml:space="preserve">one </w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t>two</w:t></w:r><w:bookmarkEnd w:id="1"/></w:p>', '<w:p><w:r><w:t>end</w:t></w:r></w:p>');
    const out = await edit(buf, [{ id: 'p0', old: 'one two', texts: ['one ', 'two'] }]);
    const doc = await docOf(out);
    assert.equal(paras(await model(out)).map((p) => p.text).join('|'), 'one |two|end');
    const second = doc.slice(doc.indexOf('</w:p>') + 6, doc.indexOf('<w:p><w:r><w:t>end'));
    assert.ok(second.includes('<w:rPr><w:b/></w:rPr><w:t>two</w:t>'), second);
    assert.ok(!/bookmark|paraId|textId/.test(second), second);
    // 分节符跟着最后一段走（新段落留在本节里）
    assert.ok(second.includes('<w:pPr><w:sectPr/></w:pPr>'), second);
    const first = doc.slice(doc.indexOf('<w:p w14:paraId'), doc.indexOf('</w:p>') + 6);
    assert.ok(!first.includes('sectPr'), first);
    assert.ok(doc.includes('w14:paraId="1A2B3C4D"'));
  });

  it('Enter at the end of a heading starts a body paragraph; in a list it continues the list', async () => {
    const buf = await makeDocx();
    const out = await edit(buf, [
      { id: 'p0', old: 'Report title', texts: ['Report title', 'Intro'] },
      { id: 'p12', old: 'item one', texts: ['item one', 'item two'] },
    ]);
    const doc = await docOf(out);
    assert.ok(doc.includes('<w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr><w:r><w:t>Intro</w:t></w:r></w:p>'), doc);
    assert.ok(doc.includes('<w:p><w:pPr><w:pStyle w:val="ListParagraph"/><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>item two</w:t></w:r></w:p>'));
  });

  it('deletes simple paragraphs and refuses the others', async () => {
    const buf = await makeDocx();
    const m = await model(buf);
    const ps = paras(m);
    assert.equal(ps.find((p) => p.text === 'Last line')?.canDelete, true);
    assert.equal(ps.find((p) => p.text.startsWith('Hello'))?.canDelete, false);
    assert.equal(ps.find((p) => p.text === 'A1')?.canDelete, false);
    const out = await edit(buf, [{ id: 'p14', old: 'Last line', texts: [] }, { id: 'p8', old: 'B1b', texts: [] }]);
    const after = paras(await model(out)).map((p) => p.text);
    assert.ok(!after.includes('Last line') && !after.includes('B1b'));
    assert.equal(await err(edit(buf, [{ id: 'p6', old: 'A1', texts: [] }])), 'locked');
    const sect = await one('<w:p><w:pPr><w:sectPr/></w:pPr><w:r><w:t>s</w:t></w:r></w:p>', '<w:p><w:r><w:t>t</w:t></w:r></w:p>');
    assert.equal(paras(await model(sect))[0].canDelete, false);
  });

  it('edits table cells and refuses a stale old text', async () => {
    const buf = await makeDocx();
    const out = await edit(buf, [{ id: 'p7', old: 'B1', texts: ['B1 changed'] }]);
    assert.ok(paras(await model(out)).some((p) => p.text === 'B1 changed'));
    assert.equal(await err(edit(buf, [{ id: 'p7', old: 'B9', texts: ['x'] }])), 'edit-mismatch');
    assert.equal(await err(edit(buf, [{ id: 'p999', old: '', texts: ['x'] }])), 'edit-mismatch');
  });

  it('only document.xml changes: every other entry keeps its compressed bytes, order and method; no folder entries', async () => {
    const buf = await makeDocx();
    const out = await edit(buf, [{ id: 'p1', old: 'Hello world and link & co', texts: ['Hello there'] }, { id: 'p0', old: 'Report title', texts: ['Report', 'title'] }]);
    const a = rawEntries(buf), b = rawEntries(out);
    assert.deepEqual([...b.keys()], [...a.keys()]);
    for (const [k, v] of a) {
      if (k === 'word/document.xml') continue;
      assert.equal(Buffer.compare(v.data, b.get(k)!.data), 0, k);
      assert.equal(v.method, b.get(k)!.method, k);
    }
    assert.equal(a.get('word/media/image1.png')!.method, 0);
    assert.ok(![...b.keys()].some((k) => k.endsWith('/')));
    await JSZip.loadAsync(out);
  });

  it('opens in docx-preview after editing', async (t) => {
    const buf = await one(`<w:p><w:r><w:t>Alpha</w:t></w:r><w:r>${drawing(3)}</w:r></w:p>`, DOCX_BODY[1], '<w:p><w:r><w:t>Gamma</w:t></w:r></w:p>');
    const out = await edit(buf, [{ id: 'p0', old: 'Alpha￼', texts: ['Alpha one￼', 'Beta'] }, { id: 'p2', old: 'Gamma', texts: [] }]);
    const texts = await docxPreviewParse(out);
    if (!texts) return t.skip('@xmldom/xmldom not installed');
    assert.deepEqual(texts, ['Alpha one', 'Beta', 'Hello world and link & co']);
  });
});

describe('office edit: Word tables, sections and copied ids', () => {
  // 格子：外层段落、嵌套表格、最后一个空段落（Word 要求格子以段落结尾）
  const nested = '<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="4000"/></w:tblGrid><w:tr><w:tc>'
    + '<w:p><w:r><w:t>outer</w:t></w:r></w:p>'
    + '<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="2000"/></w:tblGrid><w:tr><w:tc><w:p><w:r><w:t>inner</w:t></w:r></w:p></w:tc></w:tr></w:tbl>'
    + '<w:p/></w:tc></w:tr></w:tbl>';

  it('a nested table is its own block; the paragraph that closes the cell after it cannot be deleted', async () => {
    const buf = await one('<w:p><w:r><w:t>before</w:t></w:r></w:p>', nested, '<w:p><w:r><w:t>after</w:t></w:r></w:p>');
    const m = await model(buf);
    const tbl = m.blocks.find((b) => b.t === 'table');
    assert.ok(tbl && tbl.t === 'table');
    const c = tbl.rows[0].cells[0];
    assert.ok('paras' in c && c.blocks);
    assert.deepEqual(c.blocks!.map((b) => b.t), ['p', 'table', 'p']);
    assert.deepEqual(c.paras.map((p) => p.text), ['outer', '']);
    const last = c.paras[1];
    assert.equal(last.canDelete, false);
    assert.equal(c.paras[0].canDelete, true, 'the first one can go: the cell still ends with a paragraph');
    assert.equal(await err(edit(buf, [{ id: last.id, old: '', texts: [] }])), 'locked');
  });

  it('splitting the paragraph that carries a section break keeps the new text in the same section', async () => {
    const buf = await one('<w:p><w:pPr><w:jc w:val="left"/><w:sectPr><w:pgSz w:w="11111" w:h="16838"/></w:sectPr></w:pPr><w:r><w:t>End of section one</w:t></w:r></w:p>', '<w:p><w:r><w:t>Section two</w:t></w:r></w:p>');
    const out = await edit(buf, [{ id: 'p0', old: 'End of section one', texts: ['End of section one', 'new para'] }]);
    const doc = await docOf(out);
    assert.equal(paras(await model(out)).map((p) => p.text).join('|'), 'End of section one|new para|Section two');
    // 分节符在 “new para” 这一段的段落属性里（段落标记带着本节的设置）
    const first = doc.slice(doc.indexOf('<w:body>'), doc.indexOf('End of section one'));
    const second = doc.slice(doc.indexOf('End of section one'), doc.indexOf('new para'));
    assert.ok(!first.includes('sectPr') && second.includes('<w:sectPr><w:pgSz w:w="11111"'), doc);
    assert.equal(doc.split('w:w="11111"').length - 1, 1, 'still one section break');
  });

  it('copies made by a split drop content-control ids and revision marks', async () => {
    const buf = await one(
      '<w:p><w:r><w:t xml:space="preserve">Name: </w:t></w:r><w:sdt><w:sdtPr><w:id w:val="12345"/><w:text/></w:sdtPr><w:sdtContent><w:r><w:t>John</w:t></w:r></w:sdtContent></w:sdt></w:p>',
      '<w:p><w:r><w:rPr><w:b/><w:rPrChange w:id="77" w:author="a" w:date="2024-01-01T00:00:00Z"><w:rPr/></w:rPrChange></w:rPr><w:t>Bold</w:t></w:r></w:p>',
    );
    const out = await edit(buf, [
      { id: 'p0', old: 'Name: John', texts: ['Name: Jo', 'hn'] },
      { id: 'p1', old: 'Bold', texts: ['Bold', 'more'] },
    ]);
    const doc = await docOf(out);
    assert.equal(doc.split('w:val="12345"').length - 1, 1, doc);
    assert.equal(doc.split('w:id="77"').length - 1, 1, doc);
    assert.ok(doc.includes('<w:r><w:rPr><w:b/></w:rPr><w:t>more</w:t></w:r>'), doc);
  });
});
