// oxlint-disable effecttsgo/node-builtin-import -- pure synchronous helpers that mint group ids with randomUUID and createHash
import { graphemeSegmenter } from "../utils/graphemePrefix.ts";
import * as NodeCrypto from "node:crypto";

import {
  isListedThreadLineage,
  type OrchestrationV2ThreadShell,
  type ThreadGroup,
  type ThreadId,
} from "@t3tools/contracts";

const NAME_MAX_LENGTH = 80;

/** A thread title as a group name: one line, within the length limit, never empty. */
const groupName = (title: string) => {
  const kept: string[] = [];
  let length = 0;
  let next = "";
  // Cut between grapheme clusters so a flag, joined emoji, or accented letter stays whole.
  for (const { segment } of graphemeSegmenter().segment(
    title.replace(/[\p{Cc}\s]+/gu, " ").trim(),
  )) {
    if (length + segment.length > NAME_MAX_LENGTH) {
      next = segment;
      break;
    }
    kept.push(segment);
    length += segment.length;
  }
  // Segmenter splits some dependent vowel signs (Myanmar ါ) off their letter; drop the letter too.
  while (kept.length > 0 && /^\p{M}/u.test(next)) next = kept.pop() ?? "";
  return kept.join("").trim() || "Thread group";
};

/** False for a thread that thread lists show under another thread or run, so it shares no group. */
export const canShareGroup = (
  thread: Pick<OrchestrationV2ThreadShell, "lineage" | "delegatedFrom" | "workflowRun">,
) =>
  isListedThreadLineage(thread.lineage) &&
  thread.delegatedFrom == null &&
  thread.workflowRun == null;

/**
 * A new group for an ungrouped thread and its new fork, named after it.
 * Undefined unless the thread can share a group. The id is new each time, so a thread the user
 * took out of a group never rejoins the threads it left there.
 */
export const newGroupFor = (
  thread: Pick<OrchestrationV2ThreadShell, "title" | "lineage" | "delegatedFrom" | "workflowRun">,
): ThreadGroup | undefined =>
  canShareGroup(thread)
    ? { id: NodeCrypto.randomUUID(), name: groupName(thread.title) }
    : undefined;

/**
 * The group a thread's launches share, named after it. The id follows from the thread, so a
 * launcher the user took out of that group can still send its next threads to the ones it left.
 */
export const launchGroupFor = (
  thread: Pick<
    OrchestrationV2ThreadShell,
    "id" | "title" | "lineage" | "delegatedFrom" | "workflowRun"
  >,
): ThreadGroup | undefined =>
  canShareGroup(thread)
    ? { id: launchGroupId(thread.id), name: groupName(thread.title) }
    : undefined;

export const launchGroupId = (threadId: ThreadId) =>
  `launch-${NodeCrypto.createHash("sha256").update(threadId).digest("hex").slice(0, 32)}`;
