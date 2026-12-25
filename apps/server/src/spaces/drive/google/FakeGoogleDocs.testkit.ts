// The Docs half of the fake Google: a body held as one atom per index, so that positions are
// exact in UTF-16 units, with the `documents.get` JSON and `batchUpdate` requests over it.
import * as Schema from "effect/Schema";

import type { GoogleDocument, GoogleTextStyle } from "../types.ts";

export class Refused extends Schema.TaggedError<Refused>()("Refused", {
  status: Schema.Number,
  reason: Schema.String,
  message: Schema.String,
}) {}
export const invalid = (message: string) =>
  new Refused({ status: 400, reason: "INVALID_ARGUMENT", message });

export type FakeRun =
  | string
  | ({ readonly text: string } & Omit<FakeStyle, "link"> & { link?: string });
type FakeStyle = GoogleTextStyle;

export type FakeBlock =
  | string
  | {
      readonly runs: ReadonlyArray<FakeRun>;
      readonly namedStyleType?: string;
      readonly bullet?: {
        readonly kind: "bulleted" | "numbered" | "checkbox";
        readonly level?: number;
      };
    }
  | { readonly table: ReadonlyArray<ReadonlyArray<string>> }
  | { readonly image: { readonly objectId: string; readonly contentUri: string } }
  | { readonly horizontalRule: true }
  /** An element the model lacks, such as `person` or `footnoteReference`. */
  | { readonly other: string };

type ListKind = "bulleted" | "numbered" | "checkbox";
interface Paragraph {
  namedStyleType: string;
  bullet?: { listId: string; nestingLevel: number } | undefined;
}
type Atom = {
  /** The named ranges that cover it; they go when it does. */
  names?: ReadonlyArray<string>;
} & (
  | { readonly t: "sb" | "table" | "row" | "cell" | "tableEnd" }
  | { readonly t: "ch"; readonly ch: string; style: FakeStyle; para?: Paragraph }
  | { readonly t: "img"; readonly objectId: string; style: FakeStyle }
  | { readonly t: "hr"; style: FakeStyle }
  | { readonly t: "other"; readonly key: string; style: FakeStyle }
);
type Inline = Extract<Atom, { style: FakeStyle }>;

export interface FakeDoc {
  atoms: Array<Atom>;
  revision: number;
  readonly lists: Map<string, ListKind>;
  readonly images: Map<string, string>;
}

const isInline = (atom: Atom | undefined): atom is Inline => atom !== undefined && "style" in atom;
const isNewline = (atom: Atom | undefined) => atom?.t === "ch" && atom.ch === "\n";

const paragraphAt = (atoms: ReadonlyArray<Atom>, index: number) => {
  let at = index;
  while (!isNewline(atoms[at])) at++;
  return atoms[at] as Extract<Atom, { t: "ch" }>;
};

/** Paragraph spans `[start, end)`, `end` just past the newline. */
const paragraphs = (atoms: ReadonlyArray<Atom>) => {
  const spans: Array<{ start: number; end: number }> = [];
  let start = -1;
  atoms.forEach((atom, index) => {
    if (!isInline(atom)) return;
    if (start < 0) start = index;
    if (isNewline(atom)) {
      spans.push({ start, end: index + 1 });
      start = -1;
    }
  });
  return spans;
};

const textAtoms = (text: string, style: FakeStyle): Array<Inline> =>
  Array.from({ length: text.length }, (_, i) => ({
    t: "ch",
    ch: text.charAt(i),
    style: { ...style },
  }));

const newline = (para: Paragraph = { namedStyleType: "NORMAL_TEXT" }): Inline => ({
  t: "ch",
  ch: "\n",
  style: {},
  para: { ...para },
});

const presetKind = (preset: string): ListKind =>
  preset.startsWith("NUMBERED")
    ? "numbered"
    : preset === "BULLET_CHECKBOX"
      ? "checkbox"
      : "bulleted";

const tableAtoms = (rows: ReadonlyArray<ReadonlyArray<string>>): Array<Atom> => [
  { t: "table" },
  ...rows.flatMap((row): Array<Atom> => [
    { t: "row" },
    ...row.flatMap((cell): Array<Atom> => [
      { t: "cell" },
      ...cell.split("\n").flatMap((line) => [...textAtoms(line, {}), newline()]),
    ]),
  ]),
  { t: "tableEnd" },
];

let listCounter = 0;

