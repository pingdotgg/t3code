import type { HighlightScheme } from "../../lib/highlights";

// A pull request's diff grows by a page at a time, so the next hash carries on from the last one.
let lastHashed = { diff: "", hash: 5381 };

function hashReviewDiffKey(diff: string | null | undefined): string {
  if (!diff) {
    return "empty";
  }

  const grown = diff.startsWith(lastHashed.diff);
  let hash = grown ? lastHashed.hash : 5381;
  for (let index = grown ? lastHashed.diff.length : 0; index < diff.length; index += 1) {
    hash = (hash * 33) ^ diff.charCodeAt(index);
  }
  lastHashed = { diff, hash };

  return `${diff.length}:${(hash >>> 0).toString(36)}`;
}

export function buildNativeReviewTokensResetKey(input: {
  readonly threadKey: string | null;
  readonly sectionId: string | null;
  readonly scheme: HighlightScheme;
  readonly diff: string | null | undefined;
  readonly fileCount: number;
  readonly rowCount: number;
}): string {
  return [
    input.threadKey ?? "none",
    input.sectionId ?? "none",
    input.scheme,
    hashReviewDiffKey(input.diff),
    input.fileCount,
    input.rowCount,
  ].join(":");
}
