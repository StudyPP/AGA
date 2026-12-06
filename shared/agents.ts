// AGA 支持的 agent 软件。用户在设置里从这个列表里添加；删掉后就像没装一样，要用得重新添加。
// cc / cx / ag 有专门的适配（会话、用量、权限、模型列表）；其余的是命令行 agent，用无界面模式运行，标准输出就是回复。
import type { AgentId } from './types.ts';

export interface CliSpec {
  /** 按顺序找的命令名 */
  commands: string[];
  /** 可以改文件时的参数；{prompt} 换成要发的话，{model} 换成选的模型（没选时连同前面的参数名一起去掉） */
  write: string;
  /** 只读（计划、审查、回答）时的参数 */
  read: string;
  /** 登录：在终端里运行的参数 */
  login: string[];
  models?: string[];
}

export interface AgentEntry {
  id: AgentId;
  name: string;
  short: string;
  maker: string;
  /** 徽标颜色（没有图标时） */
  color: string;
  /** 安装方法（命令或网址） */
  install: string;
  cli?: CliSpec;
}

export const CATALOG: AgentEntry[] = [
  { id: 'cc', name: 'Claude Code', short: 'CC', maker: 'Anthropic', color: '#d97757', install: 'https://claude.ai/download' },
  { id: 'cx', name: 'Codex', short: 'CX', maker: 'OpenAI', color: '#111111', install: 'https://openai.com/codex' },
  { id: 'ag', name: 'Antigravity', short: 'AG', maker: 'Google', color: '#4f9cf9', install: 'https://antigravity.google' },
  {
    id: 'gm', name: 'Gemini CLI', short: 'GE', maker: 'Google', color: '#4285f4', install: 'npm install -g @google/gemini-cli',
    cli: { commands: ['gemini'], write: '--approval-mode yolo --output-format text --model {model} {prompt}', read: '--approval-mode default --output-format text --model {model} {prompt}', login: [] },
  },
  {
    id: 'cu', name: 'Cursor CLI', short: 'CU', maker: 'Cursor', color: '#2b2b2b', install: 'https://cursor.com/cli',
    cli: { commands: ['cursor-agent', 'agent'], write: '-p --force --output-format text --model {model} {prompt}', read: '-p --output-format text --model {model} {prompt}', login: ['login'] },
  },
  {
    id: 'cp', name: 'GitHub Copilot CLI', short: 'GH', maker: 'GitHub', color: '#6e40c9', install: 'npm install -g @github/copilot',
    cli: { commands: ['copilot'], write: '-p {prompt} --allow-all-tools --model {model}', read: '-p {prompt} --allow-all-tools --deny-tool=write --deny-tool=shell --model {model}', login: [] },
  },
  {
    id: 'oc', name: 'OpenCode', short: 'OC', maker: 'SST', color: '#e8590c', install: 'npm install -g opencode-ai',
    cli: { commands: ['opencode'], write: 'run --model {model} {prompt}', read: 'run --agent plan --model {model} {prompt}', login: ['auth', 'login'] },
  },
  {
    id: 'qw', name: 'Qwen Code', short: 'QW', maker: 'Alibaba', color: '#615ced', install: 'npm install -g @qwen-code/qwen-code',
    cli: { commands: ['qwen'], write: '--approval-mode yolo --model {model} -p {prompt}', read: '--approval-mode default --model {model} -p {prompt}', login: [] },
  },
];

export const CATALOG_IDS = CATALOG.map((a) => a.id);
export const entryOf = (id: AgentId): AgentEntry | undefined => CATALOG.find((a) => a.id === id);
/** 没设置时默认添加的 */
export const DEFAULT_AGENTS: AgentId[] = ['cc', 'cx', 'ag'];
