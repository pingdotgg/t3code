import { SPACE_TABLE_MAX_COLUMNS, SPACE_TABLE_MAX_ROWS } from "@t2code/contracts/spaces";

import { byteLength, limits } from "../../CorePolicy.ts";

import type {
  DriveDocElement,
  DriveElement,
  DriveRange,
  DriveRun,
  GoogleDocument,
  GoogleParagraphElement,
  GoogleStructuralElement,
} from "../types.ts";
import { elementBlockContent } from "./blocks.ts";
import { driveLink, normalizeRuns, runsText, sanitizeDriveText } from "./runs.ts";

type Paragraph = NonNullable<GoogleStructuralElement["paragraph"]>;

interface Inline {
  readonly runs: ReadonlyArray<DriveRun>;
  /** Something is here that the runs do not carry. */
  readonly foreign: boolean;
  /** Something here is only proposed, to be added or removed. */
  readonly suggested: boolean;
  readonly rules: number;
  readonly objects: ReadonlyArray<string>;
}

/** The text of a person, date or link chip. */
function chipRun({ person, dateElement, richLink }: GoogleParagraphElement): DriveRun | null {
  const text = sanitizeDriveText(
    person?.personProperties?.name ||
      person?.personProperties?.email ||
      dateElement?.dateElementProperties?.displayText ||
      richLink?.richLinkProperties?.title ||
      "",
  );
  const link = driveLink(richLink?.richLinkProperties?.uri);
  return text === "" ? null : { text, ...(link === undefined ? {} : { link }) };
}

function inline(paragraph: Paragraph): Inline {
  const elements: ReadonlyArray<GoogleParagraphElement> = paragraph.elements ?? [];
  const runs: Array<DriveRun> = [];
  const objects: Array<string> = [];
  let rules = 0;
  let foreign = (paragraph.positionedObjectIds?.length ?? 0) > 0;
  let suggested = hasSuggestions(paragraph);
  elements.forEach((element, index) => {
    // Suggested content is not the Doc's content until someone accepts it, and what is only
    // suggested for removal or restyling still is.
    if (isSuggested(element)) {
      suggested = true;
      return;
    }
    // Every kind of element carries its suggestions on its one object.
    if (Object.values(element).some(hasSuggestions)) suggested = true;
    if (element.textRun) {
      const { content = "", textStyle = {} } = element.textRun;
      const raw = index === elements.length - 1 ? content.replace(/\n$/, "") : content;
      const broken = raw.replaceAll("\u000b", "\n");
      const text = sanitizeDriveText(broken);
      if (text !== broken) foreign = true;
      const link = driveLink(textStyle.link?.url);
      // A heading, bookmark or tab link, or a scheme the page lacks, could not be written back.
      if (textStyle.link && link === undefined && text !== "") foreign = true;
      runs.push({
        text,
        ...(textStyle.bold ? { bold: true } : {}),
        ...(textStyle.italic ? { italic: true } : {}),
        ...(textStyle.strikethrough ? { strike: true } : {}),
        ...(link === undefined ? {} : { link }),
      });
    } else if (element.horizontalRule) rules++;
    else if (element.inlineObjectElement?.inlineObjectId)
      objects.push(element.inlineObjectElement.inlineObjectId);
    else {
      // What a chip says is shown, so the line does not read as if it were missing.
      foreign = true;
      const chip = chipRun(element);
      if (chip) runs.push(chip);
    }
  });
  return { runs: normalizeRuns(runs), foreign, suggested, rules, objects };
}

/**
 * Something proposed on this object: an insertion, a removal or a change of style or bullet.
 * Deleting or rebuilding what carries it would take the proposal away.
 */
export const hasSuggestions = (part: unknown) =>
  typeof part === "object" &&
  part !== null &&
  Object.entries(part).some(
    ([field, value]) => field.startsWith("suggested") && Object.keys(value ?? {}).length > 0,
  );

const isSuggested = (element: GoogleParagraphElement) =>
  Object.values(element).some(
    (part) =>
      ((part as { suggestedInsertionIds?: ReadonlyArray<string> } | null)?.suggestedInsertionIds
        ?.length ?? 0) > 0,
  );

/** The newline is only proposed, so the line does not end here until it is accepted. */
const runsOn = (paragraph: Paragraph) => {
  const newline = paragraph.elements?.at(-1);
  return newline !== undefined && isSuggested(newline);
};

const hasAccepted = ({ runs, foreign, rules, objects }: Inline) =>
  runs.length > 0 || foreign || rules > 0 || objects.length > 0;

const joinInline = (first: Inline, second: Inline): Inline => ({
  runs: normalizeRuns([...first.runs, ...second.runs]),
  foreign: first.foreign || second.foreign,
  suggested: first.suggested || second.suggested,
  rules: first.rules + second.rules,
  objects: [...first.objects, ...second.objects],
});

