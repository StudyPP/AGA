// 回复里的文件路径：认路径、按批去服务端查并记住结果、Markdown 处理（去掉消息自带的 data-*、可以重复处理）
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { createPathLookup, decorateLinks, hrefPath, joinBase, keyOf, lookupKey, makeResolver, normPath, taskLinks, LOOKUP_BATCH, type Visibility } from '../web/src/fileLinks.ts';
import { pathRoots, workRoots } from '../web/src/worktree.ts';

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const src = (p: string) => readFileSync(join(root, p), 'utf8');

/** 手动推进的定时器：run() 把攒着的都执行掉 */
function manualTimers() {
  const fns: (() => void)[] = [];
  return { setTimer: (fn: () => void) => { fns.push(fn); }, run: () => { while (fns.length) fns.shift()!(); }, get size() { return fns.length; } };
}
const tick = () => new Promise((r) => setImmediate(r));
const settle = async () => { await tick(); await tick(); };

/** 假的“在不在屏幕上”：show(el, on) 模拟滚动进出 */
function fakeScreen(start = true) {
  const cbs = new Map<object, (on: boolean) => void>();
  const visible: Visibility = (el, cb) => { cbs.set(el, cb); cb(start); return () => { cbs.delete(el); }; };
  return { visible, show: (el: object, on: boolean) => cbs.get(el)?.(on), get size() { return cbs.size; } };
}

describe('file links: which text looks like a path', () => {
  it('normalises quotes, line numbers, backslashes and trailing slashes', () => {
    assert.equal(normPath('`output/slides/speech_draft.md`'), 'output/slides/speech_draft.md');
    assert.equal(normPath('src/a.ts:12'), 'src/a.ts');
    assert.equal(normPath('src/a.ts:12:3'), 'src/a.ts');
    assert.equal(normPath('src/a.ts#L12-L20'), 'src/a.ts');
    assert.equal(normPath('output\\slides\\a.md'), 'output/slides/a.md');
    assert.equal(normPath('docs/'), 'docs');
    for (const bad of ['', '  ', 'https://x.test/a.md', 'vscode://file/a', 'a<b>.md', 'a|b', 'x'.repeat(261)]) assert.equal(normPath(bad), null, bad);
  });

  it('only looks up relative paths that look like files', () => {
    for (const [raw, key] of [
      ['output/slides/speech_draft.md', 'output/slides/speech_draft.md'], ['./output/slides/speech_draft.md', 'output/slides/speech_draft.md'],
      ['output/slides/speech_draft.md:42', 'output/slides/speech_draft.md'], ['speech_draft.md', 'speech_draft.md'],
      ['src/Makefile', 'src/Makefile'], ['docs/my notes.md', 'docs/my notes.md'], ['.github/workflows/ci.yml', '.github/workflows/ci.yml'],
    ] as const) assert.equal(keyOf(raw), key, raw);
    for (const raw of [
      'npm run build', 'useState', '/etc/passwd', 'C:\\Windows\\win.ini', '../secret.md', 'a/../../b.md', 'www.example.com', '--out=dist/x.js',
      '~/notes.md', '@types/node', 'const x = a.b', 'echo "$HOME/a.md"', 'see the docs', '1.2.3', 'http://x.test/a.md', 'a;b.md',
      // 只有文件名时扩展名要是常见的文件类型：代码里的 a.b 不查
      'JSON.parse', 'np.array', 'process.env.HOME', 'React.useMemo', 'foo.bar',
    ]) assert.equal(keyOf(raw), null, raw);
    for (const raw of ['README.md', 'report.PDF', '.env', 'data.csv', 'main.py', 'app.log']) assert.equal(keyOf(raw), raw, raw);
    assert.equal(lookupKey(null), null);
  });

  it('reads hrefs: file:// URLs, anchors, bad escapes', () => {
    assert.equal(hrefPath('output/a%20b.md#top'), 'output/a b.md');
    assert.equal(hrefPath('file:///C:/proj/a.md'), 'C:/proj/a.md');
    assert.equal(hrefPath('file:///home/me/proj/a.md'), '/home/me/proj/a.md');
    assert.equal(hrefPath('a%zz.md'), null);
  });

  it('joins Markdown-relative links to the file’s folder, never above the project', () => {
    assert.equal(joinBase('docs/guide', './img/a.png'), 'docs/guide/img/a.png');
    assert.equal(joinBase('docs/guide', '../README.md'), 'docs/README.md');
    assert.equal(joinBase('docs', '../../x.md'), null);
    assert.equal(joinBase('', 'a.md'), null);
    assert.equal(joinBase('docs', '/abs.md'), null);
  });
});

