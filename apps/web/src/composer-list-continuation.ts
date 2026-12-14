import { splitPromptIntoComposerSegments } from "./composer-editor-mentions";

export interface ComposerListEdit {
  start: number;
  end: number;
  replacement: string;
  /** Expanded caret offset after the edit is applied. */
  cursorAfter: number;
}

export type OrderedMarkerStyle =
  | "decimal"
  | "lower-alpha"
  | "upper-alpha"
  | "lower-roman"
  | "upper-roman";

type OrderedListMarker = {
  kind: "ordered";
  indent: string;
  numberText: string;
  delimiter: "." | ")";
  style: OrderedMarkerStyle;
  space: string;
  task: boolean;
};

type ListMarker =
  | OrderedListMarker
  | { kind: "task"; indent: string; bullet: string; space: string }
  | { kind: "bullet"; indent: string; bullet: string; space: string };

interface ParsedListMarker {
  marker: ListMarker;
  markerEnd: number;
  /** Column a nested item must reach to belong to this item. */
  contentColumn: number;
}

interface PositionedListMarker extends ParsedListMarker {
  lineStart: number;
  lineEnd: number;
}

const TASK_CHECKBOX = /^\[[ xX]\]((?:[ \t]+)|\s*$)/;

// CommonMark ordered markers allow at most nine digits; Roman markers stop at 39 so
// ordinary words like `mi.`, `di.`, `id.`, or `cm.` never trigger lists.
const MAX_ORDERED_MARKER = 999_999_999;
const MAX_ALPHA_MARKER = 26;
const MAX_ROMAN_MARKER = 39;

const ROMAN_TENS = ["", "x", "xx", "xxx"] as const;
const ROMAN_ONES = ["", "i", "ii", "iii", "iv", "v", "vi", "vii", "viii", "ix"] as const;

function formatRoman(value: number, upper: boolean): string {
  const clamped = Math.max(1, Math.min(MAX_ROMAN_MARKER, value));
  const text = `${ROMAN_TENS[Math.floor(clamped / 10)]!}${ROMAN_ONES[clamped % 10]!}`;
  return upper ? text.toUpperCase() : text;
}

const ROMAN_VALUES = new Map<string, number>(
  Array.from({ length: MAX_ROMAN_MARKER }, (_, index) => [
    formatRoman(index + 1, false),
    index + 1,
  ]),
);

const AMBIGUOUS_ROMAN_BODIES = new Set(["i", "v", "x", "I", "V", "X"]);

const LOWER_MULTI_ROMAN =
  "x{2,3}(?:ix|iv|v?i{0,3})?|x(?:ix|iv|vi{0,3}|i{1,3})|ix|iv|vi{1,3}|i{2,3}";
const UPPER_MULTI_ROMAN = LOWER_MULTI_ROMAN.toUpperCase();
const ORDERED_MARKER_BODY = `(?:\\d{1,9}|${LOWER_MULTI_ROMAN}|${UPPER_MULTI_ROMAN}|[a-zA-Z])`;

export const ORDERED_LIST_INPUT_RULE_REGEX = new RegExp(
  `^(?<marker>${ORDERED_MARKER_BODY}[.)])(?<space>\\s)$`,
);

export const ORDERED_LINE_PREFIX_REGEX = new RegExp(
  `^([ \\t]*)(${ORDERED_MARKER_BODY}[.)])((?:[ \\t]+)|$)`,
);

const ORDERED_MARKER_REST_REGEX = new RegExp(`^(${ORDERED_MARKER_BODY})([.)])((?:[ \\t]+)|\\s*$)`);

const ORDERED_MARKER_EXACT_REGEX = new RegExp(`^(${ORDERED_MARKER_BODY})([.)])$`);

const NESTED_ORDERED_STYLE: Record<OrderedMarkerStyle, OrderedMarkerStyle> = {
  "upper-roman": "upper-alpha",
  "upper-alpha": "decimal",
  decimal: "lower-alpha",
  "lower-alpha": "lower-roman",
  "lower-roman": "decimal",
};

