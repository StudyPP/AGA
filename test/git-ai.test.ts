import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { AgentId } from '../shared/types.ts';
import type { RunHandle, RunOptions } from '../server/engines.ts';
import { AI_PATCH_BUDGET, SECRET_FILE_RE, buildCommitPrompt, cleanCommitMessage, fairShare, splitPatch, type CommitPromptInput } from '../shared/gitPrompt.ts';
import { makeRepo, tempDir } from './helpers.ts';

// 不碰用户自己的 git 配置
const home = tempDir('aga-git-home-');
process.env.HOME = home;
process.env.XDG_CONFIG_HOME = join(home, '.config');
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.AGA_HOME = tempDir('aga-home-');
const { Orchestrator } = await import('../server/orchestrator.ts');

const fileDiff = (path: string, lines: number, fill = 'x') =>
  `diff --git a/${path} b/${path}\nindex 1..2 100644\n--- a/${path}\n+++ b/${path}\n@@ -0,0 +1,${lines} @@\n${Array.from({ length: lines }, (_, i) => `+${fill} ${i}`).join('\n')}\n`;

const base = (o: Partial<CommitPromptInput> = {}): CommitPromptInput => ({ branch: 'main', files: [], patch: '', subjects: [], uiLang: 'en', ...o });

describe('buildCommitPrompt', () => {
  it('shares the budget fairly so one huge file does not crowd out the others', () => {
    const big = fileDiff('big.txt', 60000);
    const small = fileDiff('small.txt', 3, 'tiny');
    const mid = fileDiff('mid.txt', 400, 'mid');
    assert.ok(big.length > 500000);
    const p = buildCommitPrompt(base({
      files: [{ code: 'M', path: 'big.txt' }, { code: 'M', path: 'small.txt' }, { code: 'M', path: 'mid.txt' }],
      patch: big + small + mid,
    }));
    assert.ok(p.includes(small), 'the small file is complete');
    assert.ok(p.includes(mid.trimEnd()), 'the medium file is complete');
    assert.match(p, /\[… truncated\]/);
    const bigPart = p.slice(p.indexOf('diff --git a/big.txt'), p.indexOf('diff --git a/small.txt'));
    assert.ok(bigPart.length <= AI_PATCH_BUDGET, 'the big file stays inside the budget');
    // 截在整行上
    for (const line of bigPart.split('\n').filter((l) => l.startsWith('+x'))) assert.match(line, /^\+x \d+$/);
  });

  it('splits the budget evenly and hands leftovers to bigger files', () => {
    assert.deepEqual(fairShare([10, 1000, 1000], 610), [10, 300, 300]);
    assert.deepEqual(fairShare([10, 20], 100), [10, 20]);
    assert.equal(splitPatch(fileDiff('a', 1) + fileDiff('b c', 2)).length, 2);
  });

  it('lists secret files by name only', () => {
    const p = buildCommitPrompt(base({
      files: [{ code: 'A', path: '.env' }, { code: 'A', path: 'certs/server.pem' }, { code: 'M', path: 'app.js' }],
      patch: fileDiff('.env', 1, 'API_KEY=sk-live-123') + fileDiff('certs/server.pem', 1, 'BEGIN PRIVATE KEY') + fileDiff('app.js', 1, 'code'),
    }));
    assert.ok(!p.includes('sk-live-123'));
    assert.ok(!p.includes('BEGIN PRIVATE KEY'));
    assert.match(p, /\+code 0/);
    assert.match(p, /withheld[^\n]*\.env[^\n]*certs\/server\.pem/);
  });

  it('treats common credential files as secret', () => {
    const secret = ['.env', '.env.local', '.envrc', 'deploy/.git-credentials', '.aws/credentials', 'home/.aws/credentials', '.pypirc', '.pgpass', '.htpasswd',
      'credentials.json', 'config/credential.json', 'secrets.yml', 'secret.yaml', 'secrets.json', 'secrets.toml', 'prod.tfvars', 'prod.tfvars.json',
      'terraform.tfstate', 'terraform.tfstate.backup', 'release.jks', 'app.keystore', 'vault.kdbx', 'key.asc', 'notes.gpg', 'id_dsa', 'id_rsa.pub',
      'server.pem', 'tls.key', 'cert.p12', 'cert.pfx', 'id_rsa', 'id_ed25519', 'id_ecdsa', '.npmrc', '.netrc'];
    for (const f of secret) assert.ok(SECRET_FILE_RE.test(f), f);
    for (const f of ['app.js', 'envrc.md', 'aws/credentials.md', 'docs/secrets.md', 'keys.ts', 'credentials.ts']) assert.ok(!SECRET_FILE_RE.test(f), f);
    const p = buildCommitPrompt(base({ files: [{ code: 'A', path: '.envrc' }], patch: fileDiff('.envrc', 1, 'export TOKEN=tok-123') }));
    assert.ok(!p.includes('tok-123'));
  });

  it('sends only the file list when the patch is over 1 MB', () => {
    const p = buildCommitPrompt(base({ files: [{ code: 'M', path: 'huge.bin' }], patch: '', patchTooLarge: true }));
    assert.match(p, /M\thuge\.bin/);
    assert.match(p, /too large/);
    assert.ok(!p.includes('Staged diff:'));
    const q = buildCommitPrompt(base({ files: [{ code: 'M', path: 'huge.txt' }], patch: fileDiff('huge.txt', 120000) }));
    assert.ok(!q.includes('+x 1\n'), 'an oversized patch is not sent at all');
  });

  it('includes recent subjects, the user instructions and the language rule', () => {
    const p = buildCommitPrompt(base({ subjects: ['Fix login', 'Add tests'], instructions: 'Use Conventional Commits' }));
    assert.match(p, /- Fix login\n- Add tests/);
    assert.match(p, /Additional instructions from the user:\nUse Conventional Commits$/);
    assert.ok(!/Write the message in/.test(p), 'English history: no language rule');
    const zh = buildCommitPrompt(base({ subjects: ['修复登录', '补测试', 'Add x'], uiLang: 'zh' }));
    assert.match(zh, /Write the message in Chinese/);
    assert.match(p, /no Co-authored-by/);
  });
});

