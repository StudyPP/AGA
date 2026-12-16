// scripts/linux-package.mjs 的类型（测试从 TypeScript 里导入它）
export const APP_ID: string;
export const OPT_DIR: string;
export const ICON_SIZES: number[];
export const HOMEPAGE: string;
export const NOTICES_FILE: string;
export const DEPENDS: string[];
export const RECOMMENDS: string[];
export function debVersion(v: string): string;
export function debControl(o: { version: string; installedSizeKiB: number }): string;
export function desktopEntry(o?: { exec?: string; appImage?: boolean }): string;
export function launcherScript(bin: string): string;
export function postinst(): string;
export function postrm(): string;
export function apparmorProfile(): string;
export function copyrightText(): string;
export function pngSize(buf: Buffer): { width: number; height: number } | null;
export function icoFrames(buf: Buffer): Map<number, Buffer>;
export function isWslHost(o: { procVersion: string | null; env: Record<string, string | undefined>; exists: (p: string) => boolean }): boolean;
export function sandboxRestricted(read?: (p: string) => string | null): boolean;
export function linuxPlan(
  argv: string[], env: Record<string, string | undefined>, o: { hasDpkg: boolean; wsl: boolean },
): { formats: Set<'deb' | 'tar' | 'appimage'>; required: boolean; install: boolean };
export function buildLinux(o: {
  ROOT: string; STAGE: string; ASAR: { unpackDir: string }; version: string; electronVersion: string; argv: string[]; notices: string;
}): Promise<void>;
