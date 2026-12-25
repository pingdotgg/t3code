import type * as Schema from "effect/Schema";

import type {
  DriveDocElement,
  DriveDocOp,
  DriveElement,
  DriveRange,
  DriveRun,
  GoogleDocument,
  GoogleStructuralElement,
} from "../types.ts";
import { commonEnds, runsText, sameStyle } from "./runs.ts";

type Request = Schema.Json;
type Table = Extract<DriveElement, { kind: "table" }>;
type Text = Exclude<DriveElement, { kind: "table" | "divider" | "image" }>;
type Insert = Extract<DriveDocOp, { kind: "insert" }>;

const BULLETS = {
  bulleted_item: "BULLET_DISC_CIRCLE_SQUARE",
  numbered_item: "NUMBERED_DECIMAL_ALPHA_ROMAN",
  todo_item: "BULLET_CHECKBOX",
} as const;
const STYLE_FIELDS = ["bold", "italic", "strikethrough", "link"] as const;

const isText = (element: DriveElement): element is Text => "runs" in element;
const toDoc = (text: string) => text.replaceAll("\n", "\u000b");
const span = (startIndex: number, endIndex: number) => ({ startIndex, endIndex });
const listOf = (element: Text) => ("depth" in element ? element : null);
const headingLevel = (element: Text) => (element.kind === "heading" ? element.level : null);
const namedStyle = (element: Text) => {
  const level = headingLevel(element);
  return level === null ? "NORMAL_TEXT" : `HEADING_${level}`;
};

const insertText = (index: number, text: string): Request => ({
  insertText: { location: { index }, text },
});
const remove = (startIndex: number, endIndex: number): Request => ({
  deleteContentRange: { range: span(startIndex, endIndex) },
});
const unbullet = (startIndex: number, endIndex: number): Request => ({
  deleteParagraphBullets: { range: span(startIndex, endIndex) },
});
const bullet = (startIndex: number, endIndex: number, kind: keyof typeof BULLETS): Request => ({
  createParagraphBullets: { range: span(startIndex, endIndex), bulletPreset: BULLETS[kind] },
});
const paragraphStyle = (
  startIndex: number,
  endIndex: number,
  namedStyleType: string,
  resetIndent: boolean,
): Request => ({
  updateParagraphStyle: {
    range: span(startIndex, endIndex),
    paragraphStyle: { namedStyleType },
    fields: resetIndent ? "namedStyleType,indentStart,indentFirstLine" : "namedStyleType",
  },
});

const attribute = (run: DriveRun, field: (typeof STYLE_FIELDS)[number]) =>
  field === "strikethrough" ? run.strike : run[field];

/** A field named but left unset resets to the paragraph's own style. */
const textStyle = (
  startIndex: number,
  endIndex: number,
  run: DriveRun,
  fields: ReadonlyArray<(typeof STYLE_FIELDS)[number]>,
): Request => ({
  updateTextStyle: {
    range: span(startIndex, endIndex),
    textStyle: {
      ...(fields.includes("bold") && run.bold ? { bold: true } : {}),
      ...(fields.includes("italic") && run.italic ? { italic: true } : {}),
      ...(fields.includes("strikethrough") && run.strike ? { strikethrough: true } : {}),
      ...(fields.includes("link") && run.link !== undefined ? { link: { url: run.link } } : {}),
    },
    fields: fields.join(","),
  },
});

const styleAll = (start: number, runs: ReadonlyArray<DriveRun>): Array<Request> => {
  let at = start;
  return runs.map((run) => textStyle(at, (at += run.text.length), run, STYLE_FIELDS));
};

/** Edits the one changed range of a paragraph or cell, then only the styles that differ. */
function editRuns(
  start: number,
  before: ReadonlyArray<DriveRun>,
  after: ReadonlyArray<DriveRun>,
): Array<Request> {
  const oldText = runsText(before);
  const newText = runsText(after);
  const { prefix, suffix } = commonEnds(oldText, newText);
  const requests: Array<Request> = [];
  if (oldText.length - suffix > prefix)
    requests.push(remove(start + prefix, start + oldText.length - suffix));
  const added = newText.slice(prefix, newText.length - suffix);
  if (added) requests.push(insertText(start + prefix, toDoc(added)));

  const perUnit = (runs: ReadonlyArray<DriveRun>) =>
    runs.flatMap((run) => Array<DriveRun>(run.text.length).fill(run));
  const oldStyles = perUnit(before);
  const newStyles = perUnit(after);
  let open: { from: number; run: DriveRun; fields: Array<(typeof STYLE_FIELDS)[number]> } | null =
    null;
  for (let i = 0; i <= newStyles.length; i++) {
    const run = newStyles[i];
    let fields: Array<(typeof STYLE_FIELDS)[number]> = [];
    if (run) {
      const old =
        i < prefix
          ? oldStyles[i]
          : i >= newText.length - suffix
            ? oldStyles[i - newText.length + oldText.length]
            : undefined;
      fields = old
        ? STYLE_FIELDS.filter((field) => attribute(old, field) !== attribute(run, field))
        : [...STYLE_FIELDS];
    }
    if (open && (!run || !sameStyle(open.run, run) || open.fields.join() !== fields.join())) {
      requests.push(textStyle(start + open.from, start + i, open.run, open.fields));
      open = null;
    }
    if (!open && run && fields.length > 0) open = { from: i, run, fields };
  }
  return requests;
}

