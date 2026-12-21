// agent 的操作记录（ToolStep）→ 界面上好读的一行：做了什么（运行 / 读取 / 编辑……）+ 对象（命令、文件、搜索词）。
// 引擎给的 detail 是原样截断的字符串：Codex 的命令常带一层 powershell.exe -Command '…' / bash -lc "…" 外壳，
// Windows 路径里的反斜杠有时是转义过的双反斜杠。这里剥掉外壳、还原反斜杠，按种类起个短名字，纯噪音（待办列表等）去掉。
import type { ToolStep } from './types.ts';

export type StepKind = 'run' | 'read' | 'edit' | 'write' | 'search' | 'list' | 'fetch' | 'web' | 'agent' | 'tool';

export interface StepView {
  kind: StepKind;
  /** 一行显示的对象：命令、相对路径、搜索词…… */
  target: string;
  /** 完整内容（悬停 / 展开这一行时看） */
  full: string;
  /** 连续重复了几次（同一种操作、同一个对象） */
  n: number;
  /** agent 写的这一步在做什么（有时比命令好懂）：有就显示它，命令放到展开里 */
  desc?: string;
  /** 这次调用启动的 agent 地图节点（子 agent、工作流、后台命令）：点这一行在地图里打开它 */
  node?: string;
}

/** 不值得显示的操作 */
const NOISE = /^(todowrite|todoread|toolsearch|exitplanmode|enterplanmode|bashoutput|killshell|killbash|task(create|update|list|get|output|stop)|update_plan|todo_list|command_status|task_boundary|notify_user)$/;

/** Claude Code 的工具名 */
const CLAUDE: Record<string, StepKind> = {
  bash: 'run', read: 'read', write: 'write', edit: 'edit', multiedit: 'edit', notebookedit: 'edit', notebookread: 'read',
  glob: 'search', grep: 'search', ls: 'list', webfetch: 'fetch', websearch: 'web', task: 'agent', agent: 'agent',
  // Codex
  shell: 'run', mcp_tool_call: 'tool', mcptoolcall: 'tool', web_search: 'web',
};

/** 按名字猜种类（Antigravity 的 run_command、view_file、grep_search……以及其他命令行 agent） */
function kindOf(name: string): StepKind | null {
  const n = name.toLowerCase();
  if (n.startsWith('mcp__')) return 'tool';
  if (NOISE.test(n)) return null;
  if (CLAUDE[n]) return CLAUDE[n];
  if (/command|shell|bash|terminal|exec/.test(n)) return 'run';
  if (/web.?search|search.?web/.test(n)) return 'web';
  if (/url|fetch|http|browse/.test(n)) return 'fetch';
  if (/grep|search|find|glob/.test(n)) return 'search';
  if (/list|^ls$|_dir$/.test(n)) return 'list';
  if (/replace|edit|patch|apply/.test(n)) return 'edit';
  if (/write|create_file|new_file/.test(n)) return 'write';
  if (/view|read|open|cat/.test(n)) return 'read';
  return 'tool';
}

// ---------- 命令 ----------

/** Windows 路径里转义成双反斜杠的还原成一个（只在看起来像 Windows 路径时做，免得动到正则里的 \\） */
export function unescapeSlashes(s: string): string {
  return /[A-Za-z]:\\\\|\\\\[\w.$-]+\\\\/.test(s) ? s.replace(/\\\\/g, '\\') : s;
}

