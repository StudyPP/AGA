import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { tempDir } from './helpers.ts';

// 数据目录在 store 模块加载时确定，所以要先设好环境变量再导入
const home = tempDir('aga-home-');
process.env.AGA_HOME = home;
const { save, flush } = await import('../server/store.ts');
const { sumUsage } = await import('../server/orchestrator.ts');

const FILE = join(home, 'state.json');
const read = () => (existsSync(FILE) ? JSON.parse(readFileSync(FILE, 'utf8')).n : null);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('saving state.json', () => {
  it('writes at least every 2 seconds while changes keep coming, and the last change after they stop', async () => {
    let n = 0;
    const start = Date.now();
    let firstWrite: number | null = null;
    // 每 100ms 改一次，持续 2.6 秒：只靠 400ms 去抖的话一次都不会写
    while (Date.now() - start < 2600) {
      save({ n: ++n } as any);
      if (firstWrite == null && read() != null) firstWrite = Date.now() - start;
      await sleep(100);
    }
    assert.ok(firstWrite != null && firstWrite <= 2400, `wrote while changes kept coming (first write at ${firstWrite}ms)`);
    await sleep(500);
    assert.equal(read(), n, 'the last change is written once they stop');
  });

  it('flush writes a pending change right away', () => {
    save({ n: 'flushed' } as any);
    flush();
    assert.equal(read(), 'flushed');
  });
});

describe('a failed save', () => {
  it('does not throw from the timer and retries until it can write', async () => {
    // state.json 变成一个非空目录：改名会失败
    rmSync(FILE, { force: true });
    mkdirSync(join(FILE, 'x'), { recursive: true });
    const errors: unknown[] = [];
    const orig = console.error;
    console.error = (...a: unknown[]) => { errors.push(a); };
    try {
      save({ n: 'retried' } as any);
      await sleep(600);
      assert.ok(errors.length >= 1, 'the failure is logged');
      rmSync(FILE, { recursive: true, force: true });
      await sleep(1200);
      assert.equal(read(), 'retried', 'the retry writes it once the file is writable again');
    } finally {
      console.error = orig;
      rmSync(join(home, 'state.json.tmp'), { force: true });
    }
  });
});

describe('subagent usage', () => {
  it('adds the main and subagent usage for the account totals', () => {
    assert.equal(sumUsage(undefined, undefined), undefined);
    assert.deepEqual(sumUsage({ inputTokens: 1 }, undefined), { inputTokens: 1 });
    assert.deepEqual(sumUsage(undefined, { outputTokens: 2 }), { outputTokens: 2 });
    assert.deepEqual(sumUsage({ inputTokens: 1, outputTokens: 2, cachedTokens: 3 }, { inputTokens: 10, outputTokens: 20, cachedTokens: 30 }),
      { inputTokens: 11, outputTokens: 22, cachedTokens: 33 });
    assert.deepEqual(sumUsage({ inputTokens: 1, costUsd: 0.5 }, { inputTokens: 2 }), { inputTokens: 3, outputTokens: 0, cachedTokens: 0, costUsd: 0.5 });
  });
});
