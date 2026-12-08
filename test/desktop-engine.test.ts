// 桌面软件自带的引擎（支持列表里的 desktop，目前是 WorkBuddy 软件里的 CodeBuddy 引擎）：
// 查找（多个版本目录、activation.record、正在更新、旧布局、Mac）、引擎来源的选择（自动 / 桌面 / 命令行 / 自定义路径）、
// 设置的校验、启动方式（Electron + ELECTRON_RUN_AS_NODE + 环境变量）、读模型列表和跑任务都用找到的引擎。
// 不运行真的引擎：目录是临时造的，引擎和“Electron”都是记录参数和环境变量的小脚本
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import type { RunHandle, RunOptions } from '../server/engines.ts';
import type { AgentId, Settings } from '../shared/types.ts';
import { entryOf } from '../shared/agents.ts';
import { tempDir } from './helpers.ts';

process.env.AGA_HOME = tempDir('aga-home-');
const { Orchestrator, applyMoreSettings, pickEngine } = await import('../server/orchestrator.ts');
const { activeVersion, agentLaunch, desktopEngineAt, desktopLaunch, desktopLayout, findDesktopEngine, resolveCustomPath, runEngine } = await import('../server/engines.ts');
const { dataDir } = await import('../server/store.ts');
const { CLI_MODEL_READERS } = await import('../server/models.ts');
const { agentVersion, engineDiag } = await import('../server/diagnostics.ts');
const { platform, toAgentPath } = await import('../server/platform.ts');

const WB = entryOf('wb')!;
const SPEC = WB.desktop!;
const W = SPEC.win!;

const file = (p: string, body = '', mode = 0o644) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, body); chmodSync(p, mode); return p; };

/** 造一个 Windows 布局的 WorkBuddy：home/AppData/Local/Programs/WorkBuddyAI/versions/<v>/… */
function winApp(home: string, versions: { v: string; engine?: boolean; lite?: boolean; exe?: boolean }[], record?: string) {
  const root = join(home, W.root);
  file(join(root, W.launcher));
  for (const x of versions) {
    const dir = join(root, 'versions', x.v);
    mkdirSync(dir, { recursive: true });
    if (x.exe !== false) file(join(dir, W.exe));
    if (x.engine !== false) file(join(dir, W.engine), '#!/usr/bin/env node\n', 0o755);
    if (x.engine !== false && x.lite !== false) file(join(dir, 'resources/app.asar.unpacked/cli/dist/codebuddy-lite-wb.mjs'));
  }
  if (record) file(join(root, 'activation.record'), record);
  return root;
}
const record = (phase: string, v: string) => `WB-ACTIVATION-1\n3\n${phase}\n${v}\n-\n0\n`;