describe('cleanCommitMessage', () => {
  it('removes fences, quotes, trailers and the trailing period', () => {
    assert.equal(cleanCommitMessage('```\nFix the refund cache.\n\nNull keys were cached.\n\nCo-authored-by: Bot <b@x>\nSigned-off-by: Bot <b@x>\n🤖 Generated with Some Tool\n```'),
      'Fix the refund cache\n\nNull keys were cached.');
    assert.equal(cleanCommitMessage('"Add retry to uploads."'), 'Add retry to uploads');
    assert.equal(cleanCommitMessage('Commit message: Tidy imports'), 'Tidy imports');
  });

  it('cuts a long subject at a word boundary', () => {
    const out = cleanCommitMessage(`${'Refactor the payment reconciliation pipeline so that '.repeat(3)}it works`)!;
    assert.ok(out.length <= 72);
    assert.ok(!out.endsWith(' '));
    assert.match(out, /^Refactor the payment/);
    assert.ok(/\b(that|so|the|payment|reconciliation|pipeline|Refactor)$/.test(out), out);
  });

  it('returns null when nothing is left', () => {
    assert.equal(cleanCommitMessage(''), null);
    assert.equal(cleanCommitMessage('```\n```'), null);
    assert.equal(cleanCommitMessage('Co-authored-by: x <y@z>'), null);
  });
});

