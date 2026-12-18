import assert from 'node:assert/strict';
import { execSync, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { before, describe, it } from 'node:test';
import type { AgentId, AgentMessage, FlowMessage, RunUsage, Task } from '../shared/types.ts';
import type { EngineEvent, RunHandle, RunOptions } from '../server/engines.ts';
import { flowFromSteps, pillShapeOf } from '../shared/flow.ts';
import { makeRepo, tempDir, waitFor } from './helpers.ts';

// 数据目录在 store 模块加载时确定，所以要先设好环境变量再导入
process.env.AGA_HOME = tempDir('aga-home-');
const { Orchestrator, repoTopLocal } = await import('../server/orchestrator.ts');
const { platform } = await import('../server/platform.ts');
const { dataDir, flush } = await import('../server/store.ts');

// ---------- 假引擎 ----------

interface Call { agent: AgentId; prompt: string; write: boolean; resume?: string; fork?: boolean; cwd: string; projectId?: string; instructions?: string; images?: { local: string; agent: string }[]; exe?: string; env?: unknown; agentCwd?: string }
interface Script {
  session?: string;
  text?: string;
  ok?: boolean;
  error?: string;
  loggedOut?: boolean;
  tools?: { name: string; detail: string }[];
  /** 执行时写入的文件 */
  edit?: Record<string, string>;
  /** 一直运行，直到被停止或 release() */
  hold?: boolean;
  /** 不报告会话（还没拿到会话就被停下） */
  noSession?: boolean;
  usage?: RunUsage;
  subUsage?: RunUsage;
  /** 会话之后、文字之前发出的引擎事件（agent 地图的 node 事件等） */
  events?: EngineEvent[];
}

function fakeRunner(respond: (c: Call) => Script) {
  const calls: Call[] = [];
  const holds: (() => void)[] = [];
  const run = (agent: AgentId, prompt: string, o: RunOptions): RunHandle => {
    const call = { agent, prompt, write: o.write, resume: o.resume, fork: o.fork, cwd: o.cwd, projectId: o.projectId, instructions: o.instructions, images: o.images, exe: o.exe, env: o.env, agentCwd: o.agentCwd };
    calls.push(call);
    let stopped = false;
    let wake = () => {};
    const done = (async () => {
      const s = respond(call);
      const session = s.noSession ? undefined : s.session ?? `${agent}-session`;
      const emit = (e: EngineEvent) => o.onEvent(e);
      if (session) emit({ kind: 'session', id: session });
      for (const e of s.events ?? []) emit(e);
      for (const t of s.tools ?? []) emit({ kind: 'tool', ...t });
      if (s.text) emit({ kind: 'text', text: s.text });
      for (const [f, body] of Object.entries(s.edit ?? {})) writeFileSync(join(o.cwd, f), body);
      if (s.hold) {
        await new Promise<void>((r) => { wake = r; holds.push(r); });
      }
      if (stopped) return { ok: false, error: 'stopped', session, text: s.text ?? '' };
      if (s.ok === false) return { ok: false, error: s.error ?? 'boom', loggedOut: s.loggedOut, session, text: s.text ?? '' };
      return { ok: true, session, text: s.text ?? '', ...(s.usage ? { usage: s.usage } : {}), ...(s.subUsage ? { subUsage: s.subUsage } : {}) };
    })();
    return { done, stop: () => { stopped = true; wake(); } };
  };
  return { run, calls, releaseAll: () => holds.splice(0).forEach((r) => r()) };
}

const REVIEW_JSON = '```json\n{"verdict":"changes","items":[{"severity":"must","file":"refund.js","line":2,"title":"null key","detail":"null is cached"},{"severity":"suggest","title":"add expiry","detail":""}]}\n```';

/** 默认行为：执行时改 refund.js，审查时返回两条意见，回答时给一句话 */
function defaultScript(c: Call): Script {
  if (c.write) return { text: 'changed it', edit: { 'refund.js': `const refunds = [];\n// ${c.agent} ${Date.now()}\n` } };
  if (c.prompt.includes('```diff')) return { text: REVIEW_JSON };
  return { text: `${c.agent} answer` };
}

const allFound = (a: AgentId) => `/fake/${a}`;

/**
 * 每个 setup() 从空的 state.json 开始：state.json 是这个文件里所有测试共用的，保存又是延后写的，
 * 不清掉的话上一个测试改过的设置（比如 lang: 'en'）会不会被下一个 Orchestrator 读到，全看那 400ms 的计时器什么时候到
 * （整套测试一起跑、机器忙的时候就会读到）。先 flush 掉还没写的，再删文件
 */
function freshState() {
  flush();
  rmSync(join(dataDir, 'state.json'), { force: true });
}

function setup(respond: (c: Call) => Script = defaultScript, locate: (a: AgentId) => string | null = allFound) {
  freshState();
  const fake = fakeRunner(respond);
  const orch = new Orchestrator({ run: fake.run, locate });
  return { orch, fake };
}

const agentMsgs = (t: Task) => t.messages.filter((m): m is AgentMessage => m.kind === 'agent');
const notes = (t: Task) => t.messages.filter((m) => m.kind === 'note').map((m) => (m as any).key);

// ---------- 测试 ----------

describe('do → review → fix', () => {
  let repo: string;
  before(() => { repo = makeRepo(); });

  it('runs the executor, then hands the diff to the reviewer and parses its comments', async () => {
    const { orch, fake } = setup();
    const t = await orch.createTask(repo);
    await orch.send(t.id, 'add an idempotency key', 'cc', 'cx');

    assert.equal(t.title, 'add an idempotency key');
    assert.deepEqual(fake.calls.map((c) => [c.agent, c.write]), [['cc', true], ['cx', false]]);
    assert.match(fake.calls[1].prompt, /add an idempotency key/, 'reviewer sees the task');
    assert.match(fake.calls[1].prompt, /\+\/\/ cc/, 'reviewer sees the diff');

    const [exec, review] = agentMsgs(t);
    assert.equal(exec.status, 'done');
    assert.deepEqual(exec.diffStat?.map((f) => f.path), ['refund.js']);
    assert.equal(review.role, 'review');
    assert.equal(review.review?.verdict, 'changes');
    assert.deepEqual(review.review?.items.map((i) => [i.severity, i.title, i.state]), [['must', 'null key', 'open'], ['suggest', 'add expiry', 'open']]);
    assert.deepEqual(notes(t), ['note.handedToReview']);
    assert.deepEqual(t.sessions, { cc: 'cc-session', cx: 'cx-session' });

    const summary = orch.state().tasks.find((s) => s.id === t.id)!;
    assert.equal(summary.flow, 'review');
    assert.deepEqual([summary.statusKey, summary.statusVars], ['side.reviewItems', { n: '2' }]);
  });

  it('sends one comment back to the executor in its own session', async () => {
    const { orch, fake } = setup();
    const t = await orch.createTask(repo);
    await orch.send(t.id, 'task', 'cc', 'cx');
    const review = agentMsgs(t).find((m) => m.role === 'review')!;
    const must = review.review!.items[0];

    await orch.reviewAction(t.id, review.id, must.id, 'fix');

    const fix = fake.calls.at(-1)!;
    assert.equal(fix.agent, 'cc');
    assert.equal(fix.write, true);
    assert.equal(fix.resume, 'cc-session', 'continues the executor\'s conversation');
    assert.match(fix.prompt, /\[(must fix|必须修)\] refund\.js:2 null key: null is cached/);
    assert.doesNotMatch(fix.prompt, /add expiry/, 'only the chosen comment is sent');
    assert.deepEqual(review.review!.items.map((i) => i.state), ['sent', 'open']);
    assert.equal(notes(t).at(-1), 'note.sentBack');
  });

  it('ignores a comment, sends the rest back together, then reviews again', async () => {
    const { orch, fake } = setup();
    const t = await orch.createTask(repo);
    await orch.send(t.id, 'task', 'cx', 'cc');
    const review = agentMsgs(t).find((m) => m.role === 'review')!;
    const [must, suggest] = review.review!.items;

    await orch.reviewAction(t.id, review.id, suggest.id, 'ignore');
    assert.equal(suggest.state, 'ignored');

    await orch.reviewAction(t.id, review.id, null, 'fix');
    assert.equal(must.state, 'sent');
    assert.doesNotMatch(fake.calls.at(-1)!.prompt, /add expiry/, 'ignored comments are not sent');

    const before = fake.calls.length;
    await orch.reviewAction(t.id, review.id, null, 'rereview');
    assert.deepEqual(fake.calls.slice(before).map((c) => [c.agent, c.write]), [['cc', false]]);
    assert.equal(agentMsgs(t).filter((m) => m.role === 'review').length, 2);
  });

  it('skips the review when the executor changed nothing', async () => {
    const { orch, fake } = setup((c) => (c.write ? { text: 'nothing to do' } : defaultScript(c)));
    const t = await orch.createTask(makeRepo());
    await orch.send(t.id, 'task', 'cc', 'cx');
    assert.equal(fake.calls.length, 1);
    assert.deepEqual(notes(t), ['note.noChanges']);
  });

  it('reviews the reply instead of a diff in a folder that is not a git repository', async () => {
    const { orch, fake } = setup();
    const t = await orch.createTask(tempDir());
    await orch.send(t.id, 'task', 'cc', 'cx');
    assert.equal(fake.calls.length, 2);
    assert.equal(fake.calls[1].write, false);
    assert.match(fake.calls[1].prompt, /给出了下面的结果/);
  });

  it('does not review when no reviewer is chosen, or the executor failed', async () => {
    const none = setup();
    const t1 = await none.orch.createTask(makeRepo());
    await none.orch.send(t1.id, 'task', 'cc', null);
    assert.equal(none.fake.calls.length, 1);

    const failing = setup((c) => (c.write ? { ok: false, error: 'exploded' } : defaultScript(c)));
    const t2 = await failing.orch.createTask(makeRepo());
    await failing.orch.send(t2.id, 'task', 'cc', 'cx');
    assert.equal(failing.fake.calls.length, 1);
    const [m] = agentMsgs(t2);
    assert.equal(m.status, 'error');
    assert.equal(m.error, 'exploded');
  });

  it('keeps the raw text when the review cannot be parsed', async () => {
    const { orch } = setup((c) => (c.write ? defaultScript(c) : { text: 'Looks fine overall.' }));
    const t = await orch.createTask(makeRepo());
    await orch.send(t.id, 'task', 'cc', 'cx');
    const review = agentMsgs(t).at(-1)!;
    assert.equal(review.review?.verdict, 'unparsed');
    assert.equal(review.text, 'Looks fine overall.');
  });

  it('writes review prompts in the interface language', async () => {
    const { orch, fake } = setup();
    orch.updateSettings({ lang: 'en' });
    const t = await orch.createTask(makeRepo());
    await orch.send(t.id, 'task', 'cc', 'cx');
    assert.match(fake.calls[1].prompt, /You are a reviewer/);
    orch.updateSettings({ lang: 'zh' });
  });
});

describe('side-by-side', () => {
  it('asks every found agent read-only, in parallel', async () => {
    const { orch, fake } = setup(defaultScript, (a) => (a === 'ag' ? null : allFound(a)));
    const t = await orch.createTask(makeRepo());
    await orch.compare(t.id, 'what is the biggest risk?');

    const c = t.messages.find((m) => m.kind === 'compare')!;
    assert.deepEqual((c as any).agents, ['cc', 'cx'], 'agents that were not found are left out');
    assert.deepEqual(fake.calls.map((x) => [x.agent, x.write]), [['cc', false], ['cx', false]]);
    assert.match(fake.calls[0].prompt, /^what is the biggest risk\?/);
    assert.ok(agentMsgs(t).every((m) => m.role === 'answer' && m.compareId === c.id));
    assert.equal(orch.state().tasks.find((s) => s.id === t.id)!.flow, 'compare');
  });

  it('lets each agent read the others\' answers', async () => {
    const { orch, fake } = setup(defaultScript, (a) => (a === 'ag' ? null : allFound(a)));
    const t = await orch.createTask(makeRepo());
    await orch.compare(t.id, 'Q');
    const compareId = t.messages.find((m) => m.kind === 'compare')!.id;
    await orch.crossReview(t.id, compareId);

    const cross = fake.calls.slice(2);
    assert.equal(cross.length, 2);
    const toCc = cross.find((c) => c.agent === 'cc')!;
    assert.match(toCc.prompt, /cx answer/, 'Claude sees Codex\'s answer');
    assert.doesNotMatch(toCc.prompt, /cc answer/, '…but not its own');
    assert.equal(toCc.resume, 'cc-session');
  });

  it('refuses a cross-review with fewer than two finished answers', async () => {
    const { orch } = setup((c) => (c.agent === 'cx' ? { ok: false } : defaultScript(c)), (a) => (a === 'ag' ? null : allFound(a)));
    const t = await orch.createTask(makeRepo());
    await orch.compare(t.id, 'Q');
    const compareId = t.messages.find((m) => m.kind === 'compare')!.id;
    await assert.rejects(orch.crossReview(t.id, compareId), /need-two-answers/);
  });

  it('adopting a plan makes that agent implement it, then sends it for review', async () => {
    const { orch, fake } = setup(defaultScript, (a) => (a === 'ag' ? null : allFound(a)));
    const t = await orch.createTask(makeRepo());
    await orch.compare(t.id, 'Q');
    const compare = t.messages.find((m) => m.kind === 'compare')!;
    await orch.adopt(t.id, compare.id, 'cx', 'cc');

    assert.equal((compare as any).chosen, 'cx');
    const [impl, review] = fake.calls.slice(2);
    assert.deepEqual([impl.agent, impl.write, impl.resume], ['cx', true, 'cx-session']);
    assert.match(review.prompt, /Q/, 'the review uses the original question as the task');
    assert.equal(review.agent, 'cc');
    assert.deepEqual(notes(t), ['note.adopted', 'note.handedToReview']);
  });
});

describe('running state', () => {
  it('refuses a second job for an agent that is already working on the task', async () => {
    const { orch, fake } = setup((c) => ({ ...defaultScript(c), hold: true }));
    const t = await orch.createTask(makeRepo());
    const first = orch.send(t.id, 'one', 'cc', null);
    await waitFor(() => fake.calls.length === 1);
    await assert.rejects(orch.send(t.id, 'two', 'cc', null), /agent-busy/);
    assert.equal(orch.agents().find((a) => a.id === 'cc')!.busy, true);
    assert.equal(orch.state().tasks.find((s) => s.id === t.id)!.running, true);
    fake.releaseAll();
    await first;
    assert.equal(orch.agents().find((a) => a.id === 'cc')!.busy, false);
  });

  it('stops a running job', async () => {
    const { orch, fake } = setup((c) => ({ ...defaultScript(c), hold: true }));
    const t = await orch.createTask(makeRepo());
    const p = orch.send(t.id, 'one', 'cc', 'cx');
    await waitFor(() => fake.calls.length === 1);
    orch.stop(t.id);
    await p;
    assert.equal(agentMsgs(t)[0].status, 'stopped');
    assert.equal(fake.calls.length, 1, 'a stopped job is not reviewed');
  });

  it('reports an agent that is not installed', async () => {
    const { orch, fake } = setup(defaultScript, (a) => (a === 'cx' ? null : allFound(a)));
    const t = await orch.createTask(makeRepo());
    await orch.send(t.id, 'task', 'cx', null);
    assert.equal(fake.calls.length, 0);
    assert.equal(agentMsgs(t)[0].error, 'missing');
    assert.equal(orch.agents().find((a) => a.id === 'cx')!.health, 'missing');
  });

  it('records sign-in state from runs and from connection tests', async () => {
    const { orch } = setup((c) => (c.agent === 'cx' ? { ok: false, error: 'Not logged in', loggedOut: true } : defaultScript(c)));
    const t = await orch.createTask(makeRepo());
    await orch.send(t.id, 'task', 'cx', null);
    assert.equal(orch.agents().find((a) => a.id === 'cx')!.health, 'logged-out');
    await orch.check('cc');
    assert.equal(orch.agents().find((a) => a.id === 'cc')!.health, 'ready');
  });

  it('does not start Antigravity in a WSL-only folder (it would open a browser sign-in)', { skip: platform !== 'wsl' && 'WSL only' }, async () => {
    const { orch, fake } = setup();
    const t = await orch.createTask(makeRepo()); // /tmp 在 WSL 文件系统里
    await orch.send(t.id, 'task', 'ag', null);
    assert.equal(fake.calls.length, 0);
    assert.equal(agentMsgs(t)[0].error, 'wsl-path');
  });
});

describe('tasks and settings', () => {
  it('rejects a folder that does not exist', async () => {
    const { orch } = setup();
    await assert.rejects(orch.createTask('/no/such/folder'), /folder-not-found/);
  });

  it('remembers recent projects, newest first, without duplicates', async () => {
    const { orch } = setup();
    // 记下的是交给 agent 的路径（WSL 下是 Windows 形式）
    const a = (await orch.createTask(makeRepo())).agentCwd;
    const b = (await orch.createTask(makeRepo())).agentCwd;
    await orch.createTask(a);
    const recent = orch.state().settings.recentProjects;
    assert.equal(recent[0], a);
    assert.equal(recent[1], b);
    assert.equal(recent.filter((p) => p === a).length, 1);
  });

  it('ignores invalid settings', () => {
    const { orch } = setup();
    orch.updateSettings({ executor: 'nope' as AgentId, lang: 'fr' as any, autoReview: 'yes' as any });
    const s = orch.state().settings;
    assert.notEqual(s.executor, 'nope');
    assert.notEqual(s.lang, 'fr');
    assert.equal(typeof s.autoReview, 'boolean');
    orch.updateSettings({ reviewer: null });
    assert.equal(orch.state().settings.reviewer, null);
  });

  it('stores only valid shortcut overrides', () => {
    const { orch } = setup();
    orch.updateSettings({ shortcuts: { 'task.new': ['Mod+Shift+N', 'Ctrl+Tab'], 'nav.sidebar': [], 'Bad Id': ['Mod+K'], '__proto__': ['Mod+K'], 'panel.tree': ['Mod+Shift+<script>'], 'panel.toggle': ['Mod+1', 'Mod+2', 'Mod+3', 'Mod+4', 'Mod+5'], 'flow.next-step': 'x' } as any });
    assert.deepEqual(orch.state().settings.shortcuts, { 'task.new': ['Mod+Shift+N', 'Ctrl+Tab'], 'nav.sidebar': [] });
    assert.equal(Object.getPrototypeOf(orch.state().settings.shortcuts), Object.prototype);
    // 按命令去掉、整个去掉；其它设置不受影响
    orch.updateSettings({ shortcuts: { 'task.new': null } as any });
    assert.deepEqual(orch.state().settings.shortcuts, { 'nav.sidebar': [] });
    orch.updateSettings({ shortcuts: 'nope' as any });
    assert.deepEqual(orch.state().settings.shortcuts, { 'nav.sidebar': [] });
    orch.updateSettings({ shortcuts: null as any });
    assert.equal(orch.state().settings.shortcuts, undefined);
  });

  it('stores only valid role colours', () => {
    const { orch } = setup();
    orch.updateSettings({ roleColors: { preset: 'ocean', plan: '#ABCDEF', work: 'red', review: '#12345', extra: 1 } as any });
    assert.deepEqual(orch.state().settings.roleColors, { preset: 'ocean', plan: '#abcdef' });
    // 不认识的配色不存；不是对象的忽略；空对象或 null = 恢复默认
    orch.updateSettings({ roleColors: { preset: 'nope', review: '#00ff00' } as any });
    assert.deepEqual(orch.state().settings.roleColors, { review: '#00ff00' });
    orch.updateSettings({ roleColors: 'x' as any });
    assert.deepEqual(orch.state().settings.roleColors, { review: '#00ff00' });
    orch.updateSettings({ roleColors: { preset: 'default' } });
    assert.equal(orch.state().settings.roleColors, undefined);
    orch.updateSettings({ roleColors: { work: '#111111' } });
    orch.updateSettings({ roleColors: null as any });
    assert.equal(orch.state().settings.roleColors, undefined);
    // 自定义分工的颜色
    orch.updateSettings({ customRoles: [{ id: 'c-abcd12', base: 'work', name: 'Docs', instructions: '', color: '#FF8800' }, { id: 'c-abcd13', base: 'plan', name: 'X', instructions: '', color: 'url(x)' }] as any });
    assert.equal(orch.state().settings.customRoles?.[0].color, '#ff8800');
    assert.equal('color' in (orch.state().settings.customRoles?.[1] ?? {}), false);
  });

  it('adds agents from the supported list and removes them completely', () => {
    const { orch } = setup();
    orch.updateSettings({ agents: ['cc', 'cx', 'ag', 'gm', 'zz' as AgentId, 'gm'] });
    assert.deepEqual(orch.state().settings.agents, ['cc', 'cx', 'ag', 'gm']);
    assert.ok(orch.state().agents.some((a) => a.id === 'gm'));
    orch.updateSettings({ disabledAgents: ['cx'], executor: 'cc', reviewer: 'cx' });
    // 删掉 cx：不再出现，停用记录和审查者也跟着清掉
    orch.updateSettings({ agents: ['cc', 'ag', 'gm'] });
    const st = orch.state();
    assert.ok(!st.agents.some((a) => a.id === 'cx'));
    assert.deepEqual(st.settings.disabledAgents, []);
    assert.notEqual(st.settings.reviewer, 'cx');
    // 删掉当前的执行者：换成还在的
    orch.updateSettings({ agents: ['ag', 'gm'] });
    assert.ok(['ag', 'gm'].includes(orch.state().settings.executor));
  });

  it('WorkBuddy without its command line shows as not found (no app-based setup offer)', () => {
    let cli: string | null = null;
    const orch = new Orchestrator({ run: fakeRunner(defaultScript).run, locate: (a) => (a === 'wb' ? cli : allFound(a)) });
    orch.updateSettings({ agents: ['cc', 'wb'] });
    const wb = () => orch.state().agents.find((a) => a.id === 'wb')!;
    assert.equal(wb().path, null);
    assert.equal(wb().health, 'missing');
    assert.equal(wb().source, undefined);
    assert.ok(!('setupApp' in wb()) && !('desktop' in wb()) && !('engineSource' in wb()));
    // 装好命令行后用它
    cli = '/fake/codebuddy';
    orch.detect();
    assert.ok(wb().path?.endsWith('codebuddy'));
    assert.equal(wb().source, 'cli');
  });

  it('keeps composer and notification preferences', () => {
    const { orch } = setup();
    const { orch: o0 } = setup();
    assert.equal(o0.state().settings.showTaskStatus, undefined);
    orch.updateSettings({ sendKey: 'mod-enter', notify: true, designFirst: true, showTaskStatus: false });
    const s = orch.state().settings;
    assert.equal(s.showTaskStatus, false);
    orch.updateSettings({ showTaskStatus: 'no' as any });
    assert.equal(orch.state().settings.showTaskStatus, false);
    assert.equal(s.sendKey, 'mod-enter');
    assert.equal(s.notify, true);
    assert.equal(s.designFirst, true);
    orch.updateSettings({ sendKey: 'bogus' as any });
    assert.equal(orch.state().settings.sendKey, 'mod-enter');
  });

  it('keeps the step label shape and the other canvas settings beside it', () => {
    const { orch } = setup();
    assert.equal(pillShapeOf(orch.state().settings), 'pill', 'pill by default');
    orch.updateSettings({ canvas: { edgeStyle: 'curve' } as any });
    orch.updateSettings({ canvas: { pillShape: 'rounded' } as any });
    assert.equal(orch.state().settings.canvas?.pillShape, 'rounded');
    assert.equal(orch.state().settings.canvas?.edgeStyle, 'curve', 'setting the shape keeps the arrow style');
    assert.equal(pillShapeOf(orch.state().settings), 'rounded');
    orch.updateSettings({ canvas: { pillShape: 'hexagon' } as any });
    assert.equal(orch.state().settings.canvas?.pillShape, 'rounded', 'unknown shapes are ignored');
    orch.updateSettings({ canvas: { edgeStyle: 'elbow' } as any });
    assert.equal(orch.state().settings.canvas?.pillShape, 'rounded', 'setting the arrow style keeps the shape');
    orch.updateSettings({ canvas: { pillShape: 'pill' } as any });
    assert.equal(pillShapeOf(orch.state().settings), 'pill');
  });

  it('runs each agent with its chosen model and records it on the message', async () => {
    const seen: Call[] = [];
    const fake = fakeRunner((c) => { seen.push(c); return defaultScript(c); });
    const models: Record<string, unknown>[] = [];
    const orch = new Orchestrator({
      run: (agent, prompt, o) => { models.push({ agent, model: o.model, effort: o.effort }); return fake.run(agent, prompt, o); },
      locate: allFound,
    });
    orch.updateSettings({ models: { cc: { model: 'opus', effort: 'high' }, cx: { model: 'bad model; rm -rf', effort: 'low' } } });
    assert.deepEqual(orch.state().settings.models.cx, { model: '', effort: 'low' }, 'unsafe model names are dropped');

    const t = await orch.createTask(makeRepo());
    await orch.send(t.id, 'task', 'cc', 'cx');
    assert.deepEqual(models, [{ agent: 'cc', model: 'opus', effort: 'high' }, { agent: 'cx', model: undefined, effort: 'low' }]);
    const [exec] = agentMsgs(t);
    assert.deepEqual([exec.model, exec.effort], ['opus', 'high']);
    orch.updateSettings({ models: { cc: { model: '', effort: '' }, cx: { model: '', effort: '' } } });
  });

  it('passes ultracode to Claude Code only, from settings or from a flow step', async () => {
    const fake = fakeRunner(defaultScript);
    const opts: Record<string, unknown>[] = [];
    const orch = new Orchestrator({
      run: (agent, prompt, o) => { opts.push({ agent, ultracode: o.ultracode }); return fake.run(agent, prompt, o); },
      locate: allFound,
    });
    orch.updateSettings({ models: { cc: { model: '', effort: '', ultracode: true }, cx: { model: '', effort: '', ultracode: true } } });
    assert.equal(orch.state().settings.models.cc?.ultracode, true);
    const t = await orch.createTask(makeRepo());
    await orch.send(t.id, 'task', 'cc', 'cx');
    assert.deepEqual(opts, [{ agent: 'cc', ultracode: true }, { agent: 'cx', ultracode: undefined }], 'only Claude Code gets it');
    const [exec, review] = agentMsgs(t);
    assert.equal(exec.ultracode, true);
    assert.equal(review.ultracode, undefined);

    orch.updateSettings({ models: { cc: { model: '', effort: '' }, cx: { model: '', effort: '' } } });
    opts.length = 0;
    await orch.runFlow(t.id, 'again', [{ nodeId: 'w', agent: 'cc', role: 'work', model: '', effort: '', fast: false, ultracode: true }], { source: 'manual', name: 'Solo' });
    assert.deepEqual(opts, [{ agent: 'cc', ultracode: true }], 'a flow step turns it on');
  });

  it('saves tasks and reloads them, marking interrupted jobs as stopped', async () => {
    const { orch, fake } = setup((c) => ({ ...defaultScript(c), hold: true }));
    const t = await orch.createTask(makeRepo());
    void orch.send(t.id, 'saved task', 'cc', null);
    await waitFor(() => fake.calls.length === 1);
    await new Promise((r) => setTimeout(r, 600)); // 保存是延迟合并的

    const reloaded = new Orchestrator({ run: fakeRunner(defaultScript).run, locate: allFound });
    const copy = reloaded.task(t.id)!;
    assert.equal(copy.title, 'saved task');
    assert.equal(agentMsgs(copy)[0].status, 'stopped');
    fake.releaseAll();
  });

  it('deletes a task', async () => {
    const { orch } = setup();
    const t = await orch.createTask(makeRepo());
    orch.deleteTask(t.id);
    assert.equal(orch.task(t.id), undefined);
  });
});

describe('flows', () => {
  it('plans read-only, works, then loops back when the review fails', async () => {
    let reviews = 0;
    const { orch, fake } = setup((c) => {
      if (c.write) return { text: 'did it', edit: { 'refund.js': `x ${Date.now()}\n` } };
      if (c.prompt.includes('```diff')) { reviews++; return { text: reviews === 1 ? REVIEW_JSON : '```json\n{"verdict":"pass","summary":"good","items":[]}\n```' }; }
      return { text: '1. do it' };
    });
    const t = await orch.createTask(makeRepo());
    await orch.runFlow(t.id, 'task', [
      { nodeId: 'p', agent: 'cc', role: 'plan', model: 'fable', effort: '', fast: false },
      { nodeId: 'w', agent: 'cx', role: 'work', model: '', effort: '', fast: false },
      { nodeId: 'r', agent: 'cc', role: 'review', model: '', effort: '', fast: false, loopTo: 1 },
    ], { source: 'manual' });
    assert.deepEqual(fake.calls.map((c) => [c.agent, c.write]), [['cc', false], ['cx', true], ['cc', false], ['cx', true], ['cc', false]]);
    assert.match(fake.calls[1].prompt, /1\. do it/, 'the worker gets the plan from the other agent');
    assert.match(fake.calls[3].prompt, /null key/, 'the loop sends the review back');
    assert.ok(notes(t).includes('note.loop'));
    const last = agentMsgs(t).at(-1)!;
    assert.equal(last.review?.verdict, 'pass');
    assert.equal(last.review?.summary, 'good');
    assert.equal(t.messages.filter((m) => m.kind === 'flow').length, 1);
  });

  it('pauses on a question and continues the flow after the answer', async () => {
    let asked = false;
    const { orch, fake } = setup((c) => {
      if (c.write && !asked) { asked = true; return { text: 'Which style?\n```aga-question\n{"question":"Which style?","options":["A","B"]}\n```' }; }
      return defaultScript(c);
    });
    const t = await orch.createTask(makeRepo());
    await orch.send(t.id, 'task', 'cc', 'cx');
    assert.equal(fake.calls.length, 1, 'review waits for the answer');
    const q = agentMsgs(t)[0];
    assert.equal(q.question?.options.length, 2);
    assert.equal(q.text, 'Which style?');
    await orch.answer(t.id, q.id, 'B');
    assert.deepEqual(fake.calls.map((c) => [c.agent, c.write, c.prompt]).slice(1).map((x) => x.slice(0, 2)), [['cc', true], ['cx', false]]);
    assert.equal(fake.calls[1].prompt, 'B');
  });

  it('stamps messages with their run, keeps the flow live between steps, and keeps later plain runs apart', async () => {
    let hold = true;
    const { orch, fake } = setup((c) => ({ ...defaultScript(c), hold }));
    const t = await orch.createTask(makeRepo());
    const p = orch.runFlow(t.id, 'task', [
      { nodeId: 'p', agent: 'cc', role: 'plan', model: '', effort: '', fast: false },
      { nodeId: 'w', agent: 'cx', role: 'work', model: '', effort: '', fast: false },
    ], { source: 'manual' });
    const flow = () => t.messages.find((m) => m.kind === 'flow') as FlowMessage;
    await waitFor(() => fake.calls.length === 1);
    assert.equal(flow().live, true);
    fake.releaseAll();
    await waitFor(() => fake.calls.length === 2);
    assert.equal(flow().live, true, 'still live when the next step starts');
    hold = false;
    fake.releaseAll();
    await p;
    assert.equal(flow().live, false);
    assert.deepEqual(agentMsgs(t).map((m) => [m.step, m.flowId]), [[0, flow().id], [1, flow().id]]);
    // 之后的普通“做”：没有流程概览，有自己的 id，不算进上面的流程
    await orch.send(t.id, 'more', 'cc', null);
    assert.equal(t.messages.filter((m) => m.kind === 'flow').length, 1);
    const plain = agentMsgs(t).at(-1)!;
    assert.ok(plain.flowId && plain.flowId !== flow().id);
    assert.equal(plain.step, undefined);
  });

  it('tags step 0 in a one-step flow and is not live while waiting for an answer', async () => {
    let asked = false;
    const { orch } = setup((c) => {
      if (c.write && !asked) { asked = true; return { text: 'Which?\n```aga-question\n{"question":"Which?","options":["A","B"]}\n```' }; }
      return defaultScript(c);
    });
    const t = await orch.createTask(makeRepo());
    await orch.runFlow(t.id, 'task', [{ nodeId: 'w', agent: 'cc', role: 'work', model: '', effort: '', fast: false }], { source: 'manual', name: 'Solo' });
    const flow = t.messages.find((m) => m.kind === 'flow') as FlowMessage;
    const q = agentMsgs(t)[0];
    assert.equal(q.step, 0);
    assert.equal(q.flowId, flow.id);
    assert.equal(flow.live, false, 'waiting for the user is not running');
    assert.equal(t.paused?.flowId, flow.id);
    await orch.answer(t.id, q.id, 'A');
    const after = agentMsgs(t).at(-1)!;
    assert.equal(after.step, 0);
    assert.equal(after.flowId, flow.id, 'the answer continues the same run');
    assert.equal(flow.live, false);
  });

  it('counts usage per agent and resets it', async () => {
    const { orch } = setup();
    const t = await orch.createTask(makeRepo());
    await orch.send(t.id, 'task', 'cc', null);
    assert.equal(orch.state().usage.cc!.runs >= 1, true);
    orch.resetUsage('cc');
    assert.equal(orch.state().usage.cc!.runs, 0);
  });

  it('keeps subagent usage apart on the step but counts it in the account totals', async () => {
    const { orch } = setup((c) => ({ ...defaultScript(c), usage: { inputTokens: 10, outputTokens: 5, cachedTokens: 1 }, subUsage: { inputTokens: 100, outputTokens: 50, cachedTokens: 0 } }));
    orch.resetUsage('cx');
    const t = await orch.createTask(makeRepo());
    await orch.send(t.id, 'task', 'cx', null);
    const m = agentMsgs(orch.task(t.id)!).find((x) => x.agent === 'cx')!;
    assert.deepEqual(m.usage, { inputTokens: 10, outputTokens: 5, cachedTokens: 1 });
    assert.deepEqual(m.usageSub, { inputTokens: 100, outputTokens: 50, cachedTokens: 0 });
    const u = orch.state().usage.cx!;
    assert.equal(u.inputTokens, 110);
    assert.equal(u.outputTokens, 55);
  });

  it('creates a project folder and lists it', async () => {
    const { orch } = setup();
    const parent = tempDir();
    const p = await orch.createProject(parent, 'demo', false);
    assert.equal(p.exists, true);
    assert.ok(orch.state().settings.projects.includes(p.agentCwd));
    await assert.rejects(orch.createProject(parent, 'demo', false), /already-exists/);
    await assert.rejects(orch.createProject(parent, '../x', false), /bad-name/);
  });
});

describe('saved flow reference', () => {
  const W = (agent: AgentId) => ({ agent, role: 'work' as const, model: '', effort: '', fast: false });
  const R = (agent: AgentId) => ({ agent, role: 'review' as const, model: '', effort: '', fast: false });

  it('records which saved flow a run used; unsaved and routed flows have none', async () => {
    const { orch } = setup();
    const t = await orch.createTask(makeRepo());
    const flowMsgs = () => t.messages.filter((m): m is FlowMessage => m.kind === 'flow');
    // 已保存的流程（只有一步也显示概览，记下 id）
    const saved = orch.saveFlow({ ...flowFromSteps([W('cc')], 'Mine', 2, 'en'), id: 'saved-1', name: 'Mine', autoName: false });
    await orch.sendWithFlow(t.id, 'one', saved, 'manual');
    assert.equal(flowMsgs().length, 1);
    assert.equal(flowMsgs()[0].ref, 'saved-1');
    assert.equal(flowMsgs()[0].name, 'Mine');
    // 画了没保存的：没有 ref；“一个做、一个审”照旧不显示概览
    await orch.sendWithFlow(t.id, 'two', { ...flowFromSteps([W('cx'), R('cc')], '', 2, 'en'), id: 'draft-1' }, 'manual');
    assert.equal(flowMsgs().length, 1);
    await orch.sendWithFlow(t.id, 'three', { ...flowFromSteps([W('cx'), W('cc')], '', 2, 'en'), id: 'draft-2' }, 'manual');
    assert.equal(flowMsgs().length, 2);
    assert.equal(flowMsgs()[1].ref, undefined);
    // 识别出来的流程（不在流程库里）
    await orch.sendWithFlow(t.id, 'four', { ...flowFromSteps([W('cx'), R('cc')], '', 2, 'en'), id: 'route-1' }, 'auto');
    assert.equal(flowMsgs()[2].source, 'auto');
    assert.equal(flowMsgs()[2].ref, undefined);
  });
});

describe('next-step suggestions', () => {
  it('strips the aga-next block from the reply and stores it', async () => {
    const { orch, fake } = setup((c) => (c.write ? { text: 'Done.\n\n```aga-next\n给这个函数补测试\n```' } : { text: 'ok' }));
    const t = await orch.createTask(makeRepo());
    await orch.send(t.id, 'fix it', 'cx', null);
    const m = agentMsgs(orch.task(t.id)!).find((x) => x.role === 'exec')!;
    assert.equal(m.text, 'Done.');
    assert.equal(m.suggestion, '给这个函数补测试');
    assert.ok(fake.calls.length >= 1);
  });

  it('parseNext keeps only the first line and ignores replies without a block', async () => {
    const { parseNext } = await import('../server/prompts.ts');
    assert.equal(parseNext('no block'), null);
    assert.deepEqual(parseNext('A\n```aga-next\n"Run the tests"\nextra\n```'), { suggestion: 'Run the tests', text: 'A' });
  });
});

describe('wsl projects', () => {
  it('runs the agent found in the distro, inside the Linux path, without app projects', async () => {
    const fake = fakeRunner(defaultScript);
    const env = { kind: 'wsl' as const, distro: 'Ubuntu', path: '/home/me/app' };
    const orch = new Orchestrator({
      run: fake.run, locate: allFound,
      wsl: { envOf: () => env, agents: async () => ({ paths: { cc: '/home/me/.claude/remote/ccd-cli/2.1', cx: '/usr/bin/codex' }, at: 0 }) },
    });
    const t = await orch.createTask(makeRepo());
    assert.deepEqual(orch.task(t.id)!.env, env);
    await orch.send(t.id, 'hi', 'cc', 'cx');
    const [a, b] = fake.calls;
    assert.equal(a.exe, '/home/me/.claude/remote/ccd-cli/2.1');
    assert.deepEqual(a.env, env);
    assert.equal(a.agentCwd, '/home/me/app');
    assert.equal(b.exe, '/usr/bin/codex');
    assert.equal(b.projectId, undefined);
    // 发行版里没有 Antigravity：报错，不退回 Windows 版
    await orch.send(t.id, 'again', 'ag', null);
    const last = agentMsgs(orch.task(t.id)!).at(-1)!;
    assert.equal(last.error, 'wsl-missing');
    assert.equal(fake.calls.length, 2);
  });

  it('parses WSL paths and wraps commands for wsl.exe', async () => {
    const { parseWslUnc, wslCommand, wslUnc } = await import('../server/wsl.ts');
    assert.deepEqual(parseWslUnc('\\\\wsl.localhost\\Ubuntu\\home\\me\\app\\'), { kind: 'wsl', distro: 'Ubuntu', path: '/home/me/app' });
    assert.deepEqual(parseWslUnc('\\\\wsl$\\Ubuntu-20.04'), { kind: 'wsl', distro: 'Ubuntu-20.04', path: '/' });
    assert.equal(parseWslUnc('C:\\Users\\me'), null);
    const env = { kind: 'wsl' as const, distro: 'Other-Distro', path: '/home/me/app' };
    const c = wslCommand(env, '/usr/bin/codex', ['app-server']);
    assert.equal(c.cmd, 'wsl.exe');
    assert.deepEqual(c.args.slice(0, 4), ['-d', 'Other-Distro', '--cd', '/home/me/app']);
    assert.deepEqual(c.args.slice(-2), ['/usr/bin/codex', 'app-server']);
    assert.equal(wslUnc(env), '\\\\wsl.localhost\\Other-Distro\\home\\me\\app');
  });
});

describe('attachments', () => {
  it('saves uploads inside the project (git-ignored), sends them with the next message, and passes images to the engine', async () => {
    const { orch, fake } = setup(() => ({ text: 'ok' }));
    const repo = makeRepo();
    const t = await orch.createTask(repo);
    const img = await orch.addAttachment(t.id, 'image.png', Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const doc = await orch.addAttachment(t.id, '../../evil name.pdf', Buffer.from('%PDF'));
    assert.match(img.path, /^\.aga\/attachments\/\w+-image\.png$/);
    assert.ok(!doc.path.includes('..') && doc.name === 'evil name.pdf');
    assert.ok(img.image && !doc.image);
    const { existsSync, readFileSync } = await import('node:fs');
    assert.equal(readFileSync(join(repo, '.aga/.gitignore'), 'utf8'), '*\n');
    assert.equal(execSync('git status --porcelain', { cwd: repo }).toString().trim(), '');
    // 移除一个，剩下的随消息发出
    const extra = await orch.addAttachment(t.id, 'notes.txt', Buffer.from('x'));
    await orch.removeAttachment(t.id, extra.id);
    assert.ok(!existsSync(join(repo, extra.path)));
    await orch.send(t.id, '', 'cc', null);
    const task = orch.task(t.id)!;
    const um = task.messages.find((m) => m.kind === 'user')!;
    assert.deepEqual(um.kind === 'user' && um.attachments?.map((a) => a.name), ['image.png', 'evil name.pdf']);
    assert.ok(task.attachments!.every((a) => a.sentIn === um.id));
    assert.match(fake.calls[0].prompt, /\.aga\/attachments\/\w+-evil name\.pdf/);
    assert.equal(fake.calls[0].images?.length, 1);
    assert.match(fake.calls[0].images![0].local, /image\.png$/);
    // 发出后不能再删
    await orch.removeAttachment(t.id, img.id);
    assert.ok(existsSync(join(repo, img.path)));
  });
});

describe('task titles', () => {
  it('uses the title block from the first run, strips it, and stops asking afterwards', async () => {
    const { orch, fake } = setup((c) => (c.write ? { text: 'Done.\n\n```aga-title\n"退款金额取整修复"\n```' } : { text: 'ok' }));
    const t = await orch.createTask(makeRepo());
    await orch.send(t.id, '帮我看看 refund.js 里面那个金额有时候会多一分钱的问题然后修一下', 'cc', null);
    const task = orch.task(t.id)!;
    assert.equal(task.title, '退款金额取整修复');
    assert.equal(task.titled, true);
    assert.equal(agentMsgs(task).find((x) => x.role === 'exec')!.text, 'Done.');
    assert.match(fake.calls[0].instructions ?? '', /aga-title/);
    await orch.send(t.id, 'again', 'cc', null);
    assert.doesNotMatch(fake.calls.at(-1)!.instructions ?? '', /aga-title/);
    assert.equal(orch.task(t.id)!.title, '退款金额取整修复');
  });

  it('keeps the prompt as a fallback title when no block comes back', async () => {
    const { orch } = setup(() => ({ text: 'ok' }));
    const t = await orch.createTask(makeRepo());
    await orch.send(t.id, 'fix the refund bug', 'cc', null);
    assert.equal(orch.task(t.id)!.title, 'fix the refund bug');
    assert.ok(!orch.task(t.id)!.titled);
  });
});

describe('touched files', () => {
  it('records files the run created or changed, new ones first', async () => {
    const { orch } = setup((c) => (c.write ? { text: 'done', edit: { 'refund.js': 'changed\n', 'report.md': '# hi\n' } } : { text: 'ok' }));
    const t = await orch.createTask(makeRepo());
    await new Promise((r) => setTimeout(r, 20));
    await orch.send(t.id, 'write a report', 'cc', null);
    const m = agentMsgs(orch.task(t.id)!).find((x) => x.role === 'exec')!;
    assert.deepEqual(m.files?.map((f) => [f.path, f.status]), [['report.md', 'new'], ['refund.js', 'modified']]);
  });

  it('touchedFiles compares size and mtime', async () => {
    const { touchedFiles } = await import('../server/files.ts');
    const before = [{ path: 'a', size: 1, mtime: 1 }, { path: 'b', size: 1, mtime: 1 }];
    const after = [{ path: 'a', size: 1, mtime: 1 }, { path: 'b', size: 1, mtime: 2 }, { path: 'c', size: 3, mtime: 3 }];
    assert.deepEqual(touchedFiles(before, after), [{ path: 'c', size: 3, status: 'new' }, { path: 'b', size: 1, status: 'modified' }]);
  });
});

describe('codex linked projects', () => {
  it('runs without a project until the folder is in a Codex-app project, then links and moves sessions', async () => {
    const projects: { id: string; name: string; roots: string[]; linked: boolean }[] = [];
    const moves: { threads: string[]; projectId: string }[] = [];
    const fake = fakeRunner(defaultScript);
    const orch = new Orchestrator({
      run: fake.run, locate: allFound, syncApps: false,
      codex: { list: async () => projects, move: async (threads, projectId) => { moves.push({ threads, projectId }); return threads.length; } },
    });
    orch.updateSettings({ codexLinkedProjects: true });
    const t = await orch.createTask(makeRepo());
    // 只有本地项目（没关联 ChatGPT）：不用它
    projects.push({ id: 'local-1', name: 'demo', roots: [t.agentCwd], linked: false });
    await orch.send(t.id, 'hi', 'cx', null);
    assert.equal(fake.calls.at(-1)!.projectId, undefined);
    assert.equal((await orch.codexLink(t.agentCwd, true)).linked, false);

    // 用户在 Codex 应用里建了项目
    projects.push({ id: 'cloud-1', name: 'demo', roots: [t.agentCwd.toUpperCase()], linked: true });
    const link = await orch.syncProject(t.agentCwd);
    assert.equal(link.codex?.linked, true);
    assert.equal(link.codex?.projectId, 'cloud-1');
    assert.equal(link.codex?.moved, 1);
    assert.deepEqual(moves, [{ threads: ['cx-session'], projectId: 'cloud-1' }]);
    assert.ok(orch.state().codexLinked.includes(t.agentCwd));

    await orch.send(t.id, 'again', 'cx', null);
    assert.equal(fake.calls.at(-1)!.projectId, 'cloud-1');
    // 再同步不会重复移动
    assert.equal((await orch.syncProject(t.agentCwd)).codex?.moved, undefined);
  });

  it('with the setting off, prefers a linked project but falls back to the local one', async () => {
    const { findCodexProject } = await import('../server/app-projects.ts');
    const list = [
      { id: 'a', name: 'x', roots: ['C:\\code\\x'], linked: false },
      { id: 'b', name: 'x', roots: ['c:/code/x/'], linked: true },
    ];
    assert.equal(findCodexProject(list, 'C:\\code\\x')?.id, 'b');
    assert.equal(findCodexProject([list[0]], 'C:\\code\\x')?.id, 'a');
    assert.equal(findCodexProject([list[0]], 'C:\\code\\x', true), undefined);
  });
});

describe('file annotations', () => {
  it('sends pending annotations with the next message and marks them sent', async () => {
    const { orch, fake } = setup();
    const t = await orch.createTask(makeRepo());
    orch.addAnnotation(t.id, { path: 'report.pdf', page: 2, quote: 'old title', comment: 'make the title shorter', rects: [{ x: 0.1, y: 0.2, w: 0.3, h: 0.02 }] });
    const b = orch.addAnnotation(t.id, { path: 'a.ts', line: 7, comment: 'rename this' });
    orch.removeAnnotation(t.id, b.id);
    assert.throws(() => orch.addAnnotation(t.id, { path: '../x', comment: 'x' }), /bad-request/);
    await orch.send(t.id, '', 'cc', null);
    assert.match(fake.calls[0].prompt, /report\.pdf.*第 2 页.*old title.*make the title shorter/s);
    assert.doesNotMatch(fake.calls[0].prompt, /rename this/);
    const user = t.messages.find((m) => m.kind === 'user') as any;
    assert.equal(user.annotations.length, 1);
    assert.ok(t.annotations!.every((a) => a.sentIn === user.id));
    await assert.rejects(orch.send(t.id, '', 'cc', null), /bad-request/, 'nothing to send');
  });
});

describe('editing files', () => {
  it('saves text, keeps CRLF, refuses stale writes and non-text files', async () => {
    const { saveTextFile, previewFile } = await import('../server/files.ts');
    const { writeFileSync: w, readFileSync: r } = await import('node:fs');
    const dir = tempDir();
    w(join(dir, 'a.tex'), 'line1\r\nline2\r\n');
    w(join(dir, 'doc.pdf'), '%PDF-1.4');
    const p = previewFile(dir, 'a.tex');
    const saved = saveTextFile(dir, 'a.tex', 'line1\nchanged\n', p.mtime);
    assert.equal(r(join(dir, 'a.tex'), 'utf8'), 'line1\r\nchanged\r\n', 'keeps CRLF');
    await new Promise((res) => setTimeout(res, 15));
    w(join(dir, 'a.tex'), 'agent edit\r\n');
    assert.throws(() => saveTextFile(dir, 'a.tex', 'mine', saved.mtime), /changed-on-disk/);
    saveTextFile(dir, 'a.tex', 'mine\n');
    assert.equal(r(join(dir, 'a.tex'), 'utf8'), 'mine\r\n', 'force save without mtime');
    assert.throws(() => saveTextFile(dir, 'doc.pdf', 'x'), /not-editable/);
    assert.throws(() => saveTextFile(dir, '../outside.txt', 'x'));
  });
});

describe('duplicate, rename and pin', () => {
  let repo: string;
  before(() => { repo = makeRepo(); });

  it('copies the history and forks each session the first time the copy runs', async () => {
    const { orch, fake } = setup((c) => ({ text: 'ok', session: c.fork ? `${c.agent}-fork` : `${c.agent}-session` }));
    const t = await orch.createTask(repo);
    await orch.send(t.id, 'first', 'cc', null);
    const copy = orch.duplicateTask(t.id);
    assert.notEqual(copy.id, t.id);
    assert.equal(copy.messages.length, t.messages.length);
    assert.deepEqual(copy.forked, ['cc']);

    await orch.send(copy.id, 'second', 'cc', null);
    assert.deepEqual([fake.calls[1].resume, fake.calls[1].fork], ['cc-session', true]);
    assert.equal(copy.sessions.cc, 'cc-fork');
    assert.deepEqual(copy.forked, []);
    assert.equal(t.sessions.cc, 'cc-session', 'the original keeps its own session');

    await orch.send(copy.id, 'third', 'cc', null);
    assert.deepEqual([fake.calls[2].resume, fake.calls[2].fork], ['cc-fork', false]);
  });

  it('renames and pins', async () => {
    const { orch } = setup();
    const t = await orch.createTask(repo);
    orch.updateTask(t.id, { title: '  new   name ', pinned: true });
    const s = orch.state().tasks.find((x) => x.id === t.id)!;
    assert.deepEqual([s.title, s.pinned], ['new name', true]);
    orch.updateTask(t.id, { pinned: false, title: '   ' });
    const s2 = orch.state().tasks.find((x) => x.id === t.id)!;
    assert.deepEqual([s2.title, s2.pinned], ['new name', undefined]);
  });
});

describe('review goals and parallel branches', () => {
  const W = (nodeId: string, agent: AgentId, extra: object = {}) => ({ nodeId, agent, role: 'work' as const, model: '', effort: '', fast: false, ...extra });
  const R = (nodeId: string, agent: AgentId, extra: object = {}) => ({ nodeId, agent, role: 'review' as const, model: '', effort: '', fast: false, ...extra });
  const goal = (a0: string, a1: string) => ({ goal: 'works offline', levels: [{ name: 'Not met', desc: '', action: a0 }, { name: 'Met', desc: '', action: a1 }] });
  const leveled = (level: number) => `\`\`\`json\n{"verdict":"${level ? 'pass' : 'changes'}","level":${level},"summary":"rated ${level}","items":[]}\n\`\`\``;

  it('loops back on a low level and continues once the goal is met', async () => {
    let reviews = 0;
    const { orch, fake } = setup((c) => (c.write ? defaultScript(c) : { text: leveled(reviews++ === 0 ? 0 : 1) }));
    orch.updateSettings({ lang: 'en' });
    const t = await orch.createTask(makeRepo());
    await orch.runFlow(t.id, 'task', [W('w', 'cx'), R('r', 'cc', { goal: goal('loop', 'continue') })], { source: 'manual', maxLoops: 2 });
    assert.deepEqual(fake.calls.map((c) => [c.agent, c.write]), [['cx', true], ['cc', false], ['cx', true], ['cc', false]]);
    assert.match(fake.calls[1].prompt, /works offline/, 'the reviewer sees the goal and its levels');
    assert.match(fake.calls[2].prompt, /rated 0/, 'with no items, the summary is sent back to fix');
    const rv = agentMsgs(t).filter((m) => m.review).map((m) => [m.review!.levelName, m.review!.action]);
    assert.deepEqual(rv, [['Not met', 'loop'], ['Met', 'continue']]);
  });

  it('stops the flow when the level says stop', async () => {
    const { orch, fake } = setup((c) => (c.write ? defaultScript(c) : { text: leveled(0) }));
    orch.updateSettings({ lang: 'en' });
    const t = await orch.createTask(makeRepo());
    await orch.runFlow(t.id, 'task', [W('w', 'cx'), R('r', 'cc', { goal: goal('stop', 'continue') }), W('w2', 'ag')], { source: 'manual' });
    assert.deepEqual(fake.calls.map((c) => c.agent), ['cx', 'cc'], 'the step after the review never runs');
    assert.ok(notes(t).includes('note.flowStopped'));
  });

  it('asks the user when the level says ask, then redoes or continues as answered', async () => {
    const { orch, fake } = setup((c) => (c.write ? defaultScript(c) : { text: leveled(0) }));
    orch.updateSettings({ lang: 'en' });
    const t = await orch.createTask(makeRepo());
    await orch.runFlow(t.id, 'task', [W('w', 'cx'), R('r', 'cc', { goal: goal('ask', 'continue') }), W('w2', 'cc')], { source: 'manual', maxLoops: 3 });
    assert.equal(fake.calls.length, 2);
    const q = agentMsgs(t).at(-1)!;
    assert.deepEqual(q.question?.options.map((o) => o.label), ['Redo', 'Continue', 'Stop here']);
    await orch.answer(t.id, q.id, q.question!.options[0].label);
    assert.deepEqual(fake.calls.map((c) => c.agent), ['cx', 'cc', 'cx', 'cc'], 'redo goes back to the builder and reviews again');
    const q2 = agentMsgs(t).at(-1)!;
    await orch.answer(t.id, q2.id, q2.question!.options[1].label);
    assert.deepEqual(fake.calls.map((c) => [c.agent, c.write]), [['cx', true], ['cc', false], ['cx', true], ['cc', false], ['cc', true]], 'continue runs the next step');
  });

  it('runs parallel builders in separate worktrees and applies the version the reviewer picks', async () => {
    const repo = makeRepo();
    writeFileSync(join(repo, 'wip.txt'), 'uncommitted\n');
    const seen: Record<string, string> = {};
    const { orch, fake } = setup((c) => {
      if (c.write) {
        seen[c.agent] = c.cwd;
        return { text: `${c.agent} version`, edit: { 'refund.js': `// by ${c.agent}\n` } };
      }
      return { text: '```json\n{"verdict":"pass","pick":"B","summary":"B is cleaner","items":[]}\n```' };
    });
    orch.updateSettings({ lang: 'en' });
    const t = await orch.createTask(repo);
    await orch.runFlow(t.id, 'task', [W('a', 'cc', { group: 0 }), W('b', 'cx', { group: 0 }), R('r', 'cc')], { source: 'manual' });
    assert.notEqual(seen.cc, repo);
    assert.notEqual(seen.cx, repo);
    assert.notEqual(seen.cc, seen.cx, 'each builder has its own copy');
    assert.match(fake.calls[2].prompt, /Version A[\s\S]*Version B/, 'the reviewer compares both versions');
    assert.match(fake.calls[2].prompt, /by cx/);
    const { readFileSync, existsSync } = await import('node:fs');
    assert.equal(readFileSync(join(repo, 'refund.js'), 'utf8'), '// by cx\n', 'version B is applied');
    assert.equal(readFileSync(join(repo, 'wip.txt'), 'utf8'), 'uncommitted\n', 'uncommitted work is kept');
    assert.ok(!existsSync(seen.cc) && !existsSync(seen.cx), 'worktrees are removed');
    assert.equal(agentMsgs(t).at(-1)!.review?.pick, 1);
    assert.ok(notes(t).includes('note.branchPicked'));
    assert.deepEqual(agentMsgs(t).filter((m) => m.branch).map((m) => m.branch), [{ index: 0, of: 2 }, { index: 1, of: 2 }]);
  });

  it('cleans up its own worktrees even when an older run is still paused on a question', async () => {
    const seen: string[] = [];
    let asked = false;
    const { orch } = setup((c) => {
      if (!asked && c.write) { asked = true; return { text: 'Which?\n```aga-question\n{"question":"Which?","options":["A","B"]}\n```' }; }
      if (c.write) { seen.push(c.cwd); return { text: 'ok', edit: { 'refund.js': `// ${c.agent}\n` } }; }
      return { ok: false, error: 'boom' };
    });
    orch.updateSettings({ lang: 'en' });
    const repo = makeRepo();
    const t = await orch.createTask(repo);
    await orch.runFlow(t.id, 'ask first', [W('q', 'cc')], { source: 'manual' });
    assert.ok(t.paused, 'the first run waits for an answer');
    // 不回答，直接开新的运行：两个并行执行者，审查者出错
    await orch.runFlow(t.id, 'task', [W('a', 'cc', { group: 0 }), W('b', 'cx', { group: 0 }), R('r', 'cc')], { source: 'manual' });
    const { existsSync } = await import('node:fs');
    assert.equal(seen.length, 2);
    assert.ok(seen.every((d) => d !== repo && !existsSync(d)), 'worktrees of the failed run are removed');
  });

  it('keeps the chosen parallel branch across a restart, so a redo only reruns that branch', async () => {
    const review = '```json\n{"verdict":"changes","level":0,"pick":"B","summary":"rated 0","items":[]}\n```';
    const script = (c: Call): Script => (c.write ? { text: `${c.agent} version`, edit: { 'refund.js': `// by ${c.agent} ${Date.now()}\n` } } : { text: review });
    const { orch } = setup(script);
    orch.updateSettings({ lang: 'en' });
    const repo = makeRepo();
    const t = await orch.createTask(repo);
    await orch.runFlow(t.id, 'task', [W('a', 'cc', { group: 0 }), W('b', 'cx', { group: 0 }), R('r', 'cc', { goal: goal('ask', 'continue') })], { source: 'manual', maxLoops: 3 });
    assert.equal(t.paused?.winner?.nodeId, 'b');
    assert.ok(t.paused?.decision?.fix?.items.length, 'the combined fix is saved with the pause');
    await new Promise((r) => setTimeout(r, 600)); // 保存是延迟合并的

    const fake2 = fakeRunner(script);
    const reloaded = new Orchestrator({ run: fake2.run, locate: allFound });
    const copy = reloaded.task(t.id)!;
    const q = agentMsgs(copy).at(-1)!;
    await reloaded.answer(t.id, q.id, 'Redo');
    assert.deepEqual(fake2.calls.map((c) => [c.agent, c.write]), [['cx', true], ['cc', false]], 'only the chosen branch fixes, then the review runs again');
    assert.equal(fake2.calls[0].cwd, copy.cwd, 'the fix happens in the working tree');
    assert.match(fake2.calls[0].prompt, /Your version was chosen[\s\S]*rated 0/);
  });

  it('reports a project as busy while a task runs in it', async () => {
    const { orch, fake } = setup((c) => ({ ...defaultScript(c), hold: true }));
    const repo = makeRepo();
    const t = await orch.createTask(repo);
    assert.equal(orch.busyIn(t.cwd), false);
    const done = orch.send(t.id, 'task', 'cc', null);
    await waitFor(() => fake.calls.length === 1);
    assert.equal(orch.busyIn(t.cwd), true);
    assert.equal(orch.busyIn(tempDir()), false, 'other projects are not affected');
    fake.releaseAll();
    await done;
    assert.equal(orch.busyIn(t.cwd), false);
  });

  it('runs parallel builders one after another when the project is not a git repo', async () => {
    const dir = tempDir('aga-plain-');
    const { orch, fake } = setup((c) => (c.write ? { text: 'ok', edit: { 'a.txt': c.agent } } : { text: 'answer' }));
    orch.updateSettings({ lang: 'en' });
    const t = await orch.createTask(dir);
    await orch.runFlow(t.id, 'task', [W('a', 'cc', { group: 0 }), W('b', 'cx', { group: 0 })], { source: 'manual' });
    assert.ok(notes(t).includes('note.parallelSequential'));
    assert.deepEqual(fake.calls.map((c) => [c.agent, c.cwd]), [['cc', dir], ['cx', dir]]);
  });
});

describe('stop and resume', () => {
  const P = (agent: AgentId) => ({ nodeId: 'p', agent, role: 'plan' as const, model: '', effort: '', fast: false });
  const Wk = (agent: AgentId) => ({ nodeId: 'w', agent, role: 'work' as const, model: '', effort: '', fast: false });
  const Rv = (agent: AgentId) => ({ nodeId: 'r', agent, role: 'review' as const, model: '', effort: '', fast: false });

  it('continues a stopped flow from the stopped step in the same session, then runs the rest', async () => {
    let hold = (c: Call) => c.write;
    const { orch, fake } = setup((c) => ({ ...defaultScript(c), hold: hold(c) }));
    const t = await orch.createTask(makeRepo());
    const p = orch.runFlow(t.id, 'task', [P('cc'), Wk('cx'), Rv('cc')], { source: 'manual' });
    await waitFor(() => fake.calls.length === 2);
    orch.stop(t.id);
    await p;
    const stopped = agentMsgs(t).at(-1)!;
    assert.equal(stopped.status, 'stopped');
    assert.equal(t.stopped?.messageId, stopped.id);
    assert.equal(t.stopped?.index, 1);
    assert.equal(fake.calls.length, 2, 'the review waits');

    hold = () => false;
    await orch.resume(t.id);
    assert.deepEqual(fake.calls.map((c) => [c.agent, c.write]), [['cc', false], ['cx', true], ['cx', true], ['cc', false]]);
    assert.equal(fake.calls[2].resume, 'cx-session', 'the same session continues');
    assert.match(fake.calls[2].prompt, /interrupted|打断/);
    assert.match(fake.calls[3].prompt, /```diff/, 'then the review runs on the diff');
    const flow = t.messages.find((m) => m.kind === 'flow') as FlowMessage;
    assert.deepEqual(agentMsgs(t).slice(2).map((m) => [m.step, m.flowId, m.status]), [[1, flow.id, 'done'], [2, flow.id, 'done']]);
    assert.equal(t.stopped, undefined);
    assert.equal(flow.live, false);
    await assert.rejects(orch.resume(t.id), /not-found/, 'nothing left to resume');
  });

  it('stops between two steps before the next one starts, and resumes from it', async () => {
    const { orch, fake } = setup();
    const t = await orch.createTask(makeRepo());
    let asked = false;
    // 计划做完、下一步还没开始时点停止
    orch.on('task', (x: Task) => {
      if (asked || x.id !== t.id) return;
      const plan = agentMsgs(x)[0];
      if (plan?.status === 'done' && !agentMsgs(x).some((m) => m.status === 'running')) { asked = true; orch.stop(t.id); }
    });
    await orch.runFlow(t.id, 'task', [P('cc'), Wk('cx'), Rv('cc')], { source: 'manual' });
    assert.ok(asked);
    assert.deepEqual(fake.calls.map((c) => c.agent), ['cc'], 'the work step never started');
    const plan = agentMsgs(t)[0];
    assert.equal(t.stopped?.messageId, plan.id);
    assert.equal(t.stopped?.index, 1);
    assert.equal((t.messages.find((m) => m.kind === 'flow') as FlowMessage).live, false);

    await orch.resume(t.id);
    assert.deepEqual(fake.calls.map((c) => [c.agent, c.write]), [['cc', false], ['cx', true], ['cc', false]]);
    assert.doesNotMatch(fake.calls[1].prompt, /interrupted|打断/, 'the work step starts normally');
    assert.equal(t.stopped, undefined);
  });

  it('a stop request with nothing running does not leak into the next run', async () => {
    const { orch, fake } = setup();
    const t = await orch.createTask(makeRepo());
    orch.stop(t.id);
    await orch.runFlow(t.id, 'task', [P('cc'), Wk('cx')], { source: 'manual' });
    assert.equal(fake.calls.length, 2);
  });

  it('re-runs a stopped review', async () => {
    let holdReview = true;
    const { orch, fake } = setup((c) => ({ ...defaultScript(c), hold: !c.write && holdReview }));
    const t = await orch.createTask(makeRepo());
    const p = orch.send(t.id, 'task', 'cc', 'cx');
    await waitFor(() => fake.calls.length === 2);
    orch.stop(t.id);
    await p;
    assert.equal(t.stopped?.index, 1);
    holdReview = false;
    await orch.resume(t.id);
    assert.deepEqual(fake.calls.map((c) => [c.agent, c.write]), [['cc', true], ['cx', false], ['cx', false]]);
    assert.match(fake.calls[2].prompt, /```diff/);
    assert.equal(agentMsgs(t).at(-1)!.review?.verdict, 'changes');
  });

  it('resumes a plain single-agent run, also after a restart', async () => {
    let hold = true;
    const { orch, fake } = setup((c) => ({ ...defaultScript(c), hold }));
    const t = await orch.createTask(makeRepo());
    const p = orch.send(t.id, 'task', 'cc', null);
    await waitFor(() => fake.calls.length === 1);
    orch.stop(t.id);
    await p;
    assert.ok(t.stopped);
    hold = false;
    await new Promise((r) => setTimeout(r, 600)); // 保存是延迟合并的
    const fake2 = fakeRunner(defaultScript);
    const reloaded = new Orchestrator({ run: fake2.run, locate: allFound });
    await reloaded.resume(t.id);
    assert.deepEqual(fake2.calls.map((c) => [c.agent, c.write, c.resume]), [['cc', true, 'cc-session']]);
    assert.match(fake2.calls[0].prompt, /interrupted|打断/);
    const copy = reloaded.task(t.id)!;
    assert.equal(agentMsgs(copy).at(-1)!.status, 'done');
    assert.equal(copy.stopped, undefined);
  });

  it('asks a resumed plan step for the whole plan', async () => {
    let hold = true;
    const { orch, fake } = setup((c) => ({ ...defaultScript(c), hold: hold && !c.write }));
    orch.updateSettings({ lang: 'en' });
    const t = await orch.createTask(makeRepo());
    const p = orch.runFlow(t.id, 'task', [P('cc'), Wk('cx')], { source: 'manual' });
    await waitFor(() => fake.calls.length === 1);
    orch.stop(t.id);
    await p;
    hold = false;
    await orch.resume(t.id);
    assert.deepEqual(fake.calls.map((c) => [c.agent, c.resume]), [['cc', undefined], ['cc', 'cc-session'], ['cx', undefined]]);
    assert.match(fake.calls[1].prompt, /complete plan/);
  });

  it('re-runs the step with its own prompt when it was stopped before it had a session', async () => {
    let hold = (c: Call) => c.write;
    const { orch, fake } = setup((c) => ({ ...defaultScript(c), hold: hold(c), noSession: hold(c) }));
    orch.updateSettings({ lang: 'en' });
    const t = await orch.createTask(makeRepo());
    const p = orch.runFlow(t.id, 'task', [P('cc'), Wk('cx')], { source: 'manual' });
    await waitFor(() => fake.calls.length === 2);
    orch.stop(t.id);
    await p;
    assert.equal(t.stopped?.session, undefined);
    hold = () => false;
    await orch.resume(t.id);
    assert.equal(fake.calls.length, 3);
    assert.doesNotMatch(fake.calls[2].prompt, /interrupted/);
    assert.equal(fake.calls[2].prompt, fake.calls[1].prompt, 'the same prompt as the stopped run');
  });

  it('rebuilds a stopped flow from its overview when nothing was saved', async () => {
    let hold = (c: Call) => c.write;
    const { orch, fake } = setup((c) => ({ ...defaultScript(c), hold: hold(c) }));
    const t = await orch.createTask(makeRepo());
    const p = orch.runFlow(t.id, 'task', [P('cc'), Wk('cx'), Rv('cc')], { source: 'manual' });
    await waitFor(() => fake.calls.length === 2);
    orch.stop(t.id);
    await p;
    t.stopped = undefined; // 旧数据：没存停在哪
    hold = () => false;
    await orch.resume(t.id);
    assert.deepEqual(fake.calls.map((c) => [c.agent, c.write]), [['cc', false], ['cx', true], ['cx', true], ['cc', false]]);
    assert.equal(fake.calls[2].resume, 'cx-session');
    const flow = t.messages.find((m) => m.kind === 'flow') as FlowMessage;
    assert.deepEqual(agentMsgs(t).slice(2).map((m) => [m.step, m.flowId]), [[1, flow.id], [2, flow.id]], 'the resumed work counts as step 1, then the review runs');
  });

  it('a new message clears the stopped run', async () => {
    let hold = true;
    const { orch, fake } = setup((c) => ({ ...defaultScript(c), hold }));
    const t = await orch.createTask(makeRepo());
    const p = orch.send(t.id, 'task', 'cc', 'cx');
    await waitFor(() => fake.calls.length === 1);
    orch.stop(t.id);
    await p;
    assert.ok(t.stopped);
    hold = false;
    await orch.send(t.id, 'something else', 'cc', null);
    assert.equal(t.stopped, undefined);
    await assert.rejects(orch.resume(t.id), /not-found/);
    assert.equal(fake.calls.length, 2, 'the old flow does not continue');
  });
});

describe('per-loop retry counts', () => {
  const W = (nodeId: string, agent: AgentId, extra: object = {}) => ({ nodeId, agent, role: 'work' as const, model: '', effort: '', fast: false, ...extra });
  const R = (nodeId: string, agent: AgentId, extra: object = {}) => ({ nodeId, agent, role: 'review' as const, model: '', effort: '', fast: false, ...extra });
  const loopNotes = (t: Task) => t.messages.filter((m) => m.kind === 'note' && /^note\.loop/.test((m as any).key)).map((m) => [(m as any).key, (m as any).vars?.n ?? '', (m as any).vars?.max]);

  it('stops each loop at its own count, not the flow-wide one', async () => {
    const { orch, fake } = setup();
    const t = await orch.createTask(makeRepo());
    // 审查总是不通过：第一条循环最多 1 次，第二条最多 3 次（流程默认 2）
    await orch.runFlow(t.id, 'task', [W('w1', 'cx'), R('r1', 'cc', { loopTo: 0, loopMax: 1 }), W('w2', 'cx'), R('r2', 'cc', { loopTo: 2, loopMax: 3 })], { source: 'manual', maxLoops: 2 });
    assert.equal(fake.calls.length, 12);
    assert.deepEqual(agentMsgs(t).map((m) => m.step), [0, 1, 0, 1, 2, 3, 2, 3, 2, 3, 2, 3]);
    assert.deepEqual(loopNotes(t), [
      ['note.loop', '1', '1'], ['note.loopLimit', '', '1'],
      ['note.loop', '1', '3'], ['note.loop', '2', '3'], ['note.loop', '3', '3'], ['note.loopLimit', '', '3'],
    ]);
  });

  it('uses the flow maxLoops for a loop without its own count', async () => {
    const { orch, fake } = setup();
    const t = await orch.createTask(makeRepo());
    await orch.runFlow(t.id, 'task', [W('w', 'cx'), R('r', 'cc', { loopTo: 0 })], { source: 'manual', maxLoops: 1 });
    assert.deepEqual(fake.calls.map((c) => c.agent), ['cx', 'cc', 'cx', 'cc']);
    assert.deepEqual(loopNotes(t), [['note.loop', '1', '1'], ['note.loopLimit', '', '1']]);
  });

  it('a loop set to 0 never goes back, even when the flow allows more', async () => {
    const { orch, fake } = setup();
    const t = await orch.createTask(makeRepo());
    await orch.runFlow(t.id, 'task', [W('w', 'cx'), R('r', 'cc', { loopTo: 0, loopMax: 0 })], { source: 'manual', maxLoops: 3 });
    assert.deepEqual(fake.calls.map((c) => c.agent), ['cx', 'cc']);
  });

  it('keeps per-loop counters when a stopped run resumes after a restart', async () => {
    let hold = (c: Call) => c.write && fake.calls.filter((x) => x.write).length === 2;
    const { orch, fake } = setup((c) => ({ ...defaultScript(c), hold: hold(c) }));
    const t = await orch.createTask(makeRepo());
    const p = orch.runFlow(t.id, 'task', [W('w', 'cx'), R('r', 'cc', { loopTo: 0, loopMax: 2 })], { source: 'manual', maxLoops: 5 });
    await waitFor(() => fake.calls.length === 3);
    orch.stop(t.id);
    await p;
    assert.equal(t.stopped?.index, 0);
    assert.deepEqual(t.stopped?.loopCounts, { 1: 1 });
    assert.equal(t.stopped?.loops, 1);
    hold = () => false;
    await new Promise((r) => setTimeout(r, 600)); // 保存是延迟合并的

    const fake2 = fakeRunner(defaultScript);
    const reloaded = new Orchestrator({ run: fake2.run, locate: allFound });
    await reloaded.resume(t.id);
    // 还剩一次：接着做 → 审查（不通过，第 2/2 次）→ 再做 → 审查（到上限）
    assert.deepEqual(fake2.calls.map((c) => c.agent), ['cx', 'cc', 'cx', 'cc']);
    assert.deepEqual(loopNotes(reloaded.task(t.id)!).slice(-2), [['note.loop', '2', '2'], ['note.loopLimit', '', '2']]);
  });

  it('an old stopped run without per-loop counters still honours the shared total', async () => {
    let hold = (c: Call) => c.write && fake.calls.filter((x) => x.write).length === 2;
    const { orch, fake } = setup((c) => ({ ...defaultScript(c), hold: hold(c) }));
    const t = await orch.createTask(makeRepo());
    const p = orch.runFlow(t.id, 'task', [W('w', 'cx'), R('r', 'cc', { loopTo: 0 })], { source: 'manual', maxLoops: 2 });
    await waitFor(() => fake.calls.length === 3);
    orch.stop(t.id);
    await p;
    // 模拟旧数据：只有总数
    delete (t.stopped as any).loopCounts;
    hold = () => false;
    await new Promise((r) => setTimeout(r, 600));

    const fake2 = fakeRunner(defaultScript);
    const reloaded = new Orchestrator({ run: fake2.run, locate: allFound });
    await reloaded.resume(t.id);
    assert.deepEqual(fake2.calls.map((c) => c.agent), ['cx', 'cc', 'cx', 'cc']);
    assert.deepEqual(loopNotes(reloaded.task(t.id)!).slice(-2), [['note.loop', '2', '2'], ['note.loopLimit', '', '2']]);
  });

  it('counts an “ask me” redo on its own loop and keeps the counter in the pause', async () => {
    const leveled = '```json\n{"verdict":"changes","level":0,"summary":"rated 0","items":[]}\n```';
    const goal = { goal: 'works', levels: [{ name: 'Not met', desc: '', action: 'ask' }, { name: 'Met', desc: '', action: 'continue' }] };
    const script = (c: Call): Script => (c.write ? defaultScript(c) : { text: leveled });
    const { orch } = setup(script);
    orch.updateSettings({ lang: 'en' });
    const t = await orch.createTask(makeRepo());
    await orch.runFlow(t.id, 'task', [W('w', 'cx'), R('r', 'cc', { goal, loopTo: 0, loopMax: 4 })], { source: 'manual', maxLoops: 1 });
    assert.equal(t.paused?.decision?.from, 1);
    const q = agentMsgs(t).at(-1)!;
    await orch.answer(t.id, q.id, 'Redo');
    assert.deepEqual(t.paused?.loopCounts, { 1: 1 });
    await new Promise((r) => setTimeout(r, 600));

    const fake2 = fakeRunner(script);
    const reloaded = new Orchestrator({ run: fake2.run, locate: allFound });
    const copy = reloaded.task(t.id)!;
    await reloaded.answer(t.id, agentMsgs(copy).at(-1)!.id, 'Redo');
    assert.deepEqual(loopNotes(copy).slice(-1), [['note.loop', '2', '4']]);
    assert.deepEqual(copy.paused?.loopCounts, { 1: 2 });
  });
});

describe('agent map', () => {
  const SECRET = 'PROMPT-THAT-STAYS-OUT-OF-STATE';
  const spawn: EngineEvent[] = [
    { kind: 'node', ref: 'tu1', create: { kind: 'agent', title: 'look around', agentType: 'Explore' }, patch: { prompt: SECRET } },
    { kind: 'tool', name: 'Agent', detail: 'look around', node: 'tu1' },
    { kind: 'node-tool', ref: 'tu1', tool: { name: 'Read', detail: 'a.js' } },
    { kind: 'node', ref: 'tu1', alias: ['agent-1'], patch: { status: 'done', result: 'found it', tokens: 1200 } },
  ];

  it('keeps node summaries on the message and the details in a side file', async () => {
    const { orch } = setup((c) => ({ ...defaultScript(c), events: c.agent === 'cc' ? spawn : [] }));
    const t = await orch.createTask(makeRepo());
    await orch.send(t.id, 'task', 'cc', null);
    const m = agentMsgs(orch.task(t.id)!).find((x) => x.agent === 'cc')!;
    assert.deepEqual(m.agents?.map((n) => [n.id, n.kind, n.title, n.agentType, n.status, n.tokens, n.toolCount, n.lastTool]),
      [['n1', 'agent', 'look around', 'Explore', 'done', 1200, 1, 'Read']]);
    assert.deepEqual(m.tools.map((x) => [x.name, x.node]), [['Agent', 'n1']], 'the tool call points at its node');
    assert.equal(m.trace?.session, 'cc-session');
    assert.ok(m.trace?.cwd);
    const r = orch.agentNode(t.id, m.id, 'n1')!;
    assert.equal(r.node.id, 'n1');
    assert.equal(r.detail?.prompt, SECRET);
    assert.equal(r.detail?.result, 'found it');
    assert.deepEqual(r.detail?.tools, [{ name: 'Read', detail: 'a.js' }]);
    assert.equal(orch.agentNode(t.id, m.id, 'n9'), null);
    assert.equal(orch.agentNode(t.id, m.id, '../state'), null);
    flush();
    assert.ok(!readFileSync(join(dataDir, 'state.json'), 'utf8').includes(SECRET), 'prompts are not in state.json');
    const side = join(dataDir, 'agentmaps', `${m.id}.json`);
    assert.ok(readFileSync(side, 'utf8').includes(SECRET));
    // 复制的任务共用详细内容：原来的删了还在，都删了才删
    const copy = orch.duplicateTask(t.id);
    orch.deleteTask(t.id);
    assert.ok(existsSync(side));
    orch.deleteTask(copy.id);
    assert.ok(!existsSync(side));
  });

  it('forwarded subagent text (--forward-subagent-text) does not set the title, question or suggestion', async () => {
    const { ADAPTERS } = await import('../server/engines.ts');
    const fwd = '```aga-title\nSubagent title\n```\n```aga-next\nsubagent next\n```\n```aga-question\n{"question":"q?","options":[{"label":"a"},{"label":"b"}]}\n```';
    const events = [
      { type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'tool_use', id: 'tu1', name: 'Agent', input: { description: 'child', prompt: 'p' } }] } },
      { type: 'assistant', parent_tool_use_id: 'tu1', message: { content: [{ type: 'thinking', thinking: 'THINKING-NOT-KEPT' }, { type: 'text', text: fwd }] } },
    ].flatMap((l) => ADAPTERS.cc.parse(l));
    const { orch } = setup((c) => ({ ...(c.write ? { text: 'main reply' } : { text: 'ok' }), events: c.agent === 'cc' ? events : [] }));
    const t = await orch.createTask(makeRepo());
    await orch.send(t.id, 'plain task words', 'cc', null);
    const task = orch.task(t.id)!;
    const m = agentMsgs(task).find((x) => x.agent === 'cc')!;
    assert.equal(m.text, 'main reply');
    assert.equal(m.suggestion, undefined);
    assert.equal(m.question, undefined);
    assert.notEqual(task.title, 'Subagent title');
    assert.deepEqual(m.tools.map((x) => [x.name, x.node]), [['Agent', 'n1']]);
    const d = orch.agentNode(t.id, m.id, 'n1')!.detail!;
    assert.match(d.text ?? '', /subagent next/, 'the subagent text is in its node');
    assert.ok(!JSON.stringify(d).includes('THINKING-NOT-KEPT'));
  });

  it('marks nodes still open when the step ends as stopped, and lost after a restart', async () => {
    const open: EngineEvent[] = [{ kind: 'node', ref: 'tu1', create: { kind: 'shell', title: 'npm test', background: true } }];
    const ended = setup((c) => ({ ...defaultScript(c), events: open }));
    const t1 = await ended.orch.createTask(makeRepo());
    await ended.orch.send(t1.id, 'task', 'cc', null);
    assert.equal(agentMsgs(ended.orch.task(t1.id)!)[0].agents?.[0].status, 'stopped');

    const { orch, fake } = setup((c) => ({ ...defaultScript(c), events: open, hold: true }));
    const t = await orch.createTask(makeRepo());
    void orch.send(t.id, 'task', 'cc', null);
    await waitFor(() => agentMsgs(orch.task(t.id)!)[0]?.agents?.length === 1);
    assert.equal(agentMsgs(orch.task(t.id)!)[0].agents![0].status, 'running');
    flush();
    const reloaded = new Orchestrator({ run: fakeRunner(defaultScript).run, locate: allFound });
    assert.equal(agentMsgs(reloaded.task(t.id)!)[0].agents![0].status, 'lost');
    fake.releaseAll();
    await waitFor(() => !orch.state().agents.some((a) => a.busy));
  });

  it('records a Codex step\'s subagents the same way (real driver, fake app-server replaying a recording)', async () => {
    const { runCodexAppServer } = await import('../server/codex-appserver.ts');
    const fakeServer = new URL('./fixtures/fake-codex-appserver.mjs', import.meta.url).pathname;
    process.env.FAKE_REPLAY = new URL('./fixtures/codex-subagent.jsonl', import.meta.url).pathname;
    try {
      const orch = new Orchestrator({ run: (_a, p, o) => runCodexAppServer(process.execPath, p, o, [fakeServer]), locate: allFound });
      const t = await orch.createTask(makeRepo());
      await orch.send(t.id, 'task', 'cx', null);
      const m = agentMsgs(orch.task(t.id)!).find((x) => x.agent === 'cx')!;
      assert.equal(m.status, 'done');
      assert.deepEqual(m.agents?.map((n) => [n.id, n.parentId, n.title, n.model, n.effort, n.status, n.durationMs, n.tokens, n.toolCount]),
        [['n1', null, 'agent-1', 'gpt-6.2-astra', 'medium', 'done', 15185, 70722, 1]]);
      assert.deepEqual(m.tools.map((x) => x.detail), ['cmd-2', 'cmd-6', 'cmd-8'], 'the subagent\'s command is not the step\'s');
      assert.equal(m.trace?.session, 'thread-1');
      assert.equal(m.trace?.map, 1, 'the app-server driver reports subagents');
      assert.ok(m.usageSub, 'the subagent\'s usage is kept apart');
      const r = orch.agentNode(t.id, m.id, 'n1')!;
      assert.deepEqual(r.detail?.tools, [{ name: 'shell', detail: 'cmd-4' }]);
      flush();
      const side = JSON.parse(readFileSync(join(dataDir, 'agentmaps', `${m.id}.json`), 'utf8'));
      assert.equal(side.aliases['01a254a2-1a58-7001-8516-c16eb5807982'], 'n1');
      assert.deepEqual(side.detail.n1.tools, [{ name: 'shell', detail: 'cmd-4' }]);
    } finally {
      delete process.env.FAKE_REPLAY;
    }
  });

  it('a run that does not report subagents is marked so on its trace', async () => {
    const { orch } = setup();
    const t = await orch.createTask(makeRepo());
    await orch.send(t.id, 'task', 'cx', null);
    const m = agentMsgs(orch.task(t.id)!).find((x) => x.agent === 'cx')!;
    assert.deepEqual(m.trace && [m.trace.session, m.trace.map], ['cx-session', 0]);
  });

  it('dev replay of a Codex step (AGA_DEV_REPLAY): no real Codex, no Codex project, no session, live map', async () => {
    const { devReplay } = await import('../server/devReplay.ts');
    const replay = devReplay({ AGA_DEV_REPLAY: new URL('./fixtures/codex-subagent.jsonl', import.meta.url).pathname, AGA_DEV_REPLAY_DELAY_MS: '0' }, true)!;
    assert.equal(replay.agent, 'cx');
    const fake = fakeRunner(defaultScript);
    const lists: number[] = [];
    // 本机没装 Codex；开着“只用 Codex 应用里的项目”，查项目就会记下来
    const orch = new Orchestrator({
      replay, run: fake.run, locate: (a) => (a === 'cx' ? null : allFound(a)),
      codex: { list: async () => { lists.push(1); return []; }, move: async () => 0 },
    });
    orch.updateSettings({ codexLinkedProjects: true });
    const t = await orch.createTask(makeRepo());
    await orch.send(t.id, 'task', 'cx', null);
    const m = agentMsgs(orch.task(t.id)!).find((x) => x.agent === 'cx')!;
    assert.equal(m.status, 'done');
    assert.deepEqual(m.agents?.map((n) => [n.title, n.status]), [['agent-1', 'done']]);
    assert.ok(!fake.calls.some((c) => c.agent === 'cx'), 'the engine is never run for Codex');
    assert.equal(lists.length, 0, 'no Codex project lookup');
    assert.equal(orch.task(t.id)!.sessions.cx, undefined, 'a recorded session is not resumed later');
    assert.deepEqual(m.trace && [m.trace.session, m.trace.map], [undefined, 1], 'the map is live from the start');
  });
});