const HTML_LIST_TYPE: Record<OrderedMarkerStyle, string | null> = {
  decimal: null,
  "lower-alpha": "a",
  "upper-alpha": "A",
  "lower-roman": "i",
  "upper-roman": "I",
};

export function isOrderedMarkerText(marker: string): boolean {
  return ORDERED_MARKER_EXACT_REGEX.test(marker);
}

export function defaultOrderedMarkerStyle(body: string): OrderedMarkerStyle {
  if (/^\d+$/.test(body)) return "decimal";
  if (body.length > 1) return body === body.toUpperCase() ? "upper-roman" : "lower-roman";
  if (body === "i") return "lower-roman";
  if (body === "I") return "upper-roman";
  return body === body.toUpperCase() ? "upper-alpha" : "lower-alpha";
}

export function orderedMarkerMatchesStyle(body: string, style: OrderedMarkerStyle): boolean {
  switch (style) {
    case "decimal":
      return /^\d+$/.test(body);
    case "lower-alpha":
      return /^[a-z]$/.test(body);
    case "upper-alpha":
      return /^[A-Z]$/.test(body);
    case "lower-roman":
      return body === body.toLowerCase() && ROMAN_VALUES.has(body);
    case "upper-roman":
      return body === body.toUpperCase() && ROMAN_VALUES.has(body.toLowerCase());
  }
}

export function orderedStyleFromHtmlType(type: unknown): OrderedMarkerStyle {
  switch (type) {
    case "a":
      return "lower-alpha";
    case "A":
      return "upper-alpha";
    case "i":
      return "lower-roman";
    case "I":
      return "upper-roman";
    default:
      return "decimal";
  }
}

export function htmlListTypeForOrderedStyle(style: OrderedMarkerStyle): string | null {
  return HTML_LIST_TYPE[style];
}

export function orderedMarkerValue(body: string, style: OrderedMarkerStyle): number {
  switch (style) {
    case "decimal":
      return Number.parseInt(body, 10);
    case "lower-alpha":
      return body.charCodeAt(0) - 96;
    case "upper-alpha":
      return body.charCodeAt(0) - 64;
    case "lower-roman":
    case "upper-roman":
      return ROMAN_VALUES.get(body.toLowerCase()) ?? 1;
  }
}

function maxOrderedValue(style: OrderedMarkerStyle): number {
  switch (style) {
    case "decimal":
      return MAX_ORDERED_MARKER;
    case "lower-alpha":
    case "upper-alpha":
      return MAX_ALPHA_MARKER;
    case "lower-roman":
    case "upper-roman":
      return MAX_ROMAN_MARKER;
  }
}

function formatOrderedMarkerBody(
  value: number,
  style: OrderedMarkerStyle,
  templateBody?: string,
): string {
  switch (style) {
    case "decimal": {
      const text = String(value);
      return templateBody?.startsWith("0") ? text.padStart(templateBody.length, "0") : text;
    }
    case "lower-alpha":
      return String.fromCharCode(96 + Math.max(1, Math.min(MAX_ALPHA_MARKER, value)));
    case "upper-alpha":
      return String.fromCharCode(64 + Math.max(1, Math.min(MAX_ALPHA_MARKER, value)));
    case "lower-roman":
      return formatRoman(value, false);
    case "upper-roman":
      return formatRoman(value, true);
  }
}

function firstOrderedMarkerBody(style: OrderedMarkerStyle): string {
  return formatOrderedMarkerBody(1, style);
}

export function inferOrderedStyleFromNextBody(
  body: string,
  nextBody: string | undefined,
): OrderedMarkerStyle | null {
  if (!nextBody) return null;
  if (body === "i" && nextBody === "j") return "lower-alpha";
  if (body === "I" && nextBody === "J") return "upper-alpha";
  if ((body === "v" && nextBody === "vi") || (body === "x" && nextBody === "xi")) {
    return "lower-roman";
  }
  if ((body === "V" && nextBody === "VI") || (body === "X" && nextBody === "XI")) {
    return "upper-roman";
  }
  return null;
}