function updateText(target: DriveDocElement, from: Text, to: Text): Array<Request> {
  const start = target.startIndex;
  const requests = editRuns(start, from.runs, to.runs);
  const end = start + runsText(to.runs).length + 1;
  const list = listOf(to);
  const oldList = listOf(from);
  const relist =
    list !== null &&
    (oldList === null || oldList.kind !== list.kind || oldList.depth !== list.depth);
  const unlist = oldList !== null && (list === null || relist);
  if (unlist) requests.push(unbullet(start, end));
  // A list item keeps a heading or title style it already had.
  if (headingLevel(from) !== headingLevel(to))
    requests.push(paragraphStyle(start, end, namedStyle(to), unlist));
  else if (unlist)
    requests.push({
      updateParagraphStyle: {
        range: span(start, end),
        paragraphStyle: {},
        fields: "indentStart,indentFirstLine",
      },
    });
  if (relist) {
    // Bullets take their nesting from leading tabs, and remove them.
    if (list.depth > 0) requests.push(insertText(start, "\t".repeat(list.depth)));
    requests.push(bullet(start, end + list.depth, list.kind));
  }
  return requests;
}

/** Index of the first cell position, given every cell's length including its newline. */
const cellStart = (table: number, lengths: number[][], row: number, column: number) => {
  let at = table + 1;
  for (let r = 0; r < row; r++) at += 1 + lengths[r]!.reduce((sum, n) => sum + 1 + n, 0);
  at += 1;
  for (let c = 0; c < column; c++) at += 1 + lengths[row]![c]!;
  return at + 1;
};

/** Pairs old rows with new ones: equal rows first, the rest between them in order. */
function alignRows(before: Table["rows"], after: Table["rows"]) {
  const key = (row: Table["rows"][number]) => JSON.stringify(row.map(runsText));
  const a = before.map(key);
  const b = after.map(key);
  const table = Array.from({ length: a.length + 1 }, () => Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      table[i]![j] =
        a[i] === b[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
  const pairs: Array<[number | null, number | null]> = [];
  let i = 0;
  let j = 0;
  let gapA: number[] = [];
  let gapB: number[] = [];
  const flush = () => {
    for (let k = 0; k < Math.max(gapA.length, gapB.length); k++)
      pairs.push([gapA[k] ?? null, gapB[k] ?? null]);
    gapA = [];
    gapB = [];
  };
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      flush();
      pairs.push([i++, j++]);
    } else if (j >= b.length || (i < a.length && table[i + 1]![j]! >= table[i]![j + 1]!))
      gapA.push(i++);
    else gapB.push(j++);
  }
  flush();
  return pairs;
}

