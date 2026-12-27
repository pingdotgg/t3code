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
  // Find the first page whose bottom touches the overscan area, then visit only that window.
  let start = 0;
  let end = ratios.length;
  while (start < end) {
    const mid = Math.floor((start + end) / 2);
    if (offsets[mid + 1]! < scrollTop - viewportHeight) start = mid + 1;
    else end = mid;
  }
  const pages: { index: number; ratio: number }[] = [];
  for (
    let index = start;
    index < ratios.length && offsets[index]! <= scrollTop + viewportHeight * 3;
    index++
  ) {
    pages.push({ index, ratio: ratios[index]! });
  }
  return pages;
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
function foldPdfFindCharacters(text: string, dropTurkishDot = true) {
  // NFC makes a letter and its separate accent the one character a query types. It follows the
  // lowercasing, which lets more compose (capital iota takes a diaeresis, lowercase an acute too),
  // and the dropped dot, which lets the marks behind it join the i.
  // Limit NFKC to fullwidth letters and digits and Latin ligatures: 10² is not 102.
  const normalized = text
    .toLowerCase()
    .replace(/[\uff10-\uff19\uff41-\uff5a\ufb00-\ufb06]/g, (char) => char.normalize("NFKC"))
    .normalize("NFC");
  return (dropTurkishDot ? normalized.replace(/i\u0307/g, "i").normalize("NFC") : normalized)
    .replace(/ς/g, "σ")
    .replace(/[\u2010\u2011]/g, "-")
    .replace(/[\u2018-\u201b]/g, "'")
    .replace(/[\u201c-\u201f]/g, '"')
    .replace(/¼/g, "1/4")
    .replace(/½/g, "1/2")
    .replace(/¾/g, "3/4");
}

// Like pdf.js, keep the hyphen in a lowercase-to-uppercase break (Wi-\nFi).
// Check before folding case, while the difference from quar-\nterly is visible.
const COMPOUND_WRAP = /(?<=\p{Ll}\p{M}*[-\u2010\u2011])\n(?=\p{Lu})/gu;

// Chinese and Japanese text has no word spaces, so a line end between ideographs or kana joins
// them, as pdf.js's own find does. A space the document itself holds still counts. \p{Ideographic}
// leaves out the iteration marks 々 and 〻, small katakana and halfwidth katakana.
const CJK = /[\p{Ideographic}\u3005\u303b\u3040-\u30ff\u31f0-\u31ff\uff66-\uff9f]/u;
const CJK_WRAP = new RegExp(`(${CJK.source})\n(?=${CJK.source})`, "gu");

// Marks, Hangul vowel and final jamo, and Kirat Rai vowel sign E are all that NFC can join to the
// character before them.
const JOINS_BACKWARD = /[\p{M}\u1160-\u11ff\u{16d67}]/u;
const LEADING_JOINERS = new RegExp(`^${JOINS_BACKWARD.source}+`, "u");

/** Where the text's last character starts, counting the accents after it as part of it. */
function lastClusterStart(text: string) {
  let start = text.length;
  while (start > 0) {
    const size = text.codePointAt(start - 2)! > 0xffff ? 2 : 1;
    start -= size;
    if (!JOINS_BACKWARD.test(text.slice(start, start + size))) break;
  }
  return start;
}

/**
 * Runs cut into pieces that fold on their own to what the whole page folds to. A PDF can store an
 * accent in another run than its letter, so a run's leading accents move to a piece shared with
 * the character before them, one part per run it came from.
 */
function pdfFindPieces(runs: readonly string[]) {
  const pieces: { text: string; run: number }[][] = [];
  runs.forEach((run, index) => {
    const previous = pieces.at(-1);
    const lead = previous ? (LEADING_JOINERS.exec(run)?.[0] ?? "") : "";
    if (previous && lead) {
      if (previous.length > 1) {
        previous.push({ text: lead, run: index });
      } else {
        const whole = previous[0]!;
        const start = lastClusterStart(whole.text);
        const cluster = whole.text.slice(start);
        whole.text = whole.text.slice(0, start);
        pieces.push([
          { text: cluster, run: whole.run },
          { text: lead, run: index },
        ]);
      }
    }
    if (lead.length < run.length) pieces.push([{ text: run.slice(lead.length), run: index }]);
  });
  return pieces;
}

