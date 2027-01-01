// GitHub keeps Ruby's \p{Word} (UTS #18 \w), spaces and hyphens.
export function githubHeadingSlug(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{Alphabetic}\p{M}\p{Nd}\p{Pc}\p{Join_Control} -]/gu, "")
    .replace(/ /g, "-");
}

// Footnotes, container directives and display math can tie blocks together.
const DOCUMENT_WIDE_SYNTAX = /^ {0,3}(?::::|\$\$|\\\[)|\[\^/gm;
// So can a raw HTML block, which is only code when a fence holds it.
const HTML_BLOCK_PATTERN = /^ {0,3}<[A-Za-z!?/]/m;
// Link definitions apply document-wide, even inside quotes or list items and with multiline labels.
const REFERENCE_DEFINITION_PATTERN =
  /^[ \t]*(?:(?:>|[-*+](?=[ \t])|\d{1,9}[.)](?=[ \t]))[ \t]*)*\[(?:\\[\s\S]|[^[\]\\])+\]:/gm;
// A backtick fence's info string cannot contain a backtick, so "```a``` is inline" is a code span.
// A fence inside a list can also open on the marker line or past column three.
const FENCE_PATTERN = /^([ \t]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)*)(`{3,}(?![^`\n]*`)|~{3,})/;
// Raw HTML that closes or scopes a paragraph in wordsHast can stay open past the next blank line.
const UNCLOSED_HTML_PATTERN =
  /<(?:address|applet|article|aside|blockquote|button|caption|center|d[dlt]|details|dialog|dir|div|fieldset|fig(?:caption|ure)|footer|form|h[1-6]|header|hgroup|hr|li|listing|main|marquee|menu|nav|object|ol|p|plaintext|pre|search|section|summary|t[dh]|table|template|ul|xmp)(?![\w:-])/i;
const BLANK_LINE_PATTERN = /^[ \t]*$/;
// After a blank line these still continue the previous block: a list item or indented content.
const LIST_ITEM_PATTERN = /^ {0,3}(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)/;
const continuesBlock = (line: string) => /^[ \t]/.test(line) || LIST_ITEM_PATTERN.test(line);
// Claude insight fences render as one callout, so they stay in one block until the closing rule.
const INSIGHT_OPEN_PATTERN = /^( {0,3})(`?)★ Insight[ \t]+─{3,}\2[ \t]*$/u;
const INSIGHT_CLOSE_PATTERN = /^( {0,3})(`?)─{3,}\2[ \t]*$/u;
const isSpaceOrTab = (line: string, index: number) => line[index] === " " || line[index] === "\t";
const isDigit = (line: string, index: number) => line[index]! >= "0" && line[index]! <= "9";

// The text of an ATX heading, also inside a list item or blockquote. Scanned by hand: as one
// pattern, the padding and the closing hashes claim the same spaces and a long line backtracks.
function atxHeadingText(line: string): string | undefined {
  if (/[\r\u2028\u2029]/.test(line)) return undefined;
  let start = 0;
  for (;;) {
    let index = start;
    while (isSpaceOrTab(line, index)) index += 1;
    let markerEnd = index;
    if (line[index] === ">") markerEnd = index + 1;
    else if ("-*+".includes(line[index] ?? "_")) markerEnd = index + 1;
    else {
      while (markerEnd - index < 10 && isDigit(line, markerEnd)) markerEnd += 1;
      const digits = markerEnd - index;
      const delimited = line[markerEnd] === "." || line[markerEnd] === ")";
      markerEnd = digits >= 1 && digits <= 9 && delimited ? markerEnd + 1 : index;
    }
    if (markerEnd === index || (line[index] !== ">" && !isSpaceOrTab(line, markerEnd))) {
      start = index;
      break;
    }
    start = markerEnd;
  }
  let hashesEnd = start;
  while (line[hashesEnd] === "#") hashesEnd += 1;
  const level = hashesEnd - start;
  if (level < 1 || level > 6 || !isSpaceOrTab(line, hashesEnd)) return undefined;
  let textStart = hashesEnd;
  while (isSpaceOrTab(line, textStart)) textStart += 1;
  let textEnd = line.length;
  while (textEnd > textStart && isSpaceOrTab(line, textEnd - 1)) textEnd -= 1;
  let closingStart = textEnd;
  while (closingStart > textStart && line[closingStart - 1] === "#") closingStart -= 1;
  if (closingStart < textEnd && closingStart > textStart && isSpaceOrTab(line, closingStart - 1)) {
    textEnd = closingStart - 1;
    while (textEnd > textStart && isSpaceOrTab(line, textEnd - 1)) textEnd -= 1;
  }
  return textStart < textEnd ? line.slice(textStart, textEnd) : undefined;
}
// Setext headings may span a paragraph and containers, so leave their parsing to the renderer.
const SETEXT_UNDERLINE_PATTERN =
  /^(?:[ \t]*(?:>|[-*+](?=[ \t])|\d{1,9}[.)](?=[ \t])))*[ \t]*(?:=+|-+)[ \t]*$/;
// Inline HTML with an id attribute can renumber heading slugs across blocks.
const HTML_ID_PATTERN =
  /<[a-z][a-z0-9-]*[\t\n\f\r /](?:"[^"]*"|'[^']*'|[^<>"'])*(?<=[\t\n\f\r "'/])id[\t\n\f\r ]*=/i;
const HTML_ID_ATTR = /(?:^|[\t\f\r "'/>])id[\t\n\f\r ]*=/i;
// Quote markers can sit between the lines of a tag.
const BARE_ANCHOR_PATTERN = /<a[\s>]*\/?>/i;
const HTML_ID_LINE_END = /(?:^|[\t\f\r "'/>])id[\t\f\r ]*$/i;
const HTML_EQUALS_LINE_START = /^(?:[ \t]*>)*[\t\f\r ]*=/;
const QUOTE_MARKERS_PATTERN = /^(?:[ \t]*>)+/gm;

type EarlierAnchor = "bare" | "attributed" | null;

// The finished blocks of a streamed reply, so the next chunk only rescans from the last block start.
interface StreamBlockCheckpoint {
  readonly prefix: string;
  readonly finishedBlocks: ReadonlyArray<string>;
  readonly headingKeys: ReadonlySet<string>;
  readonly mayHaveHtml: boolean;
  readonly mayHaveHtmlId: boolean;
  readonly earlierAnchor: EarlierAnchor;
}

const MAX_CACHED_STREAMS = 8;
const MAX_CACHED_PREFIX_CHARS = 512_000;
const EMPTY_FINISHED_BLOCKS: ReadonlyArray<string> = [];
const EMPTY_HEADING_KEYS: ReadonlySet<string> = new Set();
const streamCheckpoints: Array<StreamBlockCheckpoint> = [];
let cachedPrefixChars = 0;

export interface MarkdownStreamBlocks {
  /** Completed prefix blocks; keeps its array identity across ticks until another block closes. */
  readonly finished: ReadonlyArray<string>;
  /** Character offset where `tail` begins in the full text. */
  readonly finishedLength: number;
  /** The active tail block still receiving streamed text. */
  readonly tail: string;
}

function saveStreamCheckpoint(replacedIndex: number, next: StreamBlockCheckpoint) {
  if (replacedIndex !== -1) {
    cachedPrefixChars -= streamCheckpoints.splice(replacedIndex, 1)[0]!.prefix.length;
  }
  if (next.prefix.length > MAX_CACHED_PREFIX_CHARS) return;
  while (
    streamCheckpoints.length >= MAX_CACHED_STREAMS ||
    cachedPrefixChars + next.prefix.length > MAX_CACHED_PREFIX_CHARS
  ) {
    cachedPrefixChars -= streamCheckpoints.shift()!.prefix.length;
  }
  streamCheckpoints.push(next);
  cachedPrefixChars += next.prefix.length;
}

// An odd run of backslashes escapes one backtick of an opening run; a closing run is never escaped.
function stripCodeSpans(line: string, onSpan?: (span: string) => void): string {
  const runEndByLength = new Map<number, number>();
  const spanEndByOpen = new Map<number, number>();
  for (const { 0: ticks, index } of Array.from(line.matchAll(/`+/g)).reverse()) {
    let slashes = 0;
    while (line[index - slashes - 1] === "\\") slashes++;
    const open = index + (slashes % 2);
    const spanEnd = runEndByLength.get(index + ticks.length - open);
    if (spanEnd !== undefined) spanEndByOpen.set(open, spanEnd);
    runEndByLength.set(ticks.length, index + ticks.length);
  }
  let kept = "";
  let from = 0;
  for (const [open, spanEnd] of Array.from(spanEndByOpen).reverse()) {
    if (open < from) continue;
    kept += line.slice(from, open);
    onSpan?.(line.slice(open, spanEnd));
    from = spanEnd;
  }
  return kept + line.slice(from);
}