describe('agent map: full transcript', () => {
  const FIX = new URL('./fixtures/', import.meta.url).pathname;
  const S = '11111111-2222-4333-8444-555555555555';
  const C1 = '01a00000-0000-7000-8000-000000000001';
  const SUB = join(FIX, 'claude-home', 'projects', 'C--Users-me-aga-flow-test', S, 'subagents');
  // Claude Code 的子 agent、工作流和工作流里的 agent（runId 在工作流节点上）
  const ccEvents: EngineEvent[] = [
    { kind: 'node', ref: 'tu1', create: { kind: 'agent', title: 'look' }, patch: { ref: { toolUseId: 'tu1' } } },
    { kind: 'node', ref: 'tu1', alias: ['a0000000000000001'], patch: { status: 'done', ref: { agentId: 'a0000000000000001' } } },
    { kind: 'node', ref: 'tu2', create: { kind: 'workflow', title: 'wf' }, patch: { ref: { toolUseId: 'tu2', runId: 'wf_abcd1234-xyz' } } },
    { kind: 'node', ref: 'tu2#0', create: { kind: 'agent', title: 'step', parent: 'tu2' }, patch: { ref: { agentId: 'a0000000000000002' } } },
  ];

  it('reads a Claude Code subagent from the engine data folder recorded on the trace', async () => {
    const home = tempDir('aga-cc-home-');
    const homes: (string | undefined)[] = [];
    const fake = fakeRunner((c) => ({ ...defaultScript(c), session: S, events: c.agent === 'cc' ? ccEvents : [] }));
    const orch = new Orchestrator({ run: fake.run, locate: allFound, transcript: { home: (a, exe) => { homes.push(exe); return a === 'cc' ? home : undefined; } } });
    const t = await orch.createTask(makeRepo());
    await orch.send(t.id, 'task', 'cc', null);
    const m = agentMsgs(orch.task(t.id)!).find((x) => x.agent === 'cc')!;
    assert.equal(m.trace?.home, home, 'the data folder is kept on the trace');
    assert.equal(m.trace?.env, undefined);
    assert.equal(homes[0], '/fake/cc', 'worked out from the engine that ran');
    // 记录文件放到这个项目的目录名下
    const dir = join(home, 'projects', t.agentCwd.replace(/[^A-Za-z0-9]/g, '-'), S);
    mkdirSync(dir, { recursive: true });
    cpSync(SUB, join(dir, 'subagents'), { recursive: true });
    const a = (await orch.agentTranscript(t.id, m.id, 'n1'))!;
    assert.equal(a.source, 'claude');
    assert.equal(a.entries.length, 8);
    assert.equal(a.entries[0].text, 'SYNTH prompt: list the files');
    const w = (await orch.agentTranscript(t.id, m.id, 'n3'))!;
    assert.deepEqual(w.entries.map((e) => e.text), ['SYNTH workflow step prompt', 'SYNTH workflow step reply']);
    assert.equal((await orch.agentTranscript(t.id, m.id, 'n2'))!.missing, 'no-ref', 'the workflow node itself has no transcript');
    assert.equal((await orch.agentTranscript(t.id, m.id, 'n2', 5))!.entries.length, 0);
    assert.equal(await orch.agentTranscript(t.id, m.id, 'n9'), null);
    assert.equal(await orch.agentTranscript(t.id, m.id, '../state'), null);
    assert.equal(await orch.agentTranscript(t.id, 'nope', 'n1'), null);
    assert.equal((await orch.agentTranscript(t.id, m.id, 'n1', 2))!.entries.length, 2);
    // 重启后从文件读详细内容（ref）照样找得到
    flush();
    const reloaded = new Orchestrator({ run: fakeRunner(defaultScript).run, locate: allFound, transcript: { home: () => '/elsewhere' } });
    assert.equal((await reloaded.agentTranscript(t.id, m.id, 'n1'))!.entries.length, 8, 'the recorded home wins over the current one');
  });

  it('a step that ran in WSL / over SSH reads through the env script; a project no longer there is reported', async () => {
    const scripts: string[] = [];
    const fake = fakeRunner((c) => ({ ...defaultScript(c), session: S, events: c.agent === 'cc' ? ccEvents : [] }));
    const orch = new Orchestrator({ run: fake.run, locate: allFound, transcript: { home: () => '/local', run: async (_e, s) => { scripts.push(s); return { code: 96, out: '' }; } } });
    const t = await orch.createTask(makeRepo());
    await orch.send(t.id, 'task', 'cc', null);
    const task = orch.task(t.id)!;
    const m = agentMsgs(task).find((x) => x.agent === 'cc')!;
    m.trace = { ...m.trace!, env: true, home: undefined };
    assert.equal((await orch.agentTranscript(t.id, m.id, 'n1'))!.missing, 'env');
    task.env = { kind: 'wsl', distro: 'Fake', path: '/home/x/app' };
    assert.equal((await orch.agentTranscript(t.id, m.id, 'n1'))!.missing, 'not-found');
    assert.equal(scripts.length, 1);
    assert.ok(scripts[0].includes('${CLAUDE_CONFIG_DIR:-$HOME/.claude}'));
    assert.ok(scripts[0].includes(`'agent-a0000000000000001.jsonl'`));
    delete task.env;
  });

  it('a run inside WSL records env (no local home) on the trace and reads through the env script', async () => {
    const env = { kind: 'wsl' as const, distro: 'Fake', path: '/home/x/app' };
    const scripts: string[] = [];
    const homes: AgentId[] = [];
    const fake = fakeRunner((c) => ({ ...defaultScript(c), session: S, events: c.agent === 'cc' ? ccEvents : [] }));
    const orch = new Orchestrator({
      run: fake.run, locate: allFound,
      wsl: { envOf: () => env, agents: async () => ({ paths: { cc: '/home/x/.local/bin/claude' }, at: 0 }) },
      transcript: { home: (a) => { homes.push(a); return '/local'; }, run: async (e, s) => { assert.deepEqual(e, env); scripts.push(s); return { code: 96, out: '' }; } },
    });
    const t = await orch.createTask(makeRepo());
    assert.deepEqual(orch.task(t.id)!.env, env);
    await orch.send(t.id, 'task', 'cc', null);
    assert.deepEqual(fake.calls[0].env, env, 'ran in the distro');
    const m = agentMsgs(orch.task(t.id)!).find((x) => x.agent === 'cc')!;
    assert.equal(m.trace?.env, true);
    assert.equal(m.trace?.home, undefined);
    assert.equal(m.trace?.cwd, '/home/x/app');
    assert.equal(m.trace?.session, S);
    assert.equal((await orch.agentTranscript(t.id, m.id, 'n1'))!.missing, 'not-found');
    assert.equal(scripts.length, 1, 'read through the env script');
    assert.ok(scripts[0].includes(`'-home-x-app'`), 'the project folder name comes from the Linux path');
    assert.deepEqual(homes, [], 'the local engine home is never used');
  });

  it('a CLI agent that fell back to the Windows program in a WSL project records the local home', async () => {
    const env = { kind: 'wsl' as const, distro: 'Fake', path: '/home/x/app' };
    const homes: [AgentId, string | undefined][] = [];
    const fake = fakeRunner((c) => ({ ...defaultScript(c), session: S }));
    const orch = new Orchestrator({
      run: fake.run, locate: allFound, windowsCliOnWsl: true,
      wsl: { envOf: () => env, agents: async () => ({ paths: {}, at: 0 }) },
      transcript: { home: (a, exe) => { homes.push([a, exe]); return '/local-home'; }, run: async () => { throw new Error('not used'); } },
    });
    orch.updateSettings({ agents: ['cc', 'cx', 'ag', 'wb'] });
    const t = await orch.createTask(makeRepo());
    await orch.send(t.id, 'task', 'wb', null);
    const task = orch.task(t.id)!;
    const m = agentMsgs(task).find((x) => x.agent === 'wb')!;
    assert.ok(m.warnings.includes('wsl-windows-cli'));
    assert.equal(fake.calls[0].env, undefined, 'ran locally');
    assert.equal(m.trace?.env, undefined);
    assert.equal(m.trace?.home, '/local-home');
    assert.equal(m.trace?.cwd, task.agentCwd);
    assert.deepEqual(homes, [['wb', '/fake/wb']]);
  });

  it('reads a Codex child thread; other agents are not supported', async () => {
    const events: EngineEvent[] = [{ kind: 'node', ref: C1, create: { kind: 'agent', title: 'agent-1', startedAt: Date.parse('2026-07-01T10:00:00Z') }, patch: { ref: { threadId: C1 } } }];
    const fake = fakeRunner((c) => ({ ...defaultScript(c), events: c.agent === 'cx' ? events : [] }));
    const orch = new Orchestrator({ run: fake.run, locate: allFound, transcript: { home: (a) => (a === 'cx' ? join(FIX, 'codex-home') : undefined) } });
    const t = await orch.createTask(makeRepo());
    await orch.send(t.id, 'task', 'cx', null);
    const m = agentMsgs(orch.task(t.id)!).find((x) => x.agent === 'cx')!;
    const r = (await orch.agentTranscript(t.id, m.id, 'n1'))!;
    assert.equal(r.source, 'codex');
    assert.equal(r.entries.length, 7);
    assert.ok(!JSON.stringify(r).includes('PARENT-HISTORY'));
  });

  // Antigravity：真实运行（打过码）的输出经过真的解析器；只有第一个子 agent 的记录在夹具里
  const AG_MAIN = '31fa4e77-7493-4a9f-822b-2641a27578fb';
  const AG_HOME = join(FIX, 'antigravity-home');
  const agEvents = async () => {
    const { ADAPTERS } = await import('../server/engines.ts');
    return readFileSync(join(FIX, 'antigravity-subagents.jsonl'), 'utf8').split('\n').filter((l) => l.trim())
      .flatMap((l) => ADAPTERS.ag.parse(JSON.parse(l)))
      // 结束和用量由假引擎自己报
      .filter((e) => e.kind !== 'done' && e.kind !== 'usage');
  };

  it('Antigravity run locally: live nodes, the main conversation as the session, finished nodes filled from the child transcript', async () => {
    const events = await agEvents();
    const homes: AgentId[] = [];
    const fake = fakeRunner((c) => ({ ...defaultScript(c), noSession: true, events: c.agent === 'ag' ? events : [] }));
    const orch = new Orchestrator({ run: fake.run, locate: allFound, transcript: { home: (a) => { homes.push(a); return a === 'ag' ? AG_HOME : undefined; } } });
    const t = await orch.createTask(makeRepo());
    // WSL 上 Linux 目录里的项目不让 Antigravity 跑（它会弹浏览器登录）：假装项目在 Windows 盘上（只读的回答，假引擎不碰这个目录）
    if (platform === 'wsl') orch.task(t.id)!.cwd = '/mnt/c/aga-fake-project';
    await orch.compare(t.id, 'look around', ['ag']);
    const task = orch.task(t.id)!;
    const m = agentMsgs(task).find((x) => x.agent === 'ag')!;
    assert.equal(m.status, 'done');
    assert.deepEqual([m.trace?.session, m.trace?.map, m.trace?.home], [AG_MAIN, 1, AG_HOME], 'the map is live; the Antigravity data folder is kept');
    assert.equal(task.sessions.ag, AG_MAIN, 'a child conversation never becomes the task session');
    assert.deepEqual(homes, ['ag']);
    // 状态和用时按子 agent 自己的记录（18:17:01 到 18:17:20）；另外两个的记录不在夹具里，看不出结束了，运行结束时算停下了
    assert.deepEqual(m.agents?.map((n) => [n.id, n.title, n.agentType, n.status, n.durationMs, n.tokens, n.toolCount]), [
      ['n1', 'Role 1', 'research', 'done', 19000, 24447, 5],
      ['n2', 'Role 2', 'research', 'stopped', undefined, undefined, undefined],
      ['n3', 'Role 3', 'research', 'stopped', undefined, undefined, undefined],
    ]);
    assert.deepEqual(m.tools.filter((x) => x.name === 'invoke_subagent').map((x) => x.node), ['n1', 'n2', 'n3'], 'the step lists the spawns, linked to their nodes');
    const d = orch.agentNode(t.id, m.id, 'n1')!.detail!;
    assert.deepEqual([d.prompt, d.result, d.tools.length, d.ref?.conversationId], ['x', 'x', 5, 'c078e453-89b0-4c72-8c71-798e938ac7ed']);
    const r = (await orch.agentTranscript(t.id, m.id, 'n1'))!;
    assert.equal(r.source, 'antigravity');
    assert.equal(r.entries.length, 12);
    assert.equal((await orch.agentTranscript(t.id, m.id, 'n2'))!.missing, 'not-found');
    // 重启后从文件读详细内容，照样找得到
    flush();
    const reloaded = new Orchestrator({ run: fakeRunner(defaultScript).run, locate: allFound, transcript: { home: () => '/elsewhere' } });
    assert.equal((await reloaded.agentTranscript(t.id, m.id, 'n1'))!.entries.length, 12, 'the recorded home wins');
  });

  it('Antigravity in a WSL project: no local reads; child transcripts are read through the env script at the end', { skip: process.platform === 'win32' }, async () => {
    const env = { kind: 'wsl' as const, distro: 'Fake', path: '/home/x/app' };
    const events = await agEvents();
    const home = tempDir('aga-env-home-');
    cpSync(AG_HOME, join(home, '.gemini', 'antigravity-cli'), { recursive: true });
    const scripts: string[] = [];
    const fake = fakeRunner((c) => ({ ...defaultScript(c), noSession: true, events: c.agent === 'ag' ? events : [] }));
    const orch = new Orchestrator({
      run: fake.run, locate: allFound,
      wsl: { envOf: () => env, agents: async () => ({ paths: { ag: '/home/x/.gemini/bin/agy' }, at: 0 }) },
      transcript: {
        home: () => assert.fail('no local data folder for a run inside WSL'),
        run: async (e, script) => {
          assert.deepEqual(e, env);
          scripts.push(script);
          const r = spawnSync('bash', ['-c', script], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: home } });
          return { code: r.status ?? -1, out: r.stdout };
        },
      },
    });
    const t = await orch.createTask(makeRepo());
    await orch.send(t.id, 'task', 'ag', null);
    assert.deepEqual(fake.calls[0].env, env);
    const m = agentMsgs(orch.task(t.id)!).find((x) => x.agent === 'ag')!;
    assert.deepEqual([m.trace?.session, m.trace?.map, m.trace?.env, m.trace?.home], [AG_MAIN, 1, true, undefined]);
    assert.equal(orch.task(t.id)!.sessions.ag, AG_MAIN);
    assert.deepEqual(m.agents?.map((n) => [n.title, n.status, n.durationMs, n.tokens]), [['Role 1', 'done', 19000, 24447], ['Role 2', 'stopped', undefined, undefined], ['Role 3', 'stopped', undefined, undefined]]);
    assert.equal(scripts.length, 3, 'one read per child, at the end only');
    assert.ok(scripts.every((x) => x.includes(`"$HOME/.gemini"/'antigravity-cli'/'brain'`)));
    const r = (await orch.agentTranscript(t.id, m.id, 'n1'))!;
    assert.equal(r.missing, undefined);
    assert.equal(r.entries.length, 12);
    assert.equal((await orch.agentTranscript(t.id, m.id, 'n2'))!.missing, 'not-found');
    assert.equal(scripts.length, 5);
  });
});

