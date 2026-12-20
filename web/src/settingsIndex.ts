// 设置页的分组和每一行的 id，以及设置搜索的匹配（不依赖界面，搜索和测试直接用）。
// id 稳定、唯一、kebab-case，界面上渲染成 .set-row 的 data-setting-id；改名前先想想深链接。
import { AGENT_IDS, AGENT_NAMES, type AgentId, type AppState, type StepRole } from '../../shared/types.ts';
import { SHORTCUTS, shortcutInEmbed } from './shortcuts.ts';

export type SettingsTab =
  | 'general' | 'appearance' | 'notifications' | 'shortcuts'
  | 'agents' | 'models' | 'permissions'
  | 'workflow' | 'canvas'
  | 'projects' | 'git' | 'connections' | 'browser' | 'terminal' | 'about';

/** 左边导航：四组 */
export const SETTINGS_GROUPS: { id: SettingsTab; icon: string }[][] = [
  [{ id: 'general', icon: 'gear' }, { id: 'appearance', icon: 'sun' }, { id: 'notifications', icon: 'bell' }, { id: 'shortcuts', icon: 'keyboard' }],
  [{ id: 'agents', icon: 'users' }, { id: 'models', icon: 'cpu' }, { id: 'permissions', icon: 'shieldCheck' }],
  [{ id: 'workflow', icon: 'route' }, { id: 'canvas', icon: 'frame' }],
  [{ id: 'projects', icon: 'folder' }, { id: 'git', icon: 'branch' }, { id: 'connections', icon: 'globe' }, { id: 'browser', icon: 'browser' }, { id: 'terminal', icon: 'terminal' }, { id: 'about', icon: 'question' }],
];

/**
 * 嵌在 VS Code 里整组不显示的：AGA 自己的 Git 面板、内置浏览器、终端在插件里都没有
 * （用的是 VS Code 的源代码管理、浏览器和终端）。快捷键那一组留着，只剩在那里还管用的几条（见 shortcutInEmbed）
 */
export const EMBED_HIDDEN_TABS: readonly SettingsTab[] = ['git', 'browser', 'terminal'];

export const SETTINGS_TABS: SettingsTab[] = SETTINGS_GROUPS.flat().map((x) => x.id);
export const isSettingsTab = (v: unknown): v is SettingsTab => typeof v === 'string' && (SETTINGS_TABS as string[]).includes(v);
export const tabIcon = (tab: SettingsTab) => SETTINGS_GROUPS.flat().find((x) => x.id === tab)?.icon ?? 'gear';

/** 分组名的 i18n 键：老的在 settings.tab.*，第二阶段以后新加的在 set2.tab.* */
const SET2_TABS: SettingsTab[] = ['notifications', 'projects', 'git', 'browser', 'terminal'];
export const tabLabelKey = (tab: SettingsTab) => (SET2_TABS.includes(tab) ? `set2.tab.${tab}` : `settings.tab.${tab}`);

export type SettingPlatform = 'mac' | 'win' | 'linux';

export interface SettingEntry {
  id: string;
  tab: SettingsTab;
  /** 标题和说明的 i18n 键 */
  title: string;
  hint?: string;
  /** Mac 上显示的另一个标题（Dock / 任务栏） */
  titleMac?: string;
  /** Linux 桌面版上显示的另一个标题（程序坞） */
  titleLinux?: string;
  /** 标题前面再加一段（i18n 键），如“分工 · 计划” */
  group?: string;
  /** 直接显示、不翻译的名字（agent 名）；有它时显示它，title 仍参与搜索 */
  name?: string;
  /** 嵌在 VS Code 里用的标题和说明（那里这一行说的是另一回事，例如通知是 VS Code 的通知） */
  embedTitle?: string;
  embedHint?: string;
  /** 只在桌面版里显示 */
  desktopOnly?: boolean;
  /**
   * 嵌在 VS Code 里（插件的设置页）：'hide' = 不显示（那里没有它管的东西，或者 VS Code 自己有），'only' = 只在那里显示。
   * 整组都不显示的见 EMBED_HIDDEN_TABS
   */
  embed?: 'hide' | 'only';
  /** 只在这些系统上显示（不写 = 都显示） */
  platform?: SettingPlatform[];
  /** 服务端跑在这些系统上时不显示（AppState.platform，如原生 Linux 上没有 WSL） */
  hideOnHost?: AppState['platform'][];
  /** 额外的搜索词，中英都写（同义词、英文 UI 里搜中文也能找到） */
  keywords?: string[];
}

