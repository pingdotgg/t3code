import { threadGroupIconOf, type EnvironmentId, type ThreadGroup } from "@t3tools/contracts";

import { readEnvironmentThreadGroupsEnabled, readThreadShells } from "../state/entities";

/**
 * The group a group draft's first send starts its thread in, under the group's current name.
 * Undefined when the draft has no group or the machine it sends to has Thread groups off.
 */
export function draftSendGroup(
  group: ThreadGroup | undefined,
  environmentId: EnvironmentId,
): ThreadGroup | undefined {
  if (!group || !readEnvironmentThreadGroupsEnabled(environmentId)) return undefined;
  const copies = readThreadShells().flatMap((thread) =>
    thread.group?.id === group.id ? [thread.group] : [],
  );
  return (
    copies.find((copy) => copy.iconProject !== undefined) ??
    copies.find((copy) => threadGroupIconOf(copy) !== undefined) ??
    copies[0] ??
    group
  );
}