function parseListMarker(line: string): ParsedListMarker | null {
  const indent = line.match(/^[ \t]*/)?.[0] ?? "";
  const rest = line.slice(indent.length);
  const ordered = rest.match(ORDERED_MARKER_REST_REGEX);
  if (ordered && ordered[1] !== undefined && ordered[2] !== undefined) {
    const space = ordered[3] ?? "";
    const checkbox = space === "" ? null : rest.slice(ordered[0].length).match(TASK_CHECKBOX);
    return {
      marker: {
        kind: "ordered",
        indent,
        numberText: ordered[1],
        delimiter: ordered[2] === ")" ? ")" : ".",
        style: defaultOrderedMarkerStyle(ordered[1]),
        space: checkbox ? (checkbox[1] ?? "") : space,
        task: checkbox !== null,
      },
      markerEnd: indent.length + ordered[0].length + (checkbox?.[0].length ?? 0),
      contentColumn: contentColumn(indent, ordered[1].length + 1, space),
    };
  }
  // The checkbox is item content, so a task's content starts after its bullet.
  const task = rest.match(/^([-*+])(\s)\[[ xX]\]((?:[ \t]+)|\s*$)/);
  if (task && task[1] !== undefined && task[2] !== undefined) {
    return {
      marker: { kind: "task", indent, bullet: task[1], space: task[3] ?? "" },
      markerEnd: indent.length + task[0].length,
      contentColumn: contentColumn(indent, 1, task[2]),
    };
  }
  const bullet = rest.match(/^([-*+])((?:[ \t]+)|\s*$)/);
  if (bullet && bullet[1] !== undefined) {
    const space = bullet[2] ?? "";
    return {
      marker: { kind: "bullet", indent, bullet: bullet[1], space },
      markerEnd: indent.length + bullet[0].length,
      contentColumn: contentColumn(indent, 1, space),
    };
  }
  return null;
}

// CommonMark content follows 1-4 columns of padding; wider padding is code, so the content
// column sits one column past the marker.
function contentColumn(indent: string, markerWidth: number, padding: string): number {
  const markerEnd = indentWidth(indent) + markerWidth;
  const space = indentWidth(padding, markerEnd);
  return markerEnd + (space >= 1 && space <= 4 ? space : 1);
}

export function nextOrderedMarkerText(marker: string, style?: OrderedMarkerStyle): string {
  const numberText = marker.slice(0, -1);
  const delimiter = marker.slice(-1);
  const resolvedStyle = style ?? defaultOrderedMarkerStyle(numberText);
  if (resolvedStyle === "decimal") {
    const next = String(Number.parseInt(numberText, 10) + 1).padStart(numberText.length, "0");
    return `${next.length <= 9 ? next : numberText}${delimiter}`;
  }
  const value = orderedMarkerValue(numberText, resolvedStyle);
  const nextValue = value < maxOrderedValue(resolvedStyle) ? value + 1 : value;
  return `${formatOrderedMarkerBody(nextValue, resolvedStyle)}${delimiter}`;
}

function nextMarkerText(marker: ListMarker): string {
  if (marker.kind === "ordered") {
    const next = nextOrderedMarkerText(`${marker.numberText}${marker.delimiter}`, marker.style);
    return `${marker.indent}${next} ${marker.task ? "[ ] " : ""}`;
  }
  if (marker.kind === "task") {
    return `${marker.indent}${marker.bullet} [ ] `;
  }
  return `${marker.indent}${marker.bullet} `;
}

// Markdown tabs advance to the next four-column stop.
function indentWidth(line: string, fromColumn = 0): number {
  let column = fromColumn;
  for (const char of line) {
    if (char === " ") column += 1;
    else if (char === "\t") column += 4 - (column % 4);
    else break;
  }
  return column - fromColumn;
}

