// oxlint-disable effecttsgo/node-builtin-import -- newGroupFor is a pure synchronous helper that mints the group id with randomUUID
import { graphemePrefix } from "@t3tools/shared/graphemes";
import * as NodeCrypto from "node:crypto";

import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isListedThreadLineage,
  type OrchestrationV2ThreadShell,
  type ThreadGroup,
} from "@t3tools/contracts/orchestrationV2";

const NAME_MAX_LENGTH = 80;

/** A thread title as a group name: one line, within the length limit, never empty. */
const groupName = (title: string) =>
  graphemePrefix(title.replace(/[\p{Cc}\s]+/gu, " ").trim(), NAME_MAX_LENGTH).trim() ||
  "Thread group";

/**
 * Threads with agent launches in flight, and the id of the new group each would join, once one
 * launch has asked. A launch on a linked machine sends the id before the thread here joins, so a
 * launch here that wins the race has to make the same group.
 */
const launching = new Map<ThreadId, string | undefined>();

export const holdLaunchGroup = (threadId: ThreadId) => {
  if (!launching.has(threadId)) launching.set(threadId, undefined);
};
export const releaseLaunchGroup = (threadId: ThreadId) => void launching.delete(threadId);

/** The thread left that group or joined another, so its next launch makes a new one. */
export const forgetLaunchGroup = (threadId: ThreadId, joined: ThreadGroup | null) => {
  if (launching.has(threadId) && launching.get(threadId) !== joined?.id)
    launching.set(threadId, undefined);
};

const newGroupId = (threadId: ThreadId) => {
  if (!launching.has(threadId)) return NodeCrypto.randomUUID();
  const id = launching.get(threadId) ?? NodeCrypto.randomUUID();
  launching.set(threadId, id);
  return id;
};

/** False for a thread that thread lists show under another thread or run, so it shares no group. */
export const canShareGroup = (
  thread: Pick<OrchestrationV2ThreadShell, "lineage" | "delegatedFrom" | "workflowRun">,
) =>
  isListedThreadLineage(thread.lineage) &&
  thread.delegatedFrom == null &&
  thread.workflowRun == null;

/**
 * A new group for an ungrouped thread and the thread it just launched or forked, named after it.
 * Undefined unless the thread can share a group. The id is new unless launches are in flight
 * together, so a thread the user took out of a group never rejoins the threads it left there.
 */
export const newGroupFor = (
  thread: Pick<
    OrchestrationV2ThreadShell,
    "id" | "title" | "lineage" | "delegatedFrom" | "workflowRun"
  >,
): ThreadGroup | undefined =>
  canShareGroup(thread) ? { id: newGroupId(thread.id), name: groupName(thread.title) } : undefined;
