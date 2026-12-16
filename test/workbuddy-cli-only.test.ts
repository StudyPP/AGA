// WorkBuddy 只用公开的 CodeBuddy Code 命令行：不找、不运行 WorkBuddy 桌面软件里带的引擎，
// 不设软件内部用的环境变量；旧版本存下的“引擎选桌面软件”和指向软件里引擎的自定义路径在读取时去掉，自动改用命令行。
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Settings } from '../shared/types.ts';
import { CATALOG, entryOf } from '../shared/agents.ts';
import { tempDir } from './helpers.ts';

process.env.AGA_HOME = tempDir('aga-home-');
const { Orchestrator, applyMoreSettings } = await import('../server/orchestrator.ts');
const engines = await import('../server/engines.ts');
const { dataDir, isWorkBuddyAppEngine, migrateWorkBuddyEngine } = await import('../server/store.ts');
const { engineDiag } = await import('../server/diagnostics.ts');

const file = (p: string, body = '', mode = 0o644) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, body); chmodSync(p, mode); return p; };
const run = () => ({ done: Promise.resolve({ ok: true, text: 'OK' }), stop: () => {} });

const WIN_APP_ENGINE = 'C:\\Users\\me\\AppData\\Local\\Programs\\WorkBuddyAI\\versions\\5.12.3\\resources\\app.asar.unpacked\\cli\\bin\\codebuddy';
const MAC_APP_ENGINE = '/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/bin/codebuddy';

/** 源码里所有 .ts / .tsx / .mjs 文件 */
function sources(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const n of readdirSync(dir)) {
    if (n === 'node_modules' || n === 'dist') continue;
    const p = join(dir, n);
    if (statSync(p).isDirectory()) sources(p, out);
    else if (/\.(ts|tsx|mjs)$/.test(n)) out.push(p);
  }
  return out;
}

describe('WorkBuddy: command line only', () => {
  it('the supported list has only the public CLI for WorkBuddy (no app engine, no app-based setup)', () => {
    const wb = entryOf('wb')! as unknown as Record<string, unknown>;
    assert.equal(wb.desktop, undefined);
    assert.equal(wb.setup, undefined);
    assert.deepEqual(entryOf('wb')!.cli!.commands, ['codebuddy', 'cbc']);
    assert.equal(entryOf('wb')!.install, 'npm install -g @tencent-ai/codebuddy-code');
    // 别的 agent 也没有桌面引擎的写法
    assert.ok(CATALOG.every((e) => !('desktop' in e) && !('setup' in e)));
  });

  it('no source file sets WorkBuddy app internals (CODEBUDDY_FORCE_*, in-memory credentials, lite-wb bundle, app config dirs)', () => {
    const root = fileURLToPath(new URL('..', import.meta.url));
    const files = ['server', 'shared', 'web/src', 'electron', 'vscode/src', 'scripts'].flatMap((d) => sources(join(root, d)));
    assert.ok(files.length > 20);
    const banned = /CODEBUDDY_FORCE_|CODEBUDDY_CREDENTIALS_IN_MEMORY|CODEBUDDY_PROJECT_CONFIG_DIR|WORKBUDDY_CONFIG_DIR|codebuddy-lite-wb|WorkBuddyAI-app\.exe/;
    const hits = files.filter((f) => banned.test(readFileSync(f, 'utf8')));
    assert.deepEqual(hits, []);
  });

  it('engines.ts no longer has a way to find or launch an app engine', () => {
    for (const k of ['findDesktopEngine', 'locateDesktopEngine', 'desktopEngineAt', 'desktopLaunch', 'desktopLayout', 'locateSetupApp', 'bundledNodeDir', 'fallbackNode', 'engineConfigDir']) {
      assert.ok(!(k in engines), `${k} is gone`);
    }
  });

  it('launches the CLI as it is, without Electron or WorkBuddy variables', () => {
    const cli = file(join(tempDir('wb-cli-'), 'codebuddy'), '#!/bin/sh\n', 0o755);
    const l = engines.agentLaunch(cli);
    assert.equal(l.cmd, cli);
    assert.deepEqual(l.args, []);
    const env = l.env ?? process.env;
    assert.equal(env.ELECTRON_RUN_AS_NODE, process.env.ELECTRON_RUN_AS_NODE);
    assert.ok(!Object.keys(env).some((k) => /^CODEBUDDY_(FORCE_|CREDENTIALS_IN_MEMORY|PROJECT_CONFIG_DIR|CONFIG_DIR)|^WORKBUDDY_CONFIG_DIR$/.test(k) && !(k in process.env)));
  });

  it('a custom path pointing at the engine inside the app is not used', () => {
    // 旧版本认得这个布局（版本目录里有软件的 Electron 程序），会用软件的 Electron 运行它
    const root = join(tempDir('wb-app-'), 'WorkBuddyAI');
    const ver = join(root, 'versions/5.12.3');
    const engine = file(join(ver, 'resources/app.asar.unpacked/cli/bin/codebuddy'), '#!/usr/bin/env node\n');
    file(join(ver, 'resources/app.asar.unpacked/cli/dist/codebuddy-lite-wb.mjs'));
    file(join(ver, 'WorkBuddyAI-app.exe'), '', 0o755);
    file(join(root, 'WorkBuddyAI.exe'), '', 0o755);
    assert.equal(engines.resolveCustomPath(engine, 'windows', (p) => p), null);
    assert.equal(engines.resolveCustomPath(engine, 'wsl', (p) => p), null);
  });

  it('settings: the engine choice is gone and a WorkBuddy path inside the app is refused', () => {
    const s = {} as Settings;
    const known = new Set(['cc', 'wb']);
    applyMoreSettings(s, { engineSource: { wb: 'desktop' } } as Partial<Settings>, known);
    assert.equal((s as unknown as Record<string, unknown>).engineSource, undefined);
    applyMoreSettings(s, { agentPaths: { wb: WIN_APP_ENGINE } }, known);
    assert.equal(s.agentPaths, undefined);
    applyMoreSettings(s, { agentPaths: { wb: MAC_APP_ENGINE } }, known);
    assert.equal(s.agentPaths, undefined);
    applyMoreSettings(s, { agentPaths: { wb: '/home/me/.local/bin/codebuddy' } }, known);
    assert.deepEqual(s.agentPaths, { wb: '/home/me/.local/bin/codebuddy' });
  });

  it('recognises the app engine paths only', () => {
    assert.ok(isWorkBuddyAppEngine(WIN_APP_ENGINE));
    assert.ok(isWorkBuddyAppEngine(`"${WIN_APP_ENGINE}"`));
    assert.ok(isWorkBuddyAppEngine(MAC_APP_ENGINE));
    assert.ok(isWorkBuddyAppEngine('/mnt/c/Users/me/AppData/Local/Programs/WorkBuddyAI/resources/app.asar.unpacked/cli/bin/codebuddy'));
    assert.ok(!isWorkBuddyAppEngine('C:\\Users\\me\\AppData\\Roaming\\npm\\codebuddy.cmd'));
    assert.ok(!isWorkBuddyAppEngine('/usr/local/bin/codebuddy'));
  });

  it('diagnostics only say CLI', () => {
    assert.deepEqual(engineDiag({ source: 'cli' }), { engine: 'CLI' });
    assert.deepEqual(engineDiag({ source: 'custom' }), {});
    assert.deepEqual(engineDiag({}), {});
  });
});

