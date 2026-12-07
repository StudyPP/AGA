// 设置搜索的文案。键名都以 'ssearch.' 开头；i18n.ts 把这里的 zh / en 并进总字典。
// en 用 Record<keyof typeof zh, string>，漏了哪条英文 tsc 会报错

export const zh = {
  'ssearch.placeholder': '搜索设置',
  'ssearch.clear': '清空搜索',
  'ssearch.results': '搜索结果',
  'ssearch.count': '{n} 项设置',
  'ssearch.none': '没有和“{q}”匹配的设置',
  'ssearch.noneHint': '换个说法试试，中文和英文都能搜。',
  'ssearch.keys': '↑↓ 选择，Enter 打开，Esc 清空',
  // 全局搜索对话框
  'ssearch.tab': '设置',
  'ssearch.dialogPlaceholder': '搜索任务、项目、流程和设置',
};

export const en: Record<keyof typeof zh, string> = {
  'ssearch.placeholder': 'Search settings',
  'ssearch.clear': 'Clear search',
  'ssearch.results': 'Search results',
  'ssearch.count': '{n} setting(s)',
  'ssearch.none': 'No settings match “{q}”',
  'ssearch.noneHint': 'Try other words. Chinese and English both work.',
  'ssearch.keys': '↑↓ to select, Enter to open, Esc to clear',
  'ssearch.tab': 'Settings',
  'ssearch.dialogPlaceholder': 'Search tasks, projects, flows and settings',
};