const PERM_WORDS = ['permission', 'approve', 'approval', 'sandbox', '权限', '批准', '审批', '沙箱'];
const SIDEBAR = ['sidebar', '侧栏', '侧边栏'];
const ROLE_COLOR = ['colour', 'color', 'palette', 'role', '颜色', '配色', '角色', '分工'];
const SAFETY = ['safety', 'safe', '安全'];
const TERM = ['terminal', 'console', 'shell', '终端', '命令行'];
const WT = ['worktree', 'git worktree', '独立副本', '副本', '工作树'];
const GIT_AI = ['git', 'commit', 'commit message', 'AI', 'source control', '提交', '提交说明', '源代码管理'];

/** 固定的行；agent、模型、画布常用模型、分工、快捷键这些按列表生成的行 id 见下面的函数 */
export const SETTINGS_ROWS: SettingEntry[] = [
  { id: 'general.lang', tab: 'general', title: 'app.lang', keywords: ['language', 'locale', '语言', '界面语言', 'English', '中文'] },
  { id: 'general.send-key', tab: 'general', title: 'settings.sendKey', hint: 'settings.sendKeyHint', keywords: ['Enter', 'send', 'newline', 'keyboard', '发送', '回车', '换行'] },
  { id: 'general.confirm-quit', tab: 'general', title: 'set2.confirmQuit', hint: 'set2.confirmQuitHint', desktopOnly: true, keywords: ['quit', 'exit', 'close', 'confirm', '退出', '关闭', '确认'] },
  { id: 'general.update-check', tab: 'general', title: 'update.setting', hint: 'update.settingHint', desktopOnly: true, keywords: ['update', 'new version', 'upgrade', 'download', 'release', '更新', '新版本', '升级', '下载'] },
  { id: 'general.keep-awake', tab: 'general', title: 'set2.keepAwake', hint: 'set2.keepAwakeHint', desktopOnly: true, keywords: ['sleep', 'suspend', 'power', 'awake', '睡眠', '休眠', '电源'] },
  { id: 'general.data', tab: 'general', title: 'settings.data', hint: 'datafolder.hint', embedHint: 'set2.vsc.dataHint', keywords: ['data', 'folder', 'storage', 'location', 'move', 'change', 'disk', 'drive', '数据', '文件夹', '存储', '位置', '迁移', '搬', '磁盘'] },
  { id: 'general.office-edit', tab: 'general', embed: 'hide', title: 'oe.plugin.name', hint: 'oe.plugin.desc', keywords: ['Office', 'Word', 'Excel', 'PowerPoint', 'docx', 'xlsx', 'pptx', 'edit', 'plugin', '编辑', '插件', '文档', '表格', '幻灯片'] },
  // 嵌在 VS Code 里才有：通往 VS Code 自己的设置和快捷键设置
  { id: 'general.vscode', tab: 'general', embed: 'only', title: 'set2.vsc.settings', hint: 'set2.vsc.settingsHint', keywords: ['VS Code', 'vscode', 'extension', 'side bar', 'sidebar', 'left', 'right', 'editor', 'button', '插件', '扩展', '侧边栏', '左边', '右边', '按钮'] },
  { id: 'general.vscode-keys', tab: 'general', embed: 'only', title: 'set2.vsc.keys', hint: 'set2.vsc.keysHint', keywords: ['VS Code', 'keyboard', 'hotkey', 'keybinding', 'shortcut', '键盘', '快捷键', '按键'] },
  { id: 'general.run-setup', tab: 'general', embed: 'hide', title: 'set2.runSetup', hint: 'set2.runSetupHint', keywords: ['onboarding', 'setup', 'wizard', 'welcome', 'getting started', '引导', '向导', '欢迎', '入门'] },

  { id: 'appearance.style', tab: 'appearance', title: 'app.style', hint: 'app.styleHint', keywords: ['theme', 'colour', 'color', 'palette', 'style', 'riso', 'print', 'logo', '主题', '配色', '颜色', '风格', '孔版', '印刷'] },
  { id: 'appearance.theme', tab: 'appearance', embed: 'hide', title: 'app.theme', keywords: ['theme', 'dark', 'light', 'mode', 'dark mode', 'appearance', '亮暗', '深色', '浅色', '暗色', '夜间', '模式', '外观'] },
  { id: 'appearance.font-size', tab: 'appearance', title: 'app.fontSize', keywords: ['font', 'text size', 'type size', '字体', '字号', '文字大小'] },
  { id: 'appearance.zoom', tab: 'appearance', embed: 'hide', title: 'app.zoom', hint: 'app.zoomHint', keywords: ['zoom', 'scale', 'bigger', 'smaller', '缩放', '放大', '缩小', '界面大小'] },
  { id: 'appearance.reduce-motion', tab: 'appearance', title: 'set2.reduceMotion', hint: 'set2.reduceMotionHint', keywords: ['animation', 'motion', 'accessibility', '动画', '动效', '无障碍'] },
  { id: 'appearance.ring-size', tab: 'appearance', embed: 'hide', title: 'settings.ringSize', hint: 'settings.ringSizeHint', keywords: ['usage', 'ring', 'limit', '用量', '圆环', '额度'] },
  { id: 'appearance.flow-dock', tab: 'appearance', embed: 'hide', title: 'settings.flowDock', hint: 'settings.flowDockHint', keywords: ['flow map', 'dock', 'position', '流程图', '位置', '停靠'] },
  // VS Code 里：任务菜单里的 agent 图标（和侧栏的是同一个设置）
  { id: 'appearance.task-menu-agent-icons', tab: 'appearance', embed: 'only', title: 'settings.taskMenuAgentIcons', hint: 'settings.sideAgentIconsHint', keywords: ['task list', 'task menu', 'icon', 'logo', 'past session', 'imported', '任务列表', '图标', '历史会话', '导入'] },
  { id: 'appearance.side-agent-icons', tab: 'appearance', embed: 'hide', title: 'settings.sideAgentIcons', hint: 'settings.sideAgentIconsHint', keywords: [...SIDEBAR, 'icon', 'logo', '图标'] },
  { id: 'appearance.show-task-status', tab: 'appearance', embed: 'hide', title: 'settings.showTaskStatus', hint: 'settings.showTaskStatusHint', keywords: [...SIDEBAR, 'status', '状态'] },
  { id: 'appearance.side-tasks', tab: 'appearance', embed: 'hide', title: 'set2.sideTasks', hint: 'set2.sideTasksHint', keywords: [...SIDEBAR, 'tasks', 'per project', 'count', '任务数', '每个项目'] },
  { id: 'appearance.role-presets', tab: 'appearance', title: 'roleColors.presets', hint: 'roleColors.hint', keywords: [...ROLE_COLOR, 'preset', '预设'] },
  { id: 'appearance.role-colors', tab: 'appearance', title: 'roleColors.perRole', hint: 'roleColors.perRoleHint', keywords: ROLE_COLOR },
  { id: 'appearance.role-preview', tab: 'appearance', title: 'roleColors.preview', keywords: [...ROLE_COLOR, 'preview', '预览'] },

  { id: 'notifications.enabled', tab: 'notifications', title: 'settings.notify', hint: 'set2.notifyHint', embedTitle: 'set2.vsc.notify', embedHint: 'set2.vsc.notifyHint', keywords: ['notify', 'notification', 'alert', '通知', '提醒'] },
  { id: 'notifications.events', tab: 'notifications', title: 'set2.notifyOn', keywords: ['done', 'question', 'failed', 'error', 'finished', '完成', '提问', '回答', '失败', '出错'] },
  { id: 'notifications.when', tab: 'notifications', title: 'set2.notifyWhen', hint: 'set2.notifyWhenHint', embedHint: 'set2.vsc.notifyWhenHint', keywords: ['background', 'always', 'focus', '后台', '总是', '前台'] },
  { id: 'notifications.sound', tab: 'notifications', embed: 'hide', title: 'set2.sound', hint: 'set2.soundHint', keywords: ['sound', 'audio', 'chime', 'beep', '声音', '提示音', '铃声'] },
  { id: 'notifications.test', tab: 'notifications', title: 'set2.test', embedHint: 'set2.vsc.testHint', keywords: ['test', 'permission', 'blocked', '测试', '权限'] },
  { id: 'notifications.badge', tab: 'notifications', title: 'set2.badge', titleMac: 'set2.badgeMac', titleLinux: 'set2.badgeLinux', hint: 'set2.badgeHint', desktopOnly: true, keywords: ['Dock', 'taskbar', 'badge', 'count', '任务栏', '角标', '徽标'] },

  { id: 'shortcuts.search', tab: 'shortcuts', title: 'sc.search', hint: 'sc.intro', keywords: ['keyboard', 'hotkey', 'keybinding', 'shortcut', '键盘', '快捷键', '按键'] },

  { id: 'agents.add', tab: 'agents', title: 'settings.addAgent', hint: 'settings.agentsIntro', keywords: ['add', 'install', 'agent', '添加', '安装'] },
  { id: 'agents.custom', tab: 'agents', title: 'acp.add', hint: 'acp.addHint', keywords: ['ACP', 'Agent Client Protocol', 'custom agent', 'other agent', 'goose', 'kimi', 'cline', 'kiro', 'junie', 'auggie', 'mistral', '自定义', '其他 agent', '自己的 agent'] },
  { id: 'agents.cc-signin', tab: 'agents', title: 'cctoken.row', hint: 'cctoken.rowHint', keywords: ['Claude', 'Claude Code', 'token', 'long-lived token', 'login', 'sign in', 'sign out', 'signed out', 'logged out', 'setup-token', 'oauth', 'CLAUDE_CODE_OAUTH_TOKEN', 'AGA_CLAUDE_CODE_OAUTH_TOKEN', '令牌', '长期令牌', '登录', '掉线', '退出登录', '环境变量'] },

  { id: 'permissions.ask', tab: 'permissions', title: 'perm.ask', hint: 'perm.askHint', keywords: PERM_WORDS },
  { id: 'permissions.auto', tab: 'permissions', title: 'perm.auto', hint: 'perm.autoHint', keywords: PERM_WORDS },
  { id: 'permissions.full', tab: 'permissions', title: 'perm.full', hint: 'perm.fullHint', keywords: [...PERM_WORDS, 'full access', 'yolo', '完全访问'] },

  { id: 'workflow.executor', tab: 'workflow', title: 'settings.executor', hint: 'settings.executorHint', keywords: ['executor', 'default agent', '执行', '执行者', '默认'] },
  { id: 'workflow.reviewer', tab: 'workflow', title: 'settings.reviewer', hint: 'settings.autoReviewHint', keywords: ['review', 'reviewer', 'code review', '审查', '评审', '代码审查'] },
  { id: 'workflow.routing', tab: 'workflow', title: 'settings.routing', hint: 'settings.routingHint', keywords: ['route', 'routing', 'auto pick', '路由', '分派'] },
  { id: 'workflow.design-first', tab: 'workflow', embed: 'hide', title: 'settings.designFirst', hint: 'settings.designFirstHint', keywords: ['design', 'plan', '设计', '计划'] },
  { id: 'workflow.warn-model-switch', tab: 'workflow', title: 'settings.warnModelSwitch', hint: 'settings.warnModelSwitchHint', keywords: ['cache', 'model', 'switch', 'warn', '缓存', '模型', '切换', '提醒'] },
  { id: 'workflow.max-loops', tab: 'workflow', title: 'settings.maxLoops', hint: 'settings.maxLoopsHint', keywords: ['retry', 'redo', 'loop', 'rounds', '重做', '重试', '循环', '次数'] },
  { id: 'workflow.run-summary', tab: 'workflow', title: 'set2.summary.on', hint: 'set2.summary.onHint', keywords: ['summary', 'summarize', 'summarise', 'recap', 'round', 'cycle', '总结', '小结', '回顾', '每轮'] },
  // 只在打开总结时显示
  { id: 'workflow.summary-model', tab: 'workflow', title: 'set2.summary.model', hint: 'set2.summary.auto', keywords: ['summary', 'model', 'agent', 'Claude', 'Codex', '总结', '模型'] },
  { id: 'workflow.review-instructions', tab: 'workflow', title: 'set2.reviewList', hint: 'set2.reviewListHint', keywords: ['checklist', 'instructions', 'prompt', 'review', '清单', '说明', '提示词', '审查'] },
  { id: 'workflow.readonly', tab: 'workflow', title: 'settings.readonly', hint: 'settings.readonlyHint', keywords: [...SAFETY, 'read-only', 'read only', '只读'] },
  { id: 'workflow.confirm-fix', tab: 'workflow', title: 'settings.confirmFix', hint: 'settings.confirmFixHint', keywords: [...SAFETY, 'fix', 'confirm', '修复', '确认'] },

  { id: 'canvas.recommend', tab: 'canvas', title: 'canvas.recommend', hint: 'canvas.recommendHint', keywords: ['recommend', 'suggest', '推荐', '建议'] },
  { id: 'canvas.pill-shape', tab: 'canvas', title: 'canvas.pillShape', hint: 'canvas.pillShapeHint', keywords: ['pill', 'shape', 'rounded', 'corner', 'step', '药丸', '方弧', '圆角', '形状', '标签', '缩略'] },
  { id: 'canvas.draft-model', tab: 'canvas', title: 'set2.canvas.draft', hint: 'set2.canvas.draftAuto', keywords: ['draw', 'draft', 'generate', 'AI', 'model', 'agent', 'Haiku', 'Claude', '画流程', '生成', '理解', '模型'] },
  { id: 'canvas.edge-style', tab: 'canvas', title: 'canvas.edgeStyle', hint: 'canvas.edgeStyleHint', keywords: ['edge', 'line', 'curve', 'elbow', 'connector', '连线', '曲线', '折线'] },

  { id: 'projects.new-dir', tab: 'projects', embed: 'hide', title: 'set2.newDir', hint: 'set2.newDirHint', keywords: ['folder', 'directory', 'path', 'location', 'new project', '文件夹', '目录', '路径', '位置', '新项目'] },
  { id: 'projects.new-git', tab: 'projects', embed: 'hide', title: 'set2.newGit', hint: 'set2.newGitHint', keywords: ['git', 'repository', 'repo', 'init', 'new project', '仓库', '初始化', '新项目'] },
  { id: 'projects.codex-linked', tab: 'projects', title: 'settings.codexLinked', hint: 'settings.codexLinkedHint', keywords: ['Codex', 'linked', 'import', 'sync', '关联', '导入', '同步'] },

  // Git：后两行只在打开 AI 起草时显示；标题里不写 git，免得搜 git 时盖过 about.git
  { id: 'git.ai-commit', tab: 'git', title: 'set2.git.aiCommit', hint: 'set2.git.aiCommitHint', keywords: [...GIT_AI, 'draft', 'generate', 'privacy', '起草', '生成', '隐私'] },
  { id: 'git.ai-agent', tab: 'git', title: 'set2.git.aiAgent', hint: 'set2.git.aiAgentHint', keywords: [...GIT_AI, 'agent', 'model', 'Claude', 'Codex', '模型'] },
  { id: 'git.ai-instructions', tab: 'git', title: 'set2.git.aiInstructions', hint: 'set2.git.aiInstructionsHint', keywords: [...GIT_AI, 'instructions', 'prompt', 'style', 'conventional commits', '要求', '提示词', '风格', '格式'] },
  { id: 'git.wt-default', tab: 'git', title: 'set2.git.wtDefault', hint: 'set2.git.wtDefaultHint', group: 'set2.git.wtTitle', keywords: [...WT, 'default', 'parallel', 'isolate', 'branch', '默认', '并行', '隔离', '分支'] },
  { id: 'git.wt-carry', tab: 'git', title: 'set2.git.wtCarry', hint: 'set2.git.wtCarryHint', group: 'set2.git.wtTitle', keywords: [...WT, 'uncommitted', 'carry', 'changes', '未提交', '改动', '带上'] },
  { id: 'git.wt-scripts', tab: 'git', title: 'set2.git.wtScripts', hint: 'set2.git.wtScriptsHint', group: 'set2.git.wtTitle', keywords: [...WT, 'aga.json', 'setup', 'teardown', 'script', 'install', 'npm ci', '脚本', '安装', '依赖'] },
  { id: 'git.wt-where', tab: 'git', title: 'set2.git.wtWhere', hint: 'set2.git.wtWhereHint', group: 'set2.git.wtTitle', keywords: [...WT, 'location', 'folder', 'path', 'snapshot', 'disk', '.worktreeinclude', 'ignored', '.env', '位置', '文件夹', '路径', '快照', '忽略'] },

  { id: 'connections.wsl', tab: 'connections', title: 'settings.wslAgents', hint: 'settings.wslAgentsHint', hideOnHost: ['linux', 'other'], keywords: ['WSL', 'Linux', 'Windows', 'distro', 'Ubuntu', '发行版'] },
  { id: 'connections.ssh', tab: 'connections', embed: 'hide', title: 'settings.ssh', hint: 'settings.sshHint', keywords: ['SSH', 'remote', 'server', 'host', '远程', '服务器', '主机'] },

  { id: 'browser.link-target', tab: 'browser', title: 'set2.linkTarget', hint: 'set2.linkTargetHint', desktopOnly: true, keywords: ['link', 'links', 'localhost', 'browser', 'open', '链接', '浏览器', '打开'] },
  { id: 'browser.clear-data', tab: 'browser', title: 'set2.clearData', hint: 'set2.clearDataHint', desktopOnly: true, keywords: ['cookies', 'cache', 'storage', 'clear', 'browsing data', '缓存', '清除', '浏览数据'] },

  // 终端：shellPath 只在选了自定义时显示；WSL 发行版只有 Windows 上有
  { id: 'terminal.shell', tab: 'terminal', title: 'set2.term.shell', hint: 'set2.term.shellHint', keywords: [...TERM, 'pwsh', 'powershell', 'cmd', 'bash', 'zsh', 'fish', 'git bash', 'wsl', '外壳'] },
  { id: 'terminal.shell-path', tab: 'terminal', title: 'set2.term.shellPath', hint: 'set2.term.shellPathHint', keywords: [...TERM, 'custom', 'path', 'executable', '自定义', '路径', '程序'] },
  { id: 'terminal.wsl-distro', tab: 'terminal', title: 'set2.term.wslDistro', hint: 'set2.term.wslDistroHint', platform: ['win'], keywords: [...TERM, 'WSL', 'Linux', 'Ubuntu', 'distribution', '发行版'] },
  { id: 'terminal.font', tab: 'terminal', title: 'set2.term.font', hint: 'set2.term.fontHint', keywords: [...TERM, 'font', 'font family', 'typeface', 'monospace', '字体', '等宽'] },
  { id: 'terminal.font-size', tab: 'terminal', title: 'set2.term.fontSize', keywords: [...TERM, 'font size', 'text size', 'bigger', 'smaller', '字号', '文字大小', '放大', '缩小'] },
  { id: 'terminal.dock', tab: 'terminal', title: 'set2.term.dock', hint: 'set2.term.dockHint', keywords: [...TERM, 'position', 'dock', 'bottom', 'right', 'layout', 'panel', 'side panel', 'tab', '位置', '停靠', '下面', '右边', '右侧面板', '标签', '布局'] },
  { id: 'terminal.cursor', tab: 'terminal', title: 'set2.term.cursor', keywords: [...TERM, 'cursor', 'caret', 'blink', 'block', 'bar', 'underline', '光标', '闪烁', '方块', '竖线', '下划线'] },
  { id: 'terminal.scrollback', tab: 'terminal', title: 'set2.term.scrollback', hint: 'set2.term.scrollbackHint', keywords: [...TERM, 'scrollback', 'history', 'lines', 'buffer', '回滚', '历史', '行数', '缓冲'] },
  { id: 'terminal.confirm-close', tab: 'terminal', title: 'set2.term.confirmClose', hint: 'set2.term.confirmCloseHint', keywords: [...TERM, 'close', 'quit', 'confirm', 'kill', 'running', '关闭', '退出', '确认', '运行'] },

  { id: 'about.version', tab: 'about', title: 'set2.version', keywords: ['AGA', 'version', 'update', '版本', '更新'] },
  { id: 'about.git', tab: 'about', title: 'settings.git', keywords: ['git', '版本控制'] },
  { id: 'about.diagnostics', tab: 'about', title: 'set2.diag', hint: 'set2.diagHint', keywords: ['diagnostics', 'debug', 'bug report', 'logs', 'support', '诊断', '调试', '反馈', '日志'] },
];

