import type { TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";

type FileChange = Extract<OrchestrationV2TurnItem, { readonly type: "file_change" }>;

function isStoppedEdit(item: OrchestrationV2TurnItem): item is FileChange {
  return (
    item.type === "file_change" && (item.status === "interrupted" || item.status === "cancelled")
  );
}

/** Whether `item` can change what {@link editsStoppedBeforeApproval} returns. */
export function affectsStoppedEdits(item: OrchestrationV2TurnItem): boolean {
  return isStoppedEdit(item) || (item.type === "approval_request" && item.status === "cancelled");
}

/** `asked` is a path, or `folder/*` when the approval is for a folder outside the project. */
function approvalCoversFile(asked: string, fileName: string): boolean {
  const path = asked.replaceAll("\\", "/");
  const file = fileName.replaceAll("\\", "/");
  return (
    path === file ||
    path.endsWith(`/${file}`) ||
    file.endsWith(`/${path}`) ||
    (path.endsWith("/*") && file.startsWith(path.slice(0, -1)))
  );
}

/** A patch stopped before it ran carries its tool's name in place of a file. */
function namesNoFile(edit: FileChange): boolean {
  return !/[./\\]/.test(edit.fileName);
}

/** Edits that never ran, because the turn stopped while their approval was still waiting. */
export function editsStoppedBeforeApproval(
  items: ReadonlyArray<OrchestrationV2TurnItem>,
): ReadonlySet<TurnItemId> {
  const stopped = new Set<TurnItemId>();
  const edits = items.filter(isStoppedEdit);
  if (edits.length === 0) return stopped;
  for (const approval of items) {
    if (approval.type !== "approval_request" || approval.status !== "cancelled") continue;
    const candidates = edits.filter(
      (edit) =>
        edit.threadId === approval.threadId &&
        edit.runId === approval.runId &&
        !stopped.has(edit.id),
    );
    const nativeId = approval.nativeItemRef?.nativeId;
    let edit =
      nativeId == null
        ? undefined
        : candidates.find((candidate) => candidate.nativeItemRef?.nativeId === nativeId);
    // Some providers give the approval an id of its own; its prompt then lists the paths.
    if (edit === undefined && approval.requestKind === "file-change") {
      const asked = approval.prompt?.split("\n") ?? [];
      const earlier = candidates.filter((candidate) => candidate.ordinal < approval.ordinal);
      edit =
        earlier.findLast((candidate) =>
          asked.some((path) => approvalCoversFile(path, candidate.fileName)),
        ) ?? (earlier.length === 1 ? earlier.find(namesNoFile) : undefined);
    }
    if (edit) stopped.add(edit.id);
  }
  return stopped;
}