export function buildDoc(blocks: ReadonlyArray<FakeBlock>): FakeDoc {
  const doc: FakeDoc = { atoms: [{ t: "sb" }], revision: 1, lists: new Map(), images: new Map() };
  const lists = new Map<ListKind, string>();
  for (const block of blocks) {
    if (typeof block !== "string" && "table" in block) {
      if (!isNewline(doc.atoms.at(-1))) doc.atoms.push(newline());
      doc.atoms.push(...tableAtoms(block.table));
      continue;
    }
    if (typeof block === "string") {
      doc.atoms.push(...textAtoms(block, {}), newline());
    } else if ("image" in block) {
      doc.images.set(block.image.objectId, block.image.contentUri);
      doc.atoms.push({ t: "img", objectId: block.image.objectId, style: {} }, newline());
    } else if ("horizontalRule" in block) {
      doc.atoms.push({ t: "hr", style: {} }, newline());
    } else if ("other" in block) {
      doc.atoms.push({ t: "other", key: block.other, style: {} }, newline());
    } else {
      for (const run of block.runs) {
        if (typeof run === "string") doc.atoms.push(...textAtoms(run, {}));
        else {
          const { text, link, ...style } = run;
          doc.atoms.push(
            ...textAtoms(text, {
              ...style,
              ...(link === undefined ? {} : { link: { url: link } }),
            }),
          );
        }
      }
      let bullet: Paragraph["bullet"];
      if (block.bullet !== undefined) {
        const { kind, level = 0 } = block.bullet;
        const listId = lists.get(kind) ?? `list-${++listCounter}`;
        lists.set(kind, listId);
        doc.lists.set(listId, kind);
        bullet = { listId, nestingLevel: level };
      }
      doc.atoms.push(newline({ namedStyleType: block.namedStyleType ?? "NORMAL_TEXT", bullet }));
    }
  }
  if (doc.atoms.at(-1)?.t !== "ch") doc.atoms.push(newline());
  return doc;
}

export function renderDocument(id: string, title: string, doc: FakeDoc): GoogleDocument {
  const { atoms } = doc;
  let at = 1;
  const paragraph = () => {
    const startIndex = at;
    const elements: Array<Record<string, unknown>> = [];
    let run: { startIndex: number; text: string; style: FakeStyle; key: string } | undefined;
    const flush = () => {
      if (run === undefined) return;
      elements.push({
        startIndex: run.startIndex,
        endIndex: run.startIndex + run.text.length,
        textRun: { content: run.text, textStyle: run.style },
      });
      run = undefined;
    };
    for (;;) {
      const atom = atoms[at] as Inline;
      if (atom.t === "ch") {
        const key = JSON.stringify([
          atom.style.bold,
          atom.style.italic,
          atom.style.strikethrough,
          atom.style.link?.url,
        ]);
        if (run !== undefined && run.key !== key) flush();
        run ??= { startIndex: at, text: "", style: atom.style, key };
        run.text += atom.ch;
      } else {
        flush();
        elements.push({
          startIndex: at,
          endIndex: at + 1,
          ...(atom.t === "img"
            ? { inlineObjectElement: { inlineObjectId: atom.objectId } }
            : atom.t === "hr"
              ? { horizontalRule: {} }
              : { [atom.key]: {} }),
        });
      }
      at++;
      if (isNewline(atom)) break;
    }
    flush();
    const para = (atoms[at - 1] as { para: Paragraph }).para;
    return {
      startIndex,
      endIndex: at,
      paragraph: {
        elements,
        paragraphStyle: { namedStyleType: para.namedStyleType },
        ...(para.bullet === undefined ? {} : { bullet: { ...para.bullet } }),
      },
    };
  };
  const table = () => {
    const startIndex = at++;
    const tableRows = [];
    while (atoms[at]?.t === "row") {
      at++;
      const tableCells = [];
      while (atoms[at]?.t === "cell") {
        const cellStart = at++;
        const content = [];
        while (isInline(atoms[at])) content.push(paragraph());
        tableCells.push({ startIndex: cellStart, endIndex: at, content });
      }
      tableRows.push({ tableCells });
    }
    return { startIndex, endIndex: ++at, table: { tableRows } };
  };
  const content: Array<Record<string, unknown>> = [{ endIndex: 1, sectionBreak: {} }];
  while (at < atoms.length) content.push(atoms[at]?.t === "table" ? table() : paragraph());
  return {
    documentId: id,
    revisionId: `rev-${doc.revision}`,
    title,
    body: { content },
    namedRanges: Object.fromEntries(
      atoms.flatMap((atom) => atom.names ?? []).map((name) => [name, { name }]),
    ),
    lists: Object.fromEntries(
      [...doc.lists].map(([listId, kind]) => [
        listId,
        {
          listProperties: {
            nestingLevels: Array.from({ length: 9 }, () =>
              kind === "numbered"
                ? { glyphType: "DECIMAL" }
                : kind === "bulleted"
                  ? { glyphSymbol: "●" }
                  : { glyphType: "GLYPH_TYPE_UNSPECIFIED" },
            ),
          },
        },
      ]),
    ),
    inlineObjects: Object.fromEntries(
      [...doc.images].map(([objectId, contentUri]) => [
        objectId,
        {
          inlineObjectProperties: { embeddedObject: { imageProperties: { contentUri } } },
        },
      ]),
    ),
  };
}

