// 项目文件列表跳过哪些：服务器列文件时用，界面用它判断一个路径会不会出现在列表里。
/** 依赖、构建、缓存目录（同名的文件也跳过）；另外以 . 开头的都跳过（.github 除外） */
export const SKIP = new Set(['.git', 'node_modules', 'dist', 'build', 'out', '.next', '.venv', 'venv', '__pycache__', '.cache', 'target', 'release']);
/** 最多往下读几层文件夹 */
export const LIST_DEPTH = 12;

/** 这个相对路径会不会出现在项目文件列表里（隐藏文件、依赖和构建目录、太深的都不会） */
export function listable(path: string): boolean {
  const parts = path.split('/');
  return parts.length <= LIST_DEPTH + 1 && parts.every((n) => !SKIP.has(n) && (!n.startsWith('.') || n === '.github'));
}
