import type { ChangeTypes } from "@pierre/diffs/types";

/**
 * The part of a withheld file's own diff that belongs to one entry of the file list. A regular file
 * turned into a symlink, or back, is a deletion and a creation at one path. The two entries never
 * share a part, even when the answer has only one: viewers key files by their parsed diff.
 */
export function withheldDiffFile<F>(
  loaded: ReadonlyArray<F>,
  type: ChangeTypes,
  typeOf: (file: F) => ChangeTypes,
): F | undefined {
  const exact = loaded.find((file) => typeOf(file) === type);
  if (exact !== undefined || type === "deleted") return exact;
  return loaded.find((file) => typeOf(file) !== "deleted");
}