// Request shapes are untrusted JSON; the checks below are what Google would refuse.
export function applyRequest(doc: FakeDoc, request: any) {
  const { atoms } = doc;
  const kinds = Object.keys(request);
  if (kinds.length !== 1) throw invalid("Each request must have exactly one kind.");
  const kind = kinds[0]!;
  const body = request[kind];

  const splitsSurrogate = (index: number) => {
    const before = atoms[index - 1];
    return before?.t === "ch" && /[\uD800-\uDBFF]/.test(before.ch);
  };
  const insertionIndex = () => {
    const index: number = body.endOfSegmentLocation ? atoms.length - 1 : body.location?.index;
    if (!Number.isInteger(index) || index < 1 || !isInline(atoms[index]))
      throw invalid(`Index ${index} is not inside a paragraph.`);
    if (splitsSurrogate(index)) throw invalid("Index splits a surrogate pair.");
    return index;
  };
  const range = () => {
    const { startIndex, endIndex } = body.range ?? {};
    if (
      !Number.isInteger(startIndex) ||
      !Number.isInteger(endIndex) ||
      startIndex < 1 ||
      endIndex <= startIndex ||
      endIndex > atoms.length
    )
      throw invalid(`Invalid range ${startIndex}-${endIndex}.`);
    return { startIndex, endIndex } as { startIndex: number; endIndex: number };
  };
  const spansIn = () => {
    const { startIndex, endIndex } = range();
    return paragraphs(atoms).filter((span) => span.start < endIndex && span.end > startIndex);
  };

  switch (kind) {
    case "insertText": {
      const index = insertionIndex();
      const text = String(body.text).replace(/[\u0000-\u0008\u000C-\u001F]/g, "");
      const next = atoms[index] as Inline;
      const previous = atoms[index - 1];
      const source = isInline(previous) && !isNewline(previous) ? previous : next;
      const style = { ...source.style };
      if (style.link?.url !== next.style.link?.url) delete (style as { link?: unknown }).link;
      const para = paragraphAt(atoms, index).para!;
      atoms.splice(
        index,
        0,
        ...textAtoms(text, style).map((atom) =>
          isNewline(atom) ? { ...atom, para: structuredClone(para) } : atom,
        ),
      );
      return;
    }
    case "deleteContentRange": {
      const { startIndex, endIndex } = range();
      if (endIndex > atoms.length - 1) throw invalid("Cannot delete the last newline.");
      if (splitsSurrogate(startIndex) || splitsSurrogate(endIndex))
        throw invalid("Range splits a surrogate pair.");
      let depth = 0;
      for (let i = startIndex; i < endIndex; i++) {
        const atom = atoms[i]!;
        if (atom.t === "table") depth++;
        else if (atom.t === "tableEnd") {
          if (depth-- === 0) throw invalid("Range covers part of a table.");
        } else if ((atom.t === "row" || atom.t === "cell") && depth === 0) {
          throw invalid("Range covers part of a table.");
        } else if (isNewline(atom) && depth === 0) {
          const after = atoms[i + 1]?.t;
          if (after === "cell" || after === "row" || after === "tableEnd")
            throw invalid("Cannot delete the last newline of a table cell.");
          if (after === "table" && i + 1 >= endIndex)
            throw invalid("Cannot delete the newline before a table.");
        }
      }
      if (depth !== 0) throw invalid("Range covers part of a table.");
      atoms.splice(startIndex, endIndex - startIndex);
      return;
    }
    case "updateTextStyle": {
      const { startIndex, endIndex } = range();
      const fields =
        body.fields === "*"
          ? ["bold", "italic", "strikethrough", "link"]
          : String(body.fields).split(",");
      for (const atom of atoms.slice(startIndex, endIndex)) {
        if (!isInline(atom)) continue;
        const style: Record<string, unknown> = { ...atom.style };
        for (const field of fields) {
          if (body.textStyle?.[field] === undefined) delete style[field];
          else style[field] = body.textStyle[field];
        }
        atom.style = style as FakeStyle;
      }
      return;
    }
    case "updateParagraphStyle": {
      // Indents are not modelled, so they can only be reset.
      const fields = String(body.fields).split(",");
      const known = ["namedStyleType", "indentStart", "indentFirstLine"];
      if (
        fields.some((field) => !known.includes(field)) ||
        body.paragraphStyle?.indentStart !== undefined ||
        body.paragraphStyle?.indentFirstLine !== undefined
      )
        throw invalid(`Unsupported fields ${body.fields}.`);
      const spans = spansIn();
      if (!fields.includes("namedStyleType")) return;
      for (const span of spans)
        paragraphAt(atoms, span.start).para!.namedStyleType =
          body.paragraphStyle.namedStyleType ?? "NORMAL_TEXT";
      return;
    }
    case "createParagraphBullets": {
      const spans = spansIn();
      if (spans.length === 0) return;
      const listKind = presetKind(body.bulletPreset);
      const all = paragraphs(atoms);
      // Docs joins the list just before, never the one after.
      const before = all[all.findIndex((span) => span.start === spans[0]!.start) - 1];
      const previous = before && paragraphAt(atoms, before.start).para!.bullet?.listId;
      const listId =
        previous !== undefined && doc.lists.get(previous) === listKind
          ? previous
          : `list-${++listCounter}`;
      doc.lists.set(listId, listKind);
      // Leading tabs set the nesting level and are removed; work backwards so indices hold.
      for (const span of spans.toReversed()) {
        const para = paragraphAt(atoms, span.start).para!;
        let tabs = 0;
        while (
          atoms[span.start + tabs]?.t === "ch" &&
          (atoms[span.start + tabs] as any).ch === "\t"
        )
          tabs++;
        para.bullet = { listId, nestingLevel: tabs || (para.bullet?.nestingLevel ?? 0) };
        atoms.splice(span.start, tabs);
      }
      return;
    }
    case "createNamedRange": {
      const { startIndex, endIndex } = range();
      for (const atom of atoms.slice(startIndex, endIndex))
        atom.names = [...(atom.names ?? []), body.name];
      return;
    }
    case "deleteNamedRange": {
      if (!atoms.some((atom) => atom.names?.includes(body.name)))
        throw invalid("No such named range.");
      for (const atom of atoms)
        if (atom.names) atom.names = atom.names.filter((name) => name !== body.name);
      return;
    }
    case "deleteParagraphBullets": {
      for (const span of spansIn()) delete paragraphAt(atoms, span.start).para!.bullet;
      return;
    }
    case "insertTable": {
      const index = insertionIndex();
      const para = paragraphAt(atoms, index).para!;
      const rows = Array.from({ length: body.rows }, () =>
        Array.from({ length: body.columns }, () => ""),
      );
      atoms.splice(index, 0, newline(para), ...tableAtoms(rows));
      return;
    }
    case "insertTableRow":
    case "deleteTableRow":
    case "insertTableColumn":
    case "deleteTableColumn": {
      const cell = body.tableCellLocation;
      const start: number = cell?.tableStartLocation?.index;
      if (atoms[start]?.t !== "table") throw invalid("No table starts at that index.");
      const rows: Array<Array<Array<Atom>>> = [];
      let at = start + 1;
      while (atoms[at]?.t === "row") {
        at++;
        const cells: Array<Array<Atom>> = [];
        while (atoms[at]?.t === "cell") {
          const from = at++;
          while (isInline(atoms[at])) at++;
          cells.push(atoms.slice(from, at));
        }
        rows.push(cells);
      }
      const row: number = cell.rowIndex ?? 0;
      const column: number = cell.columnIndex ?? 0;
      if (rows[row]?.[column] === undefined) throw invalid("No such table cell.");
      const empty = (): Array<Atom> => [{ t: "cell" }, newline()];
      if (kind === "insertTableRow")
        rows.splice(row + (body.insertBelow ? 1 : 0), 0, rows[row]!.map(empty));
      else if (kind === "deleteTableRow") rows.splice(row, 1);
      else if (kind === "insertTableColumn")
        for (const cells of rows) cells.splice(column + (body.insertRight ? 1 : 0), 0, empty());
      else for (const cells of rows) cells.splice(column, 1);
      const replaced: Array<Atom> =
        rows.length === 0 || rows[0]!.length === 0
          ? []
          : [
              { t: "table" },
              ...rows.flatMap((cells): Array<Atom> => [{ t: "row" }, ...cells.flat()]),
              { t: "tableEnd" },
            ];
      atoms.splice(start, at + 1 - start, ...replaced);
      return;
    }
    default:
      throw invalid(`The fake does not support ${kind}.`);
  }
}
