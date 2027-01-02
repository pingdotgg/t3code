import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ThreadReference,
  type OrchestrationV2WorkflowOrigin,
  sideChatContextThreadId,
} from "@t3tools/contracts/orchestrationV2";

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

/**
 * Whether `target` is the thread whose agent launched the one `launchedFrom` is read from, which is
 * in `environmentId`. A link there is the way back, so it opens in this thread's place, as a link
 * to its own parent does.
 */
export function isLaunchingThread(
  launchedFrom: OrchestrationV2ThreadReference | null | undefined,
  environmentId: EnvironmentId,
  target: { readonly environmentId: string; readonly threadId: string },
): boolean {
  if (launchedFrom == null) return false;
  const launcher = threadReferenceRef(launchedFrom, environmentId);
  return launcher.environmentId === target.environmentId && launcher.threadId === target.threadId;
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

/** Whether a notice's summary names something at this spot: in quotes, or as one of a list. */
const isListedName = (text: string, start: number, end: number) =>
  /(?:[:,] |[("])$/u.test(text.slice(0, start)) && /^(?:[,)"]|$)/u.test(text.slice(end));

/**
 * Cuts `text` around each thread it names, so the names can link, wherever they come in it. The
 * threads it does not name are left over.
 */
export function splitThreadNames(
  text: string,
  threads: ReadonlyArray<OrchestrationV2ThreadReference>,
): {
  readonly parts: ReadonlyArray<string | OrchestrationV2ThreadReference>;
  readonly unnamed: ReadonlyArray<OrchestrationV2ThreadReference>;
} {
  const names: Array<{ start: number; end: number; thread: OrchestrationV2ThreadReference }> = [];
  // Longest first, so a title that is part of a longer one cannot claim its place there.
  const byLength = [...threads].sort(
    (left, right) => (right.title?.length ?? 0) - (left.title?.length ?? 0),
  );
  for (const thread of byLength) {
    const title = thread.title ?? "";
    let start = title === "" ? -1 : text.indexOf(title);
    while (
      start !== -1 &&
      (!isListedName(text, start, start + title.length) ||
        names.some((name) => start < name.end && name.start < start + title.length))
    )
      start = text.indexOf(title, start + 1);
    if (start !== -1) names.push({ start, end: start + title.length, thread });
  }
  const parts: Array<string | OrchestrationV2ThreadReference> = [];
  let cursor = 0;
  for (const { start, end, thread } of names.sort((left, right) => left.start - right.start)) {
    parts.push(text.slice(cursor, start), thread);
    cursor = end;
  }
  parts.push(text.slice(cursor));
  return {
    parts,
    unnamed: threads.filter((thread) => !names.some((name) => name.thread === thread)),
  };
}
