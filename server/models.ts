// 读取各 agent 可选的模型。Codex 和 Antigravity 从引擎本身读；Claude Code 用它接受的模型别名。
import { execFile } from 'node:child_process';
import type { AgentId, ModelCatalog, ModelOption } from '../shared/types.ts';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { winHome, windowsSideCwd } from './platform.ts';

const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

function run(exe: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(exe, args, { cwd: windowsSideCwd, encoding: 'utf8', timeout: 60000, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
      (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });
}

/** Codex：`codex debug models` 输出模型目录 JSON，只取标为 list 的（隐藏的不显示） */
export function parseCodexModels(json: string): ModelOption[] {
  const d = JSON.parse(json);
  const list: any[] = Array.isArray(d) ? d : d.models ?? d.data ?? [];
  return list
    .filter((m) => m && m.slug && (m.visibility ?? 'list') === 'list')
    .map((m) => ({
      id: String(m.slug),
      label: String(m.display_name ?? m.slug),
      efforts: (m.supported_reasoning_levels ?? []).map((e: any) => String(e.effort ?? e)).filter(Boolean),
      fast: (m.service_tiers ?? []).some((t: any) => (t?.id ?? t) === 'priority' || (t?.id ?? t) === 'fast'),
    }));
}

const AGY_EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

/**
 * Antigravity：`agy models` 每行“模型名<Tab>显示名”，强度写在模型名末尾（gemini-4-neon-high）。
 * 这里按模型分组：先选模型，再选强度；运行时再拼回完整的模型名。
 */
export function parseAgyModels(text: string): ModelOption[] {
  const rows = text.split(/\r?\n/)
    .map((l) => /^([\w.-]+)\t+(.+)$/.exec(l.trim()))
    .filter((m): m is RegExpExecArray => !!m)
    .map((m) => ({ id: m[1], label: m[2].trim() }));
  const groups = new Map<string, ModelOption>();
  for (const r of rows) {
    const m = /^(.*)-(minimal|low|medium|high|xhigh|max)$/.exec(r.id);
    const base = m ? m[1] : r.id;
    const label = m ? r.label.replace(/\s*\((minimal|low|medium|high|x-?high|max)\)\s*$/i, '') : r.label;
    const g = groups.get(base) ?? { id: base, label, efforts: [], variants: {} };
    if (m) { g.efforts.push(m[2]); g.variants![m[2]] = r.id; } else g.variants![''] = r.id;
    groups.set(base, g);
  }
  return [...groups.values()].map((g) => ({ ...g, efforts: AGY_EFFORTS.filter((e) => g.efforts.includes(e)) }));
}

/** 把“模型 + 强度”换回 Antigravity 的完整模型名；没有对应的强度时用中间那档 */
export function agyModelId(option: ModelOption | undefined, model: string, effort: string): string {
  const v = option?.variants;
  if (!v) return model;
  if (effort && v[effort]) return v[effort];
  if (v['']) return v[''];
  const efforts = option!.efforts;
  const pick = efforts.includes('medium') ? 'medium' : efforts[Math.floor(efforts.length / 2)];
  return v[pick] ?? model;
}

export function claudeModels(): ModelOption[] {
  // Claude Code 接受别名，别名总是指向该系列的最新模型
  return ['fable', 'opus', 'sonnet', 'haiku'].map((id) => ({ id, label: id[0].toUpperCase() + id.slice(1), efforts: CLAUDE_EFFORTS, fast: id !== 'haiku' }));
}

/** Codex 的 config.toml 里是否默认开着加速（service_tier = "priority"） */
export function codexFastDefault(toml: string): boolean {
  // 只看顶层（第一个 [表] 之前）的设置
  const top = toml.split(/^\s*\[/m)[0];
  return /^\s*service_tier\s*=\s*["'](priority|fast)["']/m.test(top);
}

function readCodexFastDefault(): boolean {
  if (!winHome) return false;
  try { return codexFastDefault(readFileSync(join(winHome, '.codex/config.toml'), 'utf8')); } catch { return false; }
}

const cache = new Map<AgentId, ModelCatalog>();

export async function modelCatalog(agent: AgentId, exe: string | null, refresh = false): Promise<ModelCatalog> {
  if (!refresh && cache.has(agent)) return cache.get(agent)!;
  let catalog: ModelCatalog;
  // 加速：Codex 用 priority 服务档；Claude 的 fast mode 要账号开了额外用量才能用；Antigravity 没有
  if (agent === 'cc') catalog = { agent, models: claudeModels(), fast: true, fastDefault: false };
  else if (!exe) catalog = { agent, models: [], fast: agent === 'cx', error: 'missing' };
  else {
    try {
      // 引擎刚启动时偶尔会超时、返回空列表：再试一次；还是空就当失败，不缓存，下次再读
      const read = async () => (agent === 'cx' ? parseCodexModels(await run(exe, ['debug', 'models'])) : parseAgyModels(await run(exe, ['models'])));
      let models = await read().catch(() => [] as ModelOption[]);
      if (!models.length) models = await read();
      if (!models.length) throw new Error('empty model list');
      catalog = agent === 'cx'
        ? { agent, models, fast: true, fastDefault: readCodexFastDefault() }
        : { agent, models, fast: false };
    } catch (e: any) {
      catalog = { agent, models: [], fast: agent === 'cx', error: String(e?.message ?? e).slice(0, 300) };
    }
  }
  if (!catalog.error) cache.set(agent, catalog);
  return catalog;
}
