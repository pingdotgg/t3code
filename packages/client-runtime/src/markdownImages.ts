import {
  normalizeMarkdownLinkDestination,
  splitMarkdownLinkSearchAndHash,
} from "@t3tools/shared/markdownLinks";

export {
  classifyMarkdownImageSource,
  type MarkdownImageSource,
} from "@t3tools/shared/markdownLinks";

export function markdownImageSourceFragment(source: string): string {
  return splitMarkdownLinkSearchAndHash(normalizeMarkdownLinkDestination(source)).hash;
}

/** The authored destination of an inline image whose Markdown was rewritten to a signed URL. */
export function resolveInlineImagePressHref(
  url: string,
  signedByHref: ReadonlyMap<string, string>,
): string {
  for (const [href, signed] of signedByHref) {
    if (signed === url) return href;
  }
  return url;
}
