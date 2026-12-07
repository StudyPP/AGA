import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loadPty, ptyNativePath, ptyStatus } from '../server/pty.ts';
import { waitFor } from './helpers.ts';

// 真的 node-pty（预编译的 linux-x64 / darwin）。加载不了时跳过并说明原因
const pty = process.platform === 'win32' ? null : loadPty();
const skip = !pty ? `node-pty unavailable: ${ptyStatus().error ?? process.platform}` : false;

describe('node-pty smoke test', { skip }, () => {
  it('loads the prebuilt binary, not a local build', () => {
    const st = ptyStatus();
    assert.equal(st.ok, true);
    assert.match(st.version ?? '', /^\d+\.\d+\.\d+/);
    const native = ptyNativePath() ?? '';
    assert.match(native, new RegExp(`prebuilds[\\\\/]${process.platform}-${process.arch}[\\\\/]pty\\.node$`));
    assert.doesNotMatch(native, /build[\\/]Release/);
  });

  it('runs a shell, takes input, resizes and exits', async () => {
    const p = pty!.spawn('/bin/sh', ['-c', 'printf ready; read x; printf "got:%s" "$x"; read y'], {
      name: 'xterm-256color', cols: 80, rows: 24, cwd: process.cwd(), env: { PATH: process.env.PATH ?? '/usr/bin:/bin' }, encoding: null,
    } as any);
    let out = '';
    p.onData((d: string | Buffer) => { out += typeof d === 'string' ? d : d.toString('utf8'); });
    let exit: { exitCode: number; signal?: number } | null = null;
    p.onExit((e) => { exit = e; });
    await waitFor(() => out.includes('ready'));
    p.write('hi\r');
    await waitFor(() => out.includes('got:hi'));
    p.resize(100, 30);
    assert.equal(p.cols, 100);
    p.kill('SIGHUP');
    await waitFor(() => exit !== null);
  });
});
