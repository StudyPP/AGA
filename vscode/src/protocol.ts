// 插件进程和它启动的 AGA 服务进程之间的消息、环境变量。两边共用。

/** 界面文件所在的文件夹（插件包里的 web/） */
export const ENV_WEB_DIR = 'AGA_VSCODE_WEB';
/** 上次用的端口：尽量还用它（界面的 localStorage 按网址分开存，端口变了就清空） */
export const ENV_PREFER_PORT = 'AGA_VSCODE_PORT';

/**
 * 服务没启动的原因：
 * - data-change-pending：桌面版里改了数据位置，还没搬完（要打开桌面版让它搬）
 * - data-missing：找不到数据文件夹
 * - in-use：别的 AGA（桌面版、npm start）正在用这个数据文件夹
 * - failed：其他错误
 */
export type StartError = 'data-change-pending' | 'data-missing' | 'in-use' | 'failed';

export type ServerMessage =
  | { type: 'ready'; url: string; dataDir: string }
  | { type: 'error'; code: StartError; detail: string };