describe('desktop engine discovery (Windows layout)', () => {
  it('returns null when the app is not installed', () => {
    assert.equal(findDesktopEngine(SPEC, { plat: 'windows', home: tempDir('wbd-') }), null);
    assert.equal(findDesktopEngine(SPEC, { plat: 'windows', home: null }), null);
    assert.equal(findDesktopEngine(SPEC, { plat: 'linux', home: tempDir('wbd-') }), null, 'native Linux: no desktop engine');
  });

  it('uses the version in activation.record, else the highest complete version', () => {
    const home = tempDir('wbd-');
    const root = winApp(home, [{ v: '5.12.3' }, { v: '5.9.10' }, { v: '5.13.0' }], record('healthy', '5.12.3'));
    mkdirSync(join(root, 'versions', '6.0.0.staging'), { recursive: true });
    let f = findDesktopEngine(SPEC, { plat: 'windows', home })!;
    assert.equal(f.version, '5.12.3');
    assert.equal(f.engine, join(root, 'versions/5.12.3', W.engine));
    assert.equal(f.exe, join(root, 'versions/5.12.3', W.exe));
    assert.equal(f.launcher, join(root, W.launcher));
    // recovery：记录不算，取版本号最大的（按数字比，5.13.0 > 5.9.10；.staging 不算）
    writeFileSync(join(root, 'activation.record'), record('recovery', '-'));
    f = findDesktopEngine(SPEC, { plat: 'windows', home })!;
    assert.equal(f.version, '5.13.0');
    assert.equal(activeVersion(root), null);
    // 记录里的版本不完整（缺 lite-wb）：退回别的完整版本
    const home2 = tempDir('wbd-');
    winApp(home2, [{ v: '5.12.3' }, { v: '5.13.0', lite: false }], record('pending', '5.13.0'));
    assert.equal(findDesktopEngine(SPEC, { plat: 'windows', home: home2 })!.version, '5.12.3');
  });

  it('reports an old app without a bundled engine, and an update in progress', () => {
    const home = tempDir('wbd-');
    const root = winApp(home, [{ v: '5.1.0', engine: false }]);
    assert.deepEqual(findDesktopEngine(SPEC, { plat: 'windows', home }), { appPath: root, launcher: join(root, W.launcher), engine: null, exe: null, problem: 'incomplete' });
    const home2 = tempDir('wbd-');
    const root2 = winApp(home2, [{ v: '5.12.3' }], record('healthy', '5.12.3'));
    const marker = file(join(root2, W.updating!), '{"pid":1}');
    assert.equal(findDesktopEngine(SPEC, { plat: 'windows', home: home2 })!.problem, 'updating');
    // 更新程序崩了留下的旧标记（超过 15 分钟）不算
    const old = Date.now() / 1000 - 3600;
    utimesSync(marker, old, old);
    assert.equal(findDesktopEngine(SPEC, { plat: 'windows', home: home2 })!.version, '5.12.3');
  });

  it('finds the engine in the old flat layout (no versions folder)', () => {
    const home = tempDir('wbd-');
    const root = join(home, W.root);
    file(join(root, W.flatExe!));
    file(join(root, W.engine), '#!/usr/bin/env node\n', 0o755);
    file(join(root, 'resources/app.asar.unpacked/cli/dist/codebuddy-lite-wb.mjs'));
    const f = findDesktopEngine(SPEC, { plat: 'windows', home })!;
    assert.equal(f.engine, join(root, W.engine));
    assert.equal(f.exe, join(root, W.flatExe!));
    assert.equal(f.version, undefined);
  });
});

describe('desktop engine discovery (Mac)', () => {
  it('uses the engine and Electron inside the .app', () => {
    const dir = tempDir('wbd-mac-');
    const app = join(dir, 'WorkBuddy.app');
    file(join(app, SPEC.mac!.exe), '', 0o755);
    file(join(app, SPEC.mac!.engine), '#!/usr/bin/env node\n', 0o755);
    file(join(app, 'Contents/Resources/app.asar.unpacked/cli/dist/codebuddy-lite-wb.mjs'));
    file(join(app, 'Contents/Info.plist'), '<plist><dict><key>CFBundleShortVersionString</key>\n<string>5.12.3</string></dict></plist>');
    let asked: string[] = [];
    const f = findDesktopEngine(SPEC, { plat: 'mac', macApps: (names) => { asked = names; return [app]; } })!;
    assert.deepEqual(asked, ['WorkBuddy', 'WorkBuddyAI']);
    assert.equal(f.engine, join(app, SPEC.mac!.engine));
    assert.equal(f.exe, join(app, 'Contents/MacOS/Electron'));
    assert.equal(f.version, '5.12.3');
    assert.equal(f.launcher, app);
    assert.equal(findDesktopEngine(SPEC, { plat: 'mac', macApps: () => [] }), null);
    const at = desktopEngineAt(f.engine!, 'mac')!;
    assert.equal(at.id, 'wb');
    assert.equal(at.exe, f.exe);
    assert.equal(at.launcher, app);
  });

  it('uses the renamed Electron binary named in Info.plist (CFBundleExecutable)', () => {
    const dir = tempDir('wbd-mac-');
    const app = join(dir, 'WorkBuddy.app');
    file(join(app, 'Contents/MacOS/WorkBuddy'), '', 0o755);
    file(join(app, SPEC.mac!.engine), '#!/usr/bin/env node\n', 0o755);
    file(join(app, 'Contents/Resources/app.asar.unpacked/cli/dist/codebuddy-lite-wb.mjs'));
    file(join(app, 'Contents/Info.plist'), '<plist><dict><key>CFBundleExecutable</key><string>WorkBuddy</string><key>CFBundleShortVersionString</key><string>5.12.3</string></dict></plist>');
    const f = findDesktopEngine(SPEC, { plat: 'mac', macApps: () => [app] })!;
    assert.equal(f.exe, join(app, 'Contents/MacOS/WorkBuddy'));
    assert.equal(desktopEngineAt(f.engine!, 'mac')!.exe, f.exe);
    // 读不到 Info.plist（二进制格式）时也按 .app 的名字找到
    writeFileSync(join(app, 'Contents/Info.plist'), 'bplist00');
    assert.equal(findDesktopEngine(SPEC, { plat: 'mac', macApps: () => [app] })!.exe, join(app, 'Contents/MacOS/WorkBuddy'));
  });

  it('skips an incomplete .app and uses the next complete one', () => {
    const dir = tempDir('wbd-mac-');
    const broken = join(dir, 'WorkBuddy.app');
    file(join(broken, SPEC.mac!.exe), '', 0o755);
    const good = join(dir, 'WorkBuddyAI.app');
    file(join(good, SPEC.mac!.exe), '', 0o755);
    file(join(good, SPEC.mac!.engine), '#!/usr/bin/env node\n', 0o755);
    file(join(good, 'Contents/Resources/app.asar.unpacked/cli/dist/codebuddy-lite-wb.mjs'));
    assert.equal(findDesktopEngine(SPEC, { plat: 'mac', macApps: () => [broken, good] })!.appPath, good);
    assert.equal(findDesktopEngine(SPEC, { plat: 'mac', macApps: () => [broken] })!.problem, 'incomplete');
  });

  it('has no desktop engine on native Linux', () => {
    assert.equal(desktopLayout(SPEC, 'linux'), undefined);
    assert.ok(desktopLayout(SPEC, 'wsl'));
    assert.ok(desktopLayout(SPEC, 'mac'));
  });
});

