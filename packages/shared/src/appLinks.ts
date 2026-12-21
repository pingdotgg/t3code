import { NEVER_OPEN_PROTOCOLS } from "./customUrlSchemes.ts";

/** The normalized URL when it is an app link, such as `obsidian:` or `mailto:`, otherwise null. */
export function appLinkUrl(rawUrl: string): string | null {
  const url = URL.parse(rawUrl);
  return url === null || NEVER_OPEN_PROTOCOLS.has(url.protocol) ? null : url.href;
}
