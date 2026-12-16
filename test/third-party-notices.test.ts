// THIRD_PARTY_NOTICES.txt：从构建结果找出打包进去的包，生成许可证全文；缺许可证时构建失败
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Plugin } from 'vite';
import { copyrightText, NOTICES_FILE } from '../scripts/linux-package.mjs';
import {
  collectNotices, EXTRA_LICENSE_TEXTS, homepageOf, LICENSE_CHOICES, MANUAL_ENTRIES, MUST_INCLUDE, packageOfFile, packagesFromMetafile, packagesFromRollupBundle, readmeLicenseSection,
  uniquePackages, writeNotices,
} from '../scripts/third-party-notices.mjs';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const MIT = 'MIT License\n\nCopyright (c) 2020 Mit Author\n\nPermission is hereby granted, free of charge, ...\n';
const APACHE = '                                 Apache License\n                           Version 2.0, January 2004\n\n   TERMS AND CONDITIONS ...\n';

const root = mkdtempSync(join(tmpdir(), 'aga-notices-'));
after(() => rmSync(root, { recursive: true, force: true }));

function pkg(dir: string, json: Record<string, unknown>, files: Record<string, string> = {}) {
  const d = join(root, dir);
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, 'package.json'), JSON.stringify(json));
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(dirname(join(d, f)), { recursive: true });
    writeFileSync(join(d, f), text);
  }
}

pkg('node_modules/mit-pkg', { name: 'mit-pkg', version: '1.2.3', license: 'MIT', repository: 'git+https://github.com/x/mit-pkg.git' },
  { LICENSE: MIT, 'index.js': '' });
pkg('node_modules/@scope/apache-pkg', { name: '@scope/apache-pkg', version: '4.0.0', license: 'Apache-2.0', homepage: 'https://apache.example' },
  { 'LICENSE.txt': APACHE, NOTICE: 'Apache Pkg\nCopyright 2021 The Apache Pkg Authors\n', 'lib/a.js': '' });
pkg('node_modules/no-license', { name: 'no-license', version: '0.0.1', license: 'MIT' }, { 'index.js': '' });
pkg('node_modules/readme-only', { name: 'readme-only', version: '1.0.0', license: 'MIT' }, {
  'README.md': '# readme-only\n\nUsage...\n\n## License\n\n(MIT)\n\nCopyright (c) 2013 Someone &lt;someone@example.invalid&gt;\n\nPermission is hereby granted...\n\n## Other\n\nnot this\n',
});
pkg('node_modules/dual', { name: 'dual', version: '2.0.0', license: '(MIT OR GPL-3.0-or-later)' }, { 'LICENSE.markdown': MIT });
pkg('node_modules/outer', { name: 'outer', version: '1.0.0', license: 'MIT' }, { LICENSE: MIT, 'dist/outer.min.js': '' });
pkg('node_modules/outer/node_modules/inner', { name: 'inner', version: '9.9.9', license: 'MIT' }, { 'license.md': MIT });
// 同名同版本装在两个地方：只写一次
pkg('node_modules/outer/node_modules/mit-pkg', { name: 'mit-pkg', version: '1.2.3', license: 'MIT' }, { LICENSE: MIT });

const p = (name: string, dir = `node_modules/${name}`) => ({ name, dir });

describe('packageOfFile', () => {
  it('maps files to the package that contains them', () => {
    assert.deepEqual(packageOfFile(join(root, 'node_modules/mit-pkg/index.js'), root), p('mit-pkg'));
    assert.deepEqual(packageOfFile(join(root, 'node_modules/@scope/apache-pkg/lib/a.js'), root), p('@scope/apache-pkg'));
    assert.deepEqual(packageOfFile(join(root, 'node_modules/outer/node_modules/inner/x.js'), root), p('inner', 'node_modules/outer/node_modules/inner'));
    assert.deepEqual(packageOfFile('node_modules/mit-pkg/index.js', root), p('mit-pkg'), 'relative to root');
  });
  it('strips Rollup virtual prefixes and queries', () => {
    assert.deepEqual(packageOfFile(`\0${join(root, 'node_modules/mit-pkg/index.js')}?commonjs-proxy`, root), p('mit-pkg'));
    assert.deepEqual(packageOfFile(join(root, 'node_modules/@scope/apache-pkg/w.mjs?url'), root), p('@scope/apache-pkg'));
  });
  it('ignores project files and things that are not packages', () => {
    assert.equal(packageOfFile(join(root, 'web/src/main.tsx'), root), null);
    assert.equal(packageOfFile('\0vite/preload-helper.js', root), null);
    assert.equal(packageOfFile(join(root, 'node_modules/.vite/deps/x.js'), root), null);
  });
});