describe('desktop engine launch', () => {
  const home = tempDir('wbd-');
  winApp(home, [{ v: '5.12.3' }]);
  const engine = join(home, W.root, 'versions/5.12.3', W.engine);

  it('recognises an engine path (found or user-set) and derives the app exe', () => {
    const at = desktopEngineAt(engine, 'windows')!;
    assert.equal(at.id, 'wb');
    assert.equal(at.exe, join(home, W.root, 'versions/5.12.3', W.exe));
    assert.equal(at.version, '5.12.3');
    assert.equal(at.launcher, join(home, W.root, W.launcher), 'launcher comes from the engine path itself');
    assert.equal(desktopEngineAt('/usr/local/bin/codebuddy', 'windows'), null);
    assert.equal(desktopEngineAt(engine, 'linux'), null);
    // 设置里填这个路径也认（WSL 下按执行权限、Windows 下按扩展名都过不了）
    assert.equal(resolveCustomPath(engine, 'windows', (p) => p), engine);
  });

  it('matches a path typed in different case (Windows paths are case-insensitive)', () => {
    const typed = join(home, W.root, 'versions/5.12.3', W.engine.replace('resources', 'Resources').replace('cli/bin', 'CLI/bin'));
    // 本机文件系统分大小写时这个路径并不存在：只比较写法（Windows、/mnt/c、Mac 上它就是同一个文件）
    const at = desktopEngineAt(typed, 'windows')!;
    assert.equal(at.id, 'wb');
    assert.equal(at.exe, join(home, W.root, 'versions/5.12.3', W.exe));
  });

  it('runs it like the desktop app does: its Electron as Node, with the app env', () => {
    const at = desktopEngineAt(engine, 'windows')!;
    const cfg = join(tempDir('wbd-cfg-'), 'engines/wb');
    const l = desktopLaunch(engine, at, 'windows', { PATH: '/bin', KEEP: 'x' }, cfg);
    assert.equal(l.cmd, at.exe);
    assert.deepEqual(l.args, [engine]);
    assert.equal(l.env!.ELECTRON_RUN_AS_NODE, '1');
    assert.equal(l.env!.CODEBUDDY_FORCE_LITE_WB_BUNDLE, '1');
    assert.equal(l.env!.CODEBUDDY_FORCE_HEADLESS_BUNDLE, '1');
    assert.equal(l.env!.DISABLE_AUTOUPDATER, '1');
    // 不读、不改桌面软件的登录文件（否则 401 时会让软件退出登录）
    assert.equal(l.env!.CODEBUDDY_CREDENTIALS_IN_MEMORY, '1');
    assert.equal(l.env!.KEEP, 'x');
    assert.equal(l.env!.WSLENV, undefined);
    // 配置放在 AGA 自己的目录里，不落到 npm 命令行的 ~/.codebuddy；项目里的配置目录和软件一样
    assert.equal(l.env!.CODEBUDDY_CONFIG_DIR, cfg);
    assert.equal(l.env!.WORKBUDDY_CONFIG_DIR, cfg);
    assert.equal(l.env!.CODEBUDDY_PROJECT_CONFIG_DIR, '.workbuddy');
    assert.ok(existsSync(cfg), 'config dir is created');
    // 不传 configDir 时是 AGA 数据目录下的 engines/wb
    assert.equal(desktopLaunch(engine, at, 'windows', {}).env!.CODEBUDDY_CONFIG_DIR, join(dataDir, 'engines/wb'));
  });

  it('under WSL passes the env through WSLENV and gives Windows paths', () => {
    // 用户目录带空格：脚本路径和配置目录都换成 Windows 写法（一整个参数 / 一整个值）
    const exe = '/mnt/c/Users/A B/AppData/Local/Programs/WorkBuddyAI/versions/5.12.3/WorkBuddyAI-app.exe';
    const script = `/mnt/c/Users/A B/AppData/Local/Programs/WorkBuddyAI/versions/5.12.3/${W.engine}`;
    // 配置目录放在临时目录里（不写真的 Windows 用户目录）；在 /mnt/c 下时换成 Windows 写法
    const cfg = join(tempDir('wbd-cfg-'), 'engines/wb');
    const l = desktopLaunch(script, { id: 'wb', spec: SPEC, exe }, 'wsl', { WSLENV: 'FOO/p' }, cfg);
    assert.equal(l.cmd, exe);
    const keys = l.env!.WSLENV!.split(':');
    assert.equal(keys[0], 'FOO/p');
    for (const k of ['ELECTRON_RUN_AS_NODE', 'CODEBUDDY_FORCE_LITE_WB_BUNDLE', 'CODEBUDDY_CREDENTIALS_IN_MEMORY', 'DISABLE_AUTOUPDATER', 'CODEBUDDY_CONFIG_DIR', 'WORKBUDDY_CONFIG_DIR', 'CODEBUDDY_PROJECT_CONFIG_DIR']) assert.ok(keys.includes(`${k}/w`), k);
    if (platform === 'wsl') {
      assert.deepEqual(l.args, [`C:\\Users\\A B\\AppData\\Local\\Programs\\WorkBuddyAI\\versions\\5.12.3\\${W.engine.replace(/\//g, '\\')}`]);
      assert.equal(l.env!.CODEBUDDY_CONFIG_DIR, toAgentPath(cfg));
    }
  });
});

