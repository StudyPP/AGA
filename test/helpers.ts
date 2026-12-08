import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// 开发者自己设了录制目录（AGA_ENGINE_TEE）时，测试里的假引擎输出不能写进去
delete process.env.AGA_ENGINE_TEE;

export function tempDir(prefix = 'aga-test-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=aga-test', '-c', 'user.email=aga-test@example.invalid', ...args], { cwd, encoding: 'utf8' });

/** 新建一个带一次提交的 git 仓库 */
export function makeRepo(files: Record<string, string> = { 'refund.js': 'const refunds = [];\n' }): string {
  const dir = tempDir('aga-repo-');
  git(dir, 'init', '-q');
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'init');
  return dir;
}

/** 等到条件成立；超时则抛错 */
export async function waitFor(cond: () => boolean, ms = 5000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}