describe('package lists from the build', () => {
  it('Rollup: chunk modules with code, CSS modules and asset sources', () => {
    const bundle = {
      'index.js': {
        type: 'chunk',
        modules: {
          [join(root, 'node_modules/mit-pkg/index.js')]: { renderedLength: 120 },
          [join(root, 'node_modules/no-license/index.js')]: { renderedLength: 0 }, // 全被 tree-shake 掉了
          [join(root, 'node_modules/@scope/apache-pkg/style.css')]: { renderedLength: 0 }, // CSS 在 JS 里是空的
          [join(root, 'web/src/main.tsx')]: { renderedLength: 50 },
        },
      },
      'assets/font.woff2': { type: 'asset', originalFileNames: ['../node_modules/outer/files/font.woff2'] },
      'assets/logo.png': { type: 'asset', originalFileNames: ['src/assets/logo.png'] },
    };
    assert.deepEqual(packagesFromRollupBundle(bundle, { root, assetBase: join(root, 'web') }), [
      p('@scope/apache-pkg'), p('mit-pkg'), p('outer'),
    ]);
  });
  it('esbuild metafile: inputs that have bytes in an output', () => {
    const metafile = {
      inputs: {},
      outputs: {
        'out.cjs': {
          inputs: {
            'node_modules/mit-pkg/index.js': { bytesInOutput: 10 },
            'node_modules/no-license/index.js': { bytesInOutput: 0 },
            'node_modules/outer/node_modules/inner/x.js': { bytesInOutput: 5 },
            '(disabled):fs': { bytesInOutput: 3 },
            'server/index.ts': { bytesInOutput: 100 },
          },
        },
      },
    };
    assert.deepEqual(packagesFromMetafile(metafile, { root, workDir: root }), [p('inner', 'node_modules/outer/node_modules/inner'), p('mit-pkg')]);
  });
  it('dedupes by folder and sorts by name', () => {
    assert.deepEqual(uniquePackages([p('b'), null, p('a'), p('b')]), [p('a'), p('b')]);
  });
});

