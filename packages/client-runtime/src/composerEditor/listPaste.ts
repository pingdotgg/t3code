import type { JSONContent } from "@tiptap/core";
import { Fragment, type Node as ProseMirrorNode, Slice } from "@tiptap/pm/model";
import type { Transaction } from "@tiptap/pm/state";

import {
  buildTiptapContent,
  joinCompatibleLists,
  LIST_ITEM_NODE_NAMES,
  LIST_NODE_NAMES,
  renumberFollowingItems,
  serializeEditorDoc,
} from "./richTextDoc.ts";

type ListPaste = JSONContent & { wholeTasks?: JSONContent[] };

/**
 * Several lines pasted at the start of a list item continue its list: a pasted list of the same
 * kind gives its items, and plain lines become one item each. Single lines stay inline edits.
 */
export function listToPaste(
  blocks: JSONContent[],
  list: ProseMirrorNode,
  item: ProseMirrorNode,
): ListPaste | undefined {
  const lineItem = (paragraph: JSONContent, index: number): JSONContent => ({
    type: item.type.name,
    attrs:
      index > 0 && item.type.name === "taskItem" ? { ...item.attrs, checked: false } : item.attrs,
    content: [paragraph],
  });
  const indent = String(item.attrs.indent ?? "");
  const listEnd = blocks.findIndex((block) => block.type !== list.type.name);
  // Lists that differ only in their bullets parse as separate blocks.
  const lists = listEnd === -1 ? blocks : blocks.slice(0, listEnd);
  const lines = blocks.slice(lists.length);
  let items: JSONContent[];
  // Final newlines parse as empty lines after the list; each becomes an item, as after plain lines.
  if (
    lists.length > 0 &&
    lines.every((line) => line.type === "paragraph" && !line.content?.length)
  ) {
    items = [
      ...lists.flatMap((block) => moveListItems(block, indent).content ?? []),
      ...lines.map((line, index) => lineItem(line, index + 1)),
    ];
    if (list.type.name === "taskList" && lines.length > 0) {
      return { type: list.type.name, content: items, wholeTasks: items.slice(0, -1) };
    }
  } else if (blocks.every((block) => block.type === "paragraph")) {
    items = blocks.map(lineItem);
    // Plain lines fill an empty task, which keeps its own checkmark.
    const fillsTask = !item.firstChild?.content.size;
    if (
      list.type.name === "taskList" &&
      !fillsTask &&
      blocks.length > 1 &&
      !blocks.at(-1)?.content?.length
    ) {
      const wholeTasks = blocks.slice(0, -1).map((line, index) => lineItem(line, index + 1));
      return { type: list.type.name, content: items, wholeTasks };
    }
  } else {
    return undefined;
  }
  const [head, ...rest] = items;
  if (!head || (rest.length === 0 && (head.content?.length ?? 0) < 2)) return undefined;
  if (list.type.name !== "orderedList") return { type: list.type.name, content: items };
  // The first item joins the caret's item; the paste numbers the rest and moves their nested items.
  const marker = String(item.attrs.marker ?? "");
  const shift = marker.length - String(head.attrs?.marker ?? "").length;
  const children = head.content?.map((child) =>
    shift > 0 ? moveListItems(child, indent + " ".repeat(shift), indent) : child,
  );
  return {
    type: list.type.name,
    content: [{ ...head, attrs: { ...head.attrs, marker }, content: children ?? [] }, ...rest],
  };
}

/** Item indents are absolute source whitespace. Without `from`, each top item gives its own. */
function moveListItems(node: JSONContent, to: string, from?: string): JSONContent {
  const isItem = LIST_ITEM_NODE_NAMES.has(node.type ?? "");
  if (!isItem && !LIST_NODE_NAMES.has(node.type ?? "")) return node;
  const indent = String(node.attrs?.indent ?? "");
  const base = isItem ? (from ?? indent) : from;
  const content = (node.content ?? []).map((child) => moveListItems(child, to, base));
  if (!isItem) return { ...node, content };
  const nested = indent.startsWith(base ?? "") ? indent.slice(base?.length) : indent;
  return { ...node, attrs: { ...node.attrs, indent: `${to}${nested}` }, content };
}

