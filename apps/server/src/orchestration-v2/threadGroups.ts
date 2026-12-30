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
 * The launches in flight for one parent. They reserve one id for the group an ungrouped parent
 * would join, before any of them writes it: a linked launch sends the id to its peer first.
 */
export type LaunchBatch = {
  launches: number;
  groupId: string;
  /** Ids the parent has already joined with. No other launch puts it back. */
  readonly used: Set<string>;
};
export const launchBatches = new Map<ThreadId, LaunchBatch>();

/** False for a thread that thread lists show under another thread or run, so it shares no group. */
export const canShareGroup = (
  thread: Pick<OrchestrationV2ThreadShell, "lineage" | "delegatedFrom" | "workflowRun">,
) =>
  isListedThreadLineage(thread.lineage) &&
  thread.delegatedFrom == null &&
  thread.workflowRun == null;

/**
 * A new group for an ungrouped thread and the thread it just launched or forked, named after it.
 * Undefined unless the thread can share a group. Only launches in flight together share an id, so a
 * thread the user took out of a group never rejoins the threads it left there.
 */
export const newGroupFor = (
  thread: Pick<
    OrchestrationV2ThreadShell,
    "id" | "title" | "lineage" | "delegatedFrom" | "workflowRun"
  >,
): ThreadGroup | undefined =>
  canShareGroup(thread)
    ? {
        id: launchBatches.get(thread.id)?.groupId ?? NodeCrypto.randomUUID(),
        name: groupName(thread.title),
      }
    : undefined;
