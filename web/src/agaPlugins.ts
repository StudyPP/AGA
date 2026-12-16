// AGA 自带的可选插件（插件页 “AGA” 一栏里的开关）和预览里的“编辑器”注册表。
// 这个文件在主包里，很小：插件本身的代码只通过下面的 import() 引用，Vite 会拆成单独的 chunk，用户第一次点 ✎ 时才下载。
import { lazy, useEffect, useState, type ComponentType, type LazyExoticComponent } from 'react';
import type { AgaPluginId, FilePreview, Settings, Task } from '../../shared/types.ts';
import { api } from './api.ts';
import { dropExternalDrafts, externalUnsavedCount } from './pluginDrafts.ts';
import { ask } from './embed.ts';

export interface AgaPluginInfo {
  id: AgaPluginId;
  icon: string;
  /** i18n 键 */
  name: string;
  desc: string;
  /** 没设置时开不开（服务端用同一个默认值：现在都是关） */
  defaultOn: boolean;
}

export const AGA_PLUGINS: AgaPluginInfo[] = [
  // 默认关：会写用户的文档，想用的人自己打开；关着时界面不变、代码不下载
  { id: 'officeEdit', icon: 'edit', name: 'oe.plugin.name', desc: 'oe.plugin.desc', defaultOn: false },
];

export const pluginOn = (s: Pick<Settings, 'plugins'> | undefined, id: AgaPluginId): boolean =>
  s?.plugins?.[id] ?? AGA_PLUGINS.find((p) => p.id === id)?.defaultOn ?? false;

// ---------- 当前的开关（App 收到设置时更新；预览等地方用 usePluginOn 读，不用一层层传） ----------

let current: Settings['plugins'] = undefined;
const EVENT = 'aga-plugins';
export function setPluginSettings(p: Settings['plugins']) {
  if (JSON.stringify(p ?? null) === JSON.stringify(current ?? null)) return;
  current = p;
  window.dispatchEvent(new Event(EVENT));
}
/** 当前的开关；变了时重画 */
function usePluginSettings(): Pick<Settings, 'plugins'> {
  const [, redraw] = useState(0);
  useEffect(() => {
    const on = () => redraw((n) => n + 1);
    window.addEventListener(EVENT, on);
    return () => window.removeEventListener(EVENT, on);
  }, []);
  return { plugins: current };
}
export const usePluginOn = (id: AgaPluginId): boolean => pluginOn(usePluginSettings(), id);

/**
 * 开关插件（插件页和设置页共用）。关的时候如果编辑器插件里还有没保存的修改，先问一句（confirmText），确定后丢掉；
 * 返回 false = 用户取消了
 */
export async function setAgaPlugin(id: AgaPluginId, on: boolean, confirmText: string): Promise<boolean> {
  if (!on && externalUnsavedCount() > 0) {
    if (!(await ask(confirmText))) return false;
    dropExternalDrafts();
  }
  await api.settings({ plugins: { [id]: on } });
  return true;
}

// ---------- 预览里的编辑器 ----------

/** 编辑器插件拿到的东西 */
export interface FileEditorProps {
  task: Task;
  path: string;
  file: FilePreview;
  /** 保存（或撤销）成功：新的修改时间和大小（FileView 用来刷新预览） */
  onSaved: (r: { mtime: number; size: number }) => void;
  /** 退出编辑（回到预览） */
  onExit: () => void;
}

export interface FileEditorPlugin {
  plugin: AgaPluginId;
  exts: string[];
  /** 这些扩展名显示一个禁用的 ✎，悬停说明为什么不能改（i18n 键） */
  readOnlyExts?: Record<string, string>;
  Editor: LazyExoticComponent<ComponentType<FileEditorProps>>;
}

export const FILE_EDITORS: FileEditorPlugin[] = [{
  plugin: 'officeEdit',
  exts: ['docx', 'pptx', 'xlsx', 'xlsm'],
  readOnlyExts: { doc: 'oe.legacy', ppt: 'oe.legacy', xls: 'oe.legacy', rtf: 'oe.legacy', odt: 'oe.odf', odp: 'oe.odf', ods: 'oe.odf' },
  // 单独的 chunk：只有用户第一次点 ✎ 时才下载
  Editor: lazy(() => import('./plugins/office/OfficeEditor.tsx')),
}];

const extOf = (p: string) => (/\.([^./]+)$/.exec(p)?.[1] ?? '').toLowerCase();

/** 这个文件由哪个编辑器插件接管（插件关着时 null）；readOnly 是不能改的原因（i18n 键） */
export function editorFor(path: string, s: Pick<Settings, 'plugins'> | undefined): { plugin: FileEditorPlugin; readOnly?: string } | null {
  const e = extOf(path);
  for (const p of FILE_EDITORS) {
    if (!pluginOn(s, p.plugin)) continue;
    if (p.exts.includes(e)) return { plugin: p };
    const ro = p.readOnlyExts?.[e];
    if (ro) return { plugin: p, readOnly: ro };
  }
  return null;
}

/** FileView 用：按当前的开关找编辑器 */
export const useEditorFor = (path: string) => editorFor(path, usePluginSettings());
