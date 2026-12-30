import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentPlatformOs } from "@t3tools/contracts/environment";
import { resolveMarkdownFileLink } from "@t3tools/shared/markdownLinks";
import { isNetworkPath } from "@t3tools/shared/path";

function nativeAppPlatform(path: string) {
  if (/\.app\/?$/i.test(path)) return "darwin";
  if (/\.exe$/i.test(path)) return "windows";
  return null;
}

export function appLinkIcon(path: string, os?: ExecutionEnvironmentPlatformOs) {
  const platform = nativeAppPlatform(path);
  if (platform) return platform === os ? "native" : "generic";
  return /\.(?:appimage|desktop)$/i.test(path) ? "generic" : null;
}

export interface AppLinkContext {
  readonly environmentId: EnvironmentId;
  readonly cwd: string | null;
}

export function mayContainNativeAppLink(text: string) {
  return /\.(?:app|exe)\b/i.test(text);
}

// Native markdown views collect their links by URL before asking for any icons.
export function nativeAppLinkTargets(urls: Iterable<string>, cwd: string | null) {
  const targets: Array<{ href: string; path: string }> = [];
  for (const href of urls) {
    if (!mayContainNativeAppLink(href)) continue;
    const path = resolveMarkdownFileLink(href, cwd ?? undefined)?.position.path;
    if (path && !isNetworkPath(path) && nativeAppPlatform(path)) targets.push({ href, path });
  }
  return targets;
}