/**
 * A letter and its accents from several runs, folded together, with the runs each folded character
 * came from. NFC can also reorder accents it does not join, so a character is traced by its
 * decomposition: every part of it is the next unclaimed equal part of the source.
 */
function foldPdfFindGroup(parts: readonly { text: string; run: number }[]) {
  const sources = new Map<string, { runs: number[]; next: number }>();
  for (const part of parts)
    for (const char of part.text)
      for (const unit of foldPdfFindCharacters(char, false).normalize("NFD")) {
        const source = sources.get(unit) ?? { runs: [], next: 0 };
        source.runs.push(part.run);
        sources.set(unit, source);
      }
  const unfolded = foldPdfFindCharacters(parts.map((part) => part.text).join(""), false);
  // The Turkish dot is dropped only after tracing, so an i that loses it also claims its run.
  const unfoldedChars = Array.from(unfolded);
  const dottedI: boolean[] = [];
  unfoldedChars.forEach((char, index) => {
    for (const unit of char.normalize("NFD"))
      if (unit === "i") dottedI.push(char === "i" && unfoldedChars[index + 1] === "\u0307");
  });
  let nextI = 0;
  const folded = unfolded.replace(/i\u0307/g, "i").normalize("NFC");
  return Array.from(folded, (char) => {
    const runs: number[] = [];
    for (const unit of char.normalize("NFD"))
      for (const claimed of unit === "i" && dottedI[nextI++] ? ["i", "\u0307"] : [unit]) {
        const source = sources.get(claimed);
        const run = source?.runs[source.next++];
        if (run !== undefined && !runs.includes(run)) runs.push(run);
      }
    return { char, runs: runs.length > 0 ? runs : [parts[0]!.run] };
  });
}

const SOFT_HYPHEN_WRAP = /(?<=[^\s\u00ad])(?:\u00ad+\n)+(?=\u00ad*[^\s\u00ad])/gu;

// Soft hyphens are discretionary break hints: strip them inside words, and drop them together with
// the line break when they wrap between non-whitespace characters.
function stripPdfSoftHyphens(text: string) {
  return text.includes("\u00ad") ? text.replace(SOFT_HYPHEN_WRAP, "").replace(/\u00ad/g, "") : text;
}

function stripPdfSoftHyphensFromRuns(runs: readonly string[], page: string) {
  if (!page.includes("\u00ad")) return runs;
  const drops = new Set<number>();
  for (const match of page.matchAll(SOFT_HYPHEN_WRAP)) {
    for (let index = match.index; index < match.index + match[0].length; index++) {
      if (page[index] === "\n") drops.add(index);
    }
  }
  let offset = 0;
  return runs.map((run) => {
    const start = offset;
    offset += run.length;
    return run.includes("\u00ad") || (drops.size > 0 && run.includes("\n"))
      ? run.replace(/[\u00ad\n]/g, (char, index) =>
          char === "\u00ad" || drops.has(start + index) ? "" : char,
        )
      : run;
  });
}

/**
 * Lowercased search text with each whitespace run, line ends included, read as one space, except a
 * line end between ideographs or kana, which is dropped, as is a hyphen that ends a line between
 * letters, as pdf.js's own find does. `owner` maps each UTF-16 code unit back to the runs it came
 * from.
 */
