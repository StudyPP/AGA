import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { rmSync } from 'node:fs';
import * as XLSX from 'xlsx';
import { tempDir } from './helpers.ts';
import { makeXlsx, partText, rawEntries, SHEET1 } from './officeFixtures.ts';
import type { XlsxModel } from '../shared/officeEdit.ts';

const home = tempDir('aga-oe-home-');
process.env.AGA_HOME = home;
const oe = await import('../server/officeEdit/index.ts');
after(() => rmSync(home, { recursive: true, force: true }));

const model = async (buf: Buffer, sheet = 0) => (await oe.modelOf(buf, 'xlsx', sheet)) as XlsxModel;
const edit = async (buf: Buffer, edits: unknown) => oe.applyEdits(buf, 'xlsx', edits);
const sheetXml = (buf: Buffer) => partText(buf, 'xl/worksheets/sheet1.xml');
const cell = (sheet: number, ref: string, old: string, input: string) => ({ sheet, ref, old, input });
async function err(p: Promise<unknown>): Promise<string> {
  try { await p; } catch (e: any) { return e.message; }
  return 'no error';
}

describe('office edit: Excel', () => {
  it('reads values, formats, formulas and locks', async () => {
    const m = await model(await makeXlsx());
    const c = m.sheet.cells;
    assert.deepEqual(m.sheets.map((s) => [s.name, s.hidden]), [['Data', false], ['Other', true]]);
    assert.equal(c.A3.v, 'pear');
    assert.equal(c.C2.edit, '2024-01-05');
    assert.equal(c.B4.edit, '=SUM(B2:B3)');
    assert.equal(c.F2.lock, 'shared-formula');
    assert.equal(c.F3.edit, '=B3*2');
    assert.equal(c.F3.lock, undefined);
    assert.equal(c.E1.lock, 'merged');
    assert.equal(m.sheet.canAdd, true);
    assert.equal(m.hasFormulas, true);
  });

  it('writes text as inlineStr and leaves sharedStrings, styles and other parts byte-identical; keeps the style', async () => {
    const buf = await makeXlsx(SHEET1, { calcChain: false });
    const { out, warnings } = await edit(buf, [cell(0, 'A2', 'apple', 'banana & <co>'), cell(0, 'D1', 'Merged', 'M2'), cell(0, 'B2', '3', '10')]);
    const x = await sheetXml(out);
    assert.ok(x.includes('<c r="A2" t="inlineStr"><is><t xml:space="preserve">banana &amp; &lt;co&gt;</t></is></c>'), x);
    assert.ok(x.includes('<c r="D1" s="3" t="inlineStr">'), x);
    assert.ok(x.includes('<c r="B2"><v>10</v></c>'));
    const a = rawEntries(buf), b = rawEntries(out);
    for (const [k, v] of a) if (k !== 'xl/worksheets/sheet1.xml' && k !== 'xl/workbook.xml') assert.equal(Buffer.compare(v.data, b.get(k)!.data), 0, k);
    // 工作簿里有公式：设 fullCalcOnLoad（插在 definedNames 之后、extLst 之前）
    const wb = await partText(out, 'xl/workbook.xml');
    assert.ok(wb.includes('</definedNames><calcPr fullCalcOnLoad="1"/><extLst>'), wb);
    assert.deepEqual(warnings, ['recalc']);
    const w = XLSX.read(out);
    assert.equal(w.Sheets.Data.A2.v, 'banana & <co>');
    assert.equal(w.Sheets.Data.B2.v, 10);
  });

  it('escapes _xHHHH_ literals (and drops control characters), and reads them back', async () => {
    const { out } = await edit(await makeXlsx(), [cell(0, 'A3', 'pear', 'a_x0041_b\u0001c\nd')]);
    assert.ok((await sheetXml(out)).includes('a_x005F_x0041_bc\nd'));
    assert.equal((await model(out)).sheet.cells.A3.v, 'a_x0041_bc\nd');
  });

  it('writes formulas without a cached value, adds _xlfn., drops calcChain, refuses spilling functions', async () => {
    const buf = await makeXlsx(SHEET1, { calcPr: true });
    const { out } = await edit(buf, [cell(0, 'B4', '=SUM(B2:B3)', '=IFS(B2>1,1)'), cell(0, 'F3', '=B3*2', '5')]);
    const x = await sheetXml(out);
    assert.ok(x.includes('<c r="B4"><f>_xlfn.IFS(B2&gt;1,1)</f></c>'), x);
    assert.ok(x.includes('<c r="F3"><v>5</v></c>'));
    const names = [...rawEntries(out).keys()];
    assert.ok(!names.includes('xl/calcChain.xml'));
    assert.ok(!(await partText(out, 'xl/_rels/workbook.xml.rels')).includes('calcChain'));
    assert.ok(!(await partText(out, '[Content_Types].xml')).includes('calcChain'));
    assert.ok((await partText(out, 'xl/workbook.xml')).includes('<calcPr calcId="191029" fullCalcOnLoad="1"/>'));
    assert.equal((await model(out)).sheet.cells.B4.edit, '=IFS(B2>1,1)');
    assert.equal(await err(edit(buf, [cell(0, 'G1', '', '=UNIQUE(A1:A4)')])), 'new-func');
    // 只改值时 calcChain 留着
    const v = await edit(buf, [cell(0, 'B2', '3', '4')]);
    assert.ok([...rawEntries(v.out).keys()].includes('xl/calcChain.xml'));
  });

  it('refuses locked cells and stale values', async () => {
    const buf = await makeXlsx();
    assert.equal(await err(edit(buf, [cell(0, 'F2', '=B2*2', '1')])), 'locked');
    assert.equal(await err(edit(buf, [cell(0, 'E1', '', 'x')])), 'locked');
    assert.equal(await err(edit(buf, [cell(0, 'B2', '4', '5')])), 'edit-mismatch');
    const arr = SHEET1.replace('<c r="B4"><f>SUM(B2:B3)</f><v>7</v></c>', '<c r="B4"><f t="array" ref="B4:C4">B2:C2*1</f><v>3</v></c>');
    const b2 = await makeXlsx(arr);
    assert.equal(await err(edit(b2, [cell(0, 'C4', '', '1')])), 'locked');
    const spill = SHEET1.replace('<c r="B4"><f>SUM(B2:B3)</f><v>7</v></c>', '<c r="B4" cm="1"><f>SORT(B2:B3)</f><v>3</v></c>');
    assert.equal((await model(await makeXlsx(spill))).sheet.cells.B4.lock, 'spill');
  });

  it('locks table header rows', async () => {
    // tableParts 在 pageMargins 之后
    const sheet = SHEET1.replace('</worksheet>', '<tableParts count="1"><tablePart r:id="rId1"/></tableParts></worksheet>');
    const buf = await makeXlsx(sheet, {
      extra: {
        'xl/worksheets/_rels/sheet1.xml.rels': '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/table" Target="../tables/table1.xml"/></Relationships>',
        'xl/tables/table1.xml': '<?xml version="1.0" encoding="UTF-8"?><table xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" id="1" name="T" displayName="T" ref="A1:B3"><tableColumns count="2"><tableColumn id="1" name="Name"/><tableColumn id="2" name="Qty"/></tableColumns></table>',
      },
    });
    const m = await model(buf);
    assert.deepEqual(m.sheet.lockedRanges, [{ ref: 'A1:B1', reason: 'table-header' }]);
    assert.equal(await err(edit(buf, [cell(0, 'A1', 'Name', 'Nom')])), 'locked');
    await edit(buf, [cell(0, 'A2', 'apple', 'kiwi')]);
  });

  it('adds cells in column order, new rows in row order, grows the dimension and drops stale spans', async () => {
    const buf = await makeXlsx();
    const { out } = await edit(buf, [cell(0, 'E2', '', 'mid'), cell(0, 'H2', '', 'far'), cell(0, 'A6', '', '1'), cell(0, 'B5', '', 'TRUE'), cell(0, 'C5', '', '2024-03-01')]);
    const x = await sheetXml(out);
    assert.ok(x.includes('<c r="C2" s="1"><v>45296</v></c><c r="E2" t="inlineStr"><is><t xml:space="preserve">mid</t></is></c><c r="F2">'), x);
    assert.ok(x.includes('<row r="2">'), 'spans removed');
    assert.ok(x.includes('</row><row r="5"><c r="B5" t="b"><v>1</v></c><c r="C5" s="1"><v>45352</v></c></row><row r="6"><c r="A6"><v>1</v></c></row></sheetData>'), x);
    assert.ok(x.includes('<dimension ref="A1:H6"/>'));
    const w = XLSX.read(out, { cellDates: false });
    assert.equal(w.Sheets.Data.H2.v, 'far');
    assert.equal(w.Sheets.Data.C5.v, 45352);
    assert.equal(w.Sheets.Data.B5.v, true);
  });

  it('cannot add cells to a sheet with implicit positions, but can change existing ones', async () => {
    const sheet = SHEET1.replace('<row r="4" spans="1:6"><c r="A4"', '<row><c');
    const buf = await makeXlsx(sheet);
    const m = await model(buf);
    assert.equal(m.sheet.canAdd, false);
    assert.equal(await err(edit(buf, [cell(0, 'H9', '', 'x')])), 'locked');
    const { out } = await edit(buf, [cell(0, 'A4', 'Total', 'Sum')]);
    assert.equal((await model(out)).sheet.cells.A4.v, 'Sum');
  });

  it('clears cells: keeps the style, removes plain ones', async () => {
    const { out } = await edit(await makeXlsx(), [cell(0, 'C2', '2024-01-05', ''), cell(0, 'B3', '4', '')]);
    const x = await sheetXml(out);
    assert.ok(x.includes('<c r="C2" s="1"/>'));
    assert.ok(!x.includes('r="B3"'));
  });

  it('edits a hidden second sheet', async () => {
    const buf = await makeXlsx();
    const m = await model(buf, 1);
    assert.equal(m.sheet.idx, 1);
    const { out } = await edit(buf, [cell(1, 'A1', '1', '2'), cell(0, 'B2', '3', '4')]);
    assert.equal((await model(out, 1)).sheet.cells.A1.v, 2);
  });
});