describe('file links: resolver', () => {
  const files = ['a.ts', 'src/one.ts', 'src/dup.ts', 'lib/dup.ts'];

  it('keeps today’s answers for absolute paths, listed files and unique names without asking the server', () => {
    const asked: string[][] = [];
    const t = manualTimers();
    const lookup = createPathLookup(async (k) => { asked.push(k); return k.map(() => null); }, { setTimer: t.setTimer });
    const r = makeResolver('/home/me/proj', files, lookup);
    assert.equal(r('/home/me/proj/src/one.ts:3'), 'src/one.ts');
    assert.equal(r('/HOME/me/proj/src/one.ts'), 'src/one.ts');
    assert.equal(r('/home/me/other/x.ts'), null);
    assert.equal(r('`src/one.ts`'), 'src/one.ts');
    assert.equal(r('./a.ts'), 'a.ts');
    assert.equal(r('one.ts'), 'src/one.ts');
    assert.equal(r('https://x.test/a.ts'), null);
    assert.equal(t.size, 0, 'nothing queued');
    // Windows 项目
    assert.equal(makeResolver('C:\\Users\\me\\proj', [], lookup)('c:\\users\\me\\proj\\out\\a.md'), 'out/a.md');
  });

  it('names what to ask the server for, then answers from the cache', async () => {
    const asked: string[][] = [];
    const t = manualTimers();
    const lookup = createPathLookup(async (k) => { asked.push(k); return k.map((x) => (x.startsWith('output/') ? x : null)); }, { setTimer: t.setTimer });
    const r = makeResolver('/home/me/proj', files, lookup);
    assert.equal(r.need('src/one.ts'), null, 'listed');
    for (const raw of ['output/slides/speech_draft.md', './output/slides/speech_draft.md:10', 'missing/x.md', 'dup.ts', 'npm run build', 'JSON.parse']) {
      assert.equal(r(raw), null, raw);
      const k = r.need(raw);
      if (k) lookup.want(k);
    }
    assert.equal(t.size, 1);
    t.run();
    await tick();
    assert.deepEqual(asked, [['output/slides/speech_draft.md', 'missing/x.md', 'dup.ts']]);
    assert.equal(r('output/slides/speech_draft.md'), 'output/slides/speech_draft.md');
    assert.equal(r('`output\\slides\\speech_draft.md`'), 'output/slides/speech_draft.md');
    assert.equal(r('missing/x.md'), null);
    ['output/slides/speech_draft.md', 'missing/x.md'].forEach((k) => lookup.want(k));
    t.run();
    assert.equal(asked.length, 1, 'cached, positive and negative');
    // 没给 lookup（文件列表还没回来）时不查
    assert.equal(makeResolver('/p', []).need('zz/y.md'), null);
  });

  it('a path with folders that only shares its ending with a listed file is looked up as written first (the list is cut at 300)', async () => {
    const listed = ['apps/web/src/index.ts', 'backup/output/slides/speech_draft.md'];
    const t = manualTimers();
    let onDisk = new Set(['src/index.ts', 'output/slides/speech_draft.md']);
    const lookup = createPathLookup(async (k) => k.map((x) => (onDisk.has(x) ? x : null)), { setTimer: t.setTimer });
    const r = makeResolver('/r', listed, lookup);
    // 还没查：先显示列表里同名结尾的那个，同时要查原样的路径
    assert.equal(r('src/index.ts'), 'apps/web/src/index.ts');
    assert.equal(r.need('src/index.ts'), 'src/index.ts');
    assert.equal(r.need('output/slides/speech_draft.md'), 'output/slides/speech_draft.md');
    assert.equal(r.need('apps/web/src/index.ts'), null, 'listed: nothing to ask');
    let woke = 0;
    lookup.watch(['src/index.ts', 'output/slides/speech_draft.md'], () => woke++);
    lookup.want('src/index.ts'); lookup.want('output/slides/speech_draft.md');
    t.run(); await settle();
    assert.equal(woke, 1, 'the message re-decorates once');
    assert.equal(r('src/index.ts'), 'src/index.ts');
    assert.equal(r('output/slides/speech_draft.md'), 'output/slides/speech_draft.md');
    // 原样的路径不存在：照旧用同名结尾唯一的那个
    onDisk = new Set();
    const l2 = createPathLookup(async (k) => k.map((x) => (onDisk.has(x) ? x : null)), { setTimer: t.setTimer });
    const r2 = makeResolver('/r', listed, l2);
    l2.want('src/index.ts'); t.run(); await settle();
    assert.equal(l2.get('src/index.ts'), null);
    assert.equal(r2('src/index.ts'), 'apps/web/src/index.ts');
    // 列表完整（不到 300 个）：同名结尾唯一就是它，不用查
    assert.equal(makeResolver('/r', listed, l2, { complete: true }).need('src/index.ts'), null);
    assert.equal(makeResolver('/r', listed, l2, { complete: true }).need('src/other.ts'), 'src/other.ts');
  });

  it('absolute paths match any spelling of the work folder (C:\\ and /mnt/c, \\\\wsl.localhost and /home)', () => {
    const win = makeResolver('C:\\Users\\me\\proj', []);
    assert.equal(win('/mnt/c/Users/me/proj/output/x.md'), 'output/x.md');
    assert.equal(win('C:\\Users\\me\\proj\\output\\x.md:3'), 'output/x.md');
    assert.equal(win('/mnt/d/Users/me/proj/output/x.md'), null);
    const mnt = makeResolver('/mnt/c/Users/me/proj', []);
    assert.equal(mnt('C:\\Users\\me\\proj\\output\\x.md'), 'output/x.md');
    assert.equal(mnt('c:/users/me/proj/Output/X.md'), 'Output/X.md', 'keeps the message’s spelling of the rest');
    const wsl = makeResolver('\\\\wsl.localhost\\Ubuntu\\home\\me\\proj', []);
    assert.equal(wsl('/home/me/proj/a/b.md'), 'a/b.md');
    assert.equal(makeResolver('/home/me/proj', [])('\\\\wsl$\\Ubuntu\\home\\me\\proj\\a\\b.md'), 'a/b.md');
    assert.equal(makeResolver('/home/me/proj', [])('/home/me/proj/a/../../x.md'), null, 'no climbing out');
    assert.equal(makeResolver('/home/me/proj', [])('/home/me/project2/a.md'), null);
  });

  it('in a worktree task, absolute paths into the original project count only if the worktree has the same file', async () => {
    const task = { agentCwd: 'C:\\Users\\me\\proj', cwd: '/mnt/c/Users/me/proj', worktree: { dir: '/home/me/.aga/wt/t1', agentDir: '\\\\wsl.localhost\\Ubuntu\\home\\me\\.aga\\wt\\t1', sub: '' } };
    assert.deepEqual(workRoots(task), ['\\\\wsl.localhost\\Ubuntu\\home\\me\\.aga\\wt\\t1', '/home/me/.aga/wt/t1']);
    assert.deepEqual(workRoots({ agentCwd: 'C:\\p', cwd: '/mnt/c/p' }), ['C:\\p', '/mnt/c/p']);
    const t = manualTimers();
    const lookup = createPathLookup(async (k) => k.map((x) => (x === 'out/new.md' ? x : null)), { setTimer: t.setTimer });
    const r = makeResolver(workRoots(task), ['src/a.ts'], lookup, { project: pathRoots(task) });
    assert.equal(r('/home/me/.aga/wt/t1/anything.md'), 'anything.md', 'the worktree itself: as before');
    assert.equal(r('/mnt/c/Users/me/proj/src/a.ts'), 'src/a.ts', 'listed in the worktree');
    assert.equal(r('C:\\Users\\me\\proj\\out\\new.md'), null);
    assert.equal(r.need('C:\\Users\\me\\proj\\out\\new.md'), 'out/new.md');
    assert.equal(r.need('/mnt/c/Users/me/proj/only-in-project.md'), 'only-in-project.md');
    lookup.want('out/new.md'); lookup.want('only-in-project.md');
    t.run(); await settle();
    assert.equal(r('/mnt/c/Users/me/proj/out/new.md'), 'out/new.md');
    assert.equal(r('/mnt/c/Users/me/proj/only-in-project.md'), null);
  });
});

