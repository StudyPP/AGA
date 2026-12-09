import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { makeRepo, tempDir } from './helpers.ts';

// state.json 读不了（写坏了、云盘没同步完、被占着）时：AGA 空着启动，但绝不在用户什么都没做的时候拿空数据把它盖掉（DS1）；
// 新的、空的数据用随机的实例 id（DS3），第一次锁副本之前先把 id 写下去
process.env.AGA_HOME = tempDir('aga-dfs-home-');
const HOME = process.env.AGA_HOME;
const FILE = join(HOME, 'state.json');
const store = await import('../server/store.ts');
const { Orchestrator } = await import('../server/orchestrator.ts');
const { instanceIdOf } = await import('../server/worktree.ts');

const noRun = (async () => { throw new Error('no runs'); }) as any;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const BROKEN = '{"version":1,"settings":{"lang":"zh"},"tasks":[{"id":"t1","title":"important"}],"health":{}'; // 截断

describe('an unreadable state.json', () => {
  it('is never overwritten just by starting (and a copy is kept aside)', async () => {
    writeFileSync(FILE, BROKEN);
    const orch = new Orchestrator({ run: noRun, locate: () => null });
    assert.equal(store.stateLoad.kind, 'unreadable');
    assert.ok(store.stateLoad.backup && readFileSync(store.stateLoad.backup, 'utf8') === BROKEN, 'the bytes are kept aside');
    // 构造时不保存（以前 initInstance 在这里存一次，400ms 后空数据盖掉了用户的文件）
    await wait(700);
    assert.equal(readFileSync(FILE, 'utf8'), BROKEN, 'untouched while the user does nothing');
    // 新的空数据：随机实例 id，不按数据目录算（不然和从这个位置搬走的那份撞上）
    assert.match(orch.instanceId, /^[0-9a-f]{8}$/);
    assert.notEqual(orch.instanceId, instanceIdOf(store.dataDir));
    rmSync(store.stateLoad.backup!, { force: true });
  });

  it('that can’t even be read is moved aside before the first real save, never overwritten', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
    writeFileSync(FILE, '{"version":1,"tasks":[]}');
    chmodSync(FILE, 0o000);
    const data = store.load();
    assert.deepEqual([store.stateLoad.kind, store.stateLoad.backup], ['unreadable', undefined]);
    chmodSync(FILE, 0o600);
    // 用户真的改了东西：先把原文件挪开再写
    data.settings.lang = 'en';
    store.save(data, true);
    const aside = readdirSync(HOME).filter((n) => n.startsWith('state.json.unreadable-'));
    assert.equal(aside.length, 1);
    assert.equal(readFileSync(join(HOME, aside[0]), 'utf8'), '{"version":1,"tasks":[]}');
    assert.equal(JSON.parse(readFileSync(FILE, 'utf8')).settings.lang, 'en');
    rmSync(join(HOME, aside[0]));
  });

  it('a missing file is just a fresh start; a good file is a real load', () => {
    rmSync(FILE, { force: true });
    store.load();
    assert.equal(store.stateLoad.kind, 'missing');
    writeFileSync(FILE, JSON.stringify({ version: 1, settings: {}, tasks: [] }));
    store.load();
    assert.equal(store.stateLoad.kind, 'file');
  });
});

describe('instance id', () => {
  it('a legacy state.json without an instance keeps the old id (hash of the folder), saved with the next save', async () => {
    writeFileSync(FILE, JSON.stringify({ version: 1, settings: {}, tasks: [] }));
    const orch = new Orchestrator({ run: noRun, locate: () => null, movedFrom: null });
    assert.equal(orch.instanceId, instanceIdOf(store.dataDir));
    await wait(600);
    assert.equal(JSON.parse(readFileSync(FILE, 'utf8')).instance, undefined, 'not written by the constructor');
  });

  it('is written to state.json before the first worktree is locked', async () => {
    rmSync(FILE, { force: true });
    const orch = new Orchestrator({ run: noRun, locate: () => null, movedFrom: null });
    const id = orch.instanceId;
    assert.ok(!existsSync(FILE));
    const repo = makeRepo();
    await orch.createTask(repo, { worktree: true });
    assert.deepEqual(JSON.parse(readFileSync(FILE, 'utf8')).instance, { id, dir: store.dataDir });
  });
});