describe('collectNotices', () => {
  it('reads licence files and NOTICE files, sorted by name', () => {
    const entries = collectNotices([p('mit-pkg'), p('@scope/apache-pkg'), p('mit-pkg', 'node_modules/outer/node_modules/mit-pkg')], { root, embedded: {} });
    assert.deepEqual(entries.map((e) => `${e.name}@${e.version}`), ['@scope/apache-pkg@4.0.0', 'mit-pkg@1.2.3']);
    const [apache, mit] = entries;
    assert.equal(apache.license, 'Apache-2.0');
    assert.equal(apache.homepage, 'https://apache.example');
    assert.deepEqual(apache.licenseTexts.map((t) => t.file), ['LICENSE.txt']);
    assert.match(apache.licenseTexts[0].text, /Apache License/);
    assert.deepEqual(apache.noticeTexts, [{ file: 'NOTICE', text: 'Apache Pkg\nCopyright 2021 The Apache Pkg Authors' }]);
    assert.equal(mit.license, 'MIT');
    assert.equal(mit.homepage, 'https://github.com/x/mit-pkg');
    assert.match(mit.licenseTexts[0].text, /Copyright \(c\) 2020 Mit Author/);
    assert.deepEqual(mit.noticeTexts, []);
  });

  it('fails when a bundled package has no licence text, naming every such package', () => {
    assert.throws(() => collectNotices([p('mit-pkg'), p('no-license'), p('readme-only')], { root, overrides: {}, embedded: {} }), (e: Error) => {
      assert.match(e.message, /no-license@0\.0\.1/);
      assert.match(e.message, /readme-only@1\.0\.0/);
      assert.doesNotMatch(e.message, /mit-pkg/);
      return true;
    });
  });

  it('an override needs a reason; the README variant takes the License section', () => {
    assert.throws(() => collectNotices([p('readme-only')], { root, overrides: { 'readme-only': { why: '', readme: true } }, embedded: {} }), /readme-only/);
    const [e] = collectNotices([p('readme-only')], { root, overrides: { 'readme-only': { why: 'no LICENSE file', readme: true } }, embedded: {} });
    assert.equal(e.licenseTexts[0].text, '(MIT)\n\nCopyright (c) 2013 Someone <someone@example.invalid>\n\nPermission is hereby granted...');
    assert.match(e.licenseTexts[0].file, /README\.md.*no LICENSE file/);
    // README 里没有 License 一节：仍然失败
    assert.throws(() => collectNotices([p('no-license')], { root, overrides: { 'no-license': { why: 'x', readme: true } }, embedded: {} }), /no-license/);
  });

  it('adds packages that are pre-bundled inside another package', () => {
    const entries = collectNotices([p('outer')], { root, embedded: { outer: ['inner'] } });
    assert.deepEqual(entries.map((x) => x.name), ['inner', 'outer']);
    assert.throws(() => collectNotices([p('outer')], { root, embedded: { outer: ['missing-dep'] } }), /missing-dep/);
  });

  it('records the chosen licence of a dual-licensed package and fails if that choice is no longer offered', () => {
    const [e] = collectNotices([p('dual')], { root, embedded: {}, choices: { dual: 'MIT' } });
    assert.equal(e.chosen, 'MIT');
    assert.throws(() => collectNotices([p('dual')], { root, embedded: {}, choices: { dual: 'Apache-2.0' } }), /Apache-2\.0/);
    // GPL-3.0 不能被 GPL-3.0-or-later 里的前缀误认
    assert.throws(() => collectNotices([p('dual')], { root, embedded: {}, choices: { dual: 'GPL-3.0' } }), /GPL-3\.0/);
  });
});

describe('THIRD_PARTY_NOTICES.txt', () => {
  const out = join(root, 'THIRD_PARTY_NOTICES.txt');
  const { text, entries } = writeNotices({
    packages: [p('mit-pkg'), p('@scope/apache-pkg'), p('dual')], out, target: 'desktop', version: '9.9.9', root,
    agaLicense: 'MIT License\n\nCopyright (c) 2026 AGA', embedded: {}, choices: { dual: 'MIT' }, manual: [], mustInclude: [],
  });

  it('is written to the given file', () => {
    assert.equal(readFileSync(out, 'utf8'), text);
    assert.equal(entries.length, 3);
  });
  it('has a header: what it is, AGA\'s own licence, where Electron and Chromium notices are', () => {
    assert.ok(text.startsWith('THIRD-PARTY SOFTWARE NOTICES AND LICENSES\nAGA 9.9.9 (desktop app)\n'));
    assert.match(text, /AGA .* is licensed under the MIT License/);
    assert.match(text, /Copyright \(c\) 2026 AGA/);
    assert.match(text, /LICENSES\.chromium\.html/);
  });
  it('lists every package with version, licence, homepage and the full texts', () => {
    assert.match(text, /^@scope\/apache-pkg 4\.0\.0 +Apache-2\.0$/m);
    assert.match(text, /^mit-pkg 1\.2\.3 +MIT$/m);
    assert.match(text, /^dual 2\.0\.0\nLicense: \(MIT OR GPL-3\.0-or-later\)\nAGA uses it under: MIT$/m);
    assert.match(text, /^Homepage: https:\/\/apache\.example$/m);
    assert.match(text, /--- LICENSE\.txt ---\n\n {33}Apache License/);
    assert.match(text, /--- NOTICE ---\n\nApache Pkg\nCopyright 2021 The Apache Pkg Authors/);
    assert.match(text, /--- LICENSE\.markdown ---/);
    assert.ok(text.indexOf('\n@scope/apache-pkg 4.0.0\nLicense') < text.indexOf('\nmit-pkg 1.2.3\nLicense'), 'sorted');
  });
  it('the VS Code variant does not point at Electron files', () => {
    const vs = writeNotices({ packages: [p('mit-pkg')], target: 'vscode', root, agaLicense: 'MIT', embedded: {}, manual: [], mustInclude: [] }).text;
    assert.match(vs, /\(VS Code extension\)/);
    assert.doesNotMatch(vs, /LICENSES\.chromium\.html/);
  });
});

