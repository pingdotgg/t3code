import { markdownCodeAndLinkRanges, scriptPunctuationAfterAscii } from "./markdownLinks.ts";

// The scheme URLs the enriched-markdown md4c fork's permissive scan (md_analyze_permissive_autolink)
// links in full: ASCII host labels, then path, query and fragment from its fixed character sets.
// It is stricter than md4c where that is simpler; any other URL is wrapped, which links it the same.
const NATIVE_BARE_URL =
  /^https?:\/\/[a-z0-9]+(?:[-_][a-z0-9]+)*(?:\.[a-z0-9]+(?:[-_][a-z0-9]+)*)*(?::\d+)?(?:\/(?:[\w.+~%:@&!,;-]+(?:\/[\w.+~%:@&!,;-]+)*)?\/?)?(?:\?(?:[\w.=:!~%,;@+-]+(?:&[\w.=:!~%,;@+-]+)*)?)?(?:#[\w.+:%~/!?=&@,;-]*)?$/i;

/** Drops a run of `characters` from the end in one backward pass. */
export function trimTrailing(text: string, characters: string): string {
  let end = text.length;
  while (end > 0 && characters.includes(text[end - 1]!)) end--;
  return text.slice(0, end);
}

/**
 * Whether md4c links this URL on its own, up to any closing `}` or `]` it leaves after the link;
 * it trims `?!.,:;` from the end of one.
 */
export function nativeAutolinkCoversUrl(url: string): boolean {
  const linked = trimTrailing(url, "}]");
  return NATIVE_BARE_URL.test(linked) && trimTrailing(linked, "?!.,:;") === linked;
}

/** Whether md4c starts a scheme autolink after this character; after other ASCII it leaves text. */
export function nativeAutolinkStartsAfter(before: string | undefined): boolean {
  return before === undefined || /[\s({[*_~]/.test(before);
}

const BARE_URL = /https?:\/\/[^\s<>|\\]*/gi;

/** The bare URL GFM links: without trailing punctuation, an unpaired `)` or script punctuation. */
function webBareUrl(candidate: string): string {
  const mark = scriptPunctuationAfterAscii(candidate);
  const url = mark > 0 ? candidate.slice(0, mark) : candidate;
  let unpaired = 0;
  for (const character of url) {
    if (character === "(") unpaired--;
    else if (character === ")") unpaired++;
  }
  let end = url.length;
  while (end > 0) {
    const character = url[end - 1]!;
    if (character === ")" ? unpaired-- <= 0 : !`!"'*,.:;?_~`.includes(character)) break;
    end--;
  }
  return url.slice(0, end);
}

/**
 * Wraps bare URLs md4c would start but not link whole as `<url>`, so the native renderer links
 * them where web does. Skips code, link labels and destinations, and paragraphs where `$`, `\(`
 * or `\[` could start math, since md4c does not link a URL inside math.
 */
export function markdownWithNativeAutolinks(markdown: string): string {
  if (!markdown.includes("://")) return markdown;
  const urls: Array<{ start: number; end: number }> = [];
  // Open `[` labels in the paragraph so far: a URL in a link label is the label, not a link.
  let labels = 0;
  let scanned = 0;
  const blankLine = /\n[ \t\r]*\n/y;
  for (const match of markdown.matchAll(BARE_URL)) {
    for (; scanned < match.index; scanned++) {
      const character = markdown[scanned];
      if (character === "\\") scanned++;
      else if (character === "[") labels++;
      else if (character === "]") labels = Math.max(labels - 1, 0);
      else if (character === "\n") {
        blankLine.lastIndex = scanned;
        if (blankLine.test(markdown)) labels = 0;
      }
    }
    if (labels > 0 || !nativeAutolinkStartsAfter(markdown[match.index - 1])) continue;
    const url = webBareUrl(match[0]);
    if (!/^https?:\/\/[^\x00-\x2f]/i.test(url) || nativeAutolinkCoversUrl(url)) continue;
    urls.push({ start: match.index, end: match.index + url.length });
  }
  if (urls.length === 0) return markdown;

  const skipped = markdownCodeAndLinkRanges(markdown).sort((a, b) => a[0] - b[0]);
  let next = 0;
  let coveredUntil = -1;
  const prose = urls.filter(({ start, end }) => {
    while (next < skipped.length && skipped[next]![0] <= start) {
      coveredUntil = Math.max(coveredUntil, skipped[next]![1]);
      next++;
    }
    return coveredUntil <= start && (skipped[next]?.[0] ?? Infinity) >= end;
  });

  let out = "";
  let cursor = 0;
  let index = 0;
  let paragraphStart = 0;
  const paragraphBreak = /\n[ \t\r]*\n/g;
  while (index < prose.length) {
    let paragraphEnd = markdown.length;
    paragraphBreak.lastIndex = paragraphStart;
    for (let match = paragraphBreak.exec(markdown); match; match = paragraphBreak.exec(markdown)) {
      if (match.index >= prose[index]!.start) {
        paragraphEnd = match.index;
        break;
      }
      paragraphStart = match.index + match[0].length;
    }
    let rest = "";
    let restCursor = paragraphStart;
    const inParagraph: typeof prose = [];
    while (index < prose.length && prose[index]!.start < paragraphEnd) {
      const url = prose[index++]!;
      inParagraph.push(url);
      rest += `${markdown.slice(restCursor, url.start)} `;
      restCursor = url.end;
    }
    rest += markdown.slice(restCursor, paragraphEnd);
    paragraphStart = paragraphEnd;
    if (/\$|\\[([]/.test(rest)) continue;
    for (const { start, end } of inParagraph) {
      out += `${markdown.slice(cursor, start)}<${markdown.slice(start, end)}>`;
      cursor = end;
    }
  }
  return cursor === 0 ? markdown : out + markdown.slice(cursor);
}
