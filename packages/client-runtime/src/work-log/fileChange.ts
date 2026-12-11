import type { OrchestrationV2TurnItem } from "@t3tools/contracts";
import { createTwoFilesPatch, FILE_HEADERS_ONLY } from "diff";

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
 * The recorded patch of a file change fetched with getTurnItem, or a patch built from its
 * recorded before and after text when the provider sent no patch.
 */
export function fileChangePatch(
  item: Pick<
    FileChangeTurnItem,
    "fileName" | "changes" | "diffStr" | "oldStr" | "newStr" | "status"
  >,
): string | null {
  if (item.diffStr?.trim()) return item.diffStr;
  const { oldStr, newStr } = item;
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
  return (
    createTwoFilesPatch(
      change?.oldPath ?? item.fileName,
      change?.path ?? item.fileName,
      oldStr,
      newStr,
      undefined,
      undefined,
      { context: 3, maxEditLength: 1_000, headerOptions: FILE_HEADERS_ONLY },
    ) ?? null
  );
}
