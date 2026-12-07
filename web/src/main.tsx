// 终端（xterm）自带的样式放最前面：我们的样式（terminal.css、styles.css）都排在它后面
import '@xterm/xterm/css/xterm.css';
import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';
import './styles.css';
// Git 视图（源代码管理）的样式：排在 styles.css 后面，可以覆盖通用的差异样式
import './git.css';

createRoot(document.getElementById('root')!).render(<App />);
