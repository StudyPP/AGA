# AGA · Agent for Agents

一个 Windows 桌面应用，驱动你电脑上已经装好的 Claude Code、Codex 和 Antigravity，并让它们互相审查。

- **不接 API，不代理订阅**：AGA 只启动三个桌面软件自带的引擎，沿用它们各自的登录状态，自己不保存任何账号或密钥。
- **纯本地**：界面和服务都在本机，任务记录存在 `~/.aga/state.json`。
- **执行 → 审查 → 修复**：一个 agent 改代码，完成后自动把任务和 `git diff` 交给另一个 agent 只读审查；审查意见逐条由你决定交回修复还是忽略。
- **任务描述理解层**：描述里写“之后让 Codex 评价”“先用 opus 出方案”，AGA 会把每一步交给对应的 agent，并告诉每个 agent 它只负责哪一步（不会让 Claude 自己去找 Codex）。输入框上方会显示识别出的分工，可以忽略或在画布里修改。
- **流程画布**：把三个软件拖到画布上，用框决定它们做什么（计划 / 执行 / 审查），连线决定顺序，连回前面 = 审查不通过时循环重做；右键选模型、强度、加速。也可以用一句话描述流程，先按规则画、再让 AI（Claude Haiku，只读）细化。
- **agent 提问**：需要你做决定时，agent 的问题显示成可点的选项卡片；回答后流程从这一步继续。
- **用量**：三个软件各自报告的额度和重置时间（刷新不调用模型），AGA 里累计的 token、费用和时长，可清零；Codex 赠送的“额度全部重置”可以在这里使用。
- **并行对比**：同一个问题同时问三个 agent（只读），可以让它们互相看对方的回答，再选一个方案执行。
- **模型、思考强度、加速**：每个 agent 单独选；设置里可以挑选在选择器里显示哪些模型和强度。闪电按钮切换加速（Codex 的优先处理；Claude 的 fast mode 需要账号开通额外用量；Antigravity 没有）。
- **授权档位**：每次询问 / 帮我判断 / 完全访问。Codex 需要批准的操作会出现在聊天里，由你允许或拒绝。
- **右侧面板**：变更（带审查意见的行内标注）、文件预览（Markdown 渲染、PDF、图片、CSV 表格、HTML、代码）、网页预览。回复里提到的文件和改动的文件都可以点开预览。
- **项目**：侧栏可以新建项目文件夹（可选 git init）或添加已有文件夹。
- **插件页**：三个软件各自的插件、技能、MCP 服务器，标出属于谁，可以启用、停用、移除。
- **Codex 会话会出现在 Codex 桌面应用里**（通过 app-server 协议驱动）。
- 亮色 / 暗色 / 跟随系统；中文 / English。

![任务页](docs/screenshots/task-light-zh.png)
![插件页](docs/screenshots/plugins-dark-zh.png)

## 运行

已打包好的应用：双击 `C:\Users\<你>\AGA\AGA.exe`。

从源码构建（需要 Node.js 20+，在 WSL 或 Linux 里构建即可，不需要 Windows 上装任何构建工具）：

```bash
npm install
npm run build:desktop   # 生成 Windows 应用；在 WSL 里会自动复制到 C:\Users\<你>\AGA
npm test                # 单元和流程测试（用假引擎，不调用真实 agent）
npm run typecheck
npm start               # 不打包，直接在浏览器里运行（开发用）
```

## 三个引擎从哪里来

| Agent | 引擎位置（Windows） | 驱动方式 | 续聊 |
|---|---|---|---|
| Claude Code | `%LOCALAPPDATA%\Claude-Data\…\claude-code\<版本>\…\claude.exe` | `claude -p --output-format stream-json` | `--resume` |
| Codex | `%LOCALAPPDATA%\OpenAI\Codex\bin\<哈希>\codex.exe` | `codex app-server`（JSON-RPC，与 Codex 桌面应用相同） | `thread/resume` |
| Antigravity | `%USERPROFILE%\.gemini\bin\agy.exe` | `agy -p --output-format stream-json` | `--conversation` |

授权档位对应：

| | 每次询问 | 帮我判断 | 完全访问 |
|---|---|---|---|
| Claude Code | `acceptEdits`（改文件，不运行命令） | `auto` | `bypassPermissions` |
| Codex | 可写沙箱，越界时在聊天里请求批准 | 可写沙箱，Codex 自动审核风险 | 不限制 |
| Antigravity | `accept-edits` | 默认自动模式 | `--dangerously-skip-permissions` |

审查和“三个一起问”始终是只读的。

注意：

- Claude 桌面应用的登录不会带给它自带的引擎，需要在终端运行一次那个 `claude.exe` 并输入 `/login`。
- 项目放在 Windows 盘上。项目在 WSL 文件系统里时，Antigravity 找不到登录，会弹浏览器登录页，所以 AGA 会拦下。
- Windows 上没装 git 时，AGA 用 WSL 里的 git 读取变更；两者都没有时看不到变更，也无法自动审查。

## 用量从哪里来

| | 额度 | 单次运行的用量 |
|---|---|---|
| Claude Code | `claude -p -- /usage`（不调用模型），运行中的 `rate_limit_event` | 结果里的 token 和 `total_cost_usd` |
| Codex | app-server `account/rateLimits/read` 与 `account/rateLimits/updated` | `thread/tokenUsage/updated` |
| Antigravity | `agy usage --json`（报告剩余比例） | 结果里的 `usage` |

加速：Codex 传 `serviceTier: "priority"`（关掉时传 `"default"`，因为 config.toml 里可能默认开着）；Claude 每次运行用 `--settings {"fastMode":…}`。附加说明（协作说明、提问格式）：Claude 用 `--append-system-prompt`，Codex 用 `developerInstructions`，Antigravity 放在任务前面。

## 插件、技能、MCP 怎么管理

尽量用各软件的官方命令，没有命令时才改配置文件（先备份到 `~/.aga/backups`）。

| | Claude Code | Codex | Antigravity |
|---|---|---|---|
| 插件 启用/停用/移除 | `claude plugin …` | 改 `config.toml` / `codex plugin remove` | `agy plugin …` |
| MCP 启用/停用 | 不支持 | 改 `config.toml` | `agy mcp enable/disable` |
| MCP 移除 | `claude mcp remove` | `codex mcp remove` | `agy mcp remove` |
| 技能 | 只能移除用户自己装的；移到 `~/.aga/trash`，可找回 | 同左 | 同左 |

内置、账号同步、在线插件自带的内容只读。读取时会去掉 MCP 配置里的 env、headers 等可能含密钥的字段。

## 已知限制

- Claude Code 和 Antigravity 无法在 AGA 里弹出批准，只有 Codex 可以。
- 没有内置终端。
- 流程按顺序执行，暂不支持并行分支。
- “在桌面软件中打开”支持 Claude（`claude://` 链接）和 Antigravity（打开文件夹）；Codex 的会话本身就会出现在 Codex 应用里。
- 应用没有签名，第一次运行 Windows 可能会提示来源未知。

## 目录

```
electron/  桌面应用外壳（主进程、preload）
server/    本地服务：引擎适配（engines.ts、codex-appserver.ts）、编排（含流程、循环、提问）、用量、插件管理、文件预览、图标
shared/    两边共用的数据结构；router.ts（任务描述理解层）、flow.ts（画布 ⇄ 步骤）
web/       界面（React + Vite）
scripts/   打包脚本、图标生成
test/      测试（含假引擎）
spike/     最早的可行性原型脚本
```
