import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseSshUri, q, sshErrorCode, sshUri } from '../server/ssh.ts';
import { previewFromData, textToSave } from '../server/files.ts';

describe('ssh project paths', () => {
  it('parses ssh://host/path, with users, ports and config aliases', () => {
    assert.deepEqual(parseSshUri('ssh://me@server/home/me/app'), { kind: 'ssh', host: 'me@server', path: '/home/me/app' });
    assert.deepEqual(parseSshUri('ssh://me@server:2222/srv/x/'), { kind: 'ssh', host: 'me@server:2222', path: '/srv/x' });
    assert.deepEqual(parseSshUri('SSH://gpu-box'), { kind: 'ssh', host: 'gpu-box', path: '/' });
    assert.deepEqual(parseSshUri('ssh://box/with space/app'), { kind: 'ssh', host: 'box', path: '/with space/app' });
  });

  it('leaves local and WSL paths alone', () => {
    assert.equal(parseSshUri('/home/me/app'), null);
    assert.equal(parseSshUri('C:\\Users\\me'), null);
    assert.equal(parseSshUri('\\\\wsl.localhost\\Ubuntu\\home'), null);
    assert.equal(parseSshUri('ssh:/missing-slash'), null);
  });

  it('builds canonical ssh:// paths', () => {
    assert.equal(sshUri('me@server', '/home/me/app/'), 'ssh://me@server/home/me/app');
    assert.equal(sshUri('box', '/'), 'ssh://box/');
    assert.equal(sshUri('box', 'rel'), 'ssh://box/rel');
  });

  it('quotes shell arguments safely', () => {
    assert.equal(q("it's"), `'it'\\''s'`);
    assert.equal(q('$HOME "x"'), `'$HOME "x"'`);
  });

  it('tells sign-in, host-key and connection failures apart', () => {
    assert.equal(sshErrorCode('me@box: Permission denied (publickey).'), 'ssh-auth');
    assert.equal(sshErrorCode('Host key verification failed.'), 'ssh-hostkey');
    assert.equal(sshErrorCode('@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@'), 'ssh-hostkey');
    assert.equal(sshErrorCode('ssh: connect to host box port 22: Connection timed out'), 'ssh-connect');
    assert.equal(sshErrorCode('ssh: Could not resolve hostname nowhere: Name or service not known'), 'ssh-connect');
  });
});

describe('previews and saves from remote bytes', () => {
  it('classifies files the same way as local ones', () => {
    assert.equal(previewFromData('a.txt', 5, 1, Buffer.from('hello')).content, 'hello');
    assert.equal(previewFromData('a.bin', 3, 1, Buffer.from([1, 0, 2])).kind, 'binary');
    assert.equal(previewFromData('a.png', 4, 1, Buffer.from([1, 2, 3, 4])).kind, 'image');
    assert.equal(previewFromData('a.pdf', 4, 1).kind, 'pdf');
    assert.equal(previewFromData('big.txt', 5 * 1024 * 1024, 1).kind, 'too-large');
  });

  it('keeps CRLF and refuses stale or non-text saves', () => {
    assert.equal(textToSave('a.txt', 6, 10, Buffer.from('a\r\nb\r\n'), 'x\ny\n', 10), 'x\r\ny\r\n');
    assert.throws(() => textToSave('a.txt', 6, 11, Buffer.from('a\nb\n'), 'x', 10), /changed-on-disk/);
    assert.throws(() => textToSave('a.png', 4, 1, Buffer.from('abcd'), 'x'), /not-editable/);
  });
});
