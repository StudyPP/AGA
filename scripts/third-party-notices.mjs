// THIRD_PARTY_NOTICES.txt：每个下载包（桌面版、VS Code 插件）都带上它打包进去的第三方代码和素材的许可证全文。
//
// 打进了哪些包，从构建本身拿，不看 package.json：
//   - 界面（vite）：vite.config.ts 里的 bundledPackagesPlugin 在 generateBundle 时看每个 chunk 的模块
//     和每个素材文件（字体等）的来源，写 dist/web/.bundled-packages.json
//   - 主进程、本地服务、插件入口（esbuild）：build 时开 metafile，packagesFromMetafile 读出来
//   - node-pty 是原样复制的（桌面版），由 build-desktop.mjs 直接加进列表
// 然后 writeNotices 按包名排序、去重，写出包名、版本、许可证、主页和许可证文件（LICENSE / LICENCE / COPYING）全文，
// 有 NOTICE 文件的（Apache-2.0 要求随附）也写进去。打进去的包找不到许可证全文就让构建失败。
//
//   node scripts/third-party-notices.mjs --target desktop|vscode --out <文件> <包列表.json> [...]
//     包列表：.bundled-packages.json 的格式（{ packages: [{ name, dir }] }，dir 相对仓库根目录）
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

/** 许可证全文所在的文件：LICENSE、LICENCE、COPYING，以及 LICENSE.md、LICENSE-MIT、license.txt 之类 */
export const LICENSE_FILE = /^(?:licen[cs]e|copying)(?:[-._].*)?$/i;
/** NOTICE 文件（Apache-2.0 第 4(d) 条：再分发时要随附） */
export const NOTICE_FILE = /^notice(?:[-._].*)?$/i;

/**
 * 包里没有单独的许可证文件时的例外（按包名），必须写 why：
 *   { why, readme: true }  许可证全文在这个包自己的 README 的 License 一节里：取那一节（取不到仍然失败）
 *   { why, text }          直接给全文（上游哪里都没有全文时才用）
 * 只在确实没有别的办法时加
 */
export const LICENSE_OVERRIDES = {
  // jszip -> readable-stream 2 -> isarray（本地服务里的 Office 编辑）：1.0.0 只在 README 里有 MIT 全文和版权行
  isarray: { why: 'the package has no LICENSE file; this is the License section of its README', readme: true },
};

/** README 里 “License” 标题下面的那一节（到下一个同级或更高级的标题为止）；没有返回 '' */
export function readmeLicenseSection(markdown) {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const start = lines.findIndex((l) => /^#{1,6}\s*licen[cs]e\b/i.test(l));
  if (start < 0) return '';
  const level = /^#+/.exec(lines[start])[0].length;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    const m = /^(#{1,6})\s/.exec(lines[i]);
    if (m && m[1].length <= level) { end = i; break; }
  }
  return lines.slice(start + 1, end).join('\n')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
    .trim();
}

/**
 * 包自带的许可证文件不全时另外补的全文（按包名，有许可证文件也照样加上）：
 *   { id, why, fromFile, until }  从这个包里的某个文件开头的注释里取：取到含 until 的那一行为止（取不到构建失败）
 *   { id, why, text }             直接给全文
 * id 是 SPDX 写法：许可证是 “A AND B” 时，每一个都要有全文（见 collectNotices）
 */
export const EXTRA_LICENSE_TEXTS = {
  // pako 是 (MIT AND Zlib)，LICENSE 里只有 MIT；zlib 的许可证只在源文件开头的注释里，打包时注释被去掉了
  pako: [{ id: 'Zlib', why: 'pako is "(MIT AND Zlib)"; its LICENSE file has only the MIT part, the zlib licence is in its source headers', fromFile: 'lib/zlib/deflate.js', until: 'This notice may not be removed' }],
  // DOMPurify 的发布文件里带着 regenerator-runtime（MIT）的一小段代码，只留了一行出处
  dompurify: [{ id: 'MIT', why: 'DOMPurify\'s distributed files include code from regenerator-runtime', text: MIT_TEXT('Copyright (c) 2014-present, Facebook, Inc.', 'regenerator-runtime') }],
};

/**
 * 不是 npm 包、但随应用发出去的第三方内容（手动写的条目，两种下载都有）
 */
