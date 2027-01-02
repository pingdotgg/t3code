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

/** The spellings a native renderer can report for an image written as `url`, which it parses again. */
function renderedImageUrls(url: string): ReadonlyArray<string> {
  const destination = markdownMediaDestination(url);
  return [url, destination, decodeMarkdownString(destination)];
}

/** From each URL a renderer can report for a signed image to the URL the text was written with. */
export function hrefsBySignedUrl(
  signedByHref: ReadonlyMap<string, string>,
): ReadonlyMap<string, string> {
  const hrefs = new Map<string, string>();
  for (const [href, signed] of signedByHref) {
    for (const url of renderedImageUrls(signed)) hrefs.set(url, href);
  }
  return hrefs;
}

/** The gallery page of a tapped image. Exact URLs win, and spellings are compared only on a miss. */
export function tappedImageIndex(
  indexByUrl: ReadonlyMap<string, number>,
  url: string,
): number | undefined {
  const exact = indexByUrl.get(url);
  if (exact !== undefined) return exact;
  for (const [written, index] of indexByUrl) {
    if (renderedImageUrls(written).includes(url)) return index;
  }
  return undefined;
}