/** 剥掉一层引号：'…' 或 "…"；截断过的（结尾是 …）没有收尾的引号 */
function unquote(s: string): string {
  const t = s.trim();
  const q = t[0];
  if (q !== '"' && q !== "'") return t;
  let body = t.slice(1);
  const cut = body.endsWith('…');
  if (cut) body = body.slice(0, -1);
  if (body.endsWith(q)) body = body.slice(0, -1);
  // PowerShell 单引号里 '' 是一个 '；bash 里 '\'' 是一个 '；双引号里 \" 是 "
  body = q === "'" ? body.replace(/'\\''/g, "'").replace(/''/g, "'") : body.replace(/\\"/g, '"');
  return cut ? `${body}…` : body;
}

const EXE = String.raw`(?:"[^"]*?|'[^']*?|[^\s"']*?)`;
const SHELLS: RegExp[] = [
  // powershell.exe / pwsh [-NoProfile -NonInteractive -ExecutionPolicy Bypass …] -Command '…'
  new RegExp(String.raw`^${EXE}(?:powershell|pwsh)(?:\.exe)?["']?\s+(?:-(?!c(?:ommand)?\b)\w+(?:\s+(?!-)[^\s'"]+)?\s+)*-(?:c|command)\s+([\s\S]*)$`, 'i'),
  // cmd.exe /d /s /c "…"
  new RegExp(String.raw`^${EXE}cmd(?:\.exe)?["']?\s+(?:\/[a-bd-z]\s+)*\/c\s+([\s\S]*)$`, 'i'),
  // bash / sh / zsh -lc "…"
  new RegExp(String.raw`^${EXE}(?:bash|sh|zsh|dash)(?:\.exe)?["']?\s+(?:-\w*c|--login\s+-c|-l\s+-c)\s+([\s\S]*)$`, 'i'),
];

/** 剥掉命令外面的 shell 外壳，返回里面真正的命令 */
export function unwrapShell(cmd: string): string {
  let s = unescapeSlashes(cmd.trim());
  // JSON 数组形式：["bash","-lc","ls -la"]
  if (/^\[\s*"/.test(s)) {
    try {
      const arr = JSON.parse(s);
      if (Array.isArray(arr)) s = arr.map((x) => (/\s/.test(String(x)) ? `'${String(x).replace(/'/g, `'\\''`)}'` : String(x))).join(' ');
    } catch {
      // 截断了：按引号取出各段
      const parts = [...s.matchAll(/"((?:[^"\\]|\\.)*)("|…|$)/g)].map((m) => m[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\'));
      // 最后一段会把截断的 … 也带进来：去掉，下面统一加一个
      if (parts.length) parts[parts.length - 1] = parts[parts.length - 1].replace(/…$/, '');
      if (parts.length) s = parts.map((x, i) => (i === parts.length - 1 || !/\s/.test(x) ? x : `'${x}'`)).join(' ') + (s.endsWith('…') ? '…' : '');
    }
  }
  for (let k = 0; k < 3; k++) {
    const m = SHELLS.map((re) => re.exec(s)).find(Boolean);
    if (!m) break;
    s = unquote(m[1]);
  }
  return s.trim();
}

/** 按空白分词，认引号 */
function words(s: string): string[] {
  const out: string[] = [];
  const re = /"((?:[^"\\]|\\.)*)"?|'([^']*)'?|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

const READS = /^(cat|type|get-content|gc|head|tail|less|more|nl|bat|sed|awk)$/;
const SEARCHES = /^(rg|grep|egrep|fgrep|select-string|sls|findstr|ag|ack)$/;
const LISTS = /^(ls|dir|get-childitem|gci|tree|find|fd)$/;

/** 看起来像个文件路径 */
const pathy = (w: string) => /[./\\]/.test(w) && !/^\d+(,\d+)?p?$/.test(w) && !/^['"]?\d/.test(w);

/** 一条命令按做的事分类：单条的读文件 / 搜索 / 列目录给出更具体的名字，其余算“运行” */
function classifyCommand(cmd: string): { kind: StepKind; target: string } {
  const lines = cmd.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const one = lines.join('; ');
  // 多条语句：就是运行
  if (lines.length !== 1 || /;|&&|\|\|/.test(lines[0].replace(/(["'])(?:(?!\1).)*\1/g, ''))) return { kind: 'run', target: one };
  const first = lines[0].split(/\s\|\s?/)[0];
  const w = words(first);
  const prog = (w[0] ?? '').replace(/^.*[\\/]/, '').replace(/\.exe$/i, '').toLowerCase();
  const args = w.slice(1);
  // cmd 的开关（dir /b /s）也不算参数
  const positional = args.filter((a, i) => !a.startsWith('-') && !/^\/[a-z?]{1,2}(:\S*)?$/i.test(a) && !(i > 0 && /^-(n|c|e|f|path|literalpath|totalcount|tail|first|last|head|encoding|filter|depth)$/i.test(args[i - 1])));
  if (prog === 'rg' && args.includes('--files')) return { kind: 'list', target: positional[0] ?? '.' };
  // 写文件的：输出重定向（cat a > b）、就地修改（sed -i、perl -i）。算“运行”，不当成读
  if (/(^|[^2&])>{1,2}/.test(lines[0].replace(/(["'])(?:(?!\1).)*\1/g, ''))) return { kind: 'run', target: one };
  if ((prog === 'sed' || prog === 'perl') && args.some((a) => /^(--in-place|-[A-Za-hj-z]*i)/.test(a))) return { kind: 'run', target: one };
  // 带了 -Path / -LiteralPath 的参数值
  const named = args.findIndex((a) => /^-(literal)?path$/i.test(a));
  const namedPath = named >= 0 ? args[named + 1] : undefined;
  if (READS.test(prog)) {
    const file = [...positional].reverse().find(pathy) ?? positional.at(-1);
    const target = namedPath ?? file;
    if (target && (prog !== 'sed' && prog !== 'awk' || pathy(target))) return { kind: 'read', target };
  }
  if (SEARCHES.test(prog) || (prog === 'git' && args[0] === 'grep')) return { kind: 'search', target: lines[0] };
  if (LISTS.test(prog)) {
    if (prog === 'find' && args.some((a) => /^-(exec|delete)/.test(a))) return { kind: 'run', target: one };
    return { kind: 'list', target: namedPath ?? positional.find(pathy) ?? positional[0] ?? '.' };
  }
  return { kind: 'run', target: one };
}

// ---------- 路径 ----------

const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '');

/** 项目里的绝对路径显示成相对路径 */
function relative(p: string, roots: string[]): string {
  const x = norm(p);
  for (const r of roots) {
    const root = norm(r);
    if (!root) continue;
    if (x.toLowerCase() === root.toLowerCase()) return '.';
    if (x.toLowerCase().startsWith(`${root.toLowerCase()}/`)) return p.slice(root.length + 1);
  }
  return p;
}

/** Claude 给不出常见字段时 detail 是截断的 JSON：取出最有用的那个值 */
function fromJson(s: string): string {
  if (!s.startsWith('{')) return s;
  const m = /"(?:query|url|file_path|path|pattern|prompt|description|skill|command|name)"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(s);
  return m ? m[1].replace(/\\"/g, '"').replace(/\\n/g, ' ').replace(/\\\\/g, '\\') : s;
}

// ---------- 对外 ----------

/** 一步操作 → 显示用的一行；纯噪音返回 null */
export function describeStep(s: ToolStep, roots: string[] = []): Omit<StepView, 'n'> | null {
  const v = describeBare(s, roots);
  return v && s.desc ? { ...v, desc: s.desc } : v;
}

function describeBare(s: ToolStep, roots: string[]): Omit<StepView, 'n'> | null {
  const kind = kindOf(s.name || 'tool');
  if (!kind) return null;
  const raw = unescapeSlashes(fromJson(String(s.detail ?? '').trim()));
  if (kind === 'run') {
    const inner = unwrapShell(raw);
    if (!inner) return null;
    const c = classifyCommand(inner);
    const target = c.kind === 'read' || c.kind === 'list' ? relative(c.target, roots) : c.target;
    return { kind: c.kind, target, full: inner };
  }
  if (kind === 'tool') {
    // MCP：mcp__server__tool → server · tool；Codex 的 mcp_tool_call 的 detail 就是工具名
    const mcp = /^mcp__(.+?)__(.+)$/.exec(s.name);
    const target = mcp ? `${mcp[1]} · ${mcp[2]}` : /^mcp_?tool_?call$/i.test(s.name) ? raw : s.name;
    return { kind, target: target || s.name, full: raw && raw !== target ? `${target}\n${raw}` : target };
  }
  if (kind === 'read' || kind === 'edit' || kind === 'write' || kind === 'list') {
    // Codex 的编辑是逗号分隔的几个文件
    const target = raw.split(/,\s+/).map((p) => relative(p, roots)).join(', ');
    return { kind, target: target || '.', full: raw };
  }
  if (!raw) return null;
  return { kind, target: raw, full: raw };
}

/** 整个操作列表：去掉噪音，连续相同的合成一行（记次数） */
export function describeSteps(list: ToolStep[], roots: string[] = []): StepView[] {
  const out: StepView[] = [];
  for (const s of list) {
    const v = describeStep(s, roots);
    if (!v) continue;
    const prev = out.at(-1);
    // 启动了节点的各是各的（各自打开地图里的那一个），不合并
    if (prev && !prev.node && !s.node && prev.kind === v.kind && prev.target === v.target && prev.desc === v.desc) prev.n++;
    else out.push({ ...v, n: 1, ...(s.node ? { node: s.node } : {}) });
  }
  return out;
}
