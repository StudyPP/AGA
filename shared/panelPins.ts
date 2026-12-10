// 新标签页里“已固定”的文件和网页：服务器和界面共用的检查（settings.json 可能被手改过，读的时候也过一遍）。
import { PANEL_PIN_TITLE_MAX, PANEL_PIN_URL_MAX, SETTING_PATH_MAX, type PanelPin, type Settings } from './types.ts';

const CTRL_RE = /[\u0000-\u001f\u007f]/;

/** 网址的标准写法（不认识的原样返回） */
const canon = (url: string) => {
  try { return new URL(url).href; } catch { return url; }
};

/** 一个固定项的 id：文件 f:<路径>，网页 u:<标准写法的网址>（同一个网页的不同写法 id 一样） */
export const pinId = (p: PanelPin) => (p.kind === 'file' ? `f:${p.path}` : `u:${canon(p.url)}`);

/** 是不是同一个固定项 */
export const samePin = (a: PanelPin, b: PanelPin) => pinId(a) === pinId(b);

/** 检查一个固定项：不合法时返回 null。网址里的 user:pass@ 去掉（不写进 settings.json），查询参数保留 */
export function cleanPin(x: unknown): PanelPin | null {
  if (!x || typeof x !== 'object' || Array.isArray(x)) return null;
  const o = x as Record<string, unknown>;
  if (o.kind === 'file') {
    const path = o.path;
    if (typeof path !== 'string' || !path || path.length > SETTING_PATH_MAX || CTRL_RE.test(path)) return null;
    // 只收相对工作文件夹的路径：不能是绝对路径，也不能有 ..
    if (/^[/\\]/.test(path) || /^[A-Za-z]:/.test(path) || path.split(/[/\\]/).includes('..')) return null;
    return { kind: 'file', path };
  }
  if (o.kind === 'url') {
    if (typeof o.url !== 'string' || o.url.length > PANEL_PIN_URL_MAX) return null;
    let u: URL;
    try { u = new URL(o.url); } catch { return null; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    u.username = '';
    u.password = '';
    const url = u.href;
    if (url.length > PANEL_PIN_URL_MAX) return null;
    const title = typeof o.title === 'string' ? o.title.trim().slice(0, PANEL_PIN_TITLE_MAX).trim() : '';
    return title ? { kind: 'url', url, title } : { kind: 'url', url };
  }
  return null;
}

/** 某个项目固定的文件和网页（检查过、去掉重复的） */
export function pinsOf(settings: Pick<Settings, 'panelPins'> | null | undefined, project: string): PanelPin[] {
  const all = settings?.panelPins;
  if (!all || typeof all !== 'object' || !Object.prototype.hasOwnProperty.call(all, project)) return [];
  const list = all[project];
  if (!Array.isArray(list)) return [];
  const seen = new Set<string>();
  const out: PanelPin[] = [];
  for (const x of list) {
    const p = cleanPin(x);
    if (!p || seen.has(pinId(p))) continue;
    seen.add(pinId(p));
    out.push(p);
  }
  return out;
}
