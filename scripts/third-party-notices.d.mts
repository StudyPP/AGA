// scripts/third-party-notices.mjs 的类型（vite.config.ts 和测试从 TypeScript 里导入它）
export interface BundledPackage { name: string; dir: string }
export interface LicenseOverride { why: string; text?: string; readme?: boolean }
export interface NoticeText { file: string; text: string; id?: string }
export interface ExtraLicenseText { id: string; why: string; text?: string; fromFile?: string; until?: string }
export interface ManualEntry { name: string; version: string; license: string; homepage: string; text: string }
export interface NoticeEntry {
  name: string; version: string; license: string; chosen: string; homepage: string; licenseTexts: NoticeText[]; noticeTexts: NoticeText[];
}
export type NoticesTarget = 'desktop' | 'vscode';
export const LICENSE_FILE: RegExp;
export const NOTICE_FILE: RegExp;
export const LICENSE_OVERRIDES: Record<string, LicenseOverride>;
export const EMBEDDED_PACKAGES: Record<string, string[]>;
export const LICENSE_CHOICES: Record<string, string>;
export const EXTRA_LICENSE_TEXTS: Record<string, ExtraLicenseText[]>;
export const MANUAL_ENTRIES: ManualEntry[];
export const MUST_INCLUDE: string[];
export function withEmbedded(packages: BundledPackage[], o?: { root?: string; embedded?: Record<string, string[]> }): BundledPackage[];
export function packageOfFile(file: string, root?: string): BundledPackage | null;
export function uniquePackages(list: (BundledPackage | null | undefined)[]): BundledPackage[];
export function packagesFromRollupBundle(bundle: Record<string, unknown>, o?: { root?: string; assetBase?: string }): BundledPackage[];
export function packagesFromMetafile(metafile: unknown, o?: { root?: string; workDir?: string }): BundledPackage[];
export function readPackageList(file: string): BundledPackage[];
export function readmeLicenseSection(markdown: string): string;
export function homepageOf(pkg: Record<string, unknown>): string;
export function collectNotices(
  packages: BundledPackage[], o?: { root?: string; overrides?: Record<string, LicenseOverride>; embedded?: Record<string, string[]>;
    choices?: Record<string, string>; extras?: Record<string, ExtraLicenseText[]>; mustInclude?: string[] },
): NoticeEntry[];
export function noticesHeader(o: { target?: NoticesTarget; version?: string; agaLicense?: string }): string;
export function renderNotices(entries: NoticeEntry[], header: string): string;
export function writeNotices(o: {
  packages: BundledPackage[]; out?: string; target?: NoticesTarget; version?: string; root?: string;
  overrides?: Record<string, LicenseOverride>; embedded?: Record<string, string[]>; choices?: Record<string, string>; extras?: Record<string, ExtraLicenseText[]>; agaLicense?: string;
  manual?: ManualEntry[]; mustInclude?: string[];
}): { text: string; entries: NoticeEntry[] };