const LONE_FENCE_OPENER = /(?<![^\n])(`{3,})(?![^`\n]*`)/g;
const LONE_FENCE_CLOSER = /[\r\n] {0,3}(`{3,})[ \t]*(?=[\r\n]|$)/g;

/**
 * The backtick fence that holds the character at `at`, searched from `from`, which is outside any.
 * Its `end` is -1 when only blank text follows it. Null when that character is in prose, or behind
 * a fence marker that leaves it open.
 */
function fenceAround(source: string, from: number, at: number) {
  const lineEnd = source.indexOf("\n", at);
  const before = lineEnd === -1 ? source : source.slice(0, lineEnd);
  for (let proseStart = from; ;) {
    LONE_FENCE_OPENER.lastIndex = proseStart;
    const opener = LONE_FENCE_OPENER.exec(before);
    if (opener === null || opener.index > at) return null;
    if (/```|~~~/.test(before.slice(proseStart, opener.index))) return null;
    LONE_FENCE_CLOSER.lastIndex = LONE_FENCE_OPENER.lastIndex;
    let closer = LONE_FENCE_CLOSER.exec(source);
    while (closer !== null && closer[1]!.length < opener[1]!.length)
      closer = LONE_FENCE_CLOSER.exec(source);
    if (closer === null) return { start: opener.index, end: -1 };
    const end = closer.index + closer[0].length;
    if (end > at) return { start: opener.index, end: /\S/.test(source.slice(end)) ? end : -1 };
    proseStart = end;
  }
}

const CARRIAGE_RETURN = /\r/g;
const CROSS_BLOCK_SYNTAX = [CARRIAGE_RETURN, DOCUMENT_WIDE_SYNTAX, REFERENCE_DEFINITION_PATTERN];

/**
 * The text to cut `source` by, or null when syntax in its prose spans blocks. In code that syntax
 * is text, like the `[^` of a regex: a last fence that holds some is cut as its opener would be.
 */
function cuttableSource(source: string): string | null {
  let cuttable = source;
  for (const syntax of CROSS_BLOCK_SYNTAX) {
    let outside = 0;
    syntax.lastIndex = 0;
    for (let hit = syntax.exec(cuttable); hit !== null; hit = syntax.exec(cuttable)) {
      const fence = fenceAround(cuttable, outside, hit.index);
      if (fence === null) return null;
      if (fence.end === -1) {
        cuttable = `${cuttable.slice(0, fence.start)}\`\`\``;
        break;
      }
      // The scan ends lines at "\n" only, so it would miss this fence's closer.
      if (syntax === CARRIAGE_RETURN) return null;
      outside = syntax.lastIndex = fence.end;
    }
  }
  return cuttable;
}

