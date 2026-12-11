import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { isKnownSpaceBlock } from "@t2code/client-runtime/spaces";
import type { SpaceBlock, SpaceBlockId } from "@t2code/contracts/spaces";

export interface TocHeading {
  readonly id: SpaceBlockId;
  readonly level: 1 | 2 | 3;
  readonly text: string;
}

const byDoc = new WeakMap<ProseMirrorNode, readonly TocHeading[]>();

/** The headings of the live document in reading order; one pass per document, shared by every table of contents. */
export function tocHeadings(doc: ProseMirrorNode): readonly TocHeading[] {
  const known = byDoc.get(doc);
  if (known) return known;
  const headings: TocHeading[] = [];
  doc.descendants((node) => {
    const block = node.attrs.block as SpaceBlock | undefined;
    if (
      node.type.name === "heading" &&
      block &&
      isKnownSpaceBlock(block) &&
      block.type === "heading"
    ) {
      const text = node.textContent.replace(/\s+/g, " ").trim();
      if (text !== "") headings.push({ id: block.id, level: block.content.level, text });
    }
    return node.type.name !== "spaceTable";
  });
  byDoc.set(doc, headings);
  return headings;
}

/** Where heading `id` starts inside its text, or null when it is not in the document. */
export function tocHeadingStart(doc: ProseMirrorNode, id: SpaceBlockId): number | null {
  let start: number | null = null;
  doc.descendants((node, pos) => {
    if (start !== null) return false;
    if (node.type.name === "heading" && (node.attrs.block as SpaceBlock | undefined)?.id === id)
      start = pos + 1;
    return start === null;
  });
  return start;
}
