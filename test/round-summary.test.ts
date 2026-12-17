// 每轮结束后的总结、流程里的“总结”一步、画流程用的模型：都用假引擎，不运行真的 agent
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { AgentId, AgentMessage, FlowStep, ModelCatalog, Task, WslEnv } from '../shared/types.ts';
import type { WslAgents } from '../server/wsl.ts';
import type { RunHandle, RunOptions } from '../server/engines.ts';
import { makeRepo, tempDir, waitFor } from './helpers.ts';

process.env.AGA_HOME = tempDir('aga-home-');
const { Orchestrator } = await import('../server/orchestrator.ts');
const { dataDir, flush } = await import('../server/store.ts');
const { SUMMARY_INTRO, summaryPrompt } = await import('../server/prompts.ts');
const { isAgaPrompt } = await import('../server/history.ts');

interface Call { agent: AgentId; prompt: string; o: RunOptions }
interface Script { text?: string; ok?: boolean; edit?: boolean; hold?: boolean; session?: string }

const REVIEW_JSON = '```json\n{"verdict":"changes","summary":"one bug","items":[{"severity":"must","title":"null key","detail":"null is cached"},{"severity":"suggest","title":"add expiry","detail":""}]}\n```';
const isSummary = (p: string) => p.startsWith(SUMMARY_INTRO.en) || p.startsWith(SUMMARY_INTRO.zh);

/** 默认：执行改 refund.js，审查给两条意见，总结写一段话（会话 id 和别的不一样，好看出没记下） */
function defaultScript(c: Call): Script {
  if (isSummary(c.prompt)) return { text: '**Done** it', session: 'sum-session' };
  if (c.o.write) return { text: 'changed it', edit: true };
  if (c.prompt.includes('```diff')) return { text: REVIEW_JSON };
  return { text: `${c.agent} answer` };
}

function setup(respond: (c: Call) => Script = defaultScript, o: {
  locate?: (a: AgentId) => string | null; catalog?: (a: AgentId) => ModelCatalog;
  wsl?: { envOf: () => WslEnv | null; agents: () => Promise<WslAgents> }; draftTimeout?: number;
} = {}) {
  flush();
  rmSync(join(dataDir, 'state.json'), { force: true });
  const calls: Call[] = [];
  const holds: (() => void)[] = [];
  const stops: AgentId[] = [];
  const run = (agent: AgentId, prompt: string, ro: RunOptions): RunHandle => {
    const call = { agent, prompt, o: ro };
    calls.push(call);
    let stopped = false;
    let wake = () => {};
    const done = (async () => {
      const s = respond(call);
      const session = s.session ?? `${agent}-session`;
      ro.onEvent({ kind: 'session', id: session });
      if (s.text) ro.onEvent({ kind: 'text', text: s.text });
      if (s.edit) writeFileSync(join(ro.cwd, 'refund.js'), `// ${agent} ${Date.now()}\n`);
      if (s.hold) await new Promise<void>((r) => { wake = r; holds.push(r); });
      if (stopped) return { ok: false, error: 'stopped', session, text: s.text ?? '' };
      if (s.ok === false) return { ok: false, error: 'boom', session, text: '' };
      return { ok: true, session, text: s.text ?? '' };
    })();
    return { done, stop: () => { stopped = true; stops.push(agent); wake(); } };
  };
  const orch = new Orchestrator({
    run, locate: o.locate ?? ((a) => `/fake/${a}`),
    ...(o.catalog ? { modelCatalog: async (a: AgentId) => o.catalog!(a) } : {}),
    ...(o.wsl ? { wsl: o.wsl } : {}),
    ...(o.draftTimeout ? { draftTimeout: o.draftTimeout } : {}),
  });
  return { orch, calls, stops, releaseAll: () => holds.splice(0).forEach((r) => r()) };
}