describe('WorkBuddy: saved settings from older versions', () => {
  const at = 1_700_000_000_000;

  it('drops the desktop engine choice and its check result; keeps everything else', () => {
    const data = {
      settings: { engineSource: { wb: 'desktop' }, agentPaths: { cc: '/x/claude' } } as unknown as Settings,
      health: { wb: { health: 'logged-out' as const, at }, cc: { health: 'ready' as const, at } },
    };
    migrateWorkBuddyEngine(data);
    assert.equal((data.settings as unknown as Record<string, unknown>).engineSource, undefined);
    assert.deepEqual(data.settings.agentPaths, { cc: '/x/claude' });
    assert.equal(data.health.wb, undefined, 'the app engine was always signed out: forget that');
    assert.equal(data.health.cc.health, 'ready');
  });

  it('a CLI choice just disappears (already the only engine) and keeps the check result', () => {
    const data = { settings: { engineSource: { wb: 'cli' } } as unknown as Settings, health: { wb: { health: 'ready' as const, at } } };
    migrateWorkBuddyEngine(data);
    assert.equal((data.settings as unknown as Record<string, unknown>).engineSource, undefined);
    assert.equal(data.health.wb?.health, 'ready');
  });

  it('drops a custom WorkBuddy path that points inside the app', () => {
    for (const p of [WIN_APP_ENGINE, MAC_APP_ENGINE]) {
      const data = { settings: { agentPaths: { wb: p, cc: '/x/claude' } } as unknown as Settings, health: { wb: { health: 'error' as const, at } } };
      migrateWorkBuddyEngine(data);
      assert.deepEqual(data.settings.agentPaths, { cc: '/x/claude' });
      assert.equal(data.health.wb, undefined);
    }
    const only = { settings: { agentPaths: { wb: MAC_APP_ENGINE } } as unknown as Settings, health: {} };
    migrateWorkBuddyEngine(only);
    assert.equal(only.settings.agentPaths, undefined);
    // 命令行的自定义路径不动
    const cli = { settings: { agentPaths: { wb: '/opt/codebuddy/bin/codebuddy' } } as unknown as Settings, health: {} };
    migrateWorkBuddyEngine(cli);
    assert.deepEqual(cli.settings.agentPaths, { wb: '/opt/codebuddy/bin/codebuddy' });
  });

  it('on load: falls back to the CLI, or shows WorkBuddy as not found with the install hint', () => {
    const state = {
      version: 1, tasks: [],
      settings: { agents: ['cc', 'wb'], engineSource: { wb: 'desktop' }, agentPaths: { wb: MAC_APP_ENGINE } },
      health: { wb: { health: 'logged-out', at } },
    };
    writeFileSync(join(dataDir, 'state.json'), JSON.stringify(state));
    let cli: string | null = null;
    const orch = new Orchestrator({ run, locate: (a) => (a === 'wb' ? cli : null) });
    const st = orch.state();
    assert.equal((st.settings as unknown as Record<string, unknown>).engineSource, undefined);
    assert.equal(st.settings.agentPaths?.wb, undefined);
    const wb = () => orch.state().agents.find((a) => a.id === 'wb')!;
    assert.equal(wb().path, null);
    assert.equal(wb().health, 'missing');
    for (const k of ['desktop', 'engineSource', 'desktopEngine', 'cliPath', 'setupApp']) assert.ok(!(k in wb()), `no ${k}`);
    assert.equal(orch.catalog().find((c) => c.id === 'wb')!.path, null);
    assert.ok(orch.catalog().every((c) => !('app' in c)), 'the “Add agent” list does not look for desktop apps');
    // 装好命令行（重新检测）：用它，之前软件引擎的“未登录”不算数
    cli = file(join(tempDir('wb-cli-'), 'codebuddy'), '#!/bin/sh\n', 0o755);
    orch.detect();
    assert.ok(wb().path?.endsWith('codebuddy'));
    assert.equal(wb().source, 'cli');
    assert.equal(wb().health, 'untested');
  });
});
