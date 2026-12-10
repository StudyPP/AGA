// 上次的端口空着：就用它
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { after, it } from 'node:test';
import { tempDir } from './helpers.ts';

process.env.AGA_HOME = tempDir('aga-preferport-free-');
const { startServer } = await import('../server/app.ts');

let handle: Awaited<ReturnType<typeof startServer>> | null = null;
after(() => handle?.close());

it('uses the preferred port when it is free', async () => {
  const want = await new Promise<number>((resolve) => {
    const s = createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as any).port; s.close(() => resolve(p)); });
  });
  handle = await startServer({ port: 0, preferPort: want, webDir: tempDir('aga-web-') });
  assert.equal(Number(new URL(handle.url).port), want);
});
