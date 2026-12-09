import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { rmSync } from 'node:fs';
import { tempDir } from './helpers.ts';
import { makePptx, partText, rawEntries } from './officeFixtures.ts';
import type { PptxModel } from '../shared/officeEdit.ts';

const home = tempDir('aga-oe-home-');
process.env.AGA_HOME = home;
const oe = await import('../server/officeEdit/index.ts');
after(() => rmSync(home, { recursive: true, force: true }));

const model = async (buf: Buffer) => (await oe.modelOf(buf, 'pptx')) as PptxModel;
const edit = async (buf: Buffer, edits: unknown) => (await oe.applyEdits(buf, 'pptx', edits)).out;
const slide1 = (buf: Buffer) => partText(buf, 'ppt/slides/slide1.xml');
async function err(p: Promise<unknown>): Promise<string> {
  try { await p; } catch (e: any) { return e.message; }
  return 'no error';
}

describe('office edit: PowerPoint', () => {
  it('orders slides by sldIdLst, marks hidden ones, puts the title first, skips footers and pictures, reads notes', async () => {
    const m = await model(await makePptx());
    assert.deepEqual(m.slides.map((s) => s.title), ['Cover', 'Plan']);
    assert.equal(m.slides[0].hidden, true);
    const s = m.slides[1];
    assert.deepEqual(s.boxes.map((b) => b.label), ['title', 'body', 'text', 'table', 'notes']);
    assert.equal(s.boxes[1].paras![1].text, 'Second\nline two');
    assert.equal(s.skipped, 1);
    // 页码占位符（a:fld）不显示
    assert.ok(!s.boxes.some((b) => b.paras?.some((p) => p.text.includes('￼'))));
    const tbl = s.boxes.find((b) => b.label === 'table')!.table!;
    assert.equal('paras' in tbl.rows[0].cells[0] && tbl.rows[0].cells[0].span, 2);
    assert.ok('merged' in tbl.rows[0].cells[1]);
    assert.equal(s.boxes[4].paras![0].text, 'Speaker notes');
  });

  it('edits text in runs, inserts and removes line breaks as a:br', async () => {
    const buf = await makePptx();
    const out = await edit(buf, [
      { id: 's2:p0', old: 'First point plain', texts: ['First big point plain'] },
      { id: 's2:p1', old: 'Second\nline two', texts: ['Second line two\nthree'] },
    ]);
    const x = await slide1(out);
    assert.ok(x.includes('<a:r><a:rPr lang="en-US" b="1"/><a:t>First big point</a:t></a:r><a:r><a:rPr lang="en-US"/><a:t> plain</a:t></a:r>'), x);
    assert.ok(x.includes('<a:r><a:rPr lang="en-US"/><a:t>Second </a:t></a:r><a:r><a:rPr lang="en-US"/><a:t>line two</a:t></a:r><a:br><a:rPr lang="en-US"/></a:br><a:r><a:rPr lang="en-US"/><a:t>three</a:t></a:r>'), x);
    const m = await model(out);
    assert.equal(m.slides[1].boxes[1].paras![1].text, 'Second line two\nthree');
  });

  it('types into an empty placeholder with the end-of-paragraph formatting, before a:endParaRPr', async () => {
    const out = await edit(await makePptx(), [{ id: 's2:p3', old: '', texts: ['hello'] }]);
    const x = await slide1(out);
    assert.ok(x.includes('<a:p><a:r><a:rPr lang="zh-CN" sz="1800"/><a:t>hello</a:t></a:r><a:endParaRPr lang="zh-CN" sz="1800"/></a:p>'), x);
  });

  it('splits, adds and deletes paragraphs but keeps at least one in a text box', async () => {
    const buf = await makePptx();
    const out = await edit(buf, [
      { id: 's2:p0', old: 'First point plain', texts: ['First point', ' plain'] },
      { id: 's2:p1', old: 'Second\nline two', texts: [] },
    ]);
    const m = await model(out);
    assert.deepEqual(m.slides[1].boxes[1].paras!.map((p) => p.text), ['First point', ' plain']);
    const x = await slide1(out);
    assert.ok(x.includes('<a:p><a:pPr lvl="0"/><a:r><a:rPr lang="en-US"/><a:t> plain</a:t></a:r></a:p>'), x);
    assert.equal(await err(edit(buf, [{ id: 's2:p2', old: 'Plan', texts: [] }])), 'locked');
  });

  it('edits table cells and notes; leaves other parts byte-identical', async () => {
    const buf = await makePptx();
    const out = await edit(buf, [{ id: 's2:p7', old: 'c2', texts: ['cell two'] }, { id: 'n2:p0', old: 'Speaker notes', texts: ['Say this'] }]);
    const m = await model(out);
    const tbl = m.slides[1].boxes.find((b) => b.label === 'table')!.table!;
    const c = tbl.rows[1].cells[1];
    assert.equal('paras' in c && c.paras[0].text, 'cell two');
    assert.equal(m.slides[1].boxes.find((b) => b.label === 'notes')!.paras![0].text, 'Say this');
    const a = rawEntries(buf), b = rawEntries(out);
    assert.deepEqual([...b.keys()], [...a.keys()]);
    for (const [k, v] of a) {
      if (k === 'ppt/slides/slide1.xml' || k === 'ppt/notesSlides/notesSlide1.xml') continue;
      assert.equal(Buffer.compare(v.data, b.get(k)!.data), 0, k);
    }
  });

  it('keeps fields as atoms: a slide number can not be deleted', async () => {
    const slide = (await partText(await makePptx(), 'ppt/slides/slide1.xml')).replace('<p:ph type="sldNum" sz="quarter" idx="12"/>', '');
    const buf = await makePptx(slide);
    const m = await model(buf);
    const p = m.slides[1].boxes.flatMap((b) => b.paras ?? []).find((x) => x.text.includes('￼'))!;
    assert.ok(p);
    assert.equal(await err(edit(buf, [{ id: p.id, old: p.text, texts: [''] }])), 'atom-changed');
    const out = await edit(buf, [{ id: p.id, old: p.text, texts: [`Page ${p.text}`, 'next'] }]);
    const x = await slide1(out);
    // 新段是新开的（没有复制 a:fld）
    assert.equal(x.split('type="slidenum"').length - 1, 1);
    assert.ok(x.includes('<a:r><a:rPr lang="en-US"/><a:t>Page </a:t></a:r><a:fld'), x);
  });
});
