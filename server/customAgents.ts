// 用户自己添加的 ACP agent：检查表单、生成 id、拼给用户看的命令。
// 环境变量的值可能是 API key：只存在 state.json 的 agentEnv 里（不在 settings 里，不发给界面），这里也不记录、不打印
import { randomBytes } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { isUserAgentId } from '../shared/agents.ts';
import { SETTING_PATH_MAX, type AgentId, type CustomAgent } from '../shared/types.ts';
import { locateCli, resolveCustomPath, splitArgs } from './engines.ts';

export const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
/** AGA 自己管的，不让设 */
export const ENV_RESERVED = new Set(['WSLENV', 'ELECTRON_RUN_AS_NODE']);
/** 会改变程序怎么查找、加载的（可以设，但表单里提醒一句） */
export const ENV_RISKY_RE = /^(PATH|LD_\w*|DYLD_\w*|NODE_OPTIONS|NODE_PATH)$/i;
/** agent 的终端登录方式要设的环境变量里，这些不传（规范：影响查找、加载、信任的不要接受） */
export const TERMINAL_ENV_DROP_RE = /^(PATH|LD_\w*|DYLD_\w*|NODE_OPTIONS|NODE_PATH|SSL_\w*|\w*_CA_\w*|HTTPS?_PROXY|ALL_PROXY|NO_PROXY|PYTHON\w*|ELECTRON_\w*|WSLENV)$/i;
export const ENV_MAX = 32;
export const ENV_VALUE_MAX = 4000;
export const ARGS_MAX = 32;
export const ARG_MAX = 500;
export const NAME_MAX = 40;
export const NOTES_MAX = 1000;
/** 删掉的留多少个（名字、颜色，旧消息用） */
export const TOMBSTONES_MAX = 50;

/** 界面发来的表单 */
export interface CustomAgentInput {
  name?: unknown;
  command?: unknown;
  /** 字符串（按空格、引号切开）或数组 */
  args?: unknown;
  /** value：undefined = 留着存的值，null 或 '' = 删掉 */
  env?: unknown;
  notes?: unknown;
  color?: unknown;
  short?: unknown;
  template?: unknown;
}

export class CustomAgentError extends Error {}
const bad = (code: string): never => { throw new CustomAgentError(code); };
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

/**
 * 检查表单，返回定义（不含 id、时间）和环境变量的值。prev / prevEnv：改已有的 agent 时原来的（没给值的环境变量留着原来的值）。
 * partial：只测试（名字可以没有）
 */
export function cleanCustomAgent(input: CustomAgentInput, prev?: CustomAgent, prevEnv: Record<string, string> = {}, partial = false): { def: Omit<CustomAgent, 'id' | 'at'>; env: Record<string, string> } {
  if (!input || typeof input !== 'object') bad('bad-request');
  const name = typeof input.name === 'string' ? input.name.trim() : prev?.name ?? '';
  if (!partial && (!name || name.length > NAME_MAX || CONTROL.test(name))) bad('bad-name');
  const command = typeof input.command === 'string' ? input.command.trim().replace(/^"(.*)"$/, '$1') : prev?.command ?? '';
  if (!command || command.length > SETTING_PATH_MAX || CONTROL.test(command)) bad('bad-command');
  let args: string[];
  if (input.args === undefined) args = prev?.args ?? [];
  else if (typeof input.args === 'string') {
    if (input.args.length > ARGS_MAX * ARG_MAX || input.args.includes('\0')) bad('bad-args');
    args = splitArgs(input.args.replace(/[\r\n]+/g, ' '));
  } else if (Array.isArray(input.args)) args = input.args as string[];
  else return bad('bad-args');
  if (args.length > ARGS_MAX || !args.every((a) => typeof a === 'string' && a.length <= ARG_MAX && !a.includes('\0'))) bad('bad-args');
  const env: Record<string, string> = {};
  if (input.env === undefined) Object.assign(env, prevEnv);
  else {
    if (!Array.isArray(input.env) || input.env.length > ENV_MAX) bad('bad-env');
    for (const e of input.env as any[]) {
      const n = typeof e?.name === 'string' ? e.name.trim() : '';
      if (!ENV_NAME_RE.test(n) || ENV_RESERVED.has(n.toUpperCase()) || Object.hasOwn(env, n)) bad('bad-env');
      const v = e.value;
      if (v === undefined) { if (Object.hasOwn(prevEnv, n)) env[n] = prevEnv[n]; continue; }
      if (v === null || v === '') continue;
      if (typeof v !== 'string' || v.length > ENV_VALUE_MAX || v.includes('\0')) bad('bad-env');
      env[n] = v;
    }
  }
  const notes = typeof input.notes === 'string' ? input.notes.trim() : input.notes === undefined ? prev?.notes ?? '' : '';
  if (notes.length > NOTES_MAX) bad('bad-notes');
  const color = typeof input.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(input.color) ? input.color.toLowerCase() : input.color === undefined ? prev?.color : undefined;
  const short = typeof input.short === 'string' && input.short.trim() && [...input.short.trim()].length <= 3 && !CONTROL.test(input.short) ? input.short.trim() : input.short === undefined ? prev?.short : undefined;
  const template = typeof input.template === 'string' && /^[\w-]{1,40}$/.test(input.template) ? input.template : input.template === undefined ? prev?.template : undefined;
  const names = Object.keys(env);
  return {
    def: {
      name, command, args,
      ...(names.length ? { env: names.map((n) => ({ name: n, set: true as const })) } : {}),
      ...(notes ? { notes } : {}), ...(color ? { color } : {}), ...(short ? { short } : {}), ...(template ? { template } : {}),
    },
    env,
  };
}

/** 新的 id：u- 加 6 个小写字母或数字，不和已有的（删掉的也算）重复 */
export function newUserAgentId(taken: Set<string>): AgentId {
  for (;;) {
    const id = `u-${[...randomBytes(6)].map((b) => (b % 36).toString(36)).join('')}`;
    if (isUserAgentId(id) && !taken.has(id)) return id;
  }
}

/** 用户写的命令在本机找到的程序：写了路径的按路径（要能运行），只写了名字的在 PATH 上找 */
export function locateUserCommand(command: string): string | null {
  const c = command.trim().replace(/^"(.*)"$/, '$1');
  if (!c) return null;
  if (/[\\/]/.test(c) || isAbsolute(c)) return resolveCustomPath(c);
  return locateCli([c]);
}

/** 给用户看的命令（POSIX shell 的引号写法；只是显示） */
export function displayCommand(argv: string[]): string {
  return argv.map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)).join(' ');
}
