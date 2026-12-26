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
import { hasSuggestions, listKind } from "./fromGoogle.ts";
import { alignRows, columnsOf, commonEnds, runsText, sameStyle } from "./runs.ts";

type Request = Schema.Json;
type Table = Extract<DriveElement, { kind: "table" }>;
type Text = Exclude<DriveElement, { kind: "table" | "divider" | "image" }>;
type Insert = Extract<DriveDocOp, { kind: "insert" }>;
type ListKind = keyof typeof BULLETS;
/** The list a paragraph is in, which one split from it joins. */
interface Listing {
  readonly kind: ListKind;
  readonly depth: number;
  readonly style: string;
}
interface Written {
  readonly requests: ReadonlyArray<Request>;
  /** A paragraph still to be bulleted: it lies before `end` in the document being edited. */
  readonly bullet?: {
    readonly preset: string;
    readonly start: number;
    readonly end: number;
    readonly length: number;
  };
  /** The range a plain deletion removed. */
  readonly removed?: DriveRange;
}

const BULLETS = {
  bulleted_item: "BULLET_DISC_CIRCLE_SQUARE",
  numbered_item: "NUMBERED_DECIMAL_ALPHA_ROMAN",
  todo_item: "BULLET_CHECKBOX",
} as const;
/** The other presets, by the symbols of a list's first two levels. */
const SYMBOL_PRESETS: Record<string, string> = {
  "\u2756\u27a2": "BULLET_DIAMONDX_ARROW3D_SQUARE",
  "\u2756\u25c7": "BULLET_DIAMONDX_HOLLOWDIAMOND_SQUARE",
  "\u2794\u25c6": "BULLET_ARROW_DIAMOND_DISC",
  "\u2605\u25cb": "BULLET_STAR_CIRCLE_SQUARE",
  "\u27a2\u25cb": "BULLET_ARROW3D_CIRCLE_SQUARE",
  "\u25c4\u25c6": "BULLET_LEFTTRIANGLE_DIAMOND_DISC",
  "\u25c6\u25cb": "BULLET_DIAMOND_CIRCLE_SQUARE",
};
const NUMBER_PRESETS: Record<string, string> = {
  UPPER_ALPHA: "NUMBERED_UPPERALPHA_ALPHA_ROMAN",
  UPPER_ROMAN: "NUMBERED_UPPERROMAN_UPPERALPHA_DECIMAL",
  ZERO_DECIMAL: "NUMBERED_ZERODECIMAL_ALPHA_ROMAN",
};
interface Level {
  readonly glyphType?: string;
  readonly glyphSymbol?: string;
  readonly glyphFormat?: string;
}

/** The preset a list looks made with: Docs only adds to the list before when they match. */
function presetOf([first, second]: ReadonlyArray<Level>): string | undefined {
  if (first?.glyphType === "DECIMAL") {
    if (first.glyphFormat?.endsWith(")")) return "NUMBERED_DECIMAL_ALPHA_ROMAN_PARENS";
    return second?.glyphFormat === "%0.%1." ? "NUMBERED_DECIMAL_NESTED" : undefined;
  }
  return (
    NUMBER_PRESETS[first?.glyphType ?? ""] ??
    SYMBOL_PRESETS[`${first?.glyphSymbol}${second?.glyphSymbol}`]
  );
}
const STYLE_FIELDS = ["bold", "italic", "strikethrough", "link"] as const;

const presetKind = (preset: string) =>
  preset === BULLETS.todo_item ? preset : preset.split("_")[0];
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
const bullet = (startIndex: number, endIndex: number, bulletPreset: string): Request => ({
  createParagraphBullets: { range: span(startIndex, endIndex), bulletPreset },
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
  const relink = new Set<number>();
  // Google applies a link change to the whole link it touches, so that link is written again.
  const shift = newText.length - oldText.length;
  let linkStart = 0;
  for (let k = 1; k <= oldStyles.length; k++) {
    const link = oldStyles[linkStart]!.link;
    if (k < oldStyles.length && oldStyles[k]!.link === link) continue;
    const from =
      linkStart < prefix
        ? linkStart
        : linkStart >= oldText.length - suffix
          ? linkStart + shift
          : prefix;
    const to = k <= prefix ? k : k >= oldText.length - suffix ? k + shift : newText.length - suffix;
    linkStart = k;
    if (link === undefined || newStyles.slice(from, to).every((run) => run.link === link)) continue;
    // Named and left unset, every field resets; the link goes and each run is styled again.
    requests.push(textStyle(start + from, start + to, { text: "" }, STYLE_FIELDS));
    for (let i = from; i < to; i++) relink.add(i);
  }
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
      // Unnamed styles are reset along with a removed link.
      if (relink.has(i) || fields.includes("link")) fields = [...STYLE_FIELDS];
    }
    if (open && (!run || !sameStyle(open.run, run) || open.fields.join() !== fields.join())) {
      requests.push(textStyle(start + open.from, start + i, open.run, open.fields));
      open = null;
    }
    if (!open && run && fields.length > 0) open = { from: i, run, fields };
  }
  return requests;
}