/** 按列表生成的行：每个 agent 一行（Agent 页、模型页、画布常用模型） */
export const agentRowId = (a: AgentId) => `agents.${a}`;
export const modelRowId = (a: AgentId) => `models.${a}`;
export const canvasModelsRowId = (a: AgentId) => `canvas.common-${a}`;
/** 画布 → 分工：每个基础角色（规划 / 实现 / 审查）一行 */
export const canvasRoleRowId = (base: string) => `canvas.roles-${base}`;
/** 快捷键页每个命令一行（命令 id 里的点换成横线） */
export const shortcutRowId = (cmd: string) => `shortcuts.${cmd.replace(/\./g, '-')}`;

const ROLE_BASES: StepRole[] = ['plan', 'work', 'review'];
const agentNameOf = (a: AgentId) => AGENT_NAMES[a] ?? a;

/** 所有已知 agent 的行（搜索里按 agent 名找） */
export const agentRows = (ids: readonly AgentId[] = AGENT_IDS, installed: readonly AgentId[] = ids): SettingEntry[] => [
  ...ids.map((a): SettingEntry => ({ id: agentRowId(a), tab: 'agents', title: 'settings.tab.agents', name: agentNameOf(a), keywords: ['agent', 'path', 'custom path', 'CLI', 'engine', 'desktop app', '路径', '自定义路径', '引擎', '桌面软件'] })),
  ...installed.map((a): SettingEntry => ({ id: modelRowId(a), tab: 'models', title: 'set2.defaultModel', hint: 'settings.visibleModels', name: agentNameOf(a), keywords: ['model', 'effort', 'reasoning', 'default', '模型', '强度', '思考', '默认'] })),
];