const agentMsgs = (t: Task) => t.messages.filter((m): m is AgentMessage => m.kind === 'agent');
const side = (orch: InstanceType<typeof Orchestrator>, t: Task) => orch.state().tasks.find((x) => x.id === t.id)!;
const W = (nodeId: string, agent: AgentId, extra: Partial<FlowStep> = {}): FlowStep => ({ nodeId, agent, role: 'work', model: '', effort: '', fast: false, ...extra });
const R = (nodeId: string, agent: AgentId, extra: Partial<FlowStep> = {}): FlowStep => ({ nodeId, agent, role: 'review', model: '', effort: '', fast: false, ...extra });

describe('round summary', () => {
  it('summarises a two-step run after it ends: read-only, fresh session, no step, task status unchanged', async () => {
    const { orch, calls } = setup();
    orch.updateSettings({ lang: 'en', runSummary: { on: true } } as any);
    const t = await orch.createTask(makeRepo());
    await orch.send(t.id, 'add an idempotency key', 'cc', 'cx');
    assert.deepEqual(calls.map((c) => [c.agent, c.o.write]), [['cc', true], ['cx', false], ['cc', false]], 'the last builder writes the summary');
    const c = calls[2];
    assert.ok(c.prompt.startsWith(SUMMARY_INTRO.en));
    assert.equal(c.o.resume, undefined, 'a fresh session');
    assert.match(c.prompt, /Original request: add an idempotency key/);
    assert.match(c.prompt, /2 open/, 'review item counts');
    assert.match(c.prompt, /one bug/, 'review summary');
    assert.match(c.prompt, /- \[must\] null key \(open\)/, 'the review items, so Review and Open can name them');
    assert.match(c.prompt, /- \[suggest\] add expiry \(open\)/);
    assert.match(c.prompt, /```diff[\s\S]*refund\.js/, 'the current diff');
    assert.match(c.prompt, /do not run commands/i);
    assert.doesNotMatch(c.o.instructions ?? '', /aga-question|aga-next|aga-title/, 'no question, suggestion or title blocks');
    const [exec, , sum] = agentMsgs(t);
    assert.equal(sum.role, 'summary');
    assert.equal(sum.step, undefined);
    assert.equal(sum.flowId, exec.flowId);
    assert.equal(sum.text, '**Done** it');
    assert.equal(t.sessions.cc, 'cc-session', 'the summary does not take over the builder’s session');
    const s = side(orch, t);
    assert.equal(s.running, false);
    assert.deepEqual([s.statusKey, s.statusVars], ['side.reviewItems', { n: '2' }], 'the review still decides the status');
    assert.deepEqual(s.agents, ['cc', 'cx']);
  });

  it('writes the prompt in the interface language', async () => {
    const { orch, calls } = setup();
    orch.updateSettings({ lang: 'zh', runSummary: { on: true } } as any);
    const t = await orch.createTask(makeRepo());
    await orch.send(t.id, '加个缓存', 'cc', 'cx');
    assert.ok(calls[2].prompt.startsWith(SUMMARY_INTRO.zh));
    assert.match(calls[2].prompt, /原始请求：加个缓存/);
    assert.match(calls[2].prompt, /不要运行命令/);
  });

  it('is off by default and skips single steps, failures, stops, pauses, level stops and side-by-side', async () => {
    {
      const { orch, calls } = setup();
      const t = await orch.createTask(makeRepo());
      await orch.send(t.id, 'task', 'cc', 'cx');
      assert.equal(calls.length, 2, 'off by default');
    }
    const on = (respond?: (c: Call) => Script) => {
      const x = setup(respond);
      x.orch.updateSettings({ runSummary: { on: true } } as any);
      return x;
    };
    {
      const { orch, calls } = on();
      const t = await orch.createTask(makeRepo());
      await orch.send(t.id, 'task', 'cc', null);
      assert.equal(calls.length, 1, 'a single step is not summarised');
    }
    {
      const { orch, calls } = on((c) => (c.o.write ? defaultScript(c) : c.prompt.includes('```diff') ? { ok: false } : defaultScript(c)));
      const t = await orch.createTask(makeRepo());
      await orch.send(t.id, 'task', 'cc', 'cx');
      assert.equal(calls.length, 2, 'not after a failed step');
    }
    {
      const { orch, calls } = on((c) => ({ ...defaultScript(c), hold: !!c.o.write }));
      const t = await orch.createTask(makeRepo());
      const p = orch.send(t.id, 'task', 'cc', 'cx');
      await waitFor(() => calls.length === 1);
      orch.stop(t.id);
      await p;
      assert.equal(calls.length, 1, 'not after a stop');
    }
    {
      // 最后一步做完、总结开始前点了停止
      const { orch, calls } = on();
      const t = await orch.createTask(makeRepo());
      let asked = false;
      orch.on('task', (x: Task) => {
        if (asked || x.id !== t.id) return;
        const rv = agentMsgs(x).find((m) => m.role === 'review');
        if (rv?.status === 'done') { asked = true; orch.stop(t.id); }
      });
      await orch.send(t.id, 'task', 'cc', 'cx');
      assert.ok(asked);
      assert.equal(calls.length, 2, 'stop between the last step and the summary');
      await orch.send(t.id, 'again', 'cc', 'cx');
      assert.equal(calls.length, 5, 'the stop does not leak into the next run');
    }
    {
      let asked = false;
      const { orch, calls } = on((c) => {
        if (c.o.write && !asked) { asked = true; return { text: 'Which?\n```aga-question\n{"question":"Which?","options":["A","B"]}\n```' }; }
        return defaultScript(c);
      });
      const t = await orch.createTask(makeRepo());
      await orch.send(t.id, 'task', 'cc', 'cx');
      assert.equal(calls.length, 1, 'not while waiting for an answer');
      const q = agentMsgs(t)[0];
      await orch.answer(t.id, q.id, 'B');
      assert.deepEqual(calls.map((c) => [c.agent, c.o.write, isSummary(c.prompt)]), [['cc', true, false], ['cc', true, false], ['cx', false, false], ['cc', false, true]], 'the answered run finishes with a summary');
    }
    {
      const leveled = '```json\n{"verdict":"changes","summary":"no","level":0,"items":[]}\n```';
      const { orch, calls } = on((c) => (c.o.write ? defaultScript(c) : { text: leveled }));
      const t = await orch.createTask(makeRepo());
      const goal = { goal: '', levels: [{ name: 'Bad', desc: '', action: 'stop' as const }, { name: 'Good', desc: '', action: 'continue' as const }] };
      await orch.runFlow(t.id, 'task', [W('w', 'cx'), R('r', 'cc', { goal })], { source: 'manual' });
      assert.equal(calls.length, 2, 'not when the review level stops the flow');
    }
    {
      const { orch, calls } = on();
      const t = await orch.createTask(makeRepo());
      await orch.compare(t.id, 'which is better?');
      assert.ok(calls.length >= 2 && calls.every((c) => !isSummary(c.prompt)), 'not in side-by-side mode');
    }
  });

  it('a failed summary shows as failed but leaves the task status and notifications alone', async () => {
    const { orch } = setup((c) => (isSummary(c.prompt) ? { ok: false } : defaultScript(c)));
    orch.updateSettings({ runSummary: { on: true } } as any);
    const t = await orch.createTask(makeRepo());
    await orch.send(t.id, 'task', 'cc', 'cx');
    const sum = agentMsgs(t).at(-1)!;
    assert.deepEqual([sum.role, sum.status], ['summary', 'error']);
    assert.equal(side(orch, t).statusKey, 'side.reviewItems');
  });

  it('stays running until the summary is written, so “done” is reported once', async () => {
    const { orch } = setup();
    orch.updateSettings({ runSummary: { on: true } } as any);
    const t = await orch.createTask(makeRepo());
    const seen: boolean[] = [];
    orch.on('state', () => {
      const s = orch.state().tasks.find((x) => x.id === t.id);
      if (s && seen[seen.length - 1] !== s.running) seen.push(s.running);
    });
    await orch.send(t.id, 'task', 'cc', 'cx');
    while (seen[0] === false) seen.shift();
    assert.deepEqual(seen, [true, false], 'running once, between the steps too');
    assert.equal(side(orch, t).statusKey, 'side.reviewItems');
  });

  it('uses the agent, model and effort from settings; otherwise the last builder with its defaults', async () => {
    {
      const { orch, calls } = setup();
      orch.updateSettings({ models: { cx: { model: 'gpt-5', effort: 'high', fast: true } }, runSummary: { on: true, agent: 'cx', model: 'gpt-5-mini', effort: 'low' } } as any);
      const t = await orch.createTask(makeRepo());
      await orch.send(t.id, 'task', 'cc', 'cx');
      const c = calls.at(-1)!;
      assert.deepEqual([c.agent, c.o.model, c.o.effort, !!c.o.fast, !!c.o.ultracode], ['cx', 'gpt-5-mini', 'low', false, false]);
      assert.deepEqual([agentMsgs(t).at(-1)!.model, agentMsgs(t).at(-1)!.effort], ['gpt-5-mini', 'low']);
    }
    {
      const { orch, calls } = setup();
      orch.updateSettings({ models: { cc: { model: 'opus', effort: 'high', ultracode: true } }, runSummary: { on: true } } as any);
      const t = await orch.createTask(makeRepo());
      await orch.send(t.id, 'task', 'cc', 'cx');
      const c = calls.at(-1)!;
      assert.deepEqual([c.agent, c.o.model, c.o.effort, !!c.o.ultracode], ['cc', 'opus', 'high', false], 'automatic: the builder with its default model, no Ultracode');
    }
    {
      // 选的 agent 用不了：退回这一轮最后做事的 agent，不带选的模型
      const { orch, calls } = setup(defaultScript, { locate: (a) => (a === 'ag' ? null : `/fake/${a}`) });
      orch.updateSettings({ runSummary: { on: true, agent: 'ag', model: 'gemini-3-pro', effort: 'high' } } as any);
      const t = await orch.createTask(makeRepo());
      await orch.send(t.id, 'task', 'cx', 'cc');
      const c = calls.at(-1)!;
      assert.deepEqual([c.agent, c.o.model, c.o.effort], ['cx', undefined, undefined]);
    }
  });

  it('can be stopped, and is never resumed', async () => {
    const { orch, calls, releaseAll } = setup((c) => ({ ...defaultScript(c), hold: isSummary(c.prompt) }));
    orch.updateSettings({ runSummary: { on: true } } as any);
    const t = await orch.createTask(makeRepo());
    const p = orch.send(t.id, 'task', 'cc', 'cx');
    await waitFor(() => calls.length === 3);
    assert.equal(side(orch, t).running, true);
    orch.stop(t.id);
    await p;
    releaseAll();
    const sum = agentMsgs(t).at(-1)!;
    assert.deepEqual([sum.role, sum.status], ['summary', 'stopped']);
    assert.equal(t.stopped, undefined);
    await assert.rejects(orch.resume(t.id), /not-found/);
    assert.equal(calls.length, 3);
    assert.equal(side(orch, t).statusKey, 'side.reviewItems');
  });

  it('a stop clicked after the summary shows up but before its agent starts still stops it', async () => {
    // 第一次的总结一直跑（不停就不会结束）；之后的照常
    let first = true;
    const { orch, calls, stops } = setup((c) => {
      if (!isSummary(c.prompt) || !first) return defaultScript(c);
      first = false;
      return { ...defaultScript(c), hold: true };
    });
    orch.updateSettings({ runSummary: { on: true } } as any);
    const t = await orch.createTask(makeRepo());
    let asked = false;
    orch.on('task', (x: Task) => {
      if (asked || x.id !== t.id) return;
      // 总结的消息已经加上（显示在跑、有停止按钮），但 agent 还没启动：stop() 找不到在跑的 agent
      if (agentMsgs(x).some((m) => m.role === 'summary' && m.status === 'running')) { asked = true; orch.stop(t.id); }
    });
    await orch.send(t.id, 'task', 'cc', 'cx');
    assert.ok(asked);
    assert.equal(calls.length, 3);
    assert.deepEqual(stops, ['cc'], 'stopped as soon as it started');
    const sum = agentMsgs(t).at(-1)!;
    assert.deepEqual([sum.role, sum.status], ['summary', 'stopped']);
    assert.equal(side(orch, t).running, false);
    await orch.send(t.id, 'again', 'cc', 'cx');
    assert.equal(calls.length, 6, 'the stop does not leak into the next run');
    assert.equal(agentMsgs(t).at(-1)!.status, 'done');
  });

  it('in a WSL project, falls back when the chosen agent is not installed in the distro', async () => {
    const env: WslEnv = { kind: 'wsl', distro: 'Fake', path: '/home/x/app' };
    const { orch, calls } = setup(defaultScript, { wsl: { envOf: () => env, agents: async () => ({ paths: { cc: '/home/x/bin/claude', cx: '/home/x/bin/codex' }, at: 0 }) } });
    orch.updateSettings({ runSummary: { on: true, agent: 'ag', model: 'gemini-3-pro' } } as any);
    const t = await orch.createTask(makeRepo());
    assert.deepEqual(orch.task(t.id)!.env, env);
    await orch.send(t.id, 'task', 'cx', 'cc');
    const c = calls.at(-1)!;
    assert.ok(isSummary(c.prompt));
    assert.deepEqual([c.agent, c.o.model], ['cx', undefined], 'the last builder, not Antigravity');
    assert.equal(agentMsgs(t).at(-1)!.status, 'done');
  });
});

