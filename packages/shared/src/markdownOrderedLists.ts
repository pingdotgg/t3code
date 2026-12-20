import { asciiDigit, markdownLineEnding, markdownSpace } from "micromark-util-character";
import type {
  Code,
  Construct,
  Effects,
  Event,
  Extension,
  State,
  TokenType,
  TokenizeContext,
  Tokenizer,
} from "micromark-util-types";
import type { Processor } from "unified";

const MAX_LIST_VALUE_DIGITS = 9;
const MAX_LABEL_LINE_LENGTH = 160;
const MAX_SINGLE_ITEM_START = 999;
const MAX_LOOKAHEAD_LINES = 12;

const CODE_CLOSE_PAREN = 41;
const CODE_DOT = 46;
const CODE_DIGIT_ONE = 49;
const CODE_HASH = 35;
const CODE_GT = 62;
const CODE_BACKTICK = 96;
const CODE_TILDE = 126;

interface OrderedListContainerState {
  type?: "listOrdered" | undefined;
  marker?: number | undefined;
  size?: number | undefined;
  initialBlankLine?: boolean | undefined;
  furtherBlankLines?: boolean | undefined;
  _closeFlow?: boolean | undefined;
}

function isBoldLabelLine(trimmed: string): boolean {
  if (trimmed.length > MAX_LABEL_LINE_LENGTH) return false;
  for (const marker of ["**", "__"] as const) {
    if (!trimmed.startsWith(marker)) continue;
    const bodyEnd = trimmed.endsWith(`${marker}:`)
      ? trimmed.length - marker.length - 1
      : trimmed.endsWith(marker)
        ? trimmed.length - marker.length
        : -1;
    if (bodyEnd <= marker.length) continue;
    const body = trimmed.slice(marker.length, bodyEnd);
    if (body.trim().length > 0 && !body.includes(marker)) {
      return true;
    }
  }
  return false;
}

function isLabelOrLeadInLine(rawLine: string): boolean {
  const trimmed = rawLine.trim();
  if (trimmed.length === 0) return false;
  if (isBoldLabelLine(trimmed)) return true;
  const unwrapped = trimmed.replace(/(?:\*\*|__|\*|_)+$/, "");
  return unwrapped.length >= 2 && unwrapped.endsWith(":") && /\S/.test(unwrapped.slice(0, -1));
}

function findPrecedingFlowLine(context: TokenizeContext, currentLine: number): string | undefined {
  for (let index = context.events.length - 1; index >= 0; index -= 1) {
    const event = context.events[index];
    if (!event) continue;
    if (event[0] === "exit" && event[1].type === "chunkFlow") {
      return event[1].start.line === currentLine - 1 ? context.sliceSerialize(event[1]) : undefined;
    }
  }
  return undefined;
}

function hasListItemPrefixOnLine(events: ReadonlyArray<Event>, line: number): boolean {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (!event) continue;
    if (event[1].start.line < line) return false;
    if (event[0] === "enter" && event[1].type === "listItemPrefix") return true;
  }
  return false;
}

function countBlockQuotesOnLine(events: ReadonlyArray<Event>, line: number): number {
  let depth = 0;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (!event) continue;
    if (event[1].start.line < line) break;
    if (event[0] === "enter" && event[1].type === "blockQuotePrefix") depth += 1;
  }
  return depth;
}

function consumeSpaces(effects: Effects, ok: State, type: TokenType, max?: number): State {
  let size = 0;
  return start;

  function start(code: Code): State | undefined {
    if (markdownSpace(code) && (max === undefined || size < max)) {
      effects.enter(type);
      return inside(code);
    }
    return ok(code);
  }

  function inside(code: Code): State | undefined {
    if (markdownSpace(code) && (max === undefined || ++size < max)) {
      effects.consume(code);
      return inside;
    }
    effects.exit(type);
    return ok(code);
  }
}

const blankLineConstruct: Construct = {
  partial: true,
  tokenize(effects, ok, nok) {
    return consumeSpaces(
      effects,
      (code) => (code === null || markdownLineEnding(code) ? ok(code) : nok(code)),
      "linePrefix",
    );
  },
};