function resolveOrderedStyleAtLine(
  value: string,
  lineStart: number,
  lineEnd: number,
  marker: OrderedListMarker,
  tokens: ReturnType<typeof inlineTokenRanges>,
): OrderedMarkerStyle {
  if (!AMBIGUOUS_ROMAN_BODIES.has(marker.numberText)) return marker.style;
  const width = indentWidth(marker.indent);
  const isUpper = marker.numberText === marker.numberText.toUpperCase();
  const matchingRoman: OrderedMarkerStyle = isUpper ? "upper-roman" : "lower-roman";
  let sawMatchingRomanStart = false;

  for (const above of listMarkersAbove(value, lineStart, tokens)) {
    const aboveWidth = indentWidth(above.marker.indent);
    if (aboveWidth < width) break;
    if (aboveWidth > width) continue;
    if (above.marker.kind !== "ordered" || above.marker.delimiter !== marker.delimiter) break;
    if (!AMBIGUOUS_ROMAN_BODIES.has(above.marker.numberText)) {
      if (orderedMarkerMatchesStyle(marker.numberText, above.marker.style)) {
        return above.marker.style;
      }
      break;
    }
    if (above.marker.numberText === (isUpper ? "I" : "i")) {
      sawMatchingRomanStart = true;
    }
  }
  if (sawMatchingRomanStart) return matchingRoman;

  let position = lineEnd;
  let tokenIndex = 0;
  while (position < value.length) {
    const nextLineStart = position + 1;
    const nextBreak = value.indexOf("\n", nextLineStart);
    const nextLineEnd = nextBreak === -1 ? value.length : nextBreak;
    position = nextLineEnd;
    let token = tokens[tokenIndex];
    while (token && token.end <= nextLineStart) {
      tokenIndex += 1;
      token = tokens[tokenIndex];
    }
    if (token && token.start < nextLineStart) continue;

    const nextLine = value.slice(nextLineStart, nextLineEnd);
    const nextWidth = indentWidth(nextLine);
    if (nextLine.trim() === "" || nextWidth < width) break;
    if (nextWidth > width) continue;
    const nextParsed = parseListMarker(nextLine);
    if (nextParsed?.marker.kind === "ordered" && nextParsed.marker.delimiter === marker.delimiter) {
      const inferred = inferOrderedStyleFromNextBody(
        marker.numberText,
        nextParsed.marker.numberText,
      );
      if (inferred) return inferred;
    }
    break;
  }

  return marker.style;
}

function resolveMarkerAtLine(
  value: string,
  lineStart: number,
  lineEnd: number,
  marker: ListMarker,
  tokens: ReturnType<typeof inlineTokenRanges>,
): ListMarker {
  if (marker.kind !== "ordered") return marker;
  const style = resolveOrderedStyleAtLine(value, lineStart, lineEnd, marker, tokens);
  return style === marker.style ? marker : { ...marker, style };
}

