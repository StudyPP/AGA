// 开发用：设了 AGA_DEV_REPLAY=<录下的 jsonl>（AGA_ENGINE_TEE 录的那种）时，任务步骤不真的运行 agent，
// 按录下的输出一行一行回放给真的解析器（AGA_DEV_REPLAY_DELAY_MS 一行，默认 400ms）。
// 录音是 Claude Code 的 stream-json（每行有 type）时回放 Claude Code 的步骤；是 Antigravity（agy）的 stream-json（每行有 event）时回放 Antigravity 的步骤；
// 是 Codex app-server 的 JSON-RPC（每行有 method 或 id）时回放 Codex 的步骤：真的 Codex 驱动（runCodexAppServer）
// 连到测试用的假 app-server（test/fixtures/fake-codex-appserver.mjs 的 FAKE_REPLAY），由它按录音发通知。
// 用来不调模型地看 agent 地图的实时更新。只在从源码运行（tsx）时有效，打包好的应用不认这个变量。
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runCodexAppServer } from './codex-appserver.ts';
import { ADAPTERS, type EngineEvent, type RunHandle, type RunOptions } from './engines.ts';

export interface ReplayDeps {
  /** 回放哪个 agent 的步骤（按录音的格式定） */
  agent: 'cc' | 'cx' | 'ag';
  /** 一次任务步骤：按录下的输出回放 */
  run: (o: RunOptions) => RunHandle;
}

/** 录音的格式：第一行能读的 JSON 有 event 是 Antigravity，有 type 是 Claude Code，有 method / id 是 Codex；读不到时当 Claude Code（运行时再报错） */
export function replayFormat(file: string): 'cc' | 'cx' | 'ag' {
  let text = '';
  try { text = readFileSync(file, 'utf8'); } catch { return 'cc'; }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let v: any;
    try { v = JSON.parse(line); } catch { continue; }
    if (!v || typeof v !== 'object') continue;
    if (typeof v.event === 'string') return 'ag';
    if (typeof v.type === 'string') return 'cc';
    if ('method' in v || 'id' in v) return 'cx';
  }
  return 'cc';
}

/**
 * 只替换任务里这个 agent 的步骤（不是 WSL / SSH / 自定义的）；健康检查、生成流程这些照常用真的引擎（见 Orchestrator.run）。
 * 不报告会话和用量：录下的会话 id 不能拿来续接，录下的用量也不该算进真的用量统计
 */
export function devReplay(env: NodeJS.ProcessEnv = process.env, fromSource?: boolean): ReplayDeps | null {
  const file = env.AGA_DEV_REPLAY;
  if (!file) return null;
  // 打包后（esbuild 打成一个 .js / .cjs）import.meta.url 可能是空的：都算不是源码
  if (!(fromSource ?? String((import.meta as { url?: string }).url ?? '').endsWith('.ts'))) return null;
  const n = Number(env.AGA_DEV_REPLAY_DELAY_MS ?? 400);
  const delay = Number.isFinite(n) && n >= 0 ? n : 400;
  const agent = replayFormat(file);
  console.log(`[aga] AGA_DEV_REPLAY: ${agent === 'cx' ? 'Codex' : agent === 'ag' ? 'Antigravity' : 'Claude Code'} task steps replay ${file} (${delay} ms a line)`);
  return { agent, run: agent === 'cx' ? (o) => replayCodex(file, delay, o) : (o) => replayStream(agent, file, delay, o) };
}

/** 回放时不往外报的：会话、用量、额度 */
const quiet = (e: EngineEvent) => e.kind === 'session' || e.kind === 'usage' || e.kind === 'limits';

/** 一行一个 JSON 的输出（Claude Code、Antigravity 的 stream-json）：每行交给那个 agent 的解析器 */
function replayStream(agent: 'cc' | 'ag', file: string, delay: number, o: RunOptions): RunHandle {
  let stopped = false;
  let wake = () => {};
  const done = (async () => {
    let lines: string[];
    try { lines = readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()); } catch (e) { return { ok: false, error: String(e), text: '' }; }
    let text = '';
    let final: Extract<EngineEvent, { kind: 'done' }> | null = null;
    for (const line of lines) {
      // 每行至少让出一次：停止按钮、别的请求照常响应
      await new Promise<void>((r) => { wake = r; if (delay) setTimeout(r, delay); else setImmediate(r); });
      if (stopped) break;
      let ev: unknown;
      try { ev = JSON.parse(line); } catch { continue; }
      for (const e of ADAPTERS[agent].parse(ev)) {
        if (quiet(e)) continue;
        if (e.kind === 'text') text += e.delta ? e.text : (text ? '\n\n' : '') + e.text;
        if (e.kind === 'done') { final = e; continue; }
        o.onEvent(e);
      }
    }
    if (stopped) return { ok: false, error: 'stopped', text };
    // 和 runEngine 一样：没有成功的 result 就算失败（录到一半的）
    const f = final as Extract<EngineEvent, { kind: 'done' }> | null;
    if (f?.ok) return { ok: true, text };
    return { ok: false, error: f?.error || 'replay ended without a result', loggedOut: f?.loggedOut, text };
  })();
  return { done, stop: () => { stopped = true; wake(); } };
}

function replayCodex(file: string, delay: number, o: RunOptions): RunHandle {
  // 假的 app-server（只在源码里有；打包后 import.meta.url 可能是空的，所以用到时才算路径）
  const fake = fileURLToPath(new URL('../test/fixtures/fake-codex-appserver.mjs', import.meta.url));
  // 不续接、不分叉（假的 app-server 用自己的主线程 id 改写录音）；没有授权请求要回答
  const h = runCodexAppServer(process.execPath, '', {
    ...o, resume: undefined, fork: undefined, env: undefined, onApproval: undefined,
    onEvent: (e) => { if (!quiet(e)) o.onEvent(e); },
  }, [fake], { FAKE_REPLAY: file, FAKE_REPLAY_DELAY_MS: String(delay), FAKE_REPLAY_SHIFT_TIME: '1', ELECTRON_RUN_AS_NODE: '1' });
  return {
    done: h.done.then((r) => ({ ok: r.ok, text: r.text, ...(r.error ? { error: r.error } : {}), ...(r.loggedOut ? { loggedOut: true } : {}) })),
    stop: h.stop,
  };
}