interface ScanResult {
  readonly blocks: MarkdownStreamBlocks;
  readonly checkpoint: StreamBlockCheckpoint | null;
}

function scanMarkdownBlocks(text: string, base: StreamBlockCheckpoint | null): ScanResult | null {
  const startOffset = base?.prefix.length ?? 0;
  const unscanned = startOffset === 0 ? text : text.slice(startOffset);
  // remark-parse strips a leading BOM before recognizing the first heading.
  if (startOffset === 0 && unscanned.startsWith("\ufeff")) return null;
  const source = cuttableSource(unscanned);
  if (source === null) return null;

  let finishedBlocks: Array<string> | null = null;
  let blockStart = 0;
  let lineStart = 0;
  const hasFences = source.includes("```") || source.includes("~~~");
  let fence: string | null = null;
  let fenceIndent = 0;
  let list: "item" | "fence" | null = null;
  let afterBlankLine = false;
  let insightIndent: string | null = null;
  let headingKeys: Set<string> | null = null;
  let checkpointStart = 0;
  // Whether a "<" sits outside code fences, where it may be raw HTML.
  let mayHaveHtml = base?.mayHaveHtml ?? false;
  let checkpointMayHaveHtml = mayHaveHtml;
  let mayHaveHtmlId = base?.mayHaveHtmlId ?? false;
  let checkpointMayHaveHtmlId = mayHaveHtmlId;
  let earlierAnchor: EarlierAnchor = base?.earlierAnchor ?? null;
  let checkpointEarlierAnchor = earlierAnchor;
  const keysSinceCheckpoint: Array<string> = [];

  const getClonedHeadingKeys = (): Set<string> | null => headingKeys;
  // A line's own code spans are stripped too: a stray backtick can pair up with another list item.
  const outsideCode = (value: string) =>
    [value, ...value.split("\n")].map((part) => stripCodeSpans(part)).join("\n");
  const hasHtmlId = (value: string) =>
    HTML_ID_PATTERN.test(outsideCode(value).replace(QUOTE_MARKERS_PATTERN, ""));
  // wordsHast shows a bare `<a>` as text unless a later `</a>` closes it, also in another block.
  // An anchor with attributes left open in an earlier block changes which one that is.
  const closesAcrossBlocks = (prose: string) => {
    const isBare = BARE_ANCHOR_PATTERN.test(prose);
    if (/<\/a/i.test(prose) && (earlierAnchor === "bare" || (earlierAnchor && isBare))) return true;
    if (isBare) earlierAnchor = "bare";
    else if (/<a[\s/]/i.test(prose)) earlierAnchor ??= "attributed";
    return false;
  };

  const needsWholeHeading = (headingText: string | undefined) => {
    if (headingText === undefined) return false;
    // Code is literal text, and the slug drops backticks and stars, so neither changes it. Only
    // the padding a code span loses would.
    let hasPaddedCode = false;
    const prose = stripCodeSpans(headingText, (span) => {
      hasPaddedCode ||= /^`+\s|\s`+$/.test(span);
    });
    if (hasPaddedCode || /[_~[\]<&\\!$]|:(?!\s|$)/.test(prose)) return true;
    const slug = githubHeadingSlug(headingText);
    if (!slug) return false;
    // Markup next to a capital sigma decides which lowercase form it gets.
    const key = slug.replaceAll("ς", "σ");
    if (headingKeys !== null ? headingKeys.has(key) : base?.headingKeys.has(key) === true) {
      return true;
    }
    if (headingKeys === null) {
      headingKeys = base ? new Set(base.headingKeys) : new Set();
    }
    headingKeys.add(key);
    keysSinceCheckpoint.push(key);
    return false;
  };
  const headingNeedsWholeDocument = (line: string, mayUnderline = true) =>
    (mayUnderline && SETEXT_UNDERLINE_PATTERN.test(line)) ||
    needsWholeHeading(atxHeadingText(line));
  // Only a line right after paragraph text can underline it; elsewhere "---" is a thematic break.
  let afterContentLine = false;
  // A code span can wrap lines, so raw HTML a line's spans seem to hide is rechecked per paragraph.
  let paragraphStart = 0;
  let paragraphHasHtml = false;
  let paragraphHasTag = false;
  let paragraphHasAnchor = false;
  let paragraphHasId = false;
  let paragraphEndsWithId = false;
  let inCode = false;
  let previousLine = "";
  for (const line of source.split("\n")) {
    const match: RegExpExecArray | null =
      hasFences && (!fence || line.includes(fence)) ? FENCE_PATTERN.exec(line) : null;
    const opener: string | undefined = match && /^ {0,3}$/.test(match[1]!) ? match[2] : undefined;
    // An insight's fences are left to the renderer, which quotes them.
    const isFencedCode = fence !== null && insightIndent === null;
    const mayUnderline = afterContentLine;
    afterContentLine = false;
    if (fence !== null) {
      const closer =
        match &&
        match[2]!.startsWith(fence) &&
        BLANK_LINE_PATTERN.test(match[1]!) &&
        BLANK_LINE_PATTERN.test(line.slice(match[0].length));
      // The scan doesn't track list depth. An indented fence can be a closer
      // for a missed opener, or end at a deeper closer or an outdent.
      if (
        (fenceIndent > 0 && /^ *[^ \t]/.test(line.slice(0, fenceIndent))) ||
        (fenceIndent >= 2 && (list === "fence" || (list === "item" && closer && !opener)))
      ) {
        const rest = source.slice(lineStart);
        if (
          HTML_BLOCK_PATTERN.test(rest) ||
          UNCLOSED_HTML_PATTERN.test(rest) ||
          closesAcrossBlocks(rest)
        )
          return null;
        mayHaveHtml ||= rest.includes("<");
        mayHaveHtmlId ||= HTML_ID_PATTERN.test(rest.replace(QUOTE_MARKERS_PATTERN, ""));
        for (const restLine of rest.split("\n")) {
          if (headingNeedsWholeDocument(restLine)) return null;
        }
        break;
      }
      if (opener && closer) fence = null;
    } else if (insightIndent !== null && INSIGHT_CLOSE_PATTERN.exec(line)?.[1] === insightIndent) {
      insightIndent = null;
      afterBlankLine = false;
    } else if (BLANK_LINE_PATTERN.test(line)) {
      afterBlankLine = true;
    } else {
      if (
        afterBlankLine &&
        insightIndent === null &&
        lineStart > blockStart &&
        !continuesBlock(line) &&
        // A block starting with a BOM would treat it as the document's leading one.
        !line.startsWith("\ufeff")
      ) {
        if (finishedBlocks === null) {
          finishedBlocks = base ? [...base.finishedBlocks] : [];
        }
        finishedBlocks.push(source.slice(blockStart, lineStart));
        blockStart = lineStart;
        checkpointStart = lineStart;
        keysSinceCheckpoint.length = 0;
        checkpointMayHaveHtml = mayHaveHtml;
        checkpointMayHaveHtmlId = mayHaveHtmlId;
        checkpointEarlierAnchor = earlierAnchor;
      }
      // A trailing dash below a dash item starts its sibling. Keep the whole document for
      // possible raw HTML, whose ids can change the slugs of earlier headings.
      const opensEmptyItem =
        lineStart + line.length === source.length &&
        !mayHaveHtml &&
        /^-[ \t]*$/.test(line) &&
        /^-(?:[ \t]|$)/.test(previousLine);
      if (headingNeedsWholeDocument(line, mayUnderline && !opensEmptyItem)) return null;
      if (UNCLOSED_HTML_PATTERN.test(line)) {
        if (UNCLOSED_HTML_PATTERN.test(stripCodeSpans(line))) return null;
        paragraphHasHtml = true;
      }
      if (hasFences || list || LIST_ITEM_PATTERN.test(line)) {
        // An outdent ends a nested fence, but wrapped prose can still belong
        // to the same item until a blank line separates it from the list.
        if (list && /^ ?[^ \t]/.test(line)) list = afterBlankLine ? null : "item";
        if (!list && LIST_ITEM_PATTERN.test(line)) list = "item";
        if (list && match && !opener) list = "fence";
      }
      afterContentLine = opener === undefined;
      afterBlankLine = false;
      const insightOpener = INSIGHT_OPEN_PATTERN.exec(line)?.[1];
      if (insightIndent === null) insightIndent = insightOpener ?? null;
      // The renderer skips an opener that isn't a quote's first line and may open this one instead.
      else if (insightOpener !== undefined && insightOpener !== insightIndent) return null;
      fence = opener ?? null;
      if (opener) fenceIndent = line.indexOf(opener);
    }
    const startsCode = afterContentLine && !list && insightIndent === null;
    inCode = startsCode && (inCode || !mayUnderline) && /^(?: {4}| {0,3}\t)/.test(line);
    if (!isFencedCode && line.includes("<")) {
      if (HTML_BLOCK_PATTERN.test(line)) return null;
      mayHaveHtml = true;
      paragraphHasTag ||= !inCode && /<[a-z]/i.test(line);
      paragraphHasAnchor ||=
        !inCode && (earlierAnchor ? /<\/?a(?![\w:-])/i : /<a(?![\w:-])/i).test(line);
    }
    if (!inCode && paragraphHasTag) {
      paragraphHasId ||=
        HTML_ID_ATTR.test(line) || (paragraphEndsWithId && HTML_EQUALS_LINE_START.test(line));
      paragraphEndsWithId = HTML_ID_LINE_END.test(line);
    }
    if (!afterContentLine || inCode) {
      if (
        paragraphHasHtml &&
        UNCLOSED_HTML_PATTERN.test(stripCodeSpans(source.slice(paragraphStart, lineStart)))
      )
        return null;
      if (
        paragraphHasAnchor &&
        closesAcrossBlocks(outsideCode(source.slice(paragraphStart, lineStart)))
      )
        return null;
      mayHaveHtmlId ||= paragraphHasId && hasHtmlId(source.slice(paragraphStart, lineStart));
      paragraphHasHtml = paragraphHasTag = paragraphHasId = paragraphEndsWithId = false;
      paragraphHasAnchor = false;
      paragraphStart = lineStart + line.length + 1;
    }
    lineStart += line.length + 1;
    previousLine = line;
  }
  if (paragraphHasAnchor && closesAcrossBlocks(outsideCode(source.slice(paragraphStart)))) {
    return null;
  }
  mayHaveHtmlId ||= paragraphHasId && hasHtmlId(source.slice(paragraphStart));
  // Raw HTML can supply its own ids, which renumber the slugs the headings were given.
  if (mayHaveHtmlId && (getClonedHeadingKeys()?.size ?? base?.headingKeys.size)) return null;
  const tail = blockStart === 0 ? unscanned : unscanned.slice(blockStart);

  if (checkpointStart > 0 && finishedBlocks !== null) {
    const clonedHeadingKeys = getClonedHeadingKeys();
    if (clonedHeadingKeys !== null) {
      for (const key of keysSinceCheckpoint) {
        clonedHeadingKeys.delete(key);
      }
    }
    const newBlockStart = startOffset + checkpointStart;
    const checkpoint: StreamBlockCheckpoint = {
      prefix: text.slice(0, newBlockStart),
      finishedBlocks,
      headingKeys: clonedHeadingKeys ?? base?.headingKeys ?? EMPTY_HEADING_KEYS,
      mayHaveHtml: checkpointMayHaveHtml,
      mayHaveHtmlId: checkpointMayHaveHtmlId,
      earlierAnchor: checkpointEarlierAnchor,
    };
    return {
      blocks: { finished: finishedBlocks, finishedLength: newBlockStart, tail },
      checkpoint,
    };
  }
  return {
    blocks: {
      finished: base?.finishedBlocks ?? EMPTY_FINISHED_BLOCKS,
      finishedLength: startOffset,
      tail,
    },
    checkpoint: base,
  };
}

