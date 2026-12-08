// agent 地图的详细内容（提示词、结果、工具调用）：每条消息一个文件 <数据目录>/agentmaps/<消息 id>.json。
// 不放进 state.json：内容可能很长，state.json 每次改动都整个重写、整个推给界面。
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentMapFile } from './agentmap.ts';
import { dataDir } from './store.ts';

const DIR = join(dataDir, 'agentmaps');
/** 消息 id 只有字母数字（文件名直接用它） */
const ID_RE = /^[\w-]{1,64}$/;
/** 运行中最多每秒写一次 */
const WRITE_EVERY_MS = 1000;
/** 所有文件加起来超过这么大时，启动时删掉最旧的 */
const MAX_TOTAL_BYTES = 200 * 1024 * 1024;

const fileOf = (messageId: string) => join(DIR, `${messageId}.json`);

export function readAgentMap(messageId: string): AgentMapFile | null {
  if (!ID_RE.test(messageId)) return null;
  try {
    const f = JSON.parse(readFileSync(fileOf(messageId), 'utf8'));
    return f && f.v === 1 && f.messageId === messageId && f.aliases && f.detail ? f as AgentMapFile : null;
  } catch { return null; }
}

/** 删掉了的（任务删了）：还在跑的那一步结束时不再写回来 */
const removed = new Set<string>();

function writeNow(f: AgentMapFile) {
  if (!ID_RE.test(f.messageId) || removed.has(f.messageId)) return;
  try {
    if (!existsSync(DIR)) mkdirSync(DIR, { recursive: true });
    const tmp = `${fileOf(f.messageId)}.tmp`;
    writeFileSync(tmp, JSON.stringify(f));
    renameSync(tmp, fileOf(f.messageId));
  } catch (e) {
    // 写不了（磁盘满、文件被占用）不影响运行，只是详细内容少了
    console.error('[aga] saving agent map failed:', e);
  }
}

const pending = new Map<string, { file: () => AgentMapFile; timer: NodeJS.Timeout | null; last: number }>();

/** 记下要写的内容；运行中频繁调用时最多每秒写一次。now = 立刻写（运行结束时） */
export function saveAgentMap(messageId: string, file: () => AgentMapFile, now = false) {
  if (removed.has(messageId)) return;
  let p = pending.get(messageId);
  if (!p) { p = { file, timer: null, last: 0 }; pending.set(messageId, p); }
  p.file = file;
  const write = () => {
    const q = pending.get(messageId);
    if (!q) return;
    if (q.timer) clearTimeout(q.timer);
    pending.delete(messageId);
    writeNow(q.file());
    lastWrite.set(messageId, Date.now());
  };
  const since = Date.now() - (lastWrite.get(messageId) ?? 0);
  if (now || since >= WRITE_EVERY_MS) return write();
  if (!p.timer) p.timer = setTimeout(write, WRITE_EVERY_MS - since);
}
const lastWrite = new Map<string, number>();

/** 退出前把还没写的写下去 */
export function flushAgentMaps() {
  for (const id of [...pending.keys()]) {
    const p = pending.get(id)!;
    if (p.timer) clearTimeout(p.timer);
    pending.delete(id);
    writeNow(p.file());
  }
}

/** 删掉这些消息的详细内容（任务删了，又没有别的任务用着这些消息） */
export function removeAgentMaps(messageIds: Iterable<string>) {
  for (const id of messageIds) {
    if (!ID_RE.test(id)) continue;
    removed.add(id);
    const p = pending.get(id);
    if (p?.timer) clearTimeout(p.timer);
    pending.delete(id);
    lastWrite.delete(id);
    try { rmSync(fileOf(id), { force: true }); } catch { /* 删不掉就算了 */ }
  }
}

/** 启动时：所有文件加起来太大就从最旧的删起；keep 是还被任务用着的消息（先删没人用的） */
export function pruneAgentMaps(keep: Set<string>, max = MAX_TOTAL_BYTES) {
  let files: { id: string; size: number; mtime: number; used: boolean }[];
  try {
    files = readdirSync(DIR).filter((n) => n.endsWith('.json')).map((n) => {
      const st = statSync(join(DIR, n));
      const id = n.slice(0, -5);
      return { id, size: st.size, mtime: st.mtimeMs, used: keep.has(id) };
    });
  } catch { return; }
  // 没人用的先删
  removeAgentMaps(files.filter((f) => !f.used).map((f) => f.id));
  const used = files.filter((f) => f.used).sort((a, b) => a.mtime - b.mtime);
  let total = used.reduce((n, f) => n + f.size, 0);
  const drop: string[] = [];
  for (const f of used) {
    if (total <= max) break;
    drop.push(f.id);
    total -= f.size;
  }
  removeAgentMaps(drop);
}
