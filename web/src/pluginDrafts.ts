// 编辑器插件（例如 Office 编辑）自己存草稿；有没保存的修改时在这里登记，标签页圆点、关闭前提醒（Editor.tsx 的 hasUnsaved）
// 和关插件前的提醒（agaPlugins.ts）都认。这个文件不依赖界面组件。
const key = (taskId: string, path: string) => `${taskId}|${path}`;

/** 有没保存修改的文件：“任务|路径” */
export const external = new Set<string>();

export function setExternalUnsaved(taskId: string, path: string, dirty: boolean) {
  const k = key(taskId, path);
  if (dirty === external.has(k)) return;
  if (dirty) external.add(k); else external.delete(k);
  window.dispatchEvent(new Event('aga-draft'));
}
/** 放弃草稿时通知插件（detail 是“任务|路径”） */
export const DROP_DRAFT_EVENT = 'aga-drop-draft';
/** 编辑器插件里有几个文件有没保存的修改（关插件前提醒） */
export const externalUnsavedCount = () => external.size;
/** 丢掉编辑器插件的所有草稿（插件被关掉时） */
export function dropExternalDrafts() {
  for (const k of [...external]) { external.delete(k); window.dispatchEvent(new CustomEvent(DROP_DRAFT_EVENT, { detail: k })); }
  window.dispatchEvent(new Event('aga-draft'));
}
