import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { makeRepo, tempDir } from './helpers.ts';

// 搬数据目录后，任务的独立副本留在原处、照常能用；实例 id 不变（锁还是自己的），手动复制的文件夹换新的 id
process.env.AGA_HOME = tempDir('aga-dfw-home-');
const { createTaskWorktree, instanceIdOf, listWorktrees, parseLockReason, removeTaskWorktree, resolveInstance } = await import('../server/worktree.ts');
const { defaultDataDir, readPointer, runChange, writePointer } = await import('../server/datahome.ts');
const { Orchestrator } = await import('../server/orchestrator.ts');
const { dataDir } = await import('../server/store.ts');

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' });

describe('worktrees across a data folder move', () => {
  it('keep working where they are, with the same instance id', async () => {
    const home = tempDir('aga-dfw-user-');
    const A = defaultDataDir(home);
    const B = join(tempDir('aga-dfw-to-'), 'AGA');
    const inst = instanceIdOf(A);
    const repo = makeRepo();
    const wt = await createTaskWorktree({ cwd: repo }, { taskId: 'task0001', hint: 'move test', carry: false, root: { local: join(A, 'worktrees') }, inst, toAgent: (p) => p });
    assert.ok(wt.dir.startsWith(join(A, 'worktrees')));
    writeFileSync(join(A, 'state.json'), JSON.stringify({ version: 1, settings: {}, tasks: [{ id: 'task0001', worktree: wt }], instance: { id: inst, dir: A } }));
    writePointer(home, { v: 1, change: { id: 'mv0001', mode: 'move', from: A, to: B, step: 'requested', at: 1 } });
    const r = await runChange({ env: {}, home });
    assert.equal(r.status, 'done');
    // 副本没动：文件夹在、git 认得、锁还是这个实例的
    assert.ok(existsSync(wt.dir));
    assert.ok(!existsSync(join(B, 'worktrees')), 'worktrees are not copied');
    assert.equal(git(wt.dir, 'status', '--porcelain'), '');
    const entry = (await listWorktrees(repo)).find((e) => e.path === wt.dir);
    assert.equal(parseLockReason(entry?.locked)?.inst, inst);
    // 新位置的 state.json 里记着的副本路径照旧
    assert.equal(JSON.parse(readFileSync(join(B, 'state.json'), 'utf8')).tasks[0].worktree.dir, wt.dir);
    // 实例：搬过来的保持原来的 id
    const moved = resolveInstance({ instance: { id: inst, dir: A }, dataDir: B, movedFrom: readPointer(home)!.movedFrom });
    assert.deepEqual(moved, { id: inst, dir: B });
    // 删任务：按任务里存的根目录删
    assert.equal(await removeTaskWorktree({ taskId: 'task0001', repo, dir: wt.dir, root: wt.root, branch: wt.branch, at: Date.now() }, null), true);
    assert.ok(!existsSync(wt.dir));
  });

  it('gives a hand-copied folder a new instance id', () => {
    const inst = instanceIdOf('/old/.aga');
    const fresh = () => 'feedf00d';
    assert.deepEqual(resolveInstance({ instance: { id: inst, dir: '/old/.aga' }, dataDir: '/copy', fresh }), { id: 'feedf00d', dir: '/copy' });
    assert.deepEqual(resolveInstance({ instance: { id: inst, dir: '/old/.aga' }, dataDir: '/copy', movedFrom: '/elsewhere', fresh }), { id: 'feedf00d', dir: '/copy' });
    // 没给 fresh：随机的 8 位十六进制，不是按目录算的
    const r = resolveInstance({ instance: { id: inst, dir: '/old/.aga' }, dataDir: '/old/.aga-copy' });
    assert.match(r.id, /^[0-9a-f]{8}$/);
    assert.notEqual(r.id, instanceIdOf('/old/.aga-copy'));
    // 老版本（没记实例）：和以前一样按数据目录算；刚从 A 搬来的按 A 算
    assert.deepEqual(resolveInstance({ dataDir: '/d' }), { id: instanceIdOf('/d'), dir: '/d' });
    assert.deepEqual(resolveInstance({ dataDir: '/d', movedFrom: '/a' }), { id: instanceIdOf('/a'), dir: '/d' });
    assert.deepEqual(resolveInstance({ instance: { id: inst, dir: '/d' }, dataDir: '/d' }), { id: inst, dir: '/d' });
  });

  it('cleans up orphans under the old folder’s worktrees root, then forgets the root once it is empty', async () => {
    const A = tempDir('aga-dfw-old-');
    const oldRoot = join(A, 'worktrees');
    mkdirSync(oldRoot, { recursive: true });
    writeFileSync(join(oldRoot, '.keep'), '');
    const orch = new Orchestrator({ run: (async () => { throw new Error('no runs'); }) as any, locate: () => null, movedFrom: A });
    const data = (orch as any).data;
    assert.deepEqual(data.instance, { id: orch.instanceId, dir: dataDir });
    assert.deepEqual(data.worktreeRootsOld, [oldRoot], 'the old root is remembered');
    const repo = makeRepo();
    await orch.createTask(repo, { worktree: true });
    const orphan = await createTaskWorktree({ cwd: repo }, { taskId: 'orphan01', hint: 'o', carry: false, root: { local: oldRoot }, inst: orch.instanceId, toAgent: (p) => p });
    // 不记旧根目录时不删（不在 AGA 自己的根目录下）
    data.worktreeRootsOld = [];
    await orch.reconcileWorktrees({ before: Date.now() + 1000 });
    assert.ok(existsSync(orphan.dir));
    data.worktreeRootsOld = [oldRoot];
    await orch.reconcileWorktrees({ before: Date.now() + 1000 });
    assert.ok(!existsSync(orphan.dir), 'the orphan under the old root is removed');
    // 根目录里只剩空的仓库文件夹和 .keep：还在，继续记着；清空后忘掉、删掉
    const { rmSync } = await import('node:fs');
    rmSync(oldRoot, { recursive: true, force: true });
    mkdirSync(oldRoot);
    await orch.reconcileWorktrees({ before: Date.now() + 1000 });
    assert.equal(data.worktreeRootsOld, undefined);
    assert.ok(!existsSync(oldRoot));
    assert.ok(!existsSync(A), 'the emptied old data folder is removed');
    assert.equal(orch.hasWorktreesUnder(dataDir), true);
  });
});
