import { githubHeadingSlug } from "./markdownFragments";

// Footnotes, container directives and display math can tie blocks together.
const DOCUMENT_WIDE_SYNTAX = /^ {0,3}(?::::|\$\$|\\\[)|\[\^/m;
// So can a raw HTML block, which is only code when a fence holds it.
const HTML_BLOCK_PATTERN = /^ {0,3}<[A-Za-z!?/]/m;
// Link definitions apply document-wide, even inside quotes or list items and with multiline labels.
const REFERENCE_DEFINITION_PATTERN =
  /^[ \t]*(?:(?:>|[-*+](?=[ \t])|\d{1,9}[.)](?=[ \t]))[ \t]*)*\[(?:\\[\s\S]|[^[\]\\])+\]:/m;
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
// An ATX heading, also inside a list item or blockquote; group 1 is its text.
const ATX_HEADING_PATTERN =
  /^(?:[ \t]*(?:>|[-*+](?=[ \t])|\d{1,9}[.)](?=[ \t])))*[ \t]*#{1,6}(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
// Setext headings may span a paragraph and containers, so leave their parsing to the renderer.
const SETEXT_UNDERLINE_PATTERN =
  /^(?:[ \t]*(?:>|[-*+](?=[ \t])|\d{1,9}[.)](?=[ \t])))*[ \t]*(?:=+|-+)[ \t]*$/;

interface OpenFenceScanState {
  /** Scanned prefix of the open fence from `prefix.length` through its last `\n`. */
  readonly tailPrefix: string;
  readonly fence: string;
  readonly info: string;
  readonly bodyOffset: number;
}

// The finished blocks of a streamed reply, so the next chunk only rescans from the last block start.
interface StreamBlockCheckpoint {
  readonly prefix: string;
  readonly finishedBlocks: ReadonlyArray<string>;
  readonly headingKeys: ReadonlySet<string>;
  readonly hadFormattedHeading: boolean;
  readonly mayHaveHtml: boolean;
  readonly openFence: OpenFenceScanState | null;
}

const MAX_CACHED_STREAMS = 8;
const MAX_CACHED_PREFIX_CHARS = 512_000;
const EMPTY_FINISHED_BLOCKS: ReadonlyArray<string> = [];
const EMPTY_HEADING_KEYS: ReadonlySet<string> = new Set();
const streamCheckpoints: Array<StreamBlockCheckpoint> = [];
let cachedPrefixChars = 0;

export interface OpenCodeFenceTail {
  /** Opening fence marker, e.g. "```" or "~~~". */
  readonly fence: string;
  /** Info string on the opening line after the fence marker. */
  readonly info: string;
  /** Character offset within `tail` where the code body begins (after the opening `\n`). */
  readonly bodyOffset: number;
}

export interface MarkdownStreamBlocks {
  /** Completed prefix blocks; keeps its array identity across ticks until another block closes. */
  readonly finished: ReadonlyArray<string>;
  /** Character offset where `tail` begins in the full text. */
  readonly finishedLength: number;
  /** The active tail block still receiving streamed text. */
  readonly tail: string;
  /** Present when `tail` is a column-0 unclosed code fence with a complete opening line. */
  readonly openCodeFence?: OpenCodeFenceTail | undefined;
}

function checkpointSize(checkpoint: StreamBlockCheckpoint): number {
  return checkpoint.prefix.length + (checkpoint.openFence?.tailPrefix.length ?? 0);
}

function saveStreamCheckpoint(replacedIndex: number, next: StreamBlockCheckpoint) {
  if (replacedIndex !== -1) {
    cachedPrefixChars -= checkpointSize(streamCheckpoints.splice(replacedIndex, 1)[0]!);
  }
  const stored =
    checkpointSize(next) > MAX_CACHED_PREFIX_CHARS && next.openFence !== null
      ? { ...next, openFence: null }
      : next;
  const size = checkpointSize(stored);
  if (size === 0 || size > MAX_CACHED_PREFIX_CHARS) return;
  while (
    streamCheckpoints.length >= MAX_CACHED_STREAMS ||
    cachedPrefixChars + size > MAX_CACHED_PREFIX_CHARS
  ) {
    cachedPrefixChars -= checkpointSize(streamCheckpoints.shift()!);
  }
  streamCheckpoints.push(stored);
  cachedPrefixChars += size;
}

// An odd run of backslashes escapes one backtick of an opening run; a closing run is never escaped.
function stripCodeSpans(line: string): string {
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
    from = spanEnd;
  }
  return kept + line.slice(from);
}

interface ScanResult {
  readonly blocks: MarkdownStreamBlocks;
  readonly checkpoint: StreamBlockCheckpoint | null;
}