describe('engine source', () => {
  it('pickEngine: desktop first when it shares the login; fixed choices never swap', () => {
    assert.deepEqual(pickEngine('auto', '/d', true, '/c'), { path: '/d', source: 'desktop' });
    assert.deepEqual(pickEngine('auto', null, true, '/c'), { path: '/c', source: 'cli' });
    assert.deepEqual(pickEngine('auto', '/d', false, '/c'), { path: '/c', source: 'cli' }, 'engine that cannot use the app sign-in: Auto keeps the CLI');
    assert.deepEqual(pickEngine('auto', '/d', false, null), { path: null }, '…and offers the CLI setup instead of a signed-out engine');
    assert.deepEqual(pickEngine('desktop', '/d', false, '/c'), { path: '/d', source: 'desktop' });
    assert.deepEqual(pickEngine('desktop', null, true, '/c'), { path: null });
    assert.deepEqual(pickEngine('cli', '/d', true, '/c'), { path: '/c', source: 'cli' });
    assert.deepEqual(pickEngine('cli', '/d', true, null), { path: null });
  });

  it('validates the setting: only agents with a desktop engine, auto clears it', () => {
    const s = { recentProjects: [] } as unknown as Settings;
    const known = new Set<AgentId>(['cc', 'gm', 'wb']);
    applyMoreSettings(s, { engineSource: { wb: 'desktop', gm: 'desktop', cc: 'cli', zz: 'cli' } }, known);
    assert.deepEqual(s.engineSource, { wb: 'desktop' });
    applyMoreSettings(s, { engineSource: { wb: 'nope' } }, known);
    assert.deepEqual(s.engineSource, { wb: 'desktop' });
    applyMoreSettings(s, { engineSource: { wb: 'cli' } }, known);
    assert.deepEqual(s.engineSource, { wb: 'cli' });
    applyMoreSettings(s, { engineSource: { wb: 'auto' } }, known);
    assert.equal(s.engineSource, undefined);
    applyMoreSettings(s, { engineSource: ['wb'] }, known);
    assert.equal(s.engineSource, undefined);
  });

  it('Orchestrator: auto / desktop / cli / custom path, setup offer, and the exe runs and the model reader get', async () => {
    const runs: RunOptions[] = [];
    const run = (_a: AgentId, _p: string, o: RunOptions): RunHandle => { runs.push(o); return { done: Promise.resolve({ ok: true, text: 'OK' }), stop: () => {} }; };
    const read: (string | null)[] = [];
    let cli: string | null = '/fake/npm/codebuddy.cmd';
    let desk: ReturnType<typeof findDesktopEngine> = { appPath: '/fake/WorkBuddyAI', launcher: '/fake/WorkBuddyAI/WorkBuddyAI.exe', engine: '/fake/WorkBuddyAI/versions/5.12.3/cli/codebuddy', exe: '/fake/x.exe', version: '5.12.3' };
    const orch = new Orchestrator({
      run, locate: (a) => (a === 'wb' ? cli : null), locateDesktop: (a) => (a === 'wb' ? desk : null), locateSetupApp: (a) => (a === 'wb' ? '/fake/WorkBuddyAI/WorkBuddyAI.exe' : null),
      modelCatalog: async (agent, exe) => { read.push(exe); return { agent, models: [], fast: false }; },
    });
    orch.updateSettings({ agents: ['wb'], engineSource: {} });
    const wb = () => orch.state().agents.find((a) => a.id === 'wb')!;
    // 自动：WorkBuddy 的引擎用不上软件的登录，照旧用命令行；两种来源都列出来
    const ap = (p: string | null) => (p ? toAgentPath(p) : p);
    assert.equal(wb().path, ap(cli));
    assert.equal(wb().source, 'cli');
    assert.equal(wb().engineSource, 'auto');
    assert.deepEqual(wb().desktop, { app: 'WorkBuddy', appFound: true, path: ap(desk!.engine), sharesLogin: false, version: '5.12.3' });
    assert.equal(wb().cliPath, ap(cli));
    assert.equal(wb().setupApp, undefined);
    // 固定用桌面软件的：路径换成软件里的引擎，不提供装命令行；跑任务、测试、读模型列表都用它
    orch.updateSettings({ engineSource: { wb: 'desktop' } });
    assert.equal(wb().path, ap(desk!.engine));
    assert.equal(wb().source, 'desktop');
    assert.equal(wb().setupApp, undefined);
    await orch.check('wb');
    assert.equal(runs.at(-1)!.exe, desk!.engine, 'health check runs the resolved engine');
    await orch.models('wb');
    assert.equal(read.at(-1), desk!.engine, 'model reader gets the resolved engine');
    assert.equal(wb().health, 'ready');
    // 换来源后之前的检查结果不算
    orch.updateSettings({ engineSource: { wb: 'cli' } });
    assert.equal(wb().health, 'untested');
    assert.equal(wb().path, ap(cli));
    await orch.check('wb');
    assert.equal(runs.at(-1)!.exe, cli, 'CLI agents always get the exe AGA found');
    // 固定用命令行但没装：不悄悄换成桌面引擎；装了桌面软件就提供一键安装
    cli = null;
    orch.detect();
    assert.equal(wb().path, null);
    assert.equal(wb().setupApp, true);
    // 自动、没有命令行：不用永远未登录的引擎，提供一键安装（老版本软件没带引擎时也一样）
    orch.updateSettings({ engineSource: { wb: 'auto' } });
    assert.equal(wb().path, null);
    assert.equal(wb().setupApp, true);
    // 固定用桌面软件但没找到引擎：不提供装命令行（界面上说装 / 更新软件）
    desk = { appPath: '/fake/WorkBuddyAI', launcher: null, engine: null, exe: null, problem: 'incomplete' };
    orch.updateSettings({ engineSource: { wb: 'desktop' } });
    assert.equal(wb().path, null);
    assert.equal(wb().setupApp, undefined);
    assert.equal(wb().desktop!.problem, 'incomplete');
    // 设置里指定的路径永远优先
    const custom = file(join(tempDir('wbd-'), 'my-codebuddy'), '#!/bin/sh\n', 0o755);
    orch.updateSettings({ agentPaths: { wb: custom } });
    if (platform !== 'windows') {
      assert.equal(wb().path, ap(custom));
      assert.equal(wb().source, 'custom');
      assert.equal(wb().customPath, true);
    }
    // 没写桌面引擎的 agent 没有引擎来源这些字段
    orch.updateSettings({ agents: ['wb', 'gm'], agentPaths: { wb: '' } });
    const gm = orch.state().agents.find((a) => a.id === 'gm')!;
    assert.equal(gm.engineSource, undefined);
    assert.equal(gm.desktop, undefined);
  });

  it('re-finds the desktop engine after the app updates and removes the old version folder', async () => {
    const home = tempDir('wbd-upd-');
    const root = winApp(home, [{ v: '5.12.3' }]);
    const at = (v: string) => ({ appPath: root, launcher: join(root, W.launcher), engine: join(root, 'versions', v, W.engine), exe: join(root, 'versions', v, W.exe), version: v });
    let desk = at('5.12.3');
    let finds = 0;
    const runs: RunOptions[] = [];
    const read: (string | null)[] = [];
    const orch = new Orchestrator({
      run: (_a, _p, o) => { runs.push(o); return { done: Promise.resolve({ ok: true, text: 'OK' }), stop: () => {} }; },
      locate: () => null, locateDesktop: () => { finds++; return desk; }, locateSetupApp: () => null,
      modelCatalog: async (agent, exe) => { read.push(exe); return { agent, models: [], fast: false }; },
    });
    orch.updateSettings({ agents: ['wb'], engineSource: { wb: 'desktop' } });
    await orch.check('wb');
    assert.equal(runs.at(-1)!.exe, desk.engine);
    // 软件更新：新版本目录装好，旧的删掉
    winApp(home, [{ v: '5.13.0' }]);
    rmSync(join(root, 'versions/5.12.3'), { recursive: true });
    desk = at('5.13.0');
    const before = finds;
    await orch.models('wb');
    assert.equal(read.at(-1), desk.engine, 'model reader gets the new engine, not the deleted one');
    assert.ok(finds > before, 'looked again');
    assert.equal(orch.state().agents.find((a) => a.id === 'wb')!.health, 'untested', 'old check result dropped with the old path');
    // 路径还在时不重新找
    const n = finds;
    await orch.models('wb');
    if (platform === 'wsl' || platform === 'windows') assert.equal(finds, n);
  });

  it('a desktop engine that cannot share the app sign-in: no login, the app is not opened', async () => {
    const home = tempDir('wbd-login-');
    const root = winApp(home, [{ v: '5.12.3' }]);
    const engine = join(root, 'versions/5.12.3', W.engine);
    const orch = new Orchestrator({
      run: () => ({ done: Promise.resolve({ ok: false, loggedOut: true, text: '' }), stop: () => {} }),
      locate: () => null, locateDesktop: () => ({ appPath: root, launcher: join(root, W.launcher), engine, exe: join(root, 'versions/5.12.3', W.exe), version: '5.12.3' }), locateSetupApp: () => null,
    });
    orch.updateSettings({ agents: ['wb'], engineSource: { wb: 'desktop' } });
    if (platform !== 'wsl' && platform !== 'windows') return;
    const wb = orch.state().agents.find((a) => a.id === 'wb')!;
    assert.deepEqual(wb.desktopEngine, { app: 'WorkBuddy', version: '5.12.3', sharesLogin: false });
    await assert.rejects(orch.openLogin('wb'), /no-shared-login/);
    // 设置里指定的路径就是这个引擎：一样认出是桌面引擎
    orch.updateSettings({ agentPaths: { wb: engine }, engineSource: { wb: 'cli' } });
    const c = orch.state().agents.find((a) => a.id === 'wb')!;
    assert.equal(c.source, 'custom');
    assert.equal(c.desktopEngine?.app, 'WorkBuddy');
  });

  it('Detect again drops the check result of an agent whose engine changed', async () => {
    let cli: string | null = file(join(tempDir('wbd-det-'), 'codebuddy'), '#!/bin/sh\n', 0o755);
    const orch = new Orchestrator({
      run: () => ({ done: Promise.resolve({ ok: true, text: 'OK' }), stop: () => {} }),
      locate: (a) => (a === 'wb' ? cli : null), locateDesktop: () => null, locateSetupApp: () => null,
    });
    orch.updateSettings({ agents: ['wb'] });
    await orch.check('wb');
    const wb = () => orch.state().agents.find((a) => a.id === 'wb')!;
    assert.equal(wb().health, 'ready');
    orch.detect();
    assert.equal(wb().health, 'ready', 'same path: kept');
    cli = file(join(tempDir('wbd-det-'), 'codebuddy'), '#!/bin/sh\n', 0o755);
    orch.detect();
    assert.equal(wb().health, 'untested', 'path changed: dropped');
  });

  it('“Add agent” list uses the same desktop-first choice', () => {
    const orch = new Orchestrator({
      run: () => ({ done: Promise.resolve({ ok: true, text: '' }), stop: () => {} }),
      locate: () => null, locateDesktop: (a) => (a === 'wb' ? { appPath: '/a', launcher: '/a/l.exe', engine: '/a/e', exe: '/a/x.exe' } : null), locateSetupApp: () => '/a/l.exe',
    });
    orch.updateSettings({ agents: ['cc'] });
    const wb = orch.catalog().find((c) => c.id === 'wb') as { path: string | null; app?: boolean };
    // WorkBuddy 的引擎用不上软件登录：自动不选它，所以列表里是“装了软件、可以一键装命令行”
    assert.equal(wb.path, null);
    assert.equal(wb.app, true);
  });

  it('diagnostics name the engine source', () => {
    const desktop = { app: 'WorkBuddy', appFound: true, path: 'C:\\x', version: '5.12.3', sharesLogin: false };
    assert.deepEqual(engineDiag({ source: 'desktop', desktop, engineSource: 'desktop' }), { engine: 'WorkBuddy app 5.12.3', desktopNote: 'engine set to desktop' });
    assert.deepEqual(engineDiag({ source: 'cli', desktop, engineSource: 'auto' }), { engine: 'CLI', desktopNote: "WorkBuddy app 5.12.3 engine found (can't use the app's sign-in)" });
    assert.deepEqual(engineDiag({ source: 'cli', desktop: { ...desktop, appFound: false, path: null, version: undefined } }), { engine: 'CLI', desktopNote: 'WorkBuddy app not found' });
    assert.deepEqual(engineDiag({}), {});
    // 设置里指定的路径就是软件里的引擎
    assert.deepEqual(engineDiag({ source: 'custom', desktop, desktopEngine: { app: 'WorkBuddy', version: '5.12.3', sharesLogin: false } }),
      { engine: 'WorkBuddy app 5.12.3', desktopNote: 'custom path overrides the engine choice' });
  });
});