/** 画布页按列表生成的行：常用模型（每个装好的 agent）和分工（三个基础角色） */
export const canvasRows = (installed: readonly AgentId[] = AGENT_IDS): SettingEntry[] => [
  ...installed.map((a): SettingEntry => ({ id: canvasModelsRowId(a), tab: 'canvas', title: 'canvas.common', hint: 'canvas.commonHint', name: agentNameOf(a), keywords: ['model', '模型'] })),
  ...ROLE_BASES.map((b): SettingEntry => ({ id: canvasRoleRowId(b), tab: 'canvas', group: 'roles.title', title: `step.${b}`, hint: 'roles.intro', keywords: ['role', 'roles', '分工', '角色'] })),
];

/** 快捷键页每个命令一行：按命令名能搜到 */
export const shortcutRows = (): SettingEntry[] => SHORTCUTS.map((c) => ({ id: shortcutRowId(c.id), tab: 'shortcuts', title: `sc.cmd.${c.id}`, ...(shortcutInEmbed(c.id) ? {} : { embed: 'hide' as const }) }));

/** 搜索用的全部行。added：Agent 页列出的 agent；installed：找到了的 agent（模型页、画布只列这些） */
export function settingsEntries(o: { added?: readonly AgentId[]; installed?: readonly AgentId[] } = {}): SettingEntry[] {
  const added = o.added ?? AGENT_IDS;
  const installed = o.installed ?? added;
  return [...SETTINGS_ROWS, ...agentRows(added, installed), ...canvasRows(installed), ...shortcutRows()];
}

