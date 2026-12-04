#!/usr/bin/env node
// AGA 最小原型：用同一套接口驱动本机已安装的三个 agent 引擎。
// 不读取、不保存任何登录凭据；每个引擎沿用它自己的登录状态。
//
//   node aga-spike.mjs detect
//   node aga-spike.mjs ask <cc|cx|ag> "<任务>" [--cwd <目录>] [--write]
//   node aga-spike.mjs review <执行者> <审查者> "<任务>" --cwd <git 仓库>

import { spawn, execFileSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { homedir } from 'node:os';
import { join } from 'node:path';

// ---------- 找到 Windows 用户目录（原生 Windows 或 WSL） ----------
function winHome() {
  if (process.platform === 'win32') return homedir();
  const base = '/mnt/c/Users';
  if (!existsSync(base)) return null;
  return readdirSync(base).map((n) => join(base, n))
    .find((p) => existsSync(join(p, '.codex')) || existsSync(join(p, '.gemini'))) ?? null;
}

// 路径里带版本号的目录：取最新的一个
function newest(dir, depth, file) {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return null;
  if (depth === 0) return existsSync(join(dir, file)) ? join(dir, file) : null;
  const subs = readdirSync(dir).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  for (const s of subs) {
    const hit = newest(join(dir, s), depth - 1, file);
    if (hit) return hit;
  }
  return null;
}

// ---------- 三个引擎的适配器 ----------
// 每个适配器：locate() 找可执行文件；args() 生成参数；parse() 把一行 JSON 变成统一事件。
// 统一事件：{ kind: 'session', id } | { kind: 'text', text } | { kind: 'warn', text }
//          | { kind: 'done', ok, text?, usage? }
const HOME = winHome();
const AGENTS = {
  cc: {
    name: 'Claude Code',
    locate: () => HOME && newest(join(HOME, 'AppData/Local/Claude-Data'), 4, 'claude.exe'),
    args: ({ write }) => ['-p', '--output-format', 'stream-json', '--verbose',
      '--permission-mode', write ? 'acceptEdits' : 'plan'],
    promptVia: 'stdin',
    parse(ev) {
      if (ev.type === 'system' && ev.subtype === 'init') return [{ kind: 'session', id: ev.session_id }];
      if (ev.type === 'assistant') {
        return (ev.message?.content ?? []).filter((c) => c.type === 'text')
          .map((c) => ({ kind: 'text', text: c.text }));
      }
      if (ev.type === 'result') return [{ kind: 'done', ok: !ev.is_error, text: ev.result, usage: ev.usage }];
      return [];
    },
  },
  cx: {
    name: 'Codex',
    // 桌面应用自带的完整引擎在 AppData/Local/OpenAI/Codex/bin/<哈希>/ 下，旁边有命令执行组件。
    // .codex/.sandbox-bin 里那份缺少这些组件：能对话，但改不了文件。
    locate: () => HOME && (newest(join(HOME, 'AppData/Local/OpenAI/Codex/bin'), 1, 'codex.exe')
      ?? [join(HOME, '.codex/.sandbox-bin/codex.exe')].find(existsSync)),
    args: ({ write }) => ['exec', '--json', '--skip-git-repo-check',
      '-s', write ? 'workspace-write' : 'read-only', '-'],
    promptVia: 'stdin',
    parse(ev) {
      if (ev.type === 'thread.started') return [{ kind: 'session', id: ev.thread_id }];
      if (ev.type === 'item.completed' && ev.item?.type === 'agent_message') return [{ kind: 'text', text: ev.item.text }];
      if (ev.type === 'item.completed' && ev.item?.type === 'error') return [{ kind: 'warn', text: ev.item.message }];
      if (ev.type === 'turn.completed') return [{ kind: 'done', ok: true, usage: ev.usage }];
      if (ev.type === 'turn.failed' || ev.type === 'error') {
        return [{ kind: 'done', ok: false, text: ev.error?.message ?? ev.message }];
      }
      return [];
    },
  },
  ag: {
    name: 'Antigravity',
    locate: () => HOME && [join(HOME, '.gemini/bin/agy.exe')].find(existsSync),
    // 执行时不传 --mode：用 agy 的默认自动模式，由它自己判断哪些命令可直接放行。
    // 传 accept-edits 时，任何命令都需要授权，而无界面模式无法弹框，会被全部拒绝。
    args: ({ write, prompt }) => ['-p', prompt, '--output-format', 'stream-json',
      ...(write ? [] : ['--mode', 'plan'])],
    promptVia: 'argv',
    parse(ev) {
      if (ev.event === 'init') return [{ kind: 'session', id: ev.conversation_id }];
      const su = ev.step_update;
      if (ev.event === 'step_update' && su?.step_type === 'agent_response' && su.text_delta) {
        return [{ kind: 'text', text: su.text_delta, delta: true }];
      }
      if (ev.event === 'step_update' && su?.step_type === 'tool' && su.state === 'ACTIVE') {
        return [{ kind: 'warn', text: `工具 ${su.tool_name}` }];
      }
      if (ev.event === 'result') {
        // 无界面模式下无法弹出授权框，被拒的操作会让任务“成功”结束但什么都没做——当作失败处理
        const denied = ev.result?.denied_actions ?? [];
        if (denied.length && !ev.result?.response?.trim()) {
          return [{ kind: 'done', ok: false, usage: ev.result?.usage,
            text: `有 ${denied.length} 个操作因无法授权被拒绝：${JSON.stringify(denied).slice(0, 300)}` }];
        }
        return [{ kind: 'done', ok: ev.result?.status === 'SUCCESS', usage: ev.result?.usage,
          text: ev.result?.status === 'SUCCESS' ? undefined : JSON.stringify(ev.result) }];
      }
      return [];
    },
  },
};

// ---------- 运行一次任务 ----------
function run(id, prompt, { cwd, write = false, onEvent = () => {}, timeoutMs = 300000 } = {}) {
  const a = AGENTS[id];
  const exe = a.locate();
  if (!exe) return Promise.resolve({ ok: false, text: `未找到 ${a.name} 的引擎` });
  return new Promise((resolve) => {
    const child = spawn(exe, a.args({ write, prompt }), { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    // 一定要关闭 stdin：否则 agy 在 Windows 上会一直等待
    child.stdin.end(a.promptVia === 'stdin' ? prompt : '');
    let text = '', done = null, session = null, stderr = '';
    const timer = setTimeout(() => { done ??= { ok: false, text: '超时' }; child.kill(); }, timeoutMs);
    child.stderr.on('data', (d) => { stderr += d; });
    createInterface({ input: child.stdout }).on('line', (line) => {
      let ev; try { ev = JSON.parse(line); } catch { return; }
      for (const e of a.parse(ev)) {
        onEvent(e);
        if (e.kind === 'session') session = e.id;
        if (e.kind === 'text') text += e.delta ? e.text : (text ? '\n' : '') + e.text;
        if (e.kind === 'done') done = e;
      }
    });
    child.on('error', (err) => { clearTimeout(timer); resolve({ ok: false, text: String(err) }); });
    child.on('close', (code) => {
      clearTimeout(timer);
      const ok = !!done?.ok;
      resolve({ ok, session, usage: done?.usage,
        text: ok ? text.trim() : (done?.text || text.trim() || stderr.trim() || `退出码 ${code}，没有输出`) });
    });
  });
}

// ---------- 命令行 ----------
const argv = process.argv.slice(2);
const flag = (n) => { const i = argv.indexOf(n); return i < 0 ? null : (argv.splice(i, 2)[1] ?? true); };
const has = (n) => { const i = argv.indexOf(n); if (i < 0) return false; argv.splice(i, 1); return true; };
const cwd = flag('--cwd') || process.cwd();
const write = has('--write');
const skipExec = has('--skip-exec');
const [cmd, ...rest] = argv;
const live = (id) => (e) => {
  if (e.kind === 'text') process.stdout.write(e.delta ? e.text : e.text + '\n');
  if (e.kind === 'warn') console.error(`  [${AGENTS[id].name} 警告] ${e.text.slice(0, 160)}`);
};
const need = (id) => { if (!AGENTS[id]) { console.error(`未知 agent：${id}（可用 cc / cx / ag）`); process.exit(2); } };

if (cmd === 'detect') {
  for (const [id, a] of Object.entries(AGENTS)) console.log(`${id}  ${a.name.padEnd(12)} ${a.locate() ?? '未找到'}`);
} else if (cmd === 'ask') {
  const [id, prompt] = rest; need(id);
  console.log(`── ${AGENTS[id].name}${write ? '（可写）' : '（只读）'}`);
  const r = await run(id, prompt, { cwd, write, onEvent: live(id) });
  console.log(`\n── ${r.ok ? '完成' : '失败：' + r.text}  会话 ${r.session ?? '-'}`);
  process.exit(r.ok ? 0 : 1);
} else if (cmd === 'review') {
  const [exec, reviewer, task] = rest; need(exec); need(reviewer);
  // --skip-exec：工作区里已有改动时，只跑审查这一步
  if (!skipExec) {
    console.log(`══ 执行：${AGENTS[exec].name}`);
    const r1 = await run(exec, task, { cwd, write: true, onEvent: live(exec) });
    if (!r1.ok) { console.error(`\n执行失败：${r1.text}`); process.exit(1); }
  }
  const diff = execFileSync('git', ['diff'], { cwd, encoding: 'utf8' });
  if (!diff.trim()) { console.error('\n执行者没有改动任何文件，跳过审查。'); process.exit(1); }
  console.log(`\n══ 变更（git diff，${diff.split('\n').length} 行）已交给 ${AGENTS[reviewer].name} 审查`);
  const reviewPrompt = [
    '你是代码审查者。不要修改任何文件，不要运行任何命令或工具，只根据下面的 diff 提意见。',
    `原始任务：${task}`,
    '另一个 agent 做出了下面的改动。请指出真正的问题（正确性、遗漏的边界情况），每条一行，标明文件和行号；没有问题就回答“通过”。',
    '```diff', diff.trim(), '```',
  ].join('\n');
  const r2 = await run(reviewer, reviewPrompt, { cwd, write: false, onEvent: live(reviewer) });
  console.log(`\n══ ${r2.ok ? '审查完成' : '审查失败：' + r2.text}`);
  process.exit(r2.ok ? 0 : 1);
} else {
  console.log('用法：detect | ask <cc|cx|ag> "<任务>" [--cwd 目录] [--write] | review <执行者> <审查者> "<任务>" --cwd <git 仓库>');
}
