import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentPlatformOs } from "@t3tools/contracts/environment";
import { resolveMarkdownLinkPath } from "@t3tools/shared/fileLinks";
import { parseMarkdownFileLink } from "@t3tools/shared/markdownLinks";
import { isHostPath, isNetworkPath } from "@t3tools/shared/path";

const APP_BUNDLE = /\.app\/?$/i;

export function appLinkIcon(path: string, os?: ExecutionEnvironmentPlatformOs) {
  if (APP_BUNDLE.test(path)) return os === "darwin" ? "native" : "generic";
  return /\.(?:exe|appimage|desktop)$/i.test(path) ? "generic" : null;
}

export interface AppLinkContext {
  readonly environmentId: EnvironmentId;
  readonly cwd: string | null;
}

export function mayContainNativeAppLink(text: string) {
  // The extension itself can be percent-encoded. Only decode individual destinations.
  return /\.app\b|%[\da-f]{2}/i.test(text);
}

export function nativeAppLinkTargets(urls: Iterable<string>, cwd: string | null) {
  const targets: Array<{ href: string; path: string }> = [];
  for (const href of urls) {
    if (!mayContainNativeAppLink(href)) continue;
    const source = parseMarkdownFileLink(href)?.path;
    if (!source || !APP_BUNDLE.test(source)) continue;
    // Keep ~/ intact for the host to expand, even when the workspace is under another home.
    const path = cwd ? resolveMarkdownLinkPath(source, cwd) : source;
    if (isHostPath(path) && !isNetworkPath(path)) targets.push({ href, path });
  }
  return targets;
}
