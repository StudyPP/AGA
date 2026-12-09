// Office 编辑测试的夹具：用 jszip 从 XML 字符串拼出最小的 docx / pptx / xlsx（DEFLATE、不加目录条目），
// 以及读 zip 原始条目（压缩后的字节）的小函数，用来证明没改的条目一个字节都没变。
import JSZip from 'jszip';

const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
// 1x1 透明 PNG
export const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

async function pack(files: Record<string, string | Buffer>, store: string[] = []): Promise<Buffer> {
  const z = new JSZip();
  for (const [n, d] of Object.entries(files)) z.file(n, d, { createFolders: false, compression: store.includes(n) ? 'STORE' : 'DEFLATE' } as any);
  return z.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

/** zip 每个条目的原始（压缩后）字节、方法和 CRC，按中央目录的顺序 */
export function rawEntries(buf: Buffer): Map<string, { method: number; data: Buffer; crc: number }> {
  const out = new Map<string, { method: number; data: Buffer; crc: number }>();
  let eocd = buf.length - 22;
  while (buf.readUInt32LE(eocd) !== 0x06054b50) eocd--;
  const n = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  for (let i = 0; i < n; i++) {
    const method = buf.readUInt16LE(p + 10), csize = buf.readUInt32LE(p + 20), nl = buf.readUInt16LE(p + 28), el = buf.readUInt16LE(p + 30), cl = buf.readUInt16LE(p + 32), off = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nl);
    const lnl = buf.readUInt16LE(off + 26), lel = buf.readUInt16LE(off + 28);
    out.set(name, { method, data: buf.subarray(off + 30 + lnl + lel, off + 30 + lnl + lel + csize), crc: buf.readUInt32LE(p + 16) });
    p += 46 + nl + el + cl;
  }
  return out;
}

export async function partText(buf: Buffer, name: string): Promise<string> {
  const z = await JSZip.loadAsync(buf);
  return z.file(name)!.async('string');
}

// ---------- Word ----------

const W_NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture" xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml" xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"';

export const drawing = (id = 1) => `<w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="95250" cy="95250"/><wp:docPr id="${id}" name="Picture ${id}"/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="${id}" name="image1.png"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="rId9"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="95250" cy="95250"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing>`;

/** 默认文档的段落（body 里 sectPr 之前） */
export const DOCX_BODY = [
  '<w:p w14:paraId="11111111" w14:textId="22222222"><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:t>Report title</w:t></w:r></w:p>',
  '<w:p><w:r><w:t xml:space="preserve">Hello </w:t></w:r><w:bookmarkStart w:id="0" w:name="bm"/><w:r><w:rPr><w:b/></w:rPr><w:t>wor</w:t></w:r><w:proofErr w:type="spellStart"/><w:r><w:t>ld</w:t></w:r><w:proofErr w:type="spellEnd"/><w:bookmarkEnd w:id="0"/><w:r><w:t xml:space="preserve"> and </w:t></w:r><w:hyperlink r:id="rId5"><w:r><w:rPr><w:rStyle w:val="Hyperlink"/></w:rPr><w:t>link</w:t></w:r></w:hyperlink><w:r><w:t xml:space="preserve"> &amp; co</w:t></w:r></w:p>',
  `<w:p><w:r><w:t xml:space="preserve">See </w:t></w:r><w:r>${drawing(1)}</w:r><w:r><w:t xml:space="preserve"> here</w:t></w:r></w:p>`,
  `<w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r>${drawing(2)}</w:r></w:p>`,
  '<w:p><w:r><w:t xml:space="preserve">Tracked </w:t></w:r><w:ins w:id="1" w:author="a" w:date="2024-01-01T00:00:00Z"><w:r><w:t>insert</w:t></w:r></w:ins></w:p>',
  '<w:p><w:r><w:t xml:space="preserve">Page </w:t></w:r><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> PAGE </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>1</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r><w:r><w:t xml:space="preserve"> of doc</w:t></w:r></w:p>',
  '<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="2000"/><w:gridCol w:w="2000"/></w:tblGrid>'
    + '<w:tr><w:tc><w:tcPr><w:vMerge w:val="restart"/></w:tcPr><w:p><w:r><w:t>A1</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>B1</w:t></w:r></w:p><w:p><w:r><w:t>B1b</w:t></w:r></w:p></w:tc></w:tr>'
    + '<w:tr><w:tc><w:tcPr><w:vMerge/></w:tcPr><w:p/></w:tc><w:tc><w:p><w:r><w:t>B2</w:t></w:r></w:p></w:tc></w:tr></w:tbl>',
  '<w:p><w:pPr><w:pStyle w:val="1"/></w:pPr><w:r><w:t>Chapter</w:t></w:r></w:p>',
  '<w:p><w:pPr><w:pStyle w:val="ListParagraph"/><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>item one</w:t></w:r></w:p>',
  '<w:p><w:pPr><w:rPr><w:i/><w:ins w:id="9" w:author="a" w:date="2024-01-01T00:00:00Z"/></w:rPr></w:pPr></w:p>',
  '<w:p><w:r><w:t>Last line</w:t></w:r></w:p>',
];

