// 原生 Linux 上的文案（第五阶段）：没有桌面软件时的安装说明、没有 git、LibreOffice 预览、打不开链接、没有沙箱时面板只开本机网页。
// 键名沿用各自页面的前缀，只在原生 Linux 上选用；i18n.ts 把这里的 zh / en 并进总字典。
// en 用 Record<keyof typeof zh, string>，漏了哪条英文 tsc 会报错

export const zh = {
  'settings.notFoundCli': '没有找到。请安装它的命令行工具，确认它在 PATH 里，再点“重新检测”。',
  'msg.err.missingCli': '没有找到这个 agent 的命令行工具。请先安装，确认它在 PATH 里，再到设置里点“重新检测”。',
  'settings.git.missingLinux': '没有找到 git：看不到变更，也无法自动审查。可以用系统的包管理器安装，如 sudo apt install git。',
  'err.no-libreoffice': '需要 LibreOffice 才能预览这个文件。',
  'office.noLibreOffice': '需要 LibreOffice 才能预览这个文件。',
  'err.open-failed': '没能打开。请确认系统装了 xdg-open（xdg-utils）。',
  'browser.outside': '这个网页在系统浏览器里打开',
  'browser.outsideHint': 'AGA 这次是在没有 Chromium 沙箱的情况下启动的（系统限制了用户命名空间），面板里只打开本机网页（如 localhost 开发服务器），外部网页交给系统浏览器。',
};

export const en: Record<keyof typeof zh, string> = {
  'settings.notFoundCli': 'Not found. Install its command-line tool and make sure it is on PATH, then click “Detect again”.',
  'msg.err.missingCli': 'This agent’s command-line tool was not found. Install it and make sure it is on PATH, then click “Detect again” in Settings.',
  'settings.git.missingLinux': 'git not found: changes and automatic review are unavailable. Install git with your package manager, e.g. sudo apt install git.',
  'err.no-libreoffice': 'Previewing this file type needs LibreOffice.',
  'office.noLibreOffice': 'Previewing this file type needs LibreOffice.',
  'err.open-failed': 'Couldn’t open it. Make sure xdg-open (xdg-utils) is installed.',
  'browser.outside': 'This page opens in your system browser',
  'browser.outsideHint': 'AGA is running without the Chromium sandbox (the system restricts user namespaces), so the panel only opens local pages such as a localhost dev server. Other pages open in your system browser.',
};
