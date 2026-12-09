// 添加 ACP agent 时的模板：只帮用户填表（名字、命令、参数），不下载、不安装任何东西，也不去网上读 ACP 的 agent 列表。
// 从 ACP 官方的 agent 列表（2026-12-08 存下的那份）挑的；unverified = 那里只给了 npm 包名，装好后的命令名没有实测
export interface AcpTemplate {
  id: string;
  name: string;
  command: string;
  args: string[];
  /** 官网（“还没装？”的链接） */
  homepage: string;
  /** 命令名是按 npm 包猜的，没实测 */
  unverified?: true;
}

export const ACP_TEMPLATES: AcpTemplate[] = [
  { id: 'goose', name: 'Goose', command: 'goose', args: ['acp'], homepage: 'https://block.github.io/goose/' },
  { id: 'kimi-code', name: 'Kimi Code', command: 'kimi', args: ['acp'], homepage: 'https://moonshotai.github.io/kimi-code/', unverified: true },
  { id: 'cline', name: 'Cline', command: 'cline', args: ['--acp'], homepage: 'https://cline.bot/cli', unverified: true },
  { id: 'mistral-vibe', name: 'Mistral Vibe', command: 'vibe-acp', args: [], homepage: 'https://mistral.ai/products/vibe' },
  { id: 'kiro', name: 'Kiro CLI', command: 'kiro-cli', args: ['acp'], homepage: 'https://kiro.dev/docs/cli/acp/' },
  { id: 'junie', name: 'Junie', command: 'junie', args: ['--acp=true'], homepage: 'https://junie.jetbrains.com' },
  { id: 'auggie', name: 'Auggie', command: 'auggie', args: ['--acp'], homepage: 'https://www.augmentcode.com/', unverified: true },
  { id: 'kilo', name: 'Kilo', command: 'kilo', args: ['acp'], homepage: 'https://kilo.ai/' },
  { id: 'factory-droid', name: 'Factory Droid', command: 'droid', args: ['exec', '--output-format', 'acp-daemon'], homepage: 'https://factory.ai/product/cli', unverified: true },
  { id: 'qoder', name: 'Qoder CLI', command: 'qodercli', args: ['--acp'], homepage: 'https://qoder.com', unverified: true },
];
