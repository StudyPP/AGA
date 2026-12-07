// 任务和设置保存在 ~/.aga/state.json（只存在本机）。
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { AgentHealth, AgentId, AgentUsage, Flow, Settings, Task } from '../shared/types.ts';

const DIR = process.env.AGA_HOME || join(homedir(), '.aga');
const FILE = join(DIR, 'state.json');

export interface Persisted {
  version: 1;
  settings: Settings;
  tasks: Task[];
  health: Partial<Record<AgentId, { health: AgentHealth; detail?: string; at: number }>>;
  flows: Flow[];
  usage: Record<AgentId, AgentUsage>;
  /** 项目文件夹（Windows 路径）→ 在 Codex / Antigravity 里对应的项目 id */
  appProjects: Record<string, { cx?: string; ag?: string; cxLinked?: boolean }>;
  /** 2 = 自动起名的流程已经从箭头串（“Opus → Codex ↻2”）改成按形状起的名字 */
  flowNames?: 2;
}

export const emptyUsage = (): AgentUsage => ({ since: Date.now(), runs: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0, costUsd: 0, ms: 0, byModel: {} });

const defaults = (): Persisted => ({
  version: 1,
  settings: {
    executor: 'cc', reviewer: 'cx', autoReview: true, lang: 'zh', recentProjects: [], projects: [], models: {},
    visibleModels: {}, visibleEfforts: {}, permission: 'auto', routing: true, maxLoops: 2, codexLinkedProjects: true, wslAgents: true,
  },
  tasks: [],
  health: {},
  flows: [],
  usage: { cc: emptyUsage(), cx: emptyUsage(), ag: emptyUsage() },
  appProjects: {},
});

/** 老用户（已有任务或项目）升级后不强制弹首次使用向导：直接记为已看过。全新安装保持没设置 */
export function migrateOnboarding(data: Pick<Persisted, 'settings' | 'tasks'>, now = Date.now()) {
  const s = data.settings;
  if (s.onboarding) return;
  const used = (data.tasks?.length ?? 0) > 0 || (s.projects?.length ?? 0) > 0 || (s.recentProjects?.length ?? 0) > 0;
  if (used) s.onboarding = { v: 1, closedAt: now, outcome: 'upgraded', step: 4 };
}

export function load(): Persisted {
  try {
    const raw = JSON.parse(readFileSync(FILE, 'utf8'));
    const d = defaults();
    const data: Persisted = { ...d, ...raw, settings: { ...d.settings, ...raw.settings }, usage: { ...d.usage, ...raw.usage } };
    // 旧版本没有项目列表：用最近的项目补上
    if (!raw.settings?.projects) data.settings.projects = [...data.settings.recentProjects];
    migrateOnboarding(data);
    // 上次退出时仍在运行的消息，标记为已停止
    for (const t of data.tasks) {
      for (const m of t.messages) {
        if (m.kind === 'agent' && m.status === 'running') m.status = 'stopped';
        // 上次退出时还在跑的流程也算结束了
        if (m.kind === 'flow' && m.live) m.live = false;
      }
    }
    return data;
  } catch {
    return defaults();
  }
}

let timer: NodeJS.Timeout | null = null;
let latest: Persisted | null = null;

export function save(data: Persisted, now = false) {
  latest = data;
  if (timer) clearTimeout(timer);
  const write = () => {
    timer = null;
    if (!latest) return;
    if (!existsSync(DIR)) mkdirSync(DIR, { recursive: true });
    const tmp = `${FILE}.tmp`;
    writeFileSync(tmp, JSON.stringify(latest));
    renameSync(tmp, FILE);
  };
  if (now) write();
  else timer = setTimeout(write, 400);
}

/** 退出前把还没写的立刻写下去：Electron 退出时不会等这 400ms 的计时器 */
export function flush() {
  if (timer && latest) save(latest, true);
}

export const dataDir = DIR;
