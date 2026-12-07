// 读取各 agent 可选的模型。Codex 和 Antigravity 从引擎本身读；Claude Code 用它接受的模型别名。
import { execFile, spawn } from 'node:child_process';
import type { AgentId, ModelCatalog, ModelOption } from '../shared/types.ts';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { launchCmd } from './engines.ts';
import { childEnv, isPosixNative, winHome, windowsSideCwd } from './platform.ts';

const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

// 设置里指定的 .cmd / .ps1 不能直接启动：和跑任务一样经 launchCmd 转换
function run(exe: string, args: string[]): Promise<string> {
  const [cmd, pre] = launchCmd(exe);
  return new Promise((resolve, reject) => {
    execFile(cmd, [...pre, ...args], { cwd: windowsSideCwd, encoding: 'utf8', timeout: 60000, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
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

/** 读不到 Claude Code 的模型列表时用的别名（别名总是指向该系列的最新模型） */
export function claudeModels(): ModelOption[] {
  return ['fable', 'opus', 'sonnet', 'haiku'].map((id) => ({ id, label: id[0].toUpperCase() + id.slice(1), efforts: CLAUDE_EFFORTS, fast: id !== 'haiku' }));
}

/**
 * Claude Code 自己的模型列表（和它的 /model 选择器一样，带版本号，例如 Opus 5.5）：
 * 控制协议的 initialize 回复里的 models。“default”不要（AGA 有自己的“默认”），旧版本标成 more。
 */
export function parseClaudeModels(init: any): ModelOption[] {
  const list: any[] = Array.isArray(init?.models) ? init.models : [];
  return list
    .filter((m) => m && typeof m.value === 'string' && m.value !== 'default' && /^[\w.:-]{1,80}$/.test(m.value))
    .map((m) => ({
      id: m.value,
      label: String(m.displayName ?? m.value),
      efforts: Array.isArray(m.supportedEffortLevels) ? m.supportedEffortLevels.map(String) : [],
      fast: !!m.supportsFastMode,
      ...(m.description ? { hint: String(m.description) } : {}),
      ...(m.overflow ? { more: true } : {}),
    }));
}

/**
 * Claude Code 的“default”那一项实际是哪个模型：说明的第一段是模型名（“Opus 5.5 · …”），
 * 能对上列表里的显示名就给 id，否则给显示名本身
 */
export function claudeDefaultModel(init: any, models: ModelOption[]): string | undefined {
  const list: any[] = Array.isArray(init?.models) ? init.models : [];
  const d = list.find((m) => m?.value === 'default');
  const name = typeof d?.description === 'string' ? d.description.split(/\s+·\s+/)[0].trim() : '';
  if (!name || name.length > 60) return undefined;
  return models.find((m) => m.label.toLowerCase() === name.toLowerCase())?.id ?? name;
}

/** Claude Code 的 settings.json 顶层的 effortLevel（没设时 undefined） */
export function claudeDefaultEffort(json: string): string | undefined {
  try {
    const e = JSON.parse(json)?.effortLevel;
    return typeof e === 'string' && /^[a-z]{1,16}$/.test(e) ? e : undefined;
  } catch { return undefined; }
}

function readClaudeDefaultEffort(): string | undefined {
  const home = winHome ?? process.env.HOME ?? process.env.USERPROFILE;
  if (!home) return undefined;
  try { return claudeDefaultEffort(readFileSync(join(home, '.claude/settings.json'), 'utf8')); } catch { return undefined; }
}

/** 启动 Claude Code，发一个 initialize 控制请求（不调用模型、不花用量），取回模型列表和“默认”对应的模型 */
function readClaudeModels(exe: string): Promise<{ models: ModelOption[]; defaultModel?: string }> {
  return new Promise((resolve, reject) => {
    const [cmd, pre] = launchCmd(exe);
    const child = spawn(cmd, [...pre, '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'],
      { cwd: windowsSideCwd, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, env: childEnv() });
    let buf = '';
    let done = false;
    const finish = (err: Error | null, models?: { models: ModelOption[]; defaultModel?: string }) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { child.stdin?.end(); child.kill(); } catch { /* 已经退出 */ }
      if (err) reject(err); else resolve(models!);
    };
    const timer = setTimeout(() => finish(new Error('timeout')), 30000);
    child.on('error', (e) => finish(e));
    child.on('close', () => finish(new Error('claude exited before answering')));
    child.stdout!.setEncoding('utf8');
    child.stdout!.on('data', (d: string) => {
      buf += d;
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line.startsWith('{')) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.type === 'control_response' && msg.response?.request_id === 'aga-models') {
            const init = msg.response.response;
            const models = parseClaudeModels(init);
            finish(models.length ? null : new Error('empty model list'), { models, defaultModel: claudeDefaultModel(init, models) });
          }
        } catch { /* 不是 JSON 的行 */ }
      }
    });
    child.stdin!.on('error', () => { /* 进程已退出 */ });
    child.stdin!.write(`${JSON.stringify({ type: 'control_request', request_id: 'aga-models', request: { subtype: 'initialize' } })}\n`);
  });
}