/** The accepted lines of a table cell. */
function cellRuns(paragraphs: ReadonlyArray<readonly [Paragraph, Inline]>) {
  const runs: Array<DriveRun> = [];
  let ended = false;
  for (const [paragraph, read] of paragraphs) {
    if (ended) runs.push({ text: "\n" });
    runs.push(...read.runs);
    ended = !runsOn(paragraph);
  }
  return normalizeRuns(runs);
}

/** The image objects anywhere in the Doc, whatever shares their line. */
export function docImageIds(document: GoogleDocument): ReadonlySet<string> {
  const found = new Set<string>();
  const visit = (content: ReadonlyArray<GoogleStructuralElement>) => {
    for (const { paragraph, table } of content) {
      for (const element of paragraph?.elements ?? []) {
        const id = element.inlineObjectElement?.inlineObjectId;
        if (id !== undefined && !isSuggested(element)) found.add(id);
      }
      for (const row of table?.tableRows ?? [])
        for (const cell of row.tableCells ?? []) visit(cell.content ?? []);
    }
  };
  visit(document.body.content);
  return found;
}

export function listKind(document: GoogleDocument, bullet: NonNullable<Paragraph["bullet"]>) {
  const level =
    document.lists?.[bullet.listId ?? ""]?.listProperties?.nestingLevels?.[
      bullet.nestingLevel ?? 0
    ];
  if (level?.glyphSymbol !== undefined) return "bulleted_item" as const;
  const glyph = level?.glyphType;
  if (glyph && glyph !== "GLYPH_TYPE_UNSPECIFIED" && glyph !== "NONE")
    return "numbered_item" as const;
  // A checklist is a list with neither a symbol nor a number glyph.
  return level ? ("todo_item" as const) : ("bulleted_item" as const);
}

function paragraphElement(
  document: GoogleDocument,
  paragraph: Paragraph,
  range: DriveRange,
  { runs, foreign, suggested, rules, objects }: Inline,
): DriveDocElement | null {
  const blank = runsText(runs).trim() === "";
  if (blank && !paragraph.bullet && !foreign) {
    if (rules === 1 && objects.length === 0)
      return { ...range, element: { kind: "divider" }, locked: suggested };
    const objectId = objects[0];
    if (
      rules === 0 &&
      objects.length === 1 &&
      objectId !== undefined &&
      document.inlineObjects?.[objectId]?.inlineObjectProperties?.embeddedObject?.imageProperties
        ?.contentUri
    )
      return { ...range, element: { kind: "image", objectId }, locked: suggested };
  }
  const other = foreign || rules > 0 || objects.length > 0;
  // Nothing to show: leave it out, so no operation can reach it. A line that only has something
  // suggested on it stays, unless the line itself is suggested.
  const proposed = suggested && (!paragraph.elements?.length || runsOn(paragraph));
  if (runs.length === 0 && (other || proposed)) return null;
  // Indexes are computed from the text, so a paragraph that disagrees is never written.
  const locked =
    other || suggested || range.endIndex - range.startIndex !== runsText(runs).length + 1;
  const level = /^HEADING_([123])$/.exec(paragraph.paragraphStyle?.namedStyleType ?? "")?.[1];
  let element: DriveElement;
  if (paragraph.bullet) {
    const kind = listKind(document, paragraph.bullet);
    const depth = paragraph.bullet.nestingLevel ?? 0;
    element = kind === "todo_item" ? { kind, depth, checked: false, runs } : { kind, depth, runs };
  } else if (level) element = { kind: "heading", level: Number(level) as 1 | 2 | 3, runs };
  else element = { kind: "paragraph", runs };
  return { ...range, element, locked };
}

const rangeOf = (element: {
  readonly startIndex?: number;
  readonly endIndex?: number;
}): DriveRange => ({ startIndex: element.startIndex ?? 0, endIndex: element.endIndex ?? 0 });

type Table = NonNullable<GoogleStructuralElement["table"]>;

const accepted = (part: { readonly suggestedInsertionIds?: ReadonlyArray<string> }) =>
  !part.suggestedInsertionIds?.length;

const suggestsOnTable = (table: Table) =>
  [table, ...(table.tableRows ?? []).flatMap((row) => [row, ...(row.tableCells ?? [])])].some(
    hasSuggestions,
  );

/** The table without its suggested rows and cells. */
const acceptedRows = (table: Table) =>
  (table.tableRows ?? [])
    .filter(accepted)
    .map((row) => ({ tableCells: (row.tableCells ?? []).filter(accepted) }));

