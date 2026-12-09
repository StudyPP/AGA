// 添加 / 修改 ACP agent 的表单：参数的显示和切分、环境变量那张表、测试结果和错误的文案。
// 只放纯函数（不依赖 React），界面和测试共用。
// 环境变量的值可能是 API key：存好的值永远拿不到（状态里只有名字），表单里只显示“已设置”，不预填
import type { AcpAuthMethodInfo, ApprovalRequest, CustomAgent } from '../../shared/types.ts';
import { APPROVAL_KINDS } from '../../shared/types.ts';
import type { AcpTestResult, CustomAgentPayload } from './api.ts';
import type { T } from './i18n.ts';
import { errorText } from './i18n.ts';

// 和 server/customAgents.ts 的限制一样（表单先查一遍，服务端还会再查）
export const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
export const ENV_RESERVED = new Set(['WSLENV', 'ELECTRON_RUN_AS_NODE']);
/** 会改变程序怎么查找、加载的：可以设，但提醒一句 */
export const ENV_RISKY_RE = /^(PATH|LD_\w*|DYLD_\w*|NODE_OPTIONS|NODE_PATH)$/i;
export const NAME_MAX = 40;
export const NOTES_MAX = 1000;
export const ENV_MAX = 32;
export const ENV_VALUE_MAX = 4000;

/**
 * 参数按空格切开，引号（" 或 '）里的算一个，和服务端的 splitArgs 一样（server/engines.ts）。
 * 只用来在界面上数一数、预览；发给服务端的是原来的字符串
 */
export function splitArgs(s: string): string[] {
  const out: string[] = [];
  let cur = '';
  let q: string | null = null;
  let has = false;
  for (const ch of s) {
    if (q) { if (ch === q) q = null; else cur += ch; continue; }
    if (ch === '"' || ch === "'") { q = ch; has = true; continue; }
    if (/\s/.test(ch)) { if (cur || has) out.push(cur); cur = ''; has = false; continue; }
    cur += ch;
  }
  if (cur || has) out.push(cur);
  return out;
}

