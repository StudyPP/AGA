// 服务端所在的系统（AppState.platform）：原生 Linux 上不显示只有 Windows / Mac 才有的操作。
// 没有 state 的组件（消息、预览）用 hostPlatform()；App 拿到状态后同步过来。
import type { AppState } from '../../shared/types.ts';
import { posixHost } from '../../shared/agents.ts';

export { posixHost };

type HostPlatform = AppState['platform'];

let host: HostPlatform | undefined;
/** App 收到状态时调用（平台在一次运行里不会变） */
export const setHostPlatform = (p: HostPlatform | undefined) => { host = p; };
export const hostPlatform = () => host;
/** 服务端跑在原生 Linux / 其他 Unix 上 */
export const onPosixHost = () => posixHost(host);