// The cut is only valid while the line after it still starts a new block, which streaming can undo.
function findMatchingCheckpoint(text: string): number {
  let bestIndex = -1;
  let bestLength = 0;
  for (let index = streamCheckpoints.length - 1; index >= 0; index--) {
    const { prefix } = streamCheckpoints[index]!;
    if (
      prefix.length > bestLength &&
      text.length > prefix.length &&
      text.charCodeAt(0) === prefix.charCodeAt(0) &&
      text.charCodeAt(prefix.length - 1) === prefix.charCodeAt(prefix.length - 1) &&
      // Slice + strict equality uses V8's SIMD memcmp and avoids startsWith's scalar scan.
      text.slice(0, prefix.length) === prefix
    ) {
      const firstNewline = text.indexOf("\n", prefix.length);
      const firstLine = text.slice(prefix.length, firstNewline === -1 ? undefined : firstNewline);
      if (
        !BLANK_LINE_PATTERN.test(firstLine) &&
        !continuesBlock(firstLine) &&
        !firstLine.startsWith("\ufeff")
      ) {
        bestIndex = index;
        bestLength = prefix.length;
      }
    }
  }
  return bestIndex;
}

/**
 * Cuts Markdown at blank lines that close every open block, preserving a stable `finished` prefix
 * array across streaming chunks until the next block closes.
 */
