import type { ComposerTrigger } from "~/composer-logic";

export function continueNoteMentionTrigger({
  text,
  cursor,
  detected,
  anchor,
}: {
  text: string;
  cursor: number;
  detected: ComposerTrigger | null;
  anchor: number | null;
}): ComposerTrigger | null {
  if (detected !== null) return detected;
  if (
    anchor === null ||
    text[anchor] !== "@" ||
    (anchor !== 0 && !/\s/u.test(text[anchor - 1] ?? "")) ||
    anchor >= cursor
  ) {
    return null;
  }
  const query = text.slice(anchor + 1, cursor);
  if (/[\r\n]/u.test(query) || query.trim() === "") return null;
  return { kind: "path", query, rangeStart: anchor, rangeEnd: cursor };
}

export function isMultiWordNoteQuery(trigger: ComposerTrigger | null): boolean {
  return trigger?.kind === "path" && /\s/u.test(trigger.query.trim());
}
