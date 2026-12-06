import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { describeStep, describeSteps, unwrapShell } from '../shared/steps.ts';

const brief = (name: string, detail: string, roots: string[] = []) => {
  const v = describeStep({ name, detail }, roots);
  return v ? `${v.kind} ${v.target}` : null;
};

describe('tool step labels', () => {
  it('unwraps PowerShell, cmd and bash wrappers and un-doubles Windows backslashes', () => {
    const ps = String.raw`"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -Command 'Get-ChildItem -Force | Select-Object Mode,Name
Get-Content -LiteralPath AGENTS.md
Tes…`;
    assert.equal(unwrapShell(ps), 'Get-ChildItem -Force | Select-Object Mode,Name\nGet-Content -LiteralPath AGENTS.md\nTes…');
    assert.equal(unwrapShell(String.raw`"C:\Program Files\PowerShell\7\pwsh.exe" -NoProfile -ExecutionPolicy Bypass -Command "npm test"`), 'npm test');
    assert.equal(unwrapShell(`pwsh -c 'it''s ok'`), "it's ok");
    assert.equal(unwrapShell('cmd.exe /d /c dir /b'), 'dir /b');
    assert.equal(unwrapShell(`/bin/bash -lc "sed -n '1,200p' server/app.ts"`), "sed -n '1,200p' server/app.ts");
    assert.equal(unwrapShell('["bash","-lc","ls -la web/src"]'), 'ls -la web/src');
    assert.equal(unwrapShell('npm run build'), 'npm run build');
    assert.equal(unwrapShell(String.raw`rg -n "a\\(b" src`), String.raw`rg -n "a\\(b" src`, 'regex backslashes stay');
  });

  it('names commands by what they do', () => {
    assert.equal(brief('shell', String.raw`"C:\\WINDOWS\\powershell.exe" -Command 'Get-Content -LiteralPath C:\\p\\src\\a.ts -TotalCount 80'`, ['C:\\p']), 'read src\\a.ts');
    assert.equal(brief('shell', `bash -lc "sed -n '1,120p' /home/u/p/web/src/App.tsx"`, ['/home/u/p']), 'read web/src/App.tsx');
    assert.equal(brief('shell', `bash -lc 'rg -n "useT" web/src'`), 'search rg -n "useT" web/src');
    assert.equal(brief('shell', `bash -lc 'ls -la web'`), 'list web');
    assert.equal(brief('shell', 'cmd /c dir /b'), 'list .');
    assert.equal(brief('shell', `bash -lc 'cd web && npm test'`), 'run cd web && npm test');
    assert.equal(brief('shell', `powershell.exe -Command 'Get-ChildItem\nGet-Content x.md'`), 'run Get-ChildItem; Get-Content x.md');
    assert.equal(brief('shell', 'powershell.exe -NoProfile -Command "Get-ChildItem -Path src"'), 'list src');
  });

  it('does not show writes as reads', () => {
    assert.equal(brief('shell', `bash -lc "sed -i 's/a/b/' x.ts"`), "run sed -i 's/a/b/' x.ts");
    assert.equal(brief('shell', `bash -lc "sed -Ei.bak 's/a/b/' x.ts"`), "run sed -Ei.bak 's/a/b/' x.ts");
    assert.equal(brief('shell', `bash -lc "perl -pi -e 's/a/b/' x.ts"`), "run perl -pi -e 's/a/b/' x.ts");
    assert.equal(brief('shell', 'cat a.txt > b.txt'), 'run cat a.txt > b.txt');
    assert.equal(brief('shell', 'cat a.txt >> b.txt'), 'run cat a.txt >> b.txt');
    assert.equal(brief('shell', 'cat a.txt 2>/dev/null'), 'read a.txt', 'stderr redirection is still a read');
    assert.equal(brief('shell', `grep -n "a > b" x.ts`), 'search grep -n "a > b" x.ts', 'quoted > is not a redirection');
  });

  it('cuts a truncated JSON command with a single ellipsis', () => {
    assert.equal(unwrapShell('["bash","-lc","cat src/a/trunc…'), 'cat src/a/trunc…');
  });

  it('maps Claude Code, Codex and Antigravity tools and drops noise', () => {
    const roots = ['/home/u/p'];
    assert.equal(brief('Read', '/home/u/p/shared/types.ts', roots), 'read shared/types.ts');
    assert.equal(brief('Edit', '/home/u/p/a.ts', roots), 'edit a.ts');
    assert.equal(brief('Write', '/tmp/x.md', roots), 'write /tmp/x.md');
    assert.equal(brief('Grep', 'TODO'), 'search TODO');
    assert.equal(brief('Bash', 'npm test'), 'run npm test');
    assert.equal(brief('WebSearch', '{"query":"node test runner"}'), 'web node test runner');
    assert.equal(brief('WebFetch', 'https://example.com'), 'fetch https://example.com');
    assert.equal(brief('mcp__github__create_issue', '{"title":"x"}'), 'tool github · create_issue');
    assert.equal(brief('TodoWrite', '{"todos":[{"content":"a"'), null);
    assert.equal(brief('edit', '/home/u/p/a.ts, /home/u/p/b.ts', roots), 'edit a.ts, b.ts');
    assert.equal(brief('web_search', 'vite config'), 'web vite config');
    assert.equal(brief('run_command', 'npm run lint'), 'run npm run lint');
    assert.equal(brief('view_file', String.raw`C:\\p\\README.md`, ['C:\\p']), 'read README.md');
    assert.equal(brief('grep_search', 'flowSentence'), 'search flowSentence');
    assert.equal(brief('shell', ''), null);
  });

  it('merges repeats of the same step', () => {
    const list = describeSteps([
      { name: 'Read', detail: '/p/a.ts' }, { name: 'Read', detail: '/p/a.ts' }, { name: 'TodoWrite', detail: '{}' }, { name: 'Read', detail: '/p/b.ts' },
    ], ['/p']);
    assert.deepEqual(list.map((s) => [s.kind, s.target, s.n]), [['read', 'a.ts', 2], ['read', 'b.ts', 1]]);
  });
});
