// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";

import {
  CommandId,
  isListedThreadLineage,
  type EnvironmentId,
  type OrchestrationV2ThreadShell,
  type ThreadGroup,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";

const NAME_MAX_LENGTH = 80;

/** A thread title as a group name: one line, within the length limit, never empty. */
const groupName = (title: string) => {
  let name = "";
  for (const character of title.replace(/[\p{Cc}\s]+/gu, " ").trim()) {
    if (name.length + character.length > NAME_MAX_LENGTH) break;
    name += character;
  }
  return name.trim() || "Thread group";
};

/**
 * The group a thread joins when `parent` launches it: the parent's own, else one named after the
 * parent. Its id comes from the parent, so launches that race make one group. Undefined for a
 * parent that thread lists show under another thread or run.
 */
export const spawnGroupOf = (
  environmentId: EnvironmentId,
  parent: Pick<
    OrchestrationV2ThreadShell,
    "id" | "title" | "group" | "lineage" | "delegatedFrom" | "workflowRun"
  >,
): ThreadGroup | undefined => {
  if (
    !isListedThreadLineage(parent.lineage) ||
    parent.delegatedFrom != null ||
    parent.workflowRun != null
  )
    return undefined;
  return (
    parent.group ?? {
      id: NodeCrypto.createHash("sha256")
        .update(`${environmentId}\0${parent.id}`)
        .digest("hex")
        .slice(0, 32),
      name: groupName(parent.title),
    }
  );
};

/**
 * Puts an ungrouped thread in `group`. The command id is the pair, so a launch retry or a later
 * launch never puts a thread back in a group the user took it out of.
 */
export const joinSpawnGroup = (
  threads: ThreadManagement.ThreadManagementService["Service"],
  threadId: ThreadId,
  group: ThreadGroup,
) =>
  threads.dispatch({
    type: "thread.group.set",
    commandId: CommandId.make(`spawn-group:${group.id}:${threadId}`),
    threadId,
    group,
    expectedGroup: null,
  });

/**
 * After the thread `parentId` launched another thread: `joinChild` puts the new thread in the
 * parent's group, and an ungrouped parent then joins the group made for both. Nothing happens
 * while Thread groups is off here, and a failure leaves the launch as it was.
 */
export const groupSpawnedThread = Effect.fn("SpawnGroup.groupSpawnedThread")(function* <E, R>(
  scope: McpInvocationScope,
  threads: ThreadManagement.ThreadManagementService["Service"],
  parentId: ThreadId,
  joinChild: (group: ThreadGroup) => Effect.Effect<unknown, E, R>,
) {
  if (scope.threadGroups !== true) return;
  const parent = yield* threads.getThreadShell(parentId).pipe(Effect.orElseSucceed(() => null));
  const group = parent === null ? undefined : spawnGroupOf(scope.environmentId, parent);
  if (parent === null || group === undefined) return;
  const joined = yield* joinChild(group).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );
  if (joined && !parent.group) yield* joinSpawnGroup(threads, parentId, group).pipe(Effect.ignore);
});
