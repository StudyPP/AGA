// 读取各 agent 可选的模型。Codex 和 Antigravity 从引擎本身读；Claude Code 用它接受的模型别名。
// 命令行 agent 里有读法的（CliSpec.modelReader，目前只有 WorkBuddy 用的 CodeBuddy）也从命令行读。都不发消息、不花额度
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { MODEL_ID_RE, type AgentId, type ModelCatalog, type ModelOption, type ProjectEnv } from '../shared/types.ts';
import { entryOf, isUserAgentId, type CliSpec } from '../shared/agents.ts';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { acpVariant, agentLaunch, desktopEngineAt, launchCmd } from './engines.ts';
import { acpProbe, agentDirFor, isAuthError, parseAcpModels, probeDir } from './acp.ts';
import { dataDir } from './store.ts';
import { claudeChildEnv } from './claudeAuth.ts';
import { childEnv, isOnWindowsDrive, isPosixNative, killWindowsByMarker, platform, toAgentPath, winHome, windowsSideCwd } from './platform.ts';
import { probe, PROBE_EXIT_GRACE_MS } from './probes.ts';

const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

// 设置里指定的 .cmd / .ps1 不能直接启动：和跑任务一样经 launchCmd 转换
function run(exe: string, args: string[]): Promise<string> {
  const [cmd, pre] = launchCmd(exe);
  return new Promise((resolve, reject) => {
    execFile(cmd, [...pre, ...args], { cwd: windowsSideCwd, encoding: 'utf8', timeout: 60000, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
      (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });
}

/**
 * Codex 报的显示名（display_name）按 Codex 应用自己的规则变成它界面上的样子：
 * GPT-6.2-Astra → GPT-6.2 Astra，GPT-6.1 Terra 不变；不以 GPT 开头的（Codex Auto Review）原样，
 * “GPT-” 后面不是数字的（GPT-Reserve）保留连字符。是通用规则，不是按模型写死的，新模型也一样
 */
export function codexDisplayName(name: string): string {
  if (!name.trimStart().toLowerCase().startsWith('gpt')) return name;
  const sep = /^gpt-\d/iu.test(name.trimStart()) ? ' ' : '-';
  return name.split(/(\s+)/).map((word) => (word.trim().length === 0 ? word : word.split('-')
    .map((p, i) => (p.toLowerCase() === 'gpt' ? 'GPT' : p.toLowerCase() === 'oai' ? 'OAI' : i > 0 && p.length > 0 ? p[0].toUpperCase() + p.slice(1) : p))
    .join(sep).replace(/^GPT (?=\d)/u, 'GPT-'))).join('');
}

/** Codex：`codex debug models` 输出模型目录 JSON，只取标为 list 的（隐藏的不显示）；显示名和 Codex 应用里一样 */
export function parseCodexModels(json: string): ModelOption[] {
  const d = JSON.parse(json);
  const list: any[] = Array.isArray(d) ? d : d.models ?? d.data ?? [];
  return list
    .filter((m) => m && m.slug && (m.visibility ?? 'list') === 'list')
    .map((m) => ({
      id: String(m.slug),
      label: codexDisplayName(String(m.display_name ?? m.slug)),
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

/**
 * 启动 Claude Code，发一个 initialize 控制请求（不调用模型、不花用量），取回模型列表和“默认”对应的模型。
 * 拿到回复后只关掉标准输入，让它自己退出：它可能正在刷新登录，刷新到一半被结束，新的 refresh token 就写不进登录文件，
 * 登录随之失效。过了 PROBE_EXIT_GRACE_MS 还没退、或整体超时，才结束它。hold 拿到“进程退出”，下一项检查等它退出再开始
 */
async function readClaudeModels(exe: string, hold: (exited: Promise<unknown>) => void = () => {}): Promise<{ models: ModelOption[]; defaultModel?: string }> {
  const [cmd, pre] = launchCmd(exe);
  const env = await claudeChildEnv(cmd);
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, [...pre, '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'],
      { cwd: windowsSideCwd, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, env });
    let exited = false;
    let grace: NodeJS.Timeout | null = null;
    hold(new Promise<void>((r) => {
      const gone = () => { exited = true; if (grace) clearTimeout(grace); r(); };
      // exit 也算：子进程留着标准输出不关时 close 可能一直不来
      child.once('exit', gone);
      child.once('close', gone);
      child.once('error', gone);
    }));
    const kill = () => { if (!exited) { try { child.kill(); } catch { /* 已经退出 */ } } };
    let buf = '';
    let done = false;
    const finish = (err: Error | null, models?: { models: ModelOption[]; defaultModel?: string }) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { child.stdin?.end(); } catch { /* 已经退出 */ }
      if (!exited) grace = setTimeout(kill, PROBE_EXIT_GRACE_MS);
      if (err) reject(err); else resolve(models!);
    };
    // 整体超时：直接结束
    const timer = setTimeout(() => { finish(new Error('timeout')); kill(); }, 30000);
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

// ---------- CodeBuddy（WorkBuddy 用的命令行） ----------

/** 和设置里存模型名时的检查一样（shared/types.ts 的 MODEL_ID_RE） */
const MODEL_ID = MODEL_ID_RE;

/**
 * CodeBuddy 的 ACP `session/new` 回复 → 模型列表和“默认”用的模型。
 * 列表和 CodeBuddy 自己的模型选择器一样（已去掉账号里停用的）；停用的万一出现也去掉。
 * 强度按模型给（_meta.effortOptions）；只有一档时没什么可选，当作不能调。
 * 显示名重复（Hy4 flash 有免费和收费两个）时在后面加上积分倍率区分
 */
export function parseCodebuddyModels(result: any): { models: ModelOption[]; defaultModel?: string } {
  // 通用的 ACP 读法（acp.ts 的 parseAcpModels）；这里只要模型和默认模型
  const { models, defaultModel } = parseAcpModels(result);
  return { models, ...(defaultModel ? { defaultModel } : {}) };
}

/** `codebuddy --help` 里 --model 的说明列出账号能用的模型 id（没有显示名、强度；没登录时是自带的列表） */
export function parseCodebuddyHelp(text: string): ModelOption[] {
  const m = /Currently supported:\s*\(([^)]*)\)/.exec(text);
  if (!m) return [];
  const ids = [...new Set(m[1].split(/[,\s]+/).map((x) => x.trim()).filter((x) => MODEL_ID.test(x)))];
  return ids.map((id) => ({ id, label: id, efforts: [], fast: false }));
}

/**
 * 读模型列表时 CodeBuddy 的环境：不在 stderr 上提示没装 Git Bash；不自动更新（读完就结束进程，
 * 更新到一半被结束会把安装弄坏；CodeBuddy 自己启动的探测进程也这样关掉）。WSL 下要经 WSLENV 传给 Windows 程序
 */
function codebuddyEnv(launchEnv?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const base = launchEnv ?? childEnv() ?? process.env;
  const env: NodeJS.ProcessEnv = { ...base, CODEBUDDY_SKIP_GIT_BASH_CHECK: '1', DISABLE_AUTOUPDATER: '1' };
  if (platform === 'wsl') env.WSLENV = [base.WSLENV, 'CODEBUDDY_SKIP_GIT_BASH_CHECK/w', 'DISABLE_AUTOUPDATER/w'].filter(Boolean).join(':');
  return env;
}

/** 读模型列表时在哪个目录运行：Windows / WSL 下用 Windows 用户目录（Windows 的 node 要能打开），其他用主目录 */
const readerCwd = () => windowsSideCwd ?? homedir();

/** `codebuddy --help`：只打印说明就退出（不发消息）。关掉 stdin，免得等输入 */
function codebuddyHelp(exe: string, timeoutMs = 15000): Promise<string> {
  // 桌面软件里的引擎要用软件的 Electron 和它的环境变量启动（见 engines.ts 的 agentLaunch）
  const l = agentLaunch(exe);
  return new Promise((resolve, reject) => {
    const child = execFile(l.cmd, [...l.args, '--help'], { cwd: readerCwd(), encoding: 'utf8', timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, windowsHide: true, env: codebuddyEnv(l.env) },
      (err, stdout) => (err && !stdout ? reject(err) : resolve(stdout)));
    child.stdin?.end();
  });
}

/**
 * CodeBuddy 的 ACP 模式：initialize 之后 session/new，回复里有账号能用的模型（不发消息、不调用模型）。
 * 不存会话记录（--no-session-persistence）。关掉 stdin 它也不会退出，拿到回复就结束进程。
 * 没登录时 session/new 返回 -32000 “Authentication required”：报 logged-out
 */
export function codebuddyAcpModels(exe: string, o: { persistFlag?: boolean; timeoutMs?: number } = {}): Promise<{ models: ModelOption[]; defaultModel?: string }> {
  return new Promise((resolve, reject) => {
    const l = agentLaunch(exe);
    const cwd = readerCwd();
    // Windows 的 node（WSL 下借用的、桌面软件的 Electron 也是）要 Windows 写法的路径
    const agentCwd = platform === 'wsl' && /\.exe$/i.test(l.cmd) ? toAgentPath(cwd) : cwd;
    // 桌面软件里的引擎可能要别的参数才进 ACP（WorkBuddy 的没有交互界面，要加 --serve）
    const acp = desktopEngineAt(exe)?.spec.acpArgs ?? ['--acp', ...(o.persistFlag === false ? [] : ['--no-session-persistence'])];
    // --serve 的引擎关掉标准输入也不退出；WSL 下结束这边的进程又结束不了 Windows 那边的：
    // 在命令行里放一个独有的标记（--base-path 只影响不用的网页界面），读完按标记结束它
    const marker = platform === 'wsl' && isOnWindowsDrive(l.cmd) && acp.includes('--serve') ? `aga-models-${randomUUID()}` : '';
    const child = spawn(l.cmd, [...l.args, ...acp, ...(marker ? ['--base-path', `/${marker}`] : [])],
      { cwd, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, env: codebuddyEnv(l.env) });
    let buf = '';
    let done = false;
    const finish = (err: Error | null, r?: { models: ModelOption[]; defaultModel?: string }) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { child.kill(); } catch { /* 已经退出 */ }
      if (marker) killWindowsByMarker(marker).catch(() => { /* 没结束掉：下次读不受影响 */ });
      // 不理 SIGTERM 的（--serve 的服务可能这样）：过一会儿强制结束
      else setTimeout(() => { if (child.exitCode === null && child.signalCode === null) { try { child.kill('SIGKILL'); } catch { /* 已经退出 */ } } }, 3000).unref();
      if (err) reject(err); else resolve(r!);
    };
    const timer = setTimeout(() => finish(new Error('timeout')), o.timeoutMs ?? 20000);
    const send = (m: object) => { try { child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`); } catch { /* 进程已退出 */ } };
    child.on('error', (e) => finish(e));
    child.on('close', () => finish(new Error('codebuddy exited before answering')));
    child.stdin!.on('error', () => { /* 进程已退出 */ });
    child.stdout!.setEncoding('utf8');
    child.stdout!.on('data', (d: string) => {
      buf += d;
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line.startsWith('{')) continue;
        let msg: any;
        try { msg = JSON.parse(line); } catch { continue; }
        // 它向我们发的请求（读文件之类）一律不支持；通知不用管
        if (msg.method && msg.id != null) { send({ id: msg.id, error: { code: -32601, message: 'unsupported' } }); continue; }
        if (msg.id === 1) {
          if (msg.error) return finish(new Error(String(msg.error.message ?? 'initialize failed').slice(0, 200)));
          send({ id: 2, method: 'session/new', params: { cwd: agentCwd, mcpServers: [] } });
        } else if (msg.id === 2) {
          if (msg.error) {
            // 规范的 -32000，或 CodeBuddy 的 data.category = auth、说法像没登录
            const auth = isAuthError(msg.error);
            return finish(new Error(auth ? 'logged-out' : String(msg.error.message ?? 'session/new failed').slice(0, 200)));
          }
          const r = parseCodebuddyModels(msg.result);
          return finish(r.models.length ? null : new Error('empty model list'), r);
        }
      }
    });
    send({ id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } } });
  });
}

/** 命令行读到的模型列表；partial = 只有 id（没有显示名、强度、默认模型），过一会儿再试 */
export interface CliModels { models: ModelOption[]; defaultModel?: string; partial?: boolean }

/**
 * CodeBuddy 的模型列表：先看 --help（几秒，确认这个版本有 --acp，顺便拿到 id 列表），
 * 再用 ACP 拿显示名、强度和默认模型。没登录时报 logged-out（--help 这时给的是自带的列表，不能用）；
 * ACP 因为别的原因读不到时退回 --help 里的 id（标成 partial）
 */
async function readCodebuddyModels(exe: string): Promise<CliModels> {
  const help = await codebuddyHelp(exe).catch(() => '');
  const ids = parseCodebuddyHelp(help);
  // 没有 --effort 的版本：不给强度（运行时就不会带 --effort）
  const effortFlag = /--effort\b/.test(help);
  const noEfforts = (models: ModelOption[]) => (effortFlag ? models : models.map((m) => ({ ...m, efforts: [] })));
  // 没有 --acp 的旧版本：不要启动它（不带 -p 会进入交互界面，写进去的东西可能被当成消息发出去）
  if (/--acp\b/.test(help)) {
    try {
      const r = await codebuddyAcpModels(exe, { persistFlag: /--no-session-persistence\b/.test(help) });
      // ACP 的“当前模型”不在 --help 的列表（同一份账号列表）里时，是它编出来的：去掉
      const known = new Set(ids.map((m) => m.id));
      // （只认没有显示名的那种，免得 --help 万一拿到的是自带列表时把真的默认模型也去掉）
      const cur = r.models.find((m) => m.id === r.defaultModel);
      const fake = cur && cur.label === cur.id && known.size && !known.has(cur.id) ? cur.id : undefined;
      const models = noEfforts(fake ? r.models.filter((m) => m.id !== fake) : r.models);
      if (models.length) return { models, ...(r.defaultModel && !fake ? { defaultModel: r.defaultModel } : {}) };
    } catch (e: any) {
      if (e?.message === 'logged-out' || !ids.length) throw e;
    }
  }
  if (!ids.length) throw new Error(help ? 'empty model list' : 'codebuddy --help failed');
  return { models: ids, partial: true };
}

/** ACP agent 的读法要知道的：进 ACP 的参数、用户设的环境变量（值）、要抹掉的值 */
export interface AcpModelInput { args: string[]; env?: Record<string, string>; secrets?: string[] }

/**
 * ACP 的模型列表：启动、握手、开一个会话（在 AGA 数据目录下的 acp-probe 里，不发消息），读会话的配置项。
 * 没登录时报 logged-out。none = 这个命令行不认 ACP（支持列表里的、旧版本）：用支持列表里写的
 */
export async function acpModels(exe: string, input: AcpModelInput | null, spec?: NonNullable<CliSpec['acp']>): Promise<CliModels & { none?: boolean; defaultEffort?: string; effortLabels?: Record<string, string> }> {
  let args = input?.args;
  if (!args) {
    if (!spec) return { models: [], none: true };
    const v = await acpVariant(spec, exe);
    if (!v) return { models: [], none: true };
    args = v;
  }
  const cwd = probeDir(dataDir);
  const r = await acpProbe({ exe, args, env: input?.env, secrets: input?.secrets, cwd, agentCwd: agentDirFor(exe, cwd) }, { session: true, terminalAuth: false });
  if (r.auth === 'required') throw new Error('logged-out');
  if (!r.ok) throw new Error(r.error === 'acp-error' || r.error === 'session-failed' ? (r.detail || r.error) : r.error ?? 'error');
  return { models: r.models ?? [], ...(r.defaultModel ? { defaultModel: r.defaultModel } : {}), ...(r.defaultEffort ? { defaultEffort: r.defaultEffort } : {}), ...(r.effortLabels ? { effortLabels: r.effortLabels } : {}) };
}

/**
 * 命令行 agent 的模型列表读法（按 CliSpec.modelReader）；都不发消息、不花额度。
 * acp：能用 ACP 的（支持列表里写了 acp 的、用户添加的）；测试里换成 {} 时不读（不启动本机的命令行）
 */
export interface CliModelReaders {
  codebuddy: (exe: string) => Promise<CliModels>;
  acp?: typeof acpModels;
}
export const CLI_MODEL_READERS: CliModelReaders = {
  codebuddy: readCodebuddyModels,
  acp: acpModels,
};

/**
 * cc / cx / ag 读到的模型列表：记下是哪个引擎读的、什么时候读的。
 * 换了引擎（应用更新后换了目录）马上重读；同一个引擎过了 BUILTIN_MODELS_TTL_MS 也重读（服务端会加新模型）
 */
const cache = new Map<AgentId, { exe: string | null; at: number; catalog: ModelCatalog }>();
export const BUILTIN_MODELS_TTL_MS = 10 * 60_000;
const inflight = new Map<AgentId, Promise<ModelCatalog>>();

/**
 * 命令行 agent 读到的结果（成功、只有 id、失败都记下，免得每次打开菜单、每次运行都再启动两次命令行）：
 * 完整的一直用；只有 id 的、读失败的过一会儿再读；没登录的也是（登录后一分钟内就能读到）。
 * 换了路径、要求刷新、打开登录时重新读
 */
const cliCache = new Map<AgentId, { exe: string; catalog: ModelCatalog; until: number }>();
/** 缓存的键：路径，加上 ACP 的参数和环境变量（名字和值的摘要；值本身不留在内存的键里） */
const cacheKey = (exe: string, acp?: AcpModelInput | null) => (acp
  ? `${exe}\0${acp.args.join('\0')}\0${createHash('sha256').update(JSON.stringify(Object.entries(acp.env ?? {}).sort())).digest('hex').slice(0, 16)}`
  : exe);
export const CLI_RETRY_MS = { partial: 2 * 60_000, error: 3 * 60_000, loggedOut: 60_000 };

/** 忘掉某个 agent 读到的模型列表（打开登录后、换了路径后下次重新读） */
export function forgetModels(agent: AgentId) {
  cache.delete(agent);
  cliCache.delete(agent);
}

export async function modelCatalog(agent: AgentId, exe: string | null, refresh = false, readers: CliModelReaders = CLI_MODEL_READERS, now = Date.now, acp?: AcpModelInput | null): Promise<ModelCatalog> {
  const cached = cache.get(agent);
  if (!refresh && cached && cached.exe === exe) {
    // 过期了：先给旧的（不让菜单等几秒），后台重读一次；读到了下次打开就是新的
    if (now() - cached.at >= BUILTIN_MODELS_TTL_MS) {
      cached.at = now();
      modelCatalog(agent, exe, true, readers, now, acp).catch(() => { /* 读失败：留着旧的 */ });
    }
    return cached.catalog;
  }
  let catalog: ModelCatalog;
  const cli = entryOf(agent)?.cli;
  const user = isUserAgentId(agent);
  if (cli || user) {
    // 命令行 agent：有读法的从命令行读；能用 ACP 的从 ACP 会话读；没有读法的用支持列表里写的（多半是空的 = 用它自己的默认模型）
    const fixed = (): ModelCatalog => ({ agent, models: (cli?.models ?? []).map((id) => ({ id, label: id, efforts: [] })), fast: false });
    const reader: ((exe: string) => Promise<CliModels & { none?: boolean; defaultEffort?: string; effortLabels?: Record<string, string> }>) | undefined =
      cli?.modelReader ? readers[cli.modelReader]
      : readers.acp && (user ? acp : cli?.acp) ? (x: string) => readers.acp!(x, user ? acp! : null, cli?.acp)
      : undefined;
    if (!exe) return { agent, models: [], fast: false, error: 'missing' };
    if (!reader) return fixed();
    const key = cacheKey(exe, user ? acp : null);
    const hit = cliCache.get(agent);
    if (!refresh && hit && hit.exe === key && hit.until > now()) return hit.catalog;
    // 同时来的几次（菜单、设置、流程）共用一次读取，不重复启动
    const running = inflight.get(agent);
    if (running) return running;
    const keep = (c: ModelCatalog, ms: number) => { cliCache.set(agent, { exe: key, catalog: c, until: now() + ms }); return c; };
    // 和这个 agent 的其他检查进程排队，不同时跑
    const p = probe(agent, `models:${exe}`, () => reader(exe)).then(
      // 完整的列表就是账号能用的全部模型（complete）：不在里面的模型不能用
      // （ACP 读到的空列表 = agent 不让选模型，用它自己的默认：不算完整）
      (r): ModelCatalog => (r.none ? keep(fixed(), CLI_RETRY_MS.error) : keep({
        agent, models: r.models, fast: false, ...(r.defaultModel ? { defaultModel: r.defaultModel } : {}), ...(r.partial || !r.models.length ? {} : { complete: true }),
        ...(r.defaultEffort ? { defaultEffort: r.defaultEffort } : {}), ...(r.effortLabels ? { effortLabels: r.effortLabels } : {}),
      }, r.partial ? CLI_RETRY_MS.partial : Infinity)),
      (e: any): ModelCatalog => {
        const error = String(e?.message ?? e).slice(0, 300);
        return keep({ agent, models: [], fast: false, error }, error === 'logged-out' ? CLI_RETRY_MS.loggedOut : CLI_RETRY_MS.error);
      },
    ).finally(() => inflight.delete(agent));
    inflight.set(agent, p);
    return p;
  }
  // 加速：Codex 用 priority 服务档；Claude 的 fast mode 要账号开了额外用量才能用；Antigravity 没有
  // Ultracode 只有 Claude Code 有（不要额外用量，但会开很多子 agent、多花很多 token）
  if (agent === 'cc') {
    // 读 Claude Code 自己的列表；读不到（没装、太旧）时退回别名
    // 和读额度等检查排队（同时只启动一个 Claude Code 检查进程），同时来的几次共用一次
    const read = exe ? await probe('cc', `models:${exe}`, (hold) => readClaudeModels(exe, hold)).catch(() => null) : null;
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
      const read = () => probe(agent, `models:${exe}`, async () => (agent === 'cx' ? parseCodexModels(await run(exe, ['debug', 'models'])) : parseAgyModels(await run(exe, ['models']))));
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
  if (!catalog.error) cache.set(agent, { exe, at: now(), catalog });
  return catalog;
}
