// 终端（xterm）自带的样式放最前面：我们的样式（terminal.css、styles.css）都排在它后面
import '@xterm/xterm/css/xterm.css';
import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';
import './styles.css';

createRoot(document.getElementById('root')!).render(<App />);