/** A table the page cannot hold as it is: its text, only to say which page table it was. */
function opaqueTable(table: Table, range: DriveRange): DriveDocElement {
  const rows = acceptedRows(table).map((row) =>
    (row.tableCells ?? []).map((cell) =>
      cellRuns(
        (cell.content ?? []).flatMap(({ paragraph }) =>
          paragraph ? [[paragraph, inline(paragraph)] as const] : [],
        ),
      ),
    ),
  );
  const element = { kind: "table", headerRow: false, rows } as const;
  return { ...range, element, locked: true, opaque: true };
}

function tableElement(table: Table, range: DriveRange): DriveDocElement {
  const tableRows = acceptedRows(table);
  // Row and column numbers in a write count the suggested ones too, so such a table is not written.
  let locked = suggestsOnTable(table);
  const width = tableRows[0]?.tableCells?.length ?? 0;
  if (width === 0 || width > SPACE_TABLE_MAX_COLUMNS || tableRows.length > SPACE_TABLE_MAX_ROWS)
    return opaqueTable(table, range);
  const rows: Array<Array<ReadonlyArray<DriveRun>>> = [];
  const cells: Array<Array<DriveRange>> = [];
  for (const row of tableRows) {
    const tableCells = row.tableCells ?? [];
    if (tableCells.length !== width) return opaqueTable(table, range);
    const texts: Array<ReadonlyArray<DriveRun>> = [];
    const ranges: Array<DriveRange> = [];
    for (const cell of tableCells) {
      const span = cell.tableCellStyle;
      if ((span?.rowSpan ?? 1) > 1 || (span?.columnSpan ?? 1) > 1) return opaqueTable(table, range);
      const content = cell.content ?? [];
      const lines: Array<readonly [Paragraph, Inline]> = [];
      for (const part of content) {
        if (!part.paragraph) return opaqueTable(table, range);
        const read = inline(part.paragraph);
        if (read.rules > 0 || read.objects.length > 0) return opaqueTable(table, range);
        if (read.foreign || read.suggested || part.paragraph.bullet) locked = true;
        lines.push([part.paragraph, read]);
      }
      const first = content[0];
      const last = content.at(-1);
      if (!first || !last) return opaqueTable(table, range);
      const cellRange = { startIndex: first.startIndex ?? 0, endIndex: last.endIndex ?? 0 };
      const normalized = cellRuns(lines);
      if (
        content.length !== 1 ||
        cellRange.endIndex - cellRange.startIndex !== runsText(normalized).length + 1
      )
        locked = true;
      texts.push(normalized);
      ranges.push(cellRange);
    }
    rows.push(texts);
    cells.push(ranges);
  }
  return { ...range, element: { kind: "table", headerRow: false, rows }, locked, cells };
}

/** Marks what would make a block over the size limit, which the page cannot take. */
function bounded(item: DriveDocElement): DriveDocElement {
  const body = item.opaque ? null : elementBlockContent(item.element);
  if (!body) return item;
  const id = "0".repeat(36);
  const block = { id, parentId: id, order: "0".repeat(32), version: 1, ...body };
  return byteLength(block) > limits.maxBlockBytes ? { ...item, locked: true, opaque: true } : item;
}

/** The Doc's synced elements in order. Everything left out is never written. */
export function docElements(document: GoogleDocument): ReadonlyArray<DriveDocElement> {
  const { content } = document.body;
  // A suggested table is not there yet, so a line runs on past it.
  const following = content.filter((item) => !item.table || accepted(item.table));
  const next = new Map(following.map((item, index) => [item, following[index + 1]]));
  /** Accepted content whose line has not ended: it is part of the paragraph that ends it. */
  let open: { readonly startIndex: number; readonly read: Inline } | null = null;
  return content.flatMap((structural, index) => {
    let element: DriveDocElement | null = null;
    const { paragraph, table } = structural;
    if (paragraph) {
      const range = rangeOf(structural);
      const own = inline(paragraph);
      const read: Inline = open ? joinInline(open.read, own) : own;
      const startIndex = open?.startIndex ?? range.startIndex;
      if (runsOn(paragraph) && next.get(structural)?.paragraph) {
        if (hasAccepted(own)) open = { startIndex, read };
        return [];
      }
      open = null;
      element = paragraphElement(document, paragraph, { ...range, startIndex }, read);
    } else if (table && accepted(table) && acceptedRows(table).length > 0) {
      element = tableElement(table, rangeOf(structural));
    }
    if (!element) return [];
    const read = bounded(element);
    // An empty paragraph is only ever locked by a suggestion on it, which leaves it filler.
    const filler =
      element.element.kind === "paragraph" &&
      element.element.runs.length === 0 &&
      (structural.paragraph?.paragraphStyle?.namedStyleType ?? "NORMAL_TEXT") === "NORMAL_TEXT" &&
      content[index + 1]?.paragraph === undefined;
    return [filler ? { ...read, filler: true as const } : read];
  });
}
