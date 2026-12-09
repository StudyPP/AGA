import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join, relative } from 'node:path';
import { describe, it } from 'node:test';
import { tempDir } from './helpers.ts';
import {
  cleanupOld, defaultDataDir, inUse, readPointer, resolveDataHome, runChange, startHeartbeat, useDefaultFolder, writePointer,
  type ChangeHooks, type PendingChange,
} from '../server/datahome.ts';

// 都在临时目录里：home 是假的用户目录，默认位置是 <home>/.aga；env 一律传空的（不受 AGA_HOME 影响）
const env = {};
const STATE = JSON.stringify({ version: 1, settings: { lang: 'zh', projects: ['/p'] }, tasks: [{ id: 't1' }, { id: 't2' }] });

function files(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (p: string) => {
    for (const n of readdirSync(p)) {
      const f = join(p, n);
      if (statSync(f).isDirectory()) walk(f);
      else out[relative(dir, f).split('\\').join('/')] = readFileSync(f, 'utf8');
    }
  };
  if (existsSync(dir)) walk(dir);
  return out;
}

/** 默认位置里放一份 AGA 数据；返回 home、from（默认位置）和一个新的目标 */
function world() {
  const home = tempDir('aga-dh-home-');
  const from = defaultDataDir(home);
  mkdirSync(join(from, 'history'), { recursive: true });
  mkdirSync(join(from, 'engines', 'wb'), { recursive: true });
  mkdirSync(join(from, 'worktrees', 'repo-abc', 'task'), { recursive: true });
  mkdirSync(join(from, 'cache', 'office'), { recursive: true });
  mkdirSync(join(from, 'agentmaps'), { recursive: true });
  writeFileSync(join(from, 'state.json'), STATE);
  writeFileSync(join(from, 'history', 't1.json'), '[1,2,3]');
  writeFileSync(join(from, 'history', 't2.json'), '[4]');
  writeFileSync(join(from, 'engines', 'wb', 'auth.json'), '{"k":1}');
  writeFileSync(join(from, 'worktrees', 'repo-abc', 'task', 'a.txt'), 'wt');
  writeFileSync(join(from, 'cache', 'office', 'x.pdf'), 'pdf');
  writeFileSync(join(from, 'agentmaps', 'm.json'), '{}');
  const to = join(tempDir('aga-dh-to-'), 'AGA');
  return { home, from, to };
}

function request(home: string, c: Partial<PendingChange> & { from: string; to: string }) {
  writePointer(home, { ...(readPointer(home) ?? { v: 1 }), change: { id: 'abc123', mode: 'move', step: 'requested', at: 1, ...c } });
}

const sha = (f: string) => createHash('sha256').update(readFileSync(f)).digest('hex');
const crash = { crash: true };

/** 搬完之后应该是这个样子 */
function assertMoved(home: string, from: string, to: string) {
  const got = files(to);
  assert.deepEqual(Object.keys(got).sort(), ['agentmaps/m.json', 'engines/wb/auth.json', 'history/t1.json', 'history/t2.json', 'state.json']);
  assert.equal(got['state.json'], STATE);
  assert.equal(sha(join(to, 'state.json')), createHash('sha256').update(STATE).digest('hex'));
  assert.ok(!existsSync(join(from, 'state.json')), 'the old state.json is renamed');
  assert.equal(readFileSync(join(from, 'state.json.moved'), 'utf8'), STATE);
  const p = readPointer(home)!;
  assert.equal(p.dir, to);
  assert.equal(p.movedFrom, from);
  assert.equal(p.change, undefined);
  assert.deepEqual(p.cleanup?.items, ['agentmaps', 'engines', 'history', 'state.json']);
  assert.equal(resolveDataHome({ env, home }).dir, to);
  assert.match(readFileSync(join(defaultDataDir(home), 'README.txt'), 'utf8'), /location\.json/);
}