const listItemPrefixWhitespaceConstruct: Construct = {
  partial: true,
  tokenize(effects, ok, nok) {
    const self = this;
    const disabled = self.parser.constructs.disable.null ?? [];
    const max = disabled.includes("codeIndented") ? undefined : 5;
    return consumeSpaces(effects, afterPrefix, "listItemPrefixWhitespace", max);

    function afterPrefix(code: Code): State | undefined {
      const tail = self.events[self.events.length - 1];
      return !markdownSpace(code) && tail && tail[1].type === "listItemPrefixWhitespace"
        ? ok(code)
        : nok(code);
    }
  },
};

const indentConstruct: Construct = {
  partial: true,
  tokenize(effects, ok, nok) {
    const self = this;
    const state = self.containerState as OrderedListContainerState;
    const targetSize = state.size ?? 0;
    return consumeSpaces(effects, afterPrefix, "listItemIndent", targetSize + 1);

    function afterPrefix(code: Code): State | undefined {
      const tail = self.events[self.events.length - 1];
      return tail &&
        tail[1].type === "listItemIndent" &&
        tail[2].sliceSerialize(tail[1], true).length === targetSize
        ? ok(code)
        : nok(code);
    }
  },
};

function createConsecutiveItemCheck(
  expectedNumber: number,
  expectedMarker: number,
  blockquoteDepth: number,
  itemColumn: number,
): Construct {
  return {
    partial: true,
    tokenize(effects, ok, nok) {
      const self = this;
      let linesScanned = 0;
      let sawBlankLine = false;
      let seenBlockQuotes = 0;
      let quoteSpaces = 0;
      let candidateColumn = 1;
      let candidateDigits = "";

      return start;

      function start(code: Code): State | undefined {
        effects.enter("data");
        return skipRestOfLine(code);
      }

      function fail(code: Code): State | undefined {
        effects.exit("data");
        return nok(code);
      }

      function succeed(code: Code): State | undefined {
        effects.exit("data");
        return ok(code);
      }

      function skipRestOfLine(code: Code): State | undefined {
        if (code === null) return fail(code);
        if (markdownLineEnding(code)) {
          if (linesScanned >= MAX_LOOKAHEAD_LINES) return fail(code);
          effects.consume(code);
          linesScanned += 1;
          seenBlockQuotes = 0;
          quoteSpaces = 0;
          return matchBlockQuotes;
        }
        effects.consume(code);
        return skipRestOfLine;
      }

      function matchBlockQuotes(code: Code): State | undefined {
        if (seenBlockQuotes >= blockquoteDepth) {
          return skipLeadingSpaces(code);
        }
        if (markdownSpace(code) && quoteSpaces < 3) {
          quoteSpaces += 1;
          effects.consume(code);
          return matchBlockQuotes;
        }
        if (code === CODE_GT) {
          seenBlockQuotes += 1;
          quoteSpaces = 0;
          effects.consume(code);
          return afterBlockQuoteMarker;
        }
        return fail(code);
      }

      function afterBlockQuoteMarker(code: Code): State | undefined {
        if (markdownSpace(code)) {
          effects.consume(code);
          return matchBlockQuotes;
        }
        return matchBlockQuotes(code);
      }

      function skipLeadingSpaces(code: Code): State | undefined {
        if (markdownSpace(code)) {
          effects.consume(code);
          return skipLeadingSpaces;
        }
        if (code === null) return fail(code);
        if (markdownLineEnding(code)) {
          sawBlankLine = true;
          return skipRestOfLine(code);
        }
        candidateColumn = self.now().column;
        if (
          asciiDigit(code) &&
          candidateColumn >= itemColumn - 3 &&
          candidateColumn <= itemColumn + 3
        ) {
          candidateDigits = "";
          return readDigits(code);
        }
        return rejectOrContinueLine(code);
      }

      function readDigits(code: Code): State | undefined {
        if (code !== null && asciiDigit(code) && candidateDigits.length < MAX_LIST_VALUE_DIGITS) {
          candidateDigits += String.fromCharCode(code);
          effects.consume(code);
          return readDigits;
        }
        if (
          code === expectedMarker &&
          candidateDigits.length > 0 &&
          Number.parseInt(candidateDigits, 10) === expectedNumber
        ) {
          effects.consume(code);
          return expectMarkerSpace;
        }
        return rejectOrContinueLine(code);
      }

      function expectMarkerSpace(code: Code): State | undefined {
        if (!markdownSpace(code)) return rejectOrContinueLine(code);
        effects.consume(code);
        return expectNonBlankAfterMarker;
      }

      function expectNonBlankAfterMarker(code: Code): State | undefined {
        if (markdownSpace(code)) {
          effects.consume(code);
          return expectNonBlankAfterMarker;
        }
        if (code === null || markdownLineEnding(code)) {
          return rejectOrContinueLine(code);
        }
        return succeed(code);
      }

      function rejectOrContinueLine(code: Code): State | undefined {
        // Stop once a blank line is followed by an unindented non-matching block.
        if (sawBlankLine && candidateColumn <= itemColumn) {
          return fail(code);
        }
        if (
          candidateColumn <= itemColumn &&
          (code === CODE_HASH || code === CODE_BACKTICK || code === CODE_TILDE || code === CODE_GT)
        ) {
          return fail(code);
        }
        return skipRestOfLine(code);
      }
    },
  };
}

