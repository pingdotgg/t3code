import { Fragment, type Node as ProseMirrorNode } from "@tiptap/pm/model";
import { TextSelection, type Command } from "@tiptap/pm/state";
import { isSpaceDatabaseBlock, mediaAssetId } from "@t2code/client-runtime/spaces";
import { SPACE_COLUMNS_MAX } from "@t2code/contracts/spaces";
import type { SpaceBlock, SpaceBlockId } from "@t2code/contracts/spaces";

import type { SpaceEditorAdapter } from "../adapter";
import { entries } from "../adapterModel";
import { spaceBlockNode } from "../document";
import { insertContentBlock, type StructuralTools } from "../tables/insertBlock";

const blockOf = (node: ProseMirrorNode) => node.attrs.block as SpaceBlock;

const emptyParagraph = (
  id: SpaceBlockId,
  parentId: SpaceBlockId | null,
  order: string,
): SpaceBlock => ({
  id,
  parentId,
  order,
  type: "paragraph",
  version: 1,
  content: { runs: [] },
});

const columnBlock = (id: SpaceBlockId, parentId: SpaceBlockId, order: string): SpaceBlock => ({
  id,
  parentId,
  order,
  type: "column",
  version: 1,
  content: {},
});

function newColumn(
  schema: ProseMirrorNode["type"]["schema"],
  tools: StructuralTools,
  listId: SpaceBlockId,
  previous: SpaceBlock | undefined,
) {
  const column = columnBlock(tools.id(), listId, tools.rank(listId, previous, undefined));
  const body = emptyParagraph(tools.id(), column.id, tools.rank(column.id, undefined, undefined));
  return spaceBlockNode(column, [spaceBlockNode(body, [], false, schema)], false, schema);
}

/** Inserts a list of `count` columns, each with an empty paragraph, and puts the caret in the first. */
export function insertColumns(
  adapter: SpaceEditorAdapter,
  afterId: SpaceBlockId | null,
  count: number,
): Command {
  return insertContentBlock(
    adapter,
    afterId,
    "column_list",
    {},
    {
      caret: 3,
      children: (list, tools, schema) => {
        let previous: SpaceBlock | undefined;
        return Array.from({ length: count }, () => {
          const column = newColumn(schema, tools, list.id, previous);
          previous = blockOf(column);
          return column;
        });
      },
    },
  );
}

/** Adds a column after the last one, with an empty paragraph to write in. */
export function addColumn(adapter: SpaceEditorAdapter, listId: SpaceBlockId): Command {
  return adapter.structural((state, tools) => {
    const list = entries(state.doc).find(
      (item) => item.block.id === listId && item.node.type.name === "spaceColumnList",
    );
    if (!list || list.node.childCount >= SPACE_COLUMNS_MAX || !tools.complete(listId)) return null;
    const column = newColumn(
      state.schema,
      tools,
      listId,
      list.node.lastChild ? blockOf(list.node.lastChild) : undefined,
    );
    const at = list.pos + list.node.nodeSize - 1;
    const tr = state.tr.insert(at, column);
    return tr.setSelection(TextSelection.near(tr.doc.resolve(at + 2)));
  });
}

/** A column's blocks, leaving out the one empty paragraph a fresh column holds. */
function carried(column: ProseMirrorNode): readonly ProseMirrorNode[] {
  const children: ProseMirrorNode[] = [];
  column.forEach((child) => children.push(child));
  const [only] = children;
  return children.length === 1 && only!.type.name === "paragraph" && only!.content.size === 0
    ? []
    : children;
}

/** Media and database blocks cannot change parent in the editor. */
const movable = (nodes: readonly ProseMirrorNode[]) =>
  nodes.every(
    (node) => mediaAssetId(blockOf(node)) === null && !isSpaceDatabaseBlock(blockOf(node)),
  );

