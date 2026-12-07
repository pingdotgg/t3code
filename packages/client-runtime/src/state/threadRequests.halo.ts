import type { OrchestrationV2RuntimeRequest } from "@t3tools/contracts";

import type { ThreadStructureTurnItem } from "./models.ts";

const GENERIC_COMMAND_APPROVAL_DETAILS = new Set([
  "ran command",
  "run command",
  "running command",
  "command",
]);

const ACTIVE_COMMAND_STATUSES = new Set(["pending", "running", "waiting"]);

export function isGenericCommandApprovalDetail(detail: string | null | undefined): boolean {
  if (!detail) return true;
  const trimmed = detail.trim();
  return trimmed.length === 0 || GENERIC_COMMAND_APPROVAL_DETAILS.has(trimmed.toLowerCase());
}

/**
 * Upstream ACP servers can emit `"Ran command"` as `approval_request.prompt` when an agent
 * passes `CommandLine` instead of `command`. Recover the command from the sibling
 * `command_execution` turn item in the same turn so mobile never asks for a blind approval.
 */
export function resolvePendingApprovalDetail(
  request: Pick<OrchestrationV2RuntimeRequest, "kind" | "providerTurnId" | "nativeRequestRef">,
  item: ThreadStructureTurnItem | undefined,
  turnItems: ReadonlyArray<ThreadStructureTurnItem>,
): string | undefined {
  const prompt = item?.type === "approval_request" ? item.prompt : undefined;
  if (request.kind !== "command") {
    return prompt || undefined;
  }
  if (prompt && !isGenericCommandApprovalDetail(prompt)) {
    return prompt;
  }

  const nativeId =
    request.nativeRequestRef?.nativeId ??
    (item?.type === "approval_request" ? item.nativeItemRef?.nativeId : undefined);
  const providerTurnId =
    request.providerTurnId ?? (item?.type === "approval_request" ? item.providerTurnId : null);
  const runId = item?.runId ?? null;

  if (providerTurnId === null && runId === null) {
    return prompt || undefined;
  }

  const sameTurnOrRun = (candidate: ThreadStructureTurnItem): boolean =>
    providerTurnId !== null
      ? candidate.providerTurnId === providerTurnId
      : candidate.runId === runId;

  if (nativeId !== undefined) {
    const exact = turnItems.findLast(
      (candidate) =>
        candidate.type === "command_execution" &&
        sameTurnOrRun(candidate) &&
        candidate.nativeItemRef?.nativeId === nativeId &&
        !isGenericCommandApprovalDetail(candidate.input),
    );
    if (exact?.type === "command_execution") {
      return exact.input;
    }
  }

  // Only fall back without a native id when the turn has a single unambiguous active command.
  const activeSiblings = turnItems.filter(
    (
      candidate,
    ): candidate is Extract<ThreadStructureTurnItem, { readonly type: "command_execution" }> =>
      candidate.type === "command_execution" &&
      sameTurnOrRun(candidate) &&
      ACTIVE_COMMAND_STATUSES.has(candidate.status) &&
      !isGenericCommandApprovalDetail(candidate.input),
  );
  if (activeSiblings.length === 1) {
    return activeSiblings[0]!.input;
  }

  return prompt || undefined;
}

export function resolveApprovalItemCommandDetail(
  item: Extract<ThreadStructureTurnItem, { readonly type: "approval_request" }>,
  turnItems: ReadonlyArray<ThreadStructureTurnItem>,
): string | undefined {
  return resolvePendingApprovalDetail(
    {
      kind: item.requestKind,
      providerTurnId: item.providerTurnId,
      nativeRequestRef: item.nativeItemRef,
    },
    item,
    turnItems,
  );
}