const tokenizeOrderedListContinuation: Tokenizer = function (effects, ok, nok) {
  const self = this;
  const state = self.containerState as OrderedListContainerState;
  state._closeFlow = undefined;
  return effects.check(blankLineConstruct, onBlank, notBlank);

  function onBlank(code: Code): State | undefined {
    state.furtherBlankLines = state.furtherBlankLines || state.initialBlankLine;
    return consumeSpaces(effects, ok, "listItemIndent", (state.size ?? 0) + 1)(code);
  }

  function notBlank(code: Code): State | undefined {
    if (state.furtherBlankLines || !markdownSpace(code)) {
      state.furtherBlankLines = undefined;
      state.initialBlankLine = undefined;
      return notInCurrentItem(code);
    }
    state.furtherBlankLines = undefined;
    state.initialBlankLine = undefined;
    return effects.attempt(indentConstruct, ok, notInCurrentItem)(code);
  }

  function notInCurrentItem(code: Code): State | undefined {
    state._closeFlow = true;
    self.interrupt = undefined;
    const disabled = self.parser.constructs.disable.null ?? [];
    return consumeSpaces(
      effects,
      effects.attempt(orderedListInterruptConstruct, ok, nok),
      "linePrefix",
      disabled.includes("codeIndented") ? undefined : 4,
    )(code);
  }
};

