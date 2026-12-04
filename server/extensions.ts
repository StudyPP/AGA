// 三个 agent 的插件、技能和 MCP：读取列表，以及启用/停用/移除。
// 原则：能用官方命令就用官方命令；没有命令时才改配置文件，并且先备份。
// 不读取、不返回任何密钥（MCP 的 env、headers 一律去掉）。
import { execFile } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import type { AgentId, ExtItem, ExtKind, ExtList } from '../shared/types.ts';
import { dataDir } from './store.ts';
import { winHome, windowsSideCwd } from './platform.ts';

const HOME = winHome ?? homedir();

// ---------- 小工具 ----------

function run(exe: string, args: string[], timeoutMs = 60000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(exe, args, { cwd: windowsSideCwd ?? HOME, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => (err ? reject(new Error((stderr || err.message).trim().slice(0, 400))) : resolve(stdout)));
  });
}

const readJson = (p: string): any => {
  try {
    const s = readFileSync(p, 'utf8').trim();
    return s ? JSON.parse(s) : null;
  } catch { return null; }
};

const dirs = (p: string): string[] => {
  try { return readdirSync(p).filter((n) => { try { return statSync(join(p, n)).isDirectory(); } catch { return false; } }); } catch { return []; }
};

/** 读 SKILL.md 开头的 name / description */
export function skillMeta(file: string): { name?: string; description?: string } {
  try {
    const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(readFileSync(file, 'utf8'));
    if (!m) return {};
    const get = (k: string) => {
      const r = new RegExp(`^${k}:\\s*(.*)$`, 'm').exec(m[1]);
      return r ? r[1].trim().replace(/^["']|["']$/g, '') : undefined;
    };
    return { name: get('name'), description: get('description') };
  } catch { return {}; }
}

function scanSkills(agent: AgentId, root: string, source: string, removable: boolean): ExtItem[] {
  return dirs(root).filter((d) => !d.startsWith('.')).flatMap((d) => {
    const file = join(root, d, 'SKILL.md');
    if (!existsSync(file)) return [];
    const meta = skillMeta(file);
    const id = `${source}/${d}`;
    return [{
      key: `${agent}:skill:${id}`, agent, kind: 'skill' as const, id, name: meta.name || d, description: meta.description,
      source, enabled: null, canToggle: false, canRemove: removable, path: join(root, d),
    }];
  });
}

/** 只允许普通的名字进入命令行参数（也防止把 --help 之类当成名字传进去） */
const SAFE = /^[A-Za-z0-9_][\w@.:/+-]{0,120}$/;
function safeName(s: string): string {
  if (!SAFE.test(s)) throw new Error('bad-name');
  return s;
}

/** MCP 配置只保留启动方式，去掉 env / headers 等可能含密钥的字段 */
function mcpDetail(cfg: any): string {
  if (!cfg || typeof cfg !== 'object') return '';
  if (cfg.url || cfg.serverUrl) return `http · ${String(cfg.url ?? cfg.serverUrl).replace(/\?.*$/, '')}`;
  if (cfg.command) return `stdio · ${[cfg.command, ...(Array.isArray(cfg.args) ? cfg.args : [])].join(' ').slice(0, 160)}`;
  if (cfg.transport) return mcpDetail(cfg.transport);
  return '';
}

// ---------- 改 TOML 里的 enabled（Codex 没有启用/停用命令） ----------

export function setTomlEnabled(text: string, headers: string[], value: boolean): string {
  const lines = text.split(/\r?\n/);
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const start = lines.findIndex((l) => headers.includes(l.trim()));
  if (start < 0) throw new Error('not-in-config');
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) if (/^\s*\[/.test(lines[i])) { end = i; break; }
  const idx = lines.slice(start + 1, end).findIndex((l) => /^\s*enabled\s*=/.test(l));
  if (idx >= 0) lines[start + 1 + idx] = `enabled = ${value}`;
  else lines.splice(start + 1, 0, `enabled = ${value}`);
  return lines.join(eol);
}

function backup(file: string) {
  const dir = join(dataDir, 'backups');
  mkdirSync(dir, { recursive: true });
  copyFileSync(file, join(dir, `${basename(file)}.${new Date().toISOString().replace(/[:.]/g, '-')}`));
}

/** 移除技能：不直接删除，移到 AGA 的回收目录，需要时可以找回 */
function moveToTrash(path: string, label: string) {
  const dir = join(dataDir, 'trash', `${label}-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  cpSync(path, join(dir, basename(path)), { recursive: true });
  rmSync(path, { recursive: true, force: true });
}

// ---------- Claude Code ----------

const CLAUDE = { home: join(HOME, '.claude'), json: join(HOME, '.claude.json') };

async function claudePlugins(exe: string | null): Promise<ExtItem[]> {
  if (!exe) return [];
  const list = JSON.parse(await run(exe, ['plugin', 'list', '--json']) || '[]');
  return (Array.isArray(list) ? list : list.plugins ?? []).map((p: any) => {
    const id = String(p.id ?? p.pluginId ?? (p.marketplace ? `${p.name}@${p.marketplace}` : p.name));
    return {
      key: `cc:plugin:${id}`, agent: 'cc', kind: 'plugin', id, name: String(p.name ?? id), description: p.description,
      source: p.marketplace ? `marketplace:${p.marketplace}` : 'user', enabled: typeof p.enabled === 'boolean' ? p.enabled : null,
      canToggle: true, canRemove: true, detail: p.version ? `v${p.version}` : undefined,
    } satisfies ExtItem;
  });
}

function claudeSkills(): ExtItem[] {
  const root = join(CLAUDE.home, 'skills');
  // synced 目录下没有 SKILL.md，扫描用户技能时会自然跳过它
  const user = scanSkills('cc', root, 'user', true);
  // 从 claude.ai 账号同步来的技能：只读
  const synced = dirs(join(root, 'synced')).flatMap((acct) => scanSkills('cc', join(root, 'synced', acct), 'synced', false));
  return [...user, ...synced];
}

function claudeMcp(): ExtItem[] {
  const j = readJson(CLAUDE.json) ?? {};
  const out: ExtItem[] = [];
  for (const [name, cfg] of Object.entries<any>(j.mcpServers ?? {})) {
    out.push({ key: `cc:mcp:user/${name}`, agent: 'cc', kind: 'mcp', id: `user/${name}`, name, source: 'user', enabled: null, canToggle: false, canRemove: true, detail: mcpDetail(cfg) });
  }
  for (const [proj, pc] of Object.entries<any>(j.projects ?? {})) {
    for (const [name, cfg] of Object.entries<any>(pc?.mcpServers ?? {})) {
      out.push({ key: `cc:mcp:local/${name}@${proj}`, agent: 'cc', kind: 'mcp', id: `local/${name}`, name, source: 'project', enabled: null,
        canToggle: false, canRemove: false, detail: `${mcpDetail(cfg)} · ${proj}` });
    }
  }
  return out;
}

// ---------- Codex ----------

const CODEX = { home: join(HOME, '.codex'), config: join(HOME, '.codex', 'config.toml') };

function codexConfigEnabled(text: string, header: string): boolean | undefined {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => l.trim() === header);
  if (start < 0) return undefined;
  for (let i = start + 1; i < lines.length && !/^\s*\[/.test(lines[i]); i++) {
    const m = /^\s*enabled\s*=\s*(true|false)/.exec(lines[i]);
    if (m) return m[1] === 'true';
  }
  return true; // 有这张表、没写 enabled：默认启用
}

function codexPlugins(): ExtItem[] {
  const text = existsSync(CODEX.config) ? readFileSync(CODEX.config, 'utf8') : '';
  const cache = join(CODEX.home, 'plugins', 'cache');
  const out: ExtItem[] = [];
  for (const mp of dirs(cache)) {
    for (const plugin of dirs(join(cache, mp))) {
      const versions = dirs(join(cache, mp, plugin)).sort((a, b) => statSync(join(cache, mp, plugin, b)).mtimeMs - statSync(join(cache, mp, plugin, a)).mtimeMs);
      const manifest = versions.map((v) => readJson(join(cache, mp, plugin, v, '.codex-plugin', 'plugin.json'))).find(Boolean) ?? {};
      const id = `${manifest.name ?? plugin}@${mp}`;
      const fromConfig = codexConfigEnabled(text, `[plugins."${id}"]`);
      const remote = existsSync(join(cache, mp, plugin, '.codex-remote-plugin-install.json'));
      out.push({
        key: `cx:plugin:${id}`, agent: 'cx', kind: 'plugin', id,
        name: manifest.interface?.displayName ?? manifest.name ?? plugin,
        description: manifest.interface?.shortDescription ?? manifest.description,
        source: remote ? 'remote' : `marketplace:${mp}`,
        enabled: fromConfig ?? (remote ? true : null),
        // 远程插件的启用状态由服务端管理，没法通过配置文件切换
        canToggle: fromConfig !== undefined, canRemove: true,
        detail: manifest.version ? `v${manifest.version}` : undefined,
      });
    }
  }
  return out;
}

function codexSkills(): ExtItem[] {
  const root = join(CODEX.home, 'skills');
  const user = scanSkills('cx', root, 'user', true);
  const system = scanSkills('cx', join(root, '.system'), 'builtin', false);
  // 插件自带的技能：每个插件只看最新版本
  const cache = join(CODEX.home, 'plugins', 'cache');
  const fromPlugins = dirs(cache).flatMap((mp) => dirs(join(cache, mp)).flatMap((plugin) => {
    const versions = dirs(join(cache, mp, plugin)).sort((a, b) => statSync(join(cache, mp, plugin, b)).mtimeMs - statSync(join(cache, mp, plugin, a)).mtimeMs);
    return versions.length ? scanSkills('cx', join(cache, mp, plugin, versions[0], 'skills'), `plugin:${plugin}`, false) : [];
  }));
  return [...user, ...system, ...fromPlugins];
}

async function codexMcp(exe: string | null): Promise<ExtItem[]> {
  if (!exe) return [];
  const text = existsSync(CODEX.config) ? readFileSync(CODEX.config, 'utf8') : '';
  const list = JSON.parse(await run(exe, ['mcp', 'list', '--json']) || '[]');
  return (Array.isArray(list) ? list : []).map((s: any) => {
    const name = String(s.name);
    const inConfig = codexConfigEnabled(text, `[mcp_servers.${name}]`) !== undefined || codexConfigEnabled(text, `[mcp_servers."${name}"]`) !== undefined;
    return {
      key: `cx:mcp:${name}`, agent: 'cx', kind: 'mcp', id: name, name, source: inConfig ? 'user' : 'plugin',
      enabled: typeof s.enabled === 'boolean' ? s.enabled : null,
      canToggle: inConfig, canRemove: inConfig,
      detail: [mcpDetail(s.transport), s.disabled_reason].filter(Boolean).join(' · '),
    } satisfies ExtItem;
  });
}

// ---------- Antigravity ----------

const AGY = {
  config: join(HOME, '.gemini', 'config'),
  builtin: [join(HOME, '.gemini', 'antigravity-cli', 'builtin'), join(HOME, '.gemini', 'antigravity', 'builtin')],
};

function agyPlugins(): ExtItem[] {
  const states = readJson(join(AGY.config, 'config.json'))?.plugins ?? {};
  const item = (dir: string, root: string, source: string, removable: boolean): ExtItem => {
    const m = readJson(join(root, dir, 'plugin.json')) ?? {};
    const st = states[dir]?.enabled;
    return {
      key: `ag:plugin:${dir}`, agent: 'ag', kind: 'plugin', id: dir, name: m.name ?? dir, description: m.description,
      source, enabled: typeof st === 'boolean' ? st : m.disabled === true ? false : true,
      canToggle: true, canRemove: removable, detail: m.version ? `v${m.version}` : undefined,
    };
  };
  const user = dirs(join(AGY.config, 'plugins')).map((d) => item(d, join(AGY.config, 'plugins'), 'user', true));
  const seen = new Set(user.map((p) => p.id));
  const builtin = AGY.builtin.flatMap((b) => dirs(join(b, 'plugins')).map((d) => item(d, join(b, 'plugins'), 'builtin', false)))
    .filter((p) => !seen.has(p.id) && (seen.add(p.id), true));
  return [...user, ...builtin];
}

function agySkills(): ExtItem[] {
  const user = scanSkills('ag', join(AGY.config, 'skills'), 'user', true);
  const seen = new Set<string>();
  const builtin = AGY.builtin.flatMap((b) => [
    ...scanSkills('ag', join(b, 'skills'), 'builtin', false),
    ...scanSkills('ag', join(b, 'contrib', 'skills'), 'builtin', false),
  ]).filter((s) => !seen.has(s.name) && (seen.add(s.name), true));
  return [...user, ...builtin];
}

function agyMcp(): ExtItem[] {
  const servers = readJson(join(AGY.config, 'mcp_config.json'))?.mcpServers ?? {};
  return Object.entries<any>(servers).map(([name, cfg]) => ({
    key: `ag:mcp:${name}`, agent: 'ag', kind: 'mcp', id: name, name, source: 'user',
    enabled: cfg?.disabled === true ? false : true, canToggle: true, canRemove: true, detail: mcpDetail(cfg),
  }));
}

// ---------- 对外接口 ----------

export type Paths = Record<AgentId, string | null>;
let cache: { at: number; list: ExtList } | null = null;

export async function listExtensions(paths: Paths, refresh = false): Promise<ExtList> {
  if (!refresh && cache && Date.now() - cache.at < 30000) return cache.list;
  const errors: ExtList['errors'] = [];
  const guard = async (agent: AgentId, kind: ExtKind, f: () => ExtItem[] | Promise<ExtItem[]>) => {
    try { return await f(); } catch (e: any) { errors.push({ agent, kind, message: String(e?.message ?? e).slice(0, 300) }); return []; }
  };
  const parts = await Promise.all([
    guard('cc', 'plugin', () => claudePlugins(paths.cc)),
    guard('cc', 'skill', claudeSkills),
    guard('cc', 'mcp', claudeMcp),
    guard('cx', 'plugin', codexPlugins),
    guard('cx', 'skill', codexSkills),
    guard('cx', 'mcp', () => codexMcp(paths.cx)),
    paths.ag || existsSync(AGY.config) ? guard('ag', 'plugin', agyPlugins) : [],
    paths.ag || existsSync(AGY.config) ? guard('ag', 'skill', agySkills) : [],
    paths.ag || existsSync(AGY.config) ? guard('ag', 'mcp', agyMcp) : [],
  ]);
  const list: ExtList = { items: parts.flat(), errors, loadedAt: Date.now() };
  cache = { at: Date.now(), list };
  return list;
}

export async function extensionAction(paths: Paths, key: string, action: 'enable' | 'disable' | 'remove'): Promise<void> {
  const item = (await listExtensions(paths)).items.find((i) => i.key === key);
  if (!item) throw new Error('not-found');
  if (action === 'remove' ? !item.canRemove : !item.canToggle) throw new Error('unsupported');
  const on = action === 'enable';
  const need = (p: string | null) => { if (!p) throw new Error('missing'); return p; };

  if (item.kind === 'skill') {
    moveToTrash(item.path!, `${item.agent}-skill-${basename(item.path!)}`);
  } else if (item.agent === 'cc' && item.kind === 'plugin') {
    await run(need(paths.cc), ['plugin', action === 'remove' ? 'uninstall' : action, safeName(item.id), '--json']);
  } else if (item.agent === 'cc' && item.kind === 'mcp') {
    await run(need(paths.cc), ['mcp', 'remove', safeName(item.name), '-s', 'user']);
  } else if (item.agent === 'cx' && action === 'remove') {
    await run(need(paths.cx), item.kind === 'plugin' ? ['plugin', 'remove', safeName(item.id), '--json'] : ['mcp', 'remove', safeName(item.name)]);
  } else if (item.agent === 'cx') {
    const text = readFileSync(CODEX.config, 'utf8');
    const headers = item.kind === 'plugin' ? [`[plugins."${item.id}"]`] : [`[mcp_servers.${item.name}]`, `[mcp_servers."${item.name}"]`];
    backup(CODEX.config);
    writeFileSync(CODEX.config, setTomlEnabled(text, headers, on));
  } else if (item.agent === 'ag') {
    const verb = action === 'remove' ? (item.kind === 'plugin' ? 'uninstall' : 'remove') : action;
    await run(need(paths.ag), [item.kind === 'plugin' ? 'plugin' : 'mcp', verb, safeName(item.id)]);
  } else {
    throw new Error('unsupported');
  }
  cache = null;
}