function updateText(
  target: DriveDocElement,
  from: Text,
  to: Text,
  presetFor: (kind: ListKind) => string,
): Written {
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
  if (!relist) return { requests };
  // Bullets take their nesting from leading tabs, and remove them.
  if (list.depth > 0) requests.push(insertText(start, "\t".repeat(list.depth)));
  return {
    requests,
    bullet: {
      preset: presetFor(list.kind),
      start,
      end: target.endIndex,
      length: end - start + list.depth,
    },
  };
}

/** Index of the first cell position, given every cell's length including its newline. */
const cellStart = (table: number, lengths: number[][], row: number, column: number) => {
  let at = table + 1;
  for (let r = 0; r < row; r++) at += 1 + lengths[r]!.reduce((sum, n) => sum + 1 + n, 0);
  at += 1;
  for (let c = 0; c < column; c++) at += 1 + lengths[row]![c]!;
  return at + 1;
};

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
  // Columns likewise from the right, each where it belongs, so cells keep their own styling.
  const columnPairs = alignRows(columnsOf(from.rows), columnsOf(to.rows));
  let right = oldWidth;
  for (const [old, next] of columnPairs.toReversed()) {
    if (old !== null) right = old;
    if (next === null)
      requests.push({ deleteTableColumn: { tableCellLocation: location(0, old!) } });
    else if (old === null)
      requests.push({
        insertTableColumn: {
          tableCellLocation: location(0, Math.max(right - 1, 0)),
          insertRight: right > 0,
        },
      });
  }

  const oldColumns = columnPairs.flatMap(([old, next]) => (next === null ? [] : [old]));
  const rows = pairs.filter((pair): pair is [number | null, number] => pair[1] !== null);
  const sources = rows.map(([old, next]) =>
    to.rows[next]!.map((_, column) => {
      const was = oldColumns[column]!;
      const source = old === null || was === null ? undefined : cells[old]![was]!;
      return {
        runs: source ? from.rows[old!]![was!]! : [],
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

const sameList = (source: Listing | null, list: { kind: ListKind; depth: number }) =>
  source?.kind === list.kind && source.depth === list.depth;

const untouched = (paragraph: NonNullable<GoogleStructuralElement["paragraph"]>) =>
  !hasSuggestions(paragraph) &&
  (paragraph.elements ?? []).every(({ textRun }) => !hasSuggestions(textRun));

/**
 * `index` is where the new paragraph starts; `split` adds it after the paragraph before. `source`
 * is the list it is split from, which it stays in when that is the one it wants.
 */
function insertParagraph(
  index: number,
  element: Text,
  named: string,
  split: boolean,
  filled: boolean,
  source: Listing | null,
  presetFor: (kind: ListKind) => string,
): Written {
  const list = listOf(element);
  const inherits = list !== null && sameList(source, list);
  const tabs = "\t".repeat(inherits ? 0 : (list?.depth ?? 0));
  const runs = list
    ? element.runs.map((run, i) => (i === 0 ? { ...run, text: run.text.replace(/^\t+/, "") } : run))
    : element.runs;
  const text = tabs + toDoc(runsText(runs));
  const end = index + text.length + 1;
  const requests: Array<Request> = [];
  if (split) requests.push(insertText(index - 1, `\n${text}`));
  else if (!filled) requests.push(insertText(index, `${text}\n`));
  else if (text) requests.push(insertText(index, text));
  if (!inherits) requests.push(unbullet(index, end), paragraphStyle(index, end, named, true));
  else if (source?.style !== named) requests.push(paragraphStyle(index, end, named, false));
  requests.push(...styleAll(index + tabs.length, runs));
  return list && !inherits
    ? {
        requests,
        bullet: { preset: presetFor(list.kind), start: index, end: index, length: end - index },
      }
    : { requests };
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
/** `tail` says what becomes of the paragraph left after the table. */
function insertTable(
  at: number,
  element: Table,
  split: boolean,
  tail: "leave" | "plain" | "drop",
): Array<Request> {
  const rows = element.rows.length;
  const columns = element.rows[0]?.length ?? 0;
  if (rows === 0 || columns === 0) return [];
  const start = at + 1;
  const after = start + 2 + rows * (2 * columns + 1);
  const lengths = element.rows.map((row) => row.map(() => 1));
  const requests: Array<Request> = [
    { insertTable: { rows, columns, location: { index: at } } },
    ...(split ? [] : plain(at, at + 1)),
    ...(tail === "plain" ? plain(after, after + 1) : []),
    ...(tail === "drop" ? [remove(after, after + 1)] : []),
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

/** Docs keeps the newline before these, and nothing can be typed at their start. */
const sealed = (element: GoogleStructuralElement | undefined) =>
  element?.table !== undefined ||
  element?.sectionBreak !== undefined ||
  element?.tableOfContents !== undefined;

/** A floating image goes with the paragraph that anchors it, which the page may not even show. */
const anchors = (element: GoogleStructuralElement | undefined) =>
  (element?.paragraph?.positionedObjectIds?.length ?? 0) > 0;

const mergesCleanly = (a: GoogleStructuralElement, b: GoogleStructuralElement) =>
  !anchors(a) &&
  a.paragraph !== undefined &&
  b.paragraph !== undefined &&
  a.paragraph.paragraphStyle?.namedStyleType === b.paragraph.paragraphStyle?.namedStyleType &&
  a.paragraph.bullet?.listId === b.paragraph.bullet?.listId &&
  a.paragraph.bullet?.nestingLevel === b.paragraph.bullet?.nestingLevel &&
  untouched(a.paragraph) &&
  (a.paragraph.elements ?? []).every(({ textRun }) => textRun !== undefined);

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

  const listing = (element: GoogleStructuralElement | undefined): Listing | null => {
    const paragraph = element?.paragraph;
    return paragraph?.bullet
      ? {
          kind: listKind(document, paragraph.bullet),
          depth: paragraph.bullet.nestingLevel ?? 0,
          style: paragraph.paragraphStyle?.namedStyleType ?? "NORMAL_TEXT",
        }
      : null;
  };
  const listed = (element: DriveElement, style = "NORMAL_TEXT"): Listing | null => {
    const list = isText(element) ? listOf(element) : null;
    return list && { kind: list.kind, depth: list.depth, style };
  };
  /** A moved line keeps a style the page does not say, such as a title. */
  const namedFor = (element: Text, moved: DriveDocElement | undefined) => {
    const style =
      moved && startingAt.get(moved.startIndex)?.paragraph?.paragraphStyle?.namedStyleType;
    // A list item reads as one under any style; other lines read H1 to H3 as a heading.
    const unsaid = style && (listOf(element) !== null || !/^HEADING_[123]$/.test(style));
    return headingLevel(element) === null && unsaid ? style : namedStyle(element);
  };
  /** The preset for a paragraph at `index`, so that it can join a list beside it. */
  const presetAt = (index: number) => (kind: ListKind) => {
    for (const element of [endingAt.get(index), startingAt.get(index)]) {
      const list = element?.paragraph?.bullet;
      if (!list || listKind(document, list) !== kind) continue;
      // Checklists are only made one way.
      const levels = document.lists?.[list.listId ?? ""]?.listProperties?.nestingLevels;
      return (kind !== "todo_item" && presetOf(levels ?? [])) || BULLETS[kind];
    }
    return BULLETS[kind];
  };
  /** The list of what now starts at an index, where an earlier step changed it. */
  const heads = new Map<number, Listing | null>();
  const headAt = (index: number) =>
    heads.has(index) ? heads.get(index)! : listing(startingAt.get(index));
  /** Neighbouring paragraphs still to be bulleted. */
  let run: { preset: string; start: number; length: number } | null = null;

  // `order` breaks ties: at one index an element is changed before anything is inserted before it.
  const steps: Array<{ at: number; order: number; run: () => Written }> = [];
  /** Emptied paragraphs to type into, with the list each is still in. */
  const emptied = new Map<number, Listing | null>();
  const tabled = new Set<number>();
  /** Where a paragraph has been put, which a table added there goes ahead of. */
  const typedAt = new Set<number>();
  const removed = new Set(deleted.map((range) => range.startIndex));
  for (const { startIndex, endIndex } of deleted) {
    // Docs keeps the last newline of the body and the one before a table and the like.
    const keepsNewline =
      endingAt.get(endIndex)?.paragraph !== undefined &&
      (insertsAt(endIndex, true) ||
        (!insertsAt(endIndex, false) && (endIndex >= bodyEnd || sealed(startingAt.get(endIndex)))));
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
      if (refill) emptied.set(startIndex, listing(lastParagraph));
      // A kept newline that stays empty must not keep a bullet or heading, or it returns as one.
      reset = !refill && joins === 0 && isStyled(lastParagraph);
      range = { startIndex: startIndex - joins, endIndex: endIndex - 1 };
    }
    const requests = [
      ...(range.endIndex > range.startIndex ? [remove(range.startIndex, range.endIndex)] : []),
      ...(reset ? plain(startIndex, startIndex + 1) : []),
    ];
    if (requests.length > 0)
      steps.push({
        at: startIndex,
        order: 0,
        run: () => {
          if (keepsNewline) return { requests };
          heads.set(startIndex, headAt(endIndex));
          return { requests, removed: range };
        },
      });
  }

  for (const op of ops) {
    if (op.kind !== "update" || op.target.locked) continue;
    const { target, element } = op;
    const from = target.element;
    steps.push({
      at: target.startIndex,
      order: 0,
      run: () => {
        heads.set(target.startIndex, listed(element));
        if (isText(from) && isText(element))
          return updateText(target, from, element, presetAt(target.startIndex));
        return {
          requests:
            from.kind === "table" && element.kind === "table"
              ? updateTable(target, from, element)
              : [],
        };
      },
    });
  }

  for (const { index, element, moved } of inserts) {
    steps.push({
      at: index,
      order: 1,
      run: () => {
        const atEnd = index >= bodyEnd || (sealed(startingAt.get(index)) && !removed.has(index));
        const after = endingAt.get(index)?.paragraph !== undefined;
        if (element.kind === "table") {
          const split = after && atEnd && !emptied.has(index);
          // Where text already follows, the line splitting leaves behind the table would stay; an
          // emptied paragraph ends up there, and must not keep its bullet or heading.
          // Only the table right before the text drops it: one before another table needs it.
          const tail = split
            ? typedAt.delete(index) && !anchors(endingAt.get(index))
              ? "drop"
              : "plain"
            : emptied.has(index)
              ? "plain"
              : "leave";
          // The empty line left ahead of the table is where a paragraph before it goes.
          if (split) tabled.add(index);
          else emptied.set(index, null);
          return { requests: insertTable(split ? index - 1 : index, element, split, tail) };
        }
        if (!isText(element)) return { requests: [] };
        typedAt.add(index);
        // The first of several into an emptied paragraph is the last in the final order.
        const kept = emptied.get(index);
        const filled = emptied.delete(index);
        // Nothing can be typed at the body's end or at the start of a table or the like.
        let split = !filled && after && (atEnd || tabled.has(index));
        // A paragraph still to be bulleted has no list to share yet.
        let source = filled
          ? kept!
          : split
            ? listing(endingAt.get(index))
            : run?.start === index
              ? null
              : headAt(index);
        // Split from the item before, a new one stays in that list however the list was made.
        const list = listOf(element);
        const before = endingAt.get(index);
        if (
          list &&
          !filled &&
          !split &&
          !sameList(source, list) &&
          sameList(listing(before), list) &&
          untouched(before!.paragraph!)
        ) {
          split = true;
          source = listing(before);
        }
        const named = namedFor(element, moved);
        heads.set(index, listed(element, named));
        return insertParagraph(index, element, named, split, filled, source, presetAt(index));
      },
    });
  }

  // One request bullets each stretch of neighbours, or Docs would number every item from 1.
  const requests: Array<Request> = [];
  const flush = () => {
    if (run) requests.push(bullet(run.start, run.start + run.length, run.preset));
    run = null;
  };
  for (const step of steps.sort((a, b) => b.at - a.at || a.order - b.order)) {
    const written = step.run();
    const next = written.bullet;
    if (
      next &&
      run &&
      run.start === next.end &&
      presetKind(run.preset) === presetKind(next.preset)
    ) {
      // The lowest paragraph has the list the whole stretch comes after.
      run = { preset: next.preset, start: next.start, length: run.length + next.length };
    } else if (run && written.removed?.endIndex === run.start) {
      run.start = written.removed.startIndex;
    } else {
      flush();
      if (next) run = { preset: next.preset, start: next.start, length: next.length };
    }
    requests.push(...written.requests);
  }
  flush();
  return requests;
}