describe('summary step in a flow', () => {
  it('writes a summary instead of a review, even without changes, never loops, and replaces the automatic one', async () => {
    const { orch, calls } = setup((c) => (c.o.write ? { text: 'nothing to change' } : defaultScript(c)));
    orch.updateSettings({ lang: 'en', runSummary: { on: true } } as any);
    const t = await orch.createTask(makeRepo());
    await orch.runFlow(t.id, 'task', [W('w', 'cx'), R('s', 'cc', { kind: 'summary', loopTo: 0, model: 'sonnet' })], { source: 'manual', maxLoops: 3 });
    assert.deepEqual(calls.map((c) => [c.agent, c.o.write, isSummary(c.prompt)]), [['cx', true, false], ['cc', false, true]], 'no review prompt, no automatic summary afterwards');
    assert.doesNotMatch(calls[1].prompt, /"verdict"/);
    assert.match(calls[1].o.instructions ?? '', /Your part: Summary\./, 'the role’s instructions');
    assert.equal(calls[1].o.resume, undefined, 'a fresh session');
    const sum = agentMsgs(t).at(-1)!;
    assert.deepEqual([sum.role, sum.step, sum.review, sum.model], ['summary', 1, undefined, 'sonnet']);
    assert.ok(!t.messages.some((m) => m.kind === 'note' && m.key === 'note.noChanges'), 'not skipped for having no changes');
    assert.equal(t.sessions.cc, undefined);
  });

  it('keeps the review’s status in the sidebar after a summary step', async () => {
    const { orch, calls } = setup();
    const t = await orch.createTask(makeRepo());
    await orch.runFlow(t.id, 'task', [W('w', 'cx'), R('r', 'cc'), R('s', 'cx', { kind: 'summary' })], { source: 'manual' });
    assert.equal(calls.length, 3);
    assert.deepEqual(agentMsgs(t).map((m) => [m.role, m.status]), [['exec', 'done'], ['review', 'done'], ['summary', 'done']]);
    const s = side(orch, t);
    assert.deepEqual([s.statusKey, s.statusVars], ['side.reviewItems', { n: '2' }], 'the open review items are still shown');
  });

  it('a summary step after parallel builders takes the first finished branch; nobody is asked to pick', async () => {
    const { orch, calls } = setup();
    orch.updateSettings({ lang: 'en', runSummary: { on: true } } as any);
    const t = await orch.createTask(makeRepo());
    await orch.runFlow(t.id, 'task', [W('a', 'cc', { group: 0 }), W('b', 'cx', { group: 0 }), R('s', 'cc', { kind: 'summary' })], { source: 'manual' });
    assert.deepEqual(calls.map((c) => [c.agent, !!c.o.write, isSummary(c.prompt)]).sort(), [['cc', false, true], ['cc', true, false], ['cx', true, false]],
      'two builders and one summary: no pick prompt, no automatic summary afterwards');
    assert.ok(t.messages.some((m) => m.kind === 'note' && m.key === 'note.branchPicked'), 'a branch was put back');
    assert.ok(!t.messages.some((m) => m.kind === 'note' && m.key === 'note.branchesToReview'));
    assert.match(calls.find((c) => isSummary(c.prompt))!.prompt, /```diff[\s\S]*refund\.js/, 'the summary sees the picked changes');
  });

  it('a last group with a review and a summary step runs both and adds no automatic summary', async () => {
    const { orch, calls } = setup();
    orch.updateSettings({ lang: 'en', runSummary: { on: true } } as any);
    const t = await orch.createTask(makeRepo());
    await orch.runFlow(t.id, 'task', [W('w', 'cx'), R('r', 'cc', { group: 1 }), R('s', 'cx', { group: 1, kind: 'summary' })], { source: 'manual' });
    assert.equal(calls.length, 3);
    assert.equal(calls.filter((c) => isSummary(c.prompt)).length, 1, 'only the summary step');
    assert.deepEqual(agentMsgs(t).map((m) => m.role).sort(), ['exec', 'review', 'summary']);
    assert.ok(agentMsgs(t).every((m) => m.step != null), 'no automatic summary (it has no step)');
  });

  it('still adds the automatic summary when the summary step is not last', async () => {
    const { orch, calls } = setup();
    orch.updateSettings({ runSummary: { on: true } } as any);
    const t = await orch.createTask(makeRepo());
    await orch.runFlow(t.id, 'task', [W('w', 'cx'), R('s', 'cc', { kind: 'summary' }), W('w2', 'cx')], { source: 'manual' });
    assert.deepEqual(calls.map((c) => [c.agent, c.o.write, isSummary(c.prompt)]), [['cx', true, false], ['cc', false, true], ['cx', true, false], ['cx', false, true]]);
  });
});

describe('summary prompt', () => {
  it('clips long steps, counts review items and is skipped by the history import', () => {
    const p = summaryPrompt('en', {
      task: 'do it', loops: 2,
      steps: [
        { name: '1. Work', agent: 'cc', status: 'done', text: 'x'.repeat(10000), files: ['a.ts'] },
        { name: '2. Code review', agent: 'cx', status: 'done', text: '{"verdict":"changes"}', review: { verdict: 'changes', summary: 'meh', open: 1, sent: 2, ignored: 0 } },
      ],
    });
    assert.ok(p.startsWith(SUMMARY_INTRO.en));
    assert.ok(p.length < 6000, 'a long step is clipped');
    assert.match(p, /a\.ts/);
    assert.match(p, /1 open, 2 sent back to fix/);
    assert.match(p, /2 time/);
    assert.doesNotMatch(p, /"verdict"/, 'the raw review JSON is left out');
    assert.doesNotMatch(p, /```diff/, 'no diff section without changes');
    const many = summaryPrompt('zh', {
      task: 'x', loops: 0,
      steps: [{ name: '2. 审查', agent: 'cx', status: 'done', text: '', review: { verdict: 'changes', open: 12, sent: 0, ignored: 0,
        items: Array.from({ length: 12 }, (_, k) => ({ severity: 'must', title: `问题 ${k + 1}`, state: k ? 'open' : 'ignored' })) } }],
    });
    assert.match(many, /- \[must\] 问题 1（已忽略）|- \[must\] 问题 1 \(已忽略\)/);
    assert.match(many, /问题 10/);
    assert.doesNotMatch(many, /问题 11/, 'at most ten items');
    assert.match(many, /还有 2 条/);
    assert.ok(isAgaPrompt(p));
    assert.ok(isAgaPrompt(summaryPrompt('zh', { task: 'x', loops: 0, steps: [] })));
  });
});