/**
 * 假的桌面软件：versions/9.9.9/WorkBuddyAI-app.exe 是个 sh 脚本，标记一下“经过了软件的 Electron”再交给 node；
 * 引擎入口记下参数和环境变量，--help / --version / ACP / -p 各回各的（-p 只回显参数，不是真的消息）
 */
function fakeDesktop(home: string) {
  const dir = join(home, W.root, 'versions/9.9.9');
  const log = join(home, 'calls.log');
  file(join(home, W.root, W.launcher));
  file(join(dir, W.exe), '#!/bin/sh\nAGA_VIA_APP=1 exec node "$@"\n', 0o755);
  file(join(dir, 'resources/app.asar.unpacked/cli/dist/codebuddy-lite-wb.mjs'));
  const engine = file(join(dir, W.engine), `#!/usr/bin/env node
const fs = require('fs');
const e = process.env;
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv: process.argv.slice(2), via: e.AGA_VIA_APP, node: e.ELECTRON_RUN_AS_NODE, lite: e.CODEBUDDY_FORCE_LITE_WB_BUNDLE, mem: e.CODEBUDDY_CREDENTIALS_IN_MEMORY, cfg: e.CODEBUDDY_CONFIG_DIR, wcfg: e.WORKBUDDY_CONFIG_DIR }) + '\\n');
const a = process.argv.slice(2);
if (a.includes('--version')) { console.log('2.181.0'); process.exit(0); }
if (a.includes('--help')) { process.stdout.write('Usage\\n  --model <m> Currently supported: (fast-model, deep-model)\\n  --effort <e> x\\n  --acp x\\n  --no-session-persistence x\\n'); process.exit(0); }
if (a.includes('-p')) { process.stdout.write('ran ' + a.join(' ')); process.exit(0); }
if (!a.includes('--serve')) process.exit(3);
let buf = '';
process.stdin.on('data', (d) => {
  buf += d; let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
    if (m.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1 } }) + '\\n');
    else if (m.method === 'session/new') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'Authentication required', data: { category: 'auth' } } }) + '\\n');
  }
});
setInterval(() => {}, 1000);
`, 0o755);
  const calls = () => readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  return { engine, calls };
}

