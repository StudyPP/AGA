// 终端用的伪终端（node-pty）：用到时才加载，加载失败只让终端不可用，不影响本地服务。
import { chmodSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

type NodePty = typeof import('node-pty');

// 桌面版打成 cjs 单文件时 import.meta 是空的：用 __filename
const req = createRequire(typeof __filename !== 'undefined' ? __filename : import.meta.url);

let mod: NodePty | null = null;
let loadError: string | null = null;
let version: string | null = null;
let moduleDir: string | null = null;

/** 打包后的 Windows 版从 app.asar.unpacked 加载（见 electron/main.ts），否则按正常方式找 */
const spec = () => process.env.AGA_NODE_PTY_PATH || 'node-pty';

/** 加载 node-pty；失败时返回 null（原因见 ptyStatus） */
export function loadPty(): NodePty | null {
  if (mod || loadError) return mod;
  try {
    const entry = req.resolve(spec());
    mod = req(entry) as NodePty;
    moduleDir = dirname(dirname(entry));
    try { version = (req(join(moduleDir, 'package.json')) as { version?: string }).version ?? null; } catch { /* 不影响使用 */ }
    fixSpawnHelper(moduleDir);
  } catch (e: any) {
    loadError = String(e?.message ?? e).split('\n')[0].slice(0, 300);
  }
  return mod;
}

/** macOS：更新后 spawn-helper 可能丢了执行权限，没有它开不了终端 */
function fixSpawnHelper(dir: string) {
  if (process.platform !== 'darwin') return;
  const helper = join(dir, 'prebuilds', `darwin-${process.arch}`, 'spawn-helper').replace(/app\.asar(?!\.unpacked)/, 'app.asar.unpacked');
  try { if (existsSync(helper)) chmodSync(helper, 0o755); } catch { /* 只读的安装位置：照常尝试 */ }
}

/** 实际加载的原生模块文件（诊断和冒烟测试用：应该来自 prebuilds，不是本机编译的 build/） */
export function ptyNativePath(): string | null {
  return Object.keys(req.cache).find((k) => /[\\/](?:pty|conpty)\.node$/.test(k)) ?? null;
}

export interface PtyStatus { ok: boolean; error: string | null; version: string | null }

/** 终端后端的状态（诊断信息里的一行） */
export function ptyStatus(): PtyStatus {
  loadPty();
  return { ok: !!mod, error: loadError, version };
}