describe('settings', () => {
  it('cleans the round summary setting and accepts partial patches', () => {
    const { orch } = setup();
    const s = () => orch.currentSettings().runSummary;
    assert.equal(s(), undefined, 'off by default');
    orch.updateSettings({ runSummary: { on: 'yes', agent: 'nope', model: 'a b' } } as any);
    assert.equal(s(), undefined);
    orch.updateSettings({ runSummary: { on: true, agent: 'cx', model: 'gpt-5', effort: 'low', extra: 1 } } as any);
    assert.deepEqual(s(), { on: true, agent: 'cx', model: 'gpt-5', effort: 'low' });
    orch.updateSettings({ runSummary: { on: false } } as any);
    assert.deepEqual(s(), { agent: 'cx', model: 'gpt-5', effort: 'low' }, 'turning it off keeps the choice');
    orch.updateSettings({ runSummary: { on: true } } as any);
    assert.deepEqual(s(), { on: true, agent: 'cx', model: 'gpt-5', effort: 'low' });
    orch.updateSettings({ runSummary: { model: 'gpt-5-mini', effort: '' } } as any);
    assert.deepEqual(s(), { on: true, agent: 'cx', model: 'gpt-5-mini' });
    orch.updateSettings({ runSummary: { agent: 'cc' } } as any);
    assert.deepEqual(s(), { on: true, agent: 'cc' }, 'another agent drops the old model');
    orch.updateSettings({ runSummary: { agent: '' } } as any);
    assert.deepEqual(s(), { on: true }, 'automatic');
    orch.updateSettings({ runSummary: null } as any);
    assert.equal(s(), undefined);
  });

  it('keeps the drawing model when other canvas settings change, and the other way round', () => {
    const { orch } = setup();
    const c = () => orch.currentSettings().canvas;
    orch.updateSettings({ canvas: { draft: { agent: 'cx', model: 'gpt-5', effort: 'low' } } } as any);
    assert.deepEqual(c()?.draft, { agent: 'cx', model: 'gpt-5', effort: 'low' });
    orch.updateSettings({ canvas: { edgeStyle: 'curve' } } as any);
    orch.updateSettings({ canvas: { recommend: false, commonModels: ['cc:opus'] } } as any);
    assert.deepEqual(c()?.draft, { agent: 'cx', model: 'gpt-5', effort: 'low' }, 'other canvas settings keep it');
    orch.updateSettings({ canvas: { draft: { model: 'gpt-5-mini' } } } as any);
    assert.deepEqual(c(), { recommend: false, commonModels: ['cc:opus'], edgeStyle: 'curve', draft: { agent: 'cx', model: 'gpt-5-mini', effort: 'low' } }, 'and it keeps them');
    orch.updateSettings({ canvas: { draft: { agent: 'nope' } } } as any);
    assert.equal(c()?.draft?.agent, 'cx', 'unknown agents are ignored');
    orch.updateSettings({ canvas: { draft: { agent: '' } } } as any);
    assert.equal(c()?.draft, undefined, 'automatic');
    orch.updateSettings({ canvas: { draft: { agent: 'cc' } } } as any);
    orch.updateSettings({ canvas: { draft: null } } as any);
    assert.equal(c()?.draft, undefined);
    assert.equal(c()?.edgeStyle, 'curve');
  });
});

