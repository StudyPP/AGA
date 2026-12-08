// 打开某条消息的 agent 地图：TaskView 提供，消息上的小标签、流程图的步骤用它。
// 单独一个文件：Messages.tsx 要用它，AgentMap.tsx 又要用 Messages.tsx 里的东西，放一起会互相引用
import { createContext } from 'react';

/** 对话外面渲染的消息（没有 TaskView）拿到的是 null：不显示入口 */
export const AgentMapContext = createContext<((messageId: string) => void) | null>(null);
