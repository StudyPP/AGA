// 终端（xterm）自带的样式放最前面：我们的样式（terminal.css、styles.css）都排在它后面
import '@xterm/xterm/css/xterm.css';
import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';
import './styles.css';
// Git 视图（源代码管理）的样式：排在 styles.css 后面，可以覆盖通用的差异样式
import './git.css';
// 主题（见 themes.ts）：排在最后，只在根元素带 data-style 时生效
import '@fontsource-variable/fraunces/full.css';
import './themes/riso.css';

createRoot(document.getElementById('root')!).render(<App />);