/** Replace the selection, at the start of a list item, with a list from `listToPaste`. */
export function pasteList(tr: Transaction, pastedList: ListPaste): void {
  const { $from, $to } = tr.selection;
  const joinsText = $to.parentOffset < $to.parent.content.size;
  const listPos = $from.before(-2);
  const index = $from.index(-2);
  const marker = String($from.node(-1).attrs.marker ?? "-");
  const pasted = tr.doc.type.schema.nodeFromJSON(pastedList);
  if (pastedList.wholeTasks && tr.selection.empty && $from.index(-1) === 0) {
    // The final newline ends the pasted tasks. Leave the original item and its checkmark intact.
    const { schema } = tr.doc.type;
    tr.insert(
      $from.before(-1),
      pastedList.wholeTasks.map((task) => schema.nodeFromJSON(task)),
    );
    return;
  }
  // Open edges join the first item to the caret's item and the last to the rest of it.
  tr.replaceSelection(Slice.maxOpen(Fragment.from(pasted)));
  if (pasted.type.name === "orderedList") {
    // Number pasted items too: a wider marker (`10.`) moves their nested items.
    renumberFollowingItems(tr, listPos, index, marker);
  } else if (pasted.type.name === "bulletList") {
    tr.doc.nodeAt(listPos)?.forEach((child, offset, childIndex) => {
      const source = pasted.maybeChild(childIndex - index);
      if (!source) return;
      const next = staysBulletItem(child, marker) ? marker : source.attrs.marker;
      if (child.attrs.marker === next) return;
      tr.setNodeMarkup(listPos + 1 + offset, undefined, { ...child.attrs, marker: next });
    });
    splitListByBullet(tr, listPos);
  } else if (pasted.type.name === "taskList") {
    // When the target keeps text or nested items, the open slice also keeps its checkbox.
    const pos = $from.before(-1);
    const item = tr.doc.nodeAt(pos);
    const checked = pasted.child(0).attrs.checked;
    if (item?.type.name === "taskItem" && item.attrs.checked !== checked) {
      tr.setNodeAttribute(pos, "checked", checked);
    }
  }
  // The caret's item may already have nested items, which now follow the pasted ones.
  const { $from: $end } = tr.selection;
  const following = tr.doc.resolve($end.after(-2)).nodeAfter?.firstChild;
  if (following?.attrs.indent === $end.node(-1).attrs.indent) {
    joinCompatibleLists(tr, $end.after(-2));
  }
  if (joinsText) keepJoinedItemLiteral(tr);
}

/** Whether the item reads back as a bullet with `marker`: `* [x] a` is text, `- [x] a` a task. */
function staysBulletItem(item: ProseMirrorNode, marker: string): boolean {
  const paragraph = item.firstChild;
  if (!paragraph || !/^[ \t]*\[|^[-* \t]*$/.test(paragraph.textContent)) return true;
  const { nodes } = item.type.schema;
  const probe = nodes.doc!.create(
    null,
    nodes.bulletList!.create(null, item.type.create({ ...item.attrs, marker }, paragraph)),
  );
  return buildTiptapContent(serializeEditorDoc(probe).value, () => null)[0]?.type === "bulletList";
}

/** Text after the caret can complete a checkbox or rule in the last pasted item. */
function keepJoinedItemLiteral(tr: Transaction): void {
  const { $from } = tr.selection;
  if ($from.depth < 3 || $from.node(-2).type.name !== "bulletList") return;
  const item = $from.node(-1);
  const marker = [item.attrs.marker ?? "-", "*", "+"].find((next) => staysBulletItem(item, next));
  if (marker === (item.attrs.marker ?? "-")) return;
  const listPos = $from.before(-2);
  tr.setNodeMarkup($from.before(-1), undefined, { ...item.attrs, marker });
  splitListByBullet(tr, listPos);
}

/** Markdown starts a new list where the bullet changes, so the document must as well. */
function splitListByBullet(tr: Transaction, listPos: number): void {
  const list = tr.doc.nodeAt(listPos)!;
  let end = listPos + list.nodeSize;
  let itemPos = end - 1;
  for (let i = list.childCount - 1; i > 0; i -= 1) {
    itemPos -= list.child(i).nodeSize;
    if (list.child(i).attrs.marker === list.child(i - 1).attrs.marker) continue;
    tr.split(itemPos);
    end += 2;
  }
  joinCompatibleLists(tr, end);
  joinCompatibleLists(tr, listPos);
}
