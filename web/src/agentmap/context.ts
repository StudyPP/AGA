// 打开某条消息的 agent 地图：TaskView 提供，消息上的小标签、流程图的步骤用它。
// 单独一个文件：Messages.tsx 要用它，AgentMap.tsx 又要用 Messages.tsx 里的东西，放一起会互相引用
import { createContext } from 'react';

/** 打开地图：哪条消息；node 给了时钻到它的上级那一层并选中它（操作记录里点了启动它的那一行） */
export type OpenAgentMap = (messageId: string, node?: string) => void;

/** 对话外面渲染的消息（没有 TaskView）拿到的是 null：不显示入口 */
export const AgentMapContext = createContext<OpenAgentMap | null>(null);
