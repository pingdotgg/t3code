import { findThreadSearchOccurrences } from "@t3tools/shared/threadSearch";

const PDF_PAGE_GAP = 16;
export const PDF_MIN_ZOOM = 0.25;
export const PDF_MAX_ZOOM = 3;
const PDF_ZOOM_STEP = 0.25;

export function pdfPageWidth(viewportWidth: number, pageWidth: number, zoom: number | null) {
  const fitWidth = Math.max(1, viewportWidth - 2 * PDF_PAGE_GAP);
  return {
    scale: zoom ?? fitWidth / pageWidth,
    width: zoom === null ? fitWidth : pageWidth * zoom,
  };
}

export function stepPdfZoom(scale: number, direction: 1 | -1) {
  return Math.min(PDF_MAX_ZOOM, Math.max(PDF_MIN_ZOOM, scale + direction * PDF_ZOOM_STEP));
}

/** Top offset of each page plus the end of the last one; ratios are height / width. */
export function pdfPageOffsets(ratios: readonly number[], width: number) {
  const result = [PDF_PAGE_GAP];
  for (const ratio of ratios)
    result.push(result[result.length - 1]! + width * ratio + PDF_PAGE_GAP);
  return result;
}

export function currentPdfPage(offsets: readonly number[], pageCount: number, scrollTop: number) {
  for (let index = 0; index < pageCount; index++)
    if (offsets[index + 1]! > scrollTop + PDF_PAGE_GAP + 1) return index;
  return Math.max(0, pageCount - 1);
}

/** Pages within one viewport above and two below the visible area stay mounted. */
export function visiblePdfPages(
  ratios: readonly number[],
  offsets: readonly number[],
  scrollTop: number,
  viewportHeight: number,
) {
  return ratios.flatMap((ratio, index) =>
    offsets[index + 1]! >= scrollTop - viewportHeight &&
    offsets[index]! <= scrollTop + viewportHeight * 3
      ? [{ index, ratio }]
      : [],
  );
}

export function pdfPageScrollTop(offsets: readonly number[], index: number) {
  return Math.max(0, (offsets[index] ?? PDF_PAGE_GAP) - PDF_PAGE_GAP);
}

/** A saved offset was taken at `savedWidth`; a reloaded document can have fewer or shorter pages. */
export function pdfRestoredScrollTop(
  ratios: readonly number[],
  width: number,
  view: { page: number; offset: number },
  savedWidth = width,
) {
  const page = Math.min(view.page, ratios.length - 1);
  const offsets = pdfPageOffsets(ratios, width);
  return (
    offsets[page]! -
    PDF_PAGE_GAP +
    Math.min((view.offset * width) / savedWidth, Math.max(0, width * ratios[page]! - 1))
  );
}

/** Where the place at `from.top` lands after the page width changes from `from.width`. */
export function pdfResizedScrollTop(
  ratios: readonly number[],
  from: { top: number; width: number },
  width: number,
) {
  const offsets = pdfPageOffsets(ratios, from.width);
  const page = currentPdfPage(offsets, ratios.length, from.top);
  const offset = from.top - (offsets[page]! - PDF_PAGE_GAP);
  return pdfRestoredScrollTop(ratios, width, { page, offset }, from.width);
}

export function pdfPageText(
  items: readonly ({ str: string; hasEOL: boolean } | { type: string })[],
) {
  return items.map((item) => ("str" in item ? item.str + (item.hasEOL ? "\n" : "") : "")).join("");
}

// Fold typeset hyphens, quotes and fractions to their typed forms, as pdf.js does. Final sigma folds
// to σ because lowercasing a whole page turns a word-final Σ into ς, but a lone run's into σ.
// Lowercasing İ adds a combining dot; dropping it lets a typed "i" find Turkish İ, as Find in
// thread does.
function foldPdfFindCharacters(text: string) {
  return text
    .normalize("NFC")
    .toLowerCase()
    .replace(/i\u0307/g, "i")
    .replace(/ς/g, "σ")
    .replace(/\u2010/g, "-")
    .replace(/[\u2018-\u201b]/g, "'")
    .replace(/[\u201c-\u201f]/g, '"')
    .replace(/¼/g, "1/4")
    .replace(/½/g, "1/2")
    .replace(/¾/g, "3/4");
}

