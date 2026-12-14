import type { MoorageArtifactKind, MoorageNoteNode } from "@t3tools/contracts";
import { filePreviewKind } from "@t3tools/shared/filePreview";

const DATA_FILE_PATTERN = /\.(?:csv|tsv|json|jsonl|ndjson|xlsx?|ods|parquet|sqlite3?|db)$/i;

/** Where a file stands in the list. People and agents never choose it themselves. */
export function artifactKindOfFile(file: {
  readonly name: string;
  readonly mimeType: string;
}): MoorageArtifactKind {
  if (DATA_FILE_PATTERN.test(file.name)) return "data";
  if (/^image\//i.test(file.mimeType)) return "picture";
  switch (filePreviewKind(file)) {
    case "image":
      return "picture";
    case "video":
    case "audio":
      return "video";
    case "html":
      return "page";
    default:
      return "document";
  }
}

function noteText(node: MoorageNoteNode): string {
  if (node.text !== undefined) return node.text;
  return (node.content ?? []).map(noteText).join(node.type === "paragraph" ? "" : " ");
}

export const noteWordCount = (note: MoorageNoteNode) =>
  noteText(note).split(/\s+/).filter(Boolean).length;

/** Cuts to a length without leaving half of a surrogate pair. */
export function cutTitle(title: string, fallback: string): string {
  const cut = title
    .trim()
    .slice(0, 255)
    .replace(/[\uD800-\uDBFF]$/u, "")
    .trim();
  return cut || fallback;
}