// ---------- 独立副本（git worktree） ----------

describe('task worktrees', () => {
  const sh = (cwd: string, ...args: string[]) =>
    execSync(`git -c user.name=aga-test -c user.email=aga-test@example.invalid ${args.join(' ')}`, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const W = (nodeId: string, agent: AgentId, extra: object = {}) => ({ nodeId, agent, role: 'work' as const, model: '', effort: '', fast: false, ...extra });
  const R = (nodeId: string, agent: AgentId) => ({ nodeId, agent, role: 'review' as const, model: '', effort: '', fast: false });
  const wtOf = (t: Task) => t.worktree!;
  const data = (orch: InstanceType<typeof Orchestrator>) => (orch as any).data as { pendingRemovals?: { taskId: string }[]; worktreeRepos?: string[] };

  it('creates the worktree with the task; the task keeps the project as its identity', async () => {
    const { orch } = setup();
    const repo = makeRepo();
    const p = await orch.project(repo);
    assert.equal(p.worktree, 'ok');
    const t = await orch.createTask(repo, { worktree: { carry: true }, hint: 'Fix refund' });
    const direct = await orch.createTask(repo);
    assert.equal(t.cwd, repo);
    assert.equal(t.agentCwd, direct.agentCwd);
    assert.match(wtOf(t).branch, /^aga\/fix-refund-/);
    assert.ok(existsSync(join(wtOf(t).dir, 'refund.js')));
    assert.ok(wtOf(t).dir.startsWith(join(dataDir, 'worktrees')));
    const s = orch.state().tasks.find((x) => x.id === t.id)!;
    assert.equal(s.cwd, direct.agentCwd, 'grouped under its project in the sidebar');
    assert.equal(s.worktree?.branch, wtOf(t).branch);
    assert.equal(orch.state().tasks.find((x) => x.id === direct.id)!.worktree, undefined);
    assert.ok(data(orch).worktreeRepos?.includes(repo));
    assert.equal(orch.workDir(direct), repo);
    assert.equal(orch.workDir(t), wtOf(t).dir);
  });

  it('runs agents in the worktree and leaves the project folder alone', async () => {
    const { orch, fake } = setup();
    orch.updateSettings({ lang: 'en' });
    const repo = makeRepo();
    const t = await orch.createTask(repo, { worktree: true, hint: 'refund' });
    await orch.send(t.id, 'task', 'cc', null);
    assert.equal(fake.calls[0].cwd, wtOf(t).dir);
    assert.equal(fake.calls[0].agentCwd, orch.workView(t).agentCwd);
    assert.notEqual(fake.calls[0].agentCwd, t.agentCwd);
    assert.match(fake.calls[0].instructions ?? '', new RegExp(`isolated copy[\\s\\S]*${wtOf(t).branch.replace('/', '\\/')}`));
    assert.equal(readFileSync(join(repo, 'refund.js'), 'utf8'), 'const refunds = [];\n', 'the project is unchanged');
    assert.match(readFileSync(join(wtOf(t).dir, 'refund.js'), 'utf8'), /\/\/ cc/);
    const m = agentMsgs(t)[0];
    assert.deepEqual(m.diffStat?.map((d) => d.path), ['refund.js']);
    assert.deepEqual(m.files?.map((f) => f.path), ['refund.js']);
    assert.equal(wtOf(t).pending, 1, 'the sidebar count is stored when the run ends');
    assert.equal(orch.state().tasks.find((x) => x.id === t.id)!.worktree?.pending, 1);
    await orch.send(t.id, 'again', 'cc', null);
    assert.equal(fake.calls[1].cwd, wtOf(t).dir);
    assert.equal(fake.calls[1].resume, 'cc-session', 'the session resumes in the same folder');
    await orch.send(t.id, 'cx too', 'cx', null);
    assert.equal(fake.calls[2].projectId, undefined, 'no Codex project for a worktree');
  });

  it('is busy only in its own worktree', async () => {
    const { orch, fake } = setup((c) => ({ ...defaultScript(c), hold: true }));
    const repo = makeRepo();
    const t = await orch.createTask(repo, { worktree: true });
    const done = orch.send(t.id, 'task', 'cc', null);
    await waitFor(() => fake.calls.length === 1);
    assert.equal(orch.busyIn(repo), false, 'a running worktree task doesn’t block the project folder');
    assert.equal(orch.busyIn(wtOf(t).dir), true);
    const d = await orch.createTask(repo);
    const done2 = orch.send(d.id, 'task', 'cc', null);
    await waitFor(() => fake.calls.length === 2);
    assert.equal(orch.busyIn(repo), true, 'a direct task still does');
    fake.releaseAll();
    await Promise.all([done, done2]);
    assert.equal(orch.busyIn(repo), false);
  });

  it('runs two worktree tasks at once; applying both brings the second as conflicts', async () => {
    const { orch, fake } = setup((c) => ({ text: 'ok', edit: { 'refund.js': `// by ${c.prompt}\n` }, hold: true }));
    orch.updateSettings({ lang: 'en' });
    const repo = makeRepo();
    const a = await orch.createTask(repo, { worktree: true, hint: 'a' });
    const b = await orch.createTask(repo, { worktree: true, hint: 'b' });
    const runs = [orch.send(a.id, 'A', 'cc', null), orch.send(b.id, 'B', 'cx', null)];
    await waitFor(() => fake.calls.length === 2);
    assert.equal(orch.busyIn(repo), false);
    await assert.rejects(orch.applyWorktree(a.id), (e: any) => e.message === 'worktree-running');
    fake.releaseAll();
    await Promise.all(runs);
    assert.equal(readFileSync(join(wtOf(a).dir, 'refund.js'), 'utf8'), '// by A\n');
    assert.equal(readFileSync(join(wtOf(b).dir, 'refund.js'), 'utf8'), '// by B\n');
    const ra = await orch.applyWorktree(a.id);
    assert.equal(ra.result.status, 'applied');
    assert.equal(readFileSync(join(repo, 'refund.js'), 'utf8'), '// by A\n');
    assert.equal(ra.status.pendingTotal, 0);
    assert.equal(ra.status.canUndo, true);
    assert.ok(notes(a).includes('note.wtApplied'));
    const rb = await orch.applyWorktree(b.id);
    assert.equal(rb.result.status, 'conflicts');
    assert.deepEqual(rb.result.conflicts, ['refund.js']);
    assert.ok(notes(b).includes('note.wtConflicts'));
    // 撤销 B：回到 A 的版本
    const u = await orch.undoWorktreeApply(b.id);
    assert.deepEqual(u.undone, ['refund.js']);
    assert.equal(readFileSync(join(repo, 'refund.js'), 'utf8'), '// by A\n');
    assert.ok(notes(b).includes('note.wtUndone'));
  });

  it('refuses to apply while a task runs in the project or a merge is in progress', async () => {
    const { orch, fake } = setup((c) => ({ ...defaultScript(c), hold: c.prompt === 'hold' }));
    const repo = makeRepo();
    const t = await orch.createTask(repo, { worktree: true });
    await orch.send(t.id, 'task', 'cc', null);
    const d = await orch.createTask(repo);
    const run = orch.send(d.id, 'hold', 'cc', null);
    await waitFor(() => fake.calls.length === 2);
    await assert.rejects(orch.applyWorktree(t.id), (e: any) => e.message === 'task-running');
    fake.releaseAll();
    await run;
    // 项目里有进行中的合并
    sh(repo, 'checkout', '-q', '-b', 'side');
    writeFileSync(join(repo, 'refund.js'), 'side\n');
    sh(repo, 'commit', '-qam', 'side');
    sh(repo, 'checkout', '-q', '-');
    writeFileSync(join(repo, 'refund.js'), 'main\n');
    sh(repo, 'commit', '-qam', 'main');
    spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'merge', 'side'], { cwd: repo });
    await assert.rejects(orch.applyWorktree(t.id), (e: any) => e.message === 'git-op-in-progress');
    assert.equal((await orch.worktreeStatus(t.id)).projectOp, 'merge');
  });

  it('keeps the number of git processes for status, apply and undo low (each one is a wsl.exe on Windows without git)', async () => {
    const { gitProbe } = await import('../server/git.ts');
    const { orch } = setup();
    const repo = makeRepo({ 'calc.py': 'def add(a, b):\n    return a + b\n', 'README.md': 'r\n' });
    const t = await orch.createTask(repo, { worktree: true, hint: 'calc py sub' });
    writeFileSync(join(wtOf(t).dir, 'calc.py'), 'def add(a, b):\n    return a + b\n\ndef sub(a, b):\n    return a - b\n');
    writeFileSync(join(wtOf(t).dir, 'new.py'), 'n = 2\n');
    // 应用之后挂记着的树是排在仓库锁上的下一件事：等它做完再数
    const idle = () => (orch as any).projectLock(t, async () => {}) as Promise<void>;
    const count = async (fn: () => Promise<unknown>) => { await idle(); const n = gitProbe.spawns; await fn(); await idle(); return gitProbe.spawns - n; };
    const seen: Record<string, number> = {};
    seen.status = await count(() => orch.worktreeStatus(t.id));
    seen.apply = await count(() => orch.applyWorktree(t.id));
    seen.undo = await count(() => orch.undoWorktreeApply(t.id));
    writeFileSync(join(repo, 'calc.py'), 'def add(a, b):\n    return b + a\n');
    seen.conflicts = await count(async () => assert.equal((await orch.applyWorktree(t.id)).result.status, 'conflicts'));
    seen.undoAfterConflicts = await count(() => orch.undoWorktreeApply(t.id));
    // v1 是 状态 11、应用 40、撤销 33 个（应用之后又从头算了计数和状态）。应用里含排在后面的挂记着的树（3 个）；第一次取状态含问一次仓库位置
    const max = { status: 6, apply: 14, undo: 10, conflicts: 15, undoAfterConflicts: 10 };
    for (const k of Object.keys(max) as (keyof typeof max)[]) assert.ok(seen[k] <= max[k], `${k}: ${seen[k]} git processes (at most ${max[k]})`);
  });

  it('answers a status request during an apply with the apply’s own status', async () => {
    const { gitProbe } = await import('../server/git.ts');
    const { orch } = setup();
    const repo = makeRepo();
    const t = await orch.createTask(repo, { worktree: true });
    writeFileSync(join(wtOf(t).dir, 'refund.js'), '// wt\n');
    await orch.worktreeStatus(t.id);
    const n = gitProbe.spawns;
    const a = orch.applyWorktree(t.id);
    const [ra, s1, s2] = await Promise.all([a, orch.worktreeStatus(t.id), orch.worktreeStatus(t.id)]);
    assert.equal(s1, ra.status);
    assert.equal(s2, ra.status);
    assert.equal(s1.pendingTotal, 0);
    assert.ok(gitProbe.spawns - n <= 14, `${gitProbe.spawns - n}`);
    // 两个窗口同时取状态：共用一次
    const [x, y] = await Promise.all([orch.worktreeStatus(t.id), orch.worktreeStatus(t.id)]);
    assert.equal(x, y);
  });

  it('doesn’t pin the trees again when the task is deleted while an apply runs (the removal already dropped the ref)', async () => {
    const { gitProbe } = await import('../server/git.ts');
    const { orch } = setup();
    const repo = makeRepo();
    const t = await orch.createTask(repo, { worktree: true });
    const dir = wtOf(t).dir;
    writeFileSync(join(dir, 'refund.js'), '// wt\n');
    // 每个 git 慢一点：删除排进仓库锁的时候应用还没做完，挂树的那件事排在删除后面
    gitProbe.delayMs = 30;
    try {
      const a = orch.applyWorktree(t.id).catch(() => null);
      await new Promise((r) => setTimeout(r, 60));
      orch.deleteTask(t.id);
      await a;
      await waitFor(() => !existsSync(dir) && !(data(orch).pendingRemovals ?? []).some((x) => x.taskId === t.id), 10000);
      await ((orch as any).projectLock(t, async () => {}) as Promise<void>);
    } finally {
      gitProbe.delayMs = 0;
    }
    assert.equal(sh(repo, 'for-each-ref', 'refs/aga/wt').trim(), '');
  });

  it('rewrites an absolute gitdir in an existing worktree to a relative one when it meets the task', async () => {
    const { orch } = setup();
    const repo = makeRepo();
    const t = await orch.createTask(repo, { worktree: true });
    const dotgit = join(wtOf(t).dir, '.git');
    assert.match(readFileSync(dotgit, 'utf8'), /^gitdir: \.\.\//, 'new worktrees get a relative one');
    const name = readdirSync(join(repo, '.git', 'worktrees'))[0];
    writeFileSync(dotgit, `gitdir: ${join(repo, '.git', 'worktrees', name)}\n`);
    (orch as any).gitdirChecked.clear();
    assert.equal(orch.worktreeFolderOk(t.id), true);
    assert.match(readFileSync(dotgit, 'utf8'), /^gitdir: \.\.\//);
    assert.equal(sh(wtOf(t).dir, 'status', '--porcelain'), '');
    // 只看一次
    writeFileSync(dotgit, `gitdir: ${join(repo, '.git', 'worktrees', name)}\n`);
    orch.worktreeFolderOk(t.id);
    assert.match(readFileSync(dotgit, 'utf8'), /^gitdir: \//);
  });

  it('labels conflict markers with the project branch and the worktree branch; undo right after needs no force', async () => {
    const { orch } = setup();
    orch.updateSettings({ lang: 'en' });
    const repo = makeRepo({ 'f.txt': 'a\nb\nc\n' });
    const t = await orch.createTask(repo, { worktree: true });
    writeFileSync(join(wtOf(t).dir, 'f.txt'), 'a\nWT\nc\n');
    writeFileSync(join(repo, 'f.txt'), 'a\nPROJECT\nc\n');
    const r = await orch.applyWorktree(t.id);
    assert.equal(r.result.status, 'conflicts');
    const branch = sh(repo, 'symbolic-ref', '--short', 'HEAD').trim();
    assert.equal(r.status.projectBranch, branch);
    assert.equal(readFileSync(join(repo, 'f.txt'), 'utf8'), `a\n<<<<<<< project folder (${branch})\nPROJECT\n=======\nWT\n>>>>>>> ${wtOf(t).branch}\nc\n`);
    const u = await orch.undoWorktreeApply(t.id);
    assert.deepEqual(u.undone, ['f.txt']);
    assert.equal(readFileSync(join(repo, 'f.txt'), 'utf8'), 'a\nPROJECT\nc\n');
    assert.equal(u.status.pendingTotal, 1);
    assert.equal(u.status.canUndo, false);
  });

  it('runs parallel builders off the task worktree and puts the pick there, not in the project', async () => {
    const seen: Record<string, string> = {};
    const { orch } = setup((c) => {
      if (c.write) { seen[c.agent] = c.cwd; return { text: `${c.agent} version`, edit: { 'refund.js': `// by ${c.agent}\n` } }; }
      return { text: '```json\n{"verdict":"pass","pick":"B","summary":"B","items":[]}\n```' };
    });
    orch.updateSettings({ lang: 'en' });
    const repo = makeRepo();
    const t = await orch.createTask(repo, { worktree: true });
    await orch.runFlow(t.id, 'task', [W('a', 'cc', { group: 0 }), W('b', 'cx', { group: 0 }), R('r', 'cc')], { source: 'manual' });
    for (const a of ['cc', 'cx']) assert.ok(seen[a] && seen[a] !== repo && seen[a] !== wtOf(t).dir, a);
    assert.equal(readFileSync(join(wtOf(t).dir, 'refund.js'), 'utf8'), '// by cx\n');
    assert.equal(readFileSync(join(repo, 'refund.js'), 'utf8'), 'const refunds = [];\n');
    assert.ok(!existsSync(seen.cc) && !existsSync(seen.cx));
  });

  it('keeps attachments in the worktree', async () => {
    const { orch, fake } = setup();
    const repo = makeRepo();
    const t = await orch.createTask(repo, { worktree: true });
    const a = await orch.addAttachment(t.id, 'pic.png', Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    assert.ok(existsSync(join(wtOf(t).dir, a.path)));
    assert.ok(!existsSync(join(repo, a.path)));
    await orch.send(t.id, `look at ${a.path}`, 'cc', null);
    assert.equal(fake.calls[0].images?.[0]?.local, join(wtOf(t).dir, a.path));
  });

  it('deletes the worktree with the task, keeping unapplied work as a snapshot', async () => {
    const { orch } = setup();
    const repo = makeRepo();
    const t = await orch.createTask(repo, { worktree: true });
    await orch.send(t.id, 'task', 'cc', null);
    const w = wtOf(t);
    orch.deleteTask(t.id);
    await waitFor(() => !existsSync(w.dir) && !(data(orch).pendingRemovals ?? []).some((x) => x.taskId === t.id), 10000);
    assert.match(sh(repo, 'show', `refs/aga/snapshots/${t.id}:refund.js`), /\/\/ cc/);
    assert.equal(sh(repo, 'for-each-ref', `refs/heads/${w.branch}`).trim(), '');
  });

  it('keeps a pending removal when the folder can’t be removed, and retries at startup', { skip: process.getuid?.() === 0 }, async () => {
    const { orch } = setup();
    const repo = makeRepo();
    const t = await orch.createTask(repo, { worktree: true });
    const w = wtOf(t);
    const stuck = join(w.dir, 'stuck');
    mkdirSync(stuck);
    writeFileSync(join(stuck, 'f.txt'), 'f\n');
    chmodSync(stuck, 0o555);
    try {
      orch.deleteTask(t.id);
      assert.ok(data(orch).pendingRemovals?.some((x) => x.taskId === t.id));
      await waitFor(() => !existsSync(join(w.dir, '.git')) && !(orch as any).removing.size, 10000);
      await new Promise((r) => setTimeout(r, 50));
      assert.ok(data(orch).pendingRemovals?.some((x) => x.taskId === t.id), 'still pending');
      assert.ok(existsSync(stuck));
    } finally {
      chmodSync(stuck, 0o755);
    }
    await orch.reconcileWorktrees();
    assert.ok(!existsSync(w.dir));
    assert.ok(!data(orch).pendingRemovals?.some((x) => x.taskId === t.id));
    assert.match(sh(repo, 'show', `refs/aga/snapshots/${t.id}:stuck/f.txt`), /f/);
  });

  it('does not re-create a missing worktree for an attachment, and treats a folder without .git as missing', async () => {
    const { orch, fake } = setup();
    const repo = makeRepo();
    const t = await orch.createTask(repo, { worktree: true });
    const w = wtOf(t);
    rmSync(w.dir, { recursive: true, force: true });
    await assert.rejects(orch.addAttachment(t.id, 'a.png', Buffer.from([1, 2, 3])), (e: any) => e.message === 'worktree-missing');
    assert.ok(!existsSync(w.dir), 'no folder was made');
    // 有人建了个同名的空文件夹：不是副本
    mkdirSync(join(w.dir, '.aga'), { recursive: true });
    await orch.send(t.id, 'task', 'cc', null);
    assert.equal(fake.calls.length, 0);
    assert.equal(agentMsgs(t).at(-1)!.error, 'worktree-missing');
    assert.equal(w.missing, true);
  });

  it('keeps the sidebar order when it only refreshes worktree counts, and refreshes them after edits outside a run', async () => {
    const { orch } = setup();
    const repo = makeRepo();
    const t = await orch.createTask(repo, { worktree: true });
    const other = await orch.createTask(repo);
    (orch as any).touch(other, true);
    const order = () => orch.state().tasks.map((x) => x.id).filter((id) => id === t.id || id === other.id);
    assert.deepEqual(order(), [other.id, t.id]);
    const at = t.updatedAt;
    writeFileSync(join(wtOf(t).dir, 'x.txt'), 'x\n');
    await orch.worktreeTouched(t.id);
    assert.equal(orch.state().tasks.find((x) => x.id === t.id)!.worktree?.pending, 1, 'an edit outside a run updates the count');
    rmSync(join(wtOf(t).dir, 'x.txt'));
    const st = await orch.worktreeStatus(t.id);
    assert.equal(st.pendingTotal, 0);
    assert.equal(wtOf(t).pending, 0);
    assert.equal(t.updatedAt, at, 'reading the status doesn’t count as activity');
    assert.deepEqual(order(), [other.id, t.id]);
  });

  it('removes an orphan without deleting the user branch it has checked out', async () => {
    const { createTaskWorktree } = await import('../server/worktree.ts');
    const { orch } = setup();
    const repo = makeRepo();
    sh(repo, 'branch', 'develop');
    // 清理只看建过副本的仓库
    await orch.createTask(repo, { worktree: true });
    const root = { local: join(dataDir, 'worktrees'), relativeGitdir: false };
    const orphan = await createTaskWorktree({ cwd: repo }, { taskId: 'deadbeef', hint: 'fix thing', carry: false, root, inst: orch.instanceId, toAgent: (p) => p });
    sh(orphan.dir, 'checkout', '-q', 'develop');
    writeFileSync(join(orphan.dir, 'note.txt'), 'n\n');
    await orch.reconcileWorktrees({ before: Date.now() + 1000 });
    assert.ok(!existsSync(orphan.dir));
    assert.notEqual(sh(repo, 'for-each-ref', 'refs/heads/develop').trim(), '', 'the user branch stays');
    assert.equal(sh(repo, 'for-each-ref', `refs/heads/${orphan.branch}`).trim(), '', 'the AGA branch (nothing on it) is removed');
    assert.match(sh(repo, 'show', 'refs/aga/snapshots/deadbeef:note.txt'), /n/);
  });

  it('takes the snapshot once and remembers it on the pending removal', async () => {
    const { orch } = setup();
    const { snapshotRef } = await import('../server/worktree.ts');
    const repo = makeRepo();
    const a = await orch.createTask(repo, { worktree: true });
    writeFileSync(join(wtOf(a).dir, 'work.txt'), 'w\n');
    const ja = (orch as any).removalJob(a);
    assert.equal(await (orch as any).runRemoval(ja), true);
    assert.equal(ja.snap, sh(repo, 'rev-parse', snapshotRef(a.id)).trim(), 'the snapshot is recorded on the job');
    // 上次已经存过（记下了）：再试时不再存
    const b = await orch.createTask(repo, { worktree: true });
    writeFileSync(join(wtOf(b).dir, 'half-deleted.txt'), 'h\n');
    const jb = { ...(orch as any).removalJob(b), snap: null };
    assert.equal(await (orch as any).runRemoval(jb), true);
    assert.equal(spawnSync('git', ['rev-parse', '-q', '--verify', snapshotRef(b.id)], { cwd: repo }).status, 1, 'no second snapshot');
  });

  it('refuses to duplicate a worktree task', async () => {
    const { orch } = setup();
    const t = await orch.createTask(makeRepo(), { worktree: true });
    assert.throws(() => orch.duplicateTask(t.id), (e: any) => e.message === 'worktree-duplicate');
  });

  it('cleans up at startup: orphans of this instance, missing folders, stage leftovers; leaves other instances alone', async () => {
    const { createTaskWorktree } = await import('../server/worktree.ts');
    const { orch, fake } = setup();
    const repo = makeRepo();
    const t = await orch.createTask(repo, { worktree: true });
    const root = { local: join(dataDir, 'worktrees'), relativeGitdir: false };
    const mk = (inst: string, taskId: string) => createTaskWorktree({ cwd: repo }, { taskId, hint: taskId, carry: false, root, inst, toAgent: (p) => p });
    const orphan = await mk(orch.instanceId, 'deadtask');
    writeFileSync(join(orphan.dir, 'refund.js'), '// orphan work\n');
    const other = await mk('0123abcd', 'othertsk');
    const gone = await orch.createTask(repo, { worktree: true });
    rmSync(wtOf(gone).dir, { recursive: true, force: true });
    const { worktreeRoot } = await import('../server/platform.ts');
    const leftover = join(worktreeRoot(), `${t.id}-zz12ab34`);
    mkdirSync(join(leftover, 'a'), { recursive: true });
    writeFileSync(join(leftover, 'a', 'x.txt'), 'x');
    await orch.reconcileWorktrees({ before: Date.now() + 1000 });
    assert.ok(!existsSync(orphan.dir), 'the orphan is removed');
    assert.match(sh(repo, 'show', 'refs/aga/snapshots/deadtask:refund.js'), /orphan work/);
    assert.ok(existsSync(other.dir), 'another instance’s worktree is kept');
    assert.ok(existsSync(wtOf(t).dir), 'live tasks keep theirs');
    assert.equal(wtOf(gone).missing, true);
    assert.equal(orch.state().tasks.find((x) => x.id === gone.id)!.worktree?.missing, true);
    assert.ok(!existsSync(leftover), 'stage leftovers of our tasks are removed');
    await orch.send(gone.id, 'task', 'cc', null);
    assert.equal(fake.calls.length, 0, 'no agent starts in a missing folder');
    assert.equal(agentMsgs(gone).at(-1)!.error, 'worktree-missing');
    await assert.rejects(orch.worktreeStatus(gone.id), (e: any) => e.message === 'worktree-missing');
  });

  it('does not remove a worktree that is being created while the cleanup runs', async () => {
    const { orch } = setup();
    const repo = makeRepo();
    await orch.createTask(repo, { worktree: true });
    for (let i = 0; i < 200; i++) writeFileSync(join(repo, `u${i}.txt`), `${i}\n`);
    const base = readdirSync(join(dataDir, 'worktrees')).length;
    const creating = orch.createTask(repo, { worktree: { carry: true }, hint: 'race' });
    // 等副本开始建（文件夹出现），再开始清理
    await waitFor(() => readdirSync(join(dataDir, 'worktrees')).length > base || (orch as any).creating.size === 0, 10000).catch(() => {});
    const cleanup = orch.reconcileWorktrees({ before: Date.now() + 1000 });
    const t = await creating;
    await cleanup;
    assert.ok(existsSync(wtOf(t).dir));
    assert.ok(existsSync(join(wtOf(t).dir, 'u199.txt')));
    assert.ok(orch.task(t.id));
  });

  it('tells which projects can have a worktree', async () => {
    const { orch } = setup();
    const plain = tempDir('aga-plain-');
    assert.equal((await orch.project(plain)).worktree, 'not-git');
    await assert.rejects(orch.createTask(plain, { worktree: true }), (e: any) => e.message === 'worktree-unsupported');
    const empty = tempDir('aga-empty-');
    execSync('git init -q', { cwd: empty });
    assert.equal((await orch.project(empty)).worktree, 'no-commit');
    await assert.rejects(orch.createTask(empty, { worktree: true }), (e: any) => e.message === 'worktree-unsupported');
  });

  it('does not move worktree tasks’ Codex threads into the project', async () => {
    const projects: { id: string; name: string; roots: string[]; linked: boolean }[] = [];
    const moves: string[][] = [];
    const fake = fakeRunner((c) => ({ text: 'ok', session: c.cwd.includes(join(dataDir, 'worktrees')) ? 'cx-wt' : 'cx-direct' }));
    const orch = new Orchestrator({ run: fake.run, locate: allFound, syncApps: false, codex: { list: async () => projects, move: async (threads) => { moves.push(threads); return threads.length; } } });
    orch.updateSettings({ codexLinkedProjects: true });
    const repo = makeRepo();
    const d = await orch.createTask(repo);
    const w = await orch.createTask(repo, { worktree: true });
    await orch.send(d.id, 'hi', 'cx', null);
    await orch.send(w.id, 'hi', 'cx', null);
    projects.push({ id: 'cloud-1', name: 'demo', roots: [d.agentCwd], linked: true });
    await orch.syncProject(d.agentCwd);
    assert.deepEqual(moves, [['cx-direct']]);
  });

  // ---------- 副本的脚本（aga.json）和 .worktreeinclude ----------

  /** 仓库根目录带 aga.json 的仓库 */
  const scriptRepo = (worktree: object, files: Record<string, string> = {}) =>
    makeRepo({ 'refund.js': 'const refunds = [];\n', 'aga.json': JSON.stringify({ worktree }), ...files });
  const setupDone = (orch: InstanceType<typeof Orchestrator>, t: Task) => ((orch as any).setups.get(t.id)?.promise ?? Promise.resolve()) as Promise<void>;
  const trust = async (orch: InstanceType<typeof Orchestrator>, t: Task) => {
    const st = await orch.worktreeSetup(t.id, { trust: true, hash: wtOf(t).scripts!.hash });
    await setupDone(orch, t);
    return st;
  };

  it('asks before running the setup of a repo it hasn’t seen; nothing runs until allowed', async () => {
    const { orch } = setup();
    const repo = scriptRepo({ setup: 'touch setup-ran', teardown: ['echo bye'] });
    const t = await orch.createTask(repo, { worktree: true });
    const w = wtOf(t);
    assert.deepEqual(w.scripts && [w.scripts.setup, w.scripts.teardown, w.scripts.setupTimeoutMs, w.scripts.teardownTimeoutMs], [['touch setup-ran'], ['echo bye'], 600000, 60000]);
    assert.match(w.scripts!.hash, /^[0-9a-f]{64}$/);
    assert.equal(w.setup?.state, 'approval');
    assert.equal(orch.state().tasks.find((x) => x.id === t.id)!.worktree?.setup, 'approval');
    await new Promise((r) => setTimeout(r, 200));
    assert.ok(!existsSync(join(w.dir, 'setup-ran')), 'nothing ran');
    const st = await orch.worktreeStatus(t.id);
    assert.equal(st.trusted, false);
    assert.deepEqual(st.scripts, { setup: ['touch setup-ran'], teardown: ['echo bye'], hash: w.scripts!.hash });
    assert.equal(st.setup?.state, 'approval');
    // 界面看到的不是现在这组脚本、没允许就要跑：都不行
    await assert.rejects(orch.worktreeSetup(t.id, { trust: true, hash: '0000000000000000' }), (e: any) => e.message === 'worktree-scripts-changed');
    await assert.rejects(orch.worktreeSetup(t.id, {}), (e: any) => e.message === 'worktree-scripts-changed');
    assert.ok(!existsSync(join(w.dir, 'setup-ran')));
    // 不跑
    assert.equal((await orch.worktreeSetupSkip(t.id)).setup?.state, 'skipped');
    await assert.rejects(orch.worktreeSetupSkip(t.id), (e: any) => e.message === 'bad-request');
  });

  it('runs the setup once allowed (in the worktree, with the AGA_* variables) and next time without asking', async () => {
    const { orch } = setup();
    orch.updateSettings({ lang: 'en' });
    const repo = scriptRepo({ setup: ['echo hello-setup', 'printf "%s|%s|%s" "$AGA_TASK_ID" "$AGA_WORKTREE_BRANCH" "$AGA_SOURCE_CHECKOUT_PATH" > vars.txt', 'touch "$AGA_WORKTREE_PATH/setup-ran"'] });
    const t = await orch.createTask(repo, { worktree: true });
    const w = wtOf(t);
    const st = await trust(orch, t);
    assert.equal(st.trusted, true);
    assert.equal(w.setup?.state, 'ok');
    assert.ok(existsSync(join(w.dir, 'setup-ran')));
    assert.equal(readFileSync(join(w.dir, 'vars.txt'), 'utf8'), `${t.id}|${w.branch}|${repo}`);
    assert.match(w.setup?.log ?? '', /\$ echo hello-setup\nhello-setup\n/);
    assert.ok(w.setup!.endedAt! >= w.setup!.startedAt!);
    assert.ok(notes(t).includes('note.wtSetupOk'));
    const again = await orch.createTask(repo, { worktree: true });
    assert.equal(wtOf(again).setup?.state, 'running', 'allowed before: runs right away');
    await setupDone(orch, again);
    assert.equal(wtOf(again).setup?.state, 'ok');
    assert.ok(existsSync(join(wtOf(again).dir, 'setup-ran')));
    // 再跑一次
    rmSync(join(w.dir, 'setup-ran'));
    await orch.worktreeSetup(t.id);
    await setupDone(orch, t);
    assert.ok(existsSync(join(w.dir, 'setup-ran')));
  });

  it('records a failing setup with its exit code, step and output; runs aren’t blocked by it', async () => {
    const { orch, fake } = setup();
    const repo = scriptRepo({ setup: ['echo one', 'echo oops >&2; exit 3', 'touch never'] });
    const t = await orch.createTask(repo, { worktree: true });
    await trust(orch, t);
    const su = wtOf(t).setup!;
    assert.deepEqual([su.state, su.code, su.failedStep, su.timedOut, su.stopped], ['failed', 3, 1, undefined, undefined]);
    assert.match(su.log ?? '', /oops/);
    assert.ok(!existsSync(join(wtOf(t).dir, 'never')));
    const n = t.messages.find((m) => m.kind === 'note' && m.key === 'note.wtSetupFailed') as any;
    assert.deepEqual(n?.vars, { code: '3' });
    await orch.send(t.id, 'task', 'cc', null);
    assert.equal(fake.calls.length, 1);
    assert.equal((await orch.worktreeSetupSkip(t.id)).setup?.state, 'skipped');
  });

  it('starts a run only after a running setup has finished; stop while waiting cancels the run', async () => {
    let sawReady: boolean | null = null;
    const { orch, fake } = setup((c) => { sawReady = existsSync(join(c.cwd, 'ready')); return defaultScript(c); });
    const repo = scriptRepo({ setup: 'sleep 1; touch ready' });
    const first = await orch.createTask(repo, { worktree: true });
    await trust(orch, first);
    const t = await orch.createTask(repo, { worktree: true });
    assert.equal(wtOf(t).setup?.state, 'running');
    await orch.send(t.id, 'task', 'cc', null);
    assert.equal(sawReady, true, 'the agent saw the file the setup made');
    assert.equal(agentMsgs(t)[0].status, 'done');
    const u = await orch.createTask(repo, { worktree: true });
    const run = orch.send(u.id, 'task', 'cc', null);
    await waitFor(() => agentMsgs(u).length === 1);
    orch.stop(u.id);
    await run;
    assert.equal(agentMsgs(u)[0].status, 'stopped');
    assert.equal(fake.calls.length, 1, 'the stopped run never started');
    await setupDone(orch, u);
    assert.equal(wtOf(u).setup?.state, 'ok', 'the setup itself went on');
  });

  it('stops a running setup on request and when the task is deleted', async () => {
    const { orch } = setup();
    const repo = scriptRepo({ setup: 'sleep 0.2; touch go; sleep 30; touch late' });
    const first = await orch.createTask(repo, { worktree: true });
    const p = orch.worktreeSetup(first.id, { trust: true, hash: wtOf(first).scripts!.hash });
    await p;
    await assert.rejects(orch.worktreeSetup(first.id), (e: any) => e.message === 'worktree-setup-running');
    await waitFor(() => existsSync(join(wtOf(first).dir, 'go')));
    const st = await orch.worktreeSetupStop(first.id);
    assert.deepEqual([st.setup?.state, st.setup?.stopped, st.setup?.code], ['failed', true, null]);
    assert.ok(!notes(first).includes('note.wtSetupFailed'), 'no note when the user stopped it');
    const t = await orch.createTask(repo, { worktree: true });
    const w = wtOf(t);
    await waitFor(() => existsSync(join(w.dir, 'go')));
    const started = Date.now();
    orch.deleteTask(t.id);
    await waitFor(() => !existsSync(w.dir) && !(data(orch).pendingRemovals ?? []).some((x) => x.taskId === t.id), 15000);
    assert.ok(Date.now() - started < 10000, 'the setup was killed, not waited for');
  });

  it('runs the allowed teardown once before removing the worktree; an untrusted one never runs', async () => {
    const { orch } = setup();
    const td = { teardown: 'echo "$AGA_WORKTREE_BRANCH" > "$AGA_SOURCE_CHECKOUT_PATH/torn-down.txt"; test -e "$AGA_WORKTREE_PATH/.git" && echo yes >> "$AGA_SOURCE_CHECKOUT_PATH/torn-down.txt"' };
    const repo = scriptRepo(td);
    const t = await orch.createTask(repo, { worktree: true });
    const w = wtOf(t);
    assert.equal(w.setup, undefined, 'teardown only: no setup state');
    assert.equal((await orch.worktreeStatus(t.id)).trusted, false);
    await assert.rejects(orch.worktreeSetup(t.id), (e: any) => e.message === 'worktree-no-scripts');
    const st = await orch.worktreeSetup(t.id, { trust: true, hash: w.scripts!.hash });
    assert.equal(st.trusted, true);
    assert.equal(st.setup, undefined);
    orch.deleteTask(t.id);
    await waitFor(() => !existsSync(w.dir) && !(data(orch).pendingRemovals ?? []).some((x) => x.taskId === t.id), 10000);
    assert.equal(readFileSync(join(repo, 'torn-down.txt'), 'utf8'), `${w.branch}\nyes\n`, 'ran in the worktree before it was removed');
    // 没允许过的仓库
    const other = scriptRepo(td);
    const u = await orch.createTask(other, { worktree: true });
    const uw = wtOf(u);
    orch.deleteTask(u.id);
    await waitFor(() => !existsSync(uw.dir) && !(data(orch).pendingRemovals ?? []).some((x) => x.taskId === u.id), 10000);
    assert.ok(!existsSync(join(other, 'torn-down.txt')));
  });

  it('runs a teardown left over from the last session at startup, and only once', async () => {
    const { orch } = setup();
    const repo = scriptRepo({ teardown: 'echo x >> "$AGA_SOURCE_CHECKOUT_PATH/torn-down.txt"' });
    const t = await orch.createTask(repo, { worktree: true });
    await orch.worktreeSetup(t.id, { trust: true, hash: wtOf(t).scripts!.hash });
    const job = (orch as any).removalJob(t);
    assert.ok(job.teardown);
    assert.equal(job.teardown.source, repo);
    // 像上次删到一半退出了：任务已经不在、待删的记着 teardown
    (orch as any).data.tasks = (orch as any).data.tasks.filter((x: Task) => x.id !== t.id);
    (orch as any).data.pendingRemovals = [...((orch as any).data.pendingRemovals ?? []), job];
    await orch.reconcileWorktrees();
    assert.equal(readFileSync(join(repo, 'torn-down.txt'), 'utf8'), 'x\n');
    assert.equal(job.tornDown, true);
    assert.ok(!existsSync(wtOf(t).dir));
    await orch.reconcileWorktrees();
    assert.equal(readFileSync(join(repo, 'torn-down.txt'), 'utf8'), 'x\n');
  });

  it('does not run a left-over teardown at startup once scripts are turned off, but still removes the worktree', async () => {
    const { orch } = setup();
    const repo = scriptRepo({ teardown: 'echo x >> "$AGA_SOURCE_CHECKOUT_PATH/torn-down.txt"' });
    const t = await orch.createTask(repo, { worktree: true });
    await orch.worktreeSetup(t.id, { trust: true, hash: wtOf(t).scripts!.hash });
    const job = (orch as any).removalJob(t);
    assert.ok(job.teardown);
    (orch as any).data.tasks = (orch as any).data.tasks.filter((x: Task) => x.id !== t.id);
    (orch as any).data.pendingRemovals = [...((orch as any).data.pendingRemovals ?? []), job];
    orch.updateSettings({ worktreeScripts: false });
    try {
      await orch.reconcileWorktrees();
    } finally {
      orch.updateSettings({ worktreeScripts: true });
    }
    assert.ok(!existsSync(join(repo, 'torn-down.txt')), 'the teardown did not run');
    assert.ok(!existsSync(wtOf(t).dir));
    assert.ok(!(data(orch).pendingRemovals ?? []).some((x) => x.taskId === t.id));
  });

  it('counts a run waiting for setup as busy', async () => {
    const { orch } = setup();
    const repo = scriptRepo({ setup: 'sleep 0.5; touch ready' });
    const first = await orch.createTask(repo, { worktree: true });
    await trust(orch, first);
    const t = await orch.createTask(repo, { worktree: true });
    assert.equal(wtOf(t).setup?.state, 'running');
    const run = orch.send(t.id, 'task', 'cc', null);
    await waitFor(() => agentMsgs(t).length === 1);
    assert.equal((orch as any).isBusy(t.id, 'cc'), true, 'waiting for setup counts');
    assert.equal(orch.busyIn(wtOf(t).dir), true);
    await run;
    assert.equal((orch as any).isBusy(t.id, 'cc'), false);
  });

  it('finds aga.json at the real repo top when the project folder is a symlink into the repo', () => {
    const repo = makeRepo({ 'refund.js': 'x\n' });
    mkdirSync(join(repo, 'packages', 'app'), { recursive: true });
    const link = join(tempDir('aga-link-'), 'app');
    symlinkSync(join(repo, 'packages', 'app'), link);
    assert.equal(repoTopLocal(link, 'packages/app/'), repo);
    assert.equal(repoTopLocal(repo, ''), repo);
    // 文件夹不在了：按字面
    assert.equal(repoTopLocal('/nowhere/a/b', 'a/b/'), '/nowhere');
  });

  it('waits for a running .worktreeinclude copy before removing a deleted task’s worktree', async () => {
    const { orch } = setup();
    const t = await orch.createTask(makeRepo(), { worktree: true });
    const dir = wtOf(t).dir;
    // 像复制还在进行：删任务后要等它
    let finish = () => {};
    (orch as any).including.set(t.id, new Promise<void>((r) => { finish = r; }));
    orch.deleteTask(t.id);
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(existsSync(dir), 'not removed while the copy is still going');
    finish();
    (orch as any).including.delete(t.id);
    await waitFor(() => !existsSync(dir) && !(data(orch).pendingRemovals ?? []).some((x) => x.taskId === t.id), 10000);
  });

  it('copies ignored files listed in .worktreeinclude into the new worktree', async () => {
    const { orch } = setup();
    const repo = makeRepo({ 'refund.js': 'const refunds = [];\n', '.gitignore': '.env\nnode_modules/\n', '.worktreeinclude': '.env\n' });
    writeFileSync(join(repo, '.env'), 'SECRET=1\n');
    mkdirSync(join(repo, 'node_modules'));
    writeFileSync(join(repo, 'node_modules', 'x.js'), 'x\n');
    const t = await orch.createTask(repo, { worktree: true });
    const w = wtOf(t);
    assert.equal(readFileSync(join(w.dir, '.env'), 'utf8'), 'SECRET=1\n');
    assert.ok(!existsSync(join(w.dir, 'node_modules')), 'only what .worktreeinclude names');
    assert.deepEqual(w.included, { entries: 1 });
    assert.deepEqual((await orch.worktreeStatus(t.id)).included, { entries: 1 });
    const plain = await orch.createTask(makeRepo(), { worktree: true });
    assert.equal(wtOf(plain).included, undefined, 'no .worktreeinclude: nothing recorded');
  });

  it('reads no aga.json when scripts are off in the settings, and notes a broken one', async () => {
    const { orch } = setup();
    const repo = scriptRepo({ setup: 'touch setup-ran' });
    orch.updateSettings({ worktreeScripts: false });
    try {
      assert.equal(orch.currentSettings().worktreeScripts, false);
      const t = await orch.createTask(repo, { worktree: true });
      assert.equal(wtOf(t).scripts, undefined);
      assert.equal(wtOf(t).setup, undefined);
    } finally {
      orch.updateSettings({ worktreeScripts: true });
    }
    const bad = makeRepo({ 'refund.js': 'x\n', 'aga.json': '{ "worktree": { "setup": 5 } }' });
    const b = await orch.createTask(bad, { worktree: true });
    assert.equal(wtOf(b).scripts, undefined);
    const n = b.messages.find((m) => m.kind === 'note' && m.key === 'note.wtScriptsBad') as any;
    assert.match(n?.vars?.reason ?? '', /aga\.json: "setup" must be a string/);
  });

  it('can’t be told to trust scripts through the settings', async () => {
    const { orch } = setup();
    const repo = scriptRepo({ setup: 'touch setup-ran' });
    const t = await orch.createTask(repo, { worktree: true });
    const hash = wtOf(t).scripts!.hash;
    orch.updateSettings({ worktreeTrust: { [repo]: [hash] } } as any);
    assert.equal((orch.currentSettings() as any).worktreeTrust, undefined);
    assert.equal((orch as any).data.worktreeTrust?.[repo], undefined);
    assert.equal((await orch.worktreeStatus(t.id)).trusted, false);
    const again = await orch.createTask(repo, { worktree: true });
    assert.equal(wtOf(again).setup?.state, 'approval');
  });

  it('keeps at most 20 allowed script versions per repo and 200 repos', () => {
    const { orch } = setup();
    const d = (orch as any).data;
    d.worktreeTrust = {};
    for (let i = 0; i < 25; i++) (orch as any).addTrust('/r', `h${i}`);
    assert.deepEqual(d.worktreeTrust['/r'], Array.from({ length: 20 }, (_, i) => `h${i + 5}`));
    for (let i = 0; i < 205; i++) (orch as any).addTrust(`/repo${i}`, 'h');
    assert.equal(Object.keys(d.worktreeTrust).length, 200);
    assert.equal(d.worktreeTrust['/r'], undefined, 'the oldest repos went first');
    assert.ok(d.worktreeTrust['/repo204']);
    d.worktreeTrust = {};
  });

  it('marks a setup that was running when AGA quit as interrupted', async () => {
    const { orch } = setup();
    const t = await orch.createTask(makeRepo(), { worktree: true });
    wtOf(t).setup = { state: 'running', startedAt: Date.now() };
    (orch as any).publish(t);
    flush();
    const next = new Orchestrator({ run: fakeRunner(defaultScript).run, locate: allFound });
    const su = next.task(t.id)!.worktree!.setup!;
    assert.deepEqual([su.state, su.interrupted], ['failed', true]);
  });

  it('cleans the worktree settings', () => {
    const { orch } = setup();
    orch.updateSettings({ worktreeDefault: true, worktreeCarry: false, worktreeByProject: { '/a': true, '/b': false, '/c': 'yes', ['x'.repeat(5000)]: true, 'bad\u0001': true } } as any);
    let s = orch.currentSettings();
    assert.equal(s.worktreeDefault, true);
    assert.equal(s.worktreeCarry, false);
    assert.deepEqual(s.worktreeByProject, { '/a': true, '/b': false });
    orch.updateSettings({ worktreeByProject: { '/a': null, '/d': true } } as any);
    s = orch.currentSettings();
    assert.deepEqual(s.worktreeByProject, { '/b': false, '/d': true });
    orch.updateSettings({ worktreeDefault: 'yes' } as any);
    assert.equal(orch.currentSettings().worktreeDefault, true);
    orch.updateSettings({ worktreeByProject: { '/b': null, '/d': null } } as any);
    assert.equal(orch.currentSettings().worktreeByProject, undefined);
    orch.updateSettings({ worktreeScripts: false });
    assert.equal(orch.currentSettings().worktreeScripts, false);
    orch.updateSettings({ worktreeScripts: 'no' } as any);
    assert.equal(orch.currentSettings().worktreeScripts, false);
    orch.updateSettings({ worktreeScripts: true });
  });

  it('cleans the panel pins settings', () => {
    const { orch } = setup();
    const pins = () => orch.currentSettings().panelPins;
    const f = (path: string) => ({ kind: 'file', path });
    orch.updateSettings({ panelPins: { '/a': { 'f:x.md': f('x.md') }, '/b': { 'u:http://localhost:5173/': { kind: 'url', url: 'http://localhost:5173', title: ' Vite ' } } } } as any);
    assert.deepEqual(pins(), { '/a': [f('x.md')], '/b': [{ kind: 'url', url: 'http://localhost:5173/', title: 'Vite' }] });
    // 再加一次不变；key 和 id 对不上的不收
    orch.updateSettings({ panelPins: { '/a': { 'f:x.md': f('x.md'), 'f:y.md': f('z.md'), 'f:/abs': f('/abs') } } } as any);
    assert.deepEqual(pins()!['/a'], [f('x.md')]);
    orch.updateSettings({ panelPins: { '/a': { 'f:y.md': f('y.md') } } } as any);
    assert.deepEqual(pins()!['/a'], [f('x.md'), f('y.md')]);
    orch.updateSettings({ panelPins: { '/a': { 'f:x.md': null } } } as any);
    assert.deepEqual(pins()!['/a'], [f('y.md')]);
    // 不合法的项目 key
    orch.updateSettings({ panelPins: { ['x'.repeat(5000)]: { 'f:a': f('a') }, 'bad\u0001': { 'f:a': f('a') } } } as any);
    orch.updateSettings(JSON.parse('{"panelPins":{"__proto__":{"f:a":{"kind":"file","path":"a"}}}}'));
    assert.deepEqual(Object.keys(pins()!), ['/b', '/a']);
    // 一个项目最多 24 个
    const many: Record<string, unknown> = {};
    for (let i = 0; i < 30; i++) many[`f:p${i}`] = f(`p${i}`);
    orch.updateSettings({ panelPins: { '/c': many } } as any);
    assert.equal(pins()!['/c'].length, 24);
    orch.updateSettings({ panelPins: { '/c': { 'f:more': f('more') } } } as any);
    assert.equal(pins()!['/c'].length, 24);
    assert.ok(!pins()!['/c'].some((p) => p.kind === 'file' && p.path === 'more'));
    // 最多 50 个项目：多了丢最早的
    for (let i = 0; i < 47; i++) orch.updateSettings({ panelPins: { [`/p${i}`]: { 'f:a': f('a') } } } as any);
    assert.equal(Object.keys(pins()!).length, 50);
    assert.ok(pins()!['/b']);
    orch.updateSettings({ panelPins: { '/p47': { 'f:a': f('a') } } } as any);
    assert.equal(Object.keys(pins()!).length, 50);
    assert.equal(pins()!['/b'], undefined, 'the oldest project went first');
    // 去掉最后一个就删掉这个项目；全删了就没有 panelPins
    orch.updateSettings({ panelPins: { '/a': { 'f:y.md': null } } } as any);
    assert.equal(pins()!['/a'], undefined);
    const clear: Record<string, unknown> = {};
    for (const [k, list] of Object.entries(pins()!)) clear[k] = Object.fromEntries(list.map((p) => [p.kind === 'file' ? `f:${p.path}` : `u:${p.url}`, null]));
    orch.updateSettings({ panelPins: clear } as any);
    assert.equal(pins(), undefined);
  });
});

describe('Claude sign-in variables', () => {
  it('asks about the Claude Code it found and re-checks when agents are detected', async () => {
    freshState();
    const refreshed: (string | null)[] = [];
    const asked: (string | null)[] = [];
    const orch = new Orchestrator({
      run: fakeRunner(defaultScript).run, locate: allFound,
      claudeAuth: { info: (p) => { asked.push(p); return { source: 'env-token', windowsSide: true }; }, refresh: (p) => { refreshed.push(p); } },
    });
    assert.deepEqual(refreshed, ['/fake/cc'], 'checked once at start');
    const cc = orch.state().agents.find((a) => a.id === 'cc');
    assert.deepEqual(cc?.claudeAuth, { source: 'env-token', windowsSide: true });
    assert.equal(asked.at(-1), '/fake/cc');
    assert.equal(orch.state().agents.find((a) => a.id === 'cx')?.claudeAuth, undefined);
    await orch.check('cc');
    assert.ok(refreshed.length >= 2, 'Settings > Agents detection checks again');
  });
});

describe('detect', () => {
  // 对每个 agent 都一样：重新检测时路径没变，之前的检查结果留着；路径变了（设置里改了、装了别的版本），之前的结果不再算数
  it('Detect again keeps the check result when the path is the same and drops it when the path changed', async () => {
    freshState();
    const cliAt = () => { const p = join(tempDir('det-cli-'), 'gemini'); writeFileSync(p, '#!/bin/sh\n'); chmodSync(p, 0o755); return p; };
    let cli: string | null = cliAt();
    const orch = new Orchestrator({
      run: () => ({ done: Promise.resolve({ ok: true, text: 'OK' }), stop: () => {} }),
      locate: (a) => (a === 'gm' ? cli : null),
    });
    orch.updateSettings({ agents: ['gm'] });
    await orch.check('gm');
    const gm = () => orch.state().agents.find((a) => a.id === 'gm')!;
    assert.equal(gm().health, 'ready');
    orch.detect();
    assert.equal(gm().health, 'ready', 'same path: kept');
    cli = cliAt();
    orch.detect();
    assert.equal(gm().health, 'untested', 'path changed: dropped');
    cli = null;
    orch.detect();
    assert.equal(gm().health, 'missing');
  });
});

describe('handing the earlier conversation to another agent', () => {
  let repo: string;
  before(() => { repo = makeRepo(); });
  const block = /--- (Current request|这次的请求) ---/;
  const reply = (c: Call): Script => ({ text: `${c.agent} reply to: ${c.prompt.split(block).pop()!.trim().slice(0, 40)}` });

  it('an agent joining the task gets the earlier talk before its request; later runs resume without it', async () => {
    const { orch, fake } = setup(reply);
    const t = await orch.createTask(repo);
    await orch.send(t.id, 'first: plan the refund cache', 'cc', null);
    assert.doesNotMatch(fake.calls[0].prompt, block, 'nothing earlier for the very first run');

    await orch.send(t.id, 'second: now add tests', 'cx', null);
    const cx = fake.calls[1];
    assert.equal(cx.agent, 'cx');
    assert.equal(cx.resume, undefined);
    assert.match(cx.prompt, block);
    assert.match(cx.prompt, /first: plan the refund cache/);
    assert.match(cx.prompt, /cc reply to: first: plan the refund cache/);
    // 请求在最后，而且只出现一次（触发这次运行的那条用户消息不重复放进之前的对话）
    assert.ok(cx.prompt.trimEnd().endsWith('second: now add tests'));
    assert.equal(cx.prompt.split('second: now add tests').length, 2);

    await orch.send(t.id, 'third: run them', 'cx', null);
    assert.equal(fake.calls[2].prompt, 'third: run them', 'cx resumes its own session: nothing to add');
  });

  it('an agent coming back after others worked gets only what happened since its last reply', async () => {
    const { orch, fake } = setup(reply);
    const t = await orch.createTask(repo);
    await orch.send(t.id, 'one', 'cc', null);
    await orch.send(t.id, 'two', 'cx', null);
    await orch.send(t.id, 'three', 'cc', null);
    const back = fake.calls[2];
    assert.equal(back.resume, 'cc-session');
    assert.match(back.prompt, /Since your last reply|你上次回复之后/);
    assert.match(back.prompt, /cx reply to: two/);
    assert.doesNotMatch(back.prompt, /cc reply to: one/, 'its own earlier reply is already in its session');
    assert.ok(back.prompt.trimEnd().endsWith('three'));
  });

  it('steps inside one flow keep passing plan and notes as before, without an earlier-conversation block', async () => {
    const { orch, fake } = setup();
    const t = await orch.createTask(repo);
    await orch.send(t.id, 'add an idempotency key', 'cc', 'cx');
    assert.ok(fake.calls.length >= 2);
    for (const c of fake.calls) assert.doesNotMatch(c.prompt, block);
  });

  it('a long request leaves no room: the earlier talk is dropped instead of pushing the request off the command line', async () => {
    const { orch, fake } = setup(reply);
    const t = await orch.createTask(repo);
    await orch.send(t.id, 'short start', 'cc', null);
    const long = 'x'.repeat(19500);
    await orch.send(t.id, long, 'cx', null);
    assert.equal(fake.calls[1].prompt, long);
  });
});

describe('handing over: runs that did not happen in the session, steps of one flow, adopting, copies', () => {
  let repo: string;
  before(() => { repo = makeRepo(); });
  const block = /--- (Current request|这次的请求) ---/;
  const since = /Since your last reply|你上次回复之后/;
  const reply = (c: Call): Script => ({ text: `${c.agent} reply to: ${c.prompt.split(block).pop()!.trim().slice(0, 40)}` });

  it('a run that ended before starting (not signed in) does not count as the agent having seen what came before', async () => {
    freshState();
    const fake = fakeRunner(reply);
    let state: 'in' | 'out' = 'in';
    const orch = new Orchestrator({ run: fake.run, locate: allFound, agStatus: async () => state });
    const t = await orch.createTask(repo);
    if (platform === 'wsl') orch.task(t.id)!.cwd = '/mnt/c/aga-fake-project';
    await orch.compare(t.id, 'one', ['ag']);
    await orch.compare(t.id, 'two', ['cx']);
    // 登录过期：这次没启动
    (orch as any).agSignedIn.clear();
    state = 'out';
    await orch.compare(t.id, 'three', ['ag']);
    assert.equal(agentMsgs(orch.task(t.id)!).at(-1)!.error, 'ag-signin');
    state = 'in';
    await orch.compare(t.id, 'four', ['ag']);
    const last = fake.calls.at(-1)!;
    assert.equal(last.agent, 'ag');
    assert.match(last.prompt, since);
    assert.match(last.prompt, /cx reply to: two/);
  });

  it('the second step of the same agent in one flow does not get the block again', async () => {
    const { orch, fake } = setup(reply);
    const t = await orch.createTask(repo);
    await orch.send(t.id, 'one', 'cc', null);
    await orch.send(t.id, 'two', 'cx', null);
    const n = fake.calls.length;
    await orch.runFlow(t.id, 'three', [
      { nodeId: 'p', agent: 'cc', role: 'plan', model: '', effort: '', fast: false },
      { nodeId: 'w', agent: 'cc', role: 'work', model: '', effort: '', fast: false },
    ], { source: 'manual' });
    const [plan, work] = fake.calls.slice(n);
    assert.match(plan.prompt, since);
    assert.doesNotMatch(work.prompt, since);
  });

  it('adopting one answer of a comparison does not show the other answers as earlier talk', async () => {
    const { orch, fake } = setup(reply);
    const t = await orch.createTask(repo);
    const task = orch.task(t.id)!;
    await orch.compare(t.id, 'which cache?', ['cc', 'cx']);
    const c = task.messages.find((m) => m.kind === 'compare')!;
    await orch.adopt(t.id, c.id, 'cc', null);
    const adopt = fake.calls.at(-1)!;
    assert.equal(adopt.agent, 'cc');
    assert.doesNotMatch(adopt.prompt, block);
  });

  it('a copied task: Codex forks its thread with the history, so it gets no block', async () => {
    const { orch, fake } = setup((c) => ({ text: 'ok', session: c.fork ? `${c.agent}-fork` : `${c.agent}-session` }));
    const t = await orch.createTask(repo);
    await orch.send(t.id, 'one', 'cx', null);
    const copy = orch.duplicateTask(t.id);
    await orch.send(copy.id, 'two', 'cx', null);
    const call = fake.calls.at(-1)!;
    assert.equal(call.fork, true);
    assert.equal(call.prompt, 'two');
  });
});

describe('Antigravity sign-in check before a run', () => {
  let repo: string;
  before(() => { repo = makeRepo(); });
  // 只读的回答（compare），假引擎不写文件；WSL 上 Linux 目录里的项目不让 Windows 版 Antigravity 跑（另有一道检查）：假装项目在 Windows 盘上
  const answerOnly = () => ({ text: 'ok' });
  const onWindowsDrive = (orch: InstanceType<typeof Orchestrator>, id: string) => { if (platform === 'wsl') orch.task(id)!.cwd = '/mnt/c/aga-fake-project'; };
  it('stops at once with the sign-in command when agy is not signed in, and runs once it is (asking again only after a while)', async () => {
    freshState();
    const fake = fakeRunner(answerOnly);
    let state: 'in' | 'out' | 'unknown' = 'out';
    let asked = 0;
    const orch = new Orchestrator({ run: fake.run, locate: allFound, agStatus: async () => { asked++; return state; } });
    const t = await orch.createTask(repo);
    onWindowsDrive(orch, t.id);
    await orch.compare(t.id, 'hello', ['ag']);
    const task = orch.task(t.id)!;
    const m = agentMsgs(task).at(-1)!;
    assert.equal(m.status, 'error');
    assert.equal(m.error, 'ag-signin');
    assert.equal(fake.calls.length, 0, 'agy was not started');
    assert.equal(m.signIn?.where, 'local');
    assert.equal(m.signIn?.text, '/fake/ag login');
    assert.deepEqual(m.signIn?.run, { file: '/fake/ag', args: ['login'] });

    state = 'in';
    await orch.compare(t.id, 'hello again', ['ag']);
    assert.equal(fake.calls.length, 1);
    await orch.compare(t.id, 'and again', ['ag']);
    assert.equal(fake.calls.length, 2);
    assert.equal(asked, 2, 'a signed-in answer is kept for a while');
  });

  it('does not ask for other agents, and an unknown answer (old agy, errors) runs as before', async () => {
    freshState();
    const fake = fakeRunner(answerOnly);
    let asked = 0;
    const orch = new Orchestrator({ run: fake.run, locate: allFound, agStatus: async () => { asked++; return 'unknown'; } });
    const t = await orch.createTask(repo);
    onWindowsDrive(orch, t.id);
    await orch.compare(t.id, 'hi', ['cc']);
    assert.equal(asked, 0);
    await orch.compare(t.id, 'hi', ['ag']);
    assert.equal(asked, 1);
    assert.equal(fake.calls.at(-1)!.agent, 'ag');
  });
});

describe('Antigravity sign-in status and command', async () => {
  const { parseSignInStatus, signInCommand } = await import('../server/agSignIn.ts');
  it('reads login --status', () => {
    assert.equal(parseSignInStatus(0, ''), 'in');
    assert.equal(parseSignInStatus(1, "Error: not signed in; run 'agy login' to sign in"), 'out');
    assert.equal(parseSignInStatus(2, 'Usage: agy [flags]\nunknown command "login"'), 'unknown');
    assert.equal(parseSignInStatus(null, ''), 'unknown');
  });
  it('builds the command for this computer, WSL and SSH', () => {
    assert.equal(signInCommand('C:\\Users\\me\\.gemini\\bin\\agy.exe').text, '& "C:\\Users\\me\\.gemini\\bin\\agy.exe" login');
    const ssh = signInCommand('/home/me/.gemini/bin/agy', { kind: 'ssh', host: 'box', path: '/srv/app' });
    assert.equal(ssh.where, 'ssh');
    assert.equal(ssh.run, undefined, 'SSH: the user connects and runs it');
    const wsl = signInCommand('/home/me/.gemini/bin/agy', { kind: 'wsl', distro: 'Other', path: '/home/me/app' });
    assert.equal(wsl.where, 'wsl');
    assert.equal(wsl.place, 'Other');
    assert.deepEqual(wsl.run?.args.slice(-2), ['/home/me/.gemini/bin/agy', 'login']);
  });
});

describe('handing over: copies of imported tasks and comparisons the agent never ran in', () => {
  it('an answer that never started does not hide the other answers of that comparison', async () => {
    freshState();
    const block = /--- (Current request|这次的请求) ---/;
    const fake = fakeRunner((c) => ({ text: `${c.agent} said ${c.prompt.split(block).pop()!.trim().slice(0, 30)}` }));
    let state: 'in' | 'out' = 'in';
    const orch = new Orchestrator({ run: fake.run, locate: allFound, agStatus: async () => state });
    const t = await orch.createTask(makeRepo());
    if (platform === 'wsl') orch.task(t.id)!.cwd = '/mnt/c/aga-fake-project';
    await orch.compare(t.id, 'one', ['ag']);
    (orch as any).agSignedIn.clear();
    state = 'out';
    await orch.compare(t.id, 'which plan?', ['ag', 'cc']);
    state = 'in';
    await orch.compare(t.id, 'continue', ['ag']);
    const last = fake.calls.at(-1)!;
    assert.equal(last.agent, 'ag');
    assert.match(last.prompt, /cc said which plan\?/);
  });
});

describe('agents inside WSL: sign-in state, test and sign-in', async () => {
  const { parseStatus, statusScript, bwrapInstall } = await import('../server/agSignIn.ts');
  it('reads the sign-in state of all three and bubblewrap from one script run', () => {
    const s = statusScript({ cc: "/home/me/it's/claude", cx: '/x/codex', ag: '/home/me/.gemini/bin/agy' });
    assert.match(s, /'\/home\/me\/it'\\''s\/claude' auth status/);
    assert.match(s, /'\/x\/codex' login status/);
    assert.match(s, /agy' login --status/);
    const r = parseStatus([
      'cc_code=0', 'cc_out={   "loggedIn": true,   "authMethod": "claude.ai" }',
      'cx_code=1', 'cx_out=Not logged in',
      'ag_code=1', "ag_out=Error: not signed in; run 'agy login' to sign in",
      'bwrap=0', 'pkg=dnf', 'done=1',
    ].join('\n'));
    assert.deepEqual(r, { ok: true, signIn: { cc: 'in', cx: 'out', ag: 'out' }, bwrap: false, pkg: 'dnf' });
    assert.match(s, /timeout -k 5 20/);
    assert.ok(s.trimEnd().endsWith('echo done=1'), 'ends with a marker that also makes it exit 0');
    // 没跑完（发行版没起来、超时）：不当成“没装 bubblewrap”
    assert.deepEqual(parseStatus(''), { ok: false, signIn: {}, bwrap: true });
    assert.deepEqual(parseStatus('cx_code=0\ncx_out=Logged in using ChatGPT\nbwrap=1').signIn, { cx: 'in' });
    assert.deepEqual(parseStatus('cc_code=127\ncc_out=error: unknown command auth').signIn, { cc: 'unknown' });
    assert.equal(bwrapInstall('dnf'), 'sudo dnf install bubblewrap');
    assert.equal(bwrapInstall(), 'sudo apt install bubblewrap');
  });

  function wslSetup(statusOut: string, signIn: 'in' | 'out' = 'in') {
    freshState();
    const fake = fakeRunner(() => ({ text: 'OK' }));
    const scripts: string[] = [];
    const orch = new Orchestrator({
      run: fake.run, locate: allFound, agStatus: async () => signIn,
      wsl: {
        envOf: () => null,
        agents: async () => ({ paths: { cc: '/home/u/.local/bin/claude', ag: '/home/u/.gemini/bin/agy' }, home: '/home/u', at: Date.now() }),
        bash: async (_d, s) => { scripts.push(s); return statusOut; },
        distros: async () => ['Ubuntu'],
      },
    });
    return { orch, fake, scripts };
  }

  it('lists what is found in the distro and asks once a minute at most', async () => {
    const { orch, scripts } = wslSetup('cc_code=0\ncc_out={"loggedIn": false}\nag_code=0\nag_out=ok\nbwrap=0\npkg=apt-get\ndone=1');
    const r = await orch.wslStatus('ubuntu');
    assert.equal(r.distro, 'Ubuntu');
    assert.deepEqual(Object.keys(r.agents), ['cc', 'ag'], 'Codex is not installed there');
    assert.equal(r.agents.cc!.signIn, 'out');
    assert.equal(r.agents.ag!.signIn, 'in');
    assert.equal(r.bwrapInstall, 'sudo apt install bubblewrap');
    await orch.wslStatus('Ubuntu');
    assert.equal(scripts.length, 1);
    await assert.rejects(orch.wslStatus('Nope'), /not-found/);
  });

  it('a status run that did not finish is not kept, and does not claim bubblewrap is missing', async () => {
    const { orch, scripts } = wslSetup('cc_code=0\ncc_out={"loggedIn": true}');
    const r = await orch.wslStatus('Ubuntu');
    assert.equal(r.bwrap, true);
    await orch.wslStatus('Ubuntu');
    assert.equal(scripts.length, 2, 'asked again');
  });

  it('a test result that no longer matches the sign-in state is dropped; signing in clears it', async () => {
    let out = 'cc_code=0\ncc_out={"loggedIn": false}\nbwrap=1\ndone=1';
    freshState();
    const fake = fakeRunner(() => ({ ok: false, error: 'Not logged in · Please run /login', loggedOut: true }));
    const orch = new Orchestrator({
      run: fake.run, locate: allFound, agStatus: async () => 'in',
      wsl: { envOf: () => null, agents: async () => ({ paths: { cc: '/u/claude' }, home: '/u', at: 1 }), bash: async () => out, distros: async () => ['Ubuntu'] },
    });
    const r = await orch.checkInWsl('cc', 'Ubuntu');
    assert.equal(r.agents.cc!.check?.health, 'logged-out');
    out = out.replace('false', 'true');
    const after = await orch.wslStatus('Ubuntu', true);
    assert.equal(after.agents.cc!.signIn, 'in');
    assert.equal(after.agents.cc!.check, undefined);
  });

  it('tests the copy inside the distro, not the Windows one', async () => {
    const { orch, fake } = wslSetup('cc_code=0\ncc_out={"loggedIn": true}\nbwrap=1\ndone=1');
    const r = await orch.checkInWsl('cc', 'Ubuntu');
    const call = fake.calls.at(-1)!;
    assert.equal(call.exe, '/home/u/.local/bin/claude');
    assert.deepEqual(call.env, { kind: 'wsl', distro: 'Ubuntu', path: '/home/u' });
    assert.equal(r.agents.cc!.check?.health, 'ready');
  });

  it('Antigravity that is not signed in is not sent a message (it would wait at a browser sign-in)', async () => {
    const { orch, fake } = wslSetup('ag_code=1\nag_out=not signed in\nbwrap=1', 'out');
    const r = await orch.checkInWsl('ag', 'Ubuntu');
    assert.equal(fake.calls.length, 0);
    assert.equal(r.agents.ag!.check?.health, 'logged-out');
    const cmd = await orch.wslSignIn('cc', 'Ubuntu', false);
    assert.equal(cmd.text, '/home/u/.local/bin/claude auth login');
    assert.equal(cmd.where, 'wsl');
  });

  it('the local test of Antigravity asks first and does not run it when it is not signed in', async () => {
    freshState();
    const fake = fakeRunner(() => ({ text: 'OK' }));
    const orch = new Orchestrator({ run: fake.run, locate: allFound, agStatus: async () => 'out' });
    await orch.check('ag');
    assert.equal(fake.calls.length, 0);
    assert.equal(orch.state().agents.find((a) => a.id === 'ag')?.health, 'logged-out');
  });
});
