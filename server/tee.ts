// 调试用的录制：设了 AGA_ENGINE_TEE=<目录> 时，把引擎的原始输出逐行记到 <目录>/<agent>-<时间>-<序号>.jsonl。
// 默认关闭，AGA 自己从不设；文件里有提示词和回复，只用来做测试样本（子 agent 等事件的真实格式）。
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

let seq = 0;

/** 这次运行的录制函数；没开时为 null。写失败（目录不可写）后不再尝试，不影响运行 */
export function engineTee(agent: string, dir = process.env.AGA_ENGINE_TEE): ((line: string) => void) | null {
  if (!dir) return null;
  const file = join(dir, `${agent}-${Date.now()}-${++seq}.jsonl`);
  let ok = true;
  try { mkdirSync(dir, { recursive: true }); } catch { ok = false; }
  return (line) => {
    if (!ok) return;
    try { appendFileSync(file, `${line}\n`); } catch { ok = false; }
  };
}
