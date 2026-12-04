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

/** Antigravity：`agy models` 每行“模型名<Tab>显示名”；模型名里已经含有思考强度 */
export function parseAgyModels(text: string): ModelOption[] {
  return text.split(/\r?\n/)
    .map((l) => /^([\w.-]+)\t+(.+)$/.exec(l.trim()))
    .filter((m): m is RegExpExecArray => !!m)
    .map((m) => ({ id: m[1], label: m[2].trim(), efforts: [] }));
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
      catalog = agent === 'cx'
        ? { agent, models: parseCodexModels(await run(exe, ['debug', 'models'])), fast: true, fastDefault: readCodexFastDefault() }
        : { agent, models: parseAgyModels(await run(exe, ['models'])), fast: false };
    } catch (e: any) {
      catalog = { agent, models: [], fast: agent === 'cx', error: String(e?.message ?? e).slice(0, 300) };
    }
  }
  if (!catalog.error) cache.set(agent, catalog);
  return catalog;
}