function renumberFollowingItems(
  value: string,
  afterLineEnd: number,
  marker: OrderedListMarker,
  tokens: ReturnType<typeof inlineTokenRanges>,
  startExpected = orderedMarkerValue(marker.numberText, marker.style) + 2,
): { end: number; text: string } | null {
  const baseWidth = indentWidth(marker.indent);
  const max = maxOrderedValue(marker.style);
  const parts: string[] = [];
  // Track the original content columns: a tab after a marker can absorb a width change.
  const parents: Array<{ column: number; shift: number }> = [];
  let expected = startExpected;
  let position = afterLineEnd;
  let copiedUntil = afterLineEnd;
  let tokenIndex = 0;
  while (position < value.length && expected <= max) {
    const lineStart = position + 1;
    const nextBreak = value.indexOf("\n", lineStart);
    const lineEnd = nextBreak === -1 ? value.length : nextBreak;
    position = lineEnd;
    let token = tokens[tokenIndex];
    while (token && token.end <= lineStart) {
      tokenIndex += 1;
      token = tokens[tokenIndex];
    }
    // A newline inside a chip does not start a list item.
    if (token && token.start < lineStart) continue;

    const line = value.slice(lineStart, lineEnd);
    const width = indentWidth(line);
    if (line.trim() === "" || width < baseWidth) break;
    while (parents.length && parents[parents.length - 1]!.column > width) parents.pop();
    if (width > baseWidth) {
      const parent = parents.at(-1);
      if (!parent?.shift) continue;
      const indent = line.match(/^[ \t]*/)?.[0] ?? "";
      const moved = " ".repeat(width + parent.shift);
      parts.push(value.slice(copiedUntil, lineStart), moved);
      copiedUntil = lineStart + indent.length;
      const child = parseListMarker(line);
      if (child) {
        const after = parseListMarker(moved + line.slice(indent.length))!;
        parents.push({
          column: child.contentColumn,
          shift: after.contentColumn - child.contentColumn,
        });
      }
      continue;
    }
    const parsed = parseListMarker(line);
    if (
      parsed?.marker.kind !== "ordered" ||
      parsed.marker.delimiter !== marker.delimiter ||
      !orderedMarkerMatchesStyle(parsed.marker.numberText, marker.style)
    ) {
      break;
    }

    const current = parsed.marker;
    const numberStart = lineStart + current.indent.length;
    const numberEnd = numberStart + current.numberText.length;
    const replacement = formatOrderedMarkerBody(expected, marker.style, current.numberText);
    if (replacement !== current.numberText) {
      parts.push(value.slice(copiedUntil, numberStart), replacement);
      copiedUntil = numberEnd;
      if (replacement.length !== current.numberText.length) {
        const after = parseListMarker(
          current.indent + replacement + value.slice(numberEnd, lineEnd),
        )!;
        parents.push({
          column: parsed.contentColumn,
          shift: after.contentColumn - parsed.contentColumn,
        });
      }
    }
    expected += 1;
  }
  return parts.length === 0 ? null : { end: copiedUntil, text: parts.join("") };
}

function inlineTokenRanges(value: string): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = [];
  let offset = 0;
  for (const segment of splitPromptIntoComposerSegments(value)) {
    const end = offset + (segment.type === "text" ? segment.text : segment.source).length;
    if (segment.type !== "text") ranges.push({ start: offset, end });
    offset = end;
  }
  return ranges;
}

function isInsideInlineToken(
  tokens: ReturnType<typeof inlineTokenRanges>,
  cursor: number,
): boolean {
  return tokens.some((range) => cursor > range.start && cursor < range.end);
}

function currentLine(value: string, cursor: number): { start: number; end: number; text: string } {
  const start = value.lastIndexOf("\n", cursor - 1) + 1;
  const endIndex = value.indexOf("\n", cursor);
  const end = endIndex === -1 ? value.length : endIndex;
  return { start, end, text: value.slice(start, end) };
}

function* listMarkersAbove(
  value: string,
  lineStart: number,
  tokens: ReturnType<typeof inlineTokenRanges>,
): Generator<PositionedListMarker> {
  let tokenIndex = tokens.length - 1;
  while (lineStart > 0) {
    const lineEnd = lineStart - 1;
    lineStart = value.lastIndexOf("\n", lineEnd - 1) + 1;
    // A newline inside a chip does not start a list item.
    for (let token = tokens[tokenIndex]; token; token = tokens[tokenIndex]) {
      if (token.start >= lineStart) tokenIndex -= 1;
      else if (token.end > lineStart) lineStart = value.lastIndexOf("\n", token.start - 1) + 1;
      else break;
    }
    const parsed = parseListMarker(value.slice(lineStart, lineEnd));
    if (!parsed) return;
    yield { ...parsed, lineStart, lineEnd };
  }
}

function parentMarker(
  value: string,
  lineStart: number,
  marker: ListMarker,
  tokens: ReturnType<typeof inlineTokenRanges>,
): ListMarker | null {
  const width = indentWidth(marker.indent);
  for (const above of listMarkersAbove(value, lineStart, tokens)) {
    if (indentWidth(above.marker.indent) < width) {
      return resolveMarkerAtLine(value, above.lineStart, above.lineEnd, above.marker, tokens);
    }
  }
  return null;
}