function updateTable(target: DriveDocElement, from: Table, to: Table): Array<Request> {
  const cells = target.cells;
  if (!cells) return [];
  const start = target.startIndex;
  const location = (rowIndex: number, columnIndex: number) => ({
    tableStartLocation: { index: start },
    rowIndex,
    columnIndex,
  });
  const oldWidth = from.rows[0]?.length ?? 0;
  const width = to.rows[0]?.length ?? 0;
  const pairs = alignRows(from.rows, to.rows);
  const requests: Array<Request> = [];
  // Bottom up, so the row numbers of the rows still to be handled do not move.
  let above = from.rows.length;
  for (const [old, next] of pairs.toReversed()) {
    if (old !== null) above = old;
    if (next === null) requests.push({ deleteTableRow: { tableCellLocation: location(old!, 0) } });
    else if (old === null)
      requests.push({
        insertTableRow: {
          tableCellLocation: location(Math.max(above - 1, 0), 0),
          insertBelow: above > 0,
        },
      });
  }
  for (let column = oldWidth; column > width; column--)
    requests.push({ deleteTableColumn: { tableCellLocation: location(0, column - 1) } });
  for (let column = oldWidth; column < width; column++)
    requests.push({
      insertTableColumn: { tableCellLocation: location(0, column - 1), insertRight: true },
    });

  const rows = pairs.filter((pair): pair is [number | null, number] => pair[1] !== null);
  const sources = rows.map(([old, next]) =>
    to.rows[next]!.map((_, column) => {
      const source = old === null || column >= oldWidth ? undefined : cells[old]![column]!;
      return {
        runs: source ? from.rows[old!]![column]! : [],
        length: source ? source.endIndex - source.startIndex : 1,
      };
    }),
  );
  const lengths = sources.map((row) => row.map((cell) => cell.length));
  for (let r = rows.length - 1; r >= 0; r--)
    for (let c = width - 1; c >= 0; c--)
      requests.push(
        ...editRuns(
          cellStart(start, lengths, r, c),
          sources[r]![c]!.runs,
          to.rows[rows[r]![1]]![c]!,
        ),
      );
  return requests;
}

/** `index` is where the new paragraph starts; `split` adds it after the paragraph before. */
function insertParagraph(index: number, element: Text, split: boolean, filled: boolean) {
  const list = listOf(element);
  const tabs = "\t".repeat(list?.depth ?? 0);
  const runs = list
    ? element.runs.map((run, i) => (i === 0 ? { ...run, text: run.text.replace(/^\t+/, "") } : run))
    : element.runs;
  const text = tabs + toDoc(runsText(runs));
  const end = index + text.length + 1;
  const requests: Array<Request> = [];
  if (split) requests.push(insertText(index - 1, `\n${text}`));
  else if (!filled) requests.push(insertText(index, `${text}\n`));
  else if (text) requests.push(insertText(index, text));
  requests.push(unbullet(index, end), paragraphStyle(index, end, namedStyle(element), true));
  requests.push(...styleAll(index + tabs.length, runs));
  if (list) requests.push(bullet(index, end, list.kind));
  return requests;
}

const plain = (startIndex: number, endIndex: number): Array<Request> => [
  unbullet(startIndex, endIndex),
  paragraphStyle(startIndex, endIndex, "NORMAL_TEXT", true),
];

/**
 * Docs adds a newline at `at`, then the table. Before a paragraph that leaves an empty line ahead
 * of the table. With `split`, `at` ends the paragraph before and the empty line follows the table.
 * Either way the line takes a neighbour's style, so it is reset.
 */
function insertTable(at: number, element: Table, split: boolean): Array<Request> {
  const rows = element.rows.length;
  const columns = element.rows[0]?.length ?? 0;
  if (rows === 0 || columns === 0) return [];
  const start = at + 1;
  const after = start + 2 + rows * (2 * columns + 1);
  const lengths = element.rows.map((row) => row.map(() => 1));
  const requests: Array<Request> = [
    { insertTable: { rows, columns, location: { index: at } } },
    ...(split ? plain(after, after + 1) : plain(at, at + 1)),
  ];
  for (let r = rows - 1; r >= 0; r--)
    for (let c = columns - 1; c >= 0; c--) {
      const runs = element.rows[r]![c]!;
      if (runs.length === 0) continue;
      const index = cellStart(start, lengths, r, c);
      requests.push(insertText(index, toDoc(runsText(runs))), ...styleAll(index, runs));
    }
  return requests;
}

const mergesCleanly = (a: GoogleStructuralElement, b: GoogleStructuralElement) =>
  a.paragraph !== undefined &&
  b.paragraph !== undefined &&
  a.paragraph.paragraphStyle?.namedStyleType === b.paragraph.paragraphStyle?.namedStyleType &&
  a.paragraph.bullet?.listId === b.paragraph.bullet?.listId &&
  a.paragraph.bullet?.nestingLevel === b.paragraph.bullet?.nestingLevel &&
  (a.paragraph.elements ?? []).every(
    ({ textRun }) =>
      textRun !== undefined &&
      !textRun.suggestedInsertionIds?.length &&
      !textRun.suggestedDeletionIds?.length,
  );

/**
 * The `batchUpdate` requests for `ops`, computed against the `document` the ops' indexes came from.
 * Ops on locked elements, and inserts Docs cannot express, produce nothing.
 */
