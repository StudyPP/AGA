// Office 编辑插件在界面里：只经懒加载引用、开关关着时没有编辑器、插件页有开关、文案中英齐全
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { DICTS, makeT } from '../web/src/i18n.ts';
import { matchSettings } from '../web/src/settingsIndex.ts';
import { AGA_PLUGINS, editorFor, pluginOn } from '../web/src/agaPlugins.ts';
import { AGA_PLUGIN_IDS } from '../shared/types.ts';

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const src = (p: string) => readFileSync(join(root, p), 'utf8');
const walk = (dir: string): string[] => readdirSync(join(root, dir), { withFileTypes: true })
  .flatMap((d) => (d.isDirectory() ? walk(join(dir, d.name)) : /\.tsx?$/.test(d.name) ? [join(dir, d.name)] : []));

describe('office edit plugin: UI', () => {
  it('the editor code is only reached through a lazy import() in agaPlugins.ts', () => {
    const users = walk('web/src').filter((f) => !f.includes(join('plugins', 'office')) && /plugins\/office/.test(src(f)));
    assert.deepEqual(users, [join('web/src', 'agaPlugins.ts')]);
    assert.match(src('web/src/agaPlugins.ts'), /lazy\(\(\) => import\('\.\/plugins\/office\/OfficeEditor\.tsx'\)\)/);
    assert.doesNotMatch(src('web/src/agaPlugins.ts'), /^import .*plugins\/office/m);
  });

  it('is off by default; only docx/pptx/xlsx/xlsm get an editor, old formats say why', () => {
    assert.deepEqual(AGA_PLUGINS.map((p) => p.id), [...AGA_PLUGIN_IDS]);
    assert.equal(pluginOn(undefined, 'officeEdit'), false);
    assert.equal(editorFor('a.docx', {}), null);
    assert.equal(editorFor('a.docx', { plugins: { officeEdit: false } }), null);
    const on = { plugins: { officeEdit: true } };
    for (const f of ['a.docx', 'b/C.PPTX', 'c.xlsx', 'd.xlsm']) assert.ok(editorFor(f, on) && !editorFor(f, on)!.readOnly, f);
    assert.equal(editorFor('a.doc', on)?.readOnly, 'oe.legacy');
    assert.equal(editorFor('a.odt', on)?.readOnly, 'oe.odf');
    assert.equal(editorFor('a.pdf', on), null);
    assert.equal(editorFor('a.md', on), null);
  });

  it('the plugins page lists the AGA plugins with a switch that saves settings.plugins', () => {
    const p = src('web/src/Plugins.tsx');
    assert.match(p, /AGA_PLUGINS/);
    assert.match(p, /data-aga-plugin/);
    assert.match(p, /setAgaPlugin\(id, v, t\('oe\.offConfirm'\)\)/);
    // 开关：关掉前有没保存的修改时先问，确定后丢掉草稿
    const a = src('web/src/agaPlugins.ts');
    assert.match(a, /api\.settings\(\{ ?plugins: \{ ?\[/);
    assert.match(a, /externalUnsavedCount\(\) > 0[\s\S]*confirm\(confirmText\)[\s\S]*dropExternalDrafts\(\)/);
  });

  it('can be found from Settings search, and General has the same switch', () => {
    for (const q of ['Office', 'Word', 'Excel', 'PowerPoint', 'plugin', '插件']) {
      const ids = matchSettings(q, makeT('zh'), makeT('en'), { desktop: true }).map((r) => r.entry.id);
      assert.ok(ids.includes('general.office-edit'), q);
    }
    assert.match(src('web/src/Settings.tsx'), /<Row id="general\.office-edit"[\s\S]*setAgaPlugin\('officeEdit'/);
    assert.match(DICTS.en['plugins.intro'], /AGA/);
  });

  it('Ctrl+S only saves while focus is inside the editor', () => {
    const e = src('web/src/plugins/office/OfficeEditor.tsx');
    assert.doesNotMatch(e, /window\.addEventListener\('keydown'/);
    assert.match(e, /<div className="oe editor" onKeyDown=\{onKeyDown\}>/);
    // 保存前先提交正在输入的格子
    assert.match(e, /const save = async[\s\S]{0,200}flushRef\.current\?\.\(\);\s*const d = draftRef\.current;/);
  });

  it('Excel: Esc cancels (blur reads refs, not stale state); an IME keydown moves focus into the formula bar', () => {
    const e = src('web/src/plugins/office/SheetEditor.tsx');
    assert.match(e, /onBlur=\{\(\) => \{ if \(editingRef\.current\) commit\(\); else setBuf\(null\); \}\}/);
    assert.match(e, /const commit = \(\) => \{\s*const b = bufRef\.current;/);
    assert.match(e, /k === 'Process' \|\| e\.nativeEvent\.isComposing \|\| e\.keyCode === 229\) \{ startComposing\(\)/);
    assert.doesNotMatch(e, /startTyping[^\n]*requestAnimationFrame/, 'typing focuses the bar right away so a fast second key is not lost');
  });

  it('greyed-out edit buttons look disabled, and the in-app editor button has a label', () => {
    assert.match(src('web/src/styles.css'), /\.icon-btn\[aria-disabled='true'\] \{ opacity: \.35; cursor: default; \}/);
    const p = src('web/src/SidePanel.tsx');
    assert.match(p, /<Icon name="edit" size=\{13\} \/>\{editing \? t\('oe\.stop'\) : t\('oe\.edit'\)\}/);
    // 插件打开时 “在 Word 中编辑” 收起来（只留一个 ✎）
    assert.match(p, /file\.kind === 'office' && local && !plug &&/);
  });

  it('every text key used by the editor exists in Chinese and English', () => {
    const keys = new Set<string>();
    for (const f of [...walk('web/src/plugins'), 'web/src/agaPlugins.ts', 'web/src/SidePanel.tsx', 'web/src/Plugins.tsx']) {
      for (const m of src(f).matchAll(/\bt\(\s*'([\w.-]+)'/g)) keys.add(m[1]);
    }
    for (const p of AGA_PLUGINS) { keys.add(p.name); keys.add(p.desc); }
    for (const k of ['oe.legacy', 'oe.odf', 'oe.remote', 'oe.ro.signed', 'oe.ro.protected', 'oe.ro.track-changes', 'oe.lock.protected']) keys.add(k);
    const missing = [...keys].filter((k) => !(k in DICTS.zh) || !(k in DICTS.en));
    assert.deepEqual(missing, []);
    // 服务端的错误码都有说明
    const codes = ['plugin-off', 'open-in-office', 'file-locked', 'edit-mismatch', 'locked', 'atom-changed', 'new-func', 'too-long', 'encrypted', 'damaged', 'strict', 'verify-failed', 'backup-failed', 'remote-unsupported', 'changed-on-disk',
      'bad-formula', 'read-only', 'file-read-only', 'hard-link', 'no-permission', 'too-complex'];
    assert.deepEqual(codes.filter((c) => !(`err.${c}` in DICTS.zh) || !(`err.${c}` in DICTS.en)), []);
  });
});

describe('office edit plugin: keeping edits after the file changed on disk', async () => {
  const { cellCtx, keepCell, keepPara, paraCtx } = await import('../web/src/plugins/office/rebase.ts');
  const { emptyDraft } = { emptyDraft: (base: string) => ({ base, paras: {}, olds: {}, cells: {}, ctx: {} }) as any };
  type Sheet = import('../shared/officeEdit.ts').SheetWindow;
  const sheet = (rows: string[][]): Sheet => {
    const cells: Sheet['cells'] = {};
    rows.forEach((r, i) => r.forEach((v, c) => { if (v) cells[`${String.fromCharCode(65 + c)}${i + 1}`] = { t: 's', v, edit: v }; }));
    return { idx: 0, rows: rows.length, cols: 4, cells, merges: [], lockedRanges: [], canAdd: true, truncated: false };
  };
  const docx = (texts: string[]) => ({ kind: 'docx' as const, truncated: 0, hasAtoms: false, blocks: texts.map((text, i) => ({ t: 'p' as const, p: { id: `p${i}`, text, canDelete: true } })) });

  it('a cell filled in row 5 is dropped when a row was inserted above it (the new row 5 is another record)', () => {
    const before = sheet([['Name', 'Qty', 'Due', 'Status'], ['a', '1', 'x', ''], ['b', '2', 'y', ''], ['c', '3', 'z', ''], ['d', '4', 'w', '']]);
    const d = emptyDraft('old');
    const edit = { sheet: 0, ref: 'D5', old: '', input: 'done' };
    d.cells['0!D5'] = edit; d.ctx['0!D5'] = cellCtx(before, 'D5');
    assert.equal(keepCell(d, edit, before), true, 'same file: kept');
    const after = sheet([['Name', 'Qty', 'Due', 'Status'], ['new', '0', 'q', ''], ['a', '1', 'x', ''], ['b', '2', 'y', ''], ['c', '3', 'z', ''], ['d', '4', 'w', '']]);
    assert.equal(keepCell(d, edit, after), false);
    // 整行都是空的：没法确认是同一条记录
    const blank = sheet([['Name'], [], [], [], []]);
    const e2 = { sheet: 0, ref: 'B4', old: '', input: 'x' };
    d.ctx['0!B4'] = cellCtx(blank, 'B4');
    assert.equal(keepCell(d, e2, blank), false);
  });

  it('a paragraph edit is dropped when its neighbours moved, even if the text repeats (TBD)', () => {
    const before = docx(['Intro', 'TBD', 'Risks', 'TBD', 'End']);
    const d = emptyDraft('old');
    d.paras.p1 = ['Done']; d.olds.p1 = 'TBD'; d.ctx.p1 = paraCtx(before, 'p1');
    assert.equal(keepPara(d, 'p1', before), true);
    // agent 在最前面插了一段：p1 现在是原来的 p0（Intro），p3 的位置上又是 TBD
    assert.equal(keepPara(d, 'p1', docx(['New', 'Intro', 'TBD', 'Risks', 'TBD', 'End'])), false);
    assert.equal(keepPara(d, 'p1', docx(['Intro', 'TBD', 'Risks', 'TBD', 'End', 'Appendix'])), true, 'a change elsewhere keeps it');
  });
});