function nestedNumber(
  marker: ListMarker,
  previousChild: ListMarker | undefined,
  parent?: ListMarker,
): { replacedLength: number; text: string } {
  if (marker.kind !== "ordered") return { replacedLength: 0, text: "" };
  const continues =
    previousChild?.kind === "ordered" && previousChild.delimiter === marker.delimiter;
  if (continues) {
    return {
      replacedLength: marker.numberText.length,
      text: nextOrderedMarkerText(
        `${previousChild.numberText}${marker.delimiter}`,
        previousChild.style,
      ).slice(0, -1),
    };
  }
  const childStyle = parent?.kind === "ordered" ? NESTED_ORDERED_STYLE[parent.style] : marker.style;
  return {
    replacedLength: marker.numberText.length,
    text: firstOrderedMarkerBody(childStyle),
  };
}

export function listContinuationForEnter(value: string, cursor: number): ComposerListEdit | null {
  if (!Number.isInteger(cursor) || cursor < 0 || cursor > value.length) return null;
  const line = currentLine(value, cursor);
  const parsed = parseListMarker(line.text);
  if (!parsed || parsed.marker.space === "") return null;
  const markerEnd = line.start + parsed.markerEnd;
  if (cursor < markerEnd) return null;
  const tokens = inlineTokenRanges(value);
  if (isInsideInlineToken(tokens, cursor)) return null;
  const marker = resolveMarkerAtLine(value, line.start, line.end, parsed.marker, tokens);
  if (value.slice(markerEnd, line.end).trim() === "") {
    const parent = parentMarker(value, line.start, marker, tokens);
    const replacement = parent ? nextMarkerText(parent) : "";
    const cursorAfter = line.start + replacement.length;
    const end = Math.max(cursor, markerEnd);
    const renumbered =
      parent?.kind === "ordered" ? renumberFollowingItems(value, line.end, parent, tokens) : null;
    if (renumbered) {
      return {
        start: line.start,
        end: renumbered.end,
        replacement: replacement + value.slice(end, line.end) + renumbered.text,
        cursorAfter,
      };
    }
    return { start: line.start, end, replacement, cursorAfter };
  }
  const insertion = `\n${nextMarkerText(marker)}`;
  const cursorAfter = cursor + insertion.length;
  if (marker.kind === "ordered") {
    const renumbered = renumberFollowingItems(value, line.end, marker, tokens);
    if (renumbered) {
      return {
        start: cursor,
        end: renumbered.end,
        replacement: insertion + value.slice(cursor, line.end) + renumbered.text,
        cursorAfter,
      };
    }
  }
  return { start: cursor, end: cursor, replacement: insertion, cursorAfter };
}

function isValidRange(value: string, start: number, end: number): boolean {
  return (
    Number.isInteger(start) &&
    Number.isInteger(end) &&
    0 <= start &&
    start <= end &&
    end <= value.length
  );
}

function lineStartAt(value: string, index: number): number {
  let start = 0;
  for (let line = 0; line < index; line += 1) start = value.indexOf("\n", start) + 1;
  return start;
}