const tokenizeOrderedListStart: Tokenizer = function (effects, ok, nok) {
  const self = this;
  const state = self.containerState as OrderedListContainerState;
  const opening = !state.type;
  const previousMarker = state.marker;
  const previousSize = state.size;
  const previousInitialBlankLine = state.initialBlankLine;
  const tail = self.events[self.events.length - 1];
  let initialSize =
    tail && tail[1].type === "linePrefix" ? tail[2].sliceSerialize(tail[1], true).length : 0;
  let size = 0;
  let valueText = "";
  let markerCode = 0;
  let startLine = 0;
  let itemColumn = 1;

  return start;

  function abort(code: Code): State | undefined {
    if (opening) {
      state.type = undefined;
      state.marker = previousMarker;
      state.size = previousSize;
      state.initialBlankLine = previousInitialBlankLine;
    }
    return nok(code);
  }

  function start(code: Code): State | undefined {
    if (!asciiDigit(code)) return abort(code);
    // Built-in CommonMark list owns non-interrupting starts and `1.` / `1)`.
    if (opening && !self.interrupt) return abort(code);
    if (!opening && state.type !== "listOrdered") return abort(code);

    startLine = self.now().line;
    itemColumn = self.now().column;
    if (opening && hasListItemPrefixOnLine(self.events, startLine)) {
      return abort(code);
    }

    if (opening) {
      state.type = "listOrdered";
      effects.enter("listOrdered", { _container: true });
    }
    effects.enter("listItemPrefix");
    effects.enter("listItemValue");
    return inside(code);
  }

  function inside(code: Code): State | undefined {
    if (code !== null && asciiDigit(code) && ++size <= MAX_LIST_VALUE_DIGITS) {
      valueText += String.fromCharCode(code);
      effects.consume(code);
      return inside;
    }
    if (
      size === 0 ||
      (self.interrupt && size === 1 && valueText.charCodeAt(0) === CODE_DIGIT_ONE)
    ) {
      return abort(code);
    }
    const matchesMarker = state.marker
      ? code === state.marker
      : code === CODE_CLOSE_PAREN || code === CODE_DOT;
    if (matchesMarker && code !== null) {
      markerCode = code;
      effects.exit("listItemValue");
      return atMarker(code);
    }
    return abort(code);
  }

  function atMarker(code: number): State | undefined {
    effects.enter("listItemMarker");
    effects.consume(code);
    effects.exit("listItemMarker");
    state.marker = state.marker || code;
    return effects.check(
      blankLineConstruct,
      self.interrupt ? abort : onBlank,
      effects.attempt(listItemPrefixWhitespaceConstruct, endOfPrefix, otherPrefix),
    );
  }

  function onBlank(code: Code): State | undefined {
    state.initialBlankLine = true;
    initialSize += 1;
    return endOfPrefix(code);
  }

  function otherPrefix(code: Code): State | undefined {
    if (markdownSpace(code)) {
      effects.enter("listItemPrefixWhitespace");
      effects.consume(code);
      effects.exit("listItemPrefixWhitespace");
      return endOfPrefix;
    }
    return abort(code);
  }

  function endOfPrefix(code: Code): State | undefined {
    state.size = initialSize + self.sliceSerialize(effects.exit("listItemPrefix"), true).length;
    if (!self.interrupt) {
      return ok(code);
    }

    const startNumber = Number.parseInt(valueText, 10);
    const precedingLine = findPrecedingFlowLine(self, startLine);
    if (
      startNumber <= MAX_SINGLE_ITEM_START &&
      precedingLine !== undefined &&
      isLabelOrLeadInLine(precedingLine)
    ) {
      return ok(code);
    }

    const blockquoteDepth = countBlockQuotesOnLine(self.events, startLine);
    return effects.check(
      createConsecutiveItemCheck(startNumber + 1, markerCode, blockquoteDepth, itemColumn),
      ok,
      abort,
    )(code);
  }
};

const orderedListInterruptConstruct: Construct = {
  name: "orderedListInterrupt",
  tokenize: tokenizeOrderedListStart,
  continuation: {
    tokenize: tokenizeOrderedListContinuation,
  },
  exit(effects) {
    const state = this.containerState as OrderedListContainerState;
    if (state.type) {
      effects.exit(state.type);
    }
  },
};

const orderedListInterruptExtension: Extension = {
  document: {
    48: orderedListInterruptConstruct,
    49: orderedListInterruptConstruct,
    50: orderedListInterruptConstruct,
    51: orderedListInterruptConstruct,
    52: orderedListInterruptConstruct,
    53: orderedListInterruptConstruct,
    54: orderedListInterruptConstruct,
    55: orderedListInterruptConstruct,
    56: orderedListInterruptConstruct,
    57: orderedListInterruptConstruct,
  },
};

/**
 * CommonMark only lets ordered lists starting at `1.` interrupt a paragraph, so AI lists
 * split across headings like `**7 Quick Wins**\n4. ...` collapse into prose. Allow non-`1.`
 * ordered lists to interrupt after a label/lead-in line or when `N+1` follows.
 */
function attachOrderedListInterruption(this: Processor) {
  (this.data().micromarkExtensions ??= []).push(orderedListInterruptExtension);
}

export const remarkOrderedListInterruption = attachOrderedListInterruption;
