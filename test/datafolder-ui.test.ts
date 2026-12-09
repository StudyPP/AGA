import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { dataFolderDialog, dataFolderRow, errorLine, examplePath, formatBytes, type DataFolderInfo } from '../web/src/dataFolder.ts';
import { DICTS, makeT } from '../web/src/i18n.ts';
import { matchSettings } from '../web/src/settingsIndex.ts';

const info = (o: Partial<DataFolderInfo> = {}): DataFolderInfo => ({
  dir: 'C:\\Users\\Me\\.aga', defaultDir: 'C:\\Users\\Me\\.aga', source: 'default', restart: 'auto', busy: false, hasWorktrees: false, ...o,
});

describe('data folder row', () => {
  it('env: shows why it can’t change and no change button', () => {
    const v = dataFolderRow(info({ source: 'env' }));
    assert.deepEqual([v.hint.key, v.change, v.cancel, v.notice], ['datafolder.env', false, false, null]);
  });
  it('default / custom: one change button', () => {
    for (const source of ['default', 'custom'] as const) {
      const v = dataFolderRow(info({ source }));
      assert.deepEqual([v.hint.key, v.change, v.cancel, v.dismiss, v.notice], ['datafolder.hint', true, false, false, null]);
    }
  });
  it('pending (browser / command line): says what happens at the next start, offers cancel', () => {
    const v = dataFolderRow(info({ restart: 'manual', pending: { mode: 'move', to: 'D:\\AGA', at: 1 } }));
    assert.deepEqual([v.notice?.key, v.notice?.vars?.to, v.change, v.cancel], ['datafolder.pending', 'D:\\AGA', false, true]);
    assert.equal(dataFolderRow(info({ pending: { mode: 'switch', to: 'E:\\x', at: 1 } })).notice?.key, 'datafolder.pendingSwitch');
  });
  it('last error: a warning line with the reason and an OK button', () => {
    const v = dataFolderRow(info({ lastError: { code: 'no-space', to: 'D:\\AGA', at: 1 } }));
    assert.deepEqual([v.notice?.key, v.notice?.reason, v.notice?.tone, v.dismiss, v.change], ['datafolder.failed', 'no-space', 'warn', true, true]);
    assert.equal(dataFolderRow(info({ lastError: { code: 'missing', to: 'D:\\AGA', at: 1 } })).notice?.key, 'datafolder.missing');
  });
  it('a failed switch says “couldn’t switch”, not “couldn’t move”', () => {
    assert.equal(dataFolderRow(info({ lastError: { code: 'in-use', to: 'D:\\Old', at: 1, mode: 'switch' } })).notice?.key, 'datafolder.failedSwitch');
    assert.equal(errorLine({ code: 'in-use', to: 'x', at: 1, mode: 'move' }).key, 'datafolder.failed');
    assert.equal(errorLine({ code: 'unsafe', to: 'x', at: 1 }).key, 'datafolder.unsafe');
  });
  it('missing folder: says the data is still there; offers to switch back once the drive is back; OK hides it but keeps the way back', () => {
    const e = { code: 'missing', to: 'D:\\AGA', at: 1 };
    assert.equal(dataFolderRow(info({ lastError: e })).switchBack, undefined);
    const v = dataFolderRow(info({ lastError: { ...e, reachable: true } }));
    assert.deepEqual([v.notice?.key, v.switchBack, v.dismiss], ['datafolder.missing', 'D:\\AGA', true]);
    assert.ok(!makeT('zh')('datafolder.missing', { to: 'D:\\AGA' }).includes('上次'), 'no “last time” in the session where it happened');
    // 点过“知道了”：那一行不再显示，对话框里还能一键换回去
    const seen = info({ lastError: { ...e, reachable: true, seen: true } });
    assert.equal(dataFolderRow(seen).notice, null);
    assert.equal(dataFolderDialog(seen, null, false).switchBack, 'D:\\AGA');
  });
  it('finishing a move: no cancel, no change; unreadable data: says what happened', () => {
    const f = dataFolderRow(info({ pending: { mode: 'move', to: 'D:\\AGA', at: 1, step: 'finishing' } }));
    assert.deepEqual([f.notice?.key, f.cancel, f.change], ['datafolder.finishing', false, false]);
    assert.deepEqual(dataFolderRow(info({ unreadable: { backup: 'D:\\AGA\\state.json.unreadable-1' } })).notice?.vars, { file: 'D:\\AGA\\state.json.unreadable-1' });
    assert.equal(dataFolderRow(info({ unreadable: {} })).notice?.key, 'datafolder.unreadableKept');
  });
});