describe('data folder location', () => {
  it('AGA_HOME wins over a valid pointer, and the pointer is not read', () => {
    const { home, to } = world();
    mkdirSync(to, { recursive: true });
    writeFileSync(join(to, 'state.json'), STATE);
    writePointer(home, { v: 1, dir: to });
    const h = resolveDataHome({ env: { AGA_HOME: '/x/y' }, home });
    assert.deepEqual([h.dir, h.source, h.pointer], ['/x/y', 'env', null]);
    const c = resolveDataHome({ env, home });
    assert.deepEqual([c.dir, c.source, c.missing], [to, 'custom', undefined]);
  });

  it('uses the default folder without a pointer, or with a broken one', () => {
    const { home, from } = world();
    assert.deepEqual([resolveDataHome({ env, home }).dir, resolveDataHome({ env, home }).source], [from, 'default']);
    writeFileSync(join(from, 'location.json'), '{nope');
    assert.equal(resolveDataHome({ env, home }).dir, from);
    writeFileSync(join(from, 'location.json'), JSON.stringify({ v: 1, dir: 'relative/path' }));
    assert.equal(resolveDataHome({ env, home }).dir, from);
  });

  it('marks a remembered folder without state.json as missing (never falls back silently)', () => {
    const { home, to } = world();
    writePointer(home, { v: 1, dir: to });
    const h = resolveDataHome({ env, home });
    assert.deepEqual([h.dir, h.source, h.missing], [to, 'custom', true]);
    useDefaultFolder(home);
    const p = readPointer(home)!;
    assert.equal(p.dir, undefined);
    assert.deepEqual([p.lastError?.code, p.lastError?.to], ['missing', to]);
    assert.equal(resolveDataHome({ env, home }).source, 'default');
  });

  it('follows one hop only', () => {
    const { home, to } = world();
    mkdirSync(to, { recursive: true });
    writeFileSync(join(to, 'state.json'), STATE);
    const other = tempDir('aga-dh-other-');
    writeFileSync(join(to, 'location.json'), JSON.stringify({ v: 1, dir: other }));
    writePointer(home, { v: 1, dir: to });
    assert.equal(resolveDataHome({ env, home }).dir, to);
  });

  it('maps a Windows path in the pointer (WSL reading the Windows app’s location)', () => {
    const { home, to } = world();
    writePointer(home, { v: 1, dir: 'D:\\AGA' });
    const h = resolveDataHome({ env, home, mapDir: (p) => (p === 'D:\\AGA' ? to : p) });
    assert.equal(h.dir, to);
  });
});

