import type { Node as ProseMirrorNode, Schema } from "@tiptap/pm/model";
import { canEditSpaceBlock, isSpaceTableBlock } from "@t2code/client-runtime/spaces";
import type {
  SpaceBlock,
  SpaceMark,
  SpaceRichText,
  SpaceTableBlock,
} from "@t2code/contracts/spaces";

const MENTION_TYPES: ReadonlySet<string> = new Set([
  "page_mention",
  "block_mention",
  "thread_mention",
]);

const cellEditable = (runs: SpaceRichText) =>
  runs.every(
    (run) =>
      new Set(run.marks.map((mark) => mark.type)).size === run.marks.length &&
      run.marks.filter((mark) => MENTION_TYPES.has(mark.type)).length <= 1,
  );

// A table can hold 2000 cells and the editor asks on every transaction; content objects stay
// identical while a table is unchanged.
const editable = new WeakMap<object, boolean>();

/** A strictly decoded table whose cells use only marks the editor can show. */
export function isEditableSpaceTable(block: SpaceBlock): block is SpaceTableBlock {
  const { content } = block;
  if (block.type !== "table" || typeof content !== "object" || content === null) return false;
  let known = editable.get(content);
  if (known === undefined) {
    known =
      isSpaceTableBlock(block) &&
      canEditSpaceBlock(block) &&
      block.content.rows.every((row) => row.every(cellEditable));
    editable.set(content, known);
  }
  return known;
}

function cellNode(runs: SpaceRichText, schema: Schema) {
  return schema.nodes.spaceTableCell!.create(
    null,
    runs.flatMap((run) =>
      run.text
        ? [
            schema.text(
              run.text,
              run.marks.map((value) => schema.marks[`space_${value.type}`]!.create({ value })),
            ),
          ]
        : [],
    ),
  );
}

/** The ProseMirror table for a strictly decoded table block. */
export function spaceTableNode(block: SpaceTableBlock, schema: Schema): ProseMirrorNode {
  return schema.nodes.spaceTable!.create(
    { block },
    block.content.rows.map((row) =>
      schema.nodes.spaceTableRow!.create(
        null,
        row.map((cell) => cellNode(cell, schema)),
      ),
    ),
  );
}

function cellRuns(cell: ProseMirrorNode): SpaceRichText {
  const runs: { text: string; marks: readonly SpaceMark[] }[] = [];
  cell.forEach((child) => {
    if (!child.isText) throw new Error("Unsupported rich text node");
    runs.push({
      text: child.text!,
      marks: child.marks.map((mark) => mark.attrs.value as SpaceMark),
    });
  });
  return runs;
}

const derived = new WeakMap<ProseMirrorNode, SpaceTableBlock["content"]>();

/**
 * The block content a table node stands for. An untouched table keeps the stored content, so a
 * save never rewrites a table only because its runs were merged on the way in.
 */
export function spaceTableContent(node: ProseMirrorNode): SpaceTableBlock["content"] {
  const known = derived.get(node);
  if (known) return known;
  const original = node.attrs.block as SpaceBlock;
  if (!isEditableSpaceTable(original)) throw new Error("Read-only content");
  const rebuilt = spaceTableNode(original, node.type.schema);
  const content = rebuilt.content.eq(node.content)
    ? original.content
    : {
        headerRow: original.content.headerRow,
        rows: Array.from({ length: node.childCount }, (_, row) => {
          const cells: SpaceRichText[] = [];
          node.child(row).forEach((cell) => cells.push(cellRuns(cell)));
          return cells;
        }),
      };
  derived.set(node, content);
  return content;
}
