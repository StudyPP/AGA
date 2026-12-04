import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isOnWindowsDrive, platform, toAgentPath, toLocalPath } from '../server/platform.ts';

// 路径换算只在 WSL 下有意义；其他平台上这些函数原样返回
describe('path conversion', { skip: platform !== 'wsl' && 'only meaningful under WSL' }, () => {
  it('turns Windows paths into /mnt paths', () => {
    assert.equal(toLocalPath('C:\\Users\\me\\code\\app'), '/mnt/c/Users/me/code/app');
    assert.equal(toLocalPath('D:/work/app/'), '/mnt/d/work/app');
    assert.equal(toLocalPath('"C:\\with space\\app"'), '/mnt/c/with space/app', 'surrounding quotes are removed');
  });

  it('turns Windows paths into WSL files back into Linux paths', () => {
    assert.equal(toLocalPath('\\\\wsl.localhost\\Ubuntu\\home\\me\\app'), '/home/me/app');
    assert.equal(toLocalPath('\\\\wsl$\\Ubuntu\\tmp\\x\\'), '/tmp/x');
    assert.equal(toLocalPath('\\\\wsl.localhost\\Ubuntu'), '/');
  });

  it('round-trips a folder inside WSL', () => {
    assert.equal(toLocalPath(toAgentPath('/tmp')), '/tmp');
  });

  it('leaves Linux paths alone', () => {
    assert.equal(toLocalPath('/home/me/app'), '/home/me/app');
  });

  it('turns /mnt paths back into Windows paths', () => {
    assert.equal(toAgentPath('/mnt/c/Users/me/app'), 'C:\\Users\\me\\app');
    assert.equal(toAgentPath('/mnt/d'), 'D:\\');
  });

  it('round-trips', () => {
    const p = 'C:\\Users\\me\\AppData\\Local\\Temp\\demo';
    assert.equal(toAgentPath(toLocalPath(p)), p);
  });

  it('knows which folders are on a Windows drive', () => {
    assert.equal(isOnWindowsDrive('/mnt/c/Users/me'), true);
    assert.equal(isOnWindowsDrive('/home/me/app'), false);
    assert.equal(isOnWindowsDrive('/mnt/cdrom-like'), false);
  });
});