// ---------- 搜索 ----------

/** 翻译函数（只要键 → 文案） */
export type Tr = (key: string) => string;

export interface SettingsMatchOpts {
  /** 不是桌面版时隐藏 desktopOnly 的行 */
  desktop: boolean;
  platform?: SettingPlatform;
  /** 服务端所在的系统（AppState.platform）；不写 = 不按它过滤 */
  host?: AppState['platform'];
  /** 嵌在 VS Code 里（见 SettingEntry.embed） */
  embedded?: boolean;
  /** 默认 settingsEntries() */
  entries?: SettingEntry[];
  limit?: number;
}

export interface SettingMatch { entry: SettingEntry; score: number }

export const searchTerms = (q: string) => q.toLowerCase().split(/\s+/).filter(Boolean);

// 文案里的 {key} 之类占位符不参与搜索
const clean = (s: string) => s.replace(/\{\w+\}/g, ' ').toLowerCase();
const isWordChar = (c: string) => /[a-z0-9]/.test(c);

/** 一个词在一段文字里的匹配程度：3 整段相同，2 开头，1.5 词首，1 中间，0 没有 */
function hit(text: string, term: string): number {
  if (!text) return 0;
  if (text === term) return 3;
  let at = text.indexOf(term);
  if (at < 0) return 0;
  if (at === 0) return 2;
  // 词首：前一个字符不是字母数字（中文的任何位置都算）
  for (; at >= 0; at = text.indexOf(term, at + 1)) if (!isWordChar(text[at - 1]) || !isWordChar(term[0])) return 1.5;
  return 1;
}