/** Codex 的 config.toml 里是否默认开着加速（service_tier = "priority"） */
export function codexFastDefault(toml: string): boolean {
  // 只看顶层（第一个 [表] 之前）的设置
  const top = toml.split(/^\s*\[/m)[0];
  return /^\s*service_tier\s*=\s*["'](priority|fast)["']/m.test(top);
}

/** Codex 的 config.toml 顶层的 model / model_reasoning_effort（“默认”实际用的模型和强度） */
export function codexDefaults(toml: string): { model?: string; effort?: string } {
  const top = toml.split(/^\s*\[/m)[0];
  const get = (k: string) => new RegExp(`^\\s*${k}\\s*=\\s*["']([^"'\\r\\n]{1,80})["']`, 'm').exec(top)?.[1].trim();
  const model = get('model');
  const effort = get('model_reasoning_effort');
  return { ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
}

/**
 * Codex 的 config.toml 在哪：Windows / WSL 用 Windows 用户目录下的；原生 Linux 看 $CODEX_HOME，其次 ~/.codex。
 * Mac 暂时不读（和以前一样）
 */
export function codexConfigPath(o: { winHome: string | null; posix: boolean; env: NodeJS.ProcessEnv; home: string }): string | null {
  if (o.winHome) return join(o.winHome, '.codex/config.toml');
  if (!o.posix) return null;
  return o.env.CODEX_HOME ? join(o.env.CODEX_HOME, 'config.toml') : join(o.home, '.codex/config.toml');
}

function readCodexConfig(): string {
  const p = codexConfigPath({ winHome, posix: isPosixNative, env: process.env, home: homedir() });
  if (!p) return '';
  try { return readFileSync(p, 'utf8'); } catch { return ''; }
}

const cache = new Map<AgentId, ModelCatalog>();

export async function modelCatalog(agent: AgentId, exe: string | null, refresh = false): Promise<ModelCatalog> {
  if (!refresh && cache.has(agent)) return cache.get(agent)!;
  let catalog: ModelCatalog;
  // 加速：Codex 用 priority 服务档；Claude 的 fast mode 要账号开了额外用量才能用；Antigravity 没有
  // Ultracode 只有 Claude Code 有（不要额外用量，但会开很多子 agent、多花很多 token）
  if (agent === 'cc') {
    // 读 Claude Code 自己的列表；读不到（没装、太旧）时退回别名
    const read = exe ? await readClaudeModels(exe).catch(() => null) : null;
    const defaultEffort = readClaudeDefaultEffort();
    catalog = {
      agent, models: read?.models ?? claudeModels(), fast: true, fastDefault: false, ultracode: true,
      ...(read?.defaultModel ? { defaultModel: read.defaultModel } : {}), ...(defaultEffort ? { defaultEffort } : {}),
    };
    if (!read) { cache.delete(agent); return catalog; }
  }
  else if (!exe) catalog = { agent, models: [], fast: agent === 'cx', error: 'missing' };
  else {
    try {
      // 引擎刚启动时偶尔会超时、返回空列表：再试一次；还是空就当失败，不缓存，下次再读
      const read = async () => (agent === 'cx' ? parseCodexModels(await run(exe, ['debug', 'models'])) : parseAgyModels(await run(exe, ['models'])));
      let models = await read().catch(() => [] as ModelOption[]);
      if (!models.length) models = await read();
      if (!models.length) throw new Error('empty model list');
      if (agent === 'cx') {
        const toml = readCodexConfig();
        const d = codexDefaults(toml);
        catalog = {
          agent, models, fast: true, fastDefault: codexFastDefault(toml),
          ...(d.model ? { defaultModel: d.model } : {}), ...(d.effort ? { defaultEffort: d.effort } : {}),
        };
      } else catalog = { agent, models, fast: false };
    } catch (e: any) {
      catalog = { agent, models: [], fast: agent === 'cx', error: String(e?.message ?? e).slice(0, 300) };
    }
  }
  if (!catalog.error) cache.set(agent, catalog);
  return catalog;
}
