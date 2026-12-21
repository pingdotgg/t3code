import { markdownLinkExclusionRanges } from "@t3tools/shared/composerContextReferences";
import { externalLinkLabel } from "@t3tools/shared/externalLinkLabel";
import { SCRIPT_PUNCTUATION } from "@t3tools/shared/markdownLinks";

export interface ComposerLinkOccurrence {
  readonly source: string;
  readonly start: number;
  readonly end: number;
}

const URL_CHARACTERS = /(?<!\S)https?:\/\/[A-Za-z0-9_.~:/?#@!$&,;=%+-]+/g;
const URL_TRAILING_PUNCTUATION = new Set(".,;:!?_~");
/** Closing marks may follow a URL; any other character means the URL goes on or was cut short. */
const URL_END = new RegExp(`[.,;:!?_~*)\\]}"']*(?:\\s|${SCRIPT_PUNCTUATION.source})`, "uy");

/**
 * Bare URLs the sent message shows by a short label. A URL waits for what follows it, so one still
 * being typed stays text; one in `shown` stays a chip when backspace removes the space after it.
 */
export function collectComposerLinks(
  text: string,
  shown: ReadonlyArray<ComposerLinkOccurrence> = [],
): ReadonlyArray<ComposerLinkOccurrence> {
  const links = Array.from(text.matchAll(URL_CHARACTERS), ({ 0: url, index: start }) => {
    let length = url.length;
    while (URL_TRAILING_PUNCTUATION.has(url[length - 1]!)) length -= 1;
    return { source: url.slice(0, length), start, end: start + length };
  }).filter((link) => {
    URL_END.lastIndex = link.end;
    return (
      (URL_END.test(text) ||
        shown.some((chip) => chip.start === link.start && chip.source === link.source)) &&
      externalLinkLabel(link.source) !== null
    );
  });
  if (links.length === 0) return links;
  const excluded = markdownLinkExclusionRanges(text);
  return links.filter((link) => !excluded.some((range) => overlaps(link, range)));
}

const overlaps = (
  left: { readonly start: number; readonly end: number },
  right: { readonly start: number; readonly end: number },
) => left.start < right.end && left.end > right.start;