/** Re-ranks `nodes` one after another under `parentId`, after `previous` and before `following`. */
function reparented(
  nodes: readonly ProseMirrorNode[],
  parentId: SpaceBlockId | null,
  previous: SpaceBlock | undefined,
  following: SpaceBlock | undefined,
  tools: StructuralTools,
) {
  let before = previous;
  return nodes.map((node) => {
    const block = { ...blockOf(node), parentId, order: tools.rank(parentId, before, following) };
    before = block;
    return node.type.create({ ...node.attrs, block }, node.content, node.marks);
  });
}

/** Removes the last column; its blocks move to the end of the one before it. */
export function removeLastColumn(adapter: SpaceEditorAdapter, listId: SpaceBlockId): Command {
  return adapter.structural((state, tools) => {
    const list = entries(state.doc).find(
      (item) => item.block.id === listId && item.node.type.name === "spaceColumnList",
    );
    if (!list || list.node.childCount < 2) return null;
    const last = list.node.lastChild!;
    const previous = list.node.child(list.node.childCount - 2);
    const previousId = blockOf(previous).id;
    const moving = carried(last);
    if (
      !tools.complete(listId) ||
      !tools.complete(previousId) ||
      !tools.complete(blockOf(last).id) ||
      !movable(moving)
    )
      return null;
    const moved = reparented(
      moving,
      previousId,
      previous.lastChild ? blockOf(previous.lastChild) : undefined,
      undefined,
      tools,
    );
    const lastAt = list.pos + list.node.nodeSize - 1 - last.nodeSize;
    const from = lastAt - previous.nodeSize;
    const grown = previous.type.create(
      previous.attrs,
      previous.content.append(Fragment.from(moved)),
      previous.marks,
    );
    const tr = state.tr.replaceWith(from, lastAt + last.nodeSize, grown);
    return tr.setSelection(TextSelection.near(tr.doc.resolve(from + grown.nodeSize - 1), -1));
  });
}

/** Replaces the list with its blocks, column by column, at the list's own position. */
export function unwrapColumns(adapter: SpaceEditorAdapter, listId: SpaceBlockId): Command {
  return adapter.structural((state, tools) => {
    const all = entries(state.doc);
    const list = all.find(
      (item) => item.block.id === listId && item.node.type.name === "spaceColumnList",
    );
    if (!list || !tools.complete(list.block.parentId) || !tools.complete(listId)) return null;
    const columns: ProseMirrorNode[] = [];
    list.node.forEach((column) => columns.push(column));
    if (columns.some((column) => !tools.complete(blockOf(column).id))) return null;
    const moving = columns.flatMap(carried);
    if (!movable(moving)) return null;
    const { parentId } = list.block;
    const siblings = all.filter((item) => item.block.parentId === parentId);
    const following = siblings[siblings.indexOf(list) + 1]?.block;
    const nodes = reparented(moving, parentId, list.block, following, tools);
    if (nodes.length === 0)
      nodes.push(
        spaceBlockNode(
          emptyParagraph(tools.id(), parentId, tools.rank(parentId, list.block, following)),
          [],
          false,
          state.schema,
        ),
      );
    const tr = state.tr.replaceWith(list.pos, list.pos + list.node.nodeSize, nodes);
    return tr.setSelection(TextSelection.near(tr.doc.resolve(list.pos), 1));
  });
}

/** Gives an empty column one empty paragraph and puts the caret in it. */
export function fillColumn(adapter: SpaceEditorAdapter, columnId: SpaceBlockId): Command {
  return adapter.structural((state, tools) => {
    const entry = entries(state.doc).find(
      (item) => item.block.id === columnId && item.node.type.name === "spaceColumn",
    );
    if (!entry || entry.node.childCount > 0 || !tools.complete(columnId)) return null;
    const body = emptyParagraph(tools.id(), columnId, tools.rank(columnId, undefined, undefined));
    const at = entry.pos + 1;
    const tr = state.tr.insert(at, spaceBlockNode(body, [], false, state.schema));
    return tr.setSelection(TextSelection.near(tr.doc.resolve(at + 1)));
  });
}
