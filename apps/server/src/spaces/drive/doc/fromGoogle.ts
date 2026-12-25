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
  readonly rules: number;
  readonly objects: ReadonlyArray<string>;
}

function inline(paragraph: Paragraph): Inline {
  const elements: ReadonlyArray<GoogleParagraphElement> = paragraph.elements ?? [];
  const runs: Array<DriveRun> = [];
  const objects: Array<string> = [];
  let rules = 0;
  let foreign = (paragraph.positionedObjectIds?.length ?? 0) > 0;
  elements.forEach((element, index) => {
    if (element.textRun) {
      const { content = "", textStyle = {} } = element.textRun;
      if (element.textRun.suggestedDeletionIds?.length) foreign = true;
      // Suggested text is not the Doc's content until someone accepts it.
      if (element.textRun.suggestedInsertionIds?.length) {
        foreign = true;
        return;
      }
      const raw = index === elements.length - 1 ? content.replace(/\n$/, "") : content;
      const broken = raw.replaceAll("\u000b", "\n");
      const text = sanitizeDriveText(broken);
      if (text !== broken) foreign = true;
      const link = driveLink(textStyle.link?.url);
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
    else foreign = true;
  });
  return { runs: normalizeRuns(runs), foreign, rules, objects };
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
): DriveDocElement | null {
  const { runs, foreign, rules, objects } = inline(paragraph);
  const blank = runsText(runs).trim() === "";
  if (blank && !paragraph.bullet && !foreign) {
    if (rules === 1 && objects.length === 0)
      return { ...range, element: { kind: "divider" }, locked: false };
    const objectId = objects[0];
    if (
      rules === 0 &&
      objects.length === 1 &&
      objectId !== undefined &&
      document.inlineObjects?.[objectId]?.inlineObjectProperties?.embeddedObject?.imageProperties
        ?.contentUri
    )
      return { ...range, element: { kind: "image", objectId }, locked: false };
  }
  const other = foreign || rules > 0 || objects.length > 0;
  // Nothing to show: leave it out, so no operation can reach it.
  if (other && runs.length === 0) return null;
  // Indexes are computed from the text, so a paragraph that disagrees is never written.
  const locked = other || range.endIndex - range.startIndex !== runsText(runs).length + 1;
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

/** A table the page cannot hold as it is: its text, only to say which page table it was. */
function opaqueTable(
  table: NonNullable<GoogleStructuralElement["table"]>,
  range: DriveRange,
): DriveDocElement {
  const rows = (table.tableRows ?? []).map((row) =>
    (row.tableCells ?? []).map((cell) =>
      normalizeRuns(
        (cell.content ?? []).flatMap((part, index) => [
          ...(index > 0 ? [{ text: "\n" }] : []),
          ...(part.paragraph ? inline(part.paragraph).runs : []),
        ]),
      ),
    ),
  );
  const element = { kind: "table", headerRow: false, rows } as const;
  return { ...range, element, locked: true, opaque: true };
}

function tableElement(
  table: NonNullable<GoogleStructuralElement["table"]>,
  range: DriveRange,
): DriveDocElement {
  const tableRows = table.tableRows ?? [];
  const width = tableRows[0]?.tableCells?.length ?? 0;
  if (width === 0 || width > SPACE_TABLE_MAX_COLUMNS || tableRows.length > SPACE_TABLE_MAX_ROWS)
    return opaqueTable(table, range);
  let locked = false;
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
      const runs: Array<DriveRun> = [];
      for (const [index, part] of content.entries()) {
        if (!part.paragraph) return opaqueTable(table, range);
        const read = inline(part.paragraph);
        if (read.rules > 0 || read.objects.length > 0) return opaqueTable(table, range);
        if (read.foreign || part.paragraph.bullet) locked = true;
        if (index > 0) runs.push({ text: "\n" });
        runs.push(...read.runs);
      }
      const first = content[0];
      const last = content.at(-1);
      if (!first || !last) return opaqueTable(table, range);
      const cellRange = { startIndex: first.startIndex ?? 0, endIndex: last.endIndex ?? 0 };
      const normalized = normalizeRuns(runs);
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
  return content.flatMap((structural, index) => {
    const element = structural.paragraph
      ? paragraphElement(document, structural.paragraph, rangeOf(structural))
      : structural.table
        ? tableElement(structural.table, rangeOf(structural))
        : null;
    if (!element) return [];
    const read = bounded(element);
    const filler =
      !element.locked &&
      element.element.kind === "paragraph" &&
      element.element.runs.length === 0 &&
      (structural.paragraph?.paragraphStyle?.namedStyleType ?? "NORMAL_TEXT") === "NORMAL_TEXT" &&
      content[index + 1]?.paragraph === undefined;
    return [filler ? { ...read, filler: true as const } : read];
  });
}