describe('data folder dialog', () => {
  it('has one primary button whose action follows the folder', () => {
    assert.deepEqual(dataFolderDialog(info(), null, false), { line: null, primary: { key: 'datafolder.move', disabled: true } });
    assert.equal(dataFolderDialog(info(), null, true).line?.key, 'datafolder.checking');
    const move = dataFolderDialog(info(), { ok: true, path: 'D:\\AGA', kind: 'empty', needBytes: 30e6, freeBytes: 9e9 }, false);
    assert.deepEqual([move.line?.key, move.primary], ['datafolder.willMove', { key: 'datafolder.move', disabled: false }]);
    assert.deepEqual(move.space, { need: 30e6, free: 9e9 });
    const use = dataFolderDialog(info(), { ok: true, path: 'D:\\Old', kind: 'aga', info: { tasks: 3, projects: 1, savedAt: 0 } }, false);
    assert.deepEqual([use.line?.key, use.line?.vars?.n, use.primary], ['datafolder.willSwitch', 3, { key: 'datafolder.switch', disabled: false }]);
    // 命令行 / 浏览器：AGA 不能自己重启，按钮不写“并重启”
    assert.equal(dataFolderDialog(info({ restart: 'manual' }), { ok: true, path: '/x', kind: 'new' }, false).primary.key, 'datafolder.moveLater');
  });
  it('errors disable the button; not-empty offers the AGA subfolder; busy blocks', () => {
    const e = dataFolderDialog(info(), { ok: false, error: 'not-empty', path: 'D:\\Docs', suggest: 'D:\\Docs\\AGA' }, false);
    assert.deepEqual([e.line?.key, e.line?.tone, e.primary.disabled, e.suggest], ['datafolder.err.not-empty', 'err', true, 'D:\\Docs\\AGA']);
    const b = dataFolderDialog(info({ busy: true }), { ok: true, path: '/x', kind: 'new' }, false);
    assert.deepEqual([b.line?.key, b.primary.disabled], ['datafolder.err.busy', true]);
  });
  it('every error code the server can return has words in both languages', () => {
    const codes = ['forbidden', 'env', 'busy', 'pending', 'started', 'in-use', 'bad-request', 'too-long', 'not-absolute', 'wsl-path', 'network', 'same',
      'inside-current', 'contains-current', 'in-project', 'temp', 'in-app', 'worktree-root', 'not-folder', 'no-parent', 'not-empty', 'bad-data', 'no-data',
      'not-writable', 'no-space', 'missing', 'verify', 'copy-failed', 'source-in-use', 'locked', 'shared', 'changed', 'root'];
    for (const c of codes) for (const l of ['zh', 'en'] as const) assert.ok(`datafolder.err.${c}` in DICTS[l], `${l} ${c}`);
  });
  it('the placeholder is an example, not the current folder', () => {
    assert.equal(examplePath(info()), 'D:\\AGA');
    assert.equal(examplePath(info({ dir: '/home/me/.aga', defaultDir: '/home/me/.aga' })), '~/Documents/AGA');
    assert.equal(makeT('zh')('datafolder.example', { path: 'D:\\AGA' }), '例如 D:\\AGA');
  });
  it('formats sizes', () => {
    assert.deepEqual([formatBytes(0), formatBytes(1536), formatBytes(20 * 1024 * 1024), formatBytes(1.25 * 1024 ** 3)], ['0 B', '1.5 KB', '20 MB', '1.3 GB']);
  });
});

describe('data folder in settings', () => {
  it('lives in General and is found by 迁移 / location', () => {
    const ids = (q: string) => matchSettings(q, makeT('zh'), makeT('en'), { desktop: true }).map((r) => r.entry.id);
    assert.ok(ids('迁移').includes('general.data'));
    assert.ok(ids('location').includes('general.data'));
    assert.ok(ids('数据位置').includes('general.data'));
    assert.ok(!ids('数据位置').includes('about.data'));
  });
});

describe('startup order (source scan)', () => {
  const src = (p: string) => readFileSync(fileURLToPath(new URL(`../${p}`, import.meta.url)), 'utf8');
  it('the entry points load the server only after the data folder is settled', () => {
    for (const f of ['electron/main.ts', 'server/index.ts']) {
      const s = src(f);
      assert.ok(!/^import\s+(?!type\b)[^;]*from\s+'\.{1,2}\/(server\/)?(app|store)\.ts'/m.test(s), `${f}: no static import of app.ts / store.ts`);
      assert.match(s, /await import\('\.{1,2}\/(server\/)?app\.ts'\)/, `${f}: imports app.ts dynamically`);
      const first = f === 'server/index.ts' ? 'await runChange(' : 'await prepareData()';
      assert.ok(s.includes(first) && s.indexOf(first) < s.indexOf("await import("), `${f}: runs the change first`);
    }
  });
  it('the folder info is read again when the dialog opens and after the server comes back', () => {
    const api = src('web/src/api.ts');
    assert.match(api, /if \(lost\) \{[^}]*dispatchEvent\(new Event\(DATA_FOLDER_EVENT\)\)/);
    const row = src('web/src/SettingsData.tsx');
    assert.match(row, /addEventListener\(DATA_FOLDER_EVENT/);
    assert.match(row, /const show = \(prefill: string\) => \{ setOpen\(prefill\); void load\(\); \}/);
    assert.match(src('web/src/App.tsx'), /addEventListener\(DATA_FOLDER_EVENT/);
  });
  it('long paths are cut at the start, so the folder name stays visible', () => {
    assert.match(src('web/src/SettingsData.tsx'), /df-path" title=\{info\.dir\}><bdi>/);
    assert.match(src('web/src/styles.css'), /\.df-path \{[^}]*direction: rtl/);
  });
  it('the missing-folder dialog says the default folder starts empty and how to get back', () => {
    const m = src('electron/main.ts');
    assert.ok(m.includes('用默认位置会打开一个空的 AGA') && m.includes('The default folder starts empty'));
    assert.match(m, /status !== 'locked'/);
  });
  it('datahome.ts only uses Node built-ins', () => {
    const imports = [...src('server/datahome.ts').matchAll(/^import\s[^;]*?from\s+'([^']+)'/gm)].map((m) => m[1]);
    assert.ok(imports.length > 0);
    assert.deepEqual(imports.filter((m) => !m.startsWith('node:')), []);
  });
});