describe('moving the data', () => {
  it('copies everything but worktrees and caches, verifies, commits and cleans up after the first start', async () => {
    const { home, from, to } = world();
    request(home, { from, to });
    const seen: number[] = [];
    const r = await runChange({ env, home, onProgress: (f) => seen.push(f) });
    assert.deepEqual(r, { status: 'done', mode: 'move', dir: to });
    assertMoved(home, from, to);
    assert.ok(seen.length >= 2 && seen.at(-1) === 1);
    assert.ok(!readdirSync(to).some((n) => n.startsWith('.aga-move-')), 'the marker is gone');
    // 第一次在新位置读到数据之后：搬过的删掉，最后一份好的 state.json（state.json.moved）还留着
    await cleanupOld({ env, home, dir: to, stateOk: true });
    assert.deepEqual(readdirSync(from).sort(), ['README.txt', 'location.json', 'state.json.moved', 'worktrees']);
    assert.equal(readPointer(home)!.cleanup?.stage, 1);
    // 第二次：state.json.moved 也删掉
    await cleanupOld({ env, home, dir: to, stateOk: true });
    assert.deepEqual(readdirSync(from).sort(), ['README.txt', 'location.json', 'worktrees']);
    assert.equal(readFileSync(join(from, 'worktrees', 'repo-abc', 'task', 'a.txt'), 'utf8'), 'wt');
    assert.equal(readPointer(home)!.cleanup, undefined);
    // 新位置的东西都在
    assert.equal(files(to)['history/t1.json'], '[1,2,3]');
  });

  it('keeps old timestamps', async () => {
    const { home, from, to } = world();
    const before = statSync(join(from, 'history', 't1.json')).mtimeMs;
    request(home, { from, to });
    await runChange({ env, home });
    assert.equal(Math.round(statSync(join(to, 'history', 't1.json')).mtimeMs), Math.round(before));
  });

  for (const point of ['file', 'marker', 'copied', 'verified', 'committed', 'renamed'] as const) {
    it(`survives a crash at "${point}" and never points at a partial copy`, async () => {
      const { home, from, to } = world();
      request(home, { from, to });
      const hooks: ChangeHooks = point === 'file'
        ? { file: (n) => { if (n === 3) throw crash; } }
        : { after: (p) => { if (p === point) throw crash; } };
      await assert.rejects(runChange({ env, home, hooks }), (e) => e === crash);
      const committed = point === 'committed' || point === 'renamed';
      assert.equal(resolveDataHome({ env, home }).dir, committed ? to : from, 'only a committed location is used');
      if (!committed) assert.ok(existsSync(join(from, 'state.json')), 'the old folder is untouched');
      const r = await runChange({ env, home });
      assert.equal(r.status, 'done');
      assertMoved(home, from, to);
    });
  }

  it('rolls back on a full disk: removes only what it copied, keeps the old folder, records the reason', async () => {
    const { home, from, to } = world();
    mkdirSync(to, { recursive: true });
    writeFileSync(join(to, 'desktop.ini'), 'mine');
    request(home, { from, to });
    const full = Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    const r = await runChange({ env, home, hooks: { file: (n) => { if (n === 2) throw full; } } });
    assert.equal(r.status, 'failed');
    assert.equal(r.status === 'failed' && r.code, 'no-space');
    assert.deepEqual(readdirSync(to), ['desktop.ini'], 'only the pre-existing file is left');
    assert.equal(readFileSync(join(to, 'desktop.ini'), 'utf8'), 'mine');
    const p = readPointer(home)!;
    assert.equal(p.dir, undefined);
    assert.equal(p.change, undefined);
    assert.deepEqual([p.lastError?.code, p.lastError?.to], ['no-space', to]);
    assert.equal(readFileSync(join(from, 'state.json'), 'utf8'), STATE);
    assert.equal(resolveDataHome({ env, home }).dir, from);
  });

  it('removes a target folder it created when the move fails', async () => {
    const { home, from, to } = world();
    request(home, { from, to });
    const r = await runChange({ env, home, hooks: { file: () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); } } });
    assert.equal(r.status === 'failed' && r.code, 'not-writable');
    assert.ok(!existsSync(to));
  });

  it('refuses a target that got files in the meantime and deletes nothing', async () => {
    const { home, from, to } = world();
    mkdirSync(to, { recursive: true });
    writeFileSync(join(to, 'notes.txt'), 'keep me');
    request(home, { from, to });
    const r = await runChange({ env, home });
    assert.equal(r.status === 'failed' && r.code, 'not-empty');
    assert.deepEqual(readdirSync(to), ['notes.txt']);
    assert.equal(readFileSync(join(from, 'state.json'), 'utf8'), STATE);
    assert.equal(readPointer(home)!.dir, undefined);
  });

  it('refuses when another AGA is using the folder', async () => {
    const { home, from, to } = world();
    writeFileSync(join(from, 'running.json'), JSON.stringify({ pid: 1, host: 'some-other-pc', platform: process.platform, at: Date.now() }));
    request(home, { from, to });
    const r = await runChange({ env, home });
    assert.equal(r.status === 'failed' && r.code, 'source-in-use');
    assert.ok(!existsSync(to));
  });

  it('switches to a folder that already has AGA data without touching either folder', async () => {
    const { home, from } = world();
    const other = tempDir('aga-dh-switch-');
    writeFileSync(join(other, 'state.json'), JSON.stringify({ version: 1, settings: {}, tasks: [] }));
    writeFileSync(join(other, 'notes.txt'), 'x');
    const a = files(from);
    const b = files(other);
    request(home, { from, to: other, mode: 'switch' });
    const r = await runChange({ env, home });
    assert.deepEqual(r, { status: 'done', mode: 'switch', dir: other });
    assert.deepEqual(files(from), { ...a, 'location.json': files(from)['location.json'], 'README.txt': files(from)['README.txt'] });
    assert.deepEqual(files(other), b);
    const p = readPointer(home)!;
    assert.deepEqual([p.dir, p.movedFrom, p.cleanup, p.change], [other, undefined, undefined, undefined]);
  });

  it('refuses to switch to a folder whose state.json is not AGA data', async () => {
    const { home, from } = world();
    const other = tempDir('aga-dh-switch-');
    writeFileSync(join(other, 'state.json'), '{"hello":1}');
    request(home, { from, to: other, mode: 'switch' });
    const r = await runChange({ env, home });
    assert.equal(r.status === 'failed' && r.code, 'bad-data');
    assert.equal(readPointer(home)!.dir, undefined);
  });

  it('moves back to the default folder (leftover worktrees there are fine)', async () => {
    const { home, from, to } = world();
    request(home, { from, to });
    await runChange({ env, home });
    await cleanupOld({ env, home, dir: to, stateOk: true });
    // 再搬回默认位置：那里还有 location.json、README.txt 和旧的 worktrees
    request(home, { id: 'back01', from: to, to: from });
    const r = await runChange({ env, home });
    assert.deepEqual(r, { status: 'done', mode: 'move', dir: from });
    const p = readPointer(home)!;
    assert.equal(p.dir, undefined);
    assert.equal(p.movedFrom, to);
    assert.equal(resolveDataHome({ env, home }).dir, from);
    assert.equal(readFileSync(join(from, 'state.json'), 'utf8'), STATE);
    assert.ok(!existsSync(join(from, 'README.txt')), 'no README when the data is in the default folder');
    assert.ok(existsSync(join(from, 'worktrees', 'repo-abc', 'task', 'a.txt')));
    await cleanupOld({ env, home, dir: from, stateOk: true });
    assert.deepEqual(readdirSync(to), ['state.json.moved']);
    await cleanupOld({ env, home, dir: from, stateOk: true });
    assert.ok(!existsSync(to), 'the emptied custom folder is removed');
  });

  it('does nothing under AGA_HOME', async () => {
    const { home, from, to } = world();
    request(home, { from, to });
    assert.deepEqual(await runChange({ env: { AGA_HOME: from }, home }), { status: 'none' });
    assert.ok(!existsSync(to));
  });
});