// 各部分的权重：标题最重，其次名字和搜索词，再是说明，最后是分组名
const W = { title: 40, name: 30, kw: 20, hint: 6, tab: 4 };

interface Hay { title: string[]; name: string[]; kw: string[]; hint: string[]; tab: string[] }

function hayOf(e: SettingEntry, trs: Tr[], embedded = false): Hay {
  const tx = (k: string | undefined) => (k ? trs.map((t) => clean(t(k))) : []);
  return {
    title: [...tx(embedded && e.embedTitle ? e.embedTitle : e.title), ...tx(e.titleMac), ...tx(e.titleLinux), ...tx(e.group)],
    name: e.name ? [e.name.toLowerCase()] : [],
    kw: (e.keywords ?? []).map((k) => k.toLowerCase()),
    hint: tx(entryHint(e, embedded)),
    tab: tx(tabLabelKey(e.tab)),
  };
}

/** 一个词的最高得分（0 = 哪里都没有） */
function termScore(h: Hay, term: string): number {
  let best = 0;
  for (const part of ['title', 'name', 'kw', 'hint', 'tab'] as const) {
    for (const text of h[part]) best = Math.max(best, hit(text, term) * W[part]);
  }
  return best;
}

/** 这一行的说明（i18n 键）：嵌在 VS Code 里有自己的说法时用那个 */
export const entryHint = (e: SettingEntry, embedded = false): string | undefined => (embedded && e.embedHint ? e.embedHint : e.hint);