export const MANUAL_ENTRIES = [
  { name: 'Feather Icons (some line icons)', version: '', license: 'MIT', homepage: 'https://feathericons.com',
    text: MIT_TEXT('Copyright (c) 2013-2017 Cole Bemis', 'Feather') },
  { name: 'Lucide (some line icons)', version: '', license: 'ISC', homepage: 'https://lucide.dev',
    text: ['ISC License', '', 'Copyright (c) for portions of Lucide are held by Cole Bemis 2013-2022 as part of Feather (MIT). All other copyright (c) for Lucide are held by Lucide Contributors 2022.', '',
      'Permission to use, copy, modify, and/or distribute this software for any purpose with or without fee is hereby granted, provided that the above copyright notice and this permission notice appear in all copies.', '',
      'THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.'].join('\n') },
  { name: 'LobeHub Icons (some agent marks)', version: '', license: 'MIT', homepage: 'https://github.com/lobehub/lobe-icons',
    text: MIT_TEXT('Copyright (c) 2023 LobeHub', 'LobeHub Icons') + '\n\nThe marks themselves are trademarks of their owners and are used only to identify the agent next to its name.' },
];

/** MIT 许可证全文 */
function MIT_TEXT(copyright, _what) {
  return ['MIT License', '', copyright, '',
    'Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:', '',
    'The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.', '',
    'THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.'].join('\n');
}

/** 每次构建都必须出现在打包清单里的包：清单读坏了（例如构建工具换了格式、路径认错）时宁可失败，也不要发出一份空的 */
export const MUST_INCLUDE = ['react', 'react-dom', 'marked', 'ws'];

/**
 * 可以在几种许可证里选一种的包，AGA 用的是哪一种（写在这个包的条目里）。
 * 包声明的许可证里没有这一种时构建失败：许可证变了，要重新看一遍
 */
export const LICENSE_CHOICES = {
  jszip: 'MIT', // (MIT OR GPL-3.0-or-later)
  dompurify: 'Apache-2.0', // (MPL-2.0 OR Apache-2.0)
};

/**
 * 发布时已经把别的包打进自己文件里的包：构建工具只看得到外面这个包，里面的要手动补上。
 * jszip 的浏览器版本（dist/jszip.min.js，界面用的就是它）用 browserify 打进了 pako、lie、immediate 和 setimmediate
 * （dist 文件开头也写了“JSZip uses the library pako”）
 */
export const EMBEDDED_PACKAGES = { jszip: ['pako', 'lie', 'immediate', 'setimmediate'] };

/** 按 Node 的规则从 fromDir 往上找 node_modules/<name>；找到返回 { name, dir }（dir 相对 root） */
function resolvePackageDir(name, fromDir, root) {
  for (let d = fromDir; ; d = resolve(d, '..')) {
    const cand = join(d, 'node_modules', name);
    if (existsSync(join(cand, 'package.json'))) return { name, dir: toPosix(relative(root, cand)) };
    if (resolve(d, '..') === d) return null;
  }
}

/** 加上 EMBEDDED_PACKAGES 里打在别的包里面的包；找不到就抛错 */
export function withEmbedded(packages, { root = ROOT, embedded = EMBEDDED_PACKAGES } = {}) {
  const out = [...packages];
  for (const p of packages) {
    for (const name of embedded[p.name] ?? []) {
      const found = resolvePackageDir(name, resolve(root, p.dir), root);
      if (!found) throw new Error(`${p.name} 里打包了 ${name}，但找不到 ${name} 这个包（npm install）`);
      out.push(found);
    }
  }
  return uniquePackages(out);
}

const toPosix = (p) => p.split(sep).join('/');

