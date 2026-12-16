// Claude Code 用什么登录由它自己决定：AGA 不读、不存、不转交任何 Claude 令牌，也不替它设 CLAUDE_CODE_OAUTH_TOKEN。
// 用户自己设的 CLAUDE_CODE_OAUTH_TOKEN 和别的环境变量一样原样传给子进程，由 Claude Code 自己读。
// 这里只看几个变量在不在 AGA 的环境里（只看有没有，不看值），给设置页显示。
import type { ClaudeAuthInfo } from '../shared/types.ts';

export const TOKEN_VAR = 'CLAUDE_CODE_OAUTH_TOKEN';
/** 旧版 AGA 用过的变量：现在不用了，只看在不在，好提示用户改用 CLAUDE_CODE_OAUTH_TOKEN */
export const OLD_AGA_VAR = 'AGA_CLAUDE_CODE_OAUTH_TOKEN';
/** 环境里有它们时 Claude Code 先用它们，令牌和登录都不用（按 Claude Code 自己的优先顺序） */
const OVERRIDES = ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY'] as const;

/** 变量设了（不为空）：只看长度，值不拿出来、不记、不传 */
const isSet = (env: NodeJS.ProcessEnv, k: string) => (env[k]?.length ?? 0) > 0;

/** Claude Code 会拿到的环境里有哪些和登录有关的变量（只有有没有） */
export function claudeAuthInfo(env: NodeJS.ProcessEnv = process.env): ClaudeAuthInfo {
  const over = OVERRIDES.find((k) => isSet(env, k));
  return {
    source: isSet(env, TOKEN_VAR) ? 'env-token' : 'login',
    ...(over ? { overriddenBy: over } : {}),
    ...(isSet(env, OLD_AGA_VAR) ? { oldAgaVar: true as const } : {}),
  };
}
