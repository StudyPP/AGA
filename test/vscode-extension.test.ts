// VS Code 插件：清单和代码对得上；服务作为子进程启动、退出，不和别的 AGA 抢数据文件夹
import assert from 'node:assert/strict';
import { fork, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { cleanHostEnv } from '../vscode/src/hostEnv.ts';
import { ENV_WEB_DIR, type ServerMessage } from '../vscode/src/protocol.ts';
import { tempDir } from './helpers.ts';

const DIR = fileURLToPath(new URL('../vscode', import.meta.url));
const manifest = JSON.parse(readFileSync(join(DIR, 'package.json'), 'utf8'));
const code = readFileSync(join(DIR, 'src/extension.ts'), 'utf8');

describe('VS Code extension manifest', () => {
  const declared: string[] = manifest.contributes.commands.map((c: { command: string }) => c.command);

  it('declares exactly the commands the code registers', () => {
    const registered = [...code.matchAll(/registerCommand\('([^']+)'/g)].map((m) => m[1]);
    assert.deepEqual([...declared].sort(), registered.sort());
  });

  it('menus only use declared commands', () => {
    for (const [menu, items] of Object.entries<{ command: string }[]>(manifest.contributes.menus)) {
      for (const i of items) assert.ok(declared.includes(i.command), `${menu}: ${i.command}`);
    }
  });

  it('declares the views the code provides', () => {
    const ids = Object.values<{ id: string }[]>(manifest.contributes.views).flat().map((v) => v.id).sort();
    const used = [...code.matchAll(/const VIEW_\w+ = '([^']+)'/g)].map((m) => m[1]).sort();
    assert.deepEqual(ids, used);
  });

  it('declares every setting the code reads', () => {
    const props = Object.keys(manifest.contributes.configuration.properties);
    for (const [, key] of code.matchAll(/getConfiguration\('aga'\)\.(?:get<string>|update)\('(\w+)'/g)) assert.ok(props.includes(`aga.${key}`), key);
  });

  it('has what the stores need', () => {
    assert.equal(manifest.publisher, 'agentforagents');
    // 名字里不带 VS Code（微软的品牌规则不让产品名用它）：完整 ID 是 agentforagents.aga
    assert.equal(manifest.name, 'aga');
    assert.equal(manifest.license, 'MIT');
    assert.match(manifest.repository.url, /^https:\/\/github\.com\/StudyPP\/AGA/);
    assert.ok(manifest.keywords.length <= 30);
    // 没写这一项的插件在“受限模式”里也是停用的，写出来是为了让用户看到原因
    assert.equal(manifest.capabilities.untrustedWorkspaces.supported, false);
    for (const f of ['README.md', 'CHANGELOG.md']) assert.ok(existsSync(join(DIR, f)), f);
    // 商店页面上相对路径的图片会坏
    assert.doesNotMatch(readFileSync(join(DIR, 'README.md'), 'utf8'), /!\[[^\]]*\]\((?!https:)/);
  });
});

describe('the webview page (frameHtml)', () => {
  it('says it can send the whole theme', () => {
    assert.match(code, /const CAPS: EmbedCap\[\] = \[[^\]]*'theme-vars'/);
    assert.match(code, /q\.set\(EMBED_CAPS_PARAM, CAPS\.join\(','\)\)/);
  });

  it('answers aga:theme-request itself and never forwards it to the extension', () => {
    const line = code.split('\n').find((l) => l.includes("d.type === 'aga:theme-request'"));
    assert.ok(line, 'handles aga:theme-request');
    assert.match(line, /sendTheme\(true\); return; \}/);
    // 在转给插件（vscode.postMessage(d)）之前处理
    assert.ok(code.indexOf("d.type === 'aga:theme-request'") < code.indexOf('vscode.postMessage(d);'));
  });

  it('loads the page and changes pages with the seeded address', () => {
    assert.match(code, /<iframe id="aga"><\/iframe>/);
    assert.match(code, /const base = \$\{js\(base\)\} \+ '&' \+ seed;/);
    assert.match(code, /frame\.src = base \+ \$\{js\(hash\)\};/);
    assert.match(code, /hashOk\.test\(d\.hash\)\) frame\.src = base \+ d\.hash;/);
    assert.match(code, /const readHostTheme = \(\$\{readHostTheme\.toString\(\)\}\);/);
  });

  it('leaves theme changes to the page script', () => {
    assert.doesNotMatch(code, /onDidChangeActiveColorTheme/);
  });
});

describe('cleanHostEnv', () => {
  it('drops what VS Code sets for its own processes, keeps the user’s variables', () => {
    const env: NodeJS.ProcessEnv = {
      ELECTRON_RUN_AS_NODE: '1', ELECTRON_NO_ATTACH_CONSOLE: '1', VSCODE_PID: '1', Vscode_Cwd: 'x', VSCODE_ESM_ENTRYPOINT: 'x',
      VSCODE_IPC_HOOK_CLI: '/run/cli.sock', VSCODE_PORTABLE: 'D:\\code', PATH: '/bin', CODEX_HOME: '/c', AGA_VSCODE_WEB: '/w', NODE_OPTIONS: '--max-old-space-size=4096',
    };
    cleanHostEnv(env);
    assert.deepEqual(Object.keys(env).sort(), ['AGA_VSCODE_WEB', 'CODEX_HOME', 'NODE_OPTIONS', 'PATH', 'VSCODE_IPC_HOOK_CLI', 'VSCODE_PORTABLE']);
  });
});

describe('the service as a child process', () => {
  const kids: ChildProcess[] = [];
  after(() => { for (const c of kids) c.kill('SIGKILL'); });

  const web = tempDir('aga-ext-web-');
  writeFileSync(join(web, 'index.html'), '<!doctype html><title>synthetic</title>');

  function start(home: string) {
    const c = fork(join(DIR, 'src/server-main.ts'), [], {
      execArgv: ['--import', 'tsx'], stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      env: { ...process.env, AGA_HOME: home, [ENV_WEB_DIR]: web, ELECTRON_RUN_AS_NODE: '1' },
    });
    kids.push(c);
    let err = '';
    c.stderr?.on('data', (d) => { err += d; });
    const exited = new Promise<number | null>((r) => c.once('exit', r));
    const first = new Promise<ServerMessage>((resolve, reject) => {
      c.once('message', (m) => resolve(m as ServerMessage));
      c.once('exit', (n) => reject(new Error(`exited ${n}: ${err}`)));
    });
    return { c, first, exited };
  }

  it('starts, refuses a second copy on the same data folder, and leaves when the window goes away', { timeout: 90_000 }, async () => {
    const home = join(tempDir('aga-ext-home-'), 'data');
    mkdirSync(home, { mode: 0o700 });
    const a = start(home);
    const ready = await a.first;
    assert.equal(ready.type, 'ready');
    if (ready.type !== 'ready') return;
    assert.equal(ready.dataDir, home);
    assert.match(ready.url, /^http:\/\/localhost:\d+$/);
    assert.match(await (await fetch(`${ready.url}/?embed=sidebar`)).text(), /synthetic/);

    const b = start(home);
    const no = await b.first;
    assert.deepEqual(no.type === 'error' && no.code, 'in-use');
    assert.equal(await b.exited, 1);

    a.c.disconnect();
    assert.equal(await a.exited, 0);
    // 走的时候放开了数据文件夹：马上能再启动
    const again = start(home);
    assert.equal((await again.first).type, 'ready');
    again.c.disconnect();
    await again.exited;
  });
});
