// 桌面版的更新提示：到 GitHub 上问一下最新发布的版本号，比现在的新就在界面里提示（像 Codex 那样），由用户自己去下载。
// 只读公开的版本信息（不登录、不带任何用户数据）；只有打包好的桌面版检查（VS Code 插件由商店更新，开发版、网页版不检查）。
import { compareVersions } from '../shared/semver.ts';

export const RELEASES_PAGE = 'https://github.com/StudyPP/AGA/releases/latest';
const LATEST_API = 'https://api.github.com/repos/StudyPP/AGA/releases/latest';
/** 启动后多久第一次检查、之后每隔多久检查一次 */
export const FIRST_CHECK_MS = 15_000;
export const CHECK_EVERY_MS = 6 * 3600_000;

export interface LatestRelease { version: string; url: string }

/**
 * releases/latest 的回答 → 版本号和发布页。草稿、预发布不算；
 * 发布页只认这个仓库的（回答里的地址不对时用固定的“最新发布”页）
 */
export function parseLatest(j: any): LatestRelease | null {
  if (!j || typeof j !== 'object' || j.draft || j.prerelease) return null;
  const version = String(j.tag_name ?? '').trim().replace(/^v/i, '');
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) return null;
  const url = typeof j.html_url === 'string' && /^https:\/\/github\.com\/StudyPP\/AGA\/releases\/tag\/[\w.-]+$/.test(j.html_url) ? j.html_url : RELEASES_PAGE;
  return { version, url };
}

/** 检查的结果：最新的版本、比现在新时是哪个版本和发布页、上次检查的时间、是否失败 */
export interface UpdateState {
  latest?: string;
  available?: LatestRelease;
  checkedAt?: number;
  failed?: boolean;
}

export interface UpdateCheckerOptions {
  /** 现在的版本 */
  current: string;
  /** 设置里开着没有（关着时不自动检查；用户点“现在检查”照样检查） */
  enabled: () => boolean;
  /** 结果变了 */
  onChange: (s: UpdateState) => void;
  fetch?: typeof fetch;
  firstMs?: number;
  everyMs?: number;
}

export class UpdateChecker {
  state: UpdateState = {};
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<UpdateState> | null = null;
  private stopped = false;
  constructor(private o: UpdateCheckerOptions) {}

  /** 启动后过一会儿检查一次，之后定时检查（设置关着时到点不检查） */
  start() {
    this.stopped = false;
    const tick = (ms: number) => {
      // 关掉以后，正在进行的那次检查结束时不再排下一次
      if (this.stopped) return;
      this.timer = setTimeout(() => {
        void (this.o.enabled() ? this.check() : Promise.resolve()).finally(() => tick(this.o.everyMs ?? CHECK_EVERY_MS));
      }, ms);
      this.timer.unref?.();
    };
    tick(this.o.firstMs ?? FIRST_CHECK_MS);
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** 现在检查（同时点了几次共用一次） */
  check(): Promise<UpdateState> {
    this.running ??= this.run().finally(() => { this.running = null; });
    return this.running;
  }

  private async run(): Promise<UpdateState> {
    let next: UpdateState;
    try {
      const res = await (this.o.fetch ?? fetch)(LATEST_API, {
        // GitHub 的接口要求带 User-Agent：只写软件名，不带版本以外的信息
        headers: { accept: 'application/vnd.github+json', 'user-agent': 'AGA-desktop' },
        signal: AbortSignal.timeout(15_000),
      });
      const latest = res.ok ? parseLatest(await res.json()) : null;
      next = latest
        ? { latest: latest.version, checkedAt: Date.now(), ...(compareVersions(latest.version, this.o.current) > 0 ? { available: latest } : {}) }
        : { ...this.state, checkedAt: Date.now(), failed: true };
    } catch {
      // 没网、超时：保留上次知道的结果，只记下这次失败了
      next = { ...this.state, checkedAt: Date.now(), failed: true };
    }
    if (!next.failed) delete next.failed;
    this.state = next;
    this.o.onChange(next);
    return next;
  }
}
