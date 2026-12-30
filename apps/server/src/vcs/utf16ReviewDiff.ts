import type { ReviewDiffFileStat } from "@t3tools/contracts/review";
import { filePreviewEncoding } from "@t3tools/shared/filePreview";
import { quoteGitPatchPath } from "@t3tools/shared/gitPatchPath";
import { formatPatch, OMIT_HEADERS, structuredPatch } from "diff";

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

// The in-process diff blocks the server and its time grows with the square of the edits.
const IN_PROCESS_MAX_EDITS = 100;

/** Returns null when the edit is too large to diff in process; Git has to diff it instead. */
export function smallEditHunks(before: string, after: string, ignoreWhitespace = false) {
  const patchOptions = {
    context: 3,
    timeout: 20,
    // Adding or deleting a whole file has a single path, so its time is linear.
    maxEditLength: before && after ? IN_PROCESS_MAX_EDITS : Infinity,
    comparator: ignoreWhitespace ? equalIgnoringGitWhitespace : undefined,
  };
  const patch = structuredPatch("", "", before, after, undefined, undefined, patchOptions);
  if (!patch) return null;
  return patch.hunks.length ? formatPatch(patch, OMIT_HEADERS) : "";
}

export function utf16ReviewDiff(file: ReviewDiffFileStat, hunks: string, includePatch = false) {
  let additions = 0;
  let deletions = 0;
  for (const line of hunks.split("\n")) {
    if (line.startsWith("+")) additions++;
    if (line.startsWith("-")) deletions++;
  }
  const oldName =
    file.changeType === "new"
      ? "/dev/null"
      : quoteGitPatchPath(`a/${file.previousPath ?? file.path}`);
  const newName = file.changeType === "deleted" ? "/dev/null" : quoteGitPatchPath(`b/${file.path}`);
  return {
    additions,
    deletions,
    patch: includePatch ? `--- ${oldName}\n+++ ${newName}\n${hunks}` : undefined,
  };
}
