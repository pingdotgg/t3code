import type { SpaceBlock, SpaceBlockId } from "@t2code/contracts/spaces";

/**
 * Blocks to show on their own: a block whose parent is not among them moves to the top level, and
 * siblings keep their stored order.
 */
export function spaceHistoryPreviewBlocks(blocks: readonly SpaceBlock[]): readonly SpaceBlock[] {
  const ids = new Set<SpaceBlockId>(blocks.map((block) => block.id));
  return blocks.map((block) =>
    block.parentId === null || ids.has(block.parentId) ? block : { ...block, parentId: null },
  );
}