// Applies a one-line edit to every list line the selection touches, as a single edit. A line
// whose parent is also selected moves by its parent's shift, keeping nesting inside the
// selection. The other lines are edited shallowest first: a deeper one can only sit above a
// shallower one, so each still finds its original siblings and parent above it.
function editSelectedLines(
  value: string,
  start: number,
  end: number,
  editLine: (value: string, cursor: number) => ComposerListEdit | null,
): ComposerListEdit | null {
  const tokens = inlineTokenRanges(value);
  const roots: Array<{ index: number; width: number }> = [];
  const children: Array<{ index: number; width: number; parent: number; root: number }> = [];
  const open: Array<{ index: number; width: number; root: number }> = [];
  let endLine = 0;
  let endFromLineEnd = 0;
  let endAtLineStart = false;
  for (let lineStart = 0, index = 0; lineStart <= value.length; index += 1) {
    const nextBreak = value.indexOf("\n", lineStart);
    const lineEnd = nextBreak === -1 ? value.length : nextBreak;
    if (lineStart <= end && end <= lineEnd) {
      endLine = index;
      endFromLineEnd = lineEnd - end;
      endAtLineStart = end === lineStart;
    }
    // A selection ending at the start of a line does not select that line.
    if (lineEnd >= start && lineStart < end) {
      const parsed = parseListMarker(value.slice(lineStart, lineEnd));
      if (!parsed || isInsideInlineToken(tokens, lineStart)) {
        open.length = 0;
      } else {
        const width = indentWidth(parsed.marker.indent);
        while (open.length > 0 && open[open.length - 1]!.width >= width) open.pop();
        const parent = open[open.length - 1];
        if (parent) children.push({ index, width, parent: parent.index, root: parent.root });
        else roots.push({ index, width });
        open.push({ index, width, root: parent?.root ?? index });
      }
    }
    if (nextBreak === -1 || lineStart > end) break;
    lineStart = nextBreak + 1;
  }
  let next = value;
  const shifts = new Map<number, number>();
  // Children follow their parent's content column, which moves further than its indent when
  // renumbering widens or narrows the marker (9. -> 10.).
  const contentColumnAt = (lineStart: number) =>
    parseListMarker(currentLine(next, lineStart).text)?.contentColumn ?? 0;
  const editAt = (index: number) => {
    const lineStart = lineStartAt(next, index);
    const before = contentColumnAt(lineStart);
    const edit = editLine(next, lineStart);
    if (!edit) return;
    next = next.slice(0, edit.start) + edit.replacement + next.slice(edit.end);
    shifts.set(index, contentColumnAt(lineStart) - before);
  };
  const moveChild = (child: (typeof children)[number]) => {
    const shift = shifts.get(child.parent);
    if (shift === undefined) {
      editAt(child.index);
      return;
    }
    if (shift === 0) {
      shifts.set(child.index, 0);
      return;
    }
    const lineStart = lineStartAt(next, child.index);
    const before = contentColumnAt(lineStart);
    const indentEnd = lineStart + (next.slice(lineStart).match(/^[ \t]*/)?.[0].length ?? 0);
    next =
      next.slice(0, lineStart) +
      " ".repeat(Math.max(0, child.width + shift)) +
      next.slice(indentEnd);
    // Tab padding after the marker can widen or narrow as the line moves, so descendants
    // follow this line's own content column rather than its parent's shift.
    shifts.set(child.index, contentColumnAt(lineStart) - before);
  };
  // Children follow a root moved deeper at once, so a later sibling does not take one for
  // its previous sibling; after a root moves shallower they wait, so none looks like a parent.
  const movedDeeper = (root: number) => (shifts.get(root) ?? 0) > 0;
  roots.sort((left, right) => left.width - right.width || left.index - right.index);
  for (const root of roots) {
    editAt(root.index);
    if (!movedDeeper(root.index)) continue;
    for (const child of children) if (child.root === root.index) moveChild(child);
  }
  for (const child of children) if (!movedDeeper(child.root)) moveChild(child);
  if (next === value) return null;
  let prefix = 0;
  while (prefix < value.length && value[prefix] === next[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < value.length - prefix &&
    suffix < next.length - prefix &&
    value[value.length - 1 - suffix] === next[next.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const endLineStart = lineStartAt(next, endLine);
  const endLineBreak = next.indexOf("\n", endLineStart);
  const endLineEnd = endLineBreak === -1 ? next.length : endLineBreak;
  return {
    start: prefix,
    end: value.length - suffix,
    replacement: next.slice(prefix, next.length - suffix),
    cursorAfter: endAtLineStart
      ? endLineStart
      : Math.max(endLineStart, endLineEnd - endFromLineEnd),
  };
}

export function listIndentForTab(
  value: string,
  start: number,
  end: number,
): ComposerListEdit | null {
  if (!isValidRange(value, start, end)) return null;
  if (start !== end) return editSelectedLines(value, start, end, indentListLine);
  return indentListLine(value, start);
}

export function listOutdentForTab(
  value: string,
  start: number,
  end: number,
): ComposerListEdit | null {
  if (!isValidRange(value, start, end)) return null;
  if (start !== end) return editSelectedLines(value, start, end, outdentListLine);
  return outdentListLine(value, start);
}

function indentListLine(value: string, start: number): ComposerListEdit | null {
  const line = currentLine(value, start);
  const parsed = parseListMarker(line.text);
  if (!parsed) return null;
  const tokens = inlineTokenRanges(value);
  if (isInsideInlineToken(tokens, start)) return null;
  const marker = resolveMarkerAtLine(value, line.start, line.end, parsed.marker, tokens);
  const width = indentWidth(marker.indent);
  let previousChild: PositionedListMarker | undefined;
  for (const above of listMarkersAbove(value, line.start, tokens)) {
    const aboveWidth = indentWidth(above.marker.indent);
    if (aboveWidth < width) break;
    if (aboveWidth > width) {
      if (!previousChild || aboveWidth < indentWidth(previousChild.marker.indent)) {
        previousChild = above;
      }
      continue;
    }
    const parent = resolveMarkerAtLine(value, above.lineStart, above.lineEnd, above.marker, tokens);
    const resolvedPreviousChild = previousChild
      ? resolveMarkerAtLine(
          value,
          previousChild.lineStart,
          previousChild.lineEnd,
          previousChild.marker,
          tokens,
        )
      : undefined;
    const indent =
      resolvedPreviousChild?.indent ?? parent.indent + " ".repeat(above.contentColumn - aboveWidth);
    const number = nestedNumber(marker, resolvedPreviousChild, parent);
    const replacedEnd = line.start + marker.indent.length + number.replacedLength;
    const replacement = indent + number.text;
    const cursorAfter =
      start < replacedEnd
        ? line.start + indent.length
        : start - replacedEnd + line.start + replacement.length;
    const renumbered =
      marker.kind === "ordered"
        ? renumberFollowingItems(
            value,
            line.end,
            marker,
            tokens,
            orderedMarkerValue(marker.numberText, marker.style),
          )
        : null;
    if (renumbered) {
      return {
        start: line.start,
        end: renumbered.end,
        replacement: replacement + value.slice(replacedEnd, line.end) + renumbered.text,
        cursorAfter,
      };
    }
    return { start: line.start, end: replacedEnd, replacement, cursorAfter };
  }
  return { start: line.start, end: line.start, replacement: "  ", cursorAfter: start + 2 };
}

function outdentListLine(value: string, start: number): ComposerListEdit | null {
  const line = currentLine(value, start);
  const parsed = parseListMarker(line.text);
  if (!parsed?.marker.indent) return null;
  const tokens = inlineTokenRanges(value);
  if (isInsideInlineToken(tokens, start)) return null;
  const marker = resolveMarkerAtLine(value, line.start, line.end, parsed.marker, tokens);
  const parent = parentMarker(value, line.start, marker, tokens);
  // With no parent above, undo one step of Tab's two-space fallback.
  const indent = parent?.indent ?? marker.indent.replace(/^(?:\t| {1,2})/, "");
  const continues =
    parent?.kind === "ordered" &&
    marker.kind === "ordered" &&
    parent.delimiter === marker.delimiter;
  const number = continues ? nestedNumber(marker, parent) : { replacedLength: 0, text: "" };
  const replacedEnd = line.start + marker.indent.length + number.replacedLength;
  const replacement = indent + number.text;
  const cursorAfter =
    start < replacedEnd
      ? line.start + indent.length
      : start - replacedEnd + line.start + replacement.length;
  const renumbered = continues ? renumberFollowingItems(value, line.end, parent, tokens) : null;
  if (renumbered) {
    return {
      start: line.start,
      end: renumbered.end,
      replacement: replacement + value.slice(replacedEnd, line.end) + renumbered.text,
      cursorAfter,
    };
  }
  return { start: line.start, end: replacedEnd, replacement, cursorAfter };
}