describe('Orchestrator.commitMessage', () => {
  function setup(text: string) {
    const calls: { agent: AgentId; prompt: string; o: RunOptions; files: string[] }[] = [];
    const run = (agent: AgentId, prompt: string, o: RunOptions): RunHandle => {
      calls.push({ agent, prompt, o, files: existsSync(o.cwd) ? readdirSync(o.cwd) : ['<missing>'] });
      return { done: Promise.resolve({ ok: true, text, session: 's' }), stop: () => {} };
    };
    const orch = new Orchestrator({ run, locate: (a) => `/fake/${a}` });
    return { orch, calls };
  }
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd, encoding: 'utf8' });

  it('refuses while the setting is off', async () => {
    const { orch, calls } = setup('x');
    const t = await orch.createTask(makeRepo());
    await assert.rejects(orch.commitMessage(t.id), /ai-off/);
    assert.equal(calls.length, 0);
  });

  it('drafts from the staged diff only, read-only, in an empty folder, and never commits', async () => {
    const { orch, calls } = setup('```\nUpdate refund handling.\n\nCo-authored-by: x <y@z>\n```');
    orch.updateSettings({ gitAiCommit: true, gitAiAgent: 'cx', gitAiInstructions: 'Keep it short' } as any);
    const repo = makeRepo({ 'refund.js': 'old\n', 'other.js': 'o\n' });
    writeFileSync(join(repo, 'refund.js'), 'STAGED_CONTENT\n');
    git(repo, 'add', 'refund.js');
    writeFileSync(join(repo, 'other.js'), 'UNSTAGED_CONTENT\n');
    writeFileSync(join(repo, 'new.js'), 'UNTRACKED_CONTENT\n');
    const head = git(repo, 'rev-parse', 'HEAD').trim();
    const t = await orch.createTask(repo);
    const r = await orch.commitMessage(t.id);
    assert.deepEqual(r, { message: 'Update refund handling' });
    assert.equal(calls.length, 1);
    const c = calls[0];
    assert.equal(c.agent, 'cx', 'the chosen agent');
    assert.equal(c.o.write, false);
    assert.match(c.prompt, /STAGED_CONTENT/);
    assert.ok(!c.prompt.includes('UNSTAGED_CONTENT') && !c.prompt.includes('UNTRACKED_CONTENT'));
    assert.match(c.prompt, /Keep it short/);
    assert.notEqual(c.o.cwd, repo);
    assert.deepEqual(c.files, [], 'the agent runs in an empty folder');
    assert.ok(!existsSync(c.o.cwd), 'the folder is removed afterwards');
    assert.equal(git(repo, 'rev-parse', 'HEAD').trim(), head, 'nothing is committed');
    assert.match(git(repo, 'diff', '--cached', '--name-only'), /refund\.js/, 'the stage is untouched');
  });

  it('says when nothing is staged or the answer is empty', async () => {
    const { orch } = setup('```\n```');
    orch.updateSettings({ gitAiCommit: true } as any);
    const repo = makeRepo();
    const t = await orch.createTask(repo);
    await assert.rejects(orch.commitMessage(t.id), /nothing-staged/);
    writeFileSync(join(repo, 'refund.js'), 'x\n');
    git(repo, 'add', '-A');
    await assert.rejects(orch.commitMessage(t.id), /ai-empty/);
  });

  it('validates the settings', () => {
    const { orch } = setup('x');
    orch.updateSettings({ gitAiCommit: 'yes', gitAiAgent: 'nope', gitAiInstructions: 'a\u0001b' } as any);
    let s = orch.currentSettings();
    assert.equal(s.gitAiCommit, undefined);
    assert.equal(s.gitAiAgent, undefined);
    assert.equal(s.gitAiInstructions, undefined);
    orch.updateSettings({ gitAiCommit: true, gitAiAgent: 'cc', gitAiInstructions: 'Line 1\n\tLine 2' } as any);
    s = orch.currentSettings();
    assert.deepEqual([s.gitAiCommit, s.gitAiAgent, s.gitAiInstructions], [true, 'cc', 'Line 1\n\tLine 2']);
    orch.updateSettings({ gitAiInstructions: 'x'.repeat(2001) } as any);
    assert.equal(orch.currentSettings().gitAiInstructions, 'Line 1\n\tLine 2', 'too long is ignored');
    orch.updateSettings({ gitAiAgent: '', gitAiInstructions: '  ' } as any);
    s = orch.currentSettings();
    assert.equal(s.gitAiAgent, undefined);
    assert.equal(s.gitAiInstructions, undefined);
  });
});