describe('office edit: Excel formulas Excel would call damaged', () => {
  it('refuses broken formulas instead of writing them', async () => {
    const { parseCellInput } = await import('../shared/officeEdit.ts');
    for (const s of ['=SUM(A2:A5', '=SUM(A1;A2)', '=[@h1]+1', '=Table1[@Qty]*2', '=A1+', '="open', "='Sheet 1!A1", '=@A1:A3', '=(A1))'])
      assert.deepEqual(parseCellInput(s), { error: 'bad-formula' }, s);
    for (const s of ['=SUM(A2:A5)', '={1,2;3,4}', '="a;b"&A1', "='My Sheet'!A1*2", '=Table1[[#This Row],[Qty]]', '=IF(A1>0,"x","y")', '=A1%', '=-A1'])
      assert.equal((parseCellInput(s) as { t: string }).t, 'f', s);
    assert.equal(await err(edit(await makeXlsx(), [cell(0, 'E7', '', '=SUM(A2:A5')])), 'bad-formula');
  });

  it('writes post-2007 functions with the _xlfn. prefix; LET / LAMBDA must be typed in Excel', async () => {
    const { formulaToFile, parseCellInput } = await import('../shared/officeEdit.ts');
    for (const f of ['WORKDAY.INTL', 'NETWORKDAYS.INTL', 'T.TEST', 'FORECAST.LINEAR', 'CHISQ.TEST', 'PERCENTRANK.INC', 'XLOOKUP', 'CEILING.PRECISE', 'COT'])
      assert.equal(formulaToFile(`${f}(A1)`), `_xlfn.${f}(A1)`, f);
    assert.equal(formulaToFile('SUM(A1)+NETWORKDAYS(A1,B1)'), 'SUM(A1)+NETWORKDAYS(A1,B1)');
    assert.deepEqual(parseCellInput('=LET(x,1,x+1)'), { error: 'newFunc' });
    const { out } = await edit(await makeXlsx(), [cell(0, 'E7', '', '=workday.intl(C2,5)')]);
    assert.ok((await sheetXml(out)).includes('<f>_xlfn.WORKDAY.INTL(C2,5)</f>'));
  });
});
