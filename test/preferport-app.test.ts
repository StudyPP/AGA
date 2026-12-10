// 桌面应用尽量每次用同一个端口（localStorage 按端口分开存）：空着就用上次的，被占了退回随机端口
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { after, describe, it } from 'node:test';
import { tempDir } from './helpers.ts';

process.env.AGA_HOME = tempDir('aga-preferport-');
const { startServer } = await import('../server/app.ts');

const freePort = () => new Promise<number>((resolve) => {
  const s = createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as any).port; s.close(() => resolve(p)); });
});

describe('preferPort', () => {
  const blocker = createServer();
  let handle: Awaited<ReturnType<typeof startServer>> | null = null;
  after(() => { handle?.close(); blocker.close(); });

  it('falls back to a random port when the preferred one is taken', async () => {
    const taken = await freePort();
    await new Promise<void>((r) => blocker.listen(taken, '127.0.0.1', () => r()));
    handle = await startServer({ port: 0, preferPort: taken, webDir: tempDir('aga-web-') });
    const port = Number(new URL(handle.url).port);
    assert.ok(port > 0);
    assert.notEqual(port, taken);
  });
});