export function splitMarkdownStreamBlocks(text: string): MarkdownStreamBlocks | null {
  const matchIndex = findMatchingCheckpoint(text);
  const matched = matchIndex === -1 ? null : streamCheckpoints[matchIndex]!;
  const result = scanMarkdownBlocks(text, matched);
  if (result === null) return null;
  if (result.checkpoint !== null && result.checkpoint !== matched) {
    saveStreamCheckpoint(matchIndex, result.checkpoint);
  }
  return result.blocks;
}

/**
 * Cuts Markdown at blank lines that close every open block, so each piece renders exactly as it
 * would inside the whole text. Returns null when the text uses syntax that spans blocks, such as
 * headings with the same slug, whose ids are numbered across the whole text.
 */
export function splitMarkdownBlocks(text: string): string[] | null {
  const split = splitMarkdownStreamBlocks(text);
  return split === null ? null : [...split.finished, split.tail];
}

// A fence's info string cannot hold a backtick: "```src/a.ts```" is a code span.
const FENCE_OPENER = /^```(?![^`\n]*`)/;

/**
 * Whether `source` is one code fence and nothing else, closed or still being written. False when
 * only a parse can tell, as with text after a second run of backticks.
 */
export function isMarkdownCodeFence(source: string): boolean {
  if (!FENCE_OPENER.test(source)) return false;
  const closer = source.indexOf("```", 3);
  return closer === -1 || source.slice(closer + 3).trim() === "";
}