export function docRequests(
  document: GoogleDocument,
  ops: ReadonlyArray<DriveDocOp>,
): ReadonlyArray<Schema.Json> {
  const content = document.body.content;
  const bodyEnd = content.at(-1)?.endIndex ?? 1;
  const startingAt = new Map(content.map((element) => [element.startIndex ?? 0, element]));
  const endingAt = new Map(content.map((element) => [element.endIndex ?? 0, element]));

  const inserts = ops.filter(
    (op): op is Insert =>
      op.kind === "insert" && op.element.kind !== "divider" && op.element.kind !== "image",
  );
  const insertsAt = (index: number, table: boolean) =>
    inserts.some((op) => op.index === index && (op.element.kind === "table") === table);

  const isStyled = (element: GoogleStructuralElement | undefined) =>
    element?.paragraph?.bullet !== undefined ||
    (element?.paragraph?.paragraphStyle?.namedStyleType ?? "NORMAL_TEXT") !== "NORMAL_TEXT";

  const deleted: Array<DriveRange> = [];
  const targets = ops
    .flatMap((op) => (op.kind === "delete" && !op.target.locked ? [op.target] : []))
    .sort((a, b) => a.startIndex - b.startIndex);
  for (const target of targets) {
    const last = deleted.at(-1);
    const { startIndex, endIndex } = target;
    if (last && last.endIndex === startIndex && !inserts.some((op) => op.index === startIndex))
      deleted[deleted.length - 1] = { startIndex: last.startIndex, endIndex };
    else deleted.push({ startIndex, endIndex });
  }

  // `order` breaks ties: at one index an element is changed before anything is inserted before it.
  const steps: Array<{ at: number; order: number; run: () => ReadonlyArray<Request> }> = [];
  const emptied = new Set<number>();
  const tabled = new Set<number>();
  const removed = new Set(deleted.map((range) => range.startIndex));
  for (const { startIndex, endIndex } of deleted) {
    // Docs keeps the last newline of the body and the one before a table.
    const keepsNewline =
      endingAt.get(endIndex)?.paragraph !== undefined &&
      (insertsAt(endIndex, true) ||
        (!insertsAt(endIndex, false) &&
          (endIndex >= bodyEnd || startingAt.get(endIndex)?.table !== undefined)));
    let range: DriveRange = { startIndex, endIndex };
    let reset = false;
    if (keepsNewline) {
      const before = endingAt.get(startIndex);
      const lastParagraph = endingAt.get(endIndex);
      const refill = insertsAt(startIndex, false);
      const joins =
        !refill &&
        !insertsAt(startIndex, true) &&
        before &&
        lastParagraph &&
        mergesCleanly(before, lastParagraph)
          ? 1
          : 0;
      if (refill) emptied.add(startIndex);
      // A kept newline that stays empty must not keep a bullet or heading, or it returns as one.
      reset = !refill && joins === 0 && isStyled(lastParagraph);
      range = { startIndex: startIndex - joins, endIndex: endIndex - 1 };
    }
    const requests = [
      ...(range.endIndex > range.startIndex ? [remove(range.startIndex, range.endIndex)] : []),
      ...(reset ? plain(startIndex, startIndex + 1) : []),
    ];
    if (requests.length > 0) steps.push({ at: startIndex, order: 0, run: () => requests });
  }

  for (const op of ops) {
    if (op.kind !== "update" || op.target.locked) continue;
    const { target, element } = op;
    const from = target.element;
    steps.push({
      at: target.startIndex,
      order: 0,
      run: () =>
        isText(from) && isText(element)
          ? updateText(target, from, element)
          : from.kind === "table" && element.kind === "table"
            ? updateTable(target, from, element)
            : [],
    });
  }

  for (const { index, element } of inserts) {
    steps.push({
      at: index,
      order: 1,
      run: () => {
        const atEnd =
          index >= bodyEnd || (startingAt.get(index)?.table !== undefined && !removed.has(index));
        const after = endingAt.get(index)?.paragraph !== undefined;
        if (element.kind === "table") {
          const split = after && atEnd && !emptied.has(index);
          // The empty line left ahead of the table is where a paragraph before it goes.
          if (split) tabled.add(index);
          else emptied.add(index);
          return insertTable(split ? index - 1 : index, element, split);
        }
        if (!isText(element)) return [];
        // The first of several into an emptied paragraph is the last in the final order.
        const filled = emptied.delete(index);
        // Nothing can be typed at the body's end or at a table's start.
        const split = !filled && after && (atEnd || tabled.has(index));
        return insertParagraph(index, element, split, filled);
      },
    });
  }

  return steps.sort((a, b) => b.at - a.at || a.order - b.order).flatMap((step) => step.run());
}
