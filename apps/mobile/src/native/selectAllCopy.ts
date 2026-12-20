import type { RenderedTextChangeEvent, SelectionCopyEvent } from "react-native-enriched-markdown";

/**
 * Whether a copy took everything in one of the rendered prose views, which is what the system
 * Select All leaves selected: each view selects by itself and its copy offsets restart at 0.
 * A view holding a single word is left out, since a long press selects all of it too.
 */
export function isSelectAllCopy(
  event: Pick<SelectionCopyEvent, "format" | "selection">,
  rendered: Pick<RenderedTextChangeEvent, "text" | "blocks"> | null,
): boolean {
  if (rendered === null || event.format === "imageUrls" || event.selection.start !== 0) {
    return false;
  }
  return rendered.blocks.some(
    (block) =>
      block.kind === "text" &&
      block.end - block.start === event.selection.end &&
      /\S\s+\S/.test(rendered.text.slice(block.start, block.end)),
  );
}
