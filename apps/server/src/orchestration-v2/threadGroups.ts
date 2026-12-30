// oxlint-disable effecttsgo/node-builtin-import -- newGroupFor is a pure synchronous helper that mints the group id with randomUUID
import { graphemePrefix } from "@t3tools/shared/graphemes";
import * as NodeCrypto from "node:crypto";

import {
  isBubbleThread,
  isListedThreadLineage,
  type OrchestrationV2ThreadShell,
  type ThreadGroup,
} from "@t3tools/contracts/orchestrationV2";

const NAME_MAX_LENGTH = 80;

/** Where the threads the Tandem pill starts, and the bubbles promoted from its board, gather. */
export const TANDEM_THREAD_GROUP: ThreadGroup = { id: "tandem", name: "Tandem" };

/** A thread title as a group name: one line, within the length limit, never empty. */
const groupName = (title: string) =>
  graphemePrefix(title.replace(/[\p{Cc}\s]+/gu, " ").trim(), NAME_MAX_LENGTH).trim() ||
  "Thread group";

/** False for a bubble, or a thread that lists show under another thread or run: neither shares a group. */
export const canShareGroup = (
  thread: Pick<OrchestrationV2ThreadShell, "kind" | "lineage" | "delegatedFrom" | "workflowRun">,
) =>
  !isBubbleThread(thread) &&
  isListedThreadLineage(thread.lineage) &&
  thread.delegatedFrom == null &&
  thread.workflowRun == null;

/**
 * A new group for an ungrouped thread and the thread it just launched or forked, named after it.
 * Undefined unless the thread can share a group. The id is new each time, so a thread the user
 * took out of a group never rejoins the threads it left there.
 */
export const newGroupFor = (
  thread: Pick<
    OrchestrationV2ThreadShell,
    "kind" | "title" | "lineage" | "delegatedFrom" | "workflowRun"
  >,
): ThreadGroup | undefined =>
  canShareGroup(thread)
    ? { id: NodeCrypto.randomUUID(), name: groupName(thread.title) }
    : undefined;