describe('helpers', () => {
  it('homepageOf turns repository fields into URLs', () => {
    assert.equal(homepageOf({ repository: 'github:a/b' }), 'https://github.com/a/b');
    assert.equal(homepageOf({ repository: 'a/b' }), 'https://github.com/a/b');
    assert.equal(homepageOf({ repository: { url: 'git://github.com/a/b.git' } }), 'https://github.com/a/b');
    assert.equal(homepageOf({ repository: { url: 'git+ssh://git@github.com/a/b.git' } }), 'https://github.com/a/b');
    assert.equal(homepageOf({}), '');
  });
  it('readmeLicenseSection stops at the next heading of the same level', () => {
    assert.equal(readmeLicenseSection('# x\n## Licence\nA\n### sub\nB\n## Next\nC'), 'A\n### sub\nB');
    assert.equal(readmeLicenseSection('# x\nno licence'), '');
  });
});

describe('wiring', () => {
  it('vite.config.ts records the bundled packages during the build', async () => {
    const { default: config } = await import('../vite.config.ts');
    const plugins = (config.plugins ?? []).flat(Infinity as 1) as Plugin[];
    const collector = plugins.find((x) => x && x.name === 'aga:bundled-packages');
    assert.ok(collector, 'collector plugin is in vite.config.ts');
    assert.equal(collector.apply, 'build');
    assert.equal(typeof collector.generateBundle, 'function');
    assert.match(readFileSync(join(REPO, 'vite.config.ts'), 'utf8'), /packagesFromRollupBundle/);
  });

  it('the collector writes .bundled-packages.json from the bundle', async () => {
    const { default: config } = await import('../vite.config.ts');
    const collector = ((config.plugins ?? []).flat(Infinity as 1) as Plugin[]).find((x) => x && x.name === 'aga:bundled-packages')!;
    const emitted: { fileName?: string; source?: string }[] = [];
    const ctx = { emitFile: (f: { fileName?: string; source?: string }) => { emitted.push(f); return 'ref'; } };
    (collector.configResolved as unknown as (c: { root: string }) => void)({ root: join(REPO, 'web') });
    const bundle = { 'a.js': { type: 'chunk', modules: { [join(REPO, 'node_modules/react/index.js')]: { renderedLength: 10 } } } };
    (collector.generateBundle as unknown as (this: typeof ctx, o: unknown, b: unknown) => void).call(ctx, {}, bundle);
    assert.equal(emitted[0].fileName, '.bundled-packages.json');
    assert.deepEqual(JSON.parse(emitted[0].source!), { packages: [{ name: 'react', dir: 'node_modules/react' }] });
  });

  it('desktop and VS Code builds write THIRD_PARTY_NOTICES.txt from the build\'s package lists', () => {
    for (const f of ['scripts/build-desktop.mjs', 'scripts/build-vscode.mjs']) {
      const src = readFileSync(join(REPO, f), 'utf8');
      assert.match(src, /metafile: true/, f);
      assert.match(src, /packagesFromMetafile/, f);
      assert.match(src, /\.bundled-packages\.json/, f);
      assert.match(src, /writeNotices\(/, f);
      // 包列表本身不放进发出去的文件里
      assert.match(src, /filter: \(f\) => !f\.endsWith\('\.bundled-packages\.json'\)/, f);
    }
    assert.match(readFileSync(join(REPO, 'scripts/build-vscode.mjs'), 'utf8'), /THIRD_PARTY_NOTICES\.txt/);
    const desktop = readFileSync(join(REPO, 'scripts/build-desktop.mjs'), 'utf8');
    assert.match(desktop, /name: 'node-pty'/);
    assert.match(desktop, /Contents\/Resources/, 'macOS: inside AGA.app');
    assert.match(desktop, /notices }\);/, 'Linux build gets the notices');
    const linux = readFileSync(join(REPO, 'scripts/linux-package.mjs'), 'utf8');
    assert.match(linux, /writeMode\(join\(out, NOTICES_FILE\), notices/);
    assert.equal(NOTICES_FILE, 'THIRD_PARTY_NOTICES.txt');
    assert.match(copyrightText(), /\/opt\/AGA\/THIRD_PARTY_NOTICES\.txt/);
  });

  it('the real dependencies have licence texts and the licence choices still hold', () => {
    const names = ['react', 'react-dom', 'marked', 'dompurify', 'pdfjs-dist', 'xlsx', 'jszip', 'docx-preview', '@xterm/xterm',
      '@fontsource-variable/fraunces', 'ws', 'node-pty', 'node-addon-api'];
    const entries = collectNotices(names.map((n) => p(n)), { root: REPO });
    for (const n of [...names, 'pako']) assert.ok(entries.some((e) => e.name === n), n);
    for (const [name, chosen] of Object.entries(LICENSE_CHOICES)) assert.equal(entries.find((e) => e.name === name)?.chosen, chosen);
    assert.equal(entries.find((e) => e.name === '@fontsource-variable/fraunces')?.license, 'OFL-1.1');
  });
});

