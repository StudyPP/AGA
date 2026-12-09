// 测试保险：没设 AGA_HOME 时，store 在 node --test 里改用临时文件夹，不碰真的 ~/.aga
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { describe, it } from 'node:test';

describe('store under the test runner', () => {
  it('uses a fresh temp folder when AGA_HOME is not set', async () => {
    delete process.env.AGA_HOME;
    const { dataDir } = await import('../server/store.ts');
    assert.ok(dataDir.startsWith(tmpdir()), dataDir);
    assert.match(dataDir, /aga-test-home-/);
    assert.equal(process.env.AGA_HOME, dataDir);
  });
});
