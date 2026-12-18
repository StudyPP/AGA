// VS Code 插件更新后认出旧的服务（vscode/src/version.ts）；打包脚本给每次构建写编号、试用包用自己的版本号
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { compareVersions, serviceIsOlder } from '../vscode/src/version.ts';

describe('extension versions', () => {
  it('compares like semver, a -dev build sorting before its release', () => {
    assert.ok(compareVersions('0.8.9', '0.8.8') > 0);
    assert.ok(compareVersions('0.8.10', '0.8.9') > 0);
    assert.ok(compareVersions('1.0.0', '0.99.99') > 0);
    assert.equal(compareVersions('0.8.8', '0.8.8'), 0);
    assert.ok(compareVersions('0.8.9-dev.202612180300', '0.8.8') > 0);
    assert.ok(compareVersions('0.8.9-dev.202612180300', '0.8.9') < 0);
    assert.ok(compareVersions('0.8.9-dev.202612180400', '0.8.9-dev.202612180300') > 0);
    assert.ok(compareVersions('0.8.9-dev.2', '0.8.9-dev.10') < 0);
    assert.ok(compareVersions('garbage', '0.0.1') < 0);
  });
});

describe('is the running AGA service from an older copy of the extension?', () => {
  const mine = { path: '/ext/agentforagents.aga-0.8.9-dev.1', version: '0.8.9-dev.1', build: 'b2' };
  const none = () => null;
  // 文件夹里现在装着的是 mine 这一份
  const onDisk = (dir: string) => (dir === mine.path ? { version: mine.version, build: mine.build } : null);
  it('same folder: older when the build differs, including services that recorded no build', () => {
    assert.equal(serviceIsOlder({ from: mine.path, version: '0.8.9-dev.1', build: 'b2' }, mine, onDisk), false);
    assert.equal(serviceIsOlder({ from: mine.path, version: '0.8.8', build: 'b1' }, mine, onDisk), true);
    assert.equal(serviceIsOlder({ from: mine.path }, mine, onDisk), true);
  });
  it('same folder, but the folder now holds another build: this window is the stale one and must not replace', () => {
    const stale = { ...mine, build: 'b1' };
    assert.equal(serviceIsOlder({ from: mine.path, build: 'b2' }, stale, onDisk), false);
    assert.equal(serviceIsOlder({ from: mine.path, build: 'b2' }, stale, none), false);
  });
  it('same folder on Windows: case and slashes do not matter', () => {
    const win = { path: 'C:\\Users\\a\\.vscode\\extensions\\x', version: '0.8.9', build: 'b2' };
    const disk = () => ({ version: '0.8.9', build: 'b2' });
    assert.equal(serviceIsOlder({ from: 'c:/users/A/.vscode/extensions/x/', build: 'b2' }, win, disk), false);
    assert.equal(serviceIsOlder({ from: 'c:/users/A/.vscode/extensions/x', build: 'b1' }, win, disk), true);
  });
  it('another folder: older only when its version is lower (read from its manifest when not recorded), or the folder is gone', () => {
    const store = '/ext/agentforagents.aga-0.8.8';
    assert.equal(serviceIsOlder({ from: store, version: '0.8.8', build: 'x' }, mine, none), true);
    assert.equal(serviceIsOlder({ from: store }, mine, (d) => (d === store ? { version: '0.8.8' } : null)), true);
    assert.equal(serviceIsOlder({ from: store }, mine, (d) => (d === store ? { version: '0.9.0' } : null)), false);
    assert.equal(serviceIsOlder({ from: store }, mine, none), true);
    // 版本一样或更新的另一份（调试版和安装版）：照旧共用
    assert.equal(serviceIsOlder({ from: '/dev/dist/vscode', version: '0.8.9' }, mine, none), false);
    assert.equal(serviceIsOlder({ from: '/dev/dist/vscode', version: '0.8.9-dev.1', build: 'zz' }, mine, none), false);
  });
  it('never replaces when this copy has no build stamp or the starter is unknown', () => {
    assert.equal(serviceIsOlder({ from: mine.path }, { ...mine, build: undefined }, none), false);
    assert.equal(serviceIsOlder({}, mine, none), false);
  });
});

describe('build script', () => {
  const src = readFileSync(fileURLToPath(new URL('../scripts/build-vscode.mjs', import.meta.url)), 'utf8');
  const ext = readFileSync(fileURLToPath(new URL('../vscode/src/extension.ts', import.meta.url)), 'utf8');
  it('stamps a build id into the manifest and gives --dev packages their own version', () => {
    assert.match(src, /agaBuild/);
    assert.match(src, /--dev/);
    assert.match(src, /-dev\.\$\{at\}/);
  });
  it('the extension records the version and build of the service it starts, and checks it before sharing', () => {
    assert.match(ext, /writeShared\(\{[^}]*\.\.\.disk \}\)/);
    // 窗口自己的插件进程过时了：提示重新加载窗口
    assert.match(ext, /thisWindowStale\(\)/);
    assert.match(ext, /!\(await replaceOlder\(shared\)\)\) return adopt\(shared\)/);
    // 服务换成别的构建后，开着的界面重新加载；停进程前确认记录没过时
    assert.match(ext, /nowBuild && nowBuild !== this\.build/);
    assert.match(ext, /stillThere\(s\)/);
  });
});