describe('licences that are not in a LICENSE file', () => {
  pkg('node_modules/and-pkg', { name: 'and-pkg', version: '1.0.0', license: '(MIT AND Zlib)' }, {
    LICENSE: MIT, 'lib/z.js': "'use strict';\n\n// (C) 1995 Zlib Authors\n//\n// This software is provided 'as-is'.\n//\n// 3. This notice may not be removed or altered.\n\nmodule.exports = 1;\n",
  });

  it('“A AND B”: fails until the second licence has its text', () => {
    assert.throws(() => collectNotices([p('and-pkg')], { root, embedded: {}, extras: {} }), /and-pkg@1\.0\.0.*Zlib/);
  });

  it('takes the missing text from a source header, up to the given line', () => {
    const [e] = collectNotices([p('and-pkg')], { root, embedded: {}, extras: { 'and-pkg': [{ id: 'Zlib', why: 'test', fromFile: 'lib/z.js', until: 'This notice may not be removed' }] } });
    const z = e.licenseTexts.find((t) => t.file.startsWith('Zlib'));
    assert.ok(z);
    assert.match(z.text, /^\(C\) 1995 Zlib Authors\n\nThis software is provided 'as-is'\.\n\n3\. This notice may not be removed or altered\.$/);
  });

  it('fails when the source header has moved', () => {
    assert.throws(() => collectNotices([p('and-pkg')], { root, embedded: {}, extras: { 'and-pkg': [{ id: 'Zlib', why: 'test', fromFile: 'lib/z.js', until: 'not there' }] } }), /Zlib/);
  });

  it('the real pako gets its zlib licence', () => {
    const [e] = collectNotices([p('pako')], { root: REPO, embedded: {}, extras: EXTRA_LICENSE_TEXTS });
    assert.ok(e.licenseTexts.some((t) => /Jean-loup Gailly and Mark Adler/.test(t.text) && /may not be removed/.test(t.text)));
  });

  it('refuses an empty or broken package list', () => {
    assert.deepEqual(MUST_INCLUDE.slice().sort(), ['marked', 'react', 'react-dom', 'ws']);
    assert.throws(() => writeNotices({ packages: [], root: REPO, target: 'vscode' }), /react/);
  });

  it('hand-written entries for icon path data are in every notices file', () => {
    const { text } = writeNotices({ packages: MUST_INCLUDE.map((n: string) => p(n)), root: REPO, target: 'vscode' });
    for (const m of MANUAL_ENTRIES) assert.ok(text.includes(m.name), m.name);
    assert.match(text, /Cole Bemis/);
    assert.match(text, /LobeHub/);
  });
});
