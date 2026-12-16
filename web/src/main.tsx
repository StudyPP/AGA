// 终端（xterm）自带的样式放最前面：我们的样式（terminal.css、styles.css）都排在它后面
import '@xterm/xterm/css/xterm.css';
import { createRoot } from 'react-dom/client';
// 最先加载：嵌在 VS Code 里时，它在第一次画出来之前给 <html> 标上嵌入方式
import './embed.ts';
import { App } from './App.tsx';
import './styles.css';
// Git 视图（源代码管理）的样式：排在 styles.css 后面，可以覆盖通用的差异样式
import './git.css';
// 主题（见 themes.ts）：排在最后，只在根元素带 data-style 时生效
import '@fontsource-variable/fraunces/full.css';
import './themes/riso.css';
// 嵌在 VS Code 里的样子：排在最后，只在 <html> 带 data-embed 时生效
import './embed.css';
// 跟随 VS Code 的外观（<html> 带 data-host-colors="on" 时）：排在 embed.css 后面
import './embed-native.css';

createRoot(document.getElementById('root')!).render(<App />);