function pdfFindText(runs: readonly string[]) {
  const chars = pdfFindPieces(runs).flatMap((parts) =>
    parts.length > 1
      ? foldPdfFindGroup(parts)
      : Array.from(foldPdfFindCharacters(parts[0]!.text), (char) => ({
          char,
          runs: [parts[0]!.run],
        })),
  );
  let text = "";
  let last = "";
  let lastBase = "";
  const owner: (readonly number[])[] = [];
  for (let index = 0; index < chars.length; index++) {
    const { char, runs: owners } = chars[index]!;
    if (char === "\n" && CJK.test(last) && CJK.test(chars[index + 1]?.char ?? "")) continue;
    // Any other line-end hyphen after a non-space keeps its hyphen and drops the line end.
    if (char === "\n" && chars[index - 1]?.char === "-" && /\S/.test(text.at(-2) ?? " ")) continue;
    if (/\s/.test(char)) {
      if (!text.endsWith(" ")) {
        text += " ";
        last = " ";
        lastBase = " ";
        owner.push(owners);
      }
    } else if (
      char === "-" &&
      chars[index + 1]?.char === "\n" &&
      /\p{L}/u.test(lastBase) &&
      /\p{L}/u.test(chars[index + 2]?.char ?? "")
    ) {
      index++;
    } else {
      text += char;
      last = char;
      if (!/\p{M}/u.test(char)) lastBase = char;
      for (let unit = 0; unit < char.length; unit++) owner.push(owners);
    }
  }
  return { text, owner };
}

/** A page's text folded under the same rules as `pdfFindMatchRuns`, without mapping characters back
 * to runs: the page scan checks every page on each query. */
export function foldPdfPageText(text: string) {
  return foldPdfFindCharacters(stripPdfSoftHyphens(text).replace(COMPOUND_WRAP, ""))
    .replace(CJK_WRAP, "$1")
    .replace(/(?<=\p{L}\p{M}*)-\n(?=\p{L})/gu, "")
    .replace(/\S-(?:\n-)*\n/gu, (match) => match.replace(/\n/g, ""))
    .replace(/\s+/g, " ");
}

function foldPdfFindQuery(query: string) {
  return foldPdfFindCharacters(stripPdfSoftHyphens(query)).replace(/\s+/g, " ");
}

/** Whether a page's `foldPdfPageText` holds the query. */
export function pdfFindIncludes(foldedText: string, query: string) {
  const needle = foldPdfFindQuery(query);
  if (!needle.trim()) return false;
  return foldedText.includes(needle);
}

/** Which text runs hold part of a case-insensitive match, when pdf.js splits words across spans. */
export function pdfFindMatchRuns(runs: readonly string[], query: string) {
  const needle = foldPdfFindQuery(query);
  if (!needle.trim()) return runs.map(() => false);
  const rawPage = runs.join("");
  if (!needle.includes(" ")) {
    // ASCII folding preserves offsets. A single word can't cross collapsed whitespace.
    if (!/[^\x00-\x7f]/.test(rawPage) && !rawPage.includes("-\n")) {
      const lower = rawPage.toLowerCase();
      let end = 0;
      let match = lower.indexOf(needle);
      return runs.map((run) => {
        const start = end;
        end += run.length;
        while (match !== -1 && match + needle.length <= start) {
          match = lower.indexOf(needle, match + needle.length);
        }
        return run.length > 0 && match !== -1 && match < end;
      });
    }
  }
  const cleanRuns = stripPdfSoftHyphensFromRuns(runs, rawPage);
  const page = cleanRuns === runs ? rawPage : cleanRuns.join("");
  // Remove only the line breaks, preserving run indices even for a standalone <br>.
  const breaks = new Set(Array.from(page.matchAll(COMPOUND_WRAP), (match) => match.index));
  let offset = 0;
  const joined =
    breaks.size === 0
      ? cleanRuns
      : cleanRuns.map((run) => {
          const start = offset;
          offset += run.length;
          return run.replace(/\n/g, (newline, index) => (breaks.has(start + index) ? "" : newline));
        });
  const { text, owner } = pdfFindText(joined);
  const hits = runs.map(() => false);
  for (
    let match = text.indexOf(needle);
    match !== -1;
    match = text.indexOf(needle, match + needle.length)
  )
    for (let index = match; index < match + needle.length; index++)
      for (const run of owner[index]!) hits[run] = true;
  return hits;
}