/** 这一行在这个环境里会不会显示 */
export const entryVisible = (e: SettingEntry, o: Pick<SettingsMatchOpts, 'desktop' | 'platform' | 'host' | 'embedded'>) =>
  (!e.desktopOnly || o.desktop) && (!e.platform || !o.platform || e.platform.includes(o.platform))
  && !(e.hideOnHost && o.host && e.hideOnHost.includes(o.host))
  && (o.embedded ? e.embed !== 'hide' && !EMBED_HIDDEN_TABS.includes(e.tab) : e.embed !== 'only');

const EMBED_HIDE = new Set(SETTINGS_ROWS.filter((e) => e.embed === 'hide').map((e) => e.id));
/** 这一行嵌在 VS Code 里不显示（Row 组件按它决定画不画） */
export const hiddenWhenEmbedded = (id: string) => EMBED_HIDE.has(id);

/**
 * 嵌在 VS Code 里显示哪些分组：去掉 EMBED_HIDDEN_TABS，再去掉固定的行一行都不剩的
 * （例如原生 Linux 上的“连接”：WSL 那行本来就没有，SSH 那行嵌入时不显示）
 */
export function embedTabs(o: Pick<SettingsMatchOpts, 'platform' | 'host'>): SettingsTab[] {
  const opts = { ...o, desktop: false, embedded: true };
  return SETTINGS_TABS.filter((tab) => {
    if (EMBED_HIDDEN_TABS.includes(tab)) return false;
    const fixed = SETTINGS_ROWS.filter((e) => e.tab === tab);
    return !fixed.length || fixed.some((e) => entryVisible(e, opts));
  });
}

