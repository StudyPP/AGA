import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { RELEASES_PAGE, UpdateChecker, parseLatest, type UpdateState } from '../server/updates.ts';
import { compareVersions } from '../shared/semver.ts';

const release = (tag: string, extra: Record<string, unknown> = {}) => ({ tag_name: tag, html_url: `https://github.com/StudyPP/AGA/releases/tag/${tag}`, draft: false, prerelease: false, ...extra });
const fakeFetch = (reply: () => unknown, calls: string[] = []) => (async (url: string, init?: RequestInit) => {
  calls.push(String(url));
  assert.equal((init?.headers as Record<string, string>)['user-agent'], 'AGA-desktop', 'only the app name, no user data');
  const body = reply();
  if (body instanceof Error) throw body;
  return { ok: true, json: async () => body } as Response;
}) as typeof fetch;

describe('desktop update check', () => {
  it('reads the latest release, ignoring drafts, pre-releases and odd tags', () => {
    assert.deepEqual(parseLatest(release('v0.8.9')), { version: '0.8.9', url: 'https://github.com/StudyPP/AGA/releases/tag/v0.8.9' });
    assert.equal(parseLatest(release('v0.9.0', { prerelease: true })), null);
    assert.equal(parseLatest(release('v0.9.0', { draft: true })), null);
    assert.equal(parseLatest(release('nightly')), null);
    assert.equal(parseLatest(null), null);
    // 发布页不是这个仓库的：用固定的“最新发布”页
    assert.equal(parseLatest(release('v0.8.9', { html_url: 'https://evil.example/x' }))?.url, RELEASES_PAGE);
    assert.ok(compareVersions('0.8.9', '0.8.9-dev.202612190007') > 0, 'a test build is older than the release');
  });

  it('offers a newer version, not the same or an older one', async () => {
    let tag = 'v0.8.9';
    const seen: UpdateState[] = [];
    const c = new UpdateChecker({ current: '0.8.8', enabled: () => true, onChange: (s) => seen.push(s), fetch: fakeFetch(() => release(tag)) });
    const a = await c.check();
    assert.deepEqual(a.available, { version: '0.8.9', url: 'https://github.com/StudyPP/AGA/releases/tag/v0.8.9' });
    assert.equal(a.latest, '0.8.9');
    tag = 'v0.8.8';
    assert.equal((await c.check()).available, undefined);
    tag = 'v0.8.7';
    assert.equal((await c.check()).available, undefined);
    assert.equal(seen.length, 3);
  });

  it('a failed check keeps what was known and says it failed', async () => {
    let fail = false;
    const c = new UpdateChecker({ current: '0.8.8', enabled: () => true, onChange: () => {}, fetch: fakeFetch(() => (fail ? new Error('offline') : release('v0.8.9'))) });
    await c.check();
    fail = true;
    const s = await c.check();
    assert.equal(s.failed, true);
    assert.equal(s.available?.version, '0.8.9');
  });

  it('checks after start and on a timer only while the setting is on; clicks at once share one request', async () => {
    let on = false;
    const calls: string[] = [];
    const c = new UpdateChecker({ current: '0.8.8', enabled: () => on, onChange: () => {}, fetch: fakeFetch(() => release('v0.8.9'), calls), firstMs: 5, everyMs: 5 });
    c.start();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(calls.length, 0, 'switched off: no request');
    on = true;
    await new Promise((r) => setTimeout(r, 40));
    c.stop();
    assert.ok(calls.length >= 1);
    const n = calls.length;
    await Promise.all([c.check(), c.check()]);
    assert.equal(calls.length, n + 1);
  });

  it('stopping while a check is still waiting does not schedule another one', async () => {
    let release!: () => void;
    const calls: string[] = [];
    const slow = (async (url: string) => { calls.push(String(url)); await new Promise<void>((r) => { release = r; }); return { ok: true, json: async () => release_('v0.8.9') } as Response; }) as typeof fetch;
    const release_ = (tag: string) => ({ tag_name: tag, html_url: `https://github.com/StudyPP/AGA/releases/tag/${tag}` });
    const c = new UpdateChecker({ current: '0.8.8', enabled: () => true, onChange: () => {}, fetch: slow, firstMs: 1, everyMs: 5 });
    c.start();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(calls.length, 1);
    c.stop();
    release();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(calls.length, 1, 'no new check after stop');
  });
});
