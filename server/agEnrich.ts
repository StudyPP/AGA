// agent 地图里 Antigravity 的子 agent：状态、用时、用量、工具和结果不在 agy 的输出里，从它自己写在磁盘上的记录里补上。
// 输出里启动子 agent 那一步的 DONE 只是“启动好了”（见 agNodes.ts）：子 agent 在那之后才开始写记录，所以运行中隔一会儿读一次，
// 读到最后一条是不再调工具的回复（或出错、取消）就是结束了；运行结束时每个再读一次，还没结束的由地图算作停下了（AGA 结束了引擎进程）。
// 记录的位置和读法见 transcript.ts（agLogFile / readAgChild / readAgChildEnv），算法见 agNodes.ts（agChildSummary）。
// 同一个节点读几次都行：工具列表是整个替换的，不会重复；本机的文件没变时用记住的结果。
import type { AgentMapFold, NodeEvent } from './agentmap.ts';
import { AG_CONVERSATION, agChildPatch, type AgChildSummary } from './agNodes.ts';
import type { TranscriptMissing } from '../shared/types.ts';

/** 读一个子 agent 的记录（会话编号、agy 报告的 log_uri）：算出来的内容，或读不到的原因 */
export type AgChildReader = (conversationId: string, file: string | undefined) => AgChildSummary | TranscriptMissing | Promise<AgChildSummary | TranscriptMissing>;

export interface AgEnricherOptions {
  /** 运行中每隔多久读一次（毫秒）；0 = 只在运行结束时读（WSL / SSH：每读一次都要连过去） */
  pollMs?: number;
  /** 运行结束时最多读几个（WSL / SSH 一个一个连过去读，别让这一步结束得太慢）；多出来的保持原样 */
  maxFinal?: number;
}

export interface AgEnricher {
  /** 地图收下的 node 事件：知道了子 agent 的会话编号就记下来，之后去读它的记录 */
  saw(e: NodeEvent): void;
  /** 运行结束（map.finish 之前）：不再定时读，等正在读的读完，再把每个子 agent 读一遍 */
  finish(): Promise<void>;
}

/**
 * changed：节点变了（推给界面、写详细内容）。读文件放到下一轮事件循环里做，不卡住正在处理的输出；同一时间只有一轮在读
 */
export function agEnricher(map: AgentMapFold, read: AgChildReader, changed: () => void, o: AgEnricherOptions = {}): AgEnricher {
  /** 子 agent 的会话编号 → log_uri（按看到的先后） */
  const kids = new Map<string, string | undefined>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let busy: Promise<void> | null = null;
  let done = false;

  const readOne = async (id: string) => {
    try {
      const s = await read(id, kids.get(id));
      if (typeof s === 'string') return;
      // 子 agent 的会话编号是节点的别名
      if (map.apply({ kind: 'node', ref: id, patch: agChildPatch(s) })) changed();
    } catch { /* 读不到就保持原样 */ }
  };
  const sweep = (ids?: string[]): Promise<void> => {
    if (busy) return busy;
    busy = (async () => {
      await new Promise<void>((resolve) => setImmediate(resolve));
      for (const id of ids ?? [...kids.keys()]) await readOne(id);
    })().finally(() => { busy = null; });
    return busy;
  };

  return {
    saw(e) {
      if (done || e.kind !== 'node') return;
      const r = e.patch?.ref;
      const id = r?.conversationId;
      if (!id || !AG_CONVERSATION.test(id)) return;
      kids.set(id, r?.file ?? kids.get(id));
      if (!timer && o.pollMs) {
        timer = setInterval(() => { void sweep(); }, o.pollMs);
        timer.unref?.();
      }
    },
    async finish() {
      done = true;
      if (timer) clearInterval(timer);
      timer = undefined;
      await busy;
      const ids = [...kids.keys()];
      await sweep(o.maxFinal != null ? ids.slice(-Math.max(0, o.maxFinal)) : ids);
    },
  };
}
