// 服务的环境变量是从 VS Code 的插件进程继承来的，服务再把它原样传给 agent。VS Code 给自己的进程设的那些要先去掉：
// 最要紧的是 ELECTRON_RUN_AS_NODE（fork 时设上的）：留着的话，agent 在用户的项目里运行 Electron 程序（包括 code 命令）时，
// 那个程序会被当成 Node 运行。VS Code 打开自己的终端前也这样清一遍。

/** 留下的：PORTABLE 是用户的安装方式；IPC_HOOK_CLI 让远程窗口里的 code 命令能用 */
const KEEP = new Set(['VSCODE_PORTABLE', 'VSCODE_IPC_HOOK_CLI']);
const DROP = new Set(['CHROME_CRASHPAD_PIPE_NAME', 'APPLICATION_INSIGHTS_NO_DIAGNOSTIC_CHANNEL', 'APPLICATION_INSIGHTS_NO_STATSBEAT']);

/** 直接改传进来的 env（process.env） */
export function cleanHostEnv(env: NodeJS.ProcessEnv): void {
  for (const k of Object.keys(env)) {
    // Windows 上变量名不分大小写
    const u = k.toUpperCase();
    if (DROP.has(u) || u.startsWith('ELECTRON_') || (u.startsWith('VSCODE_') && !KEEP.has(u))) delete env[k];
  }
}
