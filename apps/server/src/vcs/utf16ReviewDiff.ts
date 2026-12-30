import type { ReviewDiffFileStat } from "@t3tools/contracts/review";
import { filePreviewEncoding } from "@t3tools/shared/filePreview";
import { quoteGitPatchPath } from "@t3tools/shared/gitPatchPath";
import { FILE_HEADERS_ONLY, formatPatch, structuredPatch } from "diff";

export function decodeUtf16(bytes: Uint8Array) {
  const encoding = filePreviewEncoding(bytes);
  if (encoding !== "utf-16le" && encoding !== "utf-16be") return null;
  try {
    const text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
    return text.includes("\0") ? null : text;
  } catch {
    return null;
  }
}

// structuredPatch forwards the comparator to diffLines. Its ignoreWhitespace option
// only trims line ends, while Git's -w also ignores spaces and tabs inside a line.
function equalIgnoringGitWhitespace(left: string, right: string) {
  return left === right || left.replace(/[ \t\r\n]/g, "") === right.replace(/[ \t\r\n]/g, "");
}

// Two-sided line diffs can cost quadratic search time, so cap their edits
// instead of wall-clock time, which made the same file binary or text
// depending on machine load. Past the cap the file deterministically stays binary.
const MAX_REVIEW_DIFF_EDITS = 2_000;

// Additions, deletions, and line-aligned appends or truncations need no edit
// search, so the cap would only reject cheap diffs with many edited lines.
function isOneSidedDiff(before: string, after: string) {
  return (
    before === "" ||
    after === "" ||
    (before.endsWith("\n") && after.startsWith(before)) ||
    (after.endsWith("\n") && before.startsWith(after))
  );
}

export function utf16ReviewDiff(
  file: ReviewDiffFileStat,
  before: string,
  after: string,
  options: { ignoreWhitespace?: boolean; includePatch?: boolean },
) {
  const patchOptions = {
    context: 3,
    maxEditLength: isOneSidedDiff(before, after) ? undefined : MAX_REVIEW_DIFF_EDITS,
    comparator: options.ignoreWhitespace ? equalIgnoringGitWhitespace : undefined,
  };
  const patch = structuredPatch(
    file.changeType === "new"
      ? "/dev/null"
      : quoteGitPatchPath(`a/${file.previousPath ?? file.path}`),
    file.changeType === "deleted" ? "/dev/null" : quoteGitPatchPath(`b/${file.path}`),
    before,
    after,
    undefined,
    undefined,
    patchOptions,
  );
  if (!patch) return null;
  let additions = 0;
  let deletions = 0;
  for (const hunk of patch.hunks) {
    for (const line of hunk.lines) {
      if (line.startsWith("+")) additions++;
      if (line.startsWith("-")) deletions++;
    }
  }
  return {
    additions,
    deletions,
    patch: options.includePatch ? formatPatch(patch, FILE_HEADERS_ONLY) : undefined,
  };
}
