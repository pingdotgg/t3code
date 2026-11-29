export const MCP_APP_ORIGIN_WHITELIST: ReadonlyArray<string> = [
  "about:blank",
  "https://*",
  "http://*",
];

function isAllowedMcpAppUrl(url: string): boolean {
  return url === "about:blank" || /^https?:\/\//i.test(url);
}

/**
 * Restricts MCP App WebView navigation to safe HTTP(S) / about:blank URLs on every platform.
 * Android misreports nested frames as top-level, so iframe sandboxing bounds top-level escapes
 * there while this guard still blocks file://, content://, intent://, javascript:, and app schemes.
 */
export function shouldAllowMcpAppNavigation(input: {
  readonly platform: string;
  readonly url: string;
  readonly isTopFrame?: boolean;
}): boolean {
  if (!isAllowedMcpAppUrl(input.url)) return false;
  return input.platform === "android" || input.isTopFrame === false || input.url === "about:blank";
}
