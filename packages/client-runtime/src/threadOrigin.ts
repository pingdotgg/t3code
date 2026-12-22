import {
  type EnvironmentId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ThreadReference,
  type OrchestrationV2WorkflowOrigin,
  type ScopedThreadRef,
  sideChatContextThreadId,
} from "@t3tools/contracts";

/** Where a thread came from, for the one link that leads back there. */
export type ThreadOrigin =
  | {
      readonly kind: "side-chat" | "subagent" | "fork" | "launched";
      readonly ref: ScopedThreadRef;
      /** Its title when this thread started, for a client that cannot read it. */
      readonly title: string | null;
    }
  | { readonly kind: "workflow"; readonly run: OrchestrationV2WorkflowOrigin };

/** The thread `reference` names, which is in `environmentId` unless it names another. */
export function threadReferenceRef(
  reference: OrchestrationV2ThreadReference,
  environmentId: EnvironmentId,
): ScopedThreadRef {
  return {
    environmentId: reference.environmentId ?? environmentId,
    threadId: reference.threadId,
  };
}

/** The thread whose agent sent `message`, here or in a linked environment. */
export function messageSenderReference(
  message: Pick<OrchestrationV2ConversationMessage, "senderThreadId" | "linkedSender">,
): OrchestrationV2ThreadReference | null {
  return (
    message.linkedSender ??
    (message.senderThreadId === undefined ? null : { threadId: message.senderThreadId })
  );
}

/**
 * The closest origin wins: a fork of a side chat leads to the thread the side chat was about, and
 * a workflow's agent step to its run, which is where its work is read.
 */
export function resolveThreadOrigin(
  thread: Pick<OrchestrationV2AppThread, "lineage" | "forkedFrom"> & {
    readonly [Key in "delegatedFrom" | "launchedFrom" | "workflowRun"]?:
      | OrchestrationV2AppThread[Key]
      | null;
  },
  environmentId: EnvironmentId,
): ThreadOrigin | null {
  const here = (
    kind: Exclude<ThreadOrigin["kind"], "workflow">,
    threadId: ScopedThreadRef["threadId"],
  ): ThreadOrigin => ({ kind, ref: { environmentId, threadId }, title: null });
  const { lineage } = thread;
  const contextThreadId = sideChatContextThreadId(lineage);
  if (contextThreadId !== null) return here("side-chat", contextThreadId);
  if (lineage.relationshipToParent === "subagent" && lineage.parentThreadId !== null) {
    return here("subagent", lineage.parentThreadId);
  }
  if (thread.workflowRun != null) return { kind: "workflow", run: thread.workflowRun };
  if (thread.delegatedFrom != null) {
    const { title, ...ref } = thread.delegatedFrom;
    return { kind: "subagent", ref, title };
  }
  const forkedThreadId =
    thread.forkedFrom?.type === "run" ? thread.forkedFrom.threadId : lineage.parentThreadId;
  if (forkedThreadId !== null) return here("fork", forkedThreadId);
  if (thread.launchedFrom != null) {
    return {
      kind: "launched",
      ref: threadReferenceRef(thread.launchedFrom, environmentId),
      title: thread.launchedFrom.title ?? null,
    };
  }
  return null;
}
