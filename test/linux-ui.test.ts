// 第五阶段（原生 Linux）的界面部分：标题栏按钮的位置、Linux 桌面占用的快捷键、Linux 文案
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { wcoInsets } from '../web/src/wco.ts';
import { reservedReason } from '../web/src/shortcuts.ts';
import { DICTS } from '../web/src/i18n.ts';
import { posixHost } from '../web/src/hostPlatform.ts';
import { CATALOG, installHint } from '../shared/agents.ts';

describe('wcoInsets', () => {
  it('buttons on the right', () => {
    assert.deepEqual(wcoInsets({ x: 0, y: 0, width: 1300, height: 44 }, 1440), { left: 0, right: 140 });
  });
  it('buttons on the left', () => {
    assert.deepEqual(wcoInsets({ x: 96, y: 0, width: 1344, height: 44 }, 1440), { left: 96, right: 0 });
  });
  it('buttons on both sides', () => {
    assert.deepEqual(wcoInsets({ x: 70, width: 1300 }, 1440), { left: 70, right: 70 });
  });
  it('no title bar area (fullscreen, unsupported) gives null', () => {
    assert.equal(wcoInsets({ x: 0, y: 0, width: 0, height: 0 }, 1440), null);
    assert.equal(wcoInsets(null, 1440), null);
    assert.equal(wcoInsets(undefined, 1440), null);
  });
  it('rounds and never goes negative', () => {
    assert.deepEqual(wcoInsets({ x: -0.4, width: 1440.6 }, 1440), { left: 0, right: 0 });
    assert.deepEqual(wcoInsets({ x: 10.6, width: 1300.2 }, 1440), { left: 11, right: 129 });
  });
});

describe('reservedReason on Linux', () => {
  it('reserves the desktop shortcuts only on Linux', () => {
    for (const c of ['Mod+Alt+T', 'Ctrl+Alt+T', 'Mod+Alt+Delete', 'Mod+Alt+L', 'Mod+Alt+ArrowLeft', 'Mod+Alt+ArrowDown', 'Alt+F2', 'Alt+Tab']) {
      assert.equal(reservedReason(c, false, true), 'system', c);
    }
    assert.equal(reservedReason('Mod+Alt+T', false), null);
    assert.equal(reservedReason('Mod+Alt+T', false, false), null);
    // Mac 不受 linux 参数影响
    assert.equal(reservedReason('Mod+Alt+T', true, true), null);
  });
  it('keeps the Windows/Linux common list', () => {
    assert.equal(reservedReason('Alt+F4', false, true), 'system');
    assert.equal(reservedReason('Mod+C', false, true), 'system');
    assert.equal(reservedReason('Mod+Shift+K', false, true), null);
    assert.equal(reservedReason('Alt+K', false, true), null);
  });
});

describe('Linux copy', () => {
  it('has the new keys in both languages', () => {
    for (const k of ['err.no-libreoffice', 'office.noLibreOffice', 'err.open-failed', 'settings.notFoundCli', 'msg.err.missingCli',
      'settings.git.missingLinux', 'set2.badgeLinux', 'set2.badgeHintLinux'] as const) {
      assert.ok(DICTS.zh[k] && DICTS.en[k] && DICTS.zh[k] !== DICTS.en[k], k);
    }
    assert.ok(DICTS.en['settings.git.missingLinux'].includes('apt install git'));
    assert.ok(!DICTS.en['settings.git.missingLinux'].includes('Windows'));
  });
  it('posixHost and installHint', () => {
    assert.ok(posixHost('linux') && posixHost('other'));
    assert.ok(!posixHost('windows') && !posixHost('wsl') && !posixHost('mac') && !posixHost(undefined));
    const cc = CATALOG.find((e) => e.id === 'cc')!;
    assert.ok(!/^https?:/.test(installHint(cc, 'linux')));
    assert.equal(installHint(cc, 'windows'), cc.install);
    assert.equal(installHint(cc, 'mac'), cc.install);
  });
});