const MAX_FOLDED_STREAMS = 8;

interface FoldedBlocks<Block, Finished> {
  readonly sources: ReadonlyArray<string>;
  /** Null when a block has to be prepared with the rest of the text. */
  readonly blocks: ReadonlyArray<Block> | null;
  readonly finished: Finished | null;
}

/**
 * Prepares a growing reply block by block. `block` runs once for each finished block and `join`
 * once for each set of them, so an update that only appends costs what the caller does with
 * `tail`. Returns null when the text has to be prepared whole: it uses syntax that spans blocks,
 * or `block` or `join` returned null because what they prepare does.
 */
export function createMarkdownBlockFold<Block extends object, Finished extends object>(
  block: (source: string) => Block | null,
  join: (blocks: ReadonlyArray<Block>) => Finished | null,
): (markdown: string) => { readonly finished: Finished; readonly tail: string } | null {
  // Least recently used first.
  const streams: Array<FoldedBlocks<Block, Finished>> = [];
  return (markdown) => {
    const split = splitMarkdownStreamBlocks(markdown);
    if (split === null) return null;
    const sources = split.finished;
    let index = streams.findIndex((stream) => stream.sources === sources);
    if (index === -1) {
      // The longest stream these blocks extend already holds its blocks.
      streams.forEach((stream, at) => {
        const known = stream.sources;
        if (
          known.length <= sources.length &&
          known.length > (streams[index]?.sources.length ?? -1) &&
          known.every((source, position) => source === sources[position])
        ) {
          index = at;
        }
      });
    }
    let stream = index === -1 ? undefined : streams.splice(index, 1)[0]!;
    if (stream?.sources !== sources) {
      let blocks: Array<Block> | null = null;
      if (stream === undefined || stream.blocks !== null) {
        blocks = stream?.blocks?.slice() ?? [];
        for (let position = blocks.length; blocks && position < sources.length; position += 1) {
          const prepared = block(sources[position]!);
          if (prepared === null) blocks = null;
          else blocks.push(prepared);
        }
      }
      stream = { sources, blocks, finished: blocks && join(blocks) };
      if (streams.length >= MAX_FOLDED_STREAMS) streams.shift();
    }
    streams.push(stream);
    return stream.finished && { finished: stream.finished, tail: split.tail };
  };
}
