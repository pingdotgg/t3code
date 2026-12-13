import { ThreadGroup, type EnvironmentId } from "@t3tools/contracts";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import * as Schema from "effect/Schema";

export const legacyYosiGroupsKey = "t3code:yosi-thread-groups";
export const yosiImportProgressKey = "t3code:yosi-group-import-progress";

export const LegacyYosiGroups = Schema.Array(
  Schema.Struct({
    id: Schema.String,
    name: Schema.String,
    threadKeys: Schema.Array(Schema.String),
  }),
);
export const YosiImportProgress = Schema.Array(Schema.String);

export function pendingYosiMemberships(
  groups: typeof LegacyYosiGroups.Type,
  completed: typeof YosiImportProgress.Type,
) {
  const imported = new Set(completed);
  return groups.flatMap(({ id, name, threadKeys }) =>
    [...new Set(threadKeys)].flatMap((threadKey) => {
      const key = `${id}:${threadKey}`;
      return imported.has(key) ? [] : [{ key, threadKey, group: { id, name } }];
    }),
  );
}

type GroupImportThread = Pick<EnvironmentThreadShell, "id" | "environmentId" | "group">;

export function planYosiGroupImport(
  pending: ReturnType<typeof pendingYosiMemberships>,
  threads: readonly GroupImportThread[],
  eligibleEnvironments: ReadonlySet<EnvironmentId>,
) {
  const available = threads.filter((thread) => eligibleEnvironments.has(thread.environmentId));
  const threadsByKey = new Map(
    available.map((thread) => [
      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
      thread,
    ]),
  );
  const existingGroups = new Map(
    available.flatMap((thread) => (thread.group ? [[thread.group.id, thread.group] as const] : [])),
  );
  const changes: Array<{ key: string; thread: GroupImportThread; group: ThreadGroup }> = [];
  const completed: string[] = [];
  let conflicts = 0;
  let unavailable = 0;
  const validGroup = Schema.is(ThreadGroup);

  for (const { key, threadKey, group } of pending) {
    const thread = threadsByKey.get(threadKey);
    if (!thread) {
      unavailable += 1;
    } else if (thread.group?.id === group.id) {
      completed.push(key);
    } else if (thread.group) {
      conflicts += 1;
    } else {
      const name = group.name
        .replace(/\p{Cc}/gu, " ")
        .trim()
        .slice(0, 80)
        .trimEnd();
      const target = existingGroups.get(group.id) ?? { id: group.id, name };
      if (validGroup(target)) changes.push({ key, thread, group: target });
      else unavailable += 1;
    }
  }
  return { changes, completed, conflicts, unavailable };
}
