import {
  decodeMarkdownString,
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

/** Keep pipes inside table cells and leave URL ampersands literal for the Android renderer. */
export function markdownMediaDestination(url: string): string {
  return url
    .replace(/[\r\n]/g, "")
    .replace(/</g, "%3C")
    .replace(/>/g, "%3E")
    .replace(/\|/g, "%7C");
}

/** The destination the native renderers report when a tap lands on the image `url` names. */
export function renderedImageDestination(url: string): string {
  const destination = markdownMediaDestination(url);
  if (!/^(?:https?:)?\/\//i.test(destination)) return destination;
  // Android reads the URL verbatim. Protect literal references from another Markdown
  // parse by encoding their semicolon, leaving query separators intact.
  return destination.replace(/\\|&[#\da-z]+;/gi, (token) => {
    if (token === "\\") return "%5C";
    return decodeMarkdownString(token) === token ? token : token.slice(0, -1) + "%3B";
  });
}

/** Taps carry only the rendered URL. Distinguish shared assets without changing the request. */
export function markdownImageDestinations(
  signedByHref: ReadonlyMap<string, string>,
  inlineHrefs: ReadonlySet<string>,
  galleryIndex: ReadonlyMap<string, number>,
) {
  const replacements = new Map<string, string>();
  const hrefs = new Map<string, string>();
  for (const href of inlineHrefs) {
    const url = renderedImageDestination(signedByHref.get(href) ?? href);
    if (url === href) continue;
    let destination = url;
    let suffix = hrefs.size;
    // Standalone images also use the reverse map, and HTML entities can hide their URLs in source.
    while (galleryIndex.has(destination) || hrefs.has(destination)) {
      destination = `${url}#t3-image-${suffix++}`;
    }
    replacements.set(href, destination);
    hrefs.set(destination, href);
  }
  return {
    replacements,
    originalHref: (url: string) => hrefs.get(url) ?? url,
  };
}
