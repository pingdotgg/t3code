import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  threadGroupEditTargets,
  threadGroupName,
} from "@t3tools/client-runtime/state/thread-groups";
import { AuthOrchestrationOperateScope, type ThreadGroup } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { msg, part, plural } from "gt-i18n";

import { m } from "../../i18n/messages.ts";
import { randomUUID } from "../../platform/native.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { readEnvironmentScope } from "../../state/server.ts";
import { environmentThreadShells, threadEnvironment } from "../../state/threads.ts";
import { alert, confirm, impactHaptic, prompt } from "../../ui/uikit.ts";

// Native menus and prompts call these outside React, matching apps/mobile's threadGroupActions.ts.

type Thread = EnvironmentThreadShell;
type GroupChange = { readonly thread: Thread; readonly group: ThreadGroup | null };

function liveThreads(): ReadonlyArray<Thread> {
  return appAtomRegistry.get(environmentThreadShells.threadShellsAtom);
}

function liveThread(thread: Thread): Thread {
  return (
    liveThreads().find(
      (row) => row.id === thread.id && row.environmentId === thread.environmentId,
    ) ?? thread
  );
}

function canChange(threads: ReadonlyArray<Thread>): boolean {
  if (
    threads.every((thread) =>
      readEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope),
    )
  ) {
    return true;
  }
  alert(m(msg("Could not update group")), m(msg("This connection cannot change threads.")));
  return false;
}

/**
 * Moves threads into or out of groups, each on its own machine. A thread that changed group
 * since it was read keeps its newer group.
 */
async function setThreadGroups(changes: ReadonlyArray<GroupChange>) {
  const results = await Promise.all(
    changes.map(({ thread, group }) =>
      runAtomCommand(
        appAtomRegistry,
        threadEnvironment.setGroup,
        {
          environmentId: thread.environmentId,
          input: { threadId: thread.id, group, expectedGroup: thread.group ?? null },
        },
        { reportFailure: false },
      ),
    ),
  );
  const failures = results.flatMap((result) => (result._tag === "Failure" ? [result] : []));
  if (failures.length === 0) return;
  const count = failures.length;
  const error = Cause.squash(failures[0]!.cause);
  alert(
    count === results.length
      ? m(msg("Could not update group"))
      : m(
          msg`${plural(
            { count },
            {
              one: part`${{ count }} thread could not be updated`,
              other: part`${{ count }} threads could not be updated`,
            },
          )}`,
        ),
    (error instanceof Error ? errorDisplayMessage(error, m) : null) ??
      m(msg("Check the connection and try again.")),
  );
}

export function joinThreadGroup(input: Thread, group: ThreadGroup) {
  const thread = liveThread(input);
  if (thread.group?.id === group.id || !canChange([thread])) return;
  impactHaptic();
  void setThreadGroups([{ thread, group }]);
}

export function removeThreadFromGroup(input: Thread) {
  const thread = liveThread(input);
  if (!thread.group || !canChange([thread])) return;
  impactHaptic();
  void setThreadGroups([{ thread, group: null }]);
}

/** Asks for a name. Typing the name of a listed group joins it. */
export async function addThreadToNewGroup(input: Thread) {
  // Read before prompting so a move synced while the prompt is open is refused, not overwritten.
  const thread = liveThread(input);
  if (!canChange([thread])) return;
  const entered = await prompt({
    title: m(msg("New group")),
    message: m(msg("Threads in a group list together, also across projects and machines.")),
    placeholder: m(msg("Group name")),
    initialValue: "",
    confirmText: m(msg({ context: "verb, creates a thread group" })`Create`),
  });
  if (entered === undefined) return;
  const name = threadGroupName(entered);
  if (name === null) return;
  // Match only offered groups so typing a name cannot silently reopen a settled group.
  const group = appAtomRegistry
    .get(environmentThreadShells.listedThreadGroupsAtom)
    .find((listed) => listed.name.toLowerCase() === name.toLowerCase()) ?? {
    id: randomUUID(),
    name,
  };
  if (thread.group?.id === group.id) return;
  impactHaptic();
  await setThreadGroups([{ thread, group }]);
}

/** Renames the group on every thread in it, also threads a filter hides. */
export async function renameThreadGroup(group: ThreadGroup) {
  if (!canChange(threadGroupEditTargets(liveThreads(), group.id))) return;
  const entered = await prompt({
    title: m(msg("Rename group")),
    initialValue: group.name,
    confirmText: m(msg({ context: "verb, confirms renaming a thread" })`Rename`),
  });
  if (entered === undefined) return;
  const name = threadGroupName(entered);
  if (name === null) return;
  const members = threadGroupEditTargets(liveThreads(), group.id);
  const icon = members.find((thread) => thread.group?.icon)?.group?.icon;
  const targets = members.filter((thread) => thread.group?.name !== name);
  if (targets.length === 0 || !canChange(targets)) return;
  impactHaptic();
  await setThreadGroups(
    targets.map((thread) => ({
      thread,
      group: { id: group.id, name, ...(icon ? { icon } : {}) },
    })),
  );
}

export async function ungroupThreadGroup(group: ThreadGroup) {
  if (!canChange(threadGroupEditTargets(liveThreads(), group.id))) return;
  const confirmed = await confirm({
    title: m(msg`Ungroup ${{ name: group.name }}?`),
    message: m(msg("Threads stay in their current lists.")),
    confirmText: m(msg("Ungroup threads")),
  });
  if (!confirmed) return;
  const targets = threadGroupEditTargets(liveThreads(), group.id);
  if (targets.length === 0 || !canChange(targets)) return;
  impactHaptic();
  await setThreadGroups(targets.map((thread) => ({ thread, group: null })));
}
