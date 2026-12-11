import type { Node as ProseMirrorNode, Schema } from "@tiptap/pm/model";
import {
  canEditSpaceBlock,
  isKnownSpaceBlock,
  isSpaceBookmarkBlock,
  isSpaceColumnBlock,
  isSpaceColumnListBlock,
  isSpaceListItem,
  isSpaceSyncedBlock,
  isSpaceSyncedRef,
  isSpaceTableOfContentsBlock,
  isSpaceTabPaneBlock,
  isSpaceTabsBlock,
  spaceBlockHoldsChildren,
  spaceBlockRuns,
  mediaAssetId,
} from "@t2code/client-runtime/spaces";
import { spaceNestingAllowed } from "@t2code/contracts/spaces";
import type {
  SpaceBlock,
  SpaceBlockId,
  SpaceBlockWindow,
  SpaceMark,
  SpaceRichText,
} from "@t2code/contracts/spaces";

import { spaceSchema } from "./schema";
import { isEditableSpaceTable, spaceTableContent, spaceTableNode } from "./tables/tableDocument";

export interface SpaceEditorWindow extends SpaceBlockWindow {
  readonly committedIds?: readonly SpaceBlockId[];
  // Membership alone cannot prove adjacency or that a container has no unloaded children.
  readonly completeParents: readonly (SpaceBlockId | null)[];
}

export function sameSpaceValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b))
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((value, i) => sameSpaceValue(value, b[i]))
    );
  if (a && b && typeof a === "object" && typeof b === "object") {
    const left = Object.entries(a);
    const right = Object.entries(b);
    return (
      left.length === right.length &&
      left.every(
        ([key, value]) => Object.hasOwn(b, key) && sameSpaceValue(value, Reflect.get(b, key)),
      )
    );
  }
  return false;
}

const MENTION_MARKS: ReadonlySet<string> = new Set([
  "page_mention",
  "block_mention",
  "thread_mention",
]);
export const SPACE_MENTION_MARK_NAMES: readonly string[] = [...MENTION_MARKS].map(
  (type) => `space_${type}`,
);

export function spaceEditorRuns(block: SpaceBlock): SpaceRichText | null {
  if (
    isKnownSpaceBlock(block) &&
    (block.type === "image" || block.type === "pdf" || block.type === "video")
  )
    return block.content.caption ?? [];
  return spaceBlockRuns(block);
}
export function canEditSpaceEditorBlock(block: SpaceBlock) {
  if (block.type === "table") return isEditableSpaceTable(block);
  const runs = spaceEditorRuns(block);
  return (
    canEditSpaceBlock(block) &&
    (!runs ||
      runs.every(
        (run) =>
          new Set(run.marks.map((mark) => mark.type)).size === run.marks.length &&
          run.marks.filter((m) => MENTION_MARKS.has(m.type)).length <= 1,
      ))
  );
}

export function spaceMentionSpans(doc: ProseMirrorNode) {
  const spans: { from: number; to: number; mark: SpaceMark }[] = [];
  doc.descendants((node, from) => {
    if (!node.isText) return;
    const mark = node.marks.find((m) => SPACE_MENTION_MARK_NAMES.includes(m.type.name))?.attrs
      .value as SpaceMark | undefined;
    if (!mark) return;
    const previous = spans.at(-1),
      to = from + node.nodeSize;
    if (previous?.to === from && sameSpaceValue(previous.mark, mark)) previous.to = to;
    else spans.push({ from, to, mark });
  });
  return spans;
}
export function spaceMentionRangeSafe(doc: ProseMirrorNode, from: number, to: number) {
  return spaceMentionSpans(doc).every((span) =>
    from === to
      ? from <= span.from || from >= span.to
      : from >= span.to || to <= span.from || (from <= span.from && to >= span.to),
  );
}

