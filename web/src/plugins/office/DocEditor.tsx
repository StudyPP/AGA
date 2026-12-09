// Word：像文档一样一段一段地改。图片、图表等只有原子的段落显示成灰色的块；表格每格是几段输入框。
import type { CellBlock, DocBlock, DocxModel, TableRows, TextPara } from '../../../../shared/officeEdit.ts';
import { useT } from '../../i18n.ts';
import { ParaList, type ParaDraft } from './ParaList.tsx';

type Change = (patch: Record<string, string[] | null>) => void;

/** 正文里连着的段落合成一组（拆段、合并只在一组里） */
function groups(blocks: DocBlock[]): ({ t: 'paras'; paras: TextPara[] } | Exclude<DocBlock, { t: 'p' }>)[] {
  const out: ({ t: 'paras'; paras: TextPara[] } | Exclude<DocBlock, { t: 'p' }>)[] = [];
  for (const b of blocks) {
    if (b.t === 'p') {
      const last = out[out.length - 1];
      if (last?.t === 'paras') last.paras.push(b.p); else out.push({ t: 'paras', paras: [b.p] });
    } else out.push(b);
  }
  return out;
}

/** 格子里有嵌套表格时：段落按连续的几段分组，嵌套表格单独画（拆段、合并不跨过表格） */
function CellBlocks({ blocks, draft, onChange }: { blocks: CellBlock[]; draft: ParaDraft; onChange: Change }) {
  const out: ({ t: 'paras'; paras: TextPara[] } | Exclude<CellBlock, { t: 'p' }>)[] = [];
  for (const b of blocks) {
    const last = out[out.length - 1];
    if (b.t === 'p') { if (last?.t === 'paras') last.paras.push(b.p); else out.push({ t: 'paras', paras: [b.p] }); } else out.push(b);
  }
  return <>{out.map((g, i) => (g.t === 'paras' ? <ParaList key={i} paras={g.paras} draft={draft} onChange={onChange} /> : <TableGrid key={i} table={g} draft={draft} onChange={onChange} />))}</>;
}

export function TableGrid({ table, draft, onChange }: { table: TableRows; draft: ParaDraft; onChange: Change }) {
  return (
    <table className="oe-table">
      <tbody>
        {table.rows.map((r, i) => (
          <tr key={i}>
            {r.cells.map((c, j) => (
              'merged' in c
                ? <td key={j} className="oe-merged" colSpan={c.span} />
                : <td key={j} colSpan={c.span}>
                  {c.blocks ? <CellBlocks blocks={c.blocks} draft={draft} onChange={onChange} /> : <ParaList paras={c.paras} draft={draft} onChange={onChange} />}
                </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function DocEditor({ model, draft, onChange }: { model: DocxModel; draft: ParaDraft; onChange: Change }) {
  const { t } = useT();
  return (
    <div className="oe-doc">
      {model.hasAtoms && <div className="oe-note">{t('oe.atomsNote')}</div>}
      <div className="oe-page">
        {groups(model.blocks).map((g, i) => {
          if (g.t === 'paras') return <ParaList key={i} paras={g.paras} draft={draft} onChange={onChange} />;
          if (g.t === 'table') return <TableGrid key={i} table={g} draft={draft} onChange={onChange} />;
          return <div key={i} className="oe-object">{t(`oe.object.${g.what}`)}</div>;
        })}
        {model.truncated > 0 && <div className="oe-note">{t('oe.more', { n: model.truncated })}</div>}
      </div>
    </div>
  );
}