describe('drawing flows', () => {
  const FLOW_JSON = '```json\n{"name":"x","steps":[{"agent":"cx","role":"work"},{"agent":"cc","role":"review","kind":"summary"}],"loop":{"from":1,"to":0}}\n```';
  const catalog = (a: AgentId): ModelCatalog => ({
    agent: a, fast: false,
    models: a === 'ag'
      ? [{ id: 'gemini-3-pro', label: 'Gemini 3 Pro', efforts: ['low', 'high'], variants: { low: 'gemini-3-pro-low', high: 'gemini-3-pro-high' } } as any]
      : [{ id: a === 'cc' ? 'haiku' : 'gpt-5', label: 'M', efforts: ['low', 'high'] }],
  });

  it('uses Claude Haiku by default, records usage, and never loops back from a summary step', async () => {
    const { orch, calls } = setup(() => ({ text: FLOW_JSON }), { catalog });
    orch.resetUsage('cc');
    const f = await orch.draftFlow('cx builds, cc sums up');
    assert.deepEqual(calls.map((c) => [c.agent, c.o.model, c.o.effort, c.o.write]), [['cc', 'haiku', undefined, false]]);
    assert.equal(orch.state().usage.cc!.runs, 1);
    assert.equal(f.nodes.length, 2);
    assert.equal(f.edges.length, 1, 'the loop from the summary step is dropped');
  });

  it('stops the agent and reports draft-timeout when it takes too long', async () => {
    const { orch, calls, stops } = setup(() => ({ text: FLOW_JSON, hold: true }), { catalog, draftTimeout: 50 });
    await assert.rejects(orch.draftFlow('x'), /draft-timeout/);
    assert.equal(calls.length, 1);
    assert.deepEqual(stops, ['cc']);
  });

  it('uses the agent, model and effort from Settings › Canvas, and falls back when that agent is off', async () => {
    {
      const { orch, calls } = setup(() => ({ text: FLOW_JSON }), { catalog });
      orch.updateSettings({ canvas: { draft: { agent: 'cx', model: 'gpt-5', effort: 'low' } } } as any);
      await orch.draftFlow('x');
      assert.deepEqual(calls.map((c) => [c.agent, c.o.model, c.o.effort]), [['cx', 'gpt-5', 'low']]);
    }
    {
      // Antigravity：强度拼进模型名
      const { orch, calls } = setup(() => ({ text: FLOW_JSON }), { catalog });
      orch.updateSettings({ canvas: { draft: { agent: 'ag', model: 'gemini-3-pro', effort: 'high' } } } as any);
      await orch.draftFlow('x');
      assert.deepEqual(calls.map((c) => [c.agent, c.o.model, c.o.effort]), [['ag', 'gemini-3-pro-high', undefined]]);
    }
    {
      const { orch, calls } = setup(() => ({ text: FLOW_JSON }), { catalog });
      orch.updateSettings({ disabledAgents: ['cx'], canvas: { draft: { agent: 'cx', model: 'gpt-5' } } } as any);
      await orch.draftFlow('x');
      assert.deepEqual(calls.map((c) => [c.agent, c.o.model]), [['cc', 'haiku']], 'back to the default');
    }
    {
      const { orch, calls } = setup(() => ({ text: FLOW_JSON }), { catalog, locate: (a) => (a === 'cc' ? null : `/fake/${a}`) });
      orch.updateSettings({ models: { cx: { model: 'gpt-5', effort: '' } } } as any);
      await orch.draftFlow('x');
      assert.deepEqual(calls.map((c) => [c.agent, c.o.model]), [['cx', 'gpt-5']], 'without Claude Code: the first available agent with its default model');
    }
  });
});
