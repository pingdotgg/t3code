import { splitPromptIntoComposerSegments } from "./mentions.ts";
import { markdownMathRanges } from "./markdownMath.ts";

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
  tokens: ReturnType<typeof inlineTokenRanges>,
  startExpected = Number.parseInt(marker.numberText, 10) + 2,
  // Set when these items are left under an item Shift+Tab lifted: its new content column, how
  // far that column moved, where the selection being lifted ends, and whether the lifted item
  // went on numbering its parent's list.
  lifted = { contentColumn: 0, shift: 0, selectedEnd: 0, continues: true },
  // Set by Tab to the indented item's original indent width: its selected sub-items move
  // deeper with it instead of staying behind, so they are skipped rather than ending the list.
  movedFromWidth: number | null = null,
): { end: number; text: string } | null {
  const baseWidth = indentWidth(marker.indent);
  let padding: string | undefined;
  const parts: string[] = [];
  // Track the original content columns: a tab after a marker can absorb a width change.
  const parents: Array<{ column: number; shift: number; from: string; indent: string }> = [];
  // The moved items the next line could nest under, by the indent each had and now has.
  const open: Array<{ from: string; to: string }> = [];
  let expected = startExpected;
  let position = afterLineEnd;
  let copiedUntil = afterLineEnd;
  let tokenIndex = 0;
  while (position < value.length) {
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
    const selected = lineStart < lifted.selectedEnd;
    if (line.trim() === "") break;
    if (movedFromWidth !== null && selected && width > movedFromWidth) continue;
    if (width < baseWidth || (movedFromWidth !== null && !line.startsWith(marker.indent))) break;
    while (parents.length && parents[parents.length - 1]!.column > width) parents.pop();
    if (width > baseWidth) {
      // A child the lifted item keeps short of its content column would take the padded
      // siblings as its own children. A selected child still moves with the lifted item.
      const shift = selected ? lifted.shift : 0;
      if (width + shift < lifted.contentColumn) padding ??= "";
      if (!parents.length) continue;
      const indent = line.match(/^[ \t]*/)?.[0] ?? "";
      const parentIndex = parents.findLastIndex((parent) => indent.startsWith(parent.from));
      const parent = parents[parentIndex];
      // The editor nests a line under the item whose indent it starts with, so a child takes
      // its parent's new indent as a prefix, and a line that was not nested that way stays put.
      if (parent) parents.length = parentIndex + 1;
      let moved = parent
        ? parent.indent + " ".repeat(width + parent.shift - indentWidth(parent.indent))
        : indent;
      // An item whose tab kept it beside a narrower one would now start with that item's
      // spaces and nest under it, so it takes the same indent instead.
      for (let top = open.at(-1); top; top = open.at(-1)) {
        if (indent !== top.from && indent.startsWith(top.from)) break;
        if (moved.startsWith(top.to)) moved = top.to;
        open.pop();
      }
      parts.push(value.slice(copiedUntil, lineStart), moved);
      copiedUntil = lineStart + indent.length;
      const child = parseListMarker(line);
      if (child) open.push({ from: indent, to: moved });
      if (child && parent) {
        const after = parseListMarker(moved + line.slice(indent.length))!;
        parents.push({
          column: child.contentColumn,
          shift: after.contentColumn - child.contentColumn,
          from: indent,
          indent: moved,
        });
      }
      continue;
    }
    const parsed = parseListMarker(line);
    if (parsed?.marker.kind !== "ordered" || parsed.marker.delimiter !== marker.delimiter) break;

    const current = parsed.marker;
    const numberEnd = lineStart + current.indent.length + current.numberText.length;
    // A selected sibling is lifted next. It takes no padding, so its own children stay put,
    // and under an item that starts a new list it keeps its number until then.
    if (selected && !lifted.continues) break;
    // Markdown reads an item short of the content column above it as a sibling, not a child.
    padding ??= selected ? "" : " ".repeat(Math.max(0, lifted.contentColumn - baseWidth));
    // Padding must not carry the item into a line above it that it was never nested under.
    const padded = current.indent + padding;
    const indent = open.some((item) => padded.startsWith(item.to)) ? current.indent : padded;
    open.length = 0;
    const replacement =
      expected <= MAX_ORDERED_MARKER
        ? current.numberText.startsWith("0")
          ? String(expected).padStart(current.numberText.length, "0")
          : String(expected)
        : current.numberText;
    if (indent !== current.indent || replacement !== current.numberText) {
      parts.push(value.slice(copiedUntil, lineStart), indent, replacement);
      copiedUntil = numberEnd;
      // Lines nested short of the item's content column keep their distance from its indent.
      const from = current.indent;
      if (indent !== from)
        parents.push({ column: baseWidth + 1, shift: padding.length, from, indent });
      if (padding || replacement.length !== current.numberText.length) {
        const after = parseListMarker(indent + replacement + value.slice(numberEnd, lineEnd))!;
        // A selected sibling is renumbered temporarily before it is lifted by the outer edit.
        // Its descendants must wait for that final edit instead of following the temporary width.
        const shift = selected ? 0 : after.contentColumn - parsed.contentColumn;
        if (padding || shift) parents.push({ column: parsed.contentColumn, shift, from, indent });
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
  return ranges.concat(markdownMathRanges(value)).sort((left, right) => left.start - right.start);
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
): Generator<ParsedListMarker> {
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
    yield parsed;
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

// The number of the last item of `marker`'s kind nested directly under the item ending at `lineEnd`.
function lastSubItemNumber(
  value: string,
  lineEnd: number,
  marker: Extract<ListMarker, { kind: "ordered" }>,
  tokens: ReturnType<typeof inlineTokenRanges>,
): number {
  let childWidth: number | undefined;
  let childIndent: string | undefined;
  let last = 0;
  let tokenIndex = 0;
  for (let end = lineEnd; end < value.length;) {
    const line = currentLine(value, end + 1);
    let token = tokens[tokenIndex];
    while (token && token.end <= line.start) {
      tokenIndex += 1;
      token = tokens[tokenIndex];
    }
    if (token && token.start < line.start) {
      end = line.end;
      continue;
    }
    const width = indentWidth(line.text);
    if (line.text.trim() === "" || width <= indentWidth(marker.indent)) break;
    const child = parseListMarker(line.text)?.marker;
    if (child) {
      // A shallower marker pops the renderer's deeper list and starts a new direct-child
      // boundary. Deeper descendants keep the first boundary through the indent prefix.
      if (childIndent !== undefined && !child.indent.startsWith(childIndent)) {
        childWidth = undefined;
        last = 0;
      }
      if (childWidth === undefined) childIndent = child.indent;
      childWidth ??= width;
    }
    if (child && width === childWidth) {
      last =
        child.kind === "ordered" && child.delimiter === marker.delimiter
          ? Number.parseInt(child.numberText, 10)
          : 0;
    }
    end = line.end;
  }
  return last;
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
    const lifted = parent ? parseListMarker(replacement + value.slice(end, line.end)) : null;
    // As with Shift+Tab, the later siblings now nest under the lifted item and restart at 1.
    const leftBehind =
      lifted && parsed.marker.kind === "ordered"
        ? renumberFollowingItems(value, line.end, parsed.marker, tokens, 1, {
            contentColumn: lifted.contentColumn,
            shift: lifted.contentColumn - parsed.contentColumn,
            selectedEnd: 0,
            continues: true,
          })
        : null;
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
        replacement: replacement + value.slice(end, line.end) + following.text,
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

// Walks from one line's start to the start of the line `lines` below it, or above when negative.
function lineStartFrom(value: string, start: number, lines: number): number {
  for (; lines > 0; lines -= 1) start = value.indexOf("\n", start) + 1;
  for (; lines < 0; lines += 1) start = start < 2 ? 0 : value.lastIndexOf("\n", start - 2) + 1;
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
  editLine: (value: string, cursor: number, selectedEnd: number) => ComposerListEdit | null,
): ComposerListEdit | null {
  const tokens = inlineTokenRanges(value);
  const roots: Array<{ index: number; width: number }> = [];
  const children: Array<{ index: number; width: number; parent: number; root: number }> = [];
  const open: Array<{ index: number; width: number; root: number }> = [];
  let flatBullets = true;
  let endLine = 0;
  let endFromLineEnd = 0;
  let endAtLineStart = false;
  let lastSelected = 0;
  const originalStarts: number[] = [];
  for (let lineStart = 0, index = 0; lineStart <= value.length; index += 1) {
    originalStarts.push(lineStart);
    const nextBreak = value.indexOf("\n", lineStart);
    const lineEnd = nextBreak === -1 ? value.length : nextBreak;
    if (lineStart <= end && end <= lineEnd) {
      endLine = index;
      endFromLineEnd = lineEnd - end;
      endAtLineStart = end === lineStart;
    }
    // A selection ending at the start of a line does not select that line.
    if (lineEnd >= start && lineStart < end) {
      lastSelected = index;
      const parsed = parseListMarker(value.slice(lineStart, lineEnd));
      if (parsed && (parsed.marker.indent || parsed.marker.kind === "ordered")) flatBullets = false;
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
  // An edit never moves its own line's start or any above it, so the last edited line stays a
  // valid place to walk from. Walking from the top for every line is quadratic.
  let known = { index: 0, start: 0 };
  const nextLineStart = (index: number) => lineStartFrom(next, known.start, index - known.index);
  const shifts = new Map<number, number>();
  // Children follow their parent's content column, which moves further than its indent when
  // renumbering widens or narrows the marker (9. -> 10.).
  const contentColumnAt = (text: string, lineStart: number) =>
    parseListMarker(currentLine(text, lineStart).text)?.contentColumn ?? 0;
  // Shifts are measured from the original text, where children's widths were recorded, because
  // an earlier edit can already have moved a line by renumbering its siblings.
  const shiftAt = (index: number) =>
    contentColumnAt(next, nextLineStart(index)) - contentColumnAt(value, originalStarts[index]!);
  const editAt = (index: number) => {
    const lineStart = nextLineStart(index);
    known = { index, start: lineStart };
    const edit = editLine(next, lineStart, currentLine(next, nextLineStart(lastSelected)).end);
    if (!edit) return;
    next = next.slice(0, edit.start) + edit.replacement + next.slice(edit.end);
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
    const lineStart = nextLineStart(child.index);
    known = { index: child.index, start: lineStart };
    const indentEnd = lineStart + (next.slice(lineStart).match(/^[ \t]*/)?.[0].length ?? 0);
    next =
      next.slice(0, lineStart) +
      " ".repeat(Math.max(0, child.width + shift)) +
      next.slice(indentEnd);
    // Tab padding after the marker can widen or narrow as the line moves, so descendants
    // follow this line's own content column rather than its parent's shift.
    shifts.set(child.index, shiftAt(child.index));
  };
  // Children follow a root moved deeper at once, so a later sibling does not take one for
  // its previous sibling; after a root moves shallower they wait, so none looks like a parent.
  const movedDeeper = (root: number) => (shifts.get(root) ?? 0) > 0;
  // Each later top-level bullet finds the one above it already moved and takes its indent;
  // after a non-list line it finds no sibling and takes two spaces. Only the first needs a scan.
  const first = roots[0];
  if (editLine === indentListLine && tokens.length === 0 && flatBullets && first) {
    editAt(first.index);
    const lines = next.split("\n");
    let indent = lines[first.index]!.match(/^[ \t]*/)![0];
    for (let root = 1; root < roots.length; root += 1) {
      const { index } = roots[root]!;
      if (index !== roots[root - 1]!.index + 1) indent = "  ";
      lines[index] = indent + lines[index];
    }
    next = lines.join("\n");
  } else {
    roots.sort((left, right) => left.width - right.width || left.index - right.index);
    for (const root of roots) {
      editAt(root.index);
      if (!movedDeeper(root.index)) continue;
      for (const child of children) if (child.root === root.index) moveChild(child);
    }
    for (const child of children) if (!movedDeeper(child.root)) moveChild(child);
  }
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
  const endLineStart = nextLineStart(endLine);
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

function indentListLine(value: string, start: number, selectedEnd = 0): ComposerListEdit | null {
  const line = currentLine(value, start);
  const parsed = parseListMarker(line.text);
  if (!parsed) return null;
  const tokens = inlineTokenRanges(value);
  if (isInsideInlineToken(tokens, start)) return null;
  const { marker } = parsed;
  const width = indentWidth(marker.indent);
  let previousChild: ListMarker | undefined;
  for (const above of listMarkersAbove(value, line.start, tokens)) {
    const aboveWidth = indentWidth(above.marker.indent);
    if (aboveWidth < width) break;
    if (aboveWidth > width) {
      if (!previousChild || aboveWidth < indentWidth(previousChild.indent)) {
        previousChild = above.marker;
      }
      continue;
    }
    const indent =
      previousChild?.indent ?? above.marker.indent + " ".repeat(above.contentColumn - aboveWidth);
    const number = nestedNumber(marker, previousChild);
    const replacedEnd = line.start + marker.indent.length + number.replacedLength;
    const replacement = indent + number.text;
    const cursorAfter =
      start < replacedEnd
        ? line.start + indent.length
        : start - replacedEnd + line.start + replacement.length;
    let following: { end: number; text: string } | null = null;
    if (marker.kind === "ordered") {
      const renumbered = renumberFollowingItems(
        value,
        line.end,
        marker,
        tokens,
        Number.parseInt(marker.numberText, 10),
      );
      const adopted = renumberFollowingItems(
        value,
        line.end,
        { ...marker, indent, numberText: number.text },
        tokens,
        Number.parseInt(number.text, 10) + 1,
        { contentColumn: 0, shift: 0, selectedEnd, continues: true },
        width,
      );
      following =
        adopted && renumbered
          ? {
              end: renumbered.end,
              text: adopted.text + renumbered.text.slice(adopted.end - line.end),
            }
          : (adopted ?? renumbered);
    }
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
  return { start: line.start, end: line.start, replacement: "  ", cursorAfter: start + 2 };
}

function outdentListLine(value: string, start: number, selectedEnd = 0): ComposerListEdit | null {
  const line = currentLine(value, start);
  const parsed = parseListMarker(line.text);
  if (!parsed?.marker.indent) return null;
  const tokens = inlineTokenRanges(value);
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
  const { contentColumn } = parseListMarker(replacement + value.slice(replacedEnd, line.end))!;
  // The lifted item's later siblings now nest under it and continue its direct ordered children.
  const lastSubItem =
    marker.kind === "ordered" ? lastSubItemNumber(value, line.end, marker, tokens) : 0;
  const leftBehindStart = lastSubItem + 1;
  const leftBehind =
    marker.kind === "ordered"
      ? renumberFollowingItems(value, line.end, marker, tokens, leftBehindStart, {
          contentColumn,
          shift: contentColumn - parsed.contentColumn,
          selectedEnd,
          continues,
        })
      : null;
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