describe('in-use heartbeat', () => {
  it('counts a fresh heartbeat from another live process or host, not our own or a stale one', () => {
    const dir = tempDir('aga-dh-run-');
    const w = (o: object) => writeFileSync(join(dir, 'running.json'), JSON.stringify({ pid: process.pid, host: hostname(), platform: process.platform, at: Date.now(), ...o }));
    assert.equal(inUse(dir), false, 'no file');
    w({});
    assert.equal(inUse(dir), false, 'ourselves');
    w({ pid: process.ppid });
    assert.equal(inUse(dir), true, 'our parent is alive');
    w({ host: 'elsewhere' });
    assert.equal(inUse(dir), true);
    w({ platform: 'another-os' });
    assert.equal(inUse(dir), true, 'the Windows app and the WSL build sharing a folder');
    w({ host: 'elsewhere', at: Date.now() - 5 * 60_000 });
    assert.equal(inUse(dir), false, 'stale');
  });

  it('writes running.json and removes it on stop', () => {
    const dir = tempDir('aga-dh-beat-');
    const stop = startHeartbeat(dir);
    assert.equal(JSON.parse(readFileSync(join(dir, 'running.json'), 'utf8')).pid, process.pid);
    stop();
    assert.ok(!existsSync(join(dir, 'running.json')));
  });
});