function richTextNodes(runs: SpaceRichText, schema: Schema = spaceSchema) {
  return runs.flatMap((run) =>
    run.text
      ? [
          schema.text(
            run.text,
            run.marks.map((value) => schema.marks[`space_${value.type}`]!.create({ value })),
          ),
        ]
      : [],
  );
}

export function spaceBlockNode(
  block: SpaceBlock,
  children: readonly ProseMirrorNode[] = [],
  readOnly = false,
  schema: Schema = spaceSchema,
): ProseMirrorNode {
  const attrs = { block };
  const runs = spaceBlockRuns(block);
  if (!readOnly && isSpaceTabsBlock(block)) return schema.nodes.tabs!.create(attrs, children);
  if (!readOnly && isSpaceTabPaneBlock(block)) return schema.nodes.tabPane!.create(attrs, children);
  if (!readOnly && isSpaceSyncedBlock(block))
    return schema.nodes.syncedBlock!.create(attrs, children);
  if (!readOnly && isSpaceSyncedRef(block)) return schema.nodes.syncedRef!.create(attrs);
  if (!readOnly && isSpaceTableOfContentsBlock(block)) return schema.nodes.spaceToc!.create(attrs);
  if (!readOnly && isSpaceColumnListBlock(block))
    return schema.nodes.spaceColumnList!.create(attrs, children);
  if (!readOnly && isSpaceColumnBlock(block))
    return schema.nodes.spaceColumn!.create(attrs, children);
  if (!readOnly && isSpaceBookmarkBlock(block)) return schema.nodes.spaceBookmark!.create(attrs);
  if (!readOnly && isEditableSpaceTable(block)) return spaceTableNode(block, schema);
  if (!readOnly && canEditSpaceEditorBlock(block) && mediaAssetId(block))
    return schema.nodes.spaceMedia!.create(attrs, richTextNodes(spaceEditorRuns(block)!, schema));
  if (!readOnly && canEditSpaceEditorBlock(block) && runs) {
    const inline = richTextNodes(runs, schema);
    return schema.nodes[block.type]!.create(
      attrs,
      isSpaceListItem(block) ? [schema.nodes.spaceBody!.create(null, inline), ...children] : inline,
    );
  }
  if (
    !readOnly &&
    canEditSpaceEditorBlock(block) &&
    isKnownSpaceBlock(block) &&
    block.type === "code"
  ) {
    return schema.nodes.code!.create(
      attrs,
      block.content.text ? schema.text(block.content.text) : null,
    );
  }
  return schema.nodes.spaceAtom!.create(attrs);
}

export function spaceWindowDocument(
  window: SpaceEditorWindow,
  maxBlocks: number,
  maxDepth: number,
  schema: Schema = spaceSchema,
): ProseMirrorNode {
  if (window.blocks.length > maxBlocks) throw new Error("Loaded block window exceeds editor limit");
  if (!Number.isSafeInteger(window.revision) || window.revision < 0)
    throw new Error("Invalid window revision");
  const byId = new Map(window.blocks.map((block) => [block.id, block]));
  if (byId.size !== window.blocks.length) throw new Error("Duplicate block ID");
  const readOnlyIds = new Set<SpaceBlockId>();
  const misplaced = new Set<SpaceBlockId>();
  const ancestorTypes = (block: SpaceBlock) => {
    const types: string[] = [];
    for (
      let parent = block.parentId === null ? undefined : byId.get(block.parentId);
      parent && types.length < byId.size;
      parent = parent.parentId === null ? undefined : byId.get(parent.parentId)
    )
      types.push(parent.type);
    return types;
  };
  for (const block of window.blocks) {
    const nearest = block.parentId === null ? undefined : byId.get(block.parentId);
    const placed =
      block.type === "tab_pane"
        ? isSpaceTabPaneBlock(block) && nearest?.type === "tabs"
        : block.type === "column"
          ? isSpaceColumnBlock(block) && nearest?.type === "column_list"
          : !nearest || spaceNestingAllowed(block.type, ancestorTypes(block));
    if (!placed) misplaced.add(block.id);
  }
  for (const block of window.blocks) {
    const seen = new Set([block.id]);
    let parent = block.parentId;
    if (misplaced.has(block.id)) readOnlyIds.add(block.id);
    while (parent !== null && byId.has(parent)) {
      if (seen.has(parent)) throw new Error("Block parent cycle");
      seen.add(parent);
      if (seen.size > maxDepth) throw new Error("Editor nesting limit exceeded");
      const ancestor = byId.get(parent)!;
      if (
        !spaceBlockHoldsChildren(ancestor) ||
        !canEditSpaceEditorBlock(ancestor) ||
        misplaced.has(ancestor.id)
      )
        readOnlyIds.add(block.id);
      parent = ancestor.parentId;
    }
  }
  const nests = (block: SpaceBlock) =>
    block.parentId !== null && byId.has(block.parentId) && !readOnlyIds.has(block.id);
  const build = (block: SpaceBlock): ProseMirrorNode =>
    spaceBlockNode(
      block,
      window.blocks.filter((child) => child.parentId === block.id && nests(child)).map(build),
      readOnlyIds.has(block.id),
      schema,
    );
  return schema.nodes.doc!.create(null, window.blocks.filter((block) => !nests(block)).map(build));
}