describe('file links: batched lookups', () => {
  it('coalesces many messages into batches of at most 64, two at a time, without repeats', async () => {
    const asked: string[][] = [];
    let release: (() => void)[] = [];
    const t = manualTimers();
    const lookup = createPathLookup((k) => { asked.push(k); return new Promise((res) => release.push(() => res(k.map(() => null)))); }, { setTimer: t.setTimer, batch: 500 });
    for (let i = 0; i < 200; i++) { lookup.want(`d/f${i}.md`); lookup.want(`d/f${i}.md`); }
    assert.equal(t.size, 1, 'one timer for all of them');
    t.run();
    assert.deepEqual(asked.map((a) => a.length), [LOOKUP_BATCH, LOOKUP_BATCH], 'two in flight');
    lookup.want('d/f0.md');
    const go = async () => { const r = release; release = []; r.forEach((f) => f()); await tick(); await tick(); t.run(); };
    await go();
    assert.deepEqual(asked.map((a) => a.length), [64, 64, 64, 8]);
    await go();
    assert.equal(lookup.requests, 4);
    assert.equal(new Set(asked.flat()).size, 200);
    assert.equal(lookup.get('d/f199.md'), null);
  });

  it('wakes watchers once when a pending path turns out to exist; misses and unrelated paths don’t', async () => {
    const t = manualTimers();
    const lookup = createPathLookup(async (k) => k.map((x) => (x.includes('yes') ? x : null)), { setTimer: t.setTimer });
    ['a/yes.md', 'a/no.md', 'b/no.md'].forEach((k) => lookup.want(k));
    let hit = 0; let miss = 0;
    lookup.watch(['a/yes.md', 'a/no.md'], () => hit++);
    lookup.watch(['b/no.md'], () => miss++);
    const stop = lookup.watch(['a/yes.md'], () => assert.fail('cancelled watcher ran'));
    stop();
    lookup.watch(['never/asked.md'], () => assert.fail('not pending'))();
    t.run();
    await tick(); await tick();
    assert.deepEqual([hit, miss], [1, 0]);
    assert.equal(lookup.get('a/yes.md'), 'a/yes.md');
  });

  it('an answer that was on its way when files changed is used but asked again (a new file isn’t missed)', async () => {
    const t = manualTimers();
    let exists = false;
    const pending: (() => void)[] = [];
    const lookup = createPathLookup((k) => new Promise((res) => { pending.push(() => res(k.map((x) => (exists ? x : null)))); }), { setTimer: t.setTimer });
    lookup.want('out/report.md');
    t.run();
    assert.equal(pending.length, 1);
    // 运行结束：文件刚建出来，消息重新处理（还在查，不重复发）
    lookup.refresh();
    let woke = 0;
    lookup.watch(['out/report.md'], () => woke++);
    lookup.want('out/report.md');
    // 服务端查的时候文件还没有
    pending.shift()!(); await settle();
    assert.equal(lookup.get('out/report.md'), null, 'the old answer');
    assert.equal(t.size, 1, 'asked again');
    exists = true;
    t.run(); pending.shift()!(); await settle();
    assert.equal(lookup.get('out/report.md'), 'out/report.md');
    assert.equal(woke, 1);
    assert.equal(lookup.requests, 2);
  });

  it('after files change, on-screen messages re-check hits and misses; deleted files lose their link; off-screen ones wait', async () => {
    const t = manualTimers();
    const onDisk = new Set(['tmp/old.md']);
    const asked: string[][] = [];
    const screen = fakeScreen();
    const lookup = createPathLookup(async (k) => { asked.push(k); return k.map((x) => (onDisk.has(x) ? x : null)); }, { setTimer: t.setTimer, visible: screen.visible });
    const seen = {} as Element; const hidden = {} as Element;
    let woke = 0;
    let stop = lookup.track(seen, ['tmp/old.md', 'tmp/new.md'], () => woke++);
    lookup.track(hidden, ['far/away.md'], () => {});
    screen.show(hidden, false);
    t.run(); await settle();
    assert.deepEqual(asked, [['tmp/old.md', 'tmp/new.md', 'far/away.md']]);
    assert.equal(woke, 1, 'tmp/old.md found');
    stop();
    stop = lookup.track(seen, ['tmp/old.md', 'tmp/new.md'], () => woke++);
    t.run();
    assert.equal(asked.length, 1, 're-decorating asks nothing new');
    // 运行删掉了 old、建了 new
    onDisk.clear(); onDisk.add('tmp/new.md');
    lookup.refresh();
    assert.equal(lookup.get('tmp/old.md'), 'tmp/old.md', 'old answer kept while re-checking (no flicker)');
    t.run(); await settle();
    assert.deepEqual(asked[1], ['tmp/old.md', 'tmp/new.md'], 'only what is on screen');
    assert.equal(lookup.get('tmp/old.md'), null);
    assert.equal(lookup.get('tmp/new.md'), 'tmp/new.md');
    assert.equal(woke, 2);
    // 滚到看不见的那条：这时才重新查
    screen.show(hidden, true);
    t.run(); await settle();
    assert.deepEqual(asked[2], ['far/away.md']);
    stop();
  });

  it('messages off screen are not looked up until they scroll into view, so the visible ones get links first', async () => {
    const t = manualTimers();
    const asked: string[][] = [];
    const screen = fakeScreen(false);
    const lookup = createPathLookup(async (k) => { asked.push(k); return k.map(() => null); }, { setTimer: t.setTimer, visible: screen.visible });
    const els = Array.from({ length: 400 }, (_v, i) => ({ i }) as unknown as Element);
    els.forEach((el, i) => lookup.track(el, [`m${i}/a.md`, `m${i}/b.md`], () => {}));
    for (const el of els.slice(390)) screen.show(el, true);
    t.run(); await settle();
    assert.equal(asked.length, 1);
    assert.equal(asked[0].length, 20);
    assert.ok(asked[0].every((k) => /^m39\d\//.test(k)), 'only the bottom ten messages');
    // 没有 IntersectionObserver 的环境：当作都在屏幕上
    const l2 = createPathLookup(async (k) => k.map(() => null), { setTimer: t.setTimer });
    const before = t.size;
    l2.track({} as Element, ['x/y.md'], () => {});
    assert.equal(t.size, before + 1);
  });

  it('remembers results per task across switches, for the last few tasks only', () => {
    let made = 0;
    const make = () => { made++; return createPathLookup(async (k) => k.map(() => null), { setTimer: () => {} }); };
    const a = taskLinks('A|/p', make);
    a.files = ['x.md'];
    taskLinks('B|/q', make);
    assert.equal(taskLinks('A|/p', make), a);
    assert.deepEqual(taskLinks('A|/p', make).files, ['x.md']);
    assert.notEqual(taskLinks('A|/other-root', make), a, 'a new worktree is a new cache');
    for (let i = 0; i < 12; i++) taskLinks(`T${i}|/r`, make, 10);
    assert.notEqual(taskLinks('A|/p', make, 10), a, 'old tasks are dropped');
    assert.equal(made, 3 + 12 + 1);
  });

  it('when the cache is full it forgets misses first, so found links don’t vanish together', async () => {
    const t = manualTimers();
    const lookup = createPathLookup(async (k) => k.map((x) => (x.startsWith('hit/') ? x : null)), { setTimer: t.setTimer, maxKeys: 50 });
    for (let i = 0; i < 20; i++) lookup.want(`hit/${i}.md`);
    for (let i = 0; i < 200; i++) lookup.want(`miss/${i}.md`);
    while (t.size) { t.run(); await settle(); }
    for (let i = 0; i < 20; i++) assert.equal(lookup.get(`hit/${i}.md`), `hit/${i}.md`);
    assert.equal(lookup.get('miss/0.md'), undefined);
    assert.equal(lookup.get('miss/199.md'), null);
  });

  it('a failed request keeps earlier answers and counts unknown paths as missing', async () => {
    const t = manualTimers();
    let fail = false;
    const lookup = createPathLookup(async (k) => { if (fail) throw new Error('x'); return k; }, { setTimer: t.setTimer });
    lookup.want('a/b.md'); t.run(); await settle();
    fail = true;
    lookup.refresh();
    lookup.want('a/b.md'); lookup.want('c/d.md'); t.run(); await settle();
    assert.equal(lookup.get('a/b.md'), 'a/b.md');
    assert.equal(lookup.get('c/d.md'), null);
  });
});

// ---------- 一个很小的假 DOM：够 decorateLinks 用 ----------
class El {
  attrs = new Map<string, string>();
  dataset: Record<string, string | undefined> = {};
  children: El[] = [];
  parent: El | null = null;
  target = ''; rel = ''; text = '';
  private cls = new Set<string>();
  classList = { add: (c: string) => this.cls.add(c), remove: (c: string) => this.cls.delete(c), contains: (c: string) => this.cls.has(c) };
  constructor(public tag: string, attrs: Record<string, string> = {}, kids: (El | string)[] = []) {
    for (const [k, v] of Object.entries(attrs)) {
      if (k.startsWith('data-')) this.dataset[k.slice(5)] = v; else this.attrs.set(k, v);
    }
    for (const k of kids) { if (typeof k === 'string') this.text += k; else { k.parent = this; this.children.push(k); } }
  }
  get textContent(): string { return this.text + this.children.map((c) => c.textContent).join(''); }
  get title() { return this.attrs.get('title') ?? ''; }
  set title(v: string) { this.attrs.set('title', v); }
  get src() { return this.attrs.get('src') ?? ''; }
  set src(v: string) { this.attrs.set('src', v); }
  getAttribute(n: string) { return this.attrs.get(n) ?? null; }
  removeAttribute(n: string) { this.attrs.delete(n); }
  closest(tag: string): El | null { let n: El | null = this; while (n) { if (n.tag === tag) return n; n = n.parent; } return null; }
  all(): El[] { return this.children.flatMap((c) => [c, ...c.all()]); }
  querySelectorAll(sel: string): El[] {
    if (sel === '[data-url], [data-path]') return this.all().filter((n) => 'url' in n.dataset || 'path' in n.dataset);
    return this.all().filter((n) => n.tag === sel);
  }
}

describe('file links: decorating rendered Markdown', () => {
  const message = () => new El('div', {}, [
    new El('p', {}, ['see ', new El('code', {}, ['output/slides/speech_draft.md']), ' and ', new El('a', { href: 'output/slides/speech_draft.md' }, ['the draft'])]),
    // 消息自己写的 data-path / data-url 不算数
    new El('p', {}, [new El('span', { 'data-path': '../../etc/passwd' }, ['click']), new El('a', { 'data-url': 'https://evil.test', 'data-path': 'x.md' }, ['x'])]),
    new El('p', {}, [new El('a', { href: 'https://example.com/' }, ['web']), new El('code', {}, ['npm test'])]),
    new El('pre', {}, [new El('code', {}, ['output/slides/speech_draft.md'])]),
    new El('img', { src: './shot.png' }),
    new El('img', { src: 'https://x.test/a.png' }),
  ]);
  const known = new Set<string>();
  const resolve = (p: string) => { const k = keyOf(p); return k && known.has(k) ? k : null; };
  const rawUrl = (p: string) => `/raw?path=${p}`;

  it('strips message-supplied data-* and reports the paths it tried', () => {
    known.clear();
    const el = message();
    const tried = decorateLinks(el as unknown as HTMLElement, { resolve, rawUrl, openUrl: true });
    const [code, a] = [el.querySelectorAll('code')[0], el.querySelectorAll('a')[0]];
    assert.equal(code.dataset.path, undefined);
    assert.equal(a.dataset.path, undefined);
    assert.equal(a.getAttribute('href'), null, 'unresolved relative links lose their href, as before');
    assert.ok(tried.includes('output/slides/speech_draft.md'));
    assert.ok(tried.includes('npm test'));
    assert.ok(!tried.includes('https://example.com/'), 'web links are not paths');
    assert.equal(tried.filter((x) => x === 'output/slides/speech_draft.md').length, 2, 'code and link; the code block is skipped');
    const spoof = el.all().filter((n) => n.tag === 'span' || n.textContent === 'x');
    for (const n of spoof) { assert.equal(n.dataset.path, undefined); assert.equal(n.dataset.url, undefined); }
    const web = el.querySelectorAll('a').find((n) => n.textContent === 'web')!;
    assert.deepEqual([web.dataset.url, web.target, web.rel, web.getAttribute('href')], ['https://example.com/', '_blank', 'noreferrer', 'https://example.com/']);
    const [img, remote] = el.querySelectorAll('img');
    assert.equal(img.src, '/raw?path=shot.png');
    assert.equal(remote.src, 'https://x.test/a.png');
    // 桌面应用之外不加 data-url
    const plain = message();
    decorateLinks(plain as unknown as HTMLElement, { resolve });
    assert.equal(plain.querySelectorAll('a').find((n) => n.textContent === 'web')!.dataset.url, undefined);
  });

  it('can run again after the lookup answers: links appear, nothing doubles up, code blocks stay plain', () => {
    known.clear();
    const el = message();
    decorateLinks(el as unknown as HTMLElement, { resolve, rawUrl });
    known.add('output/slides/speech_draft.md');
    const tried = decorateLinks(el as unknown as HTMLElement, { resolve, rawUrl });
    const [code, block] = el.querySelectorAll('code');
    const a = el.querySelectorAll('a')[0];
    assert.deepEqual([code.dataset.path, code.title, code.classList.contains('file-link')], ['output/slides/speech_draft.md', 'output/slides/speech_draft.md', true]);
    assert.equal(a.dataset.path, 'output/slides/speech_draft.md', 'the link still knows its original href');
    assert.equal(block.dataset.path, undefined);
    assert.equal(el.querySelectorAll('img')[0].src, '/raw?path=shot.png', 'image not wrapped twice');
    assert.ok(tried.includes('output/slides/speech_draft.md'), 'still tracked: the answer can change later (file deleted)');
    // 又不认识了（例如文件被删）：去掉链接
    known.clear();
    decorateLinks(el as unknown as HTMLElement, { resolve, rawUrl });
    assert.deepEqual([code.dataset.path, code.classList.contains('file-link'), code.title], [undefined, false, '']);
  });

  it('Markdown files: relative link targets are looked up next to the file first', () => {
    known.clear();
    known.add('docs/guide/setup.md');
    known.add('setup.md');
    const el = new El('div', {}, [new El('a', { href: './setup.md' }, ['setup']), new El('a', { href: '../../../x.md' }, ['x']), new El('code', {}, ['setup.md'])]);
    decorateLinks(el as unknown as HTMLElement, { resolve, doc: true, base: 'docs/guide' });
    assert.equal(el.querySelectorAll('a')[0].dataset.path, 'docs/guide/setup.md');
    assert.equal(el.querySelectorAll('a')[1].dataset.path, undefined);
    assert.equal(el.querySelectorAll('code')[0].dataset.path, 'setup.md', 'inline code stays project-relative');
  });

  it('Markdown files: while the link next to the file is still being looked up, it is tracked and replaces the fallback when found', async () => {
    const t = manualTimers();
    const lookup = createPathLookup(async (k) => k.map((x) => (x === 'docs/README.md' ? x : null)), { setTimer: t.setTimer, visible: fakeScreen().visible });
    const r = makeResolver('/p', ['a/README.md'], lookup);
    const el = new El('div', {}, [new El('a', { href: 'README.md' }, ['readme'])]);
    const run = () => decorateLinks(el as unknown as HTMLElement, { resolve: r, doc: true, base: 'docs' });
    const tried = run();
    assert.equal(el.querySelectorAll('a')[0].dataset.path, 'a/README.md', 'fallback for now');
    assert.deepEqual(tried, ['docs/README.md', 'README.md']);
    let again = 0;
    lookup.track(el as unknown as Element, tried.map((x) => r.need(x)).filter((k): k is string => !!k), () => { again++; run(); });
    t.run(); await settle();
    assert.equal(again, 1);
    assert.equal(el.querySelectorAll('a')[0].dataset.path, 'docs/README.md');
  });
});

describe('file links: wiring', () => {
  it('Markdown decorates through decorateLinks and tracks what it tried (looked up while on screen, re-run when answers change)', () => {
    const ui = src('web/src/ui.tsx');
    assert.match(ui, /decorateLinks\(el, \{ resolve: ctx\.resolve/);
    assert.match(ui, /ctx\.track\(el, tried, \(\) => setFound/);
  });
  it('the task view keeps a lookup per task and work folder, resolves with every root spelling and refreshes when files change', () => {
    const tv = src('web/src/TaskView.tsx');
    assert.match(tv, /taskLinks\(linkKey, \(\) => createPathLookup\(\(keys\) => api\.paths\(task\.id, keys\)/);
    assert.match(tv, /makeResolver\(work, known \?\? \[\], known \? links\.lookup : undefined, \{ complete: !!known && known\.length < FILE_LIST_LIMIT, project: all \}\)/);
    assert.match(tv, /JSON\.stringify\(\[workRoots\(task\), pathRoots\(task\)\]\)/);
    assert.match(tv, /links\.lookup\.refresh\(\)/);
    assert.match(tv, /links\.lookup\.track\(el, raws\.map\(\(r\) => resolver\.need\(r\)\)/);
  });
  it('the server checks the task’s work folder in its own environment', () => {
    assert.match(src('server/app.ts'), /projectExistingFiles\(v\.cwd, b\.paths, v\.env\)/);
  });
  it('imported history messages render through the same Markdown component', () => {
    const msgs = src('web/src/Messages.tsx');
    assert.match(msgs, /const hist = !!m\.hist;/);
    assert.match(msgs, /\{showText && m\.text && <Markdown text=/);
  });
});