describe('desktop engine end to end (stub app)', { skip: platform !== 'wsl' && platform !== 'windows' ? 'Windows layout only' : platform === 'windows' && 'needs POSIX stub scripts' }, () => {
  it('model reader runs the engine through the app with --serve ACP and reports logged-out', async () => {
    const d = fakeDesktop(tempDir('wbd-e2e-'));
    assert.equal(agentLaunch(d.engine).args[0], d.engine);
    await assert.rejects(CLI_MODEL_READERS.codebuddy(d.engine), /logged-out/);
    const calls = d.calls();
    assert.deepEqual(calls.map((c) => c.argv), [['--help'], ['--serve', '--acp', '--no-session-persistence', '--port', '0']]);
    assert.ok(calls.every((c) => c.via === '1' && c.node === '1' && c.lite === '1' && c.mem === '1'), JSON.stringify(calls));
    // 不传配置目录的真实启动：用 AGA 自己的目录，不是 npm 命令行的 ~/.codebuddy
    const cfg = join(dataDir, 'engines/wb');
    assert.ok(calls.every((c) => c.cfg === cfg && c.wcfg === cfg), JSON.stringify(calls));
  });

  it('tasks and --version use the same launch', async () => {
    const d = fakeDesktop(tempDir('wbd-e2e-'));
    const r = await runEngine('wb', 'hello', { cwd: tempDir('wbd-cwd-'), write: false, onEvent: () => {}, custom: WB.cli, exe: d.engine, model: 'deep-model' }).done;
    assert.equal(r.ok, true, r.error);
    // 假引擎输出的是普通文字（不是 stream-json 帧）：照样当回复
    assert.match(r.text, /^ran -p --permission-mode plan --output-format stream-json --model deep-model hello$/);
    assert.equal(await agentVersion(d.engine), '2.181.0');
    assert.ok(d.calls().every((c) => c.via === '1' && c.lite === '1'));
  });
});

