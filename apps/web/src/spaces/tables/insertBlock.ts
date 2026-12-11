import { TextSelection, type Command } from "@tiptap/pm/state";
import { spaceNestingAllowed } from "@t2code/contracts/spaces";
import type { SpaceBlock, SpaceBlockId } from "@t2code/contracts/spaces";

import type { SpaceEditorAdapter } from "../adapter";
import { entries } from "../adapterModel";
import { spaceBlockNode } from "../document";

const TABLE_SIZE = 3;

/**
 * Inserts a block with no children after `afterId` inside its parent. An empty paragraph there is
 * replaced by a block with a new id, because the server refuses a type change into these kinds.
 */
function insertContentBlock(
  adapter: SpaceEditorAdapter,
  afterId: SpaceBlockId | null,
  type: string,
  content: SpaceBlock["content"],
  caret: "cell" | "after",
): Command {
  return adapter.structural((state, tools) => {
    const all = entries(state.doc);
    const top = afterId === null ? undefined : all.find((item) => item.block.id === afterId);
    if (afterId !== null && !top) return null;
    const parentId = top?.block.parentId ?? null;
    const parent = parentId === null ? undefined : all.find((item) => item.block.id === parentId);
    if (!tools.complete(parentId) || !spaceNestingAllowed(type, parent ? [parent.block.type] : []))
      return null;
    const siblings = all.filter((item) => item.block.parentId === parentId);
    const index = top ? siblings.indexOf(top) : siblings.length - 1;
    const replace =
      top?.block.type === "paragraph" && top.node.textContent === "" && top.node.childCount === 0;
    const following = siblings[index + 1]?.block;
    const block: SpaceBlock = {
      id: tools.id(),
      parentId,
      order: tools.rank(parentId, siblings[replace ? index - 1 : index]?.block, following),
      type,
      version: 1,
      content,
    };
    const nodes = [spaceBlockNode(block, [], false, state.schema)];
    if (!following)
      nodes.push(
        spaceBlockNode(
          {
            id: tools.id(),
            parentId,
            order: tools.rank(parentId, block, undefined),
            type: "paragraph",
            version: 1,
            content: { runs: [] },
          },
          [],
          false,
          state.schema,
        ),
      );
    const from = !top ? state.doc.content.size : replace ? top.pos : top.pos + top.node.nodeSize;
    const tr = state.tr.replaceWith(
      from,
      top && replace ? top.pos + top.node.nodeSize : from,
      nodes,
    );
    return tr.setSelection(
      TextSelection.near(
        tr.doc.resolve(caret === "cell" ? from + 3 : from + nodes[0]!.nodeSize),
        1,
      ),
    );
  });
}

/** Inserts a 3 by 3 table with a header row and puts the caret in its first cell. */
export function insertTable(adapter: SpaceEditorAdapter, afterId: SpaceBlockId | null): Command {
  const row = Array.from({ length: TABLE_SIZE }, () => []);
  return insertContentBlock(
    adapter,
    afterId,
    "table",
    { headerRow: true, rows: Array.from({ length: TABLE_SIZE }, () => row) },
    "cell",
  );
}

/** Inserts a table of contents; the caret moves to the block after it. */
export function insertTableOfContents(
  adapter: SpaceEditorAdapter,
  afterId: SpaceBlockId | null,
): Command {
  return insertContentBlock(adapter, afterId, "table_of_contents", {}, "after");
}