/** 文件路径 → 它所在的 npm 包（最后一个 node_modules 后面的那个）：{ name, dir }，dir 相对 root；不在 node_modules 里返回 null */
export function packageOfFile(file, root = ROOT) {
  let f = String(file).replace(/^\0/, '').replace(/[?#].*$/, '');
  if (!f) return null;
  f = toPosix(isAbsolute(f) ? f : resolve(root, f)).replace(/\\/g, '/');
  const i = f.lastIndexOf('/node_modules/');
  if (i < 0) return null;
  const rest = f.slice(i + '/node_modules/'.length).split('/');
  const nameParts = rest.slice(0, rest[0].startsWith('@') ? 2 : 1);
  // 只是 node_modules/@scope 或 node_modules/.bin 之类：不是包
  if (nameParts.length < (rest[0].startsWith('@') ? 2 : 1) || !nameParts.every(Boolean) || nameParts[0].startsWith('.')) return null;
  const name = nameParts.join('/');
  const dir = f.slice(0, i + '/node_modules/'.length) + name;
  return { name, dir: toPosix(relative(root, dir)) };
}

/** 去重（按 dir），按 name、dir 排序 */
export function uniquePackages(list) {
  const byDir = new Map();
  for (const p of list) if (p && !byDir.has(p.dir)) byDir.set(p.dir, { name: p.name, dir: p.dir });
  return [...byDir.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.dir < b.dir ? -1 : a.dir > b.dir ? 1 : 0));
}

/**
 * Rollup / Vite 的输出（generateBundle 的 bundle）里来自 node_modules 的包：
 * chunk 里输出了代码的模块（CSS 模块在 JS 里是空的，也算），和素材文件（字体、worker 等）的原始文件。
 * assetBase：素材的 originalFileName 相对的目录（Vite 是 config.root）
 */
export function packagesFromRollupBundle(bundle, { root = ROOT, assetBase = root } = {}) {
  const out = [];
  for (const item of Object.values(bundle)) {
    if (item.type === 'chunk') {
      for (const [id, info] of Object.entries(item.modules ?? {})) {
        const clean = id.replace(/^\0/, '').replace(/[?#].*$/, '');
        if ((info?.renderedLength ?? 1) > 0 || /\.(?:css|scss|sass|less|styl)$/i.test(clean)) out.push(packageOfFile(id, root));
      }
    } else if (item.type === 'asset') {
      const names = [...(item.originalFileNames ?? []), ...(item.originalFileName ? [item.originalFileName] : [])];
      for (const n of names) out.push(packageOfFile(isAbsolute(n) ? n : resolve(assetBase, n), root));
    }
  }
  return uniquePackages(out);
}

/** esbuild 的 metafile 里真正输出了代码的输入文件所在的包。workDir：esbuild 的 absWorkingDir（metafile 里的路径相对它） */
export function packagesFromMetafile(metafile, { root = ROOT, workDir = root } = {}) {
  const out = [];
  for (const output of Object.values(metafile?.outputs ?? {})) {
    for (const [input, { bytesInOutput }] of Object.entries(output.inputs ?? {})) {
      if (!bytesInOutput) continue;
      // 带命名空间的输入（例如 "(disabled):fs"）不是磁盘上的文件
      if (/^[^/\\]*:/.test(input) && !/^[A-Za-z]:[\\/]/.test(input)) continue;
      out.push(packageOfFile(resolve(workDir, input), root));
    }
  }
  return uniquePackages(out);
}

/** 读包列表文件（.bundled-packages.json 的格式） */
export function readPackageList(file) {
  if (!existsSync(file)) throw new Error(`找不到打包进去的包的列表：${file}（重新构建界面：npm run build）`);
  const data = JSON.parse(readFileSync(file, 'utf8'));
  if (!Array.isArray(data?.packages)) throw new Error(`包列表格式不对：${file}`);
  return data.packages;
}

function readText(file) {
  return readFileSync(file, 'utf8').replace(/^﻿/, '').replace(/\r\n?/g, '\n').replace(/\s+$/, '');
}

function licenseId(pkg) {
  const l = pkg.license;
  if (typeof l === 'string') return l;
  if (l && typeof l.type === 'string') return l.type;
  if (Array.isArray(pkg.licenses)) return pkg.licenses.map((x) => (typeof x === 'string' ? x : x?.type)).filter(Boolean).join(' OR ');
  return '';
}

/** package.json 的 homepage，没有就用 repository（git+https://...git、github:user/repo、user/repo 都转成网址） */
export function homepageOf(pkg) {
  if (typeof pkg.homepage === 'string' && pkg.homepage) return pkg.homepage;
  const repo = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url;
  if (!repo) return '';
  let u = repo.replace(/^git\+/, '').replace(/\.git$/, '').replace(/^git:\/\//, 'https://').replace(/^ssh:\/\/git@/, 'https://');
  const short = /^(?:(github|gitlab|bitbucket):)?([\w.-]+\/[\w.-]+)$/.exec(u);
  if (short) u = `https://${short[1] === 'gitlab' ? 'gitlab.com' : short[1] === 'bitbucket' ? 'bitbucket.org' : 'github.com'}/${short[2]}`;
  return u.replace(/^git@([^:]+):/, 'https://$1/');
}

/**
 * 每个包读出 package.json 和许可证文件：[{ name, version, license, homepage, licenseTexts: [{ file, text }], noticeTexts }]。
 * 同名同版本的只留一个；有包找不到许可证全文时抛错，一次列出所有缺的
 */
export function collectNotices(packages, {
  root = ROOT, overrides = LICENSE_OVERRIDES, embedded = EMBEDDED_PACKAGES, choices = LICENSE_CHOICES, extras = EXTRA_LICENSE_TEXTS, mustInclude = [],
} = {}) {
  const names = new Set(withEmbedded(uniquePackages(packages), { root, embedded }).map((p) => p.name));
  const absent = mustInclude.filter((n) => !names.has(n));
  if (absent.length) throw new Error(`打包清单里没有 ${absent.join('、')}：清单多半没读对（构建工具的格式变了？路径认错了？），不能发出不全的第三方许可证`);
  const seen = new Map();
  const missing = [];
  for (const p of withEmbedded(uniquePackages(packages), { root, embedded })) {
    const dir = resolve(root, p.dir);
    const pjPath = join(dir, 'package.json');
    if (!existsSync(pjPath)) throw new Error(`打包进去的包 ${p.name} 没有 package.json（${dir}）`);
    const pkg = JSON.parse(readFileSync(pjPath, 'utf8'));
    const name = pkg.name || p.name;
    const version = pkg.version || '';
    const key = `${name}@${version}`;
    if (seen.has(key)) continue;
    const files = readdirSync(dir).filter((f) => statSync(join(dir, f)).isFile()).sort();
    const licenseTexts = files.filter((f) => LICENSE_FILE.test(f)).map((f) => ({ file: f, text: readText(join(dir, f)) })).filter((x) => x.text);
    const noticeTexts = files.filter((f) => NOTICE_FILE.test(f)).map((f) => ({ file: f, text: readText(join(dir, f)) })).filter((x) => x.text);
    if (!licenseTexts.length) {
      const o = overrides[name];
      const readme = o?.why && o.readme ? files.find((f) => /^readme(?:\.(?:md|markdown|txt))?$/i.test(f)) : undefined;
      const text = !o?.why ? '' : o.text ? String(o.text).replace(/\s+$/, '') : readme ? readmeLicenseSection(readFileSync(join(dir, readme), 'utf8')) : '';
      // 只有一行 “MIT” 之类的不算全文
      if (text && text.split('\n').length >= 3) licenseTexts.push({ file: o.text ? `(provided by AGA: ${o.why})` : `${readme}, License section (${o.why})`, text });
      else { missing.push(`${key}（${toPosix(relative(root, dir))}，许可证：${licenseId(pkg) || '未写'}）`); continue; }
    }
    for (const x of extras[name] ?? []) {
      let text = x.text ? String(x.text) : '';
      if (x.fromFile) {
        const src = existsSync(join(dir, x.fromFile)) ? readFileSync(join(dir, x.fromFile), 'utf8').split(/\r?\n/) : [];
        const end = src.findIndex((l) => l.includes(x.until));
        text = end < 0 ? '' : src.slice(0, end + 1).filter((l) => /^\s*\/\//.test(l)).map((l) => l.replace(/^\s*\/\/ ?/, '')).join('\n').trim();
      }
      if (!text) throw new Error(`${key}：取不到要补的 ${x.id} 许可证全文（${x.fromFile ?? 'text'}），scripts/third-party-notices.mjs 的 EXTRA_LICENSE_TEXTS 要更新`);
      licenseTexts.push({ file: `${x.id} (${x.why})`, text, id: x.id });
    }
    const license = licenseId(pkg) || 'see license text';
    // “A AND B”：两个许可证都要随附。许可证文件里没提到、又没在 EXTRA_LICENSE_TEXTS 里补全文的，构建失败
    if (/\bAND\b/.test(license) && !/\bOR\b/.test(license)) {
      for (const id of license.replace(/[()]/g, ' ').split(/\s+AND\s+/).map((x) => x.trim()).filter(Boolean)) {
        const has = licenseTexts.some((t) => t.id === id || new RegExp(`\\b${id.replace(/[.+-]/g, '\\$&')}\\b`, 'i').test(t.text.slice(0, 400)));
        if (!has) throw new Error(`${key} 的许可证是 ${license}，但找不到 ${id} 的全文：在 scripts/third-party-notices.mjs 的 EXTRA_LICENSE_TEXTS 里补上`);
      }
    }
    const chosen = choices[name];
    if (chosen && !new RegExp(`(^|[\\s(])${chosen.replace(/[.+]/g, '\\$&')}($|[\\s)])`).test(license)) {
      throw new Error(`${key} 的许可证是 ${license}，里面没有 LICENSE_CHOICES 写的 ${chosen}：重新确认后改 scripts/third-party-notices.mjs`);
    }
    seen.set(key, { name, version, license, chosen: chosen ?? '', homepage: homepageOf(pkg), licenseTexts, noticeTexts });
  }
  if (missing.length) {
    throw new Error(`这些打包进去的包找不到许可证全文（LICENSE / LICENCE / COPYING）：\n  ${missing.join('\n  ')}\n`
      + '不能发出缺许可证的版本。确认许可证后，在 scripts/third-party-notices.mjs 的 LICENSE_OVERRIDES 里补全文并写明原因');
  }
  return [...seen.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.version < b.version ? -1 : a.version > b.version ? 1 : 0));
}

const RULE = '='.repeat(80);
const THIN = '-'.repeat(80);

/** 文件开头：这是什么、AGA 本身的许可证、Electron / Chromium 的许可证在哪 */
export function noticesHeader({ target, version, agaLicense }) {
  const where = target === 'desktop'
    ? ['The desktop app is built on Electron. Electron\'s own licence is in the file LICENSE and the licences',
      'of Chromium and the other components that Electron includes are in LICENSES.chromium.html; both are in',
      'the same folder as this file. They are not repeated here.']
    : target === 'vscode'
      ? ['The VS Code extension runs inside VS Code and does not include Electron or Chromium.']
      : [];
  return [
    'THIRD-PARTY SOFTWARE NOTICES AND LICENSES',
    `AGA${version ? ` ${version}` : ''}${target === 'desktop' ? ' (desktop app)' : target === 'vscode' ? ' (VS Code extension)' : ''}`,
    '',
    'AGA (Agent for Agents, https://github.com/StudyPP/AGA) is licensed under the MIT License (below).',
    'This download also includes third-party code, fonts and other files. Each of them is listed below',
    'with its version, licence and the full text of its licence (and NOTICE file, where it has one).',
    'Where a package is offered under a choice of licences, its entry says which one AGA uses; all licence',
    'files the package ships are included as published.',
    ...(where.length ? ['', ...where] : []),
    ...(agaLicense ? ['', THIN, 'AGA', THIN, agaLicense.replace(/\s+$/, '')] : []),
  ].join('\n');
}

/** 整个 THIRD_PARTY_NOTICES.txt */
export function renderNotices(entries, header) {
  const width = Math.max(...entries.map((e) => `${e.name} ${e.version}`.length), 10);
  const parts = [header, '', RULE, `Included third-party packages (${entries.length})`, RULE,
    ...entries.map((e) => `${`${e.name} ${e.version}`.padEnd(width)}  ${e.license}`)];
  for (const e of entries) {
    parts.push('', '', RULE, `${e.name} ${e.version}`, `License: ${e.license}`, ...(e.chosen ? [`AGA uses it under: ${e.chosen}`] : []), ...(e.homepage ? [`Homepage: ${e.homepage}`] : []), RULE);
    for (const t of e.licenseTexts) parts.push('', `--- ${t.file} ---`, '', t.text);
    for (const t of e.noticeTexts) parts.push('', `--- ${t.file} ---`, '', t.text);
  }
  return parts.join('\n') + '\n';
}

/** 生成并写出 THIRD_PARTY_NOTICES.txt；返回文字和条目 */
export function writeNotices({ packages, out, target, version, root = ROOT, overrides, embedded, choices, extras, agaLicense, manual = MANUAL_ENTRIES, mustInclude = MUST_INCLUDE }) {
  const entries = [...collectNotices(packages, { root, overrides, embedded, choices, extras, mustInclude }),
    ...manual.map((m) => ({ name: m.name, version: m.version, license: m.license, chosen: '', homepage: m.homepage, licenseTexts: [{ file: 'LICENSE', text: m.text }], noticeTexts: [] }))];
  const license = agaLicense ?? (existsSync(join(root, 'LICENSE')) ? readText(join(root, 'LICENSE')) : '');
  const text = renderNotices(entries, noticesHeader({ target, version, agaLicense: license }));
  if (out) writeFileSync(out, text);
  return { text, entries };
}

// 命令行
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args.splice(i, 2)[1] : undefined; };
  const out = opt('--out');
  const target = opt('--target');
  if (!out || !args.length) {
    console.error('用法：node scripts/third-party-notices.mjs --target desktop|vscode --out <文件> <包列表.json> [...]');
    process.exit(2);
  }
  const version = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version;
  const { entries } = writeNotices({ packages: args.flatMap((f) => readPackageList(resolve(f))), out: resolve(out), target, version });
  console.log(`✓ ${out}（${entries.length} 个包）`);
}