export function docxXml(body = DOCX_BODY.join('')) {
  return `${XML}<w:document ${W_NS}><w:body>${body}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr></w:body></w:document>`;
}

export const DOCX_STYLES = `${XML}<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">`
  + '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>'
  + '<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/></w:style>'
  + '<w:style w:type="paragraph" w:styleId="1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/></w:style>'
  + '<w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/></w:style>'
  + '<w:style w:type="character" w:styleId="Hyperlink"><w:name w:val="Hyperlink"/></w:style>'
  + '</w:styles>';

export function makeDocx(doc = docxXml(), extra: Record<string, string | Buffer> = {}): Promise<Buffer> {
  return pack({
    '[Content_Types].xml': `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>`,
    '_rels/.rels': `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="word/document.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>`,
    'word/document.xml': doc,
    'word/_rels/document.xml.rels': `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/styles" Target="styles.xml"/><Relationship Id="rId5" Type="${REL}/hyperlink" Target="https://example.invalid/" TargetMode="External"/><Relationship Id="rId9" Type="${REL}/image" Target="media/image1.png"/></Relationships>`,
    'word/styles.xml': DOCX_STYLES,
    'word/media/image1.png': PNG,
    'docProps/core.xml': `${XML}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>t</dc:title></cp:coreProperties>`,
    ...extra,
  }, ['word/media/image1.png']);
}

// ---------- PowerPoint ----------

const P_NS = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';
const sp = (id: number, ph: string, body: string) => `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="s${id}"/><p:cNvSpPr/><p:nvPr>${ph}</p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/>${body}</p:txBody></p:sp>`;

export const SLIDE_A = `${XML}<p:sld ${P_NS}><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>`
  + sp(3, '<p:ph type="body" idx="1"/>', '<a:p><a:pPr lvl="0"/><a:r><a:rPr lang="en-US" b="1"/><a:t>First point</a:t></a:r><a:r><a:rPr lang="en-US"/><a:t> plain</a:t></a:r></a:p><a:p><a:pPr lvl="1"/><a:r><a:rPr lang="en-US"/><a:t>Second</a:t></a:r><a:br><a:rPr lang="en-US"/></a:br><a:r><a:rPr lang="en-US"/><a:t>line two</a:t></a:r></a:p>')
  + sp(2, '<p:ph type="title"/>', '<a:p><a:r><a:rPr lang="en-US"/><a:t>Plan</a:t></a:r></a:p>')
  + sp(4, '<p:ph type="sldNum" sz="quarter" idx="12"/>', '<a:p><a:fld id="{B6F15528-21DE-4FAA-801E-634DDDAF4B2B}" type="slidenum"><a:rPr lang="en-US"/><a:t>2</a:t></a:fld><a:endParaRPr lang="en-US"/></a:p>')
  + '<p:grpSp><p:nvGrpSpPr><p:cNvPr id="5" name="g"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>'
  + sp(6, '', '<a:p><a:endParaRPr lang="zh-CN" sz="1800"/></a:p>')
  + '</p:grpSp>'
  + '<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="7" name="t"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="0" y="0"/><a:ext cx="1" cy="1"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblGrid><a:gridCol w="1"/><a:gridCol w="1"/></a:tblGrid>'
  + '<a:tr h="1"><a:tc gridSpan="2"><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US"/><a:t>Head</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc><a:tc hMerge="1"><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:endParaRPr lang="en-US"/></a:p></a:txBody><a:tcPr/></a:tc></a:tr>'
  + '<a:tr h="1"><a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US"/><a:t>c1</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc><a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US"/><a:t>c2</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc></a:tr>'
  + '</a:tbl></a:graphicData></a:graphic></p:graphicFrame>'
  + '<p:pic><p:nvPicPr><p:cNvPr id="8" name="pic"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill/><p:spPr/></p:pic>'
  + '</p:spTree></p:cSld></p:sld>';

export const SLIDE_B = `${XML}<p:sld ${P_NS} show="0"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>`
  + sp(2, '<p:ph type="ctrTitle"/>', '<a:p><a:r><a:rPr lang="en-US"/><a:t>Cover</a:t></a:r></a:p>')
  + '</p:spTree></p:cSld></p:sld>';

export const NOTES_A = `${XML}<p:notes ${P_NS}><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>`
  + sp(2, '<p:ph type="sldImg"/>', '<a:p><a:endParaRPr/></a:p>')
  + sp(3, '<p:ph type="body" idx="1"/>', '<a:p><a:r><a:rPr lang="en-US"/><a:t>Speaker notes</a:t></a:r></a:p>')
  + '</p:spTree></p:cSld></p:notes>';