// Chinese and Japanese text has no word spaces, so a line end between ideographs or kana joins
// them, as pdf.js's own find does. A space the document itself holds still counts. \p{Ideographic}
// leaves out the iteration marks 々 and 〻, small katakana and halfwidth katakana.
const CJK = /[\p{Ideographic}\u3005\u303b\u3040-\u30ff\u31f0-\u31ff\uff66-\uff9f]/u;
const CJK_WRAP = new RegExp(`(${CJK.source})\n(?=${CJK.source})`, "gu");

/**
 * Lowercased search text with each whitespace run, line ends included, read as one space, except a
 * line end between ideographs or kana, which is dropped, as is a hyphen that ends a line between
 * letters, as pdf.js's own find does. `owner` maps each UTF-16 code unit back to the run it came
 * from.
 */
function pdfFindText(runs: readonly string[]) {
  // A PDF can split some accents from their letters and keep others together in the same word.
  const chars = runs.flatMap((run, index) =>
    Array.from(foldPdfFindCharacters(run).normalize("NFD"), (char) => ({ char, run: index })),
  );
  // Marks split across runs keep the PDF's order; put them in canonical order, as the page check's NFC does.
  for (let index = 1; index < chars.length; index++) {
    if (!/\p{M}/u.test(chars[index]!.char)) continue;
    for (let at = index; at > 0; at--) {
      const [before, after] = [chars[at - 1]!, chars[at]!];
      if ((before.char + after.char).normalize("NFD") !== after.char + before.char) break;
      [chars[at - 1], chars[at]] = [after, before];
    }
  }
  let text = "";
  let last = "";
  const owner: number[] = [];
  for (let index = 0; index < chars.length; index++) {
    const { char, run } = chars[index]!;
    if (char === "\n" && CJK.test(last) && CJK.test(chars[index + 1]?.char ?? "")) continue;
    // Any other line-end hyphen after a non-space keeps its hyphen and drops the line end.
    if (char === "\n" && chars[index - 1]?.char === "-" && /\S/.test(text.at(-2) ?? " ")) continue;
    if (/\s/.test(char)) {
      if (!text.endsWith(" ")) {
        text += " ";
        last = " ";
        owner.push(run);
      }
    } else if (
      char === "-" &&
      chars[index + 1]?.char === "\n" &&
      /\p{L}/u.test(last) &&
      /\p{L}/u.test(chars[index + 2]?.char ?? "")
    ) {
      index++;
    } else if (char === "\u0307" && last === "i") {
      // A PDF can put İ's base letter and its dot in separate runs, so the fold misses the pair.
      continue;
    } else {
      text += char;
      // Line joining needs the base letter even when a mark follows it.
      if (!/\p{M}/u.test(char)) last = char;
      for (let unit = 0; unit < char.length; unit++) owner.push(run);
    }
  }
  return { text, owner };
}

/** Whether a page's text holds the query, under the same rules as `pdfFindMatchRuns`, without
 * mapping characters back to runs: the page scan checks every page on each query. */
export function pdfFindIncludes(text: string, query: string) {
  const needle = foldPdfFindCharacters(query).replace(/\s+/g, " ");
  if (!needle.trim()) return false;
  if (!needle.includes(" ") && !/[^\x00-\x7f]/.test(text) && !text.includes("-\n")) {
    return text.toLowerCase().includes(needle);
  }
  return foldPdfFindCharacters(text)
    .replace(/(\p{L})-\n(?=\p{L})/gu, "$1")
    .replace(CJK_WRAP, "$1")
    .replace(/(\S-)\n/gu, "$1")
    .replace(/\s+/g, " ")
    .includes(needle);
}

/** Which text runs hold part of a case-insensitive match, when pdf.js splits words across spans. */
export function pdfFindMatchRuns(runs: readonly string[], query: string) {
  const { text, owner } = pdfFindText(runs);
  const needle = foldPdfFindCharacters(query).replace(/\s+/g, " ");
  const hits = runs.map(() => false);
  if (!needle.trim()) return hits;
  const lengths: number[] = [];
  const offsets = findThreadSearchOccurrences(text, needle, lengths);
  for (const [i, start] of offsets.entries()) {
    for (let index = start; index < start + lengths[i]!; index++) hits[owner[index]!] = true;
  }
  return hits;
}
