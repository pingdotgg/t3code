// oxlint-disable effecttsgo/node-builtin-import -- newGroupFor is a pure synchronous helper that mints the group id with randomUUID
import * as NodeCrypto from "node:crypto";

import {
  isListedThreadLineage,
  type OrchestrationV2ThreadShell,
  type ThreadGroup,
} from "@t3tools/contracts";

const NAME_MAX_LENGTH = 80;

const nameGraphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** A thread title as a group name: one line, within the length limit, never empty. */
const groupName = (title: string) => {
  let name = "";
  // Cut between grapheme clusters so a flag, joined emoji, or accented letter stays whole.
  for (const { segment } of nameGraphemes.segment(title.replace(/[\p{Cc}\s]+/gu, " ").trim())) {
    if (name.length + segment.length > NAME_MAX_LENGTH) break;
    name += segment;
  }
  return name.trim() || "Thread group";
};

/**
 * A new group for an ungrouped thread and the thread it just launched or forked, named after it.
 * Undefined for a thread that thread lists show under another thread or run. The id is new each
 * time, so a thread the user took out of a group never rejoins the threads it left there.
 */
export const newGroupFor = (
  thread: Pick<OrchestrationV2ThreadShell, "title" | "lineage" | "delegatedFrom" | "workflowRun">,
): ThreadGroup | undefined =>
  isListedThreadLineage(thread.lineage) &&
  thread.delegatedFrom == null &&
  thread.workflowRun == null
    ? { id: NodeCrypto.randomUUID(), name: groupName(thread.title) }
    : undefined;