/** slide2.xml 是第 1 页（封面，隐藏），slide1.xml 是第 2 页：文件名顺序和页序不同 */
export function makePptx(slideA = SLIDE_A): Promise<Buffer> {
  return pack({
    '[Content_Types].xml': `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/><Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/><Override PartName="/ppt/slides/slide2.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/><Override PartName="/ppt/notesSlides/notesSlide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml"/></Types>`,
    '_rels/.rels': `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="ppt/presentation.xml"/></Relationships>`,
    'ppt/presentation.xml': `${XML}<p:presentation ${P_NS}><p:sldIdLst><p:sldId id="256" r:id="rId3"/><p:sldId id="257" r:id="rId2"/></p:sldIdLst><p:sldSz cx="9144000" cy="6858000"/></p:presentation>`,
    'ppt/_rels/presentation.xml.rels': `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId2" Type="${REL}/slide" Target="slides/slide1.xml"/><Relationship Id="rId3" Type="${REL}/slide" Target="slides/slide2.xml"/></Relationships>`,
    'ppt/slides/slide1.xml': slideA,
    'ppt/slides/_rels/slide1.xml.rels': `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/notesSlide" Target="../notesSlides/notesSlide1.xml"/></Relationships>`,
    'ppt/slides/slide2.xml': SLIDE_B,
    'ppt/notesSlides/notesSlide1.xml': NOTES_A,
  });
}

// ---------- Excel ----------

const S_NS = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';

export const SHEET1 = `${XML}<worksheet ${S_NS}><sheetPr/><dimension ref="A1:F4"/><sheetViews><sheetView workbookViewId="0"/></sheetViews><cols><col min="3" max="3" width="12" style="1" customWidth="1"/></cols><sheetData>`
  + '<row r="1" spans="1:6"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c><c r="D1" s="3" t="s"><v>5</v></c><c r="E1" s="3"/></row>'
  + '<row r="2" spans="1:6"><c r="A2" t="s"><v>3</v></c><c r="B2"><v>3</v></c><c r="C2" s="1"><v>45296</v></c><c r="F2"><f t="shared" ref="F2:F3" si="0">B2*2</f><v>6</v></c></row>'
  + '<row r="3" spans="1:6"><c r="A3" t="s"><v>4</v></c><c r="B3"><v>4</v></c><c r="C3" s="2"><v>12</v></c><c r="F3"><f t="shared" si="0"/><v>8</v></c></row>'
  + '<row r="4" spans="1:6"><c r="A4" t="inlineStr"><is><t>Total</t></is></c><c r="B4"><f>SUM(B2:B3)</f><v>7</v></c></row>'
  + '</sheetData><mergeCells count="1"><mergeCell ref="D1:E1"/></mergeCells><pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/></worksheet>';

export const SHEET2 = `${XML}<worksheet ${S_NS}><dimension ref="A1"/><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData></worksheet>`;

export const XLSX_STYLES = `${XML}<styleSheet ${S_NS}><numFmts count="1"><numFmt numFmtId="164" formatCode="yyyy\\-mm\\-dd"/></numFmts><fonts count="1"><font><sz val="11"/></font></fonts><fills count="1"><fill><patternFill patternType="none"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="4"><xf numFmtId="0"/><xf numFmtId="164" applyNumberFormat="1"/><xf numFmtId="49" applyNumberFormat="1"/><xf numFmtId="0" applyAlignment="1"><alignment horizontal="center"/></xf></cellXfs></styleSheet>`;

export const SST = `${XML}<sst ${S_NS} count="6" uniqueCount="6"><si><t>Name</t></si><si><t>Qty</t></si><si><t>Date</t></si><si><t>apple</t></si><si><r><t>pe</t></r><r><rPr><b/></rPr><t>ar</t></r></si><si><t>Merged</t></si></sst>`;

export function makeXlsx(sheet1 = SHEET1, o: { calcPr?: boolean; calcChain?: boolean; extra?: Record<string, string> } = {}): Promise<Buffer> {
  const calc = o.calcChain !== false;
  return pack({
    '[Content_Types].xml': `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/><Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>${calc ? '<Override PartName="/xl/calcChain.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.calcChain+xml"/>' : ''}</Types>`,
    '_rels/.rels': `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    'xl/workbook.xml': `${XML}<workbook ${S_NS}><workbookPr/><sheets><sheet name="Data" sheetId="1" r:id="rId1"/><sheet name="Other" sheetId="2" state="hidden" r:id="rId2"/></sheets><definedNames><definedName name="x">Data!$A$1</definedName></definedNames>${o.calcPr ? '<calcPr calcId="191029"/>' : ''}<extLst><ext uri="{x}"/></extLst></workbook>`,
    'xl/_rels/workbook.xml.rels': `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${REL}/worksheet" Target="worksheets/sheet2.xml"/><Relationship Id="rId3" Type="${REL}/styles" Target="styles.xml"/><Relationship Id="rId4" Type="${REL}/sharedStrings" Target="sharedStrings.xml"/>${calc ? `<Relationship Id="rId5" Type="${REL}/calcChain" Target="calcChain.xml"/>` : ''}</Relationships>`,
    'xl/worksheets/sheet1.xml': sheet1,
    'xl/worksheets/sheet2.xml': SHEET2,
    'xl/styles.xml': XLSX_STYLES,
    'xl/sharedStrings.xml': SST,
    ...(calc ? { 'xl/calcChain.xml': `${XML}<calcChain ${S_NS}><c r="B4" i="1"/><c r="F2" i="1"/></calcChain>` } : {}),
    ...(o.extra ?? {}),
  });
}