/** 存好的参数写回输入框：有空格、引号的加引号，splitArgs 切回来还是原样 */
export function joinArgs(args: readonly string[]): string {
  return args.map((a) => {
    if (a && !/[\s"']/.test(a)) return a;
    if (!a.includes('"')) return `"${a}"`;
    if (!a.includes("'")) return `'${a}'`;
    // 两种引号都有：双引号段里遇到 " 就先关上，用单引号包一个 "，再接着开双引号
    return `"${a.split('"').join(`"'"'"`)}"`;
  }).join(' ');
}

/** 给用户看、复制用的整条命令 */
export function commandLine(command: string, args: readonly string[]): string {
  const cmd = /[\s"']/.test(command) ? joinArgs([command]) : command;
  return [cmd, joinArgs(args)].filter(Boolean).join(' ');
}

// ---------- 环境变量那张表 ----------

/**
 * 一行环境变量。stored = 已经存好的（名字不能改，值看不到）；replace = 用户点了“替换”，value 是新值。
 * key 只给 React 用
 */
export interface EnvRow { key: number; name: string; value: string; stored: boolean; replace: boolean }

let rowKey = 0;
export const newEnvRow = (): EnvRow => ({ key: ++rowKey, name: '', value: '', stored: false, replace: false });

/** 修改已有的 agent 时：存好的变量只有名字 */
export const envRowsOf = (a?: CustomAgent | null): EnvRow[] =>
  (a?.env ?? []).map((e) => ({ key: ++rowKey, name: e.name, value: '', stored: true, replace: false }));

/**
 * 发给服务端的整张表：存好的没替换 → 只发名字（留着原来的值）；替换了、新加的 → 带上值。
 * 删掉的行不在表里，服务端就删掉它。名字空着、值也空着的新行不发
 */
export function envPayload(rows: readonly EnvRow[]): NonNullable<CustomAgentPayload['env']> {
  const out: NonNullable<CustomAgentPayload['env']> = [];
  for (const r of rows) {
    const name = r.name.trim();
    if (r.stored) { out.push(r.replace && r.value ? { name, value: r.value } : { name }); continue; }
    if (!name && !r.value) continue;
    out.push({ name, value: r.value });
  }
  return out;
}

export interface EnvIssue { key: number; text: string; level: 'error' | 'warn' }

/** 表里的问题：名字不对、AGA 自己管的、写了两次、新变量没填值（错误，不能保存）；影响查找加载的（提醒） */
export function envIssues(t: T, rows: readonly EnvRow[]): EnvIssue[] {
  const out: EnvIssue[] = [];
  const seen = new Set<string>();
  for (const r of rows) {
    const name = r.name.trim();
    if (!r.stored && !name && !r.value) continue;
    if (!ENV_NAME_RE.test(name)) { out.push({ key: r.key, text: t('acp.f.envBad'), level: 'error' }); continue; }
    if (ENV_RESERVED.has(name.toUpperCase())) { out.push({ key: r.key, text: t('acp.f.envReserved', { name }), level: 'error' }); continue; }
    if (seen.has(name)) { out.push({ key: r.key, text: t('acp.f.envDup', { name }), level: 'error' }); continue; }
    seen.add(name);
    if (!r.stored && !r.value) out.push({ key: r.key, text: t('acp.f.envEmpty', { name }), level: 'error' });
    else if (r.value.length > ENV_VALUE_MAX) out.push({ key: r.key, text: t('acp.e.bad-env'), level: 'error' });
    else if (ENV_RISKY_RE.test(name)) out.push({ key: r.key, text: t('acp.f.envRisky', { name }), level: 'warn' });
  }
  return out;
}

// ---------- 文案 ----------

/** 自定义 agent 接口的错误码 → 一句话（先找 acp.e.*，再找通用的 err.*） */
export function customErrText(t: T, code: string): string {
  const k = `acp.e.${code}`;
  const s = t(k);
  return s === k ? errorText(t, code) : s;
}

/** 测试、检查失败的原因：not-found / exited / not-acp … 加上 agent 的原话（已经去掉了环境变量的值） */
export function probeErrText(t: T, code: string, detail?: string): string {
  const k = `acp.err.${code}`;
  const s = t(k, { detail: (detail ?? '').trim().split('\n').filter(Boolean).pop() ?? '' });
  if (s !== k) return s.replace(/[：:]\s*$/, '');
  return detail ? `${code}: ${detail}` : code;
}

/** 连接状态里存的 “<错误码>: <原话>”（用户 agent 检查失败时）翻成一句话 */
export function healthDetailText(t: T, detail: string): string {
  const m = /^([\w-]+)(?::\s*([\s\S]*))?$/.exec(detail.trim());
  if (m && t(`acp.err.${m[1]}`) !== `acp.err.${m[1]}`) return probeErrText(t, m[1], m[2]);
  return detail;
}

/** agent 自己报的名字和版本：“Goose 1.12.0” */
export function agentLabel(a: AcpTestResult['agent'] | undefined, fallback: string): string {
  const name = a?.title || a?.name || fallback;
  return [name, a?.version].filter(Boolean).join(' ');
}

/** 测试结果的几行（第一行是连上没有 / 失败原因） */
export function testLines(t: T, r: AcpTestResult, fallbackName: string): { ok: boolean; head: string; lines: string[] } {
  if (r.error && !r.protocolVersion) return { ok: false, head: probeErrText(t, r.error, r.detail), lines: [] };
  const who = `${agentLabel(r.agent, fallbackName)}${r.protocolVersion ? ` · ACP v${r.protocolVersion}` : ''}`;
  const lines: string[] = [];
  lines.push(t('acp.t.auth', { state: t(`acp.t.auth.${r.auth}`) }));
  // 模型只在开了会话时才读得到：要登录、出错时不写（没读到不等于“用它自己的默认”）
  if (r.models.count) {
    const shown = r.models.labels.slice(0, 3).join(t('acp.t.listSep'));
    lines.push(t('acp.t.models', { list: r.models.count > 3 ? `${shown}…` : shown, n: r.models.count }));
  } else if (r.ok && !r.error && r.auth !== 'required') lines.push(t('acp.t.modelsDefault'));
  if (r.caps) {
    const caps = [t(r.caps.resume || r.caps.load ? 'acp.t.caps.resume' : 'acp.t.caps.noResume'), ...(r.caps.image ? [t('acp.t.caps.image')] : [])];
    lines.push(caps.join(' · '));
  }
  const reached = r.ok || r.auth === 'required';
  // 握手成功、会话没开起来（不是因为没登录）：标题已经说了开不了会话，最后只写原因
  if (r.error && !reached) {
    const why = (r.detail ?? '').trim().split('\n').filter(Boolean).pop();
    if (r.error === 'session-failed') { if (why) lines.push(why); } else lines.push(probeErrText(t, r.error, r.detail));
  }
  return { ok: r.ok, head: t(reached ? 'acp.t.ok' : 'acp.t.reached', { agent: who }), lines };
}

/** 登录方式的种类：agent 自己打开登录页的放前面，终端的放后面 */
export const sortMethods = (ms: readonly AcpAuthMethodInfo[]) => [...ms].sort((a, b) => (a.type === b.type ? 0 : a.type === 'agent' ? -1 : 1));

// ---------- 授权卡片 ----------

/**
 * 授权卡片的标题：按种类。Codex 的 edit 只问项目以外的文件；ACP agent（scope step）的 edit 可能是任何文件。
 * 不认识的种类（更新的服务端）当作 other
 */
export function approvalTitleKey(a: Pick<ApprovalRequest, 'kind' | 'scope'>): string {
  if (a.kind === 'edit') return a.scope === 'step' ? 'approval.editAcp' : 'approval.edit';
  return (APPROVAL_KINDS as string[]).includes(a.kind) ? `approval.${a.kind}` : 'approval.other';
}
