import { splitPromptIntoComposerSegments } from "./composer-editor-mentions";

export interface ComposerListEdit {
  start: number;
  end: number;
  replacement: string;
  /** Expanded caret offset after the edit is applied. */
  cursorAfter: number;
}

type ListMarker =
  | {
      kind: "ordered";
      indent: string;
      numberText: string;
      delimiter: "." | ")";
      space: string;
      task: boolean;
    }
  | { kind: "task"; indent: string; bullet: string; space: string }
  | { kind: "bullet"; indent: string; bullet: string; space: string };

interface ParsedListMarker {
  marker: ListMarker;
  markerEnd: number;
  /** Column a nested item must reach to belong to this item. */
  contentColumn: number;
}

const TASK_CHECKBOX = /^\[[ xX]\]((?:[ \t]+)|\s*$)/;

function parseListMarker(line: string): ParsedListMarker | null {
  const indent = line.match(/^[ \t]*/)?.[0] ?? "";
  const rest = line.slice(indent.length);
  const ordered = rest.match(/^(\d{1,9})([.)])((?:[ \t]+)|\s*$)/);
  if (ordered && ordered[1] !== undefined && ordered[2] !== undefined) {
    const space = ordered[3] ?? "";
    const checkbox = space === "" ? null : rest.slice(ordered[0].length).match(TASK_CHECKBOX);
    return {
      marker: {
        kind: "ordered",
        indent,
        numberText: ordered[1],
        delimiter: ordered[2] === ")" ? ")" : ".",
        space: checkbox ? (checkbox[1] ?? "") : space,
        task: checkbox !== null,
      },
      markerEnd: indent.length + ordered[0].length + (checkbox?.[0].length ?? 0),
      contentColumn: contentColumn(indent, ordered[1].length + 1, space),
    };
  }
  // The checkbox is item content, so a task's content starts after its bullet.
  const task = rest.match(/^([-*+])([ \t]{1,4})\[[ xX]\]((?:[ \t]+)|\s*$)/);
  if (
    task &&
    task[1] !== undefined &&
    task[2] !== undefined &&
    indentWidth(task[2], indentWidth(indent) + 1) <= 4
  ) {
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
export function contentColumn(indent: string, markerWidth: number, padding: string): number {
  const markerEnd = indentWidth(indent) + markerWidth;
  const space = indentWidth(padding, markerEnd);
  return markerEnd + (space >= 1 && space <= 4 ? space : 1);
}

// CommonMark ordered markers allow at most nine digits.
const MAX_ORDERED_MARKER = 999_999_999;

export function nextOrderedMarkerText(marker: string): string {
  const numberText = marker.slice(0, -1);
  const delimiter = marker.slice(-1);
  const next = String(Number.parseInt(numberText, 10) + 1).padStart(numberText.length, "0");
  return `${next.length <= 9 ? next : numberText}${delimiter}`;
}

function nextMarkerText(marker: ListMarker): string {
  if (marker.kind === "ordered") {
    const next = nextOrderedMarkerText(`${marker.numberText}${marker.delimiter}`);
    return `${marker.indent}${next} ${marker.task ? "[ ] " : ""}`;
  }
  if (marker.kind === "task") {
    return `${marker.indent}${marker.bullet} [ ] `;
  }
  return `${marker.indent}${marker.bullet} `;
}

// Markdown tabs advance to the next four-column stop.
export function indentWidth(line: string, fromColumn = 0): number {
  let column = fromColumn;
  for (const char of line) {
    if (char === " ") column += 1;
    else if (char === "\t") column += 4 - (column % 4);
    else break;
  }
  return column - fromColumn;
}

function renumberFollowingItems(
  value: string,
  afterLineEnd: number,
  marker: Extract<ListMarker, { kind: "ordered" }>,
  tokens: InlineTokenRanges,
  startExpected = Number.parseInt(marker.numberText, 10) + 2,
): { end: number; text: string } | null {
  const baseWidth = indentWidth(marker.indent);
  const parts: string[] = [];
  // Track the original content columns: a tab after a marker can absorb a width change.
  const parents: Array<{ column: number; shift: number }> = [];
  let expected = startExpected;
  let position = afterLineEnd;
  let copiedUntil = afterLineEnd;
  let tokenIndex = 0;
  while (position < value.length && expected <= MAX_ORDERED_MARKER) {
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
    if (parsed?.marker.kind !== "ordered" || parsed.marker.delimiter !== marker.delimiter) break;

    const current = parsed.marker;
    const numberStart = lineStart + current.indent.length;
    const numberEnd = numberStart + current.numberText.length;
    const replacement = current.numberText.startsWith("0")
      ? String(expected).padStart(current.numberText.length, "0")
      : String(expected);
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

type InlineTokenRanges = Array<{ start: number; end: number }>;

/** State one selection edit carries from line to line, in the offsets of the text so far. */
interface SelectionPass {
  tokens: InlineTokenRanges;
  /**
   * Where the last indented line's search for a sibling above began and ended. A later line of
   * the same width that climbs to that line would repeat the search and end at the same place.
   */
  indented?: { lineStart: number; width: number; sibling: ParsedListMarker | null };
}

function inlineTokenRanges(value: string): InlineTokenRanges {
  const ranges: Array<{ start: number; end: number }> = [];
  let offset = 0;
  for (const segment of splitPromptIntoComposerSegments(value)) {
    const end = offset + (segment.type === "text" ? segment.text : segment.source).length;
    if (segment.type !== "text") ranges.push({ start: offset, end });
    offset = end;
  }
  return ranges;
}

function isInsideInlineToken(tokens: InlineTokenRanges, cursor: number): boolean {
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
  tokens: InlineTokenRanges,
): Generator<ParsedListMarker & { lineStart: number }> {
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
    yield { ...parsed, lineStart };
  }
}

function parentMarker(
  value: string,
  lineStart: number,
  marker: ListMarker,
  tokens: InlineTokenRanges,
): ListMarker | null {
  const width = indentWidth(marker.indent);
  for (const above of listMarkersAbove(value, lineStart, tokens)) {
    if (indentWidth(above.marker.indent) < width) return above.marker;
  }
  return null;
}

function nestedNumber(
  marker: ListMarker,
  previousChild: ListMarker | undefined,
): { replacedLength: number; text: string } {
  if (marker.kind !== "ordered") return { replacedLength: 0, text: "" };
  const continues =
    previousChild?.kind === "ordered" && previousChild.delimiter === marker.delimiter;
  return {
    replacedLength: marker.numberText.length,
    text: continues
      ? nextOrderedMarkerText(`${previousChild.numberText}${marker.delimiter}`).slice(0, -1)
      : "1",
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
  if (value.slice(markerEnd, line.end).trim() === "") {
    const parent = parentMarker(value, line.start, parsed.marker, tokens);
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
  const insertion = `\n${nextMarkerText(parsed.marker)}`;
  const cursorAfter = cursor + insertion.length;
  const { marker } = parsed;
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

function lineStarts(value: string): number[] {
  const starts = [0];
  for (let lineBreak = value.indexOf("\n"); lineBreak !== -1;) {
    starts.push(lineBreak + 1);
    lineBreak = value.indexOf("\n", lineBreak + 1);
  }
  return starts;
}

// Applies a one-line edit to every list line the selection touches, as a single edit. A line
// whose parent is also selected moves by its parent's shift, keeping nesting inside the
// selection. The other lines are edited shallowest first: a deeper one can only sit above a
// shallower one, so each still finds its original siblings and parent above it.
function editSelectedLines(
  value: string,
  start: number,
  end: number,
  editLine: (value: string, cursor: number, pass: SelectionPass) => ComposerListEdit | null,
  rereadChips = false,
): ComposerListEdit | null {
  const tokens = inlineTokenRanges(value);
  const pass: SelectionPass = { tokens };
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
  // The draft is tokenized and split into lines once; each edit then moves the line starts and
  // chips after it, so the cost of one line's edit does not grow with the selection.
  const originalStarts = lineStarts(value);
  const starts = originalStarts.slice();
  const lineEndAt = (index: number) => (starts[index + 1] ?? next.length + 1) - 1;
  // Edits rewrite only the indent and number that open a line, so a chip keeps its distance
  // from the end of the line it starts on and of the line it ends on.
  let tokenLine = 0;
  const lineOf = (offset: number) => {
    while ((starts[tokenLine + 1] ?? Infinity) <= offset) tokenLine += 1;
    return tokenLine;
  };
  const anchors = (rereadChips ? [] : tokens).map((token) => {
    const startLine = lineOf(token.start);
    const endLine = lineOf(token.end - 1);
    return {
      token,
      startLine,
      startFromEnd: lineEndAt(startLine) - token.start,
      endLine,
      endFromEnd: lineEndAt(endLine) - token.end,
    };
  });
  // `start` lies on line `index`, and no edit adds or removes a line.
  const replace = (index: number, start: number, end: number, replacement: string) => {
    next = next.slice(0, start) + replacement + next.slice(end);
    if (rereadChips) pass.tokens = inlineTokenRanges(next);
    if (rereadChips || (pass.indented && start < pass.indented.lineStart)) delete pass.indented;
    let line = index + 1;
    for (let lineBreak = replacement.indexOf("\n"); lineBreak !== -1; line += 1) {
      starts[line] = start + lineBreak + 1;
      lineBreak = replacement.indexOf("\n", lineBreak + 1);
    }
    const delta = replacement.length - (end - start);
    for (; line < starts.length; line += 1) starts[line]! += delta;
    for (const anchor of anchors) {
      anchor.token.start = lineEndAt(anchor.startLine) - anchor.startFromEnd;
      anchor.token.end = lineEndAt(anchor.endLine) - anchor.endFromEnd;
    }
  };
  const shifts = new Map<number, number>();
  // Children follow their parent's content column, which moves further than its indent when
  // renumbering widens or narrows the marker (9. -> 10.).
  const contentColumnAt = (text: string, lineStart: number) =>
    parseListMarker(currentLine(text, lineStart).text)?.contentColumn ?? 0;
  // Shifts are measured from the original text, where children's widths were recorded, because
  // an earlier edit can already have moved a line by renumbering its siblings.
  const shiftAt = (index: number) =>
    contentColumnAt(next, starts[index]!) - contentColumnAt(value, originalStarts[index]!);
  const editAt = (index: number) => {
    const edit = editLine(next, starts[index]!, pass);
    if (!edit) return;
    replace(index, edit.start, edit.end, edit.replacement);
    shifts.set(index, shiftAt(index));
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
    const lineStart = starts[child.index]!;
    let indentEnd = lineStart;
    while (next[indentEnd] === " " || next[indentEnd] === "\t") indentEnd += 1;
    replace(child.index, lineStart, indentEnd, " ".repeat(Math.max(0, child.width + shift)));
    // Tab padding after the marker can widen or narrow as the line moves, so descendants
    // follow this line's own content column rather than its parent's shift.
    shifts.set(child.index, shiftAt(child.index));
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
  // Moving a line can also make or unmake a chip, as when an outdent turns indented code into
  // text and closes a `$$` block. Then each edit has to read the chips of the text before it.
  if (!rereadChips) {
    const reread = inlineTokenRanges(next);
    const moved = reread.every(
      (token, index) => token.start === tokens[index]?.start && token.end === tokens[index]?.end,
    );
    if (reread.length !== tokens.length || !moved) {
      return editSelectedLines(value, start, end, editLine, true);
    }
  }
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
  const endLineStart = starts[endLine]!;
  const endLineEnd = lineEndAt(endLine);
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

function indentListLine(
  value: string,
  start: number,
  pass?: SelectionPass,
): ComposerListEdit | null {
  const line = currentLine(value, start);
  const parsed = parseListMarker(line.text);
  if (!parsed) return null;
  const tokens = pass?.tokens ?? inlineTokenRanges(value);
  if (isInsideInlineToken(tokens, start)) return null;
  const { marker } = parsed;
  const width = indentWidth(marker.indent);
  const searched = pass?.indented?.width === width ? pass.indented : undefined;
  let previousChild: ListMarker | undefined;
  let sibling: ParsedListMarker | null = null;
  for (const above of listMarkersAbove(value, line.start, tokens)) {
    const aboveWidth = indentWidth(above.marker.indent);
    if (aboveWidth < width) break;
    if (aboveWidth === width) {
      sibling = above;
      break;
    }
    if (!previousChild || aboveWidth < indentWidth(previousChild.indent)) {
      previousChild = above.marker;
    }
    // The line that search started from was moved no deeper than any line above it, so the
    // previous child is already found and only the search's own result is left to take.
    if (above.lineStart === searched?.lineStart) {
      sibling = searched.sibling;
      break;
    }
  }
  if (pass) pass.indented = { lineStart: line.start, width, sibling };
  if (!sibling) {
    return { start: line.start, end: line.start, replacement: "  ", cursorAfter: start + 2 };
  }
  const indent =
    previousChild?.indent ??
    sibling.marker.indent + " ".repeat(sibling.contentColumn - indentWidth(sibling.marker.indent));
  const number = nestedNumber(marker, previousChild);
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
          Number.parseInt(marker.numberText, 10),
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

function outdentListLine(
  value: string,
  start: number,
  pass?: SelectionPass,
): ComposerListEdit | null {
  const line = currentLine(value, start);
  const parsed = parseListMarker(line.text);
  if (!parsed?.marker.indent) return null;
  const tokens = pass?.tokens ?? inlineTokenRanges(value);
  if (isInsideInlineToken(tokens, start)) return null;
  const { marker } = parsed;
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
  // The lifted item's later siblings now nest under it, so their numbers restart at 1.
  const leftBehind = continues ? renumberFollowingItems(value, line.end, marker, tokens, 1) : null;
  // The parent's renumbering skips those deeper lines, so its edits start after these.
  const following =
    leftBehind && renumbered
      ? {
          end: renumbered.end,
          text: leftBehind.text + renumbered.text.slice(leftBehind.end - line.end),
        }
      : (leftBehind ?? renumbered);
  if (following) {
    return {
      start: line.start,
      end: following.end,
      replacement: replacement + value.slice(replacedEnd, line.end) + following.text,
      cursorAfter,
    };
  }
  return { start: line.start, end: replacedEnd, replacement, cursorAfter };
}
