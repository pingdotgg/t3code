import type { OrchestrationV2TurnItem } from "@t3tools/contracts";
import { structuredPatch } from "diff";

type FileChangeTurnItem = Extract<OrchestrationV2TurnItem, { readonly type: "file_change" }>;

const TRUNCATION_SUFFIX = "\n… output truncated for transport";

/** The paths a file change touched, one per line; a rename reads `old → new`. */
export function fileChangePathLines(
  item: Pick<FileChangeTurnItem, "fileName" | "changes">,
): ReadonlyArray<string> {
  const changes = item.changes ?? [];
  return changes.length === 0
    ? [item.fileName]
    : changes.map((change) =>
        change.oldPath ? `${change.oldPath} → ${change.path}` : change.path,
      );
}

/**
 * The recorded patch of a file change fetched with getTurnItem, or the change between its
 * recorded before and after text when the provider sent no patch. That text can be a snippet
 * with no known place in the file, so its hunks carry no line numbers. A missing side is a
 * created or deleted file.
 */
export function fileChangePatch(
  item: Pick<
    FileChangeTurnItem,
    "fileName" | "changes" | "diffStr" | "oldStr" | "newStr" | "status"
  >,
): string | null {
  if (item.diffStr?.trim()) return item.diffStr;
  const oldStr = item.oldStr ?? (item.newStr === undefined ? undefined : "");
  const newStr = item.newStr ?? (item.oldStr === undefined ? undefined : "");
  if (
    item.status !== "completed" ||
    (item.changes?.length ?? 0) > 1 ||
    oldStr === undefined ||
    newStr === undefined ||
    oldStr === newStr ||
    oldStr.endsWith(TRUNCATION_SUFFIX) ||
    newStr.endsWith(TRUNCATION_SUFFIX)
  ) {
    return null;
  }
  const change = item.changes?.[0];
  const patch = structuredPatch(
    change?.oldPath ?? item.fileName,
    change?.path ?? item.fileName,
    oldStr,
    newStr,
    undefined,
    undefined,
    { context: 3, maxEditLength: 1_000 },
  );
  if (!patch) return null;
  return [
    `--- ${patch.oldFileName}`,
    `+++ ${patch.newFileName}`,
    ...patch.hunks.flatMap((hunk) => ["@@", ...hunk.lines]),
    "",
  ].join("\n");
}