describe('desktop engine end to end (stub Mac app)', { skip: platform === 'windows' ? 'needs POSIX stub scripts' : false }, () => {
  it('runs the engine through the renamed app binary with the app env and AGA config dir', () => {
    const dir = tempDir('wbd-mac-e2e-');
    const app = join(dir, 'Work Buddy.app');
    file(join(app, 'Contents/Info.plist'), '<plist><dict><key>CFBundleExecutable</key><string>WorkBuddy</string></dict></plist>');
    file(join(app, 'Contents/MacOS/WorkBuddy'), '#!/bin/sh\nAGA_VIA_APP=1 exec node "$@"\n', 0o755);
    file(join(app, 'Contents/Resources/app.asar.unpacked/cli/dist/codebuddy-lite-wb.mjs'));
    const engine = file(join(app, SPEC.mac!.engine), `#!/usr/bin/env node
const e = process.env;
console.log(JSON.stringify({ argv: process.argv.slice(2), via: e.AGA_VIA_APP, node: e.ELECTRON_RUN_AS_NODE, lite: e.CODEBUDDY_FORCE_LITE_WB_BUNDLE, mem: e.CODEBUDDY_CREDENTIALS_IN_MEMORY, cfg: e.CODEBUDDY_CONFIG_DIR }));
`, 0o755);
    const l = agentLaunch(engine, 'mac');
    assert.equal(l.cmd, join(app, 'Contents/MacOS/WorkBuddy'));
    const r = spawnSync(l.cmd, [...l.args, '--version'], { env: l.env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), { argv: ['--version'], via: '1', node: '1', lite: '1', mem: '1', cfg: join(dataDir, 'engines/wb') });
  });
});
