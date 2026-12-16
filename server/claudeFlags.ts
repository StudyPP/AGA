// Claude Code 命令行认不认某个参数：跑一次 `<exe> --help` 看说明里有没有（只打印说明就退出，不发消息、不调用模型）。
// 结果按可执行文件（本机的连同它和启动脚本的修改时间；WSL / SSH 的连同发行版、主机）记在内存里，同一个引擎只问一次；
// 问出来的答案过一段时间（LIMITS.ttl）也重新问：WSL / SSH 那边的、同一路径下换了版本时这边看不出来。
// 等得太久（超时）、出错、退出码不是 0 都算不认：这一步不加这个参数，过一阵（LIMITS.retry）再问。
import { spawn, type ChildProcess } from 'node:child_process';
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import type { ProjectEnv } from '../shared/types.ts';
import { childEnv, windowsSideCwd } from './platform.ts';
import { spawnInEnv } from './ssh.ts';

/** 把子 agent 的文字（和思考）也转发出来：带着 parent_tool_use_id，孙辈 agent 的工具调用也一起报告 */
export const FORWARD_TEXT_FLAG = '--forward-subagent-text';

/** 命令行不认这个参数时的报错（commander：error: unknown option '--forward-subagent-text'） */
export const FORWARD_TEXT_REJECTED = /unknown option.*--forward-subagent-text|--forward-subagent-text.*(unknown|unrecognized|not recognized)/i;

/** 最多等多久（毫秒）：本机、WSL / SSH；没问出来时过多久再问；问出来的答案记多久 */
// slow*：看 ACP 用的（Windows 上经 npm 包装第一次启动 Gemini CLI 之类可能要好几秒；这一步本来就要启动它）
const LIMITS = { local: 4000, env: 8000, slowLocal: 15_000, slowEnv: 20_000, retry: 10 * 60_000, ttl: 60 * 60_000 };

/** 测试用：改等待时间 */
export function setHelpProbeLimits(o: Partial<typeof LIMITS>) { Object.assign(LIMITS, o); }

/** until：到这个时间（毫秒）之后作废、重新问；还没问完时是 Infinity */
const cache = new Map<string, { job: Promise<string | null>; until: number }>();

/** 问过几次（测试看缓存有没有用） */
export let helpProbeRuns = 0;

const mtimeOf = (p: string) => { try { return statSync(p).mtimeMs; } catch { return 0; } };

/**
 * 缓存的键：本机的可执行文件换了（更新后修改时间变了）要重新问。
 * Windows 的 .cmd 包装、退回用自带 Node 时 cmd 是 node，真正的命令行是 pre 里的脚本：脚本的修改时间也算上
 */
function keyOf(cmd: string, pre: string[], env?: ProjectEnv): string {
  if (env) return `${env.kind}\0${env.kind === 'ssh' ? env.host : env.distro}\0${cmd}`;
  // PATH 上的命令名、不是文件的参数：修改时间记 0，按名字记
  return `local\0${cmd}\0${pre.join('\0')}\0${[cmd, ...pre].map(mtimeOf).join(',')}`;
}

/** 跑 `--help`，拿到标准输出（超时、出错、退出码不是 0 时为 null：WSL 的报错、登录 shell 的输出不算说明） */
function runHelp(cmd: string, pre: string[], env: ProjectEnv | undefined, wait: number, vars?: NodeJS.ProcessEnv): Promise<string | null> {
  helpProbeRuns++;
  return new Promise((resolve) => {
    let out = '';
    let done = false;
    let child: ChildProcess;
    const finish = (v: string | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(v);
    };
    try {
      child = env
        ? spawnInEnv(env, cmd, [...pre, '--help'], { stdio: ['ignore', 'pipe', 'pipe'] })
        : spawn(cmd, [...pre, '--help'], { cwd: windowsSideCwd ?? homedir(), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: vars ?? childEnv() ?? process.env });
    } catch { return resolve(null); }
    const timer = setTimeout(() => { try { child.kill(); } catch { /* 已经退出 */ } finish(null); }, wait);
    timer.unref?.();
    // 说明不长（约 300 行）；多了不要
    let err = '';
    child.stdout?.on('data', (d: Buffer) => { if (out.length < 256 * 1024) out += d.toString('utf8'); });
    // 有的命令行把说明打印在 stderr 上：标准输出是空的、退出码是 0 时用它
    child.stderr?.on('data', (d: Buffer) => { if (err.length < 256 * 1024) err += d.toString('utf8'); });
    child.on('error', () => finish(null));
    child.on('close', (code) => finish(code === 0 ? (out.trim() ? out : err) : null));
  });
}

/**
 * 这个 Claude Code 的 `--help` 里有没有 flag。cmd/pre 是本机的启动命令（launchCmd 的结果），
 * env 是 WSL / SSH 项目（cmd 就是那边的路径）。最多等 LIMITS 里的时间；超时、出错算没有
 */
export async function claudeHasFlag(flag: string, cmd: string, pre: string[] = [], env?: ProjectEnv): Promise<boolean> {
  const text = await helpText(cmd, pre, env);
  return text != null && new RegExp(`(^|\\s)${flag.replace(/[-]/g, '\\-')}(\\s|$|[=,])`, 'm').test(text);
}

/**
 * 命令行的 `--help` 说明（任何命令行 agent 都能用：ACP 的命令行看认不认 --acp 也用它）。缓存、超时和重试同上；
 * 超时、出错、退出码不是 0 时为 null。vars：本机启动时用的环境变量（见 engines.ts 的 agentLaunch）
 */
export async function helpText(cmd: string, pre: string[] = [], env?: ProjectEnv, o: { slow?: boolean; vars?: NodeJS.ProcessEnv } = {}): Promise<string | null> {
  const key = keyOf(cmd, pre, env);
  let hit = cache.get(key);
  if (hit && Date.now() >= hit.until) { cache.delete(key); hit = undefined; }
  if (!hit) {
    const wait = o.slow ? (env ? LIMITS.slowEnv : LIMITS.slowLocal) : env ? LIMITS.env : LIMITS.local;
    const mine = { job: runHelp(cmd, pre, env, wait, o.vars), until: Infinity };
    cache.set(key, mine);
    hit = mine;
    // 没问出来（超时、出错）：过一阵再问；问出来的也只记 LIMITS.ttl
    void mine.job.then((text) => { mine.until = Date.now() + (text == null ? LIMITS.retry : LIMITS.ttl); });
  }
  return hit.job;
}

/** 记的答案不对了（带上参数后命令行说不认）：忘掉，下次重新问 */
export function forgetClaudeFlags(cmd: string, pre: string[] = [], env?: ProjectEnv): void {
  cache.delete(keyOf(cmd, pre, env));
}
