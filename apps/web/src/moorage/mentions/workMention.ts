import type { Element, ElementContent, Root } from "hast";

export type WorkKind = "bug" | "story" | "feature" | "task";

/** A Work Item as a message names it. A kind's word only names an item of that kind. */
export interface WorkMention {
  readonly kind: WorkKind | null;
  readonly number: number;
}

// "Bug 233", "Story #12", "Task#7", "Work Item 7". A bare `#233` is left alone: it means a pull
// request too. "Task 1.2" and "Bug 233.ts" name no item.
const WORDS = String.raw`(Bug|Story|Feature|Task|Work Item)(?:[  ]#?|#)(\d{1,9})(?![\p{L}\p{N}_]|\.[\p{L}\p{N}])`;
const IN_TEXT = new RegExp(String.raw`(?<![\p{L}\p{N}_#/.-])${WORDS}`, "gu");
const AS_LABEL = new RegExp(String.raw`^\s*${WORDS}[\s\p{P}]*$`, "u");

/** A link's whole text, when it names an item. */
export function workMentionInLabel(label: string): WorkMention | null {
  const [, word, number] = AS_LABEL.exec(label) ?? [];
  if (word === undefined || number === undefined) return null;
  const kind = word.toLowerCase();
  return { kind: kind === "work item" ? null : (kind as WorkKind), number: Number(number) };
}

const SKIPPED = new Set(["a", "code", "pre", "kbd", "svg", "math", "script", "style"]);

function mentionParts(value: string): ElementContent[] | null {
  const parts: ElementContent[] = [];
  let start = 0;
  for (const found of value.matchAll(IN_TEXT)) {
    const [text] = found;
    if (found.index > start) parts.push({ type: "text", value: value.slice(start, found.index) });
    parts.push({
      type: "element",
      tagName: "a",
      // Where no chip may show, the link renderer shows an anchor so marked as its text.
      properties: { dataMoorageWork: "" },
      children: [{ type: "text", value: text }],
    });
    start = found.index + text.length;
  }
  if (start === 0) return null;
  if (start < value.length) parts.push({ type: "text", value: value.slice(start) });
  return parts;
}

/**
 * Splits sanitized prose around the items it names, each as an anchor without an address that the
 * chat's link renderer draws as the item's chip, or as its text where there is no such item.
 */
export function addWorkMentions(node: Root | Element): void {
  const children: ElementContent[] = [];
  let changed = false;
  for (const child of node.children as ElementContent[]) {
    if (child.type === "element" && !SKIPPED.has(child.tagName)) addWorkMentions(child);
    const parts = child.type === "text" ? mentionParts(child.value) : null;
    if (parts) changed = true;
    children.push(...(parts ?? [child]));
  }
  if (changed) node.children = children;
}
