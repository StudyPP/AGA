// 把 AGA 的项目同步到三个软件里，让 AGA 的会话出现在对应软件的同名项目下。
// - Codex：app-server 的 project/list、project/create（实验接口）；开会话时带上 projectId。
// - Antigravity：每个项目是 ~/.gemini/config/projects/<id>.json；运行 agy 时用 --project 指定。
// - Claude：桌面应用没有项目列表，按会话的文件夹分组；会话用 claude://resume 导入（见 orchestrator.openDesktop）。
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { winHome, windowsSideCwd } from './platform.ts';

/** 比较 Windows 路径：去掉 \\?\ 前缀、统一斜杠和大小写、去掉结尾的斜杠 */
export function samePath(a: string, b: string): boolean {
  const n = (p: string) => p.replace(/^\\\\\?\\/, '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
  return n(a) === n(b);
}

export const projectName = (folder: string) => folder.split(/[\\/]/).filter(Boolean).pop() ?? folder;

// ---------- Codex ----------

/** 和 Codex app-server 说几句话（打开实验接口） */
export function codexRpc(exe: string, calls: { method: string; params: object }[]): Promise<any[]> {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, ['app-server'], { cwd: windowsSideCwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const pending = new Map<number, (m: any) => void>();
    let next = 1;
    const timer = setTimeout(() => { child.kill(); reject(new Error('timeout')); }, 30000);
    const req = (method: string, params: object) => new Promise<any>((res) => {
      const id = next++;
      pending.set(id, res);
      child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
    });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.stdin.on('error', () => {});
    createInterface({ input: child.stdout }).on('line', (line) => {
      let m: any;
      try { m = JSON.parse(line); } catch { return; }
      if (m.id != null && !m.method) { pending.get(m.id)?.(m); pending.delete(m.id); }
      else if (m.id != null && m.method) child.stdin.write(`${JSON.stringify({ id: m.id, error: { code: -32601, message: 'unsupported' } })}\n`);
    });
    (async () => {
      const init = await req('initialize', { clientInfo: { name: 'aga', title: 'AGA', version: '0.4.0' }, capabilities: { experimentalApi: true } });
      if (init.error) throw new Error(init.error.message ?? 'initialize failed');
      child.stdin.write(`${JSON.stringify({ method: 'initialized' })}\n`);
      const out: any[] = [];
      for (const c of calls) {
        const r = await req(c.method, c.params);
        if (r.error) throw new Error(r.error.message ?? `${c.method} failed`);
        out.push(r.result);
      }
      return out;
    })().then((r) => { clearTimeout(timer); child.kill(); resolve(r); }, (e) => { clearTimeout(timer); child.kill(); reject(e); });
  });
}

/** 找到根目录是这个文件夹的 Codex 项目；没有就新建。返回项目 id */
export async function ensureCodexProject(exe: string, folder: string): Promise<string> {
  const [list] = await codexRpc(exe, [{ method: 'project/list', params: {} }]);
  const hit = (list?.data ?? []).find((p: any) => (p.roots ?? []).some((r: any) => samePath(String(r.path ?? ''), folder)));
  if (hit?.id) return hit.id;
  const [created] = await codexRpc(exe, [{
    method: 'project/create',
    // 同一个文件夹重复创建时返回同一个项目
    params: { name: projectName(folder), roots: [{ path: folder }], idempotencyKey: `aga:${folder.toLowerCase()}` },
  }]);
  if (!created?.project?.id) throw new Error('codex-project-failed');
  return created.project.id;
}

// ---------- Antigravity ----------

/** C:\Users\me\app → file:///c%3A/Users/me/app（Antigravity 项目文件里的写法） */
export function folderUri(folder: string): string {
  const m = /^([A-Za-z]):[\\/]?(.*)$/.exec(folder);
  if (!m) return `file://${folder.split('/').map(encodeURIComponent).join('/')}`;
  const rest = m[2].split(/[\\/]+/).filter(Boolean).map(encodeURIComponent).join('/');
  return `file:///${m[1].toLowerCase()}%3A/${rest}`;
}

const agyProjectsDir = () => (winHome ? join(winHome, '.gemini/config/projects') : null);

/** 找到包含这个文件夹的 Antigravity 项目；没有就按它的格式新建一个项目文件。返回项目 id */
export function ensureAgyProject(folder: string, dir = agyProjectsDir()): string {
  if (!dir) throw new Error('missing');
  const want = folderUri(folder).toLowerCase();
  if (existsSync(dir)) {
    for (const f of readdirSync(dir)) {
      if (!f.endsWith('.json')) continue;
      try {
        const p = JSON.parse(readFileSync(join(dir, f), 'utf8'));
        const uris: string[] = (p?.projectResources?.resources ?? []).map((r: any) => String(r?.folderUri ?? '').toLowerCase());
        if (p?.id && uris.includes(want)) return p.id;
      } catch { /* 跳过读不了的文件 */ }
    }
  } else mkdirSync(dir, { recursive: true });
  const id = randomUUID();
  const project = {
    id, name: projectName(folder),
    projectResources: { resources: [{ folderUri: folderUri(folder) }] },
    permissionGrants: { v2Migrated: true }, settings: {}, isWorkspaceOnly: false,
  };
  writeFileSync(join(dir, `${id}.json`), `${JSON.stringify(project, null, 2)}\n`);
  return id;
}
