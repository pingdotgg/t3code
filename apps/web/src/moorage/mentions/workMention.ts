import type { ElementContent } from "hast";

export type WorkKind = "bug" | "story" | "feature" | "task";

/** A Work Item as a message names it. A kind's word only names an item of that kind. */
export interface WorkMention {
  readonly kind: WorkKind | null;
  readonly number: number;
}

// "Bug 233", "Story #12", "Task 7", "Work Item 7". A bare `#233` is left alone: it means a pull request too.
const WORDS = String.raw`([Bb]ug|[Ss]tory|[Ff]eature|[Tt]ask|[Ww]ork [Ii]tem)[  ]?#?(\d{1,9})(?![\p{L}\p{N}_])`;
const IN_TEXT = new RegExp(String.raw`(?<![\p{L}\p{N}_#/.-])${WORDS}`, "gu");
const AS_LABEL = new RegExp(String.raw`^\s*${WORDS}`, "u");

const mentionOf = (word: string, number: string): WorkMention => {
  const kind = word.toLowerCase();
  return { kind: kind === "work item" ? null : (kind as WorkKind), number: Number(number) };
};

const markerOf = ({ kind, number }: WorkMention) => `${kind ?? "item"}:${number}`;

export function readWorkMarker(marker: unknown): WorkMention | null {
  const [, kind, number] = /^(bug|story|feature|task|item):(\d+)$/.exec(String(marker)) ?? [];
  if (kind === undefined || number === undefined) return null;
  return { kind: kind === "item" ? null : (kind as WorkKind), number: Number(number) };
}

/** A link's text that names an item, for a link that leads nowhere. */
export function workMentionInLabel(label: string): WorkMention | null {
  const [, word, number] = AS_LABEL.exec(label) ?? [];
  return word === undefined || number === undefined ? null : mentionOf(word, number);
}

/**
 * Prose split around the items it names, each as an anchor without an address that the chat's
 * link renderer draws as the item's chip, or as its text when there is no such item.
 */
export function workMentionParts(value: string): ElementContent[] | null {
  const parts: ElementContent[] = [];
  let start = 0;
  for (const found of value.matchAll(IN_TEXT)) {
    const [text, word, number] = found;
    if (word === undefined || number === undefined) continue;
    if (found.index > start) parts.push({ type: "text", value: value.slice(start, found.index) });
    parts.push({
      type: "element",
      tagName: "a",
      properties: { dataMoorageWork: markerOf(mentionOf(word, number)) },
      children: [{ type: "text", value: text }],
    });
    start = found.index + text.length;
  }
  if (start === 0) return null;
  if (start < value.length) parts.push({ type: "text", value: value.slice(start) });
  return parts;
}
