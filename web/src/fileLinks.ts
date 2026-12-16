// 回复里提到的文件路径 → 项目里的相对路径（点了在右侧打开）。
// 先在已知的文件列表里找（同步）；找不到的相对路径攒成一批去服务端查（文件列表只有前 300 个，大项目里靠后的文件不在里面）。

/** 一次最多查这么多个（和服务端的上限一样） */
export const LOOKUP_BATCH = 64;
/** 路径最长多少个字符（再长的不当路径） */
const MAX_LEN = 260;

/** 去掉引号、行号（a.ts:12、a.ts:12:3、a.ts#L12）、反斜杠换成 /、结尾的 /；不像路径的给 null */
export function normPath(raw: string): string | null {
  let p = raw.trim().replace(/^["'`]|["'`]$/g, '');
  p = p.replace(/#L\d+(-L?\d+)?$/i, '').replace(/:(\d+)(:\d+)?$/, '').replace(/\\/g, '/').replace(/\/+$/, '');
  if (!p || p.length > MAX_LEN || /[<>|*?\n\0]/.test(p) || /^[a-z][\w+.-]*:\/\//i.test(p)) return null;
  return p;
}

const isAbs = (p: string) => /^([a-z]:\/|\/)/i.test(p);

/** 只有文件名（没有 /）时，扩展名要是常见的文件类型才去查：console.log、JSON.parse、np.array 这类代码不查 */
const FILE_EXT = new Set(`md markdown mdx txt rst adoc org tex bib csv tsv json jsonc jsonl ndjson yaml yml toml ini cfg conf env xml html htm css scss sass less
svg png jpg jpeg gif webp bmp ico tif tiff pdf doc docx xls xlsx xlsm ppt pptx odt ods odp rtf epub key pages numbers
ts tsx mts cts js jsx mjs cjs vue svelte astro py pyi pyx ipynb rb go rs java kt kts scala swift mm c h cc cpp cxx hpp hh cs fs vb php pl lua r jl dart
ex exs erl hs ml clj sql sh bash zsh fish ps1 psm1 bat cmd gradle lock log diff patch proto graphql gql tf hcl nix zig wasm
dat db sqlite parquet pkl pt pth onnx safetensors h5 npy npz mat zip tar gz tgz zst 7z mp3 mp4 wav m4a mov webm avi mkv
ttf otf woff woff2 sln csproj vcxproj plist pbxproj tsbuildinfo gitignore dockerignore editorconfig npmrc nvmrc`.split(/\s+/));

/**
 * 要去服务端查的相对路径（规范过的 p）；不值得查的给 null：
 * 绝对路径、带 ..、像命令或网址的、既没有 / 也没有扩展名的（npm run build、useState 这类）、
 * 只有文件名而扩展名不是常见文件类型的（console.log 里的 log 除外，这是真的扩展名）
 */
export function lookupKey(p: string | null): string | null {
  if (!p || isAbs(p) || /^www\./i.test(p) || p.startsWith('-') || p.startsWith('~') || p.startsWith('@')) return null;
  // 引号、$、花括号、等号、分号、逗号：多半是代码或命令，不是路径
  if (/["'`$={};,\t]|\s{2}/.test(p)) return null;
  const parts = p.split('/').filter((s) => s !== '' && s !== '.');
  if (!parts.length || parts.includes('..')) return null;
  const name = parts[parts.length - 1];
  // 文件名得像个文件名：有扩展名，或者前面有目录（a/b/Makefile）
  const m = /\.([a-z0-9_-]{1,10})$/i.exec(name);
  const ext = !!m && !/^\d+(\.\d+)+$/.test(name);
  if (!ext && parts.length < 2) return null;
  if (parts.length < 2 && !FILE_EXT.has(m![1].toLowerCase())) return null;
  // 只有空格分开的几个词（"see the file"）不查
  if (/\s/.test(p) && !ext) return null;
  return parts.join('/');
}

/** 一段文字（链接地址、行内代码）对应的查询键；不查的给 null */
export const keyOf = (raw: string): string | null => lookupKey(normPath(raw));

/** 把 href 换成路径：file:// 去掉，#锚点去掉；解不开的 %xx 给 null */
export function hrefPath(href: string): string | null {
  let s = href.replace(/^file:\/\//i, '');
  // file:///C:/x → C:/x；file:///home/x → /home/x
  if (/^\/[a-z]:/i.test(s)) s = s.slice(1);
  s = s.replace(/#.*$/, '');
  try { return decodeURIComponent(s); } catch { return null; }
}

/** 元素在不在屏幕上（或附近）：变了就调用 cb（开始观察时也调用一次）；返回取消函数 */
export type Visibility = (el: Element, cb: (on: boolean) => void) => () => void;

let io: IntersectionObserver | null = null;
const seenBy = new Map<Element, (on: boolean) => void>();
/** 默认：IntersectionObserver（聊天记录的滚动区域会裁掉看不见的部分）；没有时当作一直在屏幕上 */
export const viewport: Visibility = (el, cb) => {
  if (typeof IntersectionObserver === 'undefined') { cb(true); return () => {}; }
  io ??= new IntersectionObserver((es) => { for (const e of es) seenBy.get(e.target)?.(e.isIntersecting); }, { rootMargin: '200px 0px' });
  seenBy.set(el, cb);
  io.observe(el);
  return () => {
    if (seenBy.get(el) !== cb) return;
    seenBy.delete(el);
    io?.unobserve(el);
  };
};

/** 服务端查过的结果：一批一批地查，查过的记住（有和没有都记）；文件可能变了之后旧结果先照用，用到时重新查 */
export interface PathLookup {
  /** 查过的结果：相对路径 / null（没有）/ undefined（没查过） */
  get(key: string): string | null | undefined;
  /** 要查这个：没查过的、或者文件变了之后还没重新查过的才去查（已经在查的不重复查） */
  want(key: string): void;
  /** 这些键的结果变了（查到了文件、文件没了）时调用 fn 一次。返回取消函数 */
  watch(keys: string[], fn: () => void): () => void;
  /** 一条消息的路径：消息在屏幕上（附近）时才去查（最新的、看得见的先有链接），结果变了调用 fn。返回取消函数 */
  track(el: Element, keys: string[], fn: () => void): () => void;
  /** 文件可能变了（运行开始、结束）：查过的结果都算旧的（链接先留着），屏幕上的消息马上重新查，别的出现在屏幕上时再查 */
  refresh(): void;
  /** 发出去的请求数（测试和排查用） */
  readonly requests: number;
}

export interface LookupOpts {
  /** 攒多久再发（毫秒）：一屏的消息的路径合成一个请求 */
  delay?: number;
  batch?: number;
  /** 同时最多几个请求 */
  parallel?: number;
  /** 最多记住多少个结果（超了先忘掉“没有”的、最早的） */
  maxKeys?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  visible?: Visibility;
}

export function createPathLookup(fetch: (keys: string[]) => Promise<(string | null)[]>, o: LookupOpts = {}): PathLookup {
  const delay = o.delay ?? 40;
  const batch = Math.max(1, Math.min(o.batch ?? LOOKUP_BATCH, LOOKUP_BATCH));
  const parallel = o.parallel ?? 2;
  const maxKeys = Math.max(1, o.maxKeys ?? 5000);
  const setTimer = o.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const visible = o.visible ?? viewport;
  /** 结果和查的时候是第几代（refresh 一次加一代；旧一代的结果用到时重新查） */
  const known = new Map<string, { v: string | null; g: number }>();
  const queued = new Set<string>();
  const inflight = new Set<string>();
  const watchers = new Set<{ keys: Set<string>; fn: () => void }>();
  const shown = new Set<{ keys: string[]; on: boolean }>();
  let timer = false;
  let active = 0;
  let gen = 0;
  let requests = 0;

  const notify = (changed: string[]) => {
    if (!changed.length) return;
    for (const w of [...watchers]) {
      if (!changed.some((k) => w.keys.has(k))) continue;
      watchers.delete(w);
      try { w.fn(); } catch { /* 组件已经卸载之类，不影响别的 */ }
    }
  };

  const remember = (k: string, v: string | null, g: number) => {
    known.delete(k);
    known.set(k, { v, g });
    if (known.size <= maxKeys) return;
    // 超了：先忘掉最早的“没有”，还不够再忘最早的结果（不会一下子全忘掉，看得见的链接不会成片消失）
    const target = Math.max(1, Math.floor(maxKeys * 0.9));
    for (const [x, e] of known) { if (known.size <= target) break; if (e.v === null && x !== k) known.delete(x); }
    for (const x of known.keys()) { if (known.size <= target) break; if (x !== k) known.delete(x); }
  };

  const want = (key: string) => {
    const e = known.get(key);
    if ((e && e.g === gen) || queued.has(key) || inflight.has(key)) return;
    queued.add(key);
    schedule();
  };

  const flush = () => {
    timer = false;
    while (active < parallel && queued.size) {
      const keys = [...queued].slice(0, batch);
      for (const k of keys) { queued.delete(k); inflight.add(k); }
      active++;
      requests++;
      const g = gen;
      fetch(keys).then((res) => keys.map((_k, i) => (typeof res?.[i] === 'string' ? res[i] : null)), () => null)
        .then((res) => {
          const changed: string[] = [];
          keys.forEach((k, i) => {
            inflight.delete(k);
            const prev = known.get(k);
            // 请求失败：查过的照旧（不让链接因为一次网络错误消失），没查过的当作没有
            if (!res) { if (!prev) remember(k, null, g); return; }
            const v = res[i];
            remember(k, v, g);
            if ((prev?.v ?? null) !== v) changed.push(k);
            // 查的过程中文件可能变了（refresh）：结果先用着，再查一次
            if (g !== gen) queued.add(k);
          });
          active--;
          notify(changed);
          if (queued.size) schedule();
        });
    }
  };
  const schedule = () => {
    if (timer) return;
    timer = true;
    setTimer(flush, delay);
  };
  const watch = (keys: string[], fn: () => void) => {
    if (!keys.length) return () => {};
    const w = { keys: new Set(keys), fn };
    watchers.add(w);
    return () => { watchers.delete(w); };
  };

  return {
    get: (key) => known.get(key)?.v,
    want,
    watch,
    track(el, keys, fn) {
      const ks = [...new Set(keys)];
      if (!ks.length) return () => {};
      const stop = watch(ks, fn);
      const s = { keys: ks, on: false };
      shown.add(s);
      const hide = visible(el, (on) => { s.on = on; if (on) ks.forEach(want); });
      return () => { stop(); hide(); shown.delete(s); };
    },
    refresh() {
      gen++;
      for (const s of shown) if (s.on) s.keys.forEach(want);
    },
    get requests() { return requests; },
  };
}

/** 每个任务（和工作文件夹）的查询结果和文件列表：切到别的任务再回来时还在，链接马上就有。只留最近的几个任务 */
const taskCache = new Map<string, { lookup: PathLookup; files: string[] | null }>();
export function taskLinks(key: string, make: () => PathLookup, keep = 10): { lookup: PathLookup; files: string[] | null } {
  let e = taskCache.get(key);
  if (e) taskCache.delete(key);
  else e = { lookup: make(), files: null };
  taskCache.set(key, e);
  while (taskCache.size > keep) taskCache.delete(taskCache.keys().next().value!);
  return e;
}

/** 同一个文件夹的不同写法统一成一种：/mnt/c/x → c:/x；\\wsl.localhost\发行版\x、\\wsl$\发行版\x → /x（p 已经是 / 分隔） */
function sameForm(p: string): string {
  const d = /^\/mnt\/([a-z])(?=\/|$)/i.exec(p);
  if (d) return `${d[1]}:${p.slice(d[0].length) || '/'}`;
  const w = /^\/\/wsl(?:\.localhost|\$)\/[^/]+(?=\/|$)/i.exec(p);
  if (w) return p.slice(w[0].length) || '/';
  return p;
}
const rootForm = (r: string) => sameForm(r.replace(/\\/g, '/')).replace(/\/+$/, '').toLowerCase();
/** 去掉 . 和空段；带 .. 的给 null */
const cleanRel = (rel: string): string | null => {
  const parts = rel.split('/').filter((s) => s !== '' && s !== '.');
  return parts.length && !parts.includes('..') ? parts.join('/') : null;
};

export type Resolver = ((raw: string) => string | null) & {
  /** 这段文字要不要去服务端查（查的结果可能改变答案）：要的话给出查询键 */
  need(raw: string): string | null;
};

export interface ResolverOpts {
  /** 文件列表是完整的（不到上限）：同名结尾只有一个的就是它，不用再查 */
  complete?: boolean;
  /** 工作文件夹以外还认的根目录（独立副本任务的原项目）：这下面的绝对路径要在工作文件夹里有同样的相对路径才算 */
  project?: string[];
}

/**
 * 回复里提到的路径 → 项目里的相对路径。
 * - 绝对路径：在工作文件夹（roots，同一个文件夹的各种写法：C:\x 和 /mnt/c/x、\\wsl.localhost\发行版\x 和 /x）里的直接认；
 *   在原项目（o.project）里的，换成相对路径后要在工作文件夹里也有
 * - 相对路径：先在已知的文件列表里找，再看服务端查到的同一路径；都没有时接受只有一个文件以它结尾的情况（文件列表不完整时，
 *   带文件夹的路径同时去服务端查原样的路径，查到了以那个为准）
 * 没查过的由 need 给出查询键，交给 lookup 去查（查到后 track 的组件会重新处理）
 */
export function makeResolver(roots: string | string[], files: string[], lookup?: PathLookup, o: ResolverOpts = {}): Resolver {
  const byLen = (list: string[]) => [...new Set(list.filter(Boolean).map(rootForm))].sort((a, b) => b.length - a.length);
  const work = byLen(typeof roots === 'string' ? [roots] : roots);
  const project = byLen(o.project ?? []).filter((r) => !work.includes(r));
  const set = new Set(files);
  const tail = (rel: string): string | null => {
    let hit: string | null = null;
    for (const f of files) if (f.endsWith(`/${rel}`)) { if (hit) return null; hit = f; }
    return hit;
  };
  const found = (key: string | null) => {
    const v = key && lookup ? lookup.get(key) : undefined;
    return typeof v === 'string' ? v : null;
  };
  /** 绝对路径：{ rel, work: 在工作文件夹里 }；都不在时 null */
  const under = (p: string): { rel: string | null; work: boolean } | null => {
    const f = sameForm(p);
    const lc = f.toLowerCase();
    for (const r of work) if (lc.startsWith(`${r}/`)) return { rel: cleanRel(f.slice(r.length + 1)), work: true };
    for (const r of project) if (lc.startsWith(`${r}/`)) return { rel: cleanRel(f.slice(r.length + 1)), work: false };
    return null;
  };
  const resolve = (raw: string): string | null => {
    const p = normPath(raw);
    if (!p) return null;
    if (isAbs(p)) {
      const u = under(p);
      if (!u?.rel) return null;
      if (u.work) return u.rel;
      return set.has(u.rel) ? u.rel : found(u.rel);
    }
    const rel = p.replace(/^\.\//, '');
    if (set.has(rel)) return rel;
    const key = lookupKey(p);
    if (key && set.has(key)) return key;
    return found(key) ?? tail(rel);
  };
  const need = (raw: string): string | null => {
    if (!lookup) return null;
    const p = normPath(raw);
    if (!p) return null;
    if (isAbs(p)) {
      const u = under(p);
      return u?.rel && !u.work && !set.has(u.rel) ? u.rel : null;
    }
    const rel = p.replace(/^\.\//, '');
    if (set.has(rel)) return null;
    const key = lookupKey(p);
    if (!key || set.has(key)) return null;
    // 列表完整时以它结尾的唯一文件就是答案；不完整时它可能只是碰巧同名结尾，原样的路径也要查
    if (o.complete && tail(rel)) return null;
    return key;
  };
  return Object.assign(resolve, { need });
}

/** Markdown 文件里的相对链接相对于文件所在的文件夹：base/p，.. 往上走；走出项目时 null */
export function joinBase(base: string, p: string): string | null {
  if (!base || isAbs(p)) return null;
  const out: string[] = [];
  for (const s of `${base}/${p}`.replace(/\\/g, '/').split('/')) {
    if (s === '' || s === '.') continue;
    if (s === '..') { if (!out.length) return null; out.pop(); } else out.push(s);
  }
  return out.length ? out.join('/') : null;
}

/** 链接原来的 href、图片原来的 src（处理时会改掉，再处理时从这里取） */
const origAttr = new WeakMap<object, string>();
const original = (n: Element, attr: string): string => {
  let v = origAttr.get(n);
  if (v === undefined) { v = n.getAttribute(attr) ?? ''; origAttr.set(n, v); }
  return v;
};

export interface DecorateOpts {
  resolve?: (p: string) => string | null;
  /** 桌面应用：http 链接点了按设置在右侧面板或系统浏览器打开 */
  openUrl?: boolean;
  rawUrl?: (p: string) => string;
  /** 预览 Markdown 文件：相对的链接地址先按文件所在的文件夹（base）找 */
  doc?: boolean;
  base?: string;
}

/**
 * Markdown 渲染后的处理（可以重复做，结果一样）：外部链接在浏览器打开；项目里的文件路径加上 data-path 变成可点的链接；
 * 相对路径的图片从项目里加载。消息自带的 data-url / data-path 一律去掉，只认这里加的。
 * 返回试过的所有路径（认出来的和没认出来的；服务端的结果变了时要重新处理，见 PathLookup.track）
 */
/** 路径后面带的行号（a.ts:12、a.ts:12:3、a.ts#L12）；没有时是 undefined。normPath 认路径时把它去掉了，打开文件时要用 */
export function lineOf(raw: string): number | undefined {
  const m = /#L(\d+)(-L?\d+)?$/i.exec(raw.trim().replace(/["'`]$/, '')) ?? /:(\d+)(:\d+)?$/.exec(raw.trim().replace(/["'`]$/, ''));
  const n = m ? Number(m[1]) : 0;
  return n > 0 ? n : undefined;
}

export function decorateLinks(el: ParentNode, o: DecorateOpts): string[] {
  const base = o.base ?? '';
  for (const n of el.querySelectorAll<HTMLElement>('[data-url], [data-path]')) { delete n.dataset.url; delete n.dataset.path; }
  // 行号只跟着这里标的路径走：消息自己写的 data-line 不算数（没标路径的元素上它没人读）
  const mark = (n: HTMLElement, rel: string, raw: string) => {
    n.dataset.path = rel;
    const line = lineOf(raw);
    if (line) n.dataset.line = String(line); else delete n.dataset.line;
  };
  const tried: string[] = [];
  // 链接地址（href）相对于 Markdown 文件所在的文件夹；行内代码里的路径照旧按项目找。
  // 两种都记下来：文件旁边的那个还在查时先按项目找到的显示，查到了再换过来
  const find = (p: string, href = false) => {
    const inBase = o.doc && href ? joinBase(base, p) : null;
    if (inBase) tried.push(inBase);
    tried.push(p);
    return (inBase ? o.resolve?.(inBase) : null) ?? o.resolve?.(p) ?? null;
  };
  for (const a of el.querySelectorAll('a')) {
    // SVG 里的 <a>：href 不是普通字符串，下面认不出来也接管不了，点了会把整个界面带走。让它点不动
    if ((a as Element).namespaceURI === 'http://www.w3.org/2000/svg') { a.removeAttribute('href'); a.removeAttributeNS?.('http://www.w3.org/1999/xlink', 'href'); continue; }
    const href = original(a, 'href');
    if (/^https?:\/\//i.test(href)) {
      a.target = '_blank'; a.rel = 'noreferrer';
      if (o.openUrl) a.dataset.url = href;
      continue;
    }
    const p = hrefPath(href);
    const rel = p ? find(p, true) : null;
    a.removeAttribute('href');
    if (rel) { mark(a, rel, href); a.classList.add('file-link'); } else a.classList.remove('file-link');
  }
  for (const c of el.querySelectorAll('code')) {
    if (c.closest('pre')) continue;
    const rel = find(c.textContent ?? '');
    if (rel) { mark(c, rel, c.textContent ?? ''); c.classList.add('file-link'); c.title = rel; }
    else if (c.classList.contains('file-link')) { c.classList.remove('file-link'); c.removeAttribute('title'); }
  }
  for (const img of el.querySelectorAll('img')) {
    const src = original(img, 'src');
    if (/^(https?:|data:)/i.test(src) || !o.rawUrl) continue;
    img.src = o.rawUrl(`${base ? `${base}/` : ''}${src.replace(/^\.\//, '')}`);
  }
  return tried;
}
