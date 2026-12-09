import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, it } from 'node:test';
import type { EngineEvent } from '../server/engines.ts';
import { tempDir } from './helpers.ts';

process.env.AGA_HOME = tempDir('aga-acpcat-home-');
const { runEngine, acpModeOf } = await import('../server/engines.ts');
const { entryOf, CATALOG, USER_AGENT_ID_RE } = await import('../shared/agents.ts');
const { modelCatalog, forgetModels } = await import('../server/models.ts');

const FIX = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url));

/** 假的命令行（gemini 等）：--help 打印 FAKE_HELP；ACP 参数时说 ACP，否则纯文本 */
function fakeCli(name: string, cfg: object, help: string) {
  const dir = tempDir('acp-cli-');
  const p = join(dir, `${name}.mjs`);
  writeFileSync(p, `#!${process.execPath}\nawait import(${JSON.stringify(FIX)});\n`);
  chmodSync(p, 0o755);
  const log = join(dir, 'log.jsonl');
  process.env.FAKE_ACP = JSON.stringify(cfg);
  process.env.FAKE_ACP_LOG = log;
  process.env.FAKE_HELP = help;
  return { p, log: () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []) };
}

afterEach(() => { delete process.env.FAKE_ACP; delete process.env.FAKE_ACP_LOG; delete process.env.FAKE_HELP; delete process.env.AGA_ACP; });

const go = (id: string, exe: string, o: { write?: boolean } = {}) => {
  const events: EngineEvent[] = [];
  const h = runEngine(id, 'hi', { cwd: tempDir(), write: o.write ?? true, permission: 'full', exe, custom: entryOf(id)!.cli, onEvent: (e) => events.push(e) });
  return { done: h.done, events };
};
const warns = (ev: EngineEvent[]) => ev.filter((e) => e.kind === 'warn').map((e) => (e as any).text);

describe('catalog CLI agents over ACP', () => {
  it('only the text-only CLI agents get an acp launch; ids cannot collide with user agents', () => {
    assert.deepEqual(CATALOG.filter((e) => e.cli?.acp).map((e) => e.id).sort(), ['cp', 'cu', 'gm', 'oc', 'qw']);
    assert.equal(entryOf('wb')!.cli!.acp, undefined);
    for (const e of CATALOG) assert.equal(USER_AGENT_ID_RE.test(e.id), false);
  });

  it('uses --acp when the installed version lists it', async () => {
    const f = fakeCli('gemini', { acpArgs: ['--acp'], turn: [{ chunk: 'from acp' }] }, 'Options:\n  --acp   Start ACP mode\n  --model  x\n');
    const r = await go('gm', f.p).done;
    assert.equal(r.ok, true);
    assert.equal(r.text, 'from acp');
    assert.ok(f.log().some((x) => Array.isArray(x.argv) && x.argv.includes('--acp')));
    assert.equal(acpModeOf(f.p), 'acp');
  });

  it('falls back to the older --experimental-acp flag', async () => {
    const f = fakeCli('qwen', { acpArgs: ['--experimental-acp'], turn: [{ chunk: 'old acp' }] }, '  --experimental-acp  Starts the agent in ACP mode\n');
    const r = await go('qw', f.p).done;
    assert.equal(r.text, 'old acp');
  });

  it('subcommand style (opencode acp, cursor-agent acp)', async () => {
    const f = fakeCli('opencode', { acpArgs: ['acp'], turn: [{ chunk: 'oc acp' }] }, 'Commands:\n  opencode run     run\n  opencode acp     start ACP server\n');
    assert.equal((await go('oc', f.p).done).text, 'oc acp');
    const c = fakeCli('cursor-agent', { acpArgs: ['acp'], turn: [{ chunk: 'cu acp' }] }, 'Commands:\n  login   Log in\n  acp     Start ACP\n');
    assert.equal((await go('cu', c.p).done).text, 'cu acp');
  });

  it('runs as plain text when the help does not mention ACP', async () => {
    const f = fakeCli('copilot', { acpArgs: ['--acp'] }, 'Usage: copilot -p <prompt>\n');
    const r = await go('cp', f.p).done;
    assert.equal(r.ok, true);
    assert.match(r.text, /^TEXT MODE -p hi/);
    assert.equal(acpModeOf(f.p), 'text');
  });

  it('falls back to text once when the ACP handshake fails before the prompt, and remembers it', async () => {
    const f = fakeCli('gemini', { acpArgs: ['--acp'], exitAtStart: 1 }, '  --acp  ACP\n');
    const a = go('gm', f.p);
    const r = await a.done;
    assert.equal(r.ok, true);
    assert.match(r.text, /^TEXT MODE/);
    assert.ok(warns(a.events).includes('acp-fallback'));
    const runs = () => f.log().filter((x) => Array.isArray(x.argv) && !x.argv.includes('--help'));
    assert.equal(runs().length, 2);
    // 之后直接用纯文本，不再试 ACP
    const b = await go('gm', f.p).done;
    assert.match(b.text, /^TEXT MODE/);
    assert.equal(runs().length, 3);
    assert.equal(runs().filter((x) => x.argv.includes('--acp')).length, 1);
  });

  it('does not fall back after the session started (no double run)', async () => {
    const f = fakeCli('gemini', { acpArgs: ['--acp'], turn: [{ chunk: 'x' }, { exit: 3, stderr: 'crash\n' }] }, '  --acp  ACP\n');
    const r = await go('gm', f.p).done;
    assert.equal(r.ok, false);
    assert.match(r.error!, /crash/);
    assert.equal(f.log().filter((x) => Array.isArray(x.argv) && !x.argv.includes('--help')).length, 1);
  });

  it('AGA_ACP=0 forces plain text', async () => {
    const f = fakeCli('gemini', { acpArgs: ['--acp'] }, '  --acp  ACP\n');
    process.env.AGA_ACP = '0';
    assert.match((await go('gm', f.p).done).text, /^TEXT MODE/);
  });

  it('reads the model list over ACP when available, the fixed list otherwise', async () => {
    const f = fakeCli('gemini', { acpArgs: ['--acp'], config: 'full' }, '  --acp  ACP\n');
    forgetModels('gm');
    const c = await modelCatalog('gm', f.p, true);
    assert.deepEqual(c.models.map((m) => m.id), ['m-small', 'm-big']);
    assert.equal(c.complete, true);
    assert.equal(c.defaultModel, 'm-small');
    assert.equal(c.defaultEffort, 'medium');
    assert.equal(f.log().filter((x) => x.in?.method === 'session/prompt').length, 0);
    const t = fakeCli('gemini', {}, 'Usage: gemini\n');
    forgetModels('gm');
    assert.deepEqual(await modelCatalog('gm', t.p, true), { agent: 'gm', models: [], fast: false });
    forgetModels('gm');
  });
});
