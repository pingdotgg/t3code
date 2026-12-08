import type { EnvironmentId, ThreadGroup } from "@t3tools/contracts";

import { readEnvironmentThreadGroupsEnabled, readThreadShells } from "../state/entities";

/**
 * The group a group draft's first send starts its thread in, under the group's current name.
 * Undefined when the draft has no group, the group no longer has a member (it was ungrouped
 * while the draft was open), or the machine it sends to has Thread groups off.
 */
export function draftSendGroup(
  group: ThreadGroup | undefined,
  environmentId: EnvironmentId,
): ThreadGroup | undefined {
  if (!group || !readEnvironmentThreadGroupsEnabled(environmentId)) return undefined;
  return readThreadShells().find((thread) => thread.group?.id === group.id)?.group ?? undefined;
}