function nodeRuns(node: ProseMirrorNode): SpaceRichText {
  const runs: { text: string; marks: readonly SpaceMark[] }[] = [];
  node.forEach((child) => {
    if (!child.isText) throw new Error("Unsupported rich text node");
    runs.push({
      text: child.text!,
      marks: child.marks.map((mark) => mark.attrs.value as SpaceMark),
    });
  });
  return runs;
}

const LEAF_NODES = ["spaceAtom", "syncedRef", "spaceToc", "spaceBookmark"];
const CONTAINER_NODES = ["tabs", "tabPane", "syncedBlock", "spaceColumnList", "spaceColumn"];

export function spaceDocumentBlocks(doc: ProseMirrorNode): readonly SpaceBlock[] {
  const result: SpaceBlock[] = [];
  const walk = (node: ProseMirrorNode, parentId: SpaceBlockId | null) => {
    const original = node.attrs.block as SpaceBlock;
    if (!original?.id) throw new Error("Missing canonical block identity");
    let block = { ...original, parentId };
    const container = CONTAINER_NODES.includes(node.type.name);
    if (!LEAF_NODES.includes(node.type.name) && !container) {
      if (node.type.name === "spaceTable") {
        block = { ...block, content: spaceTableContent(node) };
      } else if (node.type.name === "code") {
        const content = {
          text: node.textContent,
          language:
            isKnownSpaceBlock(original) && original.type === "code"
              ? original.content.language
              : "",
        };
        block = {
          ...block,
          content: sameSpaceValue(content, original.content) ? original.content : content,
        };
      } else {
        const body = isSpaceListItem(original) ? node.firstChild! : node;
        const originalNode = spaceBlockNode(original, [], false, node.type.schema);
        const originalBody = isSpaceListItem(original) ? originalNode.firstChild! : originalNode;
        if (!body.content.eq(originalBody.content)) {
          if (!isKnownSpaceBlock(original)) throw new Error("Read-only content");
          if (mediaAssetId(original))
            block = { ...block, content: { ...original.content, caption: nodeRuns(body) } };
          else if ("runs" in original.content)
            block = { ...block, content: { ...original.content, runs: nodeRuns(body) } };
          else throw new Error("Read-only content");
        }
      }
    }
    result.push(block);
    if (container) node.forEach((child) => walk(child, original.id));
    else if (isSpaceListItem(original) && node.type.name !== "spaceAtom")
      node.forEach((child, _offset, i) => {
        if (i > 0) walk(child, original.id);
      });
  };
  doc.forEach((node) => walk(node, (node.attrs.block as SpaceBlock).parentId));
  return result;
}
