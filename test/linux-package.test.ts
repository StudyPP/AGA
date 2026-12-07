// Linux 打包脚本里的纯函数：control、.desktop、启动脚本、postinst/postrm、图标解析、WSL 判断
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  apparmorProfile, debControl, debVersion, desktopEntry, icoFrames, isWslHost, launcherScript, linuxPlan, pngSize, postinst, postrm,
  sandboxRestricted,
} from '../scripts/linux-package.mjs';
import { detectPlatform } from '../server/platform.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const hasSh = existsSync('/bin/sh');
/** sh -n：只检查语法，不运行 */
function shSyntax(text: string) {
  const dir = mkdtempSync(join(tmpdir(), 'aga-sh-'));
  try {
    const f = join(dir, 'x.sh');
    writeFileSync(f, text);
    execFileSync('/bin/sh', ['-n', f], { stdio: 'pipe' });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

describe('debVersion', () => {
  it('maps package versions to Debian versions', () => {
    assert.equal(debVersion('0.8.1'), '0.8.1');
    assert.equal(debVersion('0.9.0-beta.1'), '0.9.0~beta.1');
    assert.equal(debVersion('1.0.0-rc.2+build.5'), '1.0.0~rc.2');
    assert.equal(debVersion('1.0.0+abc'), '1.0.0');
  });
});

describe('debControl', () => {
  const text = debControl({ version: '0.9.0-beta.1', installedSizeKiB: 301234 });
  it('is well formed', () => {
    assert.ok(text.endsWith('\n'));
    for (const line of text.slice(0, -1).split('\n')) assert.match(line, /^([A-Z][A-Za-z-]*: \S.*| \S.*)$/, line);
  });
  it('has the required fields', () => {
    const f = Object.fromEntries(text.split('\n').filter((l) => /^\S/.test(l)).map((l) => [l.slice(0, l.indexOf(':')), l.slice(l.indexOf(':') + 2)]));
    assert.equal(f.Package, 'aga');
    assert.equal(f.Version, '0.9.0~beta.1');
    assert.equal(f.Architecture, 'amd64');
    assert.ok(f.Maintainer);
    assert.equal(f['Installed-Size'], '301234');
    assert.ok(f.Description);
    for (const d of ['libgtk-3-0t64 | libgtk-3-0', 'libnss3', 'xdg-utils', 'libc6 (>= 2.28)']) assert.ok(f.Depends.includes(d), d);
  });
});

describe('desktopEntry', () => {
  const deb = desktopEntry({ exec: '/opt/AGA/aga' });
  it('has the expected keys', () => {
    assert.ok(deb.startsWith('[Desktop Entry]\n'));
    for (const l of ['Type=Application', 'Icon=aga', 'StartupWMClass=aga', 'Categories=Development;', 'Terminal=false', 'Exec=/opt/AGA/aga %U', 'TryExec=/opt/AGA/aga']) {
      assert.ok(deb.split('\n').includes(l), l);
    }
    assert.ok(!deb.includes('--no-sandbox'));
  });
  it('AppImage variant runs aga without TryExec', () => {
    const a = desktopEntry({ appImage: true });
    assert.ok(a.split('\n').includes('Exec=aga %U'));
    assert.ok(!a.includes('TryExec'));
  });
  it('quotes paths with spaces', () => {
    assert.ok(desktopEntry({ exec: '/home/a b/aga' }).split('\n').includes('Exec="/home/a b/aga" %U'));
  });
  it('passes desktop-file-validate', { skip: !existsSync('/usr/bin/desktop-file-validate') && 'desktop-file-validate not installed' }, () => {
    const dir = mkdtempSync(join(tmpdir(), 'aga-desktop-'));
    try {
      for (const [i, text] of [deb, desktopEntry({ appImage: true }), desktopEntry({ exec: 'aga.sh' }), desktopEntry({ exec: '/home/a b/aga.sh' })].entries()) {
        const f = join(dir, `aga${i}.desktop`);
        writeFileSync(f, text);
        execFileSync('/usr/bin/desktop-file-validate', [f], { stdio: 'pipe' });
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('launcherScript', () => {
  const s = launcherScript('"$HERE/aga"');
  it('falls back to --no-sandbox when user namespaces are restricted', () => {
    assert.ok(s.startsWith('#!/bin/sh\n'));
    for (const w of ['--no-sandbox', 'apparmor_restrict_unprivileged_userns', 'unshare', 'exec']) assert.ok(s.includes(w), w);
    assert.ok(s.trimEnd().endsWith('"$@"'));
    assert.ok(s.includes('exec "$HERE/aga" "$@"'));
  });
  it('is valid sh', { skip: !hasSh && 'no /bin/sh' }, () => {
    shSyntax(s);
    shSyntax(launcherScript('"$HERE/usr/lib/aga/aga"'));
  });
});

describe('maintainer scripts', () => {
  it('postinst sets up the sandbox and AppArmor', () => {
    const p = postinst();
    assert.ok(p.startsWith('#!/bin/sh\nset -e\n'));
    assert.ok(p.includes('chmod 4755 /opt/AGA/chrome-sandbox'));
    assert.ok(p.includes('apparmor_parser --skip-kernel-load'));
    assert.ok(p.trimEnd().endsWith('exit 0'));
  });
  it('postrm removes the AppArmor profile only on remove or purge', () => {
    const p = postrm();
    assert.ok(p.includes('set -e'));
    assert.match(p, /remove\|purge\)[\s\S]*rm -f \/etc\/apparmor\.d\/aga[\s\S]*;;/);
    assert.ok(!/upgrade/.test(p));
  });
  it('are valid sh', { skip: !hasSh && 'no /bin/sh' }, () => {
    shSyntax(postinst());
    shSyntax(postrm());
  });
  it('AppArmor profile allows user namespaces for /opt/AGA/aga', () => {
    const a = apparmorProfile();
    assert.ok(a.includes('profile aga /opt/AGA/aga flags=(unconfined)'));
    assert.ok(a.includes('userns,'));
    assert.ok(a.startsWith('abi <abi/4.0>,'));
  });
});

describe('icons', () => {
  it('extracts every PNG frame from build/icon.ico', () => {
    const frames = icoFrames(readFileSync(join(ROOT, 'build/icon.ico')));
    assert.deepEqual([...frames.keys()].sort((a, b) => a - b), [16, 24, 32, 48, 64, 128, 256]);
    for (const [s, png] of frames) assert.deepEqual(pngSize(png), { width: s, height: s });
  });
  it('has a 512 px PNG', () => {
    assert.deepEqual(pngSize(readFileSync(join(ROOT, 'build/icon-512.png'))), { width: 512, height: 512 });
  });
  it('rejects non-PNG data', () => {
    assert.equal(pngSize(Buffer.from('not a png at all, really not')), null);
    assert.throws(() => icoFrames(Buffer.from([1, 2, 3, 4, 5, 6])));
  });
});

describe('isWslHost', () => {
  const WSL_KERNEL = 'Linux version 6.18.58.1-microsoft-standard-WSL2';
  const PLAIN = 'Linux version 6.8.0-45-generic (buildd@lcy02-amd64-075)';
  const cases: { procVersion: string | null; env: Record<string, string>; files?: string[] }[] = [
    { procVersion: WSL_KERNEL, env: {} },
    { procVersion: 'Linux version 4.4.0-19041-Microsoft', env: {} },
    { procVersion: PLAIN, env: {} },
    { procVersion: null, env: {} },
    { procVersion: PLAIN, env: { WSL_DISTRO_NAME: 'Ubuntu' } },
    { procVersion: PLAIN, env: { WSL_INTEROP: '/run/WSL/1_interop' } },
    { procVersion: PLAIN, env: {}, files: ['/proc/sys/fs/binfmt_misc/WSLInterop'] },
    { procVersion: PLAIN, env: {}, files: ['/run/WSL'] },
  ];
  it('agrees with detectPlatform (without the override)', () => {
    for (const c of cases) {
      const exists = (p: string) => (c.files ?? []).includes(p);
      const wsl = isWslHost({ procVersion: c.procVersion, env: c.env, exists });
      assert.equal(wsl, detectPlatform({ os: 'linux', procVersion: c.procVersion, env: c.env, exists }) === 'wsl', JSON.stringify(c));
    }
    assert.equal(isWslHost({ procVersion: WSL_KERNEL, env: {}, exists: () => false }), true);
    assert.equal(isWslHost({ procVersion: PLAIN, env: {}, exists: () => false }), false);
  });
  it('ignores AGA_PLATFORM', () => {
    assert.equal(isWslHost({ procVersion: WSL_KERNEL, env: { AGA_PLATFORM: 'linux' }, exists: () => false }), true);
  });
});

describe('sandboxRestricted', () => {
  const reader = (files: Record<string, string>) => (p: string) => (p in files ? files[p] : null);
  it('reads the kernel switches', () => {
    assert.equal(sandboxRestricted(reader({ '/proc/sys/kernel/apparmor_restrict_unprivileged_userns': '1\n' })), true);
    assert.equal(sandboxRestricted(reader({ '/proc/sys/kernel/apparmor_restrict_unprivileged_userns': '0' })), false);
    assert.equal(sandboxRestricted(reader({})), false);
    assert.equal(sandboxRestricted(reader({ '/proc/sys/kernel/unprivileged_userns_clone': '0' })), true);
    assert.equal(sandboxRestricted(() => { throw new Error('EACCES'); }), false);
  });
});

describe('linuxPlan', () => {
  const base = ['node', 'build-desktop.mjs', '--linux'];
  it('defaults to tar and deb, plus AppImage when a runtime is set', () => {
    assert.deepEqual([...linuxPlan(base, {}, { hasDpkg: true, wsl: false }).formats], ['tar', 'deb']);
    assert.deepEqual([...linuxPlan(base, {}, { hasDpkg: false, wsl: false }).formats], ['tar']);
    assert.deepEqual([...linuxPlan(base, { AGA_APPIMAGE_RUNTIME: '/x' }, { hasDpkg: true, wsl: false }).formats], ['tar', 'deb', 'appimage']);
    assert.equal(linuxPlan(base, {}, { hasDpkg: true, wsl: false }).required, false);
  });
  it('explicit formats and --dist are required', () => {
    const p = linuxPlan([...base, '--deb'], {}, { hasDpkg: false, wsl: false });
    assert.deepEqual([...p.formats], ['deb']);
    assert.equal(p.required, true);
    assert.equal(linuxPlan([...base, '--dist'], {}, { hasDpkg: false, wsl: false }).required, true);
    assert.ok(linuxPlan([...base, '--dist'], {}, { hasDpkg: false, wsl: false }).formats.has('deb'));
  });
  it('installs only on native Linux dev builds', () => {
    assert.equal(linuxPlan(base, {}, { hasDpkg: true, wsl: false }).install, true);
    assert.equal(linuxPlan(base, {}, { hasDpkg: true, wsl: true }).install, false, 'never on WSL');
    assert.equal(linuxPlan([...base, '--no-install'], {}, { hasDpkg: true, wsl: false }).install, false);
    assert.equal(linuxPlan([...base, '--dist'], {}, { hasDpkg: true, wsl: false }).install, false);
    assert.equal(linuxPlan(base, { CI: 'true' }, { hasDpkg: true, wsl: false }).install, false);
  });
});