/**
 * 搜设置：空格分开的每个词都要出现（标题、说明、搜索词、分组名，中英文都算），
 * 按匹配程度排序，同分时按设置页里的顺序。
 */
export function matchSettings(query: string, tZh: Tr, tEn: Tr, opts: SettingsMatchOpts): SettingMatch[] {
  const ts = searchTerms(query);
  if (!ts.length) return [];
  const list = (opts.entries ?? settingsEntries()).filter((e) => entryVisible(e, opts));
  const out: (SettingMatch & { i: number })[] = [];
  list.forEach((entry, i) => {
    const h = hayOf(entry, [tZh, tEn], !!opts.embedded);
    let score = 0;
    for (const term of ts) {
      const s = termScore(h, term);
      if (!s) return;
      score += s;
    }
    out.push({ entry, score, i });
  });
  out.sort((a, b) => b.score - a.score || a.i - b.i);
  return out.slice(0, opts.limit ?? out.length).map(({ entry, score }) => ({ entry, score }));
}

/** 按分组排在一起：分组的顺序看它最好的那条，组内保持得分顺序 */
export function groupBySection(rs: SettingMatch[]): SettingMatch[] {
  const order: SettingsTab[] = [];
  for (const r of rs) if (!order.includes(r.entry.tab)) order.push(r.entry.tab);
  return order.flatMap((tab) => rs.filter((r) => r.entry.tab === tab));
}

/** 显示用的标题：名字或翻译后的标题，前面带上 group */
export function entryTitle(e: SettingEntry, t: Tr, mac = false, linux = false, embedded = false): string {
  const main = e.name ?? t(embedded && e.embedTitle ? e.embedTitle : mac && e.titleMac ? e.titleMac : linux && e.titleLinux ? e.titleLinux : e.title);
  return e.group ? `${t(e.group)} · ${main}` : main;
}

/** “分组 › 设置” */
export const entryLabel = (e: SettingEntry, t: Tr, mac = false, linux = false) => `${t(tabLabelKey(e.tab))} › ${entryTitle(e, t, mac, linux)}`;