function scanMarkdownBlocks(text: string, base: StreamBlockCheckpoint | null): ScanResult | null {
  const startOffset = base?.prefix.length ?? 0;
  const source = startOffset === 0 ? text : text.slice(startOffset);
  // remark-parse strips a leading BOM before recognizing the first heading.
  if (
    (startOffset === 0 && source.startsWith("\ufeff")) ||
    source.includes("\r") ||
    DOCUMENT_WIDE_SYNTAX.test(source) ||
    REFERENCE_DEFINITION_PATTERN.test(source)
  ) {
    return null;
  }

  let finishedBlocks: Array<string> | null = null;
  let blockStart = 0;
  let lineStart = 0;
  const hasFences = source.includes("```") || source.includes("~~~");
  let fence: string | null = null;
  let fenceIndent = 0;
  let openFenceBlockStart = -1;
  let openFenceInfo = "";
  let openFenceBodyOffset = 0;
  let list: "item" | "fence" | null = null;
  let afterBlankLine = false;
  let insightIndent: string | null = null;
  let headingKeys: Set<string> | null = null;
  let hadFormattedHeading = base?.hadFormattedHeading ?? false;
  let checkpointStart = 0;
  let checkpointHadFormattedHeading = hadFormattedHeading;
  // Whether a "<" sits outside code fences, where it may be raw HTML.
  let mayHaveHtml = base?.mayHaveHtml ?? false;
  let checkpointMayHaveHtml = mayHaveHtml;
  const keysSinceCheckpoint: Array<string> = [];

  const getClonedHeadingKeys = (): Set<string> | null => headingKeys;

  const needsWholeHeading = (headingText: string | undefined) => {
    if (headingText === undefined) return false;
    // Simple code and bold identifiers keep the same slug because it drops backticks and stars.
    const remainingSyntax = headingText.replace(/`[\w.-]+`|\*\*[a-zA-Z0-9.-]+\*\*/g, "x");
    if (remainingSyntax !== headingText) hadFormattedHeading = true;
    if (/[`*_~[\]<&\\!$]|:(?!\s|$)/.test(remainingSyntax)) return true;
    const key = githubHeadingSlug(headingText);
    if (!key) return false;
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
    needsWholeHeading(ATX_HEADING_PATTERN.exec(line)?.[1]);
  // Only a line right after paragraph text can underline it; elsewhere "---" is a thematic break.
  let afterContentLine = false;
  // A code span can wrap lines, so raw HTML a line's spans seem to hide is rechecked per paragraph.
  let paragraphStart = 0;
  let paragraphHasHtml = false;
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
        if (HTML_BLOCK_PATTERN.test(rest) || UNCLOSED_HTML_PATTERN.test(rest)) return null;
        mayHaveHtml ||= rest.includes("<");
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
        checkpointHadFormattedHeading = hadFormattedHeading;
        checkpointMayHaveHtml = mayHaveHtml;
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
      if (hasFences) {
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
      if (opener) {
        fenceIndent = line.indexOf(opener);
        if (
          fenceIndent === 0 &&
          insightIndent === null &&
          list === null &&
          lineStart === blockStart &&
          lineStart + line.length < source.length
        ) {
          openFenceBlockStart = blockStart;
          openFenceInfo = line.slice(opener.length);
          openFenceBodyOffset = line.length + 1;
        } else {
          openFenceBlockStart = -1;
        }
      }
    }
    if (!isFencedCode && line.includes("<")) {
      if (HTML_BLOCK_PATTERN.test(line)) return null;
      mayHaveHtml = true;
    }
    if (!afterContentLine) {
      if (
        paragraphHasHtml &&
        UNCLOSED_HTML_PATTERN.test(stripCodeSpans(source.slice(paragraphStart, lineStart)))
      )
        return null;
      paragraphHasHtml = false;
      paragraphStart = lineStart + line.length + 1;
    }
    lineStart += line.length + 1;
    previousLine = line;
  }
  // Raw HTML can supply its own ids, which renumber the slugs the formatted headings were given.
  if (hadFormattedHeading && mayHaveHtml) return null;
  const tail = blockStart === 0 ? source : source.slice(blockStart);
  const openCodeFence: OpenCodeFenceTail | undefined =
    fence !== null &&
    fenceIndent === 0 &&
    insightIndent === null &&
    list === null &&
    openFenceBlockStart === blockStart &&
    openFenceBodyOffset > 0 &&
    !tail.includes("\0")
      ? { fence, info: openFenceInfo, bodyOffset: openFenceBodyOffset }
      : undefined;
  const openFenceState: OpenFenceScanState | null =
    openCodeFence !== undefined
      ? {
          tailPrefix: tail.slice(0, tail.lastIndexOf("\n") + 1),
          fence: openCodeFence.fence,
          info: openCodeFence.info,
          bodyOffset: openCodeFence.bodyOffset,
        }
      : null;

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
      hadFormattedHeading: checkpointHadFormattedHeading,
      mayHaveHtml: checkpointMayHaveHtml,
      openFence: openFenceState,
    };
    return {
      blocks: {
        finished: finishedBlocks,
        finishedLength: newBlockStart,
        tail,
        ...(openCodeFence !== undefined ? { openCodeFence } : {}),
      },
      checkpoint,
    };
  }
  const checkpoint: StreamBlockCheckpoint | null =
    openFenceState !== null
      ? {
          prefix: base?.prefix ?? "",
          finishedBlocks: base?.finishedBlocks ?? EMPTY_FINISHED_BLOCKS,
          headingKeys: base?.headingKeys ?? EMPTY_HEADING_KEYS,
          hadFormattedHeading: base?.hadFormattedHeading ?? false,
          mayHaveHtml: base?.mayHaveHtml ?? false,
          openFence: openFenceState,
        }
      : base;
  return {
    blocks: {
      finished: base?.finishedBlocks ?? EMPTY_FINISHED_BLOCKS,
      finishedLength: startOffset,
      tail,
      ...(openCodeFence !== undefined ? { openCodeFence } : {}),
    },
    checkpoint,
  };
}

function tryExtendOpenFence(text: string, matched: StreamBlockCheckpoint): ScanResult | null {
  const open = matched.openFence;
  if (open === null) return null;
  const startOffset = matched.prefix.length;
  const scannedEnd = startOffset + open.tailPrefix.length;
  if (
    text.length < scannedEnd ||
    open.tailPrefix.length === 0 ||
    text.charCodeAt(startOffset) !== open.tailPrefix.charCodeAt(0) ||
    text.charCodeAt(scannedEnd - 1) !== open.tailPrefix.charCodeAt(open.tailPrefix.length - 1) ||
    text.slice(startOffset, scannedEnd) !== open.tailPrefix
  ) {
    return null;
  }
  const delta = text.slice(scannedEnd);
  if (
    delta.includes("\r") ||
    delta.includes("\0") ||
    delta.includes("]:") ||
    DOCUMENT_WIDE_SYNTAX.test(delta) ||
    REFERENCE_DEFINITION_PATTERN.test(delta)
  ) {
    return null;
  }
  if (delta.includes(open.fence)) {
    for (const line of delta.split("\n")) {
      if (!line.includes(open.fence)) continue;
      const match = FENCE_PATTERN.exec(line);
      if (
        match &&
        /^ {0,3}$/.test(match[1]!) &&
        match[2]!.startsWith(open.fence) &&
        BLANK_LINE_PATTERN.test(line.slice(match[0].length))
      ) {
        return null;
      }
    }
  }
  const lastNewline = delta.lastIndexOf("\n");
  const checkpoint =
    lastNewline === -1
      ? matched
      : {
          ...matched,
          openFence: {
            ...open,
            tailPrefix: text.slice(startOffset, scannedEnd + lastNewline + 1),
          },
        };
  return {
    blocks: {
      finished: matched.finishedBlocks,
      finishedLength: startOffset,
      tail: startOffset === 0 ? text : text.slice(startOffset),
      openCodeFence: {
        fence: open.fence,
        info: open.info,
        bodyOffset: open.bodyOffset,
      },
    },
    checkpoint,
  };
}

// The cut is only valid while the line after it still starts a new block, which streaming can undo.
function findMatchingCheckpoint(text: string): number {
  let bestIndex = -1;
  let bestLength = 0;
  for (let index = streamCheckpoints.length - 1; index >= 0; index--) {
    const { prefix, openFence } = streamCheckpoints[index]!;
    if (prefix.length === 0) {
      if (
        openFence !== null &&
        openFence.tailPrefix.length > bestLength &&
        text.length >= openFence.tailPrefix.length &&
        text.charCodeAt(0) === openFence.tailPrefix.charCodeAt(0) &&
        text.charCodeAt(openFence.tailPrefix.length - 1) ===
          openFence.tailPrefix.charCodeAt(openFence.tailPrefix.length - 1) &&
        text.slice(0, openFence.tailPrefix.length) === openFence.tailPrefix
      ) {
        bestIndex = index;
        bestLength = openFence.tailPrefix.length;
      }
      continue;
    }
    const effectiveLength = prefix.length + (openFence?.tailPrefix.length ?? 0);
    if (
      effectiveLength > bestLength &&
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
        bestLength = effectiveLength;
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
  const result =
    (matched !== null ? tryExtendOpenFence(text, matched) : null) ??
    scanMarkdownBlocks(text, matched);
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
