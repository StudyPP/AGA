// 开发用：设了 AGA_DEV_REPLAY=<录下的 jsonl>（AGA_ENGINE_TEE 录的那种）时，Claude Code 不真的运行，
// 按录下的输出一行一行回放给真的解析器（AGA_DEV_REPLAY_DELAY_MS 一行，默认 400ms）。
// 用来不调模型地看 agent 地图的实时更新。只在从源码运行（tsx）时有效，打包好的应用不认这个变量。
import { readFileSync } from 'node:fs';
import { ADAPTERS, type EngineEvent, type RunHandle, type RunOptions } from './engines.ts';

export interface ReplayDeps {
  /** 一次 Claude Code 任务步骤：按录下的输出回放 */
  run: (o: RunOptions) => RunHandle;
}

/**
 * 只替换任务里 Claude Code 的步骤（不是 WSL / SSH / 自定义的）；健康检查、生成流程这些照常用真的引擎（见 Orchestrator.run）。
 * 不报告会话和用量：录下的会话 id 不能拿来 --resume，录下的用量也不该算进真的用量统计
 */
export function devReplay(env: NodeJS.ProcessEnv = process.env, fromSource?: boolean): ReplayDeps | null {
  const file = env.AGA_DEV_REPLAY;
  if (!file) return null;
  // 打包后（esbuild 打成一个 .js / .cjs）import.meta.url 可能是空的：都算不是源码
  if (!(fromSource ?? String((import.meta as { url?: string }).url ?? '').endsWith('.ts'))) return null;
  const n = Number(env.AGA_DEV_REPLAY_DELAY_MS ?? 400);
  const delay = Number.isFinite(n) && n >= 0 ? n : 400;
  console.log(`[aga] AGA_DEV_REPLAY: Claude Code task steps replay ${file} (${delay} ms a line)`);
  return {
    run: (o) => {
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
          for (const e of ADAPTERS.cc.parse(ev)) {
            if (e.kind === 'session' || e.kind === 'usage' || e.kind === 'limits') continue;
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
    },
  };
}
