import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  AGENTS_TEMPLATE, MAX_INSTRUCTIONS, createAgentsFile, projectHasInstructions, projectInstructionsName, readInstructions, writeInstructions,
} from '../server/projfs.ts';
import { tempDir } from './helpers.ts';

describe('project instructions', () => {
  it('sees AGENTS.md or CLAUDE.md', async () => {
    const a = tempDir();
    assert.equal(await projectHasInstructions(a), false);
    writeFileSync(join(a, 'CLAUDE.md'), '# rules\n');
    assert.equal(await projectHasInstructions(a), true);
    const b = tempDir();
    writeFileSync(join(b, 'AGENTS.md'), '# rules\n');
    assert.equal(await projectHasInstructions(b), true);
  });

  it('creates AGENTS.md from the template once and never overwrites', async () => {
    const dir = tempDir();
    assert.equal(await createAgentsFile(dir), 'AGENTS.md');
    assert.equal(readFileSync(join(dir, 'AGENTS.md'), 'utf8'), AGENTS_TEMPLATE);
    assert.equal(await projectHasInstructions(dir), true);
    await assert.rejects(createAgentsFile(dir), /instructions-exist/);
    const other = tempDir();
    writeFileSync(join(other, 'CLAUDE.md'), 'mine\n');
    await assert.rejects(createAgentsFile(other), /instructions-exist/);
  });

  it('maps an existing AGENTS.md the check missed (dangling link) to instructions-exist', { skip: process.platform === 'win32' }, async () => {
    const dir = tempDir();
    symlinkSync(join(dir, 'nowhere.md'), join(dir, 'AGENTS.md'));
    assert.equal(await projectHasInstructions(dir), false);
    await assert.rejects(createAgentsFile(dir), /^Error: instructions-exist$/);
  });

  it('refuses a folder that does not exist', async () => {
    await assert.rejects(createAgentsFile(join(tempDir(), 'gone')), /folder-not-found/);
  });
});

describe('editing project instructions', () => {
  it('names the file that exists, AGENTS.md first', async () => {
    const dir = tempDir();
    assert.equal(await projectInstructionsName(dir), null);
    writeFileSync(join(dir, 'CLAUDE.md'), 'c\n');
    assert.equal(await projectInstructionsName(dir), 'CLAUDE.md');
    writeFileSync(join(dir, 'AGENTS.md'), 'a\n');
    assert.equal(await projectInstructionsName(dir), 'AGENTS.md');
  });

  it('reads the existing file, or a named one', async () => {
    const dir = tempDir();
    await assert.rejects(readInstructions(dir), /not-found/);
    writeFileSync(join(dir, 'CLAUDE.md'), '# mine\n');
    const r = await readInstructions(dir);
    assert.equal(r.name, 'CLAUDE.md');
    assert.equal(r.content, '# mine\n');
    assert.equal(r.mtime, Math.round(statSync(join(dir, 'CLAUDE.md')).mtimeMs));
    await assert.rejects(readInstructions(dir, 'AGENTS.md'), /not-found/);
  });

  it('saves, guards against changes on disk and keeps CRLF', async () => {
    const dir = tempDir();
    await createAgentsFile(dir);
    const { mtime } = await readInstructions(dir);
    const w = await writeInstructions(dir, 'AGENTS.md', '# new\nline\n', mtime);
    assert.equal(readFileSync(join(dir, 'AGENTS.md'), 'utf8'), '# new\nline\n');
    assert.equal(w.name, 'AGENTS.md');
    await assert.rejects(writeInstructions(dir, 'AGENTS.md', 'x', w.mtime - 5000), /changed-on-disk/);
    writeFileSync(join(dir, 'CLAUDE.md'), 'a\r\nb\r\n');
    await writeInstructions(dir, 'CLAUDE.md', 'c\nd\n');
    assert.equal(readFileSync(join(dir, 'CLAUDE.md'), 'utf8'), 'c\r\nd\r\n');
  });

  it('creates the file when missing', async () => {
    const dir = tempDir();
    await writeInstructions(dir, 'CLAUDE.md', 'hi\n');
    assert.equal(readFileSync(join(dir, 'CLAUDE.md'), 'utf8'), 'hi\n');
  });

  it('only writes AGENTS.md or CLAUDE.md in the project root', async () => {
    const dir = tempDir();
    for (const bad of ['README.md', '../AGENTS.md', 'sub/AGENTS.md', '/etc/AGENTS.md', '']) {
      await assert.rejects(writeInstructions(dir, bad, 'x'), /bad-name/);
      await assert.rejects(readInstructions(dir, bad || 'x'), /bad-name/);
    }
    await assert.rejects(writeInstructions(join(dir, 'gone'), 'AGENTS.md', 'x'), /folder-not-found/);
    mkdirSync(join(dir, 'AGENTS.md'));
    await assert.rejects(writeInstructions(dir, 'AGENTS.md', 'x'), /is-directory/);
  });

  it('refuses files over the size limit', async () => {
    const dir = tempDir();
    await assert.rejects(writeInstructions(dir, 'AGENTS.md', 'x'.repeat(MAX_INSTRUCTIONS + 1)), /instructions-too-large/);
    writeFileSync(join(dir, 'AGENTS.md'), 'x'.repeat(MAX_INSTRUCTIONS + 1));
    await assert.rejects(readInstructions(dir), /instructions-too-large/);
  });

  it('does not follow links out of the project', { skip: process.platform === 'win32' }, async () => {
    const dir = tempDir();
    const outside = join(tempDir(), 'secret.md');
    writeFileSync(outside, 'secret\n');
    symlinkSync(outside, join(dir, 'AGENTS.md'));
    await assert.rejects(readInstructions(dir), /outside-project/);
    await assert.rejects(writeInstructions(dir, 'AGENTS.md', 'x'), /outside-project/);
    assert.equal(readFileSync(outside, 'utf8'), 'secret\n');
    // 断开的链接：不新建到链接指向的地方
    const dir2 = tempDir();
    const target = join(tempDir(), 'nowhere.md');
    symlinkSync(target, join(dir2, 'CLAUDE.md'));
    await assert.rejects(writeInstructions(dir2, 'CLAUDE.md', 'x'), /outside-project/);
  });
});
