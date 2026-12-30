// oxlint-disable effecttsgo/node-builtin-import -- newGroupFor is a pure synchronous helper that mints the group id with randomUUID
import { graphemePrefix } from "@t3tools/shared/graphemes";
import * as Context from "effect/Context";
import * as NodeCrypto from "node:crypto";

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

/** False for a thread that thread lists show under another thread or run, so it shares no group. */
export const canShareGroup = (
  thread: Pick<OrchestrationV2ThreadShell, "lineage" | "delegatedFrom" | "workflowRun">,
) =>
  isListedThreadLineage(thread.lineage) &&
  thread.delegatedFrom == null &&
  thread.workflowRun == null;

/**
 * A new group for an ungrouped thread and the thread it just launched or forked, named after it.
 * Undefined unless the thread can share a group. The id is new each time, so a thread the user
 * took out of a group never rejoins the threads it left there.
 */
export const newGroupFor = (
  thread: Pick<OrchestrationV2ThreadShell, "title" | "lineage" | "delegatedFrom" | "workflowRun">,
): ThreadGroup | undefined =>
  canShareGroup(thread)
    ? { id: NodeCrypto.randomUUID(), name: groupName(thread.title) }
    : undefined;

/** Local creation resolves the proposal under the launcher lock, alongside linked launches. */
export const LaunchGroupFactory = Context.Reference<
  (
    launcher: Pick<
      OrchestrationV2ThreadShell,
      "id" | "title" | "lineage" | "delegatedFrom" | "workflowRun"
    >,
  ) => ThreadGroup | undefined
>("t3/LaunchGroupFactory", { defaultValue: () => newGroupFor });
